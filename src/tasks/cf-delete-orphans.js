'use strict';

const path = require('path');
const { readCsvObjects } = require('../core/csv');
const { normalizeDamPath, normalizeSlashes, isIgnoredPath } = require('../core/dam');
const sync = require('../core/cf-sync');
const { ENTITIES, resolveEntities } = require('../cf-entities');
const { UNPUBLISH_DELETE_PARAMS, unpublishAndDelete, buildRetryCsv, derivePublishUrl } = require('../core/unpublish-delete');
const { _internals: { publicationStatus } } = require('./publish-assets');
const cfValidate = require('./cf-validate');

const CONFIRM_PHRASE = 'EXCLUIR';
const DEFAULT_GRAPHQL_ENDPOINT = '/content/_cq_graphql/banco-bradesco/endpoint.json';

const REASONS = {
  onlyInAem: 'so_no_aem',
  withoutKey: 'sem_chave'
};

/**
 * Caminhos de um relatorio para restringir a exclusao: o cf-validacao.csv de
 * "Validar CFs x tabelas" (so as linhas only-in-aem) ou um CSV com aem_path
 * (simulacao desta tarefa, reexecucao das falhas).
 */
function readRestrictCsv(csvPath) {
  const { rows, headers } = readCsvObjects(csvPath);
  const lower = headers.map((header) => header.toLowerCase());
  const clean = (value) => normalizeSlashes(String(value || '').trim());
  if (lower.includes('aem_path')) return new Set(rows.map((row) => clean(row.aem_path)).filter((value) => value.startsWith('/content/dam/')));
  if (lower.includes('cf') && lower.includes('status')) {
    return new Set(rows.filter((row) => String(row.status || '').trim() === 'only-in-aem').map((row) => clean(row.cf)).filter((value) => value.startsWith('/content/dam/')));
  }
  throw new Error(`${path.basename(csvPath)} não é um relatório de "Validar CFs × tabelas" (colunas cf e status) nem tem a coluna aem_path.`);
}

/**
 * Nome da consulta ByPath do model no GraphQL do publish. O AEM gera o nome a
 * partir do titulo do model ("Tributação" vira "Tributa__o"): cada "_" casa
 * com um caractere do id do model (bem-dtvm-tributacao-de-fundos).
 */
function resolveQueryName(model, queryNames) {
  const modelKey = String(model || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!modelKey) return null;
  const matches = queryNames.filter((name) => {
    if (!name.endsWith('ByPath')) return false;
    const pattern = name.slice(0, -'ByPath'.length).toLowerCase().replace(/[^a-z0-9_]/g, '').replace(/_/g, '[a-z0-9]');
    return new RegExp(`^${pattern}$`).test(modelKey);
  });
  return matches.length === 1 ? matches[0] : null;
}

