'use strict';

// Roda as tasks de verdade (mesmo runtime do worker) contra servidores AEM falsos.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMockAem } = require('./mock-aem');
const { createRuntime } = require('../src/worker/runtime');
const { getTask } = require('../src/tasks');
const { normalizeParams } = require('../src/core/params');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-migrator-tasks-'));
const dirs = { reports: path.join(tmp, 'reports'), downloads: path.join(tmp, 'downloads'), data: tmp };
fs.mkdirSync(dirs.reports, { recursive: true });

async function runTask(taskId, rawParams, envs, { completed = [], onMessage } = {}) {
  const task = getTask(taskId);
  const { params, errors } = normalizeParams(task.params, rawParams);
  assert.deepEqual(errors, {});
  const messages = [];
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const ctx = createRuntime({
    send: (message) => {
      messages.push(message);
      onMessage?.(message, ctx);
      if (message.type === 'done') resolveDone(message);
    },
    start: { runId: 1, taskId, params, envs, dirs, completed }
  });
  try {
    const result = (await task.run(ctx, params)) || {};
    ctx.finish({ status: ctx.stopping ? 'stopped' : (result.outcome || 'success'), error: result.error || null });
  } catch (error) {
    ctx.finish({ status: 'failed', error: error.message });
  }
  const final = await done;
  const batches = messages.filter((m) => m.type === 'batch');
  return {
    final,
    items: batches.flatMap((b) => b.items),
    logs: batches.flatMap((b) => b.logs),
    checkpoints: batches.flatMap((b) => b.checkpoints),
    artifacts: batches.flatMap((b) => b.artifacts),
    messages
  };
}

const ROOT = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos';

test('copy-assets: copia DEV -> PROD, pula ignorados, registra falha e retoma', async () => {
  const dev = createMockAem();
  const prod = createMockAem();
  dev.addAsset(`${ROOT}/funds/1/1/a.pdf`, 'AAA');
  dev.addAsset(`${ROOT}/funds/1/2/b.pdf`, 'BBBB');
  dev.addAsset(`${ROOT}/funds/2/1/c.pdf`, 'C');
  dev.addAsset(`${ROOT}/funds/NewFund175/1/1/ignored.pdf`, 'X');
  dev.addAsset(`${ROOT}/funds/3/1/broken.pdf`, 'X');
  await dev.start();
  await prod.start();

  const envs = {
    1: { id: 1, name: 'DEV', url: dev.url, token: 'good-token' },
    2: { id: 2, name: 'PROD', url: prod.url, token: 'good-token' }
  };

  try {
    const first = await runTask('copy-assets', { sourceEnv: 1, targetEnv: 2, sourceRoot: ROOT, concurrency: 3 }, envs);
    assert.equal(first.final.status, 'warning');
    assert.deepEqual(prod.listAssets(), [`${ROOT}/funds/1/1/a.pdf`, `${ROOT}/funds/1/2/b.pdf`, `${ROOT}/funds/2/1/c.pdf`]);
    assert.equal(prod.nodes.get(`${ROOT}/funds/1/2/b.pdf`).data.toString(), 'BBBB');
    assert.equal(first.items.filter((i) => i.status === 'success').length, 3);
    const failed = first.items.filter((i) => i.status === 'failed');
    assert.equal(failed.length, 1);
    assert.match(failed[0].source, /broken\.pdf$/);
    assert.equal(first.checkpoints.length, 3);
    assert.ok(first.artifacts.some((a) => a.kind === 'failures' && fs.existsSync(a.path)));
    assert.ok(first.logs.some((l) => l.k === 'section' && /Resumo/.test(l.m)));

    // Retomada: checkpoints anteriores sao pulados sem tocar o PROD
    const uploadsBefore = prod.stats.uploads;
    const second = await runTask('copy-assets', { sourceEnv: 1, targetEnv: 2, sourceRoot: ROOT }, envs, { completed: first.checkpoints });
    assert.equal(prod.stats.uploads, uploadsBefore);
    assert.equal(second.items.filter((i) => i.status === 'success').length, 0);

    // Reexecucao de falhas gera inventario com so o item que falhou
    const retryParams = await getTask('copy-assets').buildRetry({ sourceRoot: ROOT }, failed, { reportPath: (name) => path.join(dirs.reports, name) });
    assert.match(fs.readFileSync(retryParams.inputCsv, 'utf8'), /broken\.pdf/);
  } finally {
    await dev.stop();
    await prod.stop();
  }
});

test('copy-assets: token expirado pausa e retoma com credencial nova', async () => {
  const dev = createMockAem();
  const prod = createMockAem({ token: 'new-token' });
  dev.addAsset(`${ROOT}/x/a.pdf`, 'A');
  await dev.start();
  await prod.start();
  const envs = {
    1: { id: 1, name: 'DEV', url: dev.url, token: 'good-token' },
    2: { id: 2, name: 'PROD', url: prod.url, token: 'expired' }
  };

  try {
    let authRequests = 0;
    const result = await runTask('copy-assets', { sourceEnv: 1, targetEnv: 2, sourceRoot: `${ROOT}/x` }, envs, {
      onMessage(message, ctx) {
        if (message.type === 'auth-required') {
          authRequests += 1;
          assert.equal(message.envId, 2);
          setTimeout(() => ctx.resolveAuth({ envId: 2, decision: 'updated', credentials: { token: 'new-token' } }), 20);
        }
      }
    });
    assert.equal(authRequests, 1);
    assert.equal(result.final.status, 'success');
    assert.deepEqual(prod.listAssets(), [`${ROOT}/x/a.pdf`]);
  } finally {
    await dev.stop();
    await prod.stop();
  }
});

test('copy-assets: 401 de requisicao em voo com token antigo nao pausa de novo', async () => {
  const dev = createMockAem();
  const prod = createMockAem({ token: 'token-1', latencyMs: 80 });
  for (let i = 0; i < 40; i += 1) dev.addAsset(`${ROOT}/voo/${i}.pdf`, `A${i}`);
  await dev.start();
  await prod.start();
  const envs = {
    1: { id: 1, name: 'DEV', url: dev.url, token: 'good-token' },
    2: { id: 2, name: 'PROD', url: prod.url, token: 'token-1' }
  };

  try {
    let authRequests = 0;
    let revoked = false;
    const result = await runTask('copy-assets', { sourceEnv: 1, targetEnv: 2, sourceRoot: `${ROOT}/voo`, concurrency: 8 }, envs, {
      onMessage(message, ctx) {
        // expira o token com varias requisicoes em andamento
        if (!revoked && message.type === 'batch' && message.checkpoints.length) {
          revoked = true;
          prod.setToken('token-2');
        }
        if (message.type === 'auth-required') {
          authRequests += 1;
          setImmediate(() => ctx.resolveAuth({ envId: 2, decision: 'updated', credentials: { token: 'token-2' } }));
        }
      }
    });
    assert.equal(authRequests, 1);
    assert.equal(result.final.status, 'success');
    assert.equal(prod.listAssets(`${ROOT}/voo`).length, 40);
  } finally {
    await dev.stop();
    await prod.stop();
  }
});

test('publicacao: espera processar, publica enviados e (opcional) os que ja existiam', async () => {
  const dev = createMockAem();
  const prod = createMockAem({ processingPolls: 2 });
  for (let i = 0; i < 6; i += 1) dev.addAsset(`${ROOT}/pub/${i}.pdf`, `P${i}`);
  prod.addAsset(`${ROOT}/pub/0.pdf`, 'ja existia');
  await dev.start();
  await prod.start();
  const envs = {
    1: { id: 1, name: 'DEV', url: dev.url, token: 'good-token' },
    2: { id: 2, name: 'PROD', url: prod.url, token: 'good-token' }
  };

  try {
    const base = { sourceEnv: 1, targetEnv: 2, sourceRoot: `${ROOT}/pub`, concurrency: 3, resume: false, publishWaitMinutes: 1 };
    const noPublish = await runTask('copy-assets', { ...base }, envs);
    assert.equal(noPublish.final.status, 'success');
    assert.equal(prod.stats.publishes, 0);

    const run = await runTask('copy-assets', { ...base, targetRoot: `${ROOT}/pub2`, publish: true }, envs);
    assert.equal(run.final.status, 'success');
    // 6 enviados e publicados, cada um so depois de "processed"
    assert.equal(prod.published.size, 6);
    for (const [assetPath, info] of prod.published) {
      assert.equal(info.cmd, 'Activate');
      assert.equal(info.state, 'processed', `${assetPath} publicado antes de processar`);
    }
    assert.equal(run.items.filter((i) => i.stage === 'publicacao' && i.status === 'success').length, 6);

    // ja existiam: so publica com publishSkipped
    const skipped = await runTask('copy-assets', { ...base, publish: true }, envs);
    assert.equal(prod.published.has(`${ROOT}/pub/0.pdf`), false);
    const withSkipped = await runTask('copy-assets', { ...base, publish: true, publishSkipped: true }, envs);
    assert.equal(withSkipped.final.status, 'success');
    assert.equal(prod.published.has(`${ROOT}/pub/0.pdf`), true);
    assert.equal(skipped.items.filter((i) => i.stage === 'publicacao').length, 0);
  } finally {
    await dev.stop();
    await prod.stop();
  }
});

