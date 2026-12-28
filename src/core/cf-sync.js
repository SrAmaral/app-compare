'use strict';

// Motor comum das tarefas "Validar CFs x tabela" e "Criar CFs faltantes".
// Cada entidade (src/cf-entities/*.js) declara pasta, model, tabelas, chave e
// como montar os campos a partir de uma linha. Aqui ficam: leitura das tabelas,
// inventario dos CFs no AEM (QueryBuilder), normalizacao/comparacao de valores,
// referencias entre entidades e criacao via OpenAPI de Content Fragments.

const fs = require('fs');
const path = require('path');

const CF_ROOT = '/content/dam/banco-bradesco/bradesco-bem-dtvm/content-fragments';
const MODELS_ROOT = '/conf/banco-bradesco/settings/dam/cfm/models';

// ─── Valores ────────────────────────────────────────────────────────────────

function isBlank(value) {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.every(isBlank);
  const text = String(value).trim();
  return text === '' || text.toUpperCase() === 'NULL';
}

function text(value) {
  return isBlank(value) ? '' : String(value).trim();
}

function digits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

// Id numerico vindo da planilha: "102", 102, "102.0" -> "102"
function id(value) {
  return text(value).replace(/\.0+$/, '');
}

function bool(value) {
  if (typeof value === 'boolean') return value;
  const normalized = text(value).toLowerCase();
  if (['true', '1', 'sim', 'yes', 'ativo'].includes(normalized)) return true;
  if (['false', '0', 'nao', 'não', 'no', 'inativo'].includes(normalized)) return false;
  return null;
}

// "27/09/2013 00:00:00" (dd/MM/yyyy da exportacao) -> "2013-09-27"
function brDate(value) {
  const match = text(value).match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : '';
}

// "27/09/2013 00:00:00" -> "27/09/2013" (campos de data guardados como texto)
function brDateText(value) {
  const match = text(value).match(/^(\d{2}\/\d{2}\/\d{4})/);
  return match ? match[1] : '';
}

function formatCnpj(value) {
  const d = digits(value);
  return d.length === 14 ? `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}` : text(value);
}

function stripAccents(value) {
  return String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// "Gestão de Recursos" -> "gestao-de-recursos"
function slug(value) {
  return stripAccents(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Nome que o AEM gera a partir do titulo: cada caractere fora de [a-z0-9] vira "-"
// ("AUTÔNOMO" -> "aut-nomo"). Usado nas pastas criadas pela interface do AEM.
function aemName(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/^-+|-+$/g, '');
}

function cutName(name, maxLength) {
  return name.slice(0, maxLength).replace(/-+$/, '');
}

function nameKey(value) {
  return stripAccents(value).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

// O sistema de origem corta nomes longos (~100 caracteres) quando o cadastro e editado:
// texto da tabela longo que e o comeco do texto do AEM conta como igual (nao trunca o CF)
const CUT_MIN_LENGTH = 95;
function sameText(aem, table) {
  const a = nameKey(aem);
  const t = nameKey(table);
  if (a === t) return true;
  return String(table ?? '').trim().length >= CUT_MIN_LENGTH && a.length > t.length && a.startsWith(t);
}

const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };

// Valor como o JCR devolve (QueryBuilder/Sling) -> forma comparavel com o esperado
function comparable(value, type) {
  if (Array.isArray(value)) {
    const items = value.map((item) => comparable(item, type)).filter((item) => item !== '');
    return type.multiple ? items.sort().join(' | ') : (items[0] ?? '');
  }
  if (isBlank(value)) return '';
  if (type.type === 'boolean') {
    const parsed = bool(value);
    return parsed === null ? String(value) : String(parsed);
  }
  if (type.type === 'number' || type.type === 'float-number') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? String(parsed) : String(value).trim();
  }
  if (type.type === 'date') {
    const raw = String(value).trim();
    let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) return `${match[1]}-${match[2]}-${match[3]}`;
    // "Tue Oct 17 2023 21:00:00 GMT-0300" (Sling .json): o dia em UTC, como as datas gravadas a meia-noite UTC
    const zoned = raw.match(/^\w{3} \w{3} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT[+-]\d{4}/);
    if (zoned && Number.isFinite(Date.parse(zoned[0]))) return new Date(Date.parse(zoned[0])).toISOString().slice(0, 10);
    match = raw.match(/^\w{3} (\w{3}) (\d{2}) (\d{4})/);
    if (match && MONTHS[match[1]]) return `${match[3]}-${MONTHS[match[1]]}-${match[2]}`;
    return raw;
  }
  if (type.type === 'content-fragment') return String(value).replace(/\/jcr:content.*$/, '').trim();
  let result = String(value);
  if (type.type === 'long-text') result = result.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
  return result.replace(/\s+/g, ' ').trim();
}

