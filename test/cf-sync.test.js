'use strict';

// Validar / Criar CFs (BEM DTVM) contra o AEM falso, com planilhas no formato da
// exportacao "Consulta das Bases - BEMDTVM" (textos, datas dd/MM/yyyy, True/False).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');

const { createMockAem } = require('./mock-aem');
const { createRuntime } = require('../src/worker/runtime');
const { getTask } = require('../src/tasks');
const { normalizeParams } = require('../src/core/params');
const sync = require('../src/core/cf-sync');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-migrator-cf-'));
const dirs = { reports: path.join(tmp, 'reports'), downloads: path.join(tmp, 'downloads'), data: tmp };
fs.mkdirSync(dirs.reports, { recursive: true });

const ROOT = sync.CF_ROOT;
const MODELS = sync.MODELS_ROOT;

async function runTask(taskId, rawParams, envs) {
  const task = getTask(taskId);
  const { params, errors } = normalizeParams(task.params, rawParams);
  assert.deepEqual(errors, {});
  const messages = [];
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const ctx = createRuntime({
    send: (message) => { messages.push(message); if (message.type === 'done') resolveDone(message); },
    start: { runId: 1, taskId, params, envs, dirs, completed: [] }
  });
  try {
    const result = (await task.run(ctx, params)) || {};
    ctx.finish({ status: result.outcome || 'success', error: result.error || null });
  } catch (error) {
    ctx.finish({ status: 'failed', error: error.message });
  }
  const final = await done;
  const batches = messages.filter((m) => m.type === 'batch');
  return { final, items: batches.flatMap((b) => b.items), logs: batches.flatMap((b) => b.logs), artifacts: batches.flatMap((b) => b.artifacts) };
}

function writeTable(folder, name, rows) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Sheet1');
  XLSX.writeFile(workbook, path.join(folder, `${name}_20261013220000.xlsx`));
}

const CNPJ_A = '52580782000189';
const CNPJ_B = '18422250000100';

function writeFixtures() {
  const folder = fs.mkdtempSync(path.join(tmp, 'tabelas-'));
  writeTable(folder, 'SBDIS_DISTRIBUTOR', [
    { DIS_N_ID: '102', DIS_C_CNPJ: '00066670000100', DIS_C_NAME: 'BEM DTVM LTDA.', DIS_C_ADDRESS: 'Cidade de Deus', DIS_C_ADDRESSNUMBER: 'sn', DIS_C_COMPLEMENT: 'Prédio Amarelo', DIS_C_DISTRICT: 'Vila Yara', DIS_C_CITY: 'Osasco', DIS_C_STATE: 'SP', DIS_C_CEP: '06029-900', DIS_C_SITEURL: 'www.bem.com.br', DIS_B_STATUS: 'True', DIS_D_CONTRACT: '02/09/2014 00:00:00', DIS_D_ENABLE: 'NULL', DIS_C_REASON: 'NULL' }
  ]);
  writeTable(folder, 'SBMNG_MANAGER', [{ MNG_N_ID: '1', MNG_C_CNPJ: '0', MNG_C_NAME: 'MONTE AZUL GESTÃO DE RECURSOS LTDA', MNG_B_STATUS: 'True' }]);
  writeTable(folder, 'SBAAG_AUTONOMOUS_AGENT', [
    { AAG_N_ID: '3', AAG_C_NAME: 'FIDUS INVEST AGENTE AUTÔNOMO LTDA', AAG_B_INDIVIDUAL: 'False', AAG_C_CNPJ: '07185199000119', AAG_C_ADDRESS: 'ESTRADA DA GÁVEA', AAG_C_ADDRESS_NUMBER: '712', AAG_C_STATE: 'RJ', AAG_C_CITY: 'RIO DE JANEIRO', AAG_C_DISTRICT: 'SÃO CONRADO', AAG_C_CEP: '22610-022', AAG_B_STATUS: 'False', AAG_D_CONTRACT: '01/07/2016 00:00:00', AAG_D_ENABLE: '07/08/2019 00:00:00', AAG_C_REASON: 'DISTRATO' }
  ]);
  writeTable(folder, 'SBDCA_DOCUMENTCATEGORY', [{ DCA_N_ID: '1', DCA_C_NAME: 'Regulamento', DCA_C_DESCRIPTION: 'Regulamento', DCA_B_STATUS: 'True', DCA_B_HISTORYFILE: 'True' }]);
  writeTable(folder, 'TB_FUNDO175_CATEGORY', [{ CATEGORY_ID: '1', CATEGORY_NAME: 'FIF', CATEGORY_STATUS: 'True' }]);
  writeTable(folder, 'TB_FUNDO175_TYPIFICATION', [{ TYPIFICATION_ID: '1', TYPIFICATION_NAME: 'RENDA FIXA', TYPIFICATION_STATUS: 'True' }]);
  writeTable(folder, 'TB_FUNDO175_TRIBUTATION', [
    { TRIBUTATION_ID: '1', TRIBUTATION_NAME: 'NÃO APLICÁVEL', TRIBUTATION_DESCRIPTION: 'NÃO APLICÁVEL', TRIBUTATION_STATUS: 'True' },
    { TRIBUTATION_ID: '18', TRIBUTATION_NAME: 'CURTO PRAZO', TRIBUTATION_DESCRIPTION: 'CURTO PRAZO', TRIBUTATION_STATUS: 'True' }
  ]);
  writeTable(folder, 'TB_NEW_FUNDO175', [
    { FUNDO175_ID: '1', FUNDO175_NOME: 'FUNDO ALPHA', FUNDO175_CNPJ: CNPJ_A, FUNDO175_CATEGORY_ID: '1', FUNDO175_TYPIFICATION_ID: '1', FUNDO175_TRIBUTATION_ID: '1', FUNDO175_STATUS: 'False', IDFUNDO: 'NULL' },
    { FUNDO175_ID: '2', FUNDO175_NOME: 'FUNDO BETA', FUNDO175_CNPJ: CNPJ_B, FUNDO175_CATEGORY_ID: '1', FUNDO175_TYPIFICATION_ID: '1', FUNDO175_TRIBUTATION_ID: '18', FUNDO175_STATUS: 'True', IDFUNDO: '9' }
  ]);
  writeTable(folder, 'TB_FUNDO175', [{ idFundo: '9', nomeFundo: 'FUNDO BETA', cnpj: CNPJ_B, classeFundo: 'CLASSE BETA', gestores: 'MONTE AZUL GESTÃO DE RECURSOS LTDA' }]);
  writeTable(folder, 'SBFUN_FUND', [{ FUN_N_ID: '77', FUN_C_CNPJ: CNPJ_B, FUN_C_NAME: 'FUNDO BETA ANTIGO', FUN_B_STATUS: 'False' }]);
  return folder;
}

