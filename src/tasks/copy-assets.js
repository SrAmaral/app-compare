'use strict';

const fs = require('fs');
const { createConcurrencyLimiter, LIMITER_STOPPED } = require('../core/limiter');
const { readCsvObjects, parseCsvLine, writeCsvFile, getFirstNonEmptyValue } = require('../core/csv');
const {
  normalizeDamPath,
  isIgnoredPath,
  toTargetPath,
  deriveFoldersFromAssets
} = require('../core/dam');
const { formatDuration } = require('../core/util');
const { PUBLISH_PARAMS, PUBLISH_STEP, createPublisher, retryPublishParams } = require('../core/publisher');

const DEFAULT_IGNORED = ['/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds/NewFund175'];
const HEARTBEAT_MS = 5000;

async function listSourceTree(ctx, client, sourceRoot, listConcurrency, ignorePaths) {
  const limiter = createConcurrencyLimiter(listConcurrency);
  const visited = new Set();
  const folders = new Set([sourceRoot]);
  const assets = [];
  let processedFolders = 0;
  const startedAt = Date.now();

  ctx.onStop(() => limiter.stop());

  const heartbeat = setInterval(() => {
    const stats = limiter.getStats();
    ctx.log.info(`Leitura DEV | pastas=${processedFolders} | assets=${assets.length} | ativas=${stats.activeCount} | fila=${stats.queuedCount} | tempo=${formatDuration(Date.now() - startedAt)}`);
  }, 30000);

  async function walk(folderPath) {
    if (visited.has(folderPath)) return;
    visited.add(folderPath);

    if (isIgnoredPath(folderPath, ignorePaths)) {
      ctx.log.info(`Ignorando pasta (path ignorado): ${folderPath}`);
      return;
    }

    const children = await limiter.run(async () => {
      const result = await client.listChildren(folderPath);
      processedFolders += 1;
      assets.push(...result.assets);
      result.folders.forEach((folder) => folders.add(folder));
      ctx.log.debug(`[${processedFolders}] ${folderPath} | subpastas=${result.folders.length} | assets aqui=${result.assets.length}`);
      ctx.progress({ done: processedFolders, counters: { pastas: folders.size, assets: assets.length } });
      return result.folders;
    });

    if (children === LIMITER_STOPPED) return;
    await Promise.all(children.map((child) => walk(child)));
  }

  try {
    await walk(sourceRoot);
  } finally {
    clearInterval(heartbeat);
  }

  return {
    folders: Array.from(folders).filter((folder) => !isIgnoredPath(folder, ignorePaths)).sort((a, b) => a.localeCompare(b)),
    assets: assets.sort((a, b) => a.localeCompare(b))
  };
}

