/// <reference types="node" />
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'node:vm';

function documentationHtml(route: string, body: string) {
  return `<html><head><link rel="canonical" href="https://tankwars-game.com${route}"></head><body>${body}</body></html>`;
}

function navigateToGuide(network: Response) {
  const origin = 'https://tankwars.example';
  const waits: Promise<unknown>[] = [];
  const put = vi.fn(async (_key: string, response: Response) => response.text());
  const match = vi.fn(async () => undefined);
  const warn = vi.fn();
  const listeners = new Map<string, (event: {
    request: { url: string; method: string; mode: string; destination: string };
    waitUntil: (promise: Promise<unknown>) => void;
    respondWith: (promise: Promise<Response>) => void;
  }) => void>();
  vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
    self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
    fetch: async () => network,
    caches: { open: async () => ({ put }), match, keys: async () => [] },
    console: { warn },
    URL,
    Response,
  });
  let navigation: Promise<Response> | undefined;
  listeners.get('fetch')?.({
    request: { url: origin + '/guide/', method: 'GET', mode: 'navigate', destination: 'document' },
    waitUntil(promise) { waits.push(promise); },
    respondWith(promise) { navigation = promise; },
  });
  if (!navigation) throw new Error('Guide navigation was not intercepted');
  return { navigation, waits, put, match, warn };
}

function readCspDirectives(policy: string | null | undefined) {
  if (!policy) throw new Error('Content Security Policy is missing');

  const directives = new Map<string, string[]>();
  for (const directive of policy.split(';')) {
    const [directiveName, ...sources] = directive.trim().split(/\s+/);
    if (!directiveName) continue;
    const name = directiveName.toLowerCase();
    expect(directives.has(name), `Duplicate CSP directive: ${name}`).toBe(false);
    directives.set(name, sources);
  }
  return directives;
}

function expectCommonCsp(directives: ReturnType<typeof readCspDirectives>) {
  expect(directives.get('style-src')).toContain("'unsafe-inline'");
  expect(directives.get('script-src')).toContain('https://static.cloudflareinsights.com');
  expect(directives.get('script-src')).not.toContain("'unsafe-inline'");
  expect(directives.get('connect-src')).toEqual(expect.arrayContaining([
    'https://cloudflareinsights.com',
    'https://static.cloudflareinsights.com',
  ]));
  expect(directives.get('connect-src')).not.toContain('ws:');
  expect(directives.get('connect-src')).not.toContain('wss:');
  expect(directives.get('object-src')).toEqual(["'none'"]);
  expect(directives.get('base-uri')).toEqual(["'none'"]);
  expect(directives.get('form-action')).toEqual(["'none'"]);
}

function readHeaderRules() {
  const rules = new Map<string, Headers>();
  let current: Headers | undefined;
  const content = fs.readFileSync(path.resolve(process.cwd(), 'public/_headers'), 'utf-8');

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (/^\/[^\s?#]*$/.test(line)) {
      current = rules.get(line) ?? new Headers();
      rules.set(line, current);
      continue;
    }

    // Les notes doivent commencer par #, même si leur libellé imite un en-tête.
    const detached = line.match(/^[ \t]+! ([A-Za-z][A-Za-z-]*)$/);
    if (current && detached) {
      current.delete(detached[1]);
      continue;
    }
    const header = line.match(/^[ \t]+([A-Za-z][A-Za-z-]*):[ \t]+(.+)$/);
    if (!current || !header || /^note$/i.test(header[1])) {
      throw new Error(`Invalid Pages header rule: ${line}`);
    }
    current.append(header[1], header[2]);
  }
  return rules;
}

