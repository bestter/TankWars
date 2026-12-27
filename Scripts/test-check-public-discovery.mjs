import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import timers, { setImmediate as nextTask, setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dateSeparators, runPublicChecks } from './check-public-discovery.mjs';
import { deniedAgents } from './robots-policy.ts';

const site = 'https://tankwars-game.com';
const worker = 'https://tankwars-api.example-account.workers.dev';
const pagesDev = 'https://tankwars.pages.dev/robots.txt';
const mirror = 'https://bestter.github.io/TankWars';
const pages = ['/', '/fr/', '/guide/', '/fr/guide/', '/weapons/', '/fr/weapons/', '/faq/', '/fr/faq/'];
const notFound = site + '/_tankwars-publication-check-not-found_';
const allowedUrls = new Set([
  ...pages.flatMap((path) => [site + path, mirror + path]),
  ...['/robots.txt', '/sitemap.xml', '/llms.txt', '/contact', '/contact/'].map((path) => site + path),
  worker + '/robots.txt', worker + '/api/health', pagesDev, notFound,
  'http://tankwars-game.com/robots.txt', mirror + '/contact/', 'https://bestter.github.io/robots.txt',
]);
const signal = 'search=yes, ai-input=yes, ai-train=no';
const exclusions = 'noindex, nofollow';
const workerRobots = 'User-agent: *\nDisallow: /\n';
const script = fileURLToPath(new URL('./check-public-discovery.mjs', import.meta.url));
const repoFile = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const robots = repoFile('../public/robots.txt');
const publishedSitemap = repoFile('../public/sitemap.xml');
// Some tests run with a clock in 2019 or 2020. Keep every simulated date in their past.
const sitemap = publishedSitemap.replace(/(<lastmod>)[^<]*/g, '$12019-12-01');
const llms = repoFile('../public/llms.txt');
const protocol = repoFile('../src/game/online/protocol.ts');
const protocolVersion = Number(protocol.match(/ONLINE_PROTOCOL_VERSION = (\d+)/)?.[1]);
const minimumClientProtocolVersion = Number(protocol.match(/MINIMUM_CLIENT_PROTOCOL_VERSION = (\d+)/)?.[1]);
// Cloudflare Pages applies the global block of public/_headers to these static responses too.
const [globalRule, ...globalLines] = repoFile('../public/_headers').split(/\r?\n[ \t]*\r?\n/)[0].split(/\r?\n/);
assert.equal(globalRule, '/*');
const pagesHeaders = Object.fromEntries(globalLines.map((line) => {
  const colon = line.indexOf(':');
  return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
}));
assert.equal(pagesHeaders['Content-Signal'], 'search=yes, ai-input=yes, ai-train=no');

function reply(body, type = 'text/plain; charset=utf-8', { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers: { 'Content-Type': type, ...headers } });
}

function siteDocument(body, type = 'text/plain; charset=utf-8', headers = pagesHeaders) {
  return reply(body, type, { headers });
}

function reportLine(report, status, url) {
  return report.split('\n').find((line) => line.startsWith(`${status} – ${url} `)) ?? '';
}

function lineNumber(text, line) {
  const number = text.split(/\r\n|\n|\r/).indexOf(line) + 1;
  assert.ok(number > 0, line);
  return number;
}

function redirect(location, status = 301) {
  return new Response(null, { status, headers: { Location: location } });
}

const game = site + '/#game';
const repository = 'https://github.com/bestter/TankWars';

function structuredData(path) {
  const url = site + path;
  const home = site + (path.startsWith('/fr/') ? '/fr/' : '/');
  const [type, fragment] = { guide: ['HowTo', '#howto'], weapons: ['ItemList', '#weapons'], faq: ['FAQPage', '#faq'] }[path.split('/').at(-2)] ?? [];
  return {
    '@context': 'https://schema.org',
    '@graph': type ? [
      { '@type': type, '@id': url + fragment, url },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [home, url].map((item, index) => ({ '@type': 'ListItem', position: index + 1, item })),
      },
    ] : [
      { '@type': ['VideoGame', 'WebApplication'], '@id': game, url },
      { '@type': 'SoftwareSourceCode', codeRepository: { '@id': repository }, targetProduct: { '@id': game } },
    ],
  };
}

function jsonLd(data) {
  return `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
}

function alternateLinks(path) {
  const english = path.replace(/^\/fr\//, '/');
  return [['en', english], ['fr', '/fr' + english], ['x-default', english]]
    .map(([lang, target]) => `<link rel="alternate" hreflang="${lang}" href="${site + target}">`).join('');
}

// Only the eight official pages publish language variants and structured data.
function html({
  path = '/', robotsTag, robotsName = 'robots', bodyRobots, canonical = site + path, discovery = pages.includes(path),
} = {}) {
  const lang = path.startsWith('/fr/') ? 'fr' : 'en';
  const title = path === '/contact/' ? 'Contact us | TankWars' : 'Bestter’s TankWars';
  return `<!DOCTYPE html><html lang="${lang}"><head><title>${title}</title><link rel="canonical" href="${canonical}">` +
    (discovery ? alternateLinks(path) + jsonLd(structuredData(path)) : '') +
    (robotsTag ? `<meta content="${robotsTag}" name="${robotsName}">` : '') + '</head><body>TankWars' +
    (bodyRobots ? `<meta name="robots" content="${bodyRobots}">` : '') + '</body></html>';
}

function health(overrides = {}) {
  return reply(JSON.stringify({
    ok: true, service: 'tankwars-api', protocolVersion, minimumClientProtocolVersion, ...overrides,
  }), 'application/json', { headers: { 'X-Robots-Tag': exclusions } });
}

function fixture(url) {
  if (url === site + '/robots.txt') return siteDocument(robots);
  if (url === site + '/sitemap.xml') return siteDocument(sitemap, 'application/xml');
  if (url === site + '/llms.txt') return siteDocument(llms);
  if (url === site + '/contact') return redirect('/contact/', 308);
  if (url === site + '/contact/') {
    return siteDocument(html({ path: '/contact/', robotsTag: exclusions }), 'text/html', {
      ...pagesHeaders, 'X-Robots-Tag': exclusions,
    });
  }
  if (url === notFound) return reply(html({ robotsTag: 'noindex, follow' }), 'text/html', { status: 404, headers: pagesHeaders });
  if (url === worker + '/robots.txt') {
    return reply(workerRobots, 'text/plain', { headers: { 'X-Robots-Tag': exclusions } });
  }
  if (url === worker + '/api/health') return health();
  if (url === pagesDev || url === 'http://tankwars-game.com/robots.txt') return redirect(site + '/robots.txt');
  if (url === 'https://bestter.github.io/robots.txt') return reply('404', 'text/html', { status: 404 });
  if (url.startsWith(mirror + '/')) {
    const path = url.slice(mirror.length);
    return reply(html({ path, canonical: path === '/contact/' ? site + '/' : site + path, robotsTag: 'noindex, follow', discovery: false }), 'text/html');
  }
  return reply(html({ path: url.slice(site.length) }), 'text/html', { headers: { 'Content-Signal': signal } });
}

async function observe(overrides = {}, options = {}) {
  const lines = [];
  const calls = [];
  const fetcher = async (url, request) => {
    calls.push({ url, method: request.method, redirect: request.redirect, accept: request.headers.Accept });
    if (!allowedUrls.has(url)) throw new Error('Tentative de sortie des URL simulées');
    return overrides[url] ? overrides[url](request) : fixture(url);
  };
  const code = await runPublicChecks({ worker, fetcher, log: (line) => lines.push(line), ...options });
  // Simulated runs may only use microtasks. End the current task so V8 can free the jsdom
  // windows that weak references keep alive until then.
  await nextTask();
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'manual');
    assert.ok(allowedUrls.has(call.url), `URL imprévue ${call.url}`);
    assert.notEqual(new URL(call.url).hostname, 'www.tankwars-game.com');
  }
  return { code, calls, report: lines.join('\n') };
}

test('checks all published URLs over GET, accepts the HTML fallback and treats the mirror REP 404 as expected', async () => {
  const { code, calls, report } = await observe();
  assert.equal(code, 0, report);
  assert.deepEqual(new Set(calls.map(({ url }) => url)), allowedUrls);
  assert.equal(calls.filter(({ url, accept }) => url === site + '/' && accept === 'text/markdown').length, 1);
  assert.match(report, /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
  assert.match(report, /404 à la racine REP du miroir \| observé 404/);
  assert.match(report, /0 erreur\(s\), 0 avertissement\(s\)/);
});

test('keeps XML parsing local to each concurrent run and never reparses HTML with DOMParser', async (t) => {
  const { JSDOM } = await import('jsdom');
  const windows = t.mock.getter(JSDOM.prototype, 'window');
  let firstParser;
  let firstClose;
  let second;
  // Hold every response until another run has created and used its own parser.
  const fetcher = async (url) => {
    if (!second) {
      const window = windows.mock.calls[0].result;
      firstClose = t.mock.method(window, 'close');
      const { DOMParser } = window;
      firstParser = t.mock.method(DOMParser.prototype, 'parseFromString');
      second = observe();
    }
    await second;
    return fixture(url);
  };
  const first = await observe({}, { fetcher });
  assert.equal(first.code, 0, first.report);
  const other = await second;
  assert.equal(other.code, 0, other.report);
  const types = firstParser.mock.calls.map((call) => call.arguments[1]);
  assert.deepEqual(types, ['application/xml']);
  assert.equal(firstClose.mock.callCount(), 1);
});

test('closes the parser window even when reporting throws', async (t) => {
  const { JSDOM } = await import('jsdom');
  const windows = t.mock.getter(JSDOM.prototype, 'window');
  let close;
  const log = () => {
    close ??= t.mock.method(windows.mock.calls[0].result, 'close');
    throw new Error('report interrupted');
  };
  await assert.rejects(runPublicChecks({ worker, fetcher: fixture, log }), /report interrupted/);
  assert.equal(close.mock.callCount(), 1);
});

test('accepts harmless comments and Content-Signal field order in robots.txt', async () => {
  const changed = robots.replace('User-agent: Bingbot', '# harmless\n\nUser-agent: Bingbot # comment')
    .replaceAll(signal, 'ai-train=no, search=yes, ai-input=yes');
  const { code, report } = await observe({
    [site + '/robots.txt']: () => reply(changed, 'text/plain; charset="UTF-8"'),
    [worker + '/robots.txt']: () => reply('\uFEFF' + workerRobots, 'text/plain', { headers: { 'X-Robots-Tag': exclusions } }),
  });
  assert.equal(code, 0, report);
});

test('accepts redundant Worker refusals when every agent still denies the root', async () => {
  const { code, report } = await observe({
    [worker + '/robots.txt']: () => reply(workerRobots + 'Disallow: /api/\n', 'text/plain', {
      headers: { 'X-Robots-Tag': exclusions },
    }),
  });
  assert.equal(code, 0, report);
});

test('a failed cancellation preserves the HTTP verdict and does not trigger a retry', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const broken = (status, type) => reply(new ReadableStream({
    cancel() { throw new Error('annulation simulée'); },
  }), type, { status });
  const overrides = {
    [site + '/llms.txt']: () => broken(404, 'text/plain'),
    [site + '/robots.txt']: () => broken(200, 'text/html'),
    ['https://bestter.github.io/robots.txt']: () => broken(404, 'text/html'),
  };
  const { code, calls, report } = await observe(overrides);
  assert.equal(code, 1, report);
  assert.match(report, /404 text\/plain · statut divergent/);
  assert.match(report, /200 text\/html · type de contenu divergent/);
  assert.match(report, /2 erreur\(s\), 0 avertissement\(s\)/);
  for (const url of Object.keys(overrides)) assert.equal(calls.filter((call) => call.url === url).length, 1);
  assert.equal(warnings.mock.callCount(), 3);
});

test('cancels unused bodies without reading them or obscuring status and MIME errors', async () => {
  const overrides = {};
  const cancelled = [];
  const reads = [];
  for (const [url, status, type] of [
    ['https://bestter.github.io/robots.txt', 404, 'text/html'],
    [site + '/llms.txt', 404, 'text/plain'],
    [site + '/robots.txt', 200, 'text/html'],
  ]) {
    overrides[url] = () => reply(new ReadableStream({
      pull(controller) {
        reads.push(url);
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      },
      cancel() { cancelled.push(url); },
    }, { highWaterMark: 0 }), type, { status });
  }
  const { code, report } = await observe(overrides);
  assert.equal(code, 1, report);
  assert.deepEqual(reads, []);
  assert.deepEqual(cancelled.sort(), Object.keys(overrides).sort());
  assert.match(report, /404 text\/plain · statut divergent/);
  assert.match(report, /200 text\/html · type de contenu divergent/);
  assert.match(report, /2 erreur\(s\), 0 avertissement\(s\)/);
});

test('reports both missing training refusals on the old published policy', async () => {
  const old = robots.replace(/^User-agent: (?:MistralAI-Training|Amazonbot)\r?\n/gm, '');
  const { code, report } = await observe({ [site + '/robots.txt']: () => reply(old) });
  assert.equal(code, 1);
  assert.match(report, /MistralAI-Training.*Amazonbot/);
  assert.match(report, /0 avertissement\(s\)/);
});

// RFC 9309 parsers ignore these lines while Google reads the space as a colon.
// A malformed line must never confirm a restriction nor hide an exception.
const officialRobots = site + '/robots.txt';
const workerRobotsUrl = worker + '/robots.txt';

async function expectRobotsFailure(url, body, diagnostics, exact = false) {
  const response = url === officialRobots
    ? () => siteDocument(body)
    : () => reply(body, 'text/plain', { headers: { 'X-Robots-Tag': exclusions } });
  const { code, report } = await observe({ [url]: response });
  assert.equal(code, 1, report);
  const entry = reportLine(report, 'ERREUR', url);
  // The probe ends the line with its failures, joined by " / ". Match whole items.
  const failures = new Set(entry.split(' · ').at(-1).split(' / '));
  for (const diagnostic of diagnostics) assert.ok(failures.has(diagnostic), entry);
  if (exact) assert.ok(entry.endsWith(' · ' + diagnostics.join(' / ')), entry);
  assert.ok(report.endsWith('contrôles, 1 erreur(s), 0 avertissement(s)'), report);
}

const malformed = (text, line) => `ligne ${lineNumber(text, line)} mal formée (deux-points absent) : ${JSON.stringify(line)}`;

for (const [valid, consequence] of [
  ['User-agent: Amazonbot', 'agent absent Amazonbot (accès par le joker)'],
  ['User-agent: MistralAI-Training', 'agent absent MistralAI-Training (accès par le joker)'],
  ['Disallow: /', 'règles divergentes pour Amazonbot (attendu Disallow: /)'],
]) {
  const invalid = valid.replace(': ', ' ');
  test(`does not confirm the official refusal from "${invalid}" without a colon`, async () => {
    const changed = robots.replace(valid, invalid);
    assert.notEqual(changed, robots);
    await expectRobotsFailure(officialRobots, changed, [malformed(changed, invalid), consequence]);
  });
}

for (const [name, body, consequence] of [
  ['Disallow /', 'User-agent: *\nDisallow /\n', 'refus intégral manquant ou contredit pour *'],
  ['User-agent *', 'User-agent *\nDisallow: /\n', 'refus intégral manquant ou contredit pour *'],
]) {
  test(`does not confirm the Worker refusal from "${name}" without a colon`, async () => {
    await expectRobotsFailure(workerRobotsUrl, body, [malformed(body, name), consequence], true);
  });
}

test('reports a permissive exception without a colon on both robots files', async () => {
  const official = robots + '\nAllow /secret\n';
  await expectRobotsFailure(officialRobots, official, [malformed(official, 'Allow /secret')], true);
  const workerException = workerRobots + 'Allow /secret\n';
  await expectRobotsFailure(workerRobotsUrl, workerException, [malformed(workerException, 'Allow /secret')], true);
});

test('reports a malformed duplicate even when the valid refusal is present', async () => {
  const changed = robots.replace('User-agent: Amazonbot', '$&\nUser-agent Amazonbot');
  await expectRobotsFailure(officialRobots, changed, [malformed(changed, 'User-agent Amazonbot')], true);
});

for (const whitespace of ['\v', '\f']) {
  test(`reports an Allow field containing ${JSON.stringify(whitespace)} on the Worker`, async () => {
    const line = `Allow${whitespace}: /api`;
    const body = workerRobots + line + '\n';
    const diagnostic = `ligne ${lineNumber(body, line)} mal formée (nom de champ invalide) : ${JSON.stringify(line)}`;
    await expectRobotsFailure(workerRobotsUrl, body, [diagnostic], true);
  });
}

test('accepts REP field case, SP and HTAB around colons, CRLF, comments and other valid records', async () => {
  const official = robots
    .replace('User-agent: Amazonbot', 'USER-AGENT :\tamazonbot # Amazon')
    .replace('User-agent: MistralAI-Training', '\tuser-agent\t:mistralai-training')
    .replace('Disallow: /', '# User-agent Amazonbot\n# Disallow /\n  disallow:/  \nCrawl-delay: 10')
    .replace('Sitemap: ', 'SITEMAP:\t')
    .replace(/\r?\n/g, '\r\n');
  const { code, report } = await observe({
    [officialRobots]: () => siteDocument(official),
    [workerRobotsUrl]: () => reply('user-agent:*\r\n\tDISALLOW : / # API\r\n', 'text/plain', {
      headers: { 'X-Robots-Tag': exclusions },
    }),
  });
  assert.equal(code, 0, report);
  assert.ok(reportLine(report, 'OK', officialRobots), report);
});

test('accepts exactly 500 KiB for both robots files and keeps the 1 MiB budget for other documents', async () => {
  const pad = (text, limit) => {
    const start = text + '\n# é';
    return start + 'x'.repeat(limit - Buffer.byteLength(start));
  };
  const siteResponse = reply(pad(robots, 500 * 1024));
  const workerResponse = reply(pad(workerRobots, 500 * 1024), 'text/plain', { headers: { 'X-Robots-Tag': exclusions } });
  const { code, report } = await observe({
    [site + '/robots.txt']: () => siteResponse,
    [worker + '/robots.txt']: () => workerResponse,
    [site + '/llms.txt']: () => reply(pad(llms, 1024 * 1024)),
  });
  assert.equal(code, 0, report);
  assert.equal(siteResponse.body.locked, false);
  assert.equal(workerResponse.body.locked, false);
});

test('counts streamed bytes, cancels and unlocks oversized responses without retrying even if cancellation fails', async () => {
  const responses = new Map();
  let cancellations = 0;
  for (const [url, limit] of [
    [site + '/robots.txt', 500 * 1024],
    [worker + '/robots.txt', 500 * 1024],
    [site + '/llms.txt', 1024 * 1024],
  ]) {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit - 1));
        controller.enqueue(new TextEncoder().encode('é'));
      },
      cancel() {
        cancellations++;
        if (url === worker + '/robots.txt') throw new Error('annulation simulée');
      },
    });
    responses.set(url, reply(body));
  }
  const { code, calls, report } = await observe(Object.fromEntries(
    [...responses].map(([url, response]) => [url, () => response]),
  ));
  assert.equal(code, 1, report);
  assert.equal(cancellations, 3);
  assert.equal(report.match(/plus de 500 Kio/g)?.length, 2, report);
  assert.match(report, /plus de 500 Kio\. Échec de l’annulation du flux\./);
  assert.match(report, /plus de 1 Mio/);
  for (const [url, response] of responses) {
    assert.equal(calls.filter((call) => call.url === url).length, 1, url);
    assert.equal(response.body.locked, false, url);
  }
});

test('releases a failed reader and retries a transient stream error', async () => {
  const url = site + '/robots.txt';
  const stream = new ReadableStream({ start(controller) { controller.error(new Error('connexion perdue')); } });
  let attempts = 0;
  const { code, report } = await observe({ [url]: () => ++attempts === 1 ? reply(stream) : fixture(url) });
  assert.equal(code, 0, report);
  assert.equal(attempts, 2);
  assert.equal(stream.locked, false);
});

// Sends each X-Robots-Tag value as its own HTTP field line, so the real Fetch
// client of the running Node.js version merges them as it would in production.
async function separateRobotsFields(t, fields, type, body, headers = [], status = 200) {
  const server = createServer((_request, response) => {
    response.writeHead(status, ['Content-Type', type, ...headers, ...fields.flatMap((field) => ['X-Robots-Tag', field])]);
    response.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  return (request) => fetch(url, request);
}

const now = Date.parse('2020-09-22T00:00:00Z');
const past = 'unavailable_after: 2020-09-21';
const future = 'unavailable_after: 2020-09-23';
// Common abbreviations outside RFC 822 that Date.parse reads, with a matching day in September 2020.
const commonWeekdays = [['Tues', 15], ['Weds', 16], ['Thur', 17], ['Thurs', 17]];
const uncertain = /indexabilité invérifiable.*unavailable_after.*X-Robots-Tag/;
const uncertainExclusion = /· indexabilité invérifiable \(noindex ou none présent dans X-Robots-Tag avec une portée incertaine\)$/;
const uncertainHtmlExclusion = /· indexabilité invérifiable \(noindex ou none présent dans le HTML avec une portée incertaine\)$/;
const httpExclusion = /· noindex ou none présent dans X-Robots-Tag$/;
const htmlExclusion = /· noindex ou none présent dans le HTML$/;
for (const [first, second, failure] of [
  ['Bingbot: nosnippet', past, uncertain],
  [past, 'Bingbot: nosnippet', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
]) {
  test(`rejects an expired global date in separate HTTP fields starting with ${first}`, async (t) => {
    const path = '/guide/';
    const guide = await separateRobotsFields(t, [first, second], 'text/html', html({ path }), ['Content-Signal', signal]);
    const { code, report } = await observe({ [site + path]: guide }, { now });
    assert.equal(code, 1, report);
    assert.match(report.split('\n').find((line) => line.startsWith(`ERREUR – ${site + path} `)), failure);
  });
}

// Fetch, Cloudflare Pages and HTTP intermediaries may join repeated fields with
// commas. A directive after a named robot may then continue its list or be global.
const contactUrl = site + '/contact/';
const contactUrls = [site + '/contact', contactUrl];
const scopeUnverifiable = (rules, follow = 'nofollow') => new RegExp(`X-Robots-Tag invérifiable : portée globale possible de ${rules} \\(après un robot nommé ou \\*:\\), en contradiction avec noindex, ${follow}$`);
for (const [name, fields, failure] of [
  ['exclusions alone', ['noindex, nofollow']],
  ['a later global all', ['noindex, nofollow', 'all'],
    /Conflit global \(all\) — X-Robots-Tag attendu noindex, nofollow; observé noindex, nofollow, all$/],
  ['a targeted index', [exclusions, 'Bingbot: index'], /X-Robots-Tag pour bingbot — index contredit noindex, nofollow$/],
  ['a targeted all', [exclusions, 'Googlebot: all'], /X-Robots-Tag pour googlebot — all contredit noindex, nofollow$/],
  ['a targeted follow', [exclusions, 'Bingbot: follow'], /X-Robots-Tag pour bingbot — follow contredit noindex, nofollow$/],
  ['a mixed-case prefix', [exclusions, 'BiNgBoT : InDeX'], /X-Robots-Tag pour bingbot — index contredit noindex, nofollow$/],
  ['a new prefix after a harmless continuation', [exclusions, 'Bingbot: nosnippet', 'noarchive', 'Googlebot: all'],
    /X-Robots-Tag pour googlebot — all contredit noindex, nofollow$/],
  ['an inline prefix after a harmless continuation', [exclusions, 'Bingbot: nosnippet', 'noarchive Googlebot: follow'],
    /X-Robots-Tag pour googlebot — follow contredit noindex, nofollow$/],
  ['a targeted rule after a date and parameter', [exclusions, `Bingbot: ${future} Googlebot: max-image-preview: none index`],
    /X-Robots-Tag pour googlebot — index contredit noindex, nofollow$/],
  ['a permission after a time and an isolated colon', [exclusions, 'unavailable_after: 2020-09-21 23:30:00 : all'],
    /X-Robots-Tag invérifiable : portée globale possible de all \(après un paramètre ou un préfixe invalide\)/],
  ['all after a named robot', ['noindex, nofollow', 'Bingbot: nosnippet', 'all'], scopeUnverifiable('all')],
  ['a missing parameter value in an ambiguous continuation', [exclusions, 'Bingbot: noarchive', 'max-snippet: all'], scopeUnverifiable('all')],
  ['index after a named robot', ['noindex, nofollow', 'Bingbot: nosnippet', 'index'], scopeUnverifiable('index')],
  ['follow after a named robot', ['noindex, nofollow', 'Bingbot: nosnippet', 'follow'], scopeUnverifiable('follow')],
  ['all after the unsupported wildcard prefix', ['noindex, nofollow', '*: all'], scopeUnverifiable('all')],
  ['several conflicts after a date with a comma', ['noindex, nofollow', 'Bingbot: unavailable_after: Tue, 25 Jun 2025 15:00:00 PST', 'index, follow, index'], scopeUnverifiable('index, follow')],
  ['case and spacing variations', [' NoIndex ,NOFOLLOW', 'BINGBOT : NoSnippet', '  Follow '], scopeUnverifiable('follow')],
  ['a global all before the exclusions', ['all', 'Bingbot: nosnippet', 'noindex, nofollow'],
    /Conflit global \(all\) — X-Robots-Tag attendu noindex, nofollow; observé all \(portée globale invérifiable après un préfixe\)$/],
  ['exclusions only after a named robot', ['Bingbot: nosnippet', 'noindex, nofollow'], /X-Robots-Tag attendu noindex, nofollow; observé absent \(portée globale invérifiable après un préfixe\)$/],
  ['missing exclusions', ['nosnippet'], /X-Robots-Tag attendu noindex, nofollow; observé nosnippet$/],
  ['harmless noarchive after a named robot', ['noindex, nofollow', 'Bingbot: nosnippet', 'noarchive']],
  ['repeated exclusions after a named robot', ['noindex, nofollow', 'Bingbot: nosnippet', 'NOINDEX, nofollow']],
  ['none after a named robot', ['noindex, nofollow', 'Bingbot: nosnippet', 'none']],
  ['a redundant global none', ['noindex, nofollow', 'none']],
  ['a redundant targeted none', [exclusions, 'Yandex: none']],
  ['only targeted exclusions', ['Yandex: none', 'Googlebot: noindex nofollow'], /X-Robots-Tag attendu noindex, nofollow; observé absent$/],
  ['several named robots', ['noindex, nofollow', 'Googlebot: nosnippet', 'Bingbot: noarchive, notranslate']],
  ['parameters with colons after a named robot', ['noindex, nofollow', 'Bingbot: nosnippet', 'max-image-preview: none, max-snippet: 0, max-video-preview: -1']],
  ['a date with a comma before a harmless rule', ['noindex, nofollow', 'Bingbot: unavailable_after: Tue, 25 Jun 2025 15:00:00 PST', 'noarchive']],
]) {
  test(`judges Contact X-Robots-Tag fields with ${name}`, async (t) => {
    const contact = await separateRobotsFields(t, fields, 'text/html', html({ path: '/contact/', robotsTag: exclusions }));
    const { code, report } = await observe({ [contactUrl]: contact });
    assert.equal(code, failure ? 1 : 0, report);
    assert.match(report, failure ? /2 erreur\(s\), 0 avertissement\(s\)/ : /0 erreur\(s\), 0 avertissement\(s\)/);
    for (const url of contactUrls) {
      const line = reportLine(report, failure ? 'ERREUR' : 'OK', url);
      if (failure) assert.match(line, failure);
      else assert.ok(line, report);
    }
  });
}

const afterImagePreview = 'noarchive Googlebot: max-image-preview: none';
for (const [name, fields, failure] of [
  ['a permission after an empty prefix', [exclusions, 'Google-Extended:: all'],
    /X-Robots-Tag invérifiable : portée globale possible de all \(après un paramètre ou un préfixe invalide\), en contradiction avec noindex, nofollow$/],
  ['an exception for embedded content', [exclusions, 'Googlebot: indexifembedded'],
    /X-Robots-Tag pour googlebot — indexifembedded contredit noindex, nofollow$/],
  ['an ambiguous exception for embedded content', [exclusions, 'Bingbot: nosnippet', 'indexifembedded'],
    scopeUnverifiable('indexifembedded')],
  ['a numeric crawler after the required exclusions', [exclusions, '360Spider: nosnippet']],
  ['a numeric crawler after an inline date', [exclusions, 'Googlebot: unavailable_after: Monday, 21-Sep-20 12:00:00 GMT 360Spider:all'],
    /X-Robots-Tag pour 360spider — all contredit noindex, nofollow$/],
  ['a permission instead of a global preview value', [exclusions, 'max-image-preview: all'],
    /X-Robots-Tag invérifiable : portée globale possible de all \(après un paramètre ou un préfixe invalide\), en contradiction avec noindex, nofollow$/],
  ['an invalid preview before a harmless continuation', [exclusions, 'max-image-preview: all', 'Bingbot: nosnippet', 'noarchive'],
    /X-Robots-Tag invérifiable : portée globale possible de all \(après un paramètre ou un préfixe invalide\), en contradiction avec noindex, nofollow$/],
  ['two causes of uncertainty with repeated conflicts', [exclusions, 'max-snippet: all all', 'Bingbot: nosnippet', 'follow, all, follow'],
    /X-Robots-Tag invérifiable : portée globale possible de all \(après un paramètre ou un préfixe invalide\) et de follow, all \(après un robot nommé ou \*:\), en contradiction avec noindex, nofollow$/],
  ['an exclusion instead of a snippet value', ['max-snippet: noindex, nofollow'],
    /X-Robots-Tag attendu noindex, nofollow; observé nofollow$/],
  ['a missing preview value before a permission', [exclusions, 'Googlebot: max-image-preview: all'],
    /X-Robots-Tag pour googlebot — all contredit noindex, nofollow$/],
  ['a missing snippet value before a new prefix', [exclusions, 'Googlebot: max-snippet: Yandex: all'],
    /X-Robots-Tag pour yandex — all contredit noindex, nofollow$/],
  ['a prefix attached to a preview value', [exclusions, 'Googlebot:max-image-preview:none:Yandex:all'],
    /X-Robots-Tag pour yandex — all contredit noindex, nofollow$/],
  ['a numeric prefix instead of a video duration', [exclusions, 'Googlebot: max-video-preview: 360Spider: follow'],
    /X-Robots-Tag pour 360spider — follow contredit noindex, nofollow$/],
  ['spaced parameters before global exclusions', ['max-snippet : 0 max-video-preview : -1 max-image-preview : LARGE noindex nofollow']],
  ['explicitly positive snippet length before global exclusions', ['max-snippet: +8 noindex nofollow']],
  ['explicitly positive video duration before global exclusions', ['max-video-preview:+12 noindex nofollow']],
  ['a signed value that may be a crawler prefix', ['max-snippet: +8: noindex nofollow'],
    /X-Robots-Tag attendu noindex, nofollow; observé absent \(portée globale invérifiable après un préfixe\)$/],
  ['a dotted crawler after a date', [exclusions, `${future} archive.org_bot:all`],
    /X-Robots-Tag pour archive\.org_bot — all contredit noindex, nofollow$/],
  ['a dotted prefix attached to a preview value', [exclusions, 'Googlebot:max-image-preview:none:archive.org_bot:all'],
    /X-Robots-Tag pour archive\.org_bot — all contredit noindex, nofollow$/],
  ['a dotted crawler after a harmless continuation', [exclusions, 'Bingbot: nosnippet', 'noarchive archive.org_bot: follow'],
    /X-Robots-Tag pour archive\.org_bot — follow contredit noindex, nofollow$/],
  ['a dotted crawler after an RFC date and a numeric crawler',
    [exclusions, 'Googlebot: unavailable_after: Monday, 21-Sep-20 12:00:00 GMT 360Spider: nosnippet Mail.RU_Bot : index'],
    /X-Robots-Tag pour mail\.ru_bot — index contredit noindex, nofollow$/],
  ['exclusions only after a dotted crawler', ['archive.org_bot: nosnippet', exclusions],
    /X-Robots-Tag attendu noindex, nofollow; observé absent \(portée globale invérifiable après un préfixe\)$/],
  ['a permission of uncertain scope after a dotted crawler', [exclusions, 'archive.org_bot: nosnippet', 'all'], scopeUnverifiable('all')],
  ['a compatible dotted crawler', [exclusions, 'archive.org_bot: nosnippet']],
  ['a redundant none for a dotted crawler', [exclusions, 'Mail.RU_Bot: none']],
  ['global exclusions after a date with a comma before its time', ['unavailable_after: Sep 21, 2020, 12:00:00 GMT', exclusions]],
  ['global exclusions after a comment attached to the year', ['unavailable_after: Mon, 21 Sep 20(UTC) 23:30 GMT', exclusions]],
  ...commonWeekdays.map(([weekday, day]) => ['global exclusions around a date starting with ' + weekday,
    ['noindex', `unavailable_after: ${weekday}, ${day} Sep 2020 12:00 GMT`, 'nofollow']]),
  ['a punctuated crawler after a date', [exclusions, `${future} Y!J-BRW:all`],
    /X-Robots-Tag pour y!j-brw — all contredit noindex, nofollow$/],
  ['a numeric-only crawler after a date', [exclusions, `${future} 008: all`],
    /X-Robots-Tag pour 008 — all contredit noindex, nofollow$/],
  ['consecutive numeric prefixes after a date', [exclusions, `${future} 008:360Spider:all`],
    /X-Robots-Tag pour 360spider — all contredit noindex, nofollow$/],
  ['consecutive prefixes with a digit on both sides of the colon', [exclusions, `${future} bot1:360Spider : follow`],
    /X-Robots-Tag pour 360spider — follow contredit noindex, nofollow$/],
  ['exclusions only for a crawler after consecutive prefixes', [`${future} 008:360Spider: noindex nofollow`],
    /X-Robots-Tag attendu noindex, nofollow; observé absent$/],
  ['exclusions only after a punctuated crawler', ['Y!J-BRW: nosnippet', exclusions],
    /X-Robots-Tag attendu noindex, nofollow; observé absent \(portée globale invérifiable après un préfixe\)$/],
  ['exclusions only after a malformed crawler name', ['Googlebot/2.1: nosnippet', exclusions],
    /X-Robots-Tag attendu noindex, nofollow; observé absent \(portée globale invérifiable après un préfixe\)$/],
  ['a permission for a malformed crawler name', [exclusions, `${future} Googlebot/2.1: all`], scopeUnverifiable('all')],
  ['a harmless rule for a malformed crawler name', [exclusions, 'Googlebot/2.1: nosnippet']],
  ['a new crawler after an image preview parameter', [exclusions, 'Bingbot: nosnippet', `${afterImagePreview} Yandex: all`],
    /X-Robots-Tag pour yandex — all contredit noindex, nofollow$/],
  ['two rules for the new crawler', [exclusions, 'Bingbot: nosnippet', `${afterImagePreview} Yandex: index follow`],
    /X-Robots-Tag pour yandex — index contredit noindex, nofollow$/],
  ['a later conflict under the new prefix', [exclusions, 'Bingbot: nosnippet', 'noarchive Googlebot:max-snippet:0 Yandex:noindex follow'],
    /X-Robots-Tag pour yandex — follow contredit noindex, nofollow$/],
  ['a compatible rule after a parameter', [exclusions, 'Bingbot: nosnippet', `${afterImagePreview} Yandex: noindex`]],
  ['a permission after a snippet length that may be a prefix', [exclusions, 'Googlebot: max-snippet: 008: all'], scopeUnverifiable('all')],
  ['exclusions after a preview value that may be a prefix', ['max-image-preview: none: noindex nofollow'],
    /X-Robots-Tag attendu noindex, nofollow; observé absent \(portée globale invérifiable après un préfixe\)$/],
  ['exclusions after a date, comment and colon', [`${future}(note): noindex nofollow`],
    /X-Robots-Tag attendu noindex, nofollow; observé absent \(portée globale invérifiable après un préfixe\)$/],
  ['a contradiction of uncertain scope', ['noindex, nofollow', 'Bingbot: nosnippet', 'follow'], scopeUnverifiable('follow')],
  ['a harmless rule of uncertain scope', ['noindex, nofollow', 'Bingbot: nosnippet', 'noarchive']],
]) {
  test(`applies the same Contact and Worker exclusion verdict to ${name}`, async (t) => {
    const serve = (type, body) => separateRobotsFields(t, fields, type, body);
    const healthBody = JSON.stringify({ ok: true, service: 'tankwars-api', protocolVersion, minimumClientProtocolVersion });
    const { code, report } = await observe({
      [contactUrl]: await serve('text/html', html({ path: '/contact/', robotsTag: exclusions })),
      [worker + '/robots.txt']: await serve('text/plain', workerRobots),
      [worker + '/api/health']: await serve('application/json', healthBody),
    });
    assert.equal(code, failure ? 1 : 0, report);
    assert.match(report, failure ? /4 erreur\(s\), 0 avertissement\(s\)/ : /0 erreur\(s\), 0 avertissement\(s\)/);
    for (const url of [...contactUrls, worker + '/robots.txt', worker + '/api/health']) {
      const line = reportLine(report, failure ? 'ERREUR' : 'OK', url);
      if (failure) assert.match(line, failure);
      else assert.ok(line, report);
    }
  });
}

test('accepts a redundant none in the Contact HTML exclusions but not on the 404', async () => {
  const { code, report } = await observe({
    [contactUrl]: () => reply(html({ path: '/contact/', robotsTag: 'noindex, nofollow, none' }), 'text/html', {
      headers: { 'X-Robots-Tag': exclusions },
    }),
    [notFound]: () => reply(html({ robotsTag: 'noindex, follow, none' }), 'text/html', { status: 404 }),
  });
  assert.equal(code, 1, report);
  assert.match(report, /1 erreur\(s\), 0 avertissement\(s\)/);
  assert.match(reportLine(report, 'ERREUR', notFound), /Conflit global \(none\) — robots HTML attendu noindex, follow; observé noindex, follow, none$/);
});

for (const [name, meta, header, failure, checkedAt = now] of [
  ['image preview disabled', { robotsTag: 'max-image-preview: none' }],
  ['HTTP image preview disabled', {}, 'Bingbot: nosnippet, max-image-preview: none'],
  ['HTML image preview disabled with spaces', { robotsTag: 'max-image-preview : none' }],
  ['HTML image preview disabled with spaces before noindex', { robotsTag: 'max-image-preview : none, noindex' }, '', /noindex ou none présent dans le HTML/],
  ['scoped image preview disabled', {}, 'googlebot:max-image-preview: none'],
  ['noindex after scoped image preview', {}, 'googlebot:max-image-preview: none noindex', /noindex ou none présent dans X-Robots-Tag/],
  ['noindex after inline agent prefix following date', {}, 'unavailable_after: 2020-09-23 googlebot: noindex', /noindex ou none présent dans X-Robots-Tag/],
  ['HTTP noindex after consecutive prefixes following a date', {}, `${future} 008:360Spider:noindex`, /noindex ou none présent dans X-Robots-Tag/],
  ['HTML noindex after consecutive prefixes following a date', { robotsTag: `${future} bot1:360Spider:noindex` }, '', /noindex ou none présent dans le HTML/],
  ['GoogleOther HTML noindex', { robotsName: 'GoogleOther', robotsTag: 'noindex' }, '', /noindex ou none présent dans le HTML/],
  ['GoogleOther-Video HTML noindex', { robotsName: 'GoogleOther-Video', robotsTag: 'noindex' }, '', /noindex ou none présent dans le HTML/],
  ['archive.org_bot HTML noindex', { robotsName: 'archive.org_bot', robotsTag: 'noindex' }, '', /noindex ou none présent dans le HTML/],
  ...deniedAgents.flatMap((agent) => ['noindex', 'none'].flatMap((rule) => [
    [`${agent} HTML ${rule}`, { robotsName: agent, robotsTag: rule }, '', htmlExclusion],
    [`${agent} HTTP ${rule}`, {}, `${agent}: ${rule}`, httpExclusion],
  ])),
  ['Google-Extended noindex after an inline Googlebot rule', {}, 'Googlebot: nosnippet Google-Extended: noindex',
    /· noindex ou none présent dans X-Robots-Tag \/ extrait interdit pour Google \(nosnippet dans X-Robots-Tag\)$/],
  ['Googlebot HTML noindex', { robotsName: 'Googlebot', robotsTag: 'noindex' }, '', /noindex ou none présent dans le HTML/],
  ['Googlebot HTML none', { robotsName: 'Googlebot', robotsTag: 'none' }, '', /noindex ou none présent dans le HTML/],
  ['global HTML noindex alongside Google-Extended', { robotsName: 'Google-Extended', robotsTag: 'nosnippet', bodyRobots: 'noindex' }, '',
    /noindex ou none présent dans le HTML/],
  ['global HTTP none before Google-Extended', {}, 'none, Google-Extended: nosnippet', httpExclusion],
  ['Googlebot HTTP none after MistralAI-Training', {}, 'MistralAI-Training: nosnippet, Googlebot: none', httpExclusion],
  ['possibly global noindex after Google-Extended', {}, 'Google-Extended: nosnippet, noindex', uncertainExclusion],
  ['noindex for a malformed Google-Extended name', {}, 'Google-Extended/1.0: noindex', uncertainExclusion],
  ['numeric fragment after a named crawler', {}, 'Google-Extended: nosnippet, 123 noindex', uncertainExclusion],
  ['numeric fragment after HTML noindex', { robotsTag: 'noindex, 21 Sep 2020' }, '', htmlExclusion],
  ['numeric fragment after a rule following a date', {}, future + ' noindex, 2020', httpExclusion],
  ['numeric fragment after a complete date', {}, past + ', 2020', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['noindex instead of a weekday', {}, 'unavailable_after: noindex, 21 Sep 2020', httpExclusion],
  ['noindex with a comment instead of a weekday', {}, 'unavailable_after: noindex (note), 21 Sep 2020', httpExclusion],
  ['noindex after a weekday and a comment', {}, 'unavailable_after: Mon (note), noindex', httpExclusion],
  ['noindex with a comment instead of a weekday before an ISO date', {}, 'unavailable_after: noindex, (note) 2020-09-21', httpExclusion],
  ['noindex after a weekday, a comment and an ISO date', {}, 'unavailable_after: Mon, (note) 2020-09-23, noindex', httpExclusion],
  ['a new HTTP field after a rule instead of a month', {}, 'Bingbot: unavailable_after: nosnippet 1, 2020 noindex', uncertainExclusion],
  ['expired date before an offset without a clock', {}, past + ' +04:30', /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired ISO Z date before a second offset', {}, past + 'T02:30:00Z +04:00 noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired ISO offset date before a second offset', {}, past + 'T02:30:00+04:00 +05:00 noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired GMT offset date before a second offset', {}, past + ' GMT+04:00 +05:00 noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired fractional GMT offset date before a second offset', {}, past + ' 02:30:00.125GMT+04:00 +05:00 noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired clock Z date before a second offset', {}, past + ' 02:30:00 Z +04:00 noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['noindex after a one-digit ISO hour', {}, future + 'T1:02:03 noindex', httpExclusion],
  ['month-first date with a weekday and a time', {}, 'Googlebot:unavailable_after: Mon, Sep 21, 2020, 12:00 GMT',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired RFC 822 date with a comment attached to the year', {}, 'Googlebot: unavailable_after: Mon, 21 Sep 20(UTC) 23:30 GMT',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired month-first date with a comment attached to the year', {}, 'Googlebot: unavailable_after: Sep 21, 2020(UTC) 23:30 GMT',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired ISO date with a comment before a colon', {}, past + '(note): noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired ISO date with multiple comments before a colon', {}, past + ' (a, (noindex) X: all) (b) : noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['expired ISO date with a comment and line break before a colon in HTML', { robotsTag: past + '(note)&#10;: noarchive' }, '',
    /unavailable_after échu pour Googlebot dans le HTML$/],
  ['expired commented RFC date with a trailing comment before a colon', {}, 'unavailable_after: Mon, 21 Sep (note) 2020(note): noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  ['uncertain noindex after a future date, comment and colon', {}, future + '(note): noindex', uncertainExclusion],
  ['harmless comment with comma before a colon on a future date', {}, future + '(a, (noindex) X: all): noarchive'],
  ['noindex after an empty prefix', {}, 'Google-Extended:: noindex', uncertainExclusion],
  ['none after an empty prefix with spaces', {}, 'Google-Extended: : none', uncertainExclusion],
  ['noindex after a time and an empty prefix', {}, 'Google-Extended: unavailable_after: 2020-09-23 12:30:00 : noindex',
    uncertainExclusion],
  ['expired date after an empty prefix', {}, 'Google-Extended:: ' + past, uncertain],
  ['denied crawler after an empty prefix', {}, 'Google-Extended:: GPTBot: noindex', httpExclusion],
  ['allowed crawler after an empty prefix', {}, 'Google-Extended:: Googlebot: noindex',
    /· noindex ou none présent dans X-Robots-Tag$/],
  ['noindex after a snippet length that may be a prefix', {}, 'Google-Extended: max-snippet: 008: noindex', uncertainExclusion],
  ['noindex after a snippet length and a spaced colon', {}, 'Google-Extended: max-snippet: 008 : noindex', uncertainExclusion],
  ['none after a video duration that may be a prefix', {}, 'Google-Extended:max-video-preview:-1:none', uncertainExclusion],
  ['noindex after an image preview value that may be a prefix', {}, 'Google-Extended: max-image-preview: none: noindex', uncertainExclusion],
  ['expired Googlebot date after a snippet length that may be a prefix', {}, `Googlebot: max-snippet: 8: ${past}`, uncertain],
  ['expired Googlebot date after an explicitly positive snippet length and colon', {}, `Googlebot: max-snippet: +8: ${past}`, uncertain],
  ['noindex after an explicitly positive video duration and spaced colon', {}, 'max-video-preview: +8 : noindex', uncertainExclusion],
  ['noindex after an explicitly positive HTML snippet length', { robotsTag: 'max-snippet: +8 noindex' }, '', htmlExclusion],
  ['noindex after a sign without digits', {}, 'max-snippet: + noindex', uncertainExclusion],
  ['global noindex before a snippet length that may be a prefix', {}, 'noindex max-snippet: 8: nosnippet',
    /· noindex ou none présent dans X-Robots-Tag \/ extrait invérifiable pour Google \(nosnippet présent dans X-Robots-Tag avec une portée incertaine\)$/],
  ['noindex for a denied crawler after a snippet length that may be a prefix', {},
    'Google-Extended: max-snippet: 008: Bytespider: noindex', httpExclusion],
  ['noindex for a numeric crawler after a snippet length', {}, 'Google-Extended: max-snippet: 8 008: noindex',
    /· noindex ou none présent dans X-Robots-Tag$/],
  ['Google-Extended noindex after a snippet length', {}, 'Google-Extended: max-snippet: 8 noindex', httpExclusion],
  ['global noindex after a snippet length', {}, 'max-snippet: 8 noindex', /· noindex ou none présent dans X-Robots-Tag$/],
  ['noindex instead of a snippet length', { robotsTag: 'max-snippet: noindex' }, '', uncertainHtmlExclusion],
  ['noindex instead of a video duration', {}, 'max-video-preview:noindex', uncertainExclusion],
  ['indexifembedded without noindex', { robotsTag: 'indexifembedded' }, 'Googlebot: indexifembedded'],
  ['expired RFC date before a numeric crawler', {}, 'unavailable_after: Mon, 21 Sep 2020 12:00:00 GMT, 360Spider: nosnippet',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired month-first date', {}, 'unavailable_after: Sep 21, 2020', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired HTML month-first date with a comment and a comma touching its year',
    { robotsName: 'Googlebot', robotsTag: 'unavailable_after: Mon, Sep 21 (note),2020 23:30 GMT' }, '',
    /unavailable_after échu pour Googlebot dans le HTML$/],
  ['invalid month-first date with a line break', { robotsTag: 'unavailable_after: Sep\n21, 2020' }],
  ['invalid month-first date with a line break after the comma', { robotsTag: 'unavailable_after: Sep 21,\n2020' }],
  ['invalid line break between a month-first date and its time', { robotsTag: 'unavailable_after: Sep 21, 2020\n12:00:00 GMT' }],
  ['expired month-first date before a line break', { robotsTag: 'unavailable_after: Sep 21, 2020\n' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired month-first date before an encoded line break and a rule', { robotsTag: 'unavailable_after: Sep 21, 2020&#10;, nosnippet' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired month-first date before several blanks and a numeric crawler',
    { robotsTag: 'unavailable_after: Sep 21, 2020&#13;&#10;&#9;&nbsp;, 360Spider: nosnippet' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired month-first date separated from a rule by a line break', { robotsTag: 'unavailable_after: Sep 21, 2020\nnosnippet' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired RFC 850 date before a line break', { robotsTag: 'unavailable_after: Monday, 21-Sep-20\n' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired RFC 822 date before a line break', { robotsTag: 'unavailable_after: Mon, 21 Sep 2020\n' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired RFC 822 date with a one-digit day before a line break', { robotsTag: 'unavailable_after: Mon, 7 Sep 2020\n' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired ISO date with weekday before an encoded line break', { robotsTag: 'unavailable_after: Mon, 2020-09-21&#10;' }, '',
    /unavailable_after échu pour Googlebot dans le HTML$/],
  ['expired ISO date with weekday before a line break and a rule', { robotsTag: 'unavailable_after: Mon, 2020-09-21&#10;, nosnippet' }, '',
    /· unavailable_after échu pour Googlebot dans le HTML \/ extrait interdit pour Google \(nosnippet dans le HTML\)$/],
  ['expired Googlebot date before a line break', { robotsName: 'Googlebot', robotsTag: 'unavailable_after: Sep 21, 2020\n' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired Bingbot date before a line break', { robotsName: 'Bingbot', robotsTag: 'unavailable_after: Sep 21, 2020\n' }],
  ['future month-first date before a line break', { robotsTag: 'unavailable_after: Sep 23, 2020\n' }],
  ['impossible month-first date before a line break', { robotsTag: 'unavailable_after: Sep 31, 2020\n' }],
  ['expired date only for a dotted crawler', {}, `archive.org_bot: ${past}`],
  ['ambiguous expired date after a dotted crawler', {}, `archive.org_bot: nosnippet, ${past}`, uncertain],
  ['expired Googlebot date before a dotted crawler', {}, `Googlebot: ${past} archive.org_bot: nosnippet`,
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired RFC 850 date before a spaced dotted prefix', {}, 'unavailable_after: Monday, 21-Sep-20 12:00:00 GMT Mail.RU_Bot : nosnippet',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired ISO date with milliseconds before a dotted crawler', {}, 'unavailable_after: 2020-09-21T23:00:00.000Z Mail.RU_Bot: nosnippet',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['future ISO date with milliseconds and a spaced offset', {}, 'unavailable_after: 2020-09-21 23:30:00.000 -04:00'],
  ['expired date for a new dotted crawler scope', {}, `Googlebot: ${future} archive.org_bot: ${past}`],
  ['future month-first date with a comma before the time', {}, 'unavailable_after: Sep 22, 2020, 12:00:00 GMT'],
  ['future RFC 822 date with a comma before the time', {}, 'unavailable_after: Tue, 22 Sep 2020, 12:00:00 GMT'],
  ['future RFC 850 date with a comma before the time', { robotsTag: 'unavailable_after: Tuesday, 22-Sep-20, 3:00:00 PM' }],
  ['future ISO date with a comma before the time', {}, 'unavailable_after: 2020-09-22, 12:00:00'],
  ['future HTML deadline with a comment after the time comma', { robotsTag: past + ', (note) 23:30 GMT' }, '', undefined,
    Date.parse('2020-09-21T12:00:00Z')],
  ['expired deadline with a comment after the time comma', {}, 'unavailable_after: Mon, Sep 21, 2020, (note) 01:30 GMT+04:00',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/, Date.parse('2020-09-20T21:30:00Z')],
  ['line break after a comment before the clock', { robotsTag: past + ', (note)&#10;23:30 GMT' }, '',
    /unavailable_after échu pour Googlebot dans le HTML$/, Date.parse('2020-09-21T12:00:00Z')],
  ['a new HTTP field after a date and a comment without a clock', {}, 'Bingbot: ' + future + ', (note) noindex', uncertainExclusion],
  ['future date with a Canadian English time', {}, 'unavailable_after: 2020-09-22, 3:00:00 p.m.'],
  ['expired month-first date with a comma before the time and a numeric crawler', {},
    'unavailable_after: Sep 21, 2020, 12:00:00 GMT, 360Spider: nosnippet', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['future date with a space before the time comma', {}, 'unavailable_after: Sep 21, 2020 , 23:30:00 GMT-04:00'],
  ['future date with a tab before the time comma', {}, 'unavailable_after: Sep 21, 2020\t, 23:30:00 GMT-04:00'],
  ['expired date with a space before the time comma', {}, 'unavailable_after: Sep 22, 2020 , 01:00:00 GMT+04:00',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/, Date.parse('2020-09-21T22:00:00Z')],
  ['expired date with a tab before the time comma', {}, 'unavailable_after: Sep 22, 2020\t, 01:00:00 GMT+04:00',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/, Date.parse('2020-09-21T22:00:00Z')],
  ['expired ISO date with a comma before the time', {}, 'unavailable_after: 2020-09-21, 23:00:00',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired date with a Canadian English time', {}, 'unavailable_after: 2020-09-21, 3:00:00 p.m.',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired date with a two-digit Canadian English time', {}, 'unavailable_after: 2020-09-21, 10:00:00 p.m.',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['future date with a two-digit Canadian English time', {}, 'unavailable_after: 2020-09-21, 10:00:00 p.m.', undefined,
    Date.parse('2020-09-21T21:59:59Z')],
  ['expired date at midnight in Canadian English', {}, 'unavailable_after: 2020-09-21, 12:00:00 a.m.',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/, Date.parse('2020-09-21T00:00:00Z')],
  ['Googlebot HTML deadline with AM+04:30',
    { robotsName: 'Googlebot', robotsTag: 'unavailable_after: Mon, 21 Sep 2020 02:30 AM+04:30' }, '',
    /unavailable_after échu pour Googlebot dans le HTML$/, Date.parse('2020-09-20T22:00:00Z')],
  ['expired HTML date with a two-digit 12-hour time', { robotsTag: 'unavailable_after: 2020-09-21 10:00:00 pm' }, '',
    /unavailable_after échu pour Googlebot dans le HTML/],
  ['expired date with a two-digit 12-hour time without seconds', {}, 'unavailable_after: 2020-09-21 10:00 pm',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['future instant with a GMT offset', {}, 'unavailable_after: 2020-09-21 23:30:00 GMT-04:00'],
  ['future instant with a one-digit GMT offset', {}, 'unavailable_after: 2020-09-21 23:30:00 GMT-4:00'],
  ['future instant with a negative whole-hour offset', {}, 'unavailable_after: 2020-09-21 23:30:00 GMT-4'],
  ['deadline at the exact instant with GMT-4', {}, 'unavailable_after: 2020-09-21 23:30:00 GMT-4',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/, Date.parse('2020-09-22T03:30:00Z')],
  ['one second before a deadline with GMT+4', {}, 'unavailable_after: 2020-09-22 02:00:00 GMT+4', undefined,
    Date.parse('2020-09-21T21:59:59Z')],
  ...['GMT+4', 'GMT+04', 'UT+4', 'UTC+04', '+04'].map((zone) => [
    'expired instant with whole-hour offset ' + zone, {}, 'unavailable_after: 2020-09-22 02:00:00 ' + zone,
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/,
  ]),
  ['RFC 850 date without a zone at midnight GMT', {}, 'unavailable_after: Monday, 21-Sep-20',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/, Date.parse('2020-09-21T00:00:00Z')],
  ...[
    ['2020-09-21 23:30:00-04', '2020-09-22T03:30:00Z'],
    ['2020-09-22 02:30:00+04', '2020-09-21T22:30:00Z'],
    ['2020-09-22T02:30+4', '2020-09-21T22:30:00Z'],
    ['2020-09-22T02:00:00+4:00', '2020-09-21T22:00:00Z'],
    ['2020-09-21T23:30:00-4:00', '2020-09-22T03:30:00Z'],
    ['2020-09-22T02:00:00+4:30', '2020-09-21T21:30:00Z'],
    ['2020-09-21T23:30:00.125-04', '2020-09-22T03:30:00.125Z'],
    ['Monday, 21-Sep-2020 23:30:00-04', '2020-09-22T03:30:00Z'],
  ].flatMap(([value, instant]) => [
    ['just before attached offset deadline ' + value, {}, 'unavailable_after: ' + value, undefined, Date.parse(instant) - 1],
    ['at attached offset deadline ' + value, {}, 'unavailable_after: ' + value,
      /unavailable_after échu pour Googlebot dans X-Robots-Tag/, Date.parse(instant)],
  ]),
  ['future time before an isolated colon', {}, 'unavailable_after: 2020-09-21 23:30:00 : noarchive', undefined,
    Date.parse('2020-09-21T20:00:00Z')],
  ['expired time before an isolated colon', {}, 'unavailable_after: 2020-09-21 23:30:00 : noarchive',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired date before nopagereadaloud', {}, past + ' nopagereadaloud',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['invalid word starting with p.m.', { robotsTag: 'unavailable_after: 2020-09-21 10:00:00 p.m.extra' }],
  ['expired instant with a positive GMT offset', {}, 'unavailable_after: 2020-09-22 02:00:00 GMT+04:00',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired instant with a spaced positive offset', {}, 'unavailable_after: 2020-09-22 02:00:00 +04:00',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired date before a parameter with a numeric value', {}, `${past} max-snippet:0`,
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired date only for a punctuated crawler', {}, `Y!J-BRW: ${past}`],
  ['ambiguous expired date after a punctuated crawler', {}, `Y!J-BRW: nosnippet, ${past}`, uncertain],
  ['expired Googlebot date before a punctuated crawler', {}, `Googlebot: ${past} Y!J-BRW: nosnippet`,
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired date for a malformed crawler name', {}, `Googlebot/2.1: ${past}`, uncertain],
  ['impossible month-first date', {}, 'unavailable_after: Sep 31, 2020'],
  ['expired ISO datetime without timezone (UTC)', {}, 'unavailable_after: 2020-09-21 15:00:00', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired ISO datetime with horizontal spacing', {}, 'unavailable_after: 2020-09-21 \t 15:00:00', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['invalid ISO datetime with a line break', { robotsTag: 'unavailable_after: 2020-09-21\n15:00:00Z' }],
  ['invalid line break before an ISO offset', { robotsTag: past + 'T02:30:00&#10;+04:00' }],
  ['expired ISO datetime with a comment before its offset', { robotsTag: past + 'T02:30:00(note)+430' }, '',
    /unavailable_after échu pour Googlebot dans le HTML$/, Date.parse('2020-09-20T22:00:00Z')],
  ['out-of-range compact offset minutes', {}, past + ' 02:30 +0460'],
  ['out-of-range compact offset hours', {}, past + ' 02:30 GMT+2400'],
  ['future ISO datetime without timezone (UTC)', {}, 'unavailable_after: 2020-09-22 00:00:01'],
  ['HTTP standalone none', {}, 'max-image-preview: none, none', /noindex ou none présent dans X-Robots-Tag/],
  ['HTTP standalone noindex', {}, 'max-image-preview: none, noindex', /noindex ou none présent dans X-Robots-Tag/],
  ['standalone none', { robotsTag: 'max-image-preview: none, none' }, '', /noindex ou none présent dans le HTML/],
  ['standalone noindex', { robotsTag: 'max-image-preview: none, noindex' }, '', /noindex ou none présent dans le HTML/],
  ['expired robots meta', { robotsTag: past }, '', /unavailable_after.*HTML/],
  ['line break before the date in HTML', { robotsTag: 'unavailable_after:\n2020-09-21' }, '', /unavailable_after.*HTML/],
  ['noindex in body', { bodyRobots: 'noindex' }, '', /noindex ou none présent dans le HTML/],
  ['Yandex HTML noindex', { robotsName: 'Yandex', robotsTag: 'noindex' }, '', /noindex ou none présent dans le HTML/],
  ['Yandex HTTP noindex', {}, 'yandex: noindex', /noindex ou none présent dans X-Robots-Tag/],
  ['expired date in body', { bodyRobots: past }, '', /unavailable_after.*HTML/],
  ['unsupported wildcard prefix', {}, '*: ' + past, uncertain],
  ['date after index', { robotsTag: 'index ' + past }, '', /unavailable_after.*HTML/],
  ['date before noindex', {}, past + ' noindex', /noindex ou none présent dans X-Robots-Tag/],
  ['invalid date before none', { robotsTag: 'unavailable_after: invalid none' }, '', /noindex ou none présent dans le HTML/],
  ['date without a value before noindex', {}, 'unavailable_after: noindex', /noindex ou none présent/],
  ['future date before a preview parameter', {}, future + ' max-image-preview: none follow'],
  ['multiple dates without commas', {}, 'Googlebot: index ' + future + ' ' + past, /unavailable_after.*X-Robots-Tag/],
  ['expired date for a new inline Googlebot scope', {}, `Bingbot: ${future} googlebot:${past}`, /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired Googlebot date after a scoped parameter', {}, `nosnippet Bingbot: max-video-preview: -1 Googlebot: ${past}`,
    /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired date for a new inline wildcard scope', {}, `Bingbot: ${future} *: ${past}`, uncertain],
  ['expired date only for a new inline Bingbot scope', {}, `Googlebot: ${future} Bingbot: nosnippet ${past}`],
  ['expired date continuing a new inline Googlebot scope', {}, `Bingbot: ${future} googlebot: nosnippet, ${past}`, /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired instant before a future date', { robotsTag: 'unavailable_after: 2020-09-21T23:00:00Z ' + future }, '', /unavailable_after.*HTML/],
  ['scoped RFC date between rules', {}, 'Googlebot: follow unavailable_after : Mon, 21 Sep 2020 12:00:00 GMT nosnippet', /unavailable_after.*X-Robots-Tag/],
  ['Bingbot date between rules', {}, 'Bingbot: index ' + past + ' follow'],
  ['ambiguous date between rules', {}, 'Bingbot: index, follow ' + past + ' nosnippet', uncertain],
  ['expired Googlebot meta', { robotsName: 'Googlebot', robotsTag: past }, '', /unavailable_after.*HTML/],
  ['expired Googlebot header', {}, `Googlebot: ${past}`, /unavailable_after.*X-Robots-Tag/],
  ['expired global RFC date', {}, 'unavailable_after: Mon, 21 Sep 2020 12:00:00 GMT', /unavailable_after.*X-Robots-Tag/],
  ['expired RFC date with the UT zone', {}, 'unavailable_after: Mon, 21 Sep 2020 23:59:59 UT', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired RFC date with two spaces', {}, 'unavailable_after: Mon, 21  Sep 2020 12:00:00 GMT', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['expired RFC date with tabs in HTML', { robotsTag: 'unavailable_after: Mon, 21\tSep\t2020 12:00:00 GMT' }, '', /unavailable_after échu pour Googlebot dans le HTML/],
  ['leap day with mixed spacing', {}, 'Googlebot: unavailable_after: Sat, 29 Feb \t 2020 12:00:00 GMT, nosnippet', /unavailable_after échu pour Googlebot dans X-Robots-Tag/],
  ['future RFC date with extra spaces', {}, 'unavailable_after: Tue, 22  Sep  2020 00:00:01 GMT'],
  ['Googlebot deadline with attached GMT after milliseconds', {},
    'Googlebot: unavailable_after: Mon, 21 Sep 2020 00:30:00.125GMT+04:00',
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/, Date.parse('2020-09-20T20:30:00.125Z')],
  ['HTML calendar comments and attached UTC', {
    robotsName: 'Googlebot', robotsTag: 'unavailable_after: Mon, 21(note)Sep (note) 2020 00:30:00.125UTC+04:00',
  }, '', /unavailable_after échu pour Googlebot dans le HTML$/, Date.parse('2020-09-20T20:30:00.125Z')],
  ['line break inside a calendar comment', { robotsTag: 'unavailable_after: 21 Sep (open&#10;closed) 2020 23:30 GMT' }],
  ['impossible day with a calendar comment', {}, 'unavailable_after: 31 (note) Sep 2020 23:30 GMT'],
  ['invalid leap day with tabs', {}, 'unavailable_after: Fri, 29\tFeb\t2019 12:00:00 GMT'],
  ['invalid RFC separators', { robotsTag: 'unavailable_after: Mon, 21\nSep 2020 12:00:00 GMT' }, 'unavailable_after: 21/Sep/2020'],
  ['Bingbot date with extra spaces', {}, 'Bingbot: unavailable_after: Mon, 21  Sep 2020 12:00:00 GMT'],
  ['ambiguous RFC date with tabs', {}, 'Bingbot: nosnippet, unavailable_after: Mon, 21\tSep 2020 12:00:00 GMT', uncertain],
  ['expired RFC 850 date', { robotsTag: 'unavailable_after: Monday, 21-Sep-20 12:00:00 GMT' }, '', /unavailable_after.*HTML/],
  ...commonWeekdays.flatMap(([weekday, day]) => {
    const expired = `unavailable_after: ${weekday}, ${day} Sep 2020 12:00:00 GMT`;
    return [
      ['expired HTTP date starting with ' + weekday, {}, expired, /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
      ['expired HTML date starting with ' + weekday, { robotsTag: expired }, '', /unavailable_after échu pour Googlebot dans le HTML$/],
    ];
  }),
  ['earliest Googlebot date', {}, `Bingbot: index, Googlebot: ${past}, ${future}`, /unavailable_after.*X-Robots-Tag/],
  ['future dates', { robotsTag: future }, `Googlebot: ${future}`],
  ['future instant with offset', {}, 'Googlebot: unavailable_after: 2020-09-21T23:30:00-04:00'],
  ['future instant with a spaced offset', {}, 'Googlebot: unavailable_after: 2020-09-21 23:30:00 -04:00'],
  ['explicit Bingbot date', { robotsName: 'Bingbot', robotsTag: past }, `Bingbot: ${past}`],
  ['explicit Bingbot date after a continuation', {}, `Googlebot: index, follow, Bingbot: ${past}`],
  ['ambiguous expired date', {}, `Googlebot: ${future}, Bingbot: nosnippet, ${past}`, uncertain],
  ['ambiguous future and invalid dates', {}, `Bingbot: nosnippet, ${future}, unavailable_after: invalid`],
  ['certain expiry after Googlebot', {}, `Googlebot: nosnippet, ${past}`, /unavailable_after échu pour Googlebot/],
  ['invalid date', { robotsTag: 'unavailable_after: invalid' }, 'Googlebot: unavailable_after: invalid'],
  ['impossible dates', { robotsTag: 'unavailable_after: 2020-02-31' }, 'unavailable_after: 31 Feb 2020 12:00:00 GMT'],
]) {
  test(`checks the guide's indexing verdict for ${name}`, async () => {
    const path = '/guide/';
    const headers = { 'Content-Signal': signal };
    if (header) headers['X-Robots-Tag'] = header;
    const { code, report } = await observe({
      [site + path]: () => reply(html({ path, ...meta }), 'text/html', { headers }),
    }, { now: checkedAt });
    assert.equal(code, failure ? 1 : 0, report);
    assert.match(report, failure ? /1 erreur\(s\), 0 avertissement\(s\)/ : /0 erreur\(s\), 0 avertissement\(s\)/);
    if (failure) assert.match(reportLine(report, 'ERREUR', site + path), failure);
    else assert.ok(reportLine(report, 'OK', site + path), report);
  });
}

