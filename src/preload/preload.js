'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const response = await ipcRenderer.invoke(channel, ...args);
  if (!response.ok) {
    const error = new Error(response.error);
    error.fields = response.fields;
    throw error;
  }
  return response.data;
}

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('api', {
  app: {
    info: () => call('app:info'),
    onNotice: (callback) => subscribe('app:notice', callback)
  },
  tasks: {
    list: () => call('tasks:list')
  },
  envs: {
    list: () => call('envs:list'),
    save: (input) => call('envs:save', input),
    remove: (id) => call('envs:delete', id),
    test: (id) => call('envs:test', id),
    copyToken: (id, force = false) => call('envs:copyToken', id, force),
    importDotEnv: (filePath) => call('envs:importDotEnv', filePath)
  },
  runs: {
    validate: (taskId, params) => call('runs:validate', taskId, params),
    start: (taskId, params) => call('runs:start', taskId, params),
    stop: (runId, force = false) => call('runs:stop', runId, force),
    retryFailed: (runId) => call('runs:retryFailed', runId),
    resolveAuth: (runId, payload) => call('runs:resolveAuth', runId, payload),
    active: () => call('runs:active'),
    list: (filter) => call('runs:list', filter),
    get: (runId) => call('runs:get', runId),
    items: (runId, filter) => call('runs:items', runId, filter),
    log: (runId, maxLines) => call('runs:log', runId, maxLines),
    remove: (runId) => call('runs:delete', runId),
    clearResume: (scope) => call('runs:clearResume', scope),
    resumeScopes: () => call('runs:resumeScopes'),
    onUpdate: (callback) => subscribe('run:update', callback),
    onStarted: (callback) => subscribe('run:started', callback),
    onFinished: (callback) => subscribe('run:finished', callback)
  },
  artifacts: {
    byKind: (kinds) => call('artifacts:byKind', kinds)
  },
  dialog: {
    open: (options) => call('dialog:open', options)
  },
  shell: {
    open: (target) => call('shell:open', target),
    reveal: (target) => call('shell:reveal', target)
  },
  // Caminho real de um arquivo arrastado para a janela
  pathForFile: (file) => webUtils.getPathForFile(file)
});
