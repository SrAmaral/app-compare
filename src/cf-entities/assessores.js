'use strict';

// SBAAG_AUTONOMOUS_AGENT -> content-fragments/assessores (model bem-dtvm-assessores)
// Chave: CNPJ. Campos preenchidos a mao no AEM e sem coluna na tabela (emails,
// telefone, assessores, diretorResponsavel, assessorPf, prioridadeDeOrdenacao,
// contratadosOuEmpregados) nao sao gerados nem comparados.

module.exports = {
  id: 'assessores',
  label: 'Assessores de investimento',
  folder: 'assessores',
  model: 'bem-dtvm-assessores',
  tables: ['SBAAG_AUTONOMOUS_AGENT'],
  fields: {
    razaoSocial: { type: 'text' },
    pessoa: { type: 'enumeration' },
    cnpj: { type: 'text', compare: 'digits' },
    cpf: { type: 'text' },
    site: { type: 'text' },
    endereco: { type: 'text' },
    numero: { type: 'text' },
    complemento: { type: 'text' },
    bairro: { type: 'text' },
    cep: { type: 'text' },
    cidade: { type: 'text' },
    uf: { type: 'text' },
    // texto dd/MM/yyyy no model (nao e campo de data)
    contratacao: { type: 'text' },
    status: { type: 'enumeration' },
    inativacaoData: { type: 'date' },
    desativacaoMotivo: { type: 'text' }
  },
  cfKey: (master) => String(master.cnpj ?? '').replace(/\D/g, ''),
  rows: (tables) => tables.SBAAG_AUTONOMOUS_AGENT,
  isActive: (row) => String(row.AAG_B_STATUS).trim() === 'True',
  build(row, h) {
    const key = h.digits(row.AAG_C_CNPJ);
    if (!key) h.fail('linha sem CNPJ');
    const active = h.bool(row.AAG_B_STATUS) === true;
    return {
      key,
      // node gerado pelo AEM a partir do titulo (padrao dos existentes)
      name: h.aemName(row.AAG_C_NAME),
      title: h.text(row.AAG_C_NAME),
      fields: {
        razaoSocial: h.text(row.AAG_C_NAME),
        pessoa: h.bool(row.AAG_B_INDIVIDUAL) === true ? 'fisica' : 'juridica',
        cnpj: h.formatCnpj(row.AAG_C_CNPJ),
        cpf: h.text(row.AAG_C_CPF),
        site: h.text(row.AAG_C_SITE_URL),
        endereco: h.text(row.AAG_C_ADDRESS),
        numero: h.text(row.AAG_C_ADDRESS_NUMBER),
        complemento: h.text(row.AAG_C_COMPLEMENT),
        bairro: h.text(row.AAG_C_DISTRICT),
        cep: h.text(row.AAG_C_CEP),
        cidade: h.text(row.AAG_C_CITY),
        uf: h.text(row.AAG_C_STATE),
        contratacao: h.brDateText(row.AAG_D_CONTRACT),
        status: active ? 'ativo' : 'inativo',
        inativacaoData: h.brDate(row.AAG_D_ENABLE),
        desativacaoMotivo: h.text(row.AAG_C_REASON)
      }
    };
  }
};
