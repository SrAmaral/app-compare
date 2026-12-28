'use strict';

const { writeCsvFile } = require('../core/csv');
const sync = require('../core/cf-sync');
const oldSite = require('../core/old-site');
const fundos = require('../cf-entities/fundos');
const cfValidate = require('./cf-validate');

// O site novo lista os CFs de fundos ativos (status = true) publicados.
// O site antigo lista os fundos RCVM 175 com o FUNDO175_ID (= fundoId do CF).
const SITUATION = {
  both: 'nos_dois',
  onlyOld: 'so_no_site_antigo',
  onlyNew: 'so_no_site_novo'
};

const REASON = {
  noCf: 'sem_cf',
  inactive: 'cf_inativo',
  unpublished: 'cf_nao_publicado',
  inactiveUnpublished: 'cf_inativo_e_nao_publicado',
  notInOld: 'nao_listado_no_site_antigo'
};

const REASON_TEXT = {
  [REASON.noCf]: 'o fundo aparece no site antigo, mas não existe CF com este fundoId nem com este CNPJ',
  [REASON.inactive]: 'o CF existe e está publicado, mas status = false: o site novo não mostra',
  [REASON.unpublished]: 'o CF está ativo, mas não está publicado: o site novo não mostra',
  [REASON.inactiveUnpublished]: 'o CF está inativo e não está publicado',
  [REASON.notInOld]: 'CF ativo e publicado que o site antigo não lista'
};