test('keeps the last rule visible within the probe budget after many unclosed date comments', async () => {
  const guide = site + '/guide/';
  const tag = (future + ' ( ').repeat(24_000) + 'noindex';
  const start = performance.now();
  const { code, report } = await observe({ [guide]: withRobotsMeta(guide, 'robots', tag) }, { now });
  const elapsed = performance.now() - start;
  assert.equal(code, 1, report);
  assert.match(reportLine(report, 'ERREUR', guide), htmlExclusion);
  // A timer alone cannot interrupt a synchronous scan of each remaining suffix.
  assert.ok(elapsed < 6_000, 'Parsing many unclosed comments took ' + elapsed + ' ms');
});

test('visits each comment in a completed date comment block once', () => {
  const text = ' (a) \t(b)(c) noarchive';
  const visits = [];
  const commentEnd = (start) => {
    visits.push(start);
    return text.indexOf(')', start) + 1;
  };

  assert.deepEqual([...dateSeparators(text, 0, commentEnd)], [[1, 12]]);
  assert.deepEqual(visits, [1, 6, 9]);
});

for (const comment of ['(outer (inner) noindex)', '(escaped \\) noindex)', '(escaped \\( noindex)', '(escaped \\\\)']) {
  test('skips a complete date comment ' + comment, async () => {
    const guide = site + '/guide/';
    const header = past + ' ' + comment + ' 23:30 GMT';
    const { code, report } = await observe({ [guide]: withRobotsHeader(guide, header) }, { now });
    assert.equal(code, 1, report);
    assert.match(reportLine(report, 'ERREUR', guide), /unavailable_after échu pour Googlebot dans X-Robots-Tag$/);
  });
}

for (const separator of ['&#13;', '&#10;', '\\&#10;']) {
  test('does not close a date comment across ' + separator, async () => {
    const guide = site + '/guide/';
    const tag = future + ' (open' + separator + ' noindex )';
    const { code, report } = await observe({ [guide]: withRobotsMeta(guide, 'robots', tag) }, { now });
    assert.equal(code, 1, report);
    assert.match(reportLine(report, 'ERREUR', guide), htmlExclusion);
  });
}

for (const [date, instant] of [
  ['Mon, 21 Sep 2020 00:30:00.125GMT+04:00', '2020-09-20T20:30:00.125Z'],
  ['Mon, 21 Sep 2020 00:30:00.125 GMT+04:00', '2020-09-20T20:30:00.125Z'],
  ['Mon, 21 Sep 2020 00:30:00.125GMT +04:00', '2020-09-20T20:30:00.125Z'],
  ['Mon, 21 Sep 2020 23:30:00.125UTC-04:30', '2020-09-22T04:00:00.125Z'],
  ['Mon, 21 Sep 2020 00:30:00.125GMT', '2020-09-21T00:30:00.125Z'],
  ['Mon, 21 Sep 2020 23:30:00.125PST', '2020-09-22T07:30:00.125Z'],
  ['Mon, 21 Sep (note) 2020 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon, 21 (note) Sep 2020 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon, 21(note, (noindex))Sep(UTC)2020 23:30 -0400', '2020-09-22T03:30:00Z'],
  ['Sep (note) 21, (UTC+04:00) 2020, 00:30:00.125GMT+04:00', '2020-09-20T20:30:00.125Z'],
  ['2020-09-21 02:30 AM+430', '2020-09-20T22:00:00Z'],
  ['2020-09-21T02:30:00+430', '2020-09-20T22:00:00Z'],
  ['2020-09-21 02:30:00 +430', '2020-09-20T22:00:00Z'],
  ['2020-09-21 02:30:00 GMT+430', '2020-09-20T22:00:00Z'],
  ['2020-09-21 02:30 GMT +04:30', '2020-09-20T22:00:00Z'],
  ['2020-09-21 GMT+04:30', '2020-09-20T19:30:00Z'],
  ['2020-09-21 GMT +04:30', '2020-09-20T19:30:00Z'],
  ['2020-09-21T02:30:00(note)+04:00', '2020-09-20T22:30:00Z'],
  ['2020-09-21T02:30:00 +04:00', '2020-09-20T22:30:00Z'],
  ['2020-09-21T02:30:00(note)Z', '2020-09-21T02:30:00Z'],
  ['2020-09-21T23:30:00(note)-04', '2020-09-22T03:30:00Z'],
  ['2020-09-21T23:30:00.125\t-430', '2020-09-22T04:00:00.125Z'],
  ['2020-09-21T24:00', '2020-09-22T00:00:00Z'],
  ['2020-09-21 24:00:00.000+04:00', '2020-09-21T20:00:00Z'],
  ['2020-09-21 23:59:59 +23:59', '2020-09-21T00:00:59Z'],
  ['Mon, 21 Sep 2020 02:30:00.125AM+04:30', '2020-09-20T22:00:00.125Z'],
  ['Mon, 21 Sep 2020 10:15:00.125PM -04:05', '2020-09-22T02:20:00.125Z'],
  ['Mon, 21 Sep 2020 10:15:00.125p.m.-04:05', '2020-09-22T02:20:00.125Z'],
  ['Mon, 21 Sep 2020 02:30 AM+04:30', '2020-09-20T22:00:00Z'],
  ['Mon, 21 Sep 2020 02:30 AM +04:30', '2020-09-20T22:00:00Z'],
  ['Mon, 21 Sep 2020 02:30 AM+0430', '2020-09-20T22:00:00Z'],
  ['Mon, 21 Sep 2020 12:00 a.m.+4:30', '2020-09-20T19:30:00Z'],
  ['Mon, 21 Sep 2020 12:00 PM-04:30', '2020-09-21T16:30:00Z'],
  ['Sep 21, 2020, 10:15 pm-04:30', '2020-09-22T02:45:00Z'],
  ['2020-09-21 10:15:00.125 P.M.-4:05 (UTC-04:05)', '2020-09-22T02:20:00.125Z'],
  ['Mon, 21 Sep 20 2:30(note)AM+04:30(UTC+04:30)', '2020-09-20T22:00:00Z'],
  ['2020-09-21T23:00:00Z (UTC)', '2020-09-21T23:00:00Z'],
  ['2020-09-21T23:00:00(UTC)', '2020-09-21T23:00:00Z'],
  ['2020-09-21(UTC)23:30 GMT', '2020-09-21T23:30:00Z'],
  ['2020-09-23T12:00:00Z (UTC+04:00)', '2020-09-23T12:00:00Z'],
  ['2020-09-23(UTC+04:00)', '2020-09-23T00:00:00Z'],
  ['2020-09-22T01:02:03.123-4:05(UTC-04:05)', '2020-09-22T05:07:03.123Z'],
  ['2020-09-21 1:02:03 -4:05 (UTC-04:05)', '2020-09-21T05:07:03Z'],
  ['Mon, 21 Sep 20(UTC)23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon, 21 Sep 20 (UTC+04:00) 01:00 +0400', '2020-09-20T21:00:00Z'],
  ['Mon, 21 Sep 20 23:30 +0000 (UTC+00:00)', '2020-09-21T23:30:00Z'],
  ['Mon, 21 Sep 20 (UTC), 23:30 +0400 (UTC+04:00)', '2020-09-21T19:30:00Z'],
  ['Mon, Sep 21, 2020, (note) 01:30 GMT+04:00', '2020-09-20T21:30:00Z'],
  ['Mon, Sep 21,2020 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon, Sep 21 ,2020 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon, Sep 21 (note),2020 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon, 21 Sep 2020, (note) 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon, (note) 21-Sep-20 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Monday,(a, (noindex) X: all) 21-Sep-2020(UTC), 23:30 -0400', '2020-09-22T03:30:00Z'],
  ['Sep 21, 2020 (UTC),\t(a, (noindex) X: all)(b)2:30 AM+430', '2020-09-20T22:00:00Z'],
  ['Mon(a, (noindex) X: all)(b)\t,(c)21 Sep 2020 02:30 GMT', '2020-09-21T02:30:00Z'],
  ['Monday (note), 21-Sep-20 02:30 GMT', '2020-09-21T02:30:00Z'],
  ['Mon (a), Sep 21 (b), 2020 (c), 02:30 GMT', '2020-09-21T02:30:00Z'],
  ['Mon , 21 Sep 2020 02:30 GMT', '2020-09-21T02:30:00Z'],
  ['Mon, (note) 2020-09-21 23:30 GMT', '2020-09-21T23:30:00Z'],
  ['Mon(a, (noindex) X: all)\t,(b)2020-09-21(c), 23:30 -0400', '2020-09-22T03:30:00Z'],
  ['Mon , 2020-09-21T02:30:00.125(note)+04:00', '2020-09-20T22:30:00.125Z'],
  ['Monday, (UTC+04:00) 2020-09-21', '2020-09-21T00:00:00Z'],
]) {
  test(`preserves the deadline and global exclusions for ${date}`, async () => {
    const guide = site + '/guide/';
    const healthUrl = worker + '/api/health';
    const header = `unavailable_after: ${date}`;
    const overrides = {
      [guide]: withRobotsHeader(guide, header),
      [contactUrl]: withRobotsHeader(contactUrl, `${header}, ${exclusions}`),
      [healthUrl]: withRobotsHeader(healthUrl, `${header}, ${exclusions}`),
    };
    const deadline = Date.parse(instant);
    const [before, at] = await Promise.all([
      observe(overrides, { now: deadline - 1 }),
      observe(overrides, { now: deadline }),
    ]);
    assert.equal(before.code, 0, before.report);
    assert.match(before.report, /0 erreur\(s\), 0 avertissement\(s\)/);
    assert.ok(reportLine(before.report, 'OK', guide), before.report);
    assert.equal(at.code, 1, at.report);
    assert.match(at.report, /1 erreur\(s\), 0 avertissement\(s\)/);
    assert.match(reportLine(at.report, 'ERREUR', guide), /unavailable_after échu pour Googlebot dans X-Robots-Tag$/);
    for (const url of [...contactUrls, healthUrl]) {
      assert.ok(reportLine(before.report, 'OK', url), before.report);
      assert.ok(reportLine(at.report, 'OK', url), at.report);
    }
  });
}

