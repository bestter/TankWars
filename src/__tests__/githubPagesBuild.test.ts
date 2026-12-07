// @vitest-environment jsdom
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { version } from '../../package.json';
import en from '../locales/en.json';

const root = 'https://tankwars-game.com/';
const repoUrl = 'https://github.com/bestter/TankWars';
const gameId = `${root}#game`;

async function buildDocuments(mode: string, base: string) {
  const result = await build({
    mode,
    base,
    logLevel: 'silent',
    build: { write: false, reportCompressedSize: false },
  });
  if (!('output' in result)) throw new Error('Expected one Vite build output');
  const { output } = result;

  function readHtml(path: string) {
    const file = output.find(asset => asset.fileName === path);
    if (file?.type !== 'asset' || typeof file.source !== 'string') {
      throw new Error(`Missing HTML in build: ${path}`);
    }
    return new DOMParser().parseFromString(file.source, 'text/html');
  }

  return { menu: readHtml('index.html'), contact: readHtml('contact/index.html') };
}

function expectHead(
  doc: Document,
  title: string,
  description: string,
  robots: string | null,
  canonical: string | null,
) {
  expect(doc.documentElement.lang).toBe('en');
  expect(doc.querySelectorAll('head title')).toHaveLength(1);
  expect(doc.title).toBe(title);
  expect(doc.querySelectorAll('meta[name="description"]')).toHaveLength(1);
  expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(description);
  expect(doc.querySelectorAll('meta[name="robots"]')).toHaveLength(robots === null ? 0 : 1);
  expect(doc.querySelector('meta[name="robots"]')?.getAttribute('content') ?? null).toBe(robots);
  expect(doc.querySelectorAll('link[rel="canonical"]')).toHaveLength(canonical === null ? 0 : 1);
  expect(doc.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null).toBe(canonical);
  expect(doc.querySelectorAll('main')).toHaveLength(1);
  expect(doc.querySelectorAll('main h1')).toHaveLength(1);
}