function asList(value) {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).filter((item) => !isBlank(item));
}

// ─── Tabelas ────────────────────────────────────────────────────────────────

// Acha o arquivo de uma tabela na pasta de exportacao: "SBDIS_DISTRIBUTOR.xlsx"
// ou "SBDIS_DISTRIBUTOR_20261013220228.xlsx" (o mais recente, se houver varios).
function findTableFile(folder, tableName) {
  const pattern = new RegExp(`^${tableName}(_\\d+)?\\.(xlsx|xls|csv)$`, 'i');
  const matches = fs.readdirSync(folder).filter((name) => pattern.test(name)).sort();
  return matches.length ? path.join(folder, matches[matches.length - 1]) : null;
}

// Linhas como texto exibido na planilha (preserva zeros a esquerda de CNPJ/CEP)
function readTableRows(filePath) {
  const XLSX = require('xlsx');
  const workbook = XLSX.readFile(filePath, { raw: false });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet, { defval: null, raw: false });
}

function loadTables(folder, tableNames) {
  const tables = {};
  const files = {};
  for (const tableName of tableNames) {
    const filePath = findTableFile(folder, tableName);
    if (!filePath) throw new Error(`Tabela ${tableName} não encontrada em ${folder} (esperado ${tableName}.xlsx ou ${tableName}_<data>.xlsx)`);
    tables[tableName] = readTableRows(filePath);
    files[tableName] = filePath;
  }
  return { tables, files };
}

// ─── Inventario no AEM ──────────────────────────────────────────────────────

function cleanMaster(master = {}) {
  const result = {};
  for (const [key, value] of Object.entries(master)) {
    if (key.includes(':') || key.includes('@') || key.includes('_x0040_')) continue;
    result[key] = value;
  }
  return result;
}

// Todos os CFs de uma pasta (direto ou em subpastas), com o master de cada um
async function fetchFragments(client, folderPath) {
  const query = new URLSearchParams({
    path: folderPath,
    type: 'dam:Asset',
    property: 'jcr:content/contentFragment',
    'property.value': 'true',
    'p.limit': '-1',
    'p.hits': 'full',
    'p.nodedepth': '4'
  });
  const response = await client.request(`/bin/querybuilder.json?${query}`, { accept: 'application/json', policy: { timeoutMs: 180000 } }, `listar CFs de ${folderPath}`);
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`QueryBuilder falhou em ${folderPath}: HTTP ${response.status} ${detail.slice(0, 200)}`);
  }
  const body = await response.json();
  return (body.hits || []).map((hit) => {
    const content = hit['jcr:content'] || {};
    const data = content.data || {};
    const fragmentPath = hit['jcr:path'];
    return {
      path: fragmentPath,
      name: fragmentPath.split('/').pop(),
      title: content['jcr:title'] || '',
      model: data['cq:model'] || '',
      master: cleanMaster(data.master),
      replication: content['cq:lastReplicationAction'] || '',
      created: hit['jcr:created'] || '',
      uuid: hit['jcr:uuid'] || '',
      modified: content['jcr:lastModified'] || '',
      modifiedBy: content['jcr:lastModifiedBy'] || ''
    };
  });
}

