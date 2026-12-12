import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const stateKey = '/__sw_client_assets__';
const pendingKey = '/__sw_pending_documents__';
const appKeys = ['/index.html', '/fr/index.html'];
const origin = 'https://tankwars.example';
const game = (version: string) => `/assets/game-${version}.js`;
const profile = (version: string) => `/assets/profile-${version}.js`;
const jsModule = (path: string, source?: string) => new Response(
  source ?? (path.startsWith('/assets/game-') ? `export const profile = () => import("${path.replace('/assets/game-', './profile-')}");` : 'export default 1;'),
  { headers: { 'Content-Type': 'text/javascript' } },
);
function html(lang: string, version: string, preload = '') {
  const link = preload ? `<link rel="modulepreload" href="${preload}">` : '';
  return new Response(`<html lang="${lang}">${link}<script type="module" src="${game(version)}"></script></html>`, {
    headers: { 'Content-Type': 'text/html' },
  });
}

// One fallback entry per document: a marker can be added without reading the others.
async function pendingMarkers(entries: Map<string, Response>) {
  const markers: Record<string, unknown> = {};
  for (const [key, response] of entries) {
    if (key.startsWith(`${pendingKey}/`)) markers[decodeURIComponent(key.slice(pendingKey.length + 1))] = await response.clone().text();
  }
  return markers;
}

function cachedGame() {
  const entries = new Map<string, Response>([
    [appKeys[0], html('en', 'B')],
    [appKeys[1], html('fr', 'B')],
  ]);
  for (const version of ['A', 'B', 'C', 'D']) {
    entries.set(game(version), jsModule(game(version)));
    entries.set(profile(version), jsModule(profile(version)));
  }
  const faults = { lookup: '', body: '', write: '', blockClaimCheckpoint: false, blockBlob: false };
  const site = { release: 'C', online: true, preload: '', modules: new Map<string, string>() };
  const cache = {
    addAll: async () => {},
    keys: async () => [...entries.keys()],
    put: vi.fn(async (key: string, response: Response) => {
      if (key === faults.write || (faults.blockClaimCheckpoint && key === '/__sw_claim_checkpoint__')) {
        throw new Error('Cache write failed');
      }
      entries.set(key, response.clone());
    }),
    delete: vi.fn(async (key: string) => {
      if (key === faults.write) throw new Error('Cache deletion failed');
      return entries.delete(key);
    }),
  };
  const caches = {
    keys: async () => ['tankwars-v9'],
    open: async () => cache,
    match: async (key: string) => {
      if (key === faults.lookup) throw new Error('Cache lookup failed');
      if (key === faults.body) {
        const body = new ReadableStream({ start(controller) { controller.error(new Error('Cache body unreadable')); } });
        return new Response(body, { headers: entries.get(key)!.headers });
      }
      return entries.get(key)?.clone();
    },
  };
  const clients = new Set(['old', 'new']);
  // Clients absent from this map show the English game page.
  const clientUrls = new Map<string, string>();
  // A document owns its object URLs until it is discarded, including time spent in bfcache.
  const liveDocuments = new Set<string>();
  function startWorker() {
    const listeners = new Map<string, (event: unknown) => void>();
    const context = vm.createContext({
      self: {
        location: { origin }, skipWaiting: async () => {},
        clients: { claim: async () => {}, matchAll: async () => Array.from(clients, id => ({ id, url: origin + (clientUrls.get(id) ?? '/') })) },
        addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
      },
      caches, URL, Response, Request, console: { warn: vi.fn() },
      fetch: async (request: Request | string) => {
        if (typeof request === 'string' && request.startsWith('blob:')) {
          if (faults.blockBlob || !liveDocuments.has(request)) throw new TypeError('Blob unavailable');
          return new Response('');
        }
        if (!site.online) throw new Error('Offline');
        const pathname = new URL(typeof request === 'string' ? request : request.url).pathname;
        if (pathname === '/docs.css') return new Response('', { headers: { 'Content-Type': 'text/css' } });
        if (pathname.startsWith('/assets/')) return jsModule(pathname, site.modules.get(pathname));
        return html(pathname === '/fr/' ? 'fr' : 'en', site.release, site.preload);
      },
    });
    vm.runInContext(readFileSync('public/sw.js', 'utf8'), context);
    async function dispatch(requestPath: string, mode: string, ids: { clientId?: string; resultingClientId?: string }) {
      const background: Promise<unknown>[] = [];
      const respondWith = vi.fn<(response: Promise<Response>) => void>();
      listeners.get('fetch')!({
        request: { url: origin + requestPath, mode, method: 'GET' },
        ...ids, respondWith, waitUntil: (task: Promise<unknown>) => background.push(task),
      });
      const response = await respondWith.mock.calls[0][0];
      await Promise.all(background);
      return response;
    }
    async function post(id: string, data: unknown) {
      const tasks: Promise<unknown>[] = [];
      listeners.get('message')?.({
        source: { id, type: 'window', url: origin + (clientUrls.get(id) ?? '/') },
        data,
        waitUntil: (task: Promise<unknown>) => tasks.push(task),
      });
      await Promise.all(tasks);
    }
    return {
      async registerDocument(id: string) {
        const url = `blob:${origin}/${id}`;
        liveDocuments.add(url);
        await post(id, { type: 'game-document', url });
        return url;
      },
      // main.tsx sans URL blob : createObjectURL absent ou en échec.
      registerUnmarkedDocument: (id: string) => post(id, { type: 'game-document', url: null }),
      // pagehide non persistant d’un document sans URL blob : il ne sera jamais restauré.
      closeUnmarkedDocument: (id: string) => post(id, { type: 'game-document-closed' }),
      async navigate(resultingClientId?: string) {
        const response = await dispatch('/', 'navigate', { resultingClientId });
        expect(await response.text()).toContain(game(site.release));
      },
      page: (requestPath: string) => dispatch(requestPath, 'navigate', {}),
      asset: (path: string, clientId: string) => dispatch(path, 'cors', { clientId }),
      async lifecycle(name: 'install' | 'activate') {
        const tasks: Promise<unknown>[] = [];
        listeners.get(name)!({ waitUntil: (task: Promise<unknown>) => tasks.push(task) });
        await Promise.all(tasks);
      },
    };
  }
  return { entries, faults, cache, clients, clientUrls, liveDocuments, site, startWorker };
}

