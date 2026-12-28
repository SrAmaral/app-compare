'use strict';

const path = require('path');
const { readTable, writeCsvFile } = require('../core/csv');

const DEFAULT_MODEL = '/conf/banco-bradesco/settings/dam/cfm/models/distribuidores-bemdtvm';
const DEFAULT_FOLDER = '/content/dam/banco-bradesco/bradesco-bem-dtvm/content-fragments/distributors';

// Coluna da planilha -> campo do content fragment (model distribuidores-bemdtvm).
// "__title__" define a coluna usada como titulo do CF.
const FIELD_MAPPING = {
  __title__: 'Nome',
  CNPJ: 'cnpj',
  Nome: 'name',
  Status: 'status',
  Endereco: 'address',
  Numero: 'addressNumber',
  Complemento: 'addressComplement',
  Bairro: 'addressDistrict',
  Cidade: 'addressCity',
  Estado: 'addressState',
  Cep: 'addressCep',
  URL: 'siteUrl',
  Data_Contratacao: 'contractDate',
  Data_Inativacao: 'enableDate',
  Emails: 'email',
  Telefones: 'telefone',
  Motivo: 'reason'
};

const RICH_TEXT_FIELDS = new Set(['reason']);

function buildElements(row) {
  const elements = {};
  for (const [column, fieldName] of Object.entries(FIELD_MAPPING)) {
    if (column === '__title__') continue;
    const rawValue = row[column];
    elements[fieldName] = {
      value: rawValue === null || rawValue === undefined ? '' : String(rawValue),
      type: RICH_TEXT_FIELDS.has(fieldName) ? 'multi-line-text' : 'text'
    };
  }
  return elements;
}

function buildPayload(row, modelPath) {
  const titleValue = row[FIELD_MAPPING.__title__];
  const title = titleValue !== null && titleValue !== undefined && titleValue !== ''
    ? String(titleValue)
    : `Distribuidor ${row.id ?? ''}`.trim();

  return {
    class: 'assetFragment',
    properties: {
      title,
      'cq:model': modelPath,
      elements: buildElements(row)
    }
  };
}

// Nome do node = CNPJ so digitos (estavel entre execucoes, evita duplicar)
function buildFragmentName(row) {
  const digitsOnly = String(row.CNPJ ?? '').replace(/\D/g, '');
  return digitsOnly || `distribuidor-${row.id}`;
}

