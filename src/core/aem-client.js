'use strict';

const path = require('path');
const { sleep } = require('./util');
const {
  normalizeSlashes,
  getFolderHierarchy,
  splitChildren,
  getMimeType
} = require('./dam');

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const AUTH_STATUSES = new Set([401, 403]);

const NOOP_RUNTIME = {
  log: { debug() {}, info() {}, warn() {}, error() {} },
  stopping: false,
  requestAuth: async () => 'ignore',
  addBytes() {}
};

function parseRetryAfterMilliseconds(retryAfterHeader) {
  if (!retryAfterHeader) return null;

  const seconds = Number.parseFloat(retryAfterHeader);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

  const retryDate = Date.parse(retryAfterHeader);
  if (Number.isNaN(retryDate)) return null;
  return Math.max(retryDate - Date.now(), 0);
}

class AemClient {
  /**
   * @param {object} endpoint { id, name, url, token, username, password } — mutavel (token pode ser trocado em runtime)
   * @param {object} runtime  contexto do worker (log, requestAuth, stopping)
   * @param {object} policy   { maxAttempts, timeoutMs, minDelayMs, linearBackoff }
   */
  constructor(endpoint, runtime = NOOP_RUNTIME, policy = {}) {
    this.endpoint = endpoint;
    this.runtime = runtime;
    this.policy = {
      maxAttempts: Infinity,
      timeoutMs: 30000,
      minDelayMs: 3000,
      linearBackoff: false,
      ...policy
    };
    this.authPauseDisabled = false;
  }

  get url() {
    return String(this.endpoint.url || '').replace(/\/+$/, '');
  }

  get name() {
    return this.endpoint.name || this.url;
  }

  authHeaders(contentType = null, accept = '*/*') {
    const headers = {
      Accept: accept,
      'Cache-Control': 'no-cache'
    };

    if (this.endpoint.token) {
      headers.Authorization = `Bearer ${this.endpoint.token}`;
    } else if (this.endpoint.username) {
      headers.Authorization = `Basic ${Buffer.from(`${this.endpoint.username}:${this.endpoint.password || ''}`).toString('base64')}`;
    }

    if (contentType) headers['Content-Type'] = contentType;
    return headers;
  }

