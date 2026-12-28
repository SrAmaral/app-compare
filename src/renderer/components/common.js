import { useEffect, useState } from 'preact/hooks';
import { html, STATUS, ITEM_STATUS, fmtNumber, onToast } from '../lib.js';

export function StatusPill({ status, item = false }) {
  const meta = (item ? ITEM_STATUS : STATUS)[status] || { label: status, tone: 'muted' };
  return html`<span class=${`pill tone-${meta.tone}`}>${status === 'running' && html`<i class="pulse" />`}${meta.label}</span>`;
}

// Trilho de etapas: cada etapa e um segmento; a etapa atual enche conforme done/total
export function ProgressTrack({ progress, status, compact = false }) {
  if (!progress) return html`<div class="track track-empty">Aguardando o primeiro relatório de progresso…</div>`;
  const steps = progress.steps?.length ? progress.steps : [{ key: progress.phase, label: progress.phaseLabel || progress.phase }];
  const currentIndex = Math.max(0, steps.findIndex((step) => step.key === progress.phase));
  const finished = status && status !== 'running';
  const fraction = progress.total ? Math.min(1, (progress.done || 0) / progress.total) : null;

  return html`
    <div class=${`track ${compact ? 'track-compact' : ''}`}>
      ${steps.map((step, index) => {
        let state = index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'todo';
        if (finished && status === 'success') state = 'done';
        const fill = state === 'done' ? 1 : state === 'current' ? (fraction ?? null) : 0;
        return html`
          <div class=${`track-step is-${state}`} key=${step.key}>
            <div class="track-bar">
              ${fill === null && state === 'current' && !finished
                ? html`<div class="track-fill indeterminate" />`
                : html`<div class="track-fill" style=${{ width: `${(fill ?? 0) * 100}%` }} />`}
            </div>
            ${!compact && html`
              <div class="track-label">
                <span>${step.label}</span>
                ${state === 'current' && progress.total != null && html`<span class="num">${fmtNumber(progress.done || 0)} / ${fmtNumber(progress.total)}</span>`}
                ${state === 'current' && progress.total == null && progress.done > 0 && html`<span class="num">${fmtNumber(progress.done)}</span>`}
              </div>`}
          </div>`;
      })}
    </div>`;
}

const COUNTER_TONES = {
  copiados: 'success', enviados: 'success', criados: 'success', excluidas: 'success', presentes: 'success', baixados: 'success', assets: 'success',
  falhas: 'danger', erros: 'danger', falha_download: 'danger', falha_upload: 'danger', ausentes_locais: 'warning', faltantes: 'warning',
  iguais: 'success', divergentes: 'warning', novos: 'warning', avisos: 'warning', publicados: 'success',
  fonte_de_verdade: 'success', pode_apagar: 'warning', nao_apagar: 'danger', revisar: 'warning', bloqueados: 'warning', excluidos: 'success', despublicados: 'success', ainda_no_publish: 'danger', fantasmas_no_publish: 'danger'
};

const COUNTER_LABELS = {
  ja_existiam: 'já existiam', falha_download: 'falhas de download', falha_upload: 'falhas de upload', ausentes_locais: 'ausentes locais',
  excluidas: 'excluídas', nao_encontradas: 'não encontradas', pastas_mapeadas: 'pastas mapeadas', assets_mapeados: 'assets mapeados',
  pilha: 'pastas na fila', so_no_aem: 'só no AEM', faltam_limite: 'faltam (limite)', copiados: 'copiados', ignorados: 'ignorados', reutilizados: 'reutilizados',
  com_data_no_nome: 'presentes com _d= no nome', nao_verificados: 'não verificados',
  publicados: 'publicados', falha_publicacao: 'falhas de publicação', na_fila_publicacao: 'aguardando publicação',
  assets_verificados: 'assets verificados', ja_publicados: 'já publicados', nao_publicados: 'não publicados',
  em_processamento: 'em processamento', nao_encontrados: 'não encontrados',
  pastas_inexistentes: 'pastas inexistentes', pastas_com_erro: 'pastas com erro',
  assets_no_aem: 'assets no AEM', duplicado_com_e_sem_data: 'duplicado com e sem _d=', duplicado_datas_diferentes: 'duplicado datas diferentes',
  em_outra_pasta: 'em outra pasta', fora_da_planilha: 'fora da planilha', faltante: 'faltantes',
  bloqueados: 'bloqueados (segurança)', no_publish_antes: 'no publish antes', ainda_no_publish: 'ainda no publish (não excluídos)', fantasmas_no_publish: 'fantasmas no publish', despublicados: 'despublicados', excluidos: 'excluídos', publicados_antes: 'publicados antes',
  fonte_de_verdade: 'fonte de verdade', pode_apagar: 'pode apagar', nao_apagar: 'não apagar (duplicado no banco)', revisar: 'revisar',
  copias_a_mais: 'cópias a mais', bytes_pode_apagar: 'bytes que podem ser liberados',
  grupos_duplicado_na_carga: 'grupos criados na carga', grupos_duplicado_no_banco: 'grupos duplicados no banco',
  grupos_banco_e_carga: 'grupos banco e carga', grupos_fora_do_banco: 'grupos fora do banco'
};

export function Counters({ counters }) {
  const entries = Object.entries(counters || {});
  if (!entries.length) return null;
  return html`
    <dl class="counters">
      ${entries.map(([key, value]) => html`
        <div class=${`counter tone-${value > 0 ? (COUNTER_TONES[key] || 'plain') : 'plain'}`} key=${key}>
          <dt>${COUNTER_LABELS[key] || key.replace(/_/g, ' ')}</dt>
          <dd class="num">${fmtNumber(value)}</dd>
        </div>`)}
    </dl>`;
}

export function Modal({ title, children, onClose, actions, wide = false }) {
  useEffect(() => {
    const onKey = (event) => event.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return html`
    <div class="modal-backdrop" onClick=${(event) => event.target === event.currentTarget && onClose?.()}>
      <div class=${`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label=${title}>
        <header><h2>${title}</h2></header>
        <div class="modal-body">${children}</div>
        ${actions && html`<footer>${actions}</footer>`}
      </div>
    </div>`;
}

export function Toasts() {
  const [items, setItems] = useState([]);
  useEffect(() => onToast((item) => {
    setItems((current) => [...current, item]);
    setTimeout(() => setItems((current) => current.filter((entry) => entry.id !== item.id)), item.tone === 'danger' ? 8000 : 4000);
  }), []);
  return html`<div class="toasts" aria-live="polite">${items.map((item) => html`<div class=${`toast tone-${item.tone}`} key=${item.id}>${item.message}</div>`)}</div>`;
}

export function Empty({ title, children }) {
  return html`<div class="empty"><strong>${title}</strong>${children && html`<div>${children}</div>`}</div>`;
}
