// @vitest-environment jsdom
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const localStorageData = vi.hoisted(() => {
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => data.delete(key),
    setItem: (key, value) => data.set(key, value),
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  return data;
});

import {
  HISTORY_LANGUAGE_CHOICE_FIELD,
  LANGUAGE_CHOICE_KEY,
  rememberLanguageChoice,
  withHistoryLanguageChoice,
} from '../utils/languageChoice';
import { alignMenuLanguageEntry, syncLanguageHistory } from '../utils/menuLanguageUrl';
import { APP_I18N_DETECTION, createAppLanguageDetector, resources } from '../i18n';
import { renderDocPage, renderNotFoundPage } from '../staticSite/render';
import {
  DOC_SLUGS,
  isContactPathname,
  isFrenchEntryPath,
  isMenuEntryPath,
  matchDocRoute,
} from '../utils/siteRoutes';

async function initRealDetectorAt(urlPath: string, base = '/') {
  window.history.replaceState({}, '', urlPath);
  return await initRealDetectorOnCurrentEntry(base);
}

/** Démarre i18next sur l’entrée d’historique telle quelle, comme après un rechargement réel. */
async function initRealDetectorOnCurrentEntry(base = '/') {
  const instance = i18next.createInstance();
  await instance
    .use(createAppLanguageDetector(base))
    .init({
      resources,
      fallbackLng: 'en',
      interpolation: { escapeValue: false },
      detection: APP_I18N_DETECTION,
    });
  return instance;
}

function mockNavigationType(type: NavigationTimingType) {
  // jsdom n’expose pas toujours la Navigation Timing API.
  Object.defineProperty(window.performance, 'getEntriesByType', {
    configurable: true,
    value: (entryType: string) => (entryType === 'navigation' ? [{ type }] : []),
  });
}

async function renderOfflineDocNoticeHtml(pathname: string): Promise<string> {
  const origin = 'https://tankwars.example';
  const listeners = new Map<string, (event: {
    request: { url: string; method: string; mode: string; destination: string };
    respondWith: (response: Promise<Response>) => void;
  }) => void>();
  vm.runInNewContext(fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8'), {
    self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
    fetch: async () => {
      throw new Error('Offline');
    },
    caches: {
      match: async () => undefined,
      keys: async () => [],
    },
    console: { warn: () => {} },
    URL,
    Response,
  });

  let pending: Promise<Response> | undefined;
  listeners.get('fetch')?.({
    request: {
      url: `${origin}${pathname}`,
      method: 'GET',
      mode: 'navigate',
      destination: 'document',
    },
    respondWith(response) {
      pending = response;
    },
  });
  const response = await pending;
  expect(response?.status).toBe(503);
  return await response!.text();
}