test('publicacao: sem permissao de replicar nao pausa a execucao e gera nao-publicados', async () => {
  const dev = createMockAem();
  const prod = createMockAem({ denyReplicate: true, processingPolls: 0 });
  dev.addAsset(`${ROOT}/negado/a.pdf`, 'A');
  await dev.start();
  await prod.start();
  const envs = {
    1: { id: 1, name: 'DEV', url: dev.url, token: 'good-token' },
    2: { id: 2, name: 'PROD', url: prod.url, token: 'good-token' }
  };
  try {
    let authRequests = 0;
    const run = await runTask('copy-assets', { sourceEnv: 1, targetEnv: 2, sourceRoot: `${ROOT}/negado`, resume: false, publish: true }, envs, {
      onMessage(message) { if (message.type === 'auth-required') authRequests += 1; }
    });
    assert.equal(authRequests, 0);
    assert.equal(run.final.status, 'warning');
    assert.ok(prod.nodes.has(`${ROOT}/negado/a.pdf`));
    const failed = run.items.find((i) => i.stage === 'publicacao' && i.status === 'failed');
    assert.match(failed.detail, /403.*permissão de replicar/);
    const report = run.artifacts.find((a) => a.label.startsWith('Não publicados'));
    assert.match(fs.readFileSync(report.path, 'utf8'), /negado\/a\.pdf/);

    // Reexecutar falhas: nao reenvia o binario, so tenta publicar de novo
    const retryParams = await getTask('copy-assets').buildRetry({ sourceEnv: 1, targetEnv: 2, sourceRoot: `${ROOT}/negado`, publish: true }, [failed], { reportPath: (name) => path.join(dirs.reports, name) });
    assert.equal(retryParams.publishSkipped, true);
    assert.equal(retryParams.resume, false);
  } finally {
    await dev.stop();
    await prod.stop();
  }
});

test('upload-missing: baixa do portal pelo doc_caminho quando nao ha arquivo local', async () => {
  const http = require('http');
  const portalHits = [];
  const portal = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    portalHits.push(pathname);
    if (pathname.endsWith('Nao Existe.pdf')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    res.end(`PDF de ${pathname}`);
  });
  await new Promise((resolve) => portal.listen(0, '127.0.0.1', resolve));
  const portalUrl = `http://127.0.0.1:${portal.address().port}`;

  const aem = createMockAem();
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
  aem.addAsset(`${base}/50/1/JaEsta_d=01-02-2024.pdf`, 'ja');
  await aem.start();
  const envs = { 1: { id: 1, name: 'AEM', url: aem.url, token: 'good-token' } };

  const localRoot = path.join(tmp, 'baixar-faltantes');
  const csvPath = path.join(tmp, 'faltantes-download.csv');
  const line = (file, uploadName, fund) => [
    'SBFDO_FUNDDOCUMENT.csv', '2', fund, '1', `/Upload Documents/Funds/${fund}/1/${file}`, uploadName,
    path.join(localRoot, fund, '1', uploadName), `funds/${fund}/1/${uploadName}`, `${base}/${fund}/1/${uploadName}`
  ].map((v) => (String(v).includes(',') ? `"${v}"` : v)).join(',');
  fs.writeFileSync(csvPath, [
    'fonte_csv,linha,fundo_id,categoria_id,doc_caminho,arquivo_upload,local_path,relative_path,aem_path',
    line('Regulamento Com Espaco.pdf', 'Regulamento Com Espaco_d=10-10-2020.pdf', '40'),
    line('JaEsta.pdf', 'JaEsta.pdf', '50'),
    line('Nao Existe.pdf', 'Nao Existe.pdf', '60')
  ].join('\n'));

  try {
    const run = await runTask('upload-missing', { env: 1, csv: csvPath, concurrency: 3, sourceBaseUrl: portalUrl }, envs);
    assert.equal(run.final.status, 'warning');
    // baixou pelo caminho da planilha, salvou no local_path e subiu com o nome de upload
    assert.ok(portalHits.includes('/Upload Documents/Funds/40/1/Regulamento Com Espaco.pdf'));
    assert.equal(aem.nodes.get(`${base}/40/1/Regulamento Com Espaco_d=10-10-2020.pdf`).data.toString(), 'PDF de /Upload Documents/Funds/40/1/Regulamento Com Espaco.pdf');
    assert.ok(fs.existsSync(path.join(localRoot, '40', '1', 'Regulamento Com Espaco_d=10-10-2020.pdf')));
    // ja existia no AEM (com _d=): nem baixou
    assert.ok(!portalHits.some((hit) => hit.includes('JaEsta')));
    // 404 no portal: falha de download, sem arquivo .part sobrando
    const failed = run.items.find((i) => i.status === 'failed');
    assert.equal(failed.stage, 'download');
    assert.match(failed.detail, /404/);
    assert.ok(!fs.existsSync(path.join(localRoot, '60', '1', 'Nao Existe.pdf.part')));

    // segunda execucao: reaproveita o arquivo local, nao baixa de novo
    aem.nodes.delete(`${base}/40/1/Regulamento Com Espaco_d=10-10-2020.pdf`);
    const hitsBefore = portalHits.length;
    await runTask('upload-missing', { env: 1, csv: csvPath, concurrency: 3, sourceBaseUrl: portalUrl }, envs);
    assert.equal(portalHits.filter((hit) => hit.includes('Regulamento')).length, 1);
    assert.equal(portalHits.length - hitsBefore, 1); // so o "Nao Existe" de novo

    // download desligado: vira "ausente local"
    const off = await runTask('upload-missing', { env: 1, csv: csvPath, concurrency: 3, sourceBaseUrl: portalUrl, downloadMissing: false }, envs);
    assert.ok(off.items.some((i) => i.stage === 'local' && /download desligado/.test(i.detail)));
  } finally {
    await aem.stop();
    await new Promise((resolve) => portal.close(resolve));
  }
});

test('publish-assets: acha nao publicados por pasta e publica em lotes', async () => {
  const aem = createMockAem();
  const base = `${ROOT}/publicar`;
  aem.addAsset(`${base}/a/ja1.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/a/ja2.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/a/processando.pdf`, 'x', { processing: true });
  for (let i = 1; i <= 4; i += 1) aem.addAsset(`${base}/a/novo${i}.pdf`, 'x');
  for (let i = 1; i <= 3; i += 1) aem.addAsset(`${base}/a/sub/b${i}.pdf`, 'x');
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };

  try {
    // Simulacao: nao publica nada, lista os 7 + o em processamento
    const dry = await runTask('publish-assets', { env: 1, source: 'folders', roots: [base], dryRun: true }, envs);
    assert.equal(aem.stats.replicateCalls || 0, 0);
    assert.equal(dry.items.filter((i) => i.status === 'pending').length, 7);
    const dryCsv = fs.readFileSync(dry.artifacts.find((a) => a.kind === 'unpublished').path, 'utf8');
    assert.match(dryCsv, /novo1\.pdf/);
    assert.match(dryCsv, /processando\.pdf,em processamento/);
    assert.doesNotMatch(dryCsv, /ja1\.pdf/);

    // Real, lotes de 3 com 2 em paralelo
    const run = await runTask('publish-assets', { env: 1, source: 'folders', roots: [base], batchSize: 3, parallelBatches: 2 }, envs);
    assert.equal(run.final.status, 'warning'); // sobrou 1 em processamento
    assert.equal(run.items.filter((i) => i.status === 'success').length, 7);
    assert.equal(aem.stats.maxBatch, 3);
    assert.equal(aem.stats.replicateCalls, 3); // 7 arquivos em lotes de 3
    assert.ok(!aem.published.has(`${base}/a/processando.pdf`));
    assert.ok(aem.published.has(`${base}/a/sub/b3.pdf`));

    // Rodando de novo, nada a publicar
    const again = await runTask('publish-assets', { env: 1, source: 'folders', roots: [base], batchSize: 3 }, envs);
    assert.equal(again.items.filter((i) => i.status === 'success').length, 0);

    // CSV: ja publicado, inexistente, em processamento (com opcao) e um que o AEM recusa no lote
    aem.addAsset(`${base}/c/rejeitar.pdf`, 'x');
    aem.addAsset(`${base}/c/bom.pdf`, 'x');
    const csvPath = path.join(tmp, 'publicar.csv');
    fs.writeFileSync(csvPath, ['aem_path', `${base}/a/ja1.pdf`, `${base}/a/nao-existe.pdf`, `${base}/a/processando.pdf`, `${base}/c/rejeitar.pdf`, `${base}/c/bom.pdf`].join('\n'));
    const fromCsv = await runTask('publish-assets', { env: 1, source: 'csv', csv: csvPath, batchSize: 10, publishProcessing: true }, envs);
    assert.ok(aem.published.has(`${base}/a/processando.pdf`));
    assert.ok(aem.published.has(`${base}/c/bom.pdf`), 'lote que falhou deve cair para publicacao individual');
    assert.ok(!aem.published.has(`${base}/c/rejeitar.pdf`));
    assert.ok(fromCsv.items.some((i) => i.target === `${base}/a/nao-existe.pdf` && /não existe/.test(i.detail)));
    const failed = fromCsv.items.find((i) => i.stage === 'publicacao' && i.status === 'failed');
    assert.equal(failed.target, `${base}/c/rejeitar.pdf`);

    // Reexecutar falhas: CSV so com o que falhou
    const retryParams = await getTask('publish-assets').buildRetry({ env: 1, source: 'folders' }, [failed], { reportPath: (name) => path.join(dirs.reports, name) });
    assert.equal(retryParams.source, 'csv');
    assert.match(fs.readFileSync(retryParams.csv, 'utf8'), /rejeitar\.pdf/);
  } finally {
    await aem.stop();
  }
});

