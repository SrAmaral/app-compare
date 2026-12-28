import { useEffect, useState } from 'preact/hooks';
import { html, api, toast, envExpiry, fmtRelative, fmtDateTime, basename } from '../lib.js';
import { Empty } from '../components/common.js';

const EMPTY_FORM = { id: null, name: '', url: '', authType: 'token', username: '', secret: '', secretFile: '', notes: '' };

const AUTH_LABELS = {
  token: 'Token (Bearer)',
  service: 'Credencial de serviço',
  basic: 'Usuário e senha'
};

function EnvForm({ initial, onSaved, onCancel }) {
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const set = (key) => (event) => setForm({ ...form, [key]: event.currentTarget.value });
  const editing = Boolean(form.id);
  const keepsSecret = editing && initial.hasSecret && initial.authType === form.authType;

  async function pickJson() {
    const paths = await api.dialog.open({ title: 'JSON da credencial de serviço', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (paths?.[0]) setForm({ ...form, secretFile: paths[0], secret: '' });
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    try {
      await api.envs.save(form);
      toast(`Ambiente ${form.name} salvo`, 'success');
      onSaved();
    } catch (error) {
      toast(error.message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return html`
    <form class="form env-form" onSubmit=${save}>
      <h2>${editing ? `Editar ${initial.name}` : 'Novo ambiente'}</h2>
      <div class="field"><label for="env-name">Nome</label><input id="env-name" type="text" value=${form.name} onInput=${set('name')} placeholder="DEV, PROD, Stage…" /></div>
      <div class="field"><label for="env-url">URL do author</label><input id="env-url" class="mono" type="url" value=${form.url} onInput=${set('url')} placeholder="https://author-pXXXX-eXXXX.adobeaemcloud.com" /></div>
      <div class="field">
        <label for="env-auth">Autenticação</label>
        <select id="env-auth" value=${form.authType} onChange=${set('authType')}>
          <option value="service">Credencial de serviço (vale 1 ano)</option>
          <option value="token">Token de desenvolvimento (vale 24 h)</option>
          <option value="basic">Usuário e senha (local/on-prem)</option>
        </select>
      </div>

      ${form.authType === 'service' && html`
        <div class="field">
          <label for="env-secret">JSON da credencial de serviço</label>
          <div class="row-inline">
            <button type="button" class="btn" onClick=${pickJson}>Carregar arquivo .json</button>
            ${form.secretFile && html`<span class="mono muted" title=${form.secretFile}>${basename(form.secretFile)}</span>`}
          </div>
          ${!form.secretFile && html`
            <textarea id="env-secret" class="mono" rows="6" spellcheck="false" value=${form.secret} onInput=${set('secret')}
              placeholder=${keepsSecret ? 'Deixe vazio para manter a credencial atual' : 'Ou cole aqui o JSON: { "ok": true, "integration": { "id", "org", "privateKey", "publicKey", "technicalAccount": { "clientId", "clientSecret" } ... } }'} />`}
          <div class="help">
            Developer Console do ambiente, aba Integrations, Service Credentials: gere a credencial e baixe o JSON.
            O app usa id, org, privateKey e technicalAccount (clientId e clientSecret) para gerar tokens de 24 h sozinho,
            inclusive no meio de uma execução, até o certificado vencer (1 ano). A conta técnica precisa de permissão no AEM.
          </div>
        </div>`}

      ${form.authType === 'basic' && html`<div class="field"><label for="env-user">Usuário</label><input id="env-user" type="text" value=${form.username} onInput=${set('username')} /></div>`}

      ${form.authType !== 'service' && html`
        <div class="field">
          <label for="env-secret">${form.authType === 'token' ? 'Token' : 'Senha'}</label>
          <textarea id="env-secret" class="mono" rows=${form.authType === 'token' ? 4 : 1} spellcheck="false" value=${form.secret} onInput=${set('secret')}
            placeholder=${keepsSecret ? 'Deixe vazio para manter o atual' : ''} />
        </div>`}

      <div class="help">Credenciais ficam criptografadas com o Keychain do macOS e nunca aparecem no log.</div>
      <div class="form-actions">
        <button type="submit" class="btn btn-primary" disabled=${busy}>${busy ? 'Salvando…' : 'Salvar ambiente'}</button>
        <button type="button" class="btn btn-quiet" onClick=${onCancel}>Cancelar</button>
      </div>
    </form>`;
}

export function Environments({ envs, reloadEnvs, editId }) {
  const [editing, setEditing] = useState(null);
  const [tests, setTests] = useState({});

  useEffect(() => {
    if (editId) {
      const env = envs.find((item) => item.id === editId);
      if (env) setEditing({ ...EMPTY_FORM, ...env, secret: '', secretFile: '' });
    }
  }, [editId, envs.length]);

  async function test(env) {
    setTests({ ...tests, [env.id]: { pending: true } });
    const result = await api.envs.test(env.id).catch((error) => ({ ok: false, message: error.message }));
    setTests((current) => ({ ...current, [env.id]: result }));
    if (env.authType === 'service') reloadEnvs();
  }

  async function copyToken(env) {
    try {
      const { expiresAt } = await api.envs.copyToken(env.id, true);
      toast(`Token de ${env.name} gerado e copiado. Válido até ${fmtDateTime(expiresAt)}.`, 'success');
      reloadEnvs();
    } catch (error) {
      toast(error.message, 'danger');
    }
  }

  async function remove(env) {
    if (!confirm(`Remover o ambiente ${env.name}? Execuções antigas continuam no histórico.`)) return;
    await api.envs.remove(env.id);
    toast(`Ambiente ${env.name} removido`);
    reloadEnvs();
  }

  async function importDotEnv() {
    try {
      const imported = await api.envs.importDotEnv();
      if (imported === null) return;
      toast(imported.length ? `Importados: ${imported.join(', ')}` : 'Nenhuma variável AEM_*_URL encontrada no arquivo.', imported.length ? 'success' : 'warning');
      reloadEnvs();
    } catch (error) {
      toast(error.message, 'danger');
    }
  }

  return html`
    <div class="page">
      <header class="page-head">
        <h1>Ambientes</h1>
        <p class="lede">Instâncias AEM usadas pelas tarefas. Com credencial de serviço o token é renovado sozinho; com token manual, a execução pausa e pede um novo quando ele expira.</p>
      </header>
      <div class="row-inline">
        <button type="button" class="btn btn-primary" onClick=${() => setEditing({ ...EMPTY_FORM, authType: 'service' })}>Novo ambiente</button>
        <button type="button" class="btn" onClick=${importDotEnv}>Importar .env dos scripts antigos</button>
      </div>

      <div class="env-layout">
        <div class="env-list">
          ${envs.length === 0 && html`<${Empty} title="Nenhum ambiente cadastrado.">Importe o .env (AEM_URL, AEM_DEV_*, AEM_PROD_*) ou cadastre manualmente.<//>`}
          ${envs.map((env) => {
            const expiry = envExpiry(env);
            const result = tests[env.id];
            return html`
              <article class="env" key=${env.id}>
                <div class="env-main">
                  <h3>${env.name}</h3>
                  <div class="mono muted">${env.url}</div>
                  <div class="row-inline env-tags">
                    <span>${env.authType === 'basic' ? `Usuário ${env.username || ''}` : AUTH_LABELS[env.authType]}</span>
                    ${!env.hasSecret && html`<span class="tone-danger">sem credencial</span>`}
                    ${expiry && html`<span class=${`tone-${expiry.tone}`}>${expiry.text}</span>`}
                    ${env.service?.tokenExpiresAt && html`<span>token atual válido até ${fmtDateTime(env.service.tokenExpiresAt)}</span>`}
                    ${env.hasSecret && !env.encrypted && html`<span class="tone-warning">sem criptografia</span>`}
                    <span class="muted">alterado ${fmtRelative(env.updatedAt)}</span>
                  </div>
                  ${env.service && html`<div class="mono muted env-account" title=${`org ${env.service.org}`}>${env.service.technicalAccountId}</div>`}
                  ${env.secretError && html`<div class="test-result tone-danger">Credencial ilegível: ${env.secretError}</div>`}
                  ${result && html`<div class=${`test-result tone-${result.pending ? 'muted' : result.ok ? 'success' : 'danger'}`}>${result.pending ? 'Testando…' : `${result.message}${result.ms ? ` (${result.ms} ms)` : ''}`}</div>`}
                </div>
                <div class="env-actions">
                  <button type="button" class="btn btn-small" onClick=${() => test(env)}>Testar conexão</button>
                  ${env.authType === 'service' && env.hasSecret && html`<button type="button" class="btn btn-small" onClick=${() => copyToken(env)}>Gerar e copiar token</button>`}
                  <button type="button" class="btn btn-small" onClick=${() => setEditing({ ...EMPTY_FORM, ...env, secret: '', secretFile: '' })}>Editar</button>
                  <button type="button" class="btn btn-small btn-quiet" onClick=${() => remove(env)}>Remover</button>
                </div>
              </article>`;
          })}
        </div>
        ${editing && html`<${EnvForm} key=${editing.id || 'new'} initial=${editing} onCancel=${() => setEditing(null)} onSaved=${() => { setEditing(null); reloadEnvs(); }} />`}
      </div>
    </div>`;
}
