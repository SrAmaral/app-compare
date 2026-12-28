'use strict';

const fs = require('fs');
const path = require('path');

function parseCsvLine(line, delimiter = ',') {
  const values = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];

    if (char === '"') {
      if (inQuotes && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === delimiter && !inQuotes) {
      values.push(current);
      current = '';
      continue;
    }

    current += char;
  }

  values.push(current);
  return values;
}

function detectDelimiter(content) {
  const firstLine = content.split(/\r?\n/)[0] || '';
  const commaCount = (firstLine.match(/,/g) || []).length;
  const semicolonCount = (firstLine.match(/;/g) || []).length;
  const tabCount = (firstLine.match(/\t/g) || []).length;

  if (tabCount > commaCount && tabCount > semicolonCount) return '\t';
  if (semicolonCount > commaCount) return ';';
  return ',';
}

function normalizeCsvValue(value) {
  const text = String(value ?? '').trim();
  if (!text || text.toUpperCase() === 'NULL') {
    return '';
  }
  return text;
}

function escapeCsvValue(value) {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsvLine(values) {
  return values.map(escapeCsvValue).join(',');
}

// Le um CSV inteiro em objetos. Cada coluna fica disponivel tanto com o nome
// original quanto em minusculas (mesmo comportamento dos scripts antigos).
function readCsvObjects(filePath) {
  const content = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '');
  const lines = content.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) {
    return { rows: [], headers: [], delimiter: ',' };
  }

  const delimiter = detectDelimiter(content);
  const headers = parseCsvLine(lines[0], delimiter).map((header) => header.trim());
  const rows = lines.slice(1).map((line) => {
    const values = parseCsvLine(line, delimiter);
    const row = {};
    headers.forEach((header, index) => {
      const value = normalizeCsvValue(values[index] ?? '');
      row[header] = value;
      row[header.toLowerCase()] = value;
    });
    return row;
  });

  return { rows, headers, delimiter };
}

// Planilha .xlsx/.xls (primeira aba ou aba informada) ou .csv
function readTable(filePath, { sheetName = null } = {}) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.csv' || extension === '.txt') {
    const result = readCsvObjects(filePath);
    return { ...result, sheet: null };
  }

  const XLSX = require('xlsx');
  const workbook = XLSX.readFile(filePath);
  const targetSheet = sheetName && workbook.SheetNames.includes(sheetName)
    ? sheetName
    : workbook.SheetNames[0];
  const rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[targetSheet], { defval: '' });
  const rows = rawRows.map((raw) => {
    const row = {};
    for (const [key, value] of Object.entries(raw)) {
      row[key] = value;
      if (row[key.toLowerCase()] === undefined) {
        row[key.toLowerCase()] = value;
      }
    }
    return row;
  });

  return { rows, headers: rawRows.length > 0 ? Object.keys(rawRows[0]) : [], delimiter: null, sheet: targetSheet };
}

function getFirstNonEmptyValue(row, keys) {
  if (!row || typeof row !== 'object') return '';
  for (const key of keys) {
    for (const candidate of [key, key.toLowerCase(), key.toUpperCase()]) {
      if (row[candidate] !== undefined) {
        const normalized = normalizeCsvValue(row[candidate]);
        if (normalized) return normalized;
      }
    }
  }
  return '';
}

async function writeCsvFile(filePath, header, rows) {
  const lines = [toCsvLine(header), ...rows.map((row) => toCsvLine(row))];
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

// Escrita incremental e sequencial (evita corrupcao com escrita concorrente)
function createCsvAppender(filePath, header) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let chain = fs.promises.writeFile(filePath, `${toCsvLine(header)}\n`, 'utf8');

  return {
    append(values) {
      chain = chain.then(() => fs.promises.appendFile(filePath, `${toCsvLine(values)}\n`, 'utf8'));
      return chain;
    },
    flush() {
      return chain;
    }
  };
}

module.exports = {
  parseCsvLine,
  detectDelimiter,
  normalizeCsvValue,
  escapeCsvValue,
  toCsvLine,
  readCsvObjects,
  readTable,
  getFirstNonEmptyValue,
  writeCsvFile,
  createCsvAppender
};
