'use strict';

const path = require('path');
const { createFolderScanner } = require('../core/folder-scanner');
const { readTable, getFirstNonEmptyValue, writeCsvFile } = require('../core/csv');
const { normalizeDamPath } = require('../core/dam');
const { stripDateSuffix } = require('../core/asset-locator');
const { formatDuration, formatBytes, parseTableDate } = require('../core/util');
const { _internals: { buildUploadFileName } } = require('./fund-documents');
const { _internals: { extractRecords, OLD_BASE, NEW_BASE } } = require('./compare-assets');
const { _internals: { publicationStatus } } = require('./publish-assets');
const { _internals: { PUBLICATION_LABEL } } = require('./audit-assets');

const REASONS = {
  inSheet: 'na_planilha',
  otherFolder: 'em_outra_pasta',
  fundNotInSheet: 'fundo_fora_da_planilha',
  categoryNotInSheet: 'categoria_fora_da_planilha',
  fileNotInSheet: 'arquivo_fora_da_planilha',
  outsideStructure: 'fora_da_estrutura'
};

const REASON_LABEL = {
  [REASONS.inSheet]: 'na planilha',
  [REASONS.otherFolder]: 'na planilha, mas em outra pasta',
  [REASONS.fundNotInSheet]: 'fundo não aparece na planilha',
  [REASONS.categoryNotInSheet]: 'fundo na planilha, categoria não',
  [REASONS.fileNotInSheet]: 'pasta na planilha, arquivo não',
  [REASONS.outsideStructure]: 'fora de {fundo}/{categoria}/arquivo'
};

const FUND175_BASE = `${OLD_BASE}/Fund175`;
// Mais especifica primeiro: NewFund175 e Fund175 ficam dentro de funds
const STRUCTURES = [
  { base: NEW_BASE, kind: 'NewFund175' },
  { base: FUND175_BASE, kind: 'Fund175' },
  { base: OLD_BASE, kind: 'oldfunds' }
];

/**
 * Onde o asset esta na estrutura de documentos de fundos:
 *   <funds>/{fundo}/{categoria}/arquivo, <funds>/NewFund175/... ou <funds>/Fund175/...
 * structured=false para qualquer outro formato (arquivo solto na pasta do fundo, subpasta a mais...).
 */
function parseFundPath(assetPath) {
  for (const { base, kind } of STRUCTURES) {
    if (!assetPath.startsWith(`${base}/`)) continue;
    const segments = assetPath.slice(base.length + 1).split('/');
    if (segments.length === 3) {
      return { kind, base, fundoId: segments[0], categoriaId: segments[1], folder: `${base}/${segments[0]}/${segments[1]}`, structured: true };
    }
    return {
      kind,
      base,
      fundoId: segments.length > 1 ? segments[0] : '',
      categoriaId: segments.length > 3 ? segments[1] : '',
      folder: path.posix.dirname(assetPath),
      structured: false
    };
  }
  return { kind: '', base: '', fundoId: '', categoriaId: '', folder: path.posix.dirname(assetPath), structured: false };
}

/**
 * Nome comparavel: sem _d=, sem acento, minusculo, so letras e numeros. Casa os
 * nomes que mudaram na subida: "(20.....pdf" -> "(20-.pdf", ".PDF" -> ".pdf",
 * ponto no inicio, espaco antes da extensao.
 */
