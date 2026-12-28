'use strict';

const crypto = require('crypto');
const path = require('path');
const { createConcurrencyLimiter, LIMITER_STOPPED } = require('../core/limiter');
const { writeCsvFile } = require('../core/csv');
const { normalizeDamPath } = require('../core/dam');
const { createFolderScanner } = require('../core/folder-scanner');
const { stripDateSuffix } = require('../core/asset-locator');
const { formatDuration, formatBytes, formatTableDate } = require('../core/util');
const orphanAssets = require('./orphan-assets');

const { parseFundPath, looseName, describeAsset, readSheet, sheetFolders, buildSheetIndex, classifyAsset, REASONS, REASON_LABEL, MATCHED_BY, FUND_FOLDER_RULES } = orphanAssets._internals;
const { _internals: { OLD_BASE } } = require('./compare-assets');

// Decisao por arquivo
const VERDICTS = {
  truth: 'FONTE_DE_VERDADE',
  protected: 'NAO_APAGAR',
  deletable: 'PODE_APAGAR',
  review: 'REVISAR'
};
const VERDICT_ORDER = [VERDICTS.truth, VERDICTS.protected, VERDICTS.deletable, VERDICTS.review];
const VERDICT_ITEM_STATUS = {
  [VERDICTS.truth]: 'truth',
  [VERDICTS.protected]: 'protected',
  [VERDICTS.deletable]: 'deletable',
  [VERDICTS.review]: 'duplicate'
};

// De onde veio cada copia
const COPY_ORIGIN = {
  db: 'banco',
  load: 'carga',
  none: 'fora_do_banco',
  unknown: 'sem_planilha'
};

// Situacao do grupo de mesmo conteudo
const SITUATIONS = {
  load: 'duplicado_na_carga',
  db: 'duplicado_no_banco',
  both: 'banco_e_carga',
  none: 'fora_do_banco',
  noSheet: 'sem_planilha',
  unverified: 'nao_verificado'
};

// Valores da coluna origem_duplicidade (versao anterior do relatorio)
const LEGACY_ORIGIN = {
  [SITUATIONS.load]: 'subida',
  [SITUATIONS.db]: 'planilha',
  [SITUATIONS.both]: 'planilha_e_subida',
  [SITUATIONS.none]: 'fora_da_planilha',
  [SITUATIONS.noSheet]: '',
  [SITUATIONS.unverified]: ''
};

const SITUATION_LABEL = {
  [SITUATIONS.load]: 'uma linha no banco, várias cópias no AEM: as cópias a mais foram criadas na carga',
  [SITUATIONS.db]: 'cada cópia tem a sua linha no banco: o mesmo PDF foi cadastrado mais de uma vez na origem',
  [SITUATIONS.both]: 'parte das cópias tem linha própria no banco e parte foi criada na carga',
  [SITUATIONS.none]: 'nenhuma cópia tem linha no banco',
  [SITUATIONS.noSheet]: 'sem planilhas: não dá para saber a origem',
  [SITUATIONS.unverified]: 'mesmo tamanho, sem hash para confirmar'
};

/**
 * O quanto os nomes de um grupo se parecem:
 *   igual sem _d=       Reg_d=18-10-2023.pdf x Reg_d=19-10-2023.pdf x Reg.pdf
 *   difere em numeros   Reg_20231018143502.pdf x Reg_20231018143507.pdf
 *   nomes diferentes    Regulamento.pdf x Lamina.pdf
 */