test('publish-assets: pasta grande demais (300) e listada em paginas pela Assets API', async () => {
  const aem = createMockAem({ bigFolderThreshold: 5, processingPolls: 0 });
  const base = `${ROOT}/grande`;
  // 2.500 subpastas (3 paginas de 1000) com 1 asset cada + 2 assets direto na raiz
  for (let i = 0; i < 2500; i += 1) aem.addAsset(`${base}/${i}/1/doc${i}.pdf`, 'x', { published: i % 2 === 0 });
  aem.addAsset(`${base}/raiz1.pdf`, 'x');
  aem.addAsset(`${base}/raiz2.pdf`, 'x', { published: true });
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };

  try {
    const run = await runTask('publish-assets', { env: 1, source: 'folders', roots: [base], dryRun: true, listConcurrency: 20 }, envs);
    assert.equal(run.final.status, 'success');
    assert.equal(aem.stats.apiPages, 3);
    const pending = run.items.filter((i) => i.status === 'pending').map((i) => i.target);
    assert.equal(pending.length, 1250 + 1); // impares + raiz1
    assert.ok(pending.includes(`${base}/raiz1.pdf`));
    assert.ok(pending.includes(`${base}/1/1/doc1.pdf`));
    assert.ok(!pending.includes(`${base}/0/1/doc0.pdf`));
    assert.ok(run.logs.some((l) => /Listando .*grande: 2502 de 2502/.test(l.m)));
  } finally {
    await aem.stop();
  }
});

test('publish-assets: pastas das planilhas, sem listar a raiz', async () => {
  // raiz "grande demais" e Assets API listando: nenhum dos dois pode ser usado
  const aem = createMockAem({ bigFolderThreshold: 2, processingPolls: 0 });
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
  aem.addAsset(`${base}/7/1/Reg_d=18-10-2023.pdf`, 'x');                    // nao publicado (nome com _d=)
  aem.addAsset(`${base}/7/1/OutroDaPasta.pdf`, 'x');                         // nao esta na planilha, mesma pasta
  aem.addAsset(`${base}/8/2/Ja.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/NewFund175/1/1/R_d=18-10-2023.pdf`, 'x');
  for (let i = 100; i < 110; i += 1) aem.addFolder(`${base}/${i}`);          // deixa a raiz "grande"
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };

  const sbfdo = path.join(tmp, 'SBFDO_publicar.csv');
  fs.writeFileSync(sbfdo, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID',
    '13;1;/Upload Documents/Funds/13/1/Reg.pdf;2023-10-18 00:00:00.000;7',
    '13;2;/Upload Documents/Funds/13/2/Ja.pdf;NULL;8',
    '13;3;/Upload Documents/Funds/13/3/NuncaSubiu.pdf;NULL;9'
  ].join('\n'));
  const newfund = path.join(tmp, 'TB_NEWFUNDO175_publicar.csv');
  fs.writeFileSync(newfund, [
    'ID;DOC_CAMINHO;DOC_DATA_REFERECIA;FUNDO175_ID;CATEGORIA_ID',
    '1;/Upload Documents/Funds/Fund175/2/1/R.pdf;2023-10-18 00:00:00.000;1;1'
  ].join('\n'));

  try {
    const run = await runTask('publish-assets', { env: 1, source: 'spreadsheets', files: [sbfdo, newfund], batchSize: 10 }, envs);
    assert.equal(aem.stats.apiPages || 0, 0, 'nao deve listar a raiz pela Assets API');
    assert.ok(aem.published.has(`${base}/7/1/Reg_d=18-10-2023.pdf`));
    assert.ok(aem.published.has(`${base}/7/1/OutroDaPasta.pdf`), 'todos os assets da pasta');
    assert.ok(aem.published.has(`${base}/NewFund175/1/1/R_d=18-10-2023.pdf`));
    assert.equal(run.items.filter((i) => i.status === 'success').length, 3);
    const missing = fs.readFileSync(run.artifacts.find((a) => a.label.startsWith('Pastas das planilhas')).path, 'utf8');
    assert.match(missing, /funds\/9\/3/);
    assert.equal(run.final.status, 'success');
  } finally {
    await aem.stop();
  }
});

test('publish-assets: pasta que o AEM nao lista falha rapido e orienta usar planilhas/CSV', async () => {
  const aem = createMockAem({ bigFolderThreshold: 2, apiAssetsStatus: 503 });
  for (let i = 0; i < 5; i += 1) aem.addFolder(`${ROOT}/enorme/${i}`);
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  try {
    const startedAt = Date.now();
    const run = await runTask('publish-assets', { env: 1, source: 'folders', roots: [`${ROOT}/enorme`], dryRun: true }, envs);
    assert.equal(run.final.status, 'failed');
    assert.match(run.final.error, /não consegue listar .*enorme.*planilhas de documentos ou CSV/);
    assert.equal(aem.stats.apiPages, 2, 'so 2 tentativas na listagem paginada');
    assert.ok(Date.now() - startedAt < 20000);
  } finally {
    await aem.stop();
  }
});

test('publish-assets: CSV vazio falha e reexecucao de pasta grande e recusada', async () => {
  const aem = createMockAem();
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  const task = getTask('publish-assets');
  try {
    const emptyCsv = path.join(tmp, 'vazio.csv');
    fs.writeFileSync(emptyCsv, 'aem_path\n');
    const run = await runTask('publish-assets', { env: 1, source: 'csv', csv: emptyCsv }, envs);
    assert.equal(run.final.status, 'failed');
    assert.match(run.final.error, /CSV sem caminhos/);

    const reportPath = (name) => path.join(dirs.reports, name);
    // falha de listagem da raiz grande: recusa com orientacao
    await assert.rejects(
      task.buildRetry({ source: 'folders', roots: ['/content/dam/x/funds'] }, [
        { status: 'failed', stage: 'verificacao', source: '/content/dam/x/funds', target: null, detail: 'falha ao ler a pasta: listar /content/dam/x/funds (a partir de 0): sem resposta em 90000ms (timeout)' }
      ], { reportPath }),
      /Pastas das planilhas de documentos ou CSV/
    );
    // falha de leitura de pasta comum: varre de novo so aquela pasta
    const folderRetry = await task.buildRetry({ source: 'folders', roots: ['/content/dam/x'] }, [
      { status: 'failed', stage: 'verificacao', source: '/content/dam/x/a', target: null, detail: 'falha ao ler a pasta: HTTP 500' }
    ], { reportPath });
    assert.deepEqual(folderRetry.roots, ['/content/dam/x/a']);
    assert.equal(folderRetry.source, 'folders');
  } finally {
    await aem.stop();
  }
});

test('audit-assets: relatorios de duplicados e faltantes a partir das planilhas', async () => {
  const aem = createMockAem({ bigFolderThreshold: 2 });
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
  aem.addAsset(`${base}/7/1/Reg.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/1/Reg_d=18-10-2023.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/1/Extra_d=01-01-2026.pdf`, 'x');
  for (let i = 100; i < 105; i += 1) aem.addFolder(`${base}/${i}`);
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  const sheet = path.join(tmp, 'SBFDO_auditoria.csv');
  fs.writeFileSync(sheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID',
    '13;1;/Upload Documents/Funds/13/1/Reg.pdf;2023-10-18 00:00:00.000;7',
    '13;2;/Upload Documents/Funds/13/2/Falta.pdf;NULL;8'
  ].join('\n'));
  try {
    const run = await runTask('audit-assets', { env: 1, files: [sheet] }, envs);
    assert.equal(run.final.status, 'success');
    assert.equal(aem.stats.apiPages || 0, 0);
    const read = (label) => fs.readFileSync(run.artifacts.find((a) => a.label.startsWith(label)).path, 'utf8');
    const duplicates = read('Duplicados');
    assert.match(duplicates, /7\/1\/Reg\.pdf,duplicado_com_e_sem_data,Reg\.pdf \| Reg_d=18-10-2023\.pdf,sim/);
    assert.match(read('Faltantes'), /Falta\.pdf/);
    const report = read('Auditoria');
    assert.match(report, /^fora_da_planilha,.*Extra_d=01-01-2026\.pdf/m);
    assert.doesNotMatch(report, /^ok,/m);
  } finally {
    await aem.stop();
  }
});