function looseName(name) {
  return stripDateSuffix(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Pasta do caminho gravado na tabela: /Upload Documents/Funds/<x>/arquivo -> <funds>/<x>
function originalFolder(docPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(docPath);
  } catch {
    decoded = docPath;
  }
  const match = String(decoded).replace(/\\/g, '/').match(/\/Funds\/(.+)\/[^/]+$/i);
  return match ? `${OLD_BASE}/${match[1]}` : null;
}

// TB_FUNDO175_DOCUMENTO: idFundo;idDocumentoCategoria;arquivo (/Upload Documents/Funds/Fund175/{fundo}/{categoria}/...)
function extractFund175Records(filePath) {
  const { rows } = readTable(filePath);
  const sourceName = path.basename(filePath);
  const records = [];
  rows.forEach((row, index) => {
    const docCaminho = getFirstNonEmptyValue(row, ['arquivo']);
    const fundoId = getFirstNonEmptyValue(row, ['idfundo']);
    const categoriaId = getFirstNonEmptyValue(row, ['iddocumentocategoria']);
    const dataReferencia = getFirstNonEmptyValue(row, ['datareferencia']);
    if (!docCaminho || !fundoId || !categoriaId) return;
    let fileName;
    try {
      fileName = path.posix.basename(decodeURIComponent(docCaminho));
    } catch {
      fileName = path.posix.basename(docCaminho);
    }
    const folder = `${FUND175_BASE}/${fundoId}/${categoriaId}`;
    records.push({
      sourceCsv: sourceName,
      lineNumber: index + 2,
      fundoId,
      categoriaId,
      docCaminho,
      fileName,
      uploadFileName: dataReferencia ? buildUploadFileName(fileName, dataReferencia) : fileName,
      createdAt: parseTableDate(getFirstNonEmptyValue(row, ['dtcreate'])),
      referenceDate: parseTableDate(dataReferencia),
      docId: getFirstNonEmptyValue(row, ['idfundoarquivo']),
      docIdLabel: 'idFundoArquivo',
      folder,
      fundFolder: folder
    });
  });
  return records;
}

// Planilhas de documentos (SBFDO, NEWFUNDO175) pelo leitor das outras tarefas; o que ele nao reconhece tenta como TB_FUNDO175
function readSheet(filePath, downloadsRoot) {
  let records = extractRecords(filePath, downloadsRoot);
  if (!records.length) records = extractFund175Records(filePath);
  for (const record of records) record.originalFolder = originalFolder(record.docCaminho);
  return records;
}

const FUND_FOLDER_RULES = {
  both: 'ID do documento, ID do fundo ou caminho gravado na tabela',
  fund: 'ID do fundo ou caminho gravado na tabela',
  document: 'só ID do documento (FDO_N_ID / FUNDO175_ID)'
};

// Pastas onde a linha pode estar no AEM
function sheetFolders(record, fundFolder) {
  if (fundFolder === 'document') return [record.folder];
  const candidates = fundFolder === 'fund'
    ? [record.fundFolder || record.folder, record.originalFolder]
    : [record.folder, record.fundFolder, record.originalFolder];
  return Array.from(new Set(candidates.filter(Boolean)));
}

/**
 * Indices das planilhas: nomes (sem _d=) e nomes comparaveis por pasta, pastas
 * por nome e pastas de fundo.
 */
function buildSheetIndex(records, { fundFolder = 'both', looseNames = true } = {}) {
  const exactByFolder = new Map();
  const looseByFolder = new Map();
  const foldersByKey = new Map();
  const funds = new Set();
  const add = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  };
  for (const record of records) {
    const exact = stripDateSuffix(record.fileName);
    const loose = looseName(record.fileName);
    for (const folder of sheetFolders(record, fundFolder)) {
      add(exactByFolder, folder, exact);
      if (looseNames) add(looseByFolder, folder, loose);
      add(foldersByKey, looseNames ? loose : exact, folder);
      funds.add(path.posix.dirname(folder));
    }
  }
  return { looseNames, exactByFolder, looseByFolder, foldersByKey, funds };
}

const MATCHED_BY = {
  name: 'nome',
  looseName: 'nome com caracteres diferentes'
};

/**
 * Classifica um asset do AEM contra as planilhas. O arquivo esta "na planilha"
 * quando a pasta dele e uma das pastas esperadas de uma linha com o mesmo nome
 * (sem o _d=DD-MM-AAAA) ou, com looseNames, o mesmo nome comparavel.
 */
