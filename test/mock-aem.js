'use strict';

// Servidor AEM falso em memoria: suficiente para exercitar listagem Sling,
// criacao de pastas, Direct Binary Access, HEAD/GET de assets, exclusao e 401.

const http = require('http');
const crypto = require('crypto');

// processingPolls: quantas consultas de estado o asset responde "processing" antes de "processed"
// denyReplicate: responde 403 na Replication API (conta sem permissao de publicar)
// bigFolderThreshold: pasta com mais filhos que isso responde 300 em .2.json (como o Sling em pastas largas)
// apiAssetsStatus: forca um status de erro na Assets API (simula pasta que o AEM nao consegue listar)
// Content fragments: addFragment() + QueryBuilder (p.hits=full) + OpenAPI /adobe/sites/cf/fragments
// (POST cria, GET /{id} rele). Nome com "rejeitar" responde 400 na criacao.
// setModel(caminho, campos) responde GET /adobe/sites/cf/models/{id}; model sem setModel = 404.
// brokenFolders: pastas que respondem 400 na listagem .N.json
// assetQueryStatus: forca um status de erro na busca de assets diretos (path.flat) do QueryBuilder
// publishLagPolls: quantas consultas ao publish ainda veem o arquivo depois do Deactivate
function createMockAem({ token = 'good-token', latencyMs = 0, processingPolls = 1, denyReplicate = false, bigFolderThreshold = Infinity, apiAssetsStatus = null, wideFolders = [], brokenFolders = [], assetQueryStatus = null, publishLagPolls = 0 } = {}) {
  const nodes = new Map([['/content', { type: 'folder' }], ['/content/dam', { type: 'folder' }]]);
  const fragmentIds = new Map();
  const models = new Map();
  const blobs = new Map();
  const published = new Map();
  const stats = { requests: 0, unauthorized: 0, uploads: 0, deletes: 0, publishes: 0, statePolls: 0 };
  const state = { tokens: new Set([token]) };
  let server;
  let baseUrl;

  function ensureParents(nodePath) {
    const segments = nodePath.split('/').filter(Boolean);
    for (let i = 1; i < segments.length; i += 1) {
      const current = `/${segments.slice(0, i).join('/')}`;
      if (!nodes.has(current)) nodes.set(current, { type: 'folder' });
    }
  }

  function addAsset(assetPath, data, { processing = false, published: isPublished = false, sha1 = true, createdAt = null, createdBy = null } = {}) {
    ensureParents(assetPath);
    nodes.set(assetPath, { type: 'asset', data: Buffer.from(data), processing, sha1, createdAt, createdBy });
    if (isPublished) published.set(assetPath, { cmd: 'Activate', state: 'processed', at: Date.now() });
  }

  // jcr:content como o Sling devolve em .2.json: estado de processamento e replicacao
  function assetContent(assetPath) {
    const node = nodes.get(assetPath);
    const content = { 'jcr:primaryType': 'dam:AssetContent', 'dam:assetState': node.processing ? 'processing' : 'processed', 'jcr:lastModified': new Date(node.modifiedAt || 0).toString() };
    content.metadata = { 'jcr:primaryType': 'nt:unstructured', 'dam:size': node.data.length };
    if (node.sha1) content.metadata['dam:sha1'] = crypto.createHash('sha1').update(node.data).digest('hex');
    if (node.fragment) content.contentFragment = true;
    const info = published.get(assetPath);
    if (info) {
      content['cq:lastReplicationAction'] = info.cmd;
      content['cq:lastReplicated'] = new Date(info.at).toString();
    }
    return content;
  }

  // Pagina que referencia um caminho (so para a busca fulltext do QueryBuilder)
  function addPage(pagePath, text) {
    ensureParents(pagePath);
    nodes.set(pagePath, { type: 'page', text });
  }

  // O publish serve o caminho? Ativado sim; apos o Deactivate, ainda por
  // publishLagPolls consultas; caminho com "preso" nunca sai
  function servedByPublish(target) {
    const info = published.get(target);
    if (!info) return false;
    if (info.cmd === 'Deactivate' && !target.includes('preso')) {
      info.lag = (info.lag ?? publishLagPolls);
      if (info.lag <= 0) return false;
      info.lag -= 1;
    }
    return true;
  }

  // Consultas ByPath do GraphQL, com o nome gerado pelo titulo do model ("cao" vira "__o")
  function graphqlQueryNames() {
    const models = new Set(Array.from(nodes.values()).filter((node) => node.fragment).map((node) => node.fragment.model.split('/').pop()));
    const names = Array.from(models).map((model) => model.split('-').map((part, index) => (index ? part[0].toUpperCase() + part.slice(1) : part)).join('').replace(/cao/g, '__o'));
    return [...names, 'bemDtvmAssessoresPf'].map((name) => `${name}ByPath`);
  }

  function addFragment(fragmentPath, { model, title = '', master = {}, modifiedAt = Date.now(), modifiedBy = 'migracao' }) {
    ensureParents(fragmentPath);
    const fragmentId = `00000000-0000-4000-8000-${String(fragmentIds.size + 1).padStart(12, '0')}`;
    nodes.set(fragmentPath, { type: 'asset', data: Buffer.alloc(0), fragment: { id: fragmentId, model, title, master: { ...master }, modifiedAt, modifiedBy, version: 1 } });
    fragmentIds.set(fragmentId, fragmentPath);
    return fragmentId;
  }

  function fragmentHit(fragmentPath) {
    const { fragment } = nodes.get(fragmentPath);
    const replication = published.get(fragmentPath) ? { 'cq:lastReplicationAction': published.get(fragmentPath).cmd } : {};
    return { 'jcr:path': fragmentPath, 'jcr:primaryType': 'dam:Asset', 'jcr:uuid': fragment.id, 'jcr:content': { 'jcr:title': fragment.title, contentFragment: true, 'jcr:lastModified': new Date(fragment.modifiedAt).toString(), 'jcr:lastModifiedBy': fragment.modifiedBy, ...replication, data: { 'cq:model': fragment.model, master: { 'jcr:primaryType': 'nt:unstructured', ...fragment.master } } } };
  }

  function fragmentApi(fragmentPath) {
    const { fragment } = nodes.get(fragmentPath);
    return { id: fragment.id, path: fragmentPath, title: fragment.title, fields: Object.entries(fragment.master).map(([name, value]) => ({ name, multiple: Array.isArray(value), values: Array.isArray(value) ? value : [value] })) };
  }

  function addFolder(folderPath) {
    ensureParents(`${folderPath}/x`);
    nodes.set(folderPath, { type: 'folder' });
  }

  function children(folderPath) {
    const prefix = `${folderPath}/`;
    return Array.from(nodes.keys()).filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/')).sort();
  }

  function serialize(folderPath, depth) {
    const node = nodes.get(folderPath);
    const result = { 'jcr:primaryType': node.type === 'asset' ? 'dam:Asset' : 'sling:OrderedFolder' };
    if (node.type === 'folder' && depth > 0) {
      for (const child of children(folderPath)) {
        const name = child.slice(folderPath.length + 1);
        result[name] = depth > 1 ? serialize(child, depth - 1) : { 'jcr:primaryType': nodes.get(child).type === 'asset' ? 'dam:Asset' : 'sling:OrderedFolder' };
      }
    }
    if (node.type === 'asset') {
      result['jcr:content'] = assetContent(folderPath);
      if (node.createdAt) result['jcr:created'] = new Date(node.createdAt).toString();
      if (node.createdBy) result['jcr:createdBy'] = node.createdBy;
    }
    return result;
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });
  }

  function send(res, status, body, headers = {}) {
    const payload = body === undefined ? '' : (Buffer.isBuffer(body) ? body : (typeof body === 'string' ? body : JSON.stringify(body)));
    res.writeHead(status, { 'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json' : 'application/octet-stream', ...headers });
    res.end(payload);
  }

  async function handler(req, res) {
    stats.requests += 1;
    if (latencyMs) await new Promise((resolve) => setTimeout(resolve, latencyMs));
    const url = new URL(req.url, baseUrl);
    const pathname = decodeURIComponent(url.pathname);
    const body = await readBody(req);

    // Publish (sem auth, como o site): serve o que esta ativado, exista ou nao no
    // author. Caminho com "preso" nunca sai (fila de distribuicao travada)
    if (pathname.startsWith('/__publish/') && (req.method === 'HEAD' || req.method === 'GET')) {
      const target = pathname.slice('/__publish'.length);
      stats.publishChecks = (stats.publishChecks || 0) + 1;
      return send(res, servedByPublish(target) ? 200 : 404, '');
    }

    // GraphQL do publish (sem auth): schema e consultas {model}ByPath
    if (pathname.startsWith('/__publish/') && pathname.endsWith('/endpoint.json') && req.method === 'POST') {
      const { query = '' } = JSON.parse(body.toString() || '{}');
      stats.graphqlQueries = (stats.graphqlQueries || 0) + 1;
      if (query.includes('__schema')) return send(res, 200, { data: { __schema: { queryType: { fields: graphqlQueryNames().map((name) => ({ name })) } } } });
      const match = query.match(/(\w+)\(_path: ("(?:[^"\\]|\\.)*")\)/);
      if (!match) return send(res, 400, { errors: [{ message: 'query invalida' }] });
      const target = JSON.parse(match[2]);
      if (servedByPublish(target)) return send(res, 200, { data: { [match[1]]: { item: { _path: target } } } });
      return send(res, 200, { errors: [{ message: `Exception while fetching data (/${match[1]}) : Path: '${target}': no resource available` }], data: null });
    }

    // Blob storage (URIs assinadas, sem auth)
    if (pathname.startsWith('/blob/') && req.method === 'PUT') {
      blobs.set(pathname.slice(6), Buffer.concat([blobs.get(pathname.slice(6)) || Buffer.alloc(0), body]));
      return send(res, 201, '');
    }

    const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!state.tokens.has(bearer)) {
      stats.unauthorized += 1;
      return send(res, 401, { error: 'unauthorized' });
    }

    if (pathname === '/libs/granite/security/currentuser.json') return send(res, 200, { authorizableId: 'admin' });

    if (req.method === 'POST' && pathname === '/bin/replicate.json') {
      const params = new URLSearchParams(body.toString());
      if (denyReplicate) return send(res, 403, { error: 'forbidden' });
      const targets = params.getAll('path');
      stats.replicateCalls = (stats.replicateCalls || 0) + 1;
      stats.maxBatch = Math.max(stats.maxBatch || 0, targets.length);
      // qualquer caminho inexistente derruba o lote inteiro (como um erro real)
      if (targets.length === 0 || targets.some((target) => !nodes.has(target) || target.includes('rejeitar'))) return send(res, 400, { error: 'path invalido' });
      for (const target of targets) {
        const node = nodes.get(target);
        published.set(target, { cmd: params.get('cmd'), state: (node.polls || 0) >= processingPolls && !node.processing ? 'processed' : 'processing', at: Date.now() });
        stats.publishes += 1;
      }
      return send(res, 200, { status: 'ok' });
    }

    if (req.method === 'GET' && pathname === '/bin/querybuilder.json') {
      const root = url.searchParams.get('path') || '/';
      stats.queries = (stats.queries || 0) + 1;
      // subpastas diretas (path.flat + type=nt:folder), paginadas
      if (url.searchParams.get('type') === 'nt:folder') {
        const all = children(root).filter((child) => nodes.get(child).type === 'folder');
        const offset = Number(url.searchParams.get('p.offset') || 0);
        const page = all.slice(offset, offset + Number(url.searchParams.get('p.limit') || 10));
        return send(res, 200, { success: true, results: page.length, total: all.length, hits: page.map((child) => ({ 'jcr:path': child })) });
      }
      // assets diretos (path.flat + type=dam:Asset), paginados
      if (url.searchParams.get('type') === 'dam:Asset' && url.searchParams.get('path.flat') === 'true') {
        if (assetQueryStatus) return send(res, assetQueryStatus, { error: 'consulta recusada' });
        const all = children(root).filter((child) => nodes.get(child).type === 'asset');
        const offset = Number(url.searchParams.get('p.offset') || 0);
        const page = all.slice(offset, offset + Number(url.searchParams.get('p.limit') || 10));
        return send(res, 200, { success: true, results: page.length, total: all.length, hits: page.map((child) => ({ 'jcr:path': child })) });
      }
      // fulltext: nos que citam o caminho (master de CF ou texto de pagina)
      const fulltext = url.searchParams.get('fulltext');
      if (fulltext) {
        stats.fulltextQueries = (stats.fulltextQueries || 0) + 1;
        const phrase = fulltext.replace(/^"|"$/g, '');
        // como o Oak, casa por palavras: o proprio caminho de um irmao com prefixo igual tambem casa
        const hits = Array.from(nodes.entries())
          .filter(([key, node]) => key.startsWith(`${root}/`) && (key.startsWith(phrase) || JSON.stringify(node.fragment?.master || {}).includes(phrase) || String(node.text || '').includes(phrase)))
          .map(([key]) => ({ 'jcr:path': key }));
        return send(res, 200, { success: true, results: hits.length, total: hits.length, hits });
      }
      const wantsFragments = url.searchParams.get('property') === 'jcr:content/contentFragment';
      const hits = Array.from(nodes.entries())
        .filter(([key, node]) => key.startsWith(`${root}/`) && node.type === 'asset' && (!wantsFragments || node.fragment))
        .map(([key]) => fragmentHit(key));
      return send(res, 200, { success: true, results: hits.length, total: hits.length, hits });
    }

    if (req.method === 'POST' && pathname === '/adobe/sites/cf/fragments') {
      const payload = JSON.parse(body.toString() || '{}');
      const folder = `/content/dam${payload.parentPath}`;
      if (!payload.title || !payload.modelId || !payload.parentPath) return send(res, 400, { title: 'Bad Request', detail: 'title, modelId e parentPath obrigatorios' });
      if (nodes.get(folder)?.type !== 'folder') return send(res, 400, { title: 'Bad Request', detail: `parentPath inexistente: ${payload.parentPath}` });
      if (String(payload.name).includes('rejeitar')) return send(res, 400, { title: 'Bad Request', detail: 'campo invalido' });
      const fragmentPath = `${folder}/${payload.name}`;
      if (nodes.has(fragmentPath)) return send(res, 409, { title: 'Conflict', detail: 'ja existe' });
      const model = Buffer.from(payload.modelId.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      const master = {};
      for (const field of payload.fields || []) {
        if (!field.type) return send(res, 400, { title: 'Bad Request', detail: `campo ${field.name} sem type` });
        master[field.name] = field.multiple ? field.values : field.values[0];
      }
      addFragment(fragmentPath, { model, title: payload.title, master });
      stats.cfCreates = (stats.cfCreates || 0) + 1;
      stats.lastCfPayload = payload;
      return send(res, 201, fragmentApi(fragmentPath));
    }

    // CF pelo Sling: GET jcr:content.2.json e POST no jcr:content (./data/master/<campo>, @TypeHint, @Delete, jcr:title)
    const contentMatch = pathname.match(/^(.*)\/jcr:content(\.2\.json)?$/);
    if (contentMatch && nodes.get(contentMatch[1])?.fragment) {
      const fragment = nodes.get(contentMatch[1]).fragment;
      if (req.method === 'GET' && contentMatch[2]) {
        // staleReads: quantas leituras depois da gravacao ainda veem o valor antigo (outro servidor do author)
        const seen = fragment.staleLeft > 0 ? fragment.staleSnapshot : fragment;
        if (fragment.staleLeft > 0) fragment.staleLeft -= 1;
        return send(res, 200, { 'jcr:primaryType': 'dam:AssetContent', 'jcr:title': seen.title, contentFragment: true, 'jcr:lastModified': new Date(seen.modifiedAt).toString(), 'jcr:lastModifiedBy': seen.modifiedBy, data: { 'cq:model': fragment.model, master: { 'jcr:primaryType': 'nt:unstructured', ...seen.master } } });
      }
      if (req.method === 'POST' && !contentMatch[2]) {
        if (fragment.denyWrite) return send(res, 403, '<html><head><title>403 Forbidden</title></head><body><div id="Message">AccessDeniedException</div></body></html>');
        const form = new URLSearchParams(body.toString());
        if ([...form.keys()].some((key) => key.endsWith('@ContentType'))) return send(res, 409, '<html><head><title>409</title></head><body><div id="Message">repository state conflicting with request</div></body></html>');
        if (fragment.staleReads) {
          fragment.staleSnapshot = { title: fragment.title, modifiedAt: fragment.modifiedAt, modifiedBy: fragment.modifiedBy, master: { ...fragment.master } };
          fragment.staleLeft = fragment.staleReads;
        }
        const hints = {};
        const values = {};
        for (const [key, value] of form) {
          if (key.endsWith('@TypeHint')) hints[key.slice(0, -9)] = value;
          else if (key.endsWith('@Delete')) values[key.slice(0, -7)] = null;
          else (values[key] ||= []).push(value);
        }
        for (const [key, list] of Object.entries(values)) {
          if (key === './jcr:title') fragment.title = list[0];
          else if (key === './jcr:lastModified' || key === './jcr:lastModifiedBy') continue;
          else if (key.startsWith('./data/master/')) {
            const name = key.slice('./data/master/'.length);
            if (list === null) { delete fragment.master[name]; continue; }
            const hint = hints[key] || 'String';
            const cast = (value) => (hint.startsWith('Boolean') ? value === 'true' : hint.startsWith('Double') || hint.startsWith('Long') ? Number(value) : hint.startsWith('Date') ? new Date(value).toString() : value);
            fragment.master[name] = hint.endsWith('[]') ? list.map(cast) : cast(list[0]);
          } else return send(res, 500, `<html><div id="Message">parametro inesperado ${key}</div></html>`);
        }
        fragment.version += 1;
        fragment.modifiedAt = Date.now();
        fragment.modifiedBy = 'tecnico';
        stats.cfSlingWrites = (stats.cfSlingWrites || 0) + 1;
        return send(res, 200, '<html><title>Content modified</title></html>');
      }
    }

    const modelMatch = pathname.match(/^\/adobe\/sites\/cf\/models\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'GET' && modelMatch) {
      const modelPath = Buffer.from(modelMatch[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      stats.modelReads = (stats.modelReads || 0) + 1;
      return models.has(modelPath) ? send(res, 200, { id: modelMatch[1], path: modelPath, title: modelPath.split('/').pop(), fields: models.get(modelPath) }) : send(res, 404, { title: 'Not Found' });
    }

    const fragmentMatch = pathname.match(/^\/adobe\/sites\/cf\/fragments\/([0-9a-f-]+)$/);
    if (req.method === 'GET' && fragmentMatch) {
      const fragmentPath = fragmentIds.get(fragmentMatch[1]);
      return fragmentPath && nodes.has(fragmentPath) ? send(res, 200, fragmentApi(fragmentPath), { ETag: `"v${nodes.get(fragmentPath).fragment.version}"` }) : send(res, 404, { title: 'Not Found' });
    }

    // JSON Patch com If-Match: /title, /fields/{i}/values e add em /fields/-
    if (req.method === 'PATCH' && fragmentMatch) {
      const fragmentPath = fragmentIds.get(fragmentMatch[1]);
      if (!fragmentPath || !nodes.has(fragmentPath)) return send(res, 404, { title: 'Not Found' });
      const { fragment } = nodes.get(fragmentPath);
      if (req.headers['if-match'] !== `"v${fragment.version}"`) return send(res, 412, { title: 'Precondition Failed' });
      if (!String(req.headers['content-type']).startsWith('application/json-patch+json')) return send(res, 415, { title: 'Unsupported Media Type' });
      const fields = fragmentApi(fragmentPath).fields;
      for (const operation of JSON.parse(body.toString() || '[]')) {
        let match;
        if (operation.path === '/title') fragment.title = operation.value;
        else if (operation.op === 'add' && operation.path === '/fields/-') fragment.master[operation.value.name] = operation.value.multiple ? operation.value.values : operation.value.values[0];
        else if ((match = operation.path.match(/^\/fields\/(\d+)\/values$/)) && fields[match[1]]) fragment.master[fields[match[1]].name] = fields[match[1]].multiple ? operation.value : operation.value[0];
        else return send(res, 422, { title: 'Unprocessable', detail: `operação inválida ${operation.path}` });
      }
      fragment.version += 1;
      fragment.modifiedAt = Date.now();
      stats.cfPatches = (stats.cfPatches || 0) + 1;
      return send(res, 200, fragmentApi(fragmentPath), { ETag: `"v${fragment.version}"` });
    }

    let stateMatch = pathname.match(/^(.*)\/_jcr_content\.json$/);
    if (req.method === 'GET' && stateMatch) {
      const node = nodes.get(stateMatch[1]);
      if (!node || node.type !== 'asset') return send(res, 404, { error: 'not found' });
      stats.statePolls += 1;
      node.polls = (node.polls || 0) + 1;
      return send(res, 200, { ...assetContent(stateMatch[1]), 'dam:assetState': node.polls > processingPolls && !node.processing ? 'processed' : 'processing' });
    }

    // Assets HTTP API: listagem paginada de pasta
    if (req.method === 'GET' && pathname.startsWith('/api/assets/') && pathname.endsWith('.json')) {
      const folderPath = `/content/dam${pathname.slice('/api/assets'.length, -'.json'.length)}`;
      const node = nodes.get(folderPath);
      if (!node || node.type !== 'folder') return send(res, 404, { error: 'not found' });
      stats.apiPages = (stats.apiPages || 0) + 1;
      if (apiAssetsStatus) return send(res, apiAssetsStatus, { error: 'unavailable' });
      const all = children(folderPath);
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Math.min(Number(url.searchParams.get('limit') || 20), 1000);
      const page = all.slice(offset, offset + limit);
      return send(res, 200, {
        class: ['assets/folder'],
        properties: { name: folderPath.split('/').pop(), 'srn:paging': { total: all.length, offset, limit } },
        entities: page.map((child) => ({
          class: [nodes.get(child).type === 'asset' ? 'assets/asset' : 'assets/folder'],
          properties: { name: child.slice(folderPath.length + 1) }
        }))
      });
    }

    let match = pathname.match(/^(.*)\.infinity\.json$/);
    if (req.method === 'GET' && match && nodes.has(match[1])) {
      const node = nodes.get(match[1]);
      if (node.fragment) return send(res, 200, fragmentHit(match[1]));
      if (node.type === 'page') return send(res, 200, { 'jcr:primaryType': 'cq:Page', 'jcr:content': { text: node.text } });
      return send(res, 200, serialize(match[1], 0));
    }

    match = pathname.match(/^(.*)\.(\d+)\.json$/);
    if (req.method === 'GET' && match) {
      const [, folderPath, depth] = match;
      if (!nodes.has(folderPath)) return send(res, 404, { error: 'not found' });
      if (Number(depth) >= 2 && children(folderPath).length > bigFolderThreshold) return send(res, 300, ['too big']);
      if (brokenFolders.includes(folderPath)) return send(res, 400, { error: 'pasta com erro' });
      if (wideFolders.includes(folderPath)) return send(res, 300, ['too big']);
      return send(res, 200, serialize(folderPath, Number(depth)));
    }

    match = pathname.match(/^(.*)\.initiateUpload\.json$/);
    if (req.method === 'POST' && match) {
      const params = new URLSearchParams(body.toString());
      const uploadToken = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return send(res, 201, {
        completeURI: `${match[1]}.completeUpload.json`,
        folderPath: match[1],
        files: [{ fileName: params.get('fileName'), mimeType: params.get('mimeType'), uploadToken, uploadURIs: [`${baseUrl}/blob/${uploadToken}`], minPartSize: 1, maxPartSize: 100000000 }]
      });
    }

    match = pathname.match(/^(.*)\.completeUpload\.json$/);
    if (req.method === 'POST' && match) {
      const params = new URLSearchParams(body.toString());
      const data = blobs.get(params.get('uploadToken'));
      if (!data) return send(res, 400, { error: 'no blob' });
      addAsset(`${match[1]}/${params.get('fileName')}`, data);
      stats.uploads += 1;
      return send(res, 200, { ok: true });
    }

    match = pathname.match(/^(.*)\/_jcr_content\/renditions\/original$/);
    if (req.method === 'GET' && match) {
      const node = nodes.get(match[1]);
      if (!node || node.type !== 'asset') return send(res, 404, '');
      if (match[1].includes('broken')) return send(res, 400, 'bad asset');
      return send(res, 200, node.data);
    }

    match = pathname.match(/^(.*)\.json$/);
    if (req.method === 'GET' && match) {
      return nodes.has(match[1]) ? send(res, 200, serialize(match[1], 0)) : send(res, 404, { error: 'not found' });
    }

    if (req.method === 'HEAD') {
      return send(res, nodes.has(pathname) ? 200 : 404, '');
    }

    if (req.method === 'POST') {
      const params = new URLSearchParams(body.toString());
      if (params.get(':operation') === 'delete') {
        if (!nodes.has(pathname)) return send(res, 404, '');
        for (const key of Array.from(nodes.keys())) {
          if (key === pathname || key.startsWith(`${pathname}/`)) nodes.delete(key);
        }
        stats.deletes += 1;
        return send(res, 200, '');
      }
      if (params.get('jcr:primaryType')) {
        const existed = nodes.has(pathname);
        addFolder(pathname);
        return send(res, existed ? 200 : 201, '');
      }
    }

    if (req.method === 'GET' && nodes.get(pathname)?.type === 'asset') {
      return send(res, 200, nodes.get(pathname).data);
    }

    return send(res, 404, { error: `unhandled ${req.method} ${pathname}` });
  }

  return {
    nodes,
    stats,
    published,
    addAsset,
    addFolder,
    addFragment,
    addPage,
    fragment(fragmentPath) { return nodes.get(fragmentPath)?.fragment || null; },
    // fields: [{ name, type, label }] ou nomes
    setModel(modelPath, fields) { models.set(modelPath, fields.map((field) => (typeof field === 'string' ? { name: field, type: 'text', label: field } : field))); },
    setToken(value) { state.tokens = new Set([value]); },
    addToken(value) { state.tokens.add(value); },
    revokeTokens(keep = []) { state.tokens = new Set(keep); },
    get url() { return baseUrl; },
    get publishUrl() { return `${baseUrl}/__publish`; },
    listAssets(prefix = '/content') {
      return Array.from(nodes.entries()).filter(([key, node]) => node.type === 'asset' && key.startsWith(prefix)).map(([key]) => key).sort();
    },
    start(port = 0) {
      return new Promise((resolve) => {
        server = http.createServer((req, res) => {
          handler(req, res).catch((error) => send(res, 500, { error: error.message }));
        });
        server.listen(port, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${server.address().port}`;
          resolve(baseUrl);
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

module.exports = { createMockAem };

// Execucao direta: sobe DEV (4601) e PROD (4602) com dados de exemplo para testar o app manualmente
if (require.main === module) {
  (async () => {
    const dev = createMockAem({ latencyMs: Number(process.env.MOCK_LATENCY || 40) });
    const prod = createMockAem({ latencyMs: Number(process.env.MOCK_LATENCY || 40) });
    const root = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
    for (let fund = 1; fund <= 30; fund += 1) {
      for (let category = 1; category <= 4; category += 1) {
        for (let doc = 1; doc <= 5; doc += 1) {
          dev.addAsset(`${root}/${fund}/${category}/Regulamento_${fund}_${category}_${doc}.pdf`, `%PDF fake ${fund}-${category}-${doc}`);
        }
      }
    }
    dev.addAsset(`${root}/99/1/broken-file.pdf`, 'x');
    await dev.start(4601);
    await prod.start(4602);

    // IMS falso: tokens emitidos a partir da credencial de servico valem nos dois AEMs
    const { createMockIms } = require('./mock-ims');
    const ims = createMockIms({
      onToken: (token) => { dev.addToken(token); prod.addToken(token); },
      onRevoke: () => { dev.revokeTokens(['good-token']); prod.revokeTokens(['good-token']); }
    });
    await ims.start(4603);
    const credentialsPath = require('path').join(require('os').tmpdir(), 'mock-service-credentials.json');
    require('fs').writeFileSync(credentialsPath, JSON.stringify(ims.credentials, null, 2));

    console.log(`Mock DEV  em ${dev.url} (token: good-token), ${dev.listAssets().length} assets`);
    console.log(`Mock PROD em ${prod.url} (token: good-token)`);
    console.log(`Mock IMS  em ${ims.url}, credencial de servico em ${credentialsPath}`);
    console.log(`Para simular token expirado: curl -X POST ${ims.url}/__revoke`);
  })();
}
