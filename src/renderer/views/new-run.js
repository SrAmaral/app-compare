import { useEffect, useMemo, useState } from 'preact/hooks';
import { html, api, navigate, toast, fmtNumber, isFieldVisible } from '../lib.js';
import { ParamField } from '../components/param-field.js';
import { Modal } from '../components/common.js';

function initialValues(task, envs, prefill) {
  const values = {};
  for (const field of task.params) {
    if (prefill && prefill[field.key] !== undefined) {
      values[field.key] = prefill[field.key];
    } else if (field.type === 'env') {
      const preferred = field.preferName && envs.find((env) => env.name.toUpperCase().includes(field.preferName));
      values[field.key] = preferred ? preferred.id : (envs.length === 1 ? envs[0].id : null);
    } else if (field.default !== undefined) {
      values[field.key] = field.default;
    } else {
      values[field.key] = field.type === 'boolean' ? false : field.type === 'files' ? [] : '';
    }
  }
  return values;
}

export function TaskCatalog({ tasks }) {
  const groups = useMemo(() => {
    const map = new Map();
    for (const task of tasks) {
      if (!map.has(task.category)) map.set(task.category, []);
      map.get(task.category).push(task);
    }
    return Array.from(map.entries());
  }, [tasks]);

  return html`
    <div class="page">
      <header class="page-head">
        <h1>Nova execução</h1>
        <p class="lede">Escolha o que rodar. Cada execução fica no histórico com log, itens processados e relatórios.</p>
      </header>
      ${groups.map(([category, list]) => html`
        <section class="catalog-group" key=${category}>
          <h2>${category}</h2>
          <div class="catalog">
            ${list.map((task) => html`
              <button type="button" class=${`catalog-item ${task.danger ? 'is-danger' : ''}`} key=${task.id} onClick=${() => navigate({ view: 'new', taskId: task.id })}>
                <strong>${task.name}</strong>
                <span>${task.description}</span>
                ${task.legacy && html`<small>Substitui ${task.legacy}</small>`}
              </button>`)}
          </div>
        </section>`)}
    </div>`;
}

export function NewRunForm({ task, prefill, envs }) {
  const [values, setValues] = useState(() => initialValues(task, envs, prefill));
  const [errors, setErrors] = useState({});
  const [showAdvanced, setShowAdvanced] = useState(Boolean(prefill));
  const [resume, setResume] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmText, setConfirmText] = useState('');

  useEffect(() => { setValues(initialValues(task, envs, prefill)); }, [task.id, prefill, envs.length]);

  // Mostra quantos itens ja estao registrados para retomada com estes parametros
  useEffect(() => {
    const timer = setTimeout(() => {
      api.runs.validate(task.id, values).then((result) => setResume(result.resume)).catch(() => setResume(null));
    }, 400);
    return () => clearTimeout(timer);
  }, [task.id, JSON.stringify(values)]);

  const basic = task.params.filter((field) => !field.advanced && isFieldVisible(field, values));
  const advanced = task.params.filter((field) => field.advanced && isFieldVisible(field, values));
  const needsTypedConfirmation = task.danger && values.dryRun === false;
  const confirmTarget = task.confirm?.phrase || values.folderPath || '';

  const set = (key) => (value) => {
    setValues((current) => ({ ...current, [key]: value }));
    if (errors[key]) setErrors((current) => ({ ...current, [key]: undefined }));
  };

  async function start() {
    setBusy(true);
    try {
      const { errors: found } = await api.runs.validate(task.id, values);
      if (Object.keys(found).length) {
        setErrors(found);
        if (advanced.some((field) => found[field.key])) setShowAdvanced(true);
        return;
      }
      if (needsTypedConfirmation && !confirming) {
        setConfirming(true);
        return;
      }
      const runId = await api.runs.start(task.id, values);
      toast(`Execução #${runId} iniciada`, 'success');
      navigate({ view: 'run', runId });
    } catch (error) {
      if (error.fields) setErrors(error.fields);
      toast(error.message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function clearResume() {
    await api.runs.clearResume(resume.scope);
    setResume({ ...resume, count: 0 });
    toast('Registro de retomada zerado. A próxima execução vai conferir tudo de novo.');
  }

  const renderField = (field) => html`
    <${ParamField} key=${field.key} field=${field} value=${values[field.key]} error=${errors[field.key]} envs=${envs} onChange=${set(field.key)} />`;

  return html`
    <div class="page page-form">
      <header class="page-head">
        <button type="button" class="back" onClick=${() => navigate({ view: 'new' })}>Todas as tarefas</button>
        <h1>${task.name}</h1>
        <p class="lede">${task.description}</p>
      </header>

      ${envs.length === 0 && html`
        <div class="notice tone-warning">
          Nenhum ambiente AEM cadastrado.
          <button type="button" class="btn btn-small" onClick=${() => navigate({ view: 'envs' })}>Cadastrar ambiente</button>
        </div>`}

      <form class="form" onSubmit=${(event) => { event.preventDefault(); start(); }}>
        ${basic.map(renderField)}

        ${advanced.length > 0 && html`
          <details class="advanced" open=${showAdvanced} onToggle=${(event) => setShowAdvanced(event.currentTarget.open)}>
            <summary>Opções avançadas</summary>
            ${advanced.map(renderField)}
          </details>`}

        ${resume && resume.count > 0 && html`
          <div class="notice">
            <span><strong class="num">${fmtNumber(resume.count)}</strong> itens já foram concluídos com estes parâmetros em execuções anteriores e serão pulados.</span>
            <button type="button" class="btn btn-small btn-quiet" onClick=${clearResume}>Zerar retomada</button>
          </div>`}

        <div class="form-actions">
          <button type="submit" class=${`btn btn-primary ${needsTypedConfirmation ? 'btn-danger' : ''}`} disabled=${busy}>
            ${busy ? 'Iniciando…' : needsTypedConfirmation ? (task.confirm?.button || 'Excluir pasta') : 'Iniciar execução'}
          </button>
        </div>
      </form>

      ${confirming && html`
        <${Modal}
          title="Confirmar exclusão"
          onClose=${() => { setConfirming(false); setConfirmText(''); }}
          actions=${html`
            <button type="button" class="btn" onClick=${() => { setConfirming(false); setConfirmText(''); }}>Cancelar</button>
            <button type="button" class="btn btn-primary btn-danger" disabled=${confirmText !== confirmTarget || busy} onClick=${start}>Excluir definitivamente</button>`}
        >
          ${task.confirm?.message
            ? html`<p>${task.confirm.message}</p>`
            : html`<p>Isto exclui <strong class="mono">${confirmTarget}</strong> e todas as subpastas e assets no ambiente selecionado. Não dá para desfazer.</p>`}
          <label class="field">
            <span>${task.confirm?.phrase ? html`Digite <strong class="mono">${confirmTarget}</strong> para confirmar` : 'Digite o caminho para confirmar'}</span>
            <input class="mono" type="text" spellcheck="false" value=${confirmText} onInput=${(event) => setConfirmText(event.currentTarget.value)} autoFocus />
          </label>
        <//>`}
    </div>`;
}