for (const weekday of ['Mon (note),', 'Mon, (note)', 'Mon,']) {
  for (const calendar of ['21 Sep 2020', '2020-09-21']) {
    test(`expires the Googlebot deadline at the exact instant after ${weekday} ${calendar}`, async () => {
      const guide = site + '/guide/';
      const serve = withRobotsHeader(guide, `Googlebot: unavailable_after: ${weekday} ${calendar} 23:30 GMT`);
      const before = await observe({ [guide]: serve }, { now: Date.parse('2020-09-21T23:29:59.999Z') });
      assert.equal(before.code, 0, before.report);
      assert.ok(reportLine(before.report, 'OK', guide), before.report);
      const at = await observe({ [guide]: serve }, { now: Date.parse('2020-09-21T23:30:00.000Z') });
      assert.equal(at.code, 1, at.report);
      assert.match(at.report, /1 erreur\(s\), 0 avertissement\(s\)/);
      assert.match(reportLine(at.report, 'ERREUR', guide), /unavailable_after échu pour Googlebot dans X-Robots-Tag$/);
    });
  }
}

for (const weekday of ['Mon, (UTC+04:00)', 'Mon (UTC+04:00),', 'Mon,']) {
  test('keeps only the rules after an ISO date global on the Worker with ' + weekday, async () => {
    const url = worker + '/api/health';
    const header = `unavailable_after: ${weekday} 2020-09-21 23:30 GMT, noindex`;
    const complete = await observe({ [url]: withRobotsHeader(url, header + ', nofollow') });
    assert.equal(complete.code, 0, complete.report);
    assert.ok(reportLine(complete.report, 'OK', url), complete.report);
    const partial = await observe({ [url]: withRobotsHeader(url, header) });
    assert.equal(partial.code, 1, partial.report);
    assert.match(reportLine(partial.report, 'ERREUR', url), /X-Robots-Tag attendu noindex, nofollow; observé noindex$/);
  });
}

for (const months of [
  ['Jan', 'January'], ['Feb', 'February'], ['Mar', 'March'], ['Apr', 'April'], ['May'], ['Jun', 'June'],
  ['Jul', 'July'], ['Aug', 'August'], ['Sep', 'Sept', 'September'], ['Oct', 'October'], ['Nov', 'November'], ['Dec', 'December'],
]) {
  test('reads a deadline in ' + months.join(', '), async () => {
    for (const month of months) {
      const deadline = Date.parse(month + ' 1, 2020 GMT');
      const dates = { '/guide/': '1 ' + month + ' 2020', '/weapons/': month + ' 1, 2020', '/faq/': '01-' + month + '-20' };
      const overrides = Object.fromEntries(Object.entries(dates).map(([path, date]) =>
        [site + path, withRobotsHeader(site + path, 'unavailable_after: ' + date)]));
      const before = await observe(overrides, { now: deadline - 1 });
      assert.equal(before.code, 0, before.report);
      const { report } = await observe(overrides, { now: deadline });
      for (const url of Object.keys(overrides)) {
        assert.match(reportLine(report, 'ERREUR', url), /unavailable_after échu pour Googlebot dans X-Robots-Tag$/);
      }
    }
  });
}

test('a hyphenated date with a four-digit year expires at midnight UTC in Toronto and Tokyo', async (t) => {
  const originalTZ = process.env.TZ;
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  t.after(() => {
    // On Windows deleting TZ alone does not reset the process time zone.
    process.env.TZ = originalTZ ?? localZone;
    if (originalTZ === undefined) delete process.env.TZ;
  });
  const url = site + '/guide/';
  const guide = withRobotsHeader(url, 'unavailable_after: Monday, 21-Sep-2020');
  const midnight = Date.parse('2020-09-21T00:00:00Z');
  for (const zone of ['America/Toronto', 'Asia/Tokyo']) {
    process.env.TZ = zone;
    const before = await observe({ [url]: guide }, { now: midnight - 1 });
    assert.equal(before.code, 0, before.report);
    const at = await observe({ [url]: guide }, { now: midnight });
    assert.equal(at.code, 1, at.report);
    assert.match(reportLine(at.report, 'ERREUR', url), /unavailable_after échu pour Googlebot dans X-Robots-Tag/);
  }
});

test('ignores parameter values, preserves the global directives before a scoped list and handles RFC dates', async () => {
  const { code, report } = await observe({
    [worker + '/robots.txt']: () => reply(workerRobots, 'text/plain', {
      headers: { 'X-Robots-Tag': 'unavailable_after: Tue, 25 Jun 2025 15:00:00 PST, noindex, nofollow, Bot: nosnippet' },
    }),
    [site + '/guide/']: () => reply(html({ path: '/guide/' }), 'text/html', {
      headers: { 'X-Robots-Tag': 'googlebot: max-image-preview: none', 'Content-Signal': signal },
    }),
  });
  assert.equal(code, 0, report);
});

test('does not report the weekday, date or time as directives when nofollow is missing', async () => {
  const { code, report } = await observe({
    [worker + '/robots.txt']: () => reply(workerRobots, 'text/plain', {
      headers: { 'X-Robots-Tag': 'unavailable_after: Tue, 25 Jun 2025 15:00:00 PST, noindex' },
    }),
  });
  assert.equal(code, 1);
  assert.match(report, /X-Robots-Tag attendu noindex, nofollow; observé noindex$/m);
});

test('does not certify global exclusions if Fetch merged them after a targeted header', async () => {
  const { code, report } = await observe({
    [worker + '/api/health']: () => {
      const response = health();
      response.headers.set('X-Robots-Tag', 'Googlebot: nosnippet');
      response.headers.append('X-Robots-Tag', exclusions);
      return response;
    },
  });
  assert.equal(code, 1);
  assert.match(report, /X-Robots-Tag.*portée globale invérifiable/);
});

test('requires complete exclusions in the head on Contact, the 404 and the mirror', async () => {
  const { code, report } = await observe({
    [site + '/contact']: () => reply(html({ path: '/contact/', bodyRobots: exclusions }), 'text/html', {
      headers: { 'X-Robots-Tag': exclusions },
    }),
    [notFound]: () => reply(html({ robotsTag: 'follow', bodyRobots: 'noindex' }), 'text/html', { status: 404 }),
    [mirror + '/']: () => reply(html({ bodyRobots: 'noindex, follow' }), 'text/html'),
  });
  assert.equal(code, 1, report);
  assert.match(report, /2 erreur\(s\), 1 avertissement\(s\)/);
  assert.equal(report.match(/<head>/g)?.length, 3, report);
});

test('reports a body conflict before an incomplete head or a conflicting HTTP header', async () => {
  const { code, report } = await observe({
    [notFound]: () => reply(html({ robotsTag: 'follow', bodyRobots: 'noindex, indexifembedded' }), 'text/html', {
      status: 404, headers: { 'X-Robots-Tag': 'all' },
    }),
  });
  assert.equal(code, 1, report);
  assert.match(reportLine(report, 'ERREUR', notFound),
    /Conflit global \(indexifembedded\) — robots HTML attendu noindex, follow; observé follow, noindex, indexifembedded$/);
});

for (const attribute of ['hreflang="fr"', 'lang="fr"', 'media="print"', 'type="text/html"']) {
  test(`rejects ${attribute} on the canonical link for both origins`, async () => {
    const path = '/fr/guide/';
    const withAttribute = async (url) => {
      const response = fixture(url);
      const body = (await response.text()).replace('rel="canonical"', 'rel="canonical" ' + attribute);
      return new Response(body, response);
    };
    const { code, report } = await observe({
      [site + path]: () => withAttribute(site + path),
      [mirror + path]: () => withAttribute(mirror + path),
    });
    assert.equal(code, 1, report);
    assert.match(report, /1 erreur\(s\), 1 avertissement\(s\)/);
    assert.equal(report.match(/canonique.*attribut/g)?.length, 2, report);
  });
}

function withLink(url, link) {
  const response = fixture(url);
  response.headers.set('Link', link);
  return response;
}

test('accepts matching HTTP canonicals and ignores unrelated links and quoted delimiters', async () => {
  const url = site + '/guide/';
  const { code, report } = await observe({
    [url]: () => withLink(url, '</a,b;c>; title="a, b; rel=canonical"; rel=preload, <./>; REL="canonical"'),
    [site + '/faq/']: () => withLink(site + '/faq/', '</guide/>; rel=canonical; anchor="/other/"'),
    [mirror + '/']: () => withLink(mirror + '/', '<' + site + '/>; rel=canonical'),
  });
  assert.equal(code, 0, report);
  assert.match(report, /0 avertissement\(s\)/);
});

test('reports conflicting HTTP canonicals, resolving relative URLs on the responding origin', async () => {
  const url = site + '/fr/guide/';
  const { code, report } = await observe({
    [url]: () => withLink(url, '</icon>; rel=preload, </guide/>; title="x,y"; rel="alternate Canonical"'),
    [mirror + '/']: () => withLink(mirror + '/', '</>; rel=canonical'),
  });
  assert.equal(code, 1, report);
  assert.equal(report.match(/canonique HTTP divergente/g)?.length, 2, report);
  assert.match(report, /1 erreur\(s\), 1 avertissement\(s\)/);
});

for (const link of [
  '</faq/>; rel="canonical" title="x"', '</faq/>; rel="canonical"title="x"', '</faq/>; rel=canonical title="x"',
  // An anchor that names the page itself keeps the link.
  '</faq/>; rel=canonical; anchor="" title="x"',
  // An escaped quote does not end the value.
  '</faq/>; rel="a\\" canonical" title="x"',
]) {
  test('reports a conflicting HTTP canonical despite the malformed parameter in ' + link, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, link), [`canonique HTTP divergente (attendu ${guideUrl})`]);
  });
}

const misquotedLink = (link) => `en-tête HTTP Link invérifiable (guillemet manquant ou mal placé dans ${JSON.stringify(link)})`;

for (const link of [
  '</faq/; rel=canonical, </icon>; rel=preload',
  '</de/; rel=alternate; hreflang=de, </icon>; rel=preload',
  '</icon; rel=preload, </faq/>; rel=canonical; anchor="/other/"',
  '</faq/; rel=canonical',
]) {
  test('reports an unclosed HTTP Link target in ' + link, async () => {
    const cause = `en-tête HTTP Link invérifiable (cible non fermée dans ${JSON.stringify(link)})`;
    await expectCauses(guideUrl, () => withLink(guideUrl, '</icon>; rel=preload, ' + link), [cause]);
    const { code, report } = await observe({ [mirrorGuide]: () => withLink(mirrorGuide, link) });
    assert.equal(code, 0, report);
    assert.ok(reportLine(report, 'AVERTISSEMENT', mirrorGuide).endsWith(' · ' + cause), report);
  });
}

// Readers disagree on these values, and an unclosed one can hide the links that follow it.
for (const link of [
  '</fr/guide/>; rel=alternate; hreflang="fr', '</icon>; title="x',
  '</icon>; rel=preload; title="x, </faq/>; rel=canonical', '</icon>; rel=preload; title="x, </faq/>; rel="canonical"',
  '</icon>; rel=preload; title=x", </faq/>; rel=canonical', '</other>; anchor="/other/; rel=canonical, </faq/>; rel=canonical',
  // Without its quotes, this "<" hides them too.
  '</icon>; rel=preload; title=<x, </faq/>; rel=canonical',
  // Another quote then closes the value, so the count alone would not reveal the error.
  '</icon>; rel=preload; title="x, </faq/>; rel=canonical; title="y',
  '</icon>; rel=preload; title="x, </faq/>; rel=canonical; title="a\\"b"',
  '</icon>; rel=preload; title="x, </faq/>; rel=canonical; title="; \\"b"',
  '</faq/>; rel=canonical"; title="',
]) {
  test('does not certify the HTTP Link header with a misplaced quote in ' + link, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, '<./>; rel="canonical", ' + link), [misquotedLink(link)]);
  });
}

test('rejects a quote after a second equals sign even if it appears to close after a canonical', async () => {
  const link = '</asset.css>; rel=preload; title=broken="X, </>; rel=canonical; title="';
  await expectCauses(guideUrl, () => withLink(guideUrl, link), [misquotedLink(link)]);
});

test('reports a misplaced quote alongside the conflicting HTTP canonical that remains readable', async () => {
  const link = '</faq/>; rel="canonical';
  await expectCauses(guideUrl, () => withLink(guideUrl, link), [`canonique HTTP divergente (attendu ${guideUrl})`, misquotedLink(link)]);
});

test('does not take an escaped quote for the end of an HTTP Link value', async () => {
  const link = '</fr/guide/>; rel=alternate; hreflang="fr\\"';
  await expectCauses(guideUrl, () => withLink(guideUrl, link),
    [misquotedLink(link), `variantes HTTP Link divergentes pour ${guideUrl} (inattendues : "fr\\"")`]);
});

test('warns when an unclosed quote can hide an HTTP canonical on the mirror', async () => {
  const link = '</icon>; rel=preload; title="x, </faq/>; rel=canonical';
  const { code, report } = await observe({ [mirrorGuide]: () => withLink(mirrorGuide, link) });
  assert.equal(code, 0, report);
  assert.ok(reportLine(report, 'AVERTISSEMENT', mirrorGuide).endsWith(' · ' + misquotedLink(link)), report);
});

test('accepts commas, targets and escaped quotes inside closed HTTP Link values', async () => {
  for (const link of [
    '</icon>; title="1 < 2"; rel="preload" as="image"', '</icon>; rel="preload" as="image"; title="1 < 2"',
    '</icon>; rel=preload; title="x, </faq/>; rel=canonical"', '</icon>; title="a \\"b\\", </faq/>; rel=\\"canonical\\"" ; rel="preload"',
    '</asset.css>; rel=preload; title="a=\\"X, </>; rel=canonical", <' + guideUrl + '>; rel="canonical"',
    `</icon>; title="\\\\"; rel=preload, <${guideUrl}>; rel="canonical"`, '</a"b>; rel=preload', '</icon>; title=""; rel="preload" as="image"',
  ]) {
    await expectAccepted(guideUrl, () => withLink(guideUrl, link));
    await expectAccepted(mirrorGuide, () => withLink(mirrorGuide, link));
  }
});