// AEM com os CFs de apoio + fundo 1 (cujo status no AEM diverge da tabela)
function seedAem(aem) {
  aem.addFragment(`${ROOT}/distributors/102`, { model: `${MODELS}/distribuidores-bemdtvm`, title: 'BEM DTVM LTDA.', master: { id: '102', cnpj: '00.066.670/0001-00', name: 'BEM DTVM LTDA.', address: 'Cidade de Deus', addressNumber: 'sn', addressComplement: 'Prédio Amarelo', addressDistrict: 'Vila Yara', addressCity: 'Osasco', addressState: 'SP', addressCep: '06029-900', siteUrl: 'www.bem.com.br', status: true, contractDate: 'Tue Sep 02 2014 00:00:00 GMT+0000' } });
  aem.addFragment(`${ROOT}/gestores-de-fundos/1-monte-azul-gestao-de-recursos-ltda`, { model: `${MODELS}/bem-dtvm-gestores-de-fundos`, title: 'MONTE AZUL GESTÃO DE RECURSOS LTDA', master: { id: '1', name: 'MONTE AZUL GESTÃO DE RECURSOS LTDA', status: true } });
  aem.addFolder(`${ROOT}/assessores`);
  aem.addFragment(`${ROOT}/categorias-de-documentos/category-1`, { model: `${MODELS}/bem-dtvm-categorias-de-documentos`, title: 'Regulamento', master: { id: '1', name: 'Regulamento', description: 'Regulamento', status: true, history: true } });
  aem.addFragment(`${ROOT}/categorias-de-fundos/1-fif`, { model: `${MODELS}/bem-dtvm-categorias-de-fundos`, title: 'FIF', master: { id: '1', name: 'FIF', status: true } });
  aem.addFragment(`${ROOT}/tipificacao-de-fundos/1-renda-fixa`, { model: `${MODELS}/bem-dtvm-tipificacao-de-fundos`, title: 'RENDA FIXA', master: { id: '1', name: 'RENDA FIXA', status: true } });
  aem.addFragment(`${ROOT}/tributação-de-fundos/1-nao-aplicavel`, { model: `${MODELS}/bem-dtvm-tributacao-de-fundos`, title: 'NÃO APLICÁVEL', master: { id: '1', name: 'NÃO APLICÁVEL', description: 'NÃO APLICÁVEL', status: true } });
  aem.addFragment(`${ROOT}/classes-de-fundos/5`, { model: `${MODELS}/bem-dtvm-classes-de-fundos`, title: 'CLASSE ALPHA', master: { id: '5', name: 'CLASSE ALPHA', cnpj: '52.580.782/0001-89' } });
  aem.addFragment(`${ROOT}/fundos/1`, { model: `${MODELS}/bem-dtvm-fundos`, title: 'FUNDO ALPHA', master: { fundoId: '1', prioridadeDeOrdenacao: 20, nome: 'FUNDO ALPHA', cnpj: CNPJ_A, categoria: `${ROOT}/categorias-de-fundos/1-fif`, tributacao: `${ROOT}/tributação-de-fundos/1-nao-aplicavel`, tipificacao: `${ROOT}/tipificacao-de-fundos/1-renda-fixa`, classes: [`${ROOT}/classes-de-fundos/5`], status: true } });
}

test('cf-sync: normalizacao de datas, CNPJ e nomes de node', () => {
  assert.equal(sync.brDate('02/09/2014 00:00:00'), '2014-09-02');
  assert.equal(sync.brDateText('01/07/2016 00:00:00'), '01/07/2016');
  assert.equal(sync.comparable('Tue Sep 02 2014 00:00:00 GMT+0000', { type: 'date' }), '2014-09-02');
  assert.equal(sync.formatCnpj('00066670000100'), '00.066.670/0001-00');
  assert.equal(sync.aemName('FIDUS INVEST AGENTE AUTÔNOMO LTDA'), 'fidus-invest-agente-aut-nomo-ltda');
  assert.equal(sync.slug('MONTE AZUL GESTÃO'), 'monte-azul-gestao');
  assert.equal(sync.base64UrlId(`${MODELS}/bem-dtvm-tributacao-de-fundos`), 'L2NvbmYvYmFuY28tYnJhZGVzY28vc2V0dGluZ3MvZGFtL2NmbS9tb2RlbHMvYmVtLWR0dm0tdHJpYnV0YWNhby1kZS1mdW5kb3M');
});

test('cf-validate: novo, igual, divergente e so no AEM por entidade', async () => {
  const aem = createMockAem();
  seedAem(aem);
  aem.addFragment(`${ROOT}/categorias-de-fundos/99-teste`, { model: `${MODELS}/bem-dtvm-categorias-de-fundos`, title: 'teste', master: { id: '99', name: 'teste' } });
  await aem.start();
  const tablesFolder = writeFixtures();
  try {
    const run = await runTask('cf-validate', { env: 1, tablesFolder, entity: 'all' }, { 1: { id: 1, name: 'DEV', url: aem.url, token: 'good-token' } });
    assert.equal(run.final.status, 'warning', 'erro de referencia do fundo 2');
    const by = (stage, status) => run.items.filter((i) => i.stage === stage && i.status === status);
    assert.equal(by('distribuidores', 'success').length, 1, 'data dd/MM da tabela bate com o calendario do AEM');
    assert.equal(by('gestores', 'success').length, 1);
    assert.equal(by('assessores', 'missing').length, 1);
    assert.equal(by('tributacao', 'missing').length, 1);
    assert.equal(by('classes-fundos', 'success').length, 1, 'classe casada pelo CNPJ formatado');
    assert.equal(by('classes-fundos', 'missing').length, 1);
    assert.equal(by('categorias-fundos', 'extra').length, 1);
    const fundDiff = by('fundos', 'diff');
    assert.equal(fundDiff.length, 1);
    assert.match(fundDiff[0].detail, /status: AEM="true" tabela="false"/);
    // fundo 2 depende da tributacao 18, que ainda nao existe
    assert.equal(by('fundos', 'failed').length, 1);
    assert.match(by('fundos', 'failed')[0].detail, /tributação: nenhum CF com id=18/);
    assert.ok(run.artifacts.some((a) => /cf-divergencias/.test(a.path)));
    assert.equal(aem.stats.cfCreates, undefined, 'validacao nao grava');
  } finally {
    await aem.stop();
  }
});