describe('service worker cache recovery', () => {
  it.each([
    { freeze: true, restart: true },
    { freeze: false, restart: true },
    { freeze: true, restart: false },
  ])('serves the first offline import after one failed marker write (frozen: $freeze, restarted: $restart)', async ({ freeze, restart }) => {
    const { clients, liveDocuments, cache, entries, site, startWorker } = cachedGame();
    clients.delete('old');
    site.release = 'B';
    const first = startWorker();
    await first.navigate('new');
    await first.asset(game('B'), 'new');
    // The profile is warm in Cache Storage, but this document has never imported it.
    expect(entries.has(profile('B'))).toBe(true);
    expect(await entries.get(stateKey)!.clone().json()).toMatchObject({
      entries: { new: [game('B')] }, used: { new: [game('B')] },
    });
    cache.put.mockClear().mockRejectedValueOnce(new Error('Transient write failure'));
    const marker = await first.registerDocument('new');
    const markerWrites = cache.put.mock.calls.map(([key]) => key);
    const saved: unknown = await entries.get(stateKey)!.clone().json();
    if (freeze) clients.delete('new');

    const next = restart ? startWorker() : first;
    site.release = 'D';
    clients.add('latest');
    await next.navigate('latest');
    await next.registerDocument('latest');
    clients.add('new');
    site.online = false;
    expect((await next.asset(profile('B'), 'new')).status).toBe(200);
    expect(entries.has(game('B'))).toBe(true);
    expect(markerWrites).toEqual([stateKey, stateKey]);
    expect(saved).toMatchObject({ documents: { new: marker } });

    site.online = true;
    clients.delete('new');
    liveDocuments.delete(marker);
    await next.navigate('latest');
    expect(entries.has(profile('B'))).toBe(false);
    expect(entries.has(game('B'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
  });

  it.each([
    { restart: true, fallbackFails: false },
    { restart: false, fallbackFails: false },
    // Without any storage the marker only lives in memory: it is saved once reads recover.
    { restart: false, fallbackFails: true },
  ])('serves the first offline import of a frozen tab after registry read failures (restarted: $restart, fallback fails: $fallbackFails)', async ({ restart, fallbackFails }) => {
    const { clients, liveDocuments, cache, entries, faults, site, startWorker } = cachedGame();
    clients.delete('old');
    site.release = 'B';
    const first = startWorker(); // Cold memory: the registry has to be read first.
    faults.lookup = stateKey;
    if (fallbackFails) faults.write = `${pendingKey}/new`;
    await first.navigate('new');
    await first.asset(game('B'), 'new');
    cache.put.mockClear();
    const marker = await first.registerDocument('new');
    // Two attempts read the registry, then only this document's marker is written, once.
    expect(cache.put.mock.calls.map(([key]) => key)).toEqual([`${pendingKey}/new`]);
    expect(await pendingMarkers(entries)).toEqual(fallbackFails ? {} : { new: marker });
    expect(entries.has(stateKey)).toBe(false);
    clients.delete('new'); // Back/forward cache: the tab leaves matchAll but keeps its object URL.
    faults.lookup = '';
    faults.write = '';

    const restarted = restart ? startWorker() : first;
    site.release = 'D';
    clients.add('latest');
    await restarted.navigate('latest');
    await restarted.registerDocument('latest');
    expect(entries.has(profile('B'))).toBe(true);
    clients.add('new');
    site.online = false;
    const restored = await restarted.asset(profile('B'), 'new');
    expect(restored.status).toBe(200);
    expect(await restored.text()).toBe('export default 1;');

    site.online = true;
    clients.delete('new');
    liveDocuments.delete(marker);
    await restarted.navigate('latest');
    expect(entries.has(game('B'))).toBe(false);
    expect(entries.has(profile('B'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
    expect(await pendingMarkers(entries)).toEqual({});
  });

  it('keeps markers of other documents when the registry read fails before their recovery', async () => {
    const { clients, liveDocuments, entries, faults, site, startWorker } = cachedGame();
    site.release = 'B';
    const first = startWorker();
    await first.navigate('old');
    faults.write = stateKey;
    const old = await first.registerDocument('old'); // Saved only in the fallback.
    expect(await pendingMarkers(entries)).toEqual({ old });
    faults.write = '';

    const second = startWorker(); // The fallback is not recovered: the registry read fails first.
    faults.lookup = stateKey;
    site.release = 'C';
    await second.navigate('new');
    const current = await second.registerDocument('new');
    expect(await pendingMarkers(entries)).toEqual({ old, new: current });
    clients.clear();
    faults.lookup = '';

    const restarted = startWorker();
    site.release = 'D';
    clients.add('latest');
    await restarted.navigate('latest');
    await restarted.registerDocument('latest');
    site.online = false;
    for (const [id, version] of [['old', 'B'], ['new', 'C']]) {
      clients.add(id);
      expect((await restarted.asset(profile(version), id)).status).toBe(200);
    }
    expect(await entries.get(stateKey)!.clone().json()).toMatchObject({ documents: { old, new: current } });
    expect(await pendingMarkers(entries)).toEqual({});

    site.online = true;
    clients.clear();
    clients.add('latest');
    liveDocuments.delete(old);
    liveDocuments.delete(current);
    await restarted.navigate('latest');
    for (const version of ['B', 'C']) expect(entries.has(profile(version))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
  });

  it('resumes tracking on a cache hit when both the registry and the fallback were unavailable', async () => {
    const { clients, cache, entries, site, startWorker } = cachedGame();
    clients.delete('old');
    const worker = startWorker();
    await worker.navigate('new');
    await worker.asset(game('C'), 'new');
    cache.put.mockClear();
    for (let i = 0; i < 3; i++) cache.put.mockRejectedValueOnce(new Error('Storage unavailable'));
    const marker = await worker.registerDocument('new');
    expect(cache.put.mock.calls.map(([key]) => key)).toEqual([stateKey, stateKey, `${pendingKey}/new`]);
    expect(await pendingMarkers(entries)).toEqual({});
    site.online = false;
    expect((await worker.asset(game('C'), 'new')).status).toBe(200);
    expect(await entries.get(stateKey)!.clone().json()).toMatchObject({ documents: { new: marker } });
  });

  it('replays a pending marker safely after a failed read and an interrupted cleanup', async () => {
    const { clients, liveDocuments, entries, faults, site, startWorker } = cachedGame();
    clients.delete('old');
    const old = `blob:${origin}/first`;
    entries.set(stateKey, Response.json({ version: 2, entries: { old: [game('B')] }, used: {} }));
    entries.set(pendingKey, Response.json({ old }));
    faults.lookup = pendingKey;
    const worker = startWorker();
    await worker.navigate('new');
    expect(entries.has(game('B'))).toBe(true);
    expect(await entries.get(stateKey)!.clone().json()).not.toHaveProperty('documents');

    faults.lookup = '';
    faults.write = pendingKey; // Only deletion fails. The registry and both HTML pages can advance.
    liveDocuments.add(old);
    await worker.navigate('new');
    expect(await entries.get(stateKey)!.clone().json()).toMatchObject({ documents: { old } });
    for (const key of appKeys) expect(await entries.get(key)!.clone().text()).toContain(game('C'));
    clients.add('old');
    const fresh = await worker.registerDocument('old');
    liveDocuments.delete(old);
    clients.delete('old');
    expect(entries.has(pendingKey)).toBe(true);

    faults.write = '';
    const restarted = startWorker();
    await restarted.registerDocument('new');
    await restarted.navigate('new');
    expect(entries.has(pendingKey)).toBe(false);
    expect(await entries.get(stateKey)!.clone().json()).toMatchObject({ documents: { old: fresh } });
    site.online = false;
    expect((await restarted.asset(profile('B'), 'old')).status).toBe(200);
  });

  it('recovers concurrent markers after repeated write failures and releases only abandoned assets', async () => {
    const { clients, liveDocuments, cache, entries, faults, site, startWorker } = cachedGame();
    site.release = 'B';
    const first = startWorker();
    await first.navigate('old');
    site.release = 'C';
    await first.navigate('new');
    const shared = '/assets/shared.js';
    await first.asset(shared, 'old');
    await first.asset(shared, 'new');

    faults.write = stateKey;
    cache.put.mockClear();
    const [old, current] = await Promise.all([first.registerDocument('old'), first.registerDocument('new')]);
    expect(cache.put.mock.calls.filter(([key]) => key === stateKey)).toHaveLength(4);
    expect(await pendingMarkers(entries)).toEqual({ old, new: current });
    clients.clear();
    clients.add('latest');
    site.release = 'D';
    await startWorker().navigate('latest'); // The registry is still unavailable.
    expect(await pendingMarkers(entries)).toEqual({ old, new: current });

    faults.write = '';
    const next = startWorker();
    await next.navigate('latest');
    await next.registerDocument('latest');
    expect(await pendingMarkers(entries)).toEqual({});
    expect(await entries.get(stateKey)!.clone().json()).toMatchObject({
      documents: { old, new: current }, used: { old: [shared], new: [shared] },
    });
    liveDocuments.delete(old);
    await next.navigate('latest');
    expect(entries.has(game('B'))).toBe(false);
    expect(entries.has(profile('B'))).toBe(false);
    clients.add('new');
    site.online = false;
    expect((await next.asset(profile('C'), 'new')).status).toBe(200);
    expect((await next.asset(shared, 'new')).status).toBe(200);

    site.online = true;
    clients.delete('new');
    liveDocuments.delete(current);
    await next.navigate('latest');
    expect(entries.has(shared)).toBe(false);
    expect(entries.has(profile('C'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
  });

  it('keeps a frozen document across a restart and reclaims its generation after the document is discarded', async () => {
    const { clients, liveDocuments, entries, site, startWorker } = cachedGame();
    clients.delete('old');
    const first = startWorker();
    await first.navigate('new');
    const marker = await first.registerDocument('new');
    clients.delete('new'); // The guide is visible; the game is absent from clients.matchAll().
    site.release = 'D';
    clients.add('latest');
    const next = startWorker();
    await next.registerDocument('latest');
    await next.navigate('latest');
    clients.add('new'); // Back restores the original document.
    site.online = false;
    expect((await next.asset(profile('C'), 'new')).ok).toBe(true);

    site.online = true;
    clients.delete('new');
    liveDocuments.delete(marker);
    await next.navigate('latest');
    expect(entries.has(profile('C'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
  });

  it('defers deletion after a served entry module cannot be cached, until its tab closes', async () => {
    const { clients, entries, cache, faults, site, startWorker } = cachedGame();
    clients.delete('old');
    entries.delete(game('C'));
    faults.write = game('C');
    const first = startWorker();
    await first.navigate('new');
    expect((await first.asset(game('C'), 'new')).ok).toBe(true);
    expect(cache.put.mock.calls.map(([key]) => key)).toContain(game('C'));
    expect(entries.has(game('C'))).toBe(false);
    expect(entries.has(profile('C'))).toBe(true);

    faults.write = '';
    site.release = 'D';
    clients.add('latest');
    const next = startWorker();
    await next.navigate('latest');
    expect(cache.delete).not.toHaveBeenCalled();
    site.online = false;
    expect((await next.asset(profile('C'), 'new')).ok).toBe(true);
    clients.delete('new');
    site.online = true;
    await next.navigate('latest');
    expect(entries.has(profile('C'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
  });

  it('defers cleanup when even a visible document URL cannot be read', async () => {
    const { clients, entries, faults, cache, site, startWorker } = cachedGame();
    clients.delete('old');
    const worker = startWorker();
    await worker.navigate('new');
    await worker.registerDocument('new');
    clients.delete('new');
    clients.add('latest');
    site.release = 'D';
    await worker.registerDocument('latest');
    faults.blockBlob = true;
    cache.delete.mockClear();
    await worker.navigate('latest');
    expect(cache.delete).not.toHaveBeenCalled();
    faults.blockBlob = false;
    site.online = false;
    expect((await worker.asset(profile('C'), 'new')).ok).toBe(true);
    expect(entries.has(game('C'))).toBe(true);
  });

  it('preserves an older claimed document without a marker until its controller is replaced', async () => {
    const { clients, entries, site, startWorker } = cachedGame();
    clients.delete('new');
    entries.set(stateKey, Response.json({ version: 2, entries: { old: [game('A')] }, used: {} }));
    await startWorker().lifecycle('activate');
    clients.delete('old');
    clients.add('latest');
    const restarted = startWorker();
    await restarted.navigate('latest');
    site.online = false;
    expect((await restarted.asset(profile('A'), 'old')).ok).toBe(true);
    site.online = true;
    const replacement = startWorker();
    await replacement.lifecycle('activate');
    await replacement.navigate('latest');
    expect(entries.has(profile('A'))).toBe(false);
  });

  it.each([
    { disposition: 'closed', releaseAtClaim: 'A' },
    { disposition: 'in back/forward cache', releaseAtClaim: 'A' },
    { disposition: 'in back/forward cache', releaseAtClaim: 'A2' },
  ])('reclaims later releases with the same v9 worker when the v8 tab is $disposition (served $releaseAtClaim at migration)', async ({ disposition, releaseAtClaim }) => {
    const { clients, entries, liveDocuments, site, startWorker } = cachedGame();
    // v8 never sent a document marker or recorded the entry served to this tab.
    clients.delete('new');
    entries.clear();
    site.release = releaseAtClaim;
    let worker = startWorker();
    await worker.lifecycle('install');
    await worker.lifecycle('activate');
    // A sibling warms the lazy module after migration. The old tab has yet to import it.
    await worker.asset(profile('A'), 'sibling');
    const extra = '/assets/extra-A.js';
    await worker.asset(extra, 'old');
    const overlapsFirstRelease = releaseAtClaim === 'A2';
    if (!overlapsFirstRelease) clients.delete('old'); // matchAll cannot distinguish closed from frozen.

    for (const release of ['B', 'C', 'D']) {
      // A suspended worker can restart without installing a new script.
      if (release === 'C' && disposition === 'in back/forward cache') worker = startWorker();
      site.release = release;
      clients.add(release);
      await worker.navigate(release);
      const marker = await worker.registerDocument(release);
      await worker.asset(game(release), release);
      await worker.asset(profile(release), release);
      expect(entries.has(game(release))).toBe(true);
      expect(entries.has(profile(release))).toBe(true);
      if (overlapsFirstRelease && release === 'B') clients.delete('old');
      if (release !== 'D') {
        clients.delete(release);
        liveDocuments.delete(marker);
      }
    }
    for (const obsolete of ['B', 'C']) {
      // B overlaps the markerless page only in the A2 case. C always arrives after it leaves.
      const possiblyShared = overlapsFirstRelease && obsolete === 'B';
      expect(entries.has(game(obsolete))).toBe(possiblyShared);
      expect(entries.has(profile(obsolete))).toBe(possiblyShared);
    }
    site.online = false;
    expect((await worker.asset(profile('D'), 'D')).ok).toBe(true);
    if (disposition === 'in back/forward cache') {
      clients.add('old');
      expect((await worker.asset(profile('A'), 'old')).ok).toBe(true);
      expect((await worker.asset(extra, 'old')).ok).toBe(true);
    }
  });

  it.each([false, true])('keeps a shared module used by a tracked later release while v8 is visible (preloaded: %s)', async (preloaded) => {
    const { clients, entries, liveDocuments, site, startWorker } = cachedGame();
    clients.delete('new');
    entries.clear();
    site.release = 'A2'; // The v8 page is still executing A.
    const worker = startWorker();
    await worker.lifecycle('install');
    await worker.lifecycle('activate');
    // A and B import the same immutable URL even though their startup modules differ.
    const shared = profile('A');
    site.modules.set(game('B'), `export const shared = () => import("${shared}");`);
    if (preloaded) site.preload = shared;
    site.release = 'B';
    clients.add('B');
    await worker.navigate('B');
    const marker = await worker.registerDocument('B');
    expect(entries.has(shared)).toBe(preloaded);
    await worker.asset(shared, 'B');
    expect(entries.has(shared)).toBe(true);
    clients.delete('old'); // A goes into the back/forward cache.
    await worker.asset(profile('B'), 'B');
    clients.delete('B');
    liveDocuments.delete(marker);
    site.release = 'D';
    site.preload = '';
    clients.add('D');
    const restarted = startWorker();
    await restarted.navigate('D');
    await restarted.registerDocument('D');
    expect(entries.has(profile('B'))).toBe(false);
    clients.add('old');
    site.online = false;
    expect((await restarted.asset(shared, 'old')).status).toBe(200);
  });

  it.each([false, true])('recovers a markerless tab after refused tracking writes (checkpoint write also refused: %s)', async (blockCheckpoint) => {
    const { clients, entries, site, faults, cache, liveDocuments, startWorker } = cachedGame();
    clients.delete('new');
    entries.clear();
    site.release = 'A2';
    const installing = startWorker();
    await installing.lifecycle('install');
    faults.write = stateKey;
    faults.blockClaimCheckpoint = blockCheckpoint;
    await installing.lifecycle('activate');
    const advisor = '/assets/shotAdvisor.worker-A.js';
    await installing.asset(advisor, 'old');
    expect(cache.put.mock.calls.some(([key]) => key === stateKey)).toBe(true);
    expect(entries.has(stateKey)).toBe(false);
    expect(entries.has(advisor)).toBe(true);
    clients.delete('old');
    const restarted = startWorker();
    faults.write = '';
    faults.blockClaimCheckpoint = false;
    site.release = 'D';
    clients.add('D');
    await restarted.navigate('D');
    const marker = await restarted.registerDocument('D');
    await restarted.asset(profile('D'), 'D');
    clients.delete('D');
    liveDocuments.delete(marker);
    const again = startWorker();
    site.release = 'E';
    clients.add('E');
    await again.navigate('E');
    const markerE = await again.registerDocument('E');
    expect(entries.has(game('D'))).toBe(false);
    expect(entries.has(profile('D'))).toBe(false);
    clients.add('old');
    site.online = false;
    expect((await again.asset(advisor, 'old')).status).toBe(200);

    // After Back, the old window can acquire another shared module before being frozen again.
    const shared = '/assets/shared-after-back.js';
    site.online = true;
    await again.asset(shared, 'E');
    clients.delete('old');
    clients.delete('E');
    liveDocuments.delete(markerE);
    site.release = 'F';
    clients.add('F');
    await again.navigate('F');
    await again.registerDocument('F');
    clients.add('old');
    site.online = false;
    expect((await again.asset(shared, 'old')).status).toBe(200);
  });

  it.each(['lookup', 'write'] as const)('protects a tab after a tracking %s failure and a restart before recovery', async (fault) => {
    const { clients, entries, faults, site, startWorker } = cachedGame();
    clients.delete('old');
    const first = startWorker();
    faults[fault] = stateKey;
    await first.navigate('new'); // The tab receives C from the network.
    expect(entries.has(profile('C'))).toBe(true);
    faults[fault] = '';

    const restarted = startWorker();
    site.release = 'D';
    clients.add('latest');
    await restarted.navigate('latest');
    expect(entries.has(game('C'))).toBe(true);
    site.online = false;
    expect((await restarted.asset(profile('C'), 'new')).status).toBe(200);

    site.online = true;
    clients.delete('new');
    await restarted.navigate('latest');
    expect(entries.has(game('C'))).toBe(false);
    expect(entries.has(profile('C'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
  });

  it('retries a rejected tracking write on the next synchronization without a new client or asset', async () => {
    const { clients, entries, faults, startWorker } = cachedGame();
    clients.delete('old');
    const { navigate } = startWorker();
    faults.write = stateKey;
    await navigate('new');
    expect(entries.has(stateKey)).toBe(false);
    const cachedWhilePending = await entries.get(appKeys[0])!.clone().text();

    faults.write = '';
    await navigate();
    expect(await entries.get(stateKey)?.clone().json()).toMatchObject({ entries: { new: [game('C')] } });
    expect(cachedWhilePending).toContain(game('B'));
    expect(await entries.get(appKeys[0])!.clone().text()).toContain(game('C'));
  });

  it('retries removal of the last closed tab before pruning its resources', async () => {
    const { clients, entries, faults, startWorker } = cachedGame();
    clients.delete('old');
    const { navigate } = startWorker();
    await navigate('new');
    clients.clear();
    const obsolete = '/assets/obsolete.js';
    entries.set(obsolete, jsModule(obsolete));
    faults.write = stateKey;
    await navigate();
    expect(entries.has(stateKey)).toBe(true);
    expect(entries.has(obsolete)).toBe(true);

    faults.write = '';
    await navigate();
    expect(entries.has(stateKey)).toBe(false);
    expect(entries.has(obsolete)).toBe(false);
  });

  it.each(['lookup', 'write'] as const)('protects an existing tab across activation, a tracking %s failure and a new release', async (fault) => {
    const { clients, entries, faults, liveDocuments, site, startWorker } = cachedGame();
    clients.delete('new'); // The old tab is still running B when C installs.
    const installing = startWorker();
    await installing.lifecycle('install');
    faults[fault] = stateKey;
    await installing.lifecycle('activate');
    faults[fault] = '';
    const next = fault === 'write' ? startWorker() : installing;
    const marker = await next.registerDocument('old');
    site.release = 'D';
    clients.add('latest');
    await next.registerDocument('latest');
    await next.navigate('latest');
    expect(entries.has(game('B'))).toBe(true);
    site.online = false;
    expect((await next.asset(profile('B'), 'old')).status).toBe(200);
    site.online = true;
    clients.delete('old');
    liveDocuments.delete(marker);
    await next.navigate('latest');
    expect(entries.has(game('B'))).toBe(false);
    expect(entries.has(profile('B'))).toBe(false);
  });

  it('does not treat a generation inferred by an older worker as an observed navigation', async () => {
    const { clients, entries, site, startWorker } = cachedGame();
    entries.set(stateKey, Response.json({ entries: { old: [game('B')] }, used: {} }));
    // The old worker guessed B from the HTML cache, but the open tab actually received A.
    const { navigate, asset } = startWorker();
    await navigate('new');
    site.online = false;
    expect((await asset(profile('A'), 'old')).status).toBe(200);
    site.online = true;
    clients.delete('old');
    await navigate('new');
    expect(entries.has(profile('A'))).toBe(false);
  });

  it.each(['lookup', 'body'] as const)('defers pruning and saving until the client state %s can be read', async (fault) => {
    const { entries, faults, cache, startWorker } = cachedGame();
    const stored = { version: 2, entries: { old: [game('A')] }, used: { old: ['/assets/extra.js'] } };
    entries.set(stateKey, Response.json(stored));
    entries.set('/assets/extra.js', new Response('', { headers: { 'Content-Type': 'text/javascript' } }));
    const { navigate } = startWorker();
    faults[fault] = stateKey;
    await navigate('new');
    expect(cache.delete).not.toHaveBeenCalled();
    expect(cache.put.mock.calls.map(([key]) => key)).not.toContain(stateKey);
    expect(await entries.get(stateKey)!.clone().json()).toEqual(stored);

    faults[fault] = '';
    await navigate('new');
    expect(await entries.get(stateKey)!.clone().json()).toEqual({
      version: 2, entries: { old: [game('A')], new: [game('C')] }, used: stored.used,
    });
    await startWorker().navigate();
    for (const version of ['A', 'C']) {
      expect(entries.has(game(version))).toBe(true);
      expect(entries.has(profile(version))).toBe(true);
    }
    expect(entries.has('/assets/extra.js')).toBe(true);
    expect(entries.has(game('B'))).toBe(false);
    expect(entries.has(profile('B'))).toBe(false);
  });

  it.each(['lookup', 'body'] as const)('preserves both pages on an EN %s failure and rolls back on an FR write failure', async (fault) => {
    const { entries, faults, cache, startWorker } = cachedGame();
    const { navigate } = startWorker();
    const previous = await Promise.all(appKeys.map(key => entries.get(key)!.clone().text()));
    faults[fault] = appKeys[0];
    faults.write = appKeys[1];
    await navigate();
    expect(cache.put).not.toHaveBeenCalled();
    expect(cache.delete).not.toHaveBeenCalled();

    faults[fault] = '';
    await navigate();
    expect(cache.put.mock.calls.map(([key]) => key)).toEqual([appKeys[0], appKeys[1], appKeys[0]]);
    expect(await Promise.all(appKeys.map(key => entries.get(key)!.clone().text()))).toEqual(previous);
    expect(entries.has(game('B'))).toBe(true);

    faults.write = '';
    await navigate();
    for (const key of appKeys) expect(await entries.get(key)!.clone().text()).toContain(game('C'));
  });

  it.each([
    { closes: true, restart: false },
    { closes: true, restart: true },
    // pagehide perdu (arrêt brutal) ou page évincée du cache Précédent/Suivant : rien n’arrive.
    { closes: false, restart: false },
  ])('bounds what reloads without a document URL keep across releases of the same worker (close notified: $closes, restarted: $restart)', async ({ closes, restart }) => {
    const { clients, entries, site, startWorker } = cachedGame();
    clients.clear();
    let worker = startWorker();
    const releases = ['E', 'F', 'G', 'H', 'I'];
    let previous: string | undefined;
    for (const release of releases) {
      if (restart && release === 'G') worker = startWorker();
      site.release = release;
      clients.add(release);
      // Rechargement : la navigation part avant que l’ancien document ne soit déchargé.
      await worker.navigate(release);
      if (previous) {
        clients.delete(previous);
        if (closes) await worker.closeUnmarkedDocument(previous);
      }
      await worker.registerUnmarkedDocument(release);
      await worker.asset(game(release), release);
      await worker.asset(profile(release), release);
      previous = release;
    }
    // Un autre onglet sur la dernière publication déclenche le nettoyage suivant.
    clients.add('sibling');
    await worker.navigate('sibling');

    const state = await entries.get(stateKey)!.clone().json() as { documents?: Record<string, unknown> };
    const documents = state.documents ?? {};
    // Aucune version préchargée inutilisée ne reste rattachée à un document sans URL.
    for (const version of ['A', 'C', 'D']) expect(entries.has(game(version)), version).toBe(false);
    for (const value of Object.values(documents)) expect(value).toEqual([]);
    expect(entries.has(game('I'))).toBe(true);
    expect(entries.has(profile('I'))).toBe(true);
    if (closes) {
      // Seul le document encore ouvert reste suivi; les publications abandonnées sont libérées.
      expect(Object.keys(documents)).toEqual(['I']);
      for (const version of ['E', 'F', 'G', 'H']) {
        expect(entries.has(game(version)), version).toBe(false);
        expect(entries.has(profile(version)), version).toBe(false);
      }
    } else {
      // Fermé ou suspendu : impossible à distinguer. Chaque document garde sa seule publication.
      expect(Object.keys(documents).sort()).toEqual(releases);
      site.online = false;
      clients.add('E');
      expect((await worker.asset(profile('E'), 'E')).ok).toBe(true);
      expect((await worker.asset(game('E'), 'E')).ok).toBe(true);
    }
  });

  it('keeps the inventory snapshot for a document without URL whose served entry is unknown, until it closes', async () => {
    const { clients, entries, site, startWorker } = cachedGame();
    clients.clear();
    clients.add('claimed'); // Première visite : la page n’était pas contrôlée à sa navigation.
    const worker = startWorker();
    await worker.registerUnmarkedDocument('claimed');
    site.release = 'D';
    clients.add('latest');
    await worker.navigate('latest');
    clients.delete('claimed');
    await worker.navigate('latest');
    expect(entries.has(profile('B'))).toBe(true);
    site.online = false;
    clients.add('claimed');
    expect((await worker.asset(profile('B'), 'claimed')).ok).toBe(true);

    site.online = true;
    await worker.closeUnmarkedDocument('claimed');
    clients.delete('claimed');
    await worker.navigate('latest');
    expect(entries.has(profile('B'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
  });

  it.each([{ restart: false }, { restart: true }])('serves the first offline import of a frozen tab without a URL whose entry module could not be cached (restarted: $restart)', async ({ restart }) => {
    const { clients, entries, faults, site, startWorker } = cachedGame();
    clients.clear();
    clients.add('tabA');
    site.release = 'A';
    entries.delete(game('A'));
    faults.write = game('A'); // Réponse 200 du réseau, mais Cache Storage refuse l’écriture.
    let worker = startWorker();
    await worker.navigate('tabA');
    await worker.registerUnmarkedDocument('tabA');
    expect((await worker.asset(game('A'), 'tabA')).ok).toBe(true);
    expect(entries.has(game('A'))).toBe(false);
    // Le profil est déjà en cache, mais cette page ne l’a jamais importé.
    expect(entries.has(profile('A'))).toBe(true);
    faults.write = '';
    clients.delete('tabA'); // Cache Précédent/Suivant : absente de matchAll.

    if (restart) worker = startWorker();
    site.release = 'D';
    clients.add('latest');
    await worker.navigate('latest');
    await worker.registerUnmarkedDocument('latest');
    await worker.navigate('latest');
    site.online = false;
    clients.add('tabA'); // Précédent restaure la page, hors ligne.
    const restored = await worker.asset(profile('A'), 'tabA');
    expect(restored.status).toBe(200);
    expect(await restored.text()).toBe('export default 1;');

    // La fermeture définitive libère la publication, sans autre mise à jour de sw.js.
    site.online = true;
    await worker.closeUnmarkedDocument('tabA');
    clients.delete('tabA');
    await worker.navigate('latest');
    expect(entries.has(profile('A'))).toBe(false);
    expect(entries.has(game('D'))).toBe(true);
    expect(entries.has(profile('D'))).toBe(true);
  });

  it.each([{ restart: false }, { restart: true }])('lends no module of another tab to a tab without a URL whose entry is known, across releases (restarted: $restart)', async ({ restart }) => {
    const { clients, entries, site, startWorker } = cachedGame();
    const usedAssets = async () => ((await entries.get(stateKey)!.clone().json()) as { used: Record<string, string[]> }).used;
    clients.clear();
    let worker = startWorker();
    site.release = 'A';
    clients.add('tabA');
    await worker.navigate('tabA');
    await worker.registerUnmarkedDocument('tabA');
    await worker.asset(game('A'), 'tabA');
    site.release = 'B';
    clients.add('tabB');
    await worker.navigate('tabB');
    await worker.registerUnmarkedDocument('tabB');
    await worker.asset(game('B'), 'tabB');
    await worker.asset(profile('B'), 'tabB');
    expect(await usedAssets()).toEqual({ tabA: [game('A')], tabB: [game('B'), profile('B')] });

    await worker.closeUnmarkedDocument('tabB');
    clients.delete('tabB');
    clients.delete('tabA'); // Suspendue : son entrée connue suffit à retrouver ses imports.
    const shared = '/assets/shared.js';
    for (const release of ['C', 'E', 'F']) {
      if (restart) worker = startWorker();
      site.release = release;
      site.modules.set(game(release), `import "./shared.js"; export const profile = () => import("./profile-${release}.js");`);
      clients.add(release);
      await worker.navigate(release);
      await worker.registerUnmarkedDocument(release);
      await worker.asset(game(release), release);
      await worker.asset(shared, release);
      const previous = release === 'C' ? undefined : release === 'E' ? 'C' : 'E';
      if (previous) {
        await worker.closeUnmarkedDocument(previous);
        clients.delete(previous);
      }
      await worker.navigate(release);
      // Chaque document ne garde que les modules qu’il a lui-même demandés.
      expect(await usedAssets()).toEqual({ tabA: [game('A')], [release]: [game(release), shared] });
      for (const gone of ['B', 'D', ...(previous ? [previous] : [])]) {
        expect(entries.has(game(gone)), gone).toBe(false);
        expect(entries.has(profile(gone)), gone).toBe(false);
      }
      expect(entries.has(shared)).toBe(true);
    }
    // Le cache reste borné : la page suspendue, la publication courante et le module partagé.
    expect([...entries.keys()].filter(key => key.startsWith('/assets/')).sort()).toEqual(
      [game('A'), game('F'), profile('A'), shared].sort(),
    );

    site.online = false;
    clients.add('tabA');
    expect((await worker.asset(profile('A'), 'tabA')).status).toBe(200);
  });

  it('still lends modules cached by another tab to a visible legacy tab whose release is unknown', async () => {
    const { clients, entries, site, startWorker } = cachedGame();
    clients.clear();
    clients.add('legacy'); // Page v8 revendiquée à l’activation : elle n’annonce jamais son document.
    const worker = startWorker();
    await worker.lifecycle('install');
    await worker.lifecycle('activate');
    site.release = 'E';
    clients.add('tabE');
    await worker.navigate('tabE');
    await worker.registerUnmarkedDocument('tabE');
    await worker.asset(game('E'), 'tabE');
    await worker.asset(profile('E'), 'tabE');
    const { used } = (await entries.get(stateKey)!.clone().json()) as { used: Record<string, string[]> };
    expect(used.legacy).toEqual(expect.arrayContaining([game('E'), profile('E')]));
    expect(used.tabE).toEqual([game('E'), profile('E')]);

    await worker.closeUnmarkedDocument('tabE');
    clients.delete('tabE');
    clients.delete('legacy');
    site.release = 'F';
    clients.add('tabF');
    await worker.navigate('tabF');
    await worker.registerUnmarkedDocument('tabF');
    await worker.navigate('tabF');
    expect(entries.has(profile('E'))).toBe(true);
    site.online = false;
    clients.add('legacy');
    expect((await worker.asset(profile('E'), 'legacy')).status).toBe(200);
  });

  it('ignores a close notice for a document that owns a URL, and from pages outside the game', async () => {
    const { clients, clientUrls, entries, liveDocuments, site, startWorker } = cachedGame();
    clients.clear();
    clients.add('new');
    const worker = startWorker();
    await worker.navigate('new');
    const marker = await worker.registerDocument('new');
    clientUrls.set('guide', '/guide/');
    clients.add('guide');
    await worker.closeUnmarkedDocument('new'); // Une URL vivante fait foi : l’onglet est peut-être suspendu.
    await worker.closeUnmarkedDocument('guide');
    clients.delete('new');
    site.release = 'D';
    clients.add('latest');
    await worker.navigate('latest');
    await worker.registerDocument('latest');
    expect(await entries.get(stateKey)!.clone().json()).toMatchObject({ documents: { new: marker } });
    expect(entries.has(profile('C'))).toBe(true);
    liveDocuments.delete(marker);
    await worker.navigate('latest');
    expect(entries.has(profile('C'))).toBe(false);
  });

  it('keeps the playable release when reading its shared module fails during a v9 reinstall with only a guide open', async () => {
    const { clients, clientUrls, entries, faults, site, startWorker } = cachedGame();
    // B is playable offline in both languages; release C has not been downloaded yet.
    entries.delete(game('C'));
    entries.delete(profile('C'));
    clients.clear();
    clients.add('guide');
    clientUrls.set('guide', '/guide/');
    site.release = 'C';
    const worker = startWorker();
    faults.lookup = game('B'); // Shared by the EN and FR pages of B; its state is unknown, not absent.
    await worker.lifecycle('install');
    faults.lookup = '';
    await worker.lifecycle('activate');

    site.online = false;
    for (const [requestPath, lang] of [['/', 'en'], ['/fr/', 'fr']] as const) {
      const response = await worker.page(requestPath);
      expect(response.status).toBe(200);
      const pageHtml = await response.text();
      expect(pageHtml).toContain(`lang="${lang}"`);
      const modules = [...pageHtml.matchAll(/src="([^"]+\.js)"/g)].map(([, src]) => src);
      expect(modules.length).toBeGreaterThan(0);
      for (const module of modules) expect((await worker.asset(module, 'guide')).status).toBe(200);
    }

    // Once reads work again, a normal reinstall moves both pages and their modules to C.
    site.online = true;
    await worker.lifecycle('install');
    await worker.lifecycle('activate');
    site.online = false;
    for (const requestPath of ['/', '/fr/']) {
      const response = await worker.page(requestPath);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(game('C'));
    }
    expect((await worker.asset(game('C'), 'guide')).status).toBe(200);
  });
});
