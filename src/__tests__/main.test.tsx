// @vitest-environment jsdom
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const render = vi.hoisted(() => vi.fn());
vi.mock('react-dom/client', () => ({
  createRoot: vi.fn(() => ({ render })),
}));

vi.mock('../App.tsx', () => ({
  default: () => null,
}));

describe('main.tsx', () => {
  const originalEnvProd = import.meta.env.PROD;
  const neutralizedConsoleMethods = [
    'log',
    'info',
    'warn',
    'debug',
    'trace',
    'group',
    'groupCollapsed',
    'groupEnd',
    'time',
    'timeEnd',
  ] as const;
  const originalConsoleMethods = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
    trace: console.trace,
    group: console.group,
    groupCollapsed: console.groupCollapsed,
    groupEnd: console.groupEnd,
    time: console.time,
    timeEnd: console.timeEnd,
  };
  const originalServiceWorkerDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    'serviceWorker',
  );
  let loadListener: EventListenerOrEventListenerObject | undefined;

  const dispatchCapturedLoad = async () => {
    expect(loadListener).toBeDefined();

    const loadEvent = new Event('load');
    if (typeof loadListener === 'function') {
      loadListener.call(window, loadEvent);
    } else {
      loadListener?.handleEvent(loadEvent);
    }

    await new Promise<void>((resolve) => process.nextTick(resolve));
  };

  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.resetModules();
    render.mockClear();
    (import.meta.env as Record<string, unknown>).PROD = true;
    loadListener = undefined;

    // Mock navigator.serviceWorker
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        register: vi.fn().mockResolvedValue({}),
        controller: { postMessage: vi.fn() },
        addEventListener: vi.fn(),
      },
      writable: true,
      configurable: true,
    });

    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => {
      if (type === 'load') {
        loadListener = listener;
      }
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:https://tankwars.example/document'; }
      static revokeObjectURL = vi.fn();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    (import.meta.env as Record<string, unknown>).PROD = originalEnvProd;
    Object.assign(console, originalConsoleMethods);
    if (originalServiceWorkerDescriptor) {
      Object.defineProperty(navigator, 'serviceWorker', originalServiceWorkerDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
    loadListener = undefined;
  });

  it('handles service worker registration success', async () => {
    await import('../main');

    expect(render).toHaveBeenCalledOnce();
    expect(window.addEventListener).toHaveBeenCalledWith('load', expect.any(Function));

    await dispatchCapturedLoad();

    expect(navigator.serviceWorker.register).toHaveBeenCalledTimes(1);
    expect(navigator.serviceWorker.register).toHaveBeenCalledWith('/sw.js');
  });

  it('renders without service worker support', async () => {
    Reflect.deleteProperty(navigator, 'serviceWorker');
    await import('../main');
    expect(render).toHaveBeenCalledOnce();
    expect(loadListener).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('renders when the service worker getter denies access', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      get() { throw new DOMException('blocked ?token=private', 'SecurityError'); },
    });
    await import('../main');
    expect(render).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Service Worker'), 'SecurityError');
    await dispatchCapturedLoad();
    expect(console.error).toHaveBeenCalledWith('Service Worker registration failed', 'SecurityError');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private');
  });

  it('keeps rendering, registering and announcing after a controller rejects a message', async () => {
    const postMessage = vi.mocked(navigator.serviceWorker.controller!.postMessage);
    const fail = () => { throw new DOMException('redundant', 'InvalidStateError'); };
    postMessage.mockImplementationOnce(fail).mockImplementationOnce(fail);
    await import('../main');
    expect(render).toHaveBeenCalledOnce();
    await dispatchCapturedLoad();
    expect(navigator.serviceWorker.register).toHaveBeenCalledWith('/sw.js');
    const [type, listener] = vi.mocked(navigator.serviceWorker.addEventListener).mock.calls[0];
    if (typeof listener !== 'function') throw new Error('Missing controllerchange listener');
    listener.call(navigator.serviceWorker, new Event(type));
    expect(console.error).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Service Worker'), 'InvalidStateError');
    listener.call(navigator.serviceWorker, new Event(type));
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'game-document', url: 'blob:https://tankwars.example/document' });
  });

  it.each(['throws', 'is missing'] as const)('announces an unavailable marker, then the discard of the page, when createObjectURL %s', async (failure) => {
    if (failure === 'throws') {
      vi.spyOn(URL, 'createObjectURL').mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    } else {
      vi.stubGlobal('URL', class extends URL {});
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: undefined });
    }
    await import('../main');
    expect(render).toHaveBeenCalledOnce();
    if (failure === 'throws') {
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Service Worker'), 'SecurityError');
    }
    const postMessage = vi.mocked(navigator.serviceWorker.controller!.postMessage);
    expect(postMessage.mock.calls).toEqual([[{ type: 'game-document', url: null }]]);
    const listeners = vi.mocked(window.addEventListener).mock.calls.filter(([name]) => name === 'pagehide');
    expect(listeners).toHaveLength(1);
    const listener = listeners[0][1];
    if (typeof listener !== 'function') throw new Error('Missing pagehide listener');
    // Back/forward cache: the page may return and still needs its release.
    listener.call(window, new PageTransitionEvent('pagehide', { persisted: true }));
    expect(postMessage).toHaveBeenCalledTimes(1);
    listener.call(window, new PageTransitionEvent('pagehide', { persisted: false }));
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'game-document-closed' });
    await dispatchCapturedLoad();
    expect(navigator.serviceWorker.register).toHaveBeenCalledWith('/sw.js');
  });

  it('keeps unloading when the discard notice is rejected by the controller', async () => {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    await import('../main');
    const listener = vi.mocked(window.addEventListener).mock.calls.find(([name]) => name === 'pagehide')?.[1];
    if (typeof listener !== 'function') throw new Error('Missing pagehide listener');
    vi.mocked(navigator.serviceWorker.controller!.postMessage).mockImplementationOnce(() => {
      throw new DOMException('redundant', 'InvalidStateError');
    });
    expect(() => listener.call(window, new PageTransitionEvent('pagehide', { persisted: false }))).not.toThrow();
    expect(console.error).toHaveBeenLastCalledWith('Service Worker document discard notice failed', 'InvalidStateError');
  });

  it('releases the marker immediately if pagehide cleanup cannot be installed', async () => {
    vi.mocked(window.addEventListener).mockImplementation((type, listener) => {
      if (type === 'load') loadListener = listener;
      if (type === 'pagehide') throw new DOMException('blocked', 'SecurityError');
    });
    await import('../main');
    expect(render).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:https://tankwars.example/document');
    expect(navigator.serviceWorker.controller?.postMessage).toHaveBeenCalledWith({ type: 'game-document', url: null });
    await dispatchCapturedLoad();
    expect(navigator.serviceWorker.register).toHaveBeenCalledWith('/sw.js');
  });

  it('sends the same document URL to the initial and replacement controllers', async () => {
    await import('../main');
    const message = { type: 'game-document', url: 'blob:https://tankwars.example/document' };
    expect(navigator.serviceWorker.controller?.postMessage).toHaveBeenCalledWith(message);
    const postMessage = vi.fn();
    Object.defineProperty(navigator.serviceWorker, 'controller', { value: { postMessage } });
    const [type, listener] = vi.mocked(navigator.serviceWorker.addEventListener).mock.calls[0];
    expect(type).toBe('controllerchange');
    if (typeof listener !== 'function') throw new Error('Missing controllerchange listener');
    listener.call(navigator.serviceWorker, new Event(type));
    expect(postMessage).toHaveBeenCalledWith(message);
  });

  it('revokes the document URL only when pagehide discards the page', async () => {
    await import('../main');
    // The revocable URL is the signal: no separate discard notice is sent.
    expect(vi.mocked(window.addEventListener).mock.calls.filter(([name]) => name === 'pagehide')).toHaveLength(1);
    const listener = vi.mocked(window.addEventListener).mock.calls.find(([name]) => name === 'pagehide')?.[1];
    if (typeof listener !== 'function') throw new Error('Missing pagehide listener');
    listener.call(window, new PageTransitionEvent('pagehide', { persisted: true }));
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    listener.call(window, new PageTransitionEvent('pagehide', { persisted: false }));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:https://tankwars.example/document');
  });

  it('keeps the root-scoped service worker out of GitHub Pages project builds', async () => {
    vi.stubEnv('BASE_URL', '/TankWars/');
    await import('../main');

    expect(loadListener).toBeUndefined();
    expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
  });

  it('handles a synchronous service worker registration error', async () => {
    vi.mocked(navigator.serviceWorker.register).mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    await import('../main');
    expect(render).toHaveBeenCalledOnce();
    await dispatchCapturedLoad();
    expect(console.error).toHaveBeenCalledWith('Service Worker registration failed', 'SecurityError');
  });

  it.each([
    [new TypeError('Registration denied for /?token=private'), 'TypeError'],
    ['Registration denied for /?token=private', 'Unexpected error'],
  ] as const)('reports rejected registration without leaking the URL (%s)', async (error, reason) => {
    vi.mocked(navigator.serviceWorker.register).mockRejectedValue(error);
    await import('../main');
    expect(render).toHaveBeenCalledOnce();
    await dispatchCapturedLoad();
    expect(vi.mocked(console.error).mock.calls).toEqual([['Service Worker registration failed', reason]]);
  });

  it('neutralizes console methods in production', async () => {
    await import('../main');

    neutralizedConsoleMethods.forEach((method) => {
      expect(console[method].name).toBe('noop');
    });

    // Verify noop works
    expect(() => console.log('test')).not.toThrow();
  });

  it('does not register service worker or neutralize console if not in PROD', async () => {
    (import.meta.env as Record<string, unknown>).PROD = false;

    await import('../main');

    expect(window.addEventListener).not.toHaveBeenCalled();
    expect(loadListener).toBeUndefined();
    neutralizedConsoleMethods.forEach((method) => {
      expect(console[method]).toBe(originalConsoleMethods[method]);
    });

    expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
  });
});