describe('Content Security Policy (CSP) Safety Checks', () => {
  it('allows inline styles in index.html and forbids inline scripts', () => {
    const indexPath = path.resolve(process.cwd(), 'index.html');
    const content = fs.readFileSync(indexPath, 'utf-8');
    const meta = content.match(/<meta\b[^>]*\bhttp-equiv="Content-Security-Policy"[^>]*>/i)?.[0];
    expectCommonCsp(readCspDirectives(meta?.match(/\bcontent="([^"]+)"/)?.[1]));
    expect(content).toContain('<meta name="referrer" content="strict-origin-when-cross-origin" />');
  });

  it('allows inline styles in the Pages CSP header and forbids inline scripts', () => {
    const headers = readHeaderRules().get('/*');
    const directives = readCspDirectives(headers?.get('Content-Security-Policy'));
    expectCommonCsp(directives);
    expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
    expect(headers?.get('Permissions-Policy')).toBe('camera=(), geolocation=(), microphone=()');
    expect(headers?.get('Cross-Origin-Opener-Policy')).toBe('same-origin-allow-popups');
    expect(directives.get('connect-src')).not.toContain('http://localhost:8787');
    expect(directives.get('connect-src')).not.toContain('ws://localhost:8787');
  });

  it('declares a single global Content-Signal without route overrides', () => {
    const lines = fs.readFileSync('public/_headers', 'utf8').split(/\r?\n/);
    expect(lines.filter(line => /^\s*(?:!\s*)?Content-Signal\b/i.test(line))).toHaveLength(1);
    expect(readHeaderRules().get('/*')?.get('Content-Signal')).toBe('search=yes, ai-input=yes, ai-train=no');
  });

  it('limits X-Robots-Tag to the two contact path rules in public/_headers', () => {
    const robotRules = Array.from(readHeaderRules(), ([selector, headers]) => [
      selector, headers.get('X-Robots-Tag'),
    ]).filter(([, value]) => value !== null);

    expect(robotRules).toEqual([
      ['/contact', 'noindex, nofollow'],
      ['/contact/*', 'noindex, nofollow'],
    ]);
  });

  it('allows local blob fetches only in the service worker CSP', () => {
    const rules = readHeaderRules();
    expect(readCspDirectives(rules.get('/*')?.get('Content-Security-Policy')).get('connect-src')).not.toContain('blob:');
    expect(readCspDirectives(rules.get('/sw.js')?.get('Content-Security-Policy')).get('connect-src')).toEqual(["'self'", 'blob:']);
    const headers = fs.readFileSync('public/_headers', 'utf8');
    expect(headers).toMatch(/\/sw\.js\r?\n +! Content-Security-Policy\r?\n +Content-Security-Policy:/);
  });

  it('requires HTTP revalidation of the unversioned documentation stylesheet', () => {
    expect(readHeaderRules().get('/docs.css')?.get('Cache-Control')).toBe('no-cache');
  });
});

describe('Service worker cache strategy', () => {
  it('uses network-first for navigations and manifest.json while ignoring cross-origin fetches', () => {
    const swPath = path.resolve(process.cwd(), 'public/sw.js');
    const content = fs.readFileSync(swPath, 'utf-8');
    expect(content).toContain('const CACHE_NAME = "tankwars-v9"');
    expect(content).toContain('e.request.mode === "navigate"');
    expect(content).toContain('const MANIFEST_PATH = "/manifest.json"');
    expect(content).toContain('const DOCS_CSS_PATH = "/docs.css"');
    expect(content).toContain('requestUrl.pathname === MANIFEST_PATH');
    expect(content).toContain('e.request.destination === "manifest"');
    expect(content).toContain('requestUrl.origin !== self.location.origin');
    expect(content).toContain('requestUrl.origin === "null"');
    expect(content).not.toContain('  "/",');
    expect(content).not.toContain('e.request.url.startsWith(self.location.origin)');
    expect(content).toContain('throw err');
  });

  it.each([
    ['prefers the exact manifest on HTTP 503', 503, 'exact', 'exact', ['/manifest.json?rev=2']],
    ['uses the canonical manifest on HTTP 503', 503, 'canonical', 'canonical', ['/manifest.json?rev=2', '/manifest.json']],
    ['returns HTTP 503 with no cached manifest', 503, 'empty', 'network', ['/manifest.json?rev=2', '/manifest.json']],
    ['rejects an invalid cached manifest on HTTP 503', 503, 'invalid', 'network', ['/manifest.json?rev=2', '/manifest.json']],
    ['returns HTTP 503 when Cache Storage fails', 503, 'unavailable', 'network', ['/manifest.json?rev=2']],
    ['passes through a manifest HTTP 404', 404, 'exact', 'network', []],
    ['passes through an ordinary navigation HTTP 503', 503, 'page', 'network', []],
  ] as const)('%s', async (_name, status, cache, expectedSource, lookups) => {
    const origin = 'https://tankwars.example';
    const route = cache === 'page' ? '/' : '/manifest.json?rev=2';
    const networkResponse = new Response('Server response', { status });
    const exact = new Response('{"orientation":"any","rev":2}');
    const canonical = new Response('{"orientation":"any"}');
    const cached = new Map<string, Response>();
    if (cache === 'exact') cached.set(route, exact);
    if (cache === 'exact' || cache === 'canonical') cached.set('/manifest.json', canonical);
    if (cache === 'invalid') cached.set(route, new Response('Invalid entry', { status: 500 }));
    if (cache === 'page') cached.set(route, new Response('Cached navigation'));
    const match = vi.fn<(request: string | { url: string }, options: { cacheName: string }) => Promise<Response | undefined>>(async (request) => {
      if (cache === 'unavailable') throw new Error('Cache Storage unavailable');
      const url = new URL(typeof request === 'string' ? request : request.url, origin);
      return cached.get(`${url.pathname}${url.search}`);
    });
    const open = vi.fn();
    const listeners = new Map<string, (event: {
      request: { url: string; method: string; mode: string; destination: string };
      respondWith: (response: Promise<Response>) => void;
    }) => void>();
    vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
      self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
      fetch: async () => networkResponse,
      caches: { match, open },
      console: { warn: vi.fn() },
      URL,
    });

    let pending: Promise<Response> | undefined;
    listeners.get('fetch')?.({
      request: {
        url: `${origin}${route}`,
        method: 'GET',
        mode: route === '/' ? 'navigate' : 'cors',
        destination: route === '/' ? 'document' : 'manifest',
      },
      respondWith(response) { pending = response; },
    });

    const responses = { exact, canonical, network: networkResponse };
    expect(await pending).toBe(responses[expectedSource]);
    expect(match.mock.calls.map(([input, options]) => {
      expect(options).toEqual({ cacheName: 'tankwars-v9' });
      const url = new URL(typeof input === 'string' ? input : input.url, origin);
      return `${url.pathname}${url.search}`;
    })).toEqual(lookups);
    expect(open).not.toHaveBeenCalled();
  });

  it('uses Cache-First only for static resources without a query string', async () => {
    const origin = 'https://tankwars.example';
    const cached = new Response('previous', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
    const online = new Response('network');
    const match = vi.fn(async () => cached);
    const fetch = vi.fn(async () => online);
    const listeners = new Map<string, (event: {
      request: { url: string; method: string; mode: string };
      respondWith: (promise: Promise<Response>) => void;
    }) => void>();
    vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
      self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
      caches: { match }, fetch, URL,
    });
    async function request(route: string) {
      let pending: Promise<Response> | undefined;
      listeners.get('fetch')?.({
        request: { url: origin + route, method: 'GET', mode: 'cors' },
        respondWith(promise) { pending = promise; },
      });
      return pending;
    }
    for (const route of ['/guide/', '/index.html', '/fr/index.html', '/contact/', '/404.html',
      '/assets/app.js?rev=2', '/docs.css?rev=2', '/docs.css?TOKEN=secret', '/favicon.svg?TOKEN=secret']) {
      expect(await request(route), route).toBe(online);
    }
    expect(match).not.toHaveBeenCalled();
    fetch.mockClear();
    for (const route of ['/assets/app.js', '/favicon.svg']) {
      expect(await request(route), route).toBe(cached);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('revalidates docs.css after a CSS-only release and retains the last valid stylesheet offline', async () => {
    const origin = 'https://tankwars.example';
    const request = new Request(origin + '/docs.css');
    const stylesheet = (revision: string) => new Response(revision, { headers: { 'Content-Type': 'text/css; charset=utf-8' } });
    let cached = stylesheet('first release');
    const put = vi.fn(async (_path: string, copy: Response) => { cached = copy; });
    const network = vi.fn<typeof fetch>();
    const listeners = new Map<string, (event: {
      request: Request;
      respondWith: (promise: Promise<Response>) => void;
      waitUntil: (promise: Promise<unknown>) => void;
    }) => void>();
    vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
      self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
      caches: { match: async () => cached.clone(), open: async () => ({ put }) },
      fetch: network, URL,
    });
    async function loadStyle() {
      let pending: Promise<Response> | undefined;
      const writes: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request,
        respondWith(promise) { pending = promise; },
        waitUntil(promise) { writes.push(promise); },
      });
      const response = await pending;
      await Promise.all(writes);
      return response;
    }

    network.mockResolvedValueOnce(stylesheet('second release'));
    expect(await (await loadStyle())?.text()).toBe('second release');
    expect(network).toHaveBeenCalledWith(request, expect.objectContaining({ cache: 'no-cache' }));
    expect(put).toHaveBeenCalledTimes(1);
    expect(await cached.clone().text()).toBe('second release');

    for (const invalid of [
      new Response('Unavailable', { status: 503 }),
      new Response('<html>Fallback</html>', { headers: { 'Content-Type': 'text/html' } }),
      Object.defineProperty(stylesheet('redirect'), 'redirected', { value: true }),
      Object.defineProperty(stylesheet('invitation'), 'url', { value: origin + '/docs.css?token=sensitive' }),
    ]) {
      network.mockResolvedValueOnce(invalid);
      expect(await (await loadStyle())?.text()).toBe('second release');
    }
    network.mockRejectedValueOnce(new TypeError('Offline'));
    expect(await (await loadStyle())?.text()).toBe('second release');
    expect(put).toHaveBeenCalledTimes(1);
    cached = new Response('old invalid entry');
    network.mockRejectedValueOnce(new TypeError('Offline'));
    await expect(loadStyle()).rejects.toThrow('Offline');
  });

  it('streams a guide before EOF and keeps validation and storage alive with waitUntil', async () => {
    const html = documentationHtml('/guide/', 'streamed');
    const encoder = new TextEncoder();
    let finish!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(html));
        finish = () => controller.close();
      },
    });
    const network = new Response(stream, { headers: { 'Content-Type': 'text/html' } });
    const { navigation, waits, put } = navigateToGuide(network);
    try {
      // Le corps reste ouvert pendant tout le tour de boucle, sans délai arbitraire.
      const nextTurn = new Promise<void>((resolve) => setImmediate(resolve));
      expect(await Promise.race([navigation, nextTurn])).toBe(network);
      expect(waits).toHaveLength(1);
      expect(put).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    expect(await network.text()).toBe(html);
    await Promise.all(waits);
    expect(put).toHaveBeenCalledExactlyOnceWith('/guide/', expect.any(Response));
    expect(await put.mock.results[0].value).toBe(html);
  });

  it.each(['clone', 'text', 'put'])('keeps the online guide when cache %s fails', async (operation) => {
    const html = documentationHtml('/guide/', 'online');
    const network = new Response(html, { headers: { 'Content-Type': 'text/html' } });
    const error = new Error(operation);
    if (operation === 'clone') {
      vi.spyOn(network, 'clone').mockImplementation(() => { throw error; });
    } else if (operation === 'text') {
      const brokenStream = new ReadableStream({ start(controller) { controller.error(error); } });
      vi.spyOn(network, 'clone').mockReturnValue(new Response(brokenStream));
    }
    const { navigation, waits, put, match, warn } = navigateToGuide(network);
    if (operation === 'put') put.mockRejectedValueOnce(error);
    expect(await navigation).toBe(network);
    expect(await network.text()).toBe(html);
    await Promise.all(waits);
    expect(match).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(operation === 'put' ? 1 : 0);
    expect(warn).toHaveBeenCalledWith('[sw] Document cache update failed', error);
  });

  it('recognizes only a unique canonical link in the document head', async () => {
    const url = 'https://tankwars-game.com/guide/';
    const link = `<link rel="canonical" href="${url}">`;
    const multi = `<LINK href='${url}' REL="alternate\tCaNoNiCaL next">`;
    const cases = [
      ...['script', 'style', 'title'].map((tag) => ({
        head: `<${tag}><!-- ${link} --></${tag}>${link}`, cache: true,
      })),
      { head: '<!-- ' + link + ' -->' + multi, cache: true },
      { head: '<!-- </head><body> -->' + link, cache: true },
      { head: link + multi, cache: false },
      { head: multi.replace('/guide/', '/fr/guide/'), cache: false },
      { head: link.replace('canonical', 'noncanonical'), cache: false },
      { head: `<link title='a rel="alternate canonical"' href="${url}">`, cache: false },
      { head: `<link rel="canonical" title='a href="${url}"' href="/">`, cache: false },
      { head: '<!-- ' + link, cache: false },
      { head: '<script>' + link, cache: false },
      { head: `<li<!-- -->nk rel="canonical" href="${url}">`, cache: false },
      { head: '</head><body>' + link, cache: false },
    ];
    for (const { head, cache } of cases) {
      const html = `<html><head>${head}</head><body>Guide</body></html>`;
      const network = new Response(html, { headers: { 'Content-Type': 'text/html' } });
      const { navigation, waits, put, warn } = navigateToGuide(network);
      expect(await navigation).toBe(network);
      await Promise.all(waits);
      expect(warn).not.toHaveBeenCalled();
      expect(put, head).toHaveBeenCalledTimes(cache ? 1 : 0);
    }
  });

  it('isolates EN/FR and doc routes without token leaks, distinguishes 404/unvisited docs/game, and skips /api/ routes', async () => {
    const origin = 'https://tankwars.example';
    const stored = new Map<string, Response>();
    const open = vi.fn(async () => ({
      keys: async () => [...stored.keys()],
      put: vi.fn(async (key: string | Request, value: Response) => {
        stored.set(typeof key === 'string' ? key : key.url, value);
      }),
    }));
    const match = vi.fn(async (key: string | Request) => {
      const k = typeof key === 'string' ? key : key.url;
      return stored.get(k)?.clone();
    });
    const listeners = new Map<string, (event: {
      request: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      waitUntil: (promise: Promise<unknown>) => void;
      respondWith: (response: Promise<Response>) => void;
    }) => void>();
    let networkShouldFail = false;
    const appAssets = '<script type="module" crossorigin src="/assets/app.js"></script>' +
      '<link rel="modulepreload" crossorigin href="/assets/shared.js">' +
      '<link rel="stylesheet" crossorigin href="/assets/app.css">';
    const englishApp = `<html>${appAssets}app</html>`;
    const frenchApp = `<html>${appAssets}app-fr</html>`;
    const fetchMock = vi.fn(async (request: { url: string }) => {
      if (networkShouldFail) throw new Error('Offline');
      const url = new URL(request.url);
      if (url.pathname === '/robots.txt' || url.searchParams.has('plain')) {
        return new Response('User-agent: *', { headers: { 'Content-Type': 'text/plain' } });
      }
      if (url.pathname === '/missing-page') {
        return new Response('<html>404</html>', { status: 404, headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (url.pathname === '/faq/') {
        return new Response(null, { status: 204, headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (url.pathname === '/weapons/' && url.searchParams.has('partial')) {
        return new Response('<html>partial</html>', { status: 206, headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (url.pathname === '/manifest.json' && url.searchParams.has('html')) {
        return new Response('<html>error</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (url.pathname === '/assets/html-error.js') {
        return new Response('<html>error</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (url.pathname === '/assets/partial.js') {
        return new Response('partial', { status: 206, headers: { 'Content-Type': 'application/javascript' } });
      }
      if (url.pathname.startsWith('/assets/')) {
        const mime = url.pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript';
        return new Response(`js:${url.pathname}${url.search}`, { status: 200, headers: { 'Content-Type': mime } });
      }
      let html = englishApp;
      if (url.pathname === '/fr' || url.pathname === '/fr/') html = frenchApp;
      else if (url.pathname === '/other.html') html = '<html>other</html>';
      else if (url.pathname === '/guide' || url.pathname === '/guide/') {
        html = url.searchParams.has('spa')
          ? '<html><head><!-- <link rel="canonical" href="https://tankwars-game.com/guide/"> -->' +
            '<script>const sample = \'<link rel="canonical" href="https://tankwars-game.com/guide/">\';</script>' +
            '<link rel="canonical" href="https://tankwars-game.com/"></head><body>SPA fallback</body></html>'
          : documentationHtml('/guide/', 'guide');
      }
      else if (url.pathname === '/contact' || url.pathname === '/contact/') html = '<html>contact</html>';
      const responseUrl = url.searchParams.has('leakTokenInRes')
        ? `${origin}/?token=leaked-in-response`
        : url.href;
      const response = new Response(html, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      const attachUrl = (target: Response): Response => {
        Object.defineProperty(target, 'url', { value: responseUrl });
        const origClone = target.clone.bind(target);
        target.clone = () => attachUrl(origClone());
        return target;
      };
      return attachUrl(response);
    });

    vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
      self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
      fetch: fetchMock,
      caches: { match, open, keys: async () => ['tankwars-v9'] },
      console: { warn: vi.fn() },
      URL,
      Response,
    });

    const dispatch = async (req: { url: string; method: string; mode: string; destination: string; upgrade?: string }) => {
      let pending: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request: {
          url: req.url,
          method: req.method,
          mode: req.mode,
          destination: req.destination,
          headers: { get: (name: string) => (name.toLowerCase() === 'upgrade' ? req.upgrade ?? null : null) },
        },
        waitUntil: (p) => { waits.push(p); },
        respondWith: (p) => { pending = p; },
      });
      const res = pending ? await pending : undefined;
      await Promise.all(waits);
      return res;
    };

    const navigate = (url: string) => dispatch({ url: `${origin}${url}`, method: 'GET', mode: 'navigate', destination: 'document' });
    expect((await navigate('/'))?.status).toBe(200);
    expect((await navigate('/fr/'))?.status).toBe(200);
    expect(await (await navigate('/guide'))?.text()).toBe(documentationHtml('/guide/', 'guide'));
    expect(await (await navigate('/guide/'))?.text()).toBe(documentationHtml('/guide/', 'guide'));
    const spaFallback = await navigate('/guide/?spa=1');
    expect(spaFallback?.status).toBe(200);
    expect(await spaFallback?.text()).toContain('SPA fallback');
    expect(await (await navigate('/contact'))?.text()).toBe('<html>contact</html>');
    expect(await (await navigate('/contact/'))?.text()).toBe('<html>contact</html>');
    expect((await navigate('/missing-page'))?.status).toBe(404);
    expect(await stored.get('/index.html')?.clone().text()).toBe(englishApp);
    expect(await stored.get('/fr/index.html')?.clone().text()).toBe(frenchApp);
    expect(await stored.get('/guide/')?.clone().text()).toBe(documentationHtml('/guide/', 'guide'));

    const invitation = '/?room=r1&slot=1&token=secret-token';
    const frInvitation = '/fr/?room=r1&slot=1&token=secret-fr-token';
    const guideInvitation = '/guide?room=r1&slot=1&token=secret-guide-token';
    const upperToken = '/?TOKEN=upper-secret';
    const leakedInResponse = '/?leakTokenInRes=1';
    expect((await navigate(invitation))?.url).toBe(`${origin}${invitation}`);
    expect((await navigate(frInvitation))?.url).toBe(`${origin}${frInvitation}`);
    expect((await navigate(guideInvitation))?.url).toBe(`${origin}${guideInvitation}`);
    expect((await navigate(upperToken))?.url).toBe(`${origin}${upperToken}`);
    expect((await navigate(leakedInResponse))?.url).toBe(`${origin}/?token=leaked-in-response`);

    expect([...stored.keys()]).toEqual(['/index.html', '/fr/index.html', '/guide/']);
    expect(stored.get('/index.html')?.url).toBe(`${origin}/`);
    expect(stored.get('/fr/index.html')?.url).toBe(`${origin}/fr/`);
    for (const [key, cachedRes] of stored.entries()) {
      expect(key.toLowerCase()).not.toContain('token');
      expect(cachedRes.url.toLowerCase()).not.toContain('token');
    }

    expect(await (await navigate('/robots.txt'))?.text()).toBe('User-agent: *');
    expect(await (await navigate('/other.html'))?.text()).toBe('<html>other</html>');
    expect(await (await navigate('/index.html?plain'))?.text()).toBe('User-agent: *');
    expect([...stored.keys()]).toEqual(['/index.html', '/fr/index.html', '/guide/']);

    networkShouldFail = true;
    const offlineHomeEn = await navigate('/');
    expect(offlineHomeEn?.status).toBe(503);
    const offlineExplicitEn = await navigate('/?lng=en');
    expect(await offlineExplicitEn?.text()).toContain('Reconnect to the internet and reload this page.');
    const offlineHomeFr = await navigate('/fr/?room=r1&slot=1&token=other-token');
    expect(offlineHomeFr?.status).toBe(503);
    expect(await offlineHomeFr?.text()).toContain('Rétablissez la connexion');

    const offlineGuideRes = await navigate('/guide');
    expect(offlineGuideRes?.status).toBe(200);
    expect(await offlineGuideRes?.text()).toBe(documentationHtml('/guide/', 'guide'));

    // Une traduction jamais visitée signale son indisponibilité hors ligne (HTTP 503) sans renvoyer le jeu
    const offlineUnvisitedFrGuide = await navigate('/fr/guide/');
    expect(offlineUnvisitedFrGuide?.status).toBe(503);
    const pagesHeaders = readHeaderRules().get('/*');
    for (const notice of [offlineHomeEn, offlineUnvisitedFrGuide]) {
      const directives = readCspDirectives(notice?.headers.get('Content-Security-Policy'));
      expect(directives.get('default-src')).toEqual(["'none'"]);
      expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
      for (const header of ['X-Frame-Options', 'Referrer-Policy', 'X-Content-Type-Options']) {
        expect(notice?.headers.get(header)).toBe(pagesHeaders?.get(header));
      }
    }
    const unvisitedBody = await offlineUnvisitedFrGuide?.text();
    expect(unvisitedBody).toContain('href="/docs.css"');
    expect(unvisitedBody).toContain('<meta name="color-scheme" content="dark" />');
    expect(unvisitedBody).toContain('<a class="doc-cta" href="/?lng=en" hreflang="en">Jouer (EN)</a>');
    expect(unvisitedBody).toContain('<a class="doc-cta" href="/fr/" hreflang="fr">');
    expect(unvisitedBody).toContain('hors ligne');
    expect(unvisitedBody).not.toBe(englishApp);

    const offlineUnvisitedEnWeapons = await navigate('/weapons/');
    expect(offlineUnvisitedEnWeapons?.status).toBe(503);
    const enUnvisitedBody = await offlineUnvisitedEnWeapons?.text();
    expect(enUnvisitedBody).toContain('<a class="doc-cta" href="/?lng=en" hreflang="en">Play (EN)</a>');
    expect(enUnvisitedBody).toContain('<a class="doc-cta" href="/fr/" hreflang="fr">Play (FR)</a>');
    expect(enUnvisitedBody).not.toContain(' lang="fr"');

    networkShouldFail = false;
    await dispatch({ url: `${origin}/manifest.json?html=1`, method: 'GET', mode: 'cors', destination: 'manifest' });
    await dispatch({ url: `${origin}/assets/html-error.js`, method: 'GET', mode: 'cors', destination: 'script' });
    await dispatch({ url: `${origin}/assets/partial.js`, method: 'GET', mode: 'cors', destination: 'script' });
    await dispatch({ url: `${origin}/assets/app.js?v=1`, method: 'GET', mode: 'cors', destination: 'script' });
    await dispatch({ url: `${origin}/assets/app.js`, method: 'GET', mode: 'cors', destination: 'script' });
    await navigate('/faq/');
    await navigate('/weapons/?partial=1');
    expect(stored.has('/manifest.json')).toBe(false);
    expect(stored.has('/assets/html-error.js')).toBe(false);
    expect(stored.has('/assets/partial.js')).toBe(false);
    expect(stored.has('/faq/')).toBe(false);
    expect(stored.has('/weapons/')).toBe(false);
    expect(await stored.get('/assets/app.js')?.clone().text()).toBe('js:/assets/app.js');

    networkShouldFail = true;
    const offlineAsset = await dispatch({ url: `${origin}/assets/app.js`, method: 'GET', mode: 'cors', destination: 'script' });
    expect(await offlineAsset?.text()).toBe('js:/assets/app.js');
    await expect(dispatch({ url: `${origin}/assets/app.js?v=1`, method: 'GET', mode: 'cors', destination: 'script' })).rejects.toThrow('Offline');

    // Le module seul ne suffit pas si les autres ressources de démarrage manquent.
    expect((await navigate('/'))?.status).toBe(503);
    networkShouldFail = false;
    await dispatch({ url: `${origin}/assets/shared.js`, method: 'GET', mode: 'cors', destination: 'script' });
    await dispatch({ url: `${origin}/assets/app.css`, method: 'GET', mode: 'cors', destination: 'style' });
    networkShouldFail = true;

    expect(await (await navigate('/?lng=en'))?.text()).toBe(englishApp);
    expect(await (await navigate('/fr/'))?.text()).toBe(frenchApp);

    const offlineInviteRes = await navigate('/?room=r1&slot=1&token=other-token');
    expect(await offlineInviteRes?.text()).toBe(englishApp);
    expect(offlineInviteRes?.url).toBe(`${origin}/`);
    expect(match).toHaveBeenCalledWith('/index.html', { cacheName: 'tankwars-v9' });

    await expect(navigate('/contact')).rejects.toThrow('Offline');
    await expect(navigate('/missing-page')).rejects.toThrow('Offline');
    await expect(navigate('/robots.txt')).rejects.toThrow('Offline');
    await expect(navigate('/other.html')).rejects.toThrow('Offline');

    fetchMock.mockClear();
    expect(await dispatch({ url: `${origin}/api/health`, method: 'GET', mode: 'navigate', destination: 'document' })).toBeUndefined();
    expect(await dispatch({ url: `${origin}/api`, method: 'GET', mode: 'navigate', destination: 'document' })).toBeUndefined();
    expect(await dispatch({ url: `${origin}/api/rooms/r1/ws`, method: 'GET', mode: 'cors', destination: '', upgrade: 'websocket' })).toBeUndefined();
    expect(await dispatch({ url: 'data:text/html,hi', method: 'GET', mode: 'navigate', destination: 'document' })).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('precaches EN/FR apps and docs.css, caches active direct-entry doc on activate, and refreshes stale HTTP manifest', async () => {
    interface MockResponse {
      ok: boolean;
      status: number;
      body: string;
      headers: Headers;
      redirected: boolean;
      clone: () => MockResponse;
      text: () => Promise<string>;
    }

    interface MockRequest {
      url: string;
      method?: string;
      mode?: string;
      destination?: string;
      cache?: RequestCache;
      redirect?: RequestRedirect;
    }

    type SwEventHandler = (event: {
      request?: MockRequest;
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<MockResponse | undefined>) => void;
    }) => void;

    const makeResponse = (body: string, redirected = false, contentType = '', status = 200): MockResponse => ({
      ok: status >= 200 && status < 300,
      status,
      body,
      headers: new Headers({ 'content-type': contentType }),
      redirected,
      clone() {
        return makeResponse(body, redirected, contentType, status);
      },
      async text() {
        return body;
      },
    });

    const swPath = path.resolve(process.cwd(), 'public/sw.js');
    const content = fs.readFileSync(swPath, 'utf-8');
    const origin = 'https://tankwars.example';

    let httpCachedManifest = '{"orientation":"landscape"}';
    const cacheStorage = new Map<string, Map<string, MockResponse>>([
      ['tankwars-v3', new Map([['/manifest.json', makeResponse(httpCachedManifest)]])],
    ]);

    let networkAvailable = true;
    let httpCacheFresh = true;
    let networkManifestBody = '{"orientation":"any"}';
    const networkCalls: string[] = [];
    let skipWaitingCalled = false;
    let clientsClaimCalled = false;

    const resolveKey = (input: string | MockRequest): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      return new URL(rawUrl, origin).pathname;
    };

    const mockFetch = async (
      input: string | MockRequest,
      options?: RequestInit,
    ): Promise<MockResponse> => {
      const key = resolveKey(input);
      const cacheMode = options?.cache ?? (typeof input === 'string' ? undefined : input.cache);
      if (httpCacheFresh && key === '/manifest.json' && cacheMode !== 'reload' && cacheMode !== 'no-cache') {
        return makeResponse(httpCachedManifest, false, 'application/manifest+json');
      }
      networkCalls.push(key);
      if (!networkAvailable) {
        throw new Error('Offline');
      }
      if (key === '/manifest.json') {
        httpCachedManifest = networkManifestBody;
        return makeResponse(httpCachedManifest, false, 'application/manifest+json');
      }
      if (key === '/' || key === '/index.html') {
        const redirected = key === '/index.html';
        if (redirected && (typeof input !== 'string' && input.redirect === 'error')) {
          throw new TypeError('Unexpected redirect');
        }
        return makeResponse('<html><script type="module" src="/assets/app.js"></script>TankWars</html>', redirected, 'text/html; charset=UTF-8');
      }
      if (key === '/fr/' || key === '/fr/index.html') {
        const redirected = key === '/fr/index.html';
        if (redirected && (typeof input !== 'string' && input.redirect === 'error')) {
          throw new TypeError('Unexpected redirect');
        }
        return makeResponse('<html lang="fr"><script type="module" src="/assets/app.js"></script>TankWars FR</html>', redirected, 'text/html; charset=UTF-8');
      }
      if (key === '/guide/') {
        return makeResponse(documentationHtml('/guide/', 'TankWars Guide'), false, 'text/html; charset=UTF-8');
      }
      if (key === '/docs.css') return makeResponse('asset:/docs.css', false, 'text/css');
      return makeResponse(`asset:${key}`);
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: (string | MockRequest)[]) {
            for (const request of requests) {
              const response = await mockFetch(request);
              store!.set(resolveKey(request), response);
            }
          },
          async put(request: string | MockRequest, response: MockResponse) {
            store!.set(resolveKey(request), response);
          },
        };
      },
      async keys() {
        return Array.from(cacheStorage.keys());
      },
      async delete(cacheName: string) {
        return cacheStorage.delete(cacheName);
      },
      async match(request: string | MockRequest, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) {
          return cacheStorage.get(options.cacheName)?.get(key);
        }
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) {
            return hit;
          }
        }
        return undefined;
      },
    };

    const listeners = new Map<string, SwEventHandler>();
    const swSelf = {
      location: { origin },
      addEventListener(type: string, handler: SwEventHandler) {
        listeners.set(type, handler);
      },
      async skipWaiting() {
        skipWaitingCalled = true;
      },
      clients: {
        async claim() {
          clientsClaimCalled = true;
        },
        async matchAll() {
          return [{ url: `${origin}/guide/` }, { url: `${origin}/guide` }];
        },
      },
    };

    vm.runInNewContext(content, {
      self: swSelf,
      AbortSignal,
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      URL,
      Response,
      Promise,
      Error,
    });

    const installPromises: Promise<unknown>[] = [];
    listeners.get('install')?.({
      waitUntil(promise) {
        installPromises.push(promise);
      },
    });
    await Promise.all(installPromises);

    const activatePromises: Promise<unknown>[] = [];
    listeners.get('activate')?.({
      waitUntil(promise) {
        activatePromises.push(promise);
      },
    });
    await Promise.all(activatePromises);

    expect(skipWaitingCalled).toBe(true);
    expect(clientsClaimCalled).toBe(true);
    expect(cacheStorage.has('tankwars-v3')).toBe(false);
    expect(cacheStorage.get('tankwars-v9')?.get('/manifest.json')?.body)
      .toBe('{"orientation":"any"}');
    expect(cacheStorage.get('tankwars-v9')?.get('/docs.css')?.body)
      .toBe('asset:/docs.css');
    expect(cacheStorage.get('tankwars-v9')?.get('/index.html')?.body)
      .toBe('<html><script type="module" src="/assets/app.js"></script>TankWars</html>');
    expect(cacheStorage.get('tankwars-v9')?.get('/fr/index.html')?.body)
      .toBe('<html lang="fr"><script type="module" src="/assets/app.js"></script>TankWars FR</html>');
    expect(cacheStorage.get('tankwars-v9')?.get('/guide/')?.body)
      .toBe(documentationHtml('/guide/', 'TankWars Guide'));
    expect(networkCalls.filter((call) => call === '/guide/')).toHaveLength(1);
    expect(networkCalls).toContain('/manifest.json');
    expect(networkCalls).toContain('/');
    expect(networkCalls).toContain('/fr/');
    expect(networkCalls).not.toContain('/index.html');
    expect(cacheStorage.get('tankwars-v9')?.has('/')).toBe(false);

    const respondWithFetch = async (request: MockRequest): Promise<MockResponse | undefined> => {
      let pending: Promise<MockResponse | undefined> | undefined;
      const waitUntilPromises: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request,
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
        respondWith(promise) {
          pending = promise;
        },
      });
      const response = await pending;
      await Promise.all(waitUntilPromises);
      return response;
    };

    networkAvailable = false;
    const enOffline = await respondWithFetch({ url: `${origin}/`, mode: 'navigate', destination: 'document' });
    expect(enOffline?.status).toBe(503);
    const frOffline = await respondWithFetch({ url: `${origin}/fr/`, mode: 'navigate', destination: 'document' });
    expect(frOffline?.status).toBe(503);
    const directGuideOffline = await respondWithFetch({ url: `${origin}/guide/`, mode: 'navigate', destination: 'document' });
    expect(directGuideOffline).toMatchObject({ body: documentationHtml('/guide/', 'TankWars Guide'), redirected: false });
    const docsCssOffline = await respondWithFetch({ url: `${origin}/docs.css`, mode: 'no-cors', destination: 'style' });
    expect(docsCssOffline?.body).toBe('asset:/docs.css');
    networkAvailable = true;

    networkCalls.length = 0;
    const crossOriginPrefixed = await respondWithFetch({
      url: `${origin}.attacker.test/manifest.json`,
      mode: 'cors',
      destination: 'manifest',
    });
    expect(crossOriginPrefixed).toBeUndefined();
    expect(networkCalls).toEqual([]);

    const headManifest = await respondWithFetch({
      url: `${origin}/manifest.json`,
      method: 'HEAD',
      mode: 'cors',
      destination: 'manifest',
    });
    expect(headManifest).toBeUndefined();
    expect(networkCalls).toEqual([]);

    const postManifest = await respondWithFetch({
      url: `${origin}/manifest.json`,
      method: 'POST',
      mode: 'cors',
      destination: 'manifest',
    });
    expect(postManifest).toBeUndefined();
    expect(networkCalls).toEqual([]);

    networkCalls.length = 0;
    networkManifestBody = '{"orientation":"any","rev":2}';
    const onlineManifest = await respondWithFetch({
      url: `${origin}/manifest.json`,
      mode: 'cors',
      destination: 'manifest',
    });
    expect(onlineManifest?.body).toBe('{"orientation":"any","rev":2}');
    expect(networkCalls).toEqual(['/manifest.json']);

    networkManifestBody = '{"orientation":"portrait","rev":999}';
    await respondWithFetch({
      url: `${origin}/manifest.json?v=1`,
      mode: 'cors',
      destination: 'manifest',
    });
    await respondWithFetch({
      url: `${origin}/other.webmanifest`,
      mode: 'cors',
      destination: 'manifest',
    });
    expect(cacheStorage.get('tankwars-v9')?.get('/manifest.json')?.body)
      .toBe('{"orientation":"any","rev":2}');
    networkManifestBody = '{"orientation":"any","rev":2}';

    networkAvailable = false;
    networkCalls.length = 0;
    const offlineManifest = await respondWithFetch({
      url: `${origin}/manifest.json`,
      mode: 'cors',
      destination: 'manifest',
    });
    expect(offlineManifest?.body).toBe('{"orientation":"any","rev":2}');
    expect(networkCalls).toEqual(['/manifest.json']);

    httpCacheFresh = false;
    networkCalls.length = 0;
    const offlineManifestNavigation = await respondWithFetch({
      url: `${origin}/manifest.json?source=direct`,
      mode: 'navigate',
      destination: 'document',
    });
    expect(offlineManifestNavigation?.body).toBe('{"orientation":"any","rev":2}');
    expect(networkCalls).toEqual(['/manifest.json']);

    networkCalls.length = 0;
    const offlineIcon = await respondWithFetch({
      url: `${origin}/icon-512.png`,
      mode: 'no-cors',
      destination: 'image',
    });
    expect(offlineIcon?.body).toBe('asset:/icon-512.png');
    expect(networkCalls).toEqual([]);
  });

  it('preserves eligible visited guides across SW updates when the guide tab is closed, while keeping language, asset, and exclusion boundaries', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let failGuideWrite = false;

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      return new URL(rawUrl, origin).pathname;
    };

    const attachResponseMetadata = (
      response: Response,
      url: string,
      redirected = false,
    ): Response => {
      Object.defineProperty(response, 'url', { value: url });
      Object.defineProperty(response, 'redirected', { value: redirected });
      const origClone = response.clone.bind(response);
      response.clone = () => attachResponseMetadata(origClone(), url, redirected);
      return response;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) {
              const response = await mockFetch(request);
              store!.set(resolveKey(request), response);
            }
          },
          async put(request: string | Request, response: Response) {
            const key = resolveKey(request);
            if (failGuideWrite && key === '/guide/') throw new DOMException('Quota exceeded', 'QuotaExceededError');
            store!.set(key, response);
          },
        };
      },
      async keys() {
        return Array.from(cacheStorage.keys());
      },
      async delete(cacheName: string) {
        return cacheStorage.delete(cacheName);
      },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) {
          return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        }
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    let releaseTag = 'v9';
    let networkAvailable = true;
    let failGuideRefresh = false;
    let serveSpaOnGuideRefresh = false;
    let openClientUrls = [`${origin}/guide/`];

    const abortTimeoutSpy = vi.fn((ms: number) => ({ aborted: false, timeoutMs: ms }));

    const mockFetch = vi.fn<
      (input: string | Request, init?: RequestInit) => Promise<Response>
    >(async (input) => {
      if (!networkAvailable) {
        throw new Error('Offline');
      }
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/guide/' && failGuideRefresh) {
        throw new Error('Guide refresh offline');
      }
      if (url.pathname === '/manifest.json') {
        return attachResponseMetadata(
          new Response(`{"version":"${releaseTag}"}`, {
            status: 200,
            headers: { 'Content-Type': 'application/manifest+json' },
          }),
          url.href,
        );
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachResponseMetadata(
          new Response(`<html><script type="module" src="/assets/app-${releaseTag}.js"></script>app-${releaseTag}</html>`, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
          url.href,
        );
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachResponseMetadata(
          new Response(`<html lang="fr"><script type="module" src="/assets/app-${releaseTag}.js"></script>app-fr-${releaseTag}</html>`, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
          url.href,
        );
      }
      if (url.pathname === '/guide/') {
        return attachResponseMetadata(
          new Response(serveSpaOnGuideRefresh ? documentationHtml('/', 'SPA fallback') : documentationHtml('/guide/', `guide-${releaseTag}`), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
          url.href,
        );
      }
      if (url.pathname === '/contact/') {
        return attachResponseMetadata(
          new Response('<html>contact</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
          url.href,
        );
      }
      if (url.pathname === '/missing-page') {
        return attachResponseMetadata(
          new Response('<html>404</html>', {
            status: 404,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
          url.href,
        );
      }
      if (url.pathname.startsWith('/assets/')) {
        return attachResponseMetadata(
          new Response(`asset:${url.pathname}:${releaseTag}`, {
            status: 200,
            headers: { 'Content-Type': 'application/javascript' },
          }),
          url.href,
        );
      }
      return attachResponseMetadata(
        new Response(`static:${url.pathname}:${releaseTag}`, {
          status: 200,
          headers: { 'Content-Type': 'text/css' },
        }),
        url.href,
      );
    });

    interface SwInstance {
      installAndActivate: () => Promise<void>;
      navigate: (route: string) => Promise<Response | undefined>;
      fetchAsset: (route: string, upgrade?: string) => Promise<Response | undefined>;
    }

    const loadServiceWorker = (cacheName: string): SwInstance => {
      const code = swSource.replace('const CACHE_NAME = "tankwars-v9"', `const CACHE_NAME = "${cacheName}"`);
      const listeners = new Map<string, (event: {
        request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
        waitUntil?: (promise: Promise<unknown>) => void;
        respondWith?: (promise: Promise<Response>) => void;
      }) => void>();

      vm.runInNewContext(code, {
        self: {
          location: { origin },
          addEventListener: listeners.set.bind(listeners),
          async skipWaiting() {},
          clients: {
            async claim() {},
            async matchAll() {
              return openClientUrls.map((url) => ({ url }));
            },
          },
        },
        caches: mockCaches,
        fetch: mockFetch,
        Request,
        Response,
        URL,
        Promise,
        Error,
        AbortSignal: { timeout: abortTimeoutSpy },
        console: { warn: vi.fn() },
      });

      const runLifecycle = async (type: 'install' | 'activate') => {
        const waits: Promise<unknown>[] = [];
        listeners.get(type)?.({
          waitUntil(p) {
            waits.push(p);
          },
        });
        await Promise.all(waits);
      };

      const dispatch = async (req: { url: string; mode: string; destination: string; upgrade?: string }) => {
        let pending: Promise<Response> | undefined;
        const waits: Promise<unknown>[] = [];
        listeners.get('fetch')?.({
          request: {
            url: `${origin}${req.url}`,
            method: 'GET',
            mode: req.mode,
            destination: req.destination,
            headers: { get: (name: string) => (name.toLowerCase() === 'upgrade' ? req.upgrade ?? null : null) },
          },
          waitUntil(p) {
            waits.push(p);
          },
          respondWith(p) {
            pending = p;
          },
        });
        const response = pending ? await pending : undefined;
        await Promise.all(waits);
        return response;
      };

      return {
        async installAndActivate() {
          await runLifecycle('install');
          await runLifecycle('activate');
        },
        navigate: (route: string) => dispatch({ url: route, mode: 'navigate', destination: 'document' }),
        fetchAsset: (route: string, upgrade?: string) => dispatch({ url: route, mode: 'cors', destination: 'script', upgrade }),
      };
    };

    // 1) Initial v9 installation and visit to /guide/ plus excluded routes and a v9 asset
    const swV9 = loadServiceWorker('tankwars-v9');
    openClientUrls = [`${origin}/guide/`];
    await swV9.installAndActivate();

    expect((await swV9.navigate('/guide/'))?.status).toBe(200);
    networkAvailable = false;
    const coldGame = await swV9.navigate('/?lng=en');
    expect(coldGame?.status).toBe(503);
    expect(await coldGame?.text()).toContain('Game unavailable offline');
    networkAvailable = true;
    expect((await swV9.navigate('/contact/'))?.status).toBe(200);
    expect((await swV9.navigate('/missing-page'))?.status).toBe(404);
    expect((await swV9.navigate('/guide/?room=r1&slot=1&token=secret'))?.status).toBe(200);
    expect(await (await swV9.fetchAsset('/assets/v9-only.js'))?.text()).toBe('asset:/assets/v9-only.js:v9');

    // Close /guide/ so only the menu tab (/) stays open during the SW update
    openClientUrls = [`${origin}/`];

    // 2) Upgrade v9 -> v10 online while only / is open (and keep unrelated caches intact)
    cacheStorage.set('other-app-v1', new Map([['/index.html', new Response('other')]]));
    releaseTag = 'v10';
    const swV10 = loadServiceWorker('tankwars-v10');
    await swV10.installAndActivate();

    expect(cacheStorage.has('tankwars-v9')).toBe(false);
    expect(cacheStorage.has('tankwars-v10')).toBe(true);
    expect(cacheStorage.has('other-app-v1')).toBe(true);
    expect(abortTimeoutSpy).toHaveBeenCalledWith(4000);
    const guideRefreshCall = mockFetch.mock.calls.find(
      ([input]) => typeof input === 'string' && input.endsWith('/guide/'),
    );
    expect(guideRefreshCall?.[1]).toMatchObject({
      cache: 'no-cache',
      signal: { aborted: false, timeoutMs: 4000 },
    });
    expect(cacheStorage.get('tankwars-v10')?.has('/assets/v9-only.js')).toBe(false);
    expect(cacheStorage.get('tankwars-v10')?.has('/contact/')).toBe(false);
    expect(cacheStorage.get('tankwars-v10')?.has('/missing-page')).toBe(false);

    // Go offline: previously visited /guide/ must remain readable (HTTP 200, refreshed to v10)
    networkAvailable = false;
    const offlineGuideV10 = await swV10.navigate('/guide/');
    expect(offlineGuideV10?.status).toBe(200);
    expect(await offlineGuideV10?.text()).toBe(documentationHtml('/guide/', 'guide-v10'));

    // Language separation & unvisited docs still return 503 offline
    const offlineFrGuideV10 = await swV10.navigate('/fr/guide/');
    expect(offlineFrGuideV10?.status).toBe(503);

    // Exclusions and versioned asset isolation remain enforced
    await expect(swV10.navigate('/contact/')).rejects.toThrow('Offline');
    await expect(swV10.navigate('/missing-page')).rejects.toThrow('Offline');
    await expect(swV10.fetchAsset('/assets/v9-only.js')).rejects.toThrow('Offline');
    mockFetch.mockClear();
    expect(await swV10.navigate('/api/health')).toBeUndefined();
    expect(await swV10.fetchAsset('/api/rooms/r1/ws', 'websocket')).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();

    // 3) Upgrade v10 -> v11 while Pages serves the game for a guide request.
    cacheStorage.get('tankwars-v10')?.set(
      '/weapons/',
      attachResponseMetadata(
        new Response(documentationHtml('/weapons/', 'redirected-weapons'), { status: 200, headers: { 'Content-Type': 'text/html' } }),
        `${origin}/weapons/`,
        true,
      ),
    );
    cacheStorage.get('tankwars-v10')?.set(
      '/faq/',
      attachResponseMetadata(
        new Response('plain text', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
        `${origin}/faq/`,
      ),
    );
    cacheStorage.get('tankwars-v10')?.set(
      '/fr/faq/',
      attachResponseMetadata(
        new Response(documentationHtml('/fr/faq/', 'token-faq'), { status: 200, headers: { 'Content-Type': 'text/html' } }),
        `${origin}/fr/faq/?token=secret`,
      ),
    );
    cacheStorage.get('tankwars-v10')?.set(
      '/fr/weapons/',
      attachResponseMetadata(
        new Response(documentationHtml('/fr/', 'SPA fallback'), { status: 200, headers: { 'Content-Type': 'text/html' } }),
        `${origin}/fr/weapons/`,
      ),
    );

    networkAvailable = true;
    serveSpaOnGuideRefresh = true;
    releaseTag = 'v11';
    const swV11 = loadServiceWorker('tankwars-v11');
    await swV11.installAndActivate();

    expect(cacheStorage.has('tankwars-v10')).toBe(false);
    expect(cacheStorage.has('tankwars-v11')).toBe(true);

    networkAvailable = false;
    const offlineGuideV11 = await swV11.navigate('/guide/');
    expect(offlineGuideV11?.status).toBe(200);
    expect(await offlineGuideV11?.text()).toBe(documentationHtml('/guide/', 'guide-v10'));

    // Poisoned / ineligible entries were NOT migrated
    expect((await swV11.navigate('/weapons/'))?.status).toBe(503);
    expect((await swV11.navigate('/faq/'))?.status).toBe(503);
    expect((await swV11.navigate('/fr/faq/'))?.status).toBe(503);
    expect((await swV11.navigate('/fr/weapons/'))?.status).toBe(503);

    // Une écriture refusée ne doit pas rendre inaccessible la dernière copie.
    networkAvailable = true;
    serveSpaOnGuideRefresh = false;
    failGuideRefresh = true;
    failGuideWrite = true;
    releaseTag = 'v12';
    const swV12 = loadServiceWorker('tankwars-v12');
    await swV12.installAndActivate();
    expect(cacheStorage.get('tankwars-v12')?.has('/guide/')).toBe(false);
    expect(cacheStorage.get('tankwars-v11')?.has('/guide/')).toBe(true);
    // Le repli documentaire ne sert pas les ressources de jeu d’un ancien cache.
    cacheStorage.get('tankwars-v11')?.set('/assets/old.js', new Response('Old JS'));
    networkAvailable = false;
    expect(await (await swV12.navigate('/guide/'))?.text()).toBe(documentationHtml('/guide/', 'guide-v10'));
    expect((await swV12.navigate('/fr/guide/'))?.status).toBe(503);
    await expect(swV12.fetchAsset('/assets/old.js')).rejects.toThrow('Offline');

    // La mise à jour suivante peut reprendre la copie depuis la version conservée.
    networkAvailable = true;
    failGuideWrite = false;
    releaseTag = 'v13';
    const swV13 = loadServiceWorker('tankwars-v13');
    await swV13.installAndActivate();
    expect(cacheStorage.has('tankwars-v11')).toBe(false);
    expect(cacheStorage.has('tankwars-v12')).toBe(false);
    networkAvailable = false;
    expect(await (await swV13.navigate('/guide/'))?.text()).toBe(documentationHtml('/guide/', 'guide-v10'));
  });

  it.each([
    { first: '/guide/', next: '/weapons/', gameVisited: false },
    { first: '/', next: '/guide/', gameVisited: true },
    { first: '/fr/?room=R1&token=private', next: '/fr/guide/', gameVisited: true },
  ])('keeps $first available offline after leaving for $next during a slow first install', async ({ first, next, gameVisited }) => {
    const origin = 'https://tankwars.example';
    const docRoutes = ['/guide/', '/fr/guide/', '/weapons/', '/fr/weapons/', '/faq/', '/fr/faq/'];
    const appHtml = (lang: string) => `<html lang="${lang}"><link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/app.js"></script></html>`;
    const keyOf = (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, origin);
      return url.pathname + url.search;
    };
    let online = true;
    let releaseFrenchEntry!: () => void;
    const frenchEntryHeld = new Promise<void>((resolve) => { releaseFrenchEntry = resolve; });
    const requested: string[] = [];
    const fetchMock = async (input: string | URL | Request) => {
      const key = keyOf(input);
      requested.push(key);
      if (!online) throw new TypeError('Failed to fetch');
      const reply = (body: string, type: string) => new Response(body, { headers: { 'Content-Type': type } });
      if (key === '/fr/') {
        // Réseau lent : l’installation attend l’entrée française.
        await frenchEntryHeld;
        return reply(appHtml('fr'), 'text/html; charset=UTF-8');
      }
      if (key === '/') return reply(appHtml('en'), 'text/html; charset=UTF-8');
      // Une page documentaire facultative indisponible ne doit pas bloquer le jeu.
      if (key === '/fr/faq/') {
        return new Response('<html>Service unavailable</html>', { status: 503, headers: { 'Content-Type': 'text/html' } });
      }
      if (docRoutes.includes(key)) return reply(documentationHtml(key, `doc:${key}`), 'text/html; charset=UTF-8');
      if (key === '/docs.css' || key === '/assets/app.css') return reply('body{}', 'text/css');
      if (key === '/manifest.json') return reply('{}', 'application/manifest+json');
      if (key === '/assets/app.js') return reply('export {};', 'text/javascript');
      if (key === '/contact/') return reply('<html>contact</html>', 'text/html');
      return reply('icon', 'image/png');
    };
    const stores = new Map<string, Map<string, Response>>();
    const openStore = (name: string) => {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        async addAll(requests: Request[]) {
          for (const request of requests) store.set(keyOf(request), await fetchMock(request));
        },
        async put(request: string | Request, response: Response) { store.set(keyOf(request), response); },
        async match(request: string | Request) { return store.get(keyOf(request))?.clone(); },
        async keys() { return [...store.keys()].map((key) => new Request(origin + key)); },
        async delete(request: string | Request) { return store.delete(keyOf(request)); },
      };
    };
    const cacheStorage = {
      open: async (name: string) => openStore(name),
      keys: async () => [...stores.keys()],
      delete: async (name: string) => stores.delete(name),
      async match(request: string | Request, options?: { cacheName?: string }) {
        const names = options?.cacheName ? [options.cacheName] : [...stores.keys()];
        for (const name of names) {
          const hit = stores.get(name)?.get(keyOf(request));
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };
    let claimed = false;
    let windows = [{ id: 'first-tab', type: 'window', url: origin + first }];
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const warn = vi.fn();
    vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
      self: {
        location: { origin },
        addEventListener: listeners.set.bind(listeners),
        skipWaiting: async () => {},
        clients: {
          claim: async () => { claimed = true; },
          matchAll: async (options?: { includeUncontrolled?: boolean }) => (claimed || options?.includeUncontrolled) ? windows : [],
        },
      },
      caches: cacheStorage,
      fetch: fetchMock,
      URL, Request, Response, Headers, AbortController, AbortSignal, setTimeout, clearTimeout,
      console: { warn, error: vi.fn() },
    });
    const runLifecycle = async (type: 'install' | 'activate', beforeSettled?: () => Promise<void>) => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ waitUntil: (pending: Promise<unknown>) => { waits.push(pending); } });
      await beforeSettled?.();
      await Promise.all(waits);
    };
    const navigate = async (route: string) => {
      let response: Promise<Response> | undefined;
      listeners.get('fetch')?.({
        request: { url: origin + route, method: 'GET', mode: 'navigate', destination: 'document' },
        waitUntil: () => {},
        respondWith: (pending: Promise<Response>) => { response = pending; },
      });
      return response;
    };

    await runLifecycle('install', async () => {
      await vi.waitFor(() => expect(requested).toContain('/fr/'));
      // La première page a disparu de la liste des fenêtres avant la prise de contrôle.
      windows = [{ id: 'next-tab', type: 'window', url: origin + next }];
      releaseFrenchEntry();
    });
    await runLifecycle('activate');

    online = false;
    const current = stores.get('tankwars-v9')!;
    for (const path of ['/?lng=en', '/fr/']) {
      expect((await navigate(path))?.status, path).toBe(gameVisited ? 200 : 503);
    }
    for (const asset of ['/assets/app.js', '/assets/app.css']) {
      expect(current.has(asset), asset).toBe(gameVisited);
      expect(requested.includes(asset), asset).toBe(gameVisited);
    }
    for (const route of docRoutes.filter((route) => route !== '/fr/faq/')) {
      const response = await navigate(route);
      expect(response, route).toBeDefined();
      const offline = await response!;
      expect(offline.status, route).toBe(200);
      expect(await offline.text()).toContain(`doc:${route}`);
    }
    expect((await (await navigate('/fr/faq/'))!).status).toBe(503);
    // Les entrées du jeu restent précachées; Contact et les adresses à paramètres restent hors cache.
    expect(current.has('/index.html')).toBe(true);
    expect(current.has('/fr/index.html')).toBe(true);
    expect([...current.keys()].filter((key) => key.includes('contact') || key.includes('?'))).toEqual([]);
    expect([...current.keys()].filter((key) => docRoutes.includes(key)).sort()).toEqual(
      docRoutes.filter((route) => route !== '/fr/faq/').sort(),
    );
  });

  it('aborts stalled guide and startup asset bodies during activation without AbortSignal.timeout', async () => {
    const origin = 'https://tankwars.example';
    const clients = ['/', '/guide/', '/faq/', '/weapons/'].map((route) => ({ url: origin + route }));
    const timers = new Map<symbol, () => void>();
    const startTimer = vi.fn((abort: () => void, delay: number) => {
      expect(delay).toBe(4000);
      const id = Symbol();
      timers.set(id, abort);
      return id;
    });
    const signals = new Map<string, AbortSignal>();
    const fetch = async (url: string, { signal }: { signal: AbortSignal }) => {
      const route = new URL(url).pathname;
      signals.set(route, signal);
      if (route === '/weapons/') throw new Error('Offline');
      if (route === '/faq/') return new Response(documentationHtml(route, 'FAQ'), { headers: { 'Content-Type': 'text/html' } });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      });
      return new Response(body, { headers: { 'Content-Type': route === '/guide/' ? 'text/html' : 'text/javascript' } });
    };
    const stored = new Map<string, string>();
    const put = vi.fn(async (key: string, response: Response) => { stored.set(key, await response.text()); });
    const appHtml = '<script type="module" src="/assets/app.js"></script>';
    const listeners = new Map<string, (e: { waitUntil: (pending: Promise<unknown>) => void }) => void>();
    const warn = vi.fn();
    vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
      self: { location: { origin }, addEventListener: listeners.set.bind(listeners),
        clients: { claim: async () => {}, matchAll: async () => clients } },
      caches: {
        keys: async () => [], open: async () => ({ put, keys: async () => [...stored.keys()] }),
        match: async (key: string) => key === '/index.html' ? new Response(appHtml, { headers: { 'Content-Type': 'text/html' } }) : undefined,
      },
      fetch, URL, AbortController, AbortSignal: {}, console: { warn },
      setTimeout: startTimer, clearTimeout: (id: symbol) => timers.delete(id),
    });
    const waits: Promise<unknown>[] = [];
    listeners.get('activate')?.({ waitUntil: (p) => { waits.push(p); } });
    // Le guide est en lecture et cache.put a commencé à consommer le script.
    await vi.waitFor(() => {
      expect(put).toHaveBeenCalledWith('/assets/app.js', expect.any(Response));
      expect(stored.has('/faq/')).toBe(true);
      expect(timers.size).toBe(2);
    });
    // Les six pages documentaires et le module de démarrage, chacun avec son délai.
    expect(startTimer).toHaveBeenCalledTimes(7);
    for (const abort of timers.values()) abort();
    await Promise.all(waits);
    expect(signals.get('/assets/app.js')?.aborted).toBe(true);
    expect(signals.get('/guide/')?.aborted).toBe(true);
    expect(signals.get('/faq/')?.aborted).toBe(false);
    expect(signals.get('/weapons/')?.aborted).toBe(false);
    expect([...stored.keys()]).toEqual(['/faq/']);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(timers.size).toBe(0);
  });

  it('caches startup assets on first active game visit regardless of attribute order and skips them when only docs are open', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const gameHtmlAssets =
      '<!-- <script type="module" src="/assets/commented.js"></script> -->' +
      '<scr<!-- -->ipt type="module" src="/assets/split.js"></script>' +
      '<script crossorigin src="/assets/index-abc.js" type="module"></script>' +
      '<link href="/assets/index-abc.css" crossorigin rel="stylesheet">' +
      "<link crossorigin href='/assets/shared.js' rel='modulepreload'>" +
      '<link rel="modulepreload" href="/assets/shared.js">' +
      '<!-- <script type="module" src="/assets/unclosed.js"></script>';

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const runCase = async (openClientUrls: string[], denyInitialLookup = false) => {
      const cacheStorage = new Map<string, Map<string, Response>>();
      const fetchCalls: Array<{ path: string; cache: RequestCache | undefined; signal: unknown }> = [];
      let networkAvailable = true;
      const abortTimeoutSpy = vi.fn((ms: number) => ({ aborted: false, timeoutMs: ms }));

      const mockFetch = vi.fn<
        (input: string | Request, init?: RequestInit) => Promise<Response>
      >(async (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input.url;
        const url = new URL(rawUrl, origin);
        const cache = init?.cache ?? (typeof input === 'string' ? undefined : input.cache);
        fetchCalls.push({ path: url.pathname, cache, signal: init?.signal });
        if (!networkAvailable) {
          throw new Error('Offline');
        }
        if (url.pathname === '/manifest.json') {
          return attachUrl(
            new Response('{"orientation":"any"}', {
              status: 200,
              headers: { 'Content-Type': 'application/manifest+json' },
            }),
            url.href,
          );
        }
        if (url.pathname === '/' || url.pathname === '/index.html') {
          return attachUrl(
            new Response(`<!doctype html><html lang="en"><head>${gameHtmlAssets}</head><body>EN</body></html>`, {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }),
            url.href,
          );
        }
        if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
          return attachUrl(
            new Response(`<!doctype html><html lang="fr"><head>${gameHtmlAssets}</head><body>FR</body></html>`, {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }),
            url.href,
          );
        }
        if (url.pathname === '/guide/') {
          return attachUrl(
            new Response(documentationHtml('/guide/', 'guide-en'), {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }),
            url.href,
          );
        }
        if (url.pathname === '/assets/index-abc.css' || url.pathname === '/docs.css') {
          return attachUrl(
            new Response(`css:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'text/css' } }),
            url.href,
          );
        }
        return attachUrl(
          new Response(`js:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'application/javascript' } }),
          url.href,
        );
      });

      const resolveKey = (input: string | Request): string => {
        const rawUrl = typeof input === 'string' ? input : input.url;
        return new URL(rawUrl, origin).pathname;
      };

      const mockCaches = {
        async open(cacheName: string) {
          let store = cacheStorage.get(cacheName);
          if (!store) {
            store = new Map();
            cacheStorage.set(cacheName, store);
          }
          return {
            async addAll(requests: Array<string | Request>) {
              for (const request of requests) {
                store!.set(resolveKey(request), await mockFetch(request));
              }
            },
            async put(request: string | Request, response: Response) {
              store!.set(resolveKey(request), response);
            },
          };
        },
        async keys() {
          return Array.from(cacheStorage.keys());
        },
        async delete(cacheName: string) {
          return cacheStorage.delete(cacheName);
        },
        async match(request: string | Request, options?: { cacheName?: string }) {
          const key = resolveKey(request);
          if (options?.cacheName) {
            return cacheStorage.get(options.cacheName)?.get(key)?.clone();
          }
          for (const store of cacheStorage.values()) {
            const hit = store.get(key);
            if (hit) return hit.clone();
          }
          return undefined;
        },
      };

      const listeners = new Map<string, (event: {
        request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
        waitUntil?: (promise: Promise<unknown>) => void;
        respondWith?: (promise: Promise<Response>) => void;
      }) => void>();

      vm.runInNewContext(swSource, {
        self: {
          location: { origin },
          addEventListener: listeners.set.bind(listeners),
          async skipWaiting() {},
          clients: {
            async claim() {},
            async matchAll(options?: { includeUncontrolled?: boolean }) {
              if (denyInitialLookup && options?.includeUncontrolled) throw new Error('Initial lookup unavailable');
              return openClientUrls.map((url) => ({ url }));
            },
          },
        },
        caches: mockCaches,
        fetch: mockFetch,
        Request,
        Response,
        URL,
        Promise,
        Error,
        AbortSignal: { timeout: abortTimeoutSpy },
        console: { warn: vi.fn() },
      });

      const runLifecycle = async (type: 'install' | 'activate') => {
        const waits: Promise<unknown>[] = [];
        listeners.get(type)?.({
          waitUntil(promise) {
            waits.push(promise);
          },
        });
        await Promise.all(waits);
      };

      await runLifecycle('install');
      await runLifecycle('activate');

      const dispatch = async (req: { url: string; method?: string; mode: string; destination: string }) => {
        let pending: Promise<Response> | undefined;
        const waits: Promise<unknown>[] = [];
        listeners.get('fetch')?.({
          request: {
            url: `${origin}${req.url}`,
            method: req.method ?? 'GET',
            mode: req.mode,
            destination: req.destination,
            headers: { get: () => null },
          },
          waitUntil(promise) {
            waits.push(promise);
          },
          respondWith(promise) {
            pending = promise;
          },
        });
        const response = pending ? await pending : undefined;
        await Promise.all(waits);
        return response;
      };

      const navigateOffline = async (route: string) => {
        networkAvailable = false;
        return dispatch({ url: route, mode: 'navigate', destination: 'document' });
      };

      return { cacheStorage, fetchCalls, dispatch, navigateOffline };
    };

    // Cas A : onglet de jeu actif dès la première visite (y compris avec jeton d'invitation)
    const activeGame = await runCase([`${origin}/?room=r1&slot=1&token=secret-active`]);
    const currentCache = activeGame.cacheStorage.get('tankwars-v9');
    expect(currentCache?.has('/assets/index-abc.js')).toBe(true);
    expect(currentCache?.has('/assets/index-abc.css')).toBe(true);
    expect(currentCache?.has('/assets/shared.js')).toBe(true);
    expect(currentCache?.has('/assets/commented.js')).toBe(false);
    expect(currentCache?.has('/assets/split.js')).toBe(false);
    expect(currentCache?.has('/assets/unclosed.js')).toBe(false);
    expect(activeGame.fetchCalls.filter((call) => call.path === '/assets/shared.js')).toHaveLength(1);
    for (const ignoredAsset of ['/assets/commented.js', '/assets/split.js', '/assets/unclosed.js']) {
      expect(activeGame.fetchCalls.some((call) => call.path === ignoredAsset)).toBe(false);
    }
    for (const assetPath of ['/assets/index-abc.js', '/assets/index-abc.css', '/assets/shared.js']) {
      const call = activeGame.fetchCalls.find((entry) => entry.path === assetPath);
      expect(call?.cache).toBeUndefined();
      expect(call?.signal).toEqual({ aborted: false, timeoutMs: 4000 });
    }
    for (const [key, res] of currentCache?.entries() ?? []) {
      expect(key.toLowerCase()).not.toContain('token');
      expect(res.url.toLowerCase()).not.toContain('token');
    }

    const offlineEn = await activeGame.navigateOffline('/');
    expect(offlineEn?.status).toBe(200);
    expect(await offlineEn?.text()).toContain('/assets/index-abc.js');
    const offlineFr = await activeGame.navigateOffline('/fr/');
    expect(offlineFr?.status).toBe(200);
    expect(await offlineFr?.text()).toContain('lang="fr"');
    const offlineEnQuery = await activeGame.navigateOffline('/?lng=en');
    expect(offlineEnQuery?.status).toBe(200);

    // Cas B : aucun onglet de jeu ouvert (seulement /guide/) — ne télécharge pas les bundles du jeu
    const docsOnly = await runCase([`${origin}/guide/`]);
    expect(docsOnly.fetchCalls.some((call) => call.path.startsWith('/assets/'))).toBe(false);
    const offlineDocsGame = await docsOnly.navigateOffline('/');
    expect(offlineDocsGame?.status).toBe(503);
    expect(await offlineDocsGame?.text()).toContain('Game unavailable offline');
    expect((await docsOnly.navigateOffline('/guide/'))?.status).toBe(200);

    // Cas C : première visite directe sur Contact (seul onglet ouvert à l'activation)
    for (const contactUrl of [
      `${origin}/contact/`,
      `${origin}/contact/?room=r1&slot=1&token=secret-contact`,
      `${origin}/contact/index.html`,
    ]) {
      const contactOnly = await runCase([contactUrl]);
      const contactCache = contactOnly.cacheStorage.get('tankwars-v9');
      expect(contactCache?.has('/assets/index-abc.js')).toBe(true);
      expect(contactCache?.has('/assets/index-abc.css')).toBe(true);
      expect(contactCache?.has('/assets/shared.js')).toBe(true);
      for (const [key, res] of contactCache?.entries() ?? []) {
        expect(key.toLowerCase()).not.toContain('contact');
        expect(key.toLowerCase()).not.toContain('token');
        expect(res.url.toLowerCase()).not.toContain('contact');
        expect(res.url.toLowerCase()).not.toContain('token');
      }

      const fetchCountBeforePost = contactOnly.fetchCalls.length;
      const contactPost = await contactOnly.dispatch({
        url: '/api/contact',
        method: 'POST',
        mode: 'cors',
        destination: '',
      });
      expect(contactPost).toBeUndefined();
      expect(contactOnly.fetchCalls).toHaveLength(fetchCountBeforePost);

      expect((await contactOnly.navigateOffline('/'))?.status).toBe(200);
      expect((await contactOnly.navigateOffline('/fr/'))?.status).toBe(200);
      expect((await contactOnly.navigateOffline('/?lng=en'))?.status).toBe(200);
      await expect(contactOnly.navigateOffline('/contact/')).rejects.toThrow('Offline');
    }

    // Cas D : si la lecture initiale échoue, l’activation retrouve encore une page de jeu ouverte.
    const claimedGame = await runCase([`${origin}/fr/`], true);
    expect((await claimedGame.navigateOffline('/fr/'))?.status).toBe(200);
  });

  it('preserves guides across rollback, prunes non-doc entries from retained caches, and localizes the offline notice', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const cacheStorage = new Map<string, Map<string, Response>>([
      ['tankwars-v12', new Map([
        ['/fr/guide/', new Response(documentationHtml('/fr/guide/', 'guide-fr-v12'), { headers: { 'Content-Type': 'text/html' } })],
      ])],
      ['tankwars-v11', new Map([
        ['/faq/', attachUrl(new Response(documentationHtml('/faq/', 'faq-v11'), { headers: { 'Content-Type': 'text/html' } }), `${origin}/faq/`)],
        ['/assets/v11.js', new Response('newer JS')],
      ])],
      ['tankwars-v10', new Map([
        ['/index.html', attachUrl(new Response('<html>v10</html>', { headers: { 'Content-Type': 'text/html' } }), `${origin}/`)],
        ['/fr/guide/', attachUrl(new Response(documentationHtml('/fr/guide/', 'guide-fr-v10'), { headers: { 'Content-Type': 'text/html' } }), `${origin}/fr/guide/`)],
      ])],
      [
        'tankwars-v8',
        new Map([
          ['/guide/', attachUrl(new Response(documentationHtml('/guide/', 'guide-v8'), { status: 200, headers: { 'Content-Type': 'text/html' } }), `${origin}/guide/`)],
          ['/assets/old-bundle.js', attachUrl(new Response('old js', { status: 200, headers: { 'Content-Type': 'application/javascript' } }), `${origin}/assets/old-bundle.js`)],
          ['/index.html', attachUrl(new Response('<html>app-v8</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), `${origin}/`)],
          ['/guide/?extra=1', attachUrl(new Response('<html>guide-query</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), `${origin}/guide/?extra=1`)],
        ]),
      ],
      ['other-app-v1', new Map([['/index.html', new Response('other')]])],
    ]);

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    let networkAvailable = true;
    const docLookups: Array<[string, string]> = [];

    const mockFetch = vi.fn<(input: string | Request) => Promise<Response>>(async (input) => {
      if (!networkAvailable) throw new Error('Offline');
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (['/guide/', '/fr/guide/', '/faq/'].includes(url.pathname)) {
        throw new Error('Refresh skipped');
      }
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"version":"v9"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/fr/') {
        return attachUrl(new Response('<html><script type="module" src="/assets/app-v9.js"></script>app-v9</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), url.href);
      }
      return attachUrl(new Response('static', { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
    });

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) {
              store!.set(resolveKey(request), await mockFetch(request));
            }
          },
          async put(request: string | Request, response: Response) {
            const key = resolveKey(request);
            if (cacheName === 'tankwars-v9' && ['/guide/', '/faq/'].includes(key)) {
              throw new DOMException('Quota exceeded', 'QuotaExceededError');
            }
            store!.set(key, response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() {
        return Array.from(cacheStorage.keys());
      },
      async delete(cacheName: string) {
        return cacheStorage.delete(cacheName);
      },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) {
          docLookups.push([options.cacheName, key]);
          if (options.cacheName === 'tankwars-v12' && key === '/fr/guide/') {
            throw new Error('Temporary cache read failure');
          }
          return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        }
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const listeners = new Map<string, (event: {
      request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<Response>) => void;
    }) => void>();

    vm.runInNewContext(swSource, {
      self: {
        location: { origin },
        addEventListener: listeners.set.bind(listeners),
        async skipWaiting() {},
        clients: {
          async claim() {},
          async matchAll() {
            return [];
          },
        },
      },
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      AbortSignal,
    });

    const runLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ waitUntil: (promise) => { waits.push(promise); } });
      await Promise.all(waits);
    };

    await runLifecycle('install');
    await runLifecycle('activate');

    expect(cacheStorage.has('tankwars-v10')).toBe(false);
    expect(cacheStorage.get('tankwars-v12')?.has('/fr/guide/')).toBe(true);
    expect(docLookups.filter(([, key]) => key === '/faq/').map(([name]) => name)).toEqual([
      'tankwars-v12', 'tankwars-v11', 'tankwars-v9',
    ]);
    expect(cacheStorage.has('tankwars-v9')).toBe(true);
    expect(cacheStorage.has('other-app-v1')).toBe(true);
    expect(cacheStorage.has('tankwars-v8')).toBe(true);
    expect([...(cacheStorage.get('tankwars-v8')?.keys() ?? [])]).toEqual(['/guide/']);
    expect([...(cacheStorage.get('tankwars-v11')?.keys() ?? [])]).toEqual(['/faq/']);
    expect(cacheStorage.get('tankwars-v9')?.has('/fr/guide/')).toBe(true);

    const dispatch = async (req: { url: string; mode: string; destination: string }) => {
      let pending: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request: {
          url: `${origin}${req.url}`,
          method: 'GET',
          mode: req.mode,
          destination: req.destination,
          headers: { get: () => null },
        },
        waitUntil(promise) { waits.push(promise); },
        respondWith(promise) { pending = promise; },
      });
      const response = await pending;
      await Promise.all(waits);
      return response;
    };

    networkAvailable = false;
    const guideFallback = await dispatch({ url: '/guide/', mode: 'navigate', destination: 'document' });
    expect(guideFallback?.status).toBe(200);
    expect(await guideFallback?.text()).toBe(documentationHtml('/guide/', 'guide-v8'));
    const migratedFrenchGuide = await dispatch({ url: '/fr/guide/', mode: 'navigate', destination: 'document' });
    expect(migratedFrenchGuide?.status).toBe(200);
    expect(await migratedFrenchGuide?.text()).toBe(documentationHtml('/fr/guide/', 'guide-fr-v10'));
    const retainedHigherFaq = await dispatch({ url: '/faq/', mode: 'navigate', destination: 'document' });
    expect(retainedHigherFaq?.status).toBe(200);
    expect(await retainedHigherFaq?.text()).toBe(documentationHtml('/faq/', 'faq-v11'));
    await expect(dispatch({ url: '/assets/v11.js', mode: 'cors', destination: 'script' })).rejects.toThrow('Offline');

    const normalizedFr503 = await dispatch({ url: '/?lng=%20FR%20', mode: 'navigate', destination: 'document' });
    expect(normalizedFr503?.status).toBe(503);
    const normalizedFrBody = await normalizedFr503?.text();
    expect(normalizedFrBody).toContain('<html lang="fr">');
    expect(normalizedFrBody).toContain('Jeu non disponible hors ligne');

    const duplicateLng503 = await dispatch({ url: '/?lng=fr&lng=en', mode: 'navigate', destination: 'document' });
    expect(duplicateLng503?.status).toBe(503);
    const duplicateLngBody = await duplicateLng503?.text();
    expect(duplicateLngBody).toContain('<html lang="en">');
    expect(duplicateLngBody).toContain('Game unavailable offline');

    const frAuthoritative503 = await dispatch({ url: '/fr/?lng=en', mode: 'navigate', destination: 'document' });
    expect(frAuthoritative503?.status).toBe(503);
    const frAuthoritativeBody = await frAuthoritative503?.text();
    expect(frAuthoritativeBody).toContain('<html lang="fr">');
    expect(frAuthoritativeBody).toContain('Jeu non disponible hors ligne');

    // Vérifier aussi la tolérance sans console globale quand le stockage lève une erreur
    const throwingListeners = new Map<string, (event: {
      request: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith: (promise: Promise<Response>) => void;
    }) => void>();
    const server503Manifest = new Response('Unavailable', { status: 503 });
    const headerlessCssResponse = { status: 200, redirected: false, clone() { return headerlessCssResponse; } } as unknown as Response;
    const validCssResponse = new Response('body { color: #fff; }', { status: 200, headers: { 'Content-Type': 'text/css' } });
    let serveHeaderlessCss = true;
    vm.runInNewContext(swSource, {
      self: { location: { origin }, addEventListener: throwingListeners.set.bind(throwingListeners) },
      fetch: async (input: string | Request) => {
        const url = new URL(typeof input === 'string' ? input : input.url, origin);
        if (url.pathname === '/manifest.json') return server503Manifest;
        if (url.pathname === '/docs.css') return serveHeaderlessCss ? headerlessCssResponse : validCssResponse;
        throw new Error('Offline');
      },
      caches: {
        open: async () => { throw new Error('Storage open failed'); },
        match: async () => { throw new Error('Storage failed'); },
        keys: async () => { throw new Error('Storage keys failed'); },
      },
      URL,
      Response,
    });

    const dispatchWithoutConsole = async (route: string, mode: string, destination: string, omitWaitUntil = false) => {
      let pending: Promise<Response> | undefined;
      throwingListeners.get('fetch')?.({
        request: {
          url: `${origin}${route}`,
          method: 'GET',
          mode,
          destination,
          headers: { get: () => null },
        },
        ...(omitWaitUntil ? {} : { waitUntil: () => {} }),
        respondWith(promise) { pending = promise; },
      });
      return await pending;
    };

    expect((await dispatchWithoutConsole('/', 'navigate', 'document'))?.status).toBe(503);
    expect((await dispatchWithoutConsole('/guide/', 'navigate', 'document'))?.status).toBe(503);
    expect(await dispatchWithoutConsole('/manifest.json', 'cors', 'manifest')).toBe(server503Manifest);
    expect(await dispatchWithoutConsole('/docs.css', 'no-cors', 'style', true)).toBe(headerlessCssResponse);
    serveHeaderlessCss = false;
    expect(await dispatchWithoutConsole('/docs.css', 'no-cors', 'style', true)).toBe(validCssResponse);
  });

  it('keeps EN and FR offline entries synchronized across releases with identical sw.js and preserves the last playable version on mid-update failure', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let activeRelease = 'A';
    let networkAvailable = true;
    let failAssetPath: string | null = null;
    let openClients: Array<{ id: string; url: string }> = [{ id: 'tab-guide', url: `${origin}/guide/` }];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const htmlFor = (lang: 'en' | 'fr', release: string) =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang.toUpperCase()}-${release}</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      if (!networkAvailable) throw new Error('Offline');
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (failAssetPath && url.pathname === failAssetPath) {
        return attachUrl(new Response('Unavailable', { status: 503 }), url.href);
      }
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css') {
        return attachUrl(new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname === '/guide/') {
        return attachUrl(new Response(documentationHtml('/guide/', `guide-${activeRelease}`), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(htmlFor('en', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(htmlFor('fr', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname.endsWith('.css')) {
        return attachUrl(new Response(`/* css ${url.pathname} */`, { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname.startsWith('/assets/')) {
        return attachUrl(new Response(`console.log("${url.pathname}");`, { status: 200, headers: { 'Content-Type': 'application/javascript' } }), url.href);
      }
      return attachUrl(new Response(`asset:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const listeners = new Map<string, (event: {
      request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      clientId?: string;
      resultingClientId?: string;
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<Response>) => void;
    }) => void>();

    vm.runInNewContext(swSource, {
      self: {
        location: { origin },
        addEventListener: listeners.set.bind(listeners),
        async skipWaiting() {},
        clients: {
          async claim() {},
          async matchAll() { return openClients; },
        },
      },
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      AbortSignal,
      console: { warn: vi.fn() },
    });

    const runLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
      await Promise.all(waits);
    };

    const dispatch = async (req: { url: string; mode: string; destination: string; clientId?: string; resultingClientId?: string }) => {
      let pending: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request: { url: `${origin}${req.url}`, method: 'GET', mode: req.mode, destination: req.destination, headers: { get: () => null } },
        clientId: req.clientId,
        resultingClientId: req.resultingClientId,
        waitUntil: (p) => { waits.push(p); },
        respondWith: (p) => { pending = p; },
      });
      const res = pending ? await pending : undefined;
      await Promise.all(waits);
      return res;
    };

    // 1. Fresh visit to /guide/ on release A -> SW activates without game /assets/*
    await runLifecycle('install');
    await runLifecycle('activate');
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-A.js')).toBe(false);

    // 2. Deploy release B (identical sw.js) and navigate to / online
    activeRelease = 'B';
    openClients = [{ id: 'tab-b', url: `${origin}/` }];
    const onlineEnB = await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-b' });
    expect(await onlineEnB?.text()).toContain('EN-B');

    // 3. Simulate language switch via replaceState('/fr/'), cut network, reload /fr/ and /
    openClients = [{ id: 'tab-b', url: `${origin}/fr/` }];
    networkAvailable = false;
    const offlineFrB = await dispatch({ url: '/fr/', mode: 'navigate', destination: 'document' });
    expect(offlineFrB?.status).toBe(200);
    expect(await offlineFrB?.text()).toContain('FR-B');
    const offlineEnB = await dispatch({ url: '/', mode: 'navigate', destination: 'document' });
    expect(offlineEnB?.status).toBe(200);
    expect(await offlineEnB?.text()).toContain('EN-B');

    // 4. Mid-update failure on release C (CSS fails 503): must preserve playable release B for both EN and FR
    networkAvailable = true;
    activeRelease = 'C';
    failAssetPath = '/assets/index-C.css';
    openClients = [{ id: 'tab-c-fail', url: `${origin}/` }];
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c-fail' });

    networkAvailable = false;
    const preservedEnB = await dispatch({ url: '/', mode: 'navigate', destination: 'document' });
    expect(preservedEnB?.status).toBe(200);
    expect(await preservedEnB?.text()).toContain('EN-B');
    const preservedFrB = await dispatch({ url: '/fr/', mode: 'navigate', destination: 'document' });
    expect(preservedFrB?.status).toBe(200);
    expect(await preservedFrB?.text()).toContain('FR-B');

    // 5. Reverse direction: clean release C visited at /fr/ syncs / as well
    networkAvailable = true;
    failAssetPath = null;
    openClients = [{ id: 'tab-c-ok', url: `${origin}/fr/` }];
    await dispatch({ url: '/fr/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c-ok' });

    networkAvailable = false;
    const syncedEnC = await dispatch({ url: '/', mode: 'navigate', destination: 'document' });
    expect(syncedEnC?.status).toBe(200);
    expect(await syncedEnC?.text()).toContain('EN-C');
    const syncedFrC = await dispatch({ url: '/fr/', mode: 'navigate', destination: 'document' });
    expect(syncedFrC?.status).toBe(200);
    expect(await syncedFrC?.text()).toContain('FR-C');
  });

  it('prunes obsolete asset generations while preserving active open tabs, lazy AI chunks, advisor worker, and failed-write safety', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let activeRelease = 'A';
    let networkAvailable = true;
    let failPutKey: string | null = null;
    let openClients: Array<{ id: string; url: string }> = [];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const htmlFor = (lang: 'en' | 'fr', release: string) =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang}-${release}</body></html>`;

    const jsBodies: Record<string, string> = {
      '/assets/index-A.js': 'const deps=["assets/AIHeuristicStrategy-A.js","assets/AISniperStrategy-A.js"]; new Worker(`/assets/shotAdvisor.worker-A.js`);',
      '/assets/AIHeuristicStrategy-A.js': 'import "./index-A.js"; import "./heuristicShot-A.js";',
      '/assets/AISniperStrategy-A.js': 'import "./index-A.js";',
      '/assets/heuristicShot-A.js': 'export const h="A";',
      '/assets/shotAdvisor.worker-A.js': 'self.onmessage=()=>{};',
      '/assets/index-B.js': 'const deps=["assets/AIHeuristicStrategy-B.js","assets/shared-BC.js"]; new Worker(`/assets/shotAdvisor.worker-B.js`);',
      '/assets/AIHeuristicStrategy-B.js': 'import "./index-B.js";',
      '/assets/shotAdvisor.worker-B.js': 'self.onmessage=()=>{};',
      '/assets/shared-BC.js': 'export const shared="BC";',
      '/assets/index-C.js': 'const deps=["assets/AISmartStrategy-C.js","assets/shared-BC.js"]; new Worker(`/assets/shotAdvisor.worker-C.js`);',
      '/assets/AISmartStrategy-C.js': 'import "./index-C.js";',
      '/assets/shotAdvisor.worker-C.js': 'self.onmessage=()=>{};',
      '/assets/index-D.js': 'const deps=[];',
    };

    const mockFetch = vi.fn(async (input: string | Request) => {
      if (!networkAvailable) throw new Error('Offline');
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css') {
        return attachUrl(new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(htmlFor('en', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(htmlFor('fr', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname.endsWith('.css')) {
        return attachUrl(new Response(`/* ${url.pathname} */`, { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname in jsBodies) {
        return attachUrl(new Response(jsBodies[url.pathname], { status: 200, headers: { 'Content-Type': 'application/javascript' } }), url.href);
      }
      return attachUrl(new Response(`asset:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            const key = resolveKey(request);
            if (failPutKey && key === failPutKey) {
              throw new DOMException('Quota exceeded', 'QuotaExceededError');
            }
            store!.set(key, response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const bootSw = () => {
      const listeners = new Map<string, (event: {
        request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
        clientId?: string;
        resultingClientId?: string;
        waitUntil?: (promise: Promise<unknown>) => void;
        respondWith?: (promise: Promise<Response>) => void;
      }) => void>();
      vm.runInNewContext(swSource, {
        self: {
          location: { origin },
          addEventListener: listeners.set.bind(listeners),
          async skipWaiting() {},
          clients: {
            async claim() {},
            async matchAll() { return openClients; },
          },
        },
        caches: mockCaches,
        fetch: mockFetch,
        Request,
        Response,
        URL,
        Promise,
        Error,
        AbortSignal,
        console: { warn: vi.fn() },
      });

      const runLifecycle = async (type: 'install' | 'activate') => {
        const waits: Promise<unknown>[] = [];
        listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
        await Promise.all(waits);
      };

      const dispatch = async (req: { url: string; mode: string; destination: string; clientId?: string; resultingClientId?: string }) => {
        let pending: Promise<Response> | undefined;
        const waits: Promise<unknown>[] = [];
        listeners.get('fetch')?.({
          request: { url: `${origin}${req.url}`, method: 'GET', mode: req.mode, destination: req.destination, headers: { get: () => null } },
          clientId: req.clientId,
          resultingClientId: req.resultingClientId,
          waitUntil: (p) => { waits.push(p); },
          respondWith: (p) => { pending = p; },
        });
        const res = pending ? await pending : undefined;
        await Promise.all(waits);
        return res;
      };
      return { runLifecycle, dispatch };
    };

    const sw = bootSw();
    await sw.runLifecycle('install');
    await sw.runLifecycle('activate');
    openClients = [{ id: 'tab-1', url: `${origin}/` }];
    await sw.dispatch({ url: '/assets/index-A.js', mode: 'cors', destination: 'script', clientId: 'tab-1' });
    await sw.dispatch({ url: '/assets/index-A.css', mode: 'cors', destination: 'style', clientId: 'tab-1' });

    // Observe the HTML served to Tab 1 before testing selective pruning across releases.
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-1' });
    await sw.dispatch({ url: '/assets/AIHeuristicStrategy-A.js', mode: 'cors', destination: 'script', clientId: 'tab-1' });
    await sw.dispatch({ url: '/assets/heuristicShot-A.js', mode: 'cors', destination: 'script', clientId: 'tab-1' });
    await sw.dispatch({ url: '/assets/shotAdvisor.worker-A.js', mode: 'same-origin', destination: 'worker', clientId: 'tab-1' });

    // Generation B published; Tab 2 opens / while Tab 1 remains open on A
    activeRelease = 'B';
    openClients = [
      { id: 'tab-1', url: `${origin}/` },
      { id: 'tab-2', url: `${origin}/` },
    ];
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-2' });
    await sw.dispatch({ url: '/assets/AIHeuristicStrategy-B.js', mode: 'cors', destination: 'script', clientId: 'tab-2' });
    await sw.dispatch({ url: '/assets/shared-BC.js', mode: 'cors', destination: 'script', clientId: 'tab-2' });
    await sw.dispatch({ url: '/assets/shotAdvisor.worker-B.js', mode: 'same-origin', destination: 'worker', clientId: 'tab-2' });

    const cache = cacheStorage.get('tankwars-v9')!;
    // Both A (for open Tab 1) and B (current entries) must remain cached
    expect(cache.has('/assets/index-A.js')).toBe(true);
    expect(cache.has('/assets/heuristicShot-A.js')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(true);
    expect(cache.has('/assets/index-B.js')).toBe(true);

    // Generation C published; Tab 2 closed, Tab 1 STILL open on A, Tab 3 opens C
    activeRelease = 'C';
    openClients = [
      { id: 'tab-1', url: `${origin}/` },
      { id: 'tab-3', url: `${origin}/` },
    ];
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-3' });
    await sw.dispatch({ url: '/assets/AISmartStrategy-C.js', mode: 'cors', destination: 'script', clientId: 'tab-3' });
    await sw.dispatch({ url: '/assets/shotAdvisor.worker-C.js', mode: 'same-origin', destination: 'worker', clientId: 'tab-3' });

    // Obsolete generation B assets must be pruned, while shared-BC.js, active Tab 1 (A), and current C are preserved
    expect(cache.has('/assets/index-B.js')).toBe(false);
    expect(cache.has('/assets/index-B.css')).toBe(false);
    expect(cache.has('/assets/AIHeuristicStrategy-B.js')).toBe(false);
    expect(cache.has('/assets/shotAdvisor.worker-B.js')).toBe(false);
    expect(cache.has('/assets/shared-BC.js')).toBe(true);
    expect(cache.has('/assets/index-A.js')).toBe(true);
    expect(cache.has('/assets/AIHeuristicStrategy-A.js')).toBe(true);
    expect(cache.has('/assets/heuristicShot-A.js')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(true);
    expect(cache.has('/assets/index-C.js')).toBe(true);
    expect(cache.has('/assets/AISmartStrategy-C.js')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-C.js')).toBe(true);

    // Tab 1 can still play offline using its cached lazy AI chunk and worker
    networkAvailable = false;
    expect((await sw.dispatch({ url: '/assets/heuristicShot-A.js', mode: 'cors', destination: 'script', clientId: 'tab-1' }))?.status).toBe(200);
    expect((await sw.dispatch({ url: '/assets/shotAdvisor.worker-A.js', mode: 'same-origin', destination: 'worker', clientId: 'tab-1' }))?.status).toBe(200);

    // Failed write (QuotaExceededError) on generation D must not delete C or A
    networkAvailable = true;
    activeRelease = 'D';
    failPutKey = '/assets/index-D.js';
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-4' });
    expect(cache.has('/assets/index-C.js')).toBe(true);
    expect(cache.has('/assets/AISmartStrategy-C.js')).toBe(true);
    expect(cache.has('/assets/index-A.js')).toBe(true);
    networkAvailable = false;
    expect(await (await sw.dispatch({ url: '/fr/', mode: 'navigate', destination: 'document' }))?.text()).toContain('fr-C');

    // Tab 1 closes; next online navigation on C reclaims generation A
    networkAvailable = true;
    failPutKey = null;
    activeRelease = 'C';
    openClients = [{ id: 'tab-3', url: `${origin}/` }];
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-3' });
    expect(cache.has('/assets/index-A.js')).toBe(false);
    expect(cache.has('/assets/index-A.css')).toBe(false);
    expect(cache.has('/assets/AIHeuristicStrategy-A.js')).toBe(false);
    expect(cache.has('/assets/heuristicShot-A.js')).toBe(false);
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(false);
    expect(cache.has('/assets/index-C.js')).toBe(true);
    expect(cache.has('/assets/AISmartStrategy-C.js')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-C.js')).toBe(true);
    expect(cache.has('/assets/shared-BC.js')).toBe(true);

    // Restart with Tab 3's persisted navigation to C and let it load a lazy chunk
    // before Tab 5 loads D: C's entry and other lazy chunks (e.g. shotAdvisor.worker-C.js) must stay protected until Tab 3 closes
    const restartedSw = bootSw();
    openClients = [{ id: 'tab-3', url: `${origin}/` }];
    await restartedSw.dispatch({ url: '/assets/AISmartStrategy-C.js', mode: 'cors', destination: 'script', clientId: 'tab-3' });

    activeRelease = 'D';
    openClients = [
      { id: 'tab-3', url: `${origin}/` },
      { id: 'tab-5', url: `${origin}/` },
    ];
    await restartedSw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-5' });
    expect(cache.has('/assets/index-D.js')).toBe(true);
    expect(cache.has('/assets/index-C.js')).toBe(true);
    expect(cache.has('/assets/AISmartStrategy-C.js')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-C.js')).toBe(true);

    openClients = [{ id: 'tab-5', url: `${origin}/` }];
    await restartedSw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-5' });
    expect(cache.has('/assets/index-C.js')).toBe(false);
    expect(cache.has('/assets/AISmartStrategy-C.js')).toBe(false);
    expect(cache.has('/assets/shotAdvisor.worker-C.js')).toBe(false);
    expect(cache.has('/assets/index-D.js')).toBe(true);
  });

  it('commits EN and FR app HTML entries atomically and rolls back the first entry if fetching or writing the second entry fails', async () => {
    const origin = 'https://tankwars.example';
    const getSwSource = () => fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let enRelease = 'A';
    let frRelease = 'A';
    let networkAvailable = true;
    let failFetchPath: string | null = null;
    let failPutKey: string | null = null;
    let openClients: Array<{ id: string; url: string }> = [{ id: 'tab-1', url: `${origin}/` }];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const htmlFor = (lang: 'en' | 'fr', release: string) =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang.toUpperCase()}-${release}</body></html>`;

    const contactHtmlFor = (release: string) =>
      `<!doctype html><html lang="en"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>CONTACT-${release}</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      if (!networkAvailable) throw new Error('Offline');
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (failFetchPath && url.pathname === failFetchPath) {
        return attachUrl(new Response('Gateway Timeout', { status: 504 }), url.href);
      }
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css') {
        return attachUrl(new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(htmlFor('en', enRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(htmlFor('fr', frRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/contact/') {
        return attachUrl(new Response(contactHtmlFor(enRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname.endsWith('.css')) {
        return attachUrl(new Response(`/* ${url.pathname} */`, { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname.startsWith('/assets/')) {
        return attachUrl(new Response(`console.log("${url.pathname}");`, { status: 200, headers: { 'Content-Type': 'application/javascript' } }), url.href);
      }
      return attachUrl(new Response(`asset:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            const key = resolveKey(request);
            if (failPutKey && key === failPutKey) {
              throw new DOMException('Quota exceeded', 'QuotaExceededError');
            }
            store!.set(key, response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const bootSw = () => {
      const listeners = new Map<string, (event: {
        request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
        clientId?: string;
        resultingClientId?: string;
        waitUntil?: (promise: Promise<unknown>) => void;
        respondWith?: (promise: Promise<Response>) => void;
      }) => void>();
      vm.runInNewContext(getSwSource(), {
        self: {
          location: { origin },
          addEventListener: listeners.set.bind(listeners),
          async skipWaiting() {},
          clients: {
            async claim() {},
            async matchAll() { return openClients; },
          },
        },
        caches: mockCaches,
        fetch: mockFetch,
        Request,
        Response,
        URL,
        Promise,
        Error,
        AbortSignal,
        console: { warn: vi.fn() },
      });

      const runLifecycle = async (type: 'install' | 'activate') => {
        const waits: Promise<unknown>[] = [];
        listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
        await Promise.all(waits);
      };

      const dispatch = async (req: { url: string; mode: string; destination: string; clientId?: string; resultingClientId?: string }) => {
        let pending: Promise<Response> | undefined;
        const waits: Promise<unknown>[] = [];
        listeners.get('fetch')?.({
          request: { url: `${origin}${req.url}`, method: 'GET', mode: req.mode, destination: req.destination, headers: { get: () => null } },
          clientId: req.clientId,
          resultingClientId: req.resultingClientId,
          waitUntil: (p) => { waits.push(p); },
          respondWith: (p) => { pending = p; },
        });
        const res = pending ? await pending : undefined;
        await Promise.all(waits);
        return res;
      };
      return { runLifecycle, dispatch };
    };

    const assertOfflineVersion = async (swInstance: ReturnType<typeof bootSw>, expectedRelease: string) => {
      const prevNetwork = networkAvailable;
      networkAvailable = false;
      try {
        const enRes = await swInstance.dispatch({ url: '/', mode: 'navigate', destination: 'document' });
        const frRes = await swInstance.dispatch({ url: '/fr/', mode: 'navigate', destination: 'document' });
        expect(enRes?.status).toBe(200);
        expect(frRes?.status).toBe(200);
        expect(await enRes?.text()).toContain(`EN-${expectedRelease}`);
        expect(await frRes?.text()).toContain(`FR-${expectedRelease}`);
      } finally {
        networkAvailable = prevNetwork;
      }
    };

    // Initial playable cache on release A for both EN and FR
    const sw = bootSw();
    await sw.runLifecycle('install');
    await sw.runLifecycle('activate');
    await assertOfflineVersion(sw, 'A');

    // 1. Sibling fetch fails (HTTP 504 on /fr/) while navigating to / on release B -> must keep BOTH on A
    enRelease = 'B';
    frRelease = 'B';
    failFetchPath = '/fr/';
    openClients = [{ id: 'tab-b1', url: `${origin}/` }];
    const onlineB1 = await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-b1' });
    expect(await onlineB1?.text()).toContain('EN-B');
    failFetchPath = null;
    await assertOfflineVersion(sw, 'A');

    // 2. CDN rollout skew (/ serves B while /fr/ still serves A) -> must keep BOTH on A
    enRelease = 'B';
    frRelease = 'A';
    openClients = [{ id: 'tab-b2', url: `${origin}/` }];
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-b2' });
    await assertOfflineVersion(sw, 'A');

    // 3. Second cache.put throws QuotaExceededError (/index.html succeeds, /fr/index.html fails) -> must roll back /index.html to A
    frRelease = 'B';
    failPutKey = '/fr/index.html';
    openClients = [{ id: 'tab-b3', url: `${origin}/` }];
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-b3' });
    failPutKey = null;
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-A.js')).toBe(true);
    await assertOfflineVersion(sw, 'A');

    // 4. Same guarantees via /contact/ and tokenized URLs (syncAppEntriesFromUnstoredHtml)
    failFetchPath = '/fr/';
    await sw.dispatch({ url: '/contact/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c1' });
    failFetchPath = null;
    await assertOfflineVersion(sw, 'A');

    failPutKey = '/fr/index.html';
    await sw.dispatch({ url: '/?room=r1&slot=1&token=secret-tok', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c2' });
    failPutKey = null;
    await assertOfflineVersion(sw, 'A');

    // 5. Once both / and /fr/ succeed and writes pass, navigating via /contact/ atomically promotes BOTH to B
    openClients = [{ id: 'tab-c3', url: `${origin}/contact/` }];
    await sw.dispatch({ url: '/contact/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c3' });
    expect(cacheStorage.get('tankwars-v9')?.has('/contact/')).toBe(false);
    await assertOfflineVersion(sw, 'B');

    // 6. Reverse direction (/fr/ visited on C while / fails fetch or /index.html fails put) -> must roll back /fr/index.html to B
    enRelease = 'C';
    frRelease = 'C';
    failFetchPath = '/';
    openClients = [{ id: 'tab-fr1', url: `${origin}/fr/` }];
    await sw.dispatch({ url: '/fr/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-fr1' });
    failFetchPath = null;
    await assertOfflineVersion(sw, 'B');

    failPutKey = '/index.html';
    await sw.dispatch({ url: '/fr/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-fr2' });
    failPutKey = null;
    await assertOfflineVersion(sw, 'B');

    // 7. Concurrent EN + FR navigations on release C serialize cleanly onto C
    openClients = [
      { id: 'tab-conc-en', url: `${origin}/` },
      { id: 'tab-conc-fr', url: `${origin}/fr/` },
    ];
    await Promise.all([
      sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-conc-en' }),
      sw.dispatch({ url: '/fr/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-conc-fr' }),
    ]);
    await assertOfflineVersion(sw, 'C');

    // 8. Re-installing SW into existing tankwars-v9 rolls back /index.html if /fr/index.html write fails,
    // rejects if new release startup assets fail to precache (preserving playable C), and keeps offline playability + old-tab tracking on success
    enRelease = 'D';
    frRelease = 'C';
    const swSkewInstall = bootSw();
    await expect(swSkewInstall.runLifecycle('install')).rejects.toThrow(/mismatch/);
    await assertOfflineVersion(sw, 'C');

    frRelease = 'D';
    failFetchPath = '/assets/index-D.js';
    const swFailAssetInstall = bootSw();
    await expect(swFailAssetInstall.runLifecycle('install')).rejects.toThrow(/startup assets precache failed/);
    failFetchPath = null;
    await assertOfflineVersion(sw, 'C');

    failPutKey = '/fr/index.html';
    const swFailInstall = bootSw();
    await expect(swFailInstall.runLifecycle('install')).rejects.toThrow();
    failPutKey = null;
    await assertOfflineVersion(sw, 'C');

    // The FR tab received C in step 7. Its observed navigation survives the reinstall on D.
    openClients = [{ id: 'tab-conc-fr', url: `${origin}/fr/` }];
    const swReinstallD = bootSw();
    await swReinstallD.runLifecycle('install');
    await swReinstallD.runLifecycle('activate');
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-D.js')).toBe(true);
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-C.js')).toBe(true);
    await assertOfflineVersion(swReinstallD, 'D');

    // Moving to release E keeps the observed C tab protected and reclaims D.
    enRelease = 'E';
    frRelease = 'E';
    openClients = [
      { id: 'tab-conc-fr', url: `${origin}/fr/` },
      { id: 'tab-e', url: `${origin}/` },
    ];
    await swReinstallD.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-e' });
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-C.js')).toBe(true);
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-E.js')).toBe(true);
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-D.js')).toBe(false);

    // Re-installing SW on F while only /guide/ is open must still preserve offline game playability and prune obsolete assets
    enRelease = 'F';
    frRelease = 'F';
    openClients = [{ id: 'tab-guide', url: `${origin}/guide/` }];
    const swGuideUpgrade = bootSw();
    await swGuideUpgrade.runLifecycle('install');
    await swGuideUpgrade.runLifecycle('activate');
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-F.js')).toBe(true);
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-F.css')).toBe(true);
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-E.js')).toBe(false);
    expect(cacheStorage.get('tankwars-v9')?.has('/assets/index-C.js')).toBe(false);
    await assertOfflineVersion(swGuideUpgrade, 'F');

    // 9. Empty cache without prior entries deletes the first written key on second write failure
    cacheStorage.get('tankwars-v9')?.delete('/index.html');
    cacheStorage.get('tankwars-v9')?.delete('/fr/index.html');
    failPutKey = '/fr/index.html';
    await sw.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-empty' });
    failPutKey = null;
    expect(cacheStorage.get('tankwars-v9')?.has('/index.html')).toBe(false);
    expect(cacheStorage.get('tankwars-v9')?.has('/fr/index.html')).toBe(false);
  });

  it('skips scanning JS bundles during pruning when every cached asset is already in roots and escapes offline notice text', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    const assetMatchCalls: string[] = [];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const html = (lang: 'en' | 'fr') =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-fast.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-fast.css">` +
      `</head><body>${lang}</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css') {
        return attachUrl(new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(html('en'), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(html('fr'), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname.endsWith('.css')) {
        return attachUrl(new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css' } }), url.href);
      }
      if (url.pathname.endsWith('.js')) {
        return attachUrl(new Response('console.log("fast");', { status: 200, headers: { 'Content-Type': 'application/javascript' } }), url.href);
      }
      return attachUrl(new Response('ok', { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (key.startsWith('/assets/')) assetMatchCalls.push(key);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const listeners = new Map<string, (event: {
      request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      resultingClientId?: string;
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<Response>) => void;
    }) => void>();

    const context = {
      self: {
        location: { origin },
        addEventListener: listeners.set.bind(listeners),
        async skipWaiting() {},
        clients: {
          async claim() {},
          async matchAll() { return [{ id: 'tab-fast', url: `${origin}/` }]; },
        },
      },
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      AbortSignal,
      console: { warn: vi.fn() },
    };
    vm.runInNewContext(swSource, context);

    const runLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
      await Promise.all(waits);
    };

    await runLifecycle('install');
    await runLifecycle('activate');

    // Clear recorded asset matches, then perform a same-release navigation:
    // every cached /assets/* entry is already in roots, so /assets/index-fast.js must not be read from cache for regex scanning.
    assetMatchCalls.length = 0;
    let pending: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    listeners.get('fetch')?.({
      request: { url: `${origin}/`, method: 'GET', mode: 'navigate', destination: 'document', headers: { get: () => null } },
      resultingClientId: 'tab-fast',
      waitUntil: (p) => { waits.push(p); },
      respondWith: (p) => { pending = p; },
    });
    await pending;
    await Promise.all(waits);
    expect(assetMatchCalls).toEqual([]);

    // Verify offlineUnavailableResponse escapes HTML characters in heading and body.
    const escapedRes = vm.runInNewContext(
      `${swSource}\nofflineUnavailableResponse(false, '<img src=x onerror=1> & "quote"', "Body <script>'test'</script>");`,
      {
        self: { location: { origin }, addEventListener: () => {} },
        Response,
        URL,
      },
    ) as Response;
    const escapedHtml = await escapedRes.text();
    expect(escapedHtml).toContain('&lt;img src=x onerror=1&gt; &amp; &quot;quote&quot;');
    expect(escapedHtml).toContain('Body &lt;script&gt;&#39;test&#39;&lt;/script&gt;');
    expect(escapedHtml).not.toContain('<img src=x');
    expect(escapedHtml).not.toContain('<script>');
  });

  it('preserves open tab A advisor module across SW restart and same-release B navigation, then reclaims A once unneeded', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let activeRelease = 'A';
    let networkAvailable = true;
    let openClients: Array<{ id: string; url: string }> = [];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const htmlFor = (lang: 'en' | 'fr', release: string) =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang.toUpperCase()}-${release}</body></html>`;

    const jsBodies: Record<string, string> = {
      '/assets/index-A.js': 'new Worker("/assets/shotAdvisor.worker-A.js"); import("./advisorChunk-A.js");',
      '/assets/shotAdvisor.worker-A.js': 'import "./advisorChunk-A.js"; self.onmessage = () => {};',
      '/assets/advisorChunk-A.js': 'export const advisorVersion = "A";',
      '/assets/index-B.js': 'new Worker("/assets/shotAdvisor.worker-B.js");',
      '/assets/shotAdvisor.worker-B.js': 'self.onmessage = () => {};',
      '/assets/index-C.js': 'new Worker("/assets/shotAdvisor.worker-C.js");',
      '/assets/shotAdvisor.worker-C.js': 'self.onmessage = () => {};',
    };

    const mockFetch = vi.fn(async (input: string | Request) => {
      if (!networkAvailable) throw new Error('Offline');
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css' || url.pathname.endsWith('.css')) {
        return attachUrl(new Response(`/* ${url.pathname} */`, { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(htmlFor('en', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(htmlFor('fr', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname in jsBodies) {
        return attachUrl(new Response(jsBodies[url.pathname], { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }), url.href);
      }
      return attachUrl(new Response(`asset:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const bootSw = () => {
      const listeners = new Map<string, (event: {
        request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
        clientId?: string;
        resultingClientId?: string;
        waitUntil?: (promise: Promise<unknown>) => void;
        respondWith?: (promise: Promise<Response>) => void;
      }) => void>();

      vm.runInNewContext(swSource, {
        self: {
          location: { origin },
          addEventListener: listeners.set.bind(listeners),
          async skipWaiting() {},
          clients: {
            async claim() {},
            async matchAll() { return openClients; },
          },
        },
        caches: mockCaches,
        fetch: mockFetch,
        Request,
        Response,
        URL,
        Promise,
        Error,
        AbortSignal,
        console: { warn: vi.fn() },
      });

      const runLifecycle = async (type: 'install' | 'activate') => {
        const waits: Promise<unknown>[] = [];
        listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
        await Promise.all(waits);
      };

      const dispatch = async (req: { url: string; mode: string; destination: string; clientId?: string; resultingClientId?: string }) => {
        let pending: Promise<Response> | undefined;
        const waits: Promise<unknown>[] = [];
        listeners.get('fetch')?.({
          request: { url: `${origin}${req.url}`, method: 'GET', mode: req.mode, destination: req.destination, headers: { get: () => null } },
          clientId: req.clientId,
          resultingClientId: req.resultingClientId,
          waitUntil: (p) => { waits.push(p); },
          respondWith: (p) => { pending = p; },
        });
        const res = pending ? await pending : undefined;
        await Promise.all(waits);
        return res;
      };

      return { runLifecycle, dispatch };
    };

    // 1. Tab A boots on version A; advisor worker and chunk for A are cached while online
    const sw1 = bootSw();
    await sw1.runLifecycle('install');
    await sw1.runLifecycle('activate');
    openClients = [{ id: 'tab-a', url: `${origin}/` }];
    await sw1.dispatch({ url: '/assets/index-A.js', mode: 'cors', destination: 'script', clientId: 'tab-a' });
    await sw1.dispatch({ url: '/assets/index-A.css', mode: 'cors', destination: 'style', clientId: 'tab-a' });
    await sw1.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-a' });
    await sw1.dispatch({ url: '/assets/shotAdvisor.worker-A.js', mode: 'same-origin', destination: 'worker', clientId: 'tab-a-other' });
    await sw1.dispatch({ url: '/assets/advisorChunk-A.js', mode: 'cors', destination: 'script', clientId: 'tab-a-other' });

    // 2. Version B is published and cached by Tab B while Tab A stays open on A
    activeRelease = 'B';
    openClients = [
      { id: 'tab-a', url: `${origin}/` },
      { id: 'tab-b', url: `${origin}/` },
    ];
    await sw1.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-b' });

    const cache = cacheStorage.get('tankwars-v9')!;
    expect(cache.has('/assets/index-A.js')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(true);
    expect(cache.has('/assets/advisorChunk-A.js')).toBe(true);
    expect(cache.has('/assets/index-B.js')).toBe(true);

    // 3. Stop and restart SW (in-memory maps lost, CacheStorage and open tabs preserved),
    // then trigger a navigation on B without publishing a new version
    const sw2 = bootSw();
    openClients = [
      { id: 'tab-a', url: `${origin}/` },
      { id: 'tab-b-reload', url: `${origin}/` },
    ];
    await sw2.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-b-reload' });

    expect(cache.has('/assets/index-A.js')).toBe(true);
    expect(cache.has('/assets/index-A.css')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(true);
    expect(cache.has('/assets/advisorChunk-A.js')).toBe(true);

    // Tab A must still be able to load its advisor worker and chunk offline
    networkAvailable = false;
    const offlineAdvisorWorker = await sw2.dispatch({
      url: '/assets/shotAdvisor.worker-A.js',
      mode: 'same-origin',
      destination: 'worker',
      clientId: 'tab-a',
    });
    expect(offlineAdvisorWorker?.status).toBe(200);
    expect(await offlineAdvisorWorker?.text()).toContain('advisorChunk-A.js');
    const offlineAdvisorChunk = await sw2.dispatch({
      url: '/assets/advisorChunk-A.js',
      mode: 'cors',
      destination: 'script',
      clientId: 'tab-a',
    });
    expect(offlineAdvisorChunk?.status).toBe(200);

    // 4. Restart SW again, close Tab B, publish C on Tab C while Tab A stays open on A:
    // B becomes obsolete and is reclaimed, while A stays protected for Tab A
    networkAvailable = true;
    activeRelease = 'C';
    const sw3 = bootSw();
    openClients = [
      { id: 'tab-a', url: `${origin}/` },
      { id: 'tab-c', url: `${origin}/` },
    ];
    await sw3.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c' });
    expect(cache.has('/assets/index-B.js')).toBe(false);
    expect(cache.has('/assets/index-B.css')).toBe(false);
    expect(cache.has('/assets/index-A.js')).toBe(true);
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(true);
    expect(cache.has('/assets/index-C.js')).toBe(true);

    // 5. Close Tab A, restart SW once more, and navigate on C (same release): A's space must now be reclaimed
    openClients = [{ id: 'tab-c', url: `${origin}/` }];
    const sw4 = bootSw();
    await sw4.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c' });
    expect(cache.has('/assets/index-A.js')).toBe(false);
    expect(cache.has('/assets/index-A.css')).toBe(false);
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(false);
    expect(cache.has('/assets/advisorChunk-A.js')).toBe(false);
    expect(cache.has('/assets/index-C.js')).toBe(true);

    // 6. Fallback safety if persisted client state is unavailable/lost across a restart:
    // keep an untracked open tab's cached bundle deferred until that tab closes, then reclaim space
    cache.set(
      '/assets/shotAdvisor.worker-A.js',
      attachUrl(new Response(jsBodies['/assets/shotAdvisor.worker-A.js'], { status: 200, headers: { 'Content-Type': 'text/javascript' } }), `${origin}/assets/shotAdvisor.worker-A.js`),
    );
    cache.delete('/__sw_client_assets__');
    openClients = [
      { id: 'tab-untracked-a', url: `${origin}/` },
      { id: 'tab-c-next', url: `${origin}/` },
    ];
    const sw5 = bootSw();
    await sw5.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c-next' });
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(true);

    openClients = [{ id: 'tab-c-next', url: `${origin}/` }];
    await sw5.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c-next' });
    expect(cache.has('/assets/shotAdvisor.worker-A.js')).toBe(false);
  });

  it('prevents HTTP 200 maintenance pages without a startup module from overwriting playable EN and FR entries during reinstall', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let enMode: 'A' | 'B' | 'maintenance' = 'A';
    let frMode: 'A' | 'B' | 'maintenance' = 'A';
    let networkAvailable = true;
    const openClients: Array<{ id: string; url: string }> = [{ id: 'tab-1', url: `${origin}/` }];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const playableHtml = (lang: 'en' | 'fr', release: 'A' | 'B') =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang.toUpperCase()}-${release}</body></html>`;

    const maintenanceHtml = (lang: 'en' | 'fr') =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<title>Maintenance</title>` +
      `<link rel="stylesheet" href="/assets/maintenance.css">` +
      `<script src="/assets/legacy-banner.js"></script>` +
      `<!-- <script type="module" src="/assets/index-B.js"></script> -->` +
      `</head><body>Maintenance (${lang})</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      if (!networkAvailable) throw new Error('Offline');
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css' || url.pathname.endsWith('.css')) {
        return attachUrl(new Response(`/* ${url.pathname} */`, { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const body = enMode === 'maintenance' ? maintenanceHtml('en') : playableHtml('en', enMode);
        return attachUrl(new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        const body = frMode === 'maintenance' ? maintenanceHtml('fr') : playableHtml('fr', frMode);
        return attachUrl(new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname.endsWith('.js')) {
        return attachUrl(new Response(`console.log("${url.pathname}");`, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }), url.href);
      }
      return attachUrl(new Response(`asset:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const bootSw = () => {
      const listeners = new Map<string, (event: {
        request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
        waitUntil?: (promise: Promise<unknown>) => void;
        respondWith?: (promise: Promise<Response>) => void;
      }) => void>();

      vm.runInNewContext(swSource, {
        self: {
          location: { origin },
          addEventListener: listeners.set.bind(listeners),
          async skipWaiting() {},
          clients: {
            async claim() {},
            async matchAll() { return openClients; },
          },
        },
        caches: mockCaches,
        fetch: mockFetch,
        Request,
        Response,
        URL,
        Promise,
        Error,
        AbortSignal,
        console: { warn: vi.fn() },
      });

      const runLifecycle = async (type: 'install' | 'activate') => {
        const waits: Promise<unknown>[] = [];
        listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
        await Promise.all(waits);
      };

      const navigate = async (route: string) => {
        let pending: Promise<Response> | undefined;
        const waits: Promise<unknown>[] = [];
        listeners.get('fetch')?.({
          request: { url: `${origin}${route}`, method: 'GET', mode: 'navigate', destination: 'document', headers: { get: () => null } },
          waitUntil: (p) => { waits.push(p); },
          respondWith: (p) => { pending = p; },
        });
        const res = pending ? await pending : undefined;
        await Promise.all(waits);
        return res;
      };

      return { runLifecycle, navigate };
    };

    const assertBothPlayableOffline = async (swInstance: ReturnType<typeof bootSw>, expectedRelease: 'A' | 'B') => {
      networkAvailable = false;
      try {
        const enRes = await swInstance.navigate('/');
        const frRes = await swInstance.navigate('/fr/');
        expect(enRes?.status).toBe(200);
        expect(frRes?.status).toBe(200);
        expect(await enRes?.text()).toContain(`EN-${expectedRelease}`);
        expect(await frRes?.text()).toContain(`FR-${expectedRelease}`);
      } finally {
        networkAvailable = true;
      }
    };

    // Start from a cache where both EN and FR entries are playable offline on release A
    const activeSw = bootSw();
    await activeSw.runLifecycle('install');
    await activeSw.runLifecycle('activate');
    await assertBothPlayableOffline(activeSw, 'A');

    // Scenario 1: Both / and /fr/ return HTTP 200 maintenance HTML without startup modules during reinstall
    enMode = 'maintenance';
    frMode = 'maintenance';
    await expect(bootSw().runLifecycle('install')).rejects.toThrow();
    await assertBothPlayableOffline(activeSw, 'A');

    // Scenario 2a: Only /fr/ returns invalid maintenance HTML while / serves a valid new release B
    enMode = 'B';
    frMode = 'maintenance';
    await expect(bootSw().runLifecycle('install')).rejects.toThrow();
    await assertBothPlayableOffline(activeSw, 'A');

    // Scenario 2b: Only / returns invalid maintenance HTML while /fr/ serves a valid new release B
    enMode = 'maintenance';
    frMode = 'B';
    await expect(bootSw().runLifecycle('install')).rejects.toThrow();
    await assertBothPlayableOffline(activeSw, 'A');

    // Control case: Both / and /fr/ serve a valid new release B pair -> accepted and playable offline
    enMode = 'B';
    frMode = 'B';
    const upgradedSw = bootSw();
    await upgradedSw.runLifecycle('install');
    await upgradedSw.runLifecycle('activate');
    await assertBothPlayableOffline(upgradedSw, 'B');

    // Online navigation receiving maintenance HTML must never overwrite playable entries (nor write into an empty cache)
    enMode = 'maintenance';
    frMode = 'maintenance';
    expect((await upgradedSw.navigate('/'))?.status).toBe(200);
    await assertBothPlayableOffline(upgradedSw, 'B');
  });

  it('rejects JavaScript and CSS responses with invalid MIME types, replaces poisoned cached entries once fixed at the same URL, and withholds offline playability until valid', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let jsContentType = 'text/plain';
    let cssContentType = 'text/plain; charset=utf-8';
    let networkAvailable = true;

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const appHtml = (lang: 'en' | 'fr') =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-A.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-A.css">` +
      `</head><body>${lang.toUpperCase()}-A</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      if (!networkAvailable) throw new Error('Offline');
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css') {
        return attachUrl(new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(appHtml('en'), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(appHtml('fr'), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/assets/index-A.js') {
        const headers = jsContentType ? { 'Content-Type': jsContentType } : undefined;
        return attachUrl(new Response(`export const mime = ${JSON.stringify(jsContentType)};`, { status: 200, headers }), url.href);
      }
      if (url.pathname === '/assets/index-A.css') {
        const headers = cssContentType ? { 'Content-Type': cssContentType } : undefined;
        return attachUrl(new Response(`body { content: ${JSON.stringify(cssContentType)}; }`, { status: 200, headers }), url.href);
      }
      if (url.pathname === '/assets/legacy-mime.js') {
        return attachUrl(new Response('export const legacy = true;', { status: 200, headers: { 'Content-Type': 'application/javascript; charset=UTF-8' } }), url.href);
      }
      if (url.pathname === '/assets/ecmascript-mime.js') {
        return attachUrl(new Response('export const es = true;', { status: 200, headers: { 'Content-Type': 'text/ecmascript; charset=utf-8' } }), url.href);
      }
      return attachUrl(new Response(`asset:${url.pathname}`, { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const listeners = new Map<string, (event: {
      request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<Response>) => void;
    }) => void>();

    vm.runInNewContext(swSource, {
      self: {
        location: { origin },
        addEventListener: listeners.set.bind(listeners),
        async skipWaiting() {},
        clients: {
          async claim() {},
          async matchAll() { return []; },
        },
      },
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      AbortSignal,
      console: { warn: vi.fn() },
    });

    const runLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
      await Promise.all(waits);
    };

    const dispatch = async (url: string, mode: string, destination: string) => {
      let pending: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request: { url: `${origin}${url}`, method: 'GET', mode, destination, headers: { get: () => null } },
        waitUntil: (p) => { waits.push(p); },
        respondWith: (p) => { pending = p; },
      });
      const res = pending ? await pending : undefined;
      await Promise.all(waits);
      return res;
    };

    await runLifecycle('install');
    await runLifecycle('activate');
    const cache = cacheStorage.get('tankwars-v9')!;

    // 1. Invalid network MIME responses must not be written to CacheStorage
    for (const badJsMime of [
      'text/plain',
      'text/plain; charset=utf-8',
      'application/octet-stream',
      'text/css',
      'text/javascript; charset=utf-8, text/plain',
      '',
    ]) {
      jsContentType = badJsMime;
      await dispatch('/assets/index-A.js', 'cors', 'script');
      expect(cache.has('/assets/index-A.js'), `JS MIME ${badJsMime}`).toBe(false);
    }

    for (const badCssMime of [
      'text/plain',
      'text/plain; charset=utf-8',
      'application/javascript',
      'text/css; charset=utf-8, text/plain',
      '',
    ]) {
      cssContentType = badCssMime;
      await dispatch('/assets/index-A.css', 'no-cors', 'style');
      expect(cache.has('/assets/index-A.css'), `CSS MIME ${badCssMime}`).toBe(false);
    }

    // 2. Seed an invalid pre-existing cached copy (e.g. text/plain) at the SAME URL
    cache.set(
      '/assets/index-A.js',
      attachUrl(new Response('poisoned plain-text js', { status: 200, headers: { 'Content-Type': 'text/plain' } }), `${origin}/assets/index-A.js`),
    );
    cache.set(
      '/assets/index-A.css',
      attachUrl(new Response('body { color: green; }', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } }), `${origin}/assets/index-A.css`),
    );

    // Offline, a poisoned JS copy must NOT suffice to declare the game playable (nor be served from cache)
    networkAvailable = false;
    expect((await dispatch('/', 'navigate', 'document'))?.status).toBe(503);
    expect((await dispatch('/fr/', 'navigate', 'document'))?.status).toBe(503);
    await expect(dispatch('/assets/index-A.js', 'cors', 'script')).rejects.toThrow('Offline');

    // Likewise if JS is valid in cache, a poisoned CSS copy in cache must withhold playability and be replaceable
    cache.set(
      '/assets/index-A.js',
      attachUrl(new Response('export const ok = 1;', { status: 200, headers: { 'Content-Type': 'text/javascript' } }), `${origin}/assets/index-A.js`),
    );
    cache.set(
      '/assets/index-A.css',
      attachUrl(new Response('poisoned plain-text css', { status: 200, headers: { 'Content-Type': 'text/plain' } }), `${origin}/assets/index-A.css`),
    );
    expect((await dispatch('/', 'navigate', 'document'))?.status).toBe(503);
    await expect(dispatch('/assets/index-A.css', 'no-cors', 'style')).rejects.toThrow('Offline');

    // Re-seed both with poisoned text/plain copies, go online, and fix server headers at the SAME URLs
    cache.set(
      '/assets/index-A.js',
      attachUrl(new Response('poisoned plain-text js', { status: 200, headers: { 'Content-Type': 'text/plain' } }), `${origin}/assets/index-A.js`),
    );
    networkAvailable = true;
    jsContentType = 'text/javascript; charset=utf-8';
    cssContentType = 'text/css; charset=utf-8';

    const recoveredJs = await dispatch('/assets/index-A.js', 'cors', 'script');
    expect(recoveredJs?.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await recoveredJs?.text()).toContain('"text/javascript; charset=utf-8"');
    expect(cache.get('/assets/index-A.js')?.headers.get('content-type')).toBe('text/javascript; charset=utf-8');

    const recoveredCss = await dispatch('/assets/index-A.css', 'no-cors', 'style');
    expect(recoveredCss?.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(cache.get('/assets/index-A.css')?.headers.get('content-type')).toBe('text/css; charset=utf-8');

    // Also cache valid browser-accepted JS MIME variants with charset parameters
    expect((await dispatch('/assets/legacy-mime.js', 'cors', 'script'))?.status).toBe(200);
    expect((await dispatch('/assets/ecmascript-mime.js', 'cors', 'script'))?.status).toBe(200);

    // 3. Offline: valid cached JS and CSS resources work without network and the game is now playable
    mockFetch.mockClear();
    networkAvailable = false;
    expect(await (await dispatch('/assets/index-A.js', 'cors', 'script'))?.text()).toContain('"text/javascript; charset=utf-8"');
    expect(await (await dispatch('/assets/index-A.css', 'no-cors', 'style'))?.text()).toContain('"text/css; charset=utf-8"');
    expect(await (await dispatch('/assets/legacy-mime.js', 'cors', 'script'))?.text()).toBe('export const legacy = true;');
    expect(await (await dispatch('/assets/ecmascript-mime.js', 'cors', 'script'))?.text()).toBe('export const es = true;');
    expect(mockFetch).not.toHaveBeenCalled();

    const playableEn = await dispatch('/', 'navigate', 'document');
    const playableFr = await dispatch('/fr/', 'navigate', 'document');
    expect(playableEn?.status).toBe(200);
    expect(playableFr?.status).toBe(200);
    expect(await playableEn?.text()).toContain('EN-A');
    expect(await playableFr?.text()).toContain('FR-A');

    // 4. Startup asset precache (cacheStartupAsset) also replaces a pre-existing poisoned entry using cache: 'reload'
    cache.set(
      '/assets/index-A.js',
      attachUrl(new Response('poisoned startup js', { status: 200, headers: { 'Content-Type': 'text/plain' } }), `${origin}/assets/index-A.js`),
    );
    networkAvailable = true;
    jsContentType = 'application/javascript; charset=utf-8';
    const activateListeners = new Map<string, (event: { waitUntil?: (promise: Promise<unknown>) => void }) => void>();
    vm.runInNewContext(swSource, {
      self: {
        location: { origin },
        addEventListener: activateListeners.set.bind(activateListeners),
        async skipWaiting() {},
        clients: {
          async claim() {},
          async matchAll() { return [{ id: 'tab-active', url: `${origin}/` }]; },
        },
      },
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      AbortSignal,
      console: { warn: vi.fn() },
    });
    mockFetch.mockClear();
    const actWaits: Promise<unknown>[] = [];
    activateListeners.get('activate')?.({ waitUntil: (p) => { actWaits.push(p); } });
    await Promise.all(actWaits);
    expect(cache.get('/assets/index-A.js')?.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(mockFetch).toHaveBeenCalledWith(
      `${origin}/assets/index-A.js`,
      expect.objectContaining({ cache: 'reload' }),
    );

    // 5. Stale browser HTTP cache serving an earlier 200 text/plain response (when CacheStorage rejected it)
    // is bypassed with a single cache: 'reload' retry once the origin fixes Content-Type at the same URL
    cache.delete('/assets/stale-http.js');
    const httpCacheFirstFetch = vi.fn(async (_input: string | Request, init?: RequestInit) => {
      const mode = init?.cache;
      const mime = mode === 'reload' ? 'text/javascript; charset=utf-8' : 'text/plain';
      return attachUrl(
        new Response(`export const mode = "${mode ?? 'default'}";`, { status: 200, headers: { 'Content-Type': mime } }),
        `${origin}/assets/stale-http.js`,
      );
    });
    const retryListeners = new Map<string, (event: {
      request: { url: string; method: string; mode: string; destination: string; headers?: { get: () => null } };
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<Response>) => void;
    }) => void>();
    vm.runInNewContext(swSource, {
      self: { location: { origin }, addEventListener: retryListeners.set.bind(retryListeners) },
      caches: mockCaches,
      fetch: httpCacheFirstFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      console: { warn: vi.fn() },
    });
    let retryPending: Promise<Response> | undefined;
    const retryWaits: Promise<unknown>[] = [];
    retryListeners.get('fetch')?.({
      request: { url: `${origin}/assets/stale-http.js`, method: 'GET', mode: 'cors', destination: 'script', headers: { get: () => null } },
      waitUntil: (p) => { retryWaits.push(p); },
      respondWith: (p) => { retryPending = p; },
    });
    const retriedRes = await retryPending;
    await Promise.all(retryWaits);
    expect(httpCacheFirstFetch).toHaveBeenCalledTimes(2);
    expect(retriedRes?.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(cache.get('/assets/stale-http.js')?.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
  });

  it('retains resultingClientId tracking when clients.matchAll omits the reserved navigation client', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let activeRelease = 'A';
    let openClients: Array<{ id: string; url: string }> = [];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const htmlFor = (lang: 'en' | 'fr', release: string) =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang.toUpperCase()}-${release}</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css' || url.pathname.endsWith('.css')) {
        return attachUrl(new Response(`/* ${url.pathname} */`, { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(htmlFor('en', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(htmlFor('fr', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/contact/') {
        return attachUrl(new Response(htmlFor('en', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname.startsWith('/assets/')) {
        return attachUrl(new Response(`export const r = "${url.pathname}";`, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }), url.href);
      }
      return attachUrl(new Response('ok', { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const listeners = new Map<string, (event: {
      request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      clientId?: string;
      resultingClientId?: string;
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<Response>) => void;
    }) => void>();

    vm.runInNewContext(swSource, {
      self: {
        location: { origin },
        addEventListener: listeners.set.bind(listeners),
        async skipWaiting() {},
        clients: {
          async claim() {},
          async matchAll() { return openClients; },
        },
      },
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      AbortSignal,
      console: { warn: vi.fn() },
    });

    const runLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
      await Promise.all(waits);
    };

    const dispatch = async (req: { url: string; mode: string; destination: string; clientId?: string; resultingClientId?: string }) => {
      let pending: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request: { url: `${origin}${req.url}`, method: 'GET', mode: req.mode, destination: req.destination, headers: { get: () => null } },
        clientId: req.clientId,
        resultingClientId: req.resultingClientId,
        waitUntil: (p) => { waits.push(p); },
        respondWith: (p) => { pending = p; },
      });
      const res = pending ? await pending : undefined;
      await Promise.all(waits);
      return res;
    };

    await runLifecycle('install');
    await runLifecycle('activate');
    openClients = [{ id: 'tab-1', url: `${origin}/` }];
    await dispatch({ url: '/assets/index-A.js', mode: 'cors', destination: 'script', clientId: 'tab-1' });
    await dispatch({ url: '/assets/index-A.css', mode: 'cors', destination: 'style', clientId: 'tab-1' });

    // Release B navigation: per W3C spec, clients.matchAll() omits reserved tab-2 during the navigation fetch
    activeRelease = 'B';
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-2' });

    const cache = cacheStorage.get('tankwars-v9')!;
    const stateAfterB = JSON.parse(await cache.get('/__sw_client_assets__')!.clone().text()) as {
      entries: Record<string, string[]>;
    };
    expect(stateAfterB.entries['tab-2']).toEqual(['/assets/index-B.js', '/assets/index-B.css']);
    expect(cache.has('/assets/index-A.js')).toBe(true);
    expect(cache.has('/assets/index-B.js')).toBe(true);

    // Same guarantee for syncAppEntriesFromUnstoredHtml (/contact/) when tab-contact is not yet in openClients
    openClients = [{ id: 'tab-2', url: `${origin}/` }];
    await dispatch({ url: '/contact/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-contact' });
    const stateAfterContact = JSON.parse(await cache.get('/__sw_client_assets__')!.clone().text()) as {
      entries: Record<string, string[]>;
    };
    expect(stateAfterContact.entries['tab-contact']).toEqual(['/assets/index-B.js', '/assets/index-B.css']);
    expect(stateAfterContact.entries['tab-2']).toEqual(['/assets/index-B.js', '/assets/index-B.css']);
    expect(cache.has('/assets/index-A.js')).toBe(false);

    // Release C arrives while tab-2 is execution-ready on B and tab-3 is reserved (omitted from matchAll)
    activeRelease = 'C';
    openClients = [{ id: 'tab-2', url: `${origin}/` }];
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-3' });
    expect(cache.has('/assets/index-B.js')).toBe(true);
    expect(cache.has('/assets/index-C.js')).toBe(true);
    const stateAfterC = JSON.parse(await cache.get('/__sw_client_assets__')!.clone().text()) as {
      entries: Record<string, string[]>;
    };
    expect(stateAfterC.entries['tab-2']).toEqual(['/assets/index-B.js', '/assets/index-B.css']);
    expect(stateAfterC.entries['tab-3']).toEqual(['/assets/index-C.js', '/assets/index-C.css']);

    // Once tab-2 closes and only tab-3 remains open on C, a same-release navigation reclaims B cleanly
    openClients = [{ id: 'tab-3', url: `${origin}/` }];
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-4' });
    expect(cache.has('/assets/index-B.js')).toBe(false);
    expect(cache.has('/assets/index-B.css')).toBe(false);
    expect(cache.has('/assets/index-C.js')).toBe(true);
  });

  it('serializes activate startup/pruning with concurrent release navigations so newly written assets are not deleted', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    let activeRelease = 'A';
    const openClients: Array<{ id: string; url: string }> = [{ id: 'tab-guide', url: `${origin}/guide/` }];

    let releaseGuideFetch!: () => void;
    let holdGuideFetch = false;
    let onGuideFetchStarted: (() => void) | null = null;
    let releaseFrFetch!: () => void;
    let holdFrFetch = false;
    let onFrFetchStarted: (() => void) | null = null;
    let waitBeforeActivateCollect: Promise<void> | null = null;
    let onClaimCompleted: (() => void) | null = null;

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const htmlFor = (lang: 'en' | 'fr', release: string) =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang.toUpperCase()}-${release}</body></html>`;

    const guideHtml =
      `<!doctype html><html lang="en"><head><link rel="canonical" href="https://tankwars-game.com/guide/"></head><body>guide</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css' || url.pathname.endsWith('.css')) {
        return attachUrl(new Response(`/* ${url.pathname} */`, { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/guide/') {
        if (holdGuideFetch) {
          onGuideFetchStarted?.();
          await new Promise<void>((resolve) => { releaseGuideFetch = resolve; });
        }
        return attachUrl(new Response(guideHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(htmlFor('en', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        if (holdFrFetch) {
          onFrFetchStarted?.();
          await new Promise<void>((resolve) => { releaseFrFetch = resolve; });
        }
        return attachUrl(new Response(htmlFor('fr', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname.startsWith('/assets/')) {
        return attachUrl(new Response(`export const r = "${url.pathname}";`, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }), url.href);
      }
      return attachUrl(new Response('ok', { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const bootSw = () => {
      const listeners = new Map<string, (event: {
        request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
        resultingClientId?: string;
        waitUntil?: (promise: Promise<unknown>) => void;
        respondWith?: (promise: Promise<Response>) => void;
      }) => void>();

      vm.runInNewContext(swSource, {
        self: {
          location: { origin },
          addEventListener: listeners.set.bind(listeners),
          async skipWaiting() {},
          clients: {
            async claim() {
              onClaimCompleted?.();
            },
            async matchAll() {
              if (waitBeforeActivateCollect) {
                const gate = waitBeforeActivateCollect;
                waitBeforeActivateCollect = null;
                await gate;
              }
              return openClients;
            },
          },
        },
        caches: mockCaches,
        fetch: mockFetch,
        Request,
        Response,
        URL,
        Promise,
        Error,
        AbortSignal,
        console: { warn: vi.fn() },
      });

      const triggerLifecycle = (type: 'install' | 'activate') => {
        const waits: Promise<unknown>[] = [];
        listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
        return Promise.all(waits);
      };

      const dispatch = (req: { url: string; mode: string; destination: string; resultingClientId?: string }) => {
        let pending: Promise<Response> | undefined;
        const waits: Promise<unknown>[] = [];
        listeners.get('fetch')?.({
          request: { url: `${origin}${req.url}`, method: 'GET', mode: req.mode, destination: req.destination, headers: { get: () => null } },
          resultingClientId: req.resultingClientId,
          waitUntil: (p) => { waits.push(p); },
          respondWith: (p) => { pending = p; },
        });
        const done = (async () => {
          const res = pending ? await pending : undefined;
          await Promise.all(waits);
          return res;
        })();
        return { response: pending, done };
      };

      return { triggerLifecycle, dispatch };
    };

    // Seed initial playable cache on release A + cached /guide/
    const swA = bootSw();
    await swA.triggerLifecycle('install');
    await swA.triggerLifecycle('activate');
    await swA.dispatch({ url: '/assets/index-A.js', mode: 'cors', destination: 'script' }).done;
    await swA.dispatch({ url: '/assets/index-A.css', mode: 'no-cors', destination: 'style' }).done;

    // Install release B over playable A so activation will attempt a prune.
    activeRelease = 'B';
    const swB = bootSw();
    await swB.triggerLifecycle('install');

    // During activate: hold /guide/ doc refresh and pause collectActiveClientKeys until the concurrent
    // release C navigation has written /assets/index-C.js into CacheStorage and paused on sibling /fr/.
    activeRelease = 'C';
    holdGuideFetch = true;
    holdFrFetch = true;
    let navTask: ReturnType<typeof swB.dispatch> | null = null;
    const frFetchStarted = new Promise<void>((resolve) => { onFrFetchStarted = resolve; });
    const guideFetchStarted = new Promise<void>((resolve) => { onGuideFetchStarted = resolve; });
    waitBeforeActivateCollect = frFetchStarted;
    onClaimCompleted = () => {
      onClaimCompleted = null;
      navTask = swB.dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-c' });
    };

    const activatePromise = swB.triggerLifecycle('activate');
    await Promise.all([frFetchStarted, guideFetchStarted]);
    // Once respondWith delivers the HTML document, the browser transitions tab-c from reserved to an active window.
    await navTask!.response;
    openClients.push({ id: 'tab-c', url: `${origin}/` });

    // Release /guide/ while Release C navigation is mid-flight between asset write and HTML commit,
    // and verify activate cannot prune /assets/index-C.js before syncAppNavigation commits.
    holdGuideFetch = false;
    releaseGuideFetch();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    const cache = cacheStorage.get('tankwars-v9')!;
    expect(cache.has('/assets/index-C.js')).toBe(true);
    expect(cache.has('/assets/index-C.css')).toBe(true);

    // Release C sibling fetch and let both activate and navigation complete
    holdFrFetch = false;
    releaseFrFetch();
    await Promise.all([activatePromise, navTask!.done]);

    expect(cache.has('/assets/index-C.js')).toBe(true);
    expect(cache.has('/assets/index-C.css')).toBe(true);
    expect(cache.has('/assets/index-A.js')).toBe(false);
    expect(cache.has('/assets/index-B.js')).toBe(false);
    expect(await cache.get('/index.html')!.clone().text()).toContain('EN-C');
    expect(await cache.get('/fr/index.html')!.clone().text()).toContain('FR-C');
    const persisted = JSON.parse(await cache.get('/__sw_client_assets__')!.clone().text()) as {
      entries: Record<string, string[]>;
    };
    expect(persisted.entries['tab-c']).toEqual(['/assets/index-C.js', '/assets/index-C.css']);
  });

  it('defers the entire prune until the cached game module can be read', async () => {
    const game = '/assets/game.js';
    const profile = '/assets/profile.js';
    const obsolete = '/assets/obsolete.js';
    const js = { headers: { 'Content-Type': 'text/javascript' } };
    const entries = new Map([
      ['/index.html', new Response(`<script type="module" src="${game}"></script>`, { headers: { 'Content-Type': 'text/html' } })],
      [game, new Response('import "./profile.js";', js)],
      [profile, new Response('export default 1;', js)],
      [obsolete, new Response('', js)],
    ]);
    const cache = {
      keys: async () => [...entries.keys()],
      delete: vi.fn(async (key: string) => entries.delete(key)),
    };
    const readFailure = vi.fn().mockRejectedValue(new Error('Cached body unavailable'));
    let failRead = true;
    const context = vm.createContext({
      self: { location: { origin: 'https://tankwars.example' }, clients: { matchAll: async () => [] }, addEventListener: vi.fn() },
      caches: {
        open: async () => cache,
        async match(key: string) {
          const response = entries.get(key)?.clone();
          if (key === game && failRead && response) response.text = readFailure;
          return response;
        },
      },
      cache, URL, console: { warn: vi.fn() },
    });
    vm.runInContext(fs.readFileSync('public/sw.js', 'utf8'), context);

    await vm.runInContext('pruneObsoleteAssets(cache)', context);
    expect(readFailure).toHaveBeenCalledOnce();
    expect(cache.delete).not.toHaveBeenCalled();

    failRead = false;
    await vm.runInContext('pruneObsoleteAssets(cache)', context);
    expect(entries.has(game)).toBe(true);
    expect(entries.has(profile)).toBe(true);
    expect(cache.delete.mock.calls).toEqual([[obsolete]]);
    expect(entries.has(obsolete)).toBe(false);
  });

  it('memoizes parsed JS bundle dependencies across repeated prunes and invalidates them on asset deletion', async () => {
    const origin = 'https://tankwars.example';
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const cacheStorage = new Map<string, Map<string, Response>>();
    const assetMatchCalls: string[] = [];
    let activeRelease = 'A';
    let indexABody = 'import("./lazy-A.js");';
    let openClients: Array<{ id: string; url: string }> = [];

    const attachUrl = (response: Response, url: string): Response => {
      Object.defineProperty(response, 'url', { value: url });
      const origClone = response.clone.bind(response);
      response.clone = () => attachUrl(origClone(), url);
      return response;
    };

    const htmlFor = (lang: 'en' | 'fr', release: string) =>
      `<!doctype html><html lang="${lang}"><head>` +
      `<script type="module" crossorigin src="/assets/index-${release}.js"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-${release}.css">` +
      `</head><body>${lang.toUpperCase()}-${release}</body></html>`;

    const mockFetch = vi.fn(async (input: string | Request) => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      if (url.pathname === '/manifest.json') {
        return attachUrl(new Response('{"start_url":"./"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }), url.href);
      }
      if (url.pathname === '/docs.css' || url.pathname.endsWith('.css')) {
        return attachUrl(new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return attachUrl(new Response(htmlFor('en', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/fr/' || url.pathname === '/fr/index.html') {
        return attachUrl(new Response(htmlFor('fr', activeRelease), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }), url.href);
      }
      if (url.pathname === '/assets/index-A.js') {
        return attachUrl(new Response(indexABody, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }), url.href);
      }
      if (url.pathname.startsWith('/assets/')) {
        return attachUrl(new Response(`export const ok = "${url.pathname}";`, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }), url.href);
      }
      return attachUrl(new Response('ok', { status: 200, headers: { 'Content-Type': 'image/png' } }), url.href);
    });

    const resolveKey = (input: string | Request): string => {
      const rawUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(rawUrl, origin);
      return `${url.pathname}${url.search}`;
    };

    const mockCaches = {
      async open(cacheName: string) {
        let store = cacheStorage.get(cacheName);
        if (!store) {
          store = new Map();
          cacheStorage.set(cacheName, store);
        }
        return {
          async addAll(requests: Array<string | Request>) {
            for (const request of requests) store!.set(resolveKey(request), await mockFetch(request));
          },
          async put(request: string | Request, response: Response) {
            store!.set(resolveKey(request), response);
          },
          async keys() {
            return Array.from(store!.keys(), (key) => new Request(`${origin}${key}`));
          },
          async delete(request: string | Request) {
            return store!.delete(resolveKey(request));
          },
        };
      },
      async keys() { return Array.from(cacheStorage.keys()); },
      async delete(cacheName: string) { return cacheStorage.delete(cacheName); },
      async match(request: string | Request, options?: { cacheName?: string }) {
        const key = resolveKey(request);
        if (key.startsWith('/assets/')) assetMatchCalls.push(key);
        if (options?.cacheName) return cacheStorage.get(options.cacheName)?.get(key)?.clone();
        for (const store of cacheStorage.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const listeners = new Map<string, (event: {
      request?: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      clientId?: string;
      resultingClientId?: string;
      waitUntil?: (promise: Promise<unknown>) => void;
      respondWith?: (promise: Promise<Response>) => void;
    }) => void>();

    vm.runInNewContext(swSource, {
      self: {
        location: { origin },
        addEventListener: listeners.set.bind(listeners),
        async skipWaiting() {},
        clients: {
          async claim() {},
          async matchAll() { return openClients; },
        },
      },
      caches: mockCaches,
      fetch: mockFetch,
      Request,
      Response,
      URL,
      Promise,
      Error,
      AbortSignal,
      console: { warn: vi.fn() },
    });

    const runLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = [];
      listeners.get(type)?.({ waitUntil: (p) => { waits.push(p); } });
      await Promise.all(waits);
    };

    const dispatch = async (req: { url: string; mode: string; destination: string; clientId?: string; resultingClientId?: string }) => {
      let pending: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request: { url: `${origin}${req.url}`, method: 'GET', mode: req.mode, destination: req.destination, headers: { get: () => null } },
        clientId: req.clientId,
        resultingClientId: req.resultingClientId,
        waitUntil: (p) => { waits.push(p); },
        respondWith: (p) => { pending = p; },
      });
      const res = pending ? await pending : undefined;
      await Promise.all(waits);
      return res;
    };

    await runLifecycle('install');
    await runLifecycle('activate');
    openClients = [{ id: 'tab-1', url: `${origin}/` }];
    await dispatch({ url: '/assets/index-A.js', mode: 'cors', destination: 'script', clientId: 'tab-1' });

    // Cache a lazy chunk without clientId so candidateAssetPaths contains a non-root asset (forces dependency walk)
    await dispatch({ url: '/assets/lazy-A.js', mode: 'cors', destination: 'script' });

    // First navigation parses /assets/index-A.js and /assets/lazy-A.js once and preserves lazy-A.js
    assetMatchCalls.length = 0;
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-1' });
    expect(assetMatchCalls).toEqual(['/assets/index-A.js', '/assets/lazy-A.js']);
    const cache = cacheStorage.get('tankwars-v9')!;
    expect(cache.has('/assets/lazy-A.js')).toBe(true);

    // Second same-release navigation reuses memoized dependencies with ZERO CacheStorage reads of /assets/*
    assetMatchCalls.length = 0;
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-1' });
    expect(assetMatchCalls).toEqual([]);
    expect(cache.has('/assets/lazy-A.js')).toBe(true);

    // Transition to release B deletes /assets/index-A.js and invalidates its memoized dependencies
    activeRelease = 'B';
    openClients = [{ id: 'tab-2', url: `${origin}/` }];
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-2' });
    expect(cache.has('/assets/index-A.js')).toBe(false);
    expect(cache.has('/assets/lazy-A.js')).toBe(false);

    // Re-introducing /assets/index-A.js with updated dependencies must re-read it during the release A prune
    // (instead of reusing the deleted memoized refs pointing to ./lazy-A.js) and then preserve ./lazy-A2.js.
    activeRelease = 'A';
    indexABody = 'import("./lazy-A2.js");';
    openClients = [{ id: 'tab-3', url: `${origin}/` }];
    assetMatchCalls.length = 0;
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-3' });
    expect(assetMatchCalls).toContain('/assets/index-A.js');

    await dispatch({ url: '/assets/lazy-A2.js', mode: 'cors', destination: 'script' });
    assetMatchCalls.length = 0;
    await dispatch({ url: '/', mode: 'navigate', destination: 'document', resultingClientId: 'tab-3' });
    expect(assetMatchCalls).toEqual(['/assets/lazy-A2.js']);
    expect(cache.has('/assets/lazy-A2.js')).toBe(true);
  });

  it('serves cached /faq/#<id>, /fr/faq/#<id>, and /docs.css offline from tankwars-v9', async () => {
    const origin = 'https://tankwars.example';
    const faqEnHtml = documentationHtml('/faq/', '<article id="reserved-names">EN FAQ</article>');
    const faqFrHtml = documentationHtml('/fr/faq/', '<article id="reserved-names">FR FAQ</article>');
    const docsCssBody = '.doc-faq-item:target { border-color: var(--vga-yellow); }';
    const stored = new Map<string, Response>();
    let offline = false;

    const match = vi.fn(async (key: string | Request, options?: { cacheName?: string }) => {
      expect(options).toEqual({ cacheName: 'tankwars-v9' });
      const raw = typeof key === 'string' ? key : key.url;
      const pathname = new URL(raw, origin).pathname;
      return stored.get(pathname)?.clone();
    });
    const open = vi.fn(async (cacheName: string) => {
      expect(cacheName).toBe('tankwars-v9');
      return {
        put: vi.fn(async (key: string | Request, value: Response) => {
          const raw = typeof key === 'string' ? key : key.url;
          const pathname = new URL(raw, origin).pathname;
          stored.set(pathname, value);
        }),
      };
    });
    const fetchMock = vi.fn(async (request: { url: string }) => {
      if (offline) throw new TypeError('Offline');
      const { pathname } = new URL(request.url, origin);
      if (pathname === '/faq/') {
        return new Response(faqEnHtml, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (pathname === '/fr/faq/') {
        return new Response(faqFrHtml, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (pathname === '/docs.css') {
        return new Response(docsCssBody, { headers: { 'Content-Type': 'text/css; charset=utf-8' } });
      }
      return new Response('Not found', { status: 404 });
    });

    const listeners = new Map<string, (event: {
      request: { url: string; method: string; mode: string; destination: string; headers?: { get: (name: string) => string | null } };
      waitUntil: (promise: Promise<unknown>) => void;
      respondWith: (promise: Promise<Response>) => void;
    }) => void>();

    vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
      self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
      fetch: fetchMock,
      caches: { match, open, keys: async () => ['tankwars-v9'] },
      console: { warn: vi.fn() },
      URL,
      Response,
    });

    const dispatch = async (route: string, mode: string, destination: string) => {
      let pending: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      listeners.get('fetch')?.({
        request: { url: `${origin}${route}`, method: 'GET', mode, destination, headers: { get: () => null } },
        waitUntil: (p) => { waits.push(p); },
        respondWith: (p) => { pending = p; },
      });
      const res = pending ? await pending : undefined;
      await Promise.all(waits);
      return res;
    };

    expect((await dispatch('/faq/', 'navigate', 'document'))?.status).toBe(200);
    expect((await dispatch('/fr/faq/', 'navigate', 'document'))?.status).toBe(200);
    expect((await dispatch('/docs.css', 'no-cors', 'style'))?.status).toBe(200);
    expect([...stored.keys()].sort()).toEqual(['/docs.css', '/faq/', '/fr/faq/']);

    offline = true;

    for (const [route, expectedBody, expectedCacheKey] of [
      ['/faq/#reserved-names', faqEnHtml, '/faq/'],
      ['/faq/#offline', faqEnHtml, '/faq/'],
      ['/fr/faq/#reserved-names', faqFrHtml, '/fr/faq/'],
      ['/fr/faq/#offline', faqFrHtml, '/fr/faq/'],
    ] as const) {
      match.mockClear();
      const res = await dispatch(route, 'navigate', 'document');
      expect(res?.status, route).toBe(200);
      expect(await res?.text(), route).toBe(expectedBody);
      expect(match).toHaveBeenCalledWith(expectedCacheKey, { cacheName: 'tankwars-v9' });
    }

    const offlineCss = await dispatch('/docs.css', 'no-cors', 'style');
    expect(offlineCss?.status).toBe(200);
    expect(await offlineCss?.text()).toBe(docsCssBody);
  });
});