// Campos do model: OpenAPI (GET /adobe/sites/cf/models/{id}); sem ela, o dialog do model pelo Sling
async function fetchModelFields(client, entity) {
  const modelPath = `${MODELS_ROOT}/${entity.model}`;
  const failures = [];
  const api = await client.request(`/adobe/sites/cf/models/${base64UrlId(modelPath)}`, { accept: 'application/json' }, `ler model ${entity.model}`);
  if (api.ok) {
    const body = await api.json();
    const fields = (body.fields || [])
      .filter((field) => field.name && field.type !== 'tab-placeholder')
      .map((field) => ({ name: field.name, type: field.type || '', label: field.label || '', multiple: Boolean(field.multiple) }));
    if (fields.length) return { fields, source: 'openapi', title: body.title || '' };
    failures.push('OpenAPI sem campos');
  } else {
    await api.arrayBuffer().catch(() => {});
    failures.push(`OpenAPI HTTP ${api.status}`);
  }
  const sling = await client.request(`${modelPath}/jcr:content/model/cq:dialog/content/items.2.json`, { accept: 'application/json' }, `ler dialog do model ${entity.model}`);
  if (sling.ok) {
    const body = await sling.json();
    const fields = Object.values(body)
      .filter((item) => item && typeof item === 'object' && item.name && item.metaType !== 'tab-placeholder')
      .map((item) => ({ name: String(item.name).replace(/^\.\//, ''), type: item.metaType || item.valueType || '', label: item.fieldLabel || '', multiple: /\[\]$/.test(item.valueType || '') }));
    if (fields.length) return { fields, source: 'sling', title: '' };
    failures.push('dialog sem campos');
  } else {
    await sling.arrayBuffer().catch(() => {});
    failures.push(`dialog HTTP ${sling.status}`);
  }
  throw new Error(`model ${entity.model} não lido (${failures.join('; ')})`);
}

// ─── Indices e referencias ──────────────────────────────────────────────────

class Inventory {
  constructor(entities) {
    this.entities = entities;
    this.byEntity = new Map();
  }

  folderOf(entity) {
    return `${CF_ROOT}/${entity.folder}`;
  }

  set(entity, fragments) {
    const modelPath = `${MODELS_ROOT}/${entity.model}`;
    const ofModel = fragments.filter((fragment) => !fragment.model || fragment.model === modelPath);
    const byKey = new Map();
    const duplicates = [];
    for (const fragment of ofModel) {
      const key = entity.cfKey(fragment.master);
      if (!key) continue;
      if (byKey.has(key)) duplicates.push({ key, path: fragment.path, other: byKey.get(key).path });
      else byKey.set(key, fragment);
    }
    this.byEntity.set(entity.id, { fragments: ofModel, byKey, names: new Set(fragments.map((f) => f.name)), duplicates });
  }

  get(entityId) {
    const entry = this.byEntity.get(entityId);
    if (!entry) throw new Error(`Inventário de ${entityId} não carregado`);
    return entry;
  }

  // Adiciona um CF recem-criado para que as proximas entidades o referenciem
  add(entity, fragment) {
    const entry = this.get(entity.id);
    entry.fragments.push(fragment);
    entry.names.add(fragment.name);
    const key = entity.cfKey(fragment.master);
    if (key && !entry.byKey.has(key)) entry.byKey.set(key, fragment);
  }

  // Caminho(s) dos CFs de outra entidade cujo campo casa com o valor
  find(entityId, field, value, normalize = id) {
    const wanted = normalize(value);
    if (!wanted) return [];
    return this.get(entityId).fragments.filter((fragment) => normalize(fragment.master[field]) === wanted).map((fragment) => fragment.path);
  }

  // Campos do model lidos do AEM ({ fields: [{name, type, label, multiple}], source } ou { error })
  setModel(entityId, info) {
    if (!this.models) this.models = new Map();
    this.models.set(entityId, info);
  }

  modelOf(entityId) {
    return this.models?.get(entityId) || null;
  }

  // Campos da entidade que entram no CF: com o model lido, so os que existem nele;
  // sem o model, os campos novos (optional: true) ficam de fora para nao quebrar a gravacao
  allowedFields(entity) {
    const model = this.modelOf(entity.id);
    const names = Object.keys(entity.fields);
    if (model?.fields) {
      const inModel = new Set(model.fields.map((field) => field.name));
      return new Set(names.filter((name) => inModel.has(name)));
    }
    return new Set(names.filter((name) => !entity.fields[name].optional));
  }

  maxNumeric(entityId, field) {
    let max = 0;
    for (const fragment of this.get(entityId).fragments) {
      const parsed = Number(id(fragment.master[field]));
      if (Number.isFinite(parsed) && parsed > max) max = parsed;
    }
    return max;
  }
}

// ─── Linha da tabela -> CF esperado ─────────────────────────────────────────

class RowError extends Error {}

function makeHelpers(inventory, entity, mode = 'validate') {
  const counters = new Map();
  return {
    mode,
    text, id, digits, bool, brDate, brDateText, formatCnpj, slug, aemName, cutName, nameKey,
    fail(message) { throw new RowError(message); },
    // Referencia obrigatoria quando a tabela tem valor: falha se o CF alvo nao existir
    ref(entityId, field, value, { normalize = id, label = entityId } = {}) {
      if (isBlank(value)) return null;
      const found = inventory.find(entityId, field, value, normalize);
      if (!found.length) throw new RowError(`${label}: nenhum CF com ${field}=${text(value)} (crie ${entityId} antes)`);
      return found[0];
    },
    // required: falha quando nao ha nenhum CF (ex.: na criacao, fundo sem a classe)
    refs(entityId, field, value, { normalize = id, required = false, label = entityId } = {}) {
      const found = isBlank(value) ? [] : inventory.find(entityId, field, value, normalize);
      if (required && !found.length) throw new RowError(`${label}: nenhum CF com ${field}=${text(value)} (crie ${entityId} antes)`);
      return found;
    },
    // Proximo id de uma sequencia propria do AEM (ex.: classes de fundos)
    nextId(field) {
      const current = counters.has(field) ? counters.get(field) : inventory.maxNumeric(entity.id, field);
      counters.set(field, current + 1);
      return String(current + 1);
    }
  };
}

// expected: { key, name, title, fields: { campo: valor | [valores] } }
// allowed: campos que existem no model do AEM (Inventory.allowedFields); os demais sao descartados
function buildExpected(entity, row, helpers, allowed = null) {
  const built = entity.build(row, helpers);
  const fields = {};
  for (const [fieldName, value] of Object.entries(built.fields || {})) {
    if (!entity.fields[fieldName]) throw new Error(`${entity.id}: campo ${fieldName} não existe no model`);
    if (allowed && !allowed.has(fieldName)) continue;
    fields[fieldName] = value;
  }
  return { ...built, fields };
}

// Diferencas campo a campo entre o esperado (tabela) e o master do CF.
// type.compare ajusta a regra do campo:
//   'digits'     compara so os digitos (CNPJ formatado ou nao)
//   'ifTable'    tabela vazia = nao compara (o AEM pode ter o dado de outra fonte)
//   'subset'     multivalor: o que a tabela tem precisa estar no AEM (AEM pode ter mais); tabela vazia = nao compara
//   'intersects' multivalor: basta um valor em comum (ex.: varias classes com o mesmo CNPJ)
function compareFields(entity, expected, fragment) {
  const diffs = [];
  for (const [fieldName, value] of Object.entries(expected.fields)) {
    const type = entity.fields[fieldName];
    if (type.createOnly) continue;
    const want = comparable(value, type);
    const have = comparable(fragment.master[fieldName], type);
    let same;
    if (type.compare === 'digits') {
      same = digits(want) === digits(have);
    } else if (type.compare === 'ifTable' && want === '') {
      same = true;
    } else if (type.compare === 'subset' || type.compare === 'intersects') {
      const wantList = want ? want.split(' | ') : [];
      const haveList = have ? have.split(' | ') : [];
      if (!wantList.length) same = type.compare === 'subset' || !haveList.length;
      else if (type.compare === 'subset') same = wantList.every((item) => haveList.includes(item));
      else same = wantList.some((item) => haveList.includes(item));
    } else if (type.type === 'text' || type.type === 'long-text') {
      same = sameText(have, want);
    } else {
      same = want === have;
    }
    if (!same) diffs.push({ field: fieldName, aem: have, table: want });
  }
  return diffs;
}

/**
 * Casa cada linha da tabela com o CF de mesma chave.
 * mode 'validate': monta e compara todas as linhas.
 * mode 'create': monta so as linhas sem CF (entidades com sequencia propria,
 *   como classes, expoem key() para nao consumir ids com linhas que ja existem).
 * Retorna { results: [{ status: new|equal|diff|error|skipped, key, row, expected, fragment, diffs, error }], onlyInAem }
 */
function planEntity(entity, tables, inventory, { mode = 'validate', onlyActive = false } = {}) {
  const helpers = makeHelpers(inventory, entity, mode);
  const entry = inventory.get(entity.id);
  const allowed = inventory.allowedFields(entity);
  const results = [];
  const seenKeys = new Set();

  for (const row of entity.rows(tables)) {
    if (onlyActive && !entity.isActive(row)) {
      results.push({ status: 'skipped', key: null, row, detail: 'inativo na tabela' });
      continue;
    }
    try {
      const earlyKey = entity.key ? entity.key(row, helpers) : null;
      if (mode === 'create' && earlyKey && entry.byKey.has(earlyKey)) {
        seenKeys.add(earlyKey);
        results.push({ status: 'equal', key: earlyKey, row, fragment: entry.byKey.get(earlyKey), diffs: [] });
        continue;
      }
      const expected = buildExpected(entity, row, helpers, allowed);
      if (!expected.key) throw new RowError('linha sem chave');
      if (seenKeys.has(expected.key)) {
        results.push({ status: 'skipped', key: expected.key, row, detail: 'chave repetida na tabela' });
        continue;
      }
      seenKeys.add(expected.key);
      const fragment = entry.byKey.get(expected.key);
      if (!fragment) {
        results.push({ status: 'new', key: expected.key, row, expected });
      } else if (mode === 'create') {
        results.push({ status: 'equal', key: expected.key, row, expected, fragment, diffs: [] });
      } else {
        const diffs = compareFields(entity, expected, fragment);
        if (entity.compareTitle !== false && !sameText(fragment.title, expected.title)) diffs.push({ field: '(título)', aem: fragment.title, table: expected.title });
        results.push({ status: diffs.length ? 'diff' : 'equal', key: expected.key, row, expected, fragment, diffs });
      }
    } catch (error) {
      if (!(error instanceof RowError)) throw error;
      results.push({ status: 'error', key: null, row, error: error.message });
    }
  }

  const onlyInAem = entry.fragments.filter((fragment) => {
    const key = entity.cfKey(fragment.master);
    return !key || !seenKeys.has(key);
  });
  return { results, onlyInAem, duplicates: entry.duplicates };
}

// ─── Criacao (OpenAPI de Content Fragments) ─────────────────────────────────

function base64UrlId(value) {
  return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Valor do esperado -> field da OpenAPI ({ name, type, multiple, values }); null quando vazio
function buildApiField(fieldName, type, value) {
  const values = asList(value).map((item) => {
    if (type.type === 'boolean') return typeof item === 'boolean' ? item : bool(item);
    if (type.type === 'number') return Math.trunc(Number(item));
    if (type.type === 'float-number') return Number(item);
    return String(item);
  }).filter((item) => item !== null && !(typeof item === 'number' && !Number.isFinite(item)));
  if (!values.length) return null;
  const field = { name: fieldName, type: type.type, multiple: Boolean(type.multiple), values: type.multiple ? values : values.slice(0, 1) };
  if (type.mimeType) field.mimeType = type.mimeType;
  if (type.type === 'text' && values.some((item) => String(item).length > 256)) {
    throw new RowError(`${fieldName}: texto com mais de 256 caracteres (limite do campo de texto simples)`);
  }
  return field;
}

function buildCreatePayload(entity, expected) {
  const fields = [];
  for (const [fieldName, value] of Object.entries(expected.fields)) {
    const field = buildApiField(fieldName, entity.fields[fieldName], value);
    if (field) fields.push(field);
  }
  return {
    title: expected.title || expected.name,
    name: expected.name,
    modelId: base64UrlId(`${MODELS_ROOT}/${entity.model}`),
    parentPath: `${CF_ROOT}/${entity.folder}`.replace(/^\/content\/dam/, ''),
    fields
  };
}

async function createFragment(client, payload) {
  const response = await client.request('/adobe/sites/cf/fragments', {
    method: 'POST',
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify(payload),
    policy: { maxAttempts: 3 }
  }, `criar CF ${payload.parentPath}/${payload.name}`);
  const body = await response.json().catch(() => ({}));
  if (response.status !== 201 && response.status !== 200) {
    const detail = body.detail || body.title || JSON.stringify(body).slice(0, 300);
    const errors = Array.isArray(body.errors) ? ` ${JSON.stringify(body.errors).slice(0, 300)}` : '';
    throw new Error(`HTTP ${response.status} - ${detail}${errors}`);
  }
  return body;
}

async function readFragment(client, fragmentId) {
  const response = await client.request(`/adobe/sites/cf/fragments/${encodeURIComponent(fragmentId)}`, { accept: 'application/json' }, `ler CF ${fragmentId}`);
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {});
    throw new Error(`HTTP ${response.status} ao reler o CF criado`);
  }
  return response.json();
}

// CF pela OpenAPI com o ETag (exigido no If-Match da alteracao)
async function readFragmentWithEtag(client, fragmentId) {
  const response = await client.request(`/adobe/sites/cf/fragments/${encodeURIComponent(fragmentId)}`, { accept: 'application/json' }, `ler CF ${fragmentId}`);
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {});
    throw new Error(`HTTP ${response.status} ao ler o CF ${fragmentId}`);
  }
  return { body: await response.json(), etag: response.headers.get('etag') || '' };
}

// Id da OpenAPI = jcr:uuid do asset; sem ele no inventario, le o node pelo Sling
async function fragmentIdOf(client, fragment) {
  if (fragment.uuid) return fragment.uuid;
  const response = await client.request(`${fragment.path}.json`, { accept: 'application/json' }, `ler uuid de ${fragment.path}`);
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {});
    throw new Error(`HTTP ${response.status} ao ler o uuid de ${fragment.path}`);
  }
  const body = await response.json();
  if (!body['jcr:uuid']) throw new Error(`${fragment.path} sem jcr:uuid`);
  return body['jcr:uuid'];
}

