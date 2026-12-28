'use strict';

// SBDCA_DOCUMENTCATEGORY -> content-fragments/categorias-de-documentos (model bem-dtvm-categorias-de-documentos)
// Ao criar, o listener do AEM (cf-category-folder-sync) cria a pasta arquivos/docs/categorias/<id>-<slug>.

module.exports = {
  id: 'categorias-documentos',
  label: 'Categorias de documentos',
  folder: 'categorias-de-documentos',
  model: 'bem-dtvm-categorias-de-documentos',
  tables: ['SBDCA_DOCUMENTCATEGORY'],
  fields: {
    id: { type: 'text' },
    name: { type: 'text' },
    description: { type: 'text' },
    status: { type: 'boolean' },
    history: { type: 'boolean' }
  },
  cfKey: (master) => String(master.id ?? '').trim(),
  rows: (tables) => tables.SBDCA_DOCUMENTCATEGORY,
  isActive: (row) => String(row.DCA_B_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.id(row.DCA_N_ID);
    return {
      key,
      name: `category-${key}`,
      title: h.text(row.DCA_C_NAME),
      fields: {
        id: key,
        name: h.text(row.DCA_C_NAME),
        description: h.text(row.DCA_C_DESCRIPTION),
        status: h.bool(row.DCA_B_STATUS),
        history: h.bool(row.DCA_B_HISTORYFILE)
      }
    };
  }
};