function expectSharedAssets(menu: Document, contact: Document, base: string) {
  const resources = (doc: Document) => [
    doc.querySelector('script[type="module"][src]')?.getAttribute('src'),
    doc.querySelector('link[rel="stylesheet"]')?.getAttribute('href'),
    doc.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute('href'),
    doc.querySelector('link[rel="manifest"]')?.getAttribute('href'),
  ];
  expect(resources(menu)).toEqual([
    expect.stringMatching(new RegExp(`^${base}assets/[^/]+\\.js$`)),
    expect.stringMatching(new RegExp(`^${base}assets/[^/]+\\.css$`)),
    `${base}favicon.svg`,
    `${base}manifest.json`,
  ]);
  expect(resources(contact)).toEqual(resources(menu));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

describe('static client documents', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('builds the official home and contact with separate content and indexing metadata', async () => {
    vi.stubEnv('VITE_HOTSEAT_ONLY', 'false');
    vi.stubEnv('VITE_API_BASE', 'https://api.example.test');
    const { menu, contact } = await buildDocuments('production', '/');
    expectHead(menu, en.seo_title, en.seo_description, null, root);
    expectHead(contact, en.contact_seo_title, en.contact_description, 'noindex, nofollow', null);
    expectSharedAssets(menu, contact, '/');

    const overview = menu.querySelector('main');
    expect(overview?.querySelector('h1')?.textContent).toBe("Bestter's TankWars");
    for (const fact of [
      'free, turn-based artillery game', 'No account is required', 'English or French', 'desktop or mobile',
      'progressive web app (PWA)', 'MIT license', 'two to four slots', 'solo against AI', 'share one device',
      'online room by invitation', 'Missile, Grenade, Cluster Bomb, Driller, Bullet, Bulldozer, Baby Nuke, and Thermonuclear Bomb',
      'DIRT, ROCK, and SOFT', 'Only Baby Nuke and Thermonuclear Bomb can dig through rock',
      'Simple, OK, Sniper, and Expert', 'Shot Advisor', 'JavaScript is required to play',
    ]) expect(overview?.textContent).toContain(fact);
    expect(overview?.querySelector('a')?.getAttribute('href')).toBe(`${repoUrl}#controls`);
    expect(menu.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(en.seo_title);
    expect(menu.querySelector('meta[name="twitter:title"]')?.getAttribute('content')).toBe(en.seo_title);
    for (const selector of ['meta[property="og:description"]', 'meta[name="twitter:description"]']) {
      expect(menu.querySelector(selector)?.getAttribute('content')).toBe(en.seo_description);
    }
    for (const selector of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
      expect(menu.querySelector(selector)?.getAttribute('content')).toBe(`${root}icon-512.png`);
    }
    expect(contact.querySelector('main h1')?.textContent).toBe("Contact Bestter's TankWars");
    expect(contact.querySelector('main')?.textContent).toContain('JavaScript is required to use the contact form');
    expect(contact.querySelector('script[type="application/ld+json"]')).toBeNull();

    const scripts = menu.querySelectorAll('script[type="application/ld+json"]');
    expect(scripts).toHaveLength(1);
    const schema: unknown = JSON.parse(scripts[0]?.textContent ?? '');
    if (!isRecord(schema) || !Array.isArray(schema['@graph'])) throw new Error('Missing schema graph');
    const nodes = (schema['@graph'] as unknown[]).filter(isRecord);
    expect(schema['@context']).toBe('https://schema.org');
    expect(nodes.find(node => node['@id'] === gameId)).toEqual({
      '@id': gameId,
      '@type': ['VideoGame', 'WebApplication'],
      url: root,
      name: "Bestter's TankWars",
      alternateName: 'TankWars',
      description: en.seo_description,
      applicationCategory: 'GameApplication',
      operatingSystem: 'Any (Web Browser)',
      browserRequirements: expect.stringMatching(/JavaScript.*required/i),
      gamePlatform: ['Web browser', 'Desktop', 'Mobile'],
      genre: ['Artillery game', 'Turn-based strategy', 'Retro arcade'],
      playMode: [
        { '@id': 'https://schema.org/SinglePlayer' },
        { '@id': 'https://schema.org/MultiPlayer' },
      ],
      numberOfPlayers: { '@type': 'QuantitativeValue', minValue: 2, maxValue: 4, unitText: 'human or AI player slots' },
      inLanguage: ['en', 'fr'],
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      softwareVersion: version,
      license: 'https://opensource.org/licenses/MIT',
      image: `${root}icon-512.png`,
      author: { '@type': 'Person', name: 'Martin Labelle', url: 'https://github.com/bestter' },
      sameAs: [repoUrl],
    });
    expect(nodes.find(node => node['@type'] === 'SoftwareSourceCode')).toMatchObject({
      codeRepository: { '@id': repoUrl },
      targetProduct: { '@id': gameId },
    });
  }, 30_000);

  it('builds non-indexable mirror documents with project-scoped shared assets', async () => {
    vi.stubEnv('VITE_HOTSEAT_ONLY', 'true');
    vi.stubEnv('VITE_API_BASE', '');
    const { menu, contact } = await buildDocuments('github-pages', '/TankWars/');
    expectHead(menu, en.seo_title, en.seo_mirror_description, 'noindex, follow', root);
    expectHead(contact, en.contact_seo_title, en.contact_description, 'noindex, follow', root);
    expectSharedAssets(menu, contact, '/TankWars/');
    expect(menu.querySelector('main')?.textContent).toContain('Play locally on this mirror');
    expect(menu.querySelector('main')?.textContent).toContain('play online by invitation');
    expect(menu.querySelector(`main a[href="${root}"]`)).not.toBeNull();
    expect(contact.querySelector('main')?.textContent).toContain('The contact form is on the official site');
    expect(contact.querySelector('main a')?.getAttribute('href')).toBe(`${root}contact/`);
    for (const doc of [menu, contact]) {
      expect(doc.querySelector('script[type="application/ld+json"]')).toBeNull();
    }
  }, 30_000);
});
