'use strict';

// TB_FUNDO175_TYPIFICATION -> content-fragments/tipificacao-de-fundos (model bem-dtvm-tipificacao-de-fundos)
// Referenciado pelos fundos pelo campo id.

module.exports = {
  id: 'tipificacao',
  label: 'Tipificação de fundos',
  folder: 'tipificacao-de-fundos',
  model: 'bem-dtvm-tipificacao-de-fundos',
  tables: ['TB_FUNDO175_TYPIFICATION'],
  fields: {
    id: { type: 'text' },
    name: { type: 'text' },
    status: { type: 'boolean' }
  },
  cfKey: (master) => String(master.id ?? '').trim(),
  rows: (tables) => tables.TB_FUNDO175_TYPIFICATION,
  isActive: (row) => String(row.TYPIFICATION_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.id(row.TYPIFICATION_ID);
    return {
      key,
      // node: <id>-<slug do nome com ate 50 caracteres> (padrao dos existentes)
      name: `${key}-${h.cutName(h.slug(row.TYPIFICATION_NAME), 50)}`.replace(/-+$/, ''),
      title: h.text(row.TYPIFICATION_NAME),
      fields: {
        id: key,
        name: h.text(row.TYPIFICATION_NAME),
        status: h.bool(row.TYPIFICATION_STATUS)
      }
    };
  }
};