test('orphan-assets: lista o que esta no AEM e nao nas planilhas, com motivo e publicacao', async () => {
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
  // funds nao lista nem por .N.json nem pela Assets API: subpastas pelo QueryBuilder
  const aem = createMockAem({ wideFolders: [base], apiAssetsStatus: 500 });
  aem.addAsset(`${base}/7/1/Reg_d=18-10-2023.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/1/Extra.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/9/Cat.pdf`, 'x');
  aem.addAsset(`${base}/7/2/Reg.pdf`, 'x');
  aem.addAsset(`${base}/99/1/Velho.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/Solto.pdf`, 'x');
  aem.addAsset(`${base}/NewFund175/5/3/Novo.pdf`, 'x');
  aem.addAsset(`${base}/NewFund175/5/3/Lamina.pdf`, 'x');
  aem.addAsset(`${base}/ignorar/1/1/x.pdf`, 'x');
  // pasta pelo ID do fundo (FDO_FUN_N_ID=13), com _d= de outra data
  aem.addAsset(`${base}/13/1/Reg_d=01-01-2020.pdf`, 'x');
  // nome ajustado na subida: "(20.....PDF" virou "(20-" + _d=
  aem.addAsset(`${base}/7/1/Ata (20-_d=01-01-2015.pdf`, 'x');
  // Fund175: caminho do DOC_CAMINHO (NEWFUNDO175) e da TB_FUNDO175
  aem.addAsset(`${base}/Fund175/8/3/Lamina_d=01-01-2024.pdf`, 'x');
  aem.addAsset(`${base}/Fund175/4/1/Antigo_d=30-09-2023.pdf`, 'x');
  aem.addAsset(`${base}/Fund175/4/1/Sobra.pdf`, 'x');
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  const oldSheet = path.join(tmp, 'SBFDO_orfaos.csv');
  fs.writeFileSync(oldSheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID',
    '13;1;/Upload Documents/Funds/13/1/Reg.pdf;2023-10-18 00:00:00.000;7',
    '13;1;/Upload Documents/Funds/13/1/Ata (20.....PDF;NULL;7'
  ].join('\n'));
  const newSheet = path.join(tmp, 'TB_NEWFUNDO175_DOCUMENTO_orfaos.csv');
  fs.writeFileSync(newSheet, [
    'FUNDO175_ID;CATEGORIA_ID;DOC_CAMINHO;DOC_DATA_REFERECIA',
    '5;3;/Upload Documents/Funds/Fund175/8/3/Lamina.pdf;NULL'
  ].join('\n'));
  const fund175Sheet = path.join(tmp, 'TB_FUNDO175_DOCUMENTO_orfaos.csv');
  fs.writeFileSync(fund175Sheet, [
    'idFundoArquivo;idFundo;idDocumentoCategoria;arquivo;dtCreate;dtUpdate;dataReferencia',
    '1;4;1;/Upload Documents/Funds/Fund175/4/1/Antigo.pdf;30/09/2023 01:00:39;NULL;30/09/2023 00:00:00'
  ].join('\n'));
  const sheets = [oldSheet, newSheet, fund175Sheet];
  try {
    const run = await runTask('orphan-assets', { env: 1, files: sheets, ignorePaths: [`${base}/ignorar`] }, envs);
    assert.equal(run.final.status, 'success', run.final.error);
    const read = (label) => fs.readFileSync(run.artifacts.find((a) => a.label.startsWith(label)).path, 'utf8');
    const report = read('Fora da planilha');
    const reasonOf = (file) => report.split('\n').find((line) => line.includes(`/${file},`))?.split(',')[0];
    assert.equal(reasonOf('Extra.pdf'), 'arquivo_fora_da_planilha');
    assert.equal(reasonOf('Cat.pdf'), 'categoria_fora_da_planilha');
    assert.equal(reasonOf('Reg.pdf'), 'em_outra_pasta');
    assert.equal(reasonOf('Velho.pdf'), 'fundo_fora_da_planilha');
    assert.equal(reasonOf('Solto.pdf'), 'fora_da_estrutura');
    assert.equal(reasonOf('Novo.pdf'), 'arquivo_fora_da_planilha');
    assert.equal(reasonOf('Sobra.pdf'), 'arquivo_fora_da_planilha');
    assert.doesNotMatch(report, /Reg_d=18-10-2023|Lamina|Antigo|Ata \(20|ignorar/);
    assert.match(report.split('\n').find((line) => line.includes('/Velho.pdf,')), /,sim,/);
    assert.match(read('Resumo por pasta'), /\/funds\/99\/1,oldfunds,99,1,fundo_fora_da_planilha,1,1,/);
    assert.equal(run.items.filter((i) => i.status === 'extra').length, 7);

    assert.doesNotMatch(report, /Reg_d=01-01-2020/);

    const full = await runTask('orphan-assets', { env: 1, files: sheets, includeInSheet: true }, envs);
    assert.match(fs.readFileSync(full.artifacts.find((a) => a.kind === 'orphans').path, 'utf8'), /^na_planilha,Lamina\.pdf,/m);

    const reportOf = (result) => fs.readFileSync(result.artifacts.find((a) => a.kind === 'orphans').path, 'utf8');
    const lineOf = (text, file) => text.split('\n').find((line) => line.includes(`/${file},`)) || '';
    assert.match(lineOf(reportOf(full), 'Ata (20-_d=01-01-2015.pdf'), /^na_planilha,.*,nome com caracteres diferentes,/);
    const byDocument = reportOf(await runTask('orphan-assets', { env: 1, files: sheets, fundFolder: 'document' }, envs));
    assert.match(lineOf(byDocument, 'Reg_d=01-01-2020.pdf'), /^em_outra_pasta,/);
    assert.match(lineOf(byDocument, 'Lamina_d=01-01-2024.pdf'), /^em_outra_pasta,/);
    const strictNames = reportOf(await runTask('orphan-assets', { env: 1, files: sheets, looseNames: false }, envs));
    assert.match(lineOf(strictNames, 'Ata (20-_d=01-01-2015.pdf'), /^arquivo_fora_da_planilha,/);
  } finally {
    await aem.stop();
  }
});

test('delete-orphans: despublica e exclui o relatorio de fora da planilha', async () => {
  const base = `${ROOT}/funds`;
  const aem = createMockAem();
  aem.addAsset(`${base}/7/1/Reg.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/1/Extra.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/1/rejeitar.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/7/9/Cat.pdf`, 'x');
  aem.addAsset(`${base}/7/2/Reg.pdf`, 'x');
  aem.addAsset(`${base}/99/1/Velho.pdf`, 'x', { published: true });
  aem.addAsset(`${base}/99/2/Preservar.pdf`, 'x');
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  const sheet = path.join(tmp, 'SBFDO_excluir.csv');
  fs.writeFileSync(sheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID',
    '7;1;/Upload Documents/Funds/7/1/Reg.pdf;NULL;7'
  ].join('\n'));
  try {
    const orphans = await runTask('orphan-assets', { env: 1, files: [sheet], roots: [base], includeInSheet: true }, envs);
    const csv = orphans.artifacts.find((a) => a.kind === 'orphans').path;
    const wrongCsv = path.join(tmp, 'faltantes.csv');
    fs.writeFileSync(wrongCsv, `aem_path\n${base}/7/1/Reg.pdf\n`);
    const wrong = await runTask('delete-orphans', { env: 1, publishUrl: aem.publishUrl, csv: wrongCsv, dryRun: false }, envs);
    assert.equal(wrong.final.status, 'failed');
    assert.match(wrong.final.error, /faltam as colunas motivo e aem_path/);

    const dry = await runTask('delete-orphans', { env: 1, publishUrl: aem.publishUrl, csv }, envs);
    assert.equal(dry.final.status, 'success', dry.final.error);
    assert.equal(aem.listAssets(base).length, 7);
    assert.equal(aem.stats.deletes, 0);
    const plan = fs.readFileSync(dry.artifacts.find((a) => a.kind === 'orphans-delete-plan').path, 'utf8');
    assert.doesNotMatch(plan, /7\/1\/Reg\.pdf|7\/2\/Reg\.pdf/);
    assert.match(plan, /^fundo_fora_da_planilha,.*\/99\/1\/Velho\.pdf,sim,sim \(200\),não,,não,simulacao,"seria despublicado, conferido no publish e excluído"$/m);

    const limited = await runTask('delete-orphans', { env: 1, publishUrl: aem.publishUrl, csv, dryRun: false, maxItems: 1, ignorePaths: [`${base}/99/2`] }, envs);
    assert.equal(limited.final.status, 'success', limited.final.error);
    assert.equal(aem.listAssets(base).length, 6);

    const real = await runTask('delete-orphans', { env: 1, publishUrl: aem.publishUrl, csv, dryRun: false, batchSize: 10, ignorePaths: [`${base}/99/2`] }, envs);
    assert.equal(real.final.status, 'warning');
    // na planilha e em outra pasta ficam; rejeitar nao despublicou, entao nao foi excluido
    assert.deepEqual(aem.listAssets(base), [`${base}/7/1/Reg.pdf`, `${base}/7/1/rejeitar.pdf`, `${base}/7/2/Reg.pdf`, `${base}/99/2/Preservar.pdf`]);
    assert.equal(aem.published.get(`${base}/99/1/Velho.pdf`).cmd, 'Deactivate');
    assert.equal(aem.published.get(`${base}/7/1/rejeitar.pdf`).cmd, 'Activate');
    // "nao publicado" no author tambem e despublicado antes de excluir
    assert.equal(aem.published.get(`${base}/7/9/Cat.pdf`).cmd, 'Deactivate');
    const failed = real.items.filter((i) => i.status === 'failed');
    assert.deepEqual(failed.map((i) => i.target), [`${base}/7/1/rejeitar.pdf`]);
    assert.equal(real.items.filter((i) => i.stage === 'nao_encontrado').length, 1);

    const withOtherFolder = await runTask('delete-orphans', { env: 1, publishUrl: aem.publishUrl, csv, dryRun: false, includeOtherFolder: true, unpublish: false, ignorePaths: [`${base}/7/1`, `${base}/99/2`] }, envs);
    assert.equal(withOtherFolder.final.status, 'success', withOtherFolder.final.error);
    assert.equal(aem.nodes.has(`${base}/7/2/Reg.pdf`), false);
    assert.equal(aem.nodes.has(`${base}/7/1/Reg.pdf`), true);

    const retry = await getTask('delete-orphans').buildRetry({ csv }, failed, { reportPath: (name) => path.join(tmp, name) });
    assert.match(fs.readFileSync(retry.csv, 'utf8'), /^arquivo_fora_da_planilha,.*rejeitar\.pdf$/m);
  } finally {
    await aem.stop();
  }
});

