'use strict';

const path = require('path');
const { writeCsvFile } = require('../core/csv');
const sync = require('../core/cf-sync');
const { ENTITIES, resolveEntities } = require('../cf-entities');

const ENTITY_OPTIONS = [
  { value: 'all', label: 'Todas' },
  ...ENTITIES.map((entity) => ({ value: entity.id, label: `${entity.label} (${entity.tables.join(' + ')})` }))
];

// Parametros e preparo compartilhados com cf-create
const COMMON_PARAMS = [
  { key: 'env', type: 'env', label: 'Ambiente AEM (author)', required: true, preferName: 'DEV' },
  { key: 'tablesFolder', type: 'folder', label: 'Pasta das tabelas exportadas', required: true, help: 'Pasta com os .xlsx do "Consulta das Bases - BEMDTVM" (ex.: SBDIS_DISTRIBUTOR_20261013220228.xlsx). Usa o mais recente de cada tabela.' },
  { key: 'entity', type: 'select', label: 'Entidade', default: 'all', options: ENTITY_OPTIONS },
  { key: 'onlyActive', type: 'boolean', label: 'Somente registros ativos na tabela', default: false }
];

async function prepare(ctx, params) {
  const client = ctx.client('env', { maxAttempts: 4, timeoutMs: 60000, minDelayMs: 2000, linearBackoff: true });
  const { selected, needed } = resolveEntities(params.entity || 'all');
  const tableNames = [...new Set(needed.flatMap((entity) => entity.tables))];

  ctx.log.kv('AEM', `${client.name} (${client.url})`);
  ctx.log.kv('Entidades', selected.map((entity) => entity.label).join(', '));
  ctx.log.kv('Pasta das tabelas', params.tablesFolder);
  ctx.log.kv('Somente ativos', params.onlyActive ? 'sim' : 'não');

  const { tables, files } = sync.loadTables(params.tablesFolder, tableNames);
  for (const tableName of tableNames) ctx.log.info(`${tableName}: ${tables[tableName].length} linha(s) — ${path.basename(files[tableName])}`);

  const inventory = new sync.Inventory(ENTITIES);
  for (const entity of needed) {
    if (ctx.stopping) break;
    const folder = inventory.folderOf(entity);
    const fragments = await sync.fetchFragments(client, folder);
    inventory.set(entity, fragments);
    const entry = inventory.get(entity.id);
    ctx.log.info(`${entity.label}: ${entry.fragments.length} CF(s) em ${folder}${entry.duplicates.length ? ` (${entry.duplicates.length} com chave repetida)` : ''}`);
  }

  // Campos de cada model: so grava/compara o que existe no model do AEM
  for (const entity of selected) {
    if (ctx.stopping) break;
    try {
      const model = await sync.fetchModelFields(client, entity);
      inventory.setModel(entity.id, model);
      const inModel = new Set(model.fields.map((field) => field.name));
      const notInApp = model.fields.filter((field) => !entity.fields[field.name]).map((field) => field.name);
      const notInModel = Object.keys(entity.fields).filter((name) => !inModel.has(name));
      ctx.log.info(`${entity.label}: model ${entity.model} com ${model.fields.length} campo(s) (${model.source})`);
      if (notInApp.length) ctx.log.warn(`${entity.label}: campos do model sem origem na tabela (não preenchidos): ${notInApp.join(', ')}`);
      if (notInModel.length) ctx.log.warn(`${entity.label}: campos do app que não existem no model (ignorados): ${notInModel.join(', ')}`);
    } catch (error) {
      inventory.setModel(entity.id, { error: error.message });
      const optional = Object.keys(entity.fields).filter((name) => entity.fields[name].optional);
      ctx.log.warn(`${entity.label}: ${error.message}${optional.length ? ` — campos novos ficam de fora: ${optional.join(', ')}` : ''}`);
    }
  }

  return { client, selected: sync.sortByDependencies(selected, ENTITIES), inventory, tables };
}

