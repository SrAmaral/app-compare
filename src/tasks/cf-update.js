'use strict';

const { writeCsvFile } = require('../core/csv');
const sync = require('../core/cf-sync');
const validate = require('./cf-validate');

const PUBLISH_BATCH = 50;
// O author de Prod tem mais de um servidor: logo depois de gravar, a leitura ou a publicacao
// podem cair num que ainda nao ve a alteracao (run 76). Reconfere e espera antes de publicar.
const VERIFY_ATTEMPTS = 4;
const VERIFY_PAUSE_MS = 2000;
const PUBLISH_SETTLE_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// Campos aplicados que ainda nao aparecem no CF, reconferindo algumas vezes antes de avisar
async function verifyApplied(client, entity, result, fragment, toApply) {
  const appliedNames = new Set(toApply.map((diff) => diff.field));
  let left = [];
  for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt += 1) {
    const readBack = await sync.readFragmentNode(client, fragment.path);
    left = sync.compareFields(entity, result.expected, readBack).filter((diff) => appliedNames.has(diff.field));
    if (toApply.some((diff) => diff.field === '(título)') && !sync.sameText(readBack.title, result.expected.title)) left.push({ field: '(título)', aem: readBack.title, table: result.expected.title });
    if (!left.length) break;
    if (attempt < VERIFY_ATTEMPTS) await sleep(VERIFY_PAUSE_MS);
  }
  return left;
}

// Quando a linha mudou na origem: a mais recente das datas de alteracao/criacao
// (dd/MM/yyyy HH:mm:ss, horario de Brasilia). SBDCA_DOCUMENTCATEGORY nao tem data.
const CHANGED_AT = {
  distribuidores: (row) => [row.DIS_D_UPDATE, row.DIS_D_CREATE],
  gestores: (row) => [row.MNG_D_UPDATE, row.MNG_D_CREATE],
  assessores: (row) => [row.AAG_D_UPDATE, row.AAG_D_CREATE],
  'categorias-documentos': () => [],
  'categorias-fundos': (row) => [row.CATEGORY_UPDATE, row.CATEGORY_CREATE],
  tipificacao: (row) => [row.TYPIFICATION_UPDATE, row.TYPIFICATION_CREATE],
  tributacao: (row) => [row.TRIBUTATION_UPDATE, row.TRIBUTATION_CREATE],
  'classes-fundos': (row) => [row.FUNDO175_UPDATE, row.FUNDO175_CREATE, row.F175?.dtUpdate, row.F175?.dtCreate],
  fundos: (row) => [row.FUNDO175_UPDATE, row.FUNDO175_CREATE, row.F175?.dtUpdate, row.F175?.dtCreate]
};

// Por que o CF diverge da tabela
const KIND = {
  origin: 'alterado_na_origem',
  old: 'divergencia_antiga',
  noOriginDate: 'sem_data_na_origem',
  noCfDate: 'sem_data_no_cf',
  newField: 'campo_novo'
};

const KIND_TEXT = {
  [KIND.origin]: 'a linha foi alterada na origem depois da última alteração do CF',
  [KIND.old]: 'o CF foi alterado depois da última alteração da linha (CF criado diferente ou editado no AEM)',
  [KIND.noOriginDate]: 'a tabela não tem data de alteração para comparar',
  [KIND.noCfDate]: 'o CF não tem data de alteração para comparar',
  [KIND.newField]: 'campo novo do model vazio no CF e com valor na tabela'
};

// Campo novo do model (optional) vazio no CF: preencher nao desfaz nada, entra sempre
function isNewFieldFill(entity, diff) {
  return Boolean(entity.fields[diff.field]?.optional) && diff.aem === '';
}

// "18/10/2023 20:30:07" (Brasilia, UTC-3) -> ms
function originTime(value) {
  const match = sync.text(value).match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!match) return null;
  const [, day, month, year, hour = '0', minute = '0', second = '0'] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour) + 3, Number(minute), Number(second));
}

function rowChangedAt(entity, row) {
  const times = (CHANGED_AT[entity.id] || (() => []))(row).map(originTime).filter((time) => time !== null);
  return times.length ? Math.max(...times) : null;
}

function cfChangedAt(fragment) {
  const time = Date.parse(fragment.modified || fragment.created || '');
  return Number.isFinite(time) ? time : null;
}

function classify(originAt, cfAt) {
  if (originAt === null) return KIND.noOriginDate;
  if (cfAt === null) return KIND.noCfDate;
  return originAt > cfAt ? KIND.origin : KIND.old;
}

