'use strict';

const fs = require('fs');

function isEmpty(value) {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

/**
 * Normaliza os valores vindos do formulario conforme o schema da task e
 * devolve { params, errors }. errors e um mapa key -> mensagem.
 */
function normalizeParams(schema, input = {}) {
  const params = {};
  const errors = {};

  for (const field of schema) {
    let value = input[field.key];
    if (isEmpty(value) && field.default !== undefined) value = field.default;

    switch (field.type) {
      case 'number': {
        if (isEmpty(value)) { value = null; break; }
        const parsed = Number(value);
        if (!Number.isInteger(parsed)) {
          errors[field.key] = 'Informe um numero inteiro.';
        } else if (field.min !== undefined && parsed < field.min) {
          errors[field.key] = `Minimo: ${field.min}.`;
        }
        value = parsed;
        break;
      }
      case 'boolean':
        value = value === true || value === 'true' || value === 1;
        break;
      case 'list':
        if (typeof value === 'string') value = value.split(/\r?\n|,/);
        value = (value || []).map((item) => String(item).trim()).filter(Boolean);
        break;
      case 'files':
        value = (Array.isArray(value) ? value : (value ? [value] : [])).filter(Boolean);
        for (const file of value) {
          if (!fs.existsSync(file)) errors[field.key] = `Arquivo nao encontrado: ${file}`;
        }
        break;
      case 'file':
      case 'folder':
        value = isEmpty(value) ? '' : String(value).trim();
        if (value && !fs.existsSync(value)) errors[field.key] = `Caminho nao encontrado: ${value}`;
        break;
      case 'damPath':
        value = isEmpty(value) ? '' : String(value).trim().replace(/\\/g, '/').replace(/\/+$/, '');
        if (value && !value.startsWith('/content/')) errors[field.key] = 'O caminho deve comecar com /content/.';
        break;
      case 'env':
        value = isEmpty(value) ? null : Number(value);
        break;
      case 'select':
        if (field.options && !isEmpty(value) && !field.options.some((option) => option.value === value)) {
          errors[field.key] = 'Opcao invalida.';
        }
        break;
      default:
        value = isEmpty(value) ? '' : String(value).trim();
    }

    if (field.required && isEmpty(value) && !errors[field.key]) {
      errors[field.key] = 'Obrigatorio.';
    }

    params[field.key] = value;
  }

  return { params, errors };
}

module.exports = { normalizeParams };
