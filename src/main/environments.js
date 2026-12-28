'use strict';

const fs = require('fs');
const { safeStorage } = require('electron');
const { parseServiceCredentials, certificateInfo, exchangeJwt } = require('../core/ims');

const TOKEN_REFRESH_MARGIN_MS = 30 * 60 * 1000;

// Segredos (token ou senha) ficam criptografados com a chave do sistema
// (Keychain no macOS). Sem safeStorage disponivel, cai para texto puro.
function encryptSecret(value) {
  if (!value) return null;
  if (safeStorage.isEncryptionAvailable()) {
    return `enc:${safeStorage.encryptString(value).toString('base64')}`;
  }
  return `plain:${value}`;
}

function decryptSecret(stored) {
  if (!stored) return null;
  if (stored.startsWith('enc:')) {
    return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
  }
  if (stored.startsWith('plain:')) return stored.slice(6);
  return stored;
}

// Tokens IMS do AEM Cloud trazem created_at + expires_in no payload
function tokenExpiry(token) {
  if (!token || token.split('.').length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (payload.created_at && payload.expires_in) {
      return Number(payload.created_at) + Number(payload.expires_in);
    }
    if (payload.exp) return Number(payload.exp) * 1000;
  } catch {
    return null;
  }
  return null;
}

function createEnvironmentStore(db) {
  // Tokens de acesso gerados a partir de credenciais de servico (so em memoria)
  const tokenCache = new Map();

  function toPublic(row) {
    let expiresAt = null;
    let secretError = null;
    let service = null;
    if (row.auth_type === 'token' && row.secret) {
      try {
        expiresAt = tokenExpiry(decryptSecret(row.secret));
      } catch (error) {
        secretError = error.message;
      }
    }
    if (row.auth_type === 'service' && row.secret) {
      try {
        const credentials = JSON.parse(decryptSecret(row.secret));
        const cert = certificateInfo(credentials);
        const cached = tokenCache.get(row.id);
        expiresAt = cert?.validTo || null;
        service = {
          technicalAccountId: credentials.id,
          org: credentials.org,
          clientId: credentials.clientId,
          email: credentials.email,
          imsEndpoint: credentials.imsEndpoint,
          tokenExpiresAt: cached && cached.expiresAt > Date.now() ? cached.expiresAt : null
        };
      } catch (error) {
        secretError = error.message;
      }
    }
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      authType: row.auth_type,
      username: row.username,
      hasSecret: Boolean(row.secret),
      encrypted: Boolean(row.secret && row.secret.startsWith('enc:')),
      expiresAt,
      service,
      secretError,
      notes: row.notes,
      updatedAt: row.updated_at
    };
  }

  // Sincrono: para credencial de servico devolve o token em cache (ou null).
  // Use resolveForRun() quando precisar garantir um token valido.
  function resolve(id) {
    const row = db.getEnv(Number(id));
    if (!row) return null;
    const secret = row.auth_type === 'service' ? null : decryptSecret(row.secret);
    const cached = row.auth_type === 'service' ? tokenCache.get(row.id) : null;
    return {
      id: row.id,
      name: row.name,
      url: row.url.replace(/\/+$/, ''),
      authType: row.auth_type,
      hasSecret: Boolean(row.secret),
      token: row.auth_type === 'token' ? secret : (cached && cached.expiresAt > Date.now() ? cached.accessToken : null),
      username: row.auth_type === 'basic' ? row.username : null,
      password: row.auth_type === 'basic' ? secret : null
    };
  }

  // Gera (ou reaproveita do cache) um access token de 24h a partir da credencial de servico
  async function getAccessToken(id, { force = false } = {}) {
    const row = db.getEnv(Number(id));
    if (!row) throw new Error('Ambiente nao encontrado');
    if (row.auth_type !== 'service') throw new Error(`O ambiente ${row.name} nao usa credencial de serviço.`);
    if (!row.secret) throw new Error(`O ambiente ${row.name} esta sem credencial de serviço.`);

    const cached = tokenCache.get(row.id);
    if (!force && cached && cached.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return cached;
    }

    const credentials = JSON.parse(decryptSecret(row.secret));
    const entry = await exchangeJwt(credentials);
    tokenCache.set(row.id, entry);
    return entry;
  }

  async function resolveForRun(id) {
    const env = resolve(id);
    if (env && env.authType === 'service') {
      const { accessToken } = await getAccessToken(id);
      env.token = accessToken;
    }
    return env;
  }

  function readServiceSecret(input) {
    let raw = input.secret;
    if (input.secretFile) raw = fs.readFileSync(input.secretFile, 'utf8');
    if (!raw) return null;
    return JSON.stringify(parseServiceCredentials(raw));
  }

  function save(input) {
    const name = String(input.name || '').trim();
    const url = String(input.url || '').trim().replace(/\/+$/, '');
    const authType = ['basic', 'service'].includes(input.authType) ? input.authType : 'token';
    if (!name) throw new Error('Informe um nome para o ambiente.');
    if (!/^https?:\/\//i.test(url)) throw new Error('URL invalida (use http:// ou https://).');

    const existing = input.id ? db.getEnv(Number(input.id)) : null;
    let secret = existing ? existing.secret : null;
    // Segredo so e trocado quando o usuario informa um novo valor
    if (authType === 'service') {
      const serviceSecret = readServiceSecret(input);
      if (serviceSecret) secret = encryptSecret(serviceSecret);
    } else if (input.secret) {
      secret = encryptSecret(String(input.secret).trim());
    }
    const changedSecret = Boolean(input.secret || input.secretFile);
    if (existing && existing.auth_type !== authType && !changedSecret) secret = null;
    if (existing && changedSecret) tokenCache.delete(existing.id);

    return db.saveEnv({
      id: existing ? existing.id : null,
      name,
      url,
      authType,
      username: authType === 'basic' ? String(input.username || '').trim() : null,
      secret,
      notes: input.notes || null
    });
  }

  function updateSecret(id, credentials) {
    const row = db.getEnv(Number(id));
    if (!row) throw new Error('Ambiente nao encontrado');
    const secret = row.auth_type === 'token' ? credentials.token : credentials.password;
    if (!secret) throw new Error(row.auth_type === 'token' ? 'Informe o novo token.' : 'Informe a nova senha.');
    save({
      id: row.id,
      name: row.name,
      url: row.url,
      authType: row.auth_type,
      username: credentials.username || row.username,
      secret,
      notes: row.notes
    });
    return resolve(id);
  }

  async function test(id) {
    let env;
    try {
      env = await resolveForRun(id);
    } catch (error) {
      return { ok: false, status: null, message: error.message, ms: 0 };
    }
    if (!env) throw new Error('Ambiente nao encontrado');
    const headers = { Accept: 'application/json' };
    if (env.token) headers.Authorization = `Bearer ${env.token}`;
    else if (env.username) headers.Authorization = `Basic ${Buffer.from(`${env.username}:${env.password || ''}`).toString('base64')}`;

    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(`${env.url}/libs/granite/security/currentuser.json`, { headers, signal: controller.signal });
      const body = await response.json().catch(() => null);
      const anonymous = body?.authorizableId === 'anonymous';
      return {
        ok: response.ok && !anonymous,
        status: response.status,
        user: body?.authorizableId || null,
        message: response.ok
          ? (anonymous ? 'Conectou, mas como anonymous: credencial nao aceita.' : `Autenticado como ${body?.authorizableId}`)
          : `HTTP ${response.status} ${response.statusText}`,
        ms: Date.now() - startedAt
      };
    } catch (error) {
      return { ok: false, status: null, message: error.name === 'AbortError' ? 'Timeout (20s)' : error.message, ms: Date.now() - startedAt };
    } finally {
      clearTimeout(timeout);
    }
  }

  // Importa AEM_URL/AEM_TOKEN, AEM_DEV_*, AEM_PROD_* (formato dos scripts antigos)
  function importDotEnv(filePath) {
    const parsed = {};
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const index = trimmed.indexOf('=');
      if (index === -1) continue;
      let value = trimmed.slice(index + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      parsed[trimmed.slice(0, index).trim()] = value;
    }

    const groups = [
      { prefix: 'AEM', name: 'AEM (padrão)' },
      { prefix: 'AEM_DEV', name: 'DEV' },
      { prefix: 'AEM_PROD', name: 'PROD' }
    ];
    const existingByName = new Map(db.listEnvs().map((row) => [row.name, row]));
    const imported = [];

    for (const group of groups) {
      const url = parsed[`${group.prefix}_URL`];
      if (!url) continue;
      const token = parsed[`${group.prefix}_TOKEN`];
      const username = parsed[`${group.prefix}_USERNAME`];
      const password = parsed[`${group.prefix}_PASSWORD`];
      const existing = existingByName.get(group.name);
      save({
        id: existing?.id,
        name: group.name,
        url,
        authType: token ? 'token' : 'basic',
        username,
        secret: token || password,
        notes: `Importado de ${filePath}`
      });
      imported.push(group.name);
    }

    return imported;
  }

  return {
    list: () => db.listEnvs().map(toPublic),
    resolve,
    resolveForRun,
    getAccessToken,
    save,
    updateSecret,
    remove: (id) => db.deleteEnv(Number(id)),
    test,
    importDotEnv
  };
}

module.exports = { createEnvironmentStore, tokenExpiry };
