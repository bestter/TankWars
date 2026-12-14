// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, cleanup } from '@testing-library/react';
import { expectShareCard } from '../../__tests__/expectShareCard';
import { SEO } from '../SEO';
import { renderContactDocument, renderHomeDocument } from '../../staticSite/render';
import i18n from '../../i18n';
import en from '../../locales/en.json';
import fr from '../../locales/fr.json';
import indexHtml from '../../../index.html?raw';
import robotsText from '../../../public/robots.txt?raw';
import sitemapXml from '../../../public/sitemap.xml?raw';

const officialHome = 'https://tankwars-game.com/';
const officialFrHome = 'https://tankwars-game.com/fr/';
const descriptionSelector = 'meta[name="description"]';
const canonicalSelector = 'link[rel="canonical"]';
const alternateSelector = 'link[rel~="alternate" i][hreflang]';
const robotsSelector = 'meta[name="robots"]';
const shareSelector = 'meta[property^="og:"], meta[name^="twitter:"]';
const graphSelector = 'script[type="application/ld+json"]';

function pageMetadata(head: HTMLHeadElement) {
  return {
    cards: [...head.querySelectorAll<HTMLMetaElement>(shareSelector)].map(tag => [
      tag.getAttribute('property') ?? tag.name, tag.content,
    ]).sort(([a], [b]) => a.localeCompare(b)),
    graphs: [...head.querySelectorAll(graphSelector)].map((tag): unknown => JSON.parse(tag.textContent ?? '')),
  };
}

describe('static SEO metadata', () => {
  it('publishes the description, canonical URL and share card in the initial HTML', () => {
    const html = new DOMParser().parseFromString(indexHtml, 'text/html');
    const sitemap = new DOMParser().parseFromString(sitemapXml, 'application/xml');

    expect(sitemap.querySelector('parsererror')).toBeNull();
    const descriptions = html.head.querySelectorAll<HTMLMetaElement>(descriptionSelector);
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]?.content).toBe(en.seo_description);
    expect(html.title).toBe(en.seo_title);
    expect(html.head.querySelector(canonicalSelector)?.getAttribute('href')).toBe(officialHome);
    expect([...html.head.querySelectorAll('link[rel="alternate"][hreflang]')].map(el => [
      el.getAttribute('hreflang'),
      el.getAttribute('href'),
    ])).toEqual([
      ['en', officialHome],
      ['fr', officialFrHome],
      ['x-default', officialHome],
    ]);
    expectShareCard(html.head, 'en', officialHome, en.seo_title, en.seo_description);
    expect(robotsText).toContain(`Sitemap: ${officialHome}sitemap.xml`);
    expect(sitemap.querySelector('loc')?.textContent).toBe(officialHome);
  });

  it('serves a readable game overview and controls link before JavaScript runs', () => {
    const html = new DOMParser().parseFromString(indexHtml, 'text/html');
    const overview = html.querySelector('#root > main');

    expect(html.querySelectorAll('main')).toHaveLength(1);
    expect(overview?.querySelector('h1')?.textContent).toBe("Bestter's TankWars");
    expect(overview?.textContent).toContain('destructible terrain');
    expect(overview?.textContent).toMatch(/JavaScript/i);
    expect(overview?.querySelector('a[href="https://github.com/bestter/TankWars#controls"]')).not.toBeNull();
  });
});

