'use strict';

// TB_FUNDO175_CATEGORY -> content-fragments/categorias-de-fundos (model bem-dtvm-categorias-de-fundos)
// Referenciado pelos fundos pelo campo id.

module.exports = {
  id: 'categorias-fundos',
  label: 'Categorias de fundos',
  folder: 'categorias-de-fundos',
  model: 'bem-dtvm-categorias-de-fundos',
  tables: ['TB_FUNDO175_CATEGORY'],
  fields: {
    id: { type: 'text' },
    name: { type: 'text' },
    status: { type: 'boolean' }
  },
  cfKey: (master) => String(master.id ?? '').trim(),
  rows: (tables) => tables.TB_FUNDO175_CATEGORY,
  isActive: (row) => String(row.CATEGORY_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.id(row.CATEGORY_ID);
    return {
      key,
      // node: <id>-<slug do nome com ate 50 caracteres> (padrao dos existentes)
      name: `${key}-${h.cutName(h.slug(row.CATEGORY_NAME), 50)}`.replace(/-+$/, ''),
      title: h.text(row.CATEGORY_NAME),
      fields: {
        id: key,
        name: h.text(row.CATEGORY_NAME),
        status: h.bool(row.CATEGORY_STATUS)
      }
    };
  }
};