function classifyAsset(assetPath, index) {
  const name = path.posix.basename(assetPath);
  const exact = stripDateSuffix(name);
  const loose = looseName(name);
  const location = parseFundPath(assetPath);
  if (index.exactByFolder.get(location.folder)?.has(exact)) return { reason: REASONS.inSheet, matchedBy: MATCHED_BY.name, location, elsewhere: [] };
  if (index.looseNames && loose && index.looseByFolder.get(location.folder)?.has(loose)) {
    return { reason: REASONS.inSheet, matchedBy: MATCHED_BY.looseName, location, elsewhere: [] };
  }

  const elsewhere = Array.from(index.foldersByKey.get(index.looseNames ? loose : exact) || []).filter((folder) => folder !== location.folder);
  let reason;
  if (!location.structured) reason = REASONS.outsideStructure;
  else if (elsewhere.length) reason = REASONS.otherFolder;
  else if (!index.funds.has(`${location.base}/${location.fundoId}`)) reason = REASONS.fundNotInSheet;
  else if (!index.exactByFolder.has(location.folder)) reason = REASONS.categoryNotInSheet;
  else reason = REASONS.fileNotInSheet;
  return { reason, matchedBy: '', location, elsewhere };
}

// Dados do relatorio a partir do no do asset (asset -> jcr:content -> metadata)
function describeAsset(node) {
  const content = node?.['jcr:content'] && typeof node['jcr:content'] === 'object' ? node['jcr:content'] : null;
  const metadata = content?.metadata && typeof content.metadata === 'object' ? content.metadata : {};
  const status = publicationStatus(content, { checkModified: true });
  const size = Number(metadata['dam:size']);
  return {
    status,
    published: PUBLICATION_LABEL[status],
    lastReplicated: content?.['cq:lastReplicated'] || content?.['cq:lastReplicated_publish'] || '',
    lastReplicatedBy: content?.['cq:lastReplicatedBy'] || content?.['cq:lastReplicatedBy_publish'] || '',
    lastAction: content?.['cq:lastReplicationAction'] || content?.['cq:lastReplicationAction_publish'] || '',
    assetState: content?.['dam:assetState'] || '',
    title: metadata['dc:title'] || content?.['jcr:title'] || '',
    format: metadata['dc:format'] || '',
    size: Number.isFinite(size) ? size : null,
    created: node?.['jcr:created'] || '',
    createdBy: node?.['jcr:createdBy'] || '',
    modified: content?.['jcr:lastModified'] || '',
    modifiedBy: content?.['jcr:lastModifiedBy'] || ''
  };
}

