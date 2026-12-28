'use strict';

const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS environments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  url         TEXT NOT NULL,
  auth_type   TEXT NOT NULL DEFAULT 'token',
  username    TEXT,
  secret      TEXT,
  notes       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id        TEXT NOT NULL,
  title          TEXT,
  params_json    TEXT NOT NULL,
  status         TEXT NOT NULL,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER,
  log_path       TEXT,
  progress_json  TEXT,
  summary_json   TEXT,
  bytes_json     TEXT,
  error          TEXT,
  parent_run_id  INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  resume_scope   TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);

CREATE TABLE IF NOT EXISTS run_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts         INTEGER NOT NULL,
  status     TEXT NOT NULL,
  stage      TEXT,
  source     TEXT,
  target     TEXT,
  detail     TEXT,
  data_json  TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_run_status ON run_items(run_id, status);

CREATE TABLE IF NOT EXISTS run_artifacts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  path        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_kind ON run_artifacts(kind, created_at DESC);

-- Itens concluidos por "escopo" (ex.: copia origem->destino) para retomada
CREATE TABLE IF NOT EXISTS checkpoints (
  scope   TEXT NOT NULL,
  key     TEXT NOT NULL,
  run_id  INTEGER,
  ts      INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT
);
`;

function openDatabase(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);

  const stmt = {
    insertRun: db.prepare(`INSERT INTO runs (task_id, title, params_json, status, started_at, log_path, parent_run_id, resume_scope)
      VALUES (?, ?, ?, 'running', ?, ?, ?, ?)`),
    updateRunProgress: db.prepare('UPDATE runs SET progress_json = ?, bytes_json = ? WHERE id = ?'),
    updateRunStatus: db.prepare('UPDATE runs SET status = ? WHERE id = ?'),
    finishRun: db.prepare('UPDATE runs SET status = ?, finished_at = ?, summary_json = ?, bytes_json = ?, progress_json = ?, error = ? WHERE id = ?'),
    getRun: db.prepare('SELECT * FROM runs WHERE id = ?'),
    insertItem: db.prepare('INSERT INTO run_items (run_id, ts, status, stage, source, target, detail, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    itemCounts: db.prepare('SELECT status, COUNT(*) AS count FROM run_items WHERE run_id = ? GROUP BY status'),
    insertArtifact: db.prepare('INSERT INTO run_artifacts (run_id, label, kind, path, created_at) VALUES (?, ?, ?, ?, ?)'),
    listArtifacts: db.prepare('SELECT * FROM run_artifacts WHERE run_id = ? ORDER BY id'),
    insertCheckpoint: db.prepare('INSERT OR IGNORE INTO checkpoints (scope, key, run_id, ts) VALUES (?, ?, ?, ?)'),
    loadCheckpoints: db.prepare('SELECT key FROM checkpoints WHERE scope = ?'),
    countCheckpoints: db.prepare('SELECT COUNT(*) AS count FROM checkpoints WHERE scope = ?'),
    clearCheckpoints: db.prepare('DELETE FROM checkpoints WHERE scope = ?'),
    listEnvs: db.prepare('SELECT * FROM environments ORDER BY name'),
    getEnv: db.prepare('SELECT * FROM environments WHERE id = ?'),
    insertEnv: db.prepare('INSERT INTO environments (name, url, auth_type, username, secret, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    updateEnv: db.prepare('UPDATE environments SET name = ?, url = ?, auth_type = ?, username = ?, secret = ?, notes = ?, updated_at = ? WHERE id = ?'),
    deleteEnv: db.prepare('DELETE FROM environments WHERE id = ?'),
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  };

  function transaction(fn) {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    raw: db,
    transaction,

    // Execucoes que ficaram "running" (app fechado/crash) viram "interrupted"
    markInterruptedRuns() {
      return db.prepare("UPDATE runs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?) WHERE status = 'running'").run(Date.now()).changes;
    },

    createRun({ taskId, title, params, logPath, parentRunId = null, resumeScope = null }) {
      const info = stmt.insertRun.run(taskId, title, JSON.stringify(params), Date.now(), logPath, parentRunId, resumeScope);
      return Number(info.lastInsertRowid);
    },

    saveProgress(runId, progress, bytes) {
      stmt.updateRunProgress.run(JSON.stringify(progress ?? null), JSON.stringify(bytes ?? null), runId);
    },

    setRunStatus(runId, status) {
      stmt.updateRunStatus.run(status, runId);
    },

    finishRun(runId, { status, summary, bytes, progress, error }) {
      stmt.finishRun.run(status, Date.now(), JSON.stringify(summary ?? null), JSON.stringify(bytes ?? null), JSON.stringify(progress ?? null), error ?? null, runId);
    },

    getRun(runId) {
      return stmt.getRun.get(runId) || null;
    },

    listRuns({ taskId, status, search, limit = 50, offset = 0 } = {}) {
      const where = [];
      const args = [];
      if (taskId) { where.push('task_id = ?'); args.push(taskId); }
      if (status) { where.push('status = ?'); args.push(status); }
      if (search) { where.push('(title LIKE ? OR params_json LIKE ? OR CAST(id AS TEXT) = ?)'); args.push(`%${search}%`, `%${search}%`, search.replace(/^#/, '')); }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT id, task_id, title, status, started_at, finished_at, progress_json, summary_json, error, parent_run_id
        FROM runs ${clause} ORDER BY started_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
      const { total } = db.prepare(`SELECT COUNT(*) AS total FROM runs ${clause}`).get(...args);
      return { rows, total };
    },

    deleteRun(runId) {
      db.prepare('DELETE FROM runs WHERE id = ?').run(runId);
    },

    insertItems(runId, items) {
      if (!items.length) return;
      transaction(() => {
        for (const item of items) {
          stmt.insertItem.run(runId, item.t, item.status, item.stage ?? null, item.source ?? null, item.target ?? null, item.detail ?? null, item.data ? JSON.stringify(item.data) : null);
        }
      });
    },

    listItems(runId, { status, search, limit = 200, offset = 0 } = {}) {
      const where = ['run_id = ?'];
      const args = [runId];
      if (status) { where.push('status = ?'); args.push(status); }
      if (search) { where.push('(source LIKE ? OR target LIKE ? OR detail LIKE ?)'); args.push(`%${search}%`, `%${search}%`, `%${search}%`); }
      const clause = where.join(' AND ');
      const rows = db.prepare(`SELECT id, ts, status, stage, source, target, detail, data_json FROM run_items WHERE ${clause} ORDER BY id LIMIT ? OFFSET ?`).all(...args, limit, offset);
      const { total } = db.prepare(`SELECT COUNT(*) AS total FROM run_items WHERE ${clause}`).get(...args);
      return { rows, total };
    },

    itemCounts(runId) {
      const counts = {};
      for (const row of stmt.itemCounts.all(runId)) counts[row.status] = row.count;
      return counts;
    },

    addArtifact(runId, { label, kind, path }) {
      stmt.insertArtifact.run(runId, label, kind, path, Date.now());
    },

    listArtifacts(runId) {
      return stmt.listArtifacts.all(runId);
    },

    listArtifactsByKind(kinds, limit = 30) {
      if (!kinds.length) return [];
      const placeholders = kinds.map(() => '?').join(',');
      return db.prepare(`SELECT a.*, r.task_id, r.title AS run_title FROM run_artifacts a JOIN runs r ON r.id = a.run_id
        WHERE a.kind IN (${placeholders}) ORDER BY a.created_at DESC LIMIT ?`).all(...kinds, limit);
    },

    addCheckpoints(scope, keys, runId) {
      if (!scope || !keys.length) return;
      const now = Date.now();
      transaction(() => {
        for (const key of keys) stmt.insertCheckpoint.run(scope, key, runId, now);
      });
    },

    loadCheckpoints(scope) {
      if (!scope) return [];
      return stmt.loadCheckpoints.all(scope).map((row) => row.key);
    },

    countCheckpoints(scope) {
      return scope ? stmt.countCheckpoints.get(scope).count : 0;
    },

    clearCheckpoints(scope) {
      return stmt.clearCheckpoints.run(scope).changes;
    },

    listCheckpointScopes() {
      return db.prepare('SELECT scope, COUNT(*) AS count, MAX(ts) AS last_ts FROM checkpoints GROUP BY scope ORDER BY last_ts DESC').all();
    },

    listEnvs() {
      return stmt.listEnvs.all();
    },

    getEnv(id) {
      return stmt.getEnv.get(id) || null;
    },

    saveEnv({ id, name, url, authType, username, secret, notes }) {
      const now = Date.now();
      if (id) {
        stmt.updateEnv.run(name, url, authType, username ?? null, secret ?? null, notes ?? null, now, id);
        return id;
      }
      return Number(stmt.insertEnv.run(name, url, authType, username ?? null, secret ?? null, notes ?? null, now, now).lastInsertRowid);
    },

    deleteEnv(id) {
      stmt.deleteEnv.run(id);
    },

    getSetting(key, fallback = null) {
      const row = stmt.getSetting.get(key);
      return row ? JSON.parse(row.value) : fallback;
    },

    setSetting(key, value) {
      stmt.setSetting.run(key, JSON.stringify(value));
    },

    stats() {
      return db.prepare(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
        SUM(CASE WHEN status = 'warning' THEN 1 ELSE 0 END) AS warning,
        SUM(CASE WHEN status IN ('failed','interrupted') THEN 1 ELSE 0 END) AS failed
        FROM runs`).get();
    }
  };
}

module.exports = { openDatabase };
