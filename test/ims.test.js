'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseServiceCredentials, certificateInfo, createJwt, exchangeJwt } = require('../src/core/ims');
const { createMockIms, generateServiceCredentials } = require('./mock-ims');

test('ims: le o JSON do Developer Console e valida campos obrigatorios', () => {
  const json = generateServiceCredentials({ imsEndpoint: 'ims-na1.adobelogin.com' });

  const fromFull = parseServiceCredentials(JSON.stringify(json));
  assert.equal(fromFull.id, 'MOCKTECHACCT@techacct.adobe.com');
  assert.equal(fromFull.org, 'MOCKORG@AdobeOrg');
  assert.equal(fromFull.clientId, 'cm-p1-e2-integration-test');
  assert.equal(fromFull.metascopes, 'ent_aem_cloud_api');

  // So o objeto integration, com privateKey em linha unica (\n escapado)
  const flat = { ...json.integration, privateKey: json.integration.privateKey.replace(/\n/g, '\\n') };
  assert.equal(parseServiceCredentials(flat).privateKey, fromFull.privateKey);

  const { technicalAccount, ...withoutAccount } = json.integration;
  assert.throws(() => parseServiceCredentials(withoutAccount), /technicalAccount\.clientId, technicalAccount\.clientSecret/);
  assert.throws(() => parseServiceCredentials('nao e json'), /JSON/);
  assert.throws(() => parseServiceCredentials({ ...json.integration, privateKey: 'lixo' }), /privateKey/);

  // Validade ~1 ano (certificado X.509 ou certificateExpirationDate)
  const cert = certificateInfo(fromFull);
  const days = (cert.validTo - Date.now()) / 86400000;
  assert.ok(days > 360 && days < 367, `validade inesperada: ${days} dias`);
});

test('ims: JWT tem as claims da Adobe e assinatura RS256', () => {
  const credentials = parseServiceCredentials(generateServiceCredentials({ imsEndpoint: 'ims-na1.adobelogin.com' }));
  const [header, payload] = createJwt(credentials).split('.').slice(0, 2).map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()));
  assert.equal(header.alg, 'RS256');
  assert.equal(payload.iss, credentials.org);
  assert.equal(payload.sub, credentials.id);
  assert.equal(payload.aud, 'https://ims-na1.adobelogin.com/c/cm-p1-e2-integration-test');
  assert.equal(payload['https://ims-na1.adobelogin.com/s/ent_aem_cloud_api'], true);
});

test('ims: troca JWT por access token de 24h', async () => {
  const issued = [];
  const ims = createMockIms({ onToken: (token) => issued.push(token) });
  await ims.start();
  try {
    const credentials = parseServiceCredentials(ims.credentials);
    const result = await exchangeJwt(credentials);
    assert.equal(result.accessToken, issued[0]);
    assert.ok(Math.abs(result.expiresAt - (Date.now() + 86400000)) < 5000);

    await assert.rejects(exchangeJwt({ ...credentials, clientSecret: 'errado' }), /invalid client_id or client_secret/);
  } finally {
    await ims.stop();
  }
});
