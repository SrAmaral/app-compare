'use strict';

// SBMNG_MANAGER -> content-fragments/gestores-de-fundos (model bem-dtvm-gestores-de-fundos)
// "adress" (sic) e o nome do campo no model. CNPJ "0" na tabela = sem CNPJ.

module.exports = {
  id: 'gestores',
  label: 'Gestores de fundos',
  folder: 'gestores-de-fundos',
  model: 'bem-dtvm-gestores-de-fundos',
  tables: ['SBMNG_MANAGER'],
  fields: {
    id: { type: 'text' },
    cnpj: { type: 'text', compare: 'digits' },
    name: { type: 'text' },
    adress: { type: 'text' },
    number: { type: 'text' },
    complement: { type: 'text' },
    district: { type: 'text' },
    city: { type: 'text' },
    state: { type: 'text' },
    cep: { type: 'text' },
    siteUrl: { type: 'text' },
    status: { type: 'boolean' },
    // campos novos lidos pelo relatorio de gestores do site (colunas hoje vazias na exportacao)
    disableDate: { type: 'date', compare: 'ifTable', optional: true, source: 'SBMNG_MANAGER.MNG_D_ENABLE' },
    disableReason: { type: 'text', compare: 'ifTable', optional: true, source: 'SBMNG_MANAGER.MNG_C_REASON' }
  },
  cfKey: (master) => String(master.id ?? '').trim(),
  rows: (tables) => tables.SBMNG_MANAGER,
  isActive: (row) => String(row.MNG_B_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.id(row.MNG_N_ID);
    const cnpj = h.digits(row.MNG_C_CNPJ);
    return {
      key,
      // node: <id>-<slug do nome>, ate 70 caracteres (padrao dos 142 existentes)
      name: h.cutName(`${key}-${h.slug(row.MNG_C_NAME)}`, 70),
      title: h.text(row.MNG_C_NAME),
      fields: {
        id: key,
        cnpj: /^0*$/.test(cnpj) ? '' : cnpj,
        name: h.text(row.MNG_C_NAME),
        adress: h.text(row.MNG_C_ADDRESS),
        number: h.text(row.MNG_C_ADDRESSNUMBER),
        complement: h.text(row.MNG_C_COMPLEMENT),
        district: h.text(row.MNG_C_DISTRICT),
        city: h.text(row.MNG_C_CITY),
        state: h.text(row.MNG_C_STATE),
        cep: h.text(row.MNG_C_CEP),
        siteUrl: h.text(row.MNG_C_SITEURL),
        status: h.bool(row.MNG_B_STATUS),
        disableDate: h.brDate(row.MNG_D_ENABLE),
        disableReason: h.text(row.MNG_C_REASON)
      }
    };
  }
};