test('cf-create: simulacao nao grava; execucao real cria na ordem das referencias e e idempotente', async () => {
  const aem = createMockAem();
  seedAem(aem);
  await aem.start();
  const tablesFolder = writeFixtures();
  const envs = { 1: { id: 1, name: 'DEV', url: aem.url, token: 'good-token' } };
  try {
    const dry = await runTask('cf-create', { env: 1, tablesFolder, entity: 'all' }, envs);
    assert.equal(dry.final.status, 'success');
    assert.equal(aem.stats.cfCreates, undefined);
    assert.deepEqual(dry.items.filter((i) => i.status === 'success').map((i) => i.stage), ['assessores', 'tributacao', 'classes-fundos', 'fundos']);

    const real = await runTask('cf-create', { env: 1, tablesFolder, entity: 'all', dryRun: false }, envs);
    assert.equal(real.final.status, 'success');
    assert.equal(aem.stats.cfCreates, 4);

    const tributacao = aem.fragment(`${ROOT}/tributação-de-fundos/18-curto-prazo`);
    assert.deepEqual(tributacao.master, { id: '18', name: 'CURTO PRAZO', description: 'CURTO PRAZO', status: true });

    const assessor = aem.fragment(`${ROOT}/assessores/fidus-invest-agente-aut-nomo-ltda`);
    assert.equal(assessor.master.cnpj, '07.185.199/0001-19');
    assert.equal(assessor.master.status, 'inativo');
    assert.equal(assessor.master.contratacao, '01/07/2016');
    assert.equal(assessor.master.inativacaoData, '2019-08-07');

    const classe = aem.fragment(`${ROOT}/classes-de-fundos/6`);
    assert.deepEqual(classe.master, { id: '6', name: 'CLASSE BETA', cnpj: CNPJ_B }, 'id = maior existente + 1, nome de TB_FUNDO175.classeFundo');

    const fundo = aem.fragment(`${ROOT}/fundos/2`);
    assert.equal(fundo.model, `${MODELS}/bem-dtvm-fundos`);
    assert.equal(fundo.master.fundoId, '2');
    assert.equal(fundo.master.prioridadeDeOrdenacao, 40);
    assert.equal(fundo.master.categoria, `${ROOT}/categorias-de-fundos/1-fif`);
    assert.equal(fundo.master.tributacao, `${ROOT}/tributação-de-fundos/18-curto-prazo`, 'referencia ao CF criado na mesma execucao');
    assert.deepEqual(fundo.master.classes, [`${ROOT}/classes-de-fundos/6`]);
    assert.deepEqual(fundo.master.gestores, [`${ROOT}/gestores-de-fundos/1-monte-azul-gestao-de-recursos-ltda`]);
    assert.equal(fundo.master.fundsId, '77');
    assert.equal(fundo.master.funds175Id, '9');
    assert.equal(fundo.master.status, true);
    const nomeField = aem.stats.lastCfPayload.fields.find((f) => f.name === 'nome');
    assert.equal(nomeField.mimeType, 'text/html');

    const again = await runTask('cf-create', { env: 1, tablesFolder, entity: 'all', dryRun: false }, envs);
    assert.equal(aem.stats.cfCreates, 4, 'segunda execucao nao cria nada');
    assert.equal(again.items.filter((i) => i.status === 'success').length, 0);

    const check = await runTask('cf-validate', { env: 1, tablesFolder, entity: 'all' }, envs);
    assert.equal(check.items.filter((i) => i.status === 'missing').length, 0);
    assert.equal(check.items.filter((i) => i.status === 'failed').length, 0);
  } finally {
    await aem.stop();
  }
});

test('cf-create: fundo cuja classe ainda nao existe (limite/entidade nao selecionada) vira erro, nao CF sem classe', async () => {
  const aem = createMockAem();
  seedAem(aem);
  await aem.start();
  const tablesFolder = writeFixtures();
  const envs = { 1: { id: 1, name: 'DEV', url: aem.url, token: 'good-token' } };
  try {
    await runTask('cf-create', { env: 1, tablesFolder, entity: 'tributacao', dryRun: false }, envs);
    assert.equal(aem.stats.cfCreates, 1);
    const run = await runTask('cf-create', { env: 1, tablesFolder, entity: 'fundos', dryRun: false }, envs);
    assert.equal(aem.fragment(`${ROOT}/fundos/2`), null);
    assert.ok(run.items.some((i) => i.status === 'failed' && /classe: nenhum CF com cnpj=18422250000100/.test(i.detail)));
  } finally {
    await aem.stop();
  }
});

test('cf-create: resumo mostra os que ficaram para depois por causa do limite', async () => {
  const aem = createMockAem();
  seedAem(aem);
  await aem.start();
  const tablesFolder = writeFixtures();
  writeTable(tablesFolder, 'SBAAG_AUTONOMOUS_AGENT', [
    { AAG_C_NAME: 'A LTDA', AAG_C_CNPJ: '11111111000111', AAG_B_STATUS: 'True' },
    { AAG_C_NAME: 'B LTDA', AAG_C_CNPJ: '22222222000122', AAG_B_STATUS: 'True' },
    { AAG_C_NAME: 'C LTDA', AAG_C_CNPJ: '33333333000133', AAG_B_STATUS: 'True' }
  ]);
  const envs = { 1: { id: 1, name: 'DEV', url: aem.url, token: 'good-token' } };
  try {
    const run = await runTask('cf-create', { env: 1, tablesFolder, entity: 'assessores', limit: 1 }, envs);
    assert.equal(run.items.filter((i) => i.status === 'success').length, 1);
    const cards = run.final.summary.cards;
    assert.equal(cards.find((c) => /Faltam/.test(c.label)).value, 2);
  } finally {
    await aem.stop();
  }
});

