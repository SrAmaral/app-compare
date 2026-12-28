'use strict';

const path = require('path');
const { readCsvObjects } = require('../core/csv');
const { normalizeDamPath, normalizeSlashes, isIgnoredPath } = require('../core/dam');
const { UNPUBLISH_DELETE_PARAMS, unpublishAndDelete, buildRetryCsv } = require('../core/unpublish-delete');
const { _internals: { publicationStatus } } = require('./publish-assets');
const { _internals: { SITUATIONS, VERDICTS } } = require('./duplicate-assets');

const CONFIRM_PHRASE = 'EXCLUIR';

// Situacoes em que a duplicata pode ser apagada (as outras nunca geram PODE_APAGAR)
const DELETABLE_SITUATIONS = [SITUATIONS.load, SITUATIONS.both, SITUATIONS.none];
const DEFAULT_SITUATIONS = [SITUATIONS.load, SITUATIONS.both];

/**
 * Le o resultado de "Arquivos duplicados na mesma pasta": o CSV "pode apagar"
 * (motivo, aem_path, fonte_de_verdade) ou o completo por arquivo (veredito,
 * situacao_grupo, aem_path, copia_mantida), deste so as linhas PODE_APAGAR.
 * Exige aem_path e a fonte de verdade para nao excluir a partir de outro CSV.
 */
function readDuplicatesCsv(csvPath) {
  const { rows, headers } = readCsvObjects(csvPath);
  const lower = headers.map((header) => header.toLowerCase());
  const full = lower.includes('veredito') && lower.includes('situacao_grupo');
  // No CSV por arquivo a fonte de verdade fica em copia_mantida
  const sourceColumn = ['fonte_de_verdade', 'copia_mantida'].find((column) => lower.includes(column));
  if (!lower.includes('aem_path') || !sourceColumn || (!full && !lower.includes('motivo'))) {
    throw new Error(`${path.basename(csvPath)} não é um resultado de "Arquivos duplicados na mesma pasta": faltam as colunas aem_path, fonte_de_verdade e motivo (ou veredito).`);
  }
  const seen = new Set();
  const entries = [];
  const invalid = [];
  let notDeletable = 0;
  rows.forEach((row, index) => {
    if (full && row.veredito !== VERDICTS.deletable) {
      notDeletable += 1;
      return;
    }
    const reason = String(full ? row.situacao_grupo : row.motivo || '').trim();
    const assetPath = normalizeSlashes(String(row.aem_path || '').trim());
    const source = normalizeSlashes(String(row[sourceColumn] || '').trim());
    if (!assetPath.startsWith('/content/dam/') || !source.startsWith('/content/dam/') || source === assetPath || !DELETABLE_SITUATIONS.includes(reason)) {
      invalid.push(index + 2);
      return;
    }
    if (seen.has(assetPath)) return;
    seen.add(assetPath);
    entries.push({ path: assetPath, reason, source, line: index + 2, data: { source } });
  });
  return { entries, invalid, notDeletable };
}

const common = (key) => UNPUBLISH_DELETE_PARAMS.find((field) => field.key === key);