function nameSimilarity(names) {
  const plain = (name) => stripDateSuffix(name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  if (new Set(names.map(plain)).size === 1) return 'igual sem _d=';
  if (new Set(names.map((name) => plain(name).replace(/\d+/g, '#').replace(/[^a-z#]/g, ''))).size === 1) return 'difere em números';
  return 'nomes diferentes';
}

function timeOf(info) {
  const parsed = Date.parse(info.created || info.modified || '');
  return Number.isNaN(parsed) ? null : parsed;
}

const KEEP_RULES = {
  oldest: 'o mais antigo (primeiro enviado)',
  newest: 'o mais recente'
};

const KEEP_RULES_TABLE = {
  oldest: 'a linha mais antiga no banco',
  newest: 'a linha mais recente no banco'
};

const lineId = (record) => `${record.sourceCsv}:${record.lineNumber}`;

// SBFDO_FUNDDOCUMENT linha 73446 (FDO_N_ID 83833)
function lineLabel(record) {
  if (!record) return '';
  const sheet = String(record.sourceCsv).replace(/\.(csv|xlsx)$/i, '').replace(/_\d{8,}$/, '');
  return `${sheet} linha ${record.lineNumber}${record.docId ? ` (${record.docIdLabel || 'ID'} ${record.docId})` : ''}`;
}

/**
 * Linhas do banco que casam com cada copia (mesma pasta, nome sem _d=; com
 * looseNames tambem ignorando caracteres). A linha cujo nome com _d= da data
 * de referencia e exatamente o do arquivo ganha das outras. rank: 3 nome e
 * data, 2 nome, 1 nome com caracteres diferentes, 0 fora do banco.
 */
function buildSheetMatcher(records, { fundFolder = 'both', looseNames = true } = {}) {
  const index = buildSheetIndex(records, { fundFolder, looseNames });
  const datedByFolder = new Map();
  const linesByFolder = new Map();
  const add = (map, folder, key, record) => {
    if (!map.has(folder)) map.set(folder, new Map());
    const byName = map.get(folder);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(record);
  };
  const nameKey = (name) => (looseNames ? looseName(name) : stripDateSuffix(name));
  for (const record of records) {
    for (const folder of sheetFolders(record, fundFolder)) {
      add(linesByFolder, folder, nameKey(record.fileName), record);
      if (record.uploadFileName && record.uploadFileName !== record.fileName) add(datedByFolder, folder, record.uploadFileName, record);
    }
  }
  return (assetPath) => {
    const { reason, matchedBy, location, elsewhere } = classifyAsset(assetPath, index);
    if (reason !== REASONS.inSheet) return { inSheet: false, rank: 0, matchedBy: '', reason, elsewhere, lines: [] };
    const name = path.posix.basename(assetPath);
    const dated = datedByFolder.get(location.folder)?.get(name) || [];
    const byName = linesByFolder.get(location.folder)?.get(nameKey(name)) || [];
    // Linhas com o _d= exato primeiro; as demais de mesmo nome ficam como alternativa
    const lines = Array.from(new Set([...dated, ...byName]));
    const base = { inSheet: true, reason: '', elsewhere: [], lines };
    if (dated.length) return { ...base, rank: 3, matchedBy: 'nome e data da tabela' };
    return { ...base, rank: matchedBy === MATCHED_BY.name ? 2 : 1, matchedBy };
  };
}

/**
 * Ordena as copias de um grupo, da melhor para a pior candidata a ficar: a
 * que casa melhor com o banco, a publicada (com preferPublished), pela data
 * de criacao da linha no banco, pela data do AEM (que e a da carga) e pelo
 * nome mais curto. Devolve tambem o criterio que separou as duas primeiras.
 */
function pickKeeper(copies, { keep = 'oldest', preferPublished = true } = {}) {
  const isPublished = (copy) => copy.info.status === 'published' || copy.info.status === 'modified';
  const sheetRank = (copy) => copy.sheet?.rank || 0;
  const tableTime = (copy) => copy.line?.createdAt ?? null;
  const criteria = [
    { compare: (a, b) => sheetRank(b) - sheetRank(a), why: (copy) => `casa melhor com o banco (${copy.sheet.matchedBy})` },
    { compare: (a, b) => (preferPublished ? Number(isPublished(b)) - Number(isPublished(a)) : 0), why: () => 'é a publicada' },
    {
      compare: (a, b) => {
        const ta = tableTime(a);
        const tb = tableTime(b);
        if (ta === null || tb === null) return 0;
        return keep === 'newest' ? tb - ta : ta - tb;
      },
      why: () => KEEP_RULES_TABLE[keep]
    },
    {
      compare: (a, b) => {
        const ta = timeOf(a.info);
        const tb = timeOf(b.info);
        if (ta !== null && tb !== null) return keep === 'newest' ? tb - ta : ta - tb;
        return Number(ta === null) - Number(tb === null);
      },
      why: () => KEEP_RULES[keep]
    },
    { compare: (a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name), why: () => 'nome mais curto' }
  ];
  const sorted = [...copies].sort((a, b) => {
    for (const { compare } of criteria) {
      const result = compare(a, b);
      if (result) return result;
    }
    return 0;
  });
  const [keeper, runnerUp] = sorted;
  const decisive = runnerUp ? criteria.find(({ compare }) => compare(keeper, runnerUp) < 0) || criteria[criteria.length - 1] : null;
  return { keeper, sorted, why: decisive ? decisive.why(keeper) : 'única cópia com linha no banco' };
}

/**
 * Decide cada copia de um grupo de mesmo conteudo.
 *
 * Cada linha do banco atende uma copia so (a que casa melhor). Copia com
 * linha propria veio do banco; copia sem linha propria foi criada na carga.
 *   FONTE_DE_VERDADE  a copia que fica: tem linha no banco e, entre as que
 *                     tem, ganha pelos criterios de pickKeeper
 *   NAO_APAGAR        tem linha propria no banco (documento cadastrado de novo
 *                     na origem): apagar no AEM deixa a linha sem arquivo
 *   PODE_APAGAR       nenhuma linha do banco depende dela
 *   REVISAR           sem planilhas, nao da para saber
 */
function judgeGroup(copies, { keep = 'oldest', preferPublished = true, withSheet = true } = {}) {
  if (!withSheet) {
    const { keeper, why } = pickKeeper(copies, { keep, preferPublished });
    for (const copy of copies) {
      copy.origin = COPY_ORIGIN.unknown;
      copy.verdict = copy === keeper ? VERDICTS.truth : VERDICTS.review;
      copy.explanation = copy === keeper
        ? `Cópia sugerida para ficar (${why}). Sem as planilhas do banco não dá para saber se as outras podem ser apagadas.`
        : `Mesmo conteúdo de ${keeper.name}. Rode com as planilhas do banco para saber se pode apagar.`;
    }
    return { truth: keeper, why, situation: SITUATIONS.noSheet, lines: 0 };
  }

  // 1. Distribui as linhas do banco: melhor casamento primeiro, uma copia por linha
  const { sorted } = pickKeeper(copies, { keep, preferPublished });
  const claimedBy = new Map();
  for (const copy of sorted) {
    copy.line = (copy.sheet?.lines || []).find((record) => !claimedBy.has(lineId(record))) || null;
    if (copy.line) claimedBy.set(lineId(copy.line), copy);
  }
  const fromDb = copies.filter((copy) => copy.line);
  const fromLoad = copies.filter((copy) => !copy.line);

  // 2. Fonte de verdade: entre as que tem linha propria (ou, sem nenhuma, entre todas)
  const { keeper: truth, why } = pickKeeper(fromDb.length ? fromDb : copies, { keep, preferPublished });
  let situation;
  if (!fromDb.length) situation = SITUATIONS.none;
  else if (!fromLoad.length) situation = SITUATIONS.db;
  else if (fromDb.length === 1) situation = SITUATIONS.load;
  else situation = SITUATIONS.both;

  // 3. Veredito e explicacao de cada copia
  for (const copy of copies) {
    if (copy.line) {
      copy.origin = COPY_ORIGIN.db;
      if (copy === truth) {
        copy.verdict = VERDICTS.truth;
        copy.explanation = `É a fonte de verdade: a ${lineLabel(copy.line)} do banco aponta para este arquivo (${copy.sheet.matchedBy}).`
          + (fromDb.length > 1 ? ` O mesmo PDF tem ${fromDb.length} linhas no banco; esta fica por ser ${why}.` : '');
      } else {
        copy.verdict = VERDICTS.protected;
        copy.explanation = `Não apague: a ${lineLabel(copy.line)} do banco aponta para este arquivo. O mesmo PDF foi cadastrado de novo na origem (fonte de verdade: ${truth.name}, ${lineLabel(truth.line)}). Para remover, exclua antes esta linha do banco.`;
      }
      continue;
    }
    if (situation === SITUATIONS.none) {
      copy.origin = COPY_ORIGIN.none;
      copy.verdict = copy === truth ? VERDICTS.truth : VERDICTS.deletable;
      copy.explanation = copy === truth
        ? `Nenhuma cópia tem linha no banco; esta fica por ser ${why}. Confira o grupo em "Arquivos do AEM fora das planilhas".`
        : `Pode apagar: mesmo PDF de ${truth.name} e nenhuma linha do banco aponta para ele.`;
      continue;
    }
    copy.origin = COPY_ORIGIN.load;
    copy.verdict = VERDICTS.deletable;
    const holder = (copy.sheet?.lines || []).map((record) => claimedBy.get(lineId(record))).find(Boolean);
    copy.explanation = holder
      ? `Pode apagar: cópia criada na carga. A ${lineLabel(holder.line)} do banco já é atendida por ${holder.name}; nenhuma linha depende deste arquivo.`
      : `Pode apagar: cópia criada na carga. Nenhuma linha do banco aponta para este nome; é o mesmo PDF de ${truth.name}.`;
    copy.holder = holder || truth;
  }
  return { truth, why, situation, lines: fromDb.length };
}

const sheetParam = (key, overrides) => ({ ...orphanAssets.params.find((field) => field.key === key), showIf: undefined, ...overrides });

module.exports = {
  id: 'duplicate-assets',
  name: 'Arquivos duplicados na mesma pasta',
  category: 'Fundos',
  description: 'Encontra, em cada pasta do DAM (ex.: {fundo}/{categoria}), arquivos com o mesmo conteúdo (dam:sha1), mesmo com nome, _d= ou timestamp diferentes. Com as planilhas do banco, diz de cada cópia se veio do banco (tem linha própria na tabela) ou foi criada na carga, qual é a fonte de verdade, quais podem ser apagadas e quais não (duplicadas no banco). Só gera relatório: não altera nada no AEM.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true, preferName: 'PROD' },
    { key: 'files', type: 'files', label: 'Planilhas do banco (documentos)', filters: [{ name: 'Planilhas', extensions: ['csv', 'xlsx'] }], help: 'SBFDO_FUNDDOCUMENT, TB_NEWFUNDO175_DOCUMENTO e TB_FUNDO175_DOCUMENTO. Sem elas, o relatório só lista os duplicados, sem dizer o que pode apagar.' },
    { key: 'roots', type: 'list', label: 'Pastas a varrer', default: [OLD_BASE], help: 'Uma por linha; subpastas incluídas. Duplicados são procurados dentro de cada pasta.' },
    {
      key: 'keep',
      type: 'select',
      label: 'Quando o mesmo PDF tem várias linhas no banco, a fonte de verdade é',
      default: 'oldest',
      options: [
        { value: 'oldest', label: 'A linha cadastrada primeiro (mais antiga)' },
        { value: 'newest', label: 'A linha cadastrada por último (mais recente)' }
      ],
      help: 'Data de criação da linha (FDO_D_CREATE, DOC_CREATED, dtCreate). Sem planilhas, vale a data do arquivo no AEM.'
    },
    { key: 'preferPublished', type: 'boolean', label: 'Preferir a cópia publicada', default: true, advanced: true, help: 'Entre cópias que casam igualmente com o banco, a publicada fica.' },
    { key: 'ignorePaths', type: 'list', label: 'Pastas a ignorar', default: [], advanced: true, help: 'Uma por linha; a pasta e tudo abaixo dela ficam fora da varredura.' },
    sheetParam('fundFolder', { advanced: true }),
    sheetParam('looseNames', { advanced: true }),
    { key: 'hashMissing', type: 'boolean', label: 'Baixar e calcular o hash quando o AEM não tem dam:sha1', default: true, advanced: true, help: 'Só baixa (em memória, sem gravar no disco) arquivos com o mesmo tamanho de outro na mesma pasta. Desligado: esses aparecem como REVISAR.' },
    { key: 'downloadConcurrency', type: 'number', label: 'Downloads em paralelo', default: 4, min: 1, advanced: true },
    { key: 'listConcurrency', type: 'number', label: 'Leituras de pasta em paralelo', default: 10, min: 1, advanced: true },
    { key: 'listTimeoutSeconds', type: 'number', label: 'Timeout de leitura de pasta (s)', default: 120, min: 10, advanced: true }
  ],

  title(params, envNames) {
    const sheets = (params.files || []).map((file) => path.basename(file)).join(', ');
    return `${envNames.env || '?'}: ${(params.roots || []).map((root) => path.posix.basename(root)).join(', ')}${sheets ? ` × ${sheets}` : ' (sem planilhas)'}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const client = ctx.client('env', { maxAttempts: 4, timeoutMs: params.listTimeoutSeconds * 1000, minDelayMs: 3000 });
    const roots = Array.from(new Set((params.roots || []).map(normalizeDamPath)));
    const ignored = (params.ignorePaths || []).map(normalizeDamPath);
    if (!roots.length) throw new Error('Informe ao menos uma pasta para varrer.');

    const sheets = params.files || [];
    ctx.plan([
      ...(sheets.length ? [{ key: 'read', label: 'Leitura das planilhas' }] : []),
      { key: 'scan', label: 'Varredura e comparação' },
      ...(params.hashMissing ? [{ key: 'hash', label: 'Hash dos arquivos sem dam:sha1' }] : [])
    ]);
    ctx.log.section('Arquivos duplicados na mesma pasta');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Pastas a varrer', roots.join(', '));
    if (ignored.length) ctx.log.kv('Pastas ignoradas', ignored.join(', '));
    ctx.log.kv('Fonte de verdade', sheets.length
      ? `a cópia com linha no banco; com várias linhas, ${KEEP_RULES_TABLE[params.keep]}`
      : `sem planilhas: ${KEEP_RULES[params.keep]} (sugestão; nada é marcado como "pode apagar")`);
    ctx.log.kv('Sem dam:sha1', params.hashMissing ? 'baixa em memória os de mesmo tamanho e calcula' : 'marca como REVISAR');

    let matchSheet = null;
    if (sheets.length) {
      ctx.phase('read');
      ctx.log.kv('Planilhas', sheets.map((file) => path.basename(file)).join(', '));
      const records = [];
      for (const file of sheets) {
        const fileRecords = readSheet(file, ctx.dirs.downloads);
        records.push(...fileRecords);
        if (fileRecords.length) ctx.log.info(`${path.basename(file)}: ${fileRecords.length} registro(s)`);
        else ctx.log.warn(`${path.basename(file)}: nenhum registro reconhecido (colunas de caminho, fundo e categoria)`);
      }
      if (records.length === 0) {
        return { outcome: 'failed', error: 'Nenhum registro válido nas planilhas: confira as colunas de caminho, fundo e categoria.' };
      }
      matchSheet = buildSheetMatcher(records, { fundFolder: params.fundFolder, looseNames: params.looseNames });
      ctx.log.kv('Registros', records.length);
      ctx.log.kv('Pasta esperada', FUND_FOLDER_RULES[params.fundFolder]);
      ctx.log.kv('Nome', params.looseNames ? 'ignora _d=, maiúsculas, acentos e pontuação' : 'ignora só o _d=');
    } else {
      ctx.log.warn('Sem planilhas do banco: o relatório lista os duplicados, mas não diz quais podem ser apagados.');
    }

    const counters = {
      pastas: 0, assets_no_aem: 0, grupos: 0, copias_a_mais: 0,
      fonte_de_verdade: 0, pode_apagar: 0, nao_apagar: 0, revisar: 0, bytes_pode_apagar: 0,
      ...Object.fromEntries(Object.values(SITUATIONS).map((situation) => [`grupos_${situation}`, 0])),
      sem_hash_no_aem: 0, baixados_para_hash: 0, falha_hash: 0,
      pastas_inexistentes: 0, pastas_com_erro: 0
    };
    const reportRows = [];
    const groupRows = [];
    const deletableRows = [];
    const dbDuplicateRows = [];
    const folderRows = [];
    const hashFailures = [];
    const examples = new Map();
    const downloadLimiter = createConcurrencyLimiter(params.downloadConcurrency);
    const pendingFolders = [];
    ctx.onStop(() => downloadLimiter.stop());
    let groupSeq = 0;
    let lastLog = 0;

    function report() {
      ctx.progress({ done: counters.pastas, counters });
      if (Date.now() - lastLog > 10000) {
        lastLog = Date.now();
        ctx.log.info(`Varredura | pastas=${counters.pastas} | assets=${counters.assets_no_aem} | grupos=${counters.grupos} | pode apagar=${counters.pode_apagar} (${formatBytes(counters.bytes_pode_apagar)}) | não apagar=${counters.nao_apagar}`);
      }
    }

    async function downloadHash(copy) {
      const result = await downloadLimiter.run(async () => {
        const buffer = await client.downloadAsset(copy.path);
        return crypto.createHash('sha1').update(buffer).digest('hex');
      });
      if (result === LIMITER_STOPPED) throw new Error('execução parada');
      counters.baixados_para_hash += 1;
      return result;
    }

    function addGroup(folderPath, copies, { truth = null, why = '', situation, lines = 0 }) {
      groupSeq += 1;
      const groupId = groupSeq;
      const location = parseFundPath(`${folderPath}/x`);
      const similarity = nameSimilarity(copies.map((copy) => copy.name));
      const inSheet = copies.filter((copy) => copy.sheet?.inSheet).length;
      const sheetLines = new Set(copies.flatMap((copy) => (copy.sheet?.lines || []).map(lineId)));
      counters[`grupos_${situation}`] += 1;
      if (!examples.has(situation)) examples.set(situation, []);
      if (examples.get(situation).length < 3) examples.get(situation).push({ folderPath, copies });

      for (const copy of copies) {
        if (copy.verdict === VERDICTS.truth) counters.fonte_de_verdade += 1;
        else if (copy.verdict === VERDICTS.deletable) {
          counters.pode_apagar += 1;
          counters.bytes_pode_apagar += copy.info.size || 0;
        } else if (copy.verdict === VERDICTS.protected) counters.nao_apagar += 1;
        else counters.revisar += 1;

        const isTruth = copy === truth;
        reportRows.push([
          groupId,
          copy.verdict,
          copy.origin,
          copy.explanation,
          // colunas da versao anterior
          situation === SITUATIONS.unverified ? 'nao_verificado' : isTruth ? 'manter' : 'duplicado',
          isTruth ? why : '',
          copy.name,
          copy.path,
          folderPath,
          location.fundoId,
          location.categoriaId,
          copies.length,
          similarity,
          truth && !isTruth ? truth.path : '',
          copy.sheet ? (copy.sheet.inSheet ? 'sim' : 'não') : '',
          copy.sheet?.matchedBy || '',
          copy.sheet?.reason ? REASON_LABEL[copy.sheet.reason] : '',
          (copy.sheet?.elsewhere || []).join(' | '),
          copy.sheet ? inSheet : '',
          LEGACY_ORIGIN[situation],
          matchSheet ? sheetLines.size : '',
          (copy.sheet?.lines || []).map(lineId).join(' | '),
          formatTableDate(copy.line?.createdAt ?? null),
          // colunas novas
          situation,
          lineLabel(copy.line),
          copy.line?.docId || '',
          formatTableDate(copy.line?.referenceDate ?? null).slice(0, 10),
          matchSheet ? lines : '',
          copy.info.published,
          copy.info.lastReplicated,
          copy.hash || '',
          copy.hashSource,
          copy.info.size ?? '',
          copy.info.size !== null ? formatBytes(copy.info.size) : '',
          copy.info.created,
          copy.info.createdBy,
          copy.info.modified,
          copy.info.title,
          `${client.url}/assetdetails.html${encodeURI(copy.path)}`
        ]);

        if (copy.verdict === VERDICTS.deletable) {
          const holder = copy.holder || truth;
          deletableRows.push([situation, copy.path, holder?.path || '', lineLabel(holder?.line), copy.info.published, copy.info.size ?? '', copy.explanation]);
        }
        if ((situation === SITUATIONS.db || situation === SITUATIONS.both) && copy.line) {
          dbDuplicateRows.push([
            groupId,
            copy === truth ? 'fonte de verdade' : 'duplicada no banco',
            String(copy.line.sourceCsv).replace(/\.(csv|xlsx)$/i, ''),
            copy.line.lineNumber,
            copy.line.docIdLabel || '',
            copy.line.docId || '',
            copy.line.docCaminho || '',
            formatTableDate(copy.line.createdAt),
            formatTableDate(copy.line.referenceDate).slice(0, 10),
            copy.path,
            copy.hash || ''
          ]);
        }
        ctx.item({
          status: VERDICT_ITEM_STATUS[copy.verdict],
          stage: situation,
          source: truth && copy !== truth ? truth.path : null,
          target: copy.path,
          detail: copy.explanation
        });
      }

      const byVerdict = (verdict) => copies.filter((copy) => copy.verdict === verdict);
      const deletable = byVerdict(VERDICTS.deletable);
      const protectedCopies = byVerdict(VERDICTS.protected);
      groupRows.push([
        groupId,
        situation,
        LEGACY_ORIGIN[situation],
        SITUATION_LABEL[situation],
        folderPath,
        location.fundoId,
        location.categoriaId,
        copies.length,
        matchSheet ? lines : '',
        truth?.name || '',
        truth?.path || '',
        lineLabel(truth?.line),
        why,
        deletable.length,
        deletable.map((copy) => copy.name).join(' | '),
        protectedCopies.length,
        protectedCopies.map((copy) => `${copy.name} (${lineLabel(copy.line)})`).join(' | '),
        byVerdict(VERDICTS.review).length,
        copies.filter((copy) => copy.line).map((copy) => lineLabel(copy.line)).join(' | '),
        similarity,
        copies.filter((copy) => copy.info.status === 'published' || copy.info.status === 'modified').length,
        copies[0].info.size ?? '',
        formatBytes(deletable.reduce((sum, copy) => sum + (copy.info.size || 0), 0)),
        copies[0].hash || ''
      ]);
    }

    /**
     * Compara os assets de uma pasta: so arquivos de mesmo tamanho podem ser
     * iguais; entre eles, o hash decide.
     */
    async function compareFolder(assets, folderPath) {
      const bySize = new Map();
      for (const asset of assets) {
        const info = describeAsset(asset.node);
        const metadata = asset.node?.['jcr:content']?.metadata || {};
        const copy = { path: asset.path, name: path.posix.basename(asset.path), info, hash: String(metadata['dam:sha1'] || '').toLowerCase() || null, hashSource: '', line: null };
        if (copy.hash) copy.hashSource = 'dam:sha1';
        if (matchSheet) copy.sheet = matchSheet(copy.path);
        // Sem tamanho na metadata nao da para pre-filtrar: cada um no seu grupo, pelo hash
        const sizeKey = info.size ?? `?${copy.hash || copy.path}`;
        if (!bySize.has(sizeKey)) bySize.set(sizeKey, []);
        bySize.get(sizeKey).push(copy);
      }

      let folderGroups = 0;
      let folderExtra = 0;
      let folderDeletable = 0;
      let folderProtected = 0;
      let folderBytes = 0;
      for (const candidates of bySize.values()) {
        if (candidates.length < 2) continue;
        for (const copy of candidates.filter((item) => !item.hash)) {
          counters.sem_hash_no_aem += 1;
          if (!params.hashMissing) continue;
          try {
            copy.hash = await downloadHash(copy);
            copy.hashSource = 'baixado';
          } catch (error) {
            counters.falha_hash += 1;
            hashFailures.push([copy.path, error.message]);
            ctx.item({ status: 'failed', stage: 'hash', target: copy.path, detail: `falha ao baixar para comparar: ${error.message}` });
            ctx.log.error(`Falha ao baixar ${copy.path} para comparar: ${error.message}`);
          }
        }

        const byHash = new Map();
        const unverified = [];
        for (const copy of candidates) {
          if (!copy.hash) {
            unverified.push(copy);
            continue;
          }
          if (!byHash.has(copy.hash)) byHash.set(copy.hash, []);
          byHash.get(copy.hash).push(copy);
        }
        for (const copies of byHash.values()) {
          if (copies.length < 2) continue;
          const judged = judgeGroup(copies, { keep: params.keep, preferPublished: params.preferPublished, withSheet: Boolean(matchSheet) });
          addGroup(folderPath, copies, judged);
          counters.grupos += 1;
          counters.copias_a_mais += copies.length - 1;
          folderGroups += 1;
          folderExtra += copies.length - 1;
          for (const copy of copies) {
            if (copy.verdict === VERDICTS.deletable) {
              folderDeletable += 1;
              folderBytes += copy.info.size || 0;
            } else if (copy.verdict === VERDICTS.protected) folderProtected += 1;
          }
        }
        // Mesmo tamanho, mas sem hash para confirmar: entra no relatorio para revisao
        const unmatched = [...unverified, ...Array.from(byHash.values()).filter((copies) => copies.length === 1).flat()];
        if (unverified.length && unmatched.length >= 2) {
          for (const copy of unmatched) {
            copy.origin = copy.sheet ? (copy.sheet.inSheet ? COPY_ORIGIN.db : COPY_ORIGIN.none) : COPY_ORIGIN.unknown;
            copy.verdict = VERDICTS.review;
            copy.explanation = `Mesmo tamanho de outro arquivo da pasta, mas ${copy.hash ? 'o outro' : 'este'} não tem hash para confirmar se é o mesmo conteúdo.`;
          }
          addGroup(folderPath, unmatched, { situation: SITUATIONS.unverified });
        }
      }

      if (folderGroups) {
        const location = parseFundPath(`${folderPath}/x`);
        folderRows.push([folderPath, location.kind, location.fundoId, location.categoriaId, assets.length, folderGroups, folderExtra, folderDeletable, folderProtected, folderBytes, formatBytes(folderBytes)]);
      }
    }

    ctx.phase('scan');
    const scanner = createFolderScanner(ctx, client, {
      concurrency: params.listConcurrency,
      ignored,
      counters,
      // Downloads de hash nao seguram a vaga de leitura de pasta
      onAssets: (assets, folderPath) => {
        counters.assets_no_aem += assets.length;
        pendingFolders.push(compareFolder(assets, folderPath).catch((error) => {
          ctx.log.error(`Falha ao comparar ${folderPath}: ${error.message}`);
        }));
      },
      onFolderDone: report
    });
    const { failedFolders, incompleteRoots, missingRoots } = await scanner.scan(roots);
    if (params.hashMissing && counters.sem_hash_no_aem) {
      ctx.phase('hash');
      ctx.log.info(`Aguardando hash de ${counters.sem_hash_no_aem - counters.baixados_para_hash - counters.falha_hash} arquivo(s) sem dam:sha1...`);
    }
    await Promise.all(pendingFolders);
    report();

    // Relatorios
    reportRows.sort((a, b) => a[8].localeCompare(b[8]) || a[0] - b[0] || VERDICT_ORDER.indexOf(a[1]) - VERDICT_ORDER.indexOf(b[1]) || a[7].localeCompare(b[7]));
    const reportPath = await writeCsvFile(
      ctx.reportPath('duplicados-mesmo-conteudo.csv'),
      [
        'grupo', 'veredito', 'origem_copia', 'explicacao',
        'acao', 'por_que_manter', 'arquivo', 'aem_path', 'pasta', 'fundo_id', 'categoria_id', 'copias_no_grupo', 'semelhanca_nome', 'copia_mantida',
        'na_planilha', 'planilha_casou_por', 'motivo_fora_planilha', 'na_planilha_em', 'copias_do_grupo_na_planilha', 'origem_duplicidade', 'linhas_na_tabela', 'linha_tabela', 'criado_na_tabela',
        'situacao_grupo', 'linha_banco', 'id_documento_banco', 'data_referencia_banco', 'copias_com_linha_propria',
        'publicado', 'ultima_publicacao', 'sha1', 'origem_hash', 'tamanho_bytes', 'tamanho', 'criado_no_aem', 'criado_por', 'alterado_em', 'titulo', 'link_author'
      ],
      reportRows
    );
    ctx.artifact({ label: `Duplicados por arquivo, com veredito (${reportRows.length})`, path: reportPath, kind: 'duplicates' });

    groupRows.sort((a, b) => a[4].localeCompare(b[4]) || a[0] - b[0]);
    const groupsPath = await writeCsvFile(
      ctx.reportPath('duplicados-por-grupo.csv'),
      ['grupo', 'situacao_grupo', 'origem_duplicidade', 'o_que_aconteceu', 'pasta', 'fundo_id', 'categoria_id', 'copias', 'copias_com_linha_propria', 'fonte_de_verdade', 'fonte_aem_path', 'linha_banco_da_fonte', 'por_que_e_a_fonte', 'pode_apagar', 'pode_apagar_arquivos', 'nao_apagar', 'nao_apagar_arquivos', 'revisar', 'linhas_no_banco', 'semelhanca_nome', 'copias_publicadas', 'tamanho_arquivo_bytes', 'espaco_liberado', 'sha1'],
      groupRows
    );
    ctx.artifact({ label: `Duplicados por grupo (${groupRows.length})`, path: groupsPath, kind: 'duplicates-groups' });

    if (deletableRows.length) {
      deletableRows.sort((a, b) => a[1].localeCompare(b[1]));
      const deletablePath = await writeCsvFile(
        ctx.reportPath('duplicados-pode-apagar.csv'),
        ['motivo', 'aem_path', 'fonte_de_verdade', 'linha_banco_da_fonte', 'publicado', 'tamanho_bytes', 'explicacao'],
        deletableRows
      );
      ctx.artifact({ label: `Pode apagar (${deletableRows.length}, ${formatBytes(counters.bytes_pode_apagar)})`, path: deletablePath, kind: 'duplicates-deletable' });
    }
    if (dbDuplicateRows.length) {
      dbDuplicateRows.sort((a, b) => a[0] - b[0] || (a[1] === 'fonte de verdade' ? -1 : 1));
      const dbPath = await writeCsvFile(
        ctx.reportPath('duplicados-no-banco.csv'),
        ['grupo', 'papel', 'planilha', 'linha', 'coluna_id', 'id_documento', 'caminho_no_banco', 'criado_no_banco', 'data_referencia', 'aem_path', 'sha1'],
        dbDuplicateRows
      );
      ctx.artifact({ label: `Duplicados no banco, para corrigir a tabela (${dbDuplicateRows.length} linhas)`, path: dbPath, kind: 'report' });
    }
    if (folderRows.length) {
      folderRows.sort((a, b) => b[6] - a[6] || a[0].localeCompare(b[0]));
      const foldersPath = await writeCsvFile(
        ctx.reportPath('duplicados-por-pasta.csv'),
        ['pasta', 'tipo', 'fundo_id', 'categoria_id', 'arquivos_na_pasta', 'grupos', 'copias_a_mais', 'pode_apagar', 'nao_apagar', 'tamanho_pode_apagar_bytes', 'tamanho_pode_apagar'],
        folderRows
      );
      ctx.artifact({ label: `Resumo por pasta (${folderRows.length})`, path: foldersPath, kind: 'report' });
    }
    if (failedFolders.length || hashFailures.length) {
      const failuresPath = await writeCsvFile(ctx.reportPath('duplicados-erros.csv'), ['caminho', 'erro'], [...failedFolders, ...hashFailures]);
      ctx.artifact({ label: `Erros (${failedFolders.length + hashFailures.length})`, path: failuresPath, kind: 'report' });
    }

    ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo');
    ctx.log.kv('Pastas lidas', counters.pastas);
    ctx.log.kv('Assets no AEM', counters.assets_no_aem);
    ctx.log.kv('Grupos de mesmo conteúdo', counters.grupos);
    ctx.log.kv('Cópias a mais', counters.copias_a_mais);
    if (matchSheet) {
      ctx.log.section('Origem da duplicidade');
      for (const situation of [SITUATIONS.load, SITUATIONS.db, SITUATIONS.both, SITUATIONS.none]) {
        ctx.log.kv(situation, `${counters[`grupos_${situation}`]} grupo(s): ${SITUATION_LABEL[situation]}`);
      }
      ctx.log.section('O que fazer com cada cópia');
      ctx.log.kv(VERDICTS.truth, `${counters.fonte_de_verdade} arquivo(s): um por grupo, é o que fica`);
      ctx.log.kv(VERDICTS.deletable, `${counters.pode_apagar} arquivo(s), ${formatBytes(counters.bytes_pode_apagar)}: criados na carga, nenhuma linha do banco depende deles`);
      ctx.log.kv(VERDICTS.protected, `${counters.nao_apagar} arquivo(s): têm linha própria no banco; apagar só depois de excluir a linha da tabela`);
    }
    if (counters.revisar) ctx.log.kv(VERDICTS.review, `${counters.revisar} arquivo(s): ${matchSheet ? 'sem hash para confirmar' : 'rode com as planilhas do banco para decidir'}`);
    if (examples.size && matchSheet) {
      ctx.log.section('Exemplos');
      for (const situation of [SITUATIONS.load, SITUATIONS.db, SITUATIONS.both, SITUATIONS.none]) {
        for (const { folderPath, copies } of examples.get(situation) || []) {
          ctx.log.info(`[${situation}] ${folderPath}`);
          for (const copy of [...copies].sort((a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict))) {
            ctx.log.info(`    ${copy.verdict.padEnd(16)} ${copy.name} | ${copy.explanation}`);
          }
        }
      }
    }
    ctx.log.kv('Candidatos sem dam:sha1', `${counters.sem_hash_no_aem} (baixados para calcular: ${counters.baixados_para_hash})`);
    ctx.log.kv('Pastas com erro', counters.pastas_com_erro);
    if (incompleteRoots.length) ctx.log.warn(`Varredura incompleta em ${incompleteRoots.join(', ')}: as subpastas não puderam ser listadas.`);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    ctx.summary({
      cards: [
        { label: 'Grupos duplicados', value: counters.grupos, tone: counters.grupos ? 'warning' : 'success' },
        ...(matchSheet ? [
          { label: 'Criados na carga', value: counters[`grupos_${SITUATIONS.load}`] + counters[`grupos_${SITUATIONS.both}`], tone: 'muted' },
          { label: 'Duplicados no banco', value: counters[`grupos_${SITUATIONS.db}`] + counters[`grupos_${SITUATIONS.both}`], tone: 'muted' },
          { label: 'Fonte de verdade', value: counters.fonte_de_verdade, tone: 'success' },
          { label: 'Pode apagar', value: counters.pode_apagar, tone: counters.pode_apagar ? 'warning' : 'muted' },
          { label: 'Não apagar', value: counters.nao_apagar, tone: counters.nao_apagar ? 'danger' : 'muted' }
        ] : [
          { label: 'Cópias a mais', value: counters.copias_a_mais, tone: counters.copias_a_mais ? 'warning' : 'muted' }
        ]),
        { label: 'Revisar', value: counters.revisar, tone: counters.revisar ? 'warning' : 'muted' },
        { label: 'Erros', value: counters.pastas_com_erro + counters.falha_hash, tone: counters.pastas_com_erro + counters.falha_hash ? 'danger' : 'muted' }
      ]
    });

    if (missingRoots.length === roots.length) {
      return { outcome: 'failed', error: `Nenhuma das pastas existe no AEM: ${roots.join(', ')}` };
    }
    return { outcome: counters.pastas_com_erro || counters.falha_hash || incompleteRoots.length ? 'warning' : 'success' };
  },

  _internals: { nameSimilarity, pickKeeper, buildSheetMatcher, judgeGroup, lineLabel, VERDICTS, SITUATIONS, COPY_ORIGIN }
};