test('duplicate-assets: separa duplicado do banco e da carga e diz o que pode apagar', async () => {
  const { readCsvObjects } = require('../src/core/csv');
  const base = `${ROOT}/funds`;
  const aem = createMockAem({ wideFolders: [base], apiAssetsStatus: 500 });
  const day = (d) => Date.UTC(2023, 9, d);
  // carga: uma linha (Reg.pdf, ref. 19/10/2023), tres copias no AEM
  aem.addAsset(`${base}/7/1/Reg_d=19-10-2023.pdf`, 'conteudo-A', { createdAt: day(19) });
  aem.addAsset(`${base}/7/1/Reg_d=18-10-2023.pdf`, 'conteudo-A', { createdAt: day(20), published: true });
  aem.addAsset(`${base}/7/1/Reg.pdf`, 'conteudo-A', { createdAt: day(1) });
  aem.addAsset(`${base}/7/1/Outro.pdf`, 'conteudo-X', { createdAt: day(1) });
  // banco + carga: duas linhas (502 e 507) e tres copias (507 subiu duas vezes)
  aem.addAsset(`${base}/7/1/Lamina_20231018143507.pdf`, 'conteudo-BB', { createdAt: day(18) + 7000 });
  aem.addAsset(`${base}/7/1/Lamina_20231018143502.pdf`, 'conteudo-BB', { createdAt: day(18) + 2000 });
  aem.addAsset(`${base}/7/1/Lamina_20231018143507 (1).pdf`, 'conteudo-BB', { createdAt: day(18) + 9000 });
  // banco: duas linhas, duas copias
  aem.addAsset(`${base}/7/4/Carta_1.pdf`, 'conteudo-E', { createdAt: day(2) });
  aem.addAsset(`${base}/7/4/Carta_2.pdf`, 'conteudo-E', { createdAt: day(1) });
  aem.addAsset(`${base}/7/2/Reg.pdf`, 'conteudo-A');
  // sem dam:sha1: baixa e calcula; Ata (1) nao tem linha
  aem.addAsset(`${base}/7/3/Ata.pdf`, 'conteudo-CCC', { sha1: false });
  aem.addAsset(`${base}/7/3/Ata (1).pdf`, 'conteudo-CCC', { sha1: false });
  aem.addAsset(`${base}/7/3/Ata (2).pdf`, 'conteudo-DDD', { sha1: false });
  // fora do banco
  aem.addAsset(`${base}/99/1/Velho.pdf`, 'conteudo-F');
  aem.addAsset(`${base}/99/1/Velho (1).pdf`, 'conteudo-F');
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  const sheet = path.join(tmp, 'SBFDO_duplicados.csv');
  fs.writeFileSync(sheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_CREATE;FDO_D_DATEREFERENCE;FDO_N_ID',
    // data no formato da exportacao .xlsx (DD/MM/AAAA)
    '7;1;/Upload Documents/Funds/7/1/Reg.pdf;19/10/2023 10:00:00;19/10/2023 00:00:00;7',
    '7;3;/Upload Documents/Funds/7/3/Ata.pdf;;NULL;7',
    // mesmo PDF cadastrado duas vezes na origem; o 507 foi criado antes
    '7;1;/Upload Documents/Funds/7/1/Lamina_20231018143502.pdf;18/10/2023 14:35:09;NULL;7',
    '7;1;/Upload Documents/Funds/7/1/Lamina_20231018143507.pdf;18/10/2023 14:35:01;NULL;7',
    '7;4;/Upload Documents/Funds/7/4/Carta_1.pdf;01/10/2023 08:00:00;NULL;7',
    '7;4;/Upload Documents/Funds/7/4/Carta_2.pdf;02/10/2023 08:00:00;NULL;7'
  ].join('\n'));
  const csvOf = (run, kind) => readCsvObjects(run.artifacts.find((a) => a.kind === kind).path).rows;
  try {
    const run = await runTask('duplicate-assets', { env: 1, roots: [base], files: [sheet] }, envs);
    assert.equal(run.final.status, 'success', run.final.error);
    const rows = csvOf(run, 'duplicates');
    const row = (file) => rows.find((r) => r.arquivo === file) || {};
    const verdict = (file) => [row(file).veredito, row(file).origem_copia, row(file).situacao_grupo].join(' ');

    // carga: a copia com o _d= da data da tabela e a fonte; as outras podem sair
    assert.equal(verdict('Reg_d=19-10-2023.pdf'), 'FONTE_DE_VERDADE banco duplicado_na_carga');
    assert.equal(verdict('Reg_d=18-10-2023.pdf'), 'PODE_APAGAR carga duplicado_na_carga');
    assert.equal(verdict('Reg.pdf'), 'PODE_APAGAR carga duplicado_na_carga');
    assert.match(row('Reg_d=18-10-2023.pdf').explicacao, /criada na carga\. A SBFDO_duplicados linha 2 \(FDO_N_ID 7\) do banco já é atendida por Reg_d=19-10-2023\.pdf/);
    assert.equal(row('Reg_d=19-10-2023.pdf').linha_banco, 'SBFDO_duplicados linha 2 (FDO_N_ID 7)');
    assert.equal(row('Reg_d=19-10-2023.pdf').criado_na_tabela, '19/10/2023 10:00:00');
    // colunas anteriores continuam
    assert.equal(row('Reg_d=19-10-2023.pdf').acao, 'manter');
    assert.equal(row('Reg_d=19-10-2023.pdf').por_que_manter, 'única cópia com linha no banco');
    assert.equal(row('Reg.pdf').acao, 'duplicado');
    assert.equal(row('Reg.pdf').na_planilha, 'sim');
    assert.equal(row('Reg.pdf').origem_duplicidade, 'subida');
    assert.match(row('Reg.pdf').copia_mantida, /Reg_d=19-10-2023\.pdf$/);

    // banco: cada copia com a sua linha; a linha mais antiga e a fonte
    assert.equal(verdict('Carta_1.pdf'), 'FONTE_DE_VERDADE banco duplicado_no_banco');
    assert.equal(verdict('Carta_2.pdf'), 'NAO_APAGAR banco duplicado_no_banco');
    assert.match(row('Carta_2.pdf').explicacao, /^Não apague: a SBFDO_duplicados linha 7 .*exclua antes esta linha do banco/);
    assert.equal(row('Carta_1.pdf').origem_duplicidade, 'planilha');

    // banco + carga
    assert.equal(verdict('Lamina_20231018143507.pdf'), 'FONTE_DE_VERDADE banco banco_e_carga');
    assert.equal(row('Lamina_20231018143507.pdf').por_que_manter, 'a linha mais antiga no banco');
    assert.equal(verdict('Lamina_20231018143502.pdf'), 'NAO_APAGAR banco banco_e_carga');
    assert.equal(verdict('Lamina_20231018143507 (1).pdf'), 'PODE_APAGAR carga banco_e_carga');

    // sem linha propria; hash calculado
    assert.equal(verdict('Ata.pdf'), 'FONTE_DE_VERDADE banco duplicado_na_carga');
    assert.equal(verdict('Ata (1).pdf'), 'PODE_APAGAR carga duplicado_na_carga');
    assert.equal(row('Ata.pdf').origem_hash, 'baixado');
    assert.equal(verdict('Velho (1).pdf'), 'PODE_APAGAR fora_do_banco fora_do_banco');
    assert.equal(rows.filter((r) => /Outro|Ata \(2\)|\/7\/2\//.test(r.aem_path)).length, 0);

    // relatorio por grupo
    const groups = csvOf(run, 'duplicates-groups');
    assert.equal(groups.length, 5);
    const lamina = groups.find((g) => g.fonte_de_verdade === 'Lamina_20231018143507.pdf');
    assert.equal(lamina.situacao_grupo, 'banco_e_carga');
    assert.equal(lamina.copias, '3');
    assert.equal(lamina.copias_com_linha_propria, '2');
    assert.equal(lamina.pode_apagar_arquivos, 'Lamina_20231018143507 (1).pdf');
    assert.equal(lamina.nao_apagar_arquivos, 'Lamina_20231018143502.pdf (SBFDO_duplicados linha 4 (FDO_N_ID 7))');
    // so o que pode apagar, e as linhas duplicadas no banco
    const deletable = csvOf(run, 'duplicates-deletable').map((r) => path.posix.basename(r.aem_path)).sort();
    assert.deepEqual(deletable, ['Ata (1).pdf', 'Lamina_20231018143507 (1).pdf', 'Reg.pdf', 'Reg_d=18-10-2023.pdf', 'Velho (1).pdf']);
    const dbRows = readCsvObjects(run.artifacts.find((a) => a.label.startsWith('Duplicados no banco')).path).rows;
    assert.deepEqual(dbRows.map((r) => `${r.papel}:${r.linha}`).sort(), ['duplicada no banco:4', 'duplicada no banco:7', 'fonte de verdade:5', 'fonte de verdade:6']);
    assert.equal(run.items.filter((i) => i.status === 'deletable').length, 5);
    assert.equal(run.items.filter((i) => i.status === 'protected').length, 2);
    const log = run.logs.map((l) => l.m).join('\n');
    assert.match(log, /PODE_APAGAR: +5 arquivo\(s\)/);
    assert.match(log, /\[banco_e_carga\] .*\/7\/1/);
    assert.equal(aem.listAssets(base).length, 15);

    // sem planilhas: nada vira "pode apagar"
    const noSheet = await runTask('duplicate-assets', { env: 1, roots: [base], hashMissing: false, keep: 'newest' }, envs);
    const rows2 = csvOf(noSheet, 'duplicates');
    assert.equal(rows2.filter((r) => r.veredito === 'PODE_APAGAR').length, 0);
    assert.equal(rows2.find((r) => r.arquivo === 'Reg_d=18-10-2023.pdf').veredito, 'FONTE_DE_VERDADE');
    assert.equal(rows2.find((r) => r.arquivo === 'Reg.pdf').veredito, 'REVISAR');
    assert.equal(rows2.find((r) => r.arquivo === 'Ata (2).pdf').situacao_grupo, 'nao_verificado');
  } finally {
    await aem.stop();
  }
});

test('delete-duplicates: despublica e exclui so as copias PODE_APAGAR com a fonte de verdade garantida', async () => {
  const { readCsvObjects } = require('../src/core/csv');
  const base = `${ROOT}/funds`;
  // o Deactivate leva uma consulta para chegar ao publish
  const aem = createMockAem({ publishLagPolls: 1 });
  const add = (file, data, published = true) => aem.addAsset(`${base}/${file}`, data, { published });
  const p0 = (file) => `${base}/${file}`;
  // ok: copia sem _d= (carga), fonte com _d=
  add('1/1/Ata.pdf', 'A'); add('1/1/Ata_d=02-07-2025.pdf', 'A');
  add('2/1/Carta.pdf', 'B'); add('2/1/Carta_d=03-07-2025.pdf', 'B');
  // fonte sumiu
  add('3/1/Sem.pdf', 'C');
  // conteudo mudou depois do relatorio
  add('4/1/Mudou.pdf', 'D'); add('4/1/Mudou_d=01-01-2024.pdf', 'outro conteudo');
  // fonte nao publicada
  add('5/1/Pub.pdf', 'E'); add('5/1/Pub_d=01-01-2024.pdf', 'E', false);
  // fonte tambem marcada para apagar
  add('6/1/X.pdf', 'F'); add('6/1/X_d=01-01-2024.pdf', 'F');
  // despublicacao recusada: nao exclui
  add('7/1/rejeitar.pdf', 'G'); add('7/1/rejeitar_d=01-01-2024.pdf', 'G');
  // fora_do_banco: fica de fora por padrao
  add('8/1/Velho (1).pdf', 'H'); add('8/1/Velho.pdf', 'H');
  // author diz "nao publicado", mas o publish tem: despublica do mesmo jeito
  add('11/1/SemStatus.pdf', 'S', false); add('11/1/SemStatus_d=01-01-2024.pdf', 'S');
  aem.published.set(p0('11/1/SemStatus.pdf'), { cmd: 'Activate', at: 0 });
  // distribuicao travada: continua no publish, nao exclui no author
  add('10/1/preso.pdf', 'P'); add('10/1/preso_d=01-01-2024.pdf', 'P');
  // fantasma: excluido no author sem despublicar (antes desta tarefa)
  add('9/1/Fantasma.pdf', 'Z'); add('9/1/Fantasma_d=01-01-2024.pdf', 'Z');
  aem.nodes.delete(p0('9/1/Fantasma.pdf'));
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  const p = (file) => `${base}/${file}`;
  const csv = path.join(tmp, 'duplicados-pode-apagar.csv');
  fs.writeFileSync(csv, [
    'motivo,aem_path,fonte_de_verdade,linha_banco_da_fonte,publicado,tamanho_bytes,explicacao',
    `duplicado_na_carga,${p('1/1/Ata.pdf')},${p('1/1/Ata_d=02-07-2025.pdf')},SBFDO linha 2,sim,1,"Pode apagar: x, y"`,
    `duplicado_na_carga,${p('2/1/Carta.pdf')},${p('2/1/Carta_d=03-07-2025.pdf')},SBFDO linha 3,sim,1,ok`,
    `duplicado_na_carga,${p('3/1/Sem.pdf')},${p('3/1/Sem_d=01-01-2024.pdf')},,sim,1,ok`,
    `duplicado_na_carga,${p('4/1/Mudou.pdf')},${p('4/1/Mudou_d=01-01-2024.pdf')},,sim,1,ok`,
    `duplicado_na_carga,${p('5/1/Pub.pdf')},${p('5/1/Pub_d=01-01-2024.pdf')},,sim,1,ok`,
    `duplicado_na_carga,${p('6/1/X.pdf')},${p('6/1/X_d=01-01-2024.pdf')},,sim,1,ok`,
    `duplicado_na_carga,${p('6/1/X_d=01-01-2024.pdf')},${p('6/1/X.pdf')},,sim,1,ok`,
    `banco_e_carga,${p('7/1/rejeitar.pdf')},${p('7/1/rejeitar_d=01-01-2024.pdf')},,sim,1,ok`,
    `fora_do_banco,${p('8/1/Velho (1).pdf')},${p('8/1/Velho.pdf')},,sim,1,ok`,
    `duplicado_na_carga,${p('11/1/SemStatus.pdf')},${p('11/1/SemStatus_d=01-01-2024.pdf')},,não,1,ok`,
    `duplicado_na_carga,${p('10/1/preso.pdf')},${p('10/1/preso_d=01-01-2024.pdf')},,sim,1,ok`,
    `duplicado_na_carga,${p('9/1/Fantasma.pdf')},${p('9/1/Fantasma_d=01-01-2024.pdf')},,sim,1,ok`
  ].join('\n'));
  const before = aem.listAssets(base).length;
  const outcomes = (run) => Object.fromEntries(run.items.map((i) => [path.posix.basename(i.target), i.stage]));
  try {
    const wrong = path.join(tmp, 'fora-da-planilha-errado.csv');
    fs.writeFileSync(wrong, `motivo,aem_path\narquivo_fora_da_planilha,${p('1/1/Ata.pdf')}\n`);
    const refused = await runTask('delete-duplicates', { env: 1, publishUrl: aem.publishUrl, publishWaitSeconds: 2, csv: wrong, dryRun: false }, envs);
    assert.equal(refused.final.status, 'failed');
    assert.match(refused.final.error, /faltam as colunas aem_path, fonte_de_verdade/);

    const dry = await runTask('delete-duplicates', { env: 1, publishUrl: aem.publishUrl, publishWaitSeconds: 2, csv }, envs);
    assert.equal(dry.final.status, 'warning', dry.final.error);
    assert.equal(aem.listAssets(base).length, before);
    assert.equal(aem.stats.deletes, 0);
    assert.deepEqual(outcomes(dry), {
      'Ata.pdf': 'simulacao', 'Carta.pdf': 'simulacao', 'rejeitar.pdf': 'simulacao', 'SemStatus.pdf': 'simulacao', 'preso.pdf': 'simulacao',
      'Sem.pdf': 'bloqueado', 'Mudou.pdf': 'bloqueado', 'Pub.pdf': 'bloqueado', 'X.pdf': 'bloqueado', 'X_d=01-01-2024.pdf': 'bloqueado',
      'Fantasma.pdf': 'fantasma_no_publish'
    });
    const detail = (run, file) => run.items.find((i) => path.posix.basename(i.target) === file).detail;
    assert.match(detail(dry, 'Fantasma.pdf'), /não existe no author, mas o publish ainda serve/);
    assert.match(detail(dry, 'Sem.pdf'), /fonte de verdade não existe mais/);
    assert.match(detail(dry, 'Mudou.pdf'), /conteúdo diferente da fonte de verdade/);
    assert.match(detail(dry, 'Pub.pdf'), /fonte de verdade não está publicada/);
    assert.match(detail(dry, 'X.pdf'), /também está marcada para apagar/);
    const plan = readCsvObjects(dry.artifacts.find((a) => a.kind === 'duplicates-delete-plan').path).rows;
    assert.equal(plan.find((r) => r.aem_path === p('1/1/Ata.pdf')).fonte_de_verdade, p('1/1/Ata_d=02-07-2025.pdf'));

    const limited = await runTask('delete-duplicates', { env: 1, publishUrl: aem.publishUrl, publishWaitSeconds: 2, csv, dryRun: false, maxItems: 1 }, envs);
    assert.equal(limited.final.status, 'success', limited.final.error);
    assert.equal(aem.nodes.has(p('1/1/Ata.pdf')), false);
    assert.equal(aem.published.get(p('1/1/Ata.pdf')).cmd, 'Deactivate');

    const real = await runTask('delete-duplicates', { env: 1, publishUrl: aem.publishUrl, publishWaitSeconds: 2, csv, dryRun: false, batchSize: 10 }, envs);
    assert.equal(real.final.status, 'warning');
    assert.deepEqual(outcomes(real), {
      'Ata.pdf': 'nao_encontrado', 'Carta.pdf': 'excluido', 'rejeitar.pdf': 'falha_despublicacao', 'SemStatus.pdf': 'excluido', 'preso.pdf': 'ainda_no_publish',
      'Sem.pdf': 'bloqueado', 'Mudou.pdf': 'bloqueado', 'Pub.pdf': 'bloqueado', 'X.pdf': 'bloqueado', 'X_d=01-01-2024.pdf': 'bloqueado',
      'Fantasma.pdf': 'fantasma_no_publish'
    });
    // tudo o que saiu do author foi despublicado antes, inclusive o "nao publicado" no author
    assert.equal(aem.published.get(p('11/1/SemStatus.pdf')).cmd, 'Deactivate');
    assert.equal(aem.published.get(p('2/1/Carta.pdf')).cmd, 'Deactivate');
    // preso: despublicado, mas o publish ainda serve; fica no author
    assert.equal(aem.published.get(p('10/1/preso.pdf')).cmd, 'Deactivate');
    assert.equal(aem.nodes.has(p('10/1/preso.pdf')), true);
    assert.match(detail(real, 'preso.pdf'), /publish ainda responde sim \(200\) após 2s: não excluído no author/);
    const result = readCsvObjects(real.artifacts.find((a) => a.label.startsWith('Resultado')).path).rows;
    const carta = result.find((r) => r.aem_path === p('2/1/Carta.pdf'));
    assert.deepEqual([carta.no_publish_antes, carta.despublicado, carta.no_publish_depois, carta.excluido], ['sim (200)', 'sim', 'não (404)', 'sim']);
    // fontes de verdade intactas; bloqueados, recusados e fora_do_banco ficam
    for (const file of ['1/1/Ata_d=02-07-2025.pdf', '2/1/Carta_d=03-07-2025.pdf', '4/1/Mudou.pdf', '5/1/Pub.pdf', '6/1/X.pdf', '6/1/X_d=01-01-2024.pdf', '7/1/rejeitar.pdf', '8/1/Velho (1).pdf']) {
      assert.equal(aem.nodes.has(p(file)), true, file);
    }
    assert.equal(aem.published.get(p('2/1/Carta_d=03-07-2025.pdf')).cmd, 'Activate');
    assert.equal(aem.listAssets(base).length, before - 3);

    // aceita tambem o CSV completo por arquivo, so com as linhas PODE_APAGAR
    const fullCsv = path.join(tmp, 'duplicados-mesmo-conteudo.csv');
    fs.writeFileSync(fullCsv, [
      // cabecalho real (resumido) de duplicados-mesmo-conteudo.csv
      'grupo,veredito,origem_copia,explicacao,acao,por_que_manter,arquivo,aem_path,copia_mantida,situacao_grupo',
      `1,FONTE_DE_VERDADE,banco,"fica, por regra",manter,nome mais curto,Velho.pdf,${p('8/1/Velho.pdf')},,fora_do_banco`,
      `1,PODE_APAGAR,fora_do_banco,"Pode apagar: mesmo PDF",duplicado,,Velho (1).pdf,${p('8/1/Velho (1).pdf')},${p('8/1/Velho.pdf')},fora_do_banco`,
      `2,NAO_APAGAR,banco,"Não apague",duplicado,,X.pdf,${p('6/1/X.pdf')},${p('6/1/X_d=01-01-2024.pdf')},duplicado_no_banco`
    ].join('\n'));
    const full = await runTask('delete-duplicates', { env: 1, publishUrl: aem.publishUrl, publishWaitSeconds: 2, csv: fullCsv, dryRun: false, situations: ['fora_do_banco'] }, envs);
    assert.equal(full.final.status, 'success', full.final.error);
    assert.equal(aem.nodes.has(p('8/1/Velho (1).pdf')), false);
    assert.equal(aem.nodes.has(p('6/1/X.pdf')), true);

    const failed = real.items.filter((i) => i.status === 'failed');
    const retry = await getTask('delete-duplicates').buildRetry({ csv }, failed, { reportPath: (name) => path.join(tmp, name) });
    assert.deepEqual(readCsvObjects(retry.csv).rows.map((r) => [r.motivo, path.posix.basename(r.aem_path), path.posix.basename(r.fonte_de_verdade)]).sort(), [
      ['banco_e_carga', 'rejeitar.pdf', 'rejeitar_d=01-01-2024.pdf'],
      ['duplicado_na_carga', 'Fantasma.pdf', 'Fantasma_d=01-01-2024.pdf'],
      ['duplicado_na_carga', 'preso.pdf', 'preso_d=01-01-2024.pdf']
    ]);
  } finally {
    await aem.stop();
  }
});

test('publish-assets: raiz ilegivel termina como falha, nao como concluida', async () => {
  const aem = createMockAem({ token: 'outro' });
  aem.addAsset(`${ROOT}/ilegivel/a/x.pdf`, 'x');
  await aem.start();
  const envs = { 1: { id: 1, name: 'PROD', url: aem.url, token: 'good-token' } };
  try {
    const run = await runTask('publish-assets', { env: 1, source: 'folders', roots: [`${ROOT}/ilegivel`], dryRun: true }, envs, {
      onMessage(message, ctx) {
        if (message.type === 'auth-required') ctx.resolveAuth({ envId: 1, decision: 'disable' });
      }
    });
    assert.equal(run.final.status, 'failed');
    assert.match(run.final.error, /Nenhuma pasta pôde ser lida/);
  } finally {
    await aem.stop();
  }
});

test('list-assets + delete-folder (simulacao e real)', async () => {
  const aem = createMockAem();
  for (let i = 0; i < 12; i += 1) aem.addAsset(`${ROOT}/lista/${i % 3}/sub/${i}.pdf`, 'x');
  await aem.start();
  const envs = { 1: { id: 1, name: 'DEV', url: aem.url, token: 'good-token' } };

  try {
    const listed = await runTask('list-assets', { env: 1, sourceRoot: `${ROOT}/lista`, depth: 2 }, envs);
    assert.equal(listed.final.status, 'success');
    const inventory = listed.artifacts.find((a) => a.kind === 'inventory');
    const lines = fs.readFileSync(inventory.path, 'utf8').trim().split('\n');
    assert.equal(lines[0], 'source_path');
    assert.equal(lines.length, 13);

    const dry = await runTask('delete-folder', { env: 1, folderPath: `${ROOT}/lista`, dryRun: true }, envs);
    assert.equal(dry.final.status, 'success');
    assert.equal(aem.listAssets(`${ROOT}/lista`).length, 12);

    const real = await runTask('delete-folder', { env: 1, folderPath: `${ROOT}/lista`, dryRun: false }, envs);
    assert.equal(real.final.status, 'success');
    assert.equal(aem.listAssets(`${ROOT}/lista`).length, 0);
    assert.equal(aem.nodes.has(`${ROOT}/lista`), false);
  } finally {
    await aem.stop();
  }
});

test('compare-assets e fund-documents aceitam o arquivo com ou sem _d= no AEM', async () => {
  const aem = createMockAem();
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
  const folder = `${base}/123/5`;
  aem.addAsset(`${folder}/TermoDeAdesao_Cid_123_2024101514393356_d=03-05-2024.pdf`, 'A'); // tabela sem data, AEM com _d=
  aem.addAsset(`${folder}/Igual.pdf`, 'B');                                                 // tabela com data, AEM sem _d=
  aem.addAsset(`${folder}/ComData_d=03-05-2024.pdf`, 'C');                                  // mesma data da tabela
  aem.addAsset(`${folder}/Parecido_d=03-05-2024.pdf`, 'D');                                 // nao pode casar com "Parecido2"
  await aem.start();
  const envs = { 1: { id: 1, name: 'AEM', url: aem.url, token: 'good-token' } };

  const sheet = path.join(tmp, 'variantes.csv');
  fs.writeFileSync(sheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID',
    '1;5;/Upload Documents/Funds/1/5/TermoDeAdesao_Cid_123_2024101514393356.pdf;NULL;123',
    '1;5;/Upload Documents/Funds/1/5/Igual.pdf;2024-05-03 00:00:00.000;123',
    '1;5;/Upload Documents/Funds/1/5/ComData.pdf;2024-05-03 00:00:00.000;123',
    '1;5;/Upload Documents/Funds/1/5/Parecido2.pdf;NULL;123',
    '1;5;/Upload Documents/Funds/1/5/Falta.pdf;NULL;123'
  ].join('\n'));

  try {
    const compare = await runTask('compare-assets', { env: 1, files: [sheet], damPath: base, concurrency: 5 }, envs);
    const missingCsv = fs.readFileSync(compare.artifacts.find((a) => a.kind === 'missing').path, 'utf8');
    assert.match(missingCsv, /Parecido2\.pdf/);
    assert.match(missingCsv, /Falta\.pdf/);
    assert.doesNotMatch(missingCsv, /TermoDeAdesao|Igual|ComData/);
    const matchesCsv = fs.readFileSync(compare.artifacts.find((a) => a.label.startsWith('Encontrados com nome diferente')).path, 'utf8');
    assert.match(matchesCsv, /TermoDeAdesao_Cid_123_2024101514393356\.pdf,TermoDeAdesao_Cid_123_2024101514393356_d=03-05-2024\.pdf/);

    // Upload de fundos nao duplica o que ja existe com outro sufixo
    const localDir = path.join(dirs.downloads, 'oldfunds', '123', '5');
    fs.mkdirSync(localDir, { recursive: true });
    for (const name of ['TermoDeAdesao_Cid_123_2024101514393356.pdf', 'Igual_d=03-05-2024.pdf', 'ComData_d=03-05-2024.pdf', 'Parecido2.pdf', 'Falta.pdf']) {
      fs.writeFileSync(path.join(localDir, name), 'x');
    }
    const uploadsBefore = aem.stats.uploads;
    const upload = await runTask('fund-documents', { env: 1, profile: 'oldfunds', spreadsheet: sheet, mode: 'upload' }, envs);
    assert.equal(upload.final.status, 'success');
    assert.equal(aem.stats.uploads - uploadsBefore, 2);
    assert.equal(upload.items.filter((i) => i.status === 'skipped').length, 3);
    assert.ok(aem.nodes.has(`${folder}/Parecido2.pdf`));
    assert.ok(aem.nodes.has(`${folder}/Falta.pdf`));
    assert.ok(!aem.nodes.has(`${folder}/Igual_d=03-05-2024.pdf`));

    // Pasta que responde erro (nao 404) nao pode virar "faltante"
    aem.addFolder(`${base}/777/5`);
    const brokenSheet = path.join(tmp, 'pasta-com-erro.csv');
    fs.writeFileSync(brokenSheet, 'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID\n1;5;/Upload Documents/Funds/1/5/Qualquer.pdf;NULL;777\n');
    aem.setToken('outro');
    const failing = await runTask('compare-assets', { env: 1, files: [brokenSheet], damPath: `${base}/777`, concurrency: 2 }, envs, {
      onMessage(message, ctx) {
        if (message.type === 'auth-required') ctx.resolveAuth({ envId: 1, decision: 'disable' });
      }
    });
    aem.setToken('good-token');
    assert.equal(failing.final.status, 'warning');
    assert.doesNotMatch(fs.readFileSync(failing.artifacts.find((a) => a.kind === 'missing').path, 'utf8'), /Qualquer\.pdf/);
    assert.ok(failing.artifacts.some((a) => a.label.startsWith('Não verificados')));
  } finally {
    await aem.stop();
  }
});

