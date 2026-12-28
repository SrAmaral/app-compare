'use strict';

// Entidades BEM DTVM: uma por pasta de content fragments. A ordem aqui e a ordem
// de execucao quando "Todas" e escolhida (apoio antes de quem referencia).
const ENTITIES = [
  require('./distribuidores'),
  require('./gestores'),
  require('./assessores'),
  require('./categorias-documentos'),
  require('./categorias-fundos'),
  require('./tipificacao'),
  require('./tributacao'),
  require('./classes-fundos'),
  require('./fundos')
];

const byId = new Map(ENTITIES.map((entity) => [entity.id, entity]));

// "all" ou lista de ids -> entidades, incluindo as dependencias (so para referencia)
function resolveEntities(selection) {
  const ids = !selection || selection === 'all' ? ENTITIES.map((entity) => entity.id) : [].concat(selection);
  const selected = ids.map((entityId) => {
    const entity = byId.get(entityId);
    if (!entity) throw new Error(`Entidade desconhecida: ${entityId}`);
    return entity;
  });
  const needed = new Set(selected.map((entity) => entity.id));
  for (const entity of selected) for (const dependency of entity.dependsOn || []) needed.add(dependency);
  return { selected, needed: ENTITIES.filter((entity) => needed.has(entity.id)) };
}

module.exports = { ENTITIES, resolveEntities, getEntity: (entityId) => byId.get(entityId) || null };
