'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const oldSite = require('../src/core/old-site');
const { _internals: { compareFunds, nameCompare, SITUATION, REASON } } = require('../src/tasks/site-antigo-cfs');

const PAGE = `
<form method="post" action="./ShareholdersInformation.aspx" id="form1">
<input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="abc&#43;1" />
<input name="txtFund175" type="text" maxlength="255" id="txtFund175" />
<select name="ddlItemsCount175" id="ddlItemsCount175"><option selected="selected" value="20">20</option><option value="200">200</option></select>
<span>P&#225;gina:</span> <input name="txtCurrentPageUp175" value="1" /> de <span id="lblTotal">13</span>
<a onclick="javascript: changeValue(2,1296);" id="rptFunds175_lnkBtn175_0" title="CNPJ: 40.897.052/0001-27" href="javascript:__doPostBack(&#39;x&#39;,&#39;&#39;)"> FUNDO   BEMAIS &#8211; RESP</a>
<a onclick="javascript: changeValue(2,14);" id="rptFunds175_lnkBtn175_1" title="CNPJ: 53.076.671/0001-00" href="#">GAVEA</a>
</form>`;

test('site antigo: le fundos, campos do formulario e total de paginas', () => {
  assert.deepEqual(oldSite.fundsOf(PAGE), [
    { id: '1296', cnpj: '40897052000127', nome: 'FUNDO BEMAIS – RESP' },
    { id: '14', cnpj: '53076671000100', nome: 'GAVEA' }
  ]);
  const fields = oldSite.formFields(PAGE);
  assert.equal(fields.__VIEWSTATE, 'abc+1');
  assert.equal(fields.ddlItemsCount175, '20');
  assert.equal(fields.txtFund175, '');
  assert.equal(oldSite.totalPages(PAGE), 13);
});

const fragment = (name, master, replication = 'Activate') => ({
  path: `/content/dam/banco-bradesco/bradesco-bem-dtvm/content-fragments/fundos/${name}`,
  title: master.title || name,
  model: '/conf/banco-bradesco/settings/dam/cfm/models/bem-dtvm-fundos',
  replication,
  master
});

test('compara site antigo com CFs ativos e publicados', () => {
  const old = [
    { id: '1', cnpj: '11111111000111', nome: 'FUNDO UM' },
    { id: '2', cnpj: '22222222000122', nome: 'FUNDO DOIS' },
    { id: '3', cnpj: '33333333000133', nome: 'FUNDO TRES' },
    { id: '4', cnpj: '44444444000144', nome: 'FUNDO QUATRO' },
    { id: '5', cnpj: '55555555000155', nome: 'FUNDO CINCO' },
    { id: '6', cnpj: '66666666000166', nome: 'FUNDO SEIS' },
    { id: '6', cnpj: '66666666000166', nome: 'FUNDO SEIS' }
  ];
  const fragments = [
    fragment('1', { fundoId: '1', cnpj: '11.111.111/0001-11', nome: '<p>FUNDO UM</p>', status: true }),
    fragment('2', { fundoId: '2', cnpj: '22222222000122', nome: '<p>FUNDO DOIS</p>', status: false }),
    fragment('3', { fundoId: '3', cnpj: '33333333000133', nome: '<p>FUNDO TRES</p>', status: true }, 'Deactivate'),
    fragment('4-copia', { fundoId: '904', cnpj: '44444444000144', nome: '<p>FUNDO QUATRO</p>', status: true }),
    fragment('5', { fundoId: '5', cnpj: '55555555000155', nome: '<p>OUTRO NOME</p>', status: 'true' }),
    fragment('7', { fundoId: '7', cnpj: '77777777000177', nome: '<p>SO NO NOVO</p>', status: true }),
    fragment('8', { fundoId: '8', cnpj: '88888888000188', nome: '<p>INATIVO SO NO AEM</p>', status: false })
  ];
  const { rows } = compareFunds(old, fragments);
  const by = (id) => rows.find((row) => (row.old ? row.old.id : row.cf.key) === id);

  assert.equal(rows.length, 7);
  assert.equal(by('1').situation, SITUATION.both);
  assert.equal(by('1').sameName, 'sim');
  assert.equal(by('1').sameCnpj, 'sim');
  assert.equal(by('2').reason, REASON.inactive);
  assert.equal(by('3').reason, REASON.unpublished);
  assert.equal(by('4').situation, SITUATION.both);
  assert.equal(by('4').matchedBy, 'cnpj');
  assert.equal(by('5').sameName, 'nao');
  assert.equal(by('6').reason, REASON.noCf);
  assert.equal(by('7').situation, SITUATION.onlyNew);
  assert.equal(rows.filter((row) => row.cf?.key === '8').length, 0);
  assert.equal(rows[0].situation, SITUATION.onlyOld);
});

test('CF repetido do mesmo fundo: usa o visivel e lista o outro', () => {
  const { rows } = compareFunds(
    [{ id: '9', cnpj: '99999999000199', nome: 'NOVE' }],
    [
      fragment('9-velho', { fundoId: '9', cnpj: '99999999000199', nome: 'NOVE', status: false }),
      fragment('9', { fundoId: '9', cnpj: '99999999000199', nome: 'NOVE', status: true })
    ]
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].situation, SITUATION.both);
  assert.match(rows[0].cf.fragment.path, /fundos\/9$/);
  assert.equal(rows[0].extraCfs.length, 1);
});

