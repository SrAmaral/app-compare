import { useState } from 'preact/hooks';
import { html, api, navigate, useAsync, fmtDateTime, fmtDuration, fmtNumber, envExpiry, useActiveRuns, STATUS } from '../lib.js';
import { StatusPill, ProgressTrack, Empty } from '../components/common.js';

function summaryText(run) {
  const cards = run.summary?.cards;
  if (cards?.length) return cards.filter((card) => card.value > 0).slice(0, 4).map((card) => `${fmtNumber(card.value)} ${card.label.toLowerCase()}`).join(', ');
  const counters = run.progress?.counters;
  if (counters) return Object.entries(counters).slice(0, 4).map(([key, value]) => `${fmtNumber(value)} ${key.replace(/_/g, ' ')}`).join(', ');
  return '';
}

export function RunsTable({ rows, tasks }) {
  const taskName = (id) => tasks.find((task) => task.id === id)?.name || id;
  return html`
    <div class="table-wrap">
      <table class="table table-runs">
        <thead><tr><th>#</th><th>Tarefa</th><th>Status</th><th>Início</th><th>Duração</th><th>Resultado</th></tr></thead>
        <tbody>
          ${rows.map((run) => html`
            <tr key=${run.id} class="clickable" tabIndex="0" onClick=${() => navigate({ view: 'run', runId: run.id })} onKeyDown=${(event) => event.key === 'Enter' && navigate({ view: 'run', runId: run.id })}>
              <td class="num muted">${run.id}</td>
              <td>
                <div>${taskName(run.taskId)}</div>
                <div class="muted cell-path" title=${run.title}>${run.title}</div>
              </td>
              <td><${StatusPill} status=${run.status} /></td>
              <td class="num">${fmtDateTime(run.startedAt)}</td>
              <td class="num">${run.finishedAt ? fmtDuration(run.finishedAt - run.startedAt) : '–'}</td>
              <td class="muted">${summaryText(run)}</td>
            </tr>`)}
        </tbody>
      </table>
    </div>`;
}

export function History({ tasks }) {
  const [filter, setFilter] = useState({ taskId: '', status: '', search: '' });
  const [page, setPage] = useState(0);
  const pageSize = 50;
  const { data, loading, reload } = useAsync(
    () => api.runs.list({ taskId: filter.taskId || undefined, status: filter.status || undefined, search: filter.search || undefined, limit: pageSize, offset: page * pageSize }),
    [filter.taskId, filter.status, filter.search, page]
  );
  const pages = data ? Math.max(1, Math.ceil(data.total / pageSize)) : 1;
  const update = (key) => (event) => { setFilter({ ...filter, [key]: event.currentTarget.value }); setPage(0); };

  return html`
    <div class="page">
      <header class="page-head">
        <h1>Histórico</h1>
        <p class="lede">Todas as execuções, com parâmetros, itens processados e caminho do log.</p>
      </header>
      <div class="filters">
        <select value=${filter.taskId} onChange=${update('taskId')} aria-label="Filtrar por tarefa">
          <option value="">Todas as tarefas</option>
          ${tasks.map((task) => html`<option value=${task.id}>${task.name}</option>`)}
        </select>
        <select value=${filter.status} onChange=${update('status')} aria-label="Filtrar por status">
          <option value="">Todos os status</option>
          ${Object.entries(STATUS).map(([key, meta]) => html`<option value=${key}>${meta.label}</option>`)}
        </select>
        <input type="search" placeholder="Buscar por caminho, arquivo ou #id" value=${filter.search} onInput=${update('search')} />
        <button type="button" class="btn btn-quiet" onClick=${reload}>Atualizar</button>
      </div>
      ${loading && !data ? html`<div class="loading">Carregando…</div>`
        : data?.rows.length ? html`<${RunsTable} rows=${data.rows} tasks=${tasks} />`
        : html`<${Empty} title="Nenhuma execução encontrada.">Ajuste os filtros ou comece uma nova execução.<//>`}
      ${pages > 1 && html`
        <div class="pager">
          <button type="button" class="btn btn-small" disabled=${page === 0} onClick=${() => setPage(page - 1)}>Anterior</button>
          <span class="num">Página ${page + 1} de ${pages} (${fmtNumber(data?.total)} execuções)</span>
          <button type="button" class="btn btn-small" disabled=${page + 1 >= pages} onClick=${() => setPage(page + 1)}>Próxima</button>
        </div>`}
    </div>`;
}

export function Dashboard({ tasks, envs }) {
  const active = useActiveRuns();
  const recent = useAsync(() => api.runs.list({ limit: 8 }), [active.length]);
  const taskName = (id) => tasks.find((task) => task.id === id)?.name || id;
  const expiring = envs.map((env) => ({ env, expiry: envExpiry(env) })).filter(({ expiry, env }) => !env.hasSecret || (expiry && expiry.tone !== 'ok'));

  return html`
    <div class="page">
      <header class="page-head">
        <h1>Painel</h1>
      </header>

      ${envs.length === 0 && html`
        <div class="notice tone-warning">
          <span>Cadastre os ambientes AEM (ou importe o .env dos scripts antigos) para começar.</span>
          <button type="button" class="btn btn-small" onClick=${() => navigate({ view: 'envs' })}>Ir para ambientes</button>
        </div>`}

      ${expiring.map(({ env, expiry }) => html`
        <div class=${`notice tone-${env.hasSecret ? expiry.tone : 'danger'}`} key=${env.id}>
          <span><strong>${env.name}</strong>: ${env.hasSecret ? expiry.text : 'sem credencial'}.</span>
          <button type="button" class="btn btn-small" onClick=${() => navigate({ view: 'envs', editId: env.id })}>${env.authType === 'service' ? 'Atualizar credencial' : 'Atualizar token'}</button>
        </div>`)}

      <section class="block">
        <h2>Em andamento</h2>
        ${active.length === 0
          ? html`<p class="muted">Nada rodando agora. <button type="button" class="link" onClick=${() => navigate({ view: 'new' })}>Começar uma execução</button></p>`
          : html`
            <ul class="active-list">
              ${active.map((run) => html`
                <li key=${run.runId}>
                  <button type="button" class="active-run" onClick=${() => navigate({ view: 'run', runId: run.runId })}>
                    <div class="row-inline">
                      <span class="run-id num">#${run.runId}</span>
                      <strong>${taskName(run.taskId)}</strong>
                      ${run.authRequest && html`<span class="pill tone-danger">aguardando token</span>`}
                      <span class="muted grow cell-path">${run.title}</span>
                      <span class="num muted">${fmtDuration(Date.now() - run.startedAt)}</span>
                    </div>
                    <${ProgressTrack} progress=${run.progress} status=${run.status} />
                  </button>
                </li>`)}
            </ul>`}
      </section>

      <section class="block">
        <div class="block-head">
          <h2>Recentes</h2>
          <button type="button" class="link" onClick=${() => navigate({ view: 'history' })}>Ver histórico completo</button>
        </div>
        ${recent.data?.rows.length
          ? html`<${RunsTable} rows=${recent.data.rows} tasks=${tasks} />`
          : html`<p class="muted">Nenhuma execução registrada ainda.</p>`}
      </section>
    </div>`;
}
