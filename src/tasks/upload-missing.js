'use strict';

const fs = require('fs');
const path = require('path');
const { createConcurrencyLimiter } = require('../core/limiter');
const { readCsvObjects, getFirstNonEmptyValue, writeCsvFile } = require('../core/csv');
const { normalizeSlashes, getCommonFolderPrefix } = require('../core/dam');
const { formatDuration } = require('../core/util');
const { createAssetLocator } = require('../core/asset-locator');
const { downloadFile, encodePathSegments } = require('../core/http-download');
const { PUBLISH_PARAMS, PUBLISH_STEP, createPublisher, retryPublishParams } = require('../core/publisher');

module.exports = {
  id: 'upload-missing',
  name: 'Enviar faltantes (CSV → AEM)',
  category: 'Fundos',
  legacy: 'upload-missing-assets.js',
  description: 'Sobe para o AEM cada arquivo listado num CSV com local_path e aem_path (ex.: saída de "Comparar planilhas × AEM"). Se o arquivo não estiver no computador, baixa do portal de origem pelo doc_caminho da planilha. Cria as pastas faltantes e pula o que já existe.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true },
    { key: 'csv', type: 'file', label: 'CSV de faltantes', required: true, filters: [{ name: 'CSV', extensions: ['csv'] }], artifactKinds: ['missing', 'upload-failures'] },
    { key: 'concurrency', type: 'number', label: 'Uploads em paralelo', default: 100, min: 1 },
    { key: 'downloadMissing', type: 'boolean', label: 'Baixar do portal de origem quando o arquivo não estiver no computador', default: true, help: 'Usa a coluna doc_caminho do CSV e salva em local_path antes de subir.' },
    { key: 'downloadConcurrency', type: 'number', label: 'Downloads em paralelo', default: 10, min: 1, advanced: true },
    { key: 'sourceBaseUrl', type: 'text', label: 'URL base de origem dos documentos', default: 'https://bemdtvm.bradesco', advanced: true },
    { key: 'rejectUnauthorized', type: 'boolean', label: 'Validar certificado SSL da origem', default: false, advanced: true },
    ...PUBLISH_PARAMS
  ],

  title(params, envNames) {
    return `${path.basename(params.csv || '')} → ${envNames.env || '?'}`;
  },

  async buildRetry(params, failedItems, { reportPath }) {
    const csvPath = reportPath('upload-retry.csv');
    await writeCsvFile(
      csvPath,
      ['local_path', 'relative_path', 'aem_path', 'doc_caminho', 'error'],
      failedItems.map((item) => [item.data?.localPath || item.source, item.data?.relativePath || '', item.data?.aemPath || item.target, item.data?.docCaminho || '', item.detail])
    );
    return { ...params, csv: csvPath, ...retryPublishParams(params) };
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const client = ctx.client('env', { timeoutMs: 0, minDelayMs: 3000 });

    ctx.plan([{ key: 'upload', label: 'Download e upload' }, ...(params.publish ? [PUBLISH_STEP] : [])]);
    ctx.log.section('Upload de arquivos faltantes');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('CSV', params.csv);
    ctx.log.kv('Uploads em paralelo', params.concurrency);
    const sourceBaseUrl = String(params.sourceBaseUrl || 'https://bemdtvm.bradesco').replace(/\/+$/, '');
    ctx.log.kv('Baixar ausentes', params.downloadMissing ? `sim, de ${sourceBaseUrl} (${params.downloadConcurrency} em paralelo)` : 'não');

    const { rows: rawRows, headers } = readCsvObjects(params.csv);
    const lowerHeaders = headers.map((header) => header.toLowerCase());
    if (!lowerHeaders.includes('local_path') || !lowerHeaders.includes('aem_path')) {
      throw new Error(`Cabecalho inválido em ${params.csv}. E necessario conter as colunas 'local_path' e 'aem_path'.`);
    }
    const rows = rawRows.map((row) => {
      // Nome original da tabela (sem _d=), quando o CSV traz doc_caminho
      const docCaminho = getFirstNonEmptyValue(row, ['doc_caminho']);
      let tableFileName = '';
      if (docCaminho) {
        try {
          tableFileName = path.posix.basename(decodeURIComponent(docCaminho));
        } catch {
          tableFileName = path.posix.basename(docCaminho);
        }
      }
      return {
        localPath: getFirstNonEmptyValue(row, ['local_path']),
        relativePath: getFirstNonEmptyValue(row, ['relative_path']),
        aemPath: normalizeSlashes(getFirstNonEmptyValue(row, ['aem_path'])),
        docCaminho,
        tableFileName
      };
    });

    const filtered = rows.filter((row) => row.localPath && row.aemPath && path.basename(row.localPath) !== '.DS_Store');
    const uniqueRows = Array.from(new Map(filtered.map((row) => [row.localPath, row])).values());
    const commonPrefix = getCommonFolderPrefix(uniqueRows.map((row) => path.posix.dirname(row.aemPath)));
    const ensureFolder = client.createFolderEnsurer({ basePath: commonPrefix });
    const locator = createAssetLocator(client, { log: ctx.log });
    const publisher = createPublisher(ctx, client, params, { itemData: (meta) => meta.row });

    ctx.log.kv('Linhas no CSV', rows.length);
    ctx.log.kv('Ignorados (.DS_Store/vazios)', rows.length - filtered.length);
    ctx.log.kv('Arquivos para upload', uniqueRows.length);
    ctx.log.kv('Prefixo comum AEM', commonPrefix || '(nenhum)');

    ctx.phase('upload', { total: uniqueRows.length });
    const counters = { enviados: 0, ja_existiam: 0, baixados: 0, falha_download: 0, falhas: 0, ausentes_locais: 0 };
    const downloadLimiter = createConcurrencyLimiter(params.downloadConcurrency || 10);
    ctx.onStop(() => downloadLimiter.stop());

    // Arquivo local: usa o que ja existe (com o nome de upload ou o da tabela);
    // senao baixa do portal pelo doc_caminho. Retorna o caminho local ou lanca.
    async function ensureLocalFile(row) {
      const localPath = path.resolve(row.localPath);
      const stats = await fs.promises.stat(localPath).catch(() => null);
      if (stats?.isFile() && stats.size > 0) return { localPath, downloaded: false };

      if (row.tableFileName && row.tableFileName !== path.basename(localPath)) {
        const original = path.join(path.dirname(localPath), row.tableFileName);
        const originalStats = await fs.promises.stat(original).catch(() => null);
        if (originalStats?.isFile() && originalStats.size > 0) {
          await fs.promises.copyFile(original, localPath);
          return { localPath, downloaded: false };
        }
      }

      if (!params.downloadMissing || !row.docCaminho) {
        const error = new Error(!params.downloadMissing
          ? 'arquivo local ausente (download desligado)'
          : 'arquivo local ausente e o CSV não tem doc_caminho para baixar');
        error.stage = 'local';
        throw error;
      }

      const url = `${sourceBaseUrl}${encodePathSegments(row.docCaminho)}`;
      await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
      // Baixa em .part e so renomeia no fim: download interrompido nao deixa
      // arquivo pela metade que pareceria valido na proxima execucao
      const partPath = `${localPath}.part`;
      const result = await downloadLimiter.run(async () => {
        ctx.log.debug(`[DL] ${url} -> ${localPath}`);
        try {
          const size = await downloadFile(url, partPath, { rejectUnauthorized: params.rejectUnauthorized });
          await fs.promises.rename(partPath, localPath);
          return size;
        } catch (error) {
          await fs.promises.unlink(partPath).catch(() => {});
          throw error;
        }
      });
      if (typeof result !== 'number') {
        const error = new Error('download não iniciado: execução parada');
        error.stage = 'download';
        throw error;
      }
      ctx.addBytes(result, 'down');
      return { localPath, downloaded: true, url };
    }
    const failures = [];
    const limiter = createConcurrencyLimiter(params.concurrency);
    ctx.onStop(() => limiter.stop());
    let processed = 0;
    let lastLog = 0;

    await Promise.all(uniqueRows.map((row) => limiter.run(async () => {
      let stage = 'verificacao';
      try {
        // 1. Ja existe no AEM (nome da tabela ou qualquer sufixo _d=)? Nem baixa.
        const folder = path.posix.dirname(row.aemPath);
        const uploadName = path.posix.basename(row.aemPath);
        const existing = await locator.locate(folder, row.tableFileName || uploadName, uploadName);
        if (existing && !existing.unknown) {
          counters.ja_existiam += 1;
          ctx.item({ status: 'skipped', source: row.localPath, target: existing.path, detail: `já existe no AEM (${existing.rule})`, data: row });
          publisher.enqueue(existing.path, { source: row.localPath, row }, { skipped: true });
          return;
        }

        // 2. Arquivo local (ou download do portal)
        stage = 'download';
        const local = await ensureLocalFile(row);
        if (local.downloaded) {
          counters.baixados += 1;
          ctx.log.debug(`[DL] ok ${local.url}`);
        }

        // 3. Upload
        stage = 'upload';
        await ensureFolder(folder);
        await client.uploadFile(local.localPath, folder, uploadName);
        await locator.remember(folder, uploadName);
        counters.enviados += 1;
        ctx.item({ status: 'success', stage: 'upload', source: row.localPath, target: row.aemPath, detail: local.downloaded ? 'baixado do portal e enviado' : 'enviado do arquivo local', data: row });
        publisher.enqueue(row.aemPath, { source: row.localPath, row });
      } catch (error) {
        const failedStage = error.stage || stage;
        if (failedStage === 'local') counters.ausentes_locais += 1;
        else if (failedStage === 'download') counters.falha_download += 1;
        else counters.falhas += 1;
        failures.push([row.localPath, row.relativePath, row.aemPath, row.docCaminho, failedStage, error.message]);
        ctx.item({ status: 'failed', stage: failedStage, source: row.localPath, target: row.aemPath, detail: error.message, data: row });
        ctx.log.error(`Falha (${failedStage}): ${row.docCaminho || row.localPath} -> ${row.aemPath} | ${error.message}`);
      } finally {
        processed += 1;
        ctx.progress({ done: processed, counters });
        if (Date.now() - lastLog > 5000 || processed === uniqueRows.length) {
          lastLog = Date.now();
          ctx.log.info(`Progresso ${processed}/${uniqueRows.length} | enviados=${counters.enviados} | baixados=${counters.baixados} | ja_existiam=${counters.ja_existiam} | falha_download=${counters.falha_download} | falhas_upload=${counters.falhas} | ausentes=${counters.ausentes_locais}`);
        }
      }
    })));

    await publisher.finish();

    ctx.log.section('Resumo final');
    ctx.log.kv('Enviados', counters.enviados);
    ctx.log.kv('  baixados do portal', counters.baixados);
    ctx.log.kv('Ignorados (já existem)', counters.ja_existiam);
    ctx.log.kv('Falhas de download', counters.falha_download);
    ctx.log.kv('Falhas upload', counters.falhas);
    ctx.log.kv('Ausentes locais', counters.ausentes_locais);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    if (failures.length > 0) {
      const csvPath = await writeCsvFile(ctx.reportPath('upload-failures.csv'), ['local_path', 'relative_path', 'aem_path', 'doc_caminho', 'etapa', 'error'], failures);
      ctx.artifact({ label: `Falhas de upload (${failures.length})`, path: csvPath, kind: 'upload-failures' });
      ctx.log.kv('CSV de falhas', csvPath);
    }

    ctx.summary({
      cards: [
        { label: 'Arquivos', value: uniqueRows.length },
        { label: 'Enviados', value: counters.enviados, tone: 'success' },
        { label: 'Baixados do portal', value: counters.baixados },
        { label: 'Já existiam', value: counters.ja_existiam, tone: 'muted' },
        { label: 'Falhas de download', value: counters.falha_download, tone: counters.falha_download ? 'danger' : 'muted' },
        { label: 'Falhas de upload', value: counters.falhas, tone: counters.falhas ? 'danger' : 'muted' },
        { label: 'Ausentes locais', value: counters.ausentes_locais, tone: counters.ausentes_locais ? 'warning' : 'muted' },
        ...publisher.summaryCards()
      ]
    });

    return { outcome: failures.length || publisher.failedCount ? 'warning' : 'success' };
  }
};
