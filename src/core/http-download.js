'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');

/**
 * Baixa um arquivo via HTTP/HTTPS (modulos nativos) com suporte a
 * redirecionamento, timeout e opcao de ignorar certificado SSL (dominios
 * internos sem CA publica). Resolve com o numero de bytes gravados.
 */
function downloadFile(url, destPath, { rejectUnauthorized = false, timeoutMs = 120000, maxRedirects = 10 } = {}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const transport = parsedUrl.protocol === 'https:' ? https : http;

    const request = transport.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'GET',
      rejectUnauthorized,
      timeout: timeoutMs
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        if (maxRedirects <= 0) {
          reject(new Error('Muitos redirecionamentos'));
          return;
        }
        const redirectUrl = new URL(response.headers.location, url).toString();
        resolve(downloadFile(redirectUrl, destPath, { rejectUnauthorized, timeoutMs, maxRedirects: maxRedirects - 1 }));
        return;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new Error(`Download falhou com status ${response.statusCode} para ${url}`));
        return;
      }

      let bytes = 0;
      response.on('data', (chunk) => { bytes += chunk.length; });

      const fileStream = fs.createWriteStream(destPath);
      response.pipe(fileStream);
      fileStream.on('finish', () => fileStream.close(() => {
        // A origem responde 200 com corpo vazio para documentos corrompidos/ausentes;
        // o AEM recusa arquivo de 0 bytes, entao isso e falha de download.
        if (bytes === 0) {
          fs.unlink(destPath, () => {});
          const error = new Error(`Arquivo vazio na origem (0 bytes): ${url}`);
          error.code = 'EMPTY_FILE';
          reject(error);
          return;
        }
        resolve(bytes);
      }));
      fileStream.on('error', (error) => {
        fs.unlink(destPath, () => {});
        reject(error);
      });
      response.on('error', (error) => {
        fileStream.destroy();
        fs.unlink(destPath, () => {});
        reject(error);
      });
    });

    request.on('error', reject);
    request.on('timeout', () => {
      request.destroy();
      reject(new Error(`Timeout ao baixar ${url}`));
    });

    request.end();
  });
}

// Reencoda cada segmento do caminho (decodifica antes para nao duplicar %)
function encodePathSegments(rawPath) {
  const encoded = rawPath
    .split('/')
    .map((segment) => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch {
        return encodeURIComponent(segment);
      }
    })
    .join('/');
  return encoded.startsWith('/') ? encoded : `/${encoded}`;
}

module.exports = { downloadFile, encodePathSegments };
