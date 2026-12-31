// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectShareCard, shareSelector } from './expectShareCard';
import { FAQ_ENTRY_IDS, getFaqContent, getGuideContent, getWeaponsContent } from '../staticSite/content';
import { version } from '../../package.json';
import {
  CLUSTER_SUBMUNITION_COUNT,
  THERMONUCLEAR_INSTANT_KILL_RADIUS,
} from '../game/combatConstants';
import { getPlayerNameIssue, isReservedPlayerName, PLAYER_NAME_MAX_LENGTH } from '../game/playerNames';
import { reinforcedShieldCapacity, shieldAtRoundStart, standardShieldCapacity } from '../game/round/shield';
import { getShopPolicy } from '../game/shop/shopPolicy';
import {
  ADVISOR_TOKEN_MAX_STOCK,
  ADVISOR_TOKEN_PRICE,
  REINFORCED_SHIELD_PRICE,
} from '../game/shop/shopTransaction';
import {
  GUST_ANNOUNCEMENT_DURATION_MS,
  GUST_ANNOUNCEMENT_LOCK_MS,
} from '../components/gameCanvasReducer';
import {
  CALM_CHANCE,
  GUST_REPEAT_CHANCE,
  GUST_V4_BANDS,
  GUST_V4_MAX_REPEAT_SPEED,
  GUST_V4_MAX_SPEED,
  GUST_V4_MIN_SPEED,
  MAX_BASE_WIND_SPEED,
} from '../game/wind';
import en from '../locales/en.json';
import fr from '../locales/fr.json';
import { GRENADE_MAX_BOUNCES, TERRAIN_MATERIAL } from '../types/terrain';
import { SHOP_WEAPON_IDS, WEAPON_REGISTRY } from '../types/weapon';

const root = 'https://tankwars-game.com/';
const repoUrl = 'https://github.com/bestter/TankWars';
const gameId = `${root}#game`;

const DOC_FILES = [
  'index.html',
  'fr/index.html',
  'guide/index.html',
  'fr/guide/index.html',
  'weapons/index.html',
  'fr/weapons/index.html',
  'faq/index.html',
  'fr/faq/index.html',
  'contact/index.html',
  '404.html',
] as const;

type BuiltFileMap = Map<string, Document>;

