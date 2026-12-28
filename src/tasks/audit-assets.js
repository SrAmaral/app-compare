'use strict';

const path = require('path');
const { createConcurrencyLimiter } = require('../core/limiter');
const { writeCsvFile } = require('../core/csv');
const { stripDateSuffix } = require('../core/asset-locator');
const { formatDuration } = require('../core/util');
const { _internals: { extractRecords } } = require('./compare-assets');
const { _internals: { publicationStatus, readChildren } } = require('./publish-assets');

const CATEGORIES = {
  ok: 'ok',
  duplicateWithWithout: 'duplicado_com_e_sem_data',
  duplicateDates: 'duplicado_datas_diferentes',
  otherFolder: 'em_outra_pasta',
  notInSheet: 'fora_da_planilha',
  missing: 'faltante'
};

const PUBLICATION_LABEL = {
  published: 'sim',
  modified: 'sim (alterado depois)',
  processing: 'não (em processamento)',
  unpublished: 'não',
  unknown: 'desconhecido'
};

/**
 * Classifica os assets de UMA pasta contra as linhas da planilha dessa pasta.
 * Para cada nome base (sem _d=) escolhe uma copia "oficial" por linha:
 *   1. nome com o _d= da data da planilha  2. nome igual ao da planilha  3. a primeira
 * As demais copias do mesmo nome base sao duplicados.
 * Retorna { rows: [{ category, asset, record, siblings }] }
 */
function classifyFolder(assets, records, { otherFoldersByBase = new Map(), folder = '' } = {}) {
  const assetsByBase = new Map();
  for (const asset of assets) {
    const base = stripDateSuffix(asset.name);
    if (!assetsByBase.has(base)) assetsByBase.set(base, []);
    assetsByBase.get(base).push(asset);
  }
  const recordsByBase = new Map();
  for (const record of records) {
    const base = stripDateSuffix(record.fileName);
    if (!recordsByBase.has(base)) recordsByBase.set(base, []);
    recordsByBase.get(base).push(record);
  }

  const rows = [];
  const bases = new Set([...assetsByBase.keys(), ...recordsByBase.keys()]);
  for (const base of bases) {
    const group = assetsByBase.get(base) || [];
    const groupRecords = recordsByBase.get(base) || [];
    const siblings = group.map((asset) => asset.name);

    if (groupRecords.length === 0) {
      const elsewhere = Array.from(otherFoldersByBase.get(base) || []).filter((other) => other !== folder);
      for (const asset of group) {
        rows.push({ category: elsewhere.length ? CATEGORIES.otherFolder : CATEGORIES.notInSheet, asset, record: null, siblings, elsewhere });
      }
      continue;
    }

    const remaining = [...group];
    for (const record of groupRecords) {
      const pickIndex = [
        remaining.findIndex((asset) => asset.name === record.uploadFileName),
        remaining.findIndex((asset) => asset.name === record.fileName),
        remaining.length ? 0 : -1
      ].find((index) => index >= 0);
      if (pickIndex === undefined || pickIndex < 0) {
        rows.push({ category: CATEGORIES.missing, asset: null, record, siblings });
        continue;
      }
      const [picked] = remaining.splice(pickIndex, 1);
      rows.push({ category: CATEGORIES.ok, asset: picked, record, siblings });
    }

    if (remaining.length) {
      const hasPlain = group.some((asset) => asset.name === base);
      const hasDated = group.some((asset) => asset.name !== base);
      const category = hasPlain && hasDated ? CATEGORIES.duplicateWithWithout : CATEGORIES.duplicateDates;
      for (const asset of remaining) rows.push({ category, asset, record: groupRecords[0], siblings });
    }
  }
  return { rows };
}

