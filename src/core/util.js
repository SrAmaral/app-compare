'use strict';

function pad(value, size = 2) {
  return String(value).padStart(size, '0');
}

// Horario local legivel: 2026-09-30 14:03:22.120
function formatTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// Carimbo seguro para nome de arquivo: 2026-09-30_14-03-22
function fileStamp(date = new Date()) {
  return formatTimestamp(date).slice(0, 19).replace(' ', '_').replace(/:/g, '-');
}

const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

// Recusa datas que o Date.UTC "rolaria" (31/02 -> 02/03)
function validDate(year, month, day, [hours, minutes, seconds]) {
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), hours, minutes, seconds);
  const date = new Date(ms);
  return date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day) ? ms : null;
}

/**
 * Data das planilhas como horario de parede (lido em UTC, sem fuso):
 *   2023-10-18 00:00:00.000 (exportacao SQL)
 *   18/10/2023 20:27:15     (exportacao .xlsx: DD/MM/AAAA, padrao brasileiro)
 *   45217.5                 (serial de data do Excel)
 * Devolve milissegundos ou null.
 */
function parseTableDate(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.toUpperCase() === 'NULL') return null;
  const time = (h = 0, mi = 0, s = 0) => [Number(h || 0), Number(mi || 0), Number(s || 0)];
  let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (match) {
    const [, y, m, d, h, mi, s] = match;
    return validDate(y, m, d, time(h, mi, s));
  }
  match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (match) {
    const [, d, m, y, h, mi, s] = match;
    return validDate(y, m, d, time(h, mi, s));
  }
  if (/^\d{5}(\.\d+)?$/.test(raw)) return Math.round(EXCEL_EPOCH + Number(raw) * 86400000);
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime();
}

// 18/10/2023 20:27:15 a partir de parseTableDate
function formatTableDate(ms) {
  if (ms === null || ms === undefined) return '';
  const d = new Date(ms);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function formatDuration(milliseconds) {
  const totalSeconds = Math.max(Math.floor(milliseconds / 1000), 0);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  }

  return `${pad(minutes)}m ${pad(seconds)}s`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exponent).toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function sanitizeForFileName(value) {
  return String(value).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on', 'sim'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'off', 'nao'].includes(normalized)) return false;
  return defaultValue;
}

function toPositiveInt(value, defaultValue) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue;
}

module.exports = {
  parseTableDate,
  formatTableDate,
  formatTimestamp,
  fileStamp,
  formatDuration,
  formatBytes,
  sleep,
  sanitizeForFileName,
  parseBoolean,
  toPositiveInt
};
