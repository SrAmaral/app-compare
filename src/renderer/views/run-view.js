import { useEffect, useState } from 'preact/hooks';
import { html, api, navigate, toast, useLiveRun, computeRate, fmtNumber, fmtDuration, fmtBytes, fmtDateTime, basename, useInterval, ITEM_STATUS, isFieldVisible } from '../lib.js';
import { StatusPill, ProgressTrack, Counters, Empty } from '../components/common.js';
import { LogViewer } from '../components/log-viewer.js';

function AuthPanel({ runId, request }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);

  const isService = request.authType === 'service';

  async function resolve(decision) {
    setBusy(true);
    try {
      const credentials = decision === 'updated' && !isService ? { token: token.trim() } : null;
      await api.runs.resolveAuth(runId, { envId: request.envId, decision, credentials });
      const message = decision !== 'updated'
        ? 'Execução retomada sem trocar a credencial.'
        : isService ? 'Novo token gerado. Execução retomada.' : 'Token salvo. Execução retomada.';
      toast(message, 'success');
      setToken('');
    } catch (error) {
      toast(error.message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return html`
    <section class="auth-panel" aria-live="assertive">
      <div>
        <h3>Execução pausada: credencial de ${request.envName} recusada</h3>
        <p>O AEM respondeu HTTP ${request.status} em <span class="mono">${request.operation}</span>.
          ${isService
            ? ' O token é gerado a partir da credencial de serviço.'
            : ' Gere um novo token no Developer Console, cole abaixo e a execução continua de onde parou.'}</p>
        ${request.error && html`<p><strong>${request.error}</strong></p>`}
      </div>
      ${isService
        ? html`
          <div class="row-inline">
            <button type="button" class="btn btn-primary" disabled=${busy} onClick=${() => resolve('updated')}>${busy ? 'Gerando…' : 'Gerar novo token e continuar'}</button>
            <button type="button" class="btn" onClick=${() => navigate({ view: 'envs', editId: request.envId })}>Trocar credencial de serviço</button>
          </div>`
        : html`
          <form class="row-inline" onSubmit=${(event) => { event.preventDefault(); if (token.trim()) resolve('updated'); }}>
            <input class="mono grow" type="password" placeholder="Novo token (Bearer)" value=${token} onInput=${(event) => setToken(event.currentTarget.value)} autoFocus />
            <button type="submit" class="btn btn-primary" disabled=${busy || !token.trim()}>Salvar token e continuar</button>
          </form>`}
      <div class="row-inline">
        <button type="button" class="btn btn-small btn-quiet" disabled=${busy} onClick=${() => resolve('ignore')}>Tratar esta resposta como erro</button>
        <button type="button" class="btn btn-small btn-quiet" disabled=${busy} onClick=${() => resolve('disable')}>Não pausar mais nesta execução</button>
      </div>
    </section>`;
}

function ItemsTab({ runId, counts, version }) {
  const [status, setStatus] = useState(counts.failed ? 'failed' : '');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [data, setData] = useState({ rows: [], total: 0 });
  const pageSize = 200;

  useEffect(() => {
    const timer = setTimeout(() => {
      api.runs.items(runId, { status: status || undefined, search: search || undefined, limit: pageSize, offset: page * pageSize }).then(setData).catch(() => {});
    }, 150);
    return () => clearTimeout(timer);
  }, [runId, status, search, page, version]);

  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const pages = Math.max(1, Math.ceil(data.total / pageSize));

  return html`
    <div class="items">
      <div class="items-toolbar">
        <div class="seg" role="group" aria-label="Filtrar por status">
          <button type="button" class=${`seg-btn ${status === '' ? 'on' : ''}`} onClick=${() => { setStatus(''); setPage(0); }}>Todos <span class="num">${fmtNumber(total)}</span></button>
          ${Object.entries(counts).map(([key, count]) => html`
            <button type="button" key=${key} class=${`seg-btn item-${ITEM_STATUS[key]?.tone || 'muted'} ${status === key ? 'on' : ''}`} onClick=${() => { setStatus(key); setPage(0); }}>
              ${ITEM_STATUS[key]?.label || key} <span class="num">${fmtNumber(count)}</span>
            </button>`)}
        </div>
        <input class="log-search" type="search" placeholder="Buscar caminho ou mensagem" value=${search} onInput=${(event) => { setSearch(event.currentTarget.value); setPage(0); }} />
      </div>
      ${data.rows.length === 0
        ? html`<${Empty} title=${total ? 'Nenhum item com esse filtro.' : 'Esta execução ainda não registrou itens.'} />`
        : html`
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>Status</th><th>Etapa</th><th>Origem</th><th>Destino</th><th>Detalhe</th></tr></thead>
              <tbody>
                ${data.rows.map((row) => html`
                  <tr key=${row.id}>
                    <td><span class=${`dot tone-${ITEM_STATUS[row.status]?.tone || 'muted'}`} />${ITEM_STATUS[row.status]?.label || row.status}</td>
                    <td>${row.stage || ''}</td>
                    <td class="mono cell-path path-tail" title=${row.source || ''}><bdi>${row.source || ''}</bdi></td>
                    <td class="mono cell-path path-tail" title=${row.target || ''}><bdi>${row.target || ''}</bdi></td>
                    <td class=${row.status === 'failed' ? 'cell-error' : ''} title=${row.detail || ''}>${row.detail || ''}</td>
                  </tr>`)}
              </tbody>
            </table>
          </div>
          ${pages > 1 && html`
            <div class="pager">
              <button type="button" class="btn btn-small" disabled=${page === 0} onClick=${() => setPage(page - 1)}>Anterior</button>
              <span class="num">Página ${page + 1} de ${pages}</span>
              <button type="button" class="btn btn-small" disabled=${page + 1 >= pages} onClick=${() => setPage(page + 1)}>Próxima</button>
            </div>`}`}
    </div>`;
}

function ArtifactsTab({ artifacts, tasks }) {
  if (!artifacts.length) return html`<${Empty} title="Nenhum arquivo gerado.">Relatórios CSV (falhas, inventários, faltantes) aparecem aqui quando a execução gera algum.<//>`;
  const consumers = (kind) => tasks.filter((task) => task.params.some((field) => field.artifactKinds?.includes(kind)));

  return html`
    <ul class="artifacts">
      ${artifacts.map((artifact) => html`
        <li key=${artifact.id}>
          <div>
            <strong>${artifact.label}</strong>
            <div class="mono muted" title=${artifact.path}>${basename(artifact.path)}</div>
          </div>
          <div class="row-inline">
            <button type="button" class="btn btn-small" onClick=${() => api.shell.open(artifact.path)}>Abrir</button>
            <button type="button" class="btn btn-small btn-quiet" onClick=${() => api.shell.reveal(artifact.path)}>Mostrar no Finder</button>
            ${consumers(artifact.kind).map((task) => {
              const field = task.params.find((f) => f.artifactKinds?.includes(artifact.kind));
              return html`<button type="button" key=${task.id} class="btn btn-small btn-accent" onClick=${() => navigate({ view: 'new', taskId: task.id, prefill: { [field.key]: artifact.path } })}>Usar em ${task.name}</button>`;
            })}
          </div>
        </li>`)}
    </ul>`;
}

function ParamsTab({ run, task, envs }) {
  return html`
    <dl class="params">
      ${task.params.filter((field) => isFieldVisible(field, run.params)).map((field) => {
        const value = run.params?.[field.key];
        let shown = value;
        if (field.type === 'env') shown = envs.find((env) => env.id === value)?.name || (value ? `#${value}` : '–');
        else if (field.type === 'boolean') shown = value ? 'sim' : 'não';
        else if (Array.isArray(value)) shown = value.length ? value.join('\n') : '–';
        else if (value === '' || value === null || value === undefined) shown = '–';
        return html`<div key=${field.key}><dt>${field.label}</dt><dd class=${['file', 'files', 'folder', 'damPath', 'list'].includes(field.type) ? 'mono' : ''}>${String(shown)}</dd></div>`;
      })}
    </dl>`;
}

export function RunView({ runId, tasks, envs }) {
  const [run, setRun] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('log');
  const [fileLog, setFileLog] = useState(null);
  const [, tick] = useState(0);
  const liveEntry = useLiveRun(runId);
  const live = liveEntry?.snapshot;
  const isRunning = (live?.status || run?.status) === 'running';

  function load() {
    api.runs.get(runId).then((data) => { setRun(data); setError(data ? null : 'Execução não encontrada.'); }).catch((err) => setError(err.message));
  }

  useEffect(() => { setRun(null); setFileLog(null); setTab('log'); load(); }, [runId]);

  // Sem buffer ao vivo (execucao antiga ou ja concluida): le o final do arquivo .log
  useEffect(() => {
    if (!run || liveEntry?.logs?.length) return;
    api.runs.log(runId, 8000).then(setFileLog).catch(() => setFileLog({ entries: [] }));
  }, [run?.id, run?.status]);

  // Recarrega dados persistidos quando a execucao termina ou gera arquivos
  useEffect(() => {
    if (live && (live.status !== 'running' || live.artifactsChanged)) load();
  }, [live?.status, live?.artifactsChanged]);

  useInterval(() => { if (isRunning) tick((n) => n + 1); }, 1000);

  if (error) return html`<div class="page"><${Empty} title=${error} /></div>`;
  if (!run) return html`<div class="page"><div class="loading">Carregando…</div></div>`;

  const task = tasks.find((t) => t.id === run.taskId) || { name: run.taskId, params: [] };
  const status = live?.status || run.status;
  const progress = live?.progress || run.progress;
  const bytes = live?.bytes || run.bytes;
  const summary = live?.summary || run.summary;
  const counts = { ...(run.itemCounts || {}), ...(live?.itemCounts || {}) };
  const finishedAt = live?.finishedAt || run.finishedAt;
  const elapsed = (finishedAt || Date.now()) - run.startedAt;
  const rate = isRunning ? computeRate(liveEntry) : null;
  const authRequest = live?.authRequest;
  const logEntries = liveEntry?.logs?.length ? liveEntry.logs : (fileLog?.entries || []);
  const failedCount = counts.failed || 0;

  async function stop(force) {
    if (force && !confirm('Forçar a parada encerra o processo imediatamente. Itens em andamento podem ficar pela metade. Continuar?')) return;
    await api.runs.stop(runId, force);
    toast(force ? 'Processo encerrado.' : 'Parada solicitada. Aguardando itens em andamento terminarem.');
  }

  async function retryFailed() {
    try {
      const newRunId = await api.runs.retryFailed(runId);
      toast(`Execução #${newRunId} iniciada com as ${fmtNumber(failedCount)} falhas`, 'success');
      navigate({ view: 'run', runId: newRunId });
    } catch (err) {
      toast(err.message, 'danger');
    }
  }

  return html`
    <div class="page page-run">
      <header class="run-head">
        <div class="run-title">
          <div class="row-inline">
            <span class="run-id num">#${run.id}</span>
            <${StatusPill} status=${status} />
            ${live?.stopRequested && isRunning && html`<span class="pill tone-warning">Parando…</span>`}
            ${run.parentRunId && html`<button type="button" class="link" onClick=${() => navigate({ view: 'run', runId: run.parentRunId })}>reexecução de #${run.parentRunId}</button>`}
          </div>
          <h1>${task.name}</h1>
          <p class="run-sub">${run.title}</p>
        </div>
        <div class="run-actions">
          ${isRunning && html`
            <button type="button" class="btn" disabled=${live?.stopRequested} onClick=${() => stop(false)}>Parar</button>
            <button type="button" class="btn btn-quiet" onClick=${() => stop(true)}>Forçar parada</button>`}
          ${!isRunning && task.canRetry && failedCount > 0 && html`<button type="button" class="btn btn-primary" onClick=${retryFailed}>Reexecutar ${fmtNumber(failedCount)} falhas</button>`}
          ${!isRunning && html`<button type="button" class="btn" onClick=${() => navigate({ view: 'new', taskId: run.taskId, prefill: run.params })}>Executar de novo</button>`}
        </div>
      </header>

      ${authRequest && html`<${AuthPanel} runId=${runId} request=${authRequest} />`}

      <section class="run-progress">
        <${ProgressTrack} progress=${progress} status=${status} />
        <div class="run-meta">
          <span>Início <strong class="num">${fmtDateTime(run.startedAt)}</strong></span>
          <span>Duração <strong class="num">${fmtDuration(elapsed)}</strong></span>
          ${rate && rate.rate > 0 && html`<span>Ritmo <strong class="num">${rate.rate >= 10 ? Math.round(rate.rate) : rate.rate.toFixed(1)}/s</strong></span>`}
          ${rate?.eta && html`<span>Faltam cerca de <strong class="num">${fmtDuration(rate.eta)}</strong></span>`}
          ${bytes && (bytes.up > 0 || bytes.down > 0) && html`<span>Transferido <strong class="num">${fmtBytes(bytes.down)} ↓ ${fmtBytes(bytes.up)} ↑</strong></span>`}
        </div>
        ${(isRunning || !summary?.cards) && html`<${Counters} counters=${progress?.counters} />`}
        ${run.error && !isRunning && html`<div class="notice tone-danger">${run.error}</div>`}
        ${summary?.cards && !isRunning && html`
          <dl class="summary">
            ${summary.cards.map((card) => html`<div class=${`tone-${card.tone || 'plain'}`} key=${card.label}><dt>${card.label}</dt><dd class="num">${fmtNumber(card.value)}</dd></div>`)}
          </dl>`}
      </section>

      <nav class="tabs" role="tablist">
        ${[
          ['log', 'Log'],
          ['items', `Itens${Object.keys(counts).length ? ` (${fmtNumber(Object.values(counts).reduce((a, b) => a + b, 0))})` : ''}`],
          ['artifacts', `Arquivos gerados${run.artifacts?.length ? ` (${run.artifacts.length})` : ''}`],
          ['params', 'Parâmetros']
        ].map(([key, label]) => html`<button type="button" role="tab" key=${key} aria-selected=${tab === key} class=${tab === key ? 'on' : ''} onClick=${() => setTab(key)}>${label}</button>`)}
      </nav>

      <div class="tab-body">
        ${tab === 'log' && html`<${LogViewer} entries=${logEntries} version=${liveEntry?.version || 0} logPath=${run.logPath} truncated=${!liveEntry?.logs?.length && fileLog?.truncated} />`}
        ${tab === 'items' && html`<${ItemsTab} runId=${runId} counts=${counts} version=${isRunning ? Math.floor(Date.now() / 3000) : 0} />`}
        ${tab === 'artifacts' && html`<${ArtifactsTab} artifacts=${run.artifacts || []} tasks=${tasks} />`}
        ${tab === 'params' && html`<${ParamsTab} run=${run} task=${task} envs=${envs} />`}
      </div>
    </div>`;
}