// Alteracao parcial (JSON Patch, RFC 6902) com If-Match: falha se o CF mudou desde a leitura
async function patchFragment(client, fragmentId, etag, operations) {
  const response = await client.request(`/adobe/sites/cf/fragments/${encodeURIComponent(fragmentId)}`, {
    method: 'PATCH',
    contentType: 'application/json-patch+json',
    accept: 'application/json',
    headers: etag ? { 'If-Match': etag } : {},
    body: JSON.stringify(operations),
    policy: { maxAttempts: 2 }
  }, `alterar CF ${fragmentId}`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = body.detail || body.title || JSON.stringify(body).slice(0, 300);
    throw new Error(`HTTP ${response.status} - ${detail}${response.status === 412 ? ' (o CF mudou desde a leitura)' : ''}`);
  }
  return body;
}

// ─── Alteracao pelo Sling (jcr:content/data/master) ─────────────────────────
// A OpenAPI so acha o CF pelo jcr:uuid, que os CFs criados pela carga nao tem;
// o POST do Sling grava direto no node que o inventario le.

// jcr:content do CF: titulo, ultima alteracao e master
async function readFragmentNode(client, fragmentPath) {
  const response = await client.request(`${encodeURI(fragmentPath)}/jcr:content.2.json`, { accept: 'application/json' }, `ler ${fragmentPath}`);
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {});
    throw new Error(`HTTP ${response.status} ao ler ${fragmentPath}`);
  }
  const content = await response.json();
  return { title: content['jcr:title'] || '', modified: content['jcr:lastModified'] || '', master: cleanMaster(content.data?.master) };
}