describe('explicit entry language detection (real i18next + LanguageDetector)', () => {
  beforeEach(() => {
    localStorageData.clear();
    window.sessionStorage.clear();
    mockNavigationType('navigate');
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorageData.clear();
    window.sessionStorage.clear();
    Reflect.deleteProperty(window.performance, 'getEntriesByType');
    window.history.replaceState({}, '', '/');
  });

  it('uses the browser language before a conflicting stored preference at the root', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['fr-CA']);
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('fr-CA');

    window.localStorage.setItem('i18nextLng', 'en');
    const rootVisit = await initRealDetectorAt('/');
    expect(rootVisit.resolvedLanguage).toBe('fr');

    window.localStorage.setItem('i18nextLng', 'en');
    const invitationVisit = await initRealDetectorAt('/?room=ROOM77&slot=1&token=TOK77');
    expect(invitationVisit.resolvedLanguage).toBe('fr');

    const unrelatedLangParam = await initRealDetectorAt('/?lang=en');
    expect(unrelatedLangParam.resolvedLanguage).toBe('fr');
  });

  it.each(['/', '/TankWars/'])('keeps the chosen guide language when opening the game under %s', async (base) => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['fr-CA']);
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('fr-CA');
    const options = { base, isMirror: base !== '/' };
    const parser = new DOMParser();
    const frenchGuide = parser.parseFromString(renderDocPage('guide', 'fr', options), 'text/html');
    expect(frenchGuide.querySelector('.doc-lang-link')?.getAttribute('href')).toBe(`${base}guide/`);
    const englishGuide = parser.parseFromString(renderDocPage('guide', 'en', options), 'text/html');
    const gameLinkSelectors = ['.doc-brand', '.doc-nav-link--play', '.doc-breadcrumb a', '.doc-cta', '.doc-footer a'];
    for (const selector of gameLinkSelectors) {
      const englishHref = englishGuide.querySelector(selector)?.getAttribute('href');
      const frenchHref = frenchGuide.querySelector(selector)?.getAttribute('href');
      expect(englishHref).toBe(`${base}?lng=en`);
      expect(frenchHref).toBe(`${base}fr/`);
      window.localStorage.setItem('i18nextLng', 'fr');
      expect((await initRealDetectorAt(englishHref!, base)).resolvedLanguage).toBe('en');
      expect((await initRealDetectorAt(frenchHref!, base)).resolvedLanguage).toBe('fr');
    }
  });

  it.each(['en', 'fr'] as const)('opens Contact in %s from official and mirror documents despite opposite browser preferences', async (lang) => {
    const otherLanguage = lang === 'fr' ? 'en' : 'fr';
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue([otherLanguage]);
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue(otherLanguage);
    for (const base of ['/', '/TankWars/']) {
      const isMirror = base !== '/';
      for (const slug of DOC_SLUGS) {
        // L’officiel a son API; le miroir garde le formulaire officiel même si l’option est vraie.
        const options = { base, isMirror, localContactForm: true };
        const doc = new DOMParser().parseFromString(renderDocPage(slug, lang, options), 'text/html');
        const href = doc.querySelector('.doc-footer a[href*="contact/"]')?.getAttribute('href');
        expect(href).toBe(`${isMirror ? 'https://tankwars-game.com' : ''}/contact/?lng=${lang}`);
        const target = new URL(href!, window.location.origin);
        window.localStorage.setItem('i18nextLng', otherLanguage);
        expect((await initRealDetectorAt(target.pathname + target.search)).resolvedLanguage).toBe(lang);
      }
    }
  });

  it('honors explicit English and French links from 404.html even when i18nextLng is set to the other language', async () => {
    const doc = new DOMParser().parseFromString(
      renderNotFoundPage({ base: '/', isMirror: false }),
      'text/html',
    );
    const links = [...doc.querySelectorAll('a[href]')];
    const playEnCta = links.find((a) => a.textContent === 'Play TankWars (English)')?.getAttribute('href');
    const playEnNav = links.find((a) => a.textContent === 'Play (EN)')?.getAttribute('href');
    const playFrCta = links.find((a) => a.textContent === 'Jouer à TankWars (Français)')?.getAttribute('href');
    const playFrNav = links.find((a) => a.textContent === 'Jouer (FR)')?.getAttribute('href');

    expect(playEnCta).toBe('/?lng=en');
    expect(playEnNav).toBe('/?lng=en');
    expect(playFrCta).toBe('/fr/');
    expect(playFrNav).toBe('/fr/');

    window.localStorage.setItem('i18nextLng', 'fr');
    const fromEnCta = await initRealDetectorAt(playEnCta!);
    expect(fromEnCta.resolvedLanguage).toBe('en');
    expect(window.localStorage.getItem('i18nextLng')).toBe('en');

    window.localStorage.setItem('i18nextLng', 'fr');
    const fromEnNav = await initRealDetectorAt(playEnNav!);
    expect(fromEnNav.resolvedLanguage).toBe('en');
    expect(window.localStorage.getItem('i18nextLng')).toBe('en');

    window.localStorage.setItem('i18nextLng', 'en');
    const fromFrCta = await initRealDetectorAt(playFrCta!);
    expect(fromFrCta.resolvedLanguage).toBe('fr');
    expect(window.localStorage.getItem('i18nextLng')).toBe('fr');

    window.localStorage.setItem('i18nextLng', 'en');
    const fromFrNav = await initRealDetectorAt(playFrNav!);
    expect(fromFrNav.resolvedLanguage).toBe('fr');
    expect(window.localStorage.getItem('i18nextLng')).toBe('fr');
  });

  it('honors explicit English and French links from 404.html under the /TankWars/ mirror base', async () => {
    const doc = new DOMParser().parseFromString(
      renderNotFoundPage({ base: '/TankWars/', isMirror: true }),
      'text/html',
    );
    const links = [...doc.querySelectorAll('a[href]')];
    const playEnCta = links.find((a) => a.textContent === 'Play TankWars (English)')?.getAttribute('href');
    const playFrCta = links.find((a) => a.textContent === 'Jouer à TankWars (Français)')?.getAttribute('href');

    expect(playEnCta).toBe('/TankWars/?lng=en');
    expect(playFrCta).toBe('/TankWars/fr/');

    window.localStorage.setItem('i18nextLng', 'fr');
    const fromMirrorEn = await initRealDetectorAt(playEnCta!, '/TankWars/');
    expect(fromMirrorEn.resolvedLanguage).toBe('en');
    expect(window.localStorage.getItem('i18nextLng')).toBe('en');

    window.localStorage.setItem('i18nextLng', 'en');
    const fromMirrorFr = await initRealDetectorAt(playFrCta!, '/TankWars/');
    expect(fromMirrorFr.resolvedLanguage).toBe('fr');
    expect(window.localStorage.getItem('i18nextLng')).toBe('fr');
  });

  it('honors explicit English and French links from the service worker offline 503 notice when i18nextLng is fr or en', async () => {
    for (const unvisitedPath of ['/fr/guide/', '/weapons/']) {
      const html = await renderOfflineDocNoticeHtml(unvisitedPath);
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const enHref = doc.querySelector('a.doc-cta[hreflang="en"]')?.getAttribute('href');
      const frHref = doc.querySelector('a.doc-cta[hreflang="fr"]')?.getAttribute('href');

      expect(enHref).toBe('/?lng=en');
      expect(frHref).toBe('/fr/');

      window.localStorage.setItem('i18nextLng', 'fr');
      const fromOfflineEn = await initRealDetectorAt(enHref!);
      expect(fromOfflineEn.resolvedLanguage).toBe('en');
      expect(window.localStorage.getItem('i18nextLng')).toBe('en');

      window.localStorage.setItem('i18nextLng', 'en');
      const fromOfflineFr = await initRealDetectorAt(frHref!);
      expect(fromOfflineFr.resolvedLanguage).toBe('fr');
      expect(window.localStorage.getItem('i18nextLng')).toBe('fr');
    }
  });

  it('keeps /fr/ authoritative over ?lng=en and ignores invalid or duplicate lng parameters', async () => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US']);
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('en-US');
    window.localStorage.setItem('i18nextLng', 'en');
    const frWithEnQuery = await initRealDetectorAt('/fr/?lng=en');
    expect(frWithEnQuery.resolvedLanguage).toBe('fr');

    window.localStorage.setItem('i18nextLng', 'fr');
    const invalidLng = await initRealDetectorAt('/?lng=de');
    expect(invalidLng.resolvedLanguage).toBe('en');

    window.localStorage.setItem('i18nextLng', 'fr');
    const duplicateLng = await initRealDetectorAt('/?lng=en&lng=fr');
    expect(duplicateLng.resolvedLanguage).toBe('en');
  });

  it.each([
    ['/fr/', 'en', 'en-US', 'reload'],
    ['/', 'en', 'fr-CA', 'reload'],
    ['/', 'fr', 'en-US', 'back_forward'],
    ['/?room=ROOM77&lng=en', 'fr', 'en-US', 'reload'],
    ['/TankWars/fr/', 'en', 'en-US', 'reload'],
  ] as const)('restores at %s the %s choice made with the switcher (browser %s, %s)', async (url, choice, browser, type) => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue([browser]);
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue(browser);
    rememberLanguageChoice(choice);
    mockNavigationType(type);
    const base = url.startsWith('/TankWars/') ? '/TankWars/' : '/';
    expect((await initRealDetectorAt(url, base)).resolvedLanguage).toBe(choice);
    expect((await initRealDetectorAt(url, base)).resolvedLanguage).toBe(choice);
  });

  it.each([
    ['/fr/?room=R1', 'en', 'reload'],
    ['/?room=R1&lng=en', 'fr', 'reload'],
    ['/?room=R1&lng=en', 'fr', 'back_forward'],
  ] as const)('restores at %s the %s choice kept only by the history entry when sessionStorage refuses writes (%s)', async (url, choice, type) => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['en-US']);
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('en-US');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const session = new Map<string, string>();
    const quotaReached: Storage = {
      get length() { return session.size; },
      clear: () => session.clear(),
      getItem: (key) => session.get(key) ?? null,
      key: (index) => [...session.keys()][index] ?? null,
      removeItem: (key) => { session.delete(key); },
      setItem: () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); },
    };
    vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue(quotaReached);
    // Salon : ni le chemin ni `lng` ne changent hors du menu.
    window.history.replaceState(null, '', url);
    rememberLanguageChoice(choice);
    expect(window.sessionStorage.getItem(LANGUAGE_CHOICE_KEY)).toBeNull();
    expect(window.history.state).toEqual({ [HISTORY_LANGUAGE_CHOICE_FIELD]: choice });
    mockNavigationType(type);
    expect((await initRealDetectorOnCurrentEntry()).resolvedLanguage).toBe(choice);

    // Le même lien ouvert de nouveau : nouvelle entrée, sans état.
    mockNavigationType('navigate');
    window.history.replaceState(null, '', url);
    expect((await initRealDetectorOnCurrentEntry()).resolvedLanguage).toBe(choice === 'en' ? 'fr' : 'en');
  });

  it.each([
    ['/fr/', 'en', 'fr'],
    ['/?lng=en', 'fr', 'en'],
  ] as const)('lets a new visit to %s override and forget the %s choice', async (url, choice, expected) => {
    rememberLanguageChoice(choice);
    expect((await initRealDetectorAt(url)).resolvedLanguage).toBe(expected);
    mockNavigationType('reload');
    expect((await initRealDetectorAt(url)).resolvedLanguage).toBe(expected);
  });

  it.each(['/', '/TankWars/'])('keeps English after reloading the cleaned menu URL opened from the English guide under %s', async (base) => {
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['fr-CA']);
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('fr-CA');
    const englishGuide = new DOMParser().parseFromString(
      renderDocPage('guide', 'en', { base, isMirror: base !== '/' }),
      'text/html',
    );
    const playHref = englishGuide.querySelector('.doc-nav-link--play')?.getAttribute('href');
    expect(playHref).toBe(`${base}?lng=en`);

    // Navigation depuis le guide : nouvelle entrée d’historique, sans état.
    window.history.replaceState(null, '', playHref!);
    const arrival = await initRealDetectorOnCurrentEntry(base);
    expect(arrival.resolvedLanguage).toBe('en');
    alignMenuLanguageEntry('en', base);
    const displayedUrl = window.location.pathname + window.location.search + window.location.hash;
    expect(displayedUrl).toBe(base);

    // Rechargement : le navigateur garde l’URL affichée et l’état de cette entrée, pas `?lng=en`.
    mockNavigationType('reload');
    for (let reload = 0; reload < 2; reload += 1) {
      expect(window.location.pathname + window.location.search).toBe(displayedUrl);
      const reloaded = await initRealDetectorOnCurrentEntry(base);
      expect(reloaded.resolvedLanguage).toBe('en');
      alignMenuLanguageEntry('en', base);
      expect(window.location.pathname + window.location.search + window.location.hash).toBe(base);
    }

    // Une visite indépendante de la même adresse suit encore la préférence du navigateur.
    mockNavigationType('navigate');
    window.history.replaceState(null, '', base);
    expect((await initRealDetectorOnCurrentEntry(base)).resolvedLanguage).toBe('fr');
  });

  it('moves ?lng= into history.state without losing existing fields and keeps it aligned with the active language', () => {
    window.history.replaceState({ keep: 1 }, '', '/?room=ROOM77&lng=en#anchor');
    alignMenuLanguageEntry('en', '/');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?room=ROOM77#anchor');
    expect(window.history.state).toEqual({ keep: 1, [HISTORY_LANGUAGE_CHOICE_FIELD]: 'en' });

    alignMenuLanguageEntry('fr', '/');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/fr/?room=ROOM77#anchor');
    expect(window.history.state).toEqual({ keep: 1, [HISTORY_LANGUAGE_CHOICE_FIELD]: 'fr' });

    window.history.replaceState({ keep: 2 }, '', '/');
    alignMenuLanguageEntry('en', '/');
    expect(window.history.state).toEqual({ keep: 2 });

    expect(withHistoryLanguageChoice('foreign', 'en')).toBe('foreign');
    expect(withHistoryLanguageChoice(undefined, 'fr')).toEqual({ [HISTORY_LANGUAGE_CHOICE_FIELD]: 'fr' });
  });

  it('ignores an invalid stored choice and survives unavailable session storage', async () => {
    mockNavigationType('reload');
    window.sessionStorage.setItem(LANGUAGE_CHOICE_KEY, 'de');
    expect((await initRealDetectorAt('/fr/')).resolvedLanguage).toBe('fr');

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    expect(() => rememberLanguageChoice('en')).not.toThrow();
    expect((await initRealDetectorAt('/fr/')).resolvedLanguage).toBe('fr');
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('rejects malformed double-slash and non-leading-slash paths in site route helpers', () => {
    for (const badPath of ['//', '///', '//fr/', '//index.html', '//contact', '//guide/', 'fr/']) {
      expect(isFrenchEntryPath(badPath), badPath).toBe(false);
      expect(isMenuEntryPath(badPath), badPath).toBe(false);
      expect(isContactPathname(badPath), badPath).toBe(false);
      expect(matchDocRoute(badPath), badPath).toBeNull();
    }
    expect(isFrenchEntryPath('/TankWars//fr/', '/TankWars/')).toBe(false);
    expect(isContactPathname('/TankWars//contact/', '/TankWars/')).toBe(false);
  });
});

