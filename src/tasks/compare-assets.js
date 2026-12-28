'use strict';

const path = require('path');
const { createConcurrencyLimiter } = require('../core/limiter');
const { readTable, getFirstNonEmptyValue, writeCsvFile } = require('../core/csv');
const { formatDuration, parseTableDate } = require('../core/util');
const { normalizeDamPath, splitChildren } = require('../core/dam');
const { createAssetLocator, MATCH_RULES } = require('../core/asset-locator');
const { _internals: { buildUploadFileName } } = require('./fund-documents');

const OLD_BASE = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
const NEW_BASE = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds/NewFund175';

function extractRecords(filePath, downloadsRoot) {
  const { rows, headers } = readTable(filePath);
  const sourceName = path.basename(filePath);
  const headerLine = headers.join(';').toUpperCase();
  const isNewFundFile = sourceName.toUpperCase().includes('NEWFUNDO175') || headerLine.includes('FUNDO175_ID');
  const records = [];

  rows.forEach((row, index) => {
    const docCaminho = getFirstNonEmptyValue(row, ['doc_caminho', 'fdo_c_path', 'caminho']);
    const fundoId = isNewFundFile
      ? getFirstNonEmptyValue(row, ['fundo175_id', 'fdo_n_id', 'fdo_fun_n_id', 'fundo_id'])
      : getFirstNonEmptyValue(row, ['fdo_n_id', 'fundo175_id', 'fdo_fun_n_id', 'fundo_id']);
    const categoriaId = getFirstNonEmptyValue(row, ['fdo_dca_n_id', 'categoria_id']);
    const docDataReferencia = getFirstNonEmptyValue(row, ['fdo_d_datereference', 'doc_data_referecia', 'doc_data_referencia', 'doc_dt_referencia']);
    const createdAt = parseTableDate(getFirstNonEmptyValue(row, ['fdo_d_create', 'doc_created', 'doc_dt_criacao']));
    const csvArquivo = getFirstNonEmptyValue(row, ['arquivo', 'file_name', 'filename']);

    if (!docCaminho || !fundoId || !categoriaId) return;

    const isNewFundDoc = isNewFundFile || docCaminho.includes('/Fund175/') || row.fundo175_id !== undefined;
    let fileName;
    try {
      fileName = path.posix.basename(decodeURIComponent(docCaminho));
    } catch {
      fileName = path.posix.basename(docCaminho);
    }
    const uploadFileName = docDataReferencia ? buildUploadFileName(fileName, docDataReferencia) : (csvArquivo || fileName);
    const baseDam = isNewFundDoc ? NEW_BASE : OLD_BASE;
    const relFolder = isNewFundDoc ? `funds/NewFund175/${fundoId}/${categoriaId}` : `funds/${fundoId}/${categoriaId}`;
    const localDir = path.join(downloadsRoot, isNewFundDoc ? 'newfund175' : 'oldfunds', fundoId, categoriaId);
    // folder usa FDO_N_ID nos fundos antigos (regra do upload); fundFolder usa o ID do
    // fundo (FDO_FUN_N_ID, o mesmo de FDO_C_PATH), layout de parte do que ja esta no AEM
    const fundFolderId = isNewFundDoc ? fundoId : (getFirstNonEmptyValue(row, ['fdo_fun_n_id']) || fundoId);

    records.push({
      sourceCsv: sourceName,
      lineNumber: index + 2,
      fundoId,
      categoriaId,
      docCaminho,
      fileName,
      uploadFileName,
      createdAt,
      referenceDate: parseTableDate(docDataReferencia),
      docId: getFirstNonEmptyValue(row, isNewFundFile ? ['doc_id', 'fdo_n_id'] : ['fdo_n_id', 'doc_id']),
      docIdLabel: isNewFundFile ? 'DOC_ID' : 'FDO_N_ID',
      folder: `${baseDam}/${fundoId}/${categoriaId}`,
      fundFolder: `${baseDam}/${fundFolderId}/${categoriaId}`,
      aemPath: `${baseDam}/${fundoId}/${categoriaId}/${uploadFileName}`,
      relativePath: `${relFolder}/${uploadFileName}`,
      localPath: path.join(localDir, uploadFileName)
    });
  });

  return records;
}