test('keeps the first relation and the context of an HTTP link with a malformed parameter', async () => {
  for (const link of [
    '<./>; rel="canonical" title="x"',
    '</faq/>; rel="preload" rel="canonical"',
    '</faq/>; rel=canonical; anchor="/other/" title="x"',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
});

function withRobotsHeader(url, value) {
  return () => {
    const response = fixture(url);
    response.headers.set('X-Robots-Tag', value);
    return response;
  };
}

function withRobotsMeta(url, agent, rule, location = 'head') {
  return async () => {
    const response = fixture(url);
    const close = `</${location}>`;
    const meta = `<meta name="${agent}" content="${rule}">`;
    return new Response((await response.text()).replace(close, meta + close), response);
  };
}

for (const [date, instant] of [
  ['2020-09-22 01:00:00 +0400', '2020-09-21T21:00:00Z'],
  ['2020-09-22 01:00:00 GMT+04', '2020-09-21T21:00:00Z'],
  ['2020-09-21 12:00:00 AM', '2020-09-21T00:00:00Z'],
  ['2020-09-21 01:00 (note) p.m.', '2020-09-21T13:00:00Z'],
  ['2020-09-21 23:30:00 GMT', '2020-09-21T23:30:00Z'],
  ['2020-09-21 23:30:00 PST', '2020-09-22T07:30:00Z'],
]) {
  test('keeps the entire deadline before an isolated colon after ' + date, async () => {
    const guide = site + '/guide/';
    const header = 'unavailable_after: ' + date + ' : ';
    const serve = withRobotsHeader(guide, header + 'noarchive');
    const deadline = Date.parse(instant);
    const before = await observe({ [guide]: serve }, { now: deadline - 1 });
    assert.equal(before.code, 0, before.report);
    const healthUrl = worker + '/api/health';
    const { code, report } = await observe({
      [guide]: serve,
      [notFound]: withRobotsHeader(notFound, header + 'all'),
      [contactUrl]: withRobotsHeader(contactUrl, exclusions + ', ' + header + 'all'),
      [healthUrl]: withRobotsHeader(healthUrl, exclusions + ', ' + header + 'all'),
    }, { now: deadline });
    assert.equal(code, 1, report);
    assert.match(reportLine(report, 'ERREUR', guide), /unavailable_after échu pour Googlebot dans X-Robots-Tag$/);
    for (const url of [notFound, ...contactUrls, healthUrl]) {
      assert.match(reportLine(report, 'ERREUR', url),
        /X-Robots-Tag invérifiable : portée globale possible de all \(après un paramètre ou un préfixe invalide\)/);
    }
  });
}

for (const suffix of [
  ' 25:60', ' 23:60', ' 25:00', ' 00:00:60', ' 24:01', ' 24:00:01', ' 24:00:00.001',
  ' 02:30 +04:60', ' 02:30+04:60', ' 02:30 GMT-24:00', ' 02:30-2400', ' 02:30+460',
  ' 02:30:00.125GMT-24:00', ' 02:30:00.125UTC+04:60',
  // Date.parse needs a clock or a zone before a separate offset and two-digit hours after a "T".
  ' +04:30', '(note)-4:05', 'T1:02', 'T1:02:03', 'T1:02:03Z', 'T1:02+04:30',
  // A separate offset cannot follow an existing offset or Z, and a standalone Z needs a clock.
  'T02:30:00Z +04:00', 'T02:30:00+04:00 +05:00', ' GMT+04:00 +05:00', ' 02:30:00.125GMT+04:00 +05:00',
  ' 02:30:00 Z +04:00', ' z +04:00',
]) {
  test('does not certify global exclusions after the invalid time or offset in ' + future + suffix, async () => {
    const header = future + suffix + ' noindex nofollow';
    const healthUrl = worker + '/api/health';
    const { code, report } = await observe({
      [contactUrl]: withRobotsHeader(contactUrl, header),
      [healthUrl]: withRobotsHeader(healthUrl, header),
    }, { now });
    assert.equal(code, 1, report);
    for (const url of [...contactUrls, healthUrl]) {
      assert.match(reportLine(report, 'ERREUR', url), /X-Robots-Tag attendu noindex, nofollow; observé absent$/);
    }
  });
}

// Only a real month makes the comma and the comment part of a date.
for (const [rules, failure] of [
  ['unavailable_after: foo 1, ( Bingbot: all ) 2020', /X-Robots-Tag pour bingbot — all contredit noindex, nofollow$/],
  ['Bingbot: unavailable_after: nosnippet 1, 2020 all', scopeUnverifiable('all')],
  ['Bingbot: unavailable_after: nosnippet 1 (note), 2020 all', scopeUnverifiable('all')],
]) {
  test('keeps the rules after a word that is not a month in ' + rules, async () => {
    const header = exclusions + ', ' + rules;
    const healthUrl = worker + '/api/health';
    const { code, report } = await observe({
      [contactUrl]: withRobotsHeader(contactUrl, header),
      [healthUrl]: withRobotsHeader(healthUrl, header),
    }, { now });
    assert.equal(code, 1, report);
    for (const url of [...contactUrls, healthUrl]) assert.match(reportLine(report, 'ERREUR', url), failure);
  });
}

for (const [url, header, failure] of [
  [site + '/guide/', `Googlebot: ${past} bot1:2Spider : nosnippet`,
    /unavailable_after échu pour Googlebot dans X-Robots-Tag$/],
  [worker + '/api/health', `${past} bot1:2 noindex nofollow`,
    /X-Robots-Tag attendu noindex, nofollow; observé absent$/],
  ...[
    '1:2', '1:02:3', '-4:5', '1:02-4:5',
    'AM+04:30', '02:30 AM+04:3', '02:30 GMT AM+04:30', '13:30 PM-04:30', '02:30 AM+04:60',
    '02:30AM+04:30', '13:30:00.125PM-04:30', '02:30:00.125AM+04:60',
  ].map((token) => [
    worker + '/api/health', `${future} ${token} noindex nofollow`,
    /X-Robots-Tag attendu noindex, nofollow; observé absent$/,
  ]),
  [notFound, `Googlebot: ${past} bot1:2Spider : all`,
    /X-Robots-Tag pour 2spider — all contredit noindex, follow$/],
  [notFound, 'unavailable_after: Mon, (note) 21-Sep-20: all',
    /X-Robots-Tag pour 21-sep-20 — all contredit noindex, follow$/],
  [notFound, `${past} 02:30 PM-04:30Spider:all`,
    /X-Robots-Tag pour 30spider — all contredit noindex, follow$/],
  [notFound, `${past} 02:30 AM+04:30 360Spider:all`,
    /X-Robots-Tag pour 360spider — all contredit noindex, follow$/],
]) {
  test(`distinguishes crawler prefixes from a time in ${header} on ${url}`, async () => {
    const { code, report } = await observe({ [url]: withRobotsHeader(url, header) }, { now });
    assert.equal(code, 1, report);
    assert.match(report, /1 erreur\(s\), 0 avertissement\(s\)/);
    assert.match(reportLine(report, 'ERREUR', url), failure);
  });
}

for (const [location, agent, rule] of [
  ['head', 'yandex', 'all'],
  ['body', 'googlebot', 'follow'],
  ['head', 'Google-Extended', 'all'],
  ['body', 'meta-externalagent', 'index'],
  ['head', 'MistralAI-Training', 'follow'],
  ['body', 'GoogleOther-Image', 'index'],
  ['head', 'Baiduspider', 'all'],
  ['head', '360Spider', 'index'],
  ['head', 'archive.org_bot', 'all'],
  ['body', 'Mail.RU_Bot', 'follow'],
  ['head', 'Slurp', 'index'],
  ['body', 'Googlebot-News', 'indexifembedded'],
]) {
  test(`rejects ${agent} ${rule} in the Contact ${location} on both paths`, async () => {
    const { code, report } = await observe({ [contactUrl]: withRobotsMeta(contactUrl, agent, rule, location) });
    assert.equal(code, 1, report);
    assert.match(report, /2 erreur\(s\), 0 avertissement\(s\)/);
    for (const url of contactUrls) {
      assert.ok(reportLine(report, 'ERREUR', url).endsWith(`robots HTML pour ${agent.toLowerCase()} — ${rule} contredit noindex, nofollow`), report);
    }
  });
}

test('rejects targeted exclusions on all eight pages and the HTML fallback for Markdown', async () => {
  const overrides = Object.fromEntries(pages.map((path) => {
    const url = site + path;
    return [url, path.startsWith('/fr/') ? withRobotsMeta(url, 'GPTBot', 'noindex', 'body')
      : withRobotsHeader(url, 'Google-Extended: noindex')];
  }));
  const { code, report } = await observe(overrides);
  assert.equal(code, 1, report);
  assert.match(report, /9 erreur\(s\), 0 avertissement\(s\)/);
  for (const path of pages) {
    assert.match(reportLine(report, 'ERREUR', site + path), path.startsWith('/fr/') ? htmlExclusion : httpExclusion);
  }
  assert.match(reportLine(report, 'ERREUR', site + '/ (Accept: text/markdown)'), httpExclusion);
});

test('accepts compatible rules for every crawler refused by the policy on an indexable page', async () => {
  const path = '/guide/';
  const metas = deniedAgents.map((agent) => `<meta name="${agent}" content="max-image-preview: none">`).join('');
  const { code, report } = await observe({
    [site + path]: () => reply(html({ path }).replace('</head>', metas + '</head>'), 'text/html', {
      headers: { 'Content-Signal': signal, 'X-Robots-Tag': deniedAgents.map((agent) => agent + ': nosnippet').join(', ') },
    }),
  });
  assert.equal(code, 0, report);
  assert.match(report, /0 erreur\(s\), 0 avertissement\(s\)/);
});

test('ignores malformed crawler names without copying control characters into the report', async () => {
  const { code, report } = await observe({
    [contactUrl]: withRobotsMeta(contactUrl, 'bad\nbot', 'all'),
    [site + '/guide/']: withRobotsMeta(site + '/guide/', 'archive.org_\u202ebot', 'noindex'),
    [notFound]: withRobotsMeta(notFound, 'googlebot-\x1b[31m', 'index'),
    [mirror + '/']: withRobotsMeta(mirror + '/', 'googleother-image extra', 'index'),
  });
  assert.equal(code, 0, report);
  assert.match(report, /0 erreur\(s\), 0 avertissement\(s\)/);
  assert.ok(!report.includes('\x1b') && !report.includes('bad\nbot'), report);
});

test('reports a malformed X-Robots-Tag crawler as uncertain without copying its control characters', async () => {
  const { code, report } = await observe({ [notFound]: withRobotsHeader(notFound, 'bad\x9b31mbot: all') });
  assert.equal(code, 1, report);
  assert.match(report, /1 erreur\(s\), 0 avertissement\(s\)/);
  assert.match(reportLine(report, 'ERREUR', notFound), scopeUnverifiable('all', 'follow'));
  assert.ok(!report.includes('\x9b'), report);
});

test('escapes control and bidirectional characters from every response field in the report', async () => {
  const excluded = { headers: { 'X-Robots-Tag': exclusions } };
  const overrides = {
    [contactUrl]: [() => reply(html({ path: '/contact/', robotsTag: '\x1b[31mFAKE\x1b[0m \u202eevil \u{e0041}' }), 'text/html', excluded),
      'observé \\u001b[31mfake\\u001b[0m, \\u202eevil, \\udb40\\udc41'],
    [worker + '/robots.txt']: [withRobotsHeader(worker + '/robots.txt', 'bad\x9b31m'), 'observé bad\\u009b31m'],
    [worker + '/api/health']: [() => reply('\n::error::FAKE', 'application/json', excluded), '\\u000a::error::FAKE'],
    [site + '/llms.txt']: [() => reply(llms, 'text/html\x9b31m'), 'observé 200 text/html\\u009b31m · type de contenu divergent'],
    [site + '/guide/']: [() => siteDocument(html({ path: '/guide/' }).replace('lang="en"', 'lang="\x9b\u2028"'), 'text/html'),
      'observée "\\u009b\\u2028"'],
    [site + '/faq/']: [() => siteDocument(html({ path: '/faq/' }), 'text/html', { 'Content-Signal': 'x\x9b31m' }),
      'observé "x\\u009b31m"'],
  };
  const { code, report } = await observe(Object.fromEntries(
    Object.entries(overrides).map(([url, [response]]) => [url, response]),
  ));
  assert.equal(code, 1, report);
  for (const [url, [, diagnostic]] of Object.entries(overrides)) {
    const line = reportLine(report, 'ERREUR', url);
    assert.ok(line.includes(diagnostic), JSON.stringify(line));
  }
  assert.doesNotMatch(report, /[^\P{Cc}\n]|[\p{Cf}\p{Zl}\p{Zp}]/u);
  assert.doesNotMatch(report, /^::/m);
});

for (const [path, header, failure] of [
  ['/robots.txt', 'Bingbot: index', /X-Robots-Tag pour bingbot — index contredit noindex, nofollow$/],
  ['/api/health', 'Googlebot: follow', /X-Robots-Tag pour googlebot — follow contredit noindex, nofollow$/],
]) {
  test(`rejects ${header} on Worker ${path}`, async () => {
    const url = worker + path;
    const { code, report } = await observe({ [url]: withRobotsHeader(url, `${exclusions}, ${header}`) });
    assert.equal(code, 1, report);
    assert.match(report, /1 erreur\(s\), 0 avertissement\(s\)/);
    assert.match(reportLine(report, 'ERREUR', url), failure);
  });
}

const mirrorGuide = mirror + '/guide/';
for (const [url, agent, rule, status] of [
  [notFound, 'archive.org_bot', 'nofollow', 'ERREUR'],
  [mirrorGuide, 'archive.org_bot', 'none', 'AVERTISSEMENT'],
  [notFound, 'Google-Extended', 'all', 'ERREUR'],
  [mirrorGuide, 'MistralAI-Training', 'index', 'AVERTISSEMENT'],
]) {
  test(`reports ${agent} ${rule} on ${url}`, async () => {
    const { code, report } = await observe({ [url]: withRobotsMeta(url, agent, rule) });
    const official = url === notFound;
    assert.equal(code, official ? 1 : 0, report);
    assert.match(report, official ? /1 erreur\(s\), 0 avertissement\(s\)/ : /0 erreur\(s\), 1 avertissement\(s\)/);
    assert.ok(reportLine(report, status, url).endsWith(`robots HTML pour ${agent.toLowerCase()} — ${rule} contredit noindex, follow`), report);
  });
}

for (const [url, agent] of [[notFound, 'yandex'], [mirrorGuide, 'googlebot'], [mirror + '/contact/', 'yandex']]) {
  for (const [source, serve, failure] of [
    ['HTML', withRobotsMeta(url, agent, 'index'), `robots HTML pour ${agent} — index contredit noindex, follow`],
    ['HTTP', withRobotsHeader(url, 'noindex, Bingbot: all'), 'X-Robots-Tag pour bingbot — all contredit noindex, follow'],
    ['HTTP after a parameter', withRobotsHeader(url, 'noindex Bingbot: max-image-preview: none Googlebot: all'),
      'X-Robots-Tag pour googlebot — all contredit noindex, follow'],
  ]) {
    test(`reports a targeted permission on ${url} (${source})`, async () => {
      const { code, report } = await observe({ [url]: serve });
      const official = url === notFound;
      assert.equal(code, official ? 1 : 0, report);
      assert.match(report, official ? /1 erreur\(s\), 0 avertissement\(s\)/ : /0 erreur\(s\), 1 avertissement\(s\)/);
      assert.ok(reportLine(report, official ? 'ERREUR' : 'AVERTISSEMENT', url).endsWith(failure), report);
    });
  }
}

for (const [header, agent, rule] of [
  ['unavailable_after: Mon, 21(note) Sep (open, Bingbot: all', 'bingbot', 'all'],
  ['unavailable_after: Mon (open, Bingbot: all', 'bingbot', 'all'],
  ['unavailable_after: Mon (note), Bingbot: all', 'bingbot', 'all'],
  ['unavailable_after: Mon (note), 21-Sep-20: all', '21-sep-20', 'all'],
  ['unavailable_after: Mon (note), 21 Sep 2020, 360Spider: all', '360spider', 'all'],
  [future + ', (unclosed, Bingbot: all', 'bingbot', 'all'],
  [future + ', (note) 360Spider:all', '360spider', 'all'],
  [future + ', (note) 01:30 GMT 360Spider:all', '360spider', 'all'],
  ['unavailable_after: Mon, 21 Sep (note) 2020 00:30:00.125GMT+04:00 360Spider:all', '360spider', 'all'],
  ['unavailable_after: 21 Sep (note) 2020:all', '2020', 'all'],
  ['unavailable_after: Mon, 21 Sep (note) 2020 : all', '2020', 'all'],
  [future + ' 23:30 GMT:all', 'gmt', 'all'],
  [future + ' z : all', 'z', 'all'],
  [future + ' AM : all', 'am', 'all'],
  [future + ' 13:30 PM : all', 'pm', 'all'],
  [future + ' 12:30 AM:all', 'am', 'all'],
  ['noindex, Bingbot: all, 2020', 'bingbot', 'all'],
  ['unavailable_after: Sep 21, 2020, 12:00 GMT Bingbot: all, 2020', 'bingbot', 'all'],
  ['unavailable_after: Mon, 21 Sep 20 23:30 GMT (UTC+00:00, (note: all)) 360Spider:all', '360spider', 'all'],
  ['unavailable_after: Mon, 21 Sep 20 23:30 GMT (unclosed, Bingbot: all', 'bingbot', 'all'],
  ['unavailable_after: Sep 21,2020-Bot:all', '2020-bot', 'all'],
  ['unavailable_after: Sep 21,2020:all', '2020', 'all'],
  ['unavailable_after: Mon,21-Sep-20:all', '21-sep-20', 'all'],
  ['unavailable_after: 2020-09-21:all', '2020-09-21', 'all'],
  ['unavailable_after: 2020-09-21 : all', '2020-09-21', 'all'],
  ['unavailable_after: Mon, 2020-09-21 : all', '2020-09-21', 'all'],
  ['unavailable_after: Mon, (note) 2020-09-21: all', '2020-09-21', 'all'],
  ['unavailable_after: Mon (note), 2020-09-21 : all', '2020-09-21', 'all'],
  ['unavailable_after: Mon, (note) 2020-09-21, 360Spider: all', '360spider', 'all'],
  ['unavailable_after: Mon, (note: all) 2020-09-21T23:30Z 360Spider:all', '360spider', 'all'],
  [`${future} archive.org_bot:all`, 'archive.org_bot', 'all'],
  [`${future} Mail.RU_Bot:index`, 'mail.ru_bot', 'index'],
  ['noindex, Googlebot: max-image-preview: none archive.org_bot: all', 'archive.org_bot', 'all'],
  ['Googlebot: nosnippet, archive.org_bot: all', 'archive.org_bot', 'all'],
  ['archive.org_bot: nofollow', 'archive.org_bot', 'nofollow'],
  ['Mail.RU_Bot : InDeX', 'mail.ru_bot', 'index'],
  [`${future} Y!J-BRW : InDeX`, 'y!j-brw', 'index'],
]) {
  for (const [url, status] of [[notFound, 'ERREUR'], [mirrorGuide, 'AVERTISSEMENT']]) {
    test(`attributes X-Robots-Tag ${header} to ${agent} on ${url}`, async () => {
      const { code, report } = await observe({ [url]: withRobotsHeader(url, header) });
      const official = url === notFound;
      assert.equal(code, official ? 1 : 0, report);
      assert.match(report, official ? /1 erreur\(s\), 0 avertissement\(s\)/ : /0 erreur\(s\), 1 avertissement\(s\)/);
      assert.ok(reportLine(report, status, url).endsWith(`X-Robots-Tag pour ${agent} — ${rule} contredit noindex, follow`), report);
    });
  }
}

for (const [header, directive] of [
  ['index', 'index'],
  ['all', 'all'],
  ['all, 360Spider: nosnippet', 'all'],
  ['noindex, indexifembedded', 'indexifembedded'],
  ['noindex, \tInDeX, follow', 'index'],
  ['max-image-preview: none, ALL, Bingbot: nosnippet', 'all'],
]) {
  test(`rejects global X-Robots-Tag ${header} on the 404`, async () => {
    const { code, report } = await observe({ [notFound]: withRobotsHeader(notFound, header) });
    assert.equal(code, 1, report);
    assert.match(report, /1 erreur\(s\), 0 avertissement\(s\)/);
    assert.ok(reportLine(report, 'ERREUR', notFound).includes(`X-Robots-Tag global ${directive} contredit noindex`), report);
  });

  test(`only warns about global X-Robots-Tag ${header} on the mirror`, async () => {
    const url = mirror + '/guide/';
    const { code, report } = await observe({ [url]: withRobotsHeader(url, header) });
    assert.equal(code, 0, report);
    assert.match(report, /0 erreur\(s\), 1 avertissement\(s\)/);
    assert.ok(reportLine(report, 'AVERTISSEMENT', url).includes(`X-Robots-Tag global ${directive} contredit noindex`), report);
  });
}

for (const [fields, directive] of [
  [['Bingbot: nosnippet', 'all'], 'all'],
  [['Bingbot: nosnippet', 'nofollow'], 'nofollow'],
  [['*: none'], 'none'],
  [['*: index'], 'index'],
  [['Bingbot: nosnippet', `${afterImagePreview} *: index`], 'index'],
  [[`Bingbot: ${future} *: index`], 'index'],
  [[`${past}(note): all`], 'all'],
  [['unavailable_after: Mon, 21 Sep (note) 2020(note): all'], 'all'],
  [[`${past} (a) (b) : all`], 'all'],
]) {
  test(`reports possibly global X-Robots-Tag ${directive} on the 404 and mirror (${fields.join(' | ')})`, async (t) => {
    const path = '/guide/';
    const mirrorUrl = mirror + path;
    const body = html({ path, robotsTag: 'noindex, follow' });
    const headerFields = ['Content-Signal', signal];
    const [missingPage, mirrorPage] = await Promise.all([
      separateRobotsFields(t, fields, 'text/html', body, headerFields, 404),
      separateRobotsFields(t, fields, 'text/html', body),
    ]);
    const [official, mirrored] = await Promise.all([
      observe({ [notFound]: missingPage }),
      observe({ [mirrorUrl]: mirrorPage }),
    ]);
    assert.equal(official.code, 1, official.report);
    assert.match(official.report, /1 erreur\(s\), 0 avertissement\(s\)/);
    assert.match(reportLine(official.report, 'ERREUR', notFound), scopeUnverifiable(directive, 'follow'));
    assert.equal(mirrored.code, 0, mirrored.report);
    assert.match(mirrored.report, /0 erreur\(s\), 1 avertissement\(s\)/);
    assert.match(reportLine(mirrored.report, 'AVERTISSEMENT', mirrorUrl), scopeUnverifiable(directive, 'follow'));
  });
}

test('accepts partial and compatible X-Robots-Tag rules on the 404 and mirror', async () => {
  const { code, report } = await observe({
    [notFound]: withRobotsHeader(notFound, 'noindex, Bingbot: nosnippet'),
    [mirror + '/']: withRobotsHeader(mirror + '/', 'follow, Bingbot: nosnippet, noarchive'),
    [mirror + '/guide/']: withRobotsHeader(mirror + '/guide/', 'noindex, follow, max-image-preview: none, Bingbot: nosnippet'),
    [mirror + '/faq/']: withRobotsHeader(mirror + '/faq/', 'googlebot: noarchive, Yandex: noindex'),
    [mirror + '/weapons/']: withRobotsHeader(mirror + '/weapons/', 'noindex, archive.org_bot: nosnippet, Mail.RU_Bot: follow'),
  });
  assert.equal(code, 0, report);
  assert.match(report, /0 erreur\(s\), 0 avertissement\(s\)/);
});

test('accepts a redundant Yandex none alongside complete global exclusions on Contact and the Worker', async () => {
  const { code, report } = await observe({
    [contactUrl]: withRobotsMeta(contactUrl, 'yandex', 'none'),
    [worker + '/api/health']: withRobotsHeader(worker + '/api/health', `${exclusions}, Yandex: none`),
  });
  assert.equal(code, 0, report);
  assert.match(report, /0 erreur\(s\), 0 avertissement\(s\)/);
});

for (const [name, serve, failure] of [
  ['scoped HTML index', (url) => withRobotsMeta(url, 'Bytespider', 'index'),
    /robots HTML pour bytespider — index contredit noindex, follow$/],
  ['scoped HTML indexifembedded', (url) => withRobotsMeta(url, 'Googlebot', 'indexifembedded'),
    /robots HTML pour googlebot — indexifembedded contredit noindex, follow$/],
  ['scoped HTML nofollow', (url) => withRobotsMeta(url, 'googlebot', 'nofollow'),
    /robots HTML pour googlebot — nofollow contredit noindex, follow$/],
  ['scoped HTML none', (url) => withRobotsMeta(url, 'yandex', 'none'),
    /robots HTML pour yandex — none contredit noindex, follow$/],
  ['global HTTP nofollow', (url) => withRobotsHeader(url, 'nofollow'),
    /X-Robots-Tag global nofollow contredit noindex, follow dans le HTML$/],
  ['scoped HTTP none', (url) => withRobotsHeader(url, 'Googlebot: none'),
    /X-Robots-Tag pour googlebot — none contredit noindex, follow$/],
]) {
  test(`detects conflicting ${name} on the 404 and mirror`, async () => {
    const { code, report } = await observe({
      [notFound]: serve(notFound),
      [mirrorGuide]: serve(mirrorGuide),
    });
    assert.equal(code, 1, report);
    assert.match(report, /1 erreur\(s\), 1 avertissement\(s\)/);
    assert.match(reportLine(report, 'ERREUR', notFound), failure);
    assert.match(reportLine(report, 'AVERTISSEMENT', mirrorGuide), failure);
  });
}

test('warns when the mirror serves its home page for Contact', async () => {
  const { code, report } = await observe({ [mirror + '/contact/']: () => fixture(mirror + '/') });
  assert.equal(code, 0, report);
  assert.match(report, /AVERTISSEMENT .*contact\/ .*titre de la page Contact absent/);
  assert.match(report, /1 avertissement\(s\)/);
});

test('reports a missing Contact title even if a foreign title contains the expected words', async () => {
  const withoutTitle = (body) => body.replace(/<title>.*?<\/title>/, '')
    .replace('</body>', '<svg><title>Contact | TankWars</title></svg></body>');
  const mirrorContact = mirror + '/contact/';
  const { code, report } = await observe({
    [contactUrl]: changed(contactUrl, withoutTitle),
    [mirrorContact]: changed(mirrorContact, withoutTitle),
  });
  assert.equal(code, 1, report);
  assert.match(reportLine(report, 'ERREUR', contactUrl), /titre de la page Contact absent/);
  assert.match(reportLine(report, 'AVERTISSEMENT', mirrorContact), /titre de la page Contact absent/);
});

const guideEntry = /^- (\[[^\r\n]+\]\(https:\/\/tankwars-game\.com\/fr\/guide\/\))$/m;
const missingGuide = 'liens llms.txt manquants : ' + site + '/fr/guide/';
const missingTitle = 'titre du jeu absent dans llms.txt';

async function checkLlms(body, diagnostic) {
  assert.notEqual(body, llms);
  const url = site + '/llms.txt';
  const { code, report } = await observe({ [url]: () => reply(body) });
  const verdict = diagnostic ? 'ERREUR' : 'OK';
  assert.equal(code, diagnostic ? 1 : 0, report);
  const line = report.split('\n').find((entry) => entry.startsWith(`${verdict} – ${url} |`));
  assert.ok(line, report);
  if (diagnostic) assert.ok(line.endsWith(' · ' + diagnostic), line);
  assert.ok(report.endsWith(`contrôles, ${diagnostic ? 1 : 0} erreur(s), 0 avertissement(s)`), report);
}

for (const [name, replacement] of [
  ['deleted entry', ''],
  ['comment', '<!-- $& -->'],
  ['multiline comment', '<!--\n$&\n-->'],
  ['HTML error recovery does not end a Markdown comment block', '<!--\n--!>\n$&\n-->'],
  ['comment between label and destination', (entry) => entry.replace('](', ']<!-- brouillon -->(')],
  ['comment inside the URL', (entry) => entry.replace('/fr/guide/', '/fr/<!-- draft -->guide/')],
  ['comment instead of the label', (entry) => entry.replace(/\[.*?\]/, '[<!-- draft -->]')],
  ['comment instead of the list marker space', '-<!-- draft -->$1'],
  ['comment before the list item', '<!-- draft -->$&'],
  ['comment ending before the list item', '<!-- draft\n-->$&'],
  ['preformatted example', '<pre>\n$&\n</pre>'],
  // End the previous list so the indented PRE is a top-level block, not part of its last item.
  ['indented preformatted example', '<!-- end list -->\r\n   <PRE class="example">\r\n\r\n$&\r\n</pRe>'],
  ['script block', '<script type="text/plain">\n$&\n</script>'],
  ['style block', '<style>\n$&\n</style>'],
  ['raw HTML containing a fence and a comment', '<textarea>\n```\n<!--\n$&\n</textarea>'],
  ['HTML table block', '<table>\n$&\n</table>\n'],
  ['escaped closing bracket', `- [Guide\\](${site}/fr/guide/)`],
  ['inline code instead of a link', '- `$1`'],
  ['two links on one line with the same destination', '$& extra $1'],
  ['image', '- !$1'],
  ['backtick fence', '```\n$&\n```'],
  ['tilde fence', '~~~\n$&\n~~~'],
  ['long fence with invalid closers', '````md\n```\n~~~~\n````text\n    ````\n$&\n`````'],
  ['second block after a comment', '~~~\n~~~\n<!-- example -->\n   ```markdown\r\n$&\r\n  ```\t'],
]) {
  test(`rejects a missing llms.txt guide link (${name})`, async () => {
    await checkLlms(llms.replace(guideEntry, replacement), missingGuide);
  });
}

test('ignores the rest of llms.txt after an unclosed fence', async () => {
  const [guide] = llms.match(guideEntry);
  await checkLlms(llms.replace(guideEntry, '') + '\n~~~~md\n' + guide, missingGuide);
});

test('rejects a fenced llms.txt title even with all eight links outside the block', async () => {
  await checkLlms(llms.replace(/^# .+$/m, '~~~\n$&\n~~~'), missingTitle);
});

test('rejects an entirely fenced llms.txt document', async () => {
  await checkLlms('```\n' + llms + '\n```', missingTitle);
});

test('rejects llms.txt served as a preformatted HTML example', async () => {
  await checkLlms('<pre>\n' + llms + '\n</pre>', missingTitle);
});

test('reports all eight missing links when a div turns the llms.txt list into raw HTML', async () => {
  const wrapped = llms.replace('## Links\n\n', '## Links\n\n<div class="links">\n') + '\n</div>';
  assert.ok(wrapped.includes('<div class="links">'));
  await checkLlms(wrapped, 'liens llms.txt manquants : ' + pages.map((path) => site + path).join(', '));
});

test('accepts Markdown after a blank line ends a div block in llms.txt', async () => {
  await checkLlms(llms.replace(guideEntry, '<div>\n\n$&\n\n</div>\n'));
});

test('an unindented llms.txt item ends a pre block nested in the preceding list item', async () => {
  await checkLlms(llms.replace(guideEntry, '   <PRE class="example">\r\n\r\n$&\r\n</pRe>'));
});

test('accepts an escaped bracket inside a properly closed llms.txt link label', async () => {
  await checkLlms(llms.replace(guideEntry, `- [Guide \\] FR](${site}/fr/guide/)`));
});

test('accepts an escaped backslash before the closing bracket in llms.txt', async () => {
  await checkLlms(llms.replace(guideEntry, `- [Guide\\\\](${site}/fr/guide/)`));
});

test('ignores the rest of llms.txt after an unclosed pre block', async () => {
  const [guide] = llms.match(guideEntry);
  await checkLlms(llms.replace(guideEntry, '') + '\n<pre>\n' + guide, missingGuide);
});

test('does not reconstruct the llms.txt title across a comment', async () => {
  await checkLlms(llms.replace(/^# .+$/m, "# Bestter's Tank<!-- draft -->Wars"), missingTitle);
});

test('keeps a complete llms.txt entry with trailing comments after a similarly named tag', async () => {
  await checkLlms(llms.replace(guideEntry, '<prefix>\n\n$& <!-- source --> <!-- verified -->'));
});

test('keeps the visible llms.txt label when a comment contains a closing bracket', async () => {
  await checkLlms(llms.replace(guideEntry, `- [Guide <!-- ] --> FR](${site}/fr/guide/)`));
});

test('ignores literal markers inside HTML examples, comments and fences in llms.txt', async () => {
  const example = [
    '<!-- <pre> -->',
    '~~~html', '<pre>', '~~~',
    '<pre><code>', '$&', '<!--', '```', '</code></pre>',
    '<pre>inline</pre>',
    '$&',
  ].join('\n');
  await checkLlms(llms.replace(guideEntry, example));
});

test('keeps the real llms.txt entry after a fenced copy and ignores markers inside comments and code', async () => {
  const example = [
    '<!--', '```', '-->',
    '~~~md', '$&', '<!--', '   ~~~~ \t',
    '$&',
  ].join('\n');
  await checkLlms(llms.replace(guideEntry, example));
});

test('does not open a fence for inline code, short markers or four spaces of indentation in llms.txt', async () => {
  await checkLlms(llms.replace(guideEntry, '\n    ~~~\n\n~~\n```inline```\n\n$&'));
});

const guideUrl = site + '/guide/';
const frenchGuideUrl = site + '/fr/guide/';
const sitemapUrl = site + '/sitemap.xml';

// Change one thing in a conforming response. A change without effect would prove nothing.
function changed(url, change, headers = {}) {
  return async () => {
    const response = fixture(url);
    const text = await response.text();
    const body = change(text);
    assert.notEqual(body, text);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return new Response(body, response);
  };
}

// The probe ends a failed line with its causes, joined by " / ".
function causes(report, url) {
  return reportLine(report, 'ERREUR', url).split(' · ').at(-1).split(' / ');
}

async function expectCauses(url, response, expected, options) {
  const { code, report } = await observe({ [url]: response }, options);
  assert.equal(code, 1, report);
  assert.deepEqual(causes(report, url), expected, report);
  assert.ok(report.endsWith('Bilan – 29 contrôles, 1 erreur(s), 0 avertissement(s)'), report);
}

async function expectAccepted(url, response, options) {
  const { code, report } = await observe({ [url]: response }, options);
  assert.equal(code, 0, report);
  assert.ok(report.endsWith('Bilan – 29 contrôles, 0 erreur(s), 0 avertissement(s)'), report);
}

const allAlternates = /\s*<(?:xhtml:)?link rel="alternate"[^>]*>/g;
const alternate = (lang) => new RegExp(`<(?:xhtml:)?link rel="alternate" hreflang="${lang}"[^>]*>`);
const allJsonLd = /<script type="application\/ld\+json">.*?<\/script>/g;
const withoutAlternates = (text) => text.replace(allAlternates, '');
const withoutJsonLd = (text) => text.replace(allJsonLd, '');
const missingAlternates = (source, url) => `variantes ${source} divergentes pour ${url} (manquantes : en, fr, x-default)`;
const forbiddenSnippet = (rules, source) => `extrait interdit pour Google (${rules} dans ${source})`;
const uncertainSnippet = (rules, source) =>
  `extrait invérifiable pour Google (${rules} présent dans ${source} avec une portée incertaine)`;

function sitemapEntry(url, change) {
  return (xml) => xml.replace(/<url>[\s\S]*?<\/url>/g, (entry) => entry.includes(`<loc>${url}</loc>`) ? change(entry) : entry);
}

const lastmod = (value) => (entry) => entry.replace(/(<lastmod>)[^<]*/, '$1' + value);
const december21 = Date.parse('2026-12-21T12:00:00Z');

for (const [name, url, response, expected] of [
  ['nosnippet in HTTP', guideUrl, withRobotsHeader(guideUrl, 'nosnippet'), [forbiddenSnippet('nosnippet', 'X-Robots-Tag')]],
  ['a zero snippet length in HTTP', guideUrl, withRobotsHeader(guideUrl, 'max-snippet:0'),
    [forbiddenSnippet('max-snippet:0', 'X-Robots-Tag')]],
  ['missing HTML variants', guideUrl, changed(guideUrl, withoutAlternates), [missingAlternates('HTML', guideUrl)]],
  ['missing structured data', guideUrl, changed(guideUrl, withoutJsonLd), ['JSON-LD absent (attendu HowTo, BreadcrumbList)']],
  ['missing sitemap variants', sitemapUrl, changed(sitemapUrl, withoutAlternates),
    pages.map((path) => missingAlternates('du sitemap', site + path))],
  ['a sitemap date in 2099', sitemapUrl, changed(sitemapUrl, sitemapEntry(guideUrl, lastmod('2099-01-01'))),
    [`lastmod dans le futur pour ${guideUrl} (observé 2099-01-01, contrôle du 2026-12-21 UTC)`]],
]) {
  test('rejects a published page or sitemap with ' + name, async () => {
    await expectCauses(url, response, expected, { now: december21 });
  });
}

for (const [name, response, expected] of [
  ['robots meta', withRobotsMeta(guideUrl, 'robots', 'nosnippet'), forbiddenSnippet('nosnippet', 'le HTML')],
  ['robots meta in the body', withRobotsMeta(guideUrl, 'robots', 'nosnippet', 'body'), forbiddenSnippet('nosnippet', 'le HTML')],
  ['Googlebot meta', withRobotsMeta(guideUrl, 'Googlebot', 'max-snippet:0'), forbiddenSnippet('max-snippet:0', 'le HTML')],
  ['Googlebot header', withRobotsHeader(guideUrl, 'Googlebot: nosnippet'), forbiddenSnippet('nosnippet', 'X-Robots-Tag')],
  ['case and spaces', withRobotsHeader(guideUrl, ' GOOGLEBOT : MAX-Snippet : 0 , NoSnippet '),
    forbiddenSnippet('max-snippet:0, nosnippet', 'X-Robots-Tag')],
  ['an explicit sign and leading zeros', withRobotsMeta(guideUrl, 'robots', 'max-snippet: +00'), forbiddenSnippet('max-snippet:0', 'le HTML')],
  ['a rule after a date', withRobotsHeader(guideUrl, 'unavailable_after: 2099-01-01 max-snippet:0'),
    forbiddenSnippet('max-snippet:0', 'X-Robots-Tag')],
  // Whether it continues the Googlebot list or starts a global field, the rule applies to Google.
  ['a continuation of the Googlebot list', withRobotsHeader(guideUrl, 'Googlebot: noarchive, nosnippet'),
    forbiddenSnippet('nosnippet', 'X-Robots-Tag')],
  ['a global rule before a Googlebot permission', withRobotsHeader(guideUrl, 'nosnippet, googlebot: max-snippet:-1'),
    forbiddenSnippet('nosnippet', 'X-Robots-Tag')],
  ['a global meta with a Googlebot permission', changed(guideUrl, (body) => body.replace('</head>',
    '<meta name="robots" content="max-snippet:0"><meta name="googlebot" content="max-snippet:-1"></head>')),
  forbiddenSnippet('max-snippet:0', 'le HTML')],
  ['two contradictory lengths', withRobotsHeader(guideUrl, 'max-snippet:0, max-snippet:160'),
    forbiddenSnippet('max-snippet:0', 'X-Robots-Tag')],
  ['a merged field after Bingbot', withRobotsHeader(guideUrl, 'Bingbot: noarchive, nosnippet'), uncertainSnippet('nosnippet', 'X-Robots-Tag')],
  ['a zero length after Bingbot', withRobotsHeader(guideUrl, 'Bingbot: noarchive, max-snippet:0'),
    uncertainSnippet('max-snippet:0', 'X-Robots-Tag')],
  ['the unsupported wildcard prefix', withRobotsHeader(guideUrl, '*: nosnippet'), uncertainSnippet('nosnippet', 'X-Robots-Tag')],
  ['a malformed crawler name', withRobotsHeader(guideUrl, 'Googlebot/2.1: max-snippet:0'), uncertainSnippet('max-snippet:0', 'X-Robots-Tag')],
  ['a zero that may be a crawler prefix', withRobotsHeader(guideUrl, 'max-snippet: 0: noarchive'),
    uncertainSnippet('max-snippet:0', 'X-Robots-Tag')],
  ['a Googlebot zero that may be a crawler prefix', withRobotsHeader(guideUrl, 'Googlebot: max-snippet: 0 : noarchive'),
    uncertainSnippet('max-snippet:0', 'X-Robots-Tag')],
  ['an HTML zero followed by a colon', withRobotsMeta(guideUrl, 'robots', 'max-snippet: 0: noarchive'),
    uncertainSnippet('max-snippet:0', 'le HTML')],
  ['a rule instead of a snippet length', withRobotsHeader(guideUrl, 'max-snippet: nosnippet'), uncertainSnippet('nosnippet', 'X-Robots-Tag')],
  ['a rule instead of a Googlebot snippet length in HTTP', withRobotsHeader(guideUrl, 'Googlebot: max-snippet: nosnippet'),
    uncertainSnippet('nosnippet', 'X-Robots-Tag')],
  ['a rule instead of a Googlebot snippet length in HTML', withRobotsMeta(guideUrl, 'googlebot', 'max-snippet: nosnippet'),
    uncertainSnippet('nosnippet', 'le HTML')],
  ['an explicit Googlebot prefix after a missing length', withRobotsHeader(guideUrl, 'max-snippet: Googlebot: nosnippet'),
    forbiddenSnippet('nosnippet', 'X-Robots-Tag')],
]) {
  test('reports a snippet restriction for Google with ' + name, async () => {
    await expectCauses(guideUrl, response, [expected]);
  });
}

test('reports a snippet rule of uncertain scope in fields that Fetch merges', async (t) => {
  const response = await separateRobotsFields(t, ['Bingbot: noarchive', 'nosnippet'], 'text/html', html({ path: '/guide/' }),
    ['Content-Signal', signal]);
  await expectCauses(guideUrl, response, [uncertainSnippet('nosnippet', 'X-Robots-Tag')]);
});

test('reports a certain and an uncertain snippet restriction separately', async () => {
  await expectCauses(guideUrl, withRobotsHeader(guideUrl, 'nosnippet, Bingbot: noarchive, max-snippet:0'),
    [forbiddenSnippet('nosnippet', 'X-Robots-Tag'), uncertainSnippet('max-snippet:0', 'X-Robots-Tag')]);
});

test('leaves a zero snippet length out of the exclusions observed on the Worker', async () => {
  await expectCauses(worker + '/api/health', withRobotsHeader(worker + '/api/health', 'max-snippet:0, noindex, max-snippet: 0: all'), [
    'X-Robots-Tag attendu noindex, nofollow; observé noindex (portée globale invérifiable après un préfixe)',
  ]);
});

for (const [agent, rule] of [
  ['Bingbot', 'nosnippet'], ['Bingbot', 'max-snippet:0'], ['Googlebot-News', 'nosnippet'], ['GPTBot', 'max-snippet: 0'],
  // Whatever the zero means here, neither reading concerns Google.
  ['Bingbot', 'max-snippet: 0: noarchive'],
  ['robots', 'max-snippet:-1'], ['robots', 'max-snippet: 160'], ['robots', 'max-snippet: 08'], ['Googlebot', 'max-snippet:-1'],
  ['robots', 'max-snippet:'], ['robots', 'max-snippet: aucun'], ['robots', 'max-snippet: 0px'],
  ['robots', 'max-image-preview: none, max-video-preview: 0'],
]) {
  test(`accepts ${rule} for ${agent} in HTML and HTTP`, async () => {
    await expectAccepted(guideUrl, withRobotsMeta(guideUrl, agent, rule));
    await expectAccepted(guideUrl, withRobotsHeader(guideUrl, agent === 'robots' ? rule : `${agent}: ${rule}`));
  });
}

for (const [source, url, edit] of [
  ['HTML', guideUrl, (change) => change],
  ['du sitemap', sitemapUrl, (change) => sitemapEntry(guideUrl, change)],
]) {
  const link = (lang, href) => (tag) => tag.replace(/hreflang="[^"]*" href="[^"]*"/, `hreflang="${lang}" href="${href}"`);
  for (const [name, change, details] of [
    ['a missing variant', (text) => text.replace(alternate('fr'), ''), 'manquantes : fr'],
    ['a duplicate variant', (text) => text.replace(alternate('fr'), '$&$&'), 'en double : fr'],
    ['an unexpected language', (text) => text.replace(alternate('fr'), (tag) => tag + link('de', site + '/de/guide/')(tag)),
      'inattendues : "de"'],
    ['spaces around a language', (text) => text.replace(alternate('fr'), link(' fr ', frenchGuideUrl)),
      'manquantes : fr ; inattendues : " fr "'],
    ['a variant of another page', (text) => text.replace(alternate('fr'), link('fr', site + '/fr/faq/')),
      `mal ciblées : fr → "${site}/fr/faq/" au lieu de ${frenchGuideUrl}`],
    ['x-default in French', (text) => text.replace(alternate('x-default'), link('x-default', frenchGuideUrl)),
      `mal ciblées : x-default → "${frenchGuideUrl}" au lieu de ${guideUrl}`],
    ['a relative target', (text) => text.replace(alternate('fr'), link('fr', '/fr/guide/')),
      `mal ciblées : fr → "/fr/guide/" au lieu de ${frenchGuideUrl}`],
    ['no target', (text) => text.replace(alternate('en'), (tag) => tag.replace(/ href="[^"]*"/, '')),
      `mal ciblées : en → sans URL au lieu de ${guideUrl}`],
    ['several defects', (text) => text.replace(alternate('fr'), '').replace(alternate('en'), (tag) => tag + link('en', site + '/')(tag)),
      `manquantes : fr ; en double : en ; mal ciblées : en → "${site}/" au lieu de ${guideUrl}`],
  ]) {
    test(`reports ${name} among the language variants (${source})`, async () => {
      await expectCauses(url, changed(url, edit(change)), [`variantes ${source} divergentes pour ${guideUrl} (${details})`]);
    });
  }

  test(`accepts another order and case for the language variants (${source})`, async () => {
    await expectAccepted(url, changed(url, edit((text) => text.replace(alternate('en'), '')
      .replace(alternate('x-default'), (tag) => link('X-Default', guideUrl)(tag) + link('EN', guideUrl)(tag)))));
  });
}

test('reads HTML variants from the head only and ignores navigation links', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</body>',
    '<a rel="alternate" hreflang="de" href="/de/">Deutsch</a><link rel="alternate" hreflang="de" href="/de/"></body>')));
  await expectCauses(guideUrl, changed(guideUrl, (body) => withoutAlternates(body).replace('</body>', alternateLinks('/guide/') + '</body>')),
    [missingAlternates('HTML', guideUrl)]);
});

test('ignores HTML variants in head noscript while keeping live links', async () => {
  const links = alternateLinks('/guide/');
  const fallback = `<noscript>${links}</noscript>`;
  await expectCauses(guideUrl, changed(guideUrl, (body) => withoutAlternates(body).replace('</head>', fallback + '</head>')),
    [missingAlternates('HTML', guideUrl)]);
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</head>', fallback + '</head>')));
});

test('keeps live head links after block markup in noscript and ignores fallback robots tags', async () => {
  const fallback = '<noscript><div>Fallback</div><meta name="robots" content="noindex"></noscript>';
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('<head>', '<head>' + fallback)
    .replace('</body>', '<noscript><meta name="googlebot" content="nosnippet"></noscript></body>')));
});

test('ignores fallback canonicals but still reads live meta tags in the body', async () => {
  const fallback = changed(guideUrl, (body) => body.replace(/<link rel="canonical"[^>]*>/, '<noscript>$&</noscript>')
    .replace('</body>', '<meta name="robots" content="nosnippet"></body>'));
  await expectCauses(guideUrl, fallback, [`canonique absente ou divergente (attendu ${guideUrl})`, forbiddenSnippet('nosnippet', 'le HTML')]);
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</head>',
    '<noscript><link rel="canonical" href="/"><meta name="robots" content="noindex"></noscript></head>')));
});

test('does not certify required robots directives supplied only in noscript', async () => {
  const fallback = (body) => body.replace(/<meta [^>]+name="robots">/, '<noscript>$&</noscript>');
  const { code, report } = await observe({
    [notFound]: changed(notFound, fallback),
    [mirrorGuide]: changed(mirrorGuide, fallback),
  });
  assert.equal(code, 1, report);
  assert.match(reportLine(report, 'ERREUR', notFound), /robots HTML attendu noindex, follow; observé absent/);
  assert.match(reportLine(report, 'AVERTISSEMENT', mirrorGuide), /robots HTML attendu noindex, follow; observé absent/);
});

test('reads HTML rel tokens case-insensitively and skips template contents', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body
    .replace('rel="canonical"', 'rel="other\tCaNoNiCaL"')
    .replace('rel="alternate"', 'rel="ALTERNATE other"')
    .replace('</head>', '<template><link rel="canonical" href="/"><meta name="robots" content="none"></template></head>')));
});

for (const [name, change, details] of [
  ['on the only link of a language', (tag) => tag.replace('<link', '<link media="print"'), 'manquantes : fr ; avec un attribut media : fr'],
  ['without a value', (tag) => tag.replace('<link', '<link MEDIA'), 'manquantes : fr ; avec un attribut media : fr'],
  ['beside a valid link', (tag) => tag + tag.replace('<link', '<link media="print"'), 'avec un attribut media : fr'],
  ['on an unexpected language', (tag) => tag + tag.replace('hreflang="fr"', 'hreflang="de" media="print"'), 'avec un attribut media : "de"'],
]) {
  test('rejects a media attribute on HTML language variants ' + name, async () => {
    await expectCauses(guideUrl, changed(guideUrl, (body) => body.replace(alternate('fr'), change)),
      [`variantes HTML divergentes pour ${guideUrl} (${details})`]);
  });
}

test('accepts a media attribute on an alternate link without a language', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</head>',
    '<link rel="alternate" media="print" href="/guide/print/"></head>')));
});

test('counts only alternate links among the sitemap variants', async () => {
  const change = sitemapEntry(guideUrl, (entry) => entry.replace(alternate('fr'), (tag) => tag.replace('alternate', 'canonical')));
  await expectCauses(sitemapUrl, changed(sitemapUrl, change), [`variantes du sitemap divergentes pour ${guideUrl} (manquantes : fr)`]);
});

test('uses only XML whitespace to separate link relations in the sitemap', async () => {
  const withRelation = (relation) => changed(sitemapUrl,
    sitemapEntry(guideUrl, (entry) => entry.replace(alternate('fr'), (tag) => tag.replace('alternate', relation))));
  await expectAccepted(sitemapUrl, withRelation('canonical&#x9;&#xA;&#xD; alternate'));
  await expectCauses(sitemapUrl, withRelation('canonical&#xA0;alternate'),
    [`variantes du sitemap divergentes pour ${guideUrl} (manquantes : fr)`]);
});

test('requires the XHTML namespace on sitemap variants', async () => {
  await expectCauses(sitemapUrl, changed(sitemapUrl, (xml) => xml.replace('http://www.w3.org/1999/xhtml', 'http://www.w3.org/1999/html')),
    pages.map((path) => missingAlternates('du sitemap', site + path)));
});

for (const [name, link, details] of [
  ['a contradictory target', '</guide/>; rel="alternate"; hreflang="fr"', `mal ciblées : fr → "${guideUrl}" au lieu de ${frenchGuideUrl}`],
  ['an unexpected language', '</icon>; rel=preload, </de/>; hreflang=de; rel=Alternate', 'inattendues : "de"'],
  ['one wrong language among several on a link', '</guide/>; rel=alternate; hreflang=en; hreflang=fr',
    `mal ciblées : fr → "${guideUrl}" au lieu de ${frenchGuideUrl}`],
  ['a space before a language', '</fr/guide/>; rel=alternate; hreflang=" fr"', 'inattendues : " fr"'],
  ['an empty quoted hreflang', '</fr/guide/>; rel=alternate; hreflang=""', 'inattendues : ""'],
  ['an empty unquoted hreflang', '</fr/guide/>; rel=alternate; hreflang=', 'inattendues : ""'],
  ['a bare hreflang', '</fr/guide/>; rel=alternate; hreflang', 'inattendues : ""'],
  ['a bare hreflang beside a valid one', '</fr/guide/>; HREFLANG; rel=alternate; hreflang=fr', 'inattendues : ""'],
  ['a malformed target', '/fr/guide/; rel=alternate; hreflang=fr', `mal ciblées : fr → sans URL au lieu de ${frenchGuideUrl}`],
  ['a bare first anchor', '</not-fr/>; rel=alternate; hreflang=fr; anchor; anchor="/other/"',
    `mal ciblées : fr → "${site}/not-fr/" au lieu de ${frenchGuideUrl}`],
  ['an empty unquoted first anchor', '</not-fr/>; rel=alternate; hreflang=fr; anchor=; anchor="/other/"',
    `mal ciblées : fr → "${site}/not-fr/" au lieu de ${frenchGuideUrl}`],
]) {
  test('reports HTTP Link variants with ' + name, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, link), [`variantes HTTP Link divergentes pour ${guideUrl} (${details})`]);
  });
}

test('reports canonicals and variants whose Link target can only resolve after URL repair', async () => {
  for (const link of [
    '< /guide/ >; rel=canonical, <https://tankwars-game.com\\fr/guide/>; rel=alternate; hreflang=fr',
    '<https:/guide/>; rel=canonical, <https:///tankwars-game.com/fr/guide/>; rel=alternate; hreflang=fr',
    '</[part]/../guide/>; rel=canonical, </fr/[part]/../guide/>; rel=alternate; hreflang=fr',
    '</guide/?x=[1]>; rel=canonical, </fr/guide/#[part]>; rel=alternate; hreflang=fr',
    '</guide/#a#b>; rel=canonical, <https://[part]@tankwars-game.com/fr/guide/>; rel=alternate; hreflang=fr',
    '<:guide/>; rel=canonical, <:fr/guide/>; rel=alternate; hreflang=fr',
    '<///tankwars-game.com/guide/>; rel=canonical, <////tankwars-game.com/fr/guide/>; rel=alternate; hreflang=fr',
  ]) {
    await expectCauses(guideUrl, () => withLink(guideUrl, link), [
      `canonique HTTP divergente (attendu ${guideUrl})`,
      `variantes HTTP Link divergentes pour ${guideUrl} (mal ciblées : fr → sans URL au lieu de ${frenchGuideUrl})`,
    ]);
  }
});

test('accepts percent-encoded brackets, colons after the first segment and IPv6 literals in HTTP Link URIs', async () => {
  for (const link of [
    '</fr/%5Bpart%5D/../guide/>; rel=alternate; hreflang=fr',
    '<./a:b/../../fr/guide/>; rel=alternate; hreflang=fr',
    '</faq/>; rel=canonical; anchor="https://[2001:db8::1]:443/other/"',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
});

test('accepts HTTP Link references that name their host and inherit the scheme of the page', async () => {
  for (const link of [
    '<//tankwars-game.com/guide/>; rel=canonical, <//tankwars-game.com/fr/guide/>; rel=alternate; hreflang=fr',
    '</faq/>; rel=canonical; anchor="//tankwars-game.com/other/"',
    '</faq/>; rel=canonical; anchor="//user@tankwars-game.com:443/other/"',
    // Unlike http and https, the file scheme allows an empty host.
    '</faq/>; rel=canonical; anchor="file:///other/"',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
  await expectCauses(guideUrl, () => withLink(guideUrl, '</faq/>; rel=canonical; anchor="//tankwars-game.com/guide/"'),
    [`canonique HTTP divergente (attendu ${guideUrl})`]);
});

test('uses only HTTP whitespace to separate quoted Link relations', async () => {
  await expectAccepted(guideUrl, () => withLink(guideUrl, '</faq/>; rel="canonical\u00a0other", </not-fr/>; rel="alternate\u00a0other"; hreflang=fr'));
  await expectCauses(guideUrl, () => withLink(guideUrl, '</faq/>; rel="canonical\tother"'), [`canonique HTTP divergente (attendu ${guideUrl})`]);
});

test('accepts compatible HTTP Link variants, even partial, relative, quoted or for another context', async () => {
  for (const link of [
    '</fr/guide/>; rel=alternate; hreflang=fr',
    `<${guideUrl}>; title="a, b; hreflang=de"; REL="alternate"; HREFLANG="X-Default", <../fr/guide/>; rel="alternate"; hreflang="fr"`,
    '</de/>; rel=alternate; hreflang=de; anchor="/other/"',
    '</de/>; rel=alternate; hreflang=; anchor="/other/"',
    '</de/>; rel=alternate; hreflang=de; anchor="/other/"; anchor',
    '</fr/guide/>; rel=alternate; hreflang=fr; anchor; anchor="/other/"',
    '</guide/>; rel=canonical; hreflang',
    '</guide.md>; rel=alternate; type="text/markdown"',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
});

const malformedLink = (link) => `en-tête HTTP Link mal formé (point-virgule manquant dans ${JSON.stringify(link)})`;
const nonHttpSpace = (place, parameter, link) => `en-tête HTTP Link mal formé (espacement non HTTP ${place} pour ${parameter} dans ${JSON.stringify(link)})`;
const nonHttpBoundary = (link) => `en-tête HTTP Link mal formé (espacement non HTTP après la cible ou une valeur dans ${JSON.stringify(link)})`;
const invalidLinkToken = (parameter, link) => `en-tête HTTP Link mal formé (valeur non citée invalide pour ${parameter} dans ${JSON.stringify(link)})`;

test('warns only about malformed relations and canonicals on the mirror', async () => {
  const fused = '</faq/>; rel=canonicalanchor=/other/';
  const missing = `<${guideUrl}>; title="Guide" rel=canonical`;
  for (const [link, cause] of [[fused, invalidLinkToken('rel', fused)], [missing, malformedLink(missing)]]) {
    const { code, report } = await observe({ [mirrorGuide]: () => withLink(mirrorGuide, link) });
    assert.equal(code, 0, report);
    assert.ok(reportLine(report, 'AVERTISSEMENT', mirrorGuide).endsWith(' · ' + cause), report);
  }
  for (const link of [
    '</de/>; rel=alternate hreflang=de', '</de/>; rel=alternate; hreflang=defoo=bar',
    '</faq/>; rel=canonicalanchor=/other/; anchor="/other/"',
  ]) await expectAccepted(mirrorGuide, () => withLink(mirrorGuide, link));
});

test('uses a bare first anchor for HTTP canonical validation', async () => {
  await expectCauses(guideUrl, () => withLink(guideUrl, '</faq/>; rel=canonical; anchor; anchor="/other/"'),
    [`canonique HTTP divergente (attendu ${guideUrl})`]);
});

const invalidLinkAnchor = (link) => `en-tête HTTP Link invérifiable (paramètre anchor invalide dans ${JSON.stringify(link)})`;

for (const link of [
  '</faq/>; rel=canonical; anchor=. crossorigin',
  '</faq/>; rel=canonical; anchor=.\u00a0',
  '</faq/>; rel=alternate; hreflang=fr; anchor=. crossorigin',
  '</faq/>; ANCHOR=.\u00a0; rel=alternate; hreflang=fr',
  '</faq/>; anchor=.\tother; anchor="/other/"; rel="canonical alternate"; hreflang=fr',
  '</faq/>; rel=canonical; anchor=.crossorigin=anonymous',
  '</faq/>; anchor=other rel="canonical"',
  '</faq/>; anchor=other title="x"; rel="canonical"',
  '</faq/>; rel="canonical"; anchor=other title="x"',
  '</faq/>; rel=canonical; anchor="https://["',
  '</faq/>; rel=canonical; anchor=". crossorigin"',
  '</faq/>; rel=canonical; anchor=" ."',
  '</faq/>; rel=canonical; anchor="/other/%GG"',
  '</faq/>; rel=canonical; anchor="/other/[part]/../"',
  '</faq/>; rel=canonical; anchor="https:/other/"',
  '</faq/>; rel=canonical; anchor="https:///other.example/"',
  '</faq/>; rel=canonical; anchor="///tankwars-game.com/other/"',
  '</faq/>; rel=canonical; anchor="////tankwars-game.com/other/"',
  '</faq/>; rel=canonical; anchor="//:443/other/"',
  '</faq/>; rel=alternate; hreflang=fr; anchor="//user@/other/"',
  '</faq/>; rel=canonical; anchor\u00a0="/other/"',
  '</faq/>; rel=canonical;\u00a0anchor="/other/"',
  '</faq/>; rel=canonical; \u00a0ANCHOR \u00a0= other; anchor="/other/"',
  '</faq/>; rel=alternate; hreflang=fr; anchor\u00a0="/other/"',
]) {
  test('reports an unverifiable HTTP Link anchor in ' + link, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, link), [invalidLinkAnchor(link)]);
  });
}

test('keeps independent HTTP Link diagnostics beside an invalid anchor', async () => {
  const link = '</faq/>; rel=alternate; hreflang=fr; anchor=. crossorigin';
  await expectCauses(guideUrl, () => withLink(guideUrl, `${link}, ${link}, </faq/>; rel=canonical`),
    [`canonique HTTP divergente (attendu ${guideUrl})`, invalidLinkAnchor(link)]);
});

test('keeps independent HTTP Link diagnostics beside non-HTTP whitespace around an anchor', async () => {
  for (const anchor of ['anchor\u00a0="/other/"', '\u00a0anchor="/other/"']) {
    const link = '</not-fr/>; rel=alternate; hreflang=fr;' + anchor;
    await expectCauses(guideUrl, () => withLink(guideUrl, `${link}, </faq/>; rel=canonical, </de/>; rel=alternate; hreflang=de`), [
      `canonique HTTP divergente (attendu ${guideUrl})`, invalidLinkAnchor(link),
      `variantes HTTP Link divergentes pour ${guideUrl} (inattendues : "de")`,
    ]);
  }
});

test('still checks a link whose misspaced anchor names the page itself', async () => {
  for (const [anchor, place] of [['anchor\u00a0="./"', 'avant ='], ['\u00a0anchor="./"', 'avant le nom']]) {
    const canonical = '</faq/>; rel=canonical;' + anchor;
    await expectCauses(guideUrl, () => withLink(guideUrl, canonical),
      [`canonique HTTP divergente (attendu ${guideUrl})`, nonHttpSpace(place, 'anchor', canonical)]);
    const alternate = '</fr/guide/>; rel=alternate; hreflang=fr;' + anchor;
    await expectCauses(guideUrl, () => withLink(guideUrl, alternate), [nonHttpSpace(place, 'anchor', alternate)]);
  }
});

test('keeps an unreadable relation diagnostic even when the anchor is also invalid', async () => {
  const link = '</faq/>; rel=canonicalhreflang=fr; anchor=. crossorigin';
  await expectCauses(guideUrl, () => withLink(guideUrl, link),
    [`en-tête HTTP Link mal formé (valeur non citée invalide pour rel dans ${JSON.stringify(link)})`]);
});

test('warns about an invalid HTTP Link anchor only for a canonical on the mirror', async () => {
  const link = '</faq/>; rel=canonical; anchor=. crossorigin';
  const { code, report } = await observe({ [mirrorGuide]: () => withLink(mirrorGuide, link) });
  assert.equal(code, 0, report);
  assert.ok(reportLine(report, 'AVERTISSEMENT', mirrorGuide).endsWith(' · ' + invalidLinkAnchor(link)), report);
  await expectAccepted(mirrorGuide, () => withLink(mirrorGuide, '</faq/>; rel=alternate; hreflang=fr; anchor=. crossorigin'));
  await expectAccepted(mirrorGuide, () => withLink(mirrorGuide, '</faq/>; rel=alternate;\u00a0hreflang=fr; anchor\u00a0="./"'));
});

test('filters HTTP Link anchors only by the first value and the checked relations', async () => {
  for (const link of [
    '</faq/>; rel=canonical; anchor=other; anchor=. crossorigin',
    '</faq/>; rel=alternate; hreflang=fr; anchor="../other/?x=a%20b#section"',
    '</faq/>; rel=preload; anchor=. crossorigin',
    '</faq/>; rel=alternate; anchor=. crossorigin',
    '</faq/>; rel=preload; anchor\u00a0="/other/"',
    '</faq/>; rel=preload;\u00a0anchor="./"',
    '</faq/>; rel=canonical; anchor="/other/"; anchor\u00a0="./"',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
  for (const anchor of ['.\t; crossorigin', '"./"', '""; anchor=. crossorigin']) {
    await expectCauses(guideUrl, () => withLink(guideUrl, '</faq/>; rel=canonical; anchor=' + anchor),
      [`canonique HTTP divergente (attendu ${guideUrl})`]);
  }
});

for (const [parameter, link] of [
  ['rel', '<https://example.com/not-fr/>;rel=alternatehreflang=fr'],
  ['hreflang', '<https://example.com/not-fr/>;hreflang=frrel=alternate'],
]) {
  test('rejects a fused parameter within an unquoted ' + parameter, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, link), [invalidLinkToken(parameter, link)]);
  });
}

test('reports non-HTTP whitespace before an empty hreflang value', async () => {
  const link = '</fr/guide/>; rel=alternate; hreflang\u00a0=';
  await expectCauses(guideUrl, () => withLink(guideUrl, link), [
    `en-tête HTTP Link mal formé (espacement non HTTP avant = pour hreflang dans ${JSON.stringify(link)})`,
    `variantes HTTP Link divergentes pour ${guideUrl} (inattendues : "")`,
  ]);
});

for (const [name, parameter, link, extra] of [
  ['before the semicolon', 'rel', '</fr/guide/>;rel=alternate\u00a0;hreflang=fr'],
  ['after the equals sign', 'rel', '</fr/guide/>;rel=\u00a0alternate;hreflang=fr'],
  ['before an extension parameter', 'hreflang', '</fr/guide/>;rel=alternate;hreflang=fr\u00a0;title="Example"', 'fr\u00a0'],
  ['at the end of the header', 'hreflang', '</fr/guide/>;rel=alternate;hreflang=fr\u00a0', 'fr\u00a0'],
]) {
  test(`rejects a non-breaking space in an unquoted ${parameter} ${name}`, async () => {
    const causes = [invalidLinkToken(parameter, link)];
    if (extra !== undefined) causes.push(`variantes HTTP Link divergentes pour ${guideUrl} (inattendues : ${JSON.stringify(extra)})`);
    await expectCauses(guideUrl, () => withLink(guideUrl, link), causes);
  });
}

test('accepts HTTP whitespace around Link tokens and non-breaking spaces within quoted titles', async () => {
  await expectAccepted(guideUrl, () => withLink(guideUrl, '</fr/guide/> \t; rel \t=\talternate \t; hreflang\t=fr \t; title="A\u00a0B"'));
});

for (const [parameter, link] of [
  ['rel', '</not-fr/>; REL \u00a0\t="alternate"; hreflang=fr'],
  ['hreflang', '</not-fr/>; rel=alternate; HREFLANG\u00a0=fr'],
]) {
  test(`keeps a divergent HTTP Link target readable despite non-HTTP whitespace before ${parameter}=`, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, link), [
      `en-tête HTTP Link mal formé (espacement non HTTP avant = pour ${parameter} dans ${JSON.stringify(link)})`,
      `variantes HTTP Link divergentes pour ${guideUrl} (mal ciblées : fr → "${site}/not-fr/" au lieu de ${frenchGuideUrl})`,
    ]);
  });
}