function plainName(value) {
  return oldSite.decodeHtml(String(value ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function cfInfo(fragment) {
  const { master } = fragment;
  return {
    fragment,
    key: fundos.cfKey(master),
    cnpj: String(master.cnpj ?? '').replace(/[^0-9A-Za-z]/g, '').toUpperCase(),
    nome: plainName(master.nome) || fragment.title,
    active: sync.bool(master.status) === true,
    published: fragment.replication === 'Activate',
    disableDate: sync.text(master.disableDate)
  };
}

const visible = (cf) => cf.active && cf.published;
const rank = (cf) => (visible(cf) ? 0 : cf.active ? 1 : cf.published ? 2 : 3);
const better = (a, b) => rank(a) - rank(b) || a.fragment.path.length - b.fragment.path.length || a.fragment.path.localeCompare(b.fragment.path);

function reasonOf(cf) {
  if (!cf) return REASON.noCf;
  if (!cf.active && !cf.published) return REASON.inactiveUnpublished;
  return cf.active ? REASON.unpublished : REASON.inactive;
}

function nameCompare(oldName, cfName) {
  if (!oldName || !cfName) return '';
  if (oldName.replace(/\s+/g, ' ').trim() === cfName) return 'sim';
  if (sync.nameKey(oldName) === sync.nameKey(cfName)) return 'so_acento_pontuacao';
  if (sync.sameText(cfName, oldName) || sync.sameText(oldName, cfName)) return 'cortado_100';
  return 'nao';
}

/**
 * Cruza a lista do site antigo com os CFs de fundos: primeiro pelo fundoId (= id do
 * site antigo), depois pelo CNPJ quando nao ha CF com o id. Cada fundo do site antigo
 * vira uma linha; cada CF visivel no site novo que nao casou com nenhum vira outra.
 */
function compareFunds(oldFunds, fragments) {
  const cfs = fragments.map(cfInfo);
  const byKey = new Map();
  const byCnpj = new Map();
  for (const cf of cfs) {
    if (cf.key) (byKey.get(cf.key) || byKey.set(cf.key, []).get(cf.key)).push(cf);
    if (cf.cnpj) (byCnpj.get(cf.cnpj) || byCnpj.set(cf.cnpj, []).get(cf.cnpj)).push(cf);
  }
  const used = new Set();
  const oldIds = new Set(oldFunds.map((fund) => fund.id));
  const done = new Set();
  const rows = [];
  for (const fund of oldFunds) {
    if (done.has(fund.id)) continue;
    done.add(fund.id);
    let matchedBy = 'fundoId';
    let candidates = (byKey.get(fund.id) || []).slice().sort(better);
    if (!candidates.length) {
      matchedBy = 'cnpj';
      candidates = (byCnpj.get(fund.cnpj) || []).filter((cf) => !used.has(cf) && !oldIds.has(cf.key)).sort(better);
    }
    const cf = candidates[0] || null;
    if (cf) used.add(cf);
    const shown = Boolean(cf && visible(cf));
    rows.push({
      situation: shown ? SITUATION.both : SITUATION.onlyOld,
      reason: shown ? '' : reasonOf(cf),
      matchedBy: cf ? matchedBy : '',
      old: fund,
      cf,
      extraCfs: candidates.length > 1 ? candidates.slice(1) : [],
      sameName: cf ? nameCompare(fund.nome, cf.nome) : '',
      sameCnpj: cf ? (cf.cnpj === fund.cnpj ? 'sim' : 'nao') : ''
    });
  }
  // CFs visiveis no site novo sem fundo no site antigo (um por fundoId)
  const extraByKey = new Map();
  for (const cf of cfs) {
    if (used.has(cf) || !visible(cf)) continue;
    if (cf.key && oldIds.has(cf.key)) continue;
    const key = cf.key || cf.fragment.path;
    if (!extraByKey.has(key)) extraByKey.set(key, []);
    extraByKey.get(key).push(cf);
  }
  for (const list of extraByKey.values()) {
    list.sort(better);
    rows.push({ situation: SITUATION.onlyNew, reason: REASON.notInOld, matchedBy: '', old: null, cf: list[0], extraCfs: list.slice(1), sameName: '', sameCnpj: '' });
  }
  const order = { [SITUATION.onlyOld]: 0, [SITUATION.onlyNew]: 1, [SITUATION.both]: 2 };
  rows.sort((a, b) => order[a.situation] - order[b.situation]
    || String(a.reason).localeCompare(String(b.reason))
    || Number(a.old?.id || a.cf?.key || Infinity) - Number(b.old?.id || b.cf?.key || Infinity));
  return { rows, cfs, oldIds };
}

function itemStatus(row) {
  if (row.situation === SITUATION.onlyOld) return 'missing';
  if (row.situation === SITUATION.onlyNew) return 'extra';
  return row.sameName === 'nao' || row.sameCnpj === 'nao' ? 'diff' : 'success';
}

module.exports = {
  id: 'site-antigo-cfs',
  name: 'Site antigo × CFs ativos (BEM DTVM)',
  category: 'Content Fragments',
  description: 'Lê a lista de fundos do site antigo (bemdtvm.bradesco › Informações aos Cotistas) e compara com os CFs de fundos ativos (status = true) e publicados, que é o que o site novo mostra: fundo que só aparece no antigo, fundo que só aparece no novo, e nome/CNPJ diferentes. Somente leitura.',
  params: [
    cfValidate.COMMON_PARAMS.find((field) => field.key === 'env'),
    { key: 'oldSiteUrl', type: 'text', label: 'Lista do site antigo (iframe)', default: oldSite.OLD_SITE_URL }
  ],

  title(params, envNames) {
    return `Site antigo × CFs ativos de ${envNames.env || '?'}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    ctx.plan([{ key: 'old', label: 'Lista do site antigo' }, { key: 'cfs', label: 'CFs de fundos no AEM' }, { key: 'compare', label: 'Comparação' }]);
    ctx.log.section('Site antigo × CFs ativos (BEM DTVM)');

    ctx.phase('old');
    const url = sync.text(params.oldSiteUrl) || oldSite.OLD_SITE_URL;
    ctx.log.kv('Site antigo', url);
    const old = await oldSite.fetchOldSiteFunds({
      url,
      shouldStop: () => ctx.stopping,
      onPage: ({ page, pages, funds }) => {
        ctx.log.info(`site antigo: página ${page}/${pages ?? '?'} (${funds} fundos)`);
        ctx.progress({ done: page, total: pages || page });
      }
    });
    if (!old.complete) return { outcome: 'stopped' };
    const uniqueIds = new Set(old.funds.map((fund) => fund.id)).size;
    ctx.log.kv('Fundos no site antigo', `${old.funds.length} (${uniqueIds} ids, ${new Set(old.funds.map((fund) => fund.cnpj)).size} CNPJs)`);

    ctx.phase('cfs');
    const client = ctx.client('env', { maxAttempts: 4, timeoutMs: 180000, minDelayMs: 2000, linearBackoff: true });
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    const folder = `${sync.CF_ROOT}/${fundos.folder}`;
    const modelPath = `${sync.MODELS_ROOT}/${fundos.model}`;
    const fragments = (await sync.fetchFragments(client, folder)).filter((fragment) => fragment.model === modelPath);
    ctx.log.info(`${fragments.length} CF(s) de fundos em ${folder}`);
    if (ctx.stopping) return { outcome: 'stopped' };

    ctx.phase('compare', { total: 1 });
    const { rows, cfs } = compareFunds(old.funds, fragments);
    const counters = {
      fundos_site_antigo: uniqueIds,
      cfs_de_fundos: cfs.length,
      cfs_ativos_publicados: cfs.filter(visible).length,
      [SITUATION.both]: 0,
      [SITUATION.onlyOld]: 0,
      [SITUATION.onlyNew]: 0,
      ...Object.fromEntries(Object.values(REASON).map((reason) => [reason, 0])),
      casados_por_cnpj: 0,
      nome_diferente: 0,
      nome_so_acento_pontuacao: 0,
      nome_cortado_100: 0,
      cnpj_diferente: 0,
      cf_repetido_mesmo_fundo: 0
    };
    const csvRows = [];
    for (const row of rows) {
      counters[row.situation] += 1;
      if (row.reason) counters[row.reason] += 1;
      if (row.matchedBy === 'cnpj') counters.casados_por_cnpj += 1;
      if (row.sameName === 'nao') counters.nome_diferente += 1;
      if (row.sameName === 'so_acento_pontuacao') counters.nome_so_acento_pontuacao += 1;
      if (row.sameName === 'cortado_100') counters.nome_cortado_100 += 1;
      if (row.sameCnpj === 'nao') counters.cnpj_diferente += 1;
      if (row.extraCfs.length) counters.cf_repetido_mesmo_fundo += 1;
      const { old: fund, cf } = row;
      const notes = [];
      if (row.reason) notes.push(REASON_TEXT[row.reason]);
      if (row.matchedBy === 'cnpj') notes.push(`casado pelo CNPJ: o CF tem fundoId ${cf.key || '(vazio)'}`);
      if (row.extraCfs.length) notes.push(`outro(s) CF(s) do mesmo fundo: ${row.extraCfs.map((item) => `${item.fragment.path} (${item.active ? 'ativo' : 'inativo'}, ${item.published ? 'publicado' : 'não publicado'})`).join(' | ')}`);
      csvRows.push([
        row.situation, row.reason, fund ? fund.id : cf.key, fund ? sync.formatCnpj(fund.cnpj) : '', fund ? fund.nome : '',
        cf ? cf.fragment.path : '', cf ? sync.formatCnpj(cf.cnpj) : '', cf ? cf.nome : '',
        cf ? (cf.active ? 'ativo' : 'inativo') : '', cf ? (cf.published ? 'sim' : 'não') : '', cf ? cf.disableDate : '',
        row.matchedBy, row.sameName, row.sameCnpj, notes.join('; ')
      ]);
      if (row.situation !== SITUATION.both || itemStatus(row) === 'diff') {
        ctx.item({
          status: itemStatus(row),
          stage: row.reason || 'divergencia',
          source: fund ? `${fund.id} ${fund.nome}` : `${cf.key} ${cf.nome}`,
          target: cf ? cf.fragment.path : '(sem CF)',
          detail: [row.situation, row.reason, row.sameName === 'nao' ? `nome diferente: "${cf.nome}"` : '', row.sameCnpj === 'nao' ? `CNPJ do CF ${sync.formatCnpj(cf.cnpj)}` : ''].filter(Boolean).join(' | ')
        });
      }
    }
    ctx.progress({ done: 1 });

    const reportPath = await writeCsvFile(ctx.reportPath('site-antigo-x-cfs.csv'), ['situacao', 'motivo', 'fundo_id', 'cnpj_site_antigo', 'nome_site_antigo', 'cf', 'cnpj_cf', 'nome_cf', 'status_cf', 'publicado', 'cf_desativado_em', 'casado_por', 'nome_igual', 'cnpj_igual', 'observacao'], csvRows);
    const oldPath = await writeCsvFile(ctx.reportPath('site-antigo-fundos.csv'), ['fundo_id', 'cnpj', 'nome'], old.funds.map((fund) => [fund.id, sync.formatCnpj(fund.cnpj), fund.nome]));
    const summaryPath = await writeCsvFile(ctx.reportPath('site-antigo-x-cfs-resumo.csv'), ['indicador', 'valor'], Object.entries(counters));
    ctx.artifact({ label: 'Site antigo × CFs (um fundo por linha)', path: reportPath, kind: 'report' });
    ctx.artifact({ label: `Lista do site antigo (${old.funds.length})`, path: oldPath, kind: 'report' });
    ctx.artifact({ label: 'Resumo', path: summaryPath, kind: 'report' });

    ctx.log.section('Resultado');
    for (const [key, value] of Object.entries(counters)) ctx.log.kv(key, value);
    ctx.log.kv('Tempo total', `${Math.round((Date.now() - startedAt) / 1000)}s`);
    const differences = counters[SITUATION.onlyOld] + counters[SITUATION.onlyNew];
    ctx.summary({
      cards: [
        { label: 'Nos dois sites', value: counters[SITUATION.both], tone: 'success' },
        { label: 'Só no site antigo', value: counters[SITUATION.onlyOld], tone: counters[SITUATION.onlyOld] ? 'warning' : 'success' },
        { label: 'Só no site novo', value: counters[SITUATION.onlyNew], tone: counters[SITUATION.onlyNew] ? 'warning' : 'success' },
        { label: 'Nome diferente', value: counters.nome_diferente, tone: counters.nome_diferente ? 'warning' : 'muted' },
        { label: 'CNPJ diferente', value: counters.cnpj_diferente, tone: counters.cnpj_diferente ? 'warning' : 'muted' },
        { label: 'CFs ativos publicados', value: counters.cfs_ativos_publicados, tone: 'muted' }
      ]
    });
    return { outcome: differences ? 'warning' : 'success' };
  },

  _internals: { compareFunds, cfInfo, nameCompare, SITUATION, REASON }
};
