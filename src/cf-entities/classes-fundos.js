'use strict';

// Classes de fundos -> content-fragments/classes-de-fundos (model bem-dtvm-classes-de-fundos)
// Uma classe por CNPJ de fundo 175 (TB_NEW_FUNDO175). O fundo referencia a classe
// de mesmo CNPJ (3098 de 3103 nos existentes). O id e uma sequencia propria do
// AEM (nao e o FUNDO175_ID): classe nova recebe o maior id existente + 1.
// Nome: TB_FUNDO175.classeFundo (via IDFUNDO) ou o nome do fundo. Nas classes ja
// existentes o nome veio de outra fonte em ~60% dos casos, por isso id e name nao
// entram na validacao de igualdade (createOnly).

module.exports = {
  id: 'classes-fundos',
  label: 'Classes de fundos',
  folder: 'classes-de-fundos',
  compareTitle: false,
  model: 'bem-dtvm-classes-de-fundos',
  tables: ['TB_NEW_FUNDO175', 'TB_FUNDO175'],
  fields: {
    id: { type: 'text', createOnly: true },
    name: { type: 'text', createOnly: true },
    cnpj: { type: 'text', compare: 'digits' }
  },
  cfKey: (master) => String(master.cnpj ?? '').replace(/\D/g, ''),
  rows(tables) {
    const fund175ById = new Map(tables.TB_FUNDO175.map((row) => [String(row.idFundo ?? '').trim(), row]));
    const byCnpj = new Map();
    for (const row of tables.TB_NEW_FUNDO175) {
      const cnpj = String(row.FUNDO175_CNPJ ?? '').replace(/\D/g, '');
      if (!cnpj || byCnpj.has(cnpj)) continue;
      byCnpj.set(cnpj, { ...row, F175: fund175ById.get(String(row.IDFUNDO ?? '').trim()) || null });
    }
    return [...byCnpj.values()];
  },
  isActive: (row) => String(row.FUNDO175_STATUS).trim() === 'True',
  // chave sem montar o CF: build() consome um id da sequencia
  key: (row, h) => h.digits(row.FUNDO175_CNPJ),
  build(row, h) {
    const key = h.digits(row.FUNDO175_CNPJ);
    if (key.length !== 14) h.fail(`CNPJ inválido: ${h.text(row.FUNDO175_CNPJ)}`);
    const name = h.text(row.F175?.classeFundo) || h.text(row.FUNDO175_NOME);
    const classId = h.nextId('id');
    return {
      key,
      name: classId,
      title: name,
      fields: { id: classId, name, cnpj: key }
    };
  }
};
