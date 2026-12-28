'use strict';

// TB_FUNDO175_TRIBUTATION -> content-fragments/tributação-de-fundos (model bem-dtvm-tributacao-de-fundos)
// Referenciado pelos fundos pelo campo id.

module.exports = {
  id: 'tributacao',
  label: 'Tributação de fundos',
  folder: 'tributação-de-fundos',
  model: 'bem-dtvm-tributacao-de-fundos',
  tables: ['TB_FUNDO175_TRIBUTATION'],
  fields: {
    id: { type: 'text' },
    name: { type: 'text' },
    description: { type: 'text' },
    status: { type: 'boolean' }
  },
  cfKey: (master) => String(master.id ?? '').trim(),
  rows: (tables) => tables.TB_FUNDO175_TRIBUTATION,
  isActive: (row) => String(row.TRIBUTATION_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.id(row.TRIBUTATION_ID);
    return {
      key,
      // node: <id>-<slug do nome com ate 50 caracteres> (padrao dos existentes)
      name: `${key}-${h.cutName(h.slug(row.TRIBUTATION_NAME), 50)}`.replace(/-+$/, ''),
      title: h.text(row.TRIBUTATION_NAME),
      fields: {
        id: key,
        name: h.text(row.TRIBUTATION_NAME),
        description: h.text(row.TRIBUTATION_DESCRIPTION),
        status: h.bool(row.TRIBUTATION_STATUS)
      }
    };
  }
};
