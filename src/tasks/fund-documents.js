'use strict';

const fs = require('fs');
const path = require('path');
const { createConcurrencyLimiter } = require('../core/limiter');
const { readTable, getFirstNonEmptyValue, normalizeCsvValue, writeCsvFile } = require('../core/csv');
const { downloadFile, encodePathSegments } = require('../core/http-download');
const { retryWithBackoff } = require('../core/aem-client');
const { createAssetLocator } = require('../core/asset-locator');
const { PUBLISH_PARAMS, PUBLISH_STEP, createPublisher, retryPublishParams } = require('../core/publisher');
const { formatDuration, parseTableDate } = require('../core/util');

const PROFILES = {
  oldfunds: {
    label: 'Fundos antigos (SBFDO_FUNDDOCUMENT)',
    damBasePath: '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds'
  },
  newfund175: {
    label: 'NewFund175 (TB_NEWFUNDO175_DOCUMENTO)',
    damBasePath: '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds/NewFund175'
  }
};

// DD-MM-AAAA do sufixo _d= (aceita AAAA-MM-DD, DD/MM/AAAA e serial do Excel)
function formatDocReferenceDate(value) {
  const parsed = parseTableDate(normalizeCsvValue(value));
  if (parsed === null) return '';
  const date = new Date(parsed);
  return `${String(date.getUTCDate()).padStart(2, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${date.getUTCFullYear()}`;
}

function buildUploadFileName(originalFileName, docDataReferencia) {
  const dateSuffix = formatDocReferenceDate(docDataReferencia);
  if (!dateSuffix) return originalFileName;
  const parsedName = path.parse(originalFileName);
  return `${parsedName.name}_d=${dateSuffix}${parsedName.ext}`;
}

// Aceita as colunas de SBFDO_FUNDDOCUMENT, TB_NEWFUNDO175_DOCUMENTO, das
// consultas avulsas e dos CSVs de falha gerados pelo proprio app.
function validateAndNormalizeRows(rows) {
  const issues = [];
  const valid = [];

  rows.forEach((row, index) => {
    const lineNumber = index + 2;
    const docCaminho = getFirstNonEmptyValue(row, ['FDO_C_PATH', 'DOC_CAMINHO', 'doc_caminho', 'caminho']);
    const fundoId = getFirstNonEmptyValue(row, ['FDO_N_ID', 'FUNDO175_ID', 'FDO_FUN_N_ID', 'fundo_id', 'fundo175_id']);
    const registroId = getFirstNonEmptyValue(row, ['FDO_FUN_N_ID', 'registro_id']);
    const categoriaId = getFirstNonEmptyValue(row, ['FDO_DCA_N_ID', 'CATEGORIA_ID', 'categoria_id']);
    const docDataReferencia = getFirstNonEmptyValue(row, ['FDO_D_DATEREFERENCE', 'DOC_DATA_REFERECIA', 'DOC_DATA_REFERENCIA', 'DOC_DT_REFERENCIA']);
    const csvArquivo = getFirstNonEmptyValue(row, ['arquivo_upload', 'arquivo', 'file_name', 'filename']);
    // CSV de faltantes do "Comparar planilhas × AEM": destino e arquivo local ja calculados
    const aemPath = getFirstNonEmptyValue(row, ['aem_path']).replace(/\/+$/, '');
    const localPath = getFirstNonEmptyValue(row, ['local_path']);

    const missing = [];
    if (!docCaminho) missing.push('FDO_C_PATH/DOC_CAMINHO');
    if (!fundoId) missing.push('FDO_N_ID/FUNDO175_ID');
    if (!categoriaId) missing.push('FDO_DCA_N_ID/CATEGORIA_ID');
    if (missing.length > 0) {
      issues.push({ lineNumber, reason: `Colunas ausentes ou vazias: ${missing.join(', ')}` });
      return;
    }

    let fileName;
    try {
      fileName = path.posix.basename(decodeURIComponent(docCaminho));
    } catch {
      fileName = path.posix.basename(docCaminho);
    }
    const uploadFileName = aemPath
      ? path.posix.basename(aemPath)
      : docDataReferencia
        ? buildUploadFileName(fileName, docDataReferencia)
        : (csvArquivo || fileName);

    valid.push({ lineNumber, docCaminho, fundoId, registroId, categoriaId, docDataReferencia, fileName, uploadFileName, aemPath, localPath });
  });

  return { valid, issues };
}

