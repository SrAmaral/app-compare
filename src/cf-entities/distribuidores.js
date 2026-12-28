'use strict';

// SBDIS_DISTRIBUTOR -> content-fragments/distributors (model distribuidores-bemdtvm)
// Mapeamento conferido com os 190 CFs existentes (98-100% por campo).
// email/telefone existem no model mas nao na tabela: nao sao gerados nem comparados.

module.exports = {
  id: 'distribuidores',
  label: 'Distribuidores',
  folder: 'distributors',
  model: 'distribuidores-bemdtvm',
  tables: ['SBDIS_DISTRIBUTOR'],
  fields: {
    id: { type: 'text' },
    cnpj: { type: 'text', compare: 'digits' },
    name: { type: 'text' },
    address: { type: 'text' },
    addressNumber: { type: 'text' },
    addressComplement: { type: 'text' },
    addressDistrict: { type: 'text' },
    addressCity: { type: 'text' },
    addressState: { type: 'text' },
    addressCep: { type: 'text' },
    siteUrl: { type: 'text' },
    status: { type: 'boolean' },
    contractDate: { type: 'date' },
    enableDate: { type: 'date' },
    reason: { type: 'long-text', mimeType: 'text/html' },
    email: { type: 'text' },
    telefone: { type: 'text' },
    // campo novo lido pelo relatorio de distribuidores do site (data de inativacao)
    disabledDate: { type: 'date', compare: 'ifTable', optional: true, source: 'SBDIS_DISTRIBUTOR.DIS_D_ENABLE' }
  },
  cfKey: (master) => String(master.id ?? '').trim(),
  rows: (tables) => tables.SBDIS_DISTRIBUTOR,
  isActive: (row) => String(row.DIS_B_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.id(row.DIS_N_ID);
    return {
      key,
      name: key,
      title: h.text(row.DIS_C_NAME),
      fields: {
        id: key,
        cnpj: h.formatCnpj(row.DIS_C_CNPJ),
        name: h.text(row.DIS_C_NAME),
        address: h.text(row.DIS_C_ADDRESS),
        addressNumber: h.text(row.DIS_C_ADDRESSNUMBER),
        addressComplement: h.text(row.DIS_C_COMPLEMENT),
        addressDistrict: h.text(row.DIS_C_DISTRICT),
        addressCity: h.text(row.DIS_C_CITY),
        addressState: h.text(row.DIS_C_STATE),
        addressCep: h.text(row.DIS_C_CEP),
        siteUrl: h.text(row.DIS_C_SITEURL),
        status: h.bool(row.DIS_B_STATUS),
        contractDate: h.brDate(row.DIS_D_CONTRACT),
        enableDate: h.brDate(row.DIS_D_ENABLE),
        disabledDate: h.brDate(row.DIS_D_ENABLE),
        reason: h.text(row.DIS_C_REASON)
      }
    };
  }
};