async function buildDocuments(mode: string, base: string) {
  const result = await build({
    mode,
    base,
    logLevel: 'silent',
    build: { write: false, reportCompressedSize: false },
  });
  if (!('output' in result)) throw new Error('Expected one Vite build output');
  const { output } = result;
  const assetNames = new Set(output.map((entry) => entry.fileName));

  function readHtml(path: string): Document {
    const file = output.find((asset) => asset.fileName === path);
    if (file?.type !== 'asset' || typeof file.source !== 'string') {
      throw new Error(`Missing HTML in build: ${path}`);
    }
    return new DOMParser().parseFromString(file.source, 'text/html');
  }

  const docs: BuiltFileMap = new Map();
  for (const fileName of DOC_FILES) {
    const doc = readHtml(fileName);
    if (fileName === 'contact/index.html' || fileName === '404.html') {
      expect(doc.head.querySelector(`${shareSelector}, script[type="application/ld+json"]`)).toBeNull();
    } else {
      const lang = fileName.startsWith('fr/') ? 'fr' : 'en';
      const locale = lang === 'fr' ? fr : en;
      const route = fileName.replace('index.html', '');
      const slug = route.replace(/^fr\//, '').replace('/', '');
      const content = slug === 'guide' ? getGuideContent(lang)
        : slug === 'weapons' ? getWeaponsContent(lang)
        : slug === 'faq' ? getFaqContent(lang)
        : { title: locale.seo_title, description: mode === 'github-pages' ? locale.seo_mirror_description : locale.seo_description };
      expectShareCard(doc.head, lang, root + route, content.title, content.description);
      expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(content.description);
    }
    docs.set(fileName, doc);
  }
  return { docs, assetNames, chunks: output.filter(entry => entry.type === 'chunk'), assets: output.filter(entry => entry.type === 'asset') };
}

// The offline FAQ recommends running the Shot Advisor once online so its worker is cached.
// Verify the emitted worker bundle is self-contained with zero external chunk imports.
function expectAdvisorWorkerSelfContained(
  chunks: Awaited<ReturnType<typeof buildDocuments>>['chunks'],
  assets: Awaited<ReturnType<typeof buildDocuments>>['assets'],
) {
  const entry = chunks.find(chunk => chunk.isEntry);
  const workerAsset = assets.find(asset => /^assets\/shotAdvisor\.worker-[\w-]+\.js$/.test(asset.fileName));
  if (!entry || !workerAsset || typeof workerAsset.source !== 'string') {
    throw new Error('Expected entry chunk and emitted shotAdvisor worker bundle in the build');
  }
  expect(entry.code).toContain(`/${workerAsset.fileName}`);
  expect(workerAsset.source).not.toMatch(/\bimport\s*(?:[\s\S]*?\s+from\s*)?["']\.\/[^"']+\.js["']/);
}

// The offline FAQ recommends an OK turn to load SIMPLE's solver. Check the
// emitted static dependency graph so changing a source import to lazy breaks the test.
function expectOkTurnLoadsSimpleSolver(chunks: Awaited<ReturnType<typeof buildDocuments>>['chunks']) {
  const ok = chunks.find(chunk => chunk.moduleIds.some(id => id.endsWith('/AIHeuristicStrategy.ts')));
  const solver = chunks.find(chunk => chunk.moduleIds.some(id => id.endsWith('/heuristicShot.ts')));
  if (!ok || !solver) throw new Error('Expected the OK strategy and shared aiming module in the build');
  const loaded = new Set([ok.fileName]);
  for (const name of loaded) {
    for (const dependency of chunks.find(chunk => chunk.fileName === name)?.imports ?? []) {
      loaded.add(dependency);
    }
  }
  expect(loaded.has(solver.fileName)).toBe(true);
}

function expectHead(
  doc: Document,
  lang: 'en' | 'fr',
  title: string,
  description: string,
  robots: string | null,
  canonical: string | null,
) {
  expect(doc.documentElement.lang).toBe(lang);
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

function expectResolvedManifest(manifestUrl: string, expectedBaseUrl: string) {
  const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8')) as {
    start_url: string;
    scope?: string;
    icons: Array<{ src: string }>;
  };
  expect(new URL(manifest.start_url, manifestUrl).href).toBe(expectedBaseUrl);
  expect(manifest.scope).toBeDefined();
  expect(new URL(manifest.scope!, manifestUrl).href).toBe(expectedBaseUrl);
  expect(manifest.icons.length).toBeGreaterThan(0);
  for (const icon of manifest.icons) {
    const resolvedIcon = new URL(icon.src, manifestUrl);
    expect(resolvedIcon.href.startsWith(expectedBaseUrl), `${icon.src} -> ${resolvedIcon.href}`).toBe(true);
    const relAsset = resolvedIcon.href.slice(expectedBaseUrl.length);
    expect(existsSync(path.resolve('public', relAsset)), `Missing icon file public/${relAsset}`).toBe(true);
  }
}

function expectAppAssets(doc: Document, referenceDoc: Document, base: string) {
  const resources = (target: Document) => [
    target.querySelector('script[type="module"][src]')?.getAttribute('src'),
    target.querySelector('link[rel="stylesheet"]')?.getAttribute('href'),
    target.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute('href'),
    target.querySelector('link[rel="manifest"]')?.getAttribute('href'),
  ];
  expect(resources(doc)).toEqual([
    expect.stringMatching(new RegExp(`^${base}assets/[^/]+\\.js$`)),
    expect.stringMatching(new RegExp(`^${base}assets/[^/]+\\.css$`)),
    `${base}favicon.svg`,
    `${base}manifest.json`,
  ]);
  expect(resources(doc)).toEqual(resources(referenceDoc));
}

function expectDocAssets(doc: Document, base: string, expectSwRegister: boolean) {
  expect(doc.querySelector('script[type="module"]')).toBeNull();
  expect(doc.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('dark');
  const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
  expect(csp).toContain("style-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("form-action 'none'");
  expect(csp).not.toContain("'unsafe-inline'");
  expect(csp).not.toContain('localhost:8787');
  expect(csp).not.toContain('ws:');
  expect(csp).not.toContain('wss:');
  expect(doc.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toBe(`${base}docs.css`);
  expect(doc.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute('href')).toBe(`${base}favicon.svg`);
  expect(doc.querySelector('link[rel="manifest"]')?.getAttribute('href')).toBe(`${base}manifest.json`);
  const swScript = doc.querySelector('script[src$="sw-register.js"]');
  if (expectSwRegister) {
    expect(swScript?.getAttribute('src')).toBe(`${base}sw-register.js`);
    expect(swScript?.hasAttribute('defer')).toBe(true);
  } else {
    expect(swScript).toBeNull();
  }
}

function expectGuidePlayLinks(doc: Document, lang: 'fr' | 'en', siteRoot: string) {
  const menuEntry = lang === 'fr' ? 'fr/' : '?lng=en';
  const guideUrl = siteRoot + (lang === 'fr' ? 'fr/guide/' : 'guide/');
  const online = doc.querySelector('ol.doc-steps li:first-child a');
  expect(online, 'Expected a multiplayer link in the first guide step').not.toBeNull();
  expect(online!.textContent).toMatch(lang === 'fr' ? /en ligne/i : /online/i);
  expect(new URL(online!.getAttribute('href')!, guideUrl).href).toBe(root + menuEntry);
  for (const selector of ['.doc-nav-link--play', '.doc-cta']) {
    const local = doc.querySelector(selector)!;
    expect(new URL(local.getAttribute('href')!, guideUrl).href).toBe(siteRoot + menuEntry);
  }
}

function* styleRules(rules: CSSRuleList): Generator<CSSStyleRule> {
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSStyleRule) {
      yield rule;
    } else if (rule instanceof CSSGroupingRule) {
      yield* styleRules(rule.cssRules);
    }
  }
}

function expectScrollableNativeTable(table: HTMLTableElement) {
  const wrapper = table.parentElement!;
  expect(wrapper.getAttribute('role')).toBe('region');
  expect(wrapper.tabIndex).toBe(0);
  expect(wrapper.getAttribute('aria-labelledby')).toBe(table.caption?.id);

  const docsCss = readFileSync('public/docs.css', 'utf8');
  const stylesheet = document.createElement('style');
  stylesheet.textContent = docsCss;
  document.head.append(stylesheet);
  try {
    // jsdom does not lay out narrow viewports. Inspect conditional rules as well.
    const tableElements = [table, ...table.querySelectorAll('caption, thead, tbody, tr, th, td')];
    const rules = [...styleRules(stylesheet.sheet!.cssRules)];
    expect(rules.some((rule) => wrapper.matches(rule.selectorText) && rule.style.getPropertyValue('overflow') === 'auto')).toBe(true);
    expect(docsCss).toMatch(/\.table-wrapper\s*\{[^}]*max-block-size:\s*min\(75dvh,\s*34rem\)/);
    expect(docsCss).toMatch(/@media\s*\(\s*max-width:\s*480px\s*\)\s*\{[^}]*\.doc-table\s+thead\s+th:first-child,\s*\.doc-table\s+tbody\s+th\s*\{[^}]*max-inline-size:\s*9\.5rem/);
    expect(docsCss).toMatch(/\.doc-breadcrumb\s+li\s*\+\s*li::before\s*\{[^}]*content:\s*">";\s*content:\s*">"\s*\/\s*"";/);
    for (const rule of rules) {
      if (tableElements.some((element) => element.matches(rule.selectorText))) {
        expect(rule.style.getPropertyValue('display'), rule.selectorText).not.toMatch(/\b(?:block|flex|grid|contents|none)\b/);
        expect(rule.style.getPropertyValue('visibility'), rule.selectorText).not.toMatch(/^(?:hidden|collapse)$/);
      }
    }
  } finally {
    stylesheet.remove();
  }
}

function expectCoarseTouchTargets(doc: Document, faqDoc: Document) {
  const docsCss = readFileSync('public/docs.css', 'utf8');
  const stylesheet = document.createElement('style');
  stylesheet.textContent = docsCss;
  document.head.append(stylesheet);
  try {
    const rules = [...styleRules(stylesheet.sheet!.cssRules)];
    for (const selector of ['.doc-brand', '.doc-nav-link', '.doc-lang-link', '.doc-breadcrumb a', '.doc-footer a']) {
      const target = doc.querySelector(selector);
      expect(target, `Expected ${selector} in rendered doc`).not.toBeNull();
      const hasInlineFlex = rules.some(
        (rule) => target!.matches(rule.selectorText) && rule.style.getPropertyValue('display') === 'inline-flex',
      );
      expect(hasInlineFlex, `${selector} must not stay display: inline so min-block-size applies`).toBe(true);
    }

    const faqAnchor = faqDoc.querySelector('.doc-faq-anchor');
    expect(faqAnchor, 'Expected .doc-faq-anchor in rendered FAQ').not.toBeNull();
    expect(rules.some(
      (rule) => faqAnchor!.matches(rule.selectorText)
        && rule.style.getPropertyValue('display') === 'inline-flex'
        && rule.style.getPropertyValue('flex-shrink') === '0'
        && rule.style.getPropertyValue('min-block-size') === '24px'
        && rule.style.getPropertyValue('min-inline-size') === '24px',
    ), '.doc-faq-anchor must stay inline-flex, non-shrinking, and at least 24x24 px').toBe(true);

    const faqHeader = faqDoc.querySelector('.doc-faq-header');
    const faqHeading = faqDoc.querySelector('.doc-faq-item h2');
    expect(faqHeader).not.toBeNull();
    expect(faqHeading).not.toBeNull();
    expect(rules.some((rule) => faqHeader!.matches(rule.selectorText) && rule.style.getPropertyValue('display') === 'flex')).toBe(true);
    expect(rules.some(
      (rule) => faqHeading!.matches(rule.selectorText)
        && /^0(?:px)?$/.test(rule.style.getPropertyValue('min-inline-size')),
    )).toBe(true);
    expect(docsCss).toMatch(/\.doc-faq-item\s*\{[^}]*scroll-margin-block-start:/);
    expect(docsCss).toMatch(/\.doc-faq-item:target\s*\{[^}]*padding-inline-start:\s*11px[^}]*border-color:\s*var\(--vga-yellow\)[^}]*border-inline-start-width:\s*4px/);

    const coarseBlock = docsCss.match(/@media\s*\(\s*pointer:\s*coarse\s*\)\s*\{([\s\S]*?)\n\}/);
    expect(coarseBlock?.[1]).toContain('.doc-faq-anchor');
    expect(coarseBlock?.[1]).toContain('.doc-footer a');
    expect(coarseBlock?.[1]).toContain('min-block-size: 44px');
    expect(coarseBlock?.[1]).toContain('min-inline-size: 44px');

    const forcedColorsBlock = docsCss.match(/@media\s*\(\s*forced-colors:\s*active\s*\)\s*\{([\s\S]*?)\n\}/);
    const forcedBorderRule = forcedColorsBlock?.[1].match(/([^{]+)\{\s*border-color:\s*CanvasText;\s*\}/);
    expect(forcedBorderRule?.[1]).toContain('.doc-faq-anchor');
    expect(forcedBorderRule?.[1]).toContain('.doc-nav-link[aria-current="page"]');
    expect(forcedBorderRule?.[1]).toContain('.doc-main .doc-cta');
    expect(forcedColorsBlock?.[1]).toMatch(/\.doc-faq-item:target\s*\{[^}]*border-color:\s*Highlight[^}]*outline:\s*2px solid Highlight/);
    expect(forcedColorsBlock?.[1]).toMatch(/\.doc-faq-item:target\s+\.doc-faq-anchor\s*\{[^}]*border-color:\s*Highlight/);

    const appCss = readFileSync('src/App.css', 'utf8');
    const retroDocsRule = appCss.match(/\.retro-docs-link\s*\{([^}]*)\}/);
    expect(retroDocsRule?.[1]).toContain('min-block-size: 24px');
    expect(retroDocsRule?.[1]).toContain('min-inline-size: 24px');
    expect(retroDocsRule?.[1]).toContain('justify-content: center');
    const appCoarseBlock = appCss.match(/@media\s*\(\s*pointer:\s*coarse\s*\)\s*\{([\s\S]*?)\n\}/);
    expect(appCoarseBlock?.[1]).toMatch(/\.retro-docs-link\s*\{[^}]*min-block-size:\s*44px[^}]*min-inline-size:\s*44px/);
  } finally {
    stylesheet.remove();
  }
}

