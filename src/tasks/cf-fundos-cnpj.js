'use strict';

const path = require('path');
const { writeCsvFile } = require('../core/csv');
const sync = require('../core/cf-sync');
const fundos = require('../cf-entities/fundos');
const cfValidate = require('./cf-validate');

const TABLE = 'TB_NEW_FUNDO175';

// De onde vem a repeticao do CNPJ
const SITUATION = {
  base: 'duplicado_na_base',
  adobe: 'duplicado_so_na_adobe',
  both: 'base_e_adobe'
};

const SITUATION_TEXT = {
  [SITUATION.base]: 'o CNPJ já está repetido na base: cada fundo tem a sua linha na tabela',
  [SITUATION.adobe]: 'a base tem no máximo uma linha com o CNPJ; o(s) fundo(s) a mais existem só na Adobe (AEM)',
  [SITUATION.both]: 'o CNPJ já está repetido na base e ainda há fundo(s) a mais que existem só na Adobe (AEM)'
};

// Onde cada fundo do grupo existe
const WHERE = {
  both: 'base_e_adobe',
  base: 'so_na_base',
  adobe: 'so_na_adobe'
};

const ITEM_STATUS = {
  [WHERE.both]: 'duplicate',
  [WHERE.base]: 'missing',
  [WHERE.adobe]: 'extra'
};

function validCnpj(value) {
  const digits = sync.digits(value);
  return digits.length === 14 && !/^0+$/.test(digits) ? digits : '';
}

function createdAt(fragment) {
  const time = Date.parse(fragment.created || '');
  return Number.isFinite(time) ? time : Infinity;
}

function lineLabel(line) {
  return `${TABLE} linha ${line.line} (FUNDO175_ID ${line.id}${line.active ? '' : ', inativo'})`;
}

/**
 * Agrupa os fundos pelo CNPJ (o CNPJ e o id):
 * - cada linha da base fica com um CF (o melhor dos que tem o fundoId dela);
 * - linha com CF = existe na base e na Adobe; linha sem CF = so na base;
 * - CF sem linha (fundoId fora da base ou copia de mesma chave) = so na Adobe;
 * - grupo = CNPJ com 2+ fundos entre linhas da base e CFs so na Adobe.
 */
function analyzeFunds(rows, fragments) {
  const lines = [];
  const lineById = new Map();
  rows.forEach((row, index) => {
    const id = sync.id(row.FUNDO175_ID);
    if (!id || lineById.has(id)) return;
    const line = { line: index + 2, id, name: sync.text(row.FUNDO175_NOME), cnpj: validCnpj(row.FUNDO175_CNPJ), active: fundos.isActive(row), cf: null };
    lines.push(line);
    lineById.set(id, line);
  });

  const cfs = fragments.map((fragment) => ({
    fragment,
    key: fundos.cfKey(fragment.master),
    ownCnpj: validCnpj(fragment.master.cnpj),
    published: fragment.replication === 'Activate',
    line: null
  }));
  const better = (a, b) => (Number(b.published) - Number(a.published))
    || (createdAt(a.fragment) - createdAt(b.fragment))
    || (a.fragment.path.length - b.fragment.path.length)
    || a.fragment.path.localeCompare(b.fragment.path);
  const byKey = new Map();
  for (const cf of cfs) {
    if (!cf.key) continue;
    if (!byKey.has(cf.key)) byKey.set(cf.key, []);
    byKey.get(cf.key).push(cf);
  }
  for (const [key, list] of byKey) {
    const line = lineById.get(key);
    if (!line) continue;
    const best = list.slice().sort(better)[0];
    best.line = line;
    line.cf = best;
  }

  // Um item por linha da base + um por CF so na Adobe
  const items = [
    ...lines.map((line) => ({ cnpj: line.cnpj, where: line.cf ? WHERE.both : WHERE.base, line, cf: line.cf })),
    ...cfs.filter((cf) => !cf.line).map((cf) => ({ cnpj: cf.ownCnpj, where: WHERE.adobe, line: null, cf }))
  ];
  for (const item of items) item.explanation = explain(item, lineById);

  const byCnpj = new Map();
  for (const item of items) {
    if (!item.cnpj) continue;
    if (!byCnpj.has(item.cnpj)) byCnpj.set(item.cnpj, []);
    byCnpj.get(item.cnpj).push(item);
  }
  const order = { [WHERE.both]: 0, [WHERE.base]: 1, [WHERE.adobe]: 2 };
  const groups = [];
  for (const [cnpj, list] of byCnpj) {
    if (list.length < 2) continue;
    const inBase = list.filter((item) => item.line).length;
    const onlyAdobe = list.length - inBase;
    const situation = inBase >= 2 ? (onlyAdobe ? SITUATION.both : SITUATION.base) : SITUATION.adobe;
    list.sort((a, b) => (order[a.where] - order[b.where])
      || (Number(Boolean(b.line?.active)) - Number(Boolean(a.line?.active)))
      || (Number(a.line?.id || Infinity) - Number(b.line?.id || Infinity))
      || (a.cf && b.cf ? better(a.cf, b.cf) : 0));
    groups.push({ cnpj, list, situation, inBase, onlyAdobe });
  }
  groups.sort((a, b) => Object.values(SITUATION).indexOf(a.situation) - Object.values(SITUATION).indexOf(b.situation)
    || Number(a.list[0].line?.id || Infinity) - Number(b.list[0].line?.id || Infinity)
    || a.cnpj.localeCompare(b.cnpj));

  const onlyAdobe = items.filter((item) => item.where === WHERE.adobe);
  const baseCnpjs = new Map();
  for (const line of lines) {
    if (!line.cnpj) continue;
    if (!baseCnpjs.has(line.cnpj)) baseCnpjs.set(line.cnpj, []);
    baseCnpjs.get(line.cnpj).push(line);
  }
  return { lines, cfs, items, groups, onlyAdobe, baseCnpjs };
}

