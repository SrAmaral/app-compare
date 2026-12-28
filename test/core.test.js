'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseCsvLine, detectDelimiter, readCsvObjects, writeCsvFile, getFirstNonEmptyValue } = require('../src/core/csv');
const { toTargetPath, deriveFoldersFromAssets, isIgnoredPath, getCommonFolderPrefix, splitChildren, normalizeDamPath } = require('../src/core/dam');
const { createConcurrencyLimiter, LIMITER_STOPPED } = require('../src/core/limiter');
const { splitBufferInParts, parseRetryAfterMilliseconds } = require('../src/core/aem-client');
const { normalizeParams } = require('../src/core/params');
const { _internals: fund } = require('../src/tasks/fund-documents');
const { stripDateSuffix, matchInFolder, buildFolderIndex, MATCH_RULES } = require('../src/core/asset-locator');

test('asset-locator: nome da tabela ou com sufixo _d=', () => {
  assert.equal(stripDateSuffix('TermoDeAdesao_Cid_123_2024101514393356_d=03-05-2024.pdf'), 'TermoDeAdesao_Cid_123_2024101514393356.pdf');
  assert.equal(stripDateSuffix('sem_data.pdf'), 'sem_data.pdf');
  assert.equal(stripDateSuffix('x_d=03-05-2024'), 'x');
  // _d= no meio do nome nao e sufixo de data
  assert.equal(stripDateSuffix('a_d=03-05-2024_b.pdf'), 'a_d=03-05-2024_b.pdf');

  const index = buildFolderIndex([
    'TermoDeAdesao_Cid_123_2024101514393356_d=03-05-2024.pdf',
    'Igual.pdf',
    'ComData_d=10-10-2020.pdf',
    'Outro_d=01-01-2021.pdf'
  ]);
  assert.deepEqual(matchInFolder(index, 'TermoDeAdesao_Cid_123_2024101514393356.pdf'), { name: 'TermoDeAdesao_Cid_123_2024101514393356_d=03-05-2024.pdf', rule: MATCH_RULES.anyDate });
  assert.deepEqual(matchInFolder(index, 'Igual.pdf', 'Igual_d=01-01-2020.pdf'), { name: 'Igual.pdf', rule: MATCH_RULES.table });
  assert.deepEqual(matchInFolder(index, 'ComData.pdf', 'ComData_d=10-10-2020.pdf'), { name: 'ComData_d=10-10-2020.pdf', rule: MATCH_RULES.tableDate });
  assert.deepEqual(matchInFolder(index, 'Outro.pdf', 'Outro_d=05-05-2025.pdf'), { name: 'Outro_d=01-01-2021.pdf', rule: MATCH_RULES.anyDate });
  assert.equal(matchInFolder(index, 'Termo.pdf'), null);
  assert.equal(matchInFolder(index, 'Outro2.pdf'), null);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-migrator-test-'));

test('csv: aspas, delimitador e escrita/leitura ida e volta', async () => {
  assert.deepEqual(parseCsvLine('a,"b,c","d ""e"""'), ['a', 'b,c', 'd "e"']);
  assert.equal(detectDelimiter('ID;DOC_CAMINHO;X\n1;2;3'), ';');
  assert.equal(detectDelimiter('a\tb\tc'), '\t');

  const file = path.join(tmp, 'roundtrip.csv');
  await writeCsvFile(file, ['source_path', 'error'], [['/content/dam/a,b.pdf', 'erro "x"'], ['/content/dam/c.pdf', '']]);
  const { rows } = readCsvObjects(file);
  assert.equal(rows[0].source_path, '/content/dam/a,b.pdf');
  assert.equal(rows[0].error, 'erro "x"');
  assert.equal(getFirstNonEmptyValue({ FDO_C_PATH: 'NULL', doc_caminho: '/x' }, ['FDO_C_PATH', 'DOC_CAMINHO']), '/x');
});

test('dam: mapeamento de caminhos', () => {
  assert.equal(toTargetPath('/content/dam/a/b/c.pdf', '/content/dam/a', '/content/dam/z'), '/content/dam/z/b/c.pdf');
  assert.deepEqual(deriveFoldersFromAssets(['/content/dam/a/b/c.pdf', '/content/dam/a/d.pdf'], '/content/dam/a'), ['/content/dam/a', '/content/dam/a/b']);
  assert.equal(isIgnoredPath('/content/dam/a/NewFund175/x', ['/content/dam/a/NewFund175']), true);
  assert.equal(isIgnoredPath('/content/dam/a/NewFund1750', ['/content/dam/a/NewFund175']), false);
  assert.equal(getCommonFolderPrefix(['/content/dam/x/1', '/content/dam/x/2/3']), '/content/dam/x');
  assert.throws(() => normalizeDamPath('/var/x'), /invalido/);
  const split = splitChildren({ 'jcr:primaryType': 'sling:Folder', a: { 'jcr:primaryType': 'dam:Asset' }, b: { 'jcr:primaryType': 'sling:OrderedFolder' }, 'jcr:content': {} }, '/content/dam');
  assert.deepEqual(split, { assets: ['/content/dam/a'], folders: ['/content/dam/b'] });
});

test('limiter: respeita concorrencia e stop descarta a fila', async () => {
  const limiter = createConcurrencyLimiter(2);
  let active = 0;
  let peak = 0;
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => limiter.run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    if (index === 1) limiter.stop();
    return index;
  })));
  assert.equal(peak, 2);
  assert.ok(results.includes(LIMITER_STOPPED));
  assert.equal(results[0], 0);
});

