'use strict';

const path = require('path');
const { splitChildren } = require('./dam');

// Sufixo de data colocado na subida dos documentos de fundos: nome_d=DD-MM-AAAA.ext
const DATE_SUFFIX_RE = /_d=\d{2}-\d{2}-\d{4}(?=\.[^./]+$|$)/;

function stripDateSuffix(fileName) {
  return String(fileName).replace(DATE_SUFFIX_RE, '');
}

const MATCH_RULES = {
  table: 'nome da tabela',
  tableDate: 'nome com _d= da data da tabela',
  anyDate: 'nome com _d= (outra data)'
};

function buildFolderIndex(names) {
  const byStripped = new Map();
  for (const name of names) {
    const key = stripDateSuffix(name);
    if (!byStripped.has(key)) byStripped.set(key, []);
    byStripped.get(key).push(name);
  }
  return { names: new Set(names), byStripped };
}

/**
 * Procura um documento numa pasta, nesta ordem:
 *   1. nome exatamente como esta na tabela
 *   2. nome com _d= montado a partir da data da tabela
 *   3. qualquer asset cujo nome, sem o _d=DD-MM-AAAA, seja igual ao da tabela
 * Retorna { name, rule } ou null.
 */
function matchInFolder(index, fileName, uploadFileName = fileName) {
  if (index.names.has(fileName)) return { name: fileName, rule: MATCH_RULES.table };
  if (uploadFileName && uploadFileName !== fileName && index.names.has(uploadFileName)) {
    return { name: uploadFileName, rule: MATCH_RULES.tableDate };
  }
  const candidates = index.byStripped.get(stripDateSuffix(fileName)) || [];
  const other = candidates.find((name) => name !== fileName);
  return other ? { name: other, rule: MATCH_RULES.anyDate } : null;
}

/**
 * Localiza documentos no AEM listando cada pasta uma unica vez (cache).
 * Pastas ja conhecidas (ex.: varredura previa) podem ser semeadas com seedFolder.
 */
function createAssetLocator(client, { log } = {}) {
  const folders = new Map();

  function seedFolder(folderPath, assetPaths) {
    folders.set(folderPath, Promise.resolve(buildFolderIndex(assetPaths.map((assetPath) => path.posix.basename(assetPath)))));
  }

  // 404 = pasta nao existe (indice vazio). Qualquer outro erro NAO e "vazia":
  // o indice sai marcado com error para quem chamou decidir.
  function folderIndex(folderPath) {
    if (!folders.has(folderPath)) {
      folders.set(folderPath, client.listFolder(folderPath, 1)
        .then((result) => {
          if (result.payload) {
            return buildFolderIndex(splitChildren(result.payload, folderPath).assets.map((assetPath) => path.posix.basename(assetPath)));
          }
          if (result.status === 404) return buildFolderIndex([]);
          throw new Error(`HTTP ${result.status} ${result.statusText || ''}`.trim());
        })
        .catch((error) => {
          log?.warn(`Falha ao listar ${folderPath}: ${error.message}`);
          folders.delete(folderPath);
          return { ...buildFolderIndex([]), error: error.message };
        }));
    }
    return folders.get(folderPath);
  }

  /**
   * Retorna { name, rule, path } quando acha, null quando a pasta foi listada e
   * o arquivo nao esta la, ou { unknown: true, error } quando nao deu para listar.
   */
  async function locate(folderPath, fileName, uploadFileName = fileName) {
    const index = await folderIndex(folderPath);
    const match = matchInFolder(index, fileName, uploadFileName);
    if (match) return { ...match, path: `${folderPath}/${match.name}` };
    return index.error ? { unknown: true, error: index.error } : null;
  }

  // Registra um upload feito nesta execucao (mantem o cache coerente)
  async function remember(folderPath, fileName) {
    const index = await folderIndex(folderPath);
    index.names.add(fileName);
    const key = stripDateSuffix(fileName);
    if (!index.byStripped.has(key)) index.byStripped.set(key, []);
    index.byStripped.get(key).push(fileName);
  }

  return { seedFolder, locate, remember };
}

module.exports = { stripDateSuffix, matchInFolder, buildFolderIndex, createAssetLocator, MATCH_RULES };
