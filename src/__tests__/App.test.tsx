import { makeGustV4Weather, makeRoundMap } from "../game/__tests__/helpers";
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';
import App from '../App';
import type { GameCanvasProps } from '../components/GameCanvas';
import { makePlayer, makeOnlineTank } from '../game/__tests__/helpers';
import { createEmptyShopSession } from '../components/gameCanvasReducer';
import type { PersistedOnlineSession } from '../utils/onlineSession';
import { StrictMode } from 'react';
import { persistParticipation, readParticipation } from '../utils/onlineParticipation';
import i18next from 'i18next';
import { APP_I18N_DETECTION, createAppLanguageDetector, resources } from '../i18n';
import { renderDocPage } from '../staticSite/render';

const sessionStorageData = new Map<string, string>();
const deploymentMode = vi.hoisted(() => ({ hotseatOnly: false }));
const translationState = vi.hoisted(() => ({ language: 'en' as 'en' | 'fr' }));
const sessionStorageMock: Storage = {
  get length() {
    return sessionStorageData.size;
  },
  clear: () => sessionStorageData.clear(),
  getItem: (key) => sessionStorageData.get(key) ?? null,
  key: (index) => [...sessionStorageData.keys()][index] ?? null,
  removeItem: (key) => sessionStorageData.delete(key),
  setItem: (key, value) => sessionStorageData.set(key, value),
};

// Mock react-i18next
vi.mock('react-i18next', () => ({
  // Le module réel `../i18n` s’enregistre auprès de react-i18next à l’import.
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && options.num !== undefined) return `${key}_${options.num}`;
      return key;
    },
    i18n: {
      language: translationState.language,
      resolvedLanguage: translationState.language,
      changeLanguage: vi.fn((next: string) => {
        translationState.language = next.toLowerCase().startsWith('fr') ? 'fr' : 'en';
      }),
    },
  }),
}));

function expectMetadata(
  title: string,
  description: string,
  robots?: string,
  expectedCanonical = 'https://tankwars-game.com/',
) {
  expect(document.title).toBe(title);
  const descriptions = document.head.querySelectorAll('meta[name="description"]');
  expect(descriptions).toHaveLength(1);
  expect(descriptions[0]?.getAttribute('content')).toBe(description);
  const directives = document.head.querySelectorAll('meta[name="robots"]');
  expect(directives).toHaveLength(robots ? 1 : 0);
  expect(directives[0]?.getAttribute('content')).toBe(robots);
  const canonicals = document.head.querySelectorAll('link[rel="canonical"]');
  expect(canonicals).toHaveLength(robots === 'noindex, nofollow' ? 0 : 1);
  if (canonicals.length > 0) {
    expect(canonicals[0]?.getAttribute('href')).toBe(expectedCanonical);
  }
}

async function navigateFragment(navigate: () => void) {
  await act(async () => {
    const changed = new Promise<void>(resolve => window.addEventListener('hashchange', () => resolve(), { once: true }));
    navigate();
    await changed;
  });
}

/**
 * Vrai détecteur i18next relancé sur l’entrée d’historique telle quelle (comme main.tsx au
 * chargement), avec une langue de navigateur et un type de navigation contrôlés.
 */
function installReloadableLanguageDetection(browser: string) {
  vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue([browser]);
  vi.spyOn(window.navigator, 'language', 'get').mockReturnValue(browser);
  const storedPreferences = new Map<string, string>();
  vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
    get length() { return storedPreferences.size; },
    clear: () => storedPreferences.clear(),
    getItem: (key) => storedPreferences.get(key) ?? null,
    key: (index) => [...storedPreferences.keys()][index] ?? null,
    removeItem: (key) => { storedPreferences.delete(key); },
    setItem: (key, value) => { storedPreferences.set(key, value); },
  });
  let navigationType: NavigationTimingType = 'navigate';
  vi.spyOn(window.performance, 'getEntriesByType').mockImplementation((entryType: string) => {
    if (entryType !== 'navigation') return [];
    const entry: Pick<PerformanceNavigationTiming, 'type'> = { type: navigationType };
    return [entry as PerformanceNavigationTiming];
  });
  const detectLanguage = async () => {
    const instance = i18next.createInstance();
    await instance.use(createAppLanguageDetector('/')).init({
      resources,
      fallbackLng: 'en',
      interpolation: { escapeValue: false },
      detection: APP_I18N_DETECTION,
    });
    return instance.resolvedLanguage;
  };
  return { detectLanguage, setNavigationType: (type: NavigationTimingType) => { navigationType = type; } };
}

// Mock GameCanvas to test mounting/unmounting and props passed by App
vi.mock('../components/GameCanvas', () => ({
  GameCanvas: (props: GameCanvasProps) => (
    <div data-testid="game-canvas-mock">
      <span>Game Canvas Mounted</span>
      <span>Player Count: {props.initialPlayers?.length ?? 0}</span>
      <span>Mode: {props.gameMode}</span>
      <span>FreeAdvisor: {String(props.freeAdvisor ?? false)}</span>
      {props.onReturnToMenu && (
        <button type="button" onClick={props.onReturnToMenu}>
          Mock Return To Menu
        </button>
      )}
    </div>
  ),
}));

vi.mock('../utils/deploymentMode', () => ({
  isHotseatOnlyBuild: () => deploymentMode.hotseatOnly,
}));

