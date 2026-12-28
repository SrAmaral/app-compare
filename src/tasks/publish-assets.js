'use strict';

const path = require('path');
const { createConcurrencyLimiter, LIMITER_STOPPED } = require('../core/limiter');
const { readCsvObjects, getFirstNonEmptyValue, writeCsvFile } = require('../core/csv');
const { normalizeDamPath, normalizeSlashes, FOLDER_TYPES } = require('../core/dam');
const { formatDuration, sleep } = require('../core/util');
const { _internals: { extractRecords } } = require('./compare-assets');


function parseDate(value) {
  if (!value) return null;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Situacao de publicacao a partir do jcr:content do asset:
 *   published   - ultima replicacao foi Activate
 *   modified    - publicado, mas alterado depois (so com checkModified)
 *   processing  - nunca publicado e o AEM ainda esta processando
 *   unpublished - nunca publicado (ou despublicado)
 *   unknown     - sem jcr:content na listagem
 */
function publicationStatus(content, { checkModified = false } = {}) {
  if (!content || typeof content !== 'object') return 'unknown';
  const action = content['cq:lastReplicationAction'] || content['cq:lastReplicationAction_publish'];
  if (action === 'Activate') {
    if (checkModified) {
      const lastReplicated = parseDate(content['cq:lastReplicated'] || content['cq:lastReplicated_publish']);
      const lastModified = parseDate(content['jcr:lastModified']);
      if (lastReplicated && lastModified && lastModified > lastReplicated + 1000) return 'modified';
    }
    return 'published';
  }
  const state = content['dam:assetState'];
  if (state === 'processing' || state === 'unprocessed') return 'processing';
  return 'unpublished';
}

// Separa filhos de um payload .N.json: assets (com jcr:content, se veio) e pastas
function readChildren(payload, folderPath) {
  const assets = [];
  const folders = [];
  for (const [name, value] of Object.entries(payload || {})) {
    if (name.startsWith('jcr:') || name.startsWith('cq:') || name.startsWith('rep:') || !value || typeof value !== 'object') continue;
    const childPath = `${folderPath}/${name}`;
    const type = value['jcr:primaryType'];
    if (type === 'dam:Asset') {
      assets.push({ path: childPath, content: value['jcr:content'] || null });
    } else if (FOLDER_TYPES.has(type)) {
      folders.push(childPath);
    }
  }
  return { assets, folders };
}

function readPathsCsv(csvPath) {
  const { rows } = readCsvObjects(csvPath);
  return Array.from(new Set(rows
    .map((row) => normalizeSlashes(getFirstNonEmptyValue(row, ['aem_path', 'target_path', 'path', 'source_path'])))
    .filter((value) => value.startsWith('/content/'))));
}

module.exports = {
  id: 'publish-assets',
  name: 'Publicar assets não publicados',
  category: 'Assets DAM',
  description: 'Descobre quais assets ainda não estão publicados (lendo o status de cada pasta de uma vez) e publica em lotes via Replication API. Fonte: pastas do DAM ou um CSV com aem_path (ex.: faltantes enviados ou "Não publicados" de outra execução).',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true, preferName: 'PROD' },
    {
      key: 'source',
      type: 'select',
      label: 'Onde procurar',
      default: 'csv',
      options: [
        { value: 'csv', label: 'Caminhos de um CSV (coluna aem_path)' },
        { value: 'spreadsheets', label: 'Pastas das planilhas de documentos (SBFDO / NewFund175)' },
        { value: 'folders', label: 'Varrer pastas do DAM (só para pastas pequenas)' }
      ]
    },
    { key: 'csv', type: 'file', showIf: { source: 'csv' }, label: 'CSV com os caminhos', help: 'Colunas aceitas: aem_path, target_path, path ou source_path.', filters: [{ name: 'CSV', extensions: ['csv'] }], artifactKinds: ['missing', 'unpublished', 'upload-failures'] },
    { key: 'files', type: 'files', showIf: { source: 'spreadsheets' }, label: 'Planilhas de documentos', help: 'Verifica todos os assets das pastas {fundo}/{categoria} que elas indicam, sem listar a pasta raiz.', filters: [{ name: 'Planilhas', extensions: ['csv', 'xlsx'] }] },
    { key: 'roots', type: 'list', showIf: { source: 'folders' }, label: 'Pastas para varrer', help: 'Uma por linha; subpastas incluídas. Pastas com dezenas de milhares de filhos (ex.: funds) não podem ser listadas pelo AEM: use planilhas ou CSV.' },
    { key: 'batchSize', type: 'number', label: 'Arquivos por lote de publicação', default: 50, min: 1, help: 'Quantos caminhos vão em cada chamada da Replication API.' },
    { key: 'parallelBatches', type: 'number', label: 'Lotes em paralelo', default: 2, min: 1 },
    { key: 'dryRun', type: 'boolean', label: 'Simulação: só listar o que não está publicado', default: false },
    { key: 'publishProcessing', type: 'boolean', label: 'Publicar também assets ainda em processamento', default: false, advanced: true, help: 'Desligado: ficam para a próxima rodada, para não publicar sem renditions.' },
    { key: 'checkModified', type: 'boolean', label: 'Republicar assets alterados depois da última publicação', default: false, advanced: true },
    { key: 'pauseMs', type: 'number', label: 'Pausa entre lotes (ms)', default: 0, min: 0, advanced: true },
    { key: 'listConcurrency', type: 'number', label: 'Leituras de pasta em paralelo', default: 10, min: 1, advanced: true },
    { key: 'listTimeoutSeconds', type: 'number', label: 'Timeout de leitura de pasta (s)', default: 180, min: 10, advanced: true }
  ],

  title(params, envNames) {
    const source = params.source === 'csv' ? path.basename(params.csv || '')
      : params.source === 'spreadsheets' ? (params.files || []).map((f) => path.basename(f)).join(', ')
        : (params.roots || []).join(', ');
    return `${params.dryRun ? '[simulação] ' : ''}${envNames.env || '?'}: ${source} (lotes de ${params.batchSize})`;
  },

  async buildRetry(params, failedItems, { reportPath }) {
    // Falhas de arquivo trazem o caminho em target; falhas de leitura de pasta
    // (modo varredura) trazem so a pasta em source
    const paths = Array.from(new Set(failedItems.map((item) => item.target).filter(Boolean)));
    const folders = Array.from(new Set(failedItems.filter((item) => !item.target && item.source).map((item) => item.source)));

    if (paths.length === 0) {
      const tooBig = failedItems.filter((item) => !item.target && /filhos demais|\(a partir de \d+\)/.test(item.detail || ''));
      if (tooBig.length > 0) {
        throw new Error(`A falha foi o AEM não conseguir listar ${tooBig.map((item) => item.source).join(', ')} (filhos demais). Reexecutar não resolve: rode de novo com "Onde procurar" = Pastas das planilhas de documentos ou CSV.`);
      }
      if (folders.length === 0) throw new Error('Nenhum caminho de arquivo ou pasta para reexecutar.');
      return { ...params, source: 'folders', roots: folders };
    }

    const csvPath = reportPath('publish-retry.csv');
    await writeCsvFile(csvPath, ['aem_path'], paths.map((p) => [p]));
    return { ...params, source: 'csv', csv: csvPath };
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const listClient = ctx.client('env', { maxAttempts: 4, timeoutMs: params.listTimeoutSeconds * 1000, minDelayMs: 3000 });
    const publishClient = ctx.client('env', { maxAttempts: 5, timeoutMs: 120000, minDelayMs: 5000 });
    const batchSize = params.batchSize;

    if (params.source === 'csv' && !params.csv) throw new Error('Escolha o CSV com os caminhos (ou mude "Onde procurar" para pastas).');
    if (params.source === 'folders' && !(params.roots || []).length) throw new Error('Informe ao menos uma pasta para varrer.');
    if (params.source === 'spreadsheets' && !(params.files || []).length) throw new Error('Escolha as planilhas de documentos.');

    ctx.plan([
      { key: 'scan', label: 'Verificação do status' },
      ...(params.dryRun ? [] : [{ key: 'publish', label: 'Publicação' }])
    ]);
    ctx.log.section(params.dryRun ? 'Publicação de assets (simulação)' : 'Publicação de assets');
    ctx.log.kv('AEM', `${listClient.name} (${listClient.url})`);
    ctx.log.kv('Fonte', params.source === 'csv' ? params.csv : params.source === 'spreadsheets' ? params.files.join(', ') : params.roots.join(', '));
    ctx.log.kv('Lote', `${batchSize} arquivo(s) por chamada, ${params.parallelBatches} em paralelo`);
    ctx.log.kv('Assets em processamento', params.publishProcessing ? 'publicar' : 'deixar para depois');
    ctx.log.kv('Republicar alterados', params.checkModified ? 'sim' : 'não');

    const counters = {
      pastas: 0, assets_verificados: 0, ja_publicados: 0, nao_publicados: 0,
      em_processamento: 0, nao_encontrados: 0, pastas_inexistentes: 0, pastas_com_erro: 0, publicados: 0, falha_publicacao: 0
    };
    const notPublished = [];
    const missingFolders = [];
    const tooBigFolders = [];
    const buffer = [];
    const batchTasks = [];
    const folderLimiter = createConcurrencyLimiter(params.listConcurrency);
    const batchLimiter = createConcurrencyLimiter(params.parallelBatches);
    let queued = 0;
    let settled = 0;
    let publishing = false;
    ctx.onStop(() => { folderLimiter.stop(); batchLimiter.stop(); });

    function report() {
      ctx.progress({ ...(publishing ? { done: settled } : { done: counters.pastas }), counters });
    }

    function markFailed(assetPath, reason) {
      counters.falha_publicacao += 1;
      notPublished.push([assetPath, reason]);
      ctx.item({ status: 'failed', stage: 'publicacao', target: assetPath, detail: reason });
    }

    async function publishBatch(batch) {
      try {
        await publishClient.replicate(batch, 'Activate');
        counters.publicados += batch.length;
        for (const assetPath of batch) ctx.item({ status: 'success', stage: 'publicacao', target: assetPath, detail: `publicado (lote de ${batch.length})` });
        ctx.log.debug(`[PUB] lote de ${batch.length} publicado (${batch[0]} ...)`);
      } catch (error) {
        if (batch.length === 1) {
          markFailed(batch[0], error.message);
          ctx.log.error(`[PUB] falha: ${batch[0]} | ${error.message}`);
        } else {
          // Um caminho ruim derruba o lote inteiro: publica um a um para isolar
          ctx.log.warn(`[PUB] lote de ${batch.length} falhou (${error.message}); publicando um a um.`);
          for (const assetPath of batch) {
            if (ctx.stopping) {
              markFailed(assetPath, 'não publicado: execução parada');
              continue;
            }
            try {
              await publishClient.replicate(assetPath, 'Activate');
              counters.publicados += 1;
              ctx.item({ status: 'success', stage: 'publicacao', target: assetPath, detail: 'publicado (individual)' });
            } catch (singleError) {
              markFailed(assetPath, singleError.message);
              ctx.log.error(`[PUB] falha: ${assetPath} | ${singleError.message}`);
            }
          }
        }
      }
      if (params.pauseMs > 0) await sleep(params.pauseMs);
    }

    function flush() {
      if (!buffer.length || params.dryRun) return;
      const batch = buffer.splice(0);
      batchTasks.push(batchLimiter.run(() => publishBatch(batch)).then((result) => {
        if (result === LIMITER_STOPPED) {
          for (const assetPath of batch) markFailed(assetPath, 'não publicado: execução parada');
        }
        settled += batch.length;
        report();
      }));
    }

    function consider(asset) {
      counters.assets_verificados += 1;
      const status = publicationStatus(asset.content, { checkModified: params.checkModified });
      if (status === 'published') {
        counters.ja_publicados += 1;
        return;
      }
      if (status === 'processing' && !params.publishProcessing) {
        counters.em_processamento += 1;
        notPublished.push([asset.path, 'em processamento no AEM']);
        ctx.item({ status: 'skipped', stage: 'verificacao', target: asset.path, detail: 'em processamento: fica para a próxima rodada' });
        return;
      }
      counters.nao_publicados += 1;
      const reason = status === 'modified' ? 'alterado depois da última publicação' : status === 'unknown' ? 'status desconhecido' : 'não publicado';
      if (params.dryRun) {
        notPublished.push([asset.path, reason]);
        ctx.item({ status: 'pending', stage: 'verificacao', target: asset.path, detail: reason });
        return;
      }
      queued += 1;
      buffer.push(asset.path);
      if (buffer.length >= batchSize) flush();
    }

    async function fetchContent(assetPath) {
      const response = await listClient.request(`${assetPath}/_jcr_content.json`, { accept: 'application/json' }, `status ${assetPath}`);
      if (!response.ok) {
        await response.arrayBuffer().catch(() => {});
        return null;
      }
      return response.json().catch(() => null);
    }

    /**
     * Le a pasta com .2.json (assets + jcr:content de cada um numa chamada).
     * Pasta larga demais (HTTP 300, ex.: "funds" com ~90 mil subpastas): lista
     * em paginas pela Assets API; cada pagina de subpastas e entregue na hora a
     * onSubfolders, entao a verificacao comeca sem esperar a listagem inteira.
     */
    async function readFolder(folderPath, { onSubfolders = null } = {}) {
      const result = await listClient.listFolder(folderPath, 2);
      if (result.status === 404) return null;

      if (result.status === 300) {
        ctx.log.info(`Pasta grande demais para .2.json, listando em páginas: ${folderPath}`);
        const assets = [];
        const folders = [];
        let lastLog = 0;
        // Pastas com dezenas de milhares de filhos (ex.: funds) o AEM nao consegue
        // listar: poucas tentativas curtas e erro explicando a alternativa
        const pages = listClient.listFolderPaged(folderPath, 1000, { maxAttempts: 2, timeoutMs: 90000 });
        let firstPage = true;
        for (;;) {
          let next;
          try {
            next = await pages.next();
          } catch (error) {
            if (!firstPage) throw error;
            tooBigFolders.push(folderPath);
            throw new Error(`a pasta tem filhos demais para o AEM listar (${error.message}). Use "Onde procurar" = Pastas das planilhas de documentos ou CSV.`);
          }
          firstPage = false;
          if (next.done || ctx.stopping) break;
          const page = next.value;
          for (const assetPath of page.assets) assets.push({ path: assetPath, content: await fetchContent(assetPath) });
          if (onSubfolders) onSubfolders(page.folders);
          else folders.push(...page.folders);
          if (Date.now() - lastLog > 5000 || (page.total !== null && page.read >= page.total)) {
            lastLog = Date.now();
            ctx.log.info(`Listando ${folderPath}: ${page.read}${page.total !== null ? ` de ${page.total}` : ''} itens`);
          }
        }
        return { assets, folders };
      }

      if (!result.payload) throw new Error(`HTTP ${result.status} ${result.statusText || ''}`.trim());
      return readChildren(result.payload, folderPath);
    }

    ctx.phase('scan');
    report();

    /**
     * Verifica uma lista conhecida de pastas, sem varrer a arvore.
     * byFolder: pasta -> Set de caminhos esperados, ou null = todos os assets da pasta.
     */
    async function checkFolders(byFolder) {
      ctx.log.kv('Pastas a ler', byFolder.size);
      ctx.phase('scan', { total: byFolder.size });
      let lastLog = 0;

      await Promise.all(Array.from(byFolder.entries()).map(([folder, paths]) => folderLimiter.run(async () => {
        try {
          const children = await readFolder(folder);
          if (!children && paths === null) {
            counters.pastas_inexistentes += 1;
            missingFolders.push([folder]);
            return;
          }
          if (paths === null) {
            children.assets.forEach(consider);
            return;
          }
          const found = new Map((children?.assets || []).map((asset) => [asset.path, asset]));
          for (const assetPath of paths) {
            const asset = found.get(assetPath);
            if (asset) {
              consider(asset);
            } else {
              counters.nao_encontrados += 1;
              ctx.item({ status: 'failed', stage: 'verificacao', target: assetPath, detail: 'asset não existe no AEM' });
            }
          }
        } catch (error) {
          for (const assetPath of paths || [folder]) {
            notPublished.push([assetPath, `falha ao ler a pasta: ${error.message}`]);
            ctx.item({ status: 'failed', stage: 'verificacao', target: assetPath, detail: `falha ao ler a pasta: ${error.message}` });
          }
          counters.pastas_com_erro += 1;
          ctx.log.error(`Falha ao ler ${folder}: ${error.message}`);
        } finally {
          counters.pastas += 1;
          report();
          if (Date.now() - lastLog > 10000) {
            lastLog = Date.now();
            ctx.log.info(`Verificação | pastas=${counters.pastas}/${byFolder.size} | assets=${counters.assets_verificados} | já publicados=${counters.ja_publicados} | não publicados=${counters.nao_publicados} | em processamento=${counters.em_processamento} | publicados agora=${counters.publicados}`);
          }
        }
      })));
    }

    if (params.source === 'csv') {
      const wanted = readPathsCsv(params.csv);
      const byFolder = new Map();
      for (const assetPath of wanted) {
        const folder = path.posix.dirname(assetPath);
        if (!byFolder.has(folder)) byFolder.set(folder, new Set());
        byFolder.get(folder).add(assetPath);
      }
      ctx.log.kv('Caminhos no CSV', wanted.length);
      if (wanted.length === 0) {
        ctx.log.error('O CSV não tem nenhum caminho do DAM. Colunas aceitas: aem_path, target_path, path ou source_path, com valores começando em /content/.');
        return { outcome: 'failed', error: `CSV sem caminhos: ${path.basename(params.csv)}. Colunas aceitas: aem_path, target_path, path ou source_path.` };
      }
      await checkFolders(byFolder);
    } else if (params.source === 'spreadsheets') {
      // Pastas esperadas pelas planilhas (mesma regra da comparacao), sem
      // listar a pasta raiz, que e grande demais para o AEM listar
      const byFolder = new Map();
      for (const file of params.files) {
        const records = extractRecords(file, ctx.dirs.downloads);
        let added = 0;
        for (const record of records) {
          if (!byFolder.has(record.folder)) {
            byFolder.set(record.folder, null);
            added += 1;
          }
        }
        ctx.log.info(`${path.basename(file)}: ${records.length} registro(s), ${added} pasta(s) novas`);
      }
      if (byFolder.size === 0) {
        return { outcome: 'failed', error: 'Nenhuma pasta encontrada nas planilhas: confira se são SBFDO_FUNDDOCUMENT / TB_NEWFUNDO175_DOCUMENTO com as colunas de caminho, fundo e categoria.' };
      }
      await checkFolders(byFolder);
    } else {
      const visited = new Set();
      let lastLog = 0;
      const pendingWalks = [];
      async function walk(folderPath) {
        if (visited.has(folderPath) || ctx.stopping) return;
        visited.add(folderPath);
        const subfolders = await folderLimiter.run(async () => {
          try {
            // Pasta paginada: subpastas comecam a ser verificadas pagina a pagina
            const children = await readFolder(folderPath, {
              onSubfolders: (folders) => folders.forEach((child) => pendingWalks.push(walk(child)))
            });
            if (!children) {
              ctx.log.warn(`Pasta não encontrada: ${folderPath}`);
              return [];
            }
            children.assets.forEach(consider);
            return children.folders;
          } catch (error) {
            counters.pastas_com_erro += 1;
            ctx.item({ status: 'failed', stage: 'verificacao', source: folderPath, detail: `falha ao ler a pasta: ${error.message}` });
            ctx.log.error(`Falha ao ler ${folderPath}: ${error.message}`);
            return [];
          } finally {
            counters.pastas += 1;
            report();
            if (Date.now() - lastLog > 5000) {
              lastLog = Date.now();
              ctx.log.info(`Verificação | pastas=${counters.pastas} | assets=${counters.assets_verificados} | já publicados=${counters.ja_publicados} | não publicados=${counters.nao_publicados} | em processamento=${counters.em_processamento} | publicados agora=${counters.publicados}`);
            }
          }
        });
        if (Array.isArray(subfolders)) await Promise.all(subfolders.map((child) => walk(child)));
      }
      for (const root of params.roots.map(normalizeDamPath)) {
        await walk(root);
      }
      // subpastas disparadas pelas paginas (podem gerar mais disparos ao rodar)
      while (pendingWalks.length) {
        await Promise.all(pendingWalks.splice(0));
      }
    }

    flush();
    ctx.log.info(`Verificação concluída | pastas=${counters.pastas} | assets=${counters.assets_verificados} | já publicados=${counters.ja_publicados} | não publicados=${counters.nao_publicados} | em processamento=${counters.em_processamento} | não encontrados=${counters.nao_encontrados}`);

    if (!params.dryRun) {
      ctx.log.section('Publicação');
      ctx.log.info(`Aguardando ${queued - settled} publicação(ões) na fila...`);
      publishing = true;
      ctx.phase('publish', { total: queued });
      report();
      await Promise.all(batchTasks);
    }

    if (missingFolders.length > 0) {
      const foldersPath = await writeCsvFile(ctx.reportPath('pastas-inexistentes.csv'), ['pasta'], missingFolders);
      ctx.artifact({ label: `Pastas das planilhas que não existem no AEM (${missingFolders.length})`, path: foldersPath, kind: 'report' });
      ctx.log.kv('Pastas inexistentes', `${missingFolders.length} (CSV: ${foldersPath})`);
    }

    if (notPublished.length > 0) {
      const csvPath = await writeCsvFile(ctx.reportPath('nao-publicados.csv'), ['aem_path', 'motivo'], notPublished);
      ctx.artifact({ label: `${params.dryRun ? 'Não publicados encontrados' : 'Continuam não publicados'} (${notPublished.length})`, path: csvPath, kind: 'unpublished' });
      ctx.log.kv('CSV', csvPath);
    }

    ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo');
    for (const [key, value] of Object.entries(counters)) ctx.log.kv(key.replace(/_/g, ' '), value);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    ctx.summary({
      cards: [
        { label: 'Assets verificados', value: counters.assets_verificados },
        { label: 'Já publicados', value: counters.ja_publicados, tone: 'muted' },
        params.dryRun
          ? { label: 'Não publicados', value: counters.nao_publicados, tone: counters.nao_publicados ? 'warning' : 'muted' }
          : { label: 'Publicados agora', value: counters.publicados, tone: 'success' },
        { label: 'Em processamento', value: counters.em_processamento, tone: counters.em_processamento ? 'warning' : 'muted' },
        { label: 'Falhas', value: counters.falha_publicacao, tone: counters.falha_publicacao ? 'danger' : 'muted' },
        { label: 'Não encontrados', value: counters.nao_encontrados, tone: counters.nao_encontrados ? 'warning' : 'muted' },
        { label: 'Pastas inexistentes', value: counters.pastas_inexistentes, tone: counters.pastas_inexistentes ? 'warning' : 'muted' },
        { label: 'Pastas com erro de leitura', value: counters.pastas_com_erro, tone: counters.pastas_com_erro ? 'danger' : 'muted' }
      ]
    });

    // Nenhuma pasta legivel: nao foi verificado nada, entao nao e "concluido"
    if (counters.pastas_com_erro > 0 && counters.assets_verificados === 0 && counters.nao_encontrados === 0) {
      if (tooBigFolders.length) {
        return { outcome: 'failed', error: `O AEM não consegue listar ${tooBigFolders.join(', ')} (filhos demais). Rode de novo com "Onde procurar" = Pastas das planilhas de documentos ou CSV.` };
      }
      return { outcome: 'failed', error: `Nenhuma pasta pôde ser lida (${counters.pastas_com_erro} com erro). Veja o log.` };
    }
    return { outcome: counters.falha_publicacao || counters.nao_encontrados || counters.em_processamento || counters.pastas_com_erro ? 'warning' : 'success' };
  },

  _internals: { publicationStatus, readChildren }
};