const TYPE_HINTS = { boolean: 'Boolean', date: 'Date', number: 'Long', 'float-number': 'Double' };

// Parametros do Sling POST de um campo (relativos ao jcr:content); vazio remove a propriedade.
// Nao enviar <campo>@ContentType: o author de Prod respondeu 409 em todo CF com esse parametro (run 76).
function slingFieldParams(form, fieldName, type, value) {
  const name = `./data/master/${fieldName}`;
  const field = buildApiField(fieldName, type, value);
  if (!field) {
    form.append(`${name}@Delete`, '');
    return;
  }
  for (const item of field.values) form.append(name, type.type === 'date' ? `${item}T00:00:00.000Z` : String(item));
  const hint = TYPE_HINTS[type.type] || 'String';
  form.append(`${name}@TypeHint`, type.multiple ? `${hint}[]` : hint);
}

/**
 * Grava campos (e o titulo) de um CF pelo Sling POST no jcr:content.
 * changes: { fields: { campo: valor }, title? }. expectedModified: jcr:lastModified lido
 * no inventario; se o CF mudou desde entao, nao grava.
 */
async function slingUpdateFragment(client, entity, fragmentPath, changes, { expectedModified = null } = {}) {
  const current = await readFragmentNode(client, fragmentPath);
  // compara o instante (QueryBuilder e Sling podem formatar a data de jeitos diferentes)
  const instant = (value) => { const time = Date.parse(String(value).replace(/ \(.*\)$/, '')); return Number.isFinite(time) ? time : String(value); };
  if (expectedModified && current.modified && instant(current.modified) !== instant(expectedModified)) {
    throw new Error(`o CF mudou desde a leitura (alterado em ${current.modified})`);
  }
  const form = new URLSearchParams();
  for (const [fieldName, value] of Object.entries(changes.fields || {})) slingFieldParams(form, fieldName, entity.fields[fieldName], value);
  if (changes.title !== undefined) form.append('./jcr:title', changes.title);
  form.append('./jcr:lastModified', '');
  form.append('./jcr:lastModifiedBy', '');
  const response = await client.request(`${encodeURI(fragmentPath)}/jcr:content`, {
    method: 'POST',
    contentType: 'application/x-www-form-urlencoded',
    body: form.toString(),
    // 403 aqui e falta de permissao no CF/pasta, nao credencial expirada: nao pausa a execucao
    authStatuses: new Set([401]),
    policy: { maxAttempts: 2 }
  }, `alterar CF ${fragmentPath}`);
  const detail = await response.text().catch(() => '');
  if (!response.ok) {
    const hint = response.status === 403 ? ' (a conta técnica não tem permissão de alterar este CF/pasta)' : '';
    const message = (detail.match(/<div id="Message">([\s\S]*?)<\/div>/) || detail.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || detail.slice(0, 200);
    throw new Error(`HTTP ${response.status} - ${message.replace(/\s+/g, ' ').trim()}${hint}`);
  }
  return current;
}

// Fields da OpenAPI ([{name, values}]) -> master no formato do inventario
function masterFromApiFields(fields = []) {
  const master = {};
  for (const field of fields) {
    if (!field.values || !field.values.length) continue;
    master[field.name] = field.multiple ? field.values : field.values[0];
  }
  return master;
}

// Nome livre na pasta: se ja houver um node com o nome (CF de outra chave), acrescenta -1, -2...
function uniqueName(name, takenNames) {
  if (!takenNames.has(name)) return name;
  for (let index = 1; ; index += 1) {
    const candidate = `${name}-${index}`;
    if (!takenNames.has(candidate)) return candidate;
  }
}

// Ordena entidades respeitando dependsOn (referencias)
function sortByDependencies(entities, all) {
  const byId = new Map(all.map((entity) => [entity.id, entity]));
  const wanted = new Set(entities.map((entity) => entity.id));
  const ordered = [];
  const visiting = new Set();
  function visit(entity) {
    if (ordered.includes(entity) || visiting.has(entity.id)) return;
    visiting.add(entity.id);
    for (const dependency of entity.dependsOn || []) {
      const target = byId.get(dependency);
      if (target && wanted.has(dependency)) visit(target);
    }
    visiting.delete(entity.id);
    ordered.push(entity);
  }
  for (const entity of entities) visit(entity);
  return ordered;
}

module.exports = {
  CF_ROOT,
  MODELS_ROOT,
  RowError,
  Inventory,
  isBlank,
  text,
  digits,
  id,
  bool,
  brDate,
  brDateText,
  formatCnpj,
  slug,
  aemName,
  cutName,
  nameKey,
  sameText,
  comparable,
  findTableFile,
  readTableRows,
  loadTables,
  fetchFragments,
  fetchModelFields,
  makeHelpers,
  buildExpected,
  compareFields,
  planEntity,
  base64UrlId,
  buildApiField,
  buildCreatePayload,
  createFragment,
  readFragment,
  readFragmentWithEtag,
  fragmentIdOf,
  patchFragment,
  masterFromApiFields,
  readFragmentNode,
  slingFieldParams,
  slingUpdateFragment,
  uniqueName,
  sortByDependencies
};
