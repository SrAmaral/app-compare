'use strict';

const fs = require('fs');
const path = require('path');
const { createConcurrencyLimiter } = require('../core/limiter');
const { writeCsvFile } = require('../core/csv');
const { normalizeDamPath } = require('../core/dam');
const { formatDuration, formatBytes } = require('../core/util');
const { PUBLISH_PARAMS, PUBLISH_STEP, createPublisher } = require('../core/publisher');

async function walkLocal(rootDir) {
  const folders = [];
  const files = [];

  async function walk(dir, relative) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      const fullPath = path.join(dir, entry.name);
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        folders.push(rel);
        await walk(fullPath, rel);
      } else if (entry.isFile()) {
        const stats = await fs.promises.stat(fullPath);
        files.push({ fullPath, rel, size: stats.size });
      }
    }
  }

  await walk(rootDir, '');
  return { folders, files };
}

module.exports = {
  id: 'upload-local-folder',
  name: 'Enviar pasta local para o DAM',
  category: 'Assets DAM',
  legacy: 'script.js',
  description: 'Recria no DAM a estrutura de uma pasta local ({destino}/{nome-da-pasta}/...) e envia todos os arquivos.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true },
    { key: 'sourceDir', type: 'folder', label: 'Pasta local', required: true },
    { key: 'damPath', type: 'damPath', label: 'Pasta destino no DAM', required: true, default: '/content/dam/banco-bradesco/bradesco-bem-dtvm' },
    { key: 'concurrency', type: 'number', label: 'Uploads em paralelo', default: 5, min: 1 },
    { key: 'skipExisting', type: 'boolean', label: 'Pular arquivos que já existem no DAM', default: true },
    ...PUBLISH_PARAMS
  ],

  title(params, envNames) {
    return `${path.basename(params.sourceDir || '')} → ${envNames.env || '?'} ${params.damPath}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const client = ctx.client('env', { timeoutMs: 0, minDelayMs: 3000 });
    const sourceDir = path.resolve(params.sourceDir);
    const rootDam = `${normalizeDamPath(params.damPath)}/${path.basename(sourceDir)}`;
    const publisher = createPublisher(ctx, client, params);

    ctx.plan([
      { key: 'scan', label: 'Leitura local' },
      { key: 'folders', label: 'Pastas no DAM' },
      { key: 'upload', label: 'Upload' },
      ...(params.publish ? [PUBLISH_STEP] : [])
    ]);
    ctx.log.section(`Migracao de "${sourceDir}"`);
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Destino', rootDam);

    ctx.phase('scan');
    const stats = await fs.promises.stat(sourceDir);
    if (!stats.isDirectory()) throw new Error(`${sourceDir} não e um diretório válido`);
    const { folders, files } = await walkLocal(sourceDir);
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    ctx.log.kv('Pastas locais', folders.length);
    ctx.log.kv('Arquivos', `${files.length} (${formatBytes(totalBytes)})`);

    ctx.phase('folders', { total: folders.length + 1 });
    const ensureFolder = client.createFolderEnsurer({ basePath: normalizeDamPath(params.damPath) });
    await ensureFolder(rootDam);
    let foldersDone = 1;
    for (const rel of folders) {
      if (ctx.stopping) break;
      await ensureFolder(`${rootDam}/${rel}`);
      foldersDone += 1;
      ctx.progress({ done: foldersDone });
    }
    if (ctx.stopping) return { outcome: 'stopped' };

    ctx.phase('upload', { total: files.length });
    const counters = { enviados: 0, ja_existiam: 0, falhas: 0 };
    const failures = [];
    const limiter = createConcurrencyLimiter(params.concurrency);
    ctx.onStop(() => limiter.stop());
    let processed = 0;

    await Promise.all(files.map((file) => limiter.run(async () => {
      const targetPath = `${rootDam}/${file.rel}`;
      const folder = path.posix.dirname(targetPath);
      try {
        if (params.skipExisting && await client.assetExists(targetPath, { strict: false, method: 'HEAD' })) {
          counters.ja_existiam += 1;
          ctx.item({ status: 'skipped', source: file.fullPath, target: targetPath, detail: 'já existe' });
          publisher.enqueue(targetPath, { source: file.fullPath }, { skipped: true });
          return;
        }
        await client.uploadFile(file.fullPath, folder, path.posix.basename(targetPath));
        counters.enviados += 1;
        ctx.item({ status: 'success', source: file.fullPath, target: targetPath, detail: formatBytes(file.size) });
        ctx.log.debug(`Enviado: ${file.fullPath} -> ${targetPath}`);
        publisher.enqueue(targetPath, { source: file.fullPath });
      } catch (error) {
        counters.falhas += 1;
        failures.push([file.fullPath, targetPath, error.message]);
        ctx.item({ status: 'failed', source: file.fullPath, target: targetPath, detail: error.message });
        ctx.log.error(`Falha: ${file.fullPath} | ${error.message}`);
      } finally {
        processed += 1;
        ctx.progress({ done: processed, counters });
      }
    })));

    await publisher.finish();

    ctx.log.section('Resumo');
    ctx.log.kv('Enviados', counters.enviados);
    ctx.log.kv('Já existiam', counters.ja_existiam);
    ctx.log.kv('Falhas', counters.falhas);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    if (failures.length) {
      const csvPath = await writeCsvFile(ctx.reportPath('upload-folder-failures.csv'), ['local_path', 'aem_path', 'error'], failures);
      ctx.artifact({ label: `Falhas (${failures.length})`, path: csvPath, kind: 'upload-failures' });
    }

    ctx.summary({
      cards: [
        { label: 'Arquivos', value: files.length },
        { label: 'Enviados', value: counters.enviados, tone: 'success' },
        { label: 'Já existiam', value: counters.ja_existiam, tone: 'muted' },
        { label: 'Falhas', value: counters.falhas, tone: counters.falhas ? 'danger' : 'muted' },
        ...publisher.summaryCards()
      ]
    });

    return { outcome: counters.falhas || publisher.failedCount ? 'warning' : 'success' };
  }
};
