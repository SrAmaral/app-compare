'use strict';

const crypto = require('crypto');
const path = require('path');
const { createFolderScanner } = require('../core/folder-scanner');
const { createConcurrencyLimiter } = require('../core/limiter');
const { writeCsvFile } = require('../core/csv');
const { normalizeDamPath } = require('../core/dam');
const { formatDuration, formatTimestamp, parseTableDate } = require('../core/util');
const { _internals: { describeAsset } } = require('./orphan-assets');

const DEFAULT_ROOT = '/content/dam';
const TYPES = { file: 'arquivo', fragment: 'content fragment' };
const JCR_DATE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{4} \d{2}:\d{2}:\d{2} GMT/;

// O mesmo nome pode estar com acento composto num ambiente e decomposto no outro
const pathKey = (assetPath) => assetPath.normalize('NFC');

// "Wed Sep 30 2026 16:18:33 GMT+0000" -> "2026-09-30 13:18:33" (horario desta maquina)
function localDate(value) {
  if (!value) return '';
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? String(value) : formatTimestamp(new Date(ms)).slice(0, 19);
}

// Data digitada (DD/MM/AAAA ou AAAA-MM-DD) como instante no horario desta maquina
function parseSince(value) {
  if (!value) return null;
  const ms = /^(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})/.test(value) ? parseTableDate(value) : null;
  if (ms === null) throw new Error(`Data inválida em "Adicionados a partir de": ${value}. Use DD/MM/AAAA.`);
  const wall = new Date(ms);
  return new Date(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate(), wall.getUTCHours(), wall.getUTCMinutes(), wall.getUTCSeconds()).getTime();
}

function toRecord({ path: assetPath, node }) {
  const content = node?.['jcr:content'];
  return {
    path: assetPath,
    info: describeAsset(node),
    type: content?.contentFragment === true || content?.contentFragment === 'true' ? TYPES.fragment : TYPES.file,
    sha1: String(content?.metadata?.['dam:sha1'] || '').toLowerCase()
  };
}

// Valor comparavel: datas pelo instante (o fuso do texto varia entre ambientes)
function comparableValue(value) {
  if (Array.isArray(value)) return value.map(comparableValue);
  if (typeof value === 'string' && JCR_DATE.test(value)) return Date.parse(value);
  return value;
}

/**
 * Campos do CF por variacao: { título, master.nome, ... }. Ignora propriedades
 * de sistema (jcr:, cq:, @LastModified...), menos o model.
 */
function fragmentFields(content) {
  const fields = new Map([['título', content['jcr:title'] || ''], ['model', content.data?.['cq:model'] || '']]);
  for (const [variation, values] of Object.entries(content.data || {})) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
    for (const [name, value] of Object.entries(values)) {
      if (/[:@]|_x0040_/.test(name)) continue;
      if (value === '' || value === null || (Array.isArray(value) && value.length === 0)) continue;
      fields.set(variation === 'master' ? name : `${variation}/${name}`, JSON.stringify(comparableValue(value)));
    }
  }
  return fields;
}

async function readFragmentFields(client, fragmentPath) {
  const response = await client.request(`${encodeURI(fragmentPath)}/jcr:content.2.json`, { accept: 'application/json' }, `ler ${fragmentPath}`);
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {});
    throw new Error(`HTTP ${response.status} ao ler o content fragment em ${client.name}`);
  }
  return fragmentFields(await response.json());
}

/** Descreve a diferenca de conteudo entre as duas copias, ou '' se forem iguais. Lanca erro se nao der para saber. */
async function contentDifference(source, target, before, after, { hashMissing }) {
  if (before.info.status === 'unknown' || after.info.status === 'unknown') throw new Error('o AEM não devolveu os metadados do arquivo');
  if (before.type !== after.type) return `tipo diferente: ${before.type} no original, ${after.type} no novo`;

  if (before.type === TYPES.fragment) {
    const [left, right] = await Promise.all([readFragmentFields(source, before.path), readFragmentFields(target, after.path)]);
    const changed = Array.from(new Set([...left.keys(), ...right.keys()])).filter((name) => left.get(name) !== right.get(name));
    return changed.length ? `campos diferentes: ${changed.join(' | ')}` : '';
  }

  if (before.sha1 && after.sha1) return before.sha1 === after.sha1 ? '' : 'arquivo diferente (hash)';
  if (before.info.size !== null && after.info.size !== null && before.info.size !== after.info.size) return 'arquivo diferente (tamanho)';
  if (!hashMissing) throw new Error('sem dam:sha1 para comparar o conteúdo');
  const hashOf = async (client, record) => record.sha1
    || crypto.createHash('sha1').update(await client.downloadAsset(record.path)).digest('hex');
  const [left, right] = await Promise.all([hashOf(source, before), hashOf(target, after)]);
  return left === right ? '' : 'arquivo diferente (hash)';
}

