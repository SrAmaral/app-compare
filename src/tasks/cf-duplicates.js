'use strict';

const path = require('path');
const { writeCsvFile } = require('../core/csv');
const sync = require('../core/cf-sync');
const { ENTITIES, resolveEntities } = require('../cf-entities');
const cfValidate = require('./cf-validate');
const { _internals: { buildReferrers } } = require('./cf-delete-orphans');

// Como achar a linha da tabela e o nome/CNPJ de cada entidade (mesma chave da validacao)
const RULES = {
  distribuidores: { table: 'SBDIS_DISTRIBUTOR', idColumn: 'DIS_N_ID', rowKey: (row) => sync.id(row.DIS_N_ID), nameColumn: 'DIS_C_NAME', nameField: 'name', cnpjColumn: 'DIS_C_CNPJ', cnpjField: 'cnpj' },
  gestores: { table: 'SBMNG_MANAGER', idColumn: 'MNG_N_ID', rowKey: (row) => sync.id(row.MNG_N_ID), nameColumn: 'MNG_C_NAME', nameField: 'name', cnpjColumn: 'MNG_C_CNPJ', cnpjField: 'cnpj' },
  assessores: { table: 'SBAAG_AUTONOMOUS_AGENT', idColumn: 'AAG_C_CNPJ', rowKey: (row) => sync.digits(row.AAG_C_CNPJ), nameColumn: 'AAG_C_NAME', nameField: 'razaoSocial' },
  'categorias-documentos': { table: 'SBDCA_DOCUMENTCATEGORY', idColumn: 'DCA_N_ID', rowKey: (row) => sync.id(row.DCA_N_ID), nameColumn: 'DCA_C_NAME', nameField: 'name' },
  'categorias-fundos': { table: 'TB_FUNDO175_CATEGORY', idColumn: 'CATEGORY_ID', rowKey: (row) => sync.id(row.CATEGORY_ID), nameColumn: 'CATEGORY_NAME', nameField: 'name' },
  tipificacao: { table: 'TB_FUNDO175_TYPIFICATION', idColumn: 'TYPIFICATION_ID', rowKey: (row) => sync.id(row.TYPIFICATION_ID), nameColumn: 'TYPIFICATION_NAME', nameField: 'name' },
  tributacao: { table: 'TB_FUNDO175_TRIBUTATION', idColumn: 'TRIBUTATION_ID', rowKey: (row) => sync.id(row.TRIBUTATION_ID), nameColumn: 'TRIBUTATION_NAME', nameField: 'name' },
  // classe = CNPJ do fundo 175; nome vem de outra fonte (CLASSE A, CLASSE B... repetem entre fundos): nao entra
  'classes-fundos': { table: 'TB_NEW_FUNDO175', idColumn: 'FUNDO175_CNPJ', rowKey: (row) => sync.digits(row.FUNDO175_CNPJ), idField: 'id' },
  fundos: { table: 'TB_NEW_FUNDO175', idColumn: 'FUNDO175_ID', rowKey: (row) => sync.id(row.FUNDO175_ID), nameColumn: 'FUNDO175_NOME', nameField: 'nome', cnpjColumn: 'FUNDO175_CNPJ', cnpjField: 'cnpj' }
};

const VERDICT = {
  truth: 'FONTE_DE_VERDADE',
  keep: 'NAO_APAGAR',
  delete: 'PODE_APAGAR',
  review: 'REVISAR'
};

// Situacao do grupo: de onde veio a duplicidade (mesma regra dos documentos)
const SITUATION = {
  table: 'duplicado_na_tabela',
  creation: 'duplicado_na_criacao',
  both: 'tabela_e_criacao',
  none: 'fora_da_tabela'
};

const SITUATION_TEXT = {
  [SITUATION.table]: 'a duplicidade já existe na tabela: cada CF tem a sua linha (mesmo nome/CNPJ cadastrado mais de uma vez na origem)',
  [SITUATION.creation]: 'a duplicidade foi criada no AEM: uma linha na tabela e CF(s) a mais sem linha própria',
  [SITUATION.both]: 'a tabela já tem linhas repetidas e ainda há CF(s) a mais, sem linha, criados no AEM',
  [SITUATION.none]: 'nenhum CF do grupo tem linha na tabela: todos foram criados no AEM'
};

const ITEM_STATUS = {
  [VERDICT.truth]: 'truth',
  [VERDICT.keep]: 'protected',
  [VERDICT.delete]: 'deletable',
  [VERDICT.review]: 'duplicate'
};

