'use strict';

// Lista de fundos RCVM 175 do site antigo da BEM DTVM ("Informacoes aos Cotistas").
// A pagina e um ASP.NET WebForms dentro de iframe: a lista vem paginada e cada pagina
// e um postback (__VIEWSTATE/__EVENTVALIDATION) com o cookie de sessao.
// Cada link de fundo traz changeValue(2,<FUNDO175_ID>) e o CNPJ no title.

const OLD_SITE_URL = 'https://bemdtvm.bradesco/backend/ShareholdersInformation.aspx';
const PAGE_SIZE = '200';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeHtml(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') return String.fromCodePoint(code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1)));
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

function formFields(page) {
  const fields = {};
  for (const tag of page.match(/<input\b[^>]*>/gi) || []) {
    const name = tag.match(/name="([^"]+)"/i);
    if (!name || /type="(submit|button|image)"/i.test(tag)) continue;
    const value = tag.match(/value="([^"]*)"/i);
    fields[name[1]] = value ? decodeHtml(value[1]) : '';
  }
  for (const select of page.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/gi)) {
    const chosen = select[2].match(/<option[^>]*selected="selected"[^>]*value="([^"]*)"/i) || select[2].match(/<option[^>]*value="([^"]*)"/i);
    fields[select[1]] = chosen ? decodeHtml(chosen[1]) : '';
  }
  return fields;
}

function fundsOf(page) {
  const funds = [];
  for (const match of page.matchAll(/changeValue\(2,\s*(\d+)\);"[^>]*title="CNPJ:\s*([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    funds.push({
      id: match[1],
      cnpj: decodeHtml(match[2]).replace(/[^0-9A-Za-z]/g, '').toUpperCase(),
      nome: decodeHtml(match[3].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
    });
  }
  return funds;
}

function totalPages(page) {
  const text = decodeHtml(page.replace(/<[^>]+>/g, ' '));
  const match = text.match(/P[aá]gina:[\s\S]*?de\s*(\d+)/i);
  return match ? Number(match[1]) : null;
}

class Session {
  constructor({ url = OLD_SITE_URL, timeoutMs = 60000, maxAttempts = 4, sleep } = {}) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.maxAttempts = maxAttempts;
    this.sleep = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.cookies = new Map();
  }

  async request(form = null) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const headers = { 'User-Agent': 'AEM Migrator (comparacao site antigo)' };
        if (this.cookies.size) headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
        if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
        const response = await fetch(this.url, { method: form ? 'POST' : 'GET', headers, body: form ? new URLSearchParams(form).toString() : undefined, signal: AbortSignal.timeout(this.timeoutMs) });
        for (const cookie of response.headers.getSetCookie?.() || []) {
          const [pair] = cookie.split(';');
          const index = pair.indexOf('=');
          if (index > 0) this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
        }
        if (!response.ok) throw new Error(`HTTP ${response.status} em ${this.url}`);
        return await response.text();
      } catch (error) {
        if (attempt >= this.maxAttempts) throw error;
        await this.sleep(3000 * attempt);
      }
    }
  }

  postback(page, target, extra = {}) {
    return this.request({ ...formFields(page), __EVENTTARGET: target, __EVENTARGUMENT: '', ...extra });
  }
}

/**
 * Le todas as paginas da lista. onPage({ page, pages, funds }) a cada pagina;
 * shouldStop() interrompe entre paginas.
 */
async function fetchOldSiteFunds({ url = OLD_SITE_URL, onPage = () => {}, shouldStop = () => false, pauseMs = 500, session = null } = {}) {
  const client = session || new Session({ url });
  let page = await client.request();
  page = await client.postback(page, 'ddlItemsCount175', { ddlItemsCount175: PAGE_SIZE });
  const pages = totalPages(page);
  const funds = fundsOf(page);
  if (!funds.length) throw new Error(`nenhum fundo na lista do site antigo (${url}): o layout da página mudou?`);
  onPage({ page: 1, pages, funds: funds.length });
  for (let number = 2; pages && number <= pages; number += 1) {
    if (shouldStop()) return { funds, pages, complete: false };
    await client.sleep(pauseMs);
    page = await client.postback(page, 'btnNextUp175', { ddlItemsCount175: PAGE_SIZE });
    const got = fundsOf(page);
    funds.push(...got);
    onPage({ page: number, pages, funds: got.length });
  }
  return { funds, pages, complete: true };
}

module.exports = { OLD_SITE_URL, Session, fetchOldSiteFunds, formFields, fundsOf, totalPages, decodeHtml };
