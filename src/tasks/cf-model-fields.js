'use strict';

const { writeCsvFile } = require('../core/csv');
const sync = require('../core/cf-sync');
const validate = require('./cf-validate');

// Situacao de cada campo: model do AEM x mapeamento do app x CFs existentes
const SITUATION = {
  mapped: 'mapeado',
  newMapped: 'novo_mapeado',
  noSource: 'sem_origem_na_tabela',
  notInModel: 'falta_no_model',
  onlyInCfs: 'so_nos_cfs',
  modelUnread: 'model_nao_lido'
};

const SITUATION_TEXT = {
  [SITUATION.mapped]: 'campo do model preenchido a partir da tabela',
  [SITUATION.newMapped]: 'campo novo do model com coluna na tabela: o "Atualizar CFs divergentes" preenche os CFs vazios',
  [SITUATION.noSource]: 'campo do model sem coluna na tabela: não é preenchido pela migração',
  [SITUATION.notInModel]: 'o app tem origem para o campo, mas o model deste ambiente não tem o campo: fica de fora',
  [SITUATION.onlyInCfs]: 'propriedade gravada nos CFs que não existe mais no model',
  [SITUATION.modelUnread]: 'model não lido: campos novos ficam de fora'
};

function situationOf({ model, inModel, appType }) {
  if (!model?.fields) return appType ? SITUATION.modelUnread : SITUATION.onlyInCfs;
  if (inModel && appType) return appType.optional ? SITUATION.newMapped : SITUATION.mapped;
  if (inModel) return SITUATION.noSource;
  if (appType) return SITUATION.notInModel;
  return SITUATION.onlyInCfs;
}

/**
 * Para uma entidade: cada campo do model, do app e dos CFs, com quantos CFs ja tem
 * valor, quantas linhas da tabela tem valor e quantos CFs vazios a tabela preencheria.
 * Monta o esperado com todos os campos do app (mesmo os que faltam no model) para
 * mostrar o que a tabela tem.
 */
function analyzeEntity(entity, tables, inventory) {
  const entry = inventory.get(entity.id);
  const model = inventory.modelOf(entity.id);
  const helpers = sync.makeHelpers(inventory, entity, 'validate');
  const allowed = inventory.allowedFields(entity);
  const pairs = [];
  const seen = new Set();
  let rowErrors = 0;
  for (const row of entity.rows(tables)) {
    try {
      const expected = sync.buildExpected(entity, row, helpers);
      if (!expected.key || seen.has(expected.key)) continue;
      seen.add(expected.key);
      pairs.push({ expected, fragment: entry.byKey.get(expected.key) || null });
    } catch (error) {
      if (!(error instanceof sync.RowError)) throw error;
      rowErrors += 1;
    }
  }

  const modelFields = new Map((model?.fields || []).map((field) => [field.name, field]));
  const cfProperties = new Set(entry.fragments.flatMap((fragment) => Object.keys(fragment.master)));
  const names = [...new Set([...modelFields.keys(), ...Object.keys(entity.fields), ...cfProperties])];

  const fields = [];
  const fills = [];
  for (const name of names) {
    const modelField = modelFields.get(name) || null;
    const appType = entity.fields[name] || null;
    const situation = situationOf({ model, inModel: Boolean(modelField), appType });
    const cfsWithValue = entry.fragments.filter((fragment) => !sync.isBlank(fragment.master[name])).length;
    const rowsWithValue = appType ? pairs.filter(({ expected }) => !sync.isBlank(expected.fields[name])).length : 0;
    let toFill = 0;
    if (appType && allowed.has(name)) {
      for (const { expected, fragment } of pairs) {
        if (!fragment || sync.isBlank(expected.fields[name]) || !sync.isBlank(fragment.master[name])) continue;
        toFill += 1;
        if (appType.optional) fills.push([entity.id, expected.key, fragment.path, name, sync.comparable(expected.fields[name], appType)]);
      }
    }
    const notes = [];
    if (modelField && appType && model.source === 'openapi' && modelField.type && modelField.type !== appType.type) notes.push(`tipo no model "${modelField.type}" ≠ app "${appType.type}"`);
    fields.push({
      name,
      label: modelField?.label || '',
      modelType: modelField?.type || '',
      appType: appType?.type || '',
      situation,
      source: appType ? (appType.source || 'mapeado') : '',
      cfs: entry.fragments.length,
      cfsWithValue,
      rowsWithValue,
      toFill,
      notes
    });
  }
  return { model, fields, fills, rowErrors };
}

