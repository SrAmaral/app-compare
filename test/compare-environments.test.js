'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMockAem } = require('./mock-aem');
const { createRuntime } = require('../src/worker/runtime');
const { getTask } = require('../src/tasks');
const { normalizeParams } = require('../src/core/params');
const { readCsvObjects } = require('../src/core/csv');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-migrator-compare-envs-'));
const dirs = { reports: path.join(tmp, 'reports'), downloads: path.join(tmp, 'downloads'), data: tmp };
fs.mkdirSync(dirs.reports, { recursive: true });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let runSeq = 0;

async function compare(original, fresh, rawParams = {}) {
  const task = getTask('compare-environments');
  const { params, errors } = normalizeParams(task.params, { sourceEnv: 1, targetEnv: 2, ...rawParams });
  assert.deepEqual(errors, {});
  const envs = {
    1: { id: 1, name: 'PROD', url: original.url, token: 'good-token' },
    2: { id: 2, name: 'PROD NOVO', url: fresh.url, token: 'good-token' }
  };
  const messages = [];
  runSeq += 1;
  const ctx = createRuntime({ send: (message) => messages.push(message), start: { runId: runSeq, taskId: task.id, params, envs, dirs, completed: [] } });
  let result;
  try {
    result = await task.run(ctx, params);
  } catch (error) {
    result = { outcome: 'failed', error: error.message };
  }
  ctx.finish({ status: result.outcome, error: result.error || null });
  const batches = messages.filter((message) => message.type === 'batch');
  const artifacts = batches.flatMap((batch) => batch.artifacts);
  const rows = (name) => {
    const artifact = artifacts.find((item) => item.path.endsWith(`_${name}.csv`));
    return artifact ? readCsvObjects(artifact.path).rows : null;
  };
  return { result, params, items: batches.flatMap((batch) => batch.items), rows };
}

async function withServers(servers, fn) {
  for (const server of servers) await server.start();
  try {
    await fn();
  } finally {
    for (const server of servers) await server.stop();
  }
}

const paths = (rows) => (rows || []).map((row) => row.aem_path).sort();
const DAM = '/content/dam';

test('compare-environments: CSV so com os faltantes, com autor, data e publicacao; nao grava nada', async () => {
  const original = createMockAem();
  const fresh = createMockAem();
  original.addAsset(`${DAM}/site/igual.pdf`, 'igual', { published: true });
  original.addAsset(`${DAM}/site/falta-publicado.pdf`, 'abc', { published: true, createdAt: '2026-12-01T12:00:00Z', createdBy: 'ana@exemplo.com' });
  original.addAsset(`${DAM}/outro/pasta nova/falta, rascunho.pdf`, 'abcd', { createdAt: '2026-10-01T12:00:00Z', createdBy: 'bia@exemplo.com' });
  original.addAsset(`${DAM}/outro/sem-data.pdf`, 'x');
  original.addAsset(`${DAM}/ignorada/x.pdf`, 'x');
  fresh.addAsset(`${DAM}/site/igual.pdf`, 'igual');
  fresh.addAsset(`${DAM}/site/so-no-novo.pdf`, 'novo');
  // mesmo caminho com acento decomposto no original e composto no novo
  original.addAsset(`${DAM}/site/${'tributação'.normalize('NFD')}.pdf`, 't');
  fresh.addAsset(`${DAM}/site/${'tributação'.normalize('NFC')}.pdf`, 't');

  await withServers([original, fresh], async () => {
    const run = await compare(original, fresh, { ignorePaths: [`${DAM}/ignorada`] });
    assert.deepEqual(run.params.roots, [DAM], 'pasta padrao');
    assert.equal(run.result.outcome, 'success', run.result.error);
    const missing = run.rows('faltantes-no-novo');
    assert.deepEqual(paths(missing), [`${DAM}/outro/pasta nova/falta, rascunho.pdf`, `${DAM}/outro/sem-data.pdf`, `${DAM}/site/falta-publicado.pdf`]);

    const published = missing.find((row) => row.arquivo === 'falta-publicado.pdf');
    assert.equal(published.adicionado_por, 'ana@exemplo.com');
    assert.equal(new Date(published.adicionado_em.replace(' ', 'T')).toISOString(), '2026-12-01T12:00:00.000Z');
    assert.equal(published.publicado, 'sim');
    assert.ok(published.publicado_em);
    assert.equal(published.tipo, 'arquivo');
    const draft = missing.find((row) => row.arquivo === 'falta, rascunho.pdf');
    assert.equal(draft.publicado, 'não');
    assert.equal(draft.publicado_em, '');

    assert.equal(run.rows('conteudo-diferente'), null);
    assert.equal(run.rows('nao-verificados'), null);
    assert.equal(run.items.filter((item) => item.status === 'missing').length, 3);

    // "adicionados a partir de": corta os antigos, mantem os sem data
    const recent = await compare(original, fresh, { ignorePaths: [`${DAM}/ignorada`], addedSince: '01/11/2026' });
    assert.deepEqual(paths(recent.rows('faltantes-no-novo')), [`${DAM}/outro/sem-data.pdf`, `${DAM}/site/falta-publicado.pdf`]);

    for (const aem of [original, fresh]) {
      assert.deepEqual([aem.stats.uploads, aem.stats.deletes, aem.stats.publishes], [0, 0, 0]);
    }
  });
});

