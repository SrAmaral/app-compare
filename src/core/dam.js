'use strict';

const path = require('path');

const FOLDER_TYPES = new Set([
  'sling:Folder',
  'sling:OrderedFolder',
  'nt:folder',
  'dam:AssetFolder'
]);

function normalizeSlashes(value) {
  return String(value).replace(/\\/g, '/');
}

function normalizeDamPath(inputPath) {
  const normalized = normalizeSlashes(inputPath).trim();
  if (!normalized.startsWith('/content/')) {
    throw new Error(`Caminho DAM invalido (precisa comecar com /content/): ${inputPath}`);
  }
  return normalized.replace(/\/+$/, '');
}

function isIgnoredPath(damPath, ignoredPaths) {
  return ignoredPaths.some((ignored) => damPath === ignored || damPath.startsWith(`${ignored}/`));
}

function toTargetPath(sourcePath, sourceRoot, targetRoot) {
  const relative = path.posix.relative(sourceRoot, sourcePath);
  return relative ? `${targetRoot}/${relative}` : targetRoot;
}

function getFolderHierarchy(folderPath) {
  const segments = normalizeSlashes(folderPath).split('/').filter(Boolean);
  return segments.map((_, index) => `/${segments.slice(0, index + 1).join('/')}`);
}

function getCommonFolderPrefix(folderPaths) {
  if (folderPaths.length === 0) return '';
  const splitPaths = folderPaths.map((folderPath) => normalizeSlashes(folderPath).split('/').filter(Boolean));
  const common = [];
  for (let index = 0; index < splitPaths[0].length; index += 1) {
    const segment = splitPaths[0][index];
    if (!splitPaths.every((parts) => parts[index] === segment)) break;
    common.push(segment);
  }
  return common.length > 0 ? `/${common.join('/')}` : '';
}

function deriveFoldersFromAssets(assetPaths, sourceRoot) {
  const folders = new Set([sourceRoot]);
  for (const assetPath of assetPaths) {
    const relative = path.posix.relative(sourceRoot, path.posix.dirname(assetPath));
    let current = sourceRoot;
    for (const segment of relative ? relative.split('/').filter(Boolean) : []) {
      current = `${current}/${segment}`;
      folders.add(current);
    }
  }
  return Array.from(folders).sort((left, right) => left.localeCompare(right));
}

// Separa filhos de um payload Sling `.1.json` em assets e pastas
function splitChildren(payload, folderPath) {
  const assets = [];
  const folders = [];

  for (const [nodeName, nodeValue] of Object.entries(payload || {})) {
    if (nodeName.startsWith('jcr:') || nodeName.startsWith('cq:') || typeof nodeValue !== 'object' || nodeValue === null) {
      continue;
    }

    const primaryType = nodeValue['jcr:primaryType'];
    const childPath = `${folderPath}/${nodeName}`;

    if (primaryType === 'dam:Asset') {
      assets.push(childPath);
    } else if (FOLDER_TYPES.has(primaryType)) {
      folders.push(childPath);
    }
  }

  return { assets, folders };
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.pdf': 'application/pdf',
    '.csv': 'text/csv',
    '.txt': 'text/plain',
    '.xml': 'application/xml',
    '.json': 'application/json',
    '.zip': 'application/zip',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  };
  return map[ext] || 'application/octet-stream';
}

module.exports = {
  FOLDER_TYPES,
  normalizeSlashes,
  normalizeDamPath,
  isIgnoredPath,
  toTargetPath,
  getFolderHierarchy,
  getCommonFolderPrefix,
  deriveFoldersFromAssets,
  splitChildren,
  getMimeType
};
