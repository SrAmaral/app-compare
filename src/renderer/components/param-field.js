import { useEffect, useState } from 'preact/hooks';
import { html, api, basename, envExpiry, fmtRelative } from '../lib.js';

function pickPath(field, multiple = false) {
  return api.dialog.open({
    title: field.label,
    folder: field.type === 'folder',
    multiple,
    filters: field.filters
  });
}

function onDropPath(event, callback) {
  event.preventDefault();
  const files = Array.from(event.dataTransfer?.files || []);
  const paths = files.map((file) => api.pathForFile(file)).filter(Boolean);
  if (paths.length) callback(paths);
}

function ArtifactPicker({ kinds, onPick }) {
  const [artifacts, setArtifacts] = useState([]);
  useEffect(() => {
    api.artifacts.byKind(kinds).then(setArtifacts).catch(() => setArtifacts([]));
  }, [kinds.join(',')]);
  if (!artifacts.length) return null;
  return html`
    <select class="artifact-picker" value="" onChange=${(event) => { if (event.currentTarget.value) onPick(event.currentTarget.value); }}>
      <option value="">Usar arquivo gerado por uma execução…</option>
      ${artifacts.map((artifact) => html`<option value=${artifact.path}>#${artifact.run_id} ${artifact.label}, ${fmtRelative(artifact.created_at)}</option>`)}
    </select>`;
}

export function ParamField({ field, value, error, envs, onChange }) {
  const id = `field-${field.key}`;
  let control;

  switch (field.type) {
    case 'env': {
      const selected = envs.find((env) => env.id === Number(value));
      const expiry = envExpiry(selected);
      control = html`
        <div class="row-inline">
          <select id=${id} value=${value ?? ''} onChange=${(event) => onChange(event.currentTarget.value ? Number(event.currentTarget.value) : null)}>
            <option value="">Selecione…</option>
            ${envs.map((env) => html`<option value=${env.id}>${env.name} (${env.url.replace(/^https?:\/\//, '')})</option>`)}
          </select>
          ${expiry && html`<span class=${`hint tone-${expiry.tone}`}>${expiry.text}</span>`}
          ${selected && !selected.hasSecret && html`<span class="hint tone-danger">sem credencial</span>`}
        </div>`;
      break;
    }
    case 'boolean':
      control = html`
        <label class="check">
          <input id=${id} type="checkbox" checked=${Boolean(value)} onChange=${(event) => onChange(event.currentTarget.checked)} />
          <span>${field.label}</span>
        </label>`;
      break;
    case 'select':
      control = html`
        <select id=${id} value=${value ?? ''} onChange=${(event) => onChange(event.currentTarget.value)}>
          ${field.options.map((option) => html`<option value=${option.value}>${option.label}</option>`)}
        </select>`;
      break;
    case 'number':
      control = html`<input id=${id} class="input-narrow num" type="number" min=${field.min} value=${value ?? ''} onInput=${(event) => onChange(event.currentTarget.value)} />`;
      break;
    case 'list':
      control = html`<textarea id=${id} rows="3" spellcheck="false" value=${Array.isArray(value) ? value.join('\n') : (value || '')} onInput=${(event) => onChange(event.currentTarget.value.split('\n'))} placeholder="Um caminho por linha" />`;
      break;
    case 'file':
    case 'folder':
      control = html`
        <div class="stack-tight">
          <div class="row-inline" onDragOver=${(event) => event.preventDefault()} onDrop=${(event) => onDropPath(event, (paths) => onChange(paths[0]))}>
            <input id=${id} class="mono grow" type="text" spellcheck="false" value=${value || ''} placeholder=${field.type === 'folder' ? 'Escolha ou arraste uma pasta' : 'Escolha ou arraste um arquivo'} onInput=${(event) => onChange(event.currentTarget.value)} />
            <button type="button" class="btn" onClick=${async () => { const paths = await pickPath(field); if (paths?.[0]) onChange(paths[0]); }}>Escolher</button>
          </div>
          ${field.artifactKinds && html`<${ArtifactPicker} kinds=${field.artifactKinds} onPick=${onChange} />`}
        </div>`;
      break;
    case 'files': {
      const list = Array.isArray(value) ? value : (value ? [value] : []);
      control = html`
        <div class="stack-tight" onDragOver=${(event) => event.preventDefault()} onDrop=${(event) => onDropPath(event, (paths) => onChange([...list, ...paths]))}>
          ${list.map((file, index) => html`
            <div class="file-chip" key=${file}>
              <span class="mono" title=${file}>${basename(file)}</span>
              <button type="button" class="btn-icon" aria-label=${`Remover ${basename(file)}`} onClick=${() => onChange(list.filter((_, i) => i !== index))}>×</button>
            </div>`)}
          <div class="row-inline">
            <button type="button" class="btn" onClick=${async () => { const paths = await pickPath(field, true); if (paths) onChange([...list, ...paths.filter((p) => !list.includes(p))]); }}>${list.length ? 'Adicionar mais arquivos' : 'Adicionar arquivos'}</button>
            <span class="hint muted">Escolha vários com ⌘ + clique na janela, ou clique de novo para somar.</span>
          </div>
          ${field.artifactKinds && html`<${ArtifactPicker} kinds=${field.artifactKinds} onPick=${(picked) => { if (!list.includes(picked)) onChange([...list, picked]); }} />`}
        </div>`;
      break;
    }
    default:
      control = html`<input id=${id} class=${field.type === 'damPath' ? 'mono' : ''} type="text" spellcheck="false" value=${value ?? ''} placeholder=${field.placeholder || ''} onInput=${(event) => onChange(event.currentTarget.value)} />`;
  }

  return html`
    <div class=${`field ${error ? 'has-error' : ''}`}>
      ${field.type !== 'boolean' && html`<label for=${id}>${field.label}${field.required && html`<span class="req" aria-label="obrigatório">*</span>`}</label>`}
      ${control}
      ${field.help && html`<div class="help">${field.help}</div>`}
      ${error && html`<div class="error-text">${error}</div>`}
    </div>`;
}
