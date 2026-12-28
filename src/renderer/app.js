import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { html, api, navigate, setNavigator, toast, useActiveRuns } from './lib.js';
import { Toasts } from './components/common.js';
import { Dashboard, History } from './views/history.js';
import { TaskCatalog, NewRunForm } from './views/new-run.js';
import { RunView } from './views/run-view.js';
import { Environments } from './views/environments.js';
import { Settings } from './views/settings.js';

const NAV = [
  { view: 'dashboard', label: 'Painel' },
  { view: 'new', label: 'Nova execução' },
  { view: 'history', label: 'Histórico' },
  { view: 'envs', label: 'Ambientes' },
  { view: 'settings', label: 'Dados e retomada' }
];

function Sidebar({ route, tasks }) {
  const active = useActiveRuns();
  const taskName = (id) => tasks.find((task) => task.id === id)?.name || id;

  return html`
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true" />
        <span>AEM Migrator</span>
      </div>
      <nav class="nav">
        ${NAV.map((item) => html`
          <button type="button" key=${item.view} class=${route.view === item.view ? 'on' : ''} aria-current=${route.view === item.view ? 'page' : undefined} onClick=${() => navigate({ view: item.view })}>
            ${item.label}
          </button>`)}
      </nav>
      ${active.length > 0 && html`
        <div class="side-runs">
          <h2>Rodando agora</h2>
          ${active.map((run) => {
            const progress = run.progress;
            const fraction = progress?.total ? Math.min(1, progress.done / progress.total) : null;
            return html`
              <button type="button" key=${run.runId} class=${`side-run ${route.view === 'run' && route.runId === run.runId ? 'on' : ''} ${run.authRequest ? 'needs-auth' : ''}`} onClick=${() => navigate({ view: 'run', runId: run.runId })}>
                <span class="side-run-title"><span class="num">#${run.runId}</span> ${taskName(run.taskId)}</span>
                <span class="side-run-phase">${run.authRequest ? 'Aguardando token' : progress?.phaseLabel || 'Iniciando'}${fraction !== null ? `, ${Math.floor(fraction * 100)}%` : ''}</span>
                <span class="side-run-bar"><span style=${{ width: fraction !== null ? `${fraction * 100}%` : '30%' }} class=${fraction === null ? 'indeterminate' : ''} /></span>
              </button>`;
          })}
        </div>`}
    </aside>`;
}

function App() {
  const [route, setRoute] = useState({ view: 'dashboard' });
  const [tasks, setTasks] = useState([]);
  const [envs, setEnvs] = useState([]);

  const reloadEnvs = () => api.envs.list().then(setEnvs).catch((error) => toast(error.message, 'danger'));

  useEffect(() => {
    setNavigator((next) => {
      setRoute(next);
      document.querySelector('.main')?.scrollTo(0, 0);
    });
    api.tasks.list().then(setTasks);
    reloadEnvs();
    const offNotice = api.app.onNotice((message) => toast(message, 'warning'));
    const offFinish = api.runs.onFinished(({ runId, status }) => {
      const tone = status === 'success' ? 'success' : status === 'warning' ? 'warning' : 'danger';
      const label = { success: 'concluída', warning: 'concluída com falhas', failed: 'falhou', stopped: 'parada', interrupted: 'interrompida' }[status] || status;
      toast(`Execução #${runId} ${label}`, tone);
      reloadEnvs();
    });
    return () => { offNotice(); offFinish(); };
  }, []);

  let content = null;
  if (!tasks.length) {
    content = html`<div class="page"><div class="loading">Carregando…</div></div>`;
  } else if (route.view === 'new' && route.taskId) {
    const task = tasks.find((t) => t.id === route.taskId);
    content = task ? html`<${NewRunForm} key=${`${task.id}-${JSON.stringify(route.prefill || null)}`} task=${task} prefill=${route.prefill} envs=${envs} />` : null;
  } else if (route.view === 'new') {
    content = html`<${TaskCatalog} tasks=${tasks} />`;
  } else if (route.view === 'run') {
    content = html`<${RunView} key=${route.runId} runId=${route.runId} tasks=${tasks} envs=${envs} />`;
  } else if (route.view === 'history') {
    content = html`<${History} tasks=${tasks} />`;
  } else if (route.view === 'envs') {
    content = html`<${Environments} envs=${envs} reloadEnvs=${reloadEnvs} editId=${route.editId} />`;
  } else if (route.view === 'settings') {
    content = html`<${Settings} />`;
  } else {
    content = html`<${Dashboard} tasks=${tasks} envs=${envs} />`;
  }

  return html`
    <div class="shell">
      <${Sidebar} route=${route} tasks=${tasks} />
      <main class="main">${content}</main>
      <${Toasts} />
    </div>`;
}

render(html`<${App} />`, document.getElementById('root'));