module.exports = {
  id: 'compare-assets',
  name: 'Comparar planilhas × AEM',
  category: 'Fundos',
  legacy: 'compare-aem-assets.js, run-compare-assets.sh',
  description: 'Lê as planilhas de documentos (SBFDO_FUNDDOCUMENT, TB_NEWFUNDO175_DOCUMENTO...), calcula a pasta esperada de cada arquivo no DAM e verifica quais estão faltando. Aceita o arquivo com o nome da tabela ou com o sufixo _d=DD-MM-AAAA da subida. Gera o CSV de faltantes usado por "Enviar faltantes".',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true },
    { key: 'files', type: 'files', label: 'Planilhas de documentos', required: true, filters: [{ name: 'Planilhas', extensions: ['csv', 'xlsx'] }] },
    { key: 'concurrency', type: 'number', label: 'Requisições em paralelo', default: 20, min: 1 },
    { key: 'fullScan', type: 'boolean', label: 'Varrer a pasta DAM inteira antes de checar', default: false, advanced: true, help: 'Desligado: lista só as pastas que aparecem nas planilhas. Ligar só para pastas pequenas: a raiz de funds costuma estourar o timeout.' },
    { key: 'damPath', type: 'damPath', label: 'Pasta DAM a varrer (varredura completa)', default: OLD_BASE, advanced: true },
    { key: 'listTimeoutSeconds', type: 'number', label: 'Timeout de leitura de pasta (s)', default: 180, min: 10, advanced: true },
    { key: 'downloadsRoot', type: 'folder', label: 'Raiz dos downloads locais', help: 'Usada para montar local_path no CSV de faltantes. Vazio = <pasta de dados>/downloads.', advanced: true }
  ],

  title(params, envNames) {
    return `${(params.files || []).map((f) => path.basename(f)).join(', ')} × ${envNames.env || '?'}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const client = ctx.client('env', { maxAttempts: 3, timeoutMs: (params.listTimeoutSeconds || 180) * 1000, minDelayMs: 2000 });
    const damPath = normalizeDamPath(params.damPath || OLD_BASE);
    const concurrency = params.concurrency;
    const downloadsRoot = params.downloadsRoot || ctx.dirs.downloads;

    ctx.plan([
      { key: 'extract', label: 'Extração das planilhas' },
      ...(params.fullScan ? [{ key: 'crawl', label: 'Varredura do AEM' }] : []),
      { key: 'check', label: 'Checagem de presença' }
    ]);

    ctx.log.section('Configuração');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Varredura completa', params.fullScan ? damPath : 'não (só pastas das planilhas)');
    ctx.log.kv('Concorrencia', concurrency);
    ctx.log.kv('Planilhas', params.files.map((f) => path.basename(f)).join(', '));

    ctx.log.section('Etapa 1/3 - Extração de registros');
    ctx.phase('extract');
    let allRecords = [];
    for (const file of params.files) {
      const records = extractRecords(file, downloadsRoot);
      ctx.log.info(`${path.basename(file)}: ${records.length} registro(s) validos`);
      allRecords = allRecords.concat(records);
    }
    const uniqueRecords = Array.from(new Map(allRecords.map((rec) => [rec.aemPath, rec])).values());
    ctx.log.kv('Total de registros', allRecords.length);
    ctx.log.kv('Assets únicos a verificar', uniqueRecords.length);

    const locator = createAssetLocator(client, { log: ctx.log });
    let assetsMapped = 0;
    const visited = new Set();
    const crawlLimit = createConcurrencyLimiter(concurrency);
    ctx.onStop(() => crawlLimit.stop());
    let folders = 0;

    async function walk(folderPath) {
      if (visited.has(folderPath)) return;
      visited.add(folderPath);

      const children = await crawlLimit.run(async () => {
        folders += 1;
        try {
          const result = await client.listFolder(folderPath, 1);
          if (!result.payload) return [];
          const split = splitChildren(result.payload, folderPath);
          locator.seedFolder(folderPath, split.assets);
          assetsMapped += split.assets.length;
          ctx.progress({ done: folders, counters: { pastas: folders, assets_mapeados: assetsMapped } });
          return split.folders;
        } catch (error) {
          ctx.log.warn(`Falha ao listar ${folderPath}: ${error.message}`);
          return [];
        }
      });

      if (Array.isArray(children) && children.length) {
        await Promise.all(children.map((child) => walk(child)));
      }
    }

    if (params.fullScan) {
      ctx.log.section('Etapa 2/3 - Varredura da estrutura no AEM');
      ctx.phase('crawl');
      await walk(damPath);
      ctx.log.info(`Varredura concluida. Pastas=${folders} | assets mapeados=${assetsMapped}`);
      if (ctx.stopping) return { outcome: 'stopped' };
    } else {
      ctx.log.info(`Pastas a listar (das planilhas): ${new Set(uniqueRecords.map((rec) => rec.folder)).size}`);
    }

    ctx.log.section('Etapa 3/3 - Checagem de presença');
    ctx.log.info('Regra: nome da tabela; se não achar, nome com _d= da data da tabela; se não achar, qualquer _d=DD-MM-AAAA com o mesmo nome base.');
    ctx.phase('check', { total: uniqueRecords.length });
    const missing = [];
    const foundWithOtherName = [];
    const unverified = [];
    let existing = 0;
    let processed = 0;
    let lastLog = 0;
    const checkLimit = createConcurrencyLimiter(concurrency);
    ctx.onStop(() => checkLimit.stop());

    await Promise.all(uniqueRecords.map((rec) => checkLimit.run(async () => {
      // Pastas fora da varredura sao listadas sob demanda (uma vez cada)
      const match = await locator.locate(rec.folder, rec.fileName, rec.uploadFileName);
      if (match?.unknown) {
        // Nao deu para listar a pasta: nao afirma que falta
        unverified.push({ rec, error: match.error });
        ctx.item({ status: 'failed', stage: 'verificacao', source: rec.docCaminho, target: rec.aemPath, detail: `não verificado: falha ao listar a pasta (${match.error})`, data: rec });
      } else if (match) {
        existing += 1;
        if (match.rule !== MATCH_RULES.table) {
          foundWithOtherName.push({ rec, match });
          ctx.item({ status: 'success', source: rec.fileName, target: match.path, detail: `encontrado pelo ${match.rule}`, data: { ...rec, matchedName: match.name } });
        }
      } else {
        missing.push(rec);
        ctx.item({ status: 'missing', source: rec.docCaminho, target: rec.aemPath, detail: `${rec.sourceCsv} linha ${rec.lineNumber}`, data: rec });
      }
      processed += 1;
      ctx.progress({ done: processed, counters: { presentes: existing, com_data_no_nome: foundWithOtherName.length, faltantes: missing.length, nao_verificados: unverified.length } });
      if (Date.now() - lastLog > 5000 || processed === uniqueRecords.length) {
        lastLog = Date.now();
        ctx.log.info(`Verificacao ${processed}/${uniqueRecords.length} | presentes=${existing} (com nome diferente da tabela: ${foundWithOtherName.length}) | faltantes=${missing.length}`);
      }
    })));

    if (unverified.length > 0) {
      const unverifiedPath = await writeCsvFile(
        ctx.reportPath('nao-verificados.csv'),
        ['fonte_csv', 'linha', 'fundo_id', 'categoria_id', 'doc_caminho', 'aem_path', 'erro'],
        unverified.map(({ rec, error }) => [rec.sourceCsv, rec.lineNumber, rec.fundoId, rec.categoriaId, rec.docCaminho, rec.aemPath, error])
      );
      ctx.artifact({ label: `Não verificados, falha ao listar a pasta (${unverified.length})`, path: unverifiedPath, kind: 'report' });
      ctx.log.warn(`${unverified.length} registro(s) não verificados porque a listagem da pasta falhou. Rode de novo com menos requisições em paralelo.`);
    }

    if (foundWithOtherName.length > 0) {
      const matchesPath = await writeCsvFile(
        ctx.reportPath('encontrados-com-nome-diferente.csv'),
        ['fonte_csv', 'linha', 'fundo_id', 'categoria_id', 'arquivo_tabela', 'arquivo_aem', 'regra', 'aem_path'],
        foundWithOtherName.map(({ rec, match }) => [rec.sourceCsv, rec.lineNumber, rec.fundoId, rec.categoriaId, rec.fileName, match.name, match.rule, match.path])
      );
      ctx.artifact({ label: `Encontrados com nome diferente da tabela (${foundWithOtherName.length})`, path: matchesPath, kind: 'report' });
    }

    const outPath = await writeCsvFile(
      ctx.reportPath('missing-in-aem.csv'),
      ['fonte_csv', 'linha', 'fundo_id', 'categoria_id', 'doc_caminho', 'arquivo_upload', 'local_path', 'relative_path', 'aem_path'],
      missing.map((r) => [r.sourceCsv, r.lineNumber, r.fundoId, r.categoriaId, r.docCaminho, r.uploadFileName, r.localPath, r.relativePath, r.aemPath])
    );
    ctx.artifact({ label: `Faltantes no AEM (${missing.length})`, path: outPath, kind: 'missing' });

    ctx.log.section('Resumo final');
    ctx.log.kv('Total verificado', uniqueRecords.length);
    ctx.log.kv('Presentes no AEM', existing);
    ctx.log.kv('  com nome diferente da tabela', foundWithOtherName.length);
    ctx.log.kv('FALTANTES no AEM', missing.length);
    ctx.log.kv('Não verificados (erro ao listar)', unverified.length);
    ctx.log.kv('Relatório de faltantes', outPath);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    ctx.summary({
      cards: [
        { label: 'Verificados', value: uniqueRecords.length },
        { label: 'Presentes', value: existing, tone: 'success' },
        { label: 'Presentes com _d= no nome', value: foundWithOtherName.length, tone: 'muted' },
        { label: 'Faltantes', value: missing.length, tone: missing.length ? 'warning' : 'muted' },
        { label: 'Não verificados', value: unverified.length, tone: unverified.length ? 'danger' : 'muted' }
      ]
    });

    return { outcome: unverified.length ? 'warning' : 'success' };
  },

  _internals: { extractRecords, OLD_BASE, NEW_BASE }
};
