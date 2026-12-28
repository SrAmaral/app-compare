'use strict';

const { createConcurrencyLimiter } = require('../core/limiter');
const { normalizeDamPath, FOLDER_TYPES } = require('../core/dam');
const { writeCsvFile } = require('../core/csv');
const { formatDuration } = require('../core/util');

module.exports = {
  id: 'delete-folder',
  name: 'Excluir pasta recursivamente',
  category: 'Manutenção',
  danger: true,
  legacy: 'delete-aem-folder-recursive.js',
  description: 'Mapeia todas as subpastas de um caminho do DAM e exclui de baixo para cima (filhos antes dos pais), em paralelo por nível. Use o modo simulação primeiro para revisar a lista.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true },
    { key: 'folderPath', type: 'damPath', label: 'Pasta a excluir', required: true, placeholder: '/content/dam/projeto/pasta' },
    { key: 'dryRun', type: 'boolean', label: 'Simulação (apenas listar, não exclui nada)', default: true },
    { key: 'concurrency', type: 'number', label: 'Requisições em paralelo', default: 8, min: 1 }
  ],

  // A interface exige digitar o caminho para confirmar quando isto retorna true
  requiresConfirmation(params) {
    return !params.dryRun;
  },

  title(params, envNames) {
    return `${params.dryRun ? '[simulação] ' : ''}${envNames.env || '?'}: ${params.folderPath}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const folderPath = normalizeDamPath(params.folderPath);
    const client = ctx.client('env', { timeoutMs: 60000, minDelayMs: 3000 });
    const concurrency = params.concurrency;

    ctx.plan([
      { key: 'tree', label: 'Leitura da árvore' },
      { key: 'delete', label: params.dryRun ? 'Simulação' : 'Exclusão' }
    ]);
    ctx.log.section('Exclusão recursiva de pasta');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Pasta alvo', folderPath);
    ctx.log.kv('Modo', params.dryRun ? 'SIMULAÇÃO (nada será excluido)' : 'EXCLUSÃO REAL');
    ctx.log.kv('Concorrencia', concurrency);

    const exists = await client.listFolder(folderPath, 1);
    if (exists.status === 404) {
      ctx.log.warn(`Pasta não encontrada: ${folderPath}`);
      return { outcome: 'warning', error: 'Pasta não encontrada' };
    }
    if (!exists.payload) {
      throw new Error(`Falha ao verificar pasta ${folderPath}: ${exists.status} ${exists.statusText}`);
    }

    // Leitura em largura (nivel a nivel)
    ctx.phase('tree');
    const limit = createConcurrencyLimiter(concurrency);
    ctx.onStop(() => limit.stop());
    const all = [];
    let level = [{ path: folderPath, depth: 0 }];
    while (level.length > 0 && !ctx.stopping) {
      const results = await Promise.all(level.map((item) => limit.run(async () => {
        const result = await client.listFolder(item.path, 1);
        const children = [];
        for (const [key, value] of Object.entries(result.payload || {})) {
          if (key.startsWith('jcr:') || !value || typeof value !== 'object') continue;
          if (FOLDER_TYPES.has(value['jcr:primaryType'])) {
            children.push({ path: `${item.path}/${key}`, depth: item.depth + 1 });
          }
        }
        return { item, children };
      })));

      const next = [];
      for (const result of results) {
        if (!result || typeof result !== 'object') continue;
        all.push(result.item);
        next.push(...result.children);
      }
      level = next;
      ctx.progress({ done: all.length, counters: { pastas_mapeadas: all.length } });
      ctx.log.info(`Arvore: ${all.length} pasta(s) mapeadas, profundidade atual ${all[all.length - 1]?.depth ?? 0}`);
    }

    if (ctx.stopping) return { outcome: 'stopped' };

    const bottomUp = [...all].sort((a, b) => b.depth - a.depth);
    ctx.log.kv('Pastas para excluir (incluindo raiz)', bottomUp.length);

    if (params.dryRun) {
      ctx.phase('delete', { total: bottomUp.length });
      const csvPath = await writeCsvFile(ctx.reportPath('delete-dry-run.csv'), ['path', 'depth'], bottomUp.map((f) => [f.path, f.depth]));
      bottomUp.forEach((folder) => ctx.log.debug(`${folder.path} (depth=${folder.depth})`));
      ctx.artifact({ label: `Pastas que seriam excluidas (${bottomUp.length})`, path: csvPath, kind: 'report' });
      ctx.progress({ done: bottomUp.length });
      ctx.log.info('Simulação finalizada sem excluir nada. Veja o CSV gerado ou o log (nível Detalhe).');
      ctx.summary({ cards: [{ label: 'Pastas que seriam excluidas', value: bottomUp.length, tone: 'warning' }] });
      return { outcome: 'success' };
    }

    ctx.phase('delete', { total: bottomUp.length });
    const counters = { excluidas: 0, nao_encontradas: 0, falhas: 0 };
    const byDepth = new Map();
    for (const item of bottomUp) {
      if (!byDepth.has(item.depth)) byDepth.set(item.depth, []);
      byDepth.get(item.depth).push(item.path);
    }

    let processed = 0;
    const deleteLimit = createConcurrencyLimiter(concurrency);
    ctx.onStop(() => deleteLimit.stop());

    for (const depth of Array.from(byDepth.keys()).sort((a, b) => b - a)) {
      if (ctx.stopping) break;
      const paths = byDepth.get(depth);
      ctx.log.info(`Processando nível depth=${depth} com ${paths.length} pasta(s).`);

      await Promise.all(paths.map((target) => deleteLimit.run(async () => {
        const result = await client.deleteNode(target);
        processed += 1;
        if (result.ok && result.notFound) {
          counters.nao_encontradas += 1;
          ctx.item({ status: 'skipped', target, detail: 'já inexistente' });
        } else if (result.ok) {
          counters.excluidas += 1;
          ctx.item({ status: 'success', target, detail: 'excluída' });
          ctx.log.debug(`[${processed}/${bottomUp.length}] Excluída: ${target}`);
        } else {
          counters.falhas += 1;
          ctx.item({ status: 'failed', target, detail: result.error });
          ctx.log.error(`[${processed}/${bottomUp.length}] Falha ao excluir ${target}: ${result.error}`);
        }
        ctx.progress({ done: processed, counters });
      })));
    }

    ctx.log.section('Resumo da exclusão');
    ctx.log.kv('Pastas excluidas', counters.excluidas);
    ctx.log.kv('Não encontradas', counters.nao_encontradas);
    ctx.log.kv('Falhas', counters.falhas);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    ctx.summary({
      cards: [
        { label: 'Excluidas', value: counters.excluidas, tone: 'success' },
        { label: 'Não encontradas', value: counters.nao_encontradas, tone: 'muted' },
        { label: 'Falhas', value: counters.falhas, tone: counters.falhas ? 'danger' : 'muted' }
      ]
    });

    return { outcome: counters.falhas ? 'warning' : 'success' };
  }
};