describe('SEO component', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    const html = new DOMParser().parseFromString(indexHtml, 'text/html');
    document.head.append(...html.head.querySelectorAll(`title, ${descriptionSelector}, ${canonicalSelector}, ${alternateSelector}`));
    document.documentElement.lang = html.documentElement.lang;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    document.head.querySelectorAll(`title, ${descriptionSelector}, ${canonicalSelector}, ${alternateSelector}, ${robotsSelector}, ${shareSelector}, ${graphSelector}`).forEach(tag => tag.remove());
    document.documentElement.removeAttribute('lang');
  });

  it.each([false, true])('keeps share cards and structured data consistent across language and contact navigation (mirror: %s)', async (isMirror) => {
    const options = { isMirror, base: isMirror ? '/TankWars/' : '/' };
    vi.stubEnv('MODE', isMirror ? 'github-pages' : 'production');
    const parseHead = (html: string) => new DOMParser().parseFromString(html, 'text/html').head;
    const english = parseHead(renderHomeDocument(indexHtml, 'en', options));
    const french = parseHead(renderHomeDocument(indexHtml, 'fr', options));
    const contact = parseHead(renderContactDocument(indexHtml, options));
    const expectedEnglish = pageMetadata(english);
    const checkHome = (lang: 'en' | 'fr') => {
      const locale = lang === 'fr' ? fr : en;
      expectShareCard(document.head, lang, lang === 'fr' ? officialFrHome : officialHome,
        locale.seo_title, isMirror ? locale.seo_mirror_description : locale.seo_description);
      const graphs = pageMetadata(document.head).graphs;
      expect(graphs).toHaveLength(isMirror ? 0 : 1);
      if (!isMirror) {
        expect(graphs[0]).toMatchObject({
          '@graph': expect.arrayContaining([expect.objectContaining({ image: 'https://tankwars-game.com/og-preview.png' })]),
        });
      }
    };
    document.head.append(...english.querySelectorAll(`${shareSelector}, ${graphSelector}`));

    const { rerender } = render(<SEO page="home" />);
    checkHome('en');
    await act(async () => i18n.changeLanguage('fr'));
    checkHome('fr');
    expect(pageMetadata(document.head)).toEqual(pageMetadata(french));
    rerender(<SEO page="contact" titleKey="contact_seo_title" descriptionKey="contact_description" />);
    expect(pageMetadata(contact)).toEqual({ cards: [], graphs: [] });
    expect(pageMetadata(document.head)).toEqual(pageMetadata(contact));
    await act(async () => i18n.changeLanguage('en'));
    expect(pageMetadata(document.head)).toEqual({ cards: [], graphs: [] });
    rerender(<SEO page="home" />);
    checkHome('en');
    expect(pageMetadata(document.head)).toEqual(expectedEnglish);
  });

  it('creates a localized description when the initial tag is missing', () => {
    document.head.querySelector(descriptionSelector)?.remove();
    render(<SEO page="home" />);
    const descriptions = document.head.querySelectorAll<HTMLMetaElement>(descriptionSelector);
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]?.content).toBe(en.seo_description);
  });

  it('keeps the brand and reuses the initial title and description across EN ↔ FR', async () => {
    const title = document.head.querySelector('title');
    const description = document.head.querySelector(descriptionSelector);
    await i18n.changeLanguage('fr-CA');
    render(<SEO page="home" />);

    function expectLanguage(locale: typeof en, lang: string, expectedCanonical: string) {
      expect(document.title).toBe(locale.seo_title);
      expect(document.title).toContain("Bestter's TankWars");
      expect(document.head.querySelectorAll('title')).toHaveLength(1);
      expect(document.head.querySelector('title')).toBe(title);
      expect(document.head.querySelectorAll(descriptionSelector)).toHaveLength(1);
      expect(document.head.querySelector(descriptionSelector)).toBe(description);
      expect(description?.getAttribute('content')).toBe(locale.seo_description);
      expect(document.documentElement.lang).toBe(lang);
      expect(document.head.querySelectorAll(canonicalSelector)).toHaveLength(1);
      expect(document.head.querySelector(canonicalSelector)?.getAttribute('href')).toBe(expectedCanonical);
      expect([...document.head.querySelectorAll('link[rel="alternate"][hreflang]')].map(el => [
        el.getAttribute('hreflang'),
        el.getAttribute('href'),
      ])).toEqual([
        ['en', officialHome],
        ['fr', officialFrHome],
        ['x-default', officialHome],
      ]);
      expect(document.head.querySelector(robotsSelector)).toBeNull();
    }

    expectLanguage(fr, 'fr', officialFrHome);
    await act(async () => i18n.changeLanguage('en'));
    expectLanguage(en, 'en', officialHome);
    await act(async () => i18n.changeLanguage('fr'));
    expectLanguage(fr, 'fr', officialFrHome);
  });

  it('localizes contact confirmation without dropping its robots directive', async () => {
    const { rerender } = render(<SEO page="contact" titleKey="contact_seo_title" descriptionKey="contact_description" />);
    expect(document.title).toBe(en.contact_seo_title);
    expect(document.head.querySelector(descriptionSelector)?.getAttribute('content')).toBe(en.contact_description);
    expect(document.head.querySelector(canonicalSelector)).toBeNull();
    expect(document.head.querySelectorAll(alternateSelector)).toHaveLength(0);
    const robots = document.head.querySelector(robotsSelector);
    expect(robots?.getAttribute('content')).toBe('noindex, nofollow');

    rerender(
      <SEO page="contact" titleKey="contact_sent_seo_title" descriptionKey="contact_sent_description" />,
    );
    await act(async () => i18n.changeLanguage('fr'));
    expect(document.title).toBe(fr.contact_sent_seo_title);
    expect(document.head.querySelector(descriptionSelector)?.getAttribute('content')).toBe(fr.contact_sent_description);
    expect(document.documentElement.lang).toBe('fr');
    expect(document.head.querySelectorAll(robotsSelector)).toHaveLength(1);
    expect(document.head.querySelector(robotsSelector)).toBe(robots);
    expect(robots?.getAttribute('content')).toBe('noindex, nofollow');
    expect(document.head.querySelector(canonicalSelector)).toBeNull();
    expect(document.head.querySelectorAll(alternateSelector)).toHaveLength(0);
  });

  it('deduplicates head tags, removes alternates, and marks mirror pages as noindex, follow', () => {
    vi.stubEnv('MODE', 'github-pages');
    const duplicateDescription = document.createElement('meta');
    duplicateDescription.name = 'description';
    duplicateDescription.content = 'stale';
    const duplicateCanonical = document.createElement('link');
    duplicateCanonical.rel = 'canonical';
    duplicateCanonical.href = 'https://stale.example/';
    const staleAlt = document.createElement('link');
    staleAlt.rel = 'alternate';
    staleAlt.hreflang = 'en';
    staleAlt.href = officialHome;
    document.head.append(duplicateDescription, duplicateCanonical, staleAlt);

    render(<SEO page="home" />);
    expect(document.head.querySelectorAll(descriptionSelector)).toHaveLength(1);
    expect(document.head.querySelector(descriptionSelector)?.getAttribute('content')).toBe(en.seo_mirror_description);
    expect(document.head.querySelectorAll(canonicalSelector)).toHaveLength(1);
    expect(document.head.querySelector(canonicalSelector)?.getAttribute('href')).toBe(officialHome);
    expect(document.head.querySelectorAll(alternateSelector)).toHaveLength(0);
    expect(document.head.querySelector(robotsSelector)?.getAttribute('content')).toBe('noindex, follow');
  });

  it('reuses and deduplicates case-variant and multi-token head tags', () => {
    document.head.querySelectorAll('meta[name="description" i], link[rel~="canonical" i]').forEach(tag => tag.remove());
    const uppercaseDescription = document.createElement('meta');
    uppercaseDescription.name = 'Description';
    uppercaseDescription.content = 'stale';
    const multiRelCanonical = document.createElement('link');
    multiRelCanonical.rel = 'canonical alternate';
    multiRelCanonical.href = 'https://stale.example/';
    document.head.append(uppercaseDescription, multiRelCanonical);

    render(<SEO page="home" />);
    expect(document.head.querySelectorAll('meta[name="description" i]')).toHaveLength(1);
    expect(document.head.querySelector('meta[name="description" i]')).toBe(uppercaseDescription);
    expect(uppercaseDescription.getAttribute('name')).toBe('description');
    expect(uppercaseDescription.getAttribute('content')).toBe(en.seo_description);
    expect(document.head.querySelectorAll('link[rel~="canonical" i]')).toHaveLength(1);
    expect(document.head.querySelector('link[rel~="canonical" i]')).toBe(multiRelCanonical);
    expect(multiRelCanonical.getAttribute('rel')).toBe('canonical');
    expect(multiRelCanonical.getAttribute('href')).toBe(officialHome);
  });
});