function explain(item, lineById) {
  const { line, cf } = item;
  if (item.where === WHERE.base) return `linha da base sem CF no AEM (${lineLabel(line)})`;
  if (item.where === WHERE.both) {
    const diverge = cf.ownCnpj && cf.ownCnpj !== line.cnpj ? `; atenção: o CF tem o CNPJ ${sync.formatCnpj(cf.ownCnpj)}, diferente da base` : '';
    const empty = !cf.ownCnpj ? '; o CF está sem CNPJ (usado o da base)' : '';
    return `existe na base (${lineLabel(line)}) e na Adobe${diverge}${empty}`;
  }
  const original = cf.key && lineById.get(cf.key);
  if (original?.cf) return `só na Adobe: cópia com o mesmo fundoId ${cf.key} de ${original.cf.fragment.path}`;
  if (cf.key) return `só na Adobe: fundoId ${cf.key} não existe na base`;
  return 'só na Adobe: CF sem fundoId';
}

function yesNo(value) {
  return value ? 'sim' : 'não';
}

module.exports = {
  id: 'cf-fundos-cnpj',
  name: 'Fundos duplicados por CNPJ (BEM DTVM)',
  category: 'Content Fragments',
  description: 'Agrupa os fundos pelo CNPJ (o CNPJ é o id) e lista todo CNPJ com mais de um fundo: se a repetição já existe na base (TB_NEW_FUNDO175, cada fundo com a sua linha) ou se o fundo a mais existe só na Adobe (CF sem linha na base). Lista também todos os fundos que existem só na Adobe, repetidos ou não. Só gera relatório: não altera nada no AEM.',
  params: [
    cfValidate.COMMON_PARAMS.find((field) => field.key === 'env'),
    cfValidate.COMMON_PARAMS.find((field) => field.key === 'tablesFolder'),
    { key: 'wholeTree', type: 'boolean', label: 'Procurar em todo content-fragments (não só na pasta fundos)', default: true, help: 'Acha também CF do model de fundos guardado em outra pasta.' }
  ],

  title(params, envNames) {
    return `Fundos duplicados por CNPJ × ${envNames.env || '?'}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    ctx.plan([{ key: 'load', label: 'Leitura da base e dos CFs' }, { key: 'compare', label: 'Agrupamento por CNPJ' }]);
    ctx.log.section('Fundos duplicados por CNPJ (BEM DTVM)');
    ctx.phase('load');
    const client = ctx.client('env', { maxAttempts: 4, timeoutMs: 180000, minDelayMs: 2000, linearBackoff: true });
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Pasta das tabelas', params.tablesFolder);

    const { tables, files } = sync.loadTables(params.tablesFolder, [TABLE]);
    const rows = tables[TABLE];
    ctx.log.info(`${TABLE}: ${rows.length} linha(s) — ${path.basename(files[TABLE])}`);

    const modelPath = `${sync.MODELS_ROOT}/${fundos.model}`;
    const folder = params.wholeTree ? sync.CF_ROOT : `${sync.CF_ROOT}/${fundos.folder}`;
    const fragments = (await sync.fetchFragments(client, folder)).filter((fragment) => fragment.model === modelPath);
    ctx.log.info(`${fragments.length} CF(s) de fundos (${fundos.model}) em ${folder}`);
    if (ctx.stopping) return { outcome: 'stopped' };

    ctx.phase('compare', { total: 1 });
    const result = analyzeFunds(rows, fragments);
    const { groups, onlyAdobe, baseCnpjs } = result;
    ctx.progress({ done: 1 });

    // Relatorios
    const bySituation = Object.fromEntries(Object.values(SITUATION).map((situation) => [situation, 0]));
    const groupOf = new Map();
    const itemRows = [];
    const groupRows = [];
    groups.forEach((group, index) => {
      const number = index + 1;
      bySituation[group.situation] += 1;
      for (const item of group.list) {
        groupOf.set(item, number);
        const { line, cf } = item;
        itemRows.push([
          number, sync.formatCnpj(group.cnpj), group.situation, item.where,
          line ? line.id : cf.key, line ? line.name : cf.fragment.title, line ? lineLabel(line) : '',
          line ? yesNo(line.active) : '', cf ? cf.fragment.path : '', cf ? cf.fragment.title : '',
          cf && cf.ownCnpj ? sync.formatCnpj(cf.ownCnpj) : '', cf ? yesNo(cf.published) : '', cf ? cf.fragment.created || '' : '',
          item.explanation
        ]);
        ctx.item({
          status: ITEM_STATUS[item.where],
          stage: group.situation,
          source: `CNPJ ${sync.formatCnpj(group.cnpj)} (grupo ${number})`,
          target: cf ? cf.fragment.path : lineLabel(line),
          detail: `${item.where} | ${item.explanation}`
        });
      }
      const inBase = group.list.filter((item) => item.line);
      groupRows.push([
        number, sync.formatCnpj(group.cnpj), group.situation, SITUATION_TEXT[group.situation],
        Array.from(new Set(group.list.map((item) => (item.line ? item.line.name : item.cf.fragment.title)))).join(' | '),
        group.list.length, group.inBase,
        inBase.map((item) => `${item.line.id}${item.line.active ? '' : ' (inativo)'}`).join(' | '),
        inBase.filter((item) => item.line.active).length,
        group.list.filter((item) => item.cf).length, group.onlyAdobe,
        group.list.filter((item) => item.cf).map((item) => item.cf.fragment.path).join(' | '),
        group.list.filter((item) => item.where === WHERE.adobe).map((item) => item.cf.fragment.path).join(' | '),
        group.list.filter((item) => item.where === WHERE.base).map((item) => item.line.id).join(' | ')
      ]);
    });

    const onlyAdobeRows = onlyAdobe.map((item) => {
      const { cf } = item;
      const sameCnpj = item.cnpj ? baseCnpjs.get(item.cnpj) || [] : [];
      return [
        cf.fragment.path, cf.fragment.title, cf.key, cf.ownCnpj ? sync.formatCnpj(cf.ownCnpj) : '',
        sameCnpj.length ? `sim: ${sameCnpj.map((line) => `${line.id}${line.active ? '' : ' (inativo)'}`).join(' | ')}` : 'não',
        groupOf.get(item) || '', yesNo(cf.published), cf.fragment.created || '', item.explanation
      ];
    });

    const counters = {
      linhas_na_base: result.lines.length,
      cnpjs_na_base: baseCnpjs.size,
      cfs_de_fundos: result.cfs.length,
      cnpjs_repetidos: groups.length,
      [SITUATION.base]: bySituation[SITUATION.base],
      [SITUATION.adobe]: bySituation[SITUATION.adobe],
      [SITUATION.both]: bySituation[SITUATION.both],
      fundos_nos_grupos: groups.reduce((sum, group) => sum + group.list.length, 0),
      fundos_a_mais: groups.reduce((sum, group) => sum + group.list.length - 1, 0),
      fundos_so_na_adobe: onlyAdobe.length,
      so_na_adobe_repetidos: onlyAdobe.filter((item) => groupOf.has(item)).length,
      so_na_adobe_sem_cnpj: onlyAdobe.filter((item) => !item.cnpj).length,
      linhas_sem_cf: result.lines.filter((line) => !line.cf).length,
      cnpj_do_cf_diverge_da_base: result.cfs.filter((cf) => cf.line && cf.ownCnpj && cf.ownCnpj !== cf.line.cnpj).length
    };

    const itemsPath = await writeCsvFile(ctx.reportPath('fundos-duplicados-cnpj.csv'), ['grupo', 'cnpj', 'situacao_grupo', 'onde_existe', 'fundo_id', 'nome', 'linha_na_base', 'ativo_na_base', 'cf', 'titulo_cf', 'cnpj_no_cf', 'publicado', 'criado_em', 'explicacao'], itemRows);
    const groupsPath = await writeCsvFile(ctx.reportPath('fundos-duplicados-cnpj-por-cnpj.csv'), ['grupo', 'cnpj', 'situacao_grupo', 'o_que_aconteceu', 'nomes', 'fundos', 'linhas_na_base', 'ids_na_base', 'ativos_na_base', 'cfs_na_adobe', 'so_na_adobe', 'cfs', 'cfs_so_na_adobe', 'linhas_sem_cf'], groupRows);
    const onlyAdobePath = await writeCsvFile(ctx.reportPath('fundos-so-na-adobe.csv'), ['cf', 'titulo', 'fundo_id', 'cnpj', 'cnpj_existe_na_base', 'grupo_duplicado', 'publicado', 'criado_em', 'explicacao'], onlyAdobeRows);
    const summaryPath = await writeCsvFile(ctx.reportPath('fundos-duplicados-cnpj-resumo.csv'), ['indicador', 'valor'], Object.entries(counters));
    ctx.artifact({ label: 'Fundos duplicados por CNPJ (um por linha)', path: itemsPath, kind: 'report' });
    ctx.artifact({ label: 'Por CNPJ', path: groupsPath, kind: 'report' });
    ctx.artifact({ label: `Fundos só na Adobe (${onlyAdobe.length})`, path: onlyAdobePath, kind: 'report' });
    ctx.artifact({ label: 'Resumo', path: summaryPath, kind: 'report' });

    ctx.log.section('Resultado');
    for (const [key, value] of Object.entries(counters)) ctx.log.kv(key, value);
    ctx.log.section('Origem da repetição');
    for (const [situation, count] of Object.entries(bySituation)) ctx.log.kv(situation, `${count} CNPJ(s): ${SITUATION_TEXT[situation]}`);
    if (groups.length) {
      ctx.log.section('Exemplos');
      for (const group of groups.slice(0, 10)) {
        ctx.log.info(`CNPJ ${sync.formatCnpj(group.cnpj)} | ${group.situation}`);
        for (const item of group.list) ctx.log.info(`   ${item.where.padEnd(13)} ${item.cf ? item.cf.fragment.path : '(sem CF)'}${item.line ? ` [${lineLabel(item.line)}]` : ' [sem linha]'}`);
      }
    }
    ctx.log.kv('Tempo total', `${Math.round((Date.now() - startedAt) / 1000)}s`);

    ctx.summary({
      cards: [
        { label: 'CNPJs repetidos', value: counters.cnpjs_repetidos, tone: counters.cnpjs_repetidos ? 'warning' : 'success' },
        { label: 'Repetido na base', value: bySituation[SITUATION.base] + bySituation[SITUATION.both], tone: 'muted' },
        { label: 'Repetido só na Adobe', value: bySituation[SITUATION.adobe] + bySituation[SITUATION.both], tone: 'muted' },
        { label: 'Fundos a mais', value: counters.fundos_a_mais, tone: 'muted' },
        { label: 'Fundos só na Adobe', value: counters.fundos_so_na_adobe, tone: counters.fundos_so_na_adobe ? 'warning' : 'success' },
        { label: 'Linhas sem CF', value: counters.linhas_sem_cf, tone: 'muted' }
      ]
    });
    return { outcome: 'success' };
  },

  _internals: { analyzeFunds, SITUATION, WHERE }
};