test('cf-create: limite por entidade, somente ativos e erro de criacao nao para a execucao', async () => {
  const aem = createMockAem();
  seedAem(aem);
  await aem.start();
  const tablesFolder = writeFixtures();
  const envs = { 1: { id: 1, name: 'DEV', url: aem.url, token: 'good-token' } };
  try {
    const active = await runTask('cf-create', { env: 1, tablesFolder, entity: 'assessores', onlyActive: true, dryRun: false }, envs);
    assert.equal(aem.stats.cfCreates, undefined, 'assessor inativo fica de fora');
    assert.equal(active.items.filter((i) => i.status === 'skipped').length, 1);

    // exportacao mais nova da tributacao (usa a de data maior), com nome que o AEM falso rejeita
    const newer = fs.mkdtempSync(path.join(tmp, 'nova-'));
    writeTable(newer, 'TB_FUNDO175_TRIBUTATION', [
      { TRIBUTATION_ID: '1', TRIBUTATION_NAME: 'NÃO APLICÁVEL', TRIBUTATION_DESCRIPTION: 'NÃO APLICÁVEL', TRIBUTATION_STATUS: 'True' },
      { TRIBUTATION_ID: '18', TRIBUTATION_NAME: 'REJEITAR', TRIBUTATION_DESCRIPTION: 'x', TRIBUTATION_STATUS: 'True' }
    ]);
    fs.renameSync(path.join(newer, 'TB_FUNDO175_TRIBUTATION_20261013220000.xlsx'), path.join(tablesFolder, 'TB_FUNDO175_TRIBUTATION_20261014000000.xlsx'));
    const rejected = await runTask('cf-create', { env: 1, tablesFolder, entity: 'tributacao', dryRun: false }, envs);
    assert.equal(rejected.final.status, 'warning');
    assert.match(rejected.items.find((i) => i.status === 'failed').detail, /HTTP 400 - campo invalido/);

    // so fundos selecionado: a tributacao 18 nao existe, o fundo 2 vira erro (nao CF quebrado); limite 1
    const run = await runTask('cf-create', { env: 1, tablesFolder, entity: 'fundos', dryRun: false, limit: 1 }, envs);
    assert.equal(run.final.status, 'warning');
    assert.ok(run.items.some((i) => i.status === 'failed' && /tributação: nenhum CF com id=18/.test(i.detail)));
    assert.equal(aem.fragment(`${ROOT}/fundos/2`), null);
    assert.equal(aem.stats.cfCreates, undefined);
  } finally {
    await aem.stop();
  }
});

test('cf-delete-orphans: so os CFs so no AEM; bloqueia referenciados e entidade com erro; confere no GraphQL do publish', async () => {
  const aem = createMockAem({ publishLagPolls: 1 });
  seedAem(aem);
  const orphan = `${ROOT}/categorias-de-fundos/99-teste`;
  const used = `${ROOT}/categorias-de-fundos/98-usada`;
  const referrer = `${ROOT}/distributors/103`;
  const onPage = `${ROOT}/tipificacao-de-fundos/77-pagina`;
  const noKey = `${ROOT}/assessores/test`;
  const stuck = `${ROOT}/tributação-de-fundos/50-preso`;
  const fundOrphan = `${ROOT}/fundos/3`;
  aem.addFragment(orphan, { model: `${MODELS}/bem-dtvm-categorias-de-fundos`, title: 'teste', master: { id: '99', name: 'teste' } });
  aem.addFragment(used, { model: `${MODELS}/bem-dtvm-categorias-de-fundos`, title: 'usada', master: { id: '98', name: 'usada' } });
  aem.addFragment(referrer, { model: `${MODELS}/distribuidores-bemdtvm`, title: 'outro', master: { id: '103', name: 'outro', parceiro: used } });
  aem.addFragment(onPage, { model: `${MODELS}/bem-dtvm-tipificacao-de-fundos`, title: 'na pagina', master: { id: '77', name: 'na pagina' } });
  aem.addPage('/content/banco-bradesco/bem/fundos', `<cf fragmentPath="${onPage}">`);
  aem.addFragment(noKey, { model: `${MODELS}/bem-dtvm-assessores`, title: 'test', master: { name: 'test' } });
  aem.addFragment(stuck, { model: `${MODELS}/bem-dtvm-tributacao-de-fundos`, title: 'preso', master: { id: '50', name: 'preso' } });
  aem.addFragment(fundOrphan, { model: `${MODELS}/bem-dtvm-fundos`, title: 'FUNDO 3', master: { fundoId: '3', nome: 'FUNDO 3' } });
  // irmao com o mesmo prefixo: a busca fulltext acha, mas nao e referencia
  const prefix = `${ROOT}/assessores/teste`;
  const prefixSibling = `${ROOT}/assessores/teste-27-8`;
  aem.addFragment(prefix, { model: `${MODELS}/bem-dtvm-assessores`, title: 'teste', master: { name: 'teste' } });
  aem.addFragment(prefixSibling, { model: `${MODELS}/bem-dtvm-assessores`, title: 'teste 27.8', master: { name: 'teste 27.8' } });
  for (const fragmentPath of [orphan, used, referrer, onPage, noKey, stuck, fundOrphan, `${ROOT}/fundos/1`]) aem.published.set(fragmentPath, { cmd: 'Activate', state: 'processed', at: Date.now() });
  await aem.start();
  const tablesFolder = writeFixtures();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  const base = { env: 1, tablesFolder, entity: 'all', publishUrl: aem.publishUrl, publishWaitSeconds: 2 };
  const kept = [`${ROOT}/fundos/1`, used, onPage, fundOrphan];
  try {
    const plan = await runTask('cf-delete-orphans', base, envs);
    assert.equal(plan.final.status, 'warning', 'ha bloqueados');
    assert.equal(aem.stats.replicateCalls, undefined, 'simulacao nao despublica');
    assert.equal(aem.stats.deletes, 0);
    const byTarget = (run, target) => run.items.find((item) => item.target === target);
    for (const target of [orphan, referrer, noKey, stuck, prefix, prefixSibling]) assert.equal(byTarget(plan, target).stage, 'simulacao', target);
    assert.match(byTarget(plan, used).detail, /referenciado por 1 CF\(s\): .*distributors\/103/);
    assert.match(byTarget(plan, onPage).detail, /referenciado em 1 lugar.*\/content\/banco-bradesco\/bem\/fundos/);
    assert.match(byTarget(plan, fundOrphan).detail, /linha\(s\) de .* com erro/, 'fundo 2 da tabela com erro pode ter a chave do CF');
    assert.equal(byTarget(plan, `${ROOT}/fundos/1`), undefined, 'CF com linha na tabela nunca entra');

    const real = await runTask('cf-delete-orphans', { ...base, dryRun: false }, envs);
    assert.equal(real.final.status, 'warning');
    for (const target of [orphan, referrer, noKey]) {
      assert.equal(byTarget(real, target).stage, 'excluido', target);
      assert.equal(aem.nodes.has(target), false);
      assert.equal(aem.published.get(target).cmd, 'Deactivate', 'despublicado antes de excluir');
    }
    assert.equal(byTarget(real, stuck).stage, 'ainda_no_publish', 'continua no publish: nao exclui');
    assert.equal(aem.nodes.has(stuck), true);
    for (const target of kept) assert.equal(aem.nodes.has(target), true, target);
    assert.equal(aem.published.get(`${ROOT}/fundos/1`).cmd, 'Activate', 'bloqueados nao sao despublicados');
    assert.ok(aem.stats.graphqlQueries > 0);

    // restrito a um relatorio: so o que esta nele
    const report = path.join(tmp, 'cf-validacao.csv');
    fs.writeFileSync(report, `entidade,chave,status,cf,titulo,detalhe\ntributacao,50,only-in-aem,${stuck},preso,\ncategorias-fundos,98,only-in-aem,${used},usada,\n`);
    const restricted = await runTask('cf-delete-orphans', { ...base, csv: report }, envs);
    assert.deepEqual(restricted.items.map((item) => item.target).sort(), [used, stuck].sort());
  } finally {
    await aem.stop();
  }
});

