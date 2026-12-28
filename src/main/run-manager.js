'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { utilityProcess } = require('electron');
const { getTask } = require('../tasks');
const { normalizeParams } = require('../core/params');
const { formatTimestamp, fileStamp, sanitizeForFileName } = require('../core/util');

const BROADCAST_INTERVAL_MS = 250;
const PERSIST_PROGRESS_INTERVAL_MS = 2000;
const MAX_LOGS_PER_BROADCAST = 2000;
const AUTO_REFRESH_COOLDOWN_MS = 2 * 60 * 1000;
const EXIT_GRACE_MS = 5000;

function formatLogLine(entry) {
  const ts = formatTimestamp(new Date(entry.t));
  const level = entry.l.toUpperCase().padEnd(5);
  if (entry.k === 'section') {
    const bar = '='.repeat(80);
    return `\n${bar}\n[${ts}] [${level}] ${entry.m}\n${bar}`;
  }
  return `[${ts}] [${level}] ${entry.m}`;
}

// Converte o .log (texto) de volta em entradas estruturadas para a interface
function parseLogLines(lines) {
  const entries = [];
  let pendingSection = false;
  let expectClosingBar = false;
  for (const line of lines) {
    if (/^={10,}$/.test(line)) {
      if (expectClosingBar) {
        expectClosingBar = false;
      } else {
        pendingSection = true;
      }
      continue;
    }
    const match = line.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\] \[(\w+)\s*\] ?(.*)$/);
    if (match) {
      const [, ts, level, message] = match;
      entries.push({ t: new Date(ts.replace(' ', 'T')).getTime(), l: level.toLowerCase(), m: message, ...(pendingSection ? { k: 'section' } : {}) });
      expectClosingBar = pendingSection;
      pendingSection = false;
    } else if (line.trim() && !line.startsWith('# ') && entries.length) {
      // continuacao de mensagem multi-linha (stack trace etc.)
      const last = entries[entries.length - 1];
      entries.push({ t: last.t, l: last.l, m: line });
    }
  }
  return entries;
}

// Le as ultimas N linhas sem carregar o arquivo inteiro na memoria
function readTailLines(filePath, maxLines) {
  if (!filePath || !fs.existsSync(filePath)) return { lines: [], truncated: false, size: 0 };
  const { size } = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');
  const chunkSize = 256 * 1024;
  let position = size;
  let text = '';
  let lineCount = 0;

  try {
    while (position > 0 && lineCount <= maxLines) {
      const readSize = Math.min(chunkSize, position);
      position -= readSize;
      const buffer = Buffer.alloc(readSize);
      fs.readSync(fd, buffer, 0, readSize, position);
      text = buffer.toString('utf8') + text;
      lineCount = (text.match(/\n/g) || []).length;
    }
  } finally {
    fs.closeSync(fd);
  }

  const lines = text.split(/\r?\n/);
  const truncated = position > 0 || lines.length > maxLines;
  return { lines: truncated ? lines.slice(-maxLines) : lines, truncated, size };
}

class RunManager extends EventEmitter {
  constructor({ db, envStore, paths, workerPath }) {
    super();
    this.db = db;
    this.envStore = envStore;
    this.paths = paths;
    this.workerPath = workerPath;
    this.active = new Map();
    this.timer = setInterval(() => this.broadcastAll(), BROADCAST_INTERVAL_MS);
  }

  envNamesFor(task, params) {
    const names = {};
    for (const field of task.params.filter((f) => f.type === 'env')) {
      const env = params[field.key] ? this.envStore.resolve(params[field.key]) : null;
      names[field.key] = env?.name || null;
    }
    return names;
  }

  validate(taskId, rawParams) {
    const task = getTask(taskId);
    if (!task) throw new Error(`Task desconhecida: ${taskId}`);
    const { params, errors } = normalizeParams(task.params, rawParams);
    for (const field of task.params.filter((f) => f.type === 'env')) {
      if (params[field.key] && !this.envStore.resolve(params[field.key])) {
        errors[field.key] = 'Ambiente nao encontrado.';
      }
    }
    return { task, params, errors };
  }

