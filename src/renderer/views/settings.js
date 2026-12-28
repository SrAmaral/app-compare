import { html, api, toast, useAsync, fmtNumber, fmtRelative } from '../lib.js';

export function Settings() {
  const info = useAsync(() => api.app.info(), []);
  const scopes = useAsync(() => api.runs.resumeScopes(), []);

  async function clear(scope) {
    if (!confirm('Zerar o registro de retomada? A próxima execução com esses parâmetros vai conferir todos os itens de novo.')) return;
    await api.runs.clearResume(scope);
    toast('Registro de retomada zerado');
    scopes.reload();
  }

  const paths = info.data?.paths;
  const rows = paths ? [
    ['Pasta de dados', paths.data],
    ['Logs (.log por execução)', paths.logs],
    ['Relatórios CSV', paths.reports],
    ['Downloads', paths.downloads],
    ['Banco de histórico (SQLite)', paths.database]
  ] : [];

  return html`
    <div class="page">
      <header class="page-head">
        <h1>Dados e retomada</h1>
        <p class="lede">Onde o app guarda logs, relatórios e o histórico. Para usar outra pasta, abra o app com a variável AEM_MIGRATOR_DATA.</p>
      </header>

      <section class="block">
        <h2>Pastas</h2>
        <dl class="params">
          ${rows.map(([label, target]) => html`
            <div key=${label}>
              <dt>${label}</dt>
              <dd class="row-inline"><span class="mono grow">${target}</span><button type="button" class="btn btn-small btn-quiet" onClick=${() => (label.includes('SQLite') ? api.shell.reveal(target) : api.shell.open(target))}>Abrir</button></dd>
            </div>`)}
        </dl>
      </section>

      <section class="block">
        <h2>Registros de retomada</h2>
        <p class="muted">Itens já concluídos por combinação de parâmetros. É o que permite parar uma cópia e continuar depois sem reenviar nada.</p>
        ${scopes.data?.length
          ? html`
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>Escopo</th><th>Itens</th><th>Última atualização</th><th /></tr></thead>
                <tbody>
                  ${scopes.data.map((scope) => html`
                    <tr key=${scope.scope}>
                      <td class="mono cell-path" title=${scope.scope}>${scope.scope.split('|').slice(1).join('  ⟶  ')}</td>
                      <td class="num">${fmtNumber(scope.count)}</td>
                      <td>${fmtRelative(scope.last_ts)}</td>
                      <td><button type="button" class="btn btn-small btn-quiet" onClick=${() => clear(scope.scope)}>Zerar</button></td>
                    </tr>`)}
                </tbody>
              </table>
            </div>`
          : html`<p class="muted">Nenhum registro ainda.</p>`}
      </section>

      ${info.data && html`
        <section class="block">
          <h2>Sobre</h2>
          <p class="muted num">AEM Migrator ${info.data.version}, Electron ${info.data.electron}, Node ${info.data.node}. ${fmtNumber(info.data.stats.total)} execuções registradas.</p>
        </section>`}
    </div>`;
}
