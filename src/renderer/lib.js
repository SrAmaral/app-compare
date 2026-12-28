import { h } from 'preact';
import { useEffect, useState, useRef } from 'preact/hooks';
import htm from 'htm';

export const html = htm.bind(h);
export const api = window.api;

// ─── Formatadores ───────────────────────────────────────────────────────────

const numberFormat = new Intl.NumberFormat('pt-BR');
export const fmtNumber = (value) => (value === null || value === undefined ? '–' : numberFormat.format(value));

export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '–';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

export function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exponent).toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`;
}

const dateTimeFormat = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const timeFormat = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const fmtDateTime = (ts) => (ts ? dateTimeFormat.format(new Date(ts)) : '–');
export const fmtTime = (ts) => (ts ? timeFormat.format(new Date(ts)) : '');

export function fmtRelative(ts) {
  if (!ts) return '–';
  const diff = Date.now() - ts;
  if (diff < 60000) return 'agora';
  if (diff < 3600000) return `há ${Math.floor(diff / 60000)} min`;
  if (diff < 86400000) return `há ${Math.floor(diff / 3600000)} h`;
  return fmtDateTime(ts);
}

export function fmtExpiry(expiresAt) {
  if (!expiresAt) return null;
  const diff = expiresAt - Date.now();
  if (diff <= 0) return { tone: 'danger', text: 'token expirado' };
  const hours = diff / 3600000;
  if (hours < 2) return { tone: 'warning', text: `expira em ${Math.max(1, Math.round(diff / 60000))} min` };
  if (hours < 48) return { tone: hours < 6 ? 'warning' : 'ok', text: `expira em ${Math.round(hours)} h` };
  return { tone: 'ok', text: `expira em ${Math.round(hours / 24)} dias` };
}

const dateFormat = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
export const fmtDate = (ts) => (ts ? dateFormat.format(new Date(ts)) : '–');

// Validade da credencial do ambiente: token (horas) ou credencial de servico (certificado, ~1 ano)
export function envExpiry(env) {
  if (!env) return null;
  if (env.authType !== 'service') return fmtExpiry(env.expiresAt);
  if (!env.expiresAt) return null;
  const diff = env.expiresAt - Date.now();
  if (diff <= 0) return { tone: 'danger', text: 'credencial de serviço expirada' };
  const days = Math.floor(diff / 86400000);
  if (days < 30) return { tone: days < 7 ? 'danger' : 'warning', text: `credencial de serviço expira em ${days} dia${days === 1 ? '' : 's'}` };
  return { tone: 'ok', text: `credencial válida até ${fmtDate(env.expiresAt)}` };
}

export const STATUS = {
  running: { label: 'Em andamento', tone: 'running' },
  success: { label: 'Concluída', tone: 'success' },
  warning: { label: 'Concluída com falhas', tone: 'warning' },
  failed: { label: 'Falhou', tone: 'danger' },
  stopped: { label: 'Parada', tone: 'muted' },
  interrupted: { label: 'Interrompida', tone: 'danger' }
};

export const ITEM_STATUS = {
  success: { label: 'Sucesso', tone: 'success' },
  skipped: { label: 'Ignorado', tone: 'muted' },
  failed: { label: 'Falha', tone: 'danger' },
  missing: { label: 'Faltante', tone: 'warning' },
  pending: { label: 'Não publicado', tone: 'warning' },
  duplicate: { label: 'Duplicado', tone: 'warning' },
  diff: { label: 'Divergente', tone: 'warning' },
  extra: { label: 'Fora da planilha', tone: 'muted' },
  truth: { label: 'Fonte de verdade', tone: 'success' },
  deletable: { label: 'Pode apagar', tone: 'warning' },
  protected: { label: 'Não apagar', tone: 'danger' },
  info: { label: 'Info', tone: 'muted' }
};

// ─── Store de execucoes ao vivo ─────────────────────────────────────────────
// Recebe os eventos do processo principal desde a abertura do app e guarda o
// estado + buffer de log de cada execucao ativa.

const MAX_LIVE_LOGS = 20000;
const live = new Map();
const listeners = new Set();

function emit(runId) {
  for (const listener of listeners) listener(runId);
}

export const liveStore = {
  get: (runId) => live.get(runId) || null,
  all: () => Array.from(live.values()).map((entry) => entry.snapshot),
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  ingest(update) {
    let entry = live.get(update.runId);
    if (!entry) {
      entry = { snapshot: null, logs: [], samples: [], version: 0 };
      live.set(update.runId, entry);
    }
    const { logs, ...snapshot } = update;
    entry.snapshot = { ...entry.snapshot, ...snapshot };
    if (logs?.length) {
      entry.logs.push(...logs);
      if (entry.logs.length > MAX_LIVE_LOGS) entry.logs.splice(0, entry.logs.length - MAX_LIVE_LOGS);
    }
    const progress = snapshot.progress;
    if (progress && typeof progress.done === 'number') {
      entry.samples.push({ t: Date.now(), done: progress.done, phase: progress.phase });
      const cutoff = Date.now() - 60000;
      while (entry.samples.length > 2 && entry.samples[0].t < cutoff) entry.samples.shift();
    }
    entry.version += 1;
    emit(update.runId);
  }
};

api.runs.onUpdate((update) => liveStore.ingest(update));

export function useLiveRun(runId) {
  const [, setVersion] = useState(0);
  useEffect(() => liveStore.subscribe((changed) => {
    if (changed === runId) setVersion((v) => v + 1);
  }), [runId]);
  return liveStore.get(runId);
}

export function useActiveRuns() {
  const [runs, setRuns] = useState([]);
  useEffect(() => {
    let mounted = true;
    const refresh = () => api.runs.active().then((list) => mounted && setRuns(list)).catch(() => {});
    refresh();
    const offStart = api.runs.onStarted(refresh);
    const offFinish = api.runs.onFinished(refresh);
    const offLive = liveStore.subscribe(() => {
      setRuns((current) => current.map((run) => {
        const entry = liveStore.get(run.runId);
        return entry?.snapshot ? { ...run, ...entry.snapshot } : run;
      }));
    });
    return () => { mounted = false; offStart(); offFinish(); offLive(); };
  }, []);
  return runs.filter((run) => run.status === 'running');
}

// Taxa (itens/s) e ETA a partir das amostras recentes da fase atual
export function computeRate(entry) {
  const progress = entry?.snapshot?.progress;
  if (!progress || !entry.samples.length) return null;
  const samples = entry.samples.filter((sample) => sample.phase === progress.phase);
  if (samples.length < 2) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const seconds = (last.t - first.t) / 1000;
  if (seconds < 3) return null;
  const rate = (last.done - first.done) / seconds;
  const remaining = progress.total ? progress.total - progress.done : null;
  return { rate, eta: rate > 0 && remaining !== null ? (remaining / rate) * 1000 : null };
}

// ─── Hooks utilitarios ──────────────────────────────────────────────────────

export function useAsync(fn, deps) {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const counter = useRef(0);
  const reload = () => {
    const id = ++counter.current;
    setState((current) => ({ ...current, loading: true }));
    Promise.resolve()
      .then(fn)
      .then((data) => id === counter.current && setState({ loading: false, data, error: null }))
      .catch((error) => id === counter.current && setState({ loading: false, data: null, error }));
  };
  useEffect(reload, deps);
  return { ...state, reload };
}

export function useInterval(callback, ms) {
  const saved = useRef(callback);
  saved.current = callback;
  useEffect(() => {
    const id = setInterval(() => saved.current(), ms);
    return () => clearInterval(id);
  }, [ms]);
}

// ─── Toasts ─────────────────────────────────────────────────────────────────

const toastListeners = new Set();
export function toast(message, tone = 'info') {
  for (const listener of toastListeners) listener({ id: Math.random(), message, tone });
}
export function onToast(listener) {
  toastListeners.add(listener);
  return () => toastListeners.delete(listener);
}

// ─── Navegacao ──────────────────────────────────────────────────────────────

let navigateImpl = () => {};
export const setNavigator = (fn) => { navigateImpl = fn; };
export const navigate = (route) => navigateImpl(route);

// Campo com showIf: { outroCampo: valor | [valores] } so aparece quando a condicao bate
export function isFieldVisible(field, values) {
  if (!field.showIf) return true;
  return Object.entries(field.showIf).every(([key, expected]) => (Array.isArray(expected) ? expected.includes(values?.[key]) : values?.[key] === expected));
}

export function basename(filePath) {
  return String(filePath || '').split(/[\\/]/).pop();
}