module.exports = {
  id: 'orphan-assets',
  name: 'Arquivos do AEM fora das planilhas',
  category: 'Fundos',
  description: 'Varre as pastas de documentos de fundos no AEM (todas, não só as que aparecem nas planilhas) e lista cada arquivo sem paralelo nas planilhas de documentos (SBFDO, NEWFUNDO175, TB_FUNDO175), ignorando _d= e diferenças de caracteres no nome, com o motivo (fundo, categoria ou arquivo fora da planilha, em outra pasta, fora da estrutura), status de publicação, tamanho, formato, datas e autores. Não altera nada no AEM.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true, preferName: 'PROD' },
    { key: 'files', type: 'files', label: 'Planilhas de documentos', required: true, filters: [{ name: 'Planilhas', extensions: ['csv', 'xlsx'] }], help: 'SBFDO_FUNDDOCUMENT, TB_NEWFUNDO175_DOCUMENTO e TB_FUNDO175_DOCUMENTO.' },
    { key: 'roots', type: 'list', label: 'Pastas a varrer', default: [OLD_BASE], help: 'Uma por linha; subpastas incluídas (funds já inclui NewFund175 e Fund175).' },
    { key: 'ignorePaths', type: 'list', label: 'Pastas a ignorar', default: [], advanced: true, help: 'Uma por linha; a pasta e tudo abaixo dela ficam fora da varredura.' },
    {
      key: 'fundFolder',
      type: 'select',
      label: 'Pasta esperada de cada linha',
      default: 'both',
      options: [
        { value: 'both', label: 'Qualquer uma: ID do documento, ID do fundo ou caminho gravado na tabela' },
        { value: 'fund', label: 'ID do fundo (FDO_FUN_N_ID) ou caminho gravado na tabela' },
        { value: 'document', label: 'Só ID do documento (FDO_N_ID / FUNDO175_ID, regra do upload do app)' }
      ],
      help: 'O AEM tem o mesmo documento em layouts diferentes: funds/{FDO_N_ID} e funds/{FDO_FUN_N_ID} (SBFDO), NewFund175/{FUNDO175_ID} e Fund175/{id do DOC_CAMINHO} (NEWFUNDO175), Fund175/{idFundo} (TB_FUNDO175).'
    },
    { key: 'looseNames', type: 'boolean', label: 'Ignorar diferenças de caracteres no nome', default: true, help: 'Ligado: maiúsculas, acentos, pontuação e espaços não contam ("Regulamento (20.....pdf" casa com "Regulamento (20-_d=09-10-2015.pdf"). O sufixo _d= é sempre ignorado.' },
    { key: 'includeInSheet', type: 'boolean', label: 'Incluir também os arquivos que estão na planilha', default: false, help: 'Ligado: o relatório vira um inventário completo, com a coluna motivo = na_planilha para os que casam.' },
    { key: 'listConcurrency', type: 'number', label: 'Leituras de pasta em paralelo', default: 10, min: 1, advanced: true },
    { key: 'listTimeoutSeconds', type: 'number', label: 'Timeout de leitura de pasta (s)', default: 120, min: 10, advanced: true }
  ],

  title(params, envNames) {
    return `${envNames.env || '?'}: ${(params.roots || []).map((root) => path.posix.basename(root)).join(', ')} × ${(params.files || []).map((f) => path.basename(f)).join(', ')}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const client = ctx.client('env', { maxAttempts: 4, timeoutMs: params.listTimeoutSeconds * 1000, minDelayMs: 3000 });
    const roots = Array.from(new Set((params.roots || []).map(normalizeDamPath)));
    const ignored = (params.ignorePaths || []).map(normalizeDamPath);
    if (!roots.length) throw new Error('Informe ao menos uma pasta para varrer.');

    ctx.plan([
      { key: 'read', label: 'Leitura das planilhas' },
      { key: 'scan', label: 'Varredura do AEM' }
    ]);
    ctx.log.section('Arquivos do AEM fora das planilhas');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Pastas a varrer', roots.join(', '));
    if (ignored.length) ctx.log.kv('Pastas ignoradas', ignored.join(', '));
    ctx.log.kv('Planilhas', params.files.map((f) => path.basename(f)).join(', '));

    ctx.phase('read');
    const records = [];
    for (const file of params.files) {
      const fileRecords = readSheet(file, ctx.dirs.downloads);
      records.push(...fileRecords);
      if (fileRecords.length) ctx.log.info(`${path.basename(file)}: ${fileRecords.length} registro(s)`);
      else ctx.log.warn(`${path.basename(file)}: nenhum registro reconhecido (colunas de caminho, fundo e categoria)`);
    }
    if (records.length === 0) {
      return { outcome: 'failed', error: 'Nenhum registro válido nas planilhas: confira as colunas de caminho, fundo e categoria.' };
    }
    const index = buildSheetIndex(records, { fundFolder: params.fundFolder, looseNames: params.looseNames });
    ctx.log.kv('Pasta esperada', FUND_FOLDER_RULES[params.fundFolder]);
    ctx.log.kv('Nome', params.looseNames ? 'ignora _d=, maiúsculas, acentos e pontuação' : 'ignora só o _d=');
    ctx.log.kv('Registros', records.length);
    ctx.log.kv('Pastas na planilha', index.exactByFolder.size);
    ctx.log.kv('Fundos na planilha', index.funds.size);

    ctx.phase('scan');
    const counters = {
      pastas: 0, assets_no_aem: 0, na_planilha: 0, na_planilha_nome_ajustado: 0, fora_da_planilha: 0, fora_publicados: 0,
      [REASONS.otherFolder]: 0, [REASONS.fundNotInSheet]: 0, [REASONS.categoryNotInSheet]: 0,
      [REASONS.fileNotInSheet]: 0, [REASONS.outsideStructure]: 0,
      pastas_inexistentes: 0, pastas_com_erro: 0
    };
    const reportRows = [];
    const byFolder = new Map();
    let lastLog = 0;

    function report() {
      ctx.progress({ done: counters.pastas, counters });
      if (Date.now() - lastLog > 10000) {
        lastLog = Date.now();
        ctx.log.info(`Varredura | pastas=${counters.pastas} | assets=${counters.assets_no_aem} | na planilha=${counters.na_planilha} | fora=${counters.fora_da_planilha} (publicados: ${counters.fora_publicados})`);
      }
    }

    function consider(asset) {
      counters.assets_no_aem += 1;
      const { reason, matchedBy, location, elsewhere } = classifyAsset(asset.path, index);
      const info = describeAsset(asset.node);
      if (reason === REASONS.inSheet) {
        counters.na_planilha += 1;
        if (matchedBy === MATCHED_BY.looseName) counters.na_planilha_nome_ajustado += 1;
        if (!params.includeInSheet) return;
      } else {
        counters.fora_da_planilha += 1;
        counters[reason] += 1;
        if (info.status === 'published' || info.status === 'modified') counters.fora_publicados += 1;
        ctx.item({ status: 'extra', stage: reason, target: asset.path, detail: `${REASON_LABEL[reason]} | publicado: ${info.published}` });

        const key = `${location.folder}\u0000${reason}`;
        if (!byFolder.has(key)) byFolder.set(key, { location, reason, files: 0, published: 0, bytes: 0 });
        const group = byFolder.get(key);
        group.files += 1;
        if (info.status === 'published' || info.status === 'modified') group.published += 1;
        group.bytes += info.size || 0;
      }
      reportRows.push([
        reason,
        path.posix.basename(asset.path),
        asset.path,
        location.folder,
        location.kind,
        location.fundoId,
        location.categoriaId,
        elsewhere.join(' | '),
        matchedBy,
        info.published,
        info.lastReplicated,
        info.lastReplicatedBy,
        info.lastAction,
        info.assetState,
        info.title,
        info.format,
        info.size ?? '',
        info.size !== null ? formatBytes(info.size) : '',
        info.created,
        info.createdBy,
        info.modified,
        info.modifiedBy,
        `${client.url}/assetdetails.html${encodeURI(asset.path)}`
      ]);
    }

    // Ultimo recurso se a raiz nao lista: pastas de fundo que aparecem na planilha
    // (fundos que so existem no AEM ficam de fora, e o resumo avisa)
    const fallbackFolders = (folderPath) => Array.from(new Set([...index.funds, ...index.exactByFolder.keys()]
      .filter((folder) => folder.startsWith(`${folderPath}/`))
      .map((folder) => `${folderPath}/${folder.slice(folderPath.length + 1).split('/')[0]}`)));
    const scanner = createFolderScanner(ctx, client, {
      concurrency: params.listConcurrency,
      ignored,
      counters,
      onAssets: (assets) => assets.forEach(consider),
      onFolderDone: report,
      fallbackFolders
    });
    const { failedFolders, incompleteRoots, missingRoots } = await scanner.scan(roots);

    // Relatorios
    const order = Object.values(REASONS);
    reportRows.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]) || a[2].localeCompare(b[2]));
    const reportPath = await writeCsvFile(
      ctx.reportPath('fora-da-planilha.csv'),
      ['motivo', 'arquivo', 'aem_path', 'pasta', 'tipo', 'fundo_id', 'categoria_id', 'na_planilha_em', 'casou_por', 'publicado', 'ultima_publicacao', 'publicado_por', 'ultima_acao_replicacao', 'estado_dam', 'titulo', 'formato', 'tamanho_bytes', 'tamanho', 'criado_em', 'criado_por', 'alterado_em', 'alterado_por', 'link_author'],
      reportRows
    );
    ctx.artifact({ label: `${params.includeInSheet ? 'Inventário' : 'Fora da planilha'} (${reportRows.length} arquivos)`, path: reportPath, kind: 'orphans' });

    if (byFolder.size) {
      const folderRows = Array.from(byFolder.values())
        .sort((a, b) => b.files - a.files || a.location.folder.localeCompare(b.location.folder))
        .map((group) => [group.location.folder, group.location.kind, group.location.fundoId, group.location.categoriaId, group.reason, group.files, group.published, group.bytes, formatBytes(group.bytes)]);
      const foldersPath = await writeCsvFile(
        ctx.reportPath('fora-da-planilha-por-pasta.csv'),
        ['pasta', 'tipo', 'fundo_id', 'categoria_id', 'motivo', 'arquivos', 'publicados', 'tamanho_bytes', 'tamanho'],
        folderRows
      );
      ctx.artifact({ label: `Resumo por pasta (${folderRows.length})`, path: foldersPath, kind: 'report' });
    }
    if (failedFolders.length) {
      const failuresPath = await writeCsvFile(ctx.reportPath('pastas-com-erro.csv'), ['pasta', 'erro'], failedFolders);
      ctx.artifact({ label: `Pastas com erro (${failedFolders.length})`, path: failuresPath, kind: 'report' });
    }

    ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo');
    ctx.log.kv('Registros nas planilhas', records.length);
    ctx.log.kv('Pastas lidas', counters.pastas);
    ctx.log.kv('Assets no AEM', counters.assets_no_aem);
    ctx.log.kv('Na planilha', counters.na_planilha);
    ctx.log.kv('  com caracteres diferentes no nome', counters.na_planilha_nome_ajustado);
    ctx.log.kv('Fora da planilha', counters.fora_da_planilha);
    for (const reason of order.slice(1)) ctx.log.kv(`  ${REASON_LABEL[reason]}`, counters[reason]);
    ctx.log.kv('Fora da planilha e publicados', counters.fora_publicados);
    ctx.log.kv('Pastas com erro', counters.pastas_com_erro);
    if (incompleteRoots.length) ctx.log.warn(`Varredura incompleta em ${incompleteRoots.join(', ')}: só as subpastas da planilha foram lidas.`);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    ctx.summary({
      cards: [
        { label: 'Assets no AEM', value: counters.assets_no_aem },
        { label: 'Na planilha', value: counters.na_planilha, tone: 'success' },
        { label: 'Fora da planilha', value: counters.fora_da_planilha, tone: counters.fora_da_planilha ? 'warning' : 'muted' },
        { label: 'Fora e publicados', value: counters.fora_publicados, tone: counters.fora_publicados ? 'danger' : 'muted' },
        { label: 'Fundo fora da planilha', value: counters[REASONS.fundNotInSheet], tone: 'muted' },
        { label: 'Em outra pasta', value: counters[REASONS.otherFolder], tone: counters[REASONS.otherFolder] ? 'warning' : 'muted' },
        { label: 'Pastas com erro', value: counters.pastas_com_erro, tone: counters.pastas_com_erro ? 'danger' : 'muted' }
      ]
    });

    if (missingRoots.length === roots.length) {
      return { outcome: 'failed', error: `Nenhuma das pastas existe no AEM: ${roots.join(', ')}` };
    }
    return { outcome: counters.pastas_com_erro || incompleteRoots.length ? 'warning' : 'success' };
  },

  _internals: { parseFundPath, looseName, originalFolder, readSheet, sheetFolders, buildSheetIndex, classifyAsset, describeAsset, REASONS, REASON_LABEL, MATCHED_BY, FUND_FOLDER_RULES }
};
