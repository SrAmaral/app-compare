'use strict';

// Fundos -> content-fragments/fundos (model bem-dtvm-fundos)
// Um CF por fundo do TB_NEW_FUNDO175 (fundoId = FUNDO175_ID = nome do node), com:
//   funds175Id <- TB_NEW_FUNDO175.IDFUNDO (= TB_FUNDO175.idFundo)
//   fundsId    <- SBFUN_FUND.FUN_N_ID de mesmo CNPJ (fundo antigo)
//   referencias (paths) para categoria / tributacao / tipificacao pelo id da tabela,
//   classes pelo CNPJ e gestores pelo nome em TB_FUNDO175.gestores.
// Campos novos do model (optional: so entram se o model do AEM tiver o campo; ifTable:
// tabela vazia nao apaga o que estiver no AEM). distributor: so "yes" quando BEMDTVM=True
// (o relatorio do site trata qualquer outro valor como "Nao"). startDate/endDate/managers
// nao tem coluna na tabela.

module.exports = {
  id: 'fundos',
  label: 'Fundos',
  folder: 'fundos',
  model: 'bem-dtvm-fundos',
  tables: ['TB_NEW_FUNDO175', 'TB_FUNDO175', 'SBFUN_FUND'],
  dependsOn: ['categorias-fundos', 'tributacao', 'tipificacao', 'classes-fundos', 'gestores'],
  fields: {
    fundoId: { type: 'text' },
    prioridadeDeOrdenacao: { type: 'float-number' },
    nome: { type: 'long-text', mimeType: 'text/html' },
    cnpj: { type: 'text', compare: 'digits' },
    categoria: { type: 'content-fragment' },
    tributacao: { type: 'content-fragment' },
    tipificacao: { type: 'content-fragment' },
    classes: { type: 'content-fragment', multiple: true, compare: 'intersects' },
    gestores: { type: 'content-fragment', multiple: true, compare: 'subset' },
    status: { type: 'boolean' },
    fundsId: { type: 'text', compare: 'ifTable' },
    funds175Id: { type: 'text', compare: 'ifTable' },
    cvmRegisterDate: { type: 'date', compare: 'ifTable', optional: true, source: 'TB_NEW_FUNDO175.FUNDO175_REGISTRO_CVM' },
    date175: { type: 'date', compare: 'ifTable', optional: true, source: 'TB_NEW_FUNDO175.FUNDO175_ADAPTACAO_RCVM' },
    disableDate: { type: 'date', compare: 'ifTable', optional: true, source: 'TB_NEW_FUNDO175.FUNDO175_INACTIVE' },
    // long-text no model de Prod (texto simples, sem mimeType: usa o padrao do model)
    disableReason: { type: 'long-text', compare: 'ifTable', optional: true, source: 'TB_NEW_FUNDO175.FUNDO175_REASON' },
    distributor: { type: 'enumeration', compare: 'ifTable', optional: true, source: 'TB_NEW_FUNDO175.BEMDTVM (True = yes)' }
  },
  cfKey: (master) => String(master.fundoId ?? '').trim().replace(/\.0+$/, ''),
  rows(tables) {
    const fund175ById = new Map(tables.TB_FUNDO175.map((row) => [String(row.idFundo ?? '').trim(), row]));
    const oldByCnpj = new Map();
    for (const row of tables.SBFUN_FUND) {
      const cnpj = String(row.FUN_C_CNPJ ?? '').replace(/\D/g, '');
      if (cnpj && !oldByCnpj.has(cnpj)) oldByCnpj.set(cnpj, row);
    }
    return tables.TB_NEW_FUNDO175.map((row) => ({
      ...row,
      F175: fund175ById.get(String(row.IDFUNDO ?? '').trim()) || null,
      FUN: oldByCnpj.get(String(row.FUNDO175_CNPJ ?? '').replace(/\D/g, '')) || null
    }));
  },
  isActive: (row) => String(row.FUNDO175_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.id(row.FUNDO175_ID);
    const cnpj = h.digits(row.FUNDO175_CNPJ);
    const warnings = [];

    const gestores = [];
    const managerName = h.text(row.F175?.gestores);
    if (managerName) {
      const found = h.refs('gestores', 'name', managerName, { normalize: h.nameKey });
      if (found.length) gestores.push(found[0]);
      else warnings.push(`gestor "${managerName}" não encontrado em gestores-de-fundos`);
    }

    return {
      key,
      name: key,
      title: h.text(row.FUNDO175_NOME),
      warnings,
      fields: {
        fundoId: key,
        prioridadeDeOrdenacao: Number(key) * 20,
        nome: h.text(row.FUNDO175_NOME),
        cnpj,
        categoria: h.ref('categorias-fundos', 'id', row.FUNDO175_CATEGORY_ID, { label: 'categoria' }),
        tributacao: h.ref('tributacao', 'id', row.FUNDO175_TRIBUTATION_ID, { label: 'tributação' }),
        tipificacao: h.ref('tipificacao', 'id', row.FUNDO175_TYPIFICATION_ID, { label: 'tipificação' }),
        // na criacao a classe e obrigatoria: sem ela o fundo nasceria sem classe e nao seria corrigido depois
        classes: h.refs('classes-fundos', 'cnpj', cnpj, { normalize: h.digits, required: h.mode === 'create', label: 'classe' }),
        gestores,
        status: h.bool(row.FUNDO175_STATUS),
        fundsId: h.id(row.FUN?.FUN_N_ID),
        funds175Id: h.id(row.IDFUNDO),
        cvmRegisterDate: h.brDate(row.FUNDO175_REGISTRO_CVM),
        date175: h.brDate(row.FUNDO175_ADAPTACAO_RCVM),
        disableDate: h.brDate(row.FUNDO175_INACTIVE),
        disableReason: h.text(row.FUNDO175_REASON),
        distributor: h.bool(row.BEMDTVM) === true ? 'yes' : ''
      }
    };
  }
};