module.exports = {
  id: 'compare-environments',
  name: 'Comparar produção original × nova',
  category: 'Assets DAM',
  description: 'Varre a mesma pasta do DAM em dois ambientes e gera um CSV só com os arquivos e content fragments que faltam no novo: quem adicionou, quando e se estava publicado. O que existe nos dois com conteúdo diferente sai em outro CSV. Não altera nada no AEM.',
  params: [
    { key: 'sourceEnv', type: 'env', label: 'Produção original', required: true },
    { key: 'targetEnv', type: 'env', label: 'Produção nova', required: true },
    { key: 'roots', type: 'list', label: 'Pastas a comparar', default: [DEFAULT_ROOT], help: 'Uma por linha; subpastas incluídas.' },
    { key: 'ignorePaths', type: 'list', label: 'Pastas a ignorar', default: [], help: 'Uma por linha; a pasta e tudo abaixo dela ficam fora da comparação.' },
    { key: 'addedSince', type: 'text', label: 'Faltantes adicionados a partir de (opcional)', placeholder: 'DD/MM/AAAA', help: 'Vazio = todos. Vale só para o CSV de faltantes; arquivo sem data de criação sempre entra.' },
    { key: 'compareContent', type: 'boolean', label: 'Comparar também o conteúdo', default: true, help: 'Arquivos pelo dam:sha1; content fragments campo a campo.' },
    { key: 'hashMissing', type: 'boolean', label: 'Baixar e calcular o hash quando o AEM não tem dam:sha1', default: true, advanced: true, help: 'Só baixa (em memória) os arquivos de mesmo tamanho nos dois ambientes.' },
    { key: 'listConcurrency', type: 'number', label: 'Leituras de pasta em paralelo (por ambiente)', default: 10, min: 1, advanced: true },
    { key: 'compareConcurrency', type: 'number', label: 'Comparações de conteúdo em paralelo', default: 4, min: 1, advanced: true },
    { key: 'listTimeoutSeconds', type: 'number', label: 'Timeout de leitura de pasta (s)', default: 120, min: 10, advanced: true }
  ],

  title(params, envNames) {
    return `${envNames.sourceEnv || '?'} × ${envNames.targetEnv || '?'}: ${(params.roots || []).join(', ')}`;
  },

  async run(ctx, params) {
    const startedAt = Date.now();
    const policy = { maxAttempts: 4, timeoutMs: params.listTimeoutSeconds * 1000, minDelayMs: 3000 };
    const source = ctx.client('sourceEnv', policy);
    const target = ctx.client('targetEnv', policy);
    if (source.url === target.url) throw new Error('Produção original e nova são o mesmo ambiente: escolha dois ambientes diferentes.');
    const roots = Array.from(new Set((params.roots || []).map(normalizeDamPath)));
    const ignored = (params.ignorePaths || []).map(normalizeDamPath);
    const since = parseSince(params.addedSince);

    ctx.plan([
      { key: 'scan', label: 'Varredura dos dois ambientes' },
      ...(params.compareContent ? [{ key: 'content', label: 'Comparação de conteúdo' }] : [])
    ]);
    ctx.log.section('Produção original × nova');
    ctx.log.kv('Original', `${source.name} (${source.url})`);
    ctx.log.kv('Nova', `${target.name} (${target.url})`);
    ctx.log.kv('Pastas', roots.join(', '));
    if (ignored.length) ctx.log.kv('Pastas ignoradas', ignored.join(', '));
    if (since !== null) ctx.log.kv('Faltantes adicionados a partir de', formatTimestamp(new Date(since)).slice(0, 19));

    // ── Varredura
    ctx.phase('scan');
    let lastLog = 0;
    const sides = [source, target].map((client) => ({ client, records: new Map(), counters: { pastas: 0, pastas_inexistentes: 0, pastas_com_erro: 0 } }));
    const [before, after] = sides;

    function reportScan() {
      ctx.progress({
        done: before.counters.pastas + after.counters.pastas,
        counters: {
          pastas_original: before.counters.pastas, assets_original: before.records.size,
          pastas_novo: after.counters.pastas, assets_novo: after.records.size,
          pastas_com_erro: before.counters.pastas_com_erro + after.counters.pastas_com_erro
        }
      });
      if (Date.now() - lastLog > 10000) {
        lastLog = Date.now();
        ctx.log.info(`Varredura | original: ${before.counters.pastas} pastas, ${before.records.size} assets | nova: ${after.counters.pastas} pastas, ${after.records.size} assets`);
      }
    }

    function scan(side) {
      // Mensagens do varredor com o nome do ambiente
      const scoped = {
        get stopping() { return ctx.stopping; },
        onStop: (handler) => ctx.onStop(handler),
        item: (item) => ctx.item({ ...item, detail: `${side.client.name}: ${item.detail}` }),
        log: Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) => [level, (message) => ctx.log[level](`[${side.client.name}] ${message}`)]))
      };
      return createFolderScanner(scoped, side.client, {
        concurrency: params.listConcurrency,
        ignored,
        counters: side.counters,
        queryAnyFolder: true,
        onAssets: (assets) => { for (const asset of assets) side.records.set(pathKey(asset.path), toRecord(asset)); },
        onFolderDone: reportScan
      }).scan(roots);
    }

    [before.scan, after.scan] = await Promise.all(sides.map(scan));
    if (ctx.stopping) {
      ctx.log.warn('Execução parada durante a varredura: sem a lista completa dos dois ambientes, nenhum CSV foi gerado.');
      return { outcome: 'stopped' };
    }
    if (before.scan.missingRoots.length === roots.length) {
      return { outcome: 'failed', error: `Pasta não existe em ${source.name}: ${roots.join(', ')}` };
    }

    // ── Faltantes
    const unverified = [];
    for (const side of sides) {
      for (const [folder, reason] of side.scan.failedFolders) unverified.push([side.client.name, folder, 'pasta', `pasta não lida, com as subpastas: ${reason}`]);
      for (const folder of side.scan.incompleteRoots) unverified.push([side.client.name, folder, 'pasta', 'pasta não lida, com as subpastas']);
      for (const [folder, reason] of side.scan.partialFolders) unverified.push([side.client.name, folder, 'pasta', `arquivos diretos da pasta não listados: ${reason}`]);
    }
    const unreadTrees = new Set([...after.scan.failedFolders.map(([folder]) => folder), ...after.scan.incompleteRoots].map(pathKey));
    const unreadFolders = new Set(after.scan.partialFolders.map(([folder]) => pathKey(folder)));
    // A ausencia so vale se a pasta foi lida no ambiente novo
    function couldBeUnread(key) {
      let folder = path.posix.dirname(key);
      if (unreadFolders.has(folder)) return true;
      for (; folder !== '/'; folder = path.posix.dirname(folder)) if (unreadTrees.has(folder)) return true;
      return false;
    }

    const link = (client, assetPath) => `${client.url}/assetdetails.html${encodeURI(assetPath)}`;
    const missing = [];
    const inBoth = [];
    let olderThanSince = 0;
    for (const [key, record] of before.records) {
      const copy = after.records.get(key);
      if (copy) {
        inBoth.push([record, copy]);
      } else if (couldBeUnread(key)) {
        unverified.push([target.name, record.path, record.type, 'não está na listagem, mas a pasta não foi lida por completo no ambiente novo']);
      } else if (since !== null && Date.parse(record.info.created) < since) {
        olderThanSince += 1;
      } else {
        missing.push(record);
      }
    }
    missing.sort((a, b) => a.path.localeCompare(b.path));
    const isPublished = ({ info }) => info.status === 'published' || info.status === 'modified';
    const missingPublished = missing.filter(isPublished).length;
    for (const record of missing) {
      ctx.item({ status: 'missing', source: record.path, detail: `adicionado por ${record.info.createdBy || '?'} em ${localDate(record.info.created) || '?'} | publicado: ${record.info.published}` });
    }

    const missingPath = await writeCsvFile(
      ctx.reportPath('faltantes-no-novo.csv'),
      ['arquivo', 'aem_path', 'tipo', 'adicionado_por', 'adicionado_em', 'publicado', 'publicado_em', 'publicado_por', 'tamanho_bytes', 'link_author'],
      missing.map(({ path: assetPath, type, info }) => {
        const published = isPublished({ info });
        return [
          path.posix.basename(assetPath), assetPath, type, info.createdBy, localDate(info.created),
          info.published, published ? localDate(info.lastReplicated) : '', published ? info.lastReplicatedBy : '',
          info.size ?? '', link(source, assetPath)
        ];
      })
    );
    ctx.artifact({ label: `Faltantes no novo (${missing.length})`, path: missingPath, kind: 'report' });

    // ── Conteudo
    const different = [];
    let compared = 0;
    if (params.compareContent) {
      ctx.phase('content', { total: inBoth.length });
      const limiter = createConcurrencyLimiter(params.compareConcurrency);
      ctx.onStop(() => limiter.stop());
      let lastProgress = 0;
      await Promise.all(inBoth.map(([record, copy]) => limiter.run(async () => {
        try {
          const difference = await contentDifference(source, target, record, copy, params);
          if (difference) {
            different.push({ record, copy, difference });
            ctx.item({ status: 'diff', source: record.path, detail: difference });
          }
        } catch (error) {
          unverified.push(['os dois', record.path, record.type, `conteúdo não comparado: ${error.message}`]);
          ctx.item({ status: 'failed', stage: 'conteudo', source: record.path, detail: error.message });
        }
        compared += 1;
        if (Date.now() - lastProgress > 250 || compared === inBoth.length) {
          lastProgress = Date.now();
          ctx.progress({ done: compared, counters: { faltantes: missing.length, divergentes: different.length, nao_verificados: unverified.length } });
        }
      })));
      if (compared < inBoth.length) ctx.log.warn(`Execução parada: conteúdo comparado em ${compared} de ${inBoth.length} arquivos.`);
    }

    if (different.length) {
      different.sort((a, b) => a.record.path.localeCompare(b.record.path));
      const differentPath = await writeCsvFile(
        ctx.reportPath('conteudo-diferente.csv'),
        ['arquivo', 'aem_path', 'tipo', 'diferenca', 'adicionado_por', 'adicionado_em', 'alterado_por_original', 'alterado_em_original', 'publicado_original', 'alterado_por_novo', 'alterado_em_novo', 'publicado_novo', 'tamanho_bytes_original', 'tamanho_bytes_novo', 'link_original', 'link_novo'],
        different.map(({ record, copy, difference }) => [
          path.posix.basename(record.path), record.path, record.type, difference, record.info.createdBy, localDate(record.info.created),
          record.info.modifiedBy, localDate(record.info.modified), record.info.published,
          copy.info.modifiedBy, localDate(copy.info.modified), copy.info.published,
          record.info.size ?? '', copy.info.size ?? '', link(source, record.path), link(target, copy.path)
        ])
      );
      ctx.artifact({ label: `Conteúdo diferente (${different.length})`, path: differentPath, kind: 'report' });
    }

    if (unverified.length) {
      const unverifiedPath = await writeCsvFile(ctx.reportPath('nao-verificados.csv'), ['ambiente', 'aem_path', 'tipo', 'motivo'], unverified);
      ctx.artifact({ label: `Não verificados (${unverified.length})`, path: unverifiedPath, kind: 'report' });
      ctx.log.warn(`${unverified.length} caminho(s) não verificados. Pasta não lida no original pode esconder faltantes.`);
    }

    // ── Resumo
    ctx.log.section(ctx.stopping ? 'Resumo (interrompido)' : 'Resumo');
    ctx.log.kv('Assets no original', before.records.size);
    ctx.log.kv('Assets na nova', after.records.size);
    ctx.log.kv('FALTANTES na nova', `${missing.length} (publicados no original: ${missingPublished})`);
    if (since !== null) ctx.log.kv('Faltantes anteriores à data, fora do CSV', olderThanSince);
    if (params.compareContent) ctx.log.kv('Conteúdo diferente', different.length);
    ctx.log.kv('Não verificados', unverified.length);
    ctx.log.kv('CSV de faltantes', missingPath);
    ctx.log.kv('Tempo total', formatDuration(Date.now() - startedAt));
    ctx.summary({
      cards: [
        { label: 'No original', value: before.records.size },
        { label: 'Na nova', value: after.records.size },
        { label: 'Faltantes', value: missing.length, tone: missing.length ? 'warning' : 'success' },
        { label: 'Faltantes publicados', value: missingPublished, tone: missingPublished ? 'danger' : 'muted' },
        ...(params.compareContent ? [{ label: 'Conteúdo diferente', value: different.length, tone: different.length ? 'warning' : 'muted' }] : []),
        { label: 'Não verificados', value: unverified.length, tone: unverified.length ? 'danger' : 'muted' }
      ]
    });

    const incomplete = unverified.length > 0 || before.scan.missingRoots.length > 0;
    return { outcome: incomplete ? 'warning' : 'success' };
  },

  _internals: { fragmentFields, parseSince, localDate }
};