describe('language choice kept by fragment entries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  // Simule l’entrée sans état qu’une ancre native ajoute, puis les événements dans l’ordre donné.
  function nativeFragment(hash: string, events: readonly ('popstate' | 'hashchange')[]): void {
    window.history.pushState(null, '', hash);
    for (const type of events) {
      window.dispatchEvent(type === 'popstate' ? new PopStateEvent('popstate') : new HashChangeEvent('hashchange'));
    }
  }

  it.each([
    { menuVisible: true, path: '/TankWars/fr/?from=guide', inherits: true },
    { menuVisible: true, path: '/TankWars/fr/?from=faq', inherits: false },
    { menuVisible: true, path: '/TankWars/fr/?from=guide#main-content', inherits: false },
    { menuVisible: true, path: '/TankWars/contact?from=guide', inherits: false },
    { menuVisible: false, path: '/TankWars/fr/?from=guide', inherits: true },
    { menuVisible: false, path: '/TankWars/fr/?from=faq', inherits: false },
    { menuVisible: false, path: '/TankWars/fr/?from=guide#main-content', inherits: false },
    { menuVisible: false, path: '/TankWars/contact?from=guide', inherits: false },
    { menuVisible: false, path: '/fr/?from=guide', inherits: false },
  ])('limits cross-path fragment inheritance at $path (menu visible: $menuVisible)', ({ menuVisible, path, inherits }) => {
    history.replaceState({ tankwarsLanguage: 'en' }, '', '/TankWars/?from=guide#main-content');
    const stop = syncLanguageHistory('en', '/TankWars/', menuVisible);
    try {
      history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(history.state).toEqual(inherits ? { tankwarsLanguage: 'en' } : null);
      if (!menuVisible) expect(location.pathname + location.search + location.hash).toBe(path);
    } finally {
      stop();
    }
  });

  it.each([
    [['popstate', 'hashchange']],
    [['hashchange', 'popstate']],
    [['hashchange']],
    [['popstate']],
  ] as const)('copies the choice once to the new entry, without touching the URL, for events %j', (events) => {
    window.history.replaceState({ keep: 1, [HISTORY_LANGUAGE_CHOICE_FIELD]: 'en' }, '', '/fr/?room=R1');
    const stop = syncLanguageHistory('en', '/', false);
    const replace = vi.spyOn(window.history, 'replaceState');
    nativeFragment('#main-content', events);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/fr/?room=R1#main-content');
    expect(window.history.state).toEqual({ keep: 1, [HISTORY_LANGUAGE_CHOICE_FIELD]: 'en' });
    expect(replace).toHaveBeenCalledOnce();
    stop();
  });

  it('writes nothing for an independent visit and ignores entries of another address', () => {
    window.history.replaceState(null, '', '/');
    const stop = syncLanguageHistory('fr', '/', false);
    const replace = vi.spyOn(window.history, 'replaceState');
    nativeFragment('#main-content', ['hashchange']);
    expect(window.history.state).toBeNull();

    window.history.replaceState({ [HISTORY_LANGUAGE_CHOICE_FIELD]: 'fr' }, '', '/#main-content');
    replace.mockClear();
    window.history.pushState(null, '', '/contact/?lng=fr#top');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(window.history.state).toBeNull();
    expect(replace).not.toHaveBeenCalled();
    stop();
  });

  it('stops listening on cleanup and reports a refused update without the URL', () => {
    window.history.replaceState({ [HISTORY_LANGUAGE_CHOICE_FIELD]: 'en' }, '', '/?token=SECRET');
    const stop = syncLanguageHistory('en', '/', false);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(window.history, 'replaceState').mockImplementationOnce(() => {
      throw new DOMException('History rejected /?token=SECRET', 'SecurityError');
    });
    nativeFragment('#a', ['hashchange']);
    expect(log.mock.calls).toEqual([['[TankWars] Fragment language history update failed', 'SecurityError']]);
    stop();
    nativeFragment('#b', ['hashchange']);
    expect(window.history.state).toBeNull();
  });
});