test('cf-delete-orphans: nome da consulta GraphQL a partir do model', () => {
  const { resolveQueryName } = getTask('cf-delete-orphans')._internals;
  const names = ['bemDtvmTributa__oDeFundosByPath', 'bemDtvmAssessoresByPath', 'bemDtvmAssessoresPfByPath', 'distribuidoresBemdtvmByPath', 'bemDtvmFundosByPath'];
  assert.equal(resolveQueryName('bem-dtvm-tributacao-de-fundos', names), 'bemDtvmTributa__oDeFundosByPath');
  assert.equal(resolveQueryName('bem-dtvm-assessores', names), 'bemDtvmAssessoresByPath');
  assert.equal(resolveQueryName('distribuidores-bemdtvm', names), 'distribuidoresBemdtvmByPath');
  assert.equal(resolveQueryName('bem-dtvm-gestores-de-fundos', names), null);
});

test('cf-duplicates: duplicidade criada no AEM x ja na tabela, fonte de verdade e o que pode apagar', async () => {
  const aem = createMockAem();
  seedAem(aem);
  const tablesFolder = writeFixtures();
  // tabela com duas linhas "MULTIMERCADO" (duplicidade da origem)
  writeTable(tablesFolder, 'TB_FUNDO175_TYPIFICATION', [
    { TYPIFICATION_ID: '1', TYPIFICATION_NAME: 'RENDA FIXA', TYPIFICATION_STATUS: 'True' },
    { TYPIFICATION_ID: '2', TYPIFICATION_NAME: 'MULTIMERCADO', TYPIFICATION_STATUS: 'True' },
    { TYPIFICATION_ID: '6', TYPIFICATION_NAME: 'MULTIMERCADO ', TYPIFICATION_STATUS: 'True' }
  ]);
  const typ2 = `${ROOT}/tipificacao-de-fundos/2-multimercado`;
  const typ6 = `${ROOT}/tipificacao-de-fundos/6-multimercado`;
  aem.addFragment(typ2, { model: `${MODELS}/bem-dtvm-tipificacao-de-fundos`, title: 'MULTIMERCADO', master: { id: '2', name: 'MULTIMERCADO' } });
  aem.addFragment(typ6, { model: `${MODELS}/bem-dtvm-tipificacao-de-fundos`, title: 'MULTIMERCADO ', master: { id: '6', name: 'MULTIMERCADO ' } });
  // categoria FIF criada de novo no AEM, sem id, e outra fora da pasta
  const fifCopy = `${ROOT}/categorias-de-fundos/FIF`;
  const fifOutside = `${ROOT}/outros/fif`;
  aem.addFragment(fifCopy, { model: `${MODELS}/bem-dtvm-categorias-de-fundos`, title: 'FIF', master: { name: 'FIF' } });
  aem.addFragment(fifOutside, { model: `${MODELS}/bem-dtvm-categorias-de-fundos`, title: 'fif', master: { name: 'Fif' } });
  // gestor com a mesma chave da linha (copia) e tributacao sem linha, mas referenciada
  const managerCopy = `${ROOT}/gestores-de-fundos/1-copia`;
  aem.addFragment(managerCopy, { model: `${MODELS}/bem-dtvm-gestores-de-fundos`, title: 'MONTE AZUL GESTÃO DE RECURSOS LTDA', master: { id: '1', name: 'MONTE AZUL GESTÃO DE RECURSOS LTDA' } });
  aem.published.set(`${ROOT}/gestores-de-fundos/1-monte-azul-gestao-de-recursos-ltda`, { cmd: 'Activate', state: 'processed', at: Date.now() });
  const tribCopy = `${ROOT}/tributação-de-fundos/nao-aplicavel`;
  aem.addFragment(tribCopy, { model: `${MODELS}/bem-dtvm-tributacao-de-fundos`, title: 'NAO APLICAVEL', master: { name: 'NAO APLICAVEL' } });
  aem.addFragment(`${ROOT}/distributors/200`, { model: `${MODELS}/distribuidores-bemdtvm`, title: 'outro', master: { id: '200', name: 'outro', parceiro: tribCopy } });
  await aem.start();
  try {
    const run = await runTask('cf-duplicates', { env: 1, tablesFolder, entity: 'all' }, { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } });
    assert.equal(run.final.status, 'success');
    assert.equal(aem.stats.deletes, 0, 'só relatório');
    const verdict = (target) => run.items.find((item) => item.target === target)?.detail.split(' | ')[0];

    // categoria FIF: 1-fif tem a linha; as outras duas foram criadas no AEM
    assert.equal(verdict(`${ROOT}/categorias-de-fundos/1-fif`), 'FONTE_DE_VERDADE');
    assert.equal(verdict(fifCopy), 'PODE_APAGAR');
    assert.equal(verdict(fifOutside), 'PODE_APAGAR');
    // MULTIMERCADO: cada CF com a sua linha = duplicidade da tabela, nenhum apagavel
    assert.deepEqual([verdict(typ2), verdict(typ6)].sort(), ['FONTE_DE_VERDADE', 'NAO_APAGAR']);
    // gestor: a copia de mesma chave e apagavel; a publicada fica
    assert.equal(verdict(`${ROOT}/gestores-de-fundos/1-monte-azul-gestao-de-recursos-ltda`), 'FONTE_DE_VERDADE');
    assert.equal(verdict(managerCopy), 'PODE_APAGAR');
    // tributacao sem linha mas referenciada por outro CF: revisar
    assert.equal(verdict(tribCopy), 'REVISAR');

    const byLabel = (pattern) => run.artifacts.find((artifact) => pattern.test(artifact.label)).path;
    const groups = fs.readFileSync(byLabel(/Por grupo/), 'utf8');
    assert.match(groups, /tipificacao,duplicado_na_tabela,/);
    assert.match(groups, /categorias-fundos,duplicado_na_criacao,/);
    const files = fs.readFileSync(byLabel(/um por linha/), 'utf8');
    assert.match(files, new RegExp(`${fifOutside},fif,,,não,0,,sim,`), 'fora da pasta marcado');
    const deletable = fs.readFileSync(byLabel(/Pode apagar/), 'utf8');
    assert.equal(deletable.trim().split('\n').length, 4, 'cabeçalho + 3');
    assert.match(deletable, /1-copia.*,sim,/, 'mesma chave da fonte sinalizada');
    const inTable = fs.readFileSync(byLabel(/Repetições/), 'utf8');
    assert.match(inTable, /tipificacao,TB_FUNDO175_TYPIFICATION,mesmo nome,MULTIMERCADO,2,2 \| 6,/);
  } finally {
    await aem.stop();
  }
});

