'use strict';

const { createConcurrencyLimiter, LIMITER_STOPPED } = require('./limiter');
const { writeCsvFile } = require('./csv');
const { formatDuration, sleep } = require('./util');

// Parametros comuns das tarefas que despublicam e excluem a partir de um CSV
const UNPUBLISH_DELETE_PARAMS = [
  { key: 'dryRun', type: 'boolean', label: 'Simulação (só listar o que seria despublicado e excluído)', default: true },
  { key: 'verifyPublish', type: 'boolean', label: 'Conferir no publish que o arquivo saiu antes de excluir no author', default: true, help: 'Todo arquivo é despublicado antes de excluir. Ligado: depois do Deactivate, consulta o publish até ele responder 404; o que continua no publish não é excluído (rode de novo depois).' },
  { key: 'publishUrl', type: 'text', label: 'URL do publish', default: '', advanced: true, placeholder: 'https://publish-pXXXX-eYYYY.adobeaemcloud.com', help: 'Vazio: deduzida do author (author-pX-eY... vira publish-pX-eY...).' },
  { key: 'publishWaitSeconds', type: 'number', label: 'Espera máxima para o arquivo sair do publish (s)', default: 120, min: 1, advanced: true },
  { key: 'maxItems', type: 'number', label: 'Processar no máximo N arquivos (0 = todos)', default: 0, min: 0, help: 'Para o primeiro teste real.' },
  { key: 'batchSize', type: 'number', label: 'Arquivos por lote de despublicação', default: 50, min: 1, advanced: true },
  { key: 'parallelBatches', type: 'number', label: 'Lotes em paralelo', default: 2, min: 1, advanced: true },
  { key: 'deleteConcurrency', type: 'number', label: 'Exclusões em paralelo', default: 8, min: 1, advanced: true },
  { key: 'checkConcurrency', type: 'number', label: 'Verificações em paralelo', default: 10, min: 1, advanced: true },
  { key: 'pauseMs', type: 'number', label: 'Pausa entre lotes (ms)', default: 0, min: 0, advanced: true }
];

// author-p128342-e1259725.adobeaemcloud.com -> publish-p128342-e1259725.adobeaemcloud.com
function derivePublishUrl(authorUrl) {
  const match = String(authorUrl || '').match(/^(https?:\/\/)author-(p\d+-e\d+[^./]*)\.([^/]+)/);
  return match ? `${match[1]}publish-${match[2]}.${match[3]}` : null;
}

/**
 * Status HTTP do arquivo no publish, sem autenticacao (o que o site serve).
 * Parametro unico na URL para nao pegar resposta do cache do CDN/dispatcher.
 */