function resolveBuiltFileFromHref(href: string, base: string): string | null {
  if (href.startsWith('https://') || href.startsWith('http://') || href.startsWith('#')) {
    return null;
  }
  const pathOnly = href.split(/[?#]/, 1)[0] ?? '';
  expect(pathOnly.startsWith(base), `Internal link ${href} must start with base ${base}`).toBe(true);
  const rel = pathOnly.slice(base.length).replace(/^\/+/, '');
  if (!rel) return 'index.html';
  if (rel.endsWith('/')) return `${rel}index.html`;
  return `${rel}/index.html`;
}

function expectAllInternalLinksExist(docs: BuiltFileMap, base: string) {
  for (const [fileName, doc] of docs.entries()) {
    const links = [...doc.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') ?? '');
    for (const href of links) {
      const targetFile = resolveBuiltFileFromHref(href, base);
      if (targetFile !== null) {
        expect(docs.has(targetFile), `${fileName} links to missing built document ${targetFile} (href=${href})`).toBe(true);
      }
    }
  }
}

function expectBilingualSkipLink(doc: Document) {
  const firstLink = doc.body.querySelector('a[href]');
  expect(firstLink?.getAttribute('href')).toBe('#main-content');
  expect(firstLink?.classList.contains('skip-link')).toBe(true);
  expect(firstLink?.textContent).toContain(en.skip_to_content);
  expect(firstLink?.querySelector('[lang="fr"]')?.textContent).toBe(fr.skip_to_content);
  expect(doc.querySelector('main#main-content')?.getAttribute('tabindex')).toBe('-1');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readJsonLdGraph(doc: Document): Record<string, unknown>[] {
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
  expect(scripts).toHaveLength(1);
  const schema: unknown = JSON.parse(scripts[0]?.textContent ?? '');
  if (!isRecord(schema) || !Array.isArray(schema['@graph'])) {
    throw new Error('Missing schema @graph');
  }
  expect(schema['@context']).toBe('https://schema.org');
  return (schema['@graph'] as unknown[]).filter(isRecord);
}

function expectHreflangReciprocity(docs: BuiltFileMap) {
  const pairs: ReadonlyArray<readonly [string, string, string, string]> = [
    ['index.html', 'fr/index.html', root, `${root}fr/`],
    ['guide/index.html', 'fr/guide/index.html', `${root}guide/`, `${root}fr/guide/`],
    ['weapons/index.html', 'fr/weapons/index.html', `${root}weapons/`, `${root}fr/weapons/`],
    ['faq/index.html', 'fr/faq/index.html', `${root}faq/`, `${root}fr/faq/`],
  ];
  for (const [enFile, frFile, enUrl, frUrl] of pairs) {
    for (const file of [enFile, frFile]) {
      const doc = docs.get(file)!;
      const alts = [...doc.querySelectorAll('link[rel="alternate"][hreflang]')].map((el) => [
        el.getAttribute('hreflang'),
        el.getAttribute('href'),
      ]);
      expect(alts).toEqual([
        ['en', enUrl],
        ['fr', frUrl],
        ['x-default', enUrl],
      ]);
    }
  }
}

describe('static client documents', () => {
  it('keeps the revealed skip link out of the page flow on focus and activation', () => {
    const sheet = document.createElement('style');
    // Simulate pointer activation and non-keyboard focus independently in jsdom.
    sheet.textContent = readFileSync('public/docs.css', 'utf8')
      .replaceAll(':focus-visible', '[data-focus-visible]')
      .replaceAll(':focus-within', '[data-focus]')
      .replaceAll(':focus', '[data-focus]')
      .replaceAll(':active', '[data-active]');
    const link = document.createElement('a');
    link.href = '#main-content';
    link.className = 'skip-link visually-hidden';
    document.head.append(sheet);
    document.body.append(link);
    try {
      expect(getComputedStyle(link).position).toBe('absolute');
      link.setAttribute('data-focus', '');
      expect(getComputedStyle(link).position).toBe('fixed');
      link.removeAttribute('data-focus');
      link.setAttribute('data-active', '');
      expect(getComputedStyle(link).position).toBe('fixed');
    } finally {
      link.remove();
      sheet.remove();
    }
  });

  it('uses the button foreground on hover while keeping ordinary documentation links distinct', () => {
    const sheet = document.createElement('style');
    // jsdom has no pointer. An attribute stands in for :hover with identical specificity.
    sheet.textContent = readFileSync('public/docs.css', 'utf8').replaceAll(':hover', '[data-hover]');
    const main = document.createElement('main');
    main.className = 'doc-main';
    main.innerHTML = '<a class="doc-cta" href="/">Play</a><a href="/faq/">FAQ</a>';
    document.head.append(sheet);
    document.body.append(main);
    try {
      const [play, link] = main.querySelectorAll('a');
      expect(getComputedStyle(play).color).toBe('var(--vga-green)');
      play.setAttribute('data-hover', '');
      link.setAttribute('data-hover', '');
      expect(getComputedStyle(play).color).toBe('var(--vga-black)');
      expect(getComputedStyle(link).color).toBe('var(--vga-yellow)');
    } finally {
      main.remove();
      sheet.remove();
    }
  });
  it('keeps stable FAQ entry ids fixed and independent of localized question text', () => {
    const enFaq = getFaqContent('en');
    const frFaq = getFaqContent('fr');
    const enIds = enFaq.entries.map((entry) => entry.id);
    const frIds = frFaq.entries.map((entry) => entry.id);
    expect(enIds).toEqual([...FAQ_ENTRY_IDS]);
    expect(frIds).toEqual(enIds);
    expect(new Set(enIds).size).toBe(FAQ_ENTRY_IDS.length);
    for (const id of enIds) {
      expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(id).not.toBe('main-content');
      expect(id).not.toBe('faq');
    }
    // Every id is an explicit English canonical slug, never derived from the localized question wording.
    for (let idx = 0; idx < enFaq.entries.length; idx += 1) {
      expect(frFaq.entries[idx].question).not.toBe(enFaq.entries[idx].question);
      expect(frFaq.entries[idx].id).toBe(enFaq.entries[idx].id);
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it('builds all ten official documents with reciprocal hreflang, localized graphs, and source-derived facts', async () => {
    vi.stubEnv('VITE_HOTSEAT_ONLY', 'false');
    vi.stubEnv('VITE_API_BASE', 'https://api.example.test');
    const { docs, assetNames, chunks, assets } = await buildDocuments('production', '/');
    expectOkTurnLoadsSimpleSolver(chunks);
    expectAdvisorWorkerSelfContained(chunks, assets);
    for (const chunk of chunks) {
      expect(chunk.code).not.toContain('devDependencies');
      expect(chunk.code).not.toContain('allowScripts');
    }
    for (const fileName of DOC_FILES) {
      expect(assetNames.has(fileName)).toBe(true);
    }

    const menuEn = docs.get('index.html')!;
    const menuFr = docs.get('fr/index.html')!;
    const guideEn = docs.get('guide/index.html')!;
    const guideFr = docs.get('fr/guide/index.html')!;
    expect(guideEn.body.textContent).toMatch(/without a touchscreen[^.]*arrow keys[^.]*angle and power/i);
    expect(guideEn.body.textContent).not.toMatch(/every action works with keyboard, mouse, or touch/i);
    const weaponsEn = docs.get('weapons/index.html')!;
    const weaponsFr = docs.get('fr/weapons/index.html')!;
    const faqEn = docs.get('faq/index.html')!;
    const faqFr = docs.get('fr/faq/index.html')!;
    const contact = docs.get('contact/index.html')!;
    const notFound = docs.get('404.html')!;

    expectHead(menuEn, 'en', en.seo_title, en.seo_description, null, root);
    expectHead(menuFr, 'fr', fr.seo_title, fr.seo_description, null, `${root}fr/`);
    expectHead(guideEn, 'en', "Player Guide | Bestter's TankWars", guideEn.querySelector('meta[name="description"]')!.getAttribute('content')!, null, `${root}guide/`);
    expectHead(guideFr, 'fr', "Guide du joueur | Bestter's TankWars", guideFr.querySelector('meta[name="description"]')!.getAttribute('content')!, null, `${root}fr/guide/`);
    expectHead(weaponsEn, 'en', "Weapons & Shop | Bestter's TankWars", weaponsEn.querySelector('meta[name="description"]')!.getAttribute('content')!, null, `${root}weapons/`);
    expectHead(weaponsFr, 'fr', "Armes et boutique | Bestter's TankWars", weaponsFr.querySelector('meta[name="description"]')!.getAttribute('content')!, null, `${root}fr/weapons/`);
    expectHead(faqEn, 'en', "Frequently Asked Questions (FAQ) | Bestter's TankWars", faqEn.querySelector('meta[name="description"]')!.getAttribute('content')!, null, `${root}faq/`);
    expectHead(faqFr, 'fr', "Foire aux questions (FAQ) | Bestter's TankWars", faqFr.querySelector('meta[name="description"]')!.getAttribute('content')!, null, `${root}fr/faq/`);
    expectHead(contact, 'en', en.contact_seo_title, en.contact_description, 'noindex, nofollow', null);
    expectHead(notFound, 'en', "404 — Page Not Found / Page introuvable | Bestter's TankWars", notFound.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', null);

    expectAppAssets(menuEn, menuEn, '/');
    expectAppAssets(menuFr, menuEn, '/');
    expectAppAssets(contact, menuEn, '/');
    expectResolvedManifest(`${root}manifest.json`, root);
    for (const doc of [guideEn, guideFr, weaponsEn, weaponsFr, faqEn, faqFr]) {
      expectDocAssets(doc, '/', true);
    }
    expectCoarseTouchTargets(guideEn, faqEn);
    expectDocAssets(notFound, '/', false);

    expectHreflangReciprocity(docs);
    expectAllInternalLinksExist(docs, '/');
    expect(contact.querySelectorAll('link[rel="alternate"][hreflang]')).toHaveLength(0);
    expect(notFound.querySelectorAll('link[rel="alternate"][hreflang]')).toHaveLength(0);

    // Home EN facts + #495 JSON-LD graph
    const overviewEn = menuEn.querySelector('main')!;
    expect(overviewEn.querySelector('h1')?.textContent).toBe("Bestter's TankWars");
    for (const fact of [
      'free, turn-based artillery game', 'No account is required', 'English or French', 'desktop or mobile',
      'progressive web app (PWA)', 'MIT license', 'two to four slots', 'solo against AI', 'share one device',
      'online room by invitation', 'Missile, Grenade, Cluster Bomb, Driller, Bullet, Bulldozer, Baby Nuke, and Thermonuclear Bomb',
      'DIRT, ROCK, and SOFT', 'Only Baby Nuke and Thermonuclear Bomb can dig through rock',
      'Simple, OK, Sniper, and Expert', 'Shot Advisor', 'JavaScript is required to play',
    ]) expect(overviewEn.textContent).toContain(fact);
    expect(overviewEn.querySelector(`a[href="${repoUrl}#controls"]`)).not.toBeNull();
    expect(overviewEn.querySelector('a[href="/guide/"]')).not.toBeNull();
    expect(overviewEn.querySelector('a[href="/weapons/"]')).not.toBeNull();
    expect(overviewEn.querySelector('a[href="/faq/"]')).not.toBeNull();
    expect(overviewEn.querySelector('a[href="/fr/"]')).not.toBeNull();

    // Home FR share cards + localized JSON-LD graph
    expect(menuFr.querySelector('meta[property="og:url"]')?.getAttribute('content')).toBe(`${root}fr/`);
    expect(menuFr.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(fr.seo_title);
    expect(menuFr.querySelector('meta[property="og:description"]')?.getAttribute('content')).toBe(fr.seo_description);
    expect(menuFr.querySelector('main a[href="/fr/guide/"]')).not.toBeNull();
    expect(menuFr.querySelector('main a[href="/fr/weapons/"]')).not.toBeNull();
    expect(menuFr.querySelector('main a[href="/fr/faq/"]')).not.toBeNull();
    expect(menuFr.querySelector('main nav a[hreflang="en"]')?.getAttribute('href')).toBe('/?lng=en');

    const enHomeNodes = readJsonLdGraph(menuEn);
    expect(enHomeNodes.find((node) => node['@id'] === gameId)).toEqual({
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
      image: `${root}og-preview.png`,
      author: { '@type': 'Person', name: 'Martin Labelle', url: 'https://github.com/bestter' },
      sameAs: [repoUrl],
    });
    expect(enHomeNodes.find((node) => node['@type'] === 'SoftwareSourceCode')).toMatchObject({
      codeRepository: { '@id': repoUrl },
      targetProduct: { '@id': gameId },
    });

    const frHomeNodes = readJsonLdGraph(menuFr);
    expect(frHomeNodes.find((node) => node['@id'] === gameId)).toMatchObject({
      '@id': gameId,
      '@type': ['VideoGame', 'WebApplication'],
      url: `${root}fr/`,
      name: "Bestter's TankWars",
      description: fr.seo_description,
      inLanguage: 'fr',
      image: `${root}og-preview.png`,
      softwareVersion: version,
    });
    expect(frHomeNodes.find((node) => node['@type'] === 'SoftwareSourceCode')).toMatchObject({
      codeRepository: { '@id': repoUrl },
      targetProduct: { '@id': gameId },
    });

    // Guide EN & FR: HowTo + BreadcrumbList + visible constants
    for (const [doc, lang, expectedObjectives] of [
      [guideEn, 'en', [en.advisor_profit, en.advisor_survival]],
      [guideFr, 'fr', [fr.advisor_profit, fr.advisor_survival]],
    ] as const) {
      const text = doc.querySelector('main')?.textContent ?? '';
      expect(text).toContain(lang === 'fr' ? 'Espace pour tirer' : 'Space fires');
      expect(text).not.toMatch(/Espace ou Entrée|Space or Enter/);
      expect(text).toContain(lang === 'fr'
        ? 'Appuyez une fois pour changer d’arme ou tirer.'
        : 'Tap once to switch weapons or fire.');
      for (const material of Object.values(TERRAIN_MATERIAL)) {
        expect(text).toContain(material);
      }
      for (const obj of expectedObjectives) {
        expect(text).toContain(obj);
      }
      for (const ai of [en.ai_name_simple, en.ai_name_ok, en.ai_name_sniper, en.ai_name_expert]) {
        expect(text).toContain(ai);
      }
      // Unified gust-v4 rules (#517 + #494) and online reserved-name summary (#491)
      expect(text).toContain(String(MAX_BASE_WIND_SPEED));
      expect(text).toContain(String(GUST_V4_MIN_SPEED));
      expect(text).toContain(String(GUST_V4_MAX_SPEED));
      expect(text).toContain(String(GUST_V4_MAX_REPEAT_SPEED));
      for (const band of GUST_V4_BANDS) {
        expect(text).toContain(`${band.min}–${band.max}`);
      }
      const calmChancePercent = Math.round(CALM_CHANCE * 100);
      const gustRepeatChancePercent = Math.round(GUST_REPEAT_CHANCE * 100);
      const gustBannerSecondsEn = String(GUST_ANNOUNCEMENT_DURATION_MS / 1000);
      const gustBannerSecondsFr = gustBannerSecondsEn.replace('.', ',');
      const gustLockSeconds = String(GUST_ANNOUNCEMENT_LOCK_MS / 1000);
      const step3Text = doc.querySelectorAll('ol.doc-steps li')[2]?.textContent ?? '';
      if (lang === 'fr') {
        expect(step3Text).toMatch(/local comme en ligne/i);
        expect(step3Text).toMatch(/dès le départ et à toute hauteur/i);
        expect(step3Text).toMatch(/direction et sa plage de force/i);
        expect(step3Text).toMatch(/lisez ensemble le vent de base et la bourrasque/i);
        expect(text).toContain('Vent de base et bourrasques');
        expect(text).toContain('gust-v4');
        expect(text).toContain(`${calmChancePercent} %`);
        expect(text).toContain(`${gustRepeatChancePercent} %`);
        expect(text).toContain(`jusqu’à ${gustBannerSecondsFr} s`);
        expect(text).toMatch(/disparaît plus tôt dès que le jeu accepte le lancement du premier tir, avant l’impact/i);
        expect(text).not.toMatch(/dès la résolution du premier tir/i);
        expect(text).toContain(`${gustLockSeconds} s`);
        expect(text).toMatch(/sillage.*jaune.*cyan/i);
        expect(text).toMatch(/auto-dégât/i);
        expect(text).toMatch(/nom unique réservé pour la durée de la salle/i);
      } else {
        expect(step3Text).toMatch(/local and online/i);
        expect(step3Text).toMatch(/from launch at any height/i);
        expect(step3Text).toMatch(/direction and strength band/i);
        expect(step3Text).toMatch(/read base wind and the cycle gust together/i);
        expect(text).toContain('Base wind and gusts');
        expect(text).toContain('gust-v4');
        expect(text).toContain(`${calmChancePercent}%`);
        expect(text).toContain(`${gustRepeatChancePercent}%`);
        expect(text).toContain(`up to ${gustBannerSecondsEn} s`);
        expect(text).toMatch(/disappearing earlier as soon as the game accepts the launch of the first shot, before impact/i);
        expect(text).not.toMatch(/as soon as the first shot resolves/i);
        expect(text).toContain(`${gustLockSeconds} s`);
        expect(text).toMatch(/trail.*yellow.*cyan/i);
        expect(text).toMatch(/zero self-damage earnings/i);
        expect(text).toMatch(/unique name reserved for the lifetime of the room/i);
      }
      const nodes = readJsonLdGraph(doc);
      const howTo = nodes.find((n) => n['@type'] === 'HowTo');
      expect(howTo?.inLanguage).toBe(lang);
      expect(String(howTo?.url ?? '')).not.toContain('#');
      expect(doc.querySelector('link[rel="canonical"]')?.getAttribute('href')).not.toContain('#');
      expect(doc.querySelector('meta[property="og:url"]')?.getAttribute('content')).not.toContain('#');
      const visibleSteps = [...doc.querySelectorAll('ol.doc-steps li')].map((li) => li.textContent ?? '');
      const jsonSteps = (howTo?.step as Record<string, unknown>[]) ?? [];
      expect(jsonSteps.length).toBe(visibleSteps.length);
      jsonSteps.forEach((step, idx) => {
        expect(visibleSteps[idx]).toContain(String(step.name));
        expect(visibleSteps[idx]).toContain(String(step.text));
      });
      expect(nodes.find((n) => n['@type'] === 'BreadcrumbList')).toBeDefined();
    }

    // Weapons EN & FR: native table headers at every width, weapons, equipment and ItemList
    for (const [doc, lang, locale] of [
      [weaponsEn, 'en', en],
      [weaponsFr, 'fr', fr],
    ] as const) {
      const table = doc.querySelector<HTMLTableElement>('table.doc-table')!;
      expect(table.querySelector('caption')?.textContent).toBeTruthy();
      expect(table.querySelectorAll('thead th[scope="col"]')).toHaveLength(5);
      expectScrollableNativeTable(table);
      const rows = [...table.querySelectorAll('tbody tr')];
      expect(rows).toHaveLength(8);
      for (const row of rows) {
        expect(row.querySelector('th[scope="row"]')).not.toBeNull();
        expect(row.querySelectorAll('td')).toHaveLength(4);
      }
      const text = doc.querySelector('main')?.textContent ?? '';
      for (const id of SHOP_WEAPON_IDS) {
        expect(text).toContain(locale.weapons[id]);
        expect(text).toContain(String(WEAPON_REGISTRY[id].damage));
        expect(text).toContain(String(WEAPON_REGISTRY[id].blastRadius));
        expect(text).toContain(String(WEAPON_REGISTRY[id].price));
        const policy = getShopPolicy(id);
        if (Number.isFinite(policy.maxStock)) {
          expect(text).toContain(String(policy.maxStock));
        }
      }
      expect(text).toContain(String(CLUSTER_SUBMUNITION_COUNT));
      expect(text).toContain(String(THERMONUCLEAR_INSTANT_KILL_RADIUS));
      expect(text).toContain(String(REINFORCED_SHIELD_PRICE));
      expect(text).toContain(String(ADVISOR_TOKEN_PRICE));
      expect(text).toContain(String(ADVISOR_TOKEN_MAX_STOCK));

      // Verify shield rules match engine logic (initial 40, reinforced 160, survivor carry-over > 40)
      const standardShield = standardShieldCapacity({ maxHealth: 100, maxShield: 40 });
      const reinforcedShield = reinforcedShieldCapacity(standardShield);
      const survivorCarry = shieldAtRoundStart(
        { id: 't', position: { x: 0, y: 0 }, angle: 45, power: 50, health: 100, maxHealth: 100, shield: 115, maxShield: 40, isDead: false, currentWeapon: 'MISSILE', color: '#FFFFFF' },
        false,
        true,
      );
      expect(survivorCarry).toBe(115);
      expect(text).not.toContain(lang === 'fr'
        ? `un bouclier standard de ${standardShield} points au début de chaque manche`
        : `starts each round with 100 HP and a ${standardShield}-point standard shield`);
      expect(text).toContain(String(standardShield));
      expect(text).toContain(String(reinforcedShield));
      expect(text).toMatch(lang === 'fr'
        ? new RegExp(`survécu avec plus de ${standardShield} points`)
        : new RegExp(`survived with more than ${standardShield} points`));

      const nodes = readJsonLdGraph(doc);
      const itemList = nodes.find((n) => n['@type'] === 'ItemList');
      expect(itemList?.inLanguage).toBe(lang);
      const elements = (itemList?.itemListElement as Record<string, unknown>[]) ?? [];
      expect(elements).toHaveLength(10);
      expect(elements[0]?.name).toBe(locale.weapons.MISSILE);
      const reboundLimit = lang === 'fr'
        ? `jusqu’à ${GRENADE_MAX_BOUNCES - 1} rebonds`
        : `up to ${GRENADE_MAX_BOUNCES - 1} bounces`;
      const grenade = rows.find(row => row.querySelector('th')?.textContent === locale.weapons.GRENADE);
      expect(grenade?.lastElementChild?.textContent).toContain(reboundLimit);
      expect(elements.find(item => item.name === locale.weapons.GRENADE)?.description).toContain(reboundLimit);

      const bullet = rows.find(row => row.querySelector('th')?.textContent === locale.weapons.BULLET);
      const bulletDescription = elements.find(item => item.name === locale.weapons.BULLET)?.description;
      const damageLabel = lang === 'fr' ? 'Dégâts de base' : 'Base damage';
      const baseDamage = WEAPON_REGISTRY.BULLET.damage;
      const damageValues = `${baseDamage} (${baseDamage * 3} direct)`;
      const terrainRule = lang === 'fr'
        ? 'Sur la roche, le jeu applique le bonus de terrain avant de tripler les dégâts.'
        : 'On rock, the game applies the terrain bonus before tripling the damage.';
      expect(table.querySelectorAll('thead th')[1]?.textContent).toBe(damageLabel);
      expect(bullet?.querySelector('td')?.textContent).toBe(damageValues);
      expect(bullet?.lastElementChild?.textContent).toContain(terrainRule);
      expect(bulletDescription).toContain(`${damageLabel}: ${damageValues}`);
      expect(bulletDescription).toContain(terrainRule);

      expect(elements[8]?.name).toBe(locale.shop_shield_name);
      expect(elements[9]?.name).toBe(locale.shop_advisor_token_name);
      expect(nodes.find((n) => n['@type'] === 'BreadcrumbList')).toBeDefined();
    }

    // FAQ EN & FR: 8-12 questions matching FAQPage JSON-LD + BreadcrumbList + stable anchors & reserved names (#491)
    const faqIdsByLang: Record<'en' | 'fr', string[]> = { en: [], fr: [] };
    for (const [doc, lang] of [
      [faqEn, 'en'],
      [faqFr, 'fr'],
    ] as const) {
      const items = [...doc.querySelectorAll('article.doc-faq-item')];
      expect(items).toHaveLength(FAQ_ENTRY_IDS.length);
      const allDocIds = [...doc.querySelectorAll('[id]')].map((el) => el.id);
      expect(new Set(allDocIds).size).toBe(allDocIds.length);
      const itemIds = items.map((item) => item.id);
      faqIdsByLang[lang] = itemIds;
      expect(itemIds).toEqual([...FAQ_ENTRY_IDS]);
      for (const id of itemIds) {
        expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        expect(id).not.toBe('main-content');
        expect(id).not.toBe('faq');
      }

      const offlineItem = doc.querySelector('article#offline.doc-faq-item');
      const offlineAnswer = offlineItem?.querySelector('p')?.textContent;
      expect(offlineAnswer).toContain(lang === 'fr'
        ? 'faites aussi jouer un tour au profil OK'
        : 'also let the OK profile take a turn');
      expect(offlineAnswer).toMatch(lang === 'fr'
        ? /conseiller de tir.*suggestion.*en ligne/i
        : /Shot Advisor.*suggestion.*while online/i);
      expect(offlineAnswer).toMatch(lang === 'fr'
        ? /version en cache.*jamais ouverte/i
        : /cached version offline.*never opened/i);
      expect(offlineAnswer).toMatch(lang === 'fr'
        ? /pages absentes du cache.*nécessitent une connexion/i
        : /uncached pages.*require a connection/i);

      const reservedItem = doc.querySelector('article#reserved-names.doc-faq-item');
      expect(reservedItem).not.toBeNull();
      const reservedAnswer = reservedItem?.querySelector('p')?.textContent ?? '';
      expect(isReservedPlayerName('😀'.repeat(8))).toBe(true);
      expect(getPlayerNameIssue('😀'.repeat(9))).toBe('TOO_LONG');
      expect(reservedAnswer).toContain(String(PLAYER_NAME_MAX_LENGTH));
      if (lang === 'fr') {
        expect(reservedAnswer).toContain(`${PLAYER_NAME_MAX_LENGTH} unités UTF-16`);
        expect(reservedAnswer).not.toContain(`${PLAYER_NAME_MAX_LENGTH} caractères`);
        expect(reservedAnswer).toMatch(/8 émojis 😀 respectent la limite, tandis que 9 la dépassent/i);
        expect(reservedAnswer).toMatch(/jusqu’à la fin de la salle/i);
        expect(reservedAnswer).toMatch(/sans faire perdre l’invitation/i);
        expect(reservedAnswer).toMatch(/nom libre modifiable/i);
        expect(reservedAnswer).toMatch(/ni compte permanent ni profil global/i);
        expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toMatch(/noms réservés/i);
      } else {
        expect(reservedAnswer).toContain(`${PLAYER_NAME_MAX_LENGTH} UTF-16 code units`);
        expect(reservedAnswer).not.toContain(`${PLAYER_NAME_MAX_LENGTH} characters`);
        expect(reservedAnswer).toMatch(/8 😀 emojis fit within the limit, while 9 exceed it/i);
        expect(reservedAnswer).toMatch(/until the room ends/i);
        expect(reservedAnswer).toMatch(/without losing the invitation/i);
        expect(reservedAnswer).toMatch(/editable free name/i);
        expect(reservedAnswer).toMatch(/no permanent account or global profile/i);
        expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')).toMatch(/reserved seat names/i);
      }

      expect(items.length).toBeGreaterThanOrEqual(8);
      expect(items.length).toBeLessThanOrEqual(12);
      expect(doc.querySelector('main')?.textContent).toContain('Kenneth Morse');
      expect(doc.querySelector('main')?.textContent).toContain('Scorched Earth');

      const nodes = readJsonLdGraph(doc);
      const faqPage = nodes.find((n) => n['@type'] === 'FAQPage');
      expect(faqPage?.inLanguage).toBe(lang);
      expect(String(faqPage?.url ?? '')).not.toContain('#');
      expect(doc.querySelector('link[rel="canonical"]')?.getAttribute('href')).not.toContain('#');
      expect(doc.querySelector('meta[property="og:url"]')?.getAttribute('content')).not.toContain('#');
      const mainEntity = (faqPage?.mainEntity as Record<string, unknown>[]) ?? [];
      expect(mainEntity).toHaveLength(items.length);
      const expectedPrefix = lang === 'fr' ? 'Lien direct vers : ' : 'Direct link to: ';
      mainEntity.forEach((qa, idx) => {
        const item = items[idx];
        const heading = item.querySelector('h2')!;
        expect(heading.textContent).toBe(qa.name);
        expect(heading.querySelector('a')).toBeNull();
        expect(heading.textContent).not.toContain('#');
        const anchor = item.querySelector<HTMLAnchorElement>(':scope > .doc-faq-header > a.doc-faq-anchor');
        expect(anchor).not.toBeNull();
        expect(anchor!.getAttribute('href')).toBe(`#${item.id}`);
        expect(anchor!.textContent).toBe('#');
        expect(anchor!.getAttribute('aria-label')).toBe(`${expectedPrefix}${String(qa.name)}`);
        const accepted = qa.acceptedAnswer as Record<string, unknown>;
        expect(item.querySelector('p')?.textContent).toBe(accepted.text);
      });
      expect(nodes.find((n) => n['@type'] === 'BreadcrumbList')).toBeDefined();
      expect(doc.querySelectorAll('.doc-footer span[aria-hidden="true"]')).toHaveLength(3);
      expect(doc.querySelector('.doc-footer')?.innerHTML).not.toMatch(/<\/a>\s*·\s*<a/);
    }
    expect(faqIdsByLang.fr).toEqual(faqIdsByLang.en);

    expect(menuEn.querySelectorAll('main nav span[aria-hidden="true"]')).toHaveLength(3);
    expect(menuFr.querySelectorAll('main nav span[aria-hidden="true"]')).toHaveLength(3);
    expect(menuEn.querySelector('main nav')?.innerHTML).not.toMatch(/<\/a>\s*·\s*<a/);
    expect(menuFr.querySelector('main nav')?.innerHTML).not.toMatch(/<\/a>\s*·\s*<a/);

    expectGuidePlayLinks(guideFr, 'fr', root);
    expectGuidePlayLinks(guideEn, 'en', root);

    // Contact & 404
    expectBilingualSkipLink(notFound);
    expect(contact.querySelector('main h1')?.textContent).toBe("Contact Bestter's TankWars");
    expect(contact.querySelector('main')?.textContent).toContain('JavaScript is required to use the contact form');
    expect(contact.querySelector('script[type="application/ld+json"]')).toBeNull();
    expect(notFound.querySelector('script[type="application/ld+json"]')).toBeNull();
    expect(notFound.querySelector('a.doc-brand[href="/"]')).not.toBeNull();
    expect(notFound.querySelector('a.doc-cta[href="/?lng=en"][hreflang="en"]')?.textContent).toBe('Play TankWars (English)');
    expect(notFound.querySelector('a.doc-nav-link[href="/?lng=en"][hreflang="en"]')?.textContent).toBe('Play (EN)');
    expect(notFound.querySelector('a.doc-cta[href="/fr/"][hreflang="fr"]')?.textContent).toBe('Jouer à TankWars (Français)');
    expect(notFound.querySelector('a[href="/guide/"]')).not.toBeNull();
    expect(notFound.querySelector('a[href="/fr/guide/"]')).not.toBeNull();
  }, 45_000);

  it('links to official Contact and multiplayer while keeping local play on the hotseat-only staging build', async () => {
    vi.stubEnv('VITE_HOTSEAT_ONLY', 'true');
    vi.stubEnv('VITE_API_BASE', '');
    const { docs } = await buildDocuments('production', '/TankWars/');
    const staging = 'https://staging.example/TankWars/';
    expectGuidePlayLinks(docs.get('guide/index.html')!, 'en', staging);
    expectGuidePlayLinks(docs.get('fr/guide/index.html')!, 'fr', staging);
    for (const lang of ['en', 'fr']) {
      for (const slug of ['guide', 'weapons', 'faq']) {
        const doc = docs.get(`${lang === 'fr' ? 'fr/' : ''}${slug}/index.html`)!;
        const contact = doc.querySelector('.doc-footer a[href*="contact/"]');
        expect(contact?.getAttribute('href')).toBe(`${root}contact/?lng=${lang}`);
      }
    }
  }, 45_000);

  it('builds non-indexable mirror documents with project-scoped shared assets and official canonicals', async () => {
    vi.stubEnv('VITE_HOTSEAT_ONLY', 'true');
    vi.stubEnv('VITE_API_BASE', '');
    const { docs } = await buildDocuments('github-pages', '/TankWars/');

    const menuEn = docs.get('index.html')!;
    const menuFr = docs.get('fr/index.html')!;
    const guideEn = docs.get('guide/index.html')!;
    const guideFr = docs.get('fr/guide/index.html')!;
    const weaponsEn = docs.get('weapons/index.html')!;
    const weaponsFr = docs.get('fr/weapons/index.html')!;
    const faqEn = docs.get('faq/index.html')!;
    const faqFr = docs.get('fr/faq/index.html')!;
    const contact = docs.get('contact/index.html')!;
    const notFound = docs.get('404.html')!;

    expectHead(menuEn, 'en', en.seo_title, en.seo_mirror_description, 'noindex, follow', root);
    expectHead(menuFr, 'fr', fr.seo_title, fr.seo_mirror_description, 'noindex, follow', `${root}fr/`);
    expectHead(guideEn, 'en', guideEn.title, guideEn.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', `${root}guide/`);
    expectHead(guideFr, 'fr', guideFr.title, guideFr.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', `${root}fr/guide/`);
    expectHead(weaponsEn, 'en', weaponsEn.title, weaponsEn.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', `${root}weapons/`);
    expectHead(weaponsFr, 'fr', weaponsFr.title, weaponsFr.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', `${root}fr/weapons/`);
    expectHead(faqEn, 'en', faqEn.title, faqEn.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', `${root}faq/`);
    expectHead(faqFr, 'fr', faqFr.title, faqFr.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', `${root}fr/faq/`);
    expectHead(contact, 'en', en.contact_seo_title, en.contact_description, 'noindex, follow', root);
    expectHead(notFound, 'en', notFound.title, notFound.querySelector('meta[name="description"]')!.getAttribute('content')!, 'noindex, follow', null);

    expectAppAssets(menuEn, menuEn, '/TankWars/');
    expectAppAssets(menuFr, menuEn, '/TankWars/');
    expectAppAssets(contact, menuEn, '/TankWars/');
    const mirrorRoot = 'https://bestter.github.io/TankWars/';
    expectGuidePlayLinks(guideFr, 'fr', mirrorRoot);
    expectGuidePlayLinks(guideEn, 'en', mirrorRoot);
    expectResolvedManifest(`${mirrorRoot}manifest.json`, mirrorRoot);
    for (const doc of [guideEn, guideFr, weaponsEn, weaponsFr, faqEn, faqFr, notFound]) {
      expectDocAssets(doc, '/TankWars/', false);
    }

    expectAllInternalLinksExist(docs, '/TankWars/');
    expect(menuFr.querySelector('main nav a[hreflang="en"]')?.getAttribute('href')).toBe('/TankWars/?lng=en');
    expectBilingualSkipLink(notFound);
    expect(menuEn.querySelector('main')?.textContent).toContain('Play locally on this mirror');
    expect(menuEn.querySelector(`main a[href="${root}"]`)).not.toBeNull();
    expect(contact.querySelector('main')?.textContent).toContain('The contact form is on the official site');
    expect(contact.querySelector('main a')?.getAttribute('href')).toBe(`${root}contact/`);
    expect(notFound.querySelector('a.doc-brand[href="/TankWars/"]')).not.toBeNull();
    expect(notFound.querySelector('a.doc-cta[href="/TankWars/?lng=en"][hreflang="en"]')?.textContent).toBe('Play TankWars (English)');
    expect(notFound.querySelector('a.doc-nav-link[href="/TankWars/?lng=en"][hreflang="en"]')?.textContent).toBe('Play (EN)');
    expect(notFound.querySelector('a.doc-cta[href="/TankWars/fr/"][hreflang="fr"]')?.textContent).toBe('Jouer à TankWars (Français)');
    expect(notFound.querySelector('a[href="/TankWars/guide/"]')).not.toBeNull();
    expect(notFound.querySelector('a[href="/TankWars/fr/guide/"]')).not.toBeNull();

    for (const doc of docs.values()) {
      expect(doc.querySelector('script[type="application/ld+json"]')).toBeNull();
      expect(doc.querySelectorAll('link[rel="alternate"][hreflang]')).toHaveLength(0);
    }
  }, 45_000);
});
