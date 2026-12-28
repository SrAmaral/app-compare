'use strict';

const path = require('path');
const { AemClient } = require('../core/aem-client');
const { fileStamp } = require('../core/util');

const FLUSH_INTERVAL_MS = 250;

/**
 * Contexto entregue a cada task. Tudo que a task reporta (log, progresso,
 * itens, checkpoints) e bufferizado e enviado ao processo principal em lotes,
 * para nao inundar o IPC quando ha milhares de eventos por segundo.
 */
function createRuntime({ send, start }) {
  const { runId, params, envs, dirs, completed } = start;
  const buffer = { logs: [], items: [], checkpoints: [], artifacts: [] };
  const stopHandlers = [];
  const endpoints = new Map();
  const pendingAuth = new Map();
  const bytes = { up: 0, down: 0 };
  let progress = null;
  let progressDirty = false;
  let bytesDirty = false;
  let summary = null;

  function pushLog(level, message, kind) {
    buffer.logs.push({ t: Date.now(), l: level, m: String(message), ...(kind ? { k: kind } : {}) });
  }

  const log = {
    debug: (message) => pushLog('debug', message),
    info: (message) => pushLog('info', message),
    warn: (message) => pushLog('warn', message),
    error: (message) => pushLog('error', message),
    section: (title) => pushLog('info', title, 'section'),
    kv: (label, value) => pushLog('info', `${`${label}:`.padEnd(32)} ${value}`, 'kv')
  };

  function flush() {
    const hasData = buffer.logs.length || buffer.items.length || buffer.checkpoints.length || buffer.artifacts.length;
    if (!hasData && !progressDirty && !bytesDirty) return;

    send({
      type: 'batch',
      logs: buffer.logs.splice(0),
      items: buffer.items.splice(0),
      checkpoints: buffer.checkpoints.splice(0),
      artifacts: buffer.artifacts.splice(0),
      progress: progressDirty ? progress : undefined,
      bytes: bytesDirty ? { ...bytes } : undefined
    });
    progressDirty = false;
    bytesDirty = false;
  }

  const timer = setInterval(flush, FLUSH_INTERVAL_MS);

  const ctx = {
    runId,
    params,
    dirs,
    completed: new Set(completed || []),
    log,
    stopping: false,

    plan(steps) {
      progress = { ...(progress || {}), steps, counters: progress?.counters || {} };
      progressDirty = true;
    },

    phase(key, { total = null, label } = {}) {
      progress = {
        ...(progress || { steps: [], counters: {} }),
        phase: key,
        phaseLabel: label || progress?.steps?.find((step) => step.key === key)?.label || key,
        phaseStartedAt: Date.now(),
        done: 0,
        total
      };
      progressDirty = true;
    },

    progress({ done, total, counters } = {}) {
      progress = {
        ...(progress || { steps: [], counters: {} }),
        ...(done !== undefined ? { done } : {}),
        ...(total !== undefined ? { total } : {}),
        counters: { ...(progress?.counters || {}), ...(counters || {}) }
      };
      progressDirty = true;
    },

    item({ status, stage = null, source = null, target = null, detail = null, data = null }) {
      buffer.items.push({ t: Date.now(), status, stage, source, target, detail, data });
    },

    checkpoint(key) {
      ctx.completed.add(key);
      buffer.checkpoints.push(key);
    },

    artifact({ label, path: filePath, kind = 'report' }) {
      buffer.artifacts.push({ label, path: filePath, kind });
    },

    summary(value) {
      summary = value;
    },

    reportPath(name) {
      return path.join(dirs.reports, `${fileStamp()}_run-${runId}_${name}`);
    },

    endpoint(paramKey) {
      const envId = params[paramKey];
      if (!envId) throw new Error(`Ambiente nao selecionado (${paramKey})`);
      if (!endpoints.has(envId)) {
        const env = envs[envId];
        if (!env) throw new Error(`Ambiente ${envId} nao encontrado`);
        endpoints.set(envId, { ...env });
      }
      return endpoints.get(envId);
    },

    client(paramKey, policy) {
      return new AemClient(ctx.endpoint(paramKey), ctx, policy);
    },

    addBytes(count, direction = 'up') {
      bytes[direction] += count;
      bytesDirty = true;
    },

    onStop(handler) {
      stopHandlers.push(handler);
      if (ctx.stopping) handler();
    },

    // Chamado pelo AemClient em 401/403: pausa todas as requisicoes daquele
    // ambiente ate o usuario atualizar a credencial na interface.
    requestAuth(client, status, operation) {
      const envId = client.endpoint.id;
      if (ctx.stopping) return Promise.resolve('ignore');

      if (!pendingAuth.has(envId)) {
        log.warn(`Credencial de "${client.name}" recusada (HTTP ${status}) em: ${operation}. Requisicoes para este ambiente pausadas ate a credencial ser renovada.`);
        const promise = new Promise((resolve) => {
          pendingAuth.set(envId, { resolve, promise: null });
        });
        pendingAuth.get(envId).promise = promise;
        flush();
        send({ type: 'auth-required', envId, envName: client.name, status, operation });
      }

      return pendingAuth.get(envId).promise;
    },

    resolveAuth({ envId, decision, credentials }) {
      const pending = pendingAuth.get(envId);
      if (!pending) return;

      if (decision === 'updated' && credentials) {
        const endpoint = endpoints.get(envId);
        if (endpoint) {
          endpoint.token = credentials.token || null;
          endpoint.username = credentials.username || null;
          endpoint.password = credentials.password || null;
          if (credentials.url) endpoint.url = credentials.url;
        }
        log.info('Credenciais atualizadas. Retomando execucao...');
      } else if (decision === 'disable') {
        log.warn('Pausa por credencial desativada nesta execucao: respostas 401/403 serao tratadas como erro.');
      } else {
        log.warn('Credencial nao atualizada: a requisicao sera tratada como erro.');
      }

      pendingAuth.delete(envId);
      pending.resolve(decision);
    },

    requestStop() {
      if (ctx.stopping) return;
      ctx.stopping = true;
      log.warn('Parada solicitada. Nenhum item novo sera iniciado; aguardando os que estao em andamento terminarem...');
      for (const envId of Array.from(pendingAuth.keys())) {
        ctx.resolveAuth({ envId, decision: 'ignore' });
      }
      for (const handler of stopHandlers) {
        try { handler(); } catch { /* noop */ }
      }
    },

    finish(result) {
      clearInterval(timer);
      flush();
      send({ type: 'done', ...result, summary, bytes: { ...bytes } });
    }
  };

  return ctx;
}

module.exports = { createRuntime };
