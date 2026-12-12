// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createInstance } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_I18N_DETECTION, createAppLanguageDetector, resources } from '../../i18n';
import { useContactRoute } from '../useContactRoute';

describe('useContactRoute', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', true);
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    window.history.replaceState(null, '', '/');
  });

  it('does not push duplicate history entries when navigating to the already active path and resets navigationFailed', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useContactRoute(true, false));

    // Closing from '/' must not call pushState.
    act(() => {
      result.current.closeContact();
    });
    expect(pushStateSpy).not.toHaveBeenCalled();

    // First failed open sets navigationFailed; a second call to closeContact from '/' clears it without pushState.
    pushStateSpy.mockImplementationOnce(() => {
      throw new DOMException('History unavailable', 'SecurityError');
    });
    act(() => {
      result.current.openContact?.();
    });
    expect(errorLog).toHaveBeenCalledOnce();
    expect(result.current.navigationFailed).toBe(true);
    expect(window.location.pathname).toBe('/');

    act(() => {
      result.current.closeContact();
    });
    expect(result.current.navigationFailed).toBe(false);
    expect(pushStateSpy).toHaveBeenCalledTimes(1);

    // Calling openContact twice from '/' only pushes '/contact' once.
    act(() => {
      result.current.openContact?.();
    });
    act(() => {
      result.current.openContact?.();
    });
    expect(window.location.pathname).toBe('/contact');
    expect(result.current.showContact).toBe(true);
    expect(pushStateSpy).toHaveBeenCalledTimes(2);

    // Calling closeContact twice from '/contact' only pushes '/' once.
    act(() => {
      result.current.closeContact();
    });
    act(() => {
      result.current.closeContact();
    });
    expect(window.location.pathname).toBe('/');
    expect(result.current.showContact).toBe(false);
    expect(pushStateSpy).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['/TankWars', '/TankWars/', '/TankWars/contact'],
    ['', '/', '/contact'],
  ])('normalizes BASE_URL %j without a trailing slash', (rawBase, expectedBase, expectedContact) => {
    vi.stubEnv('BASE_URL', rawBase);
    window.history.replaceState(null, '', expectedBase);
    const { result } = renderHook(() => useContactRoute(true, false));

    act(() => {
      result.current.openContact?.();
    });
    expect(window.location.pathname).toBe(expectedContact);
    expect(result.current.showContact).toBe(true);

    act(() => {
      result.current.closeContact();
    });
    expect(window.location.pathname).toBe(expectedBase);
    expect(result.current.showContact).toBe(false);
  });

  it('returns directly to the updated activeLang menu path when activeLang changes while contact is open', () => {
    window.history.replaceState(null, '', '/fr/');
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const { result, rerender } = renderHook(
      ({ lang }: { lang: 'en' | 'fr' }) => useContactRoute(true, false, lang),
      { initialProps: { lang: 'fr' } },
    );

    act(() => {
      result.current.openContact?.();
    });
    expect(window.location.pathname).toBe('/contact');

    rerender({ lang: 'en' });
    pushStateSpy.mockClear();
    act(() => {
      result.current.closeContact();
    });
    expect(window.location.pathname).toBe('/');
    expect(pushStateSpy).toHaveBeenCalledOnce();
    expect(result.current.showContact).toBe(false);
  });

  it('uses activeLang on closeContact after a direct /contact entry', () => {
    window.history.replaceState(null, '', '/contact/');
    const { result, rerender } = renderHook(
      ({ lang }: { lang: 'en' | 'fr' }) => useContactRoute(true, false, lang),
      { initialProps: { lang: 'en' } },
    );
    expect(result.current.showContact).toBe(true);

    rerender({ lang: 'fr' });
    act(() => {
      result.current.closeContact();
    });
    expect(window.location.pathname).toBe('/fr/');
    expect(result.current.showContact).toBe(false);
  });

  it('does not remember the origin of a rejected contact navigation', () => {
    history.replaceState(null, '', '/fr/');
    const { result } = renderHook(() => useContactRoute(true, false, 'en'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(history, 'pushState').mockImplementationOnce(() => {
      throw new DOMException('History unavailable', 'SecurityError');
    });
    act(() => result.current.openContact?.());
    expect(result.current.navigationFailed).toBe(true);

    act(() => {
      history.replaceState(null, '', '/contact/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(result.current.showContact).toBe(true);
    act(() => result.current.closeContact());
    expect(location.pathname).toBe('/');
  });

  it('preserves the origin for a close retry, then forgets it when revisiting contact', async () => {
    history.replaceState({ keep: 1 }, '', '/fr/?from=docs#form');
    const { result } = renderHook(() => useContactRoute(true, false, 'en'));
    act(() => result.current.openContact?.());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(history, 'pushState').mockImplementationOnce(() => {
      throw new DOMException('History unavailable', 'SecurityError');
    });
    act(() => result.current.closeContact());
    expect(result.current.navigationFailed).toBe(true);
    expect(location.pathname).toBe('/contact');
    act(() => result.current.closeContact());
    expect(location.pathname).toBe('/fr/');

    await act(async () => {
      const back = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
      history.back();
      await back;
    });
    expect(result.current.showContact).toBe(true);
    act(() => result.current.closeContact());
    expect(location.pathname + location.search + location.hash).toBe('/?from=docs#form');
    expect(history.state).toEqual({ keep: 1, tankwarsLanguage: 'en' });
  });

  it('clears remembered menu origin when navigating back from contact via popstate', async () => {
    history.replaceState(null, '', '/fr/');
    const { result, rerender } = renderHook(
      ({ lang }: { lang: 'en' | 'fr' }) => useContactRoute(true, false, lang),
      { initialProps: { lang: 'fr' } },
    );

    act(() => result.current.openContact?.());
    expect(location.pathname).toBe('/contact');

    await act(async () => {
      const back = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
      history.back();
      await back;
    });
    expect(result.current.showContact).toBe(false);

    rerender({ lang: 'en' });
    await act(async () => {
      const forward = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
      history.forward();
      await forward;
    });
    expect(result.current.showContact).toBe(true);

    act(() => result.current.closeContact());
    expect(location.pathname).toBe('/');
    expect(result.current.showContact).toBe(false);
  });

  it.each([
    ['/', '/contact/index.html', '/'],
    ['/TankWars/', '/TankWars/contact/index.html', '/TankWars/'],
  ])('recognizes direct entry on %s -> %s and closes back to menu', (rawBase, directPath, expectedMenu) => {
    vi.stubEnv('BASE_URL', rawBase);
    window.history.replaceState(null, '', directPath);
    const { result } = renderHook(() => useContactRoute(true, false, 'en'));
    expect(result.current.showContact).toBe(true);

    act(() => {
      result.current.closeContact();
    });
    expect(window.location.pathname).toBe(expectedMenu);
    expect(result.current.showContact).toBe(false);
  });

  it.each(['fr', 'en'] as const)('retains the explicit %s Contact language across a fresh initialization', async (lang) => {
    const browserLang = lang === 'fr' ? 'en' : 'fr';
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([browserLang]);
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(browserLang);
    history.replaceState({ fromDoc: true }, '', `/contact/?lng=${lang}&from=docs#form`);
    const push = vi.spyOn(history, 'pushState');
    const form = renderHook(() => useContactRoute(true, false, lang));
    expect(form.result.current.showContact).toBe(true);
    form.unmount();

    const fresh = createInstance().use(createAppLanguageDetector());
    await fresh.init({ resources, fallbackLng: 'en', detection: APP_I18N_DETECTION });
    expect(fresh.resolvedLanguage).toBe(lang);
    const reloaded = renderHook(() => useContactRoute(true, false, lang));
    expect(push).not.toHaveBeenCalled();
    act(() => reloaded.result.current.closeContact());
    expect(location.pathname + location.search + location.hash).toBe(
      lang === 'fr' ? '/fr/?from=docs#form' : '/?from=docs#form',
    );
    expect(history.state).toEqual({ fromDoc: true, tankwarsLanguage: lang });
    reloaded.unmount();

    // Recharger l’adresse du menu, désormais sans `lng`, garde la langue de Contact.
    const afterReload = createInstance().use(createAppLanguageDetector());
    await afterReload.init({ resources, fallbackLng: 'en', detection: APP_I18N_DETECTION });
    expect(afterReload.resolvedLanguage).toBe(lang);
  });

  it.each(['en', 'fr'] as const)('keeps the new language after leaving the %s Contact entry and going back', async (initial) => {
    const selected = initial === 'en' ? 'fr' : 'en';
    const query = '?from=guide&tag=a&tag=b';
    history.replaceState({ entry: 1 }, '', `/contact/${query}&lng=${initial}`);
    const form = renderHook(({ lang }) => useContactRoute(true, false, lang), { initialProps: { lang: initial } });
    history.pushState({ entry: 2 }, '', `${location.href}#main-content`);
    const length = history.length;
    form.rerender({ lang: selected });

    for (const [direction, entry, hash] of [['back', 1, ''], ['forward', 2, '#main-content']] as const) {
      await act(async () => {
        const moved = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
        history[direction]();
        await moved;
      });
      expect(form.result.current.showContact).toBe(true);
      expect(location.search).toBe(`${query}&lng=${selected}`);
      expect(location.hash).toBe(hash);
      expect(history.state).toEqual({ entry, tankwarsLanguage: selected });
      expect(history.length).toBe(length);
      const reloaded = createInstance().use(createAppLanguageDetector());
      await reloaded.init({ resources, fallbackLng: 'en', detection: APP_I18N_DETECTION });
      expect(reloaded.resolvedLanguage).toBe(selected);
    }
  });

  it('rejects double-slash contact paths', () => {
    window.history.replaceState(null, '', `${window.location.origin}//contact`);
    const { result } = renderHook(() => useContactRoute(true, false, 'en'));
    expect(result.current.showContact).toBe(false);
  });
});