function plainText(value) {
  return sync.comparable(value, { type: 'long-text' });
}

function validCnpj(value) {
  const digits = sync.digits(value);
  return digits.length === 14 && !/^0+$/.test(digits) ? digits : '';
}

function isPublished(fragment) {
  return fragment.replication === 'Activate';
}

function createdAt(fragment) {
  const time = Date.parse(fragment.created || '');
  return Number.isFinite(time) ? time : Infinity;
}

function lineLabel(line) {
  return `${line.table} linha ${line.line} (${line.idColumn} ${line.id}${line.active ? '' : ', inativo'})`;
}

// Uniao de conjuntos: CFs ligados por qualquer criterio formam um grupo
function createUnion(size) {
  const parent = Array.from({ length: size }, (_, index) => index);
  const find = (index) => (parent[index] === index ? index : (parent[index] = find(parent[index])));
  return { find, join(a, b) { parent[find(a)] = find(b); } };
}

/**
 * Linhas da tabela por chave e duplicidades da propria tabela (mesmo nome ou
 * CNPJ em linhas diferentes).
 */
function indexTable(entity, rule, tables) {
  const rows = tables[rule.table] || [];
  const byKey = new Map();
  const byName = new Map();
  const byCnpj = new Map();
  rows.forEach((row, index) => {
    const key = rule.rowKey(row);
    if (!key) return;
    const line = { table: rule.table, line: index + 2, idColumn: rule.idColumn, id: sync.text(row[rule.idColumn]), active: entity.isActive(row), name: rule.nameColumn ? sync.text(row[rule.nameColumn]) : '', key };
    if (!byKey.has(key)) byKey.set(key, line);
    const add = (map, value) => {
      if (!value) return;
      if (!map.has(value)) map.set(value, []);
      map.get(value).push(line);
    };
    if (rule.nameColumn) add(byName, sync.nameKey(row[rule.nameColumn]));
    if (rule.cnpjColumn) add(byCnpj, validCnpj(row[rule.cnpjColumn]));
  });
  const duplicates = [];
  for (const [criterion, map] of [['mesmo nome', byName], ['mesmo CNPJ', byCnpj]]) {
    for (const [value, lines] of map) {
      const distinctKeys = new Set(lines.map((line) => line.key));
      if (distinctKeys.size > 1) duplicates.push({ criterion, value, lines });
    }
  }
  return { byKey, duplicates };
}

// Valores de cada criterio de um CF
function criteriaOf(entity, rule, fragment) {
  const values = [];
  const key = entity.cfKey(fragment.master);
  if (key) values.push(['mesma chave', key]);
  if (rule.idField) {
    const value = sync.id(fragment.master[rule.idField]);
    if (value) values.push([`mesmo ${rule.idField}`, value]);
  }
  if (rule.nameField) {
    const value = sync.nameKey(plainText(fragment.master[rule.nameField]) || fragment.title);
    if (value) values.push(['mesmo nome', value]);
  }
  if (rule.cnpjField) {
    const value = validCnpj(fragment.master[rule.cnpjField]);
    if (value) values.push(['mesmo CNPJ', value]);
  }
  return values;
}

/**
 * Agrupa os CFs de uma entidade e julga cada grupo:
 * - cada linha da tabela fica com um CF (o melhor dos que tem a chave dela);
 * - CF com linha propria = veio da tabela; sem = criado no AEM;
 * - fonte de verdade: tem linha (ativa primeiro), mais referenciado, publicado, mais antigo;
 * - CF com linha propria nunca e apagavel (a duplicidade e da tabela);
 * - CF sem linha: pode apagar, ou revisar se outro CF aponta para ele.
 */