function isoOrBlank(time) {
  return time === null ? '' : new Date(time).toISOString();
}

/**
 * Operacoes JSON Patch que levam o CF ao valor da tabela, so nos campos divergentes.
 * Multivalor de referencia ('subset'/'intersects', ex.: gestores, classes): soma o
 * que a tabela tem ao que o AEM ja tem, sem remover vinculos.
 */
// Mesmo criterio de buildOperations, para o Sling POST: { fields: { campo: valor }, title? }
function buildChanges(entity, result, fragment) {
  const changes = { fields: {} };
  for (const diff of result.diffs) {
    if (diff.field === '(título)') {
      changes.title = result.expected.title;
      continue;
    }
    const type = entity.fields[diff.field];
    let value = result.expected.fields[diff.field];
    if (type.compare === 'subset' || type.compare === 'intersects') {
      const have = [].concat(fragment.master[diff.field] ?? []).filter((item) => !sync.isBlank(item));
      const want = [].concat(value || []);
      value = [...want, ...have.filter((item) => !want.includes(item))];
    }
    changes.fields[diff.field] = value;
  }
  return changes;
}

function buildOperations(entity, result, current) {
  const operations = [];
  for (const diff of result.diffs) {
    if (diff.field === '(título)') {
      operations.push({ op: 'replace', path: '/title', value: result.expected.title });
      continue;
    }
    const type = entity.fields[diff.field];
    const index = (current.fields || []).findIndex((field) => field.name === diff.field);
    let value = result.expected.fields[diff.field];
    if (type.compare === 'subset' || type.compare === 'intersects') {
      const have = index >= 0 ? current.fields[index].values || [] : [];
      const want = [].concat(value || []);
      value = [...want, ...have.filter((item) => !want.includes(item))];
    }
    const field = sync.buildApiField(diff.field, type, value);
    if (index >= 0) operations.push({ op: 'replace', path: `/fields/${index}/values`, value: field ? field.values : [] });
    else if (field) operations.push({ op: 'add', path: '/fields/-', value: field });
  }
  return operations;
}