describe('App component (State and Lifecycle integration)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    deploymentMode.hotseatOnly = false;
    translationState.language = 'en';
    cleanup();
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: sessionStorageMock,
    });
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    cleanup();
    document.head.querySelectorAll('title, meta[name="description"], meta[name="robots"], link[rel="canonical"], link[rel~="alternate" i][hreflang]').forEach(tag => tag.remove());
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('renders MainMenu, SEO, and LanguageSwitcher on initial load', () => {
    render(<App />);

    expectMetadata('seo_title', 'seo_description');
    expect(screen.getByText('main_title')).toBeDefined();
    expect(screen.getByRole('button', { name: 'start_battle_button' })).toBeDefined();
    expect(screen.queryByTestId('game-canvas-mock')).toBeNull();
    expect(screen.queryByRole('button', { name: 'endurance_title' })).toBeNull();
  });

  it('keeps the menu setup through contact navigation and keeps the Canvas unmounted', async () => {
    const suffix = '?lang=fr#anchor';
    window.history.replaceState({ keep: true }, '', `/${suffix}`);
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: '4' }));
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'Capitaine' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'menu_free_weapons' }));
    const colors = within(screen.getByRole('group', { name: 'color_picker_player_group_label_1' }));
    const [customColor] = colors.getAllByRole('button', { name: 'color_select_label', pressed: false });
    fireEvent.click(customColor);
    const expectMenuSetup = () => {
      expect(screen.getByRole('button', { name: '4', pressed: true })).toBeDefined();
      expect(screen.getByDisplayValue('Capitaine')).toBeDefined();
      expect(screen.getByRole('checkbox', { name: 'menu_free_weapons', checked: true })).toBeDefined();
      const freeAdvisorCheckbox = screen.getByRole('checkbox', { name: 'menu_free_advisor', checked: true }) as HTMLInputElement;
      expect(freeAdvisorCheckbox.disabled).toBe(true);
      expect(colors.getByRole('button', { name: 'color_select_label', pressed: true })).toBe(customColor);
    };

    fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/contact?lang=fr&lng=en#anchor');
    // L’entrée de Contact garde la même langue que son paramètre `lng`, avec les autres champs.
    expect(window.history.state).toEqual({ keep: true, tankwarsLanguage: 'en' });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'contact_title' }));
    expect(screen.queryByRole('button', { name: 'start_battle_button' })).toBeNull();
    expect(screen.queryByTestId('game-canvas-mock')).toBeNull();
    expectMetadata('contact_seo_title', 'contact_description', 'noindex, nofollow');

    window.history.back();
    await screen.findByRole('button', { name: 'start_battle_button' });
    expectMetadata('seo_title', 'seo_description');
    expectMenuSetup();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(`/${suffix}`);
    window.history.forward();
    await screen.findByRole('heading', { name: 'contact_title' });
    expectMetadata('contact_seo_title', 'contact_description', 'noindex, nofollow');
    fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(`/${suffix}`);
    // Contact retire `lng=en` de l’adresse du menu : l’entrée garde ce choix pour le rechargement.
    expect(window.history.state).toEqual({ keep: true, tankwarsLanguage: 'en' });
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expectMenuSetup();
    expectMetadata('seo_title', 'seo_description');
  });

  it.each(['/contact', '/contact/'])('accepts the direct URL %s', (path) => {
    window.history.replaceState({}, '', path);
    render(<App />);
    expect(screen.getByRole('heading', { name: 'contact_title' })).toBeDefined();
    expectMetadata('contact_seo_title', 'contact_description', 'noindex, nofollow');
  });

  it('keeps one pending contact request across the return button and a local battle', async () => {
    vi.stubEnv('VITE_CONTACT_USE_LOCAL_WORKER', 'true');
    let resolveResponse!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(() => new Promise(resolve => { resolveResponse = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    const openContact = () => fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    openContact();
    fireEvent.change(screen.getByLabelText('contact_email'), { target: { value: 'guest@example.com' } });
    const draft = 'My original contact draft.';
    fireEvent.change(screen.getByLabelText('contact_message'), { target: { value: draft } });
    fireEvent.click(screen.getByRole('button', { name: 'contact_send' }));
    fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    expect(screen.queryByRole('heading', { name: 'contact_title' })).toBeNull();
    expectMetadata('seo_title', 'seo_description');

    fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mock Return To Menu' }));
    openContact();

    const pending = screen.getByRole('button', { name: 'contact_sending' });
    expect(pending.matches(':disabled')).toBe(true);
    expect(screen.getByLabelText<HTMLTextAreaElement>('contact_message').value).toBe(draft);
    fireEvent.submit(pending.closest('form')!);
    expect(fetchMock).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    await act(async () => resolveResponse(Response.json({ ok: true })));
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expectMetadata('seo_title', 'seo_description');
    openContact();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'contact_sent_title' }));
    expectMetadata('contact_sent_seo_title', 'contact_local_worker_description', 'noindex, nofollow');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('restores the draft and a failed contact result after browser back and forward', async () => {
    vi.stubEnv('VITE_CONTACT_USE_LOCAL_WORKER', 'true');
    let resolveResponse!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(() => new Promise(resolve => { resolveResponse = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    fireEvent.change(screen.getByLabelText('contact_email'), { target: { value: 'guest@example.com' } });
    const draft = 'Draft to keep after an error.';
    fireEvent.change(screen.getByLabelText('contact_message'), { target: { value: draft } });
    fireEvent.click(screen.getByRole('button', { name: 'contact_send' }));

    window.history.back();
    await screen.findByRole('button', { name: 'start_battle_button' });
    await act(async () => resolveResponse(Response.json({}, { status: 503 })));
    window.history.forward();
    await screen.findByRole('heading', { name: 'contact_title' });
    expect(screen.getByText('contact_service_error')).toBeDefined();
    expect(screen.getByLabelText<HTMLTextAreaElement>('contact_message').value).toBe(draft);
    expect(screen.getByLabelText<HTMLInputElement>('contact_email').value).toBe('guest@example.com');
    expect(screen.getByRole('button', { name: 'contact_send' }).matches(':disabled')).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('keeps the menu after a previously open contact path is blocked and contact becomes available again', () => {
    window.history.replaceState({}, '', '/contact');
    const { rerender } = render(<App />);
    expect(screen.getByRole('heading', { name: 'contact_title' })).toBeDefined();

    deploymentMode.hotseatOnly = true;
    rerender(<App />);
    expect(window.location.pathname).toBe('/');
    deploymentMode.hotseatOnly = false;
    rerender(<App />);
    expect(screen.getByRole('button', { name: 'contact_title' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'contact_title' })).toBeNull();
  });

  it('keeps the contact form and its draft if history rejects navigation', () => {
    window.history.replaceState({}, '', '/contact?lang=fr#anchor');
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementationOnce(() => {
      throw new DOMException('History is unavailable', 'SecurityError');
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<App />);
    const message = screen.getByLabelText<HTMLTextAreaElement>('contact_message');
    fireEvent.change(message, { target: { value: 'Unsaved contact message' } });
    fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    expect(screen.getByText('contact_navigation_error')).toBeDefined();
    expect(log).toHaveBeenCalledWith('[TankWars] Contact history update failed', 'pushState');
    expect(message.value).toBe('Unsaved contact message');
    expect(window.location.pathname).toBe('/contact');

    fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    expect(pushState).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('contact_navigation_error')).toBeNull();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?lang=fr#anchor');
  });

  it('clears the contact navigation error when leaving the menu and returning later', () => {
    vi.spyOn(window.history, 'pushState').mockImplementationOnce(() => {
      throw new DOMException('History is unavailable', 'SecurityError');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    expect(screen.getByText('contact_navigation_error')).toBeDefined();
    expect(window.location.pathname).toBe('/');

    fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
    expect(screen.getByTestId('game-canvas-mock')).toBeDefined();
    expect(screen.queryByText('contact_navigation_error')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Mock Return To Menu' }));
    expect(screen.getByRole('button', { name: 'start_battle_button' })).toBeDefined();
    expect(screen.queryByText('contact_navigation_error')).toBeNull();
  });

  it.each(['hotseat', 'no API base'])('hides contact and normalizes the URL in %s builds', (mode) => {
    deploymentMode.hotseatOnly = mode === 'hotseat';
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_API_BASE', mode === 'hotseat' ? 'https://api.example.com' : '');
    window.history.replaceState({ keep: true }, '', '/contact/?lang=fr#anchor');
    render(<App />);
    expect(screen.queryByRole('button', { name: 'contact_title' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'contact_title' })).toBeNull();
    expect(location.pathname + location.search + location.hash).toBe('/?lang=fr#anchor');
    expect(history.state).toEqual({ keep: true });
    expectMetadata('seo_title', 'seo_description');
  });

  it.each(['', '/'])('keeps the GitHub Pages base on direct contact fallback (%s)', (trailingSlash) => {
    deploymentMode.hotseatOnly = true;
    vi.stubEnv('MODE', 'github-pages');
    vi.stubEnv('BASE_URL', '/TankWars/');
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_API_BASE', '');
    window.history.replaceState({ keep: true }, '', `/TankWars/contact${trailingSlash}?lang=fr#anchor`);
    render(<App />);

    expect(screen.getByRole('button', { name: 'start_battle_button' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'contact_title' })).toBeNull();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/TankWars/?lang=fr#anchor');
    expect(history.state).toEqual({ keep: true });
    expectMetadata('seo_title', 'seo_mirror_description', 'noindex, follow');
  });

  it('gives an online invitation priority over the contact path', () => {
    window.history.replaceState({}, '', '/contact/?room=ROOM77&slot=1&token=TOK77');
    render(<App />);
    expect(screen.getByRole('button', { name: 'join_room_btn' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'contact_title' })).toBeNull();
    expect(readParticipation()?.token).toBe('TOK77');
    expect(location.pathname + location.search).toBe('/');
    expectMetadata('seo_title', 'seo_description');
  });

  it.each([
    { path: '/contact', state: { keep: 3 }, expected: { keep: 3 } },
    { path: '/contact', state: { keep: 3, tankwarsLanguage: 'fr' }, expected: { keep: 3, tankwarsLanguage: 'en' } },
    { path: '/contact?lng=fr', state: { keep: 3 }, expected: { keep: 3, tankwarsLanguage: 'en' } },
  ])('does not open $path or restore its old language through history during a battle (state $state)', ({ path, state, expected }) => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
    window.history.pushState(state, '', path);
    fireEvent.popState(window);
    expect(screen.getByTestId('game-canvas-mock')).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'contact_title' })).toBeNull();
    expect(location.pathname + location.search).toBe('/');
    expect(history.state).toEqual(expected);
  });
  it('mounts one atomic live region inside main landmark before any warning occurs', () => {
    render(<App />);
    const main = screen.getByRole('main');
    const alert = screen.getByRole('alert');
    expect(main.contains(alert)).toBe(true);
    expect(alert.getAttribute('aria-atomic')).toBe('true');
    expect(alert.textContent).toBe('');
  });

  it('aggregates independent failures without duplicating lobby alerts or reannouncing repeated errors', () => {
    window.history.replaceState({}, '', '/?room=ROOM77&slot=1&token=TOK77');
    vi.spyOn(sessionStorageMock, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<App />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('online_private_url_warning');
    fireEvent.change(screen.getByPlaceholderText('enter_name_placeholder'), { target: { value: 'Guest' } });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(alert.textContent).toBe('online_private_url_warning');

    const warn = () => fireEvent(window, new CustomEvent('online-persistence-warning', { detail: 'online_storage_clear_failed' }));
    warn();
    expect(alert.textContent).toBe('online_private_url_warningonline_storage_clear_failed');
    const mutations = new MutationObserver(() => {});
    mutations.observe(alert, { childList: true, subtree: true, characterData: true });
    warn();
    fireEvent.change(screen.getByPlaceholderText('enter_name_placeholder'), { target: { value: 'Guest 2' } });
    expect(mutations.takeRecords()).toHaveLength(0);
    mutations.disconnect();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toBe(alert);
  });

  it('transitions from MainMenu to GameCanvas on start local battle, and unmounts MainMenu', () => {
    render(<App />);

    const startBtn = screen.getByRole('button', { name: 'start_battle_button' });
    fireEvent.click(startBtn);

    // MainMenu unmounted, GameCanvas mounted
    expect(screen.queryByText('main_title')).toBeNull();
    expect(screen.getByTestId('game-canvas-mock')).toBeDefined();
    expect(screen.getByText('Player Count: 2')).toBeDefined();
    expect(screen.getByText('Mode: local')).toBeDefined();
    expect(screen.getByText('FreeAdvisor: true')).toBeDefined();
  });

  it('propagates freeAdvisor=false to GameCanvas when free advisor is unchecked', () => {
    render(<App />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'menu_free_advisor' }));
    fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
    expect(screen.getByText('FreeAdvisor: false')).toBeDefined();
  });

  it('unmounts GameCanvas and returns to MainMenu when onReturnToMenu is triggered', () => {
    render(<App />);

    // Start game
    const startBtn = screen.getByRole('button', { name: 'start_battle_button' });
    fireEvent.click(startBtn);
    expect(screen.getByTestId('game-canvas-mock')).toBeDefined();

    // Trigger return to menu
    const returnBtn = screen.getByRole('button', { name: 'Mock Return To Menu' });
    fireEvent.click(returnBtn);

    // GameCanvas unmounted, MainMenu mounted again
    expect(screen.queryByTestId('game-canvas-mock')).toBeNull();
    expect(screen.getByText('main_title')).toBeDefined();
  });

  it('switches to OnlineLobby when clicking Play Online and returns when exiting', () => {
    render(<App />);

    const onlineBtn = screen.getByRole('button', { name: 'online_multiplayer_button' });
    fireEvent.click(onlineBtn);

    // OnlineLobby view active
    expect(screen.getByText('num_players_label')).toBeDefined();
    expect(screen.getByRole('button', { name: 'create_room_btn' })).toBeDefined();

    // Exit back to local menu
    const backBtn = screen.getByRole('button', { name: 'online_back_to_local' });
    fireEvent.click(backBtn);

    expect(screen.getByText('main_title')).toBeDefined();
  });

  it('automatically opens OnlineLobby in joining mode when URL has room, slot, and token query params', () => {
    window.history.replaceState({}, '', '/?room=ROOM77&slot=1&token=TOK77');

    render(<App />);

    // MainMenu start battle button is not rendered
    expect(screen.queryByRole('button', { name: 'start_battle_button' })).toBeNull();

    // OnlineLobby subtitle and joining view elements
    expect(screen.getByText('create_online_game')).toBeDefined();
    expect(screen.getByText('you_are_player_2')).toBeDefined();
    expect(screen.getByRole('button', { name: 'join_room_btn' })).toBeDefined();
    expect(window.location.search).toBe('');
    expect(readParticipation()?.token).toBe('TOK77');

    window.history.replaceState({}, '', '/');
  });

  it('restores the unjoined form and edited name after refresh under Strict Mode', () => {
    const ws = vi.spyOn(window, 'WebSocket');
    window.history.replaceState({ keep: 1 }, '', '/?room=ROOM77&slot=1&token=TOK77&lang=fr#test');
    const first = render(<StrictMode><App /></StrictMode>);
    fireEvent.change(screen.getByPlaceholderText('enter_name_placeholder'), { target: { value: 'Guest' } });
    first.unmount();
    render(<StrictMode><App /></StrictMode>);
    expect((screen.getByPlaceholderText('enter_name_placeholder') as HTMLInputElement).value).toBe('Guest');
    expect(ws).not.toHaveBeenCalled();
    expect(window.location.search + window.location.hash).toBe('?lang=fr#test');
    expect(history.state).toEqual({ keep: 1 });
    ws.mockRestore();
  });

  it('keeps the menu open after leaving a direct invitation and refreshing', () => {
    window.history.replaceState({}, '', '/?room=ROOM77&slot=1&token=TOK77');
    const first = render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'leave_room' }));
    expect(screen.getByText('main_title')).toBeDefined();
    expect(readParticipation()).toBeNull();
    first.unmount();
    render(<App />);
    expect(screen.getByText('main_title')).toBeDefined();
  });

  it('displays an invalid invitation error instead of restoring an old lobby', () => {
    persistParticipation({ version: 1, room: 'old', slot: 0, token: 'synthetic',
      name: 'Host', engaged: false, mode: 'guest', slots: [] });
    window.history.replaceState({}, '', '/?room=new&slot=9&token=synthetic');
    render(<App />);
    expect(screen.getByRole('alert').textContent).toBe('online_invitation_invalid');
    expect(screen.getByText('main_title')).toBeDefined();
    expect(readParticipation()).toBeNull();
    expect(location.search).toBe('');
  });

  it.each([
    '/?room=ROOM77&slot=invalid&token=TOK77',
    '/?room=ROOM77&slot=1',
    '/?slot=1&token=TOK77',
  ])('keeps the local menu for an incomplete invitation URL: %s', (url) => {
    window.history.replaceState({}, '', url);
    render(<App />);

    expect(screen.getByRole('button', { name: 'start_battle_button' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'join_room_btn' })).toBeNull();
  });

  it('confirms via a native dialog focusing Cancel before returning from a restored online game, without window.confirm', () => {
    const players = [
      makePlayer({ id: 'player-1', name: 'Host', tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: 'player-2', name: 'Guest', tank: makeOnlineTank(1, 620) }),
    ];
    const session: PersistedOnlineSession = {
      meta: {
        initialMap: makeRoundMap(),
        roomId: 'room-abc',
        localPlayerId: 'player-1',
        slot: 0,
        token: 'TOKEN1',
      },
      players,
      canvas: {
        map: makeRoundMap(),
      gamePhase: 'COMBAT',
        currentManche: 1,
        uiPlayers: players,
        shopPlayers: players,
        currentShopIndex: 0,
        roundResult: null,
        lastRoundOutcome: null,
        wind: 0,
        weather: makeGustV4Weather(),
        authoritySlot: 0,
        authorityEpoch: 1,
        lastAppliedShotId: 0,
        lastAppliedZeusStrikeId: 0,
        shopSession: createEmptyShopSession(),
        lastAppliedShopEpoch: 0,
        lastCompletedRoundNumber: 0,
        lastSeenShotId: 0,
        pendingFireIntent: null,
        fireRejection: null,
        roundEarningsByPlayer: {},
        earningsOverlay: null,
      },
    };
    window.sessionStorage.setItem(
      'tankwars-online-session-v2',
      JSON.stringify(session),
    );
    persistParticipation({
      version: 1,
      room: 'room-abc',
      slot: 0,
      token: 'TOKEN1',
      name: 'Host',
      engaged: true,
      mode: 'host',
      slots: [],
    });
    const confirmSpy = vi.spyOn(window, 'confirm');

    render(<App />);
    const returnButton = screen.getByRole('button', { name: 'Mock Return To Menu' });
    fireEvent.click(returnButton);
    expect(confirmSpy).not.toHaveBeenCalled();

    const dialog = screen.getByRole('dialog', { name: 'online_quit_confirm' }) as HTMLDialogElement;
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog.getAttribute('role')).toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBeNull();
    const cancelBtn = screen.getByRole('button', { name: 'online_quit_cancel' });
    expect(document.activeElement).toBe(cancelBtn);

    // Canceling by button keeps match open
    fireEvent.click(cancelBtn);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('game-canvas-mock')).toBeDefined();

    // Canceling by Esc keeps match open
    fireEvent.click(returnButton);
    const dialogForEsc = screen.getByRole('dialog', { name: 'online_quit_confirm' });
    fireEvent(dialogForEsc, new Event('cancel', { cancelable: true }));
    expect(dialogForEsc).toHaveProperty('returnValue', 'cancel');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('game-canvas-mock')).toBeDefined();

    // Confirming clears online storage + participation and returns to menu
    fireEvent.click(returnButton);
    fireEvent.click(screen.getByRole('button', { name: 'online_quit_confirm_btn' }));
    expect(screen.getByText('main_title')).toBeDefined();
    expect(window.sessionStorage.getItem('tankwars-online-session-v2')).toBeNull();
    expect(readParticipation()).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('closes the connected native dialog before unmounting so focus returns to the invoker on Cancel, Esc, and native close', () => {
    const players = [
      makePlayer({ id: 'player-1', name: 'Host', tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: 'player-2', name: 'Guest', tank: makeOnlineTank(1, 620) }),
    ];
    const session: PersistedOnlineSession = {
      meta: {
        initialMap: makeRoundMap(),
        roomId: 'room-focus',
        localPlayerId: 'player-1',
        slot: 0,
        token: 'TOKEN_FOCUS',
      },
      players,
      canvas: {
        map: makeRoundMap(),
        gamePhase: 'COMBAT',
        currentManche: 1,
        uiPlayers: players,
        shopPlayers: players,
        currentShopIndex: 0,
        roundResult: null,
        lastRoundOutcome: null,
        wind: 0,
        weather: makeGustV4Weather(),
        authoritySlot: 0,
        authorityEpoch: 1,
        lastAppliedShotId: 0,
        lastAppliedZeusStrikeId: 0,
        shopSession: createEmptyShopSession(),
        lastAppliedShopEpoch: 0,
        lastCompletedRoundNumber: 0,
        lastSeenShotId: 0,
        pendingFireIntent: null,
        fireRejection: null,
        roundEarningsByPlayer: {},
        earningsOverlay: null,
      },
    };
    window.sessionStorage.setItem('tankwars-online-session-v2', JSON.stringify(session));

    const previousFocusMap = new WeakMap<HTMLDialogElement, HTMLElement>();
    const proto = HTMLDialogElement.prototype as HTMLDialogElement & {
      showModal?: () => void;
      close?: (returnValue?: string) => void;
    };
    const originalShowModal = proto.showModal;
    const originalClose = proto.close;

    proto.showModal = function (this: HTMLDialogElement) {
      if (document.activeElement instanceof HTMLElement) {
        previousFocusMap.set(this, document.activeElement);
      }
      this.setAttribute('open', '');
      Object.defineProperty(this, 'open', { configurable: true, get: () => true });
    };
    proto.close = function (this: HTMLDialogElement, returnValue?: string) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      Object.defineProperty(this, 'open', { configurable: true, get: () => false });
      if (returnValue !== undefined) {
        this.returnValue = returnValue;
      }
      // Chromium only restores focus when the dialog is still connected to the DOM.
      if (this.isConnected) {
        const invoker = previousFocusMap.get(this);
        invoker?.focus();
      }
      this.dispatchEvent(new Event('close'));
    };

    try {
      render(<StrictMode><App /></StrictMode>);
      const returnButton = screen.getByRole('button', { name: 'Mock Return To Menu' });

      // 1) Cancel button
      returnButton.focus();
      fireEvent.click(returnButton);
      const cancelBtn = screen.getByRole('button', { name: 'online_quit_cancel' });
      expect(document.activeElement).toBe(cancelBtn);
      fireEvent.click(cancelBtn);
      expect(document.querySelector('dialog')).toBeNull();
      expect(document.activeElement).toBe(returnButton);

      // 2) Esc (cancel event)
      fireEvent.click(returnButton);
      const dialogForEsc = screen.getByRole('dialog', { name: 'online_quit_confirm' });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'online_quit_cancel' }));
      fireEvent(dialogForEsc, new Event('cancel', { cancelable: true }));
      expect(document.querySelector('dialog')).toBeNull();
      expect(document.activeElement).toBe(returnButton);

      // 3) Native close without prior cancel (e.g. CloseWatcher / repeated Esc)
      fireEvent.click(returnButton);
      const dialogForClose = screen.getByRole('dialog', { name: 'online_quit_confirm' }) as HTMLDialogElement;
      act(() => {
        dialogForClose.close();
      });
      expect(document.querySelector('dialog')).toBeNull();
      expect(document.activeElement).toBe(returnButton);

      // 4) Confirm still quits and cleans up
      fireEvent.click(returnButton);
      fireEvent.click(screen.getByRole('button', { name: 'online_quit_confirm_btn' }));
      expect(screen.getByText('main_title')).toBeDefined();
      expect(window.sessionStorage.getItem('tankwars-online-session-v2')).toBeNull();
    } finally {
      if (originalShowModal) proto.showModal = originalShowModal;
      else Reflect.deleteProperty(proto, 'showModal');
      if (originalClose) proto.close = originalClose;
      else Reflect.deleteProperty(proto, 'close');
    }
  });

  it('keeps staging hotseat-only even with an invitation URL and a saved online session', () => {
    deploymentMode.hotseatOnly = true;
    window.sessionStorage.setItem('tankwars-online-session-v2', '{"saved":true}');
    window.history.replaceState({}, '', '/?room=ROOM77&slot=1&token=TOK77');

    render(<App />);

    expect(screen.getByText('main_title')).toBeDefined();
    expect(
      screen.queryByRole('button', { name: 'online_multiplayer_button' }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: 'join_room_btn' })).toBeNull();
    expect(window.sessionStorage.getItem('tankwars-online-session-v2')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
    expect(screen.getByText('Mode: local')).toBeDefined();
  });

  it('provides semantic landmarks, skip link before language switcher, and targets main content with focus', async () => {
    render(<App />);

    // Unique header and main landmarks
    const banner = screen.getByRole('banner');
    const main = screen.getByRole('main');
    expect(banner).toBeDefined();
    expect(main).toBeDefined();
    expect(main.id).toBe('main-content');
    expect(main.getAttribute('tabindex')).toBe('-1');

    // Skip link inside header, preceding language switcher
    const skipLink = screen.getByRole('link', { name: 'skip_to_content' });
    expect(skipLink).toBeDefined();
    expect(skipLink.getAttribute('href')).toBe('#main-content');
    expect(banner.contains(skipLink)).toBe(true);

    const langSwitcher = banner.querySelector('.language-switcher, [aria-label], select, button') ?? banner;
    expect(skipLink.compareDocumentPosition(langSwitcher) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Activating skip link focuses main content
    await navigateFragment(() => fireEvent.click(skipLink));
    expect(document.activeElement).toBe(main);
    expect(window.location.hash).toBe('#main-content');
    expect(history.state?.tankwarsLanguage).toBeUndefined();

    // Landmarks persist on view transitions
    const startBtn = screen.getByRole('button', { name: 'start_battle_button' });
    fireEvent.click(startBtn);

    expect(screen.getByRole('banner')).toBe(banner);
    expect(screen.getByRole('main')).toBe(main);
    expect(main.contains(screen.getByTestId('game-canvas-mock'))).toBe(true);

    const returnBtn = screen.getByRole('button', { name: 'Mock Return To Menu' });
    fireEvent.click(returnBtn);

    expect(screen.getByRole('banner')).toBe(banner);
    expect(screen.getByRole('main')).toBe(main);
    expect(main.contains(screen.getByText('main_title'))).toBe(true);
  });

  it('resets scroll to top only when transitioning between top-level screens', () => {
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    expect(scrollToSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    // Un re-rendu interne pendant le combat ne doit pas forcer le défilement vers le haut
    fireEvent(window, new CustomEvent('online-persistence-warning', { detail: 'online_restore_unavailable' }));
    expect(scrollToSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Mock Return To Menu' }));
    expect(scrollToSpy).toHaveBeenCalledTimes(2);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    fireEvent.click(screen.getByRole('button', { name: 'online_multiplayer_button' }));
    expect(scrollToSpy).toHaveBeenCalledTimes(3);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);
  });

  it('aligns visible menu URL with replaceState, keeps combat/lobby/contact paths steady on language switch, and syncs on return', () => {
    translationState.language = 'fr';
    window.history.replaceState({ keep: 42 }, '', '/?utm=1#top');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    const { rerender } = render(<App />);

    expect(replaceSpy).toHaveBeenCalled();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/fr/?utm=1#top');
    expect(window.history.state).toEqual({ keep: 42 });
    expectMetadata('seo_title', 'seo_description', undefined, 'https://tankwars-game.com/fr/');
    expect(document.head.querySelectorAll('link[rel="alternate"][hreflang]')).toHaveLength(3);

    // Language switch on visible menu updates URL via replaceState without losing config
    fireEvent.click(screen.getByRole('button', { name: '4' }));
    translationState.language = 'en';
    rerender(<App />);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?utm=1#top');
    expect(screen.getByRole('button', { name: '4', pressed: true })).toBeDefined();

    // Language switch during combat does not rewrite pathname
    fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
    expect(screen.getByTestId('game-canvas-mock')).toBeDefined();
    replaceSpy.mockClear();
    translationState.language = 'fr';
    rerender(<App />);
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');

    // Returning to menu aligns URL to active FR language
    fireEvent.click(screen.getByRole('button', { name: 'Mock Return To Menu' }));
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/fr/?utm=1#top');

    // Language switch on contact keeps /contact until returning to menu directly on the updated language URL
    fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    expect(window.location.pathname).toBe('/contact');
    replaceSpy.mockClear();
    translationState.language = 'en';
    rerender(<App />);
    expect(replaceSpy).toHaveBeenCalledOnce();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/contact?utm=1&lng=en#top');
    replaceSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?utm=1#top');
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 'fr-CA', 'contact', '/contact/?lng=en', '/'],
    ['en', 'fr-CA', 'play', '/?lng=en', '/#main-content'],
    ['fr', 'en-CA', 'play', '/fr/', '/fr/#main-content'],
  ] as const)('keeps %s with a %s browser after guide → %s → menu → reload', async (lang, browser, via, href, expectedUrl) => {
    vi.stubEnv('VITE_CONTACT_USE_LOCAL_WORKER', 'true');
    const { detectLanguage, setNavigationType } = installReloadableLanguageDetection(browser);

    // Site officiel : son API rend le formulaire Contact local disponible.
    const docOptions = { base: '/', isMirror: false, localContactForm: true };
    const guide = new DOMParser().parseFromString(renderDocPage('guide', lang, docOptions), 'text/html');
    const selector = via === 'contact' ? '.doc-footer a[href*="contact/"]' : '.doc-nav-link--play';
    const link = guide.querySelector(selector)?.getAttribute('href');
    expect(link).toBe(href);
    window.history.replaceState(null, '', link!);
    const arrival = await detectLanguage();
    expect(arrival).toBe(lang);
    translationState.language = lang;
    const visit = render(<App />);

    if (via === 'contact') {
      expect(screen.getByRole('heading', { name: 'contact_title' })).toBeDefined();
      fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    } else {
      expect(location.pathname + location.search + location.hash).toBe(lang === 'fr' ? '/fr/' : '/');
      const length = history.length;
      await navigateFragment(() => fireEvent.click(screen.getByRole('link', { name: 'skip_to_content' })));
      expect(document.activeElement).toBe(screen.getByRole('main'));
      expect(history.length).toBe(length + 1);
    }
    await screen.findByRole('button', { name: 'start_battle_button' });
    const displayedUrl = window.location.pathname + window.location.search + window.location.hash;
    expect(displayedUrl).toBe(expectedUrl);
    visit.unmount();

    // Rechargement : le navigateur garde l’adresse affichée et l’état de son entrée, sans `?lng=en`.
    setNavigationType('reload');
    const reloaded = await detectLanguage();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(displayedUrl);
    expect(reloaded).toBe(lang);
    render(<App />);
    expect(screen.getByRole('button', { name: 'start_battle_button' })).toBeDefined();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(displayedUrl);

    // Une visite indépendante de `/` suit encore la langue du navigateur.
    setNavigationType('navigate');
    window.history.replaceState(null, '', '/');
    expect(await detectLanguage()).toBe(browser.slice(0, 2));
  });

  it.each([
    ['en', 'fr-CA', '/?lng=en', '/', 'lobby'],
    ['en', 'fr-CA', '/?lng=en', '/', 'combat'],
    ['fr', 'en-CA', '/fr/', '/fr/', 'lobby'],
    ['fr', 'en-CA', '/fr/', '/fr/', 'combat'],
  ] as const)('keeps %s with a %s browser after guide → play %s → menu %s → %s skip link → reload', async (lang, browser, href, menuUrl, screenName) => {
    const { detectLanguage, setNavigationType } = installReloadableLanguageDetection(browser);
    const guide = new DOMParser().parseFromString(renderDocPage('guide', lang, { base: '/', isMirror: false }), 'text/html');
    expect(guide.querySelector('.doc-nav-link--play')?.getAttribute('href')).toBe(href);
    window.history.replaceState(null, '', href);
    expect(await detectLanguage()).toBe(lang);
    translationState.language = lang;
    const visit = render(<App />);
    expect(location.pathname + location.search + location.hash).toBe(menuUrl);

    if (screenName === 'lobby') {
      fireEvent.click(screen.getByRole('button', { name: 'online_multiplayer_button' }));
      expect(screen.getByRole('button', { name: 'online_back_to_local' })).toBeDefined();
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'start_battle_button' }));
      expect(screen.getByTestId('game-canvas-mock')).toBeDefined();
    }
    const length = history.length;
    await navigateFragment(() => fireEvent.click(screen.getByRole('link', { name: 'skip_to_content' })));
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(history.length).toBe(length + 1);
    const displayedUrl = location.pathname + location.search + location.hash;
    expect(displayedUrl).toBe(`${menuUrl}#main-content`);
    visit.unmount();

    // Rechargement de l’adresse et de l’état réellement obtenus après la navigation par fragment.
    setNavigationType('reload');
    expect(await detectLanguage()).toBe(lang);
    expect(location.pathname + location.search + location.hash).toBe(displayedUrl);

    setNavigationType('navigate');
    window.history.replaceState(null, '', '/');
    expect(await detectLanguage()).toBe(browser.slice(0, 2));
  });

  it.each([
    { pick: 'EN', lang: 'en', browser: 'fr-CA', entry: '/fr/', menuUrl: '/', stale: undefined },
    { pick: 'FR', lang: 'fr', browser: 'en-CA', entry: '/', menuUrl: '/fr/', stale: undefined },
    // Lecture permise, écriture refusée (quota) : l’ancien choix ne doit pas annuler le nouveau.
    { pick: 'EN', lang: 'en', browser: 'fr-CA', entry: '/fr/', menuUrl: '/', stale: 'fr' },
  ] as const)('keeps the $pick selector choice of a $browser browser on reload when sessionStorage refuses writes (stale: $stale)', async ({ pick, lang, browser, entry, menuUrl, stale }) => {
    const { detectLanguage, setNavigationType } = installReloadableLanguageDetection(browser);
    window.history.replaceState(null, '', entry);
    const arrival = await detectLanguage();
    expect(arrival).toBe(browser.slice(0, 2));
    expect(history.state).toBeNull();
    if (stale) sessionStorageData.set('tankwars-language-choice', stale);
    vi.spyOn(sessionStorageMock, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    translationState.language = arrival === 'fr' ? 'fr' : 'en';
    const { rerender, unmount } = render(<App />);

    fireEvent.click(screen.getByRole('button', { name: pick }));
    rerender(<App />);
    expect(screen.getByRole('button', { name: pick, pressed: true })).toBeDefined();
    const displayedUrl = location.pathname + location.search + location.hash;
    expect(displayedUrl).toBe(menuUrl);
    expect(log).toHaveBeenCalledWith('[TankWars] Language choice save failed', 'QuotaExceededError');
    unmount();

    // Rechargement de l’adresse et de l’état réellement obtenus après la sélection.
    setNavigationType('reload');
    expect(await detectLanguage()).toBe(lang);
    expect(location.pathname + location.search + location.hash).toBe(displayedUrl);

    setNavigationType('navigate');
    window.history.replaceState(null, '', '/');
    expect(await detectLanguage()).toBe(browser.slice(0, 2));
  });

  it.each([
    { screenName: 'lobby', pick: 'EN', lang: 'en', browser: 'fr-CA', entry: '/fr/' },
    { screenName: 'combat', pick: 'EN', lang: 'en', browser: 'fr-CA', entry: '/fr/' },
    { screenName: 'combat', pick: 'FR', lang: 'fr', browser: 'en-CA', entry: '/' },
  ] as const)('keeps the $pick choice made in the $screenName at $entry on reload when sessionStorage refuses writes', async ({ screenName, pick, lang, browser, entry }) => {
    const { detectLanguage, setNavigationType } = installReloadableLanguageDetection(browser);
    window.history.replaceState(null, '', entry);
    const arrival = await detectLanguage();
    expect(arrival).toBe(lang === 'en' ? 'fr' : 'en');
    vi.spyOn(sessionStorageMock, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    translationState.language = arrival === 'fr' ? 'fr' : 'en';
    const { rerender, unmount } = render(<App />);
    fireEvent.click(screen.getByRole('button', { name: screenName === 'lobby' ? 'online_multiplayer_button' : 'start_battle_button' }));
    fireEvent.click(screen.getByRole('button', { name: pick }));
    rerender(<App />);
    expect(screen.getByRole('button', { name: pick, pressed: true })).toBeDefined();
    // Hors du menu, l’adresse affichée garde son chemin linguistique.
    const displayedUrl = location.pathname + location.search + location.hash;
    expect(displayedUrl).toBe(entry);
    expect(history.state).toEqual({ tankwarsLanguage: lang });
    expect(sessionStorageData.has('tankwars-language-choice')).toBe(false);
    unmount();

    // Rechargement de l’adresse et de l’état réellement obtenus après la sélection.
    setNavigationType('reload');
    expect(await detectLanguage()).toBe(lang);
    expect(location.pathname + location.search + location.hash).toBe(displayedUrl);
    setNavigationType('back_forward');
    expect(await detectLanguage()).toBe(lang);

    // Une nouvelle visite de la même adresse crée une entrée sans état et suit ses règles habituelles.
    setNavigationType('navigate');
    window.history.replaceState(null, '', entry);
    expect(await detectLanguage()).toBe(arrival);
  });

  it('keeps the selector choice in the history entry with its other fields and fragment when sessionStorage works', async () => {
    const { detectLanguage, setNavigationType } = installReloadableLanguageDetection('fr-CA');
    window.history.replaceState({ keep: 3 }, '', '/fr/?from=docs#main-content');
    translationState.language = 'fr';
    const length = history.length;
    const { rerender, unmount } = render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'EN' }));
    rerender(<App />);
    expect(location.pathname + location.search + location.hash).toBe('/?from=docs#main-content');
    expect(history.state).toEqual({ keep: 3, tankwarsLanguage: 'en' });
    expect(history.length).toBe(length);
    expect(sessionStorageData.get('tankwars-language-choice')).toBe('en');
    unmount();
    setNavigationType('reload');
    expect(await detectLanguage()).toBe('en');
  });

  it.each([
    { browser: 'fr-CA', entry: '/fr/', state: null, pick: 'EN', lang: 'en', target: '/' },
    { browser: 'en-CA', entry: '/?from=docs#top', state: { keep: 3 }, pick: 'FR', lang: 'fr', target: '/fr/?from=docs#top' },
  ] as const)('keeps $pick chosen on Contact after browser Back and reload when session storage refuses writes', async ({ browser, entry, state, pick, lang, target }) => {
    const { detectLanguage, setNavigationType } = installReloadableLanguageDetection(browser);
    history.replaceState(state, '', entry);
    translationState.language = await detectLanguage() === 'fr' ? 'fr' : 'en';
    vi.spyOn(sessionStorageMock, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender, unmount } = render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    fireEvent.click(screen.getByRole('button', { name: pick }));
    rerender(<App />);
    expect(new URLSearchParams(location.search).get('lng')).toBe(lang);
    const length = history.length;

    history.back();
    await screen.findByRole('button', { name: 'start_battle_button' });
    expect(screen.getByRole('button', { name: pick, pressed: true })).toBeDefined();
    expect(location.pathname + location.search + location.hash).toBe(target);
    expect(history.length).toBe(length);
    unmount();
    setNavigationType('reload');
    expect(await detectLanguage()).toBe(lang);
    expect(history.state).toEqual({ ...state, tankwarsLanguage: lang });

    setNavigationType('navigate');
    history.replaceState(null, '', '/');
    expect(await detectLanguage()).toBe(browser.slice(0, 2));
  });

  it.each([
    { from: 'en', pick: 'FR', to: 'fr', browser: 'fr-CA', menuFrom: '/', menuTo: '/fr/', sessionWrites: false },
    { from: 'fr', pick: 'EN', to: 'en', browser: 'en-CA', menuFrom: '/fr/', menuTo: '/', sessionWrites: false },
    { from: 'en', pick: 'FR', to: 'fr', browser: 'fr-CA', menuFrom: '/', menuTo: '/fr/', sessionWrites: true },
  ] as const)('keeps $to in Contact after guide ($from) → play → contact → back → $pick → forward → reload (sessionStorage writes: $sessionWrites)', async ({ from, pick, to, browser, menuFrom, menuTo, sessionWrites }) => {
    vi.stubEnv('VITE_CONTACT_USE_LOCAL_WORKER', 'true');
    const { detectLanguage, setNavigationType } = installReloadableLanguageDetection(browser);
    const guide = new DOMParser().parseFromString(renderDocPage('guide', from, { base: '/', isMirror: false }), 'text/html');
    const play = guide.querySelector('.doc-nav-link--play')?.getAttribute('href');
    expect(play).toBe(from === 'en' ? '/?lng=en' : '/fr/');
    // Un champ d’un autre code dans l’entrée doit survivre à chaque réécriture.
    window.history.replaceState({ keep: 3 }, '', play!);
    expect(await detectLanguage()).toBe(from);
    translationState.language = from;
    if (!sessionWrites) {
      vi.spyOn(sessionStorageMock, 'setItem').mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
    }
    const { rerender, unmount } = render(<App />);
    expect(location.pathname + location.search).toBe(menuFrom);

    const contactLanguage = () => new URLSearchParams(location.search).get('lng');
    fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    expect(screen.getByRole('heading', { name: 'contact_title' })).toBeDefined();
    expect(contactLanguage()).toBe(from);
    expect(history.state).toMatchObject({ keep: 3 });

    window.history.back();
    await screen.findByRole('button', { name: 'start_battle_button' });
    fireEvent.click(screen.getByRole('button', { name: pick }));
    rerender(<App />);
    expect(location.pathname + location.search).toBe(menuTo);

    // Précédent/Suivant répétés : l’adresse et l’entrée de Contact suivent la langue affichée.
    for (let round = 0; round < 2; round += 1) {
      window.history.forward();
      await screen.findByRole('heading', { name: 'contact_title' });
      expect(screen.getByRole('button', { name: pick, pressed: true })).toBeDefined();
      expect(contactLanguage()).toBe(to);
      expect(history.state).toMatchObject({ keep: 3 });
      if (round === 0) {
        window.history.back();
        await screen.findByRole('button', { name: 'start_battle_button' });
        expect(location.pathname + location.search).toBe(menuTo);
      }
    }
    const displayedUrl = location.pathname + location.search + location.hash;
    unmount();

    // Rechargement de l’adresse et de l’état réellement obtenus après Suivant.
    setNavigationType('reload');
    expect(await detectLanguage()).toBe(to);
    expect(location.pathname + location.search + location.hash).toBe(displayedUrl);
    setNavigationType('back_forward');
    expect(await detectLanguage()).toBe(to);
    // L’entrée prime sur `?lng=` au rechargement : elle doit dire la même langue que l’adresse.
    expect(history.state).toEqual({ keep: 3, tankwarsLanguage: to });
  });

  it.each([
    { session: false, history: true },
    { session: true, history: false },
    { session: false, history: false },
  ])('keeps the language switch usable when persistence fails (sessionStorage ok: $session, history ok: $history)', ({ session, history: historyWorks }) => {
    window.history.replaceState(null, '', '/fr/');
    translationState.language = 'fr';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    if (!session) {
      vi.spyOn(sessionStorageMock, 'setItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
      vi.spyOn(sessionStorageMock, 'removeItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    }
    const { rerender } = render(<App />);
    if (!historyWorks) {
      vi.spyOn(history, 'replaceState').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    }
    fireEvent.click(screen.getByRole('button', { name: 'EN' }));
    rerender(<App />);
    expect(screen.getByRole('button', { name: 'EN', pressed: true })).toBeDefined();
    expect(screen.getByRole('button', { name: 'start_battle_button' })).toBeDefined();
    for (const [, reason] of log.mock.calls) expect(reason).toBe('SecurityError');
    if (historyWorks) expect(location.pathname).toBe('/');
    else expect(location.pathname).toBe('/fr/');
  });

  it.each(['lobby', 'combat'] as const)('keeps history state fields, the path and back/forward through the %s skip link and a language switch', async (screenName) => {
    history.replaceState({ keep: 7 }, '', '/?lng=en&from=guide');
    const { rerender } = render(<App />);
    expect(history.state).toEqual({ keep: 7, tankwarsLanguage: 'en' });
    fireEvent.click(screen.getByRole('button', { name: screenName === 'lobby' ? 'online_multiplayer_button' : 'start_battle_button' }));
    // Hors du menu, le chemin linguistique ne change pas.
    fireEvent.click(screen.getByRole('button', { name: 'FR' }));
    rerender(<App />);
    expect(location.pathname + location.search + location.hash).toBe('/?from=guide');
    const replace = vi.spyOn(history, 'replaceState');
    await navigateFragment(() => fireEvent.click(screen.getByRole('link', { name: 'skip_to_content' })));
    expect(location.pathname + location.search + location.hash).toBe('/?from=guide#main-content');
    expect(history.state).toEqual({ keep: 7, tankwarsLanguage: 'fr' });
    expect(replace).toHaveBeenCalledOnce();
    const length = history.length;
    // Comme au menu, l’entrée parcourue garde la langue affichée, sans nouvelle entrée ni autre adresse.
    for (const [direction, hash] of [['back', ''], ['forward', '#main-content']] as const) {
      await navigateFragment(() => history[direction]());
      expect(location.pathname + location.search + location.hash).toBe(`/?from=guide${hash}`);
      expect(history.state).toEqual({ keep: 7, tankwarsLanguage: 'fr' });
      expect(history.length).toBe(length);
    }
    expect(replace.mock.calls.every(([, , url]) => url === undefined)).toBe(true);
  });

  const menuLanguageChanges = [
    { browser: 'fr-CA', entry: '/fr/', state: null, pick: 'EN', lang: 'en', target: '/' },
    { browser: 'en-CA', entry: '/?from=guide#top', state: { keep: 7 }, pick: 'FR', lang: 'fr', target: '/fr/?from=guide#top' },
  ] as const;
  const awayFromMenu = (['lobby', 'combat'] as const).flatMap(screenName =>
    menuLanguageChanges.map(choice => ({ ...choice, screenName })),
  );

  async function renderMenuWithoutSessionWrites({ browser, entry, state }: typeof menuLanguageChanges[number]) {
    const detection = installReloadableLanguageDetection(browser);
    history.replaceState(state, '', entry);
    translationState.language = await detection.detectLanguage() === 'fr' ? 'fr' : 'en';
    vi.spyOn(sessionStorageMock, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender, unmount } = render(<App />);
    expect(history.state).toEqual(state);
    return { ...detection, rerender, unmount };
  }

  it.each([
    ...menuLanguageChanges.map(choice => ({ ...choice, screenName: 'menu' as const })),
    ...awayFromMenu,
  ])('keeps $pick after the menu skip link, Back in $screenName and reload without session writes or an initial choice', async scenario => {
    const { browser, entry, state, pick, lang, target, screenName } = scenario;
    const { detectLanguage, setNavigationType, rerender, unmount } = await renderMenuWithoutSessionWrites(scenario);
    await navigateFragment(() => fireEvent.click(screen.getByRole('link', { name: 'skip_to_content' })));
    fireEvent.click(screen.getByRole('button', { name: pick }));
    rerender(<App />);
    const length = history.length;
    expect(location.hash).toBe('#main-content');
    expect(location.pathname + location.search).toBe(target.split('#')[0]);
    expect(history.state).toMatchObject({ tankwarsLanguage: lang });
    const replace = vi.spyOn(history, 'replaceState');
    if (screenName !== 'menu') {
      fireEvent.click(screen.getByRole('button', { name: screenName === 'lobby' ? 'online_multiplayer_button' : 'start_battle_button' }));
    }

    await navigateFragment(() => history.back());
    expect(location.pathname + location.search + location.hash).toBe(screenName === 'menu' ? target : entry);
    if (screenName !== 'menu') expect(replace.mock.calls.every(([, , url]) => url === undefined)).toBe(true);
    expect(history.length).toBe(length);
    unmount();
    setNavigationType('reload');
    expect(await detectLanguage()).toBe(lang);
    expect(history.state).toEqual({ ...state, tankwarsLanguage: lang });

    setNavigationType('navigate');
    history.replaceState(null, '', '/');
    expect(await detectLanguage()).toBe(browser.slice(0, 2));
  });

  it.each(awayFromMenu)('keeps $pick when Back reaches an older Contact entry in $screenName without session writes', async scenario => {
    const { browser, state, pick, lang, target, screenName } = scenario;
    const { detectLanguage, setNavigationType, rerender, unmount } = await renderMenuWithoutSessionWrites(scenario);
    fireEvent.click(screen.getByRole('button', { name: 'contact_title' }));
    expect(new URLSearchParams(location.search).get('lng')).toBe(browser.slice(0, 2));
    fireEvent.click(screen.getByRole('button', { name: 'contact_back' }));
    fireEvent.click(screen.getByRole('button', { name: pick }));
    rerender(<App />);
    expect(location.pathname + location.search + location.hash).toBe(target);
    fireEvent.click(screen.getByRole('button', { name: screenName === 'lobby' ? 'online_multiplayer_button' : 'start_battle_button' }));
    const length = history.length;
    await act(async () => {
      const moved = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
      history.back();
      await moved;
    });
    expect(screen.queryByRole('heading', { name: 'contact_title' })).toBeNull();
    if (screenName === 'lobby') expect(screen.getByRole('button', { name: 'online_back_to_local' })).toBeDefined();
    else expect(screen.getByTestId('game-canvas-mock')).toBeDefined();
    expect(location.pathname + location.search + location.hash).toBe(target);
    expect(history.length).toBe(length);
    expect(sessionStorageData.has('tankwars-language-choice')).toBe(false);
    unmount();
    setNavigationType('reload');
    expect(await detectLanguage()).toBe(lang);
    expect(history.state).toEqual({ ...state, tankwarsLanguage: lang });
  });

  it('preserves menu state through the skip link, a language switch and back/forward', async () => {
    history.replaceState({ keep: 7 }, '', '/?lng=en&from=guide');
    const { rerender } = render(<App />);
    const replace = vi.spyOn(history, 'replaceState');
    await navigateFragment(() => fireEvent.click(screen.getByRole('link', { name: 'skip_to_content' })));
    expect(history.state).toEqual({ keep: 7, tankwarsLanguage: 'en' });
    expect(replace).toHaveBeenCalledOnce();
    const length = history.length;
    fireEvent.click(screen.getByRole('button', { name: 'FR' }));
    rerender(<App />);
    for (const [direction, hash] of [['back', ''], ['forward', '#main-content']] as const) {
      await navigateFragment(() => history[direction]());
      expect(location.pathname + location.search + location.hash).toBe(`/fr/?from=guide${hash}`);
      expect(history.state).toEqual({ keep: 7, tankwarsLanguage: 'fr' });
      expect(history.length).toBe(length);
    }
  });

  it.each([
    ['SecurityError', 'SecurityError'],
    ['DataCloneError', 'DataCloneError'],
    ['unknown-private-name', 'Unexpected error'],
  ])('reports a safe reason when menu history throws %s', (name, reason) => {
    translationState.language = 'fr';
    const url = '/?from=private-value#private-fragment';
    history.replaceState({}, '', url);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(history, 'replaceState').mockImplementationOnce(() => {
      throw new DOMException(`History rejected ${url}`, name);
    });
    render(<App />);
    expect(log.mock.calls).toEqual([['[TankWars] Menu language history update failed', reason]]);
    expect(location.pathname + location.search + location.hash).toBe(url);
  });

  it('captures invitations on /fr/ without rewriting path while in online lobby', () => {
    translationState.language = 'fr';
    window.history.replaceState({ keep: 99 }, '', '/fr/?other=yes&room=ROOM77&slot=1&token=TOK77#invite');
    render(<App />);

    expect(screen.getByRole('button', { name: 'join_room_btn' })).toBeDefined();
    expect(readParticipation()?.token).toBe('TOK77');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/fr/?other=yes#invite');
    expect(window.history.state).toEqual({ keep: 99 });
  });

  it.each(['/', '/TankWars/'])('keeps the displayed language on back and forward within the menu under %s', async (base) => {
    vi.stubEnv('BASE_URL', base);
    translationState.language = 'fr';
    history.replaceState({ entry: 1 }, '', `${base}fr/?from=docs`);
    const { rerender } = render(<App />);
    history.pushState({ entry: 2 }, '', '#main-content');
    translationState.language = 'en';
    rerender(<App />);
    const length = history.length;

    for (const [direction, entry, hash] of [['back', 1, ''], ['forward', 2, '#main-content']] as const) {
      await act(async () => {
        const traversed = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
        history[direction]();
        await traversed;
      });
      expect(location.pathname + location.search + location.hash).toBe(`${base}?from=docs${hash}`);
      expect(history.state).toEqual({ entry });
      expect(history.length).toBe(length);
    }
  });

  it('aligns mirror menu URLs under BASE_URL /TankWars/', () => {
    deploymentMode.hotseatOnly = true;
    vi.stubEnv('MODE', 'github-pages');
    vi.stubEnv('BASE_URL', '/TankWars/');
    translationState.language = 'fr';
    window.history.replaceState({ keep: true }, '', '/TankWars/?x=1#m');
    render(<App />);

    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/TankWars/fr/?x=1#m');
    expect(window.history.state).toEqual({ keep: true });
    expectMetadata('seo_title', 'seo_mirror_description', 'noindex, follow', 'https://tankwars-game.com/fr/');
  });

  it('strips explicit ?lng=en on the visible menu, keeps other params, hash, state fields and mirror base, and remembers the choice in history.state', () => {
    translationState.language = 'en';
    window.history.replaceState({ keep: 7 }, '', '/?utm=1&lng=en#top');
    const first = render(<App />);

    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?utm=1#top');
    expect(window.history.state).toEqual({ keep: 7, tankwarsLanguage: 'en' });
    expectMetadata('seo_title', 'seo_description', undefined, 'https://tankwars-game.com/');
    first.unmount();

    deploymentMode.hotseatOnly = true;
    vi.stubEnv('MODE', 'github-pages');
    vi.stubEnv('BASE_URL', '/TankWars/');
    window.history.replaceState({ keep: 8 }, '', '/TankWars/?lng=en#m');
    render(<App />);

    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/TankWars/#m');
    expect(window.history.state).toEqual({ keep: 8, tankwarsLanguage: 'en' });
  });

  it('keeps ?lng=en untouched during online lobby invitation capture and cleans only invitation params', () => {
    translationState.language = 'en';
    window.history.replaceState({ keep: 12 }, '', '/?room=ROOM77&slot=1&token=TOK77&lng=en#invite');
    render(<App />);

    expect(screen.getByRole('button', { name: 'join_room_btn' })).toBeDefined();
    expect(readParticipation()?.token).toBe('TOK77');
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/?lng=en#invite');
    expect(window.history.state).toEqual({ keep: 12 });
  });
});
