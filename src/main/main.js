'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, clipboard } = require('electron');
const { openDatabase } = require('./db');
const { createEnvironmentStore } = require('./environments');
const { RunManager } = require('./run-manager');
const { describeTasks } = require('../tasks');

const isDev = process.argv.includes('--dev');
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

let mainWindow = null;
let db = null;
let envStore = null;
let runs = null;
let paths = null;

function resolvePaths() {
  const data = process.env.AEM_MIGRATOR_DATA || path.join(app.getPath('documents'), 'AEM Migrator');
  const result = {
    data,
    database: path.join(data, 'historico.sqlite'),
    logs: path.join(data, 'logs'),
    reports: path.join(data, 'relatorios'),
    downloads: path.join(data, 'downloads')
  };
  for (const dir of [result.data, result.logs, result.reports, result.downloads]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return result;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 680,
    title: 'AEM Migrator',
    backgroundColor: '#0e1116',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', (event) => {
    if (!runs.hasActive()) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Cancelar', 'Fechar mesmo assim'],
      defaultId: 0,
      cancelId: 0,
      title: 'Execucoes em andamento',
      message: 'Ha execucoes em andamento.',
      detail: 'Fechar o app interrompe as execucoes. O progresso ja registrado fica salvo e a copia entre ambientes pode ser retomada depois.'
    });
    if (choice === 0) event.preventDefault();
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function notify(title, body) {
  if (!Notification.isSupported()) return;
  if (mainWindow && mainWindow.isFocused()) return;
  new Notification({ title, body, silent: false }).show();
}

// Todo handler devolve { ok, data } ou { ok: false, error, fields } para a interface
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (error) {
      return { ok: false, error: error.message, fields: error.fields || null };
    }
  });
}

function serializeRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    taskId: row.task_id,
    title: row.title,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    params: row.params_json ? JSON.parse(row.params_json) : null,
    progress: row.progress_json ? JSON.parse(row.progress_json) : null,
    summary: row.summary_json ? JSON.parse(row.summary_json) : null,
    bytes: row.bytes_json ? JSON.parse(row.bytes_json) : null,
    error: row.error,
    logPath: row.log_path,
    parentRunId: row.parent_run_id,
    resumeScope: row.resume_scope
  };
}

function registerIpc() {
  handle('app:info', () => ({
    paths,
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    projectRoot: PROJECT_ROOT,
    stats: db.stats()
  }));

  handle('tasks:list', () => describeTasks());

  handle('envs:list', () => envStore.list());
  handle('envs:save', (input) => envStore.save(input));
  handle('envs:delete', (id) => envStore.remove(id));
  handle('envs:test', (id) => envStore.test(id));
  // Gera o access token da credencial de servico e copia para a area de
  // transferencia (o token nao passa pela interface)
  handle('envs:copyToken', async (id, force) => {
    const { accessToken, expiresAt } = await envStore.getAccessToken(id, { force: Boolean(force) });
    clipboard.writeText(accessToken);
    return { expiresAt };
  });
  handle('envs:importDotEnv', async (filePath) => {
    let target = filePath;
    if (!target) {
      const defaultPath = path.join(PROJECT_ROOT, '.env');
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Importar ambientes de um .env',
        defaultPath: fs.existsSync(defaultPath) ? defaultPath : PROJECT_ROOT,
        properties: ['openFile', 'showHiddenFiles']
      });
      if (result.canceled || !result.filePaths[0]) return null;
      target = result.filePaths[0];
    }
    return envStore.importDotEnv(target);
  });

  handle('runs:validate', (taskId, params) => {
    const { errors } = runs.validate(taskId, params);
    return { errors, resume: Object.keys(errors).length ? null : runs.resumeInfo(taskId, params) };
  });
  handle('runs:start', (taskId, params) => runs.start(taskId, params));
  handle('runs:stop', (runId, force) => runs.stop(runId, { force }));
  handle('runs:retryFailed', (runId) => runs.retryFailed(runId));
  handle('runs:resolveAuth', (runId, payload) => runs.resolveAuth(runId, payload));
  handle('runs:active', () => runs.listActive());
  handle('runs:list', (filter) => {
    const { rows, total } = db.listRuns(filter);
    return { rows: rows.map(serializeRun), total };
  });
  handle('runs:get', (runId) => {
    const run = serializeRun(db.getRun(runId));
    if (!run) return null;
    return { ...run, live: runs.getLive(runId), itemCounts: db.itemCounts(runId), artifacts: db.listArtifacts(runId) };
  });
  handle('runs:items', (runId, filter) => db.listItems(runId, filter));
  handle('runs:log', (runId, maxLines) => runs.readLog(runId, maxLines));
  handle('runs:delete', (runId) => {
    if (runs.getLive(runId)) throw new Error('Execucao em andamento.');
    const run = db.getRun(runId);
    db.deleteRun(runId);
    return run?.log_path || null;
  });
  handle('runs:clearResume', (scope) => db.clearCheckpoints(scope));
  handle('runs:resumeScopes', () => db.listCheckpointScopes());

  handle('artifacts:byKind', (kinds) => db.listArtifactsByKind(kinds || []));

  handle('dialog:open', async (options = {}) => {
    const properties = [];
    if (options.folder) properties.push('openDirectory', 'createDirectory');
    else properties.push('openFile');
    if (options.multiple) properties.push('multiSelections');
    const result = await dialog.showOpenDialog(mainWindow, {
      title: options.title,
      defaultPath: options.defaultPath || PROJECT_ROOT,
      filters: options.filters,
      properties
    });
    return result.canceled ? null : result.filePaths;
  });

  handle('shell:open', (target) => shell.openPath(target));
  handle('shell:reveal', (target) => shell.showItemInFolder(target));
}

app.whenReady().then(() => {
  app.setName('AEM Migrator');
  paths = resolvePaths();
  db = openDatabase(paths.database);
  const interrupted = db.markInterruptedRuns();
  envStore = createEnvironmentStore(db);
  runs = new RunManager({ db, envStore, paths, workerPath: path.join(__dirname, '..', 'worker', 'worker.js') });

  runs.on('update', (payload) => send('run:update', payload));
  runs.on('started', (payload) => send('run:started', payload));
  runs.on('finished', (payload) => {
    send('run:finished', payload);
    const labels = { success: 'concluida', warning: 'concluida com falhas', failed: 'falhou', stopped: 'parada', interrupted: 'interrompida' };
    notify(`Execucao #${payload.runId} ${labels[payload.status] || payload.status}`, payload.title || '');
  });
  runs.on('auth-required', (payload) => notify(`Execucao #${payload.runId} pausada`, `Credencial de "${payload.envName}" expirada (HTTP ${payload.status}). Atualize o token para continuar.`));

  registerIpc();
  createWindow();

  if (interrupted > 0) {
    mainWindow.webContents.once('did-finish-load', () => send('app:notice', `${interrupted} execucao(oes) anteriores foram marcadas como interrompidas (app fechado durante a execucao).`));
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  runs?.shutdown();
});

app.on('window-all-closed', () => {
  app.quit();
});