test('nome: acento/pontuacao e corte de 100 caracteres', () => {
  assert.equal(nameCompare('GÁVEA – FIF', 'GAVEA - FIF'), 'so_acento_pontuacao');
  const long = 'FUNDO DE INVESTIMENTO FINANCEIRO CLASSE DE INVESTIMENTO MULTIMERCADO CREDITO PRIVADO RESPONSABILIDADE LIMITADA';
  assert.equal(nameCompare(long.slice(0, 100), long), 'cortado_100');
  assert.equal(nameCompare('A', 'B'), 'nao');
});

test('site-antigo-cfs: task le o site antigo paginado e os CFs do AEM', async () => {
  const http = require('http');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const sync = require('../src/core/cf-sync');
  const { createMockAem } = require('./mock-aem');
  const { createRuntime } = require('../src/worker/runtime');
  const { getTask } = require('../src/tasks');
  const { normalizeParams } = require('../src/core/params');

  const link = (id, cnpj, name) => `<a onclick="javascript: changeValue(2,${id});" title="CNPJ: ${cnpj}" href="#">${name}</a>`;
  const page = (number, links) => `<form><input type="hidden" name="__VIEWSTATE" value="p${number}" /><select name="ddlItemsCount175"><option selected="selected" value="200">200</option></select><span>Página:</span> ${number} de <span>2</span>${links.join('')}</form>`;
  const posts = [];
  const site = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const form = new URLSearchParams(body);
      if (req.method === 'POST') posts.push({ target: form.get('__EVENTTARGET'), viewstate: form.get('__VIEWSTATE'), cookie: req.headers.cookie });
      res.setHeader('Set-Cookie', 'ASP.NET_SessionId=s1; path=/; HttpOnly');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (form.get('__EVENTTARGET') === 'btnNextUp175') res.end(page(2, [link(3, '33.333.333/0001-33', 'FUNDO TRES')]));
      else res.end(page(1, [link(1, '11.111.111/0001-11', 'FUNDO UM'), link(2, '22.222.222/0001-22', 'FUNDO DOIS')]));
    });
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));

  const aem = createMockAem();
  const fund = (name, master) => aem.addFragment(`${sync.CF_ROOT}/fundos/${name}`, { model: `${sync.MODELS_ROOT}/bem-dtvm-fundos`, title: master.nome, master });
  fund('1', { fundoId: '1', nome: '<p>FUNDO UM</p>', cnpj: '11111111000111', status: true });
  fund('2', { fundoId: '2', nome: '<p>FUNDO DOIS</p>', cnpj: '22222222000122', status: false });
  fund('4', { fundoId: '4', nome: '<p>FUNDO QUATRO</p>', cnpj: '44444444000144', status: true });
  for (const name of ['1', '2', '4']) aem.published.set(`${sync.CF_ROOT}/fundos/${name}`, { cmd: 'Activate', state: 'processed', at: Date.now() });
  await aem.start();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-migrator-site-'));
  const dirs = { reports: path.join(tmp, 'reports'), downloads: path.join(tmp, 'downloads'), data: tmp };
  fs.mkdirSync(dirs.reports, { recursive: true });
  try {
    const task = getTask('site-antigo-cfs');
    const { params, errors } = normalizeParams(task.params, { env: 1, oldSiteUrl: `http://127.0.0.1:${site.address().port}/backend/ShareholdersInformation.aspx` });
    assert.deepEqual(errors, {});
    const messages = [];
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const ctx = createRuntime({
      send: (message) => { messages.push(message); if (message.type === 'done') resolveDone(message); },
      start: { runId: 1, taskId: task.id, params, envs: { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } }, dirs, completed: [] }
    });
    const result = await task.run(ctx, params);
    ctx.finish({ status: result.outcome, error: null });
    const final = await done;
    assert.equal(final.status, 'warning');
    assert.deepEqual(posts.map((post) => post.target), ['ddlItemsCount175', 'btnNextUp175']);
    assert.equal(posts[1].viewstate, 'p1', 'postback com o viewstate da pagina anterior');
    assert.match(posts[0].cookie, /ASP\.NET_SessionId=s1/);

    const artifacts = messages.filter((m) => m.type === 'batch').flatMap((b) => b.artifacts);
    const report = fs.readFileSync(artifacts.find((a) => /um fundo por linha/.test(a.label)).path, 'utf8');
    assert.match(report, /so_no_site_antigo,cf_inativo,2,/);
    assert.match(report, /so_no_site_antigo,sem_cf,3,/);
    assert.match(report, /so_no_site_novo,nao_listado_no_site_antigo,4,/);
    assert.match(report, /nos_dois,,1,11\.111\.111\/0001-11,FUNDO UM,.*,sim,sim,/);
    const summary = fs.readFileSync(artifacts.find((a) => a.label === 'Resumo').path, 'utf8');
    assert.match(summary, /fundos_site_antigo,3/);
    assert.match(summary, /nos_dois,1/);
  } finally {
    await aem.stop();
    await new Promise((resolve) => site.close(resolve));
  }
});