test('cf-fundos-cnpj: CNPJ repetido na base x fundo a mais so na Adobe', async () => {
  const aem = createMockAem();
  seedAem(aem);
  const tablesFolder = writeFixtures();
  const CNPJ_C = '41733824000158';
  const CNPJ_E = '13094654000173';
  writeTable(tablesFolder, 'TB_NEW_FUNDO175', [
    { FUNDO175_ID: '1', FUNDO175_NOME: 'FUNDO ALPHA', FUNDO175_CNPJ: CNPJ_A, FUNDO175_STATUS: 'False' },
    { FUNDO175_ID: '2', FUNDO175_NOME: 'FUNDO BETA', FUNDO175_CNPJ: CNPJ_B, FUNDO175_STATUS: 'True' },
    { FUNDO175_ID: '3', FUNDO175_NOME: 'FUNDO GAMA', FUNDO175_CNPJ: CNPJ_C, FUNDO175_STATUS: 'True' },
    { FUNDO175_ID: '4', FUNDO175_NOME: 'FUNDO GAMA', FUNDO175_CNPJ: CNPJ_C, FUNDO175_STATUS: 'False' }
  ]);
  const fund = (name, master) => aem.addFragment(`${ROOT}/fundos/${name}`, { model: `${MODELS}/bem-dtvm-fundos`, title: master.nome, master });
  fund('3', { fundoId: '3', nome: 'FUNDO GAMA', cnpj: CNPJ_C });
  fund('4', { fundoId: '4', nome: 'FUNDO GAMA', cnpj: CNPJ_C });
  fund('1-copia', { fundoId: '1', nome: 'FUNDO ALPHA', cnpj: CNPJ_A });
  fund('900', { fundoId: '900', nome: 'FUNDO BETA', cnpj: CNPJ_B });
  fund('901', { fundoId: '901', nome: 'FUNDO SOLTO', cnpj: CNPJ_E });
  aem.published.set(`${ROOT}/fundos/1`, { cmd: 'Activate', state: 'processed', at: Date.now() });
  await aem.start();
  try {
    const run = await runTask('cf-fundos-cnpj', { env: 1, tablesFolder }, { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } });
    assert.equal(run.final.status, 'success');
    assert.equal(aem.stats.deletes, 0, 'só relatório');
    const where = (target) => run.items.find((item) => item.target === target)?.detail.split(' | ')[0];
    const stage = (target) => run.items.find((item) => item.target === target)?.stage;

    // CNPJ_C: duas linhas na base, cada uma com o seu CF
    assert.equal(where(`${ROOT}/fundos/3`), 'base_e_adobe');
    assert.equal(stage(`${ROOT}/fundos/4`), 'duplicado_na_base');
    // CNPJ_A: uma linha; a copia de mesmo fundoId existe so na Adobe (o publicado fica com a linha)
    assert.equal(where(`${ROOT}/fundos/1`), 'base_e_adobe');
    assert.equal(where(`${ROOT}/fundos/1-copia`), 'so_na_adobe');
    assert.equal(stage(`${ROOT}/fundos/1-copia`), 'duplicado_so_na_adobe');
    // CNPJ_B: linha 2 sem CF + CF 900 so na Adobe com o mesmo CNPJ
    assert.equal(where(`${ROOT}/fundos/900`), 'so_na_adobe');
    assert.equal(where('TB_NEW_FUNDO175 linha 3 (FUNDO175_ID 2)'), 'so_na_base');
    // CNPJ_E: so na Adobe, mas sem repeticao
    assert.equal(where(`${ROOT}/fundos/901`), undefined);

    const byLabel = (pattern) => run.artifacts.find((artifact) => pattern.test(artifact.label)).path;
    const groups = fs.readFileSync(byLabel(/Por CNPJ/), 'utf8').trim().split('\n');
    assert.equal(groups.length, 4, 'cabeçalho + 3 CNPJs');
    assert.match(groups[1], /41\.733\.824\/0001-58,duplicado_na_base,/);
    const onlyAdobe = fs.readFileSync(byLabel(/só na Adobe/), 'utf8');
    assert.equal(onlyAdobe.trim().split('\n').length, 4, 'cabeçalho + 1-copia, 900, 901');
    assert.match(onlyAdobe, /fundos\/901,FUNDO SOLTO,901,13\.094\.654\/0001-73,não,,não,/);
    assert.match(onlyAdobe, /fundos\/1-copia,.*cópia com o mesmo fundoId 1/);
    const summary = fs.readFileSync(byLabel(/^Resumo$/), 'utf8');
    assert.match(summary, /cnpjs_repetidos,3/);
    assert.match(summary, /fundos_a_mais,3/);
    assert.match(summary, /fundos_so_na_adobe,3/);
  } finally {
    await aem.stop();
  }
});

