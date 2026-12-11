import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const stateKey = '/__sw_client_assets__';
const appKeys = ['/index.html', '/fr/index.html'];
const origin = 'https://tankwars.example';
const game = (version: string) => `/assets/game-${version}.js`;
const profile = (version: string) => `/assets/profile-${version}.js`;
const html = (lang: string, version: string) => new Response(
  `<html lang="${lang}"><script type="module" src="${game(version)}"></script></html>`,
  { headers: { 'Content-Type': 'text/html' } },
);

function cachedGame() {
  const entries = new Map<string, Response>([
    [appKeys[0], html('en', 'B')],
    [appKeys[1], html('fr', 'B')],
  ]);
  const js = { headers: { 'Content-Type': 'text/javascript' } };
  for (const version of ['A', 'B', 'C']) {
    entries.set(game(version), new Response(`import "./profile-${version}.js";`, js));
    entries.set(profile(version), new Response('', js));
  }
  const faults = { lookup: '', body: '', write: '' };
  const cache = {
    keys: async () => [...entries.keys()],
    put: vi.fn(async (key: string, response: Response) => {
      if (key === faults.write) throw new Error('Cache write failed');
      entries.set(key, response.clone());
    }),
    delete: vi.fn(async (key: string) => entries.delete(key)),
  };
  const caches = {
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
  const clients = [{ id: 'old', url: origin + '/' }, { id: 'new', url: origin + '/' }];
  function startWorker() {
    const listeners = new Map<string, (event: unknown) => void>();
    const context = vm.createContext({
      self: {
        location: { origin }, clients: { matchAll: async () => clients },
        addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
      },
      caches, URL, Response, Request, console: { warn: vi.fn() },
      fetch: async (request: Request) => html(new URL(request.url).pathname === '/fr/' ? 'fr' : 'en', 'C'),
    });
    vm.runInContext(readFileSync('public/sw.js', 'utf8'), context);
    return async (resultingClientId?: string) => {
      const background: Promise<unknown>[] = [];
      const respondWith = vi.fn<(response: Promise<Response>) => void>();
      listeners.get('fetch')!({
        request: { url: origin + '/', mode: 'navigate', method: 'GET' },
        resultingClientId, respondWith, waitUntil: (task: Promise<unknown>) => background.push(task),
      });
      const response = await respondWith.mock.calls[0][0];
      expect(await response.text()).toContain(game('C'));
      await Promise.all(background);
    };
  }
  return { entries, faults, cache, startWorker };
}

describe('service worker cache recovery', () => {
  it.each(['lookup', 'body'] as const)('defers pruning and saving until the client state %s can be read', async (fault) => {
    const { entries, faults, cache, startWorker } = cachedGame();
    const stored = { entries: { old: [game('A')] }, used: { old: ['/assets/extra.js'] } };
    entries.set(stateKey, Response.json(stored));
    entries.set('/assets/extra.js', new Response('', { headers: { 'Content-Type': 'text/javascript' } }));
    const navigate = startWorker();
    faults[fault] = stateKey;
    await navigate('new');
    expect(cache.delete).not.toHaveBeenCalled();
    expect(cache.put.mock.calls.map(([key]) => key)).not.toContain(stateKey);
    expect(await entries.get(stateKey)!.clone().json()).toEqual(stored);

    faults[fault] = '';
    await navigate('new');
    expect(await entries.get(stateKey)!.clone().json()).toEqual({
      entries: { old: [game('A')], new: [game('C')] }, used: stored.used,
    });
    await startWorker()();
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
    const navigate = startWorker();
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
});