module.exports = {
  id: 'upload-distribuidores-cf',
  name: 'Distribuidores → Content Fragments',
  category: 'Content Fragments',
  legacy: 'upload-distribuidores-cf.js',
  description: 'Cria um Content Fragment de distribuidor para cada linha da planilha, via Assets HTTP API. Deduplica por CNPJ (QueryBuilder) antes de criar.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true, preferName: 'DEV' },
    { key: 'file', type: 'file', label: 'Planilha de distribuidores', required: true, filters: [{ name: 'Excel', extensions: ['xlsx', 'xls', 'csv'] }] },
    { key: 'sheetName', type: 'text', label: 'Aba', default: 'Distribuidor (1)', help: 'Se não existir, usa a primeira aba.' },
    { key: 'dryRun', type: 'boolean', label: 'Simulação (valida payload, não grava no AEM)', default: false },
    { key: 'limit', type: 'number', label: 'Processar apenas as N primeiras linhas', min: 0, help: 'Vazio ou 0 = todas.' },
    { key: 'modelPath', type: 'text', label: 'Fragment model', default: DEFAULT_MODEL, advanced: true },
    { key: 'destinationFolder', type: 'damPath', label: 'Pasta destino dos CFs', default: DEFAULT_FOLDER, advanced: true }
  ],

  title(params, envNames) {
    return `${params.dryRun ? '[simulação] ' : ''}${path.basename(params.file || '')} → ${envNames.env || '?'}`;
  },

  async run(ctx, params) {
    const client = ctx.client('env', { maxAttempts: 4, timeoutMs: 30000, minDelayMs: 2000, linearBackoff: true });
    const modelPath = params.modelPath || DEFAULT_MODEL;
    const destinationFolder = (params.destinationFolder || DEFAULT_FOLDER).replace(/\/+$/, '');

    ctx.plan([{ key: 'rows', label: 'Criação dos fragments' }]);
    ctx.log.section('Upload de Distribuidores como Content Fragments');
    ctx.log.kv('Modo', params.dryRun ? 'SIMULAÇÃO (nenhuma gravação no AEM)' : 'EXECUÇÃO REAL');
    ctx.log.kv('AEM', `${client.name} (${client.url})`);
    ctx.log.kv('Fragment model', modelPath);
    ctx.log.kv('Pasta destino', destinationFolder);

    const table = readTable(params.file, { sheetName: params.sheetName });
    let rows = table.rows;
    ctx.log.kv('Planilha', params.file);
    if (table.sheet) ctx.log.kv('Aba', table.sheet);
    ctx.log.kv('Linhas lidas', rows.length);
    if (params.limit > 0) {
      rows = rows.slice(0, params.limit);
      ctx.log.info(`Limite aplicado: processando ${rows.length} linha(s)`);
    }

    ctx.phase('rows', { total: rows.length });
    const counters = { criados: 0, pulados: 0, erros: 0 };
    const results = [];

    async function fragmentExists(cnpj) {
      if (!cnpj) return false;
      const query = new URLSearchParams({
        path: destinationFolder,
        type: 'dam:Asset',
        property: `jcr:content/data/master/${FIELD_MAPPING.CNPJ}`,
        'property.value': String(cnpj),
        'p.limit': '1'
      });
      const response = await client.request(`/bin/querybuilder.json?${query}`, { accept: 'application/json' }, `querybuilder CNPJ=${cnpj}`);
      if (!response.ok) {
        await response.arrayBuffer().catch(() => {});
        ctx.log.warn(`Falha ao checar duplicidade para CNPJ ${cnpj} (status ${response.status}). Prosseguindo sem certeza de dedupe.`);
        return false;
      }
      const body = await response.json();
      return Number(body.total) > 0;
    }

    for (let index = 0; index < rows.length; index += 1) {
      if (ctx.stopping) break;
      const row = rows[index];
      const label = `[${index + 1}/${rows.length}] id=${row.id} CNPJ=${row.CNPJ}`;
      const base = { source: `${row.Nome ?? ''} (${row.CNPJ ?? ''})`, data: { id: row.id, cnpj: row.CNPJ } };

      try {
        if (await fragmentExists(row.CNPJ)) {
          counters.pulados += 1;
          results.push([row.id, row.CNPJ, row.Nome, 'skipped', 'CF já existe para este CNPJ']);
          ctx.item({ ...base, status: 'skipped', detail: 'CF já existe para este CNPJ' });
          ctx.log.warn(`${label} - PULADO (já existe CF com este CNPJ)`);
        } else if (params.dryRun) {
          const payload = buildPayload(row, modelPath);
          counters.criados += 1;
          results.push([row.id, row.CNPJ, row.Nome, 'dry-run', 'payload validado, nada gravado']);
          ctx.item({ ...base, status: 'success', detail: 'simulação: payload validado' });
          ctx.log.info(`${label} - SIMULAÇÃO OK, campos: ${Object.keys(payload.properties.elements).join(', ')}`);
        } else {
          const name = buildFragmentName(row);
          const response = await client.request(`/api/assets${destinationFolder}/${name}`, {
            method: 'POST',
            contentType: 'application/json',
            accept: 'application/json',
            body: JSON.stringify(buildPayload(row, modelPath))
          }, `criar CF CNPJ=${row.CNPJ}`);
          const body = await response.json().catch(() => ({}));
          if (response.status !== 201) {
            const detail = body?.properties?.['status.message'] || body?.['status.message'] || JSON.stringify(body).slice(0, 300);
            throw new Error(`status ${response.status} - ${detail}`);
          }
          const newPath = body.path || body.location || `${destinationFolder}/${name}`;
          counters.criados += 1;
          results.push([row.id, row.CNPJ, row.Nome, 'created', newPath]);
          ctx.item({ ...base, status: 'success', target: newPath, detail: 'criado' });
          ctx.log.info(`${label} - CRIADO em ${newPath}`);
        }
      } catch (error) {
        counters.erros += 1;
        results.push([row.id, row.CNPJ, row.Nome, 'error', error.message]);
        ctx.item({ ...base, status: 'failed', detail: error.message });
        ctx.log.error(`${label} - ERRO: ${error.message}`);
      }

      ctx.progress({ done: index + 1, counters });
    }

    const reportPath = await writeCsvFile(ctx.reportPath('distribuidores-cf.csv'), ['id', 'CNPJ', 'Nome', 'resultado', 'detalhe'], results);
    ctx.artifact({ label: 'Relatório de distribuidores', path: reportPath, kind: 'report' });

    ctx.log.section('Resumo');
    ctx.log.kv(params.dryRun ? 'Validados' : 'Criados', counters.criados);
    ctx.log.kv('Pulados (duplicados)', counters.pulados);
    ctx.log.kv('Erros', counters.erros);
    ctx.log.kv('Relatório', reportPath);

    ctx.summary({
      cards: [
        { label: params.dryRun ? 'Validados' : 'Criados', value: counters.criados, tone: 'success' },
        { label: 'Pulados', value: counters.pulados, tone: 'muted' },
        { label: 'Erros', value: counters.erros, tone: counters.erros ? 'danger' : 'muted' }
      ]
    });

    return { outcome: counters.erros ? 'warning' : 'success' };
  }
};