  absolute(urlOrPath) {
    if (/^https?:\/\//i.test(urlOrPath)) return urlOrPath;
    return `${this.url}${urlOrPath.startsWith('/') ? '' : '/'}${urlOrPath}`;
  }

  retryDelay(attempt, retryAfterHeader) {
    const base = this.policy.linearBackoff ? this.policy.minDelayMs * attempt : this.policy.minDelayMs;
    const fromHeader = parseRetryAfterMilliseconds(retryAfterHeader);
    return fromHeader !== null ? Math.max(fromHeader, base) : base;
  }

  /**
   * fetch com retry, timeout e pausa para renovar credencial em 401/403.
   * options: { method, body, contentType, accept, headers, auth (default true), policy }
   * Retorna a Response (inclusive status de erro nao-retentavel); lanca erro so
   * quando esgota as tentativas por falha de rede/timeout.
   */
  async request(urlOrPath, options = {}, label = urlOrPath) {
    const policy = { ...this.policy, ...(options.policy || {}) };
    const useAuth = options.auth !== false;
    const url = this.absolute(urlOrPath);
    let attempt = 0;

    for (;;) {
      attempt += 1;
      // Com parada solicitada, nao insiste indefinidamente numa requisicao
      const maxAttempts = this.runtime.stopping ? Math.min(policy.maxAttempts, 3) : policy.maxAttempts;
      const controller = new AbortController();
      const timeoutId = policy.timeoutMs > 0 ? setTimeout(() => controller.abort(), policy.timeoutMs) : null;
      // Credencial usada nesta tentativa: se for trocada enquanto a requisicao
      // estava em voo, um 401 so significa "repita com a nova"
      const credentialUsed = `${this.endpoint.token || ''}|${this.endpoint.username || ''}|${this.endpoint.password || ''}`;
      const headers = {
        ...(useAuth ? this.authHeaders(options.contentType, options.accept) : (options.contentType ? { 'Content-Type': options.contentType } : {})),
        ...(options.headers || {})
      };

      let response;
      try {
        response = await fetch(url, {
          method: options.method || 'GET',
          headers,
          body: options.body,
          redirect: options.redirect || 'follow',
          signal: controller.signal
        });
      } catch (error) {
        if (timeoutId) clearTimeout(timeoutId);
        const reason = error.name === 'AbortError'
          ? `sem resposta em ${policy.timeoutMs}ms (timeout)`
          : (error.cause?.code ? `${error.message} (${error.cause.code})` : error.message);

        if (attempt >= maxAttempts) {
          throw new Error(`${label}: ${reason} apos ${attempt} tentativa(s)`);
        }

        const delay = this.retryDelay(attempt, null);
        this.runtime.log.warn(`Tentativa ${attempt} falhou em ${label}: ${reason}. Nova tentativa em ${delay}ms.`);
        await sleep(delay);
        continue;
      }
      if (timeoutId) clearTimeout(timeoutId);

      // authStatuses permite, p.ex., nao tratar 403 de replicacao (falta de
      // permissao de publicar) como credencial expirada
      const authStatuses = options.authStatuses || AUTH_STATUSES;
      if (useAuth && authStatuses.has(response.status) && !this.authPauseDisabled) {
        const credentialNow = `${this.endpoint.token || ''}|${this.endpoint.username || ''}|${this.endpoint.password || ''}`;
        if (credentialNow !== credentialUsed) {
          await response.arrayBuffer().catch(() => {});
          continue;
        }
        const decision = await this.runtime.requestAuth(this, response.status, label);
        if (decision === 'updated') {
          await response.arrayBuffer().catch(() => {});
          continue;
        }
        if (decision === 'disable') {
          this.authPauseDisabled = true;
        }
        return response;
      }

      if (!response.ok && RETRYABLE_STATUSES.has(response.status)) {
        if (attempt >= maxAttempts) {
          return response;
        }
        const delay = this.retryDelay(attempt, response.headers.get('retry-after'));
        this.runtime.log.warn(`Tentativa ${attempt} falhou em ${label} com status ${response.status}. Nova tentativa em ${delay}ms.`);
        await response.arrayBuffer().catch(() => {});
        await sleep(delay);
        continue;
      }

      return response;
    }
  }

  // ─── Operacoes Sling / DAM ────────────────────────────────────────────────

  async listFolder(folderPath, depth = 1, policy) {
    const response = await this.request(`${folderPath}.${depth}.json`, { policy }, `listar ${folderPath}`);
    if (!response.ok) {
      await response.arrayBuffer().catch(() => {});
      return { status: response.status, statusText: response.statusText, payload: null };
    }
    return { status: response.status, statusText: response.statusText, payload: await response.json() };
  }

  /**
   * Lista os filhos de uma pasta em paginas pela Assets HTTP API
   * (/api/assets/<pasta>.json?offset=&limit=), para pastas grandes demais para
   * o .1.json do Sling. Gera { folders, assets, total, read } por pagina.
   */
  async *listFolderPaged(folderPath, pageSize = 1000, policy = undefined) {
    const damPrefix = '/content/dam';
    if (!folderPath.startsWith(`${damPrefix}/`)) throw new Error(`Listagem paginada so funciona dentro de ${damPrefix}: ${folderPath}`);
    const apiPath = folderPath.slice(damPrefix.length).split('/').map((segment) => encodeURIComponent(segment)).join('/');
    let offset = 0;
    let total = null;

    for (;;) {
      const response = await this.request(`/api/assets${apiPath}.json?offset=${offset}&limit=${pageSize}`, { accept: 'application/json', policy }, `listar ${folderPath} (a partir de ${offset})`);
      if (!response.ok) {
        await response.arrayBuffer().catch(() => {});
        throw new Error(`Falha ao listar ${folderPath} pela Assets API: ${response.status} ${response.statusText}`);
      }
      const body = await response.json();
      const entities = Array.isArray(body.entities) ? body.entities : [];
      const paging = body.properties?.['srn:paging'];
      if (paging && Number.isFinite(Number(paging.total))) total = Number(paging.total);

      const folders = [];
      const assets = [];
      for (const entity of entities) {
        const name = entity?.properties?.name;
        if (!name) continue;
        const classes = Array.isArray(entity.class) ? entity.class : [entity.class];
        if (classes.includes('assets/folder')) folders.push(`${folderPath}/${name}`);
        else if (classes.includes('assets/asset')) assets.push(`${folderPath}/${name}`);
      }

      offset += entities.length;
      yield { folders, assets, total, read: offset };
      if (entities.length === 0 || (total !== null && offset >= total)) return;
    }
  }

  async listChildren(folderPath) {
    const result = await this.listFolder(folderPath, 1);
    if (result.status === 404) {
      const error = new Error(`Pasta nao encontrada em ${this.name}: ${folderPath}`);
      error.status = 404;
      throw error;
    }
    if (!result.payload) {
      throw new Error(`Falha ao listar ${folderPath}: ${result.status} ${result.statusText}`);
    }
    return splitChildren(result.payload, folderPath);
  }

  async createFolder(folderPath, primaryType = 'sling:OrderedFolder') {
    const response = await this.request(folderPath, {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: `jcr:primaryType=${primaryType}`
    }, `criar pasta ${folderPath}`);
    await response.arrayBuffer().catch(() => {});

    if (response.ok || response.status === 409) {
      return true;
    }

    throw new Error(`Falha ao criar pasta ${folderPath}: ${response.status} ${response.statusText}`);
  }

  // Cria cada nivel faltante uma vez so (cache de promessas por path). Niveis
  // iguais ou acima de basePath nao sao tocados.
  createFolderEnsurer({ basePath = '', primaryType = 'sling:OrderedFolder' } = {}) {
    const cache = new Map();
    const normalizedBase = basePath ? normalizeSlashes(basePath).replace(/\/+$/, '') : '';

    return async (folderPath) => {
      for (const currentPath of getFolderHierarchy(folderPath)) {
        if (normalizedBase && !currentPath.startsWith(`${normalizedBase}/`)) {
          continue;
        }

        if (!cache.has(currentPath)) {
          cache.set(currentPath, this.createFolder(currentPath, primaryType).catch((error) => {
            cache.delete(currentPath);
            throw error;
          }));
        }
        await cache.get(currentPath);
      }
    };
  }

  // strict=true: erro diferente de 404 lanca (copy DEV->PROD).
  // strict=false: erro desconhecido = "nao existe" e segue pro upload (fluxo de fundos).
  async assetExists(assetPath, { strict = true, method = 'GET' } = {}) {
    const url = method === 'HEAD' ? assetPath : `${assetPath}.json`;
    try {
      const response = await this.request(url, { method }, `verificar existencia ${assetPath}`);
      await response.arrayBuffer().catch(() => {});
      if (response.status === 404) return false;
      if (response.ok) return true;
      if (strict) throw new Error(`Falha ao verificar ${assetPath}: ${response.status} ${response.statusText}`);
      return false;
    } catch (error) {
      if (strict) throw error;
      return false;
    }
  }

  async downloadAsset(assetPath) {
    const candidates = [
      `${assetPath}/_jcr_content/renditions/original`,
      assetPath
    ];
    let lastStatus = null;

    for (const candidate of candidates) {
      const response = await this.request(candidate, {}, `download ${assetPath}`);
      if (response.status === 404) {
        lastStatus = 404;
        await response.arrayBuffer().catch(() => {});
        continue;
      }
      if (!response.ok) {
        await response.arrayBuffer().catch(() => {});
        throw new Error(`Falha no download ${assetPath}: ${response.status} ${response.statusText}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      this.runtime.addBytes(buffer.length, 'down');
      return buffer;
    }

    throw new Error(`Asset nao encontrado para download: ${assetPath} (status final ${lastStatus ?? 'desconhecido'})`);
  }

  async deleteNode(nodePath) {
    const response = await this.request(nodePath, {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: new URLSearchParams({ ':operation': 'delete' }).toString()
    }, `excluir ${nodePath}`);

    if (response.status === 404) {
      await response.arrayBuffer().catch(() => {});
      return { ok: true, notFound: true };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return { ok: false, notFound: false, error: `HTTP ${response.status} ${response.statusText}${text ? ` - ${text.slice(0, 500)}` : ''}` };
    }
    await response.arrayBuffer().catch(() => {});
    return { ok: true, notFound: false };
  }

  // ─── Publicacao ──────────────────────────────────────────────────────────

  // dam:assetState: unprocessed | processing | processed | failed (null se nao houver)
  async getAssetState(assetPath) {
    const response = await this.request(`${assetPath}/_jcr_content.json`, { accept: 'application/json' }, `estado ${assetPath}`);
    if (!response.ok) {
      await response.arrayBuffer().catch(() => {});
      if (response.status === 404) return { exists: false, state: null };
      throw new Error(`Falha ao ler estado de ${assetPath}: ${response.status} ${response.statusText}`);
    }
    const body = await response.json().catch(() => ({}));
    return { exists: true, state: body['dam:assetState'] || null };
  }

  // Replication API (Activate = publicar, Deactivate = despublicar). Aceita um
  // caminho ou uma lista (varios "path" na mesma requisicao = um lote).
  async replicate(nodePaths, command = 'Activate') {
    const paths = Array.isArray(nodePaths) ? nodePaths : [nodePaths];
    const body = new URLSearchParams({ cmd: command });
    for (const nodePath of paths) body.append('path', nodePath);
    const label = paths.length === 1 ? paths[0] : `lote de ${paths.length} (${paths[0]} ...)`;
    const response = await this.request('/bin/replicate.json', {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      accept: 'application/json',
      body: body.toString(),
      authStatuses: new Set([401])
    }, `${command === 'Activate' ? 'publicar' : 'despublicar'} ${label}`);

    const text = await response.text().catch(() => '');
    if (!response.ok) {
      const hint = response.status === 403 ? ' (a conta não tem permissão de replicar)' : '';
      throw new Error(`Falha ao ${command === 'Activate' ? 'publicar' : 'despublicar'}: HTTP ${response.status}${hint}${text ? ` - ${text.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`);
    }
  }

  // ─── Direct Binary Access (initiateUpload -> PUT partes -> completeUpload) ─

  async uploadBinary(folderPath, fileName, fileBuffer, mimeType = getMimeType(fileName)) {
    const normalizedFolder = normalizeSlashes(folderPath);
    const fileSize = fileBuffer.length;
    if (fileSize === 0) {
      const error = new Error(`Arquivo vazio (0 bytes), o AEM não aceita: ${fileName}`);
      error.retryable = false;
      error.code = 'EMPTY_FILE';
      throw error;
    }

    const initiateResponse = await this.request(`${normalizedFolder}.initiateUpload.json`, {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: new URLSearchParams({ path: normalizedFolder, fileName, fileSize: String(fileSize), mimeType }).toString()
    }, `initiateUpload(${normalizedFolder}/${fileName})`);

    if (!initiateResponse.ok) {
      await initiateResponse.arrayBuffer().catch(() => {});
      throw new Error(`Falha no initiate upload: ${initiateResponse.status} ${initiateResponse.statusText}`);
    }

    const initiatePayload = await initiateResponse.json();
    const files = Array.isArray(initiatePayload?.files) ? initiatePayload.files : [];
    if (files.length === 0) {
      throw new Error('Resposta de initiate upload sem arquivos para upload.');
    }
    const descriptor = files.find((item) => item?.fileName === fileName) || files[0];
    const uploadUris = Array.isArray(descriptor.uploadURIs) ? descriptor.uploadURIs : [];
    if (uploadUris.length === 0) {
      throw new Error('Resposta de initiate upload sem uploadURIs.');
    }

    const chunks = splitBufferInParts(fileBuffer, uploadUris.length, Number(descriptor.maxPartSize));
    if (chunks.length !== uploadUris.length) {
      throw new Error(`Quantidade de partes incompativel: partes=${chunks.length}, URIs=${uploadUris.length}`);
    }

    for (let index = 0; index < uploadUris.length; index += 1) {
      // URIs assinadas do blob storage: sem header de autenticacao do AEM
      const response = await this.request(uploadUris[index], {
        method: 'PUT',
        auth: false,
        contentType: 'application/octet-stream',
        body: chunks[index]
      }, `uploadBinaryPart(${index + 1}/${uploadUris.length}) ${fileName}`);
      await response.arrayBuffer().catch(() => {});
      if (!response.ok) {
        throw new Error(`Falha ao enviar parte ${index + 1}: ${response.status} ${response.statusText}`);
      }
      this.runtime.addBytes(chunks[index].length, 'up');
    }

    const completeCandidate = [
      descriptor?.completeURI, descriptor?.completeUri, descriptor?.completeUrl,
      initiatePayload?.completeURI, initiatePayload?.completeUri, initiatePayload?.completeUrl
    ].find((value) => typeof value === 'string' && value.trim());
    const completeUri = (completeCandidate || `${normalizedFolder}.completeUpload.json`).trim();

    const completeBody = { fileName, fileSize: String(fileSize), mimeType };
    if (descriptor?.uploadToken) completeBody.uploadToken = descriptor.uploadToken;

    const completeResponse = await this.request(completeUri, {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: new URLSearchParams(completeBody).toString()
    }, `completeUpload(${fileName})`);
    await completeResponse.arrayBuffer().catch(() => {});

    if (!completeResponse.ok) {
      throw new Error(`Falha no complete upload: ${completeResponse.status} ${completeResponse.statusText}`);
    }

    return `${normalizedFolder}/${fileName}`;
  }

  async uploadFile(localFilePath, targetFolder, fileName = path.basename(localFilePath)) {
    const fs = require('fs');
    const buffer = await fs.promises.readFile(localFilePath);
    return this.uploadBinary(targetFolder, fileName, buffer, getMimeType(fileName));
  }
}

function splitBufferInParts(fileBuffer, partCount, maxPartSizeHint) {
  if (partCount <= 1) {
    return [fileBuffer];
  }

  const chunks = [];
  const safeMaxPartSize = Number.isFinite(maxPartSizeHint) && maxPartSizeHint > 0
    ? Math.floor(maxPartSizeHint)
    : Math.ceil(fileBuffer.length / partCount);

  let offset = 0;
  while (offset < fileBuffer.length) {
    const nextOffset = Math.min(offset + safeMaxPartSize, fileBuffer.length);
    chunks.push(fileBuffer.subarray(offset, nextOffset));
    offset = nextOffset;
  }

  if (chunks.length !== partCount) {
    const resized = [];
    const targetPartSize = Math.ceil(fileBuffer.length / partCount);
    for (let i = 0; i < partCount; i += 1) {
      const start = i * targetPartSize;
      const end = Math.min(start + targetPartSize, fileBuffer.length);
      resized.push(fileBuffer.subarray(start, end));
    }
    return resized.filter((chunk) => chunk.length > 0);
  }

  return chunks;
}

// Retry "silencioso" em volta de uma operacao inteira (ex.: upload completo)
async function retryWithBackoff(fn, { attempts = 5, delayMs = 5000, runtime = NOOP_RUNTIME, label = 'operacao' } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt < attempts && !runtime.stopping && error.retryable !== false) {
        runtime.log.debug(`${label}: tentativa ${attempt}/${attempts} falhou (${error.message}). Nova tentativa em ${delayMs}ms.`);
        await sleep(delayMs);
      } else {
        break;
      }
    }
  }
  throw lastError;
}

module.exports = {
  AemClient,
  splitBufferInParts,
  retryWithBackoff,
  parseRetryAfterMilliseconds,
  RETRYABLE_STATUSES
};
