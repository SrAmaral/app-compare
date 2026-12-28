'use strict';

const { createConcurrencyLimiter, LIMITER_STOPPED } = require('./limiter');
const { isIgnoredPath, FOLDER_TYPES } = require('./dam');

const QUERY_PAGE = 1000;

// Filhos diretos de um payload .N.json: assets (no completo, se veio) e pastas
function directChildren(payload, folderPath) {
  const assets = [];
  const folders = [];
  for (const [name, value] of Object.entries(payload || {})) {
    if (name.startsWith('jcr:') || name.startsWith('cq:') || name.startsWith('rep:') || !value || typeof value !== 'object') continue;
    const type = value['jcr:primaryType'];
    if (type === 'dam:Asset') assets.push({ path: `${folderPath}/${name}`, node: value });
    else if (FOLDER_TYPES.has(type)) folders.push(`${folderPath}/${name}`);
  }
  return { assets, folders };
}

/**
 * Varre arvores do DAM entregando os assets de cada pasta com o no completo
 * (asset -> jcr:content -> metadata). Cada pasta e lida com .3.json; pasta
 * larga demais (HTTP 300) cai para .1.json + detalhes asset a asset, depois
 * Assets API em paginas; numa raiz que nem assim lista, subpastas pelo
 * QueryBuilder e, em ultimo caso, fallbackFolders(raiz).
 *
 * onAssets(assets, folderPath) recebe todos os assets diretos de uma pasta de
 * uma vez. counters recebe pastas, pastas_inexistentes e pastas_com_erro.
 *
 * queryAnyFolder: usa o QueryBuilder em qualquer pasta que nao lista (nao so nas
 * raizes) e busca tambem os assets diretos dela. Se so as subpastas vierem, a
 * pasta entra em partialFolders.
 */
function createFolderScanner(ctx, client, { concurrency = 10, ignored = [], counters, onAssets, onFolderDone = () => {}, fallbackFolders = () => [], queryAnyFolder = false }) {
  const failedFolders = [];
  const incompleteRoots = [];
  const missingRoots = [];
  const partialFolders = [];
  const visited = new Set();
  const limiter = createConcurrencyLimiter(concurrency);
  ctx.onStop(() => limiter.stop());

  async function fetchAssetNode(assetPath) {
    const result = await client.listFolder(assetPath, 2);
    return result.payload || null;
  }

  // Filhos diretos pelo QueryBuilder, para pastas largas demais para listar (ex.: funds)
  async function queryChildren(folderPath, type, label) {
    const found = [];
    for (let offset = 0; ; offset += QUERY_PAGE) {
      const query = new URLSearchParams({
        path: folderPath,
        'path.flat': 'true',
        type,
        'p.offset': String(offset),
        'p.limit': String(QUERY_PAGE),
        'p.guessTotal': 'true',
        'p.hits': 'selective',
        'p.properties': 'jcr:path'
      });
      const response = await client.request(`/bin/querybuilder.json?${query}`, { accept: 'application/json' }, `${label.toLowerCase()} de ${folderPath} (a partir de ${offset})`);
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`QueryBuilder: HTTP ${response.status} ${detail.slice(0, 200)}`.trim());
      }
      const hits = (await response.json()).hits || [];
      found.push(...hits.map((hit) => hit['jcr:path']).filter(Boolean));
      ctx.log.info(`${label} de ${folderPath} pelo QueryBuilder: ${found.length}`);
      if (hits.length < QUERY_PAGE || ctx.stopping) return found;
    }
  }

  async function queryDirectAssets(folderPath) {
    try {
      const paths = await queryChildren(folderPath, 'dam:Asset', 'Assets diretos');
      const assets = [];
      for (const assetPath of paths) assets.push({ path: assetPath, node: await fetchAssetNode(assetPath) });
      return assets;
    } catch (error) {
      partialFolders.push([folderPath, error.message]);
      ctx.log.warn(`Assets diretos de ${folderPath} não foram listados (${error.message}). As subpastas serão lidas.`);
      return [];
    }
  }

  async function readFolder(folderPath, { isRoot = false } = {}) {
    for (const depth of [3, 1]) {
      const result = await client.listFolder(folderPath, depth);
      if (result.status === 404) return null;
      if (result.status === 300) continue;
      if (!result.payload) throw new Error(`HTTP ${result.status} ${result.statusText || ''}`.trim());
      const children = directChildren(result.payload, folderPath);
      if (depth < 3) {
        for (const asset of children.assets) asset.node = (await fetchAssetNode(asset.path)) || asset.node;
      }
      return children;
    }

    ctx.log.info(`Pasta grande demais para .1.json, listando em páginas: ${folderPath}`);
    const assets = [];
    const folders = [];
    try {
      for await (const page of client.listFolderPaged(folderPath, 1000, { maxAttempts: 2, timeoutMs: 90000 })) {
        if (ctx.stopping) break;
        for (const assetPath of page.assets) assets.push({ path: assetPath, node: await fetchAssetNode(assetPath) });
        folders.push(...page.folders);
      }
      return { assets, folders };
    } catch (error) {
      if (!(isRoot || queryAnyFolder) || assets.length || folders.length) throw error;
      ctx.log.warn(`Assets API não listou ${folderPath} (${error.message}). Buscando as subpastas pelo QueryBuilder.`);
    }

    try {
      const childFolders = await queryChildren(folderPath, 'nt:folder', 'Subpastas');
      return { assets: queryAnyFolder ? await queryDirectAssets(folderPath) : [], folders: childFolders };
    } catch (error) {
      if (!isRoot) throw error;
      const seeded = fallbackFolders(folderPath);
      incompleteRoots.push(folderPath);
      ctx.log.error(`Não foi possível descobrir as subpastas de ${folderPath} (${error.message}). Varrendo só as ${seeded.length} subpasta(s) conhecidas: o resto fica fora do relatório.`);
      return { assets: [], folders: seeded };
    }
  }

  async function walk(folderPath, isRoot = false) {
    if (visited.has(folderPath) || isIgnoredPath(folderPath, ignored)) return;
    visited.add(folderPath);
    const children = await limiter.run(async () => {
      try {
        const result = await readFolder(folderPath, { isRoot });
        if (!result) {
          counters.pastas_inexistentes += 1;
          if (isRoot) {
            missingRoots.push(folderPath);
            ctx.log.warn(`Pasta não existe no AEM: ${folderPath}`);
          }
          return [];
        }
        const assets = result.assets.filter((asset) => !isIgnoredPath(asset.path, ignored));
        if (assets.length) await onAssets(assets, folderPath);
        return result.folders;
      } catch (error) {
        counters.pastas_com_erro += 1;
        failedFolders.push([folderPath, error.message]);
        ctx.item({ status: 'failed', stage: 'leitura', source: folderPath, detail: error.message });
        ctx.log.error(`Falha ao ler ${folderPath}: ${error.message}`);
        return [];
      } finally {
        counters.pastas += 1;
        onFolderDone();
      }
    });
    if (children === LIMITER_STOPPED || !children.length) return;
    await Promise.all(children.map((child) => walk(child)));
  }

  return {
    async scan(roots) {
      await Promise.all(roots.map((root) => walk(root, true)));
      return { failedFolders, incompleteRoots, missingRoots, partialFolders };
    }
  };
}

module.exports = { createFolderScanner, directChildren };