test('compare-environments: conteudo de arquivos por hash, tamanho e download', async () => {
  const original = createMockAem();
  const fresh = createMockAem();
  const add = (name, before, after, optionsBefore = {}, optionsAfter = {}) => {
    original.addAsset(`${DAM}/c/${name}`, before, optionsBefore);
    fresh.addAsset(`${DAM}/c/${name}`, after, optionsAfter);
  };
  add('hash-diferente.pdf', 'aaa', 'bbb');
  add('hash-igual.pdf', 'aaa', 'aaa');
  add('tamanho-diferente.pdf', 'aaa', 'aaaa', { sha1: false }, { sha1: false });
  add('baixa-igual.pdf', 'aaa', 'aaa', { sha1: false });
  add('baixa-diferente.pdf', 'aaa', 'ccc', {}, { sha1: false });
  add('broken.pdf', 'aaa', 'aaa', { sha1: false });

  await withServers([original, fresh], async () => {
    const run = await compare(original, fresh);
    assert.equal(run.result.outcome, 'warning');
    assert.deepEqual(run.rows('faltantes-no-novo'), []);
    assert.deepEqual(paths(run.rows('conteudo-diferente')), ['baixa-diferente', 'hash-diferente', 'tamanho-diferente'].map((name) => `${DAM}/c/${name}.pdf`));
    assert.deepEqual(paths(run.rows('nao-verificados')), [`${DAM}/c/broken.pdf`]);

    const noDownload = await compare(original, fresh, { hashMissing: false });
    assert.deepEqual(paths(noDownload.rows('nao-verificados')), ['baixa-diferente', 'baixa-igual', 'broken'].map((name) => `${DAM}/c/${name}.pdf`));

    const namesOnly = await compare(original, fresh, { compareContent: false });
    assert.equal(namesOnly.result.outcome, 'success');
    assert.equal(namesOnly.rows('conteudo-diferente'), null);
  });
});

test('compare-environments: content fragments campo a campo', async () => {
  const original = createMockAem();
  const fresh = createMockAem();
  const model = '/conf/x/settings/dam/cfm/models/fundo';
  const add = (aem, name, master, title = name) => aem.addFragment(`${DAM}/cf/${name}`, { model, title, master });
  add(original, 'igual', { nome: 'A', data: 'Wed Sep 30 2026 16:00:00 GMT+0000', lista: ['1', '2'] });
  add(fresh, 'igual', { lista: ['1', '2'], nome: 'A', data: 'Wed Sep 30 2026 13:00:00 GMT-0300' });
  add(original, 'mudou', { nome: 'A', cnpj: '1' });
  add(fresh, 'mudou', { nome: 'B', cnpj: '1' }, 'Outro título');
  add(original, 'falta', { nome: 'C' });

  await withServers([original, fresh], async () => {
    const run = await compare(original, fresh);
    assert.equal(run.result.outcome, 'success', run.result.error);
    const missing = run.rows('faltantes-no-novo');
    assert.deepEqual(paths(missing), [`${DAM}/cf/falta`]);
    assert.equal(missing[0].tipo, 'content fragment');
    const different = run.rows('conteudo-diferente');
    assert.deepEqual(paths(different), [`${DAM}/cf/mudou`]);
    assert.match(different[0].diferenca, /título/);
    assert.match(different[0].diferenca, /nome/);
    assert.doesNotMatch(different[0].diferenca, /cnpj/);
  });
});