test('fund-documents (apenas upload) + compare-assets + upload-missing', async () => {
  const aem = createMockAem();
  await aem.start();
  const envs = { 1: { id: 1, name: 'AEM', url: aem.url, token: 'good-token' } };
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';

  // arquivos "ja baixados" para o modo upload
  const localDir = path.join(dirs.downloads, 'oldfunds', '7', '1');
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(localDir, 'Reg_d=18-10-2023.pdf'), 'PDF1');
  const sheet = path.join(tmp, 'SBFDO_FUNDDOCUMENT.csv');
  fs.writeFileSync(sheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_CREATE;FDO_D_UPDATE;FDO_D_DATEREFERENCE;FDO_N_ID',
    '13;1;/Upload Documents/Funds/13/1/Reg.pdf;NULL;NULL;2023-10-18 00:00:00.000;7',
    '13;2;/Upload Documents/Funds/13/2/Falta.pdf;NULL;NULL;NULL;8'
  ].join('\n'));

  try {
    const upload = await runTask('fund-documents', { env: 1, profile: 'oldfunds', spreadsheet: sheet, mode: 'upload' }, envs);
    assert.equal(upload.final.status, 'warning');
    assert.deepEqual(aem.listAssets(), [`${base}/7/1/Reg_d=18-10-2023.pdf`]);
    const failed = upload.items.filter((i) => i.status === 'failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].data.fundoId, '8');

    const compare = await runTask('compare-assets', { env: 1, files: [sheet], damPath: base, concurrency: 5 }, envs);
    const missing = compare.artifacts.find((a) => a.kind === 'missing');
    const csv = fs.readFileSync(missing.path, 'utf8');
    assert.match(csv, /Falta\.pdf/);
    assert.doesNotMatch(csv, /Reg_d=/);

    // cria o arquivo faltante localmente e envia a partir do CSV de faltantes
    const missingLocal = path.join(dirs.downloads, 'oldfunds', '8', '2');
    fs.mkdirSync(missingLocal, { recursive: true });
    fs.writeFileSync(path.join(missingLocal, 'Falta.pdf'), 'PDF2');
    const sent = await runTask('upload-missing', { env: 1, csv: missing.path, concurrency: 4 }, envs);
    assert.equal(sent.final.status, 'success');
    assert.ok(aem.listAssets().includes(`${base}/8/2/Falta.pdf`));
  } finally {
    await aem.stop();
  }
});

