'use strict';

// IMS falso: implementa /ims/exchange/jwt validando a assinatura do JWT com a
// chave publica da credencial gerada aqui (mesmo formato do Developer Console).

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function generateServiceCredentials({ imsEndpoint, days = 365 }) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let publicKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });

  // Certificado X.509 de verdade (como o Developer Console entrega), se houver openssl
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-ims-'));
    fs.writeFileSync(path.join(dir, 'key.pem'), privatePem);
    execFileSync('openssl', ['req', '-x509', '-key', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-days', String(days), '-subj', '/CN=mock-techacct'], { stdio: 'ignore' });
    publicKey = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // sem openssl: fica a chave publica SPKI e vale certificateExpirationDate
  }

  return {
    ok: true,
    integration: {
      imsEndpoint,
      metascopes: 'ent_aem_cloud_api',
      technicalAccount: { clientId: 'cm-p1-e2-integration-test', clientSecret: 'p8e-mock-secret' },
      email: 'mock@techacct.adobe.com',
      id: 'MOCKTECHACCT@techacct.adobe.com',
      org: 'MOCKORG@AdobeOrg',
      privateKey: privatePem,
      publicKey,
      certificateExpirationDate: new Date(Date.now() + days * 86400000).toISOString()
    },
    statusCode: 200
  };
}

function createMockIms({ onToken = () => {}, onRevoke = () => {}, tokenLifetimeMs = 86400000 } = {}) {
  let server;
  let baseUrl;
  let credentials;
  let counter = 0;
  const stats = { exchanges: 0, rejected: 0 };

  function verify(jwt) {
    const [header, payload, signature] = String(jwt).split('.');
    if (!signature) throw new Error('jwt malformado');
    const integration = credentials.integration;
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), crypto.createPublicKey(integration.publicKey), Buffer.from(signature, 'base64url'));
    if (!ok) throw new Error('assinatura invalida');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.iss !== integration.org) throw new Error('iss invalido');
    if (claims.sub !== integration.id) throw new Error('sub invalido');
    if (claims.aud !== `${baseUrl}/c/${integration.technicalAccount.clientId}`) throw new Error('aud invalido');
    if (claims[`${baseUrl}/s/ent_aem_cloud_api`] !== true) throw new Error('metascope ausente');
    if (claims.exp * 1000 < Date.now()) throw new Error('jwt expirado');
  }

  function handler(req, res) {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const reply = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      // Simula expiracao: invalida no AEM todos os tokens emitidos ate agora
      if (req.method === 'POST' && req.url === '/__revoke') {
        onRevoke();
        return reply(200, { revoked: true });
      }
      if (req.method !== 'POST' || req.url !== '/ims/exchange/jwt') return reply(404, { error: 'not_found' });

      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const account = credentials.integration.technicalAccount;
      if (form.get('client_id') !== account.clientId || form.get('client_secret') !== account.clientSecret) {
        stats.rejected += 1;
        return reply(400, { error: 'invalid_client', error_description: 'invalid client_id or client_secret' });
      }
      try {
        verify(form.get('jwt_token'));
      } catch (error) {
        stats.rejected += 1;
        return reply(400, { error: 'invalid_token', error_description: error.message });
      }

      stats.exchanges += 1;
      counter += 1;
      const accessToken = `svc-token-${counter}-${crypto.randomBytes(4).toString('hex')}`;
      onToken(accessToken);
      return reply(200, { token_type: 'bearer', access_token: accessToken, expires_in: tokenLifetimeMs });
    });
  }

  return {
    stats,
    get url() { return baseUrl; },
    get credentials() { return credentials; },
    start(port = 0) {
      return new Promise((resolve) => {
        server = http.createServer(handler);
        server.listen(port, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${server.address().port}`;
          credentials = generateServiceCredentials({ imsEndpoint: baseUrl });
          resolve(baseUrl);
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

module.exports = { createMockIms, generateServiceCredentials };
