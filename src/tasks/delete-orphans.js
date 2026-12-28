'use strict';

const path = require('path');
const { readCsvObjects } = require('../core/csv');
const { normalizeDamPath, normalizeSlashes, isIgnoredPath } = require('../core/dam');
const { UNPUBLISH_DELETE_PARAMS, unpublishAndDelete, buildRetryCsv } = require('../core/unpublish-delete');
const { _internals: { publicationStatus } } = require('./publish-assets');
const { _internals: { REASONS } } = require('./orphan-assets');

const CONFIRM_PHRASE = 'EXCLUIR';

// Motivos que o relatorio "fora da planilha" usa para arquivos sem linha correspondente
const ORPHAN_REASONS = Object.values(REASONS).filter((reason) => reason !== REASONS.inSheet);
const DEFAULT_REASONS = ORPHAN_REASONS.filter((reason) => reason !== REASONS.otherFolder);

/**
 * Linhas do CSV de "Arquivos do AEM fora das planilhas" (colunas motivo e
 * aem_path). Exige as duas colunas para nao excluir a partir de um CSV de
 * outro tipo (faltantes, inventario...) escolhido por engano.
 */
function readOrphansCsv(csvPath) {
  const { rows, headers } = readCsvObjects(csvPath);
  const lower = headers.map((header) => header.toLowerCase());
  if (!lower.includes('motivo') || !lower.includes('aem_path')) {
    throw new Error(`${path.basename(csvPath)} não é um relatório de "Arquivos do AEM fora das planilhas": faltam as colunas motivo e aem_path.`);
  }
  const seen = new Set();
  const entries = [];
  const invalid = [];
  rows.forEach((row, index) => {
    const reason = String(row.motivo || '').trim();
    const assetPath = normalizeSlashes(String(row.aem_path || '').trim());
    if (!assetPath.startsWith('/content/dam/') || !Object.values(REASONS).includes(reason)) {
      invalid.push(index + 2);
      return;
    }
    if (seen.has(assetPath)) return;
    seen.add(assetPath);
    entries.push({ path: assetPath, reason, line: index + 2 });
  });
  return { entries, invalid };
}

// Parametros comuns, na ordem do formulario, com os proprios desta tarefa no meio
const common = (key) => UNPUBLISH_DELETE_PARAMS.find((field) => field.key === key);