module.exports = {
  id: 'cf-model-fields',
  name: 'Campos dos models × CFs (BEM DTVM)',
  category: 'Content Fragments',
  description: 'Lê o model de cada entidade no AEM e compara com o mapeamento do app e com os CFs: campos novos do model, quais têm coluna na tabela, quantos CFs já estão preenchidos e quantos a tabela preencheria. Somente leitura; o preenchimento é feito pelo "Atualizar CFs divergentes".',
  params: validate.COMMON_PARAMS.filter((param) => param.key !== 'onlyActive'),

  title(params, envNames) {
    return `Campos dos models: ${validate.title(params, envNames)}`;
  },

  async run(ctx, params) {
    ctx.plan([{ key: 'load', label: 'Leitura das tabelas, dos CFs e dos models' }, { key: 'compare', label: 'Comparação dos campos' }]);
    ctx.log.section('Campos dos models × CFs × tabelas');
    ctx.phase('load');
    const { selected, inventory, tables } = await validate.prepare(ctx, { ...params, onlyActive: false });
    if (ctx.stopping) return { outcome: 'stopped' };

    ctx.phase('compare', { total: selected.length });
    const counters = { models_lidos: 0, models_nao_lidos: 0, novos_mapeados: 0, a_preencher: 0, sem_origem: 0, falta_no_model: 0, so_nos_cfs: 0 };
    const fieldRows = [];
    const fillRows = [];
    let done = 0;

    for (const entity of selected) {
      const { model, fields, fills, rowErrors } = analyzeEntity(entity, tables, inventory);
      counters[model?.fields ? 'models_lidos' : 'models_nao_lidos'] += 1;
      ctx.log.section(`${entity.label} — model ${entity.model}${model?.fields ? ` (${model.fields.length} campos, ${model.source})` : `: ${model?.error || 'não lido'}`}`);
      if (rowErrors) ctx.log.warn(`${entity.label}: ${rowErrors} linha(s) da tabela com erro (veja o "Validar CFs × tabelas")`);
      for (const field of fields) {
        if (field.situation === SITUATION.newMapped) {
          counters.novos_mapeados += 1;
          counters.a_preencher += field.toFill;
        } else if (field.situation === SITUATION.noSource) counters.sem_origem += 1;
        else if (field.situation === SITUATION.notInModel) counters.falta_no_model += 1;
        else if (field.situation === SITUATION.onlyInCfs) counters.so_nos_cfs += 1;

        const status = {
          [SITUATION.mapped]: 'success',
          [SITUATION.newMapped]: field.toFill ? 'pending' : 'success',
          [SITUATION.noSource]: 'missing',
          [SITUATION.notInModel]: 'diff',
          [SITUATION.onlyInCfs]: 'extra',
          [SITUATION.modelUnread]: 'failed'
        }[field.situation];
        const numbers = `${field.cfsWithValue}/${field.cfs} CFs com valor, ${field.rowsWithValue} linha(s) da tabela com valor${field.toFill ? `, ${field.toFill} CF(s) a preencher` : ''}`;
        const detail = [field.situation, numbers, field.source && field.source !== 'mapeado' ? `origem ${field.source}` : '', ...field.notes].filter(Boolean).join(' | ');
        ctx.item({ status, stage: entity.id, source: `${entity.label}: ${field.name}`, target: `${sync.MODELS_ROOT}/${entity.model}`, detail });
        if (field.situation !== SITUATION.mapped || field.notes.length) ctx.log.info(`${field.name}: ${detail}`);
        fieldRows.push([entity.id, entity.model, field.name, field.label, field.modelType, field.appType, field.situation, field.source, field.cfs, field.cfsWithValue, field.rowsWithValue, field.toFill, [SITUATION_TEXT[field.situation], ...field.notes].join('; ')]);
      }
      fillRows.push(...fills);
      done += 1;
      ctx.progress({ done, counters });
    }

    const fieldsPath = await writeCsvFile(ctx.reportPath('cf-campos-models.csv'), ['entidade', 'model', 'campo', 'rotulo', 'tipo_model', 'tipo_app', 'situacao', 'origem_tabela', 'cfs_total', 'cfs_com_valor', 'linhas_com_valor', 'cfs_a_preencher', 'detalhe'], fieldRows);
    const fillsPath = await writeCsvFile(ctx.reportPath('cf-campos-novos-a-preencher.csv'), ['entidade', 'chave', 'cf', 'campo', 'valor_tabela'], fillRows);
    ctx.artifact({ label: 'Campos por model', path: fieldsPath, kind: 'report' });
    ctx.artifact({ label: 'CFs a preencher (campos novos)', path: fillsPath, kind: 'report' });

    ctx.log.section('Resumo');
    for (const [key, value] of Object.entries(counters)) ctx.log.kv(key, value);
    ctx.summary({
      cards: [
        { label: 'Models lidos', value: counters.models_lidos, tone: counters.models_nao_lidos ? 'warning' : 'success' },
        { label: 'Campos novos com origem', value: counters.novos_mapeados, tone: 'muted' },
        { label: 'CF × campo a preencher', value: counters.a_preencher, tone: counters.a_preencher ? 'warning' : 'success' },
        { label: 'Sem origem na tabela', value: counters.sem_origem, tone: 'muted' },
        { label: 'Falta no model', value: counters.falta_no_model, tone: counters.falta_no_model ? 'warning' : 'muted' },
        { label: 'Models não lidos', value: counters.models_nao_lidos, tone: counters.models_nao_lidos ? 'danger' : 'muted' }
      ]
    });
    return { outcome: counters.models_nao_lidos ? 'warning' : 'success' };
  },

  _internals: { analyzeEntity, situationOf, SITUATION }
};