module.exports = {
  id: 'cf-update',
  name: 'Atualizar CFs divergentes (BEM DTVM)',
  category: 'Content Fragments',
  description: 'Compara cada linha das tabelas com o CF de mesma chave e, nos campos divergentes, grava no CF o valor da tabela e publica. Por padrão só atualiza quando a linha foi alterada na origem depois da última alteração do CF (coluna *_UPDATE/*_CREATE da tabela × última alteração do CF); as divergências antigas (CF criado diferente ou editado no AEM) só entram com a opção marcada. Campos novos do model que estão vazios no CF são preenchidos sempre (só os que existem no model do ambiente). Simulação ligada por padrão.',
  params: [
    ...validate.COMMON_PARAMS,
    { key: 'includeOld', type: 'boolean', label: 'Atualizar também divergências antigas (a tabela vale mais que o AEM)', default: false, help: 'Inclui CFs alterados depois da linha e linhas sem data. Pode desfazer correções feitas à mão no AEM: confira o relatório da simulação antes.' },
    { key: 'dryRun', type: 'boolean', label: 'Simulação (só lista o que mudaria, não grava no AEM)', default: true },
    { key: 'limit', type: 'number', label: 'Atualizar no máximo N por entidade', min: 0, help: 'Vazio ou 0 = todos. Use 1 no primeiro teste real.' },
    { key: 'publish', type: 'boolean', label: 'Publicar os CFs atualizados', default: true },
    { key: 'verify', type: 'boolean', label: 'Reler cada CF atualizado e conferir os campos', default: true, advanced: true }
  ],

  title(params, envNames) {
    return `${params.dryRun ? '[simulação] ' : ''}Atualizar CFs: ${validate.title(params, envNames)}`;
  },

  async run(ctx, params) {
    const publishing = params.publish && !params.dryRun;
    ctx.plan([{ key: 'load', label: 'Leitura das tabelas e do AEM' }, { key: 'update', label: 'Atualização dos fragments' }, ...(publishing ? [{ key: 'publish', label: 'Publicação' }] : [])]);
    ctx.log.section('Atualização de Content Fragments divergentes');
    ctx.log.kv('Modo', params.dryRun ? 'SIMULAÇÃO (nenhuma gravação no AEM)' : 'EXECUÇÃO REAL');
    ctx.log.kv('Divergências antigas', params.includeOld ? 'atualiza também (a tabela vale mais)' : 'só lista');
    ctx.log.kv('Limite por entidade', params.limit > 0 ? params.limit : 'sem limite');
    ctx.phase('load');
    const { client, selected, inventory, tables } = await validate.prepare(ctx, params);
    if (ctx.stopping) return { outcome: 'stopped' };

    const plans = selected.map((entity) => ({ entity, plan: sync.planEntity(entity, tables, inventory, { mode: 'validate', onlyActive: params.onlyActive }) }));
    const total = plans.reduce((sum, { plan }) => sum + plan.results.filter((result) => result.status === 'diff').length, 0);
    ctx.phase('update', { total });

    const counters = { divergentes: total, atualizados: 0, so_listados: 0, faltam_limite: 0, erros: 0, avisos: 0, ...Object.fromEntries(Object.values(KIND).map((kind) => [kind, 0])) };
    const reportRows = [];
    const fieldRows = [];
    const updated = [];
    const unpublished = [];
    let publishedUpTo = 0;
    let lastWriteAt = 0;
    let done = 0;

    // Publica em lotes durante a atualizacao: uma parada deixa no maximo um lote sem publicar
    async function publishPending() {
      while (publishedUpTo < updated.length) {
        const batch = updated.slice(publishedUpTo, publishedUpTo + PUBLISH_BATCH);
        publishedUpTo += batch.length;
        const settle = lastWriteAt + PUBLISH_SETTLE_MS - Date.now();
        if (settle > 0) await sleep(settle);
        try {
          await client.replicate(batch);
          counters.publicados = (counters.publicados || 0) + batch.length;
        } catch (error) {
          counters.erros += 1;
          unpublished.push(...batch.map((target) => [target, error.message]));
          ctx.log.error(`Publicação de ${batch.length} CF(s): ${error.message}`);
        }
      }
    }

    for (const { entity, plan } of plans) {
      if (ctx.stopping) break;
      const diffs = plan.results.filter((result) => result.status === 'diff');
      let applied = 0;
      if (diffs.length) ctx.log.section(`${entity.label}: ${diffs.length} CF(s) divergente(s)`);
      for (const result of diffs) {
        if (ctx.stopping) break;
        const { fragment } = result;
        const originAt = rowChangedAt(entity, result.row);
        const cfAt = cfChangedAt(fragment);
        const dateKind = classify(originAt, cfAt);
        const all = dateKind === KIND.origin || params.includeOld;
        // sem a regra da data, ainda entram os campos novos vazios no CF
        const toApply = all ? result.diffs : result.diffs.filter((diff) => isNewFieldFill(entity, diff));
        const kind = !all && toApply.length ? KIND.newField : dateKind;
        counters[kind] += 1;
        const wanted = toApply.length > 0;
        const overLimit = wanted && params.limit > 0 && applied >= params.limit;
        const source = `${entity.label}: ${result.key}`;
        const fieldNames = result.diffs.map((diff) => diff.field).join(' ');
        const partial = wanted && toApply.length < result.diffs.length;
        const row = (action, detail) => reportRows.push([entity.id, result.key, fragment.path, kind, isoOrBlank(originAt), isoOrBlank(cfAt), fragment.modifiedBy || '', fieldNames, action, detail]);
        const fields = (appliedFlag) => {
          for (const diff of result.diffs) fieldRows.push([entity.id, result.key, fragment.path, kind, diff.field, diff.aem, diff.table, toApply.includes(diff) ? appliedFlag : 'não']);
        };

        if (!wanted || overLimit) {
          counters[overLimit ? 'faltam_limite' : 'so_listados'] += 1;
          const detail = overLimit ? 'fica para depois (limite por entidade)' : `não atualizado: ${KIND_TEXT[kind]}`;
          ctx.item({ status: 'skipped', stage: entity.id, source, target: fragment.path, detail: `${kind} | ${fieldNames} | ${detail}` });
          row(overLimit ? 'limite' : 'so_listado', detail);
          fields('não');
          done += 1;
          ctx.progress({ done, counters });
          continue;
        }

        applied += 1;
        const changes = toApply.map((diff) => `${diff.field}: "${diff.aem}" → "${diff.table}"`).join('; ') + (partial ? ` (só campos novos; ${KIND_TEXT[dateKind]})` : '');
        const applying = partial ? { ...result, diffs: toApply } : result;
        try {
          if (params.dryRun) {
            ctx.log.info(`[simulação] ${fragment.path} (${kind}) — ${changes}`);
            ctx.item({ status: 'diff', stage: entity.id, source, target: fragment.path, detail: `${kind} | simulação: ${changes}` });
            row('simulacao', changes);
          } else {
            await sync.slingUpdateFragment(client, entity, fragment.path, buildChanges(entity, applying, fragment), { expectedModified: fragment.modified || null });
            const warnings = [];
            if (params.verify) {
              const left = await verifyApplied(client, entity, result, fragment, toApply);
              if (left.length) warnings.push(`conferência: ${left.map((diff) => `${diff.field} AEM="${diff.aem}" esperado="${diff.table}"`).join('; ')}`);
            }
            if (warnings.length) {
              counters.avisos += 1;
              ctx.log.warn(`${source}: ${warnings.join(' | ')}`);
            }
            lastWriteAt = Date.now();
            updated.push(fragment.path);
            if (publishing && updated.length - publishedUpTo >= PUBLISH_BATCH) await publishPending();
            ctx.log.info(`ATUALIZADO ${fragment.path} (${kind}) — ${changes}`);
            ctx.item({ status: 'success', stage: entity.id, source, target: fragment.path, detail: `${kind} | atualizado: ${changes}${warnings.length ? ` — ${warnings.join(' | ')}` : ''}` });
            row('atualizado', `${changes}${warnings.length ? ` — ${warnings.join(' | ')}` : ''}`);
          }
          counters.atualizados += 1;
          fields(params.dryRun ? 'simulação' : 'sim');
        } catch (error) {
          counters.erros += 1;
          ctx.item({ status: 'failed', stage: entity.id, source, target: fragment.path, detail: `${kind} | ${error.message}` });
          row('erro', error.message);
          fields('não');
          ctx.log.error(`${source} — ERRO: ${error.message}`);
        }
        done += 1;
        ctx.progress({ done, counters });
      }
    }

    // O que foi gravado e publicado mesmo com parada solicitada (CF alterado sem publicar fica inconsistente)
    if (publishing && updated.length) {
      ctx.phase('publish', { total: updated.length });
      await publishPending();
      ctx.progress({ done: updated.length, counters });
      ctx.log.kv('Publicados', `${counters.publicados || 0} de ${updated.length}`);
    }
    if (!publishing && !params.dryRun) unpublished.push(...updated.map((target) => [target, 'publicação desligada']));

    const reportPath = await writeCsvFile(ctx.reportPath('cf-atualizacao.csv'), ['entidade', 'chave', 'cf', 'classificacao', 'linha_alterada_em', 'cf_alterado_em', 'cf_alterado_por', 'campos', 'acao', 'detalhe'], reportRows);
    const fieldsPath = await writeCsvFile(ctx.reportPath('cf-atualizacao-campos.csv'), ['entidade', 'chave', 'cf', 'classificacao', 'campo', 'valor_aem', 'valor_tabela', 'aplicado'], fieldRows);
    ctx.artifact({ label: params.dryRun ? 'Simulação da atualização (um por CF)' : 'CFs atualizados (um por CF)', path: reportPath, kind: 'report' });
    ctx.artifact({ label: 'Campo a campo', path: fieldsPath, kind: 'report' });
    if (unpublished.length) {
      const unpublishedPath = await writeCsvFile(ctx.reportPath('cf-atualizados-nao-publicados.csv'), ['path', 'motivo'], unpublished);
      ctx.artifact({ label: 'Atualizados e não publicados (use em "Publicar assets")', path: unpublishedPath, kind: 'unpublished' });
    }

    ctx.log.section('Resumo');
    for (const [key, value] of Object.entries(counters)) ctx.log.kv(key, value);
    ctx.summary({
      cards: [
        { label: 'Divergentes', value: counters.divergentes, tone: counters.divergentes ? 'warning' : 'success' },
        { label: 'Alterados na origem', value: counters[KIND.origin], tone: 'muted' },
        { label: 'Só campos novos', value: counters[KIND.newField], tone: 'muted' },
        { label: params.dryRun ? 'Seriam atualizados' : 'Atualizados', value: counters.atualizados, tone: 'success' },
        ...(publishing ? [{ label: 'Publicados', value: counters.publicados || 0, tone: 'success' }] : []),
        { label: 'Só listados (antigos)', value: counters.so_listados, tone: 'muted' },
        { label: 'Faltam (limite)', value: counters.faltam_limite, tone: counters.faltam_limite ? 'warning' : 'muted' },
        { label: 'Erros', value: counters.erros, tone: counters.erros ? 'danger' : 'muted' }
      ]
    });
    return { outcome: counters.erros ? 'warning' : 'success' };
  },

  _internals: { originTime, rowChangedAt, classify, buildOperations, buildChanges, KIND }
};