test('compare-environments: pasta que nao pode ser lida no novo nao vira faltante', async () => {
  const funds = `${DAM}/banco/funds`;
  const original = createMockAem();
  // funds (fora da raiz) nao lista: subpastas pelo QueryBuilder. "erro" nao lista de jeito nenhum
  const fresh = createMockAem({ wideFolders: [funds], apiAssetsStatus: 400, assetQueryStatus: 400, brokenFolders: [`${DAM}/erro`] });
  original.addAsset(`${funds}/1/tem.pdf`, 'x');
  original.addAsset(`${funds}/1/falta.pdf`, 'x');
  original.addAsset(`${funds}/2/falta.pdf`, 'x');
  original.addAsset(`${funds}/solto.pdf`, 'x');
  original.addAsset(`${DAM}/erro/sub/a.pdf`, 'x');
  original.addAsset(`${DAM}/erro-nao/b.pdf`, 'x');
  fresh.addAsset(`${funds}/1/tem.pdf`, 'x');
  fresh.addAsset(`${DAM}/erro/sub/a.pdf`, 'x');

  await withServers([original, fresh], async () => {
    const run = await compare(original, fresh);
    assert.equal(run.result.outcome, 'warning');
    assert.deepEqual(paths(run.rows('faltantes-no-novo')), [`${funds}/1/falta.pdf`, `${funds}/2/falta.pdf`, `${DAM}/erro-nao/b.pdf`].sort());
    const unverified = paths(run.rows('nao-verificados'));
    assert.ok(unverified.includes(`${funds}/solto.pdf`));
    assert.ok(unverified.includes(`${DAM}/erro/sub/a.pdf`));
  });
});

test('compare-environments: pasta larga e lida pelo QueryBuilder; sem os assets diretos, avisa', async () => {
  const wide = `${DAM}/banco/funds`;
  const original = createMockAem({ wideFolders: [wide], apiAssetsStatus: 400, assetQueryStatus: 400 });
  const fresh = createMockAem();
  original.addAsset(`${wide}/1/falta.pdf`, 'x');
  await withServers([original, fresh], async () => {
    const run = await compare(original, fresh);
    assert.equal(run.result.outcome, 'warning');
    assert.deepEqual(paths(run.rows('faltantes-no-novo')), [`${wide}/1/falta.pdf`]);
    assert.deepEqual(run.rows('nao-verificados').map((row) => [row.ambiente, row.aem_path]), [['PROD', wide]]);
  });

  const listed = createMockAem({ wideFolders: [wide], apiAssetsStatus: 400 });
  listed.addAsset(`${wide}/solto.pdf`, 'x', { createdBy: 'ana@exemplo.com' });
  listed.addAsset(`${wide}/1/falta.pdf`, 'x');
  await withServers([listed, fresh], async () => {
    const run = await compare(listed, fresh);
    assert.equal(run.result.outcome, 'success', run.result.error);
    assert.deepEqual(paths(run.rows('faltantes-no-novo')), [`${wide}/1/falta.pdf`, `${wide}/solto.pdf`]);
    assert.equal(run.rows('faltantes-no-novo').find((row) => row.arquivo === 'solto.pdf').adicionado_por, 'ana@exemplo.com');
  });
});

test('compare-environments: recusa mesmo ambiente, data invalida e pasta inexistente no original', async () => {
  const original = createMockAem();
  const fresh = createMockAem();
  await withServers([original, fresh], async () => {
    const same = await compare(original, original);
    assert.match(same.result.error, /mesmo ambiente/);
    const badDate = await compare(original, fresh, { addedSince: '31/02/2026' });
    assert.match(badDate.result.error, /Data inválida/);
    const typo = await compare(original, fresh, { roots: [`${DAM}/nao-existe`] });
    assert.equal(typo.result.outcome, 'failed');
    assert.match(typo.result.error, /não existe/);
  });
});