test('cf-update: so a linha alterada na origem atualiza e publica; antigas so com a opcao', async () => {
  const aem = createMockAem();
  seedAem(aem);
  const tablesFolder = writeFixtures();
  // fundo 1: status inativado na origem em 05/11/2026, depois da ultima alteracao do CF
  writeTable(tablesFolder, 'TB_NEW_FUNDO175', [
    { FUNDO175_ID: '1', FUNDO175_NOME: 'FUNDO ALPHA', FUNDO175_CNPJ: CNPJ_A, FUNDO175_CATEGORY_ID: '1', FUNDO175_TYPIFICATION_ID: '1', FUNDO175_TRIBUTATION_ID: '1', FUNDO175_STATUS: 'False', IDFUNDO: 'NULL', FUNDO175_CREATE: '18/10/2023 20:26:30', FUNDO175_UPDATE: '05/11/2026 10:00:00' }
  ]);
  writeTable(tablesFolder, 'TB_FUNDO175_CATEGORY', [{ CATEGORY_ID: '1', CATEGORY_NAME: 'FIF', CATEGORY_STATUS: 'True', CATEGORY_CREATE: '10/05/2025 01:42:32' }]);
  const fundPath = `${ROOT}/fundos/1`;
  const categoryPath = `${ROOT}/categorias-de-fundos/1-fif`;
  aem.fragment(fundPath).modifiedAt = Date.UTC(2026, 9, 1);
  // categoria: titulo editado no AEM depois da criacao da linha (divergencia antiga)
  aem.fragment(categoryPath).title = 'FIF (editado)';
  aem.fragment(categoryPath).modifiedAt = Date.UTC(2026, 9, 20);
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  try {
    const dry = await runTask('cf-update', { env: 1, tablesFolder, entity: 'all' }, envs);
    assert.equal(dry.final.status, 'success');
    assert.equal(aem.stats.cfSlingWrites || 0, 0, 'simulação não grava');
    const item = (run, target) => run.items.find((entry) => entry.target === target);
    assert.equal(item(dry, fundPath).status, 'diff');
    assert.match(item(dry, fundPath).detail, /^alterado_na_origem \| simulação: status: "true" → "false"/);
    assert.equal(item(dry, categoryPath).status, 'skipped');
    assert.match(item(dry, categoryPath).detail, /^divergencia_antiga/);

    const real = await runTask('cf-update', { env: 1, tablesFolder, entity: 'all', dryRun: false }, envs);
    assert.equal(real.final.status, 'success');
    assert.equal(aem.stats.cfSlingWrites, 1);
    assert.equal(aem.fragment(fundPath).master.status, false);
    assert.equal(aem.fragment(categoryPath).title, 'FIF (editado)', 'antiga não muda sem a opção');
    assert.equal(aem.published.get(fundPath).cmd, 'Activate', 'publicado depois de atualizar');
    assert.doesNotMatch(item(real, fundPath).detail, /conferência/);
    const report = fs.readFileSync(real.artifacts.find((artifact) => /um por CF/.test(artifact.label)).path, 'utf8');
    assert.match(report, /fundos,1,.*fundos\/1,alterado_na_origem,2026-11-05T13:00:00.000Z,2026-10-01T00:00:00.000Z,migracao,status,atualizado,/);

    const old = await runTask('cf-update', { env: 1, tablesFolder, entity: 'all', dryRun: false, includeOld: true }, envs);
    assert.equal(old.final.status, 'success');
    assert.equal(aem.fragment(categoryPath).title, 'FIF', 'com a opção, a tabela vale');
    assert.equal(item(old, fundPath), undefined, 'fundo já igual à tabela');
  } finally {
    await aem.stop();
  }
});

test('cf-model-fields + cf-update: campo novo do model e preenchido; o que falta no model fica de fora', async () => {
  const aem = createMockAem();
  seedAem(aem);
  const tablesFolder = writeFixtures();
  // fundo 1 inativo na origem com data/motivo; CF alterado depois da linha (status seria divergencia antiga)
  writeTable(tablesFolder, 'TB_NEW_FUNDO175', [
    { FUNDO175_ID: '1', FUNDO175_NOME: 'FUNDO ALPHA', FUNDO175_CNPJ: CNPJ_A, FUNDO175_CATEGORY_ID: '1', FUNDO175_TYPIFICATION_ID: '1', FUNDO175_TRIBUTATION_ID: '1', FUNDO175_STATUS: 'False', IDFUNDO: 'NULL', FUNDO175_REGISTRO_CVM: '18/10/2023 00:00:00', FUNDO175_ADAPTACAO_RCVM: '19/10/2023 00:00:00', FUNDO175_INACTIVE: '20/04/2026 00:00:00', FUNDO175_REASON: 'Incorporação', BEMDTVM: 'True', FUNDO175_CREATE: '18/10/2023 20:26:30' }
  ]);
  const fundPath = `${ROOT}/fundos/1`;
  aem.fragment(fundPath).modifiedAt = Date.UTC(2026, 9, 1);
  aem.fragment(fundPath).master.disableReason = 'Motivo do AEM';
  // model de fundos no ambiente: tem cvmRegisterDate, disableDate, disableReason, distributor e startDate (sem origem), nao tem date175
  const fundFields = ['fundoId', 'prioridadeDeOrdenacao', 'nome', 'cnpj', 'categoria', 'tributacao', 'tipificacao', 'classes', 'gestores', 'status', 'fundsId', 'funds175Id'];
  aem.setModel(`${MODELS}/bem-dtvm-fundos`, [...fundFields, { name: 'cvmRegisterDate', type: 'date', label: 'Data de registro CVM' }, { name: 'disableDate', type: 'date', label: 'Data de inativação' }, 'disableReason', { name: 'distributor', type: 'enumeration', label: 'Distribuição BEM DTVM' }, { name: 'startDate', type: 'date', label: 'Início' }]);
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  try {
    const report = await runTask('cf-model-fields', { env: 1, tablesFolder, entity: 'fundos' }, envs);
    assert.equal(report.final.status, 'success');
    const field = (name) => report.items.find((entry) => entry.source === `Fundos: ${name}`)?.detail.split(' | ')[0];
    assert.equal(field('cvmRegisterDate'), 'novo_mapeado');
    assert.equal(field('startDate'), 'sem_origem_na_tabela');
    assert.equal(field('date175'), 'falta_no_model');
    assert.equal(field('status'), 'mapeado');
    assert.match(report.items.find((entry) => entry.source === 'Fundos: cvmRegisterDate').detail, /1 CF\(s\) a preencher/);
    const fills = fs.readFileSync(report.artifacts.find((artifact) => /a preencher/.test(artifact.label)).path, 'utf8');
    assert.match(fills, /fundos,1,.*fundos\/1,cvmRegisterDate,2023-10-18/);
    assert.match(fills, /fundos\/1,distributor,yes/);
    assert.doesNotMatch(fills, /disableReason/, 'campo já preenchido no AEM não entra');

    const real = await runTask('cf-update', { env: 1, tablesFolder, entity: 'fundos', dryRun: false }, envs);
    assert.equal(real.final.status, 'success');
    const item = real.items.find((entry) => entry.target === fundPath);
    assert.equal(item.status, 'success');
    assert.match(item.detail, /^campo_novo \| atualizado: .*só campos novos/);
    assert.doesNotMatch(item.detail, /conferência/);
    const master = aem.fragment(fundPath).master;
    assert.equal(sync.comparable(master.cvmRegisterDate, { type: 'date' }), '2023-10-18');
    assert.equal(sync.comparable(master.disableDate, { type: 'date' }), '2026-04-20');
    assert.equal(master.distributor, 'yes');
    assert.equal(master.disableReason, 'Motivo do AEM', 'valor existente não é sobrescrito sem a regra da data');
    assert.equal(master.status, true, 'divergência antiga continua sem a opção');
    assert.equal(master.date175, undefined, 'campo que não existe no model não é gravado');
    assert.equal(aem.published.get(fundPath).cmd, 'Activate');
  } finally {
    await aem.stop();
  }
});