async function postGraphql(publishUrl, endpoint, query) {
  const response = await fetch(`${publishUrl}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(30000)
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* resposta nao JSON */ }
  return { status: response.status, body, text };
}

async function graphqlQueryNames(publishUrl, endpoint) {
  const { status, body, text } = await postGraphql(publishUrl, endpoint, '{ __schema { queryType { fields { name } } } }');
  const fields = body?.data?.__schema?.queryType?.fields;
  if (status !== 200 || !Array.isArray(fields)) {
    throw new Error(`GraphQL do publish (${publishUrl}${endpoint}) não respondeu o schema: HTTP ${status} ${String(text).slice(0, 200)}. Ajuste "Endpoint GraphQL do publish" ou desligue a conferência no publish.`);
  }
  return fields.map((field) => field.name);
}

/**
 * O publish serve o CF? 200 = sim, 404 = nao (GraphQL responde "no resource
 * available"), outro valor = nao deu para confirmar. Sem autenticacao, como o site.
 */
async function fragmentOnPublish(publishUrl, endpoint, queryName, fragmentPath) {
  if (!queryName) return 'sem consulta GraphQL';
  try {
    const { status, body, text } = await postGraphql(publishUrl, endpoint, `{ ${queryName}(_path: ${JSON.stringify(fragmentPath)}) { item { _path } } }`);
    if (status !== 200) return `HTTP ${status}`;
    if (body?.data?.[queryName]?.item?._path === fragmentPath) return 200;
    const messages = (body?.errors || []).map((error) => String(error.message || '')).join(' | ');
    if (/no resource available/i.test(messages)) return 404;
    return `erro (${(messages || String(text)).slice(0, 150)})`;
  } catch (error) {
    return `erro (${error.message})`;
  }
}

/**
 * Referencias a outros CFs no master (fundo -> gestor, classe...) de todos os
 * CFs das entidades: caminho referenciado -> CFs que apontam para ele.
 */
function buildReferrers(inventory) {
  const referrers = new Map();
  for (const entity of ENTITIES) {
    for (const fragment of inventory.get(entity.id).fragments) {
      for (const value of Object.values(fragment.master || {})) {
        for (const item of [].concat(value)) {
          if (typeof item !== 'string' || !item.startsWith('/content/')) continue;
          const target = item.replace(/\/jcr:content.*$/, '').trim();
          if (target === fragment.path) continue;
          if (!referrers.has(target)) referrers.set(target, new Set());
          referrers.get(target).add(fragment.path);
        }
      }
    }
  }
  return referrers;
}

// Busca do caminho do CF em /content (paginas, outros CFs, configuracoes)
async function searchReferences(client, fragmentPath) {
  const query = new URLSearchParams({
    path: '/content',
    fulltext: `"${fragmentPath}"`,
    'p.limit': '20',
    'p.guessTotal': 'true',
    'p.hits': 'selective',
    'p.properties': 'jcr:path'
  });
  const response = await client.request(`/bin/querybuilder.json?${query}`, { accept: 'application/json', policy: { timeoutMs: 120000 } }, `referências de ${fragmentPath}`);
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {});
    throw new Error(`busca de referências: HTTP ${response.status}`);
  }
  const body = await response.json();
  const found = new Set();
  for (const hit of body.hits || []) {
    const hitPath = String(hit['jcr:path'] || '');
    if (!hitPath || hitPath === fragmentPath || hitPath.startsWith(`${fragmentPath}/`)) continue;
    const owner = hitPath.replace(/\/jcr:content(\/.*)?$/, '');
    if (found.has(owner)) continue;
    if (await confirmReference(client, hitPath, fragmentPath)) found.add(owner);
  }
  return Array.from(found);
}

// Caractere que continua um nome de node: ".../teste" seguido dele e outro CF (".../teste-27-8")
const NAME_CHAR = /[\p{L}\p{N}_\-~%()]/u;

function mentionsExactly(value, target) {
  for (let index = value.indexOf(target); index !== -1; index = value.indexOf(target, index + 1)) {
    const next = value.charAt(index + target.length);
    if (!next || !NAME_CHAR.test(next)) return true;
  }
  return false;
}

function anyValueMentions(node, targets) {
  if (typeof node === 'string') return targets.some((target) => mentionsExactly(node, target));
  if (Array.isArray(node)) return node.some((item) => anyValueMentions(item, targets));
  if (node && typeof node === 'object') return Object.values(node).some((value) => anyValueMentions(value, targets));
  return false;
}

/**
 * A busca fulltext casa por palavras: ".../assessores/teste" acha também
 * ".../assessores/teste-27-8". Rele o node achado e so conta se algum valor
 * cita o caminho inteiro. Sem conseguir reler, conta como referencia.
 */
async function confirmReference(client, hitPath, fragmentPath) {
  const encoded = hitPath.split('/').map(encodeURIComponent).join('/');
  const response = await client.request(`${encoded}.infinity.json`, { accept: 'application/json', policy: { maxAttempts: 2 } }, `reler ${hitPath}`).catch(() => null);
  if (!response || !response.ok) {
    await response?.arrayBuffer().catch(() => {});
    return true;
  }
  const node = await response.json().catch(() => null);
  if (!node) return true;
  return anyValueMentions(node, [fragmentPath, encodeURI(fragmentPath)]);
}

function listSample(paths, max = 3) {
  const list = Array.from(paths);
  return `${list.slice(0, max).join(', ')}${list.length > max ? ` e mais ${list.length - max}` : ''}`;
}

const common = (key) => UNPUBLISH_DELETE_PARAMS.find((field) => field.key === key);
const ENTITY_PARAM = cfValidate.COMMON_PARAMS.find((field) => field.key === 'entity');
const TABLES_PARAM = cfValidate.COMMON_PARAMS.find((field) => field.key === 'tablesFolder');

module.exports = {
  id: 'cf-delete-orphans',
  name: 'Despublicar e excluir CFs só no AEM (BEM DTVM)',
  category: 'Content Fragments',
  danger: true,
  confirm: {
    phrase: CONFIRM_PHRASE,
    button: 'Despublicar e excluir',
    message: 'Isto despublica e exclui do ambiente selecionado os content fragments que não têm linha nas tabelas e passam pelas verificações. Não dá para desfazer: o CF sai do author e do publish.'
  },
  description: 'Recalcula, como "Validar CFs × tabelas", os content fragments que estão só no AEM (sem linha de mesma chave nas tabelas) e exclui só esses. Antes, bloqueia o CF referenciado por outro CF ou página e o da entidade com linha da tabela com erro. Despublica todos (Deactivate, em lotes), confere no GraphQL do publish que saíram e só então exclui do author: CF que continua no publish não é excluído. Simulação ligada por padrão.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM (author)', required: true, preferName: 'PROD' },
    TABLES_PARAM,
    ENTITY_PARAM,
    { key: 'csv', type: 'file', label: 'Restringir a um relatório (opcional)', filters: [{ name: 'CSV', extensions: ['csv'] }], artifactKinds: ['cf-validation', 'cf-duplicates-deletable', 'cf-delete-plan'], help: 'cf-validacao.csv de "Validar CFs × tabelas" (só as linhas only-in-aem), o "Pode apagar" de "CFs duplicados" ou a simulação desta tarefa. Só exclui o que está no relatório E continua só no AEM agora. Vazio: todos os só no AEM.' },
    common('dryRun'),
    { key: 'includeWithoutKey', type: 'boolean', label: 'Excluir também os CFs sem chave (ex.: test, teste)', default: true, help: 'CF sem o campo da chave (id, CNPJ, fundoId) preenchido: não casa com nenhuma linha.' },
    { key: 'searchReferences', type: 'boolean', label: 'Procurar referências em páginas e outros CFs', default: true, help: 'Busca o caminho do CF em /content no author; achou, não exclui. Referências entre CFs das entidades são sempre conferidas.' },
    { key: 'ignorePaths', type: 'list', label: 'CFs ou pastas a preservar', default: [], advanced: true, help: 'Um caminho por linha; nada abaixo dele é despublicado ou excluído.' },
    { ...common('verifyPublish'), label: 'Conferir no publish que o CF saiu antes de excluir no author', help: 'Todo CF é despublicado antes de excluir. Ligado: depois do Deactivate, consulta o GraphQL do publish até o CF sumir; o que continua no publish não é excluído (rode de novo depois).' },
    { key: 'graphqlEndpoint', type: 'text', label: 'Endpoint GraphQL do publish', default: DEFAULT_GRAPHQL_ENDPOINT, advanced: true },
    ...UNPUBLISH_DELETE_PARAMS.filter((field) => !['dryRun', 'verifyPublish'].includes(field.key)).map((field) => (field.key === 'maxItems' ? { ...field, label: 'Processar no máximo N CFs (0 = todos)' } : field))
  ],

  title(params, envNames) {
    const entity = ENTITY_PARAM.options.find((option) => option.value === params.entity);
    const label = entity && params.entity !== 'all' ? entity.label.replace(/ \(.*/, '') : 'Todas as entidades';
    return `${params.dryRun ? '[simulação] ' : ''}CFs só no AEM: ${label} × ${envNames.env || '?'}${params.maxItems ? ` (máx. ${params.maxItems})` : ''}`;
  },

  async buildRetry(params, failedItems, { reportPath }) {
    const csvPath = await buildRetryCsv(failedItems, reportPath, 'cf-delete-retry.csv', ['motivo', 'aem_path'], (item) => [item.data.reason, item.target]);
    return { ...params, csv: csvPath, maxItems: 0 };
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    ctx.plan([
      { key: 'load', label: 'Leitura das tabelas e do AEM' },
      { key: 'check', label: 'Verificação no AEM' },
      { key: 'delete', label: params.dryRun ? 'Simulação' : 'Despublicação e exclusão' }
    ]);
    ctx.log.section(params.dryRun ? 'Despublicar e excluir CFs só no AEM (simulação)' : 'Despublicar e excluir CFs só no AEM');
    ctx.log.kv('Modo', params.dryRun ? 'SIMULAÇÃO (nada será alterado)' : 'EXCLUSÃO REAL');
    ctx.log.kv('Despublicar', 'todos, antes de excluir (independente do status do author)');
    ctx.phase('load');

    // Todas as entidades no inventario: as referencias podem vir de qualquer uma
    const { inventory, tables } = await cfValidate.prepare(ctx, { ...params, entity: 'all', onlyActive: false });
    if (ctx.stopping) return { outcome: 'stopped' };
    const { selected } = resolveEntities(params.entity || 'all');
    const checkClient = ctx.client('env', { maxAttempts: 4, timeoutMs: 60000, minDelayMs: 3000 });
    const writeClient = ctx.client('env', { maxAttempts: 5, timeoutMs: 120000, minDelayMs: 5000 });
    const ignored = (params.ignorePaths || []).map(normalizeDamPath);
    const restrict = params.csv ? readRestrictCsv(params.csv) : null;
    if (restrict) ctx.log.kv('Restrito ao relatório', `${path.basename(params.csv)} (${restrict.size} CF(s))`);
    if (ignored.length) ctx.log.kv('Preservados', ignored.join(', '));

    // Mesmo calculo da validacao, sempre com todas as linhas (inativas inclusive)
    const filteredOut = { relatorio: 0, sem_chave: 0, preservados: 0 };
    let targets = [];
    for (const entity of sync.sortByDependencies(selected, ENTITIES)) {
      const plan = sync.planEntity(entity, tables, inventory, { mode: 'validate' });
      const tableErrors = plan.results.filter((result) => result.status === 'error').length;
      for (const fragment of plan.onlyInAem) {
        const key = entity.cfKey(fragment.master);
        const entry = {
          path: fragment.path,
          reason: key ? REASONS.onlyInAem : REASONS.withoutKey,
          entity,
          key: key || '',
          title: fragment.title,
          tableErrors,
          source: `${entity.label}: ${key || '(sem chave)'}`,
          data: { entity: entity.id }
        };
        if (restrict && !restrict.has(entry.path)) filteredOut.relatorio += 1;
        else if (!key && !params.includeWithoutKey) filteredOut.sem_chave += 1;
        else if (isIgnoredPath(entry.path, ignored)) filteredOut.preservados += 1;
        else targets.push(entry);
      }
      ctx.log.info(`${entity.label}: ${plan.onlyInAem.length} só no AEM${tableErrors ? ` | ${tableErrors} linha(s) da tabela com erro: os CFs desta entidade ficam bloqueados` : ''}`);
    }
    if (restrict) ctx.log.kv('Fora do relatório', filteredOut.relatorio);
    if (filteredOut.sem_chave) ctx.log.kv('Sem chave (mantidos)', filteredOut.sem_chave);
    if (ignored.length) ctx.log.kv('Preservados', filteredOut.preservados);
    if (params.maxItems > 0 && targets.length > params.maxItems) {
      ctx.log.warn(`Limitado aos primeiros ${params.maxItems} de ${targets.length} CF(s).`);
      targets = targets.slice(0, params.maxItems);
    }
    ctx.log.kv('CFs a processar', targets.length);
    if (targets.length === 0) {
      ctx.summary({ cards: [{ label: 'CFs só no AEM a processar', value: 0, tone: 'muted' }] });
      return { outcome: 'success' };
    }

    const referrers = buildReferrers(inventory);
    const endpoint = String(params.graphqlEndpoint || DEFAULT_GRAPHQL_ENDPOINT).trim();
    let queryNames = null;

    async function check(entry) {
      const response = await checkClient.request(`${entry.path}/_jcr_content.json`, { accept: 'application/json' }, `estado ${entry.path}`);
      if (response.status === 404) {
        await response.arrayBuffer().catch(() => {});
        return { missing: true };
      }
      if (!response.ok) {
        await response.arrayBuffer().catch(() => {});
        throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
      }
      const content = await response.json();
      const status = publicationStatus(content, { checkModified: false });
      if (String(content.contentFragment) !== 'true') return { status, blocked: 'não é content fragment (jcr:content/contentFragment)' };
      if (queryNames && !entry.queryName) return { status, blocked: `sem consulta GraphQL no publish para o model ${entry.entity.model}: não dá para conferir que saiu do publish` };
      if (entry.tableErrors) {
        return { status, blocked: `${entry.tableErrors} linha(s) de ${entry.entity.tables.join(' + ')} com erro na validação: a chave deste CF pode estar numa delas (corrija e rode "Validar CFs × tabelas")` };
      }
      const fromFragments = referrers.get(entry.path);
      if (fromFragments?.size) return { status, blocked: `referenciado por ${fromFragments.size} CF(s): ${listSample(fromFragments)}` };
      if (params.searchReferences) {
        const found = await searchReferences(checkClient, entry.path);
        if (found.length) return { status, blocked: `referenciado em ${found.length >= 20 ? '20+' : found.length} lugar(es) de /content: ${listSample(found)}` };
      }
      return { status };
    }

    let publishProbe;
    if (params.verifyPublish) {
      const publishUrl = String(params.publishUrl || '').trim().replace(/\/+$/, '') || derivePublishUrl(checkClient.url);
      if (publishUrl) {
        queryNames = await graphqlQueryNames(publishUrl, endpoint);
        const byModel = new Map();
        for (const entry of targets) {
          if (!byModel.has(entry.entity.model)) byModel.set(entry.entity.model, resolveQueryName(entry.entity.model, queryNames));
          entry.queryName = byModel.get(entry.entity.model);
        }
        ctx.log.kv('GraphQL do publish', `${endpoint} (${Array.from(byModel.entries()).map(([model, name]) => `${model}=${name || 'NÃO ENCONTRADA'}`).join(', ')})`);
      }
      publishProbe = (url, entry) => fragmentOnPublish(url, endpoint, entry.queryName, entry.path);
    }

    return unpublishAndDelete(ctx, params, targets, {
      checkClient,
      writeClient,
      check,
      startedAt,
      publishProbe,
      names: { planFile: 'exclusao-cfs-so-no-aem-simulacao.csv', planKind: 'cf-delete-plan', resultFile: 'exclusao-cfs-so-no-aem.csv' },
      extra: { headers: ['entidade', 'chave', 'titulo'], values: (entry) => [entry.entity.id, entry.key, entry.title] }
    });
  },

  _internals: { readRestrictCsv, resolveQueryName, fragmentOnPublish, buildReferrers, REASONS, CONFIRM_PHRASE }
};