test('reads a Link parameter after a long run of HTTP whitespace within the probe budget', async () => {
  const spaces = ' \t'.repeat(40_000);
  const link = `</faq/>; title=a${spaces}b; rel=canonical`;
  const start = performance.now();
  await expectCauses(guideUrl, () => withLink(guideUrl, link), [`canonique HTTP divergente (attendu ${guideUrl})`]);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 6_000, 'Parsing Link whitespace took ' + elapsed + ' ms');
});

test('rejects an unquoted hreflang followed by another parameter without a semicolon', async () => {
  const link = '</fr/guide/>; rel=alternate; hreflang=fr title="x"';
  await expectCauses(guideUrl, () => withLink(guideUrl, link), [malformedLink(link)]);
});

test('keeps the earlier Link boundary error ahead of a later fused hreflang', async () => {
  const link = '</fr/guide/>; rel="alternate"\u00a0; hreflang=fr title="x"';
  await expectCauses(guideUrl, () => withLink(guideUrl, link), [
    `en-tête HTTP Link mal formé (espacement non HTTP après la cible ou une valeur dans ${JSON.stringify(link)})`,
  ]);
});

for (const [parameter, parameters] of [
  ['rel', ';\u00a0rel=alternate; hreflang=fr'], ['rel', '; hreflang=fr; \u00a0\tREL="alternate"'],
  ['hreflang', '; rel=alternate;\u00a0hreflang=fr'],
]) {
  test(`rejects non-HTTP whitespace before a Link parameter name in ${JSON.stringify(parameters)}`, async () => {
    const valid = '</fr/guide/>' + parameters;
    await expectCauses(guideUrl, () => withLink(guideUrl, valid), [nonHttpSpace('avant le nom', parameter, valid)]);
    const divergent = '</not-fr/>' + parameters;
    await expectCauses(guideUrl, () => withLink(guideUrl, divergent), [
      nonHttpSpace('avant le nom', parameter, divergent),
      `variantes HTTP Link divergentes pour ${guideUrl} (mal ciblées : fr → "${site}/not-fr/" au lieu de ${frenchGuideUrl})`,
    ]);
  });
}

// RFC 8288, appendix B.3, only skips spaces and tabs before ";" and stops at anything else.
test('rejects non-HTTP whitespace after a Link target or a quoted value', async () => {
  for (const link of [
    '</fr/guide/>\u00a0; rel=alternate; hreflang=fr', '</fr/guide/>; rel="alternate" \u00a0; hreflang=fr',
    '</fr/guide/>; title="Guide"\u00a0; rel=alternate; hreflang=fr', '</fr/guide/>; rel="alternate"; hreflang="fr"\u00a0',
  ]) await expectCauses(guideUrl, () => withLink(guideUrl, link), [nonHttpBoundary(link)]);
  // The anchor is lost to such a reader, which leaves the canonical on the page itself.
  const hidden = '</faq/>; rel="canonical"\u00a0; anchor="/other/"';
  await expectCauses(guideUrl, () => withLink(guideUrl, hidden),
    [`canonique HTTP divergente (attendu ${guideUrl})`, nonHttpBoundary(hidden)]);
});

test('ignores non-HTTP whitespace around Link parameters and relations that the probe does not check', async () => {
  for (const link of [
    '</fr/guide/>; rel=alternate; hreflang=fr;\u00a0title\u00a0="Guide"', '</icon>\u00a0; rel="preload"\u00a0; as=image',
    '</faq/>; rel=canonical; crossorigin\u00a0; anchor="/other/"',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
});

test('reports a divergent HTTP Link variant with a correctly separated hreflang', async () => {
  const link = '<https://example.com/not-fr/>;rel=alternate;hreflang=fr';
  await expectCauses(guideUrl, () => withLink(guideUrl, link),
    [`variantes HTTP Link divergentes pour ${guideUrl} (mal ciblées : fr → "https://example.com/not-fr/" au lieu de ${frenchGuideUrl})`]);
});

test('accepts an equals sign within a quoted Link title', async () => {
  await expectAccepted(guideUrl, () => withLink(guideUrl, '</fr/guide/>;rel=alternate;hreflang=fr;title="A=B"'));
});

// RFC 8288, appendix B.3, stops reading a link at its first missing ";". The probe reads on to name the hidden variant.
for (const link of [
  '</de/>; rel="alternate" hreflang="de"', '</de/>; hreflang="de" rel="alternate"', '</de/>; rel="alternate"hreflang="de"',
  '</de/>; rel=alternate hreflang=de', '</de/>; hreflang=de rel=alternate', '</de/>; anchor=./ rel=alternate; hreflang=de',
  '</de/>; title="x" rel="alternate"; hreflang="de"', '</de/>; crossorigin rel="alternate"; hreflang="de"',
  '</de/>; rel="alternate" title="x"; hreflang="de" title="x"', '</de/> rel="alternate"; hreflang="de"', '/de/ rel="alternate"; hreflang="de"',
  // A lost anchor leaves the link on the page itself.
  '</de/>; rel="alternate"; hreflang="de"; title="x" anchor="/other/"',
]) {
  test('reports the HTTP Link variant hidden by the missing semicolon in ' + link, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, '</icon>; rel=preload, ' + link),
      [malformedLink(link), `variantes HTTP Link divergentes pour ${guideUrl} (inattendues : "de")`]);
  });
}

test('does not accept an HTTP Link variant with a missing semicolon, even if its target is right', async () => {
  for (const link of ['</fr/guide/>; rel="alternate" hreflang="fr"', '</fr/guide/>; hreflang="fr" rel="alternate"']) {
    await expectCauses(guideUrl, () => withLink(guideUrl, link + ', ' + link), [malformedLink(link)]);
  }
});

// Without "=", only its name tells the parameter from the words of the unquoted value before it.
for (const link of [
  '</fr/guide/>; rel=alternate hreflang', '</fr/guide/>; rel="alternate"; title=foo hreflang',
  '</fr/guide/>; title=foo hreflang; rel=alternate', '</fr/guide/>; rel=alternate\tHREFLANG crossorigin',
]) {
  test('reports the bare hreflang hidden by the missing semicolon in ' + link, async () => {
    await expectCauses(guideUrl, () => withLink(guideUrl, link),
      [malformedLink(link), `variantes HTTP Link divergentes pour ${guideUrl} (inattendues : "")`]);
  });
}

test('keeps an unquoted value whose words only start like hreflang', async () => {
  await expectAccepted(guideUrl, () => withLink(guideUrl, '</fr/guide/>; title=about hreflangs; rel=alternate; hreflang=fr'));
});

test('reports the HTTP canonical hidden by a missing semicolon', async () => {
  // Readers can disagree on the first relation when it lacks its ";".
  for (const link of ['</faq/>; title="x" rel="canonical"', '</faq/> rel="canonical"', '</faq/> rel="preload"; rel="canonical"']) {
    await expectCauses(guideUrl, () => withLink(guideUrl, link), [`canonique HTTP divergente (attendu ${guideUrl})`, malformedLink(link)]);
  }
});

test('accepts well-formed HTTP Link variants whose quoted values look like parameters', async () => {
  for (const link of [
    '</fr/guide/>; rel="alternate"; hreflang="fr"', '</fr/guide/>; hreflang="fr"; rel="alternate"',
    '</fr/guide/>; title="rel=alternate hreflang=de"; rel="alternate"; hreflang="fr"',
    '</fr/guide/>; title="foo hreflang"; rel="alternate"; hreflang="fr"', '</fr/guide/>; rel=alternate; hreflang=fr; title="hreflang"',
    '</fr/guide/>; title=hreflang; rel=alternate; hreflang=fr', '</guide.md>; rel="alternate"; title="foo hreflang"',
    '</fr/guide/>; rel="alternate"; hreflang="fr"; title="x\\" hreflang=\\"de\\"; rel=\\"canonical"',
    '</fr/guide/> ;REL = alternate ;; crossorigin; HrefLang\t=\t"fr";',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
});

test('ignores a missing semicolon in HTTP links that declare neither a variant nor a canonical of the page', async () => {
  for (const link of [
    '</icon>; rel="preload" as="image"', '</feed>; type="application/rss+xml" rel="alternate"',
    '</icon>; rel=preload; title=foo hreflang', '</de/>; anchor="/other/"; rel=alternate hreflang',
    '</de/>; anchor="/other/" rel="alternate"; hreflang="de"',
  ]) await expectAccepted(guideUrl, () => withLink(guideUrl, link));
});

test('truncates long HTTP Link diagnostics', async () => {
  const unclosed = '</' + 'a'.repeat(250);
  const misquoted = '</faq/>; rel="canonical"; title="' + 'b'.repeat(250);
  const badAnchor = '</faq/>; rel=canonical; anchor=".' + 'c'.repeat(250) + ' d"';
  const malformed = '</fr/guide/>; rel="alternate" hreflang="fr"; title="' + 'd'.repeat(250) + '"';
  const shown = (value) => JSON.stringify(value).slice(0, 200) + '…';
  await expectCauses(guideUrl, () => withLink(guideUrl, unclosed),
    [`en-tête HTTP Link invérifiable (cible non fermée dans ${shown(unclosed)})`]);
  await expectCauses(guideUrl, () => withLink(guideUrl, misquoted),
    [`canonique HTTP divergente (attendu ${guideUrl})`, `en-tête HTTP Link invérifiable (guillemet manquant ou mal placé dans ${shown(misquoted)})`]);
  await expectCauses(guideUrl, () => withLink(guideUrl, badAnchor),
    [`en-tête HTTP Link invérifiable (paramètre anchor invalide dans ${shown(badAnchor)})`]);
  await expectCauses(guideUrl, () => withLink(guideUrl, malformed),
    [`en-tête HTTP Link mal formé (point-virgule manquant dans ${shown(malformed)})`]);
});

const editGraph = (path, change) => (body) => {
  const data = structuredData(path);
  return withoutJsonLd(body).replace('</head>', () => jsonLd(change(data) ?? data) + '</head>');
};
const divergentTrail = (home, url) => `JSON-LD BreadcrumbList : parcours divergent (attendu des ListItem consécutifs dans le contexte https://schema.org, avec des URL absolues ou des références @id valides, de ${home} à ${url})`;
const invalidNode = (keyword) => `JSON-LD avec un nœud invalide (${keyword} inattendu)`;
const invalidType = (type) => `JSON-LD avec un @type invalide (attendu une chaîne ou un tableau de chaînes, observé ${JSON.stringify(type)})`;
const invalidId = (value) => `@id invalide (attendu une chaîne, observé ${JSON.stringify(value)})`;
const invalidGraphContext = (context) =>
  `JSON-LD : @context du conteneur @graph non pris en charge (attendu https://schema.org si présent, observé ${JSON.stringify(context)})`;
const invalidLocalContext = (property, context) =>
  `JSON-LD ${property} avec un @context local non pris en charge (attendu le contexte hérité ou https://schema.org, observé ${JSON.stringify(context)})`;
const invalidKeyword = (keyword, expected, value) => `JSON-LD avec un ${keyword} invalide (attendu ${expected}, observé ${JSON.stringify(value)})`;
const invalidIndex = (value) => invalidKeyword('@index', 'une chaîne', value);
const invalidReverse = (value) => invalidKeyword('@reverse', 'un objet de propriétés inverses qui désignent des nœuds', value);
const invalidIncluded = (value) => invalidKeyword('@included', 'un nœud ou un tableau de nœuds', value);
const invalidGraph = (value) => invalidKeyword('@graph', 'un nœud ou un tableau de nœuds', value);
const secondHowTo = { '@type': 'HowTo', '@id': guideUrl + '#second', url: guideUrl };
// Expansion validates these nodes too, even though the probe does not count them.
const linked = (owner, problem) => problem.replace('JSON-LD', `JSON-LD ${owner} (nœud lié)`);
const twoHowTos = ['JSON-LD avec 2 nœuds HowTo (attendu un seul)'];
const invalidContainerContext = (keyword, context) => invalidGraphContext(context).replace('@graph', keyword);

const changedGuide = (edit) => changed(guideUrl, editGraph('/guide/', (data) => {
  edit(data['@graph']);
}));
const wrongTrail = [divergentTrail(site + '/', guideUrl)];
const ambiguousGuideUrl = [`JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé absent ou illisible)`];

for (const prefix of ['schema:', 'http://schema.org/', 'https://schema.org/']) {
  test(`reads breadcrumb properties with the ${prefix} prefix`, async () => {
    await expectAccepted(frenchGuideUrl, changed(frenchGuideUrl, editGraph('/fr/guide/', (data) => {
      const [, list] = data['@graph'];
      list[prefix + 'itemListElement'] = list.itemListElement.map(({ position, item }) => ({
        '@type': 'ListItem', [prefix + 'position']: position, '@nest': { [prefix + 'item']: { '@id': item } },
      })).reverse();
      delete list.itemListElement;
    })));
  });
  test(`does not default a wrong final ${prefix}item to the page URL`, async () => {
    await expectCauses(guideUrl, changedGuide(([, list]) => {
      const last = list.itemListElement.at(-1);
      delete last.item;
      last[prefix + 'item'] = site + '/faq/';
    }), wrongTrail);
  });
}

for (const [key, value] of [['item', site + '/faq/'], ['position', 3], ['itemListElement', { '@type': 'ListItem', position: 2 }]]) {
  test('rejects conflicting breadcrumb properties for ' + key, async () => {
    await expectCauses(guideUrl, changedGuide(([, list]) => {
      const node = key === 'itemListElement' ? list : list.itemListElement.at(-1);
      node['schema:' + key] = value;
    }), wrongTrail);
  });
}

test('combines breadcrumb properties across keys and ignores foreign terms', async () => {
  await expectAccepted(guideUrl, changedGuide(([, list]) => {
    list['schema:itemListElement'] = list.itemListElement.pop();
    list['schema:itemListElement']['https://example.test/item'] = site + '/faq/';
  }));
});

for (const extra of [{}, { '@type': 'WebPage' }]) {
  test('compares URLs across descriptions of the same @id with ' + JSON.stringify(extra), async () => {
    await expectCauses(guideUrl, changedGuide((graph) => {
      graph.push({ '@id': guideUrl + '#howto', url: site + '/faq/', ...extra });
    }), ambiguousGuideUrl);
  });
}

test('compares URLs across descriptions in @included, @set and @nest in the same graph', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph.unshift({ '@included': { '@set': [{ '@nest': { '@id': '#howto', 'schema:url': site + '/faq/' } }] } });
  }), ambiguousGuideUrl);
});

test('reads the only URL from a separate description of the same @id', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    delete graph[0].url;
    graph.push({ '@id': '#howto', 'http://schema.org/url': { '@id': guideUrl } });
  }));
});

// Expansion returns absolute IRIs as they are, and RDF compares them character by character.
for (const other of [
  'https://TANKWARS-GAME.COM/guide/#howto', 'HTTPS://tankwars-game.com/guide/#howto', 'https://tankwars-game.com:443/guide/#howto',
  'https://tankwars-game.com/fr/../guide/#howto', 'https://tankwars-game.com/%67uide/#howto', guideUrl + '#howto ',
  '//TANKWARS-GAME.COM/guide/#howto', '%2e%2e/guide/#howto',
]) {
  test('keeps the HowTo distinct from a node identified by ' + JSON.stringify(other), async () => {
    const withUrl = (id) => changedGuide((graph) => {
      delete graph[0].url;
      graph.push({ '@id': id, url: guideUrl });
    });
    await expectCauses(guideUrl, withUrl(other), ambiguousGuideUrl);
    await expectAccepted(guideUrl, withUrl(guideUrl + '#howto'));
  });
}

test('does not merge breadcrumb steps whose absolute identifiers differ only by case', async () => {
  await expectAccepted(guideUrl, changedGuide(([, list]) => {
    list.itemListElement[0]['@id'] = guideUrl + '#step';
    list.itemListElement[1]['@id'] = 'https://TANKWARS-GAME.COM/guide/#step';
  }));
});

// Only the basic algorithm of RFC 3986, section 5.2, applies: no case, port or percent-encoding normalization.
for (const [relative, absolute] of [
  ['#étape 1', '/docs/a?q=1#étape 1'], ['', '/docs/a?q=1'], ['?étape', '/docs/a?étape'], ['b/./c/../d', '/docs/b/d'],
  ['#a\nb', '/docs/a?q=1#a\nb'], ['..', '/'], ['../../../x/', '/x/'], ['/x//../y/.', '/x/y/'], ['./a:b', '/docs/a:b'], ['#a:b', '/docs/a?q=1#a:b'],
  ['a\\b\n', '/docs/a\\b\n'], ['//tankwars-game.com/x/../y?#', '/y?#'],
]) {
  test('resolves the relative @id ' + JSON.stringify(relative) + ' without normalizing it', async () => {
    await expectAccepted(guideUrl, changed(guideUrl, (body) => editGraph('/guide/', (data) => {
      const [first] = data['@graph'][1].itemListElement;
      first['@id'] = relative;
      delete first.item;
      data['@graph'].push({ '@id': site + absolute, item: site + '/' });
    })(body).replace('<head>', '<head><base href="/docs/a?q=1#ignored">')));
  });
}

test('keeps an @id with a double slash after its first colon as it is, like JSON-LD expansion', async () => {
  const withStep = (id) => changedGuide((graph) => {
    const [first] = graph[1].itemListElement;
    first['@id'] = '?from=https://example.test/';
    delete first.item;
    graph.push({ '@id': id, item: site + '/' });
  });
  await expectAccepted(guideUrl, withStep('?from=https://example.test/'));
  await expectCauses(guideUrl, withStep(guideUrl + '?from=https://example.test/'), wrongTrail);
});

test('combines descriptions across scripts in the same default graph', async () => {
  const extra = jsonLd({ '@context': 'https://schema.org', '@id': '#howto', url: site + '/faq/' });
  await expectCauses(guideUrl, changed(guideUrl, (body) => body.replace('</body>', extra + '</body>')), ambiguousGuideUrl);
});

test('compares URLs across descriptions of the same @id in the same named graph', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    const howTo = graph.shift();
    graph.push({ '@id': '#other', '@graph': [howTo] });
    graph.push({ '@id': guideUrl + '#other', '@graph': [{ '@id': '#howto', url: site + '/faq/' }] });
  }), ambiguousGuideUrl);
});

test('keeps descriptions from other graphs, other identities and linked properties separate', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    const extra = { '@id': '#howto', url: site + '/faq/' };
    graph.push({ '@id': '#other', '@graph': [extra] }, { '@graph': [extra] }, { ...extra, '@id': '#another' });
    graph[0].about = extra;
    graph[0]['@reverse'] = { about: extra };
  }));
});

test('reads each description of the same @id under its own context', async () => {
  const withExtra = (key) => changed(guideUrl, (body) => body.replace('</body>',
    jsonLd({ '@id': '#howto', [key]: site + '/faq/' }) + '</body>'));
  await expectAccepted(guideUrl, withExtra('url'));
  await expectAccepted(guideUrl, withExtra('schema:url'));
  await expectCauses(guideUrl, withExtra('https://schema.org/url'), ambiguousGuideUrl);
});

test('combines the breadcrumb entries across descriptions of the same @id', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    const list = graph[1];
    list['@id'] = '#trail';
    graph.push({ '@id': '#trail', 'schema:itemListElement': list.itemListElement.pop() });
  }));
});

test('counts repeated declarations even when they have the same @id', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => { graph.push(graph[0]); }), twoHowTos);
});

test('compares targetProduct across descriptions of the same @id on the French home page', async () => {
  await expectCauses(site + '/fr/', changed(site + '/fr/', editGraph('/fr/', (data) => {
    data['@graph'][1]['@id'] = '#source';
    data['@graph'].push({ '@id': '#source', 'schema:targetProduct': { '@id': site + '/other/' } });
  })), [`JSON-LD SoftwareSourceCode : targetProduct divergent (attendu ${game}, observé absent ou illisible)`]);
});

// The node map behind the conversion to RDF merges the descriptions of a node within each graph, wherever they are,
// and stops when their @index values differ (JSON-LD 1.1 API, section 7.2.2).
const conflictingIndexes = (id, first, second) =>
  `JSON-LD avec des @index contradictoires pour ${JSON.stringify(id)} dans le même graphe (observé ${JSON.stringify(first)} et ${JSON.stringify(second)})`;
const guideIndexes = [conflictingIndexes(guideUrl + '#howto', 'guide', 'faq')];
const otherIndex = { '@id': '#howto', '@index': 'faq' };

for (const [name, edit] of [
  ['the same @graph', (graph) => { graph.push({ ...otherIndex, '@id': guideUrl + '#howto' }); }],
  ['the same @graph with a relative id', (graph) => { graph.push({ id: '#howto', '@index': 'faq' }); }],
  ['@included, @set and @nest', (graph) => { graph.push({ '@included': { '@set': [{ '@nest': otherIndex }] } }); }],
  ['an indexed @set', (graph) => { graph.push({ '@index': 'guide', '@set': otherIndex }); }],
  ['an ordinary property', (graph) => { graph[1].about = { '@type': 'WebPage', hasPart: [otherIndex] }; }],
  ['a list in an ordinary property', (graph) => { graph[1].about = { '@list': [otherIndex] }; }],
  ['a @reverse target', (graph) => { graph[1]['@reverse'] = { about: otherIndex }; }],
  ['a breadcrumb item', (graph) => { graph[1].itemListElement[0].item = { '@id': site + '/', '@included': otherIndex }; }],
]) {
  test('rejects conflicting indexes on the HowTo from a second description in ' + name, async () => {
    await expectCauses(guideUrl, changedGuide((graph) => {
      graph[0]['@index'] = 'guide';
      edit(graph);
    }), guideIndexes);
  });
}

test('rejects conflicting indexes across scripts, inside one named graph and on blank nodes, once per node', async () => {
  const context = { '@context': 'https://schema.org' };
  const indexed = editGraph('/guide/', (data) => { data['@graph'][0]['@index'] = 'guide'; });
  await expectCauses(guideUrl, changed(guideUrl, (body) => indexed(body).replace('</body>', jsonLd({ ...context, ...otherIndex }) + '</body>')), guideIndexes);
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph.push({ '@id': '#other', '@graph': [{ ...otherIndex, '@index': 'guide' }] }, { id: guideUrl + '#other', '@graph': otherIndex });
  }), guideIndexes);
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph.push(...['', 'b', 'c', ''].map((index) => ({ '@id': '_:extra', '@index': index })));
  }), [conflictingIndexes('_:extra', '', 'b')]);
});

for (const [name, edit] of [
  ['equal indexes in the same graph', (graph) => { graph.push({ ...otherIndex, '@index': 'guide' }); }],
  ['a second description without an index', (graph) => { graph.push({ '@id': '#howto', name: 'Guide' }); }],
  ['another index in a named graph', (graph) => { graph.push({ '@id': '#other', '@graph': [otherIndex] }); }],
  ['another index in an unnamed graph', (graph) => { graph.push({ '@graph': [otherIndex] }); }],
  ['another index in the graph that the HowTo names', (graph) => { graph[0]['@graph'] = [otherIndex]; }],
  ['another index on other identities and nodes without one', (graph) => {
    graph.push({ ...otherIndex, '@id': '#other' }, { name: 'Guide', '@index': 'a' }, { name: 'Guide', '@index': 'b' });
  }],
  ['another index on a @set, a literal and a list dropped from the graph', (graph) => {
    graph.push({ '@set': [], '@index': 'faq' }, { '@list': [otherIndex] });
    graph[0].description = { '@value': 'Guide', '@index': 'faq' };
    graph[0].isBasedOn = { '@type': '@json', '@value': otherIndex };
  }],
]) {
  test('accepts an indexed HowTo with ' + name, async () => {
    await expectAccepted(guideUrl, changedGuide((graph) => {
      graph[0]['@index'] = 'guide';
      edit(graph);
    }));
  });
}

// The Schema.org context maps schema: to http://schema.org/, so both spellings name one node (JSON-LD 1.1 API, section 5.2.2).
const compactThing = { '@id': 'schema:Thing', '@index': 'a' };
const absoluteThing = { '@id': 'http://schema.org/Thing', '@index': 'b' };
const thingIndexes = [conflictingIndexes('http://schema.org/Thing', 'a', 'b')];

for (const [name, edit] of [
  ['the same @graph', (graph) => { graph.push(compactThing, absoluteThing); }],
  ['the same @graph through the id alias', (graph) => { graph.push({ id: 'schema:Thing', '@index': 'a' }, absoluteThing); }],
  ['an ordinary property', (graph) => { graph[0].about = [compactThing, absoluteThing]; }],
  ['two descriptions of one named graph', (graph) => {
    graph.push({ '@id': 'schema:Graph', '@graph': [compactThing] }, { '@id': 'http://schema.org/Graph', '@graph': [absoluteThing] });
  }],
]) {
  test('rejects conflicting indexes under a compact and an absolute identifier in ' + name, async () => {
    await expectCauses(guideUrl, changedGuide(edit), thingIndexes);
  });
}

test('expands a compact identifier only under the Schema.org context of its own description', async () => {
  const withBlock = (block) => changed(guideUrl, (body) => body.replace('</body>', jsonLd(block) + '</body>'));
  await expectAccepted(guideUrl, withBlock([compactThing, absoluteThing]));
  await expectCauses(guideUrl, withBlock([{ ...compactThing, '@context': 'https://schema.org/' }, absoluteThing]), thingIndexes);
});

test('keeps other identifiers distinct from the expansion of a compact one', async () => {
  // A double slash after the colon marks an absolute IRI, prefixes are case-sensitive and a bare term is a relative reference.
  for (const [first, second] of [
    ['schema:Thing', 'https://schema.org/Thing'], ['http://schema.org/Thing', 'https://schema.org/Thing'],
    ['schema://Thing', 'http://schema.org///Thing'], ['Schema:Thing', 'http://schema.org/Thing'],
    ['Thing', 'http://schema.org/Thing'], ['schema:a/../Thing', 'http://schema.org/Thing'],
  ]) {
    await expectAccepted(guideUrl, changedGuide((graph) => {
      graph.push({ '@id': first, '@index': 'a' }, { '@id': second, '@index': 'b' });
    }));
  }
});

test('combines compatible descriptions under a compact and an absolute identifier', async () => {
  const splitTrail = (stepId) => changedGuide((graph) => {
    const list = graph[1];
    const [first] = list.itemListElement;
    graph.push({ '@id': 'http://schema.org/trail', '@index': 'a', itemListElement: list.itemListElement.pop() },
      { '@id': stepId, item: first.item });
    Object.assign(list, { '@id': 'schema:trail', '@index': 'a' });
    first['@id'] = 'schema:home';
    delete first.item;
  });
  await expectAccepted(guideUrl, splitTrail('http://schema.org/home'));
  await expectCauses(guideUrl, splitTrail('https://schema.org/home'), wrongTrail);
});

test('ignores the index of a description that expansion drops with its unmapped property', async () => {
  const extra = (key) => jsonLd({ '@id': guideUrl + '#howto', '@index': 'guide', [key]: otherIndex });
  const withExtra = (key) => changed(guideUrl, (body) => body.replace('</body>', extra(key) + '</body>'));
  await expectAccepted(guideUrl, withExtra('about'));
  await expectCauses(guideUrl, withExtra('https://schema.org/about'), guideIndexes);
});

test('finds conflicting indexes at any depth in ordinary properties', async () => {
  const depth = 12_000;
  const nested = '{"about":'.repeat(depth) + JSON.stringify(otherIndex) + '}'.repeat(depth);
  await expectCauses(guideUrl, changed(guideUrl, (body) => body.replace('"@type":"HowTo"', `"@type":"HowTo","@index":"guide","about":${nested}`)), guideIndexes);
});

const invalidDirection = (value) => invalidKeyword('@direction', '« ltr » ou « rtl »', value);
const invalidLanguage = (value) => invalidKeyword('@language', 'une chaîne', value);

for (const [key, value, problem] of [
  ['@language', 42, invalidLanguage(42)], ['@language', null, invalidLanguage(null)],
  ['@direction', 'foo', invalidDirection('foo')], ['@direction', ['rtl'], invalidDirection(['rtl'])],
]) {
  test(`validates ${key} on a HowTo and on linked nodes for ${JSON.stringify(value)}`, async () => {
    await expectCauses(guideUrl, changedGuide(([howTo, list]) => {
      howTo[key] = value;
      howTo.url = { '@id': guideUrl, [key]: value };
      list.itemListElement[0]['@nest'] = { [key]: value };
    }), [problem, problem.replace('JSON-LD', 'JSON-LD HowTo : url'),
      problem.replace('JSON-LD', 'JSON-LD BreadcrumbList : ListItem à la position 1')]);
  });
}

test('validates the direction inside a reverse target of a URL reference', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    howTo.url = { '@id': guideUrl, '@reverse': { about: { '@id': '#about', '@direction': null } } };
  }), [linked('HowTo : url', invalidDirection(null))]);
});

for (const value of [{}, ['Guide']]) {
  test('rejects a non-scalar @value without @json for ' + JSON.stringify(value), async () => {
    await expectCauses(guideUrl, changedGuide((graph) => {
      graph.push({ '@value': value });
    }), [invalidKeyword('@value', 'une valeur scalaire ou null, sauf pour @json', value)]);
  });
}

for (const [extra, problem] of [
  [{ '@value': 42, '@language': 'fr' }, '@value incompatible avec @language'],
  [{ '@value': 'texte', name: 'Guide' }, '@value incompatible avec name'],
  [{ '@value': 'texte', '@type': '_:blank' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': '' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': 'a b' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': 'https:/example.test/text' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': 'https://[invalid' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': 'http://:443' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': 'https://example.test/a b' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': 'https://example.test/[bad]/%zz' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': 'https://example.test\\bad' }, '@type invalide pour @value'],
  [{ '@value': 'texte', '@type': ['Text', 'Thing'] }, '@type invalide pour @value'],
  [{ '@type': '@json', '@value': {}, '@direction': 'rtl' }, '@type incompatible avec @direction'],
  [{ '@type': 'https://example.test/text', '@value': 'texte', '@language': 'fr' }, '@type incompatible avec @language'],
]) {
  test('rejects invalid value object ' + JSON.stringify(extra), async () => {
    await expectCauses(guideUrl, changedGuide((graph) => {
      graph.push(extra);
    }), ['JSON-LD avec un nœud invalide (' + problem + ')']);
  });
}

test('accepts scalar and @json literals without counting their content as declarations', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    graph.push({ '@type': '@json', '@value': secondHowTo }, { '@type': '@json', '@value': [secondHowTo], '@index': 'json' },
      { '@value': 42 }, { '@value': false }, { '@value': 'Guide', '@language': 'fr', '@direction': 'ltr' },
      { '@value': null, '@language': 'en' }, { '@value': 'Guide', '@type': 'https://schema.org/HowTo' },
      { '@value': '2026-12-24', '@type': 'Date' }, { '@value': '2026-12-24', '@type': 'schema:Date' });
  }));
});

for (const [property, value] of [['@language', 'fr'], ['@direction', 'ltr'], ['name', 'Guide'], ['schema:name', []]]) {
  test('rejects ' + property + ' alongside @list in a graph member', async () => {
    await expectCauses(guideUrl, changedGuide((graph) => {
      graph.push({ '@list': [], [property]: value });
    }), [`JSON-LD avec un nœud invalide (@list incompatible avec ${property})`]);
  });
}

for (const [label, extra, problem] of [
  ['@set with @nest { name: [] }', { '@set': [], '@nest': { name: [] } }, '@set incompatible avec name'],
  ['@set with name: null and @nest { name: [] }', { '@set': [], name: null, '@nest': { name: [] } }, '@set incompatible avec name'],
  ['@list with @nest { schema:name: [] }', { '@list': [], '@nest': { 'schema:name': [] } }, '@list incompatible avec schema:name'],
  ['@list with schema:name: null and @nest { schema:name: [] }', { '@list': [], 'schema:name': null, '@nest': { 'schema:name': [] } }, '@list incompatible avec schema:name'],
  ['@value with @nest { name: [] }', { '@value': 'Guide', '@nest': { name: [] } }, '@value incompatible avec name'],
  ['@value with name: null and @nest { name: [] }', { '@value': 'Guide', name: null, '@nest': { name: [] } }, '@value incompatible avec name'],
  ['@nest introducing empty array before @set', { '@nest': [{ name: [] }, { '@set': [] }] }, '@set incompatible avec name'],
]) {
  test('keeps empty ordinary array properties unfolded by @nest on ' + label, async () => {
    await expectCauses(guideUrl, changedGuide((graph) => {
      graph.push(extra);
    }), [`JSON-LD avec un nœud invalide (${problem})`]);
  });
}

for (const graph of [
  [], [[]], {}, { '@id': '#step', name: 'Guide' }, [{ '@id': '#step', name: 'Guide' }, [{ '@type': 'HowToStep', url: site + '/faq/' }]],
  // Expansion ignores these objects. The probe already accepts them in a graph.
  { '@set': [{ '@id': '#step' }] }, [{ '@value': 'Guide' }, { '@list': [] }],
]) {
  test('accepts the @graph ' + JSON.stringify(graph) + ' on the HowTo', async () => {
    await expectAccepted(guideUrl, changedGuide(([howTo]) => { howTo['@graph'] = graph; }));
  });
}

test('still ignores null ordinary properties unfolded by @nest on @set and keeps a nested empty-array @graph wrapper separate', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    graph.push({ '@set': [], '@nest': { name: null } });
  }));
  await expectAccepted(guideUrl, changed(guideUrl, (body) => {
    const first = jsonLd({ ...structuredData('/guide/'), '@nest': { name: [] } });
    const extra = jsonLd({ '@context': 'https://schema.org', '@id': '#howto', url: site + '/faq/' });
    return withoutJsonLd(body).replace('</head>', first + extra + '</head>');
  }));
  await expectAccepted(guideUrl, changed(guideUrl, (body) => {
    const first = jsonLd({ ...structuredData('/guide/'), name: null, '@nest': { name: [] } });
    const extra = jsonLd({ '@context': 'https://schema.org', '@id': '#howto', url: site + '/faq/' });
    return withoutJsonLd(body).replace('</head>', first + extra + '</head>');
  }));
});