test('upload binario: divisao em partes', () => {
  const buffer = Buffer.alloc(10, 1);
  assert.equal(splitBufferInParts(buffer, 1).length, 1);
  assert.deepEqual(splitBufferInParts(buffer, 3, 4).map((b) => b.length), [4, 4, 2]);
  assert.deepEqual(splitBufferInParts(buffer, 2, 3).map((b) => b.length), [5, 5]);
  assert.equal(parseRetryAfterMilliseconds('5'), 5000);
});

test('params: defaults, tipos e erros', () => {
  const schema = [
    { key: 'env', type: 'env', required: true },
    { key: 'root', type: 'damPath', required: true },
    { key: 'concurrency', type: 'number', default: 20, min: 1 },
    { key: 'overwrite', type: 'boolean', default: false },
    { key: 'ignore', type: 'list', default: ['/content/dam/x'] }
  ];
  const ok = normalizeParams(schema, { env: '3', root: '/content/dam/a/', concurrency: '' });
  assert.deepEqual(ok.errors, {});
  assert.deepEqual(ok.params, { env: 3, root: '/content/dam/a', concurrency: 20, overwrite: false, ignore: ['/content/dam/x'] });
  const bad = normalizeParams(schema, { root: '/var/a', concurrency: '0' });
  assert.equal(bad.errors.env, 'Obrigatorio.');
  assert.match(bad.errors.root, /content/);
  assert.match(bad.errors.concurrency, /Minimo/);
});

