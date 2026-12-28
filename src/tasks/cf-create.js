'use strict';

const { writeCsvFile } = require('../core/csv');
const sync = require('../core/cf-sync');
const validate = require('./cf-validate');

const PUBLISH_BATCH = 50;

module.exports = {
  id: 'cf-create',
  name: 'Criar CFs faltantes (BEM DTVM)',
  category: 'Content Fragments',
  description: 'Cria no AEM, via OpenAPI de Content Fragments, as linhas das tabelas que ainda não têm CF (mesma chave da validação). Segue a ordem das referências: apoio, classes, fundos. Simulação ligada por padrão.',
  params: [
    ...validate.COMMON_PARAMS,
    { key: 'dryRun', type: 'boolean', label: 'Simulação (monta e valida o payload, não grava no AEM)', default: true },
    { key: 'limit', type: 'number', label: 'Criar no máximo N por entidade', min: 0, help: 'Vazio ou 0 = todos. Use 1 no primeiro teste real.' },
    { key: 'publish', type: 'boolean', label: 'Publicar os CFs criados', default: false },
    { key: 'verify', type: 'boolean', label: 'Reler cada CF criado e conferir os campos', default: true, advanced: true }
  ],

  title(params, envNames) {
    return `${params.dryRun ? '[simulação] ' : ''}${validate.title(params, envNames)}`;
  },

  async run(ctx, params) {
    ctx.plan([{ key: 'load', label: 'Leitura das tabelas e do AEM' }, { key: 'create', label: 'Criação dos fragments' }, ...(params.publish && !params.dryRun ? [{ key: 'publish', label: 'Publicação' }] : [])]);
    ctx.log.section('Criação de Content Fragments faltantes');
    ctx.log.kv('Modo', params.dryRun ? 'SIMULAÇÃO (nenhuma gravação no AEM)' : 'EXECUÇÃO REAL');
    ctx.log.kv('Limite por entidade', params.limit > 0 ? params.limit : 'sem limite');
    ctx.phase('load');
    const { client, selected, inventory, tables } = await validate.prepare(ctx, params);
    if (ctx.stopping) return { outcome: 'stopped' };

    ctx.phase('create', { total: null });
    const counters = { criados: 0, faltam_limite: 0, ja_existiam: 0, erros: 0, ignorados: 0, avisos: 0 };
    const reportRows = [];
    const created = [];
    let done = 0;

    // Entidade a entidade: o plano da proxima ja enxerga os CFs criados (referencias)
    for (const entity of selected) {
      if (ctx.stopping) break;
      const plan = sync.planEntity(entity, tables, inventory, { mode: 'create', onlyActive: params.onlyActive });
      const pending = plan.results.filter((result) => result.status === 'new');
      const toCreate = params.limit > 0 ? pending.slice(0, params.limit) : pending;
      const existing = plan.results.filter((result) => result.status === 'equal').length;
      counters.ja_existiam += existing;
      counters.faltam_limite += pending.length - toCreate.length;
      ctx.log.section(`${entity.label}: ${pending.length} novo(s), ${existing} já existem${toCreate.length < pending.length ? ` — criando ${toCreate.length} (limite)` : ''}`);

      for (const result of plan.results.filter((item) => item.status === 'error' || item.status === 'skipped')) {
        const isError = result.status === 'error';
        counters[isError ? 'erros' : 'ignorados'] += 1;
        ctx.item({ status: isError ? 'failed' : 'skipped', stage: entity.id, source: `${entity.label}: ${result.key || '(sem chave)'}`, detail: result.error || result.detail });
        reportRows.push([entity.id, result.key || '', result.status, '', '', result.error || result.detail]);
        if (isError) ctx.log.error(`${entity.label}: ${result.error}`);
      }

      const takenNames = inventory.get(entity.id).names;
      for (const result of toCreate) {
        if (ctx.stopping) break;
        const expected = { ...result.expected, name: sync.uniqueName(result.expected.name, takenNames) };
        const targetPath = `${inventory.folderOf(entity)}/${expected.name}`;
        const source = `${entity.label}: ${result.key}`;
        const warnings = expected.warnings || [];
        try {
          const payload = sync.buildCreatePayload(entity, expected);
          if (params.dryRun) {
            ctx.log.info(`[simulação] ${targetPath} — ${payload.fields.map((field) => field.name).join(', ')}`);
            ctx.log.debug(JSON.stringify(payload));
          } else {
            const body = await sync.createFragment(client, payload);
            const createdPath = body.path || targetPath;
            if (params.verify && body.id) {
              const readBack = await sync.readFragment(client, body.id);
              const diffs = sync.compareFields(entity, expected, { master: sync.masterFromApiFields(readBack.fields) });
              if (diffs.length) warnings.push(`conferência: ${diffs.map((diff) => `${diff.field} AEM="${diff.aem}" esperado="${diff.table}"`).join('; ')}`);
            }
            created.push(createdPath);
            ctx.log.info(`CRIADO ${createdPath}`);
          }
          // Disponivel para as referencias das proximas entidades (tambem na simulacao)
          inventory.add(entity, { path: targetPath, name: expected.name, title: expected.title, master: expected.fields });
          counters.criados += 1;
          if (warnings.length) {
            counters.avisos += 1;
            ctx.log.warn(`${source}: ${warnings.join(' | ')}`);
          }
          ctx.item({ status: 'success', stage: entity.id, source, target: targetPath, detail: `${params.dryRun ? 'simulação: payload válido' : 'criado'}${warnings.length ? ` — ${warnings.join(' | ')}` : ''}` });
          reportRows.push([entity.id, result.key, params.dryRun ? 'dry-run' : 'created', targetPath, expected.title, warnings.join(' | ')]);
        } catch (error) {
          counters.erros += 1;
          ctx.item({ status: 'failed', stage: entity.id, source, target: targetPath, detail: error.message });
          reportRows.push([entity.id, result.key, 'error', targetPath, expected.title, error.message]);
          ctx.log.error(`${source} — ERRO: ${error.message}`);
        }
        done += 1;
        ctx.progress({ done, counters });
      }
    }

    if (params.publish && !params.dryRun && created.length && !ctx.stopping) {
      ctx.phase('publish', { total: created.length });
      let published = 0;
      for (let index = 0; index < created.length; index += PUBLISH_BATCH) {
        const batch = created.slice(index, index + PUBLISH_BATCH);
        try {
          await client.replicate(batch);
          published += batch.length;
        } catch (error) {
          ctx.log.error(`Publicação do lote ${index / PUBLISH_BATCH + 1}: ${error.message}`);
        }
        ctx.progress({ done: Math.min(index + PUBLISH_BATCH, created.length), counters: { ...counters, publicados: published } });
      }
      counters.publicados = published;
      ctx.log.kv('Publicados', `${published} de ${created.length}`);
    }

    const reportPath = await writeCsvFile(ctx.reportPath('cf-criacao.csv'), ['entidade', 'chave', 'resultado', 'cf', 'titulo', 'detalhe'], reportRows);
    ctx.artifact({ label: params.dryRun ? 'Simulação de criação' : 'CFs criados', path: reportPath, kind: 'report' });

    ctx.log.section('Resumo');
    for (const [key, value] of Object.entries(counters)) ctx.log.kv(key, value);
    ctx.summary({
      cards: [
        { label: params.dryRun ? 'Seriam criados' : 'Criados', value: counters.criados, tone: 'success' },
        { label: 'Faltam (limite por entidade)', value: counters.faltam_limite, tone: counters.faltam_limite ? 'warning' : 'muted' },
        { label: 'Já existiam', value: counters.ja_existiam, tone: 'muted' },
        { label: 'Avisos', value: counters.avisos, tone: counters.avisos ? 'warning' : 'muted' },
        { label: 'Erros', value: counters.erros, tone: counters.erros ? 'danger' : 'muted' }
      ]
    });
    return { outcome: counters.erros ? 'warning' : 'success' };
  }
};
