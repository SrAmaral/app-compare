'use strict';

const { createCsvAppender } = require('../core/csv');
const { normalizeDamPath, FOLDER_TYPES } = require('../core/dam');
const { formatDuration } = require('../core/util');

module.exports = {
  id: 'list-assets',
  name: 'Inventariar assets',
  category: 'Assets DAM',
  legacy: 'list-dev-assets.js',
  description: 'Varre uma pasta do DAM e gera um CSV com todos os assets (coluna source_path), gravado incrementalmente. O CSV pode alimentar a cópia entre ambientes sem repetir a leitura.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente', required: true, preferName: 'DEV' },
    { key: 'sourceRoot', type: 'damPath', label: 'Pasta raiz (DAM)', required: true, placeholder: '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos' },
    { key: 'listConcurrency', type: 'number', label: 'Leituras em paralelo', default: 40, min: 1 },
    { key: 'depth', type: 'number', label: 'Profundidade por request (.N.json)', default: 2, min: 1, advanced: true },
    { key: 'timeoutSeconds', type: 'number', label: 'Timeout por request (s)', default: 120, min: 1, advanced: true }
  ],

  title(params, envNames) {
    return `${envNames.env || '?'}: ${params.sourceRoot}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const sourceRoot = normalizeDamPath(params.sourceRoot);
    const { listConcurrency, depth } = params;
    const timeoutMs = params.timeoutSeconds * 1000;
    const client = ctx.client('env', { maxAttempts: 5, timeoutMs, minDelayMs: 3000 });
    const outputCsv = ctx.reportPath('inventory.csv');
    const csv = createCsvAppender(outputCsv, ['source_path']);

    ctx.plan([{ key: 'scan', label: 'Varredura' }]);
    ctx.log.section('Inventário de assets');
    ctx.log.kv('Ambiente', `${client.name} (${client.url})`);
    ctx.log.kv('Pasta raiz', sourceRoot);
    ctx.log.kv('Leitura concorrência', listConcurrency);
    ctx.log.kv('Profundidade por request', depth);
    ctx.log.kv('Timeout por request', `${params.timeoutSeconds}s`);
    ctx.log.kv('CSV (gravação incremental)', outputCsv);
    ctx.phase('scan');

    const visited = new Set([sourceRoot]);
    const folders = new Set([sourceRoot]);
    const failures = [];
    // Pilha (LIFO): desce ate as folhas primeiro, assets saem no CSV desde o inicio
    const stack = [sourceRoot];
    let assetCount = 0;
    let processedFolders = 0;
    let active = 0;

    ctx.onStop(() => { stack.length = 0; });

    const heartbeat = setInterval(() => {
      ctx.log.info(`Leitura | pastas lidas=${processedFolders} | assets=${assetCount} | ativas=${active} | pilha=${stack.length} | falhas=${failures.length} | tempo=${formatDuration(Date.now() - startedAt)}`);
    }, 10000);

    function collect(node, nodePath, level, found, effectiveDepth) {
      for (const [name, value] of Object.entries(node)) {
        if (name.startsWith('jcr:') || name.startsWith('cq:') || typeof value !== 'object' || value === null) continue;
        const primaryType = value['jcr:primaryType'];
        const childPath = `${nodePath}/${name}`;

        if (primaryType === 'dam:Asset') {
          assetCount += 1;
          found.assets += 1;
          csv.append([childPath]);
          continue;
        }
        if (!FOLDER_TYPES.has(primaryType)) continue;

        folders.add(childPath);
        found.folders += 1;
        if (level < effectiveDepth) {
          collect(value, childPath, level + 1, found, effectiveDepth);
        } else if (!visited.has(childPath)) {
          visited.add(childPath);
          found.queued.push(childPath);
        }
      }
    }

    // Sling responde 300 quando a serializacao na profundidade pedida passa do
    // limite (pastas muito largas): reduz a profundidade ate caber.
    async function readPayload(folderPath) {
      for (let currentDepth = depth; currentDepth >= 1; currentDepth -= 1) {
        const result = await client.listFolder(folderPath, currentDepth);
        if (result.status === 404) throw new Error(`Pasta não encontrada: ${folderPath}`);
        if (result.status === 300) {
          if (currentDepth === 1) throw new Error(`Pasta grande demais para listar mesmo com profundidade 1: ${folderPath}`);
          ctx.log.warn(`Resposta grande demais em ${folderPath} na profundidade ${currentDepth}. Tentando ${currentDepth - 1}.`);
          continue;
        }
        if (!result.payload) throw new Error(`Falha ao listar ${folderPath}: ${result.status} ${result.statusText}`);
        return { payload: result.payload, effectiveDepth: currentDepth };
      }
      throw new Error(`Não foi possivel listar ${folderPath}.`);
    }

    async function readFolder(folderPath) {
      const { payload, effectiveDepth } = await readPayload(folderPath);
      const found = { assets: 0, folders: 0, queued: [] };
      collect(payload, folderPath, 1, found, effectiveDepth);
      processedFolders += 1;
      ctx.log.debug(`[${processedFolders}] ${folderPath} | subpastas=${found.folders} | assets aqui=${found.assets}`);
      for (let index = found.queued.length - 1; index >= 0; index -= 1) stack.push(found.queued[index]);
      ctx.progress({ done: processedFolders, counters: { pastas: folders.size, assets: assetCount, pilha: stack.length, falhas: failures.length } });
    }

    try {
      await new Promise((resolve) => {
        function pump() {
          if (stack.length === 0 && active === 0) {
            resolve();
            return;
          }
          while (!ctx.stopping && active < listConcurrency && stack.length > 0) {
            const folderPath = stack.pop();
            active += 1;
            readFolder(folderPath)
              .catch((error) => {
                failures.push({ folderPath, reason: error.message });
                ctx.item({ status: 'failed', source: folderPath, detail: error.message });
                ctx.log.error(`Falha ao ler ${folderPath}: ${error.message}`);
              })
              .finally(() => {
                active -= 1;
                pump();
              });
          }
        }
        pump();
      });
    } finally {
      clearInterval(heartbeat);
      await csv.flush();
    }

    ctx.artifact({ label: `Inventário (${assetCount} assets)`, path: outputCsv, kind: 'inventory' });

    ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo');
    ctx.log.kv('Pastas encontradas', folders.size);
    ctx.log.kv('Assets encontrados', assetCount);
    ctx.log.kv('Pastas com falha', failures.length);
    ctx.log.kv('CSV gerado', outputCsv);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    ctx.summary({
      cards: [
        { label: 'Pastas', value: folders.size },
        { label: 'Assets', value: assetCount, tone: 'success' },
        { label: 'Pastas com falha', value: failures.length, tone: failures.length ? 'danger' : 'muted' }
      ]
    });

    return { outcome: failures.length ? 'warning' : 'success' };
  }
};