test('fundos: nome com data de referencia e aliases de coluna', () => {
  assert.equal(fund.buildUploadFileName('Regulamento_1.pdf', '2023-10-18 00:00:00.000'), 'Regulamento_1_d=18-10-2023.pdf');
  assert.equal(fund.formatDocReferenceDate('NULL'), '');
  // exportacao .xlsx: DD/MM/AAAA (nao MM/DD), serial do Excel, datas impossiveis recusadas
  assert.equal(fund.buildUploadFileName('Carta.pdf', '17/04/2024 00:00:00'), 'Carta_d=17-04-2024.pdf');
  assert.equal(fund.formatDocReferenceDate('02/07/2025 00:00:00'), '02-07-2025');
  assert.equal(fund.formatDocReferenceDate('45399'), '17-04-2024');
  assert.equal(fund.formatDocReferenceDate('31/02/2024'), '');
  assert.equal(fund.validateAndNormalizeRows([
    { DOC_CAMINHO: '/Upload Documents/Funds/Fund175/2/1/R.pdf', DOC_DT_REFERENCIA: '18/10/2023 00:00:00', FUNDO175_ID: '1', CATEGORIA_ID: '1' }
  ]).valid[0].uploadFileName, 'R_d=18-10-2023.pdf');

  const { valid, issues } = fund.validateAndNormalizeRows([
    { FDO_FUN_N_ID: '13', FDO_DCA_N_ID: '1', FDO_C_PATH: '/Upload Documents/Funds/13/1/Reg%20A.pdf', FDO_D_DATEREFERENCE: 'NULL', FDO_N_ID: '7' },
    { ID: '1', DOC_CAMINHO: '/Upload Documents/Funds/Fund175/2/1/R.pdf', DOC_DATA_REFERECIA: '2023-10-18 00:00:00.000', FUNDO175_ID: '1', CATEGORIA_ID: '1' },
    { fundo_id: '5', categoria_id: '2', doc_caminho: '/x/y.pdf', arquivo_upload: 'y_d=01-01-2020.pdf' },
    { DOC_CAMINHO: '/x.pdf' }
  ]);
  assert.equal(valid.length, 3);
  assert.equal(issues.length, 1);
  // oldfunds usa FDO_N_ID como pasta (comportamento dos scripts antigos)
  assert.equal(valid[0].fundoId, '7');
  assert.equal(valid[0].uploadFileName, 'Reg A.pdf');
  assert.equal(valid[1].uploadFileName, 'R_d=18-10-2023.pdf');
  assert.equal(valid[2].uploadFileName, 'y_d=01-01-2020.pdf');
});

test('auditoria: classifica ok, duplicados, outra pasta, fora da planilha e faltantes', () => {
  const { _internals: { classifyFolder, CATEGORIES } } = require('../src/tasks/audit-assets');
  const asset = (name) => ({ name, path: `/f/${name}`, content: null });
  const rec = (fileName, uploadFileName = fileName) => ({ fileName, uploadFileName });

  const { rows } = classifyFolder(
    [
      asset('Regulamento_Cid_1_2022719145928153.pdf'),            // com e sem _d=
      asset('Regulamento_Cid_1_2022719145928153_d=19-07-2022.pdf'),
      asset('Carta_d=01-01-2020.pdf'),                            // duas datas
      asset('Carta_d=02-02-2021.pdf'),
      asset('Novo_d=16-07-2026.pdf'),                              // fora da planilha
      asset('Movido.pdf')                                          // planilha manda para outra pasta
    ],
    [
      rec('Regulamento_Cid_1_2022719145928153.pdf', 'Regulamento_Cid_1_2022719145928153_d=19-07-2022.pdf'),
      rec('Carta.pdf', 'Carta_d=02-02-2021.pdf'),
      rec('Sumiu.pdf')
    ],
    { folder: '/f', otherFoldersByBase: new Map([['Movido.pdf', new Set(['/outra'])]]) }
  );
  const by = (category) => rows.filter((r) => r.category === category).map((r) => r.asset?.name || r.record.fileName).sort();

  // a copia "oficial" e a com o _d= esperado pela planilha
  assert.deepEqual(by(CATEGORIES.ok), ['Carta_d=02-02-2021.pdf', 'Regulamento_Cid_1_2022719145928153_d=19-07-2022.pdf']);
  assert.deepEqual(by(CATEGORIES.duplicateWithWithout), ['Regulamento_Cid_1_2022719145928153.pdf']);
  assert.deepEqual(by(CATEGORIES.duplicateDates), ['Carta_d=01-01-2020.pdf']);
  assert.deepEqual(by(CATEGORIES.notInSheet), ['Novo_d=16-07-2026.pdf']);
  assert.deepEqual(by(CATEGORIES.otherFolder), ['Movido.pdf']);
  assert.deepEqual(by(CATEGORIES.missing), ['Sumiu.pdf']);
  // toda copia do AEM entra em exatamente uma categoria
  assert.equal(rows.filter((r) => r.asset).length, 6);
});