test('reports readable identity and URL alongside an invalid @index', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    Object.assign(howTo, { '@id': site + '/faq/#faq', url: site + '/faq/', '@index': 42 });
  }), [
    invalidIndex(42),
    `JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé "${site}/faq/#faq")`,
    `JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé "${site}/faq/")`,
  ]);
});

test('reports invalid @type alongside an invalid @index without assuming a missing HowTo', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    Object.assign(howTo, { '@type': 42, '@index': 7 });
  }), [invalidIndex(7), invalidType(42)]);
});

test('compares the URL despite an unreadable @id without reporting that @id twice', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    Object.assign(howTo, { '@id': 42, url: site + '/faq/' });
  }), [`JSON-LD avec un ${invalidId(42)}`, `JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé "${site}/faq/")`]);
});

test('compares readable URL references and breadcrumb endpoints despite invalid indexes', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo, list]) => {
    howTo.url = { '@id': site + '/faq/', '@index': 7 };
    Object.assign(list.itemListElement[1], { '@index': 7, item: site + '/faq/' });
  }), [
    invalidIndex(7).replace('JSON-LD', 'JSON-LD HowTo : url'),
    `JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé "${site}/faq/")`,
    invalidIndex(7).replace('JSON-LD', 'JSON-LD BreadcrumbList : ListItem à la position 2'),
    ...wrongTrail,
  ]);
});

for (const value of [
  { '@set': [guideUrl] }, [guideUrl, { '@set': [] }], { '@index': 'guide', '@set': [null, { '@nest': { '@set': { '@id': guideUrl } } }] },
]) {
  test('unwraps valid URL sets for ' + JSON.stringify(value), async () => {
    await expectAccepted(guideUrl, changedGuide(([howTo]) => { howTo.url = value; }));
  });
}

test('checks sets on both home references with the local context of their wrapper', async () => {
  await expectAccepted(site + '/', changed(site + '/', editGraph('/', (data) => {
    const [, source] = data['@graph'];
    source.codeRepository = { '@set': repository };
    source.targetProduct = { '@context': 'https://schema.org/', '@set': [null, source.targetProduct] };
  })));
});

for (const [extra, problem] of [
  [{ '@index': 42 }, invalidIndex(42).replace('JSON-LD', 'JSON-LD HowTo : url')],
  [{ '@context': 'https://example.test/' }, invalidLocalContext('HowTo : url', 'https://example.test/')],
  [{ '@id': guideUrl }, 'JSON-LD HowTo : url avec un nœud invalide (@set incompatible avec @id)'],
  [{ name: [] }, 'JSON-LD HowTo : url avec un nœud invalide (@set incompatible avec name)'],
  [{ '@nest': { name: 'Guide' } }, 'JSON-LD HowTo : url avec un nœud invalide (@set incompatible avec name)'],
]) {
  test('validates even an empty URL set with ' + JSON.stringify(extra), async () => {
    await expectCauses(guideUrl, changedGuide(([howTo]) => {
      howTo.url = [guideUrl, { '@set': [], ...extra }];
    }), [problem]);
  });
}

test('reports missing URLs alongside an invalid @index on an empty @set or a node without @id', async () => {
  const frHome = site + '/fr/';
  for (const codeRepository of [{ '@set': [], '@index': 42 }, { '@index': 42 }]) {
    await expectCauses(frHome, changed(frHome, editGraph('/fr/', (data) => {
      data['@graph'][1].codeRepository = codeRepository;
    })), [
      invalidIndex(42).replace('JSON-LD', 'JSON-LD SoftwareSourceCode : codeRepository'),
      `JSON-LD SoftwareSourceCode : codeRepository divergent (attendu ${repository}, observé absent ou illisible)`,
    ]);
  }
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph[1].itemListElement[0].item = { '@index': 42 };
  }), [
    invalidIndex(42).replace('JSON-LD', 'JSON-LD BreadcrumbList : item du ListItem à la position 1'),
    ...wrongTrail,
  ]);
});

test('requires one URL across set members, aliases and descriptions', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph.push({ '@id': '#howto', 'schema:url': { '@set': [{ '@id': site + '/faq/' }] } });
  }), ambiguousGuideUrl);
});

test('reads an explicit absolute identity from an untyped description of the HowTo', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    const [howTo] = graph;
    graph.unshift({ '@id': guideUrl + '#howto', url: howTo.url });
    howTo['@id'] = '#howto';
    delete howTo.url;
  }));
});

test('resolves relative JSON-LD @id values against the HTML <base> element without merging distinct nodes', async () => {
  const withBase = (base, edit) => changed(guideUrl, (body) => editGraph('/guide/', (data) => {
    edit(data['@graph']);
  })(body).replace('<head>', '<head>' + base));

  // With <base href="https://example.test/">, #howto resolves to https://example.test/#howto,
  // distinct from https://tankwars-game.com/guide/#howto.
  await expectCauses(guideUrl, withBase('<base href="https://example.test/">', (graph) => {
    const [howTo] = graph;
    graph.unshift({ '@id': guideUrl + '#howto', url: howTo.url });
    howTo['@id'] = '#howto';
    delete howTo.url;
  }), [
    `JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé "#howto")`,
    `JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé absent ou illisible)`,
  ]);

  // When both descriptions resolve to https://example.test/#howto under <base>, they merge
  // (satisfying url), while the served URL remains the expected @id.
  await expectCauses(guideUrl, withBase('<base href="https://example.test/">', (graph) => {
    const [howTo] = graph;
    graph.unshift({ '@id': 'https://example.test/#howto', url: howTo.url });
    howTo['@id'] = '#howto';
    delete howTo.url;
  }), [`JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé "#howto")`]);

  // When a relative @id resolves through <base> to the served page identity, the descriptions merge.
  await expectAccepted(guideUrl, withBase('<base href="/other/">', (graph) => {
    const [howTo] = graph;
    graph.unshift({ '@id': guideUrl + '#howto', url: howTo.url });
    howTo['@id'] = '../guide/#howto';
    delete howTo.url;
  }));

  // HTML uses the first <base href> in tree order, skipping <base> without href and inert markup,
  // and falling back to the served URL when that first href is invalid or uses data:/javascript:/vbscript:.
  await expectCauses(guideUrl, withBase('<base target="_blank"><base href="https://example.test/"><base href="https://tankwars-game.com/guide/">', (graph) => {
    const [howTo] = graph;
    graph.unshift({ '@id': guideUrl + '#howto', url: howTo.url });
    howTo['@id'] = '#howto';
    delete howTo.url;
  }), [
    `JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé "#howto")`,
    `JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé absent ou illisible)`,
  ]);

  for (const [place, ignoredBase] of [
    ['<head>', '<base href="https://[::1"><base href="https://example.test/">'],
    ['<head>', '<base href="data:text/html,ignored"><base href="https://example.test/">'],
    ['<head>', '<base href="javascript:void(0)"><base href="https://example.test/">'],
    ['<head>', '<base href="vbscript:msgbox(1)"><base href="https://example.test/">'],
    ['<head>', '<base href="VBSCRIPT:msgbox(1)"><base href="https://example.test/">'],
    ['<head>', '<noscript><base href="https://example.test/"></noscript>'],
    ['<head>', '<template><base href="https://example.test/"></template>'],
    ['<body>', '<svg><base href="https://example.test/"></svg>'],
  ]) {
    await expectAccepted(guideUrl, changed(guideUrl, (body) => editGraph('/guide/', (data) => {
      const [howTo] = data['@graph'];
      data['@graph'].unshift({ '@id': guideUrl + '#howto', url: howTo.url });
      howTo['@id'] = '#howto';
      delete howTo.url;
    })(body).replace(place, place + ignoredBase)));
  }

  // Breadcrumb step @id merging also uses the effective HTML <base>.
  await expectAccepted(guideUrl, withBase('<base href="https://example.test/">', (graph) => {
    const first = graph[1].itemListElement[0];
    first['@id'] = '#home';
    delete first.item;
    graph.push({ '@id': 'https://example.test/#home', item: site + '/' });
  }));
  await expectCauses(guideUrl, withBase('<base href="https://example.test/">', (graph) => {
    const first = graph[1].itemListElement[0];
    first['@id'] = '#home';
    delete first.item;
    graph.push({ '@id': guideUrl + '#home', item: site + '/' });
  }), wrongTrail);

  // Non-hierarchical bases must resolve dot segments and relative paths per RFC 3986 §5.2.
  for (const [baseHref, relative, expected, wrong] of [
    ['urn:example:a/b', '../c', 'urn:/c', 'urn:example:a/c'],
    ['urn:example:a/b', '..', 'urn:/', 'urn:example:a/'],
    ['urn:example', 'foo', 'urn:foo', 'urn:/foo'],
    // RFC 3986 §5.2.2 keeps Base.path untouched when R.path is empty.
    ['urn:example:a/../b', '#home', 'urn:example:a/../b#home', 'urn:example:b#home'],
  ]) {
    await expectAccepted(guideUrl, withBase(`<base href="${baseHref}">`, (graph) => {
      const first = graph[1].itemListElement[0];
      first['@id'] = relative;
      delete first.item;
      graph.push({ '@id': expected, item: site + '/' });
    }));
    await expectCauses(guideUrl, withBase(`<base href="${baseHref}">`, (graph) => {
      const first = graph[1].itemListElement[0];
      first['@id'] = relative;
      delete first.item;
      graph.push({ '@id': wrong, item: site + '/' });
    }), wrongTrail);
  }
});

test('requires the explicit absolute identity in the same graph as the typed description', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph[0]['@id'] = '#howto';
    graph.push({ '@id': '#another-graph', '@graph': [{ '@id': guideUrl + '#howto', name: 'Guide' }] });
  }), [`JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé "#howto")`]);
});

test('reads deeply nested URL sets iteratively', async () => {
  const nested = '{"@set":'.repeat(12_000) + JSON.stringify(guideUrl) + '}'.repeat(12_000);
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace(`"url":"${guideUrl}"`, `"url":${nested}`)));
});

const withIntermediateStep = (item) => changedGuide(([, list]) => {
  list.itemListElement[1].position = 3;
  list.itemListElement.push({ '@type': 'ListItem', position: 2, item });
});

// The report escapes bidirectional formatting.
const invalidDestination = (value) => 'JSON-LD BreadcrumbList : item du ListItem à la position 2 invalide (attendu un IRI conforme à la RFC 3987, observé '
  + JSON.stringify(value).replace(/[\u200e\u202e]/, (character) => '\\u' + character.charCodeAt(0).toString(16)) + ')';

// URL.canParse accepts all of these, but the grammar of RFC 3987, section 2.2, does not.
for (const target of [
  '/docs/%zz', '/docs/[page]', '/docs/%2', '/docs/{page}', '/docs/?a[]=1', '/docs/?q=%', '/docs/#[page]', '/docs/#a#b',
  // Private use is allowed in the query only. The replacement and noncharacters are not allowed at all.
  '/docs/\ue000', '/docs/\ue000?page', '/docs/#?\ue000', '/docs/\ufffd', '/docs/\ufdd0', '/docs/\u{1ffff}', '/docs/\ud800',
  // Section 4.1 forbids bidirectional formatting.
  '/docs/\u200e', '/docs/\u202e',
]) {
  const name = JSON.stringify(target).replace(/[^ -~]/gu, (character) => `\\u{${character.codePointAt(0).toString(16)}}`);
  test('rejects the invalid IRI ' + name + ' as an intermediate breadcrumb destination', async () => {
    for (const item of [{ '@id': site + target }, site + target]) {
      await expectCauses(guideUrl, withIntermediateStep(item), [invalidDestination(site + target)]);
    }
  });
}

test('rejects an invalid authority in an intermediate breadcrumb destination', async () => {
  const target = 'https://us[er@tankwars-game.com/docs/';
  await expectCauses(guideUrl, withIntermediateStep({ '@id': target }), [invalidDestination(target)]);
});

test('accepts valid percent escapes, Unicode and components in intermediate breadcrumb destinations', async () => {
  for (const target of [
    site + '/docs/a%20b', site + '/docs/%C3%A9tape', site + '/docs/étape/日本/\u{1f3af}', site + '/docs/?q=é&r=\ue000/?#é/?',
    site + "/docs/a:b@c;d=1,(e)!$&'*+~._-", 'https://exämple.test:8443/docs', 'https://[2001:db8::1]/docs/', 'HTTP://example.test',
  ]) {
    await expectAccepted(guideUrl, withIntermediateStep({ '@id': target }));
    await expectAccepted(guideUrl, withIntermediateStep(target));
  }
});

test('checks a very long breadcrumb destination without overflowing', async () => {
  const long = site + '/docs/' + 'é%20a'.repeat(100_000);
  await expectAccepted(guideUrl, withIntermediateStep(long));
  const { code, report } = await observe({ [guideUrl]: withIntermediateStep(long + '%zz') });
  assert.equal(code, 1, report);
  assert.match(causes(report, guideUrl).join(), /position 2 invalide \(attendu un IRI conforme à la RFC 3987, observé "https:.{190,200}…\)$/);
});

test('checks a final breadcrumb destination supplied by a separate description of the step', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    const last = graph[1].itemListElement.at(-1);
    last['@id'] = '#step';
    delete last.item;
    graph.push({ '@id': guideUrl + '#step', item: site + '/faq/' });
  }), wrongTrail);
});

for (const extra of [{ 'schema:item': site + '/faq/' }, { position: 3 }]) {
  test('rejects conflicting descriptions of a breadcrumb step with ' + JSON.stringify(extra), async () => {
    await expectCauses(guideUrl, changedGuide((graph) => {
      graph[1].itemListElement[1]['@id'] = '#step';
      graph.unshift({ '@included': { '@id': '#step', '@nest': extra } });
    }), wrongTrail);
  });
}

test('rejects one breadcrumb step used at two positions under equivalent identifiers', async () => {
  await expectCauses(guideUrl, changedGuide(([, list]) => {
    list.itemListElement[0]['@id'] = guideUrl + '#step';
    list.itemListElement[1]['@id'] = '#step';
  }), wrongTrail);
});

test('combines complementary descriptions of one breadcrumb step inside the list', async () => {
  await expectAccepted(guideUrl, changedGuide(([, list]) => {
    const first = list.itemListElement[0];
    first['@id'] = '#home';
    delete first.item;
    list.itemListElement.push({ '@id': guideUrl + '#home', 'schema:item': site + '/' });
  }));
});

for (const [label, wrap] of [
  ['a direct @set object', (items) => ({ '@set': items })],
  ['nested @set, @nest, null and empty sets', ([first, last]) => [
    { '@set': [] },
    { '@index': 'trail', '@set': [null, { '@nest': { '@set': last } }, { '@set': first }] },
  ]],
]) {
  test('unwraps valid BreadcrumbList itemListElement in ' + label, async () => {
    await expectAccepted(guideUrl, changedGuide(([, list]) => {
      list.itemListElement = wrap(list.itemListElement);
    }));
  });
}

test('reads deeply nested BreadcrumbList itemListElement @set wrappers iteratively', async () => {
  const trail = JSON.stringify(structuredData('/guide/')['@graph'][1].itemListElement);
  const nested = '{"@set":'.repeat(12_000) + trail + '}'.repeat(12_000);
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace(`"itemListElement":${trail}`, `"itemListElement":${nested}`)));
});

test('preserves the effective context of each @set member in BreadcrumbList itemListElement', async () => {
  const withSplitStep = (setContext) => changed(guideUrl, (body) => {
    const data = structuredData('/guide/');
    const list = data['@graph'][1];
    list['@id'] = '#trail';
    const last = list.itemListElement.pop();
    const extra = {
      '@id': '#trail',
      'https://schema.org/itemListElement': { ...(setContext ? { '@context': setContext } : {}), '@set': [last] },
    };
    return withoutJsonLd(body).replace('</head>', jsonLd(data) + jsonLd(extra) + '</head>');
  });
  await expectAccepted(guideUrl, withSplitStep('https://schema.org/'));
  await expectCauses(guideUrl, withSplitStep(undefined), wrongTrail);
});

for (const [label, edit, expected] of [
  ['a wrong step type', (items) => { items[1]['@type'] = 'Person'; }, wrongTrail],
  ['a position gap', (items) => { items[1].position = 3; }, wrongTrail],
  ['a wrong step URL', (items) => { items[1].item = site + '/faq/'; }, wrongTrail],
  ['a non-object entry', (items) => { items.push(site + '/docs/'); }, wrongTrail],
  ['an unsupported context on a ListItem', (items) => { items[1]['@context'] = 'https://example.test/'; }, wrongTrail],
  ['an invalid @index on a ListItem', (items) => { items[1]['@index'] = 7; },
    [invalidIndex(7).replace('JSON-LD', 'JSON-LD BreadcrumbList : ListItem à la position 2')]],
]) {
  test('still reports ' + label + ' inside a BreadcrumbList itemListElement @set', async () => {
    await expectCauses(guideUrl, changedGuide(([, list]) => {
      edit(list.itemListElement);
      list.itemListElement = { '@set': list.itemListElement };
    }), expected);
  });
}

for (const [extra, problem] of [
  [{ '@index': 42 }, invalidIndex(42).replace('JSON-LD', 'JSON-LD BreadcrumbList : itemListElement')],
  [{ '@context': 'https://example.test/' }, invalidLocalContext('BreadcrumbList : itemListElement', 'https://example.test/')],
  [{ '@id': guideUrl + '#trail' }, 'JSON-LD BreadcrumbList : itemListElement avec un nœud invalide (@set incompatible avec @id)'],
  [{ name: 'Trail' }, 'JSON-LD BreadcrumbList : itemListElement avec un nœud invalide (@set incompatible avec name)'],
  [{ '@nest': { name: [] } }, 'JSON-LD BreadcrumbList : itemListElement avec un nœud invalide (@set incompatible avec name)'],
]) {
  test('validates a BreadcrumbList itemListElement @set wrapper with ' + JSON.stringify(extra), async () => {
    await expectCauses(guideUrl, changedGuide(([, list]) => {
      list.itemListElement = { '@set': list.itemListElement, ...extra };
    }), [problem]);
  });
}

test('reports a wrong breadcrumb step inside a @set alongside an invalid @index on the wrapper', async () => {
  await expectCauses(guideUrl, changedGuide(([, list]) => {
    list.itemListElement[1].item = site + '/faq/';
    list.itemListElement = { '@index': 42, '@set': list.itemListElement };
  }), [invalidIndex(42).replace('JSON-LD', 'JSON-LD BreadcrumbList : itemListElement'), ...wrongTrail]);
});

test('resolves a breadcrumb step from its identifier and the context of each description', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    const trail = graph[1].itemListElement;
    trail[0] = { '@id': '#home' };
    graph.push({ '@id': guideUrl + '#home', '@type': 'schema:ListItem', 'schema:position': 1 },
      { '@id': '#home', '@context': 'https://schema.org/', 'schema:item': { '@id': site + '/' } });
    trail[1]['@id'] = '#guide';
    delete trail[1].item;
    graph.push({ '@id': '#guide', name: 'Guide' });
  }));
});

test('keeps the context of a breadcrumb step property when validating its linked nodes', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    const first = graph[1].itemListElement[0];
    first['@id'] = '#first';
    delete first.item;
    graph.push({ '@id': '#first', item: { '@id': site + '/', '@index': 7 } });
  }), [invalidIndex(7).replace('JSON-LD', 'JSON-LD BreadcrumbList : item du ListItem à la position 1')]);
});

test('resolves a breadcrumb step only in the graph of its list', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    const list = graph.pop();
    list.itemListElement[0] = { '@id': '#home' };
    const item = { '@type': 'ListItem', '@id': '#home', position: 1, item: site + '/' };
    graph.push({ '@id': '#trail', '@graph': [list] }, { '@id': '#trail', '@graph': [item] },
      { ...item, item: site + '/faq/' }, { '@id': '#other', '@graph': [{ ...item, position: 5 }] });
  }));
});

test('does not use a breadcrumb step declared only in another graph', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    const first = graph[1].itemListElement[0];
    graph[1].itemListElement[0] = { '@id': '#home' };
    graph.push({ '@id': '#other', '@graph': [{ ...first, '@id': '#home' }] });
  }), wrongTrail);
});

test('resolves a blank-node breadcrumb step from a second JSON-LD script in the same graph', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => {
    const data = structuredData('/guide/');
    const steps = data['@graph'][1].itemListElement;
    const id = { '@id': '_:home' };
    const description = { '@context': data['@context'], ...steps[0], ...id };
    steps[0] = id;
    return withoutJsonLd(body).replace('</head>', jsonLd(data) + jsonLd(description) + '</head>');
  }));
});

test('keeps anonymous @graph wrappers in a root array separate from each other and the default graph', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => {
    const data = structuredData('/guide/');
    const other = { '@id': '#howto', url: site + '/faq/' };
    const array = [data, { '@context': data['@context'], '@graph': [other] }];
    return withoutJsonLd(body).replace('</head>',
      jsonLd(array) + jsonLd({ '@context': data['@context'], ...other }) + '</head>');
  }));
});

const guideWithExtraBlock = (root) => changed(guideUrl, (body) => {
  const first = jsonLd({ ...structuredData('/guide/'), ...root });
  const extra = jsonLd({ '@context': 'https://schema.org', '@id': '#howto', url: site + '/faq/' });
  return withoutJsonLd(body).replace('</head>', first + extra + '</head>');
});

for (const root of [{ name: null }, { 'schema:name': null }, { 'https://schema.org/name': null }]) {
  test('keeps the default graph across scripts despite ' + JSON.stringify(root), async () => {
    await expectCauses(guideUrl, guideWithExtraBlock(root), ambiguousGuideUrl);
  });
}

// Expansion replaces a set with its value: an object stays a map with only @graph, but an array stays an array.
const guideWithRoot = (wrap, url, extraUrl) => changed(guideUrl, (body) => {
  const { '@context': context, ...root } = structuredData('/guide/');
  root['@graph'][0].url = url;
  const first = jsonLd({ '@context': context, ...wrap(root) });
  const extra = jsonLd({ '@context': context, '@id': '#howto', url: extraUrl });
  return withoutJsonLd(body).replace('</head>', first + extra + '</head>');
});
for (const [name, wrap] of [
  ['no wrapper', (root) => root],
  ['a @set object', (root) => ({ '@set': root })],
  ['nested and indexed @set objects', (root) => ({ '@index': 'page', '@set': { '@set': root } })],
  ['a @set object under @nest', (root) => ({ '@nest': { '@set': { '@nest': root } }, name: null })],
]) {
  test('keeps the default graph across scripts with ' + name + ' at the root', async () => {
    await expectCauses(guideUrl, guideWithRoot(wrap, guideUrl, site + '/faq/'), ambiguousGuideUrl);
    await expectAccepted(guideUrl, guideWithRoot(wrap, undefined, guideUrl));
  });
}

for (const [name, wrap] of [
  ['a @set array', (root) => ({ '@set': [root] })],
  ['a @set array inside a @set object', (root) => ({ '@set': { '@set': [root] } })],
  ['a graph object inside @graph', (root) => ({ '@graph': root })],
  ['a @set object inside @graph', (root) => ({ '@graph': { '@set': root } })],
  ['a named graph in a @set object', (root) => ({ '@set': { ...root, '@id': '#graph' } })],
  ['an indexed graph in a @set object', (root) => ({ '@set': { ...root, '@index': 'page' } })],
]) {
  test('keeps the graph separate from the default graph with ' + name + ' at the root', async () => {
    await expectAccepted(guideUrl, guideWithRoot(wrap, guideUrl, site + '/faq/'));
    await expectCauses(guideUrl, guideWithRoot(wrap, undefined, guideUrl), ambiguousGuideUrl);
  });
}

test('keeps a named or described graph separate when another root property is null', async () => {
  await expectAccepted(guideUrl, guideWithExtraBlock({ '@id': '#other', name: null }));
  await expectAccepted(guideUrl, guideWithExtraBlock({ name: 'Other graph', description: null }));
});

const frenchHome = site + '/fr/';
const changedFrenchHome = (edit) => changed(frenchHome, editGraph('/fr/', (data) => {
  edit(data['@graph']);
}));
const missingGame = ['JSON-LD sans nœud VideoGame et WebApplication'];
const duplicateGame = ['JSON-LD avec 2 nœuds VideoGame et WebApplication (attendu un seul)'];

for (const reverse of [false, true]) {
  test('combines game types sharing an identity in ' + (reverse ? 'reverse' : 'document') + ' order', async () => {
    await expectAccepted(frenchHome, changedFrenchHome((graph) => {
      graph[0]['@type'] = ['VideoGame', 'schema:VideoGame'];
      graph.push({ '@id': game, '@type': 'https://schema.org/WebApplication' });
      if (reverse) graph.reverse();
    }));
  });
}

test('detects a second game with its types split across two descriptions', async () => {
  const other = site + '/#other';
  await expectCauses(frenchHome, changedFrenchHome((graph) => {
    graph.push({ '@id': other, '@type': 'VideoGame', url: frenchHome },
      { '@included': { '@id': other, '@type': 'schema:WebApplication' } });
  }), duplicateGame);
});

test('still counts repeated complete game declarations with the same identity', async () => {
  await expectCauses(frenchHome, changedFrenchHome((graph) => { graph.push(graph[0]); }), duplicateGame);
});

test('counts a repeated pair of split game types with the same identity twice', async () => {
  await expectCauses(frenchHome, changedFrenchHome((graph) => {
    graph[0]['@type'] = 'VideoGame';
    const app = { '@id': game, '@type': 'WebApplication' };
    graph.push(app, { '@id': game, '@type': 'schema:VideoGame' }, app);
  }), duplicateGame);
});

test('combines game types across scripts with equivalent identifiers and a single explicit game URL', async () => {
  const extra = jsonLd({ '@context': 'https://schema.org/', '@id': '/#game', '@type': 'schema:WebApplication' });
  await expectAccepted(frenchHome, changed(frenchHome, (body) => {
    const data = structuredData('/fr/');
    data['@graph'][0]['@type'] = 'VideoGame';
    return withoutJsonLd(body).replace('</head>', extra + jsonLd(data) + '</head>');
  }));
});

test('compares URLs from every description contributing game types', async () => {
  await expectCauses(frenchHome, changedFrenchHome((graph) => {
    graph[0]['@type'] = 'VideoGame';
    graph.push({ '@id': game, '@type': 'WebApplication', url: site + '/' });
  }), [`JSON-LD VideoGame et WebApplication : url divergent (attendu ${frenchHome}, observé absent ou illisible)`]);
});

test('does not combine game types from different identities, graphs or anonymous nodes', async () => {
  const app = { '@id': game, '@type': 'WebApplication' };
  for (const extra of [{ ...app, '@id': '#other' }, { '@graph': [app], '@id': '#other' }, { '@type': 'WebApplication' }]) {
    await expectCauses(frenchHome, changedFrenchHome((graph) => {
      graph[0]['@type'] = 'VideoGame';
      if (!('@id' in extra)) delete graph[0]['@id'];
      graph.push(extra);
    }), missingGame);
  }
});

test('checks the context of each declaration contributing game types', async () => {
  const extra = jsonLd({ '@id': game, '@type': 'https://schema.org/WebApplication' });
  await expectCauses(frenchHome, changed(frenchHome, (body) => {
    const data = structuredData('/fr/');
    data['@graph'][0]['@type'] = 'VideoGame';
    return withoutJsonLd(body).replace('</head>', jsonLd(data) + extra + '</head>');
  }), ['JSON-LD VideoGame et WebApplication : @context divergent (attendu https://schema.org, observé absent ou illisible)']);
});

test('reports a wrong URL in a set alongside its invalid index', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    howTo.url = { '@set': [site + '/faq/'], '@index': 42 };
  }), [invalidIndex(42).replace('JSON-LD', 'JSON-LD HowTo : url'),
    `JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé "${site}/faq/")`]);
});

test('reports conflicts in nested URL sets alongside an invalid outer index', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    howTo.url = [guideUrl, { '@index': 7, '@set': { '@set': { '@id': site + '/faq/' } } }];
  }), [invalidIndex(7).replace('JSON-LD', 'JSON-LD HowTo : url'), ...ambiguousGuideUrl]);
});

test('keeps only the index diagnostic for a set containing the correct URL', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    howTo.url = { '@index': 42, '@set': [guideUrl] };
  }), [invalidIndex(42).replace('JSON-LD', 'JSON-LD HowTo : url')]);
});

// Build the wrappers as text so the test itself never relies on recursive serialization.
for (const [name, open, close] of [
  ['@nest', '{"@nest":', '}'],
  ['@graph', '{"@graph":', '}'],
  ['@included with @set', '{"@included":{"@set":', '}}'],
  ['nested arrays', '[', ']'],
]) {
  test('finds a deeply nested HowTo through ' + name + ' alongside independent page errors', async () => {
    const howTo = JSON.stringify(structuredData('/guide/')['@graph'][0]);
    const depth = 12_000;
    const nested = open.repeat(depth) + howTo.replace('#howto', '#other') + close.repeat(depth);
    await expectCauses(guideUrl, changed(guideUrl, (body) => body.replace(howTo, nested).replace('lang="en"', 'lang="fr"'),
      { 'X-Robots-Tag': 'nosnippet' }), [
      'langue attendue en, observée "fr"', forbiddenSnippet('nosnippet', 'X-Robots-Tag'),
      `JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé "${guideUrl}#other")`,
    ]);
  });
}

test('unwraps a deep chain of sets in an included reference and follows reverse nodes without counting them', async () => {
  const depth = 5_000;
  const sets = '{"@set":'.repeat(depth) + '{"@id":42}' + '}'.repeat(depth);
  const reverse = '{"@reverse":{"about":'.repeat(depth) + JSON.stringify([secondHowTo, { '@index': 7 }]) + '}}'.repeat(depth);
  const reference = `{"@id":"${guideUrl}","@included":${sets},"@reverse":{"about":${reverse}}}`;
  await expectCauses(guideUrl, changed(guideUrl, (body) => body.replace(`"url":"${guideUrl}"`, `"url":${reference}`)),
    [linked('HowTo : url', `JSON-LD avec un ${invalidId(42)}`), linked('HowTo : url', invalidIndex(7))]);
});

test('keeps independent diagnostics when a deeply nested invalid value is too deep to stringify on Node 24', async () => {
  const nested = '['.repeat(16_000) + '42' + ']'.repeat(16_000);
  const response = changed(guideUrl, (body) => body.replace('"@graph":', `"@index":${nested},"@graph":`),
    { 'X-Robots-Tag': 'nosnippet' });
  const { code, report } = await observe({ [guideUrl]: response });
  assert.equal(code, 1, report);
  const [snippet, issue, ...rest] = causes(report, guideUrl);
  assert.equal(snippet, forbiddenSnippet('nosnippet', 'X-Robots-Tag'));
  const prefix = 'JSON-LD avec un @index invalide (attendu une chaîne, observé ';
  assert.ok([nested.slice(0, 200) + '…', 'valeur trop profonde pour être affichée'].some((value) => issue === prefix + value + ')'), report);
  assert.deepEqual(rest, []);
});

test('truncates long serialized JSON values in diagnostics', async () => {
  const longValue = Array.from({ length: 100 }, () => 'abcd');
  const shown = JSON.stringify(longValue).slice(0, 200) + '…';
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph[0]['@index'] = longValue;
  }), [`JSON-LD avec un @index invalide (attendu une chaîne, observé ${shown})`]);
});

test('does not split a UTF-16 surrogate pair when truncating serialized JSON diagnostics', async () => {
  const value = ['a'.repeat(197) + '🚀'];
  const serialized = JSON.stringify(value);
  assert.equal(serialized.charCodeAt(199), 0xd83d);
  const shown = serialized.slice(0, 199) + '…';
  assert.doesNotMatch(shown, /[\uD800-\uDFFF]/);
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph[0]['@index'] = value;
  }), [`JSON-LD avec un @index invalide (attendu une chaîne, observé ${shown})`]);
});

test('keeps deeply nested non-null URL values during a nest merge', async () => {
  const nested = '['.repeat(16_000) + JSON.stringify(guideUrl) + ']'.repeat(16_000);
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace(`"url":"${guideUrl}"`, `"url":null,"@nest":{"url":${nested}}`)));
});

test('keeps all independent keyword problems in node and breadcrumb references', async () => {
  const invalid = { '@id': 42, '@index': 7, '@included': { '@id': 23 } };
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0].url = invalid;
    data['@graph'][1].itemListElement[0].item = invalid;
  })), ['HowTo : url', 'BreadcrumbList : item du ListItem à la position 1'].flatMap((owner) => [
    `JSON-LD ${owner} avec un ${invalidId(42)}`, invalidIndex(7).replace('JSON-LD', 'JSON-LD ' + owner),
    linked(owner, `JSON-LD avec un ${invalidId(23)}`),
  ]));
});

test('walks only valid reverse maps on counted nodes and their linked references', async () => {
  const invalid = { about: [{ '@index': 8 }, 42] };
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    howTo['@reverse'] = { about: { '@index': 7 } };
    howTo.url = { '@id': guideUrl, '@reverse': invalid };
  }), [invalidIndex(7), invalidReverse(invalid).replace('JSON-LD', 'JSON-LD HowTo : url')]);
});

test('rejects the id alias inside a @reverse map under Schema.org and avoids spurious @index conflicts on invalid @reverse', async () => {
  const aliasReverse = { id: { '@id': '#other' } };
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    howTo['@reverse'] = aliasReverse;
  }), [invalidReverse(aliasReverse)]);

  const conflictingReverse = { '@id': '#howto', '@index': 'faq' };
  await expectCauses(guideUrl, changedGuide(([howTo]) => {
    howTo['@index'] = 'guide';
    howTo['@reverse'] = conflictingReverse;
  }), [invalidReverse(conflictingReverse)]);

  // Outside the Schema.org context, id is an ordinary unmapped term rather than a keyword alias.
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</body>',
    jsonLd({ '@reverse': { id: { '@id': '#other' } } }) + '</body>')));
});

test('reports each distinct unresolved context once for the same expected type', async () => {
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    delete data['@context'];
    data['@graph'][1]['@context'] = 'https://schema.org';
    data['@graph'].push(secondHowTo, { ...secondHowTo, '@context': 'https://example.test' });
  })), [
    'JSON-LD HowTo : @context divergent (attendu https://schema.org, observé absent ou illisible)',
    'JSON-LD HowTo : @context divergent (attendu https://schema.org, observé "https://example.test")',
  ]);
});

for (const [name, nest, invalidMember] of [
  ['a scalar', 42, 42],
  ['an array within an array', [[{}]], [{}]],
  ['a member with @value', [{ '@value': 'Guide' }], { '@value': 'Guide' }],
]) {
  test('rejects @nest with ' + name + ' on the expected HowTo', async () => {
    await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      data['@graph'][0]['@nest'] = nest;
    })), [invalidKeyword('@nest', 'un objet ou un tableau d’objets sans @value', invalidMember)]);
  });
}

test('counts a second HowTo declared through @nest', async () => {
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'].push({ '@nest': secondHowTo });
  })), twoHowTos);
});

test('accepts the only HowTo with its properties under @nest and an inherited context', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0] = { '@nest': data['@graph'][0] };
  })));
});

test('merges multiple layers of @nest into one HowTo and keeps the containing context', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0] = {
      '@type': 'Thing',
      '@nest': [
        { '@context': null, '@type': 'HowTo', '@id': guideUrl + '#howto' },
        { '@nest': { url: { '@nest': { '@id': guideUrl } } } },
      ],
    };
    const trail = data['@graph'][1].itemListElement;
    trail[0] = { '@nest': trail[0] };
  })));
});

test('rejects a colliding @id introduced through @nest', async () => {
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0]['@nest'] = { '@id': guideUrl + '#other' };
  })), ['JSON-LD avec un @nest invalide (@id répété dans le même nœud)']);
});

// The Schema.org context defines id as an alias of @id. Expansion rejects a node that uses both, even with equal values.
const collidingIds = 'JSON-LD avec une collision de mots-clés (@id et son alias id dans le même nœud)';
const howToId = guideUrl + '#howto';

for (const [name, edit] of [
  ['beside a wrong id', (howTo) => { howTo.id = 'https://example.com/wrong'; }],
  ['beside an equal id', (howTo) => { howTo.id = howToId; }],
  ['beside a null id', (howTo) => { howTo.id = null; }],
  ['after id', (howTo) => ({ id: howToId, ...howTo })],
  ['beside an id from @nest', (howTo) => { howTo['@nest'] = { id: 'https://example.com/wrong' }; }],
  ['from @nest beside id', ({ '@id': id, ...howTo }) => ({ ...howTo, id, '@nest': { '@id': id } })],
  ['and id from the same @nest', ({ '@id': id, ...howTo }) => ({ ...howTo, '@nest': { id, '@id': id } })],
  ['and id from separate levels of @nest', ({ '@id': id, ...howTo }) => ({ ...howTo, '@nest': [{ id }, { '@nest': { '@id': id } }] })],
]) {
  test('rejects a HowTo with @id ' + name, async () => {
    await expectCauses(guideUrl, changedGuide((graph) => { graph[0] = edit(graph[0]) ?? graph[0]; }), [collidingIds]);
  });
}

test('rejects an id repeated through @nest', async () => {
  await expectCauses(guideUrl, changedGuide((graph) => {
    const { '@id': id, ...howTo } = graph[0];
    graph[0] = { ...howTo, id, '@nest': { id } };
  }), ['JSON-LD avec un @nest invalide (@id répété dans le même nœud)']);
});

test('rejects colliding identities in references, breadcrumb steps and reverse targets', async () => {
  await expectCauses(guideUrl, changedGuide(([howTo, list]) => {
    howTo.url = { '@id': guideUrl, id: guideUrl };
    howTo['@reverse'] = { about: { '@id': '#about', '@nest': { id: '#about' } } };
    list.itemListElement[0].item = { id: site + '/', '@id': site + '/' };
  }), [collidingIds, collidingIds.replace('JSON-LD', 'JSON-LD HowTo : url'),
    collidingIds.replace('JSON-LD', 'JSON-LD BreadcrumbList : item du ListItem à la position 1')]);
  await expectCauses(guideUrl, changedGuide(([, list]) => {
    Object.assign(list.itemListElement[0], { '@id': '#step', id: '#step' });
  }), [collidingIds.replace('JSON-LD', 'JSON-LD BreadcrumbList : ListItem')]);
});