// Perfil de uma planilha pelo nome ou pelas colunas (mesma regra do comparar)
function detectProfile(filePath, headers = []) {
  const name = path.basename(filePath).toUpperCase();
  const headerLine = headers.join(';').toUpperCase();
  return name.includes('NEWFUNDO175') || headerLine.includes('FUNDO175_ID') ? 'newfund175' : 'oldfunds';
}

// Aceita o valor antigo (um caminho) e o novo (lista de caminhos)
function spreadsheetList(value) {
  return (Array.isArray(value) ? value : [value]).filter(Boolean);
}

async function statIfExists(filePath) {
  try {
    return await fs.promises.stat(filePath);
  } catch {
    return null;
  }
}

async function resolveLocalAssetPath(localFundDir, fileName, uploadFileName) {
  const targetPath = path.join(localFundDir, uploadFileName);
  const targetStat = await statIfExists(targetPath);
  if (targetStat?.isFile() && targetStat.size > 0) {
    return { localFilePath: targetPath, reused: true, copiedFrom: null };
  }

  if (uploadFileName !== fileName) {
    const originalPath = path.join(localFundDir, fileName);
    const originalStat = await statIfExists(originalPath);
    if (originalStat?.isFile() && originalStat.size > 0) {
      await fs.promises.copyFile(originalPath, targetPath);
      return { localFilePath: targetPath, reused: true, copiedFrom: originalPath };
    }
  }

  return { localFilePath: targetPath, reused: false, copiedFrom: null };
}