module.exports = {
  id: 'cf-validate',
  name: 'Validar CFs × tabelas (BEM DTVM)',
  category: 'Content Fragments',
  description: 'Compara cada linha das tabelas exportadas com o Content Fragment de mesma chave no AEM: novo (só na tabela), igual, divergente (campo a campo) ou só no AEM. Somente leitura.',
  params: COMMON_PARAMS,
  COMMON_PARAMS,
  prepare,

  title(params, envNames) {
    const entity = ENTITY_OPTIONS.find((option) => option.value === params.entity);
    return `${entity && params.entity !== 'all' ? entity.label.replace(/ \(.*/, '') : 'Todas as entidades'} × ${envNames.env || '?'}`;
  },

  async run(ctx, params) {
    ctx.plan([{ key: 'load', label: 'Leitura das tabelas e do AEM' }, { key: 'compare', label: 'Comparação' }]);
    ctx.log.section('Validação de Content Fragments × tabelas');
    ctx.phase('load');
    const { selected, inventory, tables } = await prepare(ctx, params);
    if (ctx.stopping) return { outcome: 'stopped' };

    const plans = selected.map((entity) => ({ entity, plan: sync.planEntity(entity, tables, inventory, { mode: 'validate', onlyActive: params.onlyActive }) }));
    const total = plans.reduce((sum, { plan }) => sum + plan.results.length + plan.onlyInAem.length, 0);
    ctx.phase('compare', { total });

    const counters = { iguais: 0, divergentes: 0, novos: 0, so_no_aem: 0, erros: 0, ignorados: 0 };
    const reportRows = [];
    const diffRows = [];
    const summaryRows = [];
    let done = 0;

    for (const { entity, plan } of plans) {
      const local = { iguais: 0, divergentes: 0, novos: 0, so_no_aem: 0, erros: 0, ignorados: 0 };
      for (const result of plan.results) {
        const source = `${entity.label}: ${result.key || '(sem chave)'}`;
        const target = result.fragment?.path || null;
        if (result.status === 'equal') {
          local.iguais += 1;
          ctx.item({ status: 'success', stage: entity.id, source, target, detail: 'igual' });
        } else if (result.status === 'diff') {
          local.divergentes += 1;
          const detail = result.diffs.map((diff) => `${diff.field}: AEM="${diff.aem}" tabela="${diff.table}"`).join('; ');
          ctx.item({ status: 'diff', stage: entity.id, source, target, detail });
          for (const diff of result.diffs) diffRows.push([entity.id, result.key, target, diff.field, diff.aem, diff.table]);
        } else if (result.status === 'new') {
          local.novos += 1;
          ctx.item({ status: 'missing', stage: entity.id, source, target: `${inventory.folderOf(entity)}/${result.expected.name}`, detail: `não existe no AEM: ${result.expected.title}` });
        } else if (result.status === 'error') {
          local.erros += 1;
          ctx.item({ status: 'failed', stage: entity.id, source, detail: result.error });
        } else {
          local.ignorados += 1;
          ctx.item({ status: 'skipped', stage: entity.id, source, detail: result.detail });
        }
        reportRows.push([entity.id, result.key || '', result.status, target || '', result.expected?.title || '', result.error || result.detail || (result.diffs || []).map((diff) => diff.field).join(' ')]);
        done += 1;
      }
      for (const fragment of plan.onlyInAem) {
        local.so_no_aem += 1;
        ctx.item({ status: 'extra', stage: entity.id, source: `${entity.label}: ${entity.cfKey(fragment.master) || '(sem chave)'}`, target: fragment.path, detail: 'só no AEM (não está na tabela)' });
        reportRows.push([entity.id, entity.cfKey(fragment.master) || '', 'only-in-aem', fragment.path, fragment.title, '']);
        done += 1;
      }
      for (const [key, value] of Object.entries(local)) counters[key] += value;
      summaryRows.push([entity.id, entity.tables.join('+'), entity.folder, local.iguais, local.divergentes, local.novos, local.so_no_aem, local.erros, local.ignorados]);
      ctx.log.info(`${entity.label}: ${local.iguais} iguais, ${local.divergentes} divergentes, ${local.novos} novos, ${local.so_no_aem} só no AEM, ${local.erros} erros`);
      ctx.progress({ done, counters });
    }

    const reportPath = await writeCsvFile(ctx.reportPath('cf-validacao.csv'), ['entidade', 'chave', 'status', 'cf', 'titulo', 'detalhe'], reportRows);
    const diffPath = await writeCsvFile(ctx.reportPath('cf-divergencias.csv'), ['entidade', 'chave', 'cf', 'campo', 'valor_aem', 'valor_tabela'], diffRows);
    const summaryPath = await writeCsvFile(ctx.reportPath('cf-resumo.csv'), ['entidade', 'tabelas', 'pasta', 'iguais', 'divergentes', 'novos', 'so_no_aem', 'erros', 'ignorados'], summaryRows);
    ctx.artifact({ label: 'Validação por linha', path: reportPath, kind: 'cf-validation' });
    ctx.artifact({ label: 'Divergências campo a campo', path: diffPath, kind: 'report' });
    ctx.artifact({ label: 'Resumo por entidade', path: summaryPath, kind: 'report' });

    ctx.log.section('Resumo');
    for (const [key, value] of Object.entries(counters)) ctx.log.kv(key, value);
    ctx.summary({
      cards: [
        { label: 'Iguais', value: counters.iguais, tone: 'success' },
        { label: 'Divergentes', value: counters.divergentes, tone: counters.divergentes ? 'warning' : 'muted' },
        { label: 'Novos (só na tabela)', value: counters.novos, tone: counters.novos ? 'warning' : 'muted' },
        { label: 'Só no AEM', value: counters.so_no_aem, tone: 'muted' },
        { label: 'Erros', value: counters.erros, tone: counters.erros ? 'danger' : 'muted' }
      ]
    });
    return { outcome: counters.erros ? 'warning' : 'success' };
  }
};
