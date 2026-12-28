'use strict';

const { createConcurrencyLimiter, LIMITER_STOPPED } = require('./limiter');
const { writeCsvFile } = require('./csv');
const { sleep } = require('./util');

// Parametros de formulario compartilhados pelas tarefas que sobem arquivos
const PUBLISH_PARAMS = [
  {
    key: 'publish',
    type: 'boolean',
    label: 'Publicar cada arquivo depois de subir',
    default: false,
    help: 'Espera o AEM terminar de processar o asset (renditions) e publica via Replication API. A conta precisa de permissão de replicar.'
  },
  {
    key: 'publishSkipped',
    type: 'boolean',
    label: 'Publicar também os arquivos que já existiam no destino',
    default: false,
    advanced: true
  },
  { key: 'publishConcurrency', type: 'number', label: 'Publicações em paralelo', default: 4, min: 1, advanced: true },
  { key: 'publishWaitMinutes', type: 'number', label: 'Espera máxima pelo processamento (min)', default: 10, min: 0, help: '0 = publica sem esperar o processamento.', advanced: true }
];

const PUBLISH_STEP = { key: 'publish', label: 'Publicação' };

/**
 * Fila de publicacao que roda em paralelo aos uploads.
 * enqueue(path, meta) -> espera dam:assetState=processed (com limite) e publica.
 * finish() -> vira a etapa "Publicacao" ate esvaziar a fila e grava o CSV do
 * que nao foi publicado (falha ou parada).
 */
function createPublisher(ctx, client, params, { itemData = () => null } = {}) {
  const enabled = Boolean(params.publish);
  const limiter = createConcurrencyLimiter(params.publishConcurrency || 4);
  const maxWaitMs = Math.max(0, Number(params.publishWaitMinutes ?? 10)) * 60000;
  const tasks = [];
  const notPublished = [];
  const counters = { publicados: 0, falha_publicacao: 0, na_fila_publicacao: 0 };
  let draining = false;
  let finished = 0;

  ctx.onStop(() => limiter.stop());

  function report() {
    ctx.progress({ ...(draining ? { done: finished } : {}), counters });
  }

  async function waitProcessed(assetPath) {
    if (maxWaitMs === 0) return 'sem espera';
    const deadline = Date.now() + maxWaitMs;
    let delay = 2000;
    for (;;) {
      const { exists, state } = await client.getAssetState(assetPath);
      if (!exists) throw new Error('asset não encontrado para publicar');
      if (!state || state === 'processed') return state || 'sem estado';
      if (state === 'failed') {
        ctx.log.warn(`Processamento do asset falhou no AEM; publicando mesmo assim: ${assetPath}`);
        return state;
      }
      if (Date.now() >= deadline || ctx.stopping) {
        ctx.log.warn(`Asset ainda em "${state}" após ${Math.round(maxWaitMs / 60000)} min; publicando mesmo assim: ${assetPath}`);
        return state;
      }
      await sleep(delay);
      delay = Math.min(delay * 1.5, 15000);
    }
  }

  async function publishOne(assetPath, meta) {
    try {
      const state = await waitProcessed(assetPath);
      await client.replicate(assetPath, 'Activate');
      counters.publicados += 1;
      ctx.item({ status: 'success', stage: 'publicacao', source: meta.source ?? null, target: assetPath, detail: `publicado (estado: ${state})`, data: itemData(meta) });
      ctx.log.debug(`[PUB] publicado ${assetPath}`);
    } catch (error) {
      counters.falha_publicacao += 1;
      notPublished.push([assetPath, error.message]);
      ctx.item({ status: 'failed', stage: 'publicacao', source: meta.source ?? null, target: assetPath, detail: error.message, data: itemData(meta) });
      ctx.log.error(`[PUB] falha ao publicar ${assetPath}: ${error.message}`);
    }
  }

  return {
    enabled,

    // skipped=true: arquivo ja existia (so publica com publishSkipped)
    enqueue(assetPath, meta = {}, { skipped = false } = {}) {
      if (!enabled || (skipped && !params.publishSkipped)) return;
      counters.na_fila_publicacao += 1;
      report();
      tasks.push(limiter.run(() => publishOne(assetPath, meta)).then((result) => {
        counters.na_fila_publicacao -= 1;
        if (result === LIMITER_STOPPED) {
          notPublished.push([assetPath, 'não publicado: execução parada']);
          ctx.item({ status: 'failed', stage: 'publicacao', source: meta.source ?? null, target: assetPath, detail: 'não publicado: execução parada', data: itemData(meta) });
        }
        finished += 1;
        report();
      }));
    },

    async finish() {
      if (!enabled) return null;
      ctx.log.section('Publicação');
      if (counters.na_fila_publicacao > 0) {
        ctx.log.info(`Aguardando ${counters.na_fila_publicacao} publicação(ões) na fila...`);
      }
      ctx.phase('publish', { total: tasks.length });
      draining = true;
      report();
      await Promise.all(tasks);

      ctx.log.kv('Publicados', counters.publicados);
      ctx.log.kv('Não publicados', notPublished.length);
      if (notPublished.length > 0) {
        const csvPath = await writeCsvFile(ctx.reportPath('nao-publicados.csv'), ['aem_path', 'motivo'], notPublished);
        ctx.artifact({ label: `Não publicados (${notPublished.length})`, path: csvPath, kind: 'unpublished' });
        ctx.log.kv('CSV não publicados', csvPath);
      }
      return { published: counters.publicados, notPublished: notPublished.length };
    },

    summaryCards() {
      if (!enabled) return [];
      return [
        { label: 'Publicados', value: counters.publicados, tone: 'success' },
        { label: 'Não publicados', value: notPublished.length, tone: notPublished.length ? 'danger' : 'muted' }
      ];
    },

    get failedCount() {
      return notPublished.length;
    }
  };
}

// Reexecucao: arquivos que ja subiram vao aparecer como "ja existe"; para
// publica-los, a reexecucao precisa publicar tambem os existentes.
function retryPublishParams(params) {
  return params.publish ? { publishSkipped: true } : {};
}

module.exports = { PUBLISH_PARAMS, PUBLISH_STEP, createPublisher, retryPublishParams };