test('fund-documents: verifica o AEM antes de baixar e aceita o CSV de faltantes do comparar', async () => {
  const http = require('http');
  const portalHits = [];
  const portal = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    portalHits.push(pathname);
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    res.end(`PDF de ${pathname}`);
  });
  await new Promise((resolve) => portal.listen(0, '127.0.0.1', resolve));
  const portalUrl = `http://127.0.0.1:${portal.address().port}`;

  const aem = createMockAem();
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
  aem.addAsset(`${base}/60/1/JaEsta_d=01-02-2024.pdf`, 'ja');
  await aem.start();
  const envs = { 1: { id: 1, name: 'AEM', url: aem.url, token: 'good-token' } };

  const sheet = path.join(tmp, 'pre-check.csv');
  fs.writeFileSync(sheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID',
    '1;1;/Upload Documents/Funds/60/1/JaEsta.pdf;NULL;60',
    '1;1;/Upload Documents/Funds/60/1/Novo.pdf;NULL;60'
  ].join('\n'));

  try {
    // Download + upload: o que ja existe no AEM nao e baixado
    const run = await runTask('fund-documents', { env: 1, profile: 'oldfunds', spreadsheet: sheet, mode: 'both', sourceBaseUrl: portalUrl }, envs);
    assert.equal(run.final.status, 'success');
    assert.deepEqual(portalHits, ['/Upload Documents/Funds/60/1/Novo.pdf']);
    assert.ok(aem.nodes.has(`${base}/60/1/Novo.pdf`));
    const skipped = run.items.filter((i) => i.status === 'skipped');
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].target, `${base}/60/1/JaEsta_d=01-02-2024.pdf`);

    // Atalho: CSV de faltantes do comparar (inclui NewFund175, destino pelo aem_path)
    const newfund = path.join(tmp, 'TB_NEWFUNDO175_DOCUMENTO_atalho.csv');
    fs.writeFileSync(newfund, 'FUNDO175_ID;CATEGORIA_ID;DOC_CAMINHO;DOC_DATA_REFERECIA\n61;2;/Upload Documents/Fund175/61/2/Doc175.pdf;2024-03-01\n');
    const compare = await runTask('compare-assets', { env: 1, files: [sheet, newfund], damPath: base, concurrency: 5 }, envs);
    const missing = compare.artifacts.find((a) => a.kind === 'missing');
    assert.match(fs.readFileSync(missing.path, 'utf8'), /Doc175_d=01-03-2024\.pdf/);

    portalHits.length = 0;
    const fromCompare = await runTask('fund-documents', { env: 1, profile: 'oldfunds', spreadsheet: missing.path, mode: 'both', sourceBaseUrl: portalUrl }, envs);
    assert.equal(fromCompare.final.status, 'success');
    assert.deepEqual(portalHits, ['/Upload Documents/Fund175/61/2/Doc175.pdf']);
    assert.ok(aem.nodes.has(`${base}/NewFund175/61/2/Doc175_d=01-03-2024.pdf`));
    assert.ok(fs.existsSync(path.join(dirs.downloads, 'newfund175', '61', '2', 'Doc175_d=01-03-2024.pdf')));
  } finally {
    await aem.stop();
    await new Promise((resolve) => portal.close(resolve));
  }
});