for (const [name, edit] of [
  ['id', ({ '@id': id, ...howTo }) => ({ ...howTo, id })],
  ['id under @nest', ({ '@id': id, ...howTo }) => ({ ...howTo, '@nest': { id } })],
  ['@id under @nest', ({ '@id': id, ...howTo }) => ({ ...howTo, '@nest': { '@id': id } })],
]) {
  test('accepts a HowTo whose only identity is ' + name, async () => {
    await expectAccepted(guideUrl, changedGuide((graph) => { graph[0] = edit(graph[0]); }));
  });
}

test('reads id as the identity of a description, a reference and a named graph', async () => {
  await expectAccepted(guideUrl, changedGuide((graph) => {
    delete graph[0].url;
    graph.push({ id: '#howto', url: { id: guideUrl } });
    for (const step of graph[1].itemListElement) step.item = { id: step.item };
  }));
  await expectCauses(guideUrl, changedGuide((graph) => {
    graph.push({ id: '#howto', url: site + '/faq/' });
  }), ambiguousGuideUrl);
  await expectCauses(guideUrl, changedGuide((graph) => {
    const howTo = graph.shift();
    graph.push({ id: '#other', '@graph': [howTo] }, { '@id': '#other', '@graph': [{ id: '#howto', url: site + '/faq/' }] });
  }), ambiguousGuideUrl);
  await expectCauses(guideUrl, changedGuide((graph) => { graph[0].id = 42; delete graph[0]['@id']; }), [`JSON-LD avec un ${invalidId(42)}`]);
});

test('resolves the id alias under the context of its own node', async () => {
  // Without the Schema.org context, id is an unmapped term that expansion drops.
  const absolute = (id) => ({ '@id': howToId, id, 'https://schema.org/name': 'Guide' });
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</body>', jsonLd(absolute('#other')) + '</body>')));
  await expectCauses(guideUrl, changed(guideUrl, (body) => body.replace('</body>',
    jsonLd({ ...absolute('#other'), '@context': 'https://schema.org/' }) + '</body>')), [collidingIds]);
  // Expansion ignores the context of a nested map.
  await expectCauses(guideUrl, changedGuide(([howTo]) => { howTo['@nest'] = { '@context': null, id: howToId }; }), [collidingIds]);
});

test('keeps conflicting URL values introduced through @nest', async () => {
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0].url = site + '/';
    data['@graph'][0]['@nest'] = { url: guideUrl };
  })), [`JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé absent ou illisible)`]);
});

test('compares the non-null URL values of the only declaration under @nest', async () => {
  const withNestedUrl = (url) => changed(guideUrl, editGraph('/guide/', (data) => {
    const howTo = data['@graph'][0];
    delete howTo.url;
    howTo['@nest'] = { url };
  }));
  await expectAccepted(guideUrl, withNestedUrl([null, guideUrl]));
  await expectCauses(guideUrl, withNestedUrl([null, guideUrl, site + '/']),
    [`JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé absent ou illisible)`]);
});

for (const property of ['schema:url', 'http://schema.org/url', 'https://schema.org/url']) {
  test(`recognizes ${property} as the only HowTo URL`, async () => {
    await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      const [howTo] = data['@graph'];
      delete howTo.url;
      howTo[property] = { '@id': guideUrl };
    })));
  });

  test(`rejects ${property} when it conflicts with the bare HowTo URL`, async () => {
    await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      data['@graph'][0][property] = { '@id': site + '/not-fr/' };
    })), [`JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé absent ou illisible)`]);
  });
}

test('recognizes a HowTo URL in @nest and ignores null and foreign property values', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    const [howTo] = data['@graph'];
    howTo.url = [null, []];
    howTo['https://example.test/url'] = site + '/other/';
    howTo['@nest'] = { 'schema:url': [null, [{ '@id': guideUrl }]] };
  })));
});

test('recognizes equivalent URL reference keys on the French home page', async () => {
  const url = site + '/fr/';
  await expectAccepted(url, changed(url, editGraph('/fr/', (data) => {
    const [, source] = data['@graph'];
    source['schema:codeRepository'] = source.codeRepository;
    source['https://schema.org/targetProduct'] = source.targetProduct;
    delete source.codeRepository;
    delete source.targetProduct;
  })));
});

for (const empty of [[], null, [null, [[], null]]]) {
  for (const emptyInNest of [true, false]) {
    test('preserves the URL when ' + JSON.stringify(empty) + ' is supplied ' + (emptyInNest ? 'inside' : 'outside') + ' @nest', async () => {
      await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
        const howTo = data['@graph'][0];
        howTo.url = emptyInNest ? guideUrl : empty;
        howTo['@nest'] = { url: emptyInNest ? empty : guideUrl };
      })));
    });
  }
}

for (const item of [[], null, [null, []]]) {
  test('ignores a contribution of ' + JSON.stringify(item) + ' under @nest on the last breadcrumb entry', async () => {
    await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      const entry = data['@graph'][1].itemListElement.at(-1);
      delete entry.item;
      entry['@nest'] = { item };
    })));
  });
}

for (const [form, value] of [
  ['@list', [{ '@type': 'Thing' }]],
  ['@set', [42]],
]) {
  const member = { '@nest': { [form]: value } };
  const reverse = { 'https://schema.org/subjectOf': member };
  test('rejects an invalid @reverse target that unfolds to ' + form, async () => {
    await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      data['@graph'][0]['@reverse'] = reverse;
    })), [invalidReverse(reverse)]);
  });
  test('rejects an invalid @included member that unfolds to ' + form, async () => {
    await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      data['@graph'][0]['@included'] = member;
    })), [invalidIncluded(member)]);
  });
}

test('validates a @set revealed by @nest and counts the HowTo only in @included', async () => {
  const member = { '@nest': { '@set': [secondHowTo] } };
  await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0]['@reverse'] = { 'https://schema.org/subjectOf': member };
  })));
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0]['@included'] = member;
  })), twoHowTos);
});

test('keeps the @nest diagnostic on an invalid @reverse target', async () => {
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0]['@reverse'] = { 'https://schema.org/subjectOf': { '@nest': 42 } };
  })), [invalidKeyword('@nest', 'un objet ou un tableau d’objets sans @value', 42)]);
});

for (const [name, path, change, expected] of [
  ['a wrong type', '/guide/', (data) => { data['@graph'][0]['@type'] = 'Article'; }, ['JSON-LD sans nœud HowTo']],
  // A JSON-LD processor rejects the whole document for these types, even beside valid ones.
  ['a number beside the expected type', '/guide/', (data) => { data['@graph'][0]['@type'] = ['HowTo', 42]; }, [invalidType(['HowTo', 42])]],
  ...[null, ['Organization', 42], ['HowTo', { '@id': 'Thing' }]].map((type) => [
    'an additional node of type ' + JSON.stringify(type), '/guide/', (data) => { data['@graph'].push({ '@type': type }); }, [invalidType(type)],
  ]),
  ['a duplicate node', '/weapons/', (data) => { data['@graph'].push(data['@graph'][0]); }, ['JSON-LD avec 2 nœuds ItemList (attendu un seul)']],
  ['the English graph in French', '/fr/faq/', () => structuredData('/faq/'), [
    `JSON-LD FAQPage : @id divergent (attendu ${site}/fr/faq/#faq, observé "${site}/faq/#faq")`,
    `JSON-LD FAQPage : url divergent (attendu ${site}/fr/faq/, observé "${site}/faq/")`,
    divergentTrail(site + '/fr/', site + '/fr/faq/'),
  ]],
  ['the French home graph in English', '/weapons/', (data) => { data['@graph'][1].itemListElement[0].item = site + '/fr/'; },
    [divergentTrail(site + '/', site + '/weapons/')]],
  ['no breadcrumb', '/guide/', (data) => { data['@graph'].pop(); }, ['JSON-LD sans nœud BreadcrumbList']],
  ['a numeric @id on BreadcrumbList', '/guide/', (data) => { data['@graph'][1]['@id'] = 42; },
    [`JSON-LD avec un ${invalidId(42)}`]],
  ['a numeric @id on a ListItem', '/guide/', (data) => {
    data['@graph'][1].itemListElement[0]['@id'] = 42;
  }, [`JSON-LD BreadcrumbList : ListItem à la position 1 avec un ${invalidId(42)}`]],
  ['a numeric @id on a graph member without a type', '/guide/', (data) => {
    data['@graph'].push({ '@id': 42, name: 'Guide' });
  }, [`JSON-LD avec un ${invalidId(42)}`]],
  ['a reversed breadcrumb', '/guide/', (data) => { data['@graph'][1].itemListElement.forEach((entry, i) => { entry.position = 2 - i; }); },
    [divergentTrail(site + '/', guideUrl)]],
  ['a breadcrumb without positions', '/guide/', (data) => { for (const entry of data['@graph'][1].itemListElement) delete entry.position; },
    [divergentTrail(site + '/', guideUrl)]],
  ['a gap between breadcrumb positions', '/guide/', (data) => { data['@graph'][1].itemListElement[1].position = 3; },
    [divergentTrail(site + '/', guideUrl)]],
  ['breadcrumb entries of another type', '/guide/', (data) => {
    for (const entry of data['@graph'][1].itemListElement) entry['@type'] = 'Person';
  }, [divergentTrail(site + '/', guideUrl)]],
  ...[
    { '@type': ['ListItem', 42] },
    { '@context': null },
    { '@context': { ListItem: 'https://example.test/ListItem' } },
    { '@context': [null, { '@vocab': 'https://example.test/' }] },
    { '@context': 'https://example.test' },
    { '@value': 'Guide' },
    // Schema.org defines ListItem itself, so this one keeps its meaning. The probe resolves
    // no context: it refuses any other than Schema.org's, as it does on the main nodes.
    { '@context': { '@vocab': 'https://example.test/' } },
  ].map((change) => [
    'a breadcrumb entry changed by ' + JSON.stringify(change), '/guide/', (data) => {
      Object.assign(data['@graph'][1].itemListElement[1], change);
    }, [divergentTrail(site + '/', guideUrl)],
  ]),
  ...[
    { '@type': 'Person', position: 2, item: site + '/docs/' },
    site + '/docs/',
    ...[undefined, null, 'invalid URL', 'https://invalid host/', '/docs/', 'https:docs/', 'mailto:docs@example.test',
      // The URL parser would silently repair these.
      'https:///docs/', 'https://\\docs/', site + '\\docs/', site + '/docs /', site + '/do\tcs/', site + '/docs/\n', site + '/docs/\0',
      [site + '/docs/'], { name: 'Docs' }, { '@id': 'invalid URL' }, { '@id': site + '/docs/', '@value': 'Docs' }].map((item) => ({ '@type': 'ListItem', position: 2, item })),
  ].map((step) => [
    'the intermediate breadcrumb entry ' + JSON.stringify(step), '/guide/', (data) => {
      const trail = data['@graph'][1].itemListElement;
      // Text has no position: the two valid entries around it stay consecutive.
      if (typeof step === 'object') trail[1].position = 3;
      trail.splice(1, 0, step);
    }, [divergentTrail(site + '/', guideUrl)],
  ]),
  // A JSON-LD processor rejects the whole document for these objects, even if their @id is right.
  ...[{ '@value': 'Accueil' }, { '@list': [] }, { '@set': [] }, { '@type': 42 }, { '@type': ['WebPage', null] }].flatMap((extra) => [0, 1].map((index) => [
    `${JSON.stringify(extra)} beside the @id of breadcrumb item ${index + 1}`, '/guide/', (data) => {
      const entry = data['@graph'][1].itemListElement[index];
      entry.item = { '@id': entry.item, ...extra };
    }, [divergentTrail(site + '/', guideUrl)],
  ])),
  ...['@value', '@list', '@set'].map((keyword) => [`${keyword} on an expected node`, '/guide/', (data) => { data['@graph'][0][keyword] = []; }, [invalidNode(keyword)]]),
  ['@value on a duplicate node', '/guide/', (data) => { data['@graph'].push({ ...data['@graph'][0], '@value': 'Guide' }); }, [invalidNode('@value')]],
  ['@value beside @graph at the root without a type', '/guide/', (data) => { data['@value'] = 'Guide'; },
    ['JSON-LD avec un nœud invalide (@value incompatible avec @graph)']],
  ['@value beside @id in a graph member without a type', '/guide/', (data) => {
    data['@graph'].push({ '@id': guideUrl + '#extra', '@value': 'Guide' });
  }, ['JSON-LD avec un nœud invalide (@value incompatible avec @id)']],
  ['@set beside @graph at the root without a type', '/guide/', (data) => { data['@set'] = []; },
    ['JSON-LD avec un nœud invalide (@set incompatible avec @graph)']],
  ['@value beside @set in a graph member without a type', '/guide/', (data) => {
    data['@graph'].push({ '@value': 'Guide', '@set': [] });
  }, ['JSON-LD avec un nœud invalide (@value incompatible avec @set)']],
  ...[
    [{ '@list': [], '@id': 'https://example.org/list' }, '@list incompatible avec @id'],
    [{ '@set': [], '@list': [] }, '@list incompatible avec @set'],
    [{ '@value': 'Guide', '@list': [] }, '@value incompatible avec @list'],
  ].map(([member, conflict]) => [
    'the graph member without a type ' + JSON.stringify(member), '/guide/', (data) => { data['@graph'].push(member); },
    [`JSON-LD avec un nœud invalide (${conflict})`],
  ]),
  ['@list beside @graph at the root without a type', '/guide/', (data) => { data['@list'] = []; },
    ['JSON-LD avec un nœud invalide (@list incompatible avec @graph)']],
  ['an invalid local context on the first breadcrumb item reference', '/guide/', (data) => {
    const entry = data['@graph'][1].itemListElement[0];
    entry.item = { '@id': entry.item, '@context': { '@version': 2 } };
  }, [invalidLocalContext('BreadcrumbList : item du ListItem à la position 1', { '@version': 2 })]],
  ['an invalid local context on the home targetProduct reference', '/fr/', (data) => {
    data['@graph'][1].targetProduct['@context'] = { '@version': 2 };
  }, [invalidLocalContext('SoftwareSourceCode : targetProduct', { '@version': 2 })]],
  ['a value object as the repository', '/fr/', (data) => { data['@graph'][1].codeRepository['@value'] = 'GitHub'; },
    [`JSON-LD SoftwareSourceCode : codeRepository divergent (attendu ${repository}, observé absent ou illisible)`]],
  ['no reference to the home page in the breadcrumb', '/guide/', (data) => { delete data['@graph'][1].itemListElement[0].item; },
    [divergentTrail(site + '/', guideUrl)]],
  // Only a missing item stands for the containing page, not an unreadable one.
  ...[null, [], [null, []], 'invalid URL', { name: 'Guide' }].map((item) => [
    'the last breadcrumb item ' + JSON.stringify(item), '/guide/', (data) => { data['@graph'][1].itemListElement[1].item = item; },
    [divergentTrail(site + '/', guideUrl)],
  ]),
  ['an empty breadcrumb', '/guide/', (data) => { delete data['@graph'][1].itemListElement; }, [divergentTrail(site + '/', guideUrl)]],
  ['no identity', '/guide/', (data) => { delete data['@graph'][0]['@id']; data['@graph'][0].url = 1; }, [
    `JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé absent ou illisible)`,
    `JSON-LD HowTo : url divergent (attendu ${guideUrl}, observé absent ou illisible)`,
  ]],
  ['another context at the graph root', '/guide/', (data) => { data['@context'] = 'https://example.test'; },
    [invalidGraphContext('https://example.test')]],
  ['an invalid graph root context despite valid member contexts', '/guide/', (data) => {
    for (const node of data['@graph']) node['@context'] = data['@context'];
    data['@context'] = { '@version': 2 };
  }, [invalidGraphContext({ '@version': 2 })]],
  ['an invalid context on an additional graph member', '/guide/', (data) => {
    data['@graph'].push({ '@type': 'Organization', '@context': { '@version': 2 } });
  }, [invalidLocalContext('membre de @graph', { '@version': 2 })]],
  ['an invalid context on a graph member without a type', '/guide/', (data) => {
    data['@graph'].push({ '@context': { '@version': 2 }, name: 'Guide' });
  }, [invalidLocalContext('membre de @graph', { '@version': 2 })]],
  ['an invalid context in a graph with no typed nodes', '/guide/', (data) => {
    data['@graph'] = [{ '@context': { '@version': 2 }, name: 'Guide' }];
  }, [invalidLocalContext('membre de @graph', { '@version': 2 }), 'JSON-LD absent (attendu HowTo, BreadcrumbList)']],
  ['an invalid member context alongside a missing breadcrumb', '/guide/', (data) => {
    data['@graph'][1] = { '@type': 'Organization', '@context': { '@version': 2 } };
  }, [invalidLocalContext('membre de @graph', { '@version': 2 }), 'JSON-LD sans nœud BreadcrumbList']],
  ['an invalid context on an additional root without a graph', '/guide/',
    (data) => [data, { '@type': 'Organization', '@context': { '@version': 2 } }], [invalidLocalContext('racine', { '@version': 2 })]],
  ['another context on one node', '/guide/', (data) => { data['@graph'][0]['@context'] = 'http://schema.org'; },
    ['JSON-LD HowTo : @context divergent (attendu https://schema.org, observé "http://schema.org")']],
  ['no context', '/guide/', (data) => { delete data['@context']; }, ['HowTo', 'BreadcrumbList'].map((type) =>
    `JSON-LD ${type} : @context divergent (attendu https://schema.org, observé absent ou illisible)`)],
  ['an empty graph', '/guide/', (data) => { data['@graph'] = []; }, ['JSON-LD absent (attendu HowTo, BreadcrumbList)']],
  ['no object', '/guide/', () => [null, 1, 'HowTo'], ['JSON-LD absent (attendu HowTo, BreadcrumbList)']],
  ['no source code on the French home', '/fr/', (data) => { data['@graph'].pop(); }, ['JSON-LD sans nœud SoftwareSourceCode']],
  ['a game with only one of its types on the French home', '/fr/', (data) => { data['@graph'][0]['@type'] = 'VideoGame'; },
    ['JSON-LD sans nœud VideoGame et WebApplication']],
  ['the English home graph in French', '/fr/', () => structuredData('/'),
    [`JSON-LD VideoGame et WebApplication : url divergent (attendu ${site}/fr/, observé "${site}/")`]],
  ['another repository and product on the French home', '/fr/', (data) => {
    data['@graph'][1].codeRepository = 'https://github.com/bestter/Other';
    data['@graph'][1].targetProduct = { '@id': site + '/fr/#game' };
  }, [
    `JSON-LD SoftwareSourceCode : codeRepository divergent (attendu ${repository}, observé "https://github.com/bestter/Other")`,
    `JSON-LD SoftwareSourceCode : targetProduct divergent (attendu ${game}, observé "${site}/fr/#game")`,
  ]],
  // Expansion rejects the whole document for these keyword values, whatever the object that holds them.
  ...[42, null, ['step']].map((value) => [`the @index ${JSON.stringify(value)} on an expected node`, '/guide/',
    (data) => { data['@graph'][0]['@index'] = value; }, [invalidIndex(value)]]),
  ...[
    [], null, 'about', { '@type': 'Person' }, { about: 42 }, { about: { '@value': 'Guide' } }, { about: [{ '@id': guideUrl }, { '@list': [] }] },
    { '@context': { '@version': 2 }, about: { '@id': guideUrl } }, { about: { '@set': [{ '@id': guideUrl }, 42] } },
  ].map((value) => [`the @reverse ${JSON.stringify(value)} on an expected node`, '/guide/',
    (data) => { data['@graph'][0]['@reverse'] = value; }, [invalidReverse(value)]]),
  ...[
    [{ '@id': 42 }, `JSON-LD avec un ${invalidId(42)}`],
    [{ '@id': guideUrl, '@context': { '@version': 2 } }, invalidLocalContext('cible de @reverse', { '@version': 2 })],
    [{ '@id': guideUrl, '@type': ['WebPage', 42] }, invalidType(['WebPage', 42])],
    [{ '@id': guideUrl, '@index': 42 }, invalidIndex(42)],
    [{ '@id': guideUrl, '@set': [] }, 'JSON-LD avec un nœud invalide (@set incompatible avec @id)'],
    [[{ '@id': guideUrl }, [{ '@id': 42 }]], `JSON-LD avec un ${invalidId(42)}`],
    [{ '@set': [{ '@id': 42 }] }, `JSON-LD avec un ${invalidId(42)}`],
    [{ '@id': guideUrl, '@reverse': { about: { '@id': 42 } } }, `JSON-LD avec un ${invalidId(42)}`],
    [{ '@id': guideUrl, '@reverse': [] }, invalidReverse([])],
    [{ '@id': guideUrl, '@included': [{ '@id': 42 }] }, `JSON-LD avec un ${invalidId(42)}`],
  ].flatMap(([target, problem]) => {
    const reverse = { 'https://schema.org/subjectOf': target };
    const text = JSON.stringify(target);
    return [
      [`the @reverse target ${text} on an expected node`, '/guide/', (data) => { data['@graph'][0]['@reverse'] = reverse; }, [problem]],
      [`the @reverse target ${text} on a breadcrumb entry`, '/guide/', (data) => { data['@graph'][1].itemListElement[1]['@reverse'] = reverse; },
        [linked('BreadcrumbList : ListItem à la position 2', problem)]],
      [`the @reverse target ${text} on the home targetProduct reference`, '/fr/', (data) => { data['@graph'][1].targetProduct['@reverse'] = reverse; },
        [linked('SoftwareSourceCode : targetProduct', problem)]],
    ];
  }),
  ...[
    null, 'Guide', 42, { '@value': 'Guide' }, { '@list': [] }, [42], ['Guide'], [null], [{ '@value': 'Guide' }], [{ '@list': [] }],
    [{ '@id': guideUrl, name: 'Guide' }, 42], [[42]], { '@set': [42] }, [{ '@set': [{ '@set': 'Guide' }] }],
  ].flatMap((value) => [
    [`the @included ${JSON.stringify(value)} in the url reference of an expected node`, '/guide/',
      (data) => { data['@graph'][0].url = { '@id': guideUrl, '@included': value }; }, [invalidIncluded(value).replace('JSON-LD', 'JSON-LD HowTo : url')]],
    [`the @included ${JSON.stringify(value)} at the graph root`, '/guide/', (data) => { data['@included'] = value; }, [invalidIncluded(value)]],
  ]),
  ...[
    [{ '@id': 42 }, `JSON-LD avec un ${invalidId(42)}`],
    [{ '@type': 42 }, invalidType(42)],
    [{ '@context': { '@version': 2 }, name: 'Guide' }, invalidLocalContext('membre de @included', { '@version': 2 })],
    [{ '@context': { '@version': 2 }, '@graph': [] }, invalidGraphContext({ '@version': 2 })],
  ].map(([member, problem]) => [`the @included member ${JSON.stringify(member)} in the url reference of an expected node`, '/guide/',
    (data) => { data['@graph'][0].url = { '@id': guideUrl, '@included': [member] }; }, [linked('HowTo : url', problem)]]),
  ...[
    null, 'Guide', 42, { '@value': 'Guide' }, { '@list': [] }, [42], [null], [{ '@id': guideUrl, name: 'Guide' }, 42], { '@set': [42] },
  ].map((value) => [`the @included ${JSON.stringify(value)} on an expected node`, '/guide/',
    (data) => { data['@graph'][0]['@included'] = value; }, [invalidIncluded(value)]]),
  // The grammar (JSON-LD 1.1, sections 9.2 and 9.4) allows nothing but nodes, even in arrays where expansion ignores the rest.
  ...[42, 'bad', true, null, [42], ['bad'], [[null]], [{ '@id': '#step', name: 'Guide' }, 'bad']].flatMap((value) => [
    [`the @graph ${JSON.stringify(value)} on an expected node`, '/guide/',
      (data) => { data['@graph'][0]['@graph'] = value; }, [invalidGraph(value)]],
    [`the @graph ${JSON.stringify(value)} in the url reference of an expected node`, '/guide/',
      (data) => { data['@graph'][0].url = { '@id': guideUrl, '@graph': value }; }, [invalidGraph(value).replace('JSON-LD', 'JSON-LD HowTo : url')]],
  ]),
  ['the @graph 42 under @nest on an expected node', '/guide/', (data) => { data['@graph'][0]['@nest'] = { '@graph': 42 }; }, [invalidGraph(42)]],
  ['the @graph "bad" at the root', '/guide/', (data) => { data['@graph'] = 'bad'; },
    [invalidGraph('bad'), 'JSON-LD absent (attendu HowTo, BreadcrumbList)']],
  ['an invalid node beside text in a nested @graph', '/guide/', (data) => { data['@graph'][0]['@graph'] = ['bad', { '@index': 42 }]; },
    [invalidGraph(['bad', { '@index': 42 }]), invalidIndex(42)]],
  ['a numeric @index at the graph root', '/guide/', (data) => { data['@index'] = 42; }, [invalidIndex(42)]],
  ['an array as @reverse at the graph root', '/guide/', (data) => { data['@reverse'] = []; }, [invalidReverse([])]],
  ...[{ '@id': guideUrl + '#extra', name: 'Guide' }, { '@value': 'Guide' }, { '@list': [] }, { '@set': [] }].map((member) => [
    'a numeric @index on the graph member without a type ' + JSON.stringify(member), '/guide/',
    (data) => { data['@graph'].push({ ...member, '@index': 42 }); }, [invalidIndex(42)],
  ]),
  ['several invalid keyword values on one node', '/guide/', (data) => {
    Object.assign(data['@graph'][0], { '@id': 42, '@index': 42, '@included': 42, '@reverse': [] });
  }, [`JSON-LD avec un ${invalidId(42)}`, invalidIndex(42), invalidIncluded(42), invalidReverse([])]],
  ...[['@index', 42, invalidIndex(42)], ['@reverse', [], invalidReverse([])]].flatMap(([keyword, value, problem]) => {
    const detail = problem.slice('JSON-LD '.length);
    return [
      [`an invalid ${keyword} on a breadcrumb entry`, '/guide/', (data) => { data['@graph'][1].itemListElement[0][keyword] = value; },
        [`JSON-LD BreadcrumbList : ListItem à la position 1 ${detail}`]],
      [`an invalid ${keyword} on a breadcrumb item reference`, '/guide/', (data) => {
        const entry = data['@graph'][1].itemListElement[0];
        entry.item = { '@id': entry.item, [keyword]: value };
      }, [`JSON-LD BreadcrumbList : item du ListItem à la position 1 ${detail}`]],
      [`an invalid ${keyword} on the home targetProduct reference`, '/fr/', (data) => { data['@graph'][1].targetProduct[keyword] = value; },
        [`JSON-LD SoftwareSourceCode : targetProduct ${detail}`]],
    ];
  }),
  ...['@value', '@list', '@set'].flatMap((form) => [['@included', []], ['@reverse', {}]].map(([keyword, value]) => [
    `${form} beside ${keyword} in a graph member without a type`, '/guide/', (data) => { data['@graph'].push({ [form]: [], [keyword]: value }); },
    [`JSON-LD avec un nœud invalide (${form} incompatible avec ${keyword})`],
  ])),
  // Every place where expansion finds nodes, apart from the values of ordinary properties.
  ...[
    ['an array in the root @included', (data) => { data['@included'] = [secondHowTo]; }],
    ['an object in the root @included', (data) => { data['@included'] = secondHowTo; }],
    ['the @included of the expected node', (data) => { data['@graph'][0]['@included'] = [secondHowTo]; }],
    ['a graph member that only has @included', (data) => { data['@graph'].push({ '@included': [secondHowTo] }); }],
    ['an array in @set', (data) => { data['@graph'].push({ '@set': ['Guide', secondHowTo], '@index': 'extra' }); }],
    ['an object in @set', (data) => { data['@graph'].push({ '@set': secondHowTo }); }],
    ['a root @set', (data) => [data, { '@context': data['@context'], '@set': [secondHowTo] }]],
    ['a @set in @included', (data) => { data['@included'] = { '@set': [{ '@set': [secondHowTo] }] }; }],
    ['an @included in @set', (data) => { data['@graph'].push({ '@set': [{ '@type': 'Organization', '@included': [secondHowTo] }] }); }],
    ['a nested array', (data) => { data['@graph'].push([[secondHowTo]]); }],
    ['a nested graph', (data) => { data['@graph'].push({ '@id': guideUrl + '#graph', '@graph': [secondHowTo] }); }],
  ].map(([place, change]) => ['a second HowTo in ' + place, '/guide/', change, twoHowTos]),
  ...['@included', '@set'].flatMap((keyword) => [
    [`a numeric @index in ${keyword}`, '/guide/', (data) => { data['@graph'].push({ [keyword]: [{ '@type': 'Organization', '@index': 42 }] }); }, [invalidIndex(42)]],
    [`an invalid type in ${keyword}`, '/guide/', (data) => { data['@graph'].push({ [keyword]: [{ '@type': 42 }] }); }, [invalidType(42)]],
    [`an invalid context on a member of ${keyword}`, '/guide/', (data) => {
      data['@graph'].push({ [keyword]: [{ '@context': { '@version': 2 }, name: 'Guide' }] });
    }, [invalidLocalContext('membre de ' + keyword, { '@version': 2 })]],
    // The members inherit it: their types could mean anything.
    [`an invalid context on the container ${keyword} of the only HowTo`, '/guide/', (data) => {
      data['@graph'][0] = { '@context': 'http://schema.org', [keyword]: [data['@graph'][0]] };
    }, [invalidContainerContext(keyword, 'http://schema.org')]],
    [`no context around ${keyword}`, '/guide/', (data) => { delete data['@context']; data['@graph'] = [{ [keyword]: data['@graph'] }]; },
      ['HowTo', 'BreadcrumbList'].map((type) => `JSON-LD ${type} : @context divergent (attendu https://schema.org, observé absent ou illisible)`)],
  ]),
]) {
  test(`rejects structured data with ${name}`, async () => {
    await expectCauses(site + path, changed(site + path, editGraph(path, change)), expected);
  });
}

test('reports an empty graph and an unsupported context in separate JSON-LD blocks', async () => {
  const blocks = jsonLd({ '@context': 'https://schema.org', '@graph': [] }) + jsonLd({ '@context': {} });
  await expectCauses(guideUrl, changed(guideUrl, (body) => body.replace(allJsonLd, blocks)), [
    invalidLocalContext('racine', {}),
    'JSON-LD absent (attendu HowTo, BreadcrumbList)',
  ]);
});

test('validates a root @set before counting its members', async () => {
  const withSet = (extra) => changed(guideUrl, editGraph('/guide/', (data) => ({
    '@context': data['@context'], '@set': data['@graph'], ...extra,
  })));
  await expectCauses(guideUrl, withSet({ name: 'Guide' }), ['JSON-LD avec un nœud invalide (@set incompatible avec name)']);
  await expectAccepted(guideUrl, withSet({}));
  await expectAccepted(guideUrl, withSet({ '@index': 'guide' }));
  await expectAccepted(guideUrl, withSet({ name: null }));
  await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => ({
    name: 'Guide', '@set': data['@graph'].map((node) => ({ ...node, '@context': data['@context'] })),
  }))));
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'].push({ '@set': [secondHowTo], '@nest': { name: 'Guide' } });
  })), ['JSON-LD avec un nœud invalide (@set incompatible avec name)']);
});

for (const [owner, withIncludedSet] of [
  ['HowTo : url', (data, set) => { data['@graph'][0].url = { '@id': guideUrl, '@included': set }; }],
  ['BreadcrumbList : ListItem à la position 1', (data, set) => {
    data['@graph'][1].itemListElement[0]['@included'] = set;
  }],
  ['BreadcrumbList : item du ListItem à la position 1', (data, set) => {
    const [entry] = data['@graph'][1].itemListElement;
    entry.item = { '@id': entry.item, '@included': set };
  }],
]) {
  const withSet = (extra) => changed(guideUrl, editGraph('/guide/', (data) => {
    withIncludedSet(data, { '@set': [{ '@id': guideUrl + '#related' }], ...extra });
  }));
  const expected = [linked(owner, 'JSON-LD avec un nœud invalide (@set incompatible avec name)')];
  test(`rejects an invalid @set with inherited context in ${owner}`, async () => {
    await expectCauses(guideUrl, withSet({ name: 'Invalide' }), expected);
  });
  test(`rejects an invalid @set with local context in ${owner}`, async () => {
    await expectCauses(guideUrl, withSet({ '@context': 'https://schema.org/', name: 'Invalide' }), expected);
  });
  test(`accepts a valid @set in ${owner}`, async () => {
    await expectAccepted(guideUrl, withSet({}));
  });
}

test('applies a local @reverse context to its targets and their subnodes', async () => {
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => [data, {
    '@id': guideUrl + '#reverse',
    '@reverse': {
      '@context': 'https://schema.org/',
      about: { '@included': { '@set': [{ '@id': guideUrl + '#related' }], name: 'Invalide' } },
    },
  }])), ['JSON-LD avec un nœud invalide (@set incompatible avec name)']);
});

for (const prefix of ['', 'schema:', 'http://schema.org/', 'https://schema.org/']) {
  const howTo = prefix + 'HowTo';
  test(`recognizes ${howTo} as the only HowTo`, async () => {
    await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      data['@graph'][0]['@type'] = howTo;
      data['@graph'][0]['@context'] = 'https://schema.org/';
    })));
  });
  test(`counts ${howTo} as a second HowTo`, async () => {
    await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      data['@graph'].push({ ...secondHowTo, '@type': howTo });
    })), twoHowTos);
  });
  test(`recognizes ${prefix}ListItem in a breadcrumb`, async () => {
    await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      const [first, last] = data['@graph'][1].itemListElement;
      first['@type'] = ['Thing', prefix + 'ListItem'];
      first['@context'] = 'https://schema.org/';
      last['@type'] = prefix + 'ListItem';
    })));
  });
}

test('does not count multiple equivalent types on the same HowTo as duplicates', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'][0]['@type'] = ['HowTo', 'schema:HowTo', 'http://schema.org/HowTo'];
  })));
});

test('does not apply the Schema.org prefix outside its context or match other namespaces', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'].push({ ...secondHowTo, '@type': 'https://example.test/HowTo' });
    return [data, { ...secondHowTo, '@type': 'schema:HowTo' }];
  })));
});

test('reports a missing BreadcrumbList alongside a local JSON-LD error', async () => {
  for (const member of [{ '@index': 42 }, { '@set': [], '@index': 42 }]) {
    await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
      data['@graph'][1] = member;
    })), [invalidIndex(42), 'JSON-LD sans nœud BreadcrumbList']);
  }
});

test('an unreadable reverse target cannot hide a missing BreadcrumbList', async () => {
  await expectCauses(guideUrl, changed(guideUrl, editGraph('/guide/', (data) => {
    data['@graph'].pop();
    data['@graph'][0]['@reverse'] = { about: { '@type': 42 } };
  })), [invalidType(42), 'JSON-LD sans nœud BreadcrumbList']);
});

test('rejects invalid JSON-LD without claiming that its nodes are missing', async () => {
  const url = site + '/faq/';
  const invalid = '<script type="application/ld+json">{</script></head>';
  for (const change of [
    (body) => body.replace('{"@context"', '{@context"'),
    // The unreadable block may hold the breadcrumb.
    (body) => editGraph('/faq/', (data) => { data['@graph'].pop(); })(body).replace('</head>', invalid),
  ]) {
    const { code, report } = await observe({ [url]: changed(url, change) });
    assert.equal(code, 1, report);
    const observed = causes(report, url);
    assert.equal(observed.length, 1, report);
    assert.match(observed[0], /^JSON-LD illisible \(.*JSON.*\)$/);
  }
});

test('still verifies the readable JSON-LD blocks after an invalid one', async () => {
  const { report } = await observe({ [guideUrl]: changed(guideUrl, (body) => body
    .replace('#howto', '#other').replace('</head>', '<script type="application/ld+json">{</script></head>')) });
  const [unreadable, ...others] = causes(report, guideUrl);
  assert.match(unreadable, /^JSON-LD illisible/);
  assert.deepEqual(others, [`JSON-LD HowTo : @id divergent (attendu ${guideUrl}#howto, observé "${guideUrl}#other")`]);
});

// JSON-LD readers look for the HTML script element, not for its SVG or MathML namesakes.
for (const parent of ['svg', 'math']) {
  test(`does not count the JSON-LD graph of a script in the ${parent} namespace`, async () => {
    const wrap = (block) => `<${parent}>${block}</${parent}>`;
    await expectCauses(guideUrl, changed(guideUrl, (body) => withoutJsonLd(body).replace('</body>', wrap(jsonLd(structuredData('/guide/'))) + '</body>')),
      ['JSON-LD absent (attendu HowTo, BreadcrumbList)']);
    // The HTML graph still counts, once, beside a copy that readers ignore.
    await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</body>', wrap(body.match(allJsonLd)[0]) + '</body>')));
  });
}

test('accepts the JSON-LD graph of an HTML script inside an SVG foreignObject', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => withoutJsonLd(body)
    .replace('</body>', `<svg><foreignObject>${body.match(allJsonLd)[0]}</foreignObject></svg></body>`)));
});

for (const parent of ['head', 'body']) {
  test(`does not count the only JSON-LD graph in a ${parent} noscript`, async () => {
    const endTag = `</${parent}>`;
    await expectCauses(guideUrl, changed(guideUrl, (body) => withoutJsonLd(body)
      .replace(endTag, `<noscript>${body.match(allJsonLd)[0]}</noscript>${endTag}`)),
    ['JSON-LD absent (attendu HowTo, BreadcrumbList)']);
  });
}

test('ignores duplicate and invalid JSON-LD in noscript beside the live graph', async () => {
  const fallback = '<script type="application/ld+json" src="/fallback.json">{</script>';
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body
    .replace('</body>', `<noscript><div>${body.match(allJsonLd)[0]}${fallback}</div></noscript></body>`)));
});

test('counts a live HTML JSON-LD graph beneath an SVG element named noscript', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => withoutJsonLd(body)
    .replace('</body>', `<svg><noscript><foreignObject>${body.match(allJsonLd)[0]}</foreignObject></noscript></svg></body>`)));
});