module.exports = {
  id: 'delete-orphans',
  name: 'Despublicar e excluir arquivos fora das planilhas',
  category: 'Fundos',
  danger: true,
  confirm: {
    phrase: CONFIRM_PHRASE,
    button: 'Despublicar e excluir',
    message: 'Isto despublica e exclui do ambiente selecionado todos os arquivos do CSV que passam pelos filtros. Não dá para desfazer: o binário sai do author e do publish.'
  },
  description: 'Lê o CSV gerado por "Arquivos do AEM fora das planilhas", confere o estado atual de cada arquivo no AEM, despublica todos (Replication API, Deactivate, em lotes), confere no publish que saíram e só então exclui do author. Arquivo que não despublica ou continua no publish não é excluído, para não ficar fantasma no publish. Simulação ligada por padrão.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true, preferName: 'PROD', help: 'O mesmo ambiente em que o relatório foi gerado.' },
    { key: 'csv', type: 'file', label: 'Relatório "Fora da planilha"', required: true, filters: [{ name: 'CSV', extensions: ['csv'] }], artifactKinds: ['orphans', 'orphans-delete-plan'], help: 'fora-da-planilha_*.csv (colunas motivo e aem_path). Linhas com motivo na_planilha são sempre ignoradas.' },
    common('dryRun'),
    { key: 'includeOtherFolder', type: 'boolean', label: 'Excluir também os "em outra pasta"', default: false, help: 'em_outra_pasta: o nome está na planilha, mas noutra pasta. Pode ser a única cópia do documento no AEM; desligado, esses ficam.' },
    { key: 'reasons', type: 'list', label: 'Motivos a excluir', default: DEFAULT_REASONS, advanced: true, help: `Um por linha: ${ORPHAN_REASONS.join(', ')}. "Excluir também os em outra pasta" acrescenta em_outra_pasta.` },
    { key: 'ignorePaths', type: 'list', label: 'Pastas a preservar', default: [], advanced: true, help: 'Uma por linha; nada abaixo delas é despublicado ou excluído.' },
    ...UNPUBLISH_DELETE_PARAMS.filter((field) => field.key !== 'dryRun')
  ],

  title(params, envNames) {
    return `${params.dryRun ? '[simulação] ' : ''}${envNames.env || '?'}: ${path.basename(params.csv || '')}${params.maxItems ? ` (máx. ${params.maxItems})` : ''}`;
  },

  async buildRetry(params, failedItems, { reportPath }) {
    const csvPath = await buildRetryCsv(failedItems, reportPath, 'delete-orphans-retry.csv', ['motivo', 'aem_path'], (item) => [item.data.reason, item.target]);
    return { ...params, csv: csvPath, maxItems: 0 };
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const checkClient = ctx.client('env', { maxAttempts: 4, timeoutMs: 60000, minDelayMs: 3000 });
    const writeClient = ctx.client('env', { maxAttempts: 5, timeoutMs: 120000, minDelayMs: 5000 });
    const ignored = (params.ignorePaths || []).map(normalizeDamPath);
    const reasons = new Set(params.reasons || []);
    if (params.includeOtherFolder) reasons.add(REASONS.otherFolder);
    reasons.delete(REASONS.inSheet);
    const unknownReasons = Array.from(reasons).filter((reason) => !ORPHAN_REASONS.includes(reason));
    if (unknownReasons.length) throw new Error(`Motivo(s) desconhecido(s): ${unknownReasons.join(', ')}. Válidos: ${ORPHAN_REASONS.join(', ')}.`);
    if (reasons.size === 0) throw new Error('Nenhum motivo selecionado para exclusão.');

    ctx.plan([
      { key: 'check', label: 'Verificação no AEM' },
      { key: 'delete', label: params.dryRun ? 'Simulação' : 'Despublicação e exclusão' }
    ]);
    ctx.log.section(params.dryRun ? 'Despublicar e excluir fora da planilha (simulação)' : 'Despublicar e excluir fora da planilha');
    ctx.log.kv('AEM', `${checkClient.name} (${checkClient.url})`);
    ctx.log.kv('CSV', params.csv);
    ctx.log.kv('Modo', params.dryRun ? 'SIMULAÇÃO (nada será alterado)' : 'EXCLUSÃO REAL');
    ctx.log.kv('Motivos', Array.from(reasons).join(', '));
    ctx.log.kv('Despublicar', 'todos, antes de excluir (independente do status do author)');
    if (ignored.length) ctx.log.kv('Pastas preservadas', ignored.join(', '));

    const { entries, invalid } = readOrphansCsv(params.csv);
    if (invalid.length) ctx.log.warn(`${invalid.length} linha(s) sem motivo ou aem_path válidos ignoradas (linhas ${invalid.slice(0, 10).join(', ')}${invalid.length > 10 ? '...' : ''})`);
    const filteredOut = { motivo: 0, preservadas: 0 };
    let targets = entries.filter((entry) => {
      if (!reasons.has(entry.reason)) {
        filteredOut.motivo += 1;
        return false;
      }
      if (isIgnoredPath(entry.path, ignored)) {
        filteredOut.preservadas += 1;
        return false;
      }
      return true;
    });
    ctx.log.kv('Linhas no CSV', entries.length);
    ctx.log.kv('Fora dos motivos escolhidos', filteredOut.motivo);
    if (ignored.length) ctx.log.kv('Em pastas preservadas', filteredOut.preservadas);
    if (params.maxItems > 0 && targets.length > params.maxItems) {
      ctx.log.warn(`Limitado aos primeiros ${params.maxItems} de ${targets.length} arquivo(s).`);
      targets = targets.slice(0, params.maxItems);
    }
    ctx.log.kv('Arquivos a processar', targets.length);
    if (targets.length === 0) {
      ctx.summary({ cards: [{ label: 'Arquivos a processar', value: 0, tone: 'muted' }] });
      return { outcome: 'warning', error: 'Nenhum arquivo do CSV passou pelos filtros.' };
    }

    // Estado atual de cada arquivo (o CSV pode ser antigo)
    async function check(entry) {
      const response = await checkClient.request(`${entry.path}/_jcr_content.json`, { accept: 'application/json' }, `estado ${entry.path}`);
      if (response.status === 404) {
        await response.arrayBuffer().catch(() => {});
        return { missing: true };
      }
      if (!response.ok) {
        await response.arrayBuffer().catch(() => {});
        throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
      }
      return { status: publicationStatus(await response.json(), { checkModified: false }) };
    }

    return unpublishAndDelete(ctx, params, targets, {
      checkClient,
      writeClient,
      check,
      startedAt,
      names: { planFile: 'exclusao-fora-da-planilha-simulacao.csv', planKind: 'orphans-delete-plan', resultFile: 'exclusao-fora-da-planilha.csv' }
    });
  },

  _internals: { readOrphansCsv, DEFAULT_REASONS, ORPHAN_REASONS, CONFIRM_PHRASE }
};