module.exports = {
  id: 'delete-duplicates',
  name: 'Despublicar e excluir duplicados que podem ser apagados',
  category: 'Fundos',
  danger: true,
  confirm: {
    phrase: CONFIRM_PHRASE,
    button: 'Despublicar e excluir',
    message: 'Isto despublica e exclui do ambiente selecionado as cópias duplicadas marcadas como PODE_APAGAR que passarem nas verificações (fonte de verdade existe, mesmo conteúdo, fonte publicada). Não dá para desfazer: o binário sai do author e do publish.'
  },
  description: 'Lê o resultado de "Arquivos duplicados na mesma pasta" (CSV "pode apagar" ou o completo, só as linhas PODE_APAGAR). Antes de mexer em cada cópia, confere no AEM que a fonte de verdade ainda existe, tem o mesmo conteúdo (dam:sha1) e está publicada; senão, a cópia fica. Depois despublica (Deactivate, em lotes), confere no publish que a cópia saiu e só então exclui do author. Cópia que não despublica ou continua no publish não é excluída, para não ficar fantasma no publish. Simulação ligada por padrão.',
  params: [
    { key: 'env', type: 'env', label: 'Ambiente AEM', required: true, preferName: 'PROD', help: 'O mesmo ambiente em que o relatório de duplicados foi gerado.' },
    { key: 'csv', type: 'file', label: 'Resultado dos duplicados', required: true, filters: [{ name: 'CSV', extensions: ['csv'] }], artifactKinds: ['duplicates-deletable', 'duplicates', 'duplicates-delete-plan'], help: 'duplicados-pode-apagar_*.csv, ou duplicados-mesmo-conteudo_*.csv (só as linhas PODE_APAGAR são usadas).' },
    common('dryRun'),
    {
      key: 'situations',
      type: 'list',
      label: 'Situações a excluir',
      default: DEFAULT_SITUATIONS,
      advanced: true,
      help: `Uma por linha: ${DELETABLE_SITUATIONS.join(', ')}. fora_do_banco fica de fora por padrão: nenhuma cópia do grupo tem linha no banco, então a que fica foi escolhida por regra.`
    },
    { key: 'requireSourcePublished', type: 'boolean', label: 'Só excluir se a fonte de verdade estiver publicada', default: true, help: 'Evita tirar o documento do site quando quem está publicado é só a cópia.' },
    { key: 'ignorePaths', type: 'list', label: 'Pastas a preservar', default: [], advanced: true, help: 'Uma por linha; nada abaixo delas é despublicado ou excluído.' },
    ...UNPUBLISH_DELETE_PARAMS.filter((field) => field.key !== 'dryRun')
  ],

  title(params, envNames) {
    return `${params.dryRun ? '[simulação] ' : ''}${envNames.env || '?'}: ${path.basename(params.csv || '')}${params.maxItems ? ` (máx. ${params.maxItems})` : ''}`;
  },

  async buildRetry(params, failedItems, { reportPath }) {
    const csvPath = await buildRetryCsv(failedItems, reportPath, 'delete-duplicates-retry.csv', ['motivo', 'aem_path', 'fonte_de_verdade'], (item) => [item.data.reason, item.target, item.data.source || item.source]);
    return { ...params, csv: csvPath, maxItems: 0 };
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const checkClient = ctx.client('env', { maxAttempts: 4, timeoutMs: 60000, minDelayMs: 3000 });
    const writeClient = ctx.client('env', { maxAttempts: 5, timeoutMs: 120000, minDelayMs: 5000 });
    const ignored = (params.ignorePaths || []).map(normalizeDamPath);
    const situations = new Set(params.situations || []);
    const unknown = Array.from(situations).filter((situation) => !DELETABLE_SITUATIONS.includes(situation));
    if (unknown.length) throw new Error(`Situação(ões) desconhecida(s): ${unknown.join(', ')}. Válidas: ${DELETABLE_SITUATIONS.join(', ')}.`);
    if (situations.size === 0) throw new Error('Nenhuma situação selecionada para exclusão.');

    ctx.plan([
      { key: 'check', label: 'Verificação no AEM (cópia e fonte de verdade)' },
      { key: 'delete', label: params.dryRun ? 'Simulação' : 'Despublicação e exclusão' }
    ]);
    ctx.log.section(params.dryRun ? 'Despublicar e excluir duplicados (simulação)' : 'Despublicar e excluir duplicados');
    ctx.log.kv('AEM', `${checkClient.name} (${checkClient.url})`);
    ctx.log.kv('CSV', params.csv);
    ctx.log.kv('Modo', params.dryRun ? 'SIMULAÇÃO (nada será alterado)' : 'EXCLUSÃO REAL');
    ctx.log.kv('Situações', Array.from(situations).join(', '));
    ctx.log.kv('Verificações', `fonte de verdade existe, mesmo dam:sha1${params.requireSourcePublished ? ', fonte publicada' : ''}`);
    ctx.log.kv('Despublicar', 'todos, antes de excluir (independente do status do author)');
    if (ignored.length) ctx.log.kv('Pastas preservadas', ignored.join(', '));

    const { entries, invalid, notDeletable } = readDuplicatesCsv(params.csv);
    if (notDeletable) ctx.log.info(`${notDeletable} linha(s) com veredito diferente de PODE_APAGAR ignoradas (fonte de verdade, não apagar, revisar).`);
    if (invalid.length) ctx.log.warn(`${invalid.length} linha(s) sem aem_path, fonte_de_verdade ou situação válidos ignoradas (linhas ${invalid.slice(0, 10).join(', ')}${invalid.length > 10 ? '...' : ''})`);
    const filteredOut = { situacao: 0, preservadas: 0 };
    let targets = entries.filter((entry) => {
      if (!situations.has(entry.reason)) {
        filteredOut.situacao += 1;
        return false;
      }
      if (isIgnoredPath(entry.path, ignored)) {
        filteredOut.preservadas += 1;
        return false;
      }
      return true;
    });
    ctx.log.kv('Cópias PODE_APAGAR no CSV', entries.length);
    ctx.log.kv('Fora das situações escolhidas', filteredOut.situacao);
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

    // Toda cópia que vai sair; uma fonte de verdade nessa lista nunca serve de garantia
    const allDeletable = new Set(entries.map((entry) => entry.path));
    const nodes = new Map();
    function readNode(assetPath) {
      if (!nodes.has(assetPath)) {
        nodes.set(assetPath, checkClient.listFolder(assetPath, 2).then((result) => {
          if (result.status === 404) return null;
          if (!result.payload) throw new Error(`HTTP ${result.status} ${result.statusText || ''}`.trim());
          return result.payload;
        }));
      }
      return nodes.get(assetPath);
    }
    const sha1Of = (node) => String(node?.['jcr:content']?.metadata?.['dam:sha1'] || '').toLowerCase();
    const isPublished = (status) => status === 'published' || status === 'modified';

    /**
     * Estado da copia e as garantias de que a fonte de verdade fica no lugar:
     * existe, nao esta na lista para apagar, tem o mesmo conteudo e, com
     * requireSourcePublished, esta publicada.
     */
    async function check(entry) {
      const node = await readNode(entry.path);
      if (!node) return { missing: true };
      const status = publicationStatus(node['jcr:content'], { checkModified: false });
      if (allDeletable.has(entry.source)) return { status, blocked: 'a fonte de verdade também está marcada para apagar no CSV' };
      const sourceNode = await readNode(entry.source).catch((error) => {
        throw new Error(`fonte de verdade ${entry.source}: ${error.message}`);
      });
      if (!sourceNode) return { status, blocked: `a fonte de verdade não existe mais no AEM (${entry.source})` };
      const copySha = sha1Of(node);
      const sourceSha = sha1Of(sourceNode);
      if (!copySha || !sourceSha) return { status, blocked: 'sem dam:sha1 para confirmar que é o mesmo conteúdo da fonte de verdade' };
      if (copySha !== sourceSha) return { status, blocked: 'conteúdo diferente da fonte de verdade (um dos arquivos mudou depois do relatório)' };
      const sourceStatus = publicationStatus(sourceNode['jcr:content'], { checkModified: false });
      if (params.requireSourcePublished && !isPublished(sourceStatus)) {
        return { status, blocked: 'a fonte de verdade não está publicada: apagar esta cópia pode tirar o documento do site' };
      }
      return { status };
    }

    return unpublishAndDelete(ctx, params, targets, {
      checkClient,
      writeClient,
      check,
      startedAt,
      names: { planFile: 'exclusao-duplicados-simulacao.csv', planKind: 'duplicates-delete-plan', resultFile: 'exclusao-duplicados.csv' },
      extra: { headers: ['fonte_de_verdade'], values: (entry) => [entry.source] }
    });
  },

  _internals: { readDuplicatesCsv, DELETABLE_SITUATIONS, DEFAULT_SITUATIONS, CONFIRM_PHRASE }
};