test('cf-sync: nome cortado pela origem (~100 caracteres) nao conta como divergencia', () => {
  const full = 'DIRECT AÇÕES GLOBAIS HEDGED BRL FUNDO DE INVESTIMENTO FINANCEIRO - CLASSE DE INVESTIMENTO EM AÇÕES – RESPONSABILIDADE LIMITADA';
  const cut = full.slice(0, 100);
  assert.equal(sync.sameText(full, cut), true);
  assert.equal(sync.sameText(cut, full), false, 'tabela mais completa que o AEM continua divergente');
  assert.equal(sync.sameText('FUNDO ALPHA RENDA FIXA', 'FUNDO ALPHA'), false, 'prefixo curto e renomeação de verdade');
  assert.equal(sync.sameText('São Paulo', 'SAO PAULO'), true);
});

test('cf-update: grava pelo Sling (sem uuid), 403 vira erro sem parar e CF alterado desde a leitura nao e sobrescrito', async () => {
  const aem = createMockAem();
  seedAem(aem);
  const tablesFolder = writeFixtures();
  writeTable(tablesFolder, 'TB_NEW_FUNDO175', [
    { FUNDO175_ID: '1', FUNDO175_NOME: 'FUNDO ALPHA', FUNDO175_CNPJ: CNPJ_A, FUNDO175_CATEGORY_ID: '1', FUNDO175_TYPIFICATION_ID: '1', FUNDO175_TRIBUTATION_ID: '1', FUNDO175_STATUS: 'False', IDFUNDO: 'NULL', FUNDO175_UPDATE: '05/11/2026 10:00:00' }
  ]);
  writeTable(tablesFolder, 'TB_FUNDO175_CATEGORY', [{ CATEGORY_ID: '1', CATEGORY_NAME: 'FIF', CATEGORY_STATUS: 'True', CATEGORY_UPDATE: '05/11/2026 10:00:00' }]);
  const fundPath = `${ROOT}/fundos/1`;
  const categoryPath = `${ROOT}/categorias-de-fundos/1-fif`;
  aem.fragment(fundPath).modifiedAt = Date.UTC(2026, 9, 1);
  aem.fragment(categoryPath).title = 'FIF (antigo)';
  aem.fragment(categoryPath).modifiedAt = Date.UTC(2026, 9, 1);
  aem.fragment(categoryPath).denyWrite = true;
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  try {
    const run = await runTask('cf-update', { env: 1, tablesFolder, entity: 'all', dryRun: false }, envs);
    assert.equal(run.final.status, 'warning');
    const item = (target) => run.items.find((entry) => entry.target === target);
    assert.equal(item(categoryPath).status, 'failed');
    assert.match(item(categoryPath).detail, /HTTP 403 - AccessDeniedException/);
    assert.equal(item(fundPath).status, 'success');
    assert.equal(aem.fragment(fundPath).master.status, false);
    assert.equal(aem.published.get(fundPath).cmd, 'Activate');
    assert.equal(aem.stats.cfPatches || 0, 0, 'nao usa a OpenAPI');

    // alguem altera o CF entre o inventario e a gravacao: nao sobrescreve
    aem.fragment(fundPath).master.status = true;
    const client = { request: (p, o = {}) => fetch(`${aem.url}${p}`, { method: o.method || 'GET', headers: { Authorization: 'Bearer good-token', ...(o.contentType ? { 'Content-Type': o.contentType } : {}) }, body: o.body }) };
    const entity = require('../src/cf-entities').ENTITIES.find((e) => e.id === 'fundos');
    await assert.rejects(sync.slingUpdateFragment(client, entity, fundPath, { fields: { status: false } }, { expectedModified: 'Thu Jan 01 2026 00:00:00 GMT+0000' }), /o CF mudou desde a leitura/);
    assert.equal(aem.fragment(fundPath).master.status, true);
  } finally {
    await aem.stop();
  }
});

test('cf-update: long-text grava sem @ContentType e leitura atrasada do author nao vira aviso', async () => {
  const aem = createMockAem();
  seedAem(aem);
  const tablesFolder = writeFixtures();
  writeTable(tablesFolder, 'TB_NEW_FUNDO175', [
    { FUNDO175_ID: '1', FUNDO175_NOME: 'FUNDO ALPHA NOVO', FUNDO175_CNPJ: CNPJ_A, FUNDO175_CATEGORY_ID: '1', FUNDO175_TYPIFICATION_ID: '1', FUNDO175_TRIBUTATION_ID: '1', FUNDO175_STATUS: 'False', FUNDO175_REASON: 'Incorporação', IDFUNDO: 'NULL', FUNDO175_UPDATE: '05/11/2026 10:00:00' }
  ]);
  const fundPath = `${ROOT}/fundos/1`;
  aem.fragment(fundPath).modifiedAt = Date.UTC(2026, 9, 1);
  aem.fragment(fundPath).staleReads = 1;
  aem.setModel(`${MODELS}/bem-dtvm-fundos`, ['fundoId', 'prioridadeDeOrdenacao', 'nome', 'cnpj', 'categoria', 'tributacao', 'tipificacao', 'classes', 'gestores', 'status', 'fundsId', 'funds175Id', { name: 'disableReason', type: 'long-text', label: 'Motivo' }]);
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  try {
    const run = await runTask('cf-update', { env: 1, tablesFolder, entity: 'fundos', dryRun: false }, envs);
    assert.equal(run.final.status, 'success');
    const item = run.items.find((entry) => entry.target === fundPath);
    assert.equal(item.status, 'success');
    assert.doesNotMatch(item.detail, /conferência/);
    assert.equal(aem.fragment(fundPath).master.disableReason, 'Incorporação');
    assert.equal(aem.fragment(fundPath).master.nome, 'FUNDO ALPHA NOVO');
    assert.equal(aem.fragment(fundPath).title, 'FUNDO ALPHA NOVO');
    assert.equal(aem.fragment(fundPath).master.status, false);
    assert.equal(aem.published.get(fundPath).cmd, 'Activate');
  } finally {
    await aem.stop();
  }
});
