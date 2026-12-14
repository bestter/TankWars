import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runPublicChecks } from './check-public-discovery.mjs';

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
const repoFile = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const robots = repoFile('../public/robots.txt');
const sitemap = repoFile('../public/sitemap.xml');
const llms = repoFile('../public/llms.txt');
const protocol = repoFile('../src/game/online/protocol.ts');
const protocolVersion = Number(protocol.match(/ONLINE_PROTOCOL_VERSION = (\d+)/)?.[1]);
const minimumClientProtocolVersion = Number(protocol.match(/MINIMUM_CLIENT_PROTOCOL_VERSION = (\d+)/)?.[1]);

function reply(body, type = 'text/plain; charset=utf-8', { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers: { 'Content-Type': type, ...headers } });
}

function redirect(location, status = 301) {
  return new Response(null, { status, headers: { Location: location } });
}

function html({ path = '/', robotsTag, canonical = site + path } = {}) {
  const lang = path.startsWith('/fr/') ? 'fr' : 'en';
  const title = path === '/contact/' ? 'Contact us | TankWars' : 'Bestter’s TankWars';
  return `<!DOCTYPE html><html lang="${lang}"><head><title>${title}</title><link rel="canonical" href="${canonical}">` +
    (robotsTag ? `<meta content="${robotsTag}" name=robots>` : '') + '</head><body>TankWars</body></html>';
}

function health(overrides = {}) {
  return reply(JSON.stringify({
    ok: true, service: 'tankwars-api', protocolVersion, minimumClientProtocolVersion, ...overrides,
  }), 'application/json', { headers: { 'X-Robots-Tag': exclusions } });
}

function fixture(url) {
  if (url === site + '/robots.txt') return reply(robots);
  if (url === site + '/sitemap.xml') return reply(sitemap, 'application/xml');
  if (url === site + '/llms.txt') return reply(llms);
  if (url === site + '/contact') return redirect('/contact/', 308);
  if (url === site + '/contact/') {
    return reply(html({ path: '/contact/', robotsTag: exclusions }), 'text/html', { headers: { 'X-Robots-Tag': exclusions } });
  }
  if (url === notFound) return reply(html({ robotsTag: 'noindex, follow' }), 'text/html', { status: 404 });
  if (url === worker + '/robots.txt') {
    return reply('User-agent: *\nDisallow: /\n', 'text/plain', { headers: { 'X-Robots-Tag': exclusions } });
  }
  if (url === worker + '/api/health') return health();
  if (url === pagesDev || url === 'http://tankwars-game.com/robots.txt') return redirect(site + '/robots.txt');
  if (url === 'https://bestter.github.io/robots.txt') return reply('404', 'text/html', { status: 404 });
  if (url.startsWith(mirror + '/')) {
    const path = url.slice(mirror.length);
    return reply(html({ path, canonical: path === '/contact/' ? site + '/' : site + path, robotsTag: 'noindex, follow' }), 'text/html');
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

test('accepts harmless comments and Content-Signal field order in robots.txt', async () => {
  const changed = robots.replace('User-agent: Bingbot', '# harmless\n\nUser-agent: Bingbot # comment')
    .replaceAll(signal, 'ai-train=no, search=yes, ai-input=yes');
  const { code, report } = await observe({ [site + '/robots.txt']: () => reply(changed) });
  assert.equal(code, 0, report);
});

test('reports both missing training refusals on the old published policy', async () => {
  const old = robots.replace(/^User-agent: (?:MistralAI-Training|Amazonbot)\r?\n/gm, '');
  const { code, report } = await observe({ [site + '/robots.txt']: () => reply(old) });
  assert.equal(code, 1);
  assert.match(report, /MistralAI-Training.*Amazonbot/);
  assert.match(report, /0 avertissement\(s\)/);
});

const requiredFailures = [
  ['unlisted path override', site + '/robots.txt', () => reply(robots + '\nAllow: /out-of-sample'), /règles divergentes/],
  ['upstream contradictory Content-Signal', site + '/robots.txt', () => reply(robots + '\nContent-Signal: ai-train=yes'), /Content-Signal divergent/],
  ['named Worker exception', worker + '/robots.txt', () => reply('User-agent: *\nDisallow: /\nUser-agent: Googlebot\nAllow: /api', 'text/plain', { headers: { 'X-Robots-Tag': exclusions } }), /contredit pour googlebot/],
  ['HTML masquerading as robots.txt', site + '/robots.txt', () => reply(html(), 'text/html'), /type de contenu divergent/],
  ['invalid UTF-8', site + '/robots.txt', () => reply(Uint8Array.of(0xc3, 0x28)), /observé 200 text\/plain/],
  ['malformed XML', site + '/sitemap.xml', () => reply(sitemap.replace('</urlset>', ''), 'text/xml'), /XML sitemap urlset invalide/],
  ['missing sitemap URL', site + '/sitemap.xml', () => reply(sitemap.replace(/<url>[\s\S]*?<\/url>/, ''), 'text/xml'), /URL manquantes/],
  ['missing llms link', site + '/llms.txt', () => reply(llms.replace(site + '/fr/faq/', 'https://example.test/')), /liens llms.txt manquants/],
  ['home language on French page', site + '/fr/', () => reply(html(), 'text/html'), /langue attendue fr/],
  ['scoped HTTP noindex', site + '/guide/', () => reply(html({ path: '/guide/' }), 'text/html', {
    headers: { 'X-Robots-Tag': 'googlebot:noindex', 'Content-Signal': signal },
  }), /noindex ou none présent dans X-Robots-Tag/],
  ['HTML noindex on a normal page', site + '/fr/guide/', () => reply(html({ path: '/fr/guide/', robotsTag: 'none' }), 'text/html'), /noindex ou none présent dans le HTML/],
  ['contradictory HTML signal', site + '/guide/', () => reply(html({ path: '/guide/' }), 'text/html', {
    headers: { 'Content-Signal': signal + ', ai-train=yes' },
  }), /Content-Signal absent ou divergent/],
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

test('reports bounded timeout and Worker failure separately, with at most two attempts per URL', async () => {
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

test('rejects missing or invalid Worker origins without network calls', async () => {
  for (const invalid of [
    undefined, 'http://tankwars-api.example.workers.dev', 'https://user@tankwars-api.example.workers.dev',
    'https://tankwars-api.example.workers.dev/api', 'https://tankwars-api.example.workers.dev:444',
    'https://tankwars-api.example.workers.dev/?token=x', 'https://www.tankwars-game.com',
  ]) {
    const { code, calls, report } = await observe({}, { worker: invalid });
    assert.equal(code, 1);
    assert.deepEqual(calls, []);
    assert.match(report, /Origine du Worker (?:requise|invalide)/);
  }
  const script = fileURLToPath(new URL('./check-public-discovery.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--worker-origin', 'https://example.test'], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Origine du Worker invalide/);
});
