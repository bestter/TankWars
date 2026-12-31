// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';

let server: ViteDevServer;
let baseUrl: string;

beforeAll(async () => {
  server = await createServer({
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: true,
    },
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

describe('Vite dev server documentation routes', () => {
  it.each([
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
  }) => {
    const res = await fetch(`${baseUrl}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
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

  it('handles variant doc path forms and HEAD requests while keeping SPA routes and HMR intact', async () => {
    for (const variant of ['/fr/guide', '/fr/guide/index.html']) {
      const res = await fetch(`${baseUrl}${variant}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<html lang="fr">');
      expect(html).toContain('class="doc-steps"');
    }

    const headRes = await fetch(`${baseUrl}/fr/guide/`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toContain('text/html');
    expect(await headRes.text()).toBe('');

    for (const spaPath of ['/', '/fr/', '/contact/', '//guide/']) {
      const res = await fetch(`${baseUrl}${spaPath}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<div id="root">');
      expect(html).toContain('/@vite/client');
      expect(html).toContain('/src/main.tsx');
    }

    const hmrClient = await fetch(`${baseUrl}/@vite/client`);
    expect(hmrClient.status).toBe(200);
    expect(hmrClient.headers.get('content-type')).toContain('javascript');

    const docsCss = await fetch(`${baseUrl}/docs.css`);
    expect(docsCss.status).toBe(200);
    expect(docsCss.headers.get('content-type')).toContain('text/css');
  }, 45_000);
});