  // Quantos itens ja estao registrados para retomada com estes parametros
  resumeInfo(taskId, rawParams) {
    const { task, params } = this.validate(taskId, rawParams);
    if (typeof task.resumeScope !== 'function') return null;
    const scope = task.resumeScope(params, this.resolvedEnvs(task, params));
    return scope ? { scope, count: this.db.countCheckpoints(scope) } : null;
  }

  resolvedEnvs(task, params) {
    const envs = {};
    for (const field of task.params.filter((f) => f.type === 'env')) {
      const id = params[field.key];
      if (id) envs[id] = this.envStore.resolve(id);
    }
    return envs;
  }

  // Igual a resolvedEnvs, mas gera access token para ambientes com credencial de servico
  async resolvedEnvsForRun(task, params) {
    const envs = {};
    for (const field of task.params.filter((f) => f.type === 'env')) {
      const id = params[field.key];
      if (!id) continue;
      try {
        envs[id] = await this.envStore.resolveForRun(id);
      } catch (error) {
        throw new Error(`Nao foi possivel gerar o token do ambiente (id ${id}): ${error.message}`);
      }
    }
    return envs;
  }

  async start(taskId, rawParams, { parentRunId = null } = {}) {
    const { task, params, errors } = this.validate(taskId, rawParams);
    if (Object.keys(errors).length > 0) {
      const error = new Error('Parametros invalidos');
      error.fields = errors;
      throw error;
    }

    const envs = await this.resolvedEnvsForRun(task, params);
    for (const [id, env] of Object.entries(envs)) {
      if (!env.token && !env.username) throw new Error(`Ambiente "${env.name}" (id ${id}) sem credencial configurada.`);
    }
    const serviceEnvIds = new Set(Object.values(envs).filter((env) => env.authType === 'service').map((env) => env.id));

    const envNames = this.envNamesFor(task, params);
    const baseTitle = typeof task.title === 'function' ? task.title(params, envNames) : task.name;
    const title = params.publish ? `${baseTitle} (com publicação)` : baseTitle;
    const resumeScope = typeof task.resumeScope === 'function' ? task.resumeScope(params, envs) : null;

    const logDir = path.join(this.paths.logs, fileStamp().slice(0, 10));
    fs.mkdirSync(logDir, { recursive: true });
    const runId = this.db.createRun({ taskId, title, params, logPath: null, parentRunId, resumeScope });
    const logPath = path.join(logDir, `${fileStamp()}_run-${runId}_${sanitizeForFileName(taskId)}.log`);
    this.db.raw.prepare('UPDATE runs SET log_path = ? WHERE id = ?').run(logPath, runId);

    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    const header = [
      `# AEM Migrator — execucao #${runId}`,
      `# Task: ${task.name} (${task.id})`,
      `# Titulo: ${title}`,
      `# Inicio: ${formatTimestamp()}`,
      ...Object.entries(params).map(([key, value]) => {
        const field = task.params.find((f) => f.key === key);
        const shown = field?.type === 'env' ? `${envNames[key] || '-'} (id ${value})` : JSON.stringify(value);
        return `#   ${key} = ${shown}`;
      }),
      parentRunId ? `# Reexecucao de falhas da execucao #${parentRunId}` : null,
      ''
    ].filter((line) => line !== null);
    logStream.write(`${header.join('\n')}\n`);

    const live = {
      runId,
      taskId,
      title,
      status: 'running',
      startedAt: Date.now(),
      logPath,
      resumeScope,
      progress: null,
      bytes: { up: 0, down: 0 },
      itemCounts: {},
      pendingLogs: [],
      artifactsChanged: false,
      authRequest: null,
      serviceEnvIds,
      autoRefreshAt: new Map(),
      // ultimo token entregue ao worker por ambiente (para detectar renovacao feita por outra execucao)
      sentTokens: new Map(Object.values(envs).map((env) => [env.id, env.token])),
      dirty: true,
      lastPersist: 0,
      stopRequested: false,
      forceKilled: false,
      finished: false,
      logStream,
      child: null
    };
    this.active.set(runId, live);

    const completed = resumeScope ? this.db.loadCheckpoints(resumeScope) : [];
    if (resumeScope && completed.length) {
      this.appendLog(live, [{ t: Date.now(), l: 'info', m: `Retomada: ${completed.length} item(ns) ja concluidos em execucoes anteriores serao pulados.` }]);
    }

    const child = utilityProcess.fork(this.workerPath, [], {
      serviceName: `aem-migrator-run-${runId}`,
      stdio: 'pipe'
    });
    live.child = child;

    child.stdout?.on('data', (chunk) => this.appendLog(live, [{ t: Date.now(), l: 'debug', m: `[stdout] ${String(chunk).trimEnd()}` }]));
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trimEnd();
      if (/ExperimentalWarning/.test(text)) return;
      this.appendLog(live, [{ t: Date.now(), l: 'error', m: `[stderr] ${text}` }]);
    });
    child.on('message', (message) => this.handleMessage(live, message));
    child.on('exit', (code) => this.handleExit(live, code));

    child.postMessage({
      type: 'start',
      runId,
      taskId,
      params,
      envs,
      completed,
      dirs: { reports: this.paths.reports, downloads: this.paths.downloads, data: this.paths.data }
    });

    this.emit('started', { runId, taskId, title });
    return runId;
  }

  appendLog(live, entries) {
    if (!entries.length || live.logStream.writableEnded) return;
    live.logStream.write(`${entries.map(formatLogLine).join('\n')}\n`);
    live.pendingLogs.push(...entries);
    live.dirty = true;
  }

  handleMessage(live, message) {
    if (!message || typeof message !== 'object') return;

    if (message.type === 'batch') {
      this.appendLog(live, message.logs || []);
      if (message.items?.length) {
        this.db.insertItems(live.runId, message.items);
        for (const item of message.items) live.itemCounts[item.status] = (live.itemCounts[item.status] || 0) + 1;
      }
      if (message.checkpoints?.length && live.resumeScope) {
        this.db.addCheckpoints(live.resumeScope, message.checkpoints, live.runId);
      }
      for (const artifact of message.artifacts || []) {
        this.db.addArtifact(live.runId, artifact);
        live.artifactsChanged = true;
      }
      if (message.progress) live.progress = message.progress;
      if (message.bytes) live.bytes = message.bytes;
      live.dirty = true;

      if (Date.now() - live.lastPersist > PERSIST_PROGRESS_INTERVAL_MS) {
        live.lastPersist = Date.now();
        this.db.saveProgress(live.runId, live.progress, live.bytes);
      }
      return;
    }

    if (message.type === 'auth-required') {
      const request = {
        envId: message.envId,
        envName: message.envName,
        status: message.status,
        operation: message.operation,
        authType: live.serviceEnvIds.has(message.envId) ? 'service' : 'token',
        since: Date.now()
      };

      // Credencial de servico: gera token novo sozinho. Se ja renovou ha pouco e
      // o AEM continua recusando, o problema e permissao — ai pergunta ao usuario.
      if (request.authType === 'service') {
        const lastRefresh = live.autoRefreshAt.get(message.envId) || 0;
        if (Date.now() - lastRefresh > AUTO_REFRESH_COOLDOWN_MS) {
          live.autoRefreshAt.set(message.envId, Date.now());
          this.autoRefreshToken(live, request);
          return;
        }
        request.error = 'O token acabou de ser renovado e o AEM continua recusando. Provavelmente a conta técnica não tem permissão para esta operação.';
      }

      this.promptAuth(live, request);
      return;
    }

    if (message.type === 'done') {
      this.finish(live, {
        status: message.status,
        error: message.error,
        summary: message.summary,
        bytes: message.bytes || live.bytes
      });
      // O worker espera o processo principal encerra-lo (garante que o done chegou)
      live.child?.kill();
    }
  }

  promptAuth(live, request) {
    live.authRequest = request;
    live.dirty = true;
    this.broadcast(live);
    this.emit('auth-required', { runId: live.runId, title: live.title, ...request });
  }

  sendCredentials(live, envId, env) {
    live.sentTokens.set(envId, env.token);
    live.child?.postMessage({
      type: 'auth-resolved',
      envId,
      decision: 'updated',
      credentials: { url: env.url, token: env.token, username: env.username, password: env.password }
    });
  }

  async autoRefreshToken(live, request) {
    this.appendLog(live, [{ t: Date.now(), l: 'info', m: `Gerando novo token de "${request.envName}" a partir da credencial de serviço...` }]);
    try {
      // Se outra execucao ja renovou (token em cache diferente do que esta
      // execucao recebeu), reaproveita; senao gera um novo
      const cachedToken = this.envStore.resolve(request.envId)?.token;
      const renewedElsewhere = cachedToken && cachedToken !== live.sentTokens.get(request.envId);
      await this.envStore.getAccessToken(request.envId, { force: !renewedElsewhere });
      const env = this.envStore.resolve(request.envId);
      if (live.finished) return;
      this.appendLog(live, [{ t: Date.now(), l: 'info', m: 'Novo token gerado automaticamente. Retomando.' }]);
      this.sendCredentials(live, request.envId, env);
    } catch (error) {
      if (live.finished) return;
      this.appendLog(live, [{ t: Date.now(), l: 'error', m: `Falha ao gerar token: ${error.message}` }]);
      this.promptAuth(live, { ...request, error: `Não foi possível gerar o token: ${error.message}` });
    }
  }

  // O ultimo lote e o "done" podem chegar depois do evento exit quando o processo
  // principal esta ocupado (ex.: outra execucao publicando): espera antes de dar falha.
  handleExit(live, code) {
    if (live.finished) return;
    if (!live.forceKilled) {
      setTimeout(() => this.failOnExit(live, code), EXIT_GRACE_MS);
      return;
    }
    this.failOnExit(live, code);
  }

  failOnExit(live, code) {
    if (live.finished) return;
    const status = live.forceKilled ? 'stopped' : 'failed';
    const error = live.forceKilled ? 'Parada forcada pelo usuario' : `Processo da task encerrou inesperadamente (codigo ${code})`;
    this.appendLog(live, [{ t: Date.now(), l: live.forceKilled ? 'warn' : 'error', m: error }]);
    this.finish(live, { status, error, summary: null, bytes: live.bytes });
  }

  finish(live, { status, error, summary, bytes }) {
    if (live.finished) return;
    live.finished = true;
    live.status = status;
    live.authRequest = null;
    live.bytes = bytes;
    live.summary = summary;
    live.finishedAt = Date.now();
    live.error = error || null;

    this.appendLog(live, [{ t: Date.now(), l: status === 'failed' ? 'error' : 'info', m: `Execucao finalizada: ${status}${error ? ` — ${error}` : ''}` }]);
    this.db.finishRun(live.runId, { status, summary, bytes, progress: live.progress, error });
    live.dirty = true;
    this.broadcast(live);
    live.logStream.end();
    this.active.delete(live.runId);
    this.emit('finished', { runId: live.runId, title: live.title, status, error });
  }

  stop(runId, { force = false } = {}) {
    const live = this.active.get(runId);
    if (!live) return false;

    if (force) {
      live.forceKilled = true;
      this.appendLog(live, [{ t: Date.now(), l: 'warn', m: 'Parada forcada: encerrando processo imediatamente.' }]);
      live.child?.kill();
    } else {
      live.stopRequested = true;
      live.authRequest = null;
      live.child?.postMessage({ type: 'stop' });
    }
    live.dirty = true;
    return true;
  }

  async resolveAuth(runId, { envId, decision, credentials }) {
    let resolved = null;
    if (decision === 'updated') {
      const current = this.envStore.resolve(envId);
      if (current?.authType === 'service') {
        await this.envStore.getAccessToken(envId, { force: true });
        resolved = this.envStore.resolve(envId);
      } else {
        resolved = this.envStore.updateSecret(envId, credentials || {});
      }
    }

    // Libera todas as execucoes pausadas aguardando o mesmo ambiente
    for (const live of this.active.values()) {
      if (live.authRequest && live.authRequest.envId === envId && (live.runId === runId || decision === 'updated')) {
        if (resolved) live.sentTokens.set(envId, resolved.token);
        live.child?.postMessage({
          type: 'auth-resolved',
          envId,
          decision,
          credentials: resolved ? { url: resolved.url, token: resolved.token, username: resolved.username, password: resolved.password } : null
        });
        live.authRequest = null;
        live.dirty = true;
      }
    }
  }

  snapshot(live, includeAllLogs = false) {
    return {
      runId: live.runId,
      taskId: live.taskId,
      title: live.title,
      status: live.status,
      startedAt: live.startedAt,
      finishedAt: live.finishedAt || null,
      progress: live.progress,
      bytes: live.bytes,
      itemCounts: live.itemCounts,
      authRequest: live.authRequest,
      stopRequested: live.stopRequested,
      summary: live.summary || null,
      error: live.error || null,
      artifactsChanged: live.artifactsChanged,
      logs: includeAllLogs ? undefined : live.pendingLogs.splice(0, MAX_LOGS_PER_BROADCAST)
    };
  }

  broadcast(live) {
    if (!live.dirty && live.pendingLogs.length === 0) return;
    const payload = this.snapshot(live);
    live.dirty = live.pendingLogs.length > 0;
    live.artifactsChanged = false;
    this.emit('update', payload);
  }

  broadcastAll() {
    for (const live of this.active.values()) this.broadcast(live);
  }

  listActive() {
    return Array.from(this.active.values()).map((live) => ({ ...this.snapshot(live, true), logs: undefined }));
  }

  getLive(runId) {
    const live = this.active.get(runId);
    return live ? { ...this.snapshot(live, true), logs: undefined } : null;
  }

  readLog(runId, maxLines = 5000) {
    const run = this.db.getRun(runId);
    if (!run) return { entries: [], truncated: false };
    const tail = readTailLines(run.log_path, maxLines);
    return { entries: parseLogLines(tail.lines), truncated: tail.truncated, size: tail.size, path: run.log_path };
  }

  async retryFailed(runId) {
    const run = this.db.getRun(runId);
    if (!run) throw new Error('Execucao nao encontrada');
    const task = getTask(run.task_id);
    if (typeof task?.buildRetry !== 'function') throw new Error('Esta task nao suporta reexecucao de falhas.');

    const { rows } = this.db.listItems(runId, { status: 'failed', limit: 1e9 });
    if (rows.length === 0) throw new Error('Nenhuma falha registrada nesta execucao.');

    const items = rows.map((row) => ({ ...row, data: row.data_json ? JSON.parse(row.data_json) : null }));
    const params = await task.buildRetry(JSON.parse(run.params_json), items, {
      reportPath: (name) => path.join(this.paths.reports, `${fileStamp()}_from-run-${runId}_${name}`)
    });
    return this.start(run.task_id, params, { parentRunId: runId });
  }

  hasActive() {
    return this.active.size > 0;
  }

  shutdown() {
    clearInterval(this.timer);
    for (const live of this.active.values()) {
      this.appendLog(live, [{ t: Date.now(), l: 'warn', m: 'App fechado com a execucao em andamento.' }]);
      live.forceKilled = true;
      live.child?.kill();
      this.finish(live, { status: 'interrupted', error: 'App fechado durante a execucao', summary: null, bytes: live.bytes });
    }
  }
}

module.exports = { RunManager, parseLogLines, readTailLines, formatLogLine };