module.exports = {
  id: 'audit-assets',
  name: 'Auditar arquivos × planilhas',
  category: 'Fundos',
  description: 'Compara cada pasta {fundo}/{categoria} do AEM com as planilhas de documentos e classifica cada arquivo: ok, duplicado (com e sem _d= ou com datas diferentes), em outra pasta, fora da planilha, e as linhas da planilha sem arquivo (faltantes). Não altera nada no AEM.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true, preferName: 'PROD' },
    { key: 'files', type: 'files', label: 'Planilhas de documentos', required: true, filters: [{ name: 'Planilhas', extensions: ['csv', 'xlsx'] }], help: 'SBFDO_FUNDDOCUMENT e/ou TB_NEWFUNDO175_DOCUMENTO.' },
    { key: 'includeOk', type: 'boolean', label: 'Incluir os arquivos "ok" no relatório', default: false, help: 'Desligado: o relatório traz só o que é diferente da planilha.' },
    { key: 'listConcurrency', type: 'number', label: 'Leituras de pasta em paralelo', default: 10, min: 1, advanced: true },
    { key: 'listTimeoutSeconds', type: 'number', label: 'Timeout de leitura de pasta (s)', default: 120, min: 10, advanced: true }
  ],

  title(params, envNames) {
    return `${envNames.env || '?'}: ${(params.files || []).map((f) => path.basename(f)).join(', ')}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const client = ctx.client('env', { maxAttempts: 4, timeoutMs: params.listTimeoutSeconds * 1000, minDelayMs: 3000 });

    ctx.plan([
      { key: 'read', label: 'Leitura das planilhas' },
      { key: 'audit', label: 'Auditoria das pastas' }
    ]);
    ctx.log.section('Auditoria de arquivos × planilhas');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Planilhas', params.files.map((f) => path.basename(f)).join(', '));

    ctx.phase('read');
    const recordsByFolder = new Map();
    const foldersByBase = new Map();
    let totalRecords = 0;
    for (const file of params.files) {
      const records = extractRecords(file, ctx.dirs.downloads);
      totalRecords += records.length;
      for (const record of records) {
        if (!recordsByFolder.has(record.folder)) recordsByFolder.set(record.folder, []);
        recordsByFolder.get(record.folder).push(record);
        const base = stripDateSuffix(record.fileName);
        if (!foldersByBase.has(base)) foldersByBase.set(base, new Set());
        foldersByBase.get(base).add(record.folder);
      }
      ctx.log.info(`${path.basename(file)}: ${records.length} registro(s)`);
    }
    ctx.log.kv('Registros', totalRecords);
    ctx.log.kv('Pastas a auditar', recordsByFolder.size);
    if (recordsByFolder.size === 0) {
      return { outcome: 'failed', error: 'Nenhuma pasta encontrada nas planilhas: confira as colunas de caminho, fundo e categoria.' };
    }

    ctx.phase('audit', { total: recordsByFolder.size });
    const counters = {
      pastas: 0, assets_no_aem: 0, ok: 0, duplicado_com_e_sem_data: 0, duplicado_datas_diferentes: 0,
      em_outra_pasta: 0, fora_da_planilha: 0, faltante: 0, pastas_inexistentes: 0, pastas_com_erro: 0
    };
    const reportRows = [];
    const duplicateRows = [];
    const missingRows = [];
    const limiter = createConcurrencyLimiter(params.listConcurrency);
    ctx.onStop(() => limiter.stop());
    let lastLog = 0;

    function toReportRow(row, folder) {
      const record = row.record;
      const content = row.asset?.content;
      const status = row.asset ? publicationStatus(content) : null;
      return [
        row.category,
        folder,
        row.asset ? row.asset.name : '',
        record ? record.fileName : '',
        record ? record.uploadFileName : '',
        row.siblings.length > 1 ? row.siblings.join(' | ') : '',
        row.elsewhere?.length ? row.elsewhere.join(' | ') : '',
        status ? PUBLICATION_LABEL[status] : '',
        content?.['cq:lastReplicated'] || content?.['cq:lastReplicated_publish'] || '',
        content?.['jcr:lastModified'] || '',
        record ? record.sourceCsv : '',
        record ? record.lineNumber : '',
        row.asset ? row.asset.path : `${folder}/${record.uploadFileName}`
      ];
    }

    await Promise.all(Array.from(recordsByFolder.entries()).map(([folder, records]) => limiter.run(async () => {
      try {
        let result = await client.listFolder(folder, 2);
        const shallow = result.status === 300;
        if (shallow) result = await client.listFolder(folder, 1);
        if (result.status === 404) {
          counters.pastas_inexistentes += 1;
        } else if (!result.payload) {
          throw new Error(`HTTP ${result.status} ${result.statusText || ''}`.trim());
        }

        const assets = result.payload
          ? readChildren(result.payload, folder).assets.map((asset) => ({ ...asset, name: path.posix.basename(asset.path) }))
          : [];
        // Pasta larga (300 no .2.json): status de publicacao arquivo a arquivo
        if (shallow) {
          for (const asset of assets) {
            const response = await client.request(`${asset.path}/_jcr_content.json`, { accept: 'application/json' }, `status ${asset.path}`);
            asset.content = response.ok ? await response.json().catch(() => null) : null;
            if (!response.ok) await response.arrayBuffer().catch(() => {});
          }
        }
        counters.assets_no_aem += assets.length;

        const { rows } = classifyFolder(assets, records, { otherFoldersByBase: foldersByBase, folder });
        for (const row of rows) {
          counters[row.category] += 1;
          if (row.category === CATEGORIES.ok && !params.includeOk) continue;
          const reportRow = toReportRow(row, folder);
          reportRows.push(reportRow);
          if (row.category === CATEGORIES.duplicateWithWithout || row.category === CATEGORIES.duplicateDates) {
            duplicateRows.push([row.asset.path, row.category, row.siblings.join(' | '), reportRow[7]]);
            ctx.item({ status: 'duplicate', stage: row.category, source: row.siblings.join(' | '), target: row.asset.path, detail: `publicado: ${reportRow[7]}` });
          } else if (row.category === CATEGORIES.missing) {
            const r = row.record;
            missingRows.push([r.sourceCsv, r.lineNumber, r.fundoId, r.categoriaId, r.docCaminho, r.uploadFileName, r.localPath, r.relativePath, r.aemPath]);
            ctx.item({ status: 'missing', stage: row.category, source: r.docCaminho, target: r.aemPath, detail: `${r.sourceCsv} linha ${r.lineNumber}` });
          } else if (row.category !== CATEGORIES.ok) {
            ctx.item({ status: 'extra', stage: row.category, target: row.asset.path, detail: row.elsewhere?.length ? `na planilha em: ${row.elsewhere.join(' | ')}` : 'nome não existe na planilha' });
          }
        }
      } catch (error) {
        counters.pastas_com_erro += 1;
        ctx.item({ status: 'failed', stage: 'leitura', source: folder, detail: error.message });
        ctx.log.error(`Falha ao ler ${folder}: ${error.message}`);
      } finally {
        counters.pastas += 1;
        ctx.progress({ done: counters.pastas, counters });
        if (Date.now() - lastLog > 10000) {
          lastLog = Date.now();
          ctx.log.info(`Auditoria | pastas=${counters.pastas}/${recordsByFolder.size} | assets=${counters.assets_no_aem} | ok=${counters.ok} | duplicados=${counters.duplicado_com_e_sem_data + counters.duplicado_datas_diferentes} | fora da planilha=${counters.fora_da_planilha + counters.em_outra_pasta} | faltantes=${counters.faltante}`);
        }
      }
    })));

    // Relatorios
    const order = Object.values(CATEGORIES);
    reportRows.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]) || String(a[1]).localeCompare(String(b[1])));
    const reportPath = await writeCsvFile(
      ctx.reportPath('auditoria.csv'),
      ['categoria', 'pasta', 'arquivo_aem', 'arquivo_planilha', 'arquivo_esperado', 'mesmo_documento_na_pasta', 'na_planilha_em_outra_pasta', 'publicado', 'ultima_publicacao', 'ultima_alteracao', 'fonte_csv', 'linha', 'aem_path'],
      reportRows
    );
    ctx.artifact({ label: `Auditoria (${reportRows.length} linhas)`, path: reportPath, kind: 'report' });

    if (duplicateRows.length) {
      const duplicatesPath = await writeCsvFile(ctx.reportPath('duplicados.csv'), ['aem_path', 'categoria', 'mesmo_documento_na_pasta', 'publicado'], duplicateRows);
      ctx.artifact({ label: `Duplicados (${duplicateRows.length})`, path: duplicatesPath, kind: 'audit-duplicates' });
    }
    if (missingRows.length) {
      const missingPath = await writeCsvFile(
        ctx.reportPath('faltantes.csv'),
        ['fonte_csv', 'linha', 'fundo_id', 'categoria_id', 'doc_caminho', 'arquivo_upload', 'local_path', 'relative_path', 'aem_path'],
        missingRows
      );
      ctx.artifact({ label: `Faltantes (${missingRows.length})`, path: missingPath, kind: 'missing' });
    }

    ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo');
    ctx.log.kv('Registros nas planilhas', totalRecords);
    ctx.log.kv('Pastas auditadas', counters.pastas);
    ctx.log.kv('Assets no AEM', counters.assets_no_aem);
    ctx.log.kv('ok (casam com a planilha)', counters.ok);
    ctx.log.kv('duplicado com e sem _d=', counters.duplicado_com_e_sem_data);
    ctx.log.kv('duplicado com datas diferentes', counters.duplicado_datas_diferentes);
    ctx.log.kv('em outra pasta da planilha', counters.em_outra_pasta);
    ctx.log.kv('fora da planilha', counters.fora_da_planilha);
    ctx.log.kv('faltantes (linha sem arquivo)', counters.faltante);
    ctx.log.kv('pastas inexistentes', counters.pastas_inexistentes);
    ctx.log.kv('pastas com erro', counters.pastas_com_erro);
    ctx.log.kv('Conferência', `assets no AEM (${counters.assets_no_aem}) = ok + duplicados + em outra pasta + fora da planilha (${counters.ok + counters.duplicado_com_e_sem_data + counters.duplicado_datas_diferentes + counters.em_outra_pasta + counters.fora_da_planilha})`);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));

    ctx.summary({
      cards: [
        { label: 'Assets no AEM', value: counters.assets_no_aem },
        { label: 'Ok', value: counters.ok, tone: 'success' },
        { label: 'Duplicado com e sem _d=', value: counters.duplicado_com_e_sem_data, tone: counters.duplicado_com_e_sem_data ? 'warning' : 'muted' },
        { label: 'Duplicado datas diferentes', value: counters.duplicado_datas_diferentes, tone: counters.duplicado_datas_diferentes ? 'warning' : 'muted' },
        { label: 'Em outra pasta', value: counters.em_outra_pasta, tone: counters.em_outra_pasta ? 'warning' : 'muted' },
        { label: 'Fora da planilha', value: counters.fora_da_planilha, tone: 'muted' },
        { label: 'Faltantes', value: counters.faltante, tone: counters.faltante ? 'danger' : 'muted' },
        { label: 'Pastas com erro', value: counters.pastas_com_erro, tone: counters.pastas_com_erro ? 'danger' : 'muted' }
      ]
    });

    return { outcome: counters.pastas_com_erro ? 'warning' : 'success' };
  },

  _internals: { classifyFolder, CATEGORIES, PUBLICATION_LABEL }
};
