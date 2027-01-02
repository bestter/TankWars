// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer | undefined;
let baseUrl = '';

beforeAll(async () => {
  server = await createServer({
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: true,
      // The requests exercise routing and responses, so skip warming the SPA module graph.
      preTransformRequests: false,
      watch: null,
    },
    optimizeDeps: { noDiscovery: true },
    plugins: [
      {
        name: 'test-disable-client-dep-optimization',
        configResolved(config) {
          const clientEnv = config.environments.client;
          if (clientEnv) {
            clientEnv.optimizeDeps.noDiscovery = true;
            clientEnv.optimizeDeps.include = [];
          }
        },
      },
    ],
    logLevel: 'silent',
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected Vite dev server to bind an ephemeral TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 30_000);

afterAll(async () => {
  await server?.close();
});

async function request(
  path: string,
  method: 'GET' | 'HEAD' = 'GET',
  testSignal?: AbortSignal,
) {
  const timeoutSignal = AbortSignal.timeout(25_000);
  const signal = testSignal ? AbortSignal.any([testSignal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    redirect: 'manual',
    signal,
  });
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    body: await res.text(),
  };
}

describe.concurrent('Vite dev server documentation routes', { timeout: 30_000 }, () => {
  it.for([
    {
      path: '/guide/',
      lang: 'en',
      title: "Player Guide | Bestter's TankWars",
      contentMarker: 'class="doc-steps"',
      uniqueText: 'Base wind and gusts',
    },
    {
      path: '/fr/guide/',
      lang: 'fr',
      title: "Guide du joueur | Bestter's TankWars",
      contentMarker: 'class="doc-steps"',
      uniqueText: 'Vent de base et bourrasques',
    },
    {
      path: '/weapons/',
      lang: 'en',
      title: "Weapons & Shop | Bestter's TankWars",
      contentMarker: 'class="doc-table"',
      uniqueText: 'Thermonuclear Bomb',
    },
    {
      path: '/fr/weapons/',
      lang: 'fr',
      title: "Armes et boutique | Bestter's TankWars",
      contentMarker: 'class="doc-table"',
      uniqueText: 'Bombe thermonucléaire',
    },
    {
      path: '/faq/',
      lang: 'en',
      title: "Frequently Asked Questions (FAQ) | Bestter's TankWars",
      contentMarker: 'id="reserved-names" class="doc-faq-item"',
      uniqueText: 'href="#reserved-names"',
    },
    {
      path: '/fr/faq/',
      lang: 'fr',
      title: "Foire aux questions (FAQ) | Bestter's TankWars",
      contentMarker: 'id="reserved-names" class="doc-faq-item"',
      uniqueText: 'href="#reserved-names"',
    },
  ])('serves $path with rendered HTML, language, title, and route content', async ({
    path,
    lang,
    title,
    contentMarker,
    uniqueText,
  }, { signal }) => {
    const { status, contentType, body: html } = await request(path, 'GET', signal);
    expect(status).toBe(200);
    expect(contentType).toContain('text/html');
    expect(html).toContain(`<html lang="${lang}">`);
    const escapedTitle = title
      .replaceAll('&', '&amp;')
      .replaceAll("'", '&#39;');
    expect(html).toContain(`<title>${escapedTitle}</title>`);
    expect(html).toContain(contentMarker);
    expect(html).toContain(uniqueText);
    if (path.endsWith('/faq/')) {
      expect(html).toContain('class="doc-faq-anchor"');
      expect(html).toContain('id="offline" class="doc-faq-item"');
      expect(html).toContain(lang === 'fr' ? 'aria-label="Lien direct vers : ' : 'aria-label="Direct link to: ');
    }
    expect(html).toContain('href="/docs.css"');
    expect(html).not.toContain('id="root"');
    expect(html).not.toContain('sw-register.js');
  });

  it.for(['/fr/guide', '/fr/guide/index.html'])('serves the French guide at %s', async (path, { signal }) => {
    const { status, body: html } = await request(path, 'GET', signal);
    expect(status).toBe(200);
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain('class="doc-steps"');
  });

  it('serves HEAD /fr/guide/ with HTML headers and an empty body', async ({ signal }) => {
    const res = await request('/fr/guide/', 'HEAD', signal);
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/html');
    expect(res.body).toBe('');
  });

  it.for(['/', '/fr/', '/contact/', '//guide/'])('serves the SPA and injects the Vite client at %s', async (path, { signal }) => {
    const { status, body: html } = await request(path, 'GET', signal);
    expect(status).toBe(200);
    expect(html).toContain('<div id="root">');
    expect(html).toContain('/@vite/client');
    expect(html).toContain('/src/main.tsx');
  });

  it.for([
    { path: '/@vite/client', contentType: 'javascript' },
    { path: '/docs.css', contentType: 'text/css' },
  ])('serves $path as $contentType', async ({ path, contentType }, { signal }) => {
    const res = await request(path, 'GET', signal);
    expect(res.status).toBe(200);
    expect(res.contentType).toContain(contentType);
    expect(res.body).not.toBe('');
  });
});