async function publishStatus(publishUrl, assetPath) {
  const url = `${publishUrl}${assetPath.split('/').map(encodeURIComponent).join('/')}?nocache=${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  try {
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual', headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30000) });
    return response.status;
  } catch (error) {
    return `erro (${error.message})`;
  }
}

function publishLabel(status) {
  if (status === undefined || status === null) return '';
  if (status === 404) return 'não (404)';
  if (status === 200) return 'sim (200)';
  return typeof status === 'number' ? `HTTP ${status}` : String(status);
}

function chunk(list, size) {
  const chunks = [];
  for (let index = 0; index < list.length; index += size) chunks.push(list.slice(index, index + size));
  return chunks;
}

// Reexecucao: CSV com as colunas que a tarefa le, so com os itens que falharam
async function buildRetryCsv(failedItems, reportPath, fileName, headers, rowOf) {
  const rows = Array.from(new Map(failedItems
    .filter((item) => item.target && item.data?.reason)
    .map((item) => [item.target, rowOf(item)])).values());
  if (rows.length === 0) throw new Error('Nenhum arquivo para reexecutar.');
  const csvPath = reportPath(fileName);
  await writeCsvFile(csvPath, headers, rows);
  return csvPath;
}

/**
 * Despublica (Replication API, Deactivate, em lotes) e exclui uma lista de
 * assets. Cada entrada: { path, reason, ...dados da tarefa }.
 *
 * 1. check(entry) le o estado atual de cada um e devolve { missing } ou
 *    { status, blocked? }. blocked = motivo para NAO excluir (verificacao de
 *    seguranca da tarefa); erro lancado = falha de verificacao. Com
 *    verifyPublish, consulta tambem o publish (o que ja nao existe no author e
 *    o publish ainda serve e um fantasma, e entra no relatorio).
 * 2. simulacao: grava o plano e para.
 * 3. por lote: despublica TODOS (o status de replicacao do author pode estar
 *    errado); quem nao despublicou nao e excluido. Com verifyPublish, espera o
 *    publish responder 404; o que continua no publish nao e excluido. So entao
 *    exclui no author. Assim nao sobra arquivo no publish sem dono no author.
 *
 * names: { title, planFile, planKind, resultFile } e extra: { headers, values(entry) }
 * acrescentam colunas proprias aos CSVs. publishProbe(publishUrl, entry) troca a
 * consulta ao publish (padrao: HEAD no caminho; CFs usam GraphQL) e devolve
 * 200 (no publish), 404 (fora) ou outro valor (nao confirmado).
 */
async function unpublishAndDelete(ctx, params, targets, { checkClient, writeClient, check, names, extra = { headers: [], values: () => [] }, startedAt = Date.now(), publishProbe = (url, entry) => publishStatus(url, entry.path) }) {
  const counters = {
    verificados: 0, nao_encontrados: 0, bloqueados: 0, publicados_antes: 0, no_publish_antes: 0, despublicados: 0, excluidos: 0,
    fantasmas_no_publish: 0, ainda_no_publish: 0, falha_verificacao: 0, falha_despublicacao: 0, falha_exclusao: 0
  };
  let publishUrl = null;
  if (params.verifyPublish) {
    publishUrl = String(params.publishUrl || '').trim().replace(/\/+$/, '') || derivePublishUrl(checkClient.url);
    if (!publishUrl) {
      throw new Error(`Não deu para deduzir a URL do publish a partir de ${checkClient.url}. Informe "URL do publish" nas opções avançadas.`);
    }
    ctx.log.kv('Publish', `${publishUrl} (cada arquivo só é excluído no author depois de sair do publish)`);
  } else {
    ctx.log.warn('Conferência no publish desligada: o arquivo é despublicado e excluído sem confirmar que saiu do publish.');
  }
  const results = [];
  let settled = 0;

  function report() {
    ctx.progress({ done: settled, counters });
  }

  function finishItem(entry, status, outcome, detail) {
    settled += 1;
    results.push([entry.reason, entry.path, ...extra.values(entry), entry.status ? (entry.published ? 'sim' : 'não') : '', publishLabel(entry.publishBefore), entry.deactivated ? 'sim' : 'não', publishLabel(entry.publishAfter), outcome === 'excluido' ? 'sim' : 'não', outcome, detail]);
    ctx.item({ status, stage: outcome, source: entry.source || null, target: entry.path, detail, data: { reason: entry.reason, ...(entry.data || {}) } });
    report();
  }

  // Estado atual no AEM: o CSV pode ser antigo (ja excluido, publicado depois...)
  ctx.phase('check', { total: targets.length });
  const checkLimiter = createConcurrencyLimiter(params.checkConcurrency);
  ctx.onStop(() => checkLimiter.stop());
  let lastLog = 0;
  await Promise.all(targets.map((entry) => checkLimiter.run(async () => {
    try {
      const result = await check(entry);
      if (publishUrl) {
        entry.publishBefore = await publishProbe(publishUrl, entry);
        if (entry.publishBefore === 200) counters.no_publish_antes += 1;
      }
      if (result.missing) {
        entry.missing = true;
      } else {
        entry.status = result.status;
        entry.published = result.status === 'published' || result.status === 'modified';
        entry.blocked = result.blocked || null;
        if (entry.published) counters.publicados_antes += 1;
      }
    } catch (error) {
      entry.checkError = error.message;
    } finally {
      counters.verificados += 1;
      ctx.progress({ done: counters.verificados, counters });
      if (Date.now() - lastLog > 10000) {
        lastLog = Date.now();
        ctx.log.info(`Verificação | ${counters.verificados}/${targets.length} | publicados=${counters.publicados_antes}`);
      }
    }
  })));
  if (ctx.stopping) return { outcome: 'stopped' };

  const pending = [];
  for (const entry of targets) {
    if (entry.missing && entry.publishBefore === 200) {
      counters.fantasmas_no_publish += 1;
      finishItem(entry, 'failed', 'fantasma_no_publish', 'já não existe no author, mas o publish ainda serve o arquivo (HTTP 200): despublique esse caminho pela Replication API ou peça a limpeza no publish');
      ctx.log.error(`Fantasma no publish: ${entry.path} (não existe no author, publish responde 200)`);
    } else if (entry.missing) {
      counters.nao_encontrados += 1;
      finishItem(entry, 'skipped', 'nao_encontrado', 'já não existe no AEM');
    } else if (entry.checkError) {
      counters.falha_verificacao += 1;
      finishItem(entry, 'failed', 'falha_verificacao', `não excluído: falha ao ler o estado (${entry.checkError})`);
      ctx.log.error(`Falha ao verificar ${entry.path}: ${entry.checkError}`);
    } else if (entry.blocked) {
      counters.bloqueados += 1;
      finishItem(entry, 'skipped', 'bloqueado', `não excluído: ${entry.blocked}`);
      ctx.log.warn(`Bloqueado: ${entry.path} | ${entry.blocked}`);
    } else {
      pending.push(entry);
    }
  }
  ctx.log.kv('Existem no AEM', pending.length + counters.bloqueados);
  ctx.log.kv('Publicados (status do author)', counters.publicados_antes);
  if (publishUrl) ctx.log.kv('No publish agora', counters.no_publish_antes);
  if (counters.fantasmas_no_publish) ctx.log.kv('Fantasmas no publish (sem o arquivo no author)', counters.fantasmas_no_publish);
  ctx.log.kv('Já não existem', counters.nao_encontrados);
  ctx.log.kv('Bloqueados pela verificação', counters.bloqueados);

  const headers = ['motivo', 'aem_path', ...extra.headers, 'publicado_antes', 'no_publish_antes', 'despublicado', 'no_publish_depois', 'excluido', 'resultado', 'detalhe'];
  const blockedCard = { label: 'Bloqueados (segurança)', value: counters.bloqueados, tone: counters.bloqueados ? 'warning' : 'muted' };
  const ghostCards = counters.fantasmas_no_publish ? [{ label: 'Fantasmas no publish', value: counters.fantasmas_no_publish, tone: 'danger' }] : [];

  if (params.dryRun) {
    ctx.phase('delete', { total: targets.length });
    for (const entry of pending) {
      finishItem(entry, 'pending', 'simulacao', `seria despublicado${publishUrl ? ', conferido no publish' : ''} e excluído`);
    }
    const planPath = await writeCsvFile(ctx.reportPath(names.planFile), headers, results);
    ctx.artifact({ label: `Seriam excluídos (${pending.length})`, path: planPath, kind: names.planKind });
    const toDeactivate = pending.length;
    ctx.log.section('Resumo (simulação)');
    ctx.log.kv('Seriam despublicados', toDeactivate);
    ctx.log.kv('Seriam excluídos', pending.length);
    ctx.log.kv('Bloqueados pela verificação', counters.bloqueados);
    ctx.log.kv('Falhas na verificação', counters.falha_verificacao);
    ctx.log.info('Nada foi alterado. Revise o CSV e rode de novo com a simulação desligada.');
    ctx.summary({
      cards: [
        { label: 'Seriam excluídos', value: pending.length, tone: pending.length ? 'warning' : 'muted' },
        { label: 'Seriam despublicados', value: toDeactivate, tone: toDeactivate ? 'warning' : 'muted' },
        blockedCard,
        ...ghostCards,
        { label: 'Já não existem', value: counters.nao_encontrados, tone: 'muted' },
        { label: 'Falha na verificação', value: counters.falha_verificacao, tone: counters.falha_verificacao ? 'danger' : 'muted' }
      ]
    });
    return { outcome: counters.falha_verificacao || counters.bloqueados || counters.fantasmas_no_publish ? 'warning' : 'success' };
  }

  ctx.phase('delete', { total: targets.length });
  const batchLimiter = createConcurrencyLimiter(params.parallelBatches);
  const deleteLimiter = createConcurrencyLimiter(params.deleteConcurrency);
  ctx.onStop(() => { batchLimiter.stop(); deleteLimiter.stop(); });
  lastLog = 0;

  function failDeactivate(entry, message) {
    counters.falha_despublicacao += 1;
    finishItem(entry, 'failed', 'falha_despublicacao', `não excluído: ${message}`);
    ctx.log.error(`Falha ao despublicar ${entry.path}: ${message}`);
  }

  // Lote inteiro numa chamada; se falha, um a um para isolar o caminho ruim
  async function deactivate(batch) {
    if (!batch.length) return [];
    try {
      await writeClient.replicate(batch.map((entry) => entry.path), 'Deactivate');
      return batch;
    } catch (error) {
      if (batch.length === 1) {
        failDeactivate(batch[0], error.message);
        return [];
      }
      ctx.log.warn(`Lote de ${batch.length} não despublicou (${error.message}); despublicando um a um.`);
      const done = [];
      for (const entry of batch) {
        if (ctx.stopping) {
          finishItem(entry, 'failed', 'parado', 'não processado: execução parada');
          continue;
        }
        try {
          await writeClient.replicate(entry.path, 'Deactivate');
          done.push(entry);
        } catch (singleError) {
          failDeactivate(entry, singleError.message);
        }
      }
      return done;
    }
  }

  async function remove(entry) {
    const result = await deleteLimiter.run(() => writeClient.deleteNode(entry.path));
    if (result === LIMITER_STOPPED) {
      finishItem(entry, 'failed', 'parado', entry.deactivated ? 'despublicado, mas não excluído: execução parada' : 'não processado: execução parada');
    } else if (result.ok && result.notFound) {
      counters.nao_encontrados += 1;
      finishItem(entry, 'skipped', 'nao_encontrado', 'já não existia na exclusão');
    } else if (result.ok) {
      counters.excluidos += 1;
      finishItem(entry, 'success', 'excluido', entry.deactivated ? 'despublicado e excluído' : 'excluído');
      ctx.log.debug(`Excluído: ${entry.path}`);
    } else {
      counters.falha_exclusao += 1;
      finishItem(entry, 'failed', 'falha_exclusao', `${entry.deactivated ? 'despublicado, mas não excluído' : 'não excluído'}: ${result.error}`);
      ctx.log.error(`Falha ao excluir ${entry.path}: ${result.error}`);
    }
  }

  /**
   * O Deactivate e aceito na hora, mas chega ao publish depois: espera cada
   * arquivo responder 404 no publish. O que nao sai no prazo nao e excluido.
   */
  async function waitGoneFromPublish(entries) {
    const deadline = Date.now() + params.publishWaitSeconds * 1000;
    const gone = [];
    let waiting = entries;
    let delay = 1000;
    for (;;) {
      const statuses = await Promise.all(waiting.map((entry) => publishProbe(publishUrl, entry)));
      const still = [];
      waiting.forEach((entry, index) => {
        entry.publishAfter = statuses[index];
        (statuses[index] === 404 ? gone : still).push(entry);
      });
      waiting = still;
      if (!waiting.length || Date.now() >= deadline || ctx.stopping) break;
      await sleep(Math.min(delay, Math.max(deadline - Date.now(), 0)));
      delay = Math.min(delay * 2, 10000);
    }
    for (const entry of waiting) {
      counters.ainda_no_publish += 1;
      finishItem(entry, 'failed', 'ainda_no_publish', `despublicado, mas o publish ainda responde ${publishLabel(entry.publishAfter)} após ${params.publishWaitSeconds}s: não excluído no author (reexecute as falhas depois)`);
      ctx.log.warn(`Ainda no publish, não excluído: ${entry.path} (${publishLabel(entry.publishAfter)})`);
    }
    return gone;
  }

  async function processBatch(batch) {
    const deactivated = await deactivate(batch);
    for (const entry of deactivated) entry.deactivated = true;
    counters.despublicados += deactivated.length;
    const deletable = publishUrl ? await waitGoneFromPublish(deactivated) : deactivated;
    await Promise.all(deletable.map(remove));
    if (Date.now() - lastLog > 10000) {
      lastLog = Date.now();
      ctx.log.info(`Exclusão | ${settled}/${targets.length} | despublicados=${counters.despublicados} | excluídos=${counters.excluidos} | falhas=${counters.falha_despublicacao + counters.falha_exclusao}`);
    }
    if (params.pauseMs > 0) await sleep(params.pauseMs);
  }

  await Promise.all(chunk(pending, params.batchSize).map((batch) => batchLimiter.run(() => processBatch(batch)).then((result) => {
    if (result === LIMITER_STOPPED) {
      for (const entry of batch) finishItem(entry, 'failed', 'parado', 'não processado: execução parada');
    }
  })));

  const order = ['fantasma_no_publish', 'falha_verificacao', 'falha_despublicacao', 'ainda_no_publish', 'falha_exclusao', 'parado', 'bloqueado', 'excluido', 'nao_encontrado'];
  const outcomeColumn = headers.indexOf('resultado');
  results.sort((a, b) => order.indexOf(a[outcomeColumn]) - order.indexOf(b[outcomeColumn]) || a[1].localeCompare(b[1]));
  const resultPath = await writeCsvFile(ctx.reportPath(names.resultFile), headers, results);
  ctx.artifact({ label: `Resultado da exclusão (${results.length})`, path: resultPath, kind: 'report' });

  const failures = counters.falha_verificacao + counters.falha_despublicacao + counters.ainda_no_publish + counters.falha_exclusao + counters.fantasmas_no_publish;
  ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo');
  ctx.log.kv('Arquivos processados', targets.length);
  ctx.log.kv('Publicados antes', counters.publicados_antes);
  ctx.log.kv('Despublicados', counters.despublicados);
  ctx.log.kv('Excluídos', counters.excluidos);
  ctx.log.kv('Já não existiam', counters.nao_encontrados);
  ctx.log.kv('Bloqueados pela verificação', counters.bloqueados);
  ctx.log.kv('Falha na verificação', counters.falha_verificacao);
  ctx.log.kv('Falha na despublicação (não excluídos)', counters.falha_despublicacao);
  if (publishUrl) ctx.log.kv('Ainda no publish após a espera (não excluídos)', counters.ainda_no_publish);
  if (counters.fantasmas_no_publish) ctx.log.kv('Fantasmas no publish (sem o arquivo no author)', counters.fantasmas_no_publish);
  ctx.log.kv('Falha na exclusão', counters.falha_exclusao);
  ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

  ctx.summary({
    cards: [
      { label: 'Excluídos', value: counters.excluidos, tone: 'success' },
      { label: 'Despublicados', value: counters.despublicados, tone: counters.despublicados ? 'success' : 'muted' },
      blockedCard,
      ...ghostCards,
      { label: 'Já não existiam', value: counters.nao_encontrados, tone: 'muted' },
      { label: 'Falhas', value: failures, tone: failures ? 'danger' : 'muted' }
    ]
  });

  return { outcome: failures || counters.bloqueados ? 'warning' : 'success' };
}

module.exports = { UNPUBLISH_DELETE_PARAMS, unpublishAndDelete, buildRetryCsv, derivePublishUrl, publishStatus, publishLabel };