module.exports = {
  id: 'fund-documents',
  name: 'Documentos de fundos (planilha → AEM)',
  category: 'Fundos',
  legacy: 'download-and-upload-oldfunds.js, download-and-upload-newfund175.js, download-and-upload-oldfunds-errors.js',
  description: 'Lê a planilha (CSV/XLSX) de documentos, baixa cada arquivo do portal de origem e sobe no DAM em {base}/{fundo}/{categoria}/, com sufixo _d=DD-MM-AAAA quando houver data de referência. Verifica no AEM antes de baixar: o que já existe é pulado sem download. Reaproveita downloads locais. Aceita como planilha o CSV de faltantes de um "Comparar planilhas × AEM" já feito.',
  PROFILES,
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM (destino)', required: true },
    {
      key: 'profile',
      type: 'select',
      label: 'Perfil',
      default: 'auto',
      help: 'Automático: cada planilha usa o perfil pelo nome ou pelas colunas (NEWFUNDO175 / FUNDO175_ID = NewFund175; senão, fundos antigos).',
      options: [
        { value: 'auto', label: 'Automático (pela planilha)' },
        ...Object.entries(PROFILES).map(([value, profile]) => ({ value, label: profile.label }))
      ]
    },
    {
      key: 'spreadsheet',
      type: 'files',
      label: 'Planilhas de documentos',
      required: true,
      help: 'Uma ou mais (CSV/XLSX). Linhas repetidas entre planilhas (mesmo caminho de origem) são processadas uma vez. Atalho: escolha o CSV "Faltantes no AEM" de um Comparar planilhas × AEM já feito para processar só o que falta.',
      filters: [{ name: 'Planilhas', extensions: ['csv', 'xlsx', 'xls'] }],
      artifactKinds: ['missing', 'fund-failures']
    },
    {
      key: 'mode',
      type: 'select',
      label: 'Modo',
      default: 'both',
      options: [
        { value: 'both', label: 'Download + upload' },
        { value: 'download', label: 'Apenas download' },
        { value: 'upload', label: 'Apenas upload (arquivos já baixados)' }
      ]
    },
    { key: 'concurrency', type: 'number', label: 'Operações em paralelo', default: 5, min: 1 },
    { key: 'sourceBaseUrl', type: 'text', label: 'URL base de origem dos documentos', default: 'https://bemdtvm.bradesco', advanced: true },
    { key: 'damBasePath', type: 'damPath', label: 'Pasta base no DAM', help: 'Vazio = padrão do perfil de cada planilha. Preenchido = vale para todas.', placeholder: PROFILES.oldfunds.damBasePath, advanced: true },
    { key: 'downloadDir', type: 'folder', label: 'Pasta local de downloads', help: 'Vazio = <pasta de dados>/downloads/<perfil>.', advanced: true },
    { key: 'rejectUnauthorized', type: 'boolean', label: 'Validar certificado SSL da origem', default: false, advanced: true },
    ...PUBLISH_PARAMS
  ],

  title(params, envNames) {
    const files = spreadsheetList(params.spreadsheet).map((file) => path.basename(file));
    const label = params.profile === 'auto' ? 'Fundos' : (PROFILES[params.profile]?.label || params.profile);
    return `${label}: ${files.length > 2 ? `${files.slice(0, 2).join(', ')} +${files.length - 2}` : files.join(', ')} → ${envNames.env || '?'}`;
  },

  async buildRetry(params, failedItems, { reportPath }) {
    const csvPath = reportPath('fund-retry.csv');
    const rows = failedItems.map((item) => {
      const data = item.data || {};
      return [data.sourceFile || '', data.fundoId, data.categoriaId, data.docCaminho, data.uploadFileName, data.aemPath || item.target || '', data.localPath || '', item.stage, item.detail];
    });
    await writeCsvFile(csvPath, ['planilha', 'fundo_id', 'categoria_id', 'doc_caminho', 'arquivo_upload', 'aem_path', 'local_path', 'etapa', 'motivo'], rows);
    return { ...params, spreadsheet: [csvPath], ...retryPublishParams(params) };
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const spreadsheets = spreadsheetList(params.spreadsheet);
    const autoProfile = !PROFILES[params.profile];
    const customBase = (params.damBasePath || '').replace(/\/+$/, '');
    const baseOf = (profileKey) => customBase || PROFILES[profileKey].damBasePath;
    const downloadDirOf = (profileKey) => params.downloadDir || path.join(ctx.dirs.downloads, profileKey);
    // Pastas acima desta base ja existem; NewFund175 fica dentro da base dos fundos antigos
    const ensureBase = customBase || PROFILES[params.profile === 'newfund175' ? 'newfund175' : 'oldfunds'].damBasePath;
    const sourceBaseUrl = String(params.sourceBaseUrl || 'https://bemdtvm.bradesco').replace(/\/+$/, '');
    const downloadOnly = params.mode === 'download';
    const uploadOnly = params.mode === 'upload';
    const concurrency = params.concurrency;
    const client = downloadOnly ? null : ctx.client('env', { timeoutMs: 0, minDelayMs: 5000 });

    ctx.plan([
      { key: 'read', label: 'Leitura da planilha' },
      { key: 'process', label: 'Download e upload' },
      ...(params.publish && !downloadOnly ? [PUBLISH_STEP] : [])
    ]);

    ctx.log.section('Configuração');
    ctx.log.kv('Perfil', autoProfile ? 'Automático (pela planilha)' : PROFILES[params.profile].label);
    ctx.log.kv('Planilhas', spreadsheets.length);
    spreadsheets.forEach((file) => ctx.log.info(`  ${file}`));
    if (client) ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('DAM base path', customBase || (autoProfile ? 'padrão do perfil de cada planilha' : PROFILES[params.profile].damBasePath));
    ctx.log.kv('Origem dos documentos', sourceBaseUrl);
    ctx.log.kv('Download dir', params.downloadDir || (autoProfile ? path.join(ctx.dirs.downloads, '<perfil>') : downloadDirOf(params.profile)));
    ctx.log.kv('Concorrencia', concurrency);
    ctx.log.kv('Modo', downloadOnly ? 'APENAS DOWNLOAD' : uploadOnly ? 'APENAS UPLOAD' : 'DOWNLOAD + UPLOAD');

    ctx.log.section('Leitura das planilhas');
    ctx.phase('read');
    const valid = [];
    const issues = [];
    let totalRows = 0;
    for (const file of spreadsheets) {
      const sourceFile = path.basename(file);
      const table = readTable(file);
      const profileKey = autoProfile ? detectProfile(file, table.headers) : params.profile;
      const result = validateAndNormalizeRows(table.rows);
      totalRows += table.rows.length;
      result.valid.forEach((row) => valid.push({ ...row, sourceFile, profile: profileKey }));
      result.issues.forEach((issue) => issues.push({ ...issue, sourceFile }));
      const extra = [table.sheet && `aba "${table.sheet}"`, table.delimiter && `delimitador "${table.delimiter === '\t' ? '\\t' : table.delimiter}"`].filter(Boolean).join(', ');
      ctx.log.info(`${sourceFile}: ${table.rows.length} linha(s), ${result.valid.length} válida(s), ${result.issues.length} com problema | perfil ${PROFILES[profileKey].label}${extra ? ` | ${extra}` : ''}`);
    }
    ctx.log.kv('Linhas nas planilhas', totalRows);
    ctx.log.kv('Linhas válidas', valid.length);
    ctx.log.kv('Linhas com problema', issues.length);
    issues.slice(0, 20).forEach((issue) => ctx.log.warn(`${issue.sourceFile} linha ${issue.lineNumber}: ${issue.reason}`));
    if (issues.length > 20) ctx.log.warn(`... e mais ${issues.length - 20} linhas omitidas.`);

    if (valid.length === 0) {
      ctx.log.error('Nenhuma linha valida encontrada. Encerrando.');
      return { outcome: 'failed', error: 'Nenhuma linha valida nas planilhas' };
    }

    // Mesmo documento em mais de uma planilha: processa uma vez (vale a primeira ocorrencia)
    const uniqueRows = Array.from(valid.reduce((map, row) => (map.has(row.docCaminho) ? map : map.set(row.docCaminho, row)), new Map()).values());
    ctx.log.kv('Arquivos únicos a processar', uniqueRows.length);
    const fromCompare = uniqueRows.filter((row) => row.aemPath).length;
    if (fromCompare) ctx.log.info(`${fromCompare} linha(s) com aem_path (CSV de faltantes do comparar): destino no AEM vem da planilha.`);

    // Destino no AEM e arquivo local de cada linha
    const aemFolderOf = (row) => (row.aemPath ? path.posix.dirname(row.aemPath) : `${baseOf(row.profile)}/${row.fundoId}/${row.categoriaId}`);
    const localDirOf = (row) => (row.localPath && !params.downloadDir ? path.dirname(row.localPath) : path.join(downloadDirOf(row.profile), row.fundoId, row.categoriaId));

    const downloadLimit = createConcurrencyLimiter(concurrency);
    const uploadLimit = createConcurrencyLimiter(concurrency);
    ctx.onStop(() => { downloadLimit.stop(); uploadLimit.stop(); });
    const ensureFolder = client ? client.createFolderEnsurer({ basePath: ensureBase }) : null;
    const locator = client ? createAssetLocator(client, { log: ctx.log }) : null;
    const publisher = createPublisher(ctx, client, downloadOnly ? { ...params, publish: false } : params, { itemData: (meta) => meta.row });

    const counters = { baixados: 0, reutilizados: 0, falha_download: 0, enviados: 0, falha_upload: 0, ja_existiam: 0, vazios_ignorados: 0 };
    const failures = [];
    const emptyFiles = [];
    let processed = 0;
    let lastLog = 0;
    const total = uniqueRows.length;

    function tick() {
      processed += 1;
      ctx.progress({ done: processed, counters });
      if (Date.now() - lastLog > 5000 || processed === total) {
        lastLog = Date.now();
        ctx.log.info(`Progresso ${processed}/${total} | baixados=${counters.baixados} | reutilizados=${counters.reutilizados} | falha_download=${counters.falha_download} | enviados=${counters.enviados} | falha_upload=${counters.falha_upload} | ja_existiam=${counters.ja_existiam} | vazios_ignorados=${counters.vazios_ignorados}`);
      }
    }

    // Arquivo de 0 bytes (vazio na origem): o AEM nao aceita e reexecutar nao resolve.
    // Ignora e segue com os demais; sai num CSV proprio para correcao na origem.
    function ignoreEmpty(row, stage, error) {
      counters.vazios_ignorados += 1;
      emptyFiles.push({ ...row, stage, error: error.message });
      ctx.log.warn(`[${stage === 'download' ? 'DL' : 'UP'}] ignorado ${row.sourceFile} linha ${row.lineNumber} | ${error.message}`);
      ctx.item({ status: 'skipped', stage, source: row.docCaminho, target: `${aemFolderOf(row)}/${row.uploadFileName}`, detail: `ignorado: ${error.message}`, data: row });
    }

    function fail(row, stage, error) {
      failures.push({ ...row, stage, error: error.message });
      ctx.item({
        status: 'failed',
        stage,
        source: row.docCaminho,
        target: `${aemFolderOf(row)}/${row.uploadFileName}`,
        detail: error.message,
        data: row
      });
    }

    ctx.log.section('Processamento');
    ctx.phase('process', { total });
    ctx.progress({ done: 0, counters });

    await Promise.all(uniqueRows.map((row) => downloadLimit.run(async () => {
      const { lineNumber, docCaminho, fundoId, categoriaId, fileName, uploadFileName } = row;
      const aemFolderPath = aemFolderOf(row);
      const aemFilePath = `${aemFolderPath}/${uploadFileName}`;
      const downloadUrl = `${sourceBaseUrl}${encodePathSegments(docCaminho)}`;

      ctx.log.debug(`[ROW] linha ${lineNumber} | fundo=${fundoId} | categoria=${categoriaId} | arquivo=${uploadFileName}`);

      // Etapa 0: ja existe no AEM (nome da tabela ou qualquer sufixo _d=)? Pula sem baixar.
      // Se a pasta nao puder ser listada, segue o fluxo normal.
      if (locator) {
        const existing = await locator.locate(aemFolderPath, fileName, uploadFileName);
        if (existing && !existing.unknown) {
          counters.ja_existiam += 1;
          ctx.item({ status: 'skipped', stage: 'verificacao', source: docCaminho, target: existing.path, detail: `já existe no AEM (${existing.rule})`, data: row });
          ctx.log.debug(`[AEM] skip linha ${lineNumber} | já existe: ${existing.path}`);
          publisher.enqueue(existing.path, { source: docCaminho, row }, { skipped: true });
          tick();
          return;
        }
      }

      const localFundDir = localDirOf(row);
      await fs.promises.mkdir(localFundDir, { recursive: true });
      const localAsset = await resolveLocalAssetPath(localFundDir, fileName, uploadFileName);
      const localFilePath = localAsset.localFilePath;
      row.localPath = row.localPath || localFilePath; // vai para o CSV de reexecucao

      // Etapa 1: download
      if (!uploadOnly) {
        if (localAsset.reused) {
          counters.reutilizados += 1;
          ctx.log.debug(localAsset.copiedFrom
            ? `[DL] reuso linha ${lineNumber} | copiado ${localAsset.copiedFrom} -> ${localFilePath}`
            : `[DL] reuso linha ${lineNumber} | já baixado: ${localFilePath}`);
        } else {
          try {
            ctx.log.debug(`[DL] inicio linha ${lineNumber} | ${downloadUrl}`);
            const size = await downloadFile(downloadUrl, localFilePath, { rejectUnauthorized: params.rejectUnauthorized });
            ctx.addBytes(size, 'down');
            counters.baixados += 1;
            ctx.log.debug(`[DL] ok linha ${lineNumber} | ${uploadFileName} | ${(size / 1024).toFixed(1)} KB`);
          } catch (error) {
            if (error.code === 'EMPTY_FILE') {
              ignoreEmpty(row, 'download', error);
              tick();
              return;
            }
            counters.falha_download += 1;
            ctx.log.error(`[DL] falha linha ${lineNumber} | ${downloadUrl} | ${error.message}`);
            fail(row, 'download', error);
            tick();
            return;
          }
        }
      }

      if (downloadOnly) {
        ctx.item({ status: 'success', stage: 'download', source: docCaminho, target: localFilePath, data: row });
        tick();
        return;
      }

      // Etapa 2: upload
      await uploadLimit.run(async () => {
        try {
          const localStat = await statIfExists(localFilePath);
          if (!localStat) {
            throw new Error(`Arquivo local não encontrado: ${localFilePath}`);
          }
          if (localStat.size === 0) {
            throw Object.assign(new Error(`Arquivo local vazio (0 bytes): ${localFilePath}`), { code: 'EMPTY_FILE' });
          }

          await ensureFolder(aemFolderPath);
          ctx.log.debug(`[UP] inicio linha ${lineNumber} | ${localFilePath} -> ${aemFilePath}`);
          await retryWithBackoff(
            () => client.uploadFile(localFilePath, aemFolderPath, uploadFileName),
            { attempts: 5, delayMs: 5000, runtime: ctx, label: `upload ${uploadFileName}` }
          );
          await locator.remember(aemFolderPath, uploadFileName);
          counters.enviados += 1;
          ctx.item({ status: 'success', stage: 'upload', source: docCaminho, target: aemFilePath, data: row });
          publisher.enqueue(aemFilePath, { source: docCaminho, row });
          ctx.log.debug(`[UP] ok linha ${lineNumber} | ${aemFilePath}`);
        } catch (error) {
          if (error.code === 'EMPTY_FILE') {
            ignoreEmpty(row, 'upload', error);
            return;
          }
          counters.falha_upload += 1;
          ctx.log.error(`[UP] falha linha ${lineNumber} | ${localFilePath} | ${error.message}`);
          fail(row, 'upload', error);
        } finally {
          tick();
        }
      });
    })));

    await publisher.finish();

    ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo final');
    ctx.log.kv('Planilhas', spreadsheets.length);
    ctx.log.kv('Total de linhas nas planilhas', totalRows);
    ctx.log.kv('Linhas com dados inválidos', issues.length);
    ctx.log.kv('Arquivos únicos', total);
    ctx.log.kv('Downloads realizados', counters.baixados);
    ctx.log.kv('Reutilizados localmente', counters.reutilizados);
    ctx.log.kv('Falhas de download', counters.falha_download);
    ctx.log.kv('Uploads realizados', counters.enviados);
    ctx.log.kv('Falhas de upload', counters.falha_upload);
    ctx.log.kv('Ignorados (já existem no AEM)', counters.ja_existiam);
    ctx.log.kv('Ignorados (vazios, 0 bytes)', counters.vazios_ignorados);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    if (emptyFiles.length > 0) {
      const emptyPath = await writeCsvFile(
        ctx.reportPath('vazios-na-origem.csv'),
        ['planilha', 'linha', 'fundo_id', 'categoria_id', 'doc_caminho', 'arquivo_upload', 'aem_path', 'etapa', 'motivo'],
        emptyFiles.map((f) => [f.sourceFile, f.lineNumber, f.fundoId, f.categoriaId, f.docCaminho, f.uploadFileName, `${aemFolderOf(f)}/${f.uploadFileName}`, f.stage, f.error])
      );
      ctx.artifact({ label: `Ignorados, vazios na origem (${emptyFiles.length})`, path: emptyPath, kind: 'report' });
      ctx.log.kv('CSV de vazios ignorados', emptyPath);
    }

    if (failures.length > 0) {
      const csvPath = await writeCsvFile(
        ctx.reportPath(autoProfile ? 'falhas-fundos.csv' : `falhas-${params.profile}.csv`),
        ['planilha', 'linha', 'fundo_id', 'categoria_id', 'doc_caminho', 'arquivo_upload', 'aem_path', 'etapa', 'motivo'],
        failures.map((f) => [f.sourceFile, f.lineNumber, f.fundoId, f.categoriaId, f.docCaminho, f.uploadFileName, `${aemFolderOf(f)}/${f.uploadFileName}`, f.stage, f.error])
      );
      ctx.artifact({ label: `Falhas (${failures.length})`, path: csvPath, kind: 'fund-failures' });
      ctx.log.kv('CSV de falhas', csvPath);
      failures.slice(0, 30).forEach((f) => ctx.log.error(`${f.sourceFile} linha ${f.lineNumber} | fundo=${f.fundoId} | ${f.stage} | ${f.uploadFileName} | ${f.error}`));
    } else {
      ctx.log.info('Nenhuma falha registrada.');
    }

    ctx.summary({
      cards: [
        { label: 'Arquivos únicos', value: total },
        { label: 'Baixados', value: counters.baixados },
        { label: 'Reutilizados', value: counters.reutilizados, tone: 'muted' },
        { label: 'Enviados', value: counters.enviados, tone: 'success' },
        { label: 'Já existiam', value: counters.ja_existiam, tone: 'muted' },
        { label: 'Vazios ignorados', value: counters.vazios_ignorados, tone: counters.vazios_ignorados ? 'warning' : 'muted' },
        { label: 'Falhas', value: failures.length, tone: failures.length ? 'danger' : 'muted' },
        { label: 'Linhas inválidas', value: issues.length, tone: issues.length ? 'warning' : 'muted' },
        ...publisher.summaryCards()
      ]
    });

    return { outcome: failures.length || publisher.failedCount ? 'warning' : 'success' };
  },

  // exportado para testes
  _internals: { validateAndNormalizeRows, buildUploadFileName, formatDocReferenceDate, detectProfile }
};
