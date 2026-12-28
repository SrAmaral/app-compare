'use strict';

// Credencial de servico do AEM as a Cloud Service (Developer Console >
// Integrations > Service Credentials). O JSON baixado vale ~1 ano (validade do
// certificado); dele geramos tokens de acesso de 24h via troca JWT no IMS.

const crypto = require('crypto');

const DEFAULT_IMS_ENDPOINT = 'ims-na1.adobelogin.com';
const DEFAULT_METASCOPES = 'ent_aem_cloud_api';

function normalizePem(value) {
  return String(value || '').replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
}

/**
 * Aceita o JSON completo do Developer Console ({ ok, integration: {...} }),
 * so o objeto "integration", ou campos soltos (id, org, privateKey, publicKey,
 * clientId, clientSecret). Devolve a integracao normalizada ou lanca erro
 * dizendo exatamente o que falta.
 */
function parseServiceCredentials(input) {
  let raw = input;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error('Credencial de serviço inválida: cole o JSON baixado do Developer Console.');
    }
  }
  if (!raw || typeof raw !== 'object') throw new Error('Credencial de serviço vazia.');

  const integration = raw.integration || raw;
  const technicalAccount = integration.technicalAccount || {};
  const normalized = {
    id: String(integration.id || '').trim(),
    org: String(integration.org || '').trim(),
    email: integration.email ? String(integration.email).trim() : null,
    clientId: String(technicalAccount.clientId || integration.clientId || '').trim(),
    clientSecret: String(technicalAccount.clientSecret || integration.clientSecret || '').trim(),
    privateKey: normalizePem(integration.privateKey),
    publicKey: normalizePem(integration.publicKey),
    imsEndpoint: String(integration.imsEndpoint || DEFAULT_IMS_ENDPOINT).trim(),
    metascopes: String(integration.metascopes || DEFAULT_METASCOPES).trim(),
    certificateExpirationDate: integration.certificateExpirationDate || null
  };

  const missing = [];
  if (!normalized.id) missing.push('id');
  if (!normalized.org) missing.push('org');
  if (!normalized.clientId) missing.push('technicalAccount.clientId');
  if (!normalized.clientSecret) missing.push('technicalAccount.clientSecret');
  if (!normalized.privateKey) missing.push('privateKey');
  if (missing.length) {
    throw new Error(`Credencial de serviço incompleta. Faltando: ${missing.join(', ')}. Use o JSON completo do Developer Console (aba Integrations > Service Credentials).`);
  }

  try {
    crypto.createPrivateKey(normalized.privateKey);
  } catch (error) {
    throw new Error(`privateKey inválida: ${error.message}`);
  }

  return normalized;
}

// Validade do certificado (publicKey). Cai para certificateExpirationDate do JSON.
function certificateInfo(credentials) {
  if (credentials.publicKey) {
    try {
      const cert = new crypto.X509Certificate(credentials.publicKey);
      return { validFrom: Date.parse(cert.validFrom), validTo: Date.parse(cert.validTo), subject: cert.subject };
    } catch {
      // publicKey pode vir sem o certificado completo; usa o campo do JSON
    }
  }
  const fallback = credentials.certificateExpirationDate ? Date.parse(credentials.certificateExpirationDate) : NaN;
  return Number.isFinite(fallback) ? { validFrom: null, validTo: fallback, subject: null } : null;
}

function imsBaseUrl(imsEndpoint) {
  return /^https?:\/\//i.test(imsEndpoint) ? imsEndpoint.replace(/\/+$/, '') : `https://${imsEndpoint}`;
}

function createJwt(credentials, { lifetimeSeconds = 60 * 60 * 24 } = {}) {
  const base = imsBaseUrl(credentials.imsEndpoint);
  const payload = {
    exp: Math.round(Date.now() / 1000) + lifetimeSeconds,
    iss: credentials.org,
    sub: credentials.id,
    aud: `${base}/c/${credentials.clientId}`
  };
  for (const scope of credentials.metascopes.split(',').map((s) => s.trim()).filter(Boolean)) {
    payload[`${base}/s/${scope}`] = true;
  }

  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), credentials.privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

/**
 * Troca o JWT assinado por um access token (Bearer) de 24h.
 * Retorna { accessToken, expiresAt }.
 */
async function exchangeJwt(credentials, { timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${imsBaseUrl(credentials.imsEndpoint)}/ims/exchange/jwt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        jwt_token: createJwt(credentials)
      }).toString(),
      signal: controller.signal
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
      const detail = body.error_description || body.error || `HTTP ${response.status}`;
      throw new Error(`IMS recusou a credencial de serviço: ${detail}`);
    }
    // expires_in vem em milissegundos na troca JWT do IMS
    const expiresIn = Number(body.expires_in) || 24 * 3600 * 1000;
    return { accessToken: body.access_token, expiresAt: Date.now() + expiresIn };
  } catch (error) {
    if (error.name === 'AbortError') throw new Error(`IMS nao respondeu em ${timeoutMs / 1000}s`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  parseServiceCredentials,
  certificateInfo,
  createJwt,
  exchangeJwt,
  DEFAULT_IMS_ENDPOINT,
  DEFAULT_METASCOPES
};