function analyzeEntity(entity, rule, fragments, table, referrers) {
  const copies = fragments.map((fragment) => ({
    fragment,
    key: entity.cfKey(fragment.master),
    criteria: criteriaOf(entity, rule, fragment),
    refs: Array.from(referrers.get(fragment.path) || []),
    published: isPublished(fragment),
    outsideFolder: !fragment.path.startsWith(`${sync.CF_ROOT}/${entity.folder}/`),
    line: null
  }));
  const better = (a, b) => (b.refs.length - a.refs.length)
    || (Number(b.published) - Number(a.published))
    || (createdAt(a.fragment) - createdAt(b.fragment))
    || (a.fragment.path.length - b.fragment.path.length)
    || a.fragment.path.localeCompare(b.fragment.path);

  // Cada linha da tabela com um CF so (o melhor entre os de mesma chave)
  const byKey = new Map();
  for (const copy of copies) {
    if (!copy.key) continue;
    if (!byKey.has(copy.key)) byKey.set(copy.key, []);
    byKey.get(copy.key).push(copy);
  }
  for (const [key, list] of byKey) {
    const line = table.byKey.get(key);
    if (line) list.slice().sort(better)[0].line = line;
  }

  const union = createUnion(copies.length);
  const firstByValue = new Map();
  copies.forEach((copy, index) => {
    for (const [criterion, value] of copy.criteria) {
      const id = `${criterion}\u0000${value}`;
      if (firstByValue.has(id)) union.join(index, firstByValue.get(id));
      else firstByValue.set(id, index);
    }
  });
  const members = new Map();
  copies.forEach((copy, index) => {
    const root = union.find(index);
    if (!members.has(root)) members.set(root, []);
    members.get(root).push(copy);
  });

  const groups = [];
  for (const list of members.values()) {
    if (list.length < 2) continue;
    // criterios que de fato ligam 2+ CFs do grupo
    const counts = new Map();
    for (const copy of list) for (const [criterion, value] of copy.criteria) {
      const id = `${criterion}=${value}`;
      counts.set(id, (counts.get(id) || 0) + 1);
    }
    const criteria = Array.from(counts.entries()).filter(([, count]) => count > 1).map(([id]) => id);
    const withLine = list.filter((copy) => copy.line);
    const created = list.filter((copy) => !copy.line);
    let situation;
    if (withLine.length >= 2) situation = created.length ? SITUATION.both : SITUATION.table;
    else if (withLine.length === 1) situation = SITUATION.creation;
    else situation = SITUATION.none;

    const ordered = list.slice().sort((a, b) => (Number(Boolean(b.line)) - Number(Boolean(a.line)))
      || (Number(Boolean(b.line?.active)) - Number(Boolean(a.line?.active)))
      || better(a, b));
    const truth = ordered[0];
    const why = truth.line
      ? (withLine.length > 1
        ? `tem linha na tabela (${lineLabel(truth.line)})${truth.line.active ? ', ativa' : ''}${truth.refs.length ? `, referenciado por ${truth.refs.length} CF(s)` : ''}${truth.published ? ', publicado' : ''}`
        : `único CF do grupo com linha na tabela (${lineLabel(truth.line)})`)
      : `nenhum tem linha na tabela; ${truth.refs.length ? `mais referenciado (${truth.refs.length} CF(s))` : truth.published ? 'publicado' : 'o mais antigo'}`;

    for (const copy of list) {
      copy.origin = copy.line ? 'tabela' : 'criacao';
      if (copy === truth) {
        copy.verdict = truth.line ? VERDICT.truth : VERDICT.review;
        copy.explanation = truth.line ? `fonte de verdade: ${why}` : `sugestão de manter (${why}); nenhum CF do grupo está na tabela: confirme qual vale`;
      } else if (copy.line) {
        copy.verdict = VERDICT.keep;
        copy.explanation = `tem linha própria (${lineLabel(copy.line)}): a duplicidade está na tabela; apagar o CF deixa a linha sem CF. Corrija a tabela antes`;
      } else if (copy.refs.length) {
        copy.verdict = VERDICT.review;
        copy.explanation = `sem linha na tabela (criado no AEM), mas referenciado por ${copy.refs.length} CF(s): aponte para ${truth.fragment.path} antes de apagar`;
      } else if (!truth.line) {
        copy.verdict = VERDICT.review;
        copy.explanation = 'sem linha na tabela (criado no AEM); nenhum CF do grupo está na tabela: confirme qual vale';
      } else {
        copy.verdict = VERDICT.delete;
        const sameKey = copy.key && copy.key === truth.key;
        copy.explanation = `sem linha própria (criado no AEM)${sameKey ? `; mesma chave ${copy.key} da fonte` : ''}: cópia de ${truth.fragment.path}`;
        copy.sameKeyAsTruth = Boolean(sameKey);
      }
      copy.truth = truth;
    }
    groups.push({ entity, list: ordered, truth, why, situation, criteria });
  }
  return groups;
}