function loadInventory(csvPath) {
  const { rows } = readCsvObjects(csvPath);
  return rows
    .map((row) => getFirstNonEmptyValue(row, ['source_path', 'path', 'aem_path']))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

// Arquivo de progresso dos scripts antigos: source_path,target_path,uploaded_at
function loadLegacyProgress(csvPath) {
  const lines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const targets = [];
  for (const line of lines.slice(1)) {
    const [, targetPath] = parseCsvLine(line);
    if (targetPath) targets.push(targetPath);
  }
  return targets;
}

module.exports = {
  id: 'copy-assets',
  name: 'Copiar assets entre ambientes',
  category: 'Assets DAM',
  legacy: 'copy-dev-to-prod-assets.js',
  description: 'Percorre uma árvore do DAM na origem (ex.: DEV), recria as pastas no destino (ex.: PROD) e copia cada binário via Direct Binary Access. Retomável: o que já foi copiado fica registrado no histórico e é pulado na próxima execução.',
  params: [
    { key: 'sourceEnv', type: 'env', label: 'Ambiente de origem', required: true, preferName: 'DEV' },
    { key: 'targetEnv', type: 'env', label: 'Ambiente de destino', required: true, preferName: 'PROD' },
    { key: 'sourceRoot', type: 'damPath', label: 'Pasta de origem (DAM)', required: true, placeholder: '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos' },
    { key: 'targetRoot', type: 'damPath', label: 'Pasta de destino (DAM)', help: 'Vazio = mesmo caminho da origem.' },
    { key: 'inputCsv', type: 'file', label: 'Inventário pré-gerado (opcional)', help: 'CSV com coluna source_path (gerado por "Inventariar assets"). Pula a leitura da árvore.', filters: [{ name: 'CSV', extensions: ['csv'] }], artifactKinds: ['inventory'] },
    { key: 'concurrency', type: 'number', label: 'Uploads em paralelo', default: 20, min: 1 },
    { key: 'listConcurrency', type: 'number', label: 'Leituras de pasta em paralelo', default: 40, min: 1, advanced: true },
    { key: 'overwrite', type: 'boolean', label: 'Sobrescrever assets que já existem no destino', default: false },
    { key: 'maxFiles', type: 'number', label: 'Limite de envios nesta execução', default: 45000, min: 0, help: '0 = sem limite.', advanced: true },
    { key: 'ignorePaths', type: 'list', label: 'Paths ignorados na origem', default: DEFAULT_IGNORED, advanced: true },
    { key: 'resume', type: 'boolean', label: 'Retomar: pular o que já foi copiado em execuções anteriores', default: true, advanced: true },
    { key: 'legacyProgressCsv', type: 'file', label: 'Importar progresso dos scripts antigos (copy-progress_*.csv)', filters: [{ name: 'CSV', extensions: ['csv'] }], advanced: true },
    ...PUBLISH_PARAMS
  ],

  title(params, envNames) {
    return `${envNames.sourceEnv || '?'} → ${envNames.targetEnv || '?'}: ${params.sourceRoot}`;
  },

  resumeScope(params, envs) {
    if (params.resume === false) return null;
    const target = envs[params.targetEnv]?.url || params.targetEnv;
    return `copy-assets|${target}|${params.sourceRoot}|${params.targetRoot || params.sourceRoot}`;
  },

  async buildRetry(params, failedItems, { reportPath }) {
    const csvPath = reportPath('retry-inventory.csv');
    const sources = Array.from(new Set(failedItems.map((item) => item.source).filter(Boolean)));
    await writeCsvFile(csvPath, ['source_path'], sources.map((source) => [source]));
    // resume=false: itens que subiram mas nao publicaram estao no registro de
    // retomada e seriam pulados sem passar pela publicacao
    return { ...params, inputCsv: csvPath, legacyProgressCsv: '', resume: false, ...retryPublishParams(params) };
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const sourceRoot = normalizeDamPath(params.sourceRoot);
    const targetRoot = params.targetRoot ? normalizeDamPath(params.targetRoot) : sourceRoot;
    const concurrency = params.concurrency;
    const listConcurrency = params.listConcurrency;
    const maxFiles = params.maxFiles > 0 ? params.maxFiles : Infinity;
    const ignorePaths = (params.ignorePaths || []).map(normalizeDamPath);

    const source = ctx.client('sourceEnv', { timeoutMs: 30000, minDelayMs: 3000 });
    const target = ctx.client('targetEnv', { timeoutMs: 30000, minDelayMs: 3000 });
    const publisher = createPublisher(ctx, target, params);

    ctx.plan([
      { key: 'list', label: 'Leitura da origem' },
      { key: 'folders', label: 'Estrutura no destino' },
      { key: 'copy', label: 'Cópia dos arquivos' },
      ...(params.publish ? [PUBLISH_STEP] : [])
    ]);

    ctx.log.section('Cópia de assets entre ambientes');
    ctx.log.kv('Origem', `${source.name} (${source.url})`);
    ctx.log.kv('Destino', `${target.name} (${target.url})`);
    ctx.log.kv('Source root', sourceRoot);
    ctx.log.kv('Target root', targetRoot);
    ctx.log.kv('Upload concorrência', concurrency);
    ctx.log.kv('Leitura concorrência', listConcurrency);
    ctx.log.kv('Sobrescrever', params.overwrite ? 'sim' : 'não');
    ctx.log.kv('Limite de envios', Number.isFinite(maxFiles) ? maxFiles : 'sem limite');
    if (ignorePaths.length) ctx.log.kv('Paths ignorados', ignorePaths.join(', '));

    if (params.legacyProgressCsv) {
      const legacyTargets = loadLegacyProgress(params.legacyProgressCsv);
      let imported = 0;
      for (const targetPath of legacyTargets) {
        if (!ctx.completed.has(targetPath)) {
          ctx.checkpoint(targetPath);
          imported += 1;
        }
      }
      ctx.log.kv('Progresso legado importado', `${imported} novo(s) de ${legacyTargets.length} (${params.legacyProgressCsv})`);
    }

    // ── Etapa 1
    ctx.log.section('Etapa 1/3 - Leitura da árvore na origem');
    ctx.phase('list');
    let tree;
    if (params.inputCsv) {
      ctx.log.info(`Usando inventário de assets de: ${params.inputCsv}`);
      const assets = loadInventory(params.inputCsv);
      tree = { assets, folders: deriveFoldersFromAssets(assets, sourceRoot) };
    } else {
      tree = await listSourceTree(ctx, source, sourceRoot, listConcurrency, ignorePaths);
    }
    tree = {
      folders: tree.folders.filter((folder) => !isIgnoredPath(folder, ignorePaths)),
      assets: tree.assets.filter((asset) => !isIgnoredPath(asset, ignorePaths))
    };
    ctx.log.kv('Pastas encontradas', tree.folders.length);
    ctx.log.kv('Assets encontrados', tree.assets.length);
    if (ctx.completed.size > 0) ctx.log.kv('Já copiados (histórico)', ctx.completed.size);

    if (ctx.stopping) return { outcome: 'stopped' };

    // ── Etapa 2
    ctx.log.section('Etapa 2/3 - Garantindo estrutura no destino');
    ctx.phase('folders', { total: tree.folders.length });
    const ensureFolder = target.createFolderEnsurer({ basePath: '/content/dam', primaryType: 'sling:Folder' });
    const folderLimiter = createConcurrencyLimiter(listConcurrency);
    ctx.onStop(() => folderLimiter.stop());
    let foldersDone = 0;
    let lastFolderLog = 0;

    await Promise.all(tree.folders.map((sourceFolder) => folderLimiter.run(async () => {
      await ensureFolder(toTargetPath(sourceFolder, sourceRoot, targetRoot));
      foldersDone += 1;
      ctx.progress({ done: foldersDone });
      if (Date.now() - lastFolderLog > HEARTBEAT_MS || foldersDone === tree.folders.length) {
        lastFolderLog = Date.now();
        ctx.log.info(`Pastas garantidas: ${foldersDone}/${tree.folders.length}`);
      }
    })));

    if (ctx.stopping) return { outcome: 'stopped' };
    ctx.log.info('Estrutura de pastas garantida no destino.');

    // ── Etapa 3
    ctx.log.section('Etapa 3/3 - Cópia dos arquivos');
    const pending = tree.assets.filter((assetPath) => !ctx.completed.has(toTargetPath(assetPath, sourceRoot, targetRoot)));
    const alreadyDone = tree.assets.length - pending.length;
    if (alreadyDone > 0) ctx.log.info(`Pulando ${alreadyDone} asset(s) já registrados como copiados.`);

    ctx.phase('copy', { total: pending.length });
    const counters = { copiados: 0, ignorados: alreadyDone, falhas: 0 };
    const failures = [];
    ctx.progress({ done: 0, counters });

    const limiter = createConcurrencyLimiter(concurrency);
    ctx.onStop(() => limiter.stop());
    let processed = 0;
    let limitReached = false;
    let lastLog = 0;

    await Promise.all(pending.map((sourceAssetPath) => limiter.run(async () => {
      const targetAssetPath = toTargetPath(sourceAssetPath, sourceRoot, targetRoot);

      if (counters.copiados >= maxFiles) {
        if (!limitReached) {
          limitReached = true;
          ctx.log.warn(`Limite de ${params.maxFiles} envio(s) atingido. Parando novos envios (em andamento serão concluidos)...`);
          limiter.stop();
        }
        return;
      }

      try {
        if (!params.overwrite && await target.assetExists(targetAssetPath, { strict: true })) {
          counters.ignorados += 1;
          ctx.checkpoint(targetAssetPath);
          ctx.item({ status: 'skipped', source: sourceAssetPath, target: targetAssetPath, detail: 'já existe no destino' });
          publisher.enqueue(targetAssetPath, { source: sourceAssetPath }, { skipped: true });
          return;
        }

        const buffer = await source.downloadAsset(sourceAssetPath);
        const lastSlash = targetAssetPath.lastIndexOf('/');
        await target.uploadBinary(targetAssetPath.slice(0, lastSlash), targetAssetPath.slice(lastSlash + 1), buffer);

        counters.copiados += 1;
        ctx.checkpoint(targetAssetPath);
        ctx.item({ status: 'success', source: sourceAssetPath, target: targetAssetPath, detail: `${buffer.length} bytes` });
        ctx.log.debug(`Copiado: ${sourceAssetPath} -> ${targetAssetPath}`);
        publisher.enqueue(targetAssetPath, { source: sourceAssetPath });
      } catch (error) {
        counters.falhas += 1;
        failures.push([sourceAssetPath, targetAssetPath, error.message]);
        ctx.item({ status: 'failed', source: sourceAssetPath, target: targetAssetPath, detail: error.message });
        ctx.log.error(`Falha: ${sourceAssetPath} | ${error.message}`);
      } finally {
        processed += 1;
        ctx.progress({ done: processed, counters });
        if (Date.now() - lastLog > HEARTBEAT_MS || processed === pending.length) {
          lastLog = Date.now();
          ctx.log.info(`Progresso cópia | ${processed}/${pending.length} | copiados=${counters.copiados} | ignorados=${counters.ignorados} | falhas=${counters.falhas}`);
        }
      }
    })));

    await publisher.finish();

    ctx.log.section(ctx.stopping ? 'Resumo (execução interrompida)' : 'Resumo final');
    ctx.log.kv('Assets totais na origem', tree.assets.length);
    ctx.log.kv('Copiados', counters.copiados);
    ctx.log.kv('Ignorados (já existem/já copiados)', counters.ignorados);
    ctx.log.kv('Falhas', counters.falhas);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    if (failures.length > 0) {
      const csvPath = await writeCsvFile(ctx.reportPath('copy-failures.csv'), ['source_path', 'target_path', 'error'], failures);
      ctx.artifact({ label: 'Falhas da cópia', path: csvPath, kind: 'failures' });
      ctx.log.kv('CSV de falhas', csvPath);
    }

    if (ctx.stopping || limitReached) {
      ctx.log.kv('Não iniciados nesta execução', pending.length - processed);
      ctx.log.info('Execute novamente com os mesmos parametros para continuar de onde parou.');
    }

    ctx.summary({
      cards: [
        { label: 'Assets na origem', value: tree.assets.length },
        { label: 'Copiados', value: counters.copiados, tone: 'success' },
        { label: 'Ignorados', value: counters.ignorados, tone: 'muted' },
        { label: 'Falhas', value: counters.falhas, tone: counters.falhas ? 'danger' : 'muted' },
        ...(limitReached ? [{ label: 'Pendentes (limite)', value: pending.length - processed, tone: 'warning' }] : []),
        ...publisher.summaryCards()
      ]
    });

    return { outcome: counters.falhas > 0 || limitReached || publisher.failedCount > 0 ? 'warning' : 'success' };
  }
};
