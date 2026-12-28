import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { html, fmtTime, fmtNumber, api } from '../lib.js';

const ROW_HEIGHT = 20;
const OVERSCAN = 30;
const LEVELS = [
  { key: 'debug', label: 'Detalhe' },
  { key: 'info', label: 'Info' },
  { key: 'warn', label: 'Avisos' },
  { key: 'error', label: 'Erros' }
];

/**
 * Visualizador de log com rolagem virtual (so renderiza as linhas visiveis),
 * filtro por nivel, busca e rolagem automatica enquanto estiver no fim.
 */
export function LogViewer({ entries, version, logPath, truncated }) {
  const [levels, setLevels] = useState({ debug: false, info: true, warn: true, error: true });
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(400);
  const viewport = useRef(null);

  const counts = useMemo(() => {
    const result = { debug: 0, info: 0, warn: 0, error: 0 };
    for (const entry of entries) result[entry.l] = (result[entry.l] || 0) + 1;
    return result;
  }, [entries, version, entries.length]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter((entry) => (levels[entry.l] ?? true) && (!needle || entry.m.toLowerCase().includes(needle)));
  }, [entries, version, entries.length, levels, query]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return undefined;
    const observer = new ResizeObserver(() => setHeight(element.clientHeight));
    observer.observe(element);
    setHeight(element.clientHeight);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (follow && viewport.current) {
      viewport.current.scrollTop = viewport.current.scrollHeight;
      setScrollTop(viewport.current.scrollTop);
    }
  }, [filtered.length, follow, height]);

  function onScroll(event) {
    const element = event.currentTarget;
    setScrollTop(element.scrollTop);
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < ROW_HEIGHT * 2;
    if (atBottom !== follow) setFollow(atBottom);
  }

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(filtered.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN);
  const visible = filtered.slice(start, end);

  return html`
    <div class="log">
      <div class="log-toolbar">
        <div class="seg" role="group" aria-label="Níveis de log">
          ${LEVELS.map((level) => html`
            <button
              type="button"
              class=${`seg-btn lvl-${level.key} ${levels[level.key] ? 'on' : ''}`}
              aria-pressed=${levels[level.key]}
              onClick=${() => setLevels({ ...levels, [level.key]: !levels[level.key] })}
            >${level.label} <span class="num">${fmtNumber(counts[level.key] || 0)}</span></button>`)}
        </div>
        <input class="log-search" type="search" placeholder="Filtrar log" value=${query} onInput=${(event) => setQuery(event.currentTarget.value)} />
        <span class="spacer" />
        ${!follow && html`<button type="button" class="btn btn-small" onClick=${() => setFollow(true)}>Ir para o fim</button>`}
        ${logPath && html`<button type="button" class="btn btn-small btn-quiet" onClick=${() => api.shell.open(logPath)}>Abrir .log</button>`}
      </div>
      ${truncated && html`<div class="log-note">Mostrando só as últimas linhas. O log completo está no arquivo .log.</div>`}
      <div class="log-viewport" ref=${viewport} onScroll=${onScroll} tabIndex="0">
        <div style=${{ height: `${filtered.length * ROW_HEIGHT}px`, position: 'relative' }}>
          <div style=${{ transform: `translateY(${start * ROW_HEIGHT}px)` }}>
            ${visible.map((entry, index) => html`
              <div class=${`log-row lvl-${entry.l} ${entry.k === 'section' ? 'is-section' : ''}`} key=${start + index} title=${entry.m}>
                <span class="log-ts">${fmtTime(entry.t)}</span>
                <span class="log-lvl">${entry.l === 'debug' ? '·' : entry.l === 'info' ? '' : entry.l === 'warn' ? 'aviso' : 'erro'}</span>
                <span class="log-msg">${entry.m}</span>
              </div>`)}
          </div>
        </div>
        ${filtered.length === 0 && html`<div class="log-empty">${entries.length ? 'Nenhuma linha com esses filtros.' : 'Sem linhas de log ainda.'}</div>`}
      </div>
    </div>`;
}