test('fund-documents: arquivo vazio na origem e ignorado e os demais sobem', async () => {
  const http = require('http');
  const portal = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (pathname.endsWith('Vazio.pdf')) { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': 0 }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    res.end('PDF ok');
  });
  await new Promise((resolve) => portal.listen(0, '127.0.0.1', resolve));
  const portalUrl = `http://127.0.0.1:${portal.address().port}`;
  const aem = createMockAem();
  await aem.start();
  const envs = { 1: { id: 1, name: 'AEM', url: aem.url, token: 'good-token' } };
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';
  const sheet = path.join(tmp, 'vazio.csv');
  fs.writeFileSync(sheet, [
    'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID',
    '1;1;/Upload Documents/Funds/70/1/Vazio.pdf;NULL;70',
    '1;1;/Upload Documents/Funds/70/1/Bom.pdf;NULL;70'
  ].join('\n'));

  try {
    const run = await runTask('fund-documents', { env: 1, profile: 'oldfunds', spreadsheet: sheet, mode: 'both', sourceBaseUrl: portalUrl }, envs);
    assert.equal(run.final.status, 'success');
    assert.equal(run.items.filter((i) => i.status === 'failed').length, 0);
    const ignored = run.items.filter((i) => i.status === 'skipped');
    assert.equal(ignored.length, 1);
    assert.match(ignored[0].detail, /ignorado: Arquivo vazio na origem/);
    assert.deepEqual(aem.listAssets(), [`${base}/70/1/Bom.pdf`]);
    assert.ok(!fs.existsSync(path.join(dirs.downloads, 'oldfunds', '70', '1', 'Vazio.pdf')));
    assert.ok(run.artifacts.some((a) => a.label.startsWith('Ignorados, vazios na origem (1)')));

    // Apenas upload com arquivo local de 0 bytes: ignora sem chamar o AEM
    const localDir = path.join(dirs.downloads, 'oldfunds', '71', '1');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, 'Zero.pdf'), '');
    const zeroSheet = path.join(tmp, 'zero-local.csv');
    fs.writeFileSync(zeroSheet, 'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID\n1;1;/Upload Documents/Funds/71/1/Zero.pdf;NULL;71\n');
    const uploadsBefore = aem.stats.uploads;
    const zero = await runTask('fund-documents', { env: 1, profile: 'oldfunds', spreadsheet: zeroSheet, mode: 'upload' }, envs);
    assert.equal(zero.final.status, 'success');
    assert.equal(aem.stats.uploads, uploadsBefore);
    assert.match(zero.items[0].detail, /ignorado: Arquivo local vazio/);
  } finally {
    await aem.stop();
    await new Promise((resolve) => portal.close(resolve));
  }
});

test('fund-documents: varias planilhas (CSV + XLSX) com perfil automatico', async () => {
  const XLSX = require('xlsx');
  const aem = createMockAem();
  await aem.start();
  const envs = { 1: { id: 1, name: 'AEM', url: aem.url, token: 'good-token' } };
  const base = '/content/dam/banco-bradesco/bradesco-bem-dtvm/arquivos/funds';

  const oldDir = path.join(dirs.downloads, 'oldfunds', '80', '1');
  const newDir = path.join(dirs.downloads, 'newfund175', '81', '2');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'Antigo.pdf'), 'A');
  fs.writeFileSync(path.join(newDir, 'Novo_d=01-03-2024.pdf'), 'N');

  const sbfdo = path.join(tmp, 'SBFDO_multi.csv');
  fs.writeFileSync(sbfdo, 'FDO_FUN_N_ID;FDO_DCA_N_ID;FDO_C_PATH;FDO_D_DATEREFERENCE;FDO_N_ID\n1;1;/Upload Documents/Funds/80/1/Antigo.pdf;NULL;80\n');
  const sbfdoCopy = path.join(tmp, 'SBFDO_multi_repetida.csv');
  fs.copyFileSync(sbfdo, sbfdoCopy);
  const newfund = path.join(tmp, 'TB_NEWFUNDO175_DOCUMENTO_multi.xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([
    { FUNDO175_ID: '81', CATEGORIA_ID: '2', DOC_CAMINHO: '/Upload Documents/Fund175/81/2/Novo.pdf', DOC_DATA_REFERECIA: '2024-03-01' }
  ]), 'Plan1');
  XLSX.writeFile(book, newfund);

  try {
    const run = await runTask('fund-documents', { env: 1, spreadsheet: [sbfdo, newfund, sbfdoCopy], mode: 'upload' }, envs);
    assert.equal(run.final.status, 'success');
    assert.deepEqual(aem.listAssets().sort(), [`${base}/80/1/Antigo.pdf`, `${base}/NewFund175/81/2/Novo_d=01-03-2024.pdf`]);
    assert.equal(run.items.filter((i) => i.status === 'success').length, 2);
    assert.ok(run.logs.some((l) => /TB_NEWFUNDO175_DOCUMENTO_multi\.xlsx: 1 linha/.test(l.message || l.text || JSON.stringify(l))));
    assert.equal(getTask('fund-documents').title({ profile: 'auto', spreadsheet: [sbfdo, newfund, sbfdoCopy] }, { env: 'AEM' }), 'Fundos: SBFDO_multi.csv, TB_NEWFUNDO175_DOCUMENTO_multi.xlsx +1 → AEM');
  } finally {
    await aem.stop();
  }
});