for (const [name, change] of [
  ['as the only graph', (body) => body.replace('ld+json"', 'ld+json" src="/graph.json"')],
  ['empty beside the expected graph', (body) => body.replace('</head>', '<script type="application/ld+json" src="/graph.json"></script></head>')],
  ['repeating the expected graph', (body) => body.replace(allJsonLd, (block) => block + block.replace('ld+json"', 'ld+json" src=""'))],
]) {
  test('rejects a JSON-LD block with a src attribute ' + name, async () => {
    await expectCauses(guideUrl, changed(guideUrl, change), ['JSON-LD avec un attribut src (attendu un bloc en ligne)']);
  });
}

// An HTML data block needs a valid MIME type string, whose grammar is the media type of RFC 9110, section 8.3.1.
const withScriptType = (type) => (body) => body.replace('type="application/ld+json"', () => `type='${type}'`);
const invalidScriptType = (type) =>
  `JSON-LD avec un attribut type invalide (attendu application/ld+json, avec des paramètres valides s’il y en a, observé ${JSON.stringify(type)})`;

for (const type of [
  'application/ld+json; INVALID ==', 'application/ld+json; charset', 'application/ld+json; charset=', 'application/ld+json; charset =utf-8',
  'application/ld+json; charset="utf-8', 'application/ld+json; charset=utf-8 profile=x', 'application/ld+json;charset=utf-8 ',
  'application/ld+json;profile=http://www.w3.org/ns/json-ld#expanded', ' application/ld+json', 'application/ld+json\n', 'application/ld+json\u00a0;',
  'application/ld+json; note="a\nb"', 'application/ld+json; note="a\\\u0001"', 'application/ld+json; note="→"', 'application/ld+json; note="a"b"',
]) {
  test('rejects the only JSON-LD block with the script type ' + JSON.stringify(type), async () => {
    await expectCauses(guideUrl, changed(guideUrl, withScriptType(type)), [invalidScriptType(type)]);
  });
}

for (const type of [
  'application/ld+json', 'application/ld+json;', 'application/ld+json ;; \t', 'Application/LD+JSON;Charset=UTF-8 ; x=y',
  'application/ld+json; profile="http://www.w3.org/ns/json-ld#expanded"; note="a;b \\" é"',
]) {
  test('accepts the only JSON-LD block with the script type ' + JSON.stringify(type), async () => {
    await expectAccepted(guideUrl, changed(guideUrl, withScriptType(type)));
  });
}

test('reports an invalid JSON-LD script type beside the expected graph and together with a src attribute', async () => {
  const type = 'application/ld+json; INVALID ==';
  const extra = (attributes) => changed(guideUrl, (body) => body.replace('</head>', `<script type="${type}"${attributes}>{}</script></head>`));
  await expectCauses(guideUrl, extra(''), [invalidScriptType(type)]);
  await expectCauses(guideUrl, extra(' src="/graph.json"'), [invalidScriptType(type), 'JSON-LD avec un attribut src (attendu un bloc en ligne)']);
});

test('reads a long invalid script type without backtracking and truncates it in the diagnostic', async () => {
  const type = 'application/ld+json' + ('; \t'.repeat(20) + ' '.repeat(2_000)).repeat(20) + '; a=b'.repeat(2_000) + '; INVALID ==';
  const start = performance.now();
  const shown = JSON.stringify(type).slice(0, 200) + '…';
  await expectCauses(guideUrl, changed(guideUrl, withScriptType(type)), [invalidScriptType('').replace('""', () => shown)]);
  assert.ok(performance.now() - start < 5_000);
});

test('accepts other scripts with a src attribute', async () => {
  await expectAccepted(guideUrl, changed(guideUrl, (body) => body.replace('</head>', '<script type="module" src="/main.js"></script></head>')));
});

for (const [name, path, change] of [
  ['types in arrays', '/guide/', (data) => { for (const node of data['@graph']) node['@type'] = [node['@type'], 'Thing']; }],
  ['another node order', '/fr/', (data) => { data['@graph'].reverse(); }],
  ['an additional node and property', '/faq/', (data) => {
    data['@graph'].unshift({ '@type': 'Organization', '@id': site + '/#team' });
    data['@graph'][1].dateModified = '2026-12-01';
  }],
  ['additional graph members that inherit or repeat the Schema.org context', '/guide/', (data) => {
    data['@graph'].push({ '@type': 'Organization' }, { '@type': 'Organization', '@context': 'https://schema.org' },
      { '@context': 'https://schema.org/', name: 'Guide' });
  }],
  ['valid graph members without a type', '/guide/', (data) => {
    data['@graph'].push({ '@id': guideUrl + '#extra', name: 'Guide' }, { '@value': 'Guide', '@language': 'en' }, { '@set': [] });
  }],
  ['valid list objects in the graph', '/guide/', (data) => {
    data['@graph'].push({ '@list': [] }, { '@list': ['Guide', { '@id': guideUrl }], '@index': 'extra' });
  }],
  ['nodes without a graph', '/weapons/', (data) => data['@graph'].map((node) => ({ '@context': 'https://schema.org/', ...node }))],
  ['string references', '/fr/', (data) => { Object.assign(data['@graph'][1], { codeRepository: repository, targetProduct: game }); }],
  ['home references that repeat the Schema.org context', '/fr/', (data) => {
    const source = data['@graph'][1];
    source.codeRepository['@context'] = 'https://schema.org';
    source.targetProduct['@context'] = 'https://schema.org/';
  }],
  ['breadcrumb entries in another order and an intermediate page', '/guide/', (data) => {
    const trail = data['@graph'][1].itemListElement;
    trail[1].position = 3;
    trail.push({ '@type': 'ListItem', position: 2, item: { '@id': site + '/docs/' } });
  }],
  ...[site + '/docs/', 'http://example.test', 'HTTPS://example.test/é/a%20b?c=/d', { '@id': site + '/docs/#top', name: 'Docs' }].map((item) => [
    'the intermediate breadcrumb item ' + JSON.stringify(item), '/guide/', (data) => {
      const trail = data['@graph'][1].itemListElement;
      trail[1].position = 3;
      trail.splice(1, 0, { '@type': 'ListItem', position: 2, item });
    },
  ]),
  ['breadcrumb items as typed references', '/guide/', (data) => {
    for (const entry of data['@graph'][1].itemListElement) entry.item = { '@id': entry.item, '@type': ['WebPage'], '@index': 'page', name: 'Page' };
  }],
  ['breadcrumb item references that repeat the Schema.org context', '/guide/', (data) => {
    const [first, last] = data['@graph'][1].itemListElement;
    first.item = { '@id': first.item, '@context': 'https://schema.org' };
    last.item = { '@id': last.item, '@context': 'https://schema.org/' };
  }],
  // Google then uses the URL of the containing page.
  ['no item on the last of two breadcrumb entries', '/guide/', (data) => { delete data['@graph'][1].itemListElement[1].item; }],
  ['no item on the last of three breadcrumb entries', '/guide/', (data) => {
    const trail = data['@graph'][1].itemListElement;
    trail[1] = { '@type': 'ListItem', position: 3 };
    trail.splice(1, 0, { '@type': 'ListItem', position: 2, item: site + '/docs/' });
  }],
  ['breadcrumb entry types in arrays', '/guide/', (data) => {
    for (const entry of data['@graph'][1].itemListElement) entry['@type'] = ['Thing', 'ListItem'];
  }],
  ['relative @id strings on the breadcrumb and its entries', '/guide/', (data) => {
    const breadcrumb = data['@graph'][1];
    breadcrumb['@id'] = '#breadcrumb';
    for (const entry of breadcrumb.itemListElement) entry['@id'] = `#step-${entry.position}`;
  }],
  ['the Schema.org context with a trailing slash at the graph root', '/guide/', (data) => {
    data['@context'] = 'https://schema.org/';
  }],
  ['breadcrumb entries that inherit the context of the breadcrumb itself', '/guide/', (data) => {
    for (const node of data['@graph']) node['@context'] = data['@context'];
    delete data['@context'];
  }],
  ...['https://schema.org', 'https://schema.org/'].map((context) => [
    `a breadcrumb entry that repeats the context ${context} after one that inherits it`, '/guide/', (data) => {
      data['@graph'][1].itemListElement[1]['@context'] = context;
    },
  ]),
  ...['@included', '@set'].flatMap((keyword) => [
    [`the only HowTo in ${keyword}`, '/guide/', (data) => { data['@graph'][0] = { [keyword]: [data['@graph'][0]] }; }],
    [`the only HowTo as an object in ${keyword}`, '/guide/', (data) => { data['@graph'][0] = { [keyword]: data['@graph'][0] }; }],
    [`all nodes in a root ${keyword} instead of a graph`, '/fr/', (data) => ({ '@context': data['@context'], [keyword]: data['@graph'] })],
    [`all nodes in a ${keyword} that declares the context missing at the root`, '/guide/', (data) => ({
      '@graph': { '@context': 'https://schema.org/', [keyword]: data['@graph'] },
    })],
    [`a ${keyword} without nodes`, '/guide/', (data) => { data['@graph'].push({ [keyword]: [] }, { [keyword]: { '@set': [] } }); }],
  ]),
  ['a @set that only holds values', '/guide/', (data) => { data['@graph'].push({ '@set': ['Guide', null, { '@value': 'Guide' }] }); }],
  ['a valid @included on an expected node, its url and a breadcrumb entry', '/guide/', (data) => {
    const page = { '@type': 'WebPage', '@id': guideUrl, name: 'Guide' };
    data['@graph'][0]['@included'] = [page];
    data['@graph'][0].url = { '@id': guideUrl, '@included': [page, { '@set': [page] }] };
    data['@graph'][1].itemListElement[0]['@included'] = page;
  }],
  ['the only HowTo in the @included of the breadcrumb', '/guide/', (data) => {
    data['@graph'][1]['@included'] = data['@graph'].shift();
  }],
  // Expansion drops these nodes with the list.
  ['a second HowTo in a list object of the graph', '/guide/', (data) => { data['@graph'].push({ '@list': [secondHowTo] }); }],
  // An ordinary property describes its own node: the page can mention other guides.
  ['a second HowTo in an ordinary property', '/guide/', (data) => { data['@graph'][0].isPartOf = { '@type': 'HowTo', hasPart: [secondHowTo] }; }],
  ['a second HowTo in the @included of a reference', '/guide/', (data) => { data['@graph'][0].url = { '@id': guideUrl, '@included': [secondHowTo] }; }],
  ['a second HowTo as a @reverse target', '/guide/', (data) => {
    data['@graph'][0]['@reverse'] = { about: [secondHowTo, { '@type': 'WebPage', '@included': [secondHowTo] }] };
  }],
  ['@index strings on every kind of object', '/guide/', (data) => {
    data['@index'] = '';
    data['@graph'][0]['@index'] = 'guide';
    data['@graph'][1].itemListElement[0]['@index'] = 'home';
    data['@graph'].push({ '@value': 'Guide', '@index': 'text' }, { '@set': [], '@index': 'set' });
  }],
  ...[
    {}, { about: { '@id': guideUrl } }, { about: [{ '@type': 'WebPage', name: 'Guide' }, null], hasPart: { '@set': [{ '@id': guideUrl }] } },
    { '@context': 'https://schema.org', about: { '@id': guideUrl } },
    { 'https://schema.org/subjectOf': { '@type': 'WebPage', '@id': guideUrl, '@context': 'https://schema.org/', '@index': 'page' } },
    // Whether text is a reference depends on the context.
    { about: guideUrl },
  ].map((value) => ['the @reverse ' + JSON.stringify(value), '/guide/', (data) => {
    data['@graph'][0]['@reverse'] = value;
    data['@graph'][1].itemListElement[0]['@reverse'] = value;
  }]),
]) {
  test(`accepts structured data with ${name}`, async () => {
    await expectAccepted(site + path, changed(site + path, editGraph(path, change)));
  });
}

test('accepts nodes split across JSON-LD blocks in the head and body, whatever the case of the media type', async () => {
  const { '@context': context, '@graph': [howTo, trail] } = structuredData('/guide/');
  await expectAccepted(guideUrl, changed(guideUrl, (body) => withoutJsonLd(body)
    .replace('</head>', jsonLd({ '@context': context, ...howTo }).replace('ld+json', 'LD+JSON; charset=utf-8') + '</head>')
    .replace('</body>', jsonLd({ '@context': context, '@graph': trail }) + '</body>')));
});

for (const [name, change, expected] of [
  ['no date', (entry) => entry.replace(/<lastmod>.*<\/lastmod>/, ''), `lastmod absent pour ${guideUrl}`],
  ['two dates', (entry) => entry.replace(/<lastmod>.*<\/lastmod>/, '$&$&'), `lastmod en double pour ${guideUrl}`],
  ...['2026-02-31', '2026-13-01', '2026-12', '2026-12-20T00:00:00Z', '20 Dec 2026', ''].map((value) => [
    'the invalid date ' + JSON.stringify(value), lastmod(value),
    `lastmod invalide pour ${guideUrl} (attendu une vraie date AAAA-MM-JJ, observé ${JSON.stringify(value)})`,
  ]),
  ['a date in a child element', lastmod('<date>2019-12-01</date>'),
    `lastmod avec un élément enfant pour ${guideUrl} (attendu une date en texte seul)`],
  ['the next UTC day', lastmod('2026-12-22'), `lastmod dans le futur pour ${guideUrl} (observé 2026-12-22, contrôle du 2026-12-21 UTC)`],
]) {
  test('rejects a sitemap entry with ' + name, async () => {
    await expectCauses(sitemapUrl, changed(sitemapUrl, sitemapEntry(guideUrl, change)), [expected], { now: december21 });
  });
}

test('accepts the UTC day of the run from its first to its last millisecond', async () => {
  const response = changed(sitemapUrl, sitemapEntry(guideUrl, lastmod('\t\r\n 2026-12-21 \t\r\n')));
  for (const time of ['00:00:00.000', '23:59:59.999']) {
    await expectAccepted(sitemapUrl, response, { now: Date.parse(`2026-12-21T${time}Z`) });
  }
});

test('rejects non-XML whitespace around sitemap lastmod and loc values', async () => {
  const nbspDate = '\u00a02026-12-21\u00a0';
  await expectCauses(sitemapUrl, changed(sitemapUrl, sitemapEntry(guideUrl, lastmod(nbspDate))), [
    `lastmod invalide pour ${guideUrl} (attendu une vraie date AAAA-MM-JJ, observé ${JSON.stringify(nbspDate)})`,
  ], { now: december21 });
  const nbspLoc = `\u00a0${guideUrl}\u00a0`;
  await expectCauses(sitemapUrl, changed(sitemapUrl, (body) => body.replace(`<loc>${guideUrl}</loc>`, `<loc>${nbspLoc}</loc>`)), [
    `sitemap divergent (URL manquantes : ${guideUrl}, inattendues : 1, doublons : 0)`,
    'URL inattendue dans le sitemap : l’entrée 3 (loc masqué)',
  ], { now: december21 });
});

test('accepts a text date beside an XML comment', async () => {
  await expectAccepted(sitemapUrl, changed(sitemapUrl, sitemapEntry(guideUrl, lastmod('<!-- note -->2026-12-21'))), { now: december21 });
});

test('truncates long invalid sitemap lastmod values in diagnostics', async () => {
  const longDate = 'x'.repeat(250);
  const shown = JSON.stringify(longDate).slice(0, 200) + '…';
  await expectCauses(sitemapUrl, changed(sitemapUrl, sitemapEntry(guideUrl, lastmod(longDate))), [
    `lastmod invalide pour ${guideUrl} (attendu une vraie date AAAA-MM-JJ, observé ${shown})`,
  ], { now: december21 });
});

test('accepts the variants and dates of the repository sitemap from its latest date', async () => {
  const latest = [...publishedSitemap.matchAll(/<lastmod>([^<]*)/g)].map(([, date]) => date).sort().at(-1);
  await expectAccepted(sitemapUrl, () => siteDocument(publishedSitemap, 'application/xml'), { now: Date.parse(latest) });
});

test('reports every independent cause on a single line for a page', async () => {
  await expectCauses(guideUrl, changed(guideUrl, withoutAlternates, { 'X-Robots-Tag': 'nosnippet' }),
    [forbiddenSnippet('nosnippet', 'X-Robots-Tag'), missingAlternates('HTML', guideUrl)]);
  await expectCauses(guideUrl, () => reply(html({ path: '/guide/', robotsTag: 'noindex, nosnippet', canonical: site + '/', discovery: false })
    .replace('lang="en"', 'lang="fr"'), 'text/html', {
    headers: { 'X-Robots-Tag': 'none', Link: '</>; rel=canonical, </>; rel=alternate; hreflang=fr' },
  }), [
    'langue attendue en, observée "fr"',
    `canonique absente ou divergente (attendu ${guideUrl})`,
    `canonique HTTP divergente (attendu ${guideUrl})`,
    'noindex ou none présent dans le HTML',
    forbiddenSnippet('nosnippet', 'le HTML'),
    'noindex ou none présent dans X-Robots-Tag',
    missingAlternates('HTML', guideUrl),
    `variantes HTTP Link divergentes pour ${guideUrl} (mal ciblées : fr → "${site}/" au lieu de ${frenchGuideUrl})`,
    'JSON-LD absent (attendu HowTo, BreadcrumbList)',
    `en-tête HTTP Content-Signal absent (attendu ${signal})`,
  ]);
});

test('reports every independent cause on a single line for the sitemap', async () => {
  const faq = site + '/faq/';
  await expectCauses(sitemapUrl, changed(sitemapUrl, (xml) => [
    sitemapEntry(site + '/', () => ''),
    sitemapEntry(faq, (entry) => entry.replace(/<loc>.*<\/loc>/, '')),
    sitemapEntry(guideUrl, (entry) => lastmod('2026-02-31')(entry.replace(alternate('fr'), ''))),
  ].reduce((text, change) => change(text), xml), { 'Content-Signal': 'ai-train=yes' }), [
    'entrée sitemap sans loc texte unique',
    `sitemap divergent (URL manquantes : ${site}/, ${faq}, inattendues : 0, doublons : 0)`,
    `variantes du sitemap divergentes pour ${guideUrl} (manquantes : fr)`,
    `lastmod invalide pour ${guideUrl} (attendu une vraie date AAAA-MM-JJ, observé "2026-02-31")`,
    headerSignal('ai-train=yes'),
  ]);
});

const extraUrl = site + '/extra/';
for (const [name, loc, date, label, problems] of [
  ['an impossible date', extraUrl, '<lastmod>2026-02-31</lastmod>', extraUrl,
    [`lastmod invalide pour ${extraUrl} (attendu une vraie date AAAA-MM-JJ, observé "2026-02-31")`]],
  ['a valid date', extraUrl, '<lastmod>2026-12-21</lastmod>', extraUrl, []],
  ['a future date', extraUrl, '<lastmod>2026-12-22</lastmod>', extraUrl,
    [`lastmod dans le futur pour ${extraUrl} (observé 2026-12-22, contrôle du 2026-12-21 UTC)`]],
  ['credentials and an invitation', 'https://user:password@tankwars-game.com/?room=abc&amp;slot=1&amp;token=secret#private',
    '', `l’entrée 9 (${site}/, loc masqué)`, [`lastmod absent pour l’entrée 9 (${site}/, loc masqué)`]],
  ['an unreadable URL', 'invalid?token=secret', '', 'l’entrée 9 (loc masqué)', ['lastmod absent pour l’entrée 9 (loc masqué)']],
]) {
  test('reports an unexpected sitemap URL and checks only its date with ' + name, async () => {
    const append = (xml) => xml.replace('</urlset>', `<url><loc>${loc}</loc>${date}</url></urlset>`);
    await expectCauses(sitemapUrl, changed(sitemapUrl, append), [
      'sitemap divergent (URL manquantes : aucune, inattendues : 1, doublons : 0)',
      `URL inattendue dans le sitemap : ${label}`,
      ...problems,
    ], { now: december21 });
  });
}

test('reports a problem shared by duplicate sitemap entries or HTTP links once', async () => {
  await expectCauses(sitemapUrl, changed(sitemapUrl, sitemapEntry(guideUrl, (entry) => lastmod('2026-02-31')(entry).repeat(2))), [
    'sitemap divergent (URL manquantes : aucune, inattendues : 0, doublons : 1)',
    `lastmod invalide pour ${guideUrl} (attendu une vraie date AAAA-MM-JJ, observé "2026-02-31")`,
  ]);
  const link = '</>; rel=alternate; hreflang=fr';
  await expectCauses(guideUrl, () => withLink(guideUrl, link + ', ' + link),
    [`variantes HTTP Link divergentes pour ${guideUrl} (mal ciblées : fr → "${site}/" au lieu de ${frenchGuideUrl})`]);
});

test('applies the new checks to the eight official pages and the HTML fallback for Markdown', async () => {
  const strip = (body) => withoutJsonLd(withoutAlternates(body));
  const { code, report } = await observe(Object.fromEntries(pages.map((path) => [site + path, changed(site + path, strip)])));
  assert.equal(code, 1, report);
  assert.ok(report.endsWith('Bilan – 29 contrôles, 9 erreur(s), 0 avertissement(s)'), report);
  for (const path of pages) {
    const types = structuredData(path)['@graph'].map((node) => [node['@type']].flat().join(' et ')).join(', ');
    const expected = [missingAlternates('HTML', site + path), `JSON-LD absent (attendu ${types})`];
    assert.deepEqual(causes(report, site + path), expected, report);
    if (path === '/') assert.deepEqual(causes(report, site + '/ (Accept: text/markdown)'), expected, report);
  }
});

test('does not require variants or structured data on the mirror, nor judge its snippets', async () => {
  const body = await fixture(mirrorGuide).text();
  assert.doesNotMatch(body, /hreflang|ld\+json/);
  await expectAccepted(mirrorGuide, withRobotsHeader(mirrorGuide, 'nosnippet, max-snippet:0'));
});

test('keeps a single cause for each mirror warning', async () => {
  const { code, report } = await observe({
    [mirrorGuide]: changed(mirrorGuide, (body) => body.replace(/ href="[^"]*"/, ' media="print" href="/"'), { Link: '</>; rel=canonical' }),
  });
  assert.equal(code, 0, report);
  assert.ok(reportLine(report, 'AVERTISSEMENT', mirrorGuide).endsWith(` · canonique absente ou divergente (attendu ${guideUrl})`), report);
});

const requiredFailures = [
  ['body contradicting the head', notFound, () => reply(html({
    robotsTag: 'noindex, follow', bodyRobots: 'nofollow',
  }), 'text/html', { status: 404 }), /robots HTML attendu noindex, follow/],
  ['wildcard exclusions', worker + '/robots.txt', () => reply(workerRobots, 'text/plain', {
    headers: { 'X-Robots-Tag': '*: noindex nofollow' },
  }), /X-Robots-Tag attendu noindex, nofollow/],
  ['empty charset', site + '/robots.txt', () => reply(robots, 'text/plain; charset=""'), /encodage annoncé différent/],
  ['second BOM', worker + '/robots.txt', () => reply('\uFEFF\uFEFF' + workerRobots, 'text/plain', {
    headers: { 'X-Robots-Tag': exclusions },
  }), /contredit pour \*/],
  ['nonbreaking space in the Worker refusal', worker + '/robots.txt', () => reply('User-agent: *\nDisallow: /\u00a0', 'text/plain', {
    headers: { 'X-Robots-Tag': exclusions },
  }), /contredit pour \*/],
  ['invalid agent on the official site', site + '/robots.txt', () => reply(robots + '\nUser-agent: Bot2\nDisallow: /'), /User-agent invalide "Bot2"/],
  ['wildcard Worker exception', worker + '/robots.txt', () => reply(workerRobots + 'Allow: *'), /contredit pour \*/],
  ['non-Error rejection', site + '/robots.txt', () => Promise.reject('connexion interrompue'), /observé connexion interrompue/],
  ['unlisted path override', site + '/robots.txt', () => reply(robots + '\nAllow: /out-of-sample'), /règles divergentes/],
  ['upstream contradictory Content-Signal', site + '/robots.txt', () => reply(robots + '\nContent-Signal: ai-train=yes'), /Content-Signal divergent/],
  ['named Worker exception', worker + '/robots.txt', () => reply('User-agent: *\nDisallow: /\nUser-agent: Googlebot\nAllow: /api', 'text/plain', { headers: { 'X-Robots-Tag': exclusions } }), /contredit pour googlebot/],
  ['Worker Content-Signal', worker + '/robots.txt', () => reply(workerRobots + 'Content-Signal: ai-train=yes\n', 'text/plain', { headers: { 'X-Robots-Tag': exclusions } }), /Content-Signal inattendu/],
  ['HTML masquerading as robots.txt', site + '/robots.txt', () => reply(html(), 'text/html'), /type de contenu divergent/],
  ['invalid UTF-8', site + '/robots.txt', () => reply(Uint8Array.of(0xc3, 0x28)), /not valid for encoding utf-8/i],
  ['malformed XML', site + '/sitemap.xml', () => reply(sitemap.replace('</urlset>', ''), 'text/xml'), /XML sitemap urlset invalide/],
  ['missing sitemap URL', site + '/sitemap.xml', () => reply(sitemap.replace(/<url>[\s\S]*?<\/url>/, ''), 'text/xml'), /URL manquantes/],
  ['missing llms link', site + '/llms.txt', () => reply(llms.replace(site + '/fr/faq/', 'https://example.test/')), /liens llms.txt manquants/],
  ['home language on French page', site + '/fr/', () => reply(html(), 'text/html'), /langue attendue fr/],
  ['scoped HTTP noindex', site + '/guide/', () => reply(html({ path: '/guide/' }), 'text/html', {
    headers: { 'X-Robots-Tag': 'googlebot:noindex', 'Content-Signal': signal },
  }), /noindex ou none présent dans X-Robots-Tag/],
  ['noindex after a scoped date', site + '/guide/', () => reply(html({ path: '/guide/' }), 'text/html', {
    headers: { 'X-Robots-Tag': 'Bot: unavailable_after: Tue, 25 Jun 2025 15:00:00 PST, noindex', 'Content-Signal': signal },
  }), /noindex ou none présent dans X-Robots-Tag/],
  ['all in a required HTTP exclusion', worker + '/robots.txt', () => reply(workerRobots, 'text/plain', {
    headers: { 'X-Robots-Tag': 'noindex, nofollow, ALL' },
  }), /X-Robots-Tag attendu noindex, nofollow/],
  ['all in a required HTML exclusion', notFound, () => reply(html({ robotsTag: 'all, noindex, follow' }), 'text/html', { status: 404 }), /robots HTML attendu noindex, follow/],
  ['HTML noindex on a normal page', site + '/fr/guide/', () => reply(html({ path: '/fr/guide/', robotsTag: 'none' }), 'text/html'), /noindex ou none présent dans le HTML/],
  ['contradictory HTML signal', site + '/guide/', () => reply(html({ path: '/guide/' }), 'text/html', {
    headers: { 'Content-Signal': signal + ', ai-train=yes' },
  }), /en-tête HTTP Content-Signal divergent \(attendu .*, observé ".*ai-train=yes"\)/],
  ['missing HTML signal', site + '/faq/', () => reply(html({ path: '/faq/' }), 'text/html'),
    /en-tête HTTP Content-Signal absent \(attendu search=yes, ai-input=yes, ai-train=no\)$/m],
  ['unexpected www redirect', site + '/weapons/', () => redirect('https://www.tankwars-game.com/weapons/'), /redirection inattendue/],
  ['wrong target for Contact', site + '/contact', () => redirect('/guide/', 308), /redirection Contact hors/],
  ['loop at Contact', site + '/contact', () => redirect('/contact', 308), /boucle de redirection/],
  ['scoped noindex on Contact', site + '/contact/', () => reply(html({ path: '/contact/', robotsTag: exclusions }), 'text/html', {
    headers: { 'X-Robots-Tag': 'Googlebot: noindex, nofollow' },
  }), /X-Robots-Tag attendu noindex, nofollow/],
  ['404 delivered as 200', notFound, () => reply(html({ robotsTag: 'noindex, follow' }), 'text/html'), /statut divergent/],
  ['health redirect', worker + '/api/health', () => redirect(site), /redirection inattendue/],
  ['health version mismatch', worker + '/api/health', () => health({ minimumClientProtocolVersion: -1 }), /minimumClientProtocolVersion attendu/],
];

for (const [name, url, response, diagnostic] of requiredFailures) {
  test(`an error on ${name} fails the verdict and keeps checking independent URLs`, async () => {
    const { code, report } = await observe({ [url]: response });
    assert.equal(code, 1, report);
    assert.match(report, diagnostic);
    assert.ok(report.includes('OK – https://bestter.github.io/robots.txt'));
  });
}

test('checks the Markdown signal when content negotiation produces Markdown', async () => {
  for (const [header, expected] of [['ai-train=no', 0], ['ai-train=yes', 1], ['', 1]]) {
    const { code, report } = await observe({
      [site + '/']: ({ headers: { Accept } }) => Accept === 'text/markdown'
        ? reply('# TankWars', 'text/markdown; charset=UTF-8', { headers: { 'Content-Signal': header } })
        : fixture(site + '/'),
    });
    assert.equal(code, expected, report);
  }
});

const discoveryUrls = [officialRobots, site + '/sitemap.xml', site + '/llms.txt'];
const headerSignal = (observed) =>
  `en-tête HTTP Content-Signal divergent (attendu ${signal}, observé ${JSON.stringify(observed)})`;
const bodySignal = 'Content-Signal divergent pour *';
const yesTraining = 'search=yes, ai-input=yes, ai-train=yes';

for (const [name, body, header, diagnostics] of [
  ['a contradictory HTTP header with an intact body', robots, 'ai-train=yes', [headerSignal('ai-train=yes')]],
  ['a contradictory body with a conforming header', robots.replace(signal, yesTraining), signal, [bodySignal]],
  ['contradictions in both the body and the header', robots.replace(signal, yesTraining), 'ai-train=yes',
    [bodySignal, headerSignal('ai-train=yes')]],
]) {
  test(`reports ${name} on the official robots.txt`, async () => {
    const { code, report } = await observe({
      [officialRobots]: () => siteDocument(body, undefined, { ...pagesHeaders, 'Content-Signal': header }),
    });
    assert.equal(code, 1, report);
    const entry = reportLine(report, 'ERREUR', officialRobots);
    assert.ok(entry.endsWith(' · ' + diagnostics.join(' / ')), entry);
    assert.ok(report.endsWith('contrôles, 1 erreur(s), 0 avertissement(s)'), report);
  });
}

test('identifies a contradictory HTTP signal on the sitemap and llms.txt', async () => {
  const contradicted = (body, type) => siteDocument(body, type, { ...pagesHeaders, 'Content-Signal': 'ai-train=yes' });
  const { code, report } = await observe({
    [site + '/sitemap.xml']: () => contradicted(sitemap, 'application/xml'),
    [site + '/llms.txt']: () => contradicted(llms),
  });
  assert.equal(code, 1, report);
  for (const url of discoveryUrls.slice(1)) {
    assert.ok(reportLine(report, 'ERREUR', url).endsWith(' · ' + headerSignal('ai-train=yes')), report);
  }
  assert.ok(report.endsWith('contrôles, 2 erreur(s), 0 avertissement(s)'), report);
});

test('reports conflicting HTTP signals on Contact and the 404 alongside existing exclusion failures', async () => {
  const conflict = `${signal}, ai-train=yes`;
  const { code, report } = await observe({
    [contactUrl]: () => {
      const response = fixture(contactUrl);
      response.headers.append('Content-Signal', 'ai-train=yes');
      return response;
    },
    [notFound]: () => reply(html({ robotsTag: 'noindex, nofollow' }), 'text/html', {
      status: 404, headers: { 'Content-Signal': conflict },
    }),
  });
  assert.equal(code, 1, report);
  for (const url of contactUrls) {
    assert.ok(reportLine(report, 'ERREUR', url).endsWith(' · ' + headerSignal(conflict)), report);
  }
  const diagnostic = reportLine(report, 'ERREUR', notFound);
  assert.match(diagnostic, /robots HTML attendu noindex, follow/);
  assert.ok(diagnostic.endsWith(' / ' + headerSignal(conflict)), report);
  assert.match(report, /3 erreur\(s\), 0 avertissement\(s\)/);
});

test('tolerates and reports a missing HTTP signal on discovery documents, Contact and the 404', async () => {
  const urls = [...discoveryUrls, contactUrl, notFound];
  const { code, report } = await observe(Object.fromEntries(urls.map((url) => [url, () => {
    const response = fixture(url);
    response.headers.delete('Content-Signal');
    return response;
  }])));
  assert.equal(code, 0, report);
  for (const url of [...urls, site + '/contact']) {
    assert.ok(reportLine(report, 'OK', url).endsWith(' → en-tête HTTP Content-Signal absent (toléré)'), report);
  }
});

test('accepts HTTP signal case and spacing variants without reporting a missing header', async () => {
  const { code, report } = await observe({
    [officialRobots]: () => siteDocument(robots, undefined, {
      ...pagesHeaders, 'Content-Signal': 'AI-Train=No,search = YES,\tai-input=yes',
    }),
  });
  assert.equal(code, 0, report);
  assert.ok(reportLine(report, 'OK', officialRobots).endsWith('| observé 200 text/plain'), report);
});

// Fetch joins repeated fields with ", ". A real HTTP exchange proves both fields are compared.
for (const [fields, verdict] of [
  [[signal, 'ai-train=yes'], `${signal}, ai-train=yes`],
  [['ai-train=yes', signal], `ai-train=yes, ${signal}`],
  [['search=yes, ai-input=yes', 'ai-train=no'], undefined],
]) {
  test(`checks every Content-Signal field of robots.txt (${fields.join(' | ')})`, async (t) => {
    const server = createServer((_request, response) => {
      response.writeHead(200, ['Content-Type', 'text/plain; charset=utf-8', ...fields.flatMap((value) => ['Content-Signal', value])]);
      response.end(robots);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/robots.txt`;
    const { code, report } = await observe({ [officialRobots]: (request) => fetch(url, request) });
    assert.equal(code, verdict ? 1 : 0, report);
    if (verdict) assert.ok(reportLine(report, 'ERREUR', officialRobots).endsWith(' · ' + headerSignal(verdict)), report);
  });
}

test('pauses once before retrying a 429 and then accepts a valid response', async (t) => {
  const events = [];
  t.mock.method(timers, 'setTimeout', async (ms) => { events.push(ms); });
  const { code, report } = await observe({
    [site + '/robots.txt']: () => {
      events.push('GET');
      return events.length === 1 ? reply('', 'text/plain', { status: 429 }) : reply(robots);
    },
  });
  assert.equal(code, 0, report);
  assert.deepEqual(events, ['GET', 250, 'GET']);
});

test('reports bounded timeout and Worker failure separately, with at most two attempts per URL', async (t) => {
  const pause = t.mock.method(timers, 'setTimeout', async () => {});
  const { code, calls, report } = await observe({
    [site + '/robots.txt']: async ({ signal: abort }) => {
      await wait(300, undefined, { signal: abort });
      throw new Error('Le délai de la sonde aurait dû expirer');
    },
    [worker + '/api/health']: () => reply('outage', 'text/html', { status: 503 }),
  }, { deadline: 10 });
  assert.equal(code, 1);
  assert.match(report, /délai de 10 ms dépassé \(2 essais\)/);
  assert.match(report, /503 text\/html · statut divergent/);
  assert.equal(pause.mock.callCount(), 1);
  assert.equal(calls.filter(({ url }) => url === worker + '/api/health').length, 2);
  assert.equal(calls.filter(({ url }) => url === site + '/robots.txt').length, 2);
  assert.match(report, /2 erreur\(s\), 0 avertissement\(s\)/);
});

test('allows warnings alone but preserves both warnings and errors together', async () => {
  const warnings = {
    [pagesDev]: () => redirect('https://www.tankwars-game.com/robots.txt'),
    [mirror + '/contact/']: () => reply(html({ path: '/contact/' }), 'text/html'),
  };
  const degraded = await observe(warnings);
  assert.equal(degraded.code, 0);
  assert.match(degraded.report, /0 erreur\(s\), 2 avertissement\(s\)/);
  const broken = await observe({ ...warnings, [site + '/llms.txt']: () => reply('404', 'text/plain', { status: 404 }) });
  assert.equal(broken.code, 1);
  assert.match(broken.report, /1 erreur\(s\), 2 avertissement\(s\)/);
});

test('checks local protocol constants before sending any requests', async (t) => {
  t.mock.method(fs, 'readFileSync', () => '');
  const { code, calls, report } = await observe();
  assert.equal(code, 1);
  assert.deepEqual(calls, []);
  assert.match(report, /Constante de protocole illisible/);
});

// Fail on an eager import without relying on machine-dependent startup timings.
const blockParsers = 'data:text/javascript,' + encodeURIComponent(`
  import { registerHooks } from 'node:module';
  registerHooks({ resolve(name, context, next) {
    if (name === 'jsdom' || name === 'parse5' || name === 'commonmark') throw new Error('Unexpected parser import: ' + name);
    return next(name, context);
  } });
`);

test('accepts a 63-character Worker account label', async () => {
  const origin = 'https://tankwars-api.' + 'a'.repeat(63) + '.workers.dev';
  const paths = [];
  const code = await runPublicChecks({
    worker: origin,
    log: () => {},
    fetcher(url) {
      const parsed = new URL(url);
      if (parsed.origin !== origin) return fixture(url);
      paths.push(parsed.pathname);
      return fixture(worker + parsed.pathname);
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(paths.sort(), ['/api/health', '/robots.txt']);
});

test('rejects missing or invalid Worker origins without network calls', async () => {
  for (const invalid of [
    'https://tankwars-api.' + 'a'.repeat(64) + '.workers.dev',
    undefined, 'http://tankwars-api.example.workers.dev', 'https://user@tankwars-api.example.workers.dev',
    'https://tankwars-api.example.workers.dev/api', 'https://tankwars-api.example.workers.dev:444',
    'https://tankwars-api.example.workers.dev/?token=x', 'https://www.tankwars-game.com',
  ]) {
    const { code, calls, report } = await observe({}, { worker: invalid });
    assert.equal(code, 1);
    assert.deepEqual(calls, []);
    assert.match(report, /Origine du Worker (?:requise|invalide)/);
  }
  const result = spawnSync(process.execPath, ['--import', blockParsers, script, '--worker-origin', 'https://example.test'], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Origine du Worker invalide/);
});

test('rejects missing options or an invalid timestamp without throwing', async () => {
  assert.equal(await runPublicChecks(), 1);
  const { code, calls, report } = await observe({}, { now: Number.NaN });
  assert.equal(code, 1);
  assert.deepEqual(calls, []);
  assert.match(report, /Horodatage invalide/);
});

test('prints usage without loading document parsers', () => {
  const result = spawnSync(process.execPath, ['--import', blockParsers, script, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--worker-origin.*\n.*WORKER_API_URL/);
});