module.exports = {
  id: 'cf-duplicates',
  name: 'CFs duplicados (BEM DTVM)',
  category: 'Content Fragments',
  description: 'Encontra, em cada entidade (fundos, classes, gestores, categorias...), content fragments duplicados: mesma chave, mesmo nome (sem acento/caixa/espaço) ou mesmo CNPJ. Com as tabelas, diz se a duplicidade já existe na tabela (cada CF tem a sua linha) ou foi criada no AEM (CF a mais sem linha), qual é a fonte de verdade, quais podem ser apagados e quais não. Lista também as linhas repetidas nas próprias tabelas. Só gera relatório: não altera nada no AEM.',
  params: [
    cfValidate.COMMON_PARAMS.find((field) => field.key === 'env'),
    cfValidate.COMMON_PARAMS.find((field) => field.key === 'tablesFolder'),
    cfValidate.COMMON_PARAMS.find((field) => field.key === 'entity'),
    { key: 'wholeTree', type: 'boolean', label: 'Procurar em todo content-fragments (não só na pasta de cada entidade)', default: true, help: 'Acha também CF do model da entidade guardado em outra pasta.' }
  ],

  title(params, envNames) {
    const option = cfValidate.COMMON_PARAMS.find((field) => field.key === 'entity').options.find((item) => item.value === params.entity);
    return `CFs duplicados: ${option && params.entity !== 'all' ? option.label.replace(/ \(.*/, '') : 'Todas as entidades'} × ${envNames.env || '?'}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    ctx.plan([{ key: 'load', label: 'Leitura das tabelas e dos CFs' }, { key: 'compare', label: 'Agrupamento' }]);
    ctx.log.section('CFs duplicados (BEM DTVM)');
    ctx.phase('load');
    const client = ctx.client('env', { maxAttempts: 4, timeoutMs: 180000, minDelayMs: 2000, linearBackoff: true });
    const { selected } = resolveEntities(params.entity || 'all');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Entidades', selected.map((entity) => entity.label).join(', '));
    ctx.log.kv('Pasta das tabelas', params.tablesFolder);

    const tableNames = [...new Set(ENTITIES.flatMap((entity) => entity.tables))];
    const { tables, files } = sync.loadTables(params.tablesFolder, tableNames);
    for (const tableName of tableNames) ctx.log.info(`${tableName}: ${tables[tableName].length} linha(s) — ${path.basename(files[tableName])}`);

    // Todas as entidades no inventario: as referencias vem de qualquer uma
    const inventory = new sync.Inventory(ENTITIES);
    if (params.wholeTree) {
      const all = await sync.fetchFragments(client, sync.CF_ROOT);
      ctx.log.info(`${all.length} CF(s) em ${sync.CF_ROOT}`);
      for (const entity of ENTITIES) {
        const modelPath = `${sync.MODELS_ROOT}/${entity.model}`;
        inventory.set(entity, all.filter((fragment) => fragment.model === modelPath));
      }
    } else {
      for (const entity of ENTITIES) {
        if (ctx.stopping) break;
        inventory.set(entity, await sync.fetchFragments(client, inventory.folderOf(entity)));
      }
    }
    if (ctx.stopping) return { outcome: 'stopped' };
    const referrers = buildReferrers(inventory);

    ctx.phase('compare', { total: selected.length });
    const groups = [];
    const tableDuplicates = [];
    const perEntity = [];
    for (const entity of sync.sortByDependencies(selected, ENTITIES)) {
      const rule = RULES[entity.id];
      const table = indexTable(entity, rule, tables);
      const fragments = inventory.get(entity.id).fragments;
      const found = analyzeEntity(entity, rule, fragments, table, referrers);
      groups.push(...found);
      for (const duplicate of table.duplicates) tableDuplicates.push({ entity, ...duplicate });
      const copies = found.reduce((sum, group) => sum + group.list.length, 0);
      perEntity.push({ entity, fragments: fragments.length, groups: found, copies, tableDuplicates: table.duplicates.length });
      ctx.log.info(`${entity.label}: ${fragments.length} CF(s), ${found.length} grupo(s) duplicado(s) com ${copies} CF(s); ${table.duplicates.length} repetição(ões) na tabela`);
      ctx.progress({ done: perEntity.length });
    }

    // Relatorios
    const counters = { grupos: groups.length, cfs_duplicados: 0, fontes: 0, pode_apagar: 0, nao_apagar: 0, revisar: 0, fora_da_pasta: 0, repeticoes_na_tabela: tableDuplicates.length };
    const bySituation = Object.fromEntries(Object.values(SITUATION).map((situation) => [situation, 0]));
    const fileRows = [];
    const groupRows = [];
    const deletableRows = [];
    groups.forEach((group, index) => {
      const number = index + 1;
      bySituation[group.situation] += 1;
      const pick = (verdict) => group.list.filter((copy) => copy.verdict === verdict);
      for (const copy of group.list) {
        counters.cfs_duplicados += 1;
        if (copy.verdict === VERDICT.truth) counters.fontes += 1;
        if (copy.verdict === VERDICT.delete) counters.pode_apagar += 1;
        if (copy.verdict === VERDICT.keep) counters.nao_apagar += 1;
        if (copy.verdict === VERDICT.review) counters.revisar += 1;
        if (copy.outsideFolder) counters.fora_da_pasta += 1;
        fileRows.push([
          number, group.entity.id, group.situation, copy.origin, group.criteria.join('; '), copy.verdict,
          copy.fragment.path, copy.fragment.title, copy.key, copy.line ? lineLabel(copy.line) : '',
          copy.published ? 'sim' : 'não', copy.refs.length, copy.refs.slice(0, 5).join(' | '),
          copy.outsideFolder ? 'sim' : 'não', copy.fragment.created || '', group.truth.fragment.path, copy.explanation
        ]);
        ctx.item({
          status: ITEM_STATUS[copy.verdict],
          stage: group.entity.id,
          source: `${group.entity.label}: grupo ${number} (${group.criteria.join('; ')})`,
          target: copy.fragment.path,
          detail: `${copy.verdict} | ${copy.explanation}`
        });
        if (copy.verdict === VERDICT.delete) {
          deletableRows.push(['cf_duplicado', copy.fragment.path, group.entity.id, copy.key, copy.fragment.title, group.truth.fragment.path, copy.published ? 'sim' : 'não', copy.sameKeyAsTruth ? 'sim' : 'não', copy.explanation]);
        }
      }
      const names = (list) => list.map((copy) => copy.fragment.path).join(' | ');
      groupRows.push([
        number, group.entity.id, group.situation, SITUATION_TEXT[group.situation], group.criteria.join('; '), group.list.length,
        group.list.filter((copy) => copy.line).length, group.truth.fragment.path, group.truth.line ? lineLabel(group.truth.line) : '', group.why,
        pick(VERDICT.delete).length, names(pick(VERDICT.delete)), pick(VERDICT.keep).length, names(pick(VERDICT.keep)),
        pick(VERDICT.review).length, names(pick(VERDICT.review)),
        group.list.filter((copy) => copy.line).map((copy) => lineLabel(copy.line)).join(' | ')
      ]);
    });

    const fileHeaders = ['grupo', 'entidade', 'situacao_grupo', 'origem', 'criterios', 'veredito', 'cf', 'titulo', 'chave', 'linha_tabela', 'publicado', 'referenciado_por', 'referencias', 'fora_da_pasta', 'criado_em', 'fonte_de_verdade', 'explicacao'];
    const filesPath = await writeCsvFile(ctx.reportPath('cf-duplicados.csv'), fileHeaders, fileRows);
    const groupsPath = await writeCsvFile(ctx.reportPath('cf-duplicados-por-grupo.csv'), ['grupo', 'entidade', 'situacao_grupo', 'o_que_aconteceu', 'criterios', 'cfs', 'cfs_com_linha_propria', 'fonte_de_verdade', 'linha_da_fonte', 'por_que_e_a_fonte', 'pode_apagar', 'pode_apagar_cfs', 'nao_apagar', 'nao_apagar_cfs', 'revisar', 'revisar_cfs', 'linhas_na_tabela'], groupRows);
    const deletablePath = await writeCsvFile(ctx.reportPath('cf-duplicados-pode-apagar.csv'), ['motivo', 'aem_path', 'entidade', 'chave', 'titulo', 'fonte_de_verdade', 'publicado', 'mesma_chave_da_fonte', 'explicacao'], deletableRows);
    const tablePath = await writeCsvFile(ctx.reportPath('cf-duplicados-na-tabela.csv'), ['entidade', 'tabela', 'criterio', 'valor', 'linhas', 'ids', 'nomes'], tableDuplicates.map((duplicate) => [
      duplicate.entity.id, duplicate.lines[0].table, duplicate.criterion, duplicate.value, duplicate.lines.length,
      duplicate.lines.map((line) => `${line.id}${line.active ? '' : ' (inativo)'}`).join(' | '),
      Array.from(new Set(duplicate.lines.map((line) => line.name))).join(' | ')
    ]));
    const summaryPath = await writeCsvFile(ctx.reportPath('cf-duplicados-resumo.csv'), ['entidade', 'cfs', 'grupos', 'cfs_em_grupos', ...Object.values(SITUATION), 'pode_apagar', 'nao_apagar', 'revisar', 'repeticoes_na_tabela'], perEntity.map((entry) => {
      const copies = entry.groups.flatMap((group) => group.list);
      return [
        entry.entity.id, entry.fragments, entry.groups.length, entry.copies,
        ...Object.values(SITUATION).map((situation) => entry.groups.filter((group) => group.situation === situation).length),
        copies.filter((copy) => copy.verdict === VERDICT.delete).length,
        copies.filter((copy) => copy.verdict === VERDICT.keep).length,
        copies.filter((copy) => copy.verdict === VERDICT.review).length,
        entry.tableDuplicates
      ];
    }));
    ctx.artifact({ label: 'CFs duplicados (um por linha)', path: filesPath, kind: 'cf-duplicates' });
    ctx.artifact({ label: 'Por grupo', path: groupsPath, kind: 'cf-duplicates-groups' });
    ctx.artifact({ label: `Pode apagar (${deletableRows.length})`, path: deletablePath, kind: 'cf-duplicates-deletable' });
    ctx.artifact({ label: 'Repetições nas tabelas', path: tablePath, kind: 'report' });
    ctx.artifact({ label: 'Resumo por entidade', path: summaryPath, kind: 'report' });

    ctx.log.section('Origem da duplicidade');
    for (const [situation, count] of Object.entries(bySituation)) ctx.log.kv(situation, `${count} grupo(s): ${SITUATION_TEXT[situation]}`);
    ctx.log.section('O que fazer com cada CF');
    ctx.log.kv(VERDICT.truth, `${counters.fontes} (fica: tem linha na tabela)`);
    ctx.log.kv(VERDICT.delete, `${counters.pode_apagar} (sem linha, ninguém aponta para ele)`);
    ctx.log.kv(VERDICT.keep, `${counters.nao_apagar} (tem linha própria: corrigir a tabela antes)`);
    ctx.log.kv(VERDICT.review, `${counters.revisar} (sem linha, mas referenciado, ou grupo sem nenhum CF na tabela)`);
    if (counters.fora_da_pasta) ctx.log.kv('Fora da pasta da entidade', counters.fora_da_pasta);
    ctx.log.kv('Repetições nas tabelas', counters.repeticoes_na_tabela);
    if (groups.length) {
      ctx.log.section('Exemplos');
      for (const group of groups.slice(0, 10)) {
        ctx.log.info(`${group.entity.label} | ${group.situation} | ${group.criteria.join('; ')}`);
        for (const copy of group.list) ctx.log.info(`   ${copy.verdict.padEnd(16)} ${copy.fragment.path}${copy.line ? ` [${lineLabel(copy.line)}]` : ' [sem linha]'}${copy.refs.length ? ` (${copy.refs.length} ref.)` : ''}`);
      }
    }
    if (deletableRows.some((row) => row[7] === 'sim')) {
      ctx.log.warn('Há cópias com a mesma chave da fonte: "Despublicar e excluir CFs só no AEM" não as exclui (a chave está na tabela).');
    }
    ctx.log.kv('Tempo total', `${Math.round((Date.now() - startedAt) / 1000)}s`);

    ctx.summary({
      cards: [
        { label: 'Grupos duplicados', value: counters.grupos, tone: counters.grupos ? 'warning' : 'success' },
        { label: 'Duplicado na tabela', value: bySituation[SITUATION.table] + bySituation[SITUATION.both], tone: 'muted' },
        { label: 'Criado no AEM', value: bySituation[SITUATION.creation] + bySituation[SITUATION.both] + bySituation[SITUATION.none], tone: 'muted' },
        { label: 'Pode apagar', value: counters.pode_apagar, tone: counters.pode_apagar ? 'warning' : 'muted' },
        { label: 'Não apagar', value: counters.nao_apagar, tone: 'muted' },
        { label: 'Revisar', value: counters.revisar, tone: counters.revisar ? 'warning' : 'muted' },
        { label: 'Repetições nas tabelas', value: counters.repeticoes_na_tabela, tone: 'muted' }
      ]
    });
    return { outcome: 'success' };
  },

  _internals: { analyzeEntity, indexTable, RULES, VERDICT, SITUATION }
};
