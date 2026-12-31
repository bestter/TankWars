import { describe, it, expect, vi } from 'vitest';
import worker, { type Env } from '../index';

const TEST_ROOM_ID = '11111111-1111-4111-8111-111111111111';

describe('Worker Entrypoint', () => {
  const expectSecurityHeaders = (response: Response): void => {
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
  };

  const createMockEnv = () => {
    const mockStub = {
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    };
    const mockNamespace = {
      idFromName: vi.fn().mockReturnValue({ toString: () => 'mock-id' }),
      get: vi.fn().mockReturnValue(mockStub),
    } as unknown as DurableObjectNamespace;

    const env: Env = {
      GAME_ROOM: mockNamespace,
      RATE_LIMITER: {
        idFromName: vi.fn().mockReturnValue({ toString: () => 'rate-limit-id' }),
        get: vi.fn().mockReturnValue({ fetch: vi.fn().mockResolvedValue(new Response(null, { status: 204 })) }),
      } as unknown as DurableObjectNamespace,
    };

    return { env, mockStub, mockNamespace };
  };

  it.each([
    ['GET', '/robots.txt', 200],
    ['OPTIONS', '/robots.txt', 204],
    ['HEAD', '/robots.txt', 404],
    ['POST', '/robots.txt', 404],
    ['GET', '/robots.txt/', 404],
    ['GET', '/unknown', 404],
  ] as const)('handles %s %s without resolving a Durable Object', async (method, path, status) => {
    const { env } = createMockEnv();
    const response = await worker.fetch(new Request(`https://api.example${path}`, { method }), env);
    expect(response.status).toBe(status);
    expectSecurityHeaders(response);
    expect(response.headers.get('Vary')).toBe('Origin');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeTruthy();
    if (status === 200) {
      expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
      expect(await response.text()).toMatch(/^User-agent: \*\nDisallow: \/\n?$/);
    }
    for (const namespace of [env.GAME_ROOM, env.RATE_LIMITER]) {
      expect(namespace.idFromName).not.toHaveBeenCalled();
      expect(namespace.get).not.toHaveBeenCalled();
    }
  });

  it.each(['/api/rooms', `/api/rooms/${TEST_ROOM_ID}/join`])('preserves a delegated 503 on POST %s', async path => {
    const { env, mockStub } = createMockEnv();
    mockStub.fetch.mockResolvedValue(new Response('Unavailable', { status: 503 }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await worker.fetch(new Request(`https://api.example${path}`, { method: 'POST', body: '{}' }), env);
      expect(response.status).toBe(503);
      expectSecurityHeaders(response);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Internal Server Error' });
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['POST', '/api/rooms'],
    ['GET', `/api/rooms/${TEST_ROOM_ID}/ws`],
  ])('limits exception logs to method and path on %s %s', async (method, path) => {
    const { env, mockStub } = createMockEnv();
    const request = new Request(`https://api.example${path}?slot=0&token=synthetic-secret`, {
      method,
      ...(method === 'GET' ? { headers: { Upgrade: 'websocket' } } : { body: '{"private":"body"}' }),
    });
    mockStub.fetch.mockRejectedValue(Object.assign(new Error(request.url), { name: 'SecretToken123' }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await worker.fetch(request, env);
      expect(mockStub.fetch).toHaveBeenCalledOnce();
      expect(response.status).toBe(500);
      expectSecurityHeaders(response);
      expect(response.headers.get('Vary')).toBe('Origin');
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeTruthy();
      expect(response.headers.get('Content-Type')).toBe('application/json');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Internal Server Error' });
      expect(log).toHaveBeenCalledExactlyOnceWith('[Worker] Unhandled request error', method, path);
    } finally {
      log.mockRestore();
    }
  });

  describe('/api/health', () => {
    it('prevents caching a router failure even outside the invitation routes', async () => {
      const { env } = createMockEnv();
      const request = new Request('https://api.example/api/health');
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const now = vi.spyOn(Date, 'now').mockImplementationOnce(() => { throw new Error('Clock unavailable'); });
      try {
        const response = await worker.fetch(request, env);
        expect(response.status).toBe(500);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(log).toHaveBeenCalledExactlyOnceWith('[Worker] Unhandled request error', 'GET', '/api/health');
      } finally {
        now.mockRestore();
        log.mockRestore();
      }
    });

    it('returns ok status', async () => {
      const { env } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/health');
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(200);
      const data = (await response.json()) as {
        ok: boolean;
        service: string;
        protocolVersion: number;
        minimumClientProtocolVersion: number;
      };
      expect(data.ok).toBe(true);
      expect(data.service).toBe('tankwars-api');
      expect(data.protocolVersion).toBe(10);
      expect(data.minimumClientProtocolVersion).toBe(10);
      expectSecurityHeaders(response);
    });
  });

  describe('CORS preflight', () => {
    it('adds CORS, Vary: Origin and security headers when local origins are enabled', async () => {
      const { env } = createMockEnv();
      env.ALLOW_LOCAL_ORIGINS = 'true';
      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:5173' },
      });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
      expect(response.headers.get('Vary')).toContain('Origin');
      expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
      expectSecurityHeaders(response);
    });

    it('rejects localhost Origin in production when ALLOW_LOCAL_ORIGINS is unset', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:5173',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ numPlayers: 2 }),
      });
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(403);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });
  });

  describe('/api/rooms', () => {
    it.each([
      [{}, { freeWeapons: false, freeAdvisor: true }],
      [{ freeAdvisor: false }, { freeWeapons: false, freeAdvisor: false }],
      [{ freeWeapons: true }, { freeWeapons: true, freeAdvisor: true }],
      [{ freeWeapons: true, freeAdvisor: true }, { freeWeapons: true, freeAdvisor: true }],
      [{ freeWeapons: false, freeAdvisor: false }, { freeWeapons: false, freeAdvisor: false }],
    ])('forwards effective room settings from %j', async (payload, settings) => {
      const { env, mockStub } = createMockEnv();
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numPlayers: 2, ...payload }),
      }), env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
      const forwarded = mockStub.fetch.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(forwarded.body))).toMatchObject(settings);
    });

    it.each([
      { freeAdvisor: null }, { freeAdvisor: 'false' },
      { freeWeapons: null }, { freeWeapons: 'true' },
      { freeWeapons: true, freeAdvisor: false },
    ])('rejects invalid room settings %j before resolving the Durable Object', async (payload) => {
      const { env, mockNamespace } = createMockEnv();
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numPlayers: 2, ...payload }),
      }), env);
      expect(response.status).toBe(400);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it('rejects a disallowed browser Origin before creating a room', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        headers: {
          Origin: 'https://malicious-site.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ numPlayers: 2 }),
      });

      const response = await worker.fetch(request, env);

      expect(response.status).toBe(403);
      expect(response.headers.get('content-type')).toBe('application/json');
      await expect(response.json()).resolves.toEqual({
        error: 'Forbidden: Invalid Origin',
      });
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      expectSecurityHeaders(response);
    });

    it('does not rewrite missing or unknown AI profiles onto the combat slot', async () => {
      const { env, mockStub } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        headers: {
          Origin: 'https://tankwars.pages.dev',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          numPlayers: 3,
          slots: [
            { type: 'human' },
            { type: 'ai' },
            { type: 'ai', aiProfile: 'future-profile' },
          ],
        }),
      });

      const response = await worker.fetch(request, env);

      expect(response.status).toBe(200);
      const forwardedInit = mockStub.fetch.mock.calls[0]?.[1] as RequestInit;
      const forwardedBody = JSON.parse(String(forwardedInit.body)) as {
        slotConfigs: Array<{ type: string; aiProfile?: string }>;
      };
      expect(forwardedBody.slotConfigs).toEqual([
        { type: 'human' },
        { type: 'ai' },
        { type: 'ai' },
      ]);
    });

    it.each([
      ['null slots', null],
      ['non-array slots', { type: 'human' }],
      ['wrong count', [{ type: 'human' }]],
      ['null seats', [null, null]],
      ['array seat', [[], { type: 'ai' }]],
      ['primitive seat', [{ type: 'human' }, 123]],
      ['missing type', [{}, { type: 'ai' }]],
      ['unknown type', [{ type: 'evil' }, { type: 'ai' }]],
      ['null AI profile', [{ type: 'human' }, { type: 'ai', aiProfile: null }]],
      ['non-string human profile', [{ type: 'human', aiProfile: 123 }, { type: 'ai' }]],
      ['duplicate colors', [{ type: 'human', color: '#5555FF' }, { type: 'ai', color: '#5555FF' }]],
      ['non-palette color', [{ type: 'human' }, { type: 'ai', color: '#000000' }]],
      ['non-exact spelling', [{ type: 'human' }, { type: 'ai', color: '#ff5555' }]],
      ['null color', [{ type: 'human' }, { type: 'ai', color: null }]],
      ['wrong color type', [{ type: 'human' }, { type: 'ai', color: 123 }]],
    ])('rejects %s before resolving the Durable Object', async (_label, slots) => {
      const { env, mockNamespace, mockStub } = createMockEnv();
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ numPlayers: 2, slots }),
      }), env);
      expect(response.status).toBe(400);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      expect(mockStub.fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['no human seat', [{ type: 'ai' }, { type: 'ai' }]],
      ['a name on a guest seat', [{ type: 'human', name: 'Host' }, { type: 'human', name: 'Guest' }]],
      ['an empty host name', [{ type: 'human', name: '   ' }, { type: 'ai' }]],
      ['a host name with a lone surrogate', [{ type: 'human', name: 'A\ud83d' }, { type: 'ai' }]],
      ['a malformed AI name', [{ type: 'human' }, { type: 'ai', name: 'A\ude00' }]],
      ['a host name over 16 characters', [{ type: 'human', name: 'X'.repeat(17) }, { type: 'ai' }]],
      ['a non-string AI name', [{ type: 'human' }, { type: 'ai', name: 42 }]],
      ['case-insensitive duplicate names', [{ type: 'human', name: 'Alice' }, { type: 'ai', name: ' alice ' }]],
    ])('rejects %s with HTTP 400 before creating the room (#491)', async (_label, slots) => {
      const { env, mockNamespace, mockStub } = createMockEnv();
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ numPlayers: 2, slots }),
      }), env);
      await expectBodyRejection(response, 400);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      expect(mockStub.fetch).not.toHaveBeenCalled();
    });

    it('forwards the host and AI names chosen at creation, with an AI playing first (#491)', async () => {
      const { env, mockStub } = createMockEnv();
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ numPlayers: 3, slots: [
          { type: 'ai', aiProfile: 'v4-smart', name: 'Robo' },
          { type: 'human', name: ' Alice ' },
          { type: 'human' },
        ] }),
      }), env);
      expect(response.status).toBe(200);
      const forwarded = JSON.parse(String((mockStub.fetch.mock.calls[0]?.[1] as RequestInit).body)) as {
        slotConfigs: Array<{ type: string; name?: string }>;
      };
      expect(forwarded.slotConfigs.map(({ type, name }) => ({ type, name }))).toEqual([
        { type: 'ai', name: 'Robo' }, { type: 'human', name: ' Alice ' }, { type: 'human', name: undefined },
      ]);
    });

    it.each([
      [5, 4], [1, 2], [2.5, 2], ['2', 2], [null, 2], [undefined, 2], [{ toString: null }, 2],
    ] as const)('rejects raw numPlayers %j with %i explicit seats before resolving the room', async (numPlayers, count) => {
      const { env, mockNamespace, mockStub } = createMockEnv();
      const slots = Array.from({ length: count }, () => ({ type: 'human' }));
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ numPlayers, slots }),
      }), env);
      await expectBodyRejection(response, 400);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      expect(mockStub.fetch).not.toHaveBeenCalled();
    });

    it('keeps historical player count normalization when slots are omitted', async () => {
      const { env, mockStub } = createMockEnv();
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST', body: JSON.stringify({ numPlayers: 5 }),
      }), env);
      expect(response.status).toBe(200);
      const forwarded = mockStub.fetch.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(String(forwarded.body))).toMatchObject({
        numPlayers: 4, slotConfigs: [{ type: 'human' }, { type: 'ai' }, { type: 'ai' }, { type: 'ai' }],
      });
    });

    it.each([
      [{ toString: null }],
      [{ valueOf: null, toString: null }],
    ])('normalizes non-coercible numPlayers %j without throwing when slots are omitted', async (numPlayers) => {
      const { env, mockStub } = createMockEnv();
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ numPlayers }),
      }), env);
      expect(response.status).toBe(200);
      const forwarded = mockStub.fetch.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(String(forwarded.body))).toMatchObject({
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'ai' }],
      });
    });

    it('preserves explicit AI profiles and colors and omits profile on default AI slots', async () => {
      const explicitCase = createMockEnv();
      const defaultCase = createMockEnv();
      const explicit = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        headers: {
          Origin: 'https://tankwars.pages.dev',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          numPlayers: 2,
          slots: [
            { type: 'human' },
            { type: 'ai', aiProfile: 'v4-smart', color: '#B300FF' },
          ],
        }),
      });
      const defaulted = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        headers: {
          Origin: 'https://tankwars.pages.dev',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ numPlayers: 2 }),
      });

      expect((await worker.fetch(explicit, explicitCase.env)).status).toBe(200);
      expect((await worker.fetch(defaulted, defaultCase.env)).status).toBe(200);

      const explicitBody = JSON.parse(
        String((explicitCase.mockStub.fetch.mock.calls[0]?.[1] as RequestInit).body),
      ) as { slotConfigs: Array<{ type: string; aiProfile?: string }> };
      const defaultBody = JSON.parse(
        String((defaultCase.mockStub.fetch.mock.calls[0]?.[1] as RequestInit).body),
      ) as { slotConfigs: Array<{ type: string; aiProfile?: string }> };

      expect(explicitBody.slotConfigs).toEqual([
        { type: 'human' },
        { type: 'ai', aiProfile: 'v4-smart', color: '#B300FF' },
      ]);
      expect(defaultBody.slotConfigs).toEqual([
        { type: 'human' },
        { type: 'ai' },
      ]);
    });

    const expectBodyRejection = async (response: Response, status: 400 | 413) => {
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
      await expect(response.json()).resolves.toEqual({
        error: status === 413 ? 'Payload too large' : 'Invalid room request',
      });
    };

    it.each([
      ['4097', 413], ['9'.repeat(320), 413],
      ['4097, 4097', 400], ['abc', 400], ['-1', 400], ['', 400],
      ['0x2000', 400], ['1e5', 400], ['2.0', 400], ['+2', 400],
    ] as const)('rejects Content-Length %j with %i before either Durable Object', async (length, status) => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        headers: { 'Content-Length': length },
        body: '{}',
      });

      const response = await worker.fetch(request, env);

      await expectBodyRejection(response, status);
      expect(request.bodyUsed).toBe(false);
      expect(env.RATE_LIMITER.idFromName).not.toHaveBeenCalled();
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it.each([undefined, '10'])('cancels an oversized stream with Content-Length %s after rate limiting', async length => {
      const { env, mockNamespace } = createMockEnv();
      let pulledChunks = 0;
      let finishCancellation: (() => void) | undefined;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulledChunks++;
          if (pulledChunks > 10) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(2048).fill(0x20));
        },
        cancel() {
          return new Promise<void>(resolve => { finishCancellation = resolve; });
        },
      });
      const getReader = vi.spyOn(body, 'getReader');
      const init: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        headers: length === undefined ? {} : { 'Content-Length': length },
        body,
        duplex: 'half',
      };
      const request = new Request('https://tankwars.pages.dev/api/rooms', init);

      const response = await worker.fetch(request, env);

      // The 413 must be available before the source finishes cancelling.
      expect(finishCancellation).toBeDefined();
      finishCancellation?.();
      await expectBodyRejection(response, 413);
      expect(env.RATE_LIMITER.idFromName).toHaveBeenCalledOnce();
      expect(env.RATE_LIMITER.idFromName).toHaveBeenCalledBefore(getReader);
      expect(body.locked).toBe(false);
      expect(pulledChunks).toBeLessThanOrEqual(4);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it('rejects a stream failure even after receiving a complete JSON object', async () => {
      const { env, mockNamespace } = createMockEnv();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"numPlayers":4}'));
        },
        pull(controller) {
          controller.error(new Error('synthetic-secret'));
        },
      });
      const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', init), env);
        await expectBodyRejection(response, 400);
        expect(log).toHaveBeenCalledExactlyOnceWith('[Worker] Failed to read POST /api/rooms body');
        expect(body.locked).toBe(false);
        expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it('rejects a locked request without releasing another reader', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', { method: 'POST', body: '{}' });
      const reader = request.body?.getReader();
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expectBodyRejection(await worker.fetch(request, env), 400);
        expect(log).toHaveBeenCalledExactlyOnceWith('[Worker] Failed to read POST /api/rooms body');
        expect(request.body?.locked).toBe(true);
        expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        reader?.releaseLock();
      }
    });

    it('does not treat a previously consumed request as an empty body', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', { method: 'POST', body: '{"numPlayers":4}' });
      await request.text();
      await expectBodyRejection(await worker.fetch(request, env), 400);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    const invalidUtf8 = new TextEncoder().encode('{"pad":"x"}');
    invalidUtf8[invalidUtf8.byteLength - 3] = 0xff; // Replacing the bad byte with U+FFFD would yield valid JSON.
    it.each([
      ['invalid JSON', '{"token":"synthetic-secret",'],
      ['invalid UTF-8 inside a JSON string', invalidUtf8],
    ] as const)('rejects %s without logging request data', async (_, body) => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', { method: 'POST', body });
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expectBodyRejection(await worker.fetch(request, env), 400);
        expect(log).toHaveBeenCalledExactlyOnceWith('[Worker] Invalid UTF-8 or JSON in POST /api/rooms body');
        expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it.each(['[]', 'null'])('rejects %s instead of creating a default room', async body => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', { method: 'POST', body });
      await expectBodyRejection(await worker.fetch(request, env), 400);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it.each([undefined, '', '{}'])('rejects a shorter body than declared (%j)', async body => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST', headers: { 'Content-Length': '10' }, body,
      });
      await expectBodyRejection(await worker.fetch(request, env), 400);
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it.each([undefined, '', '{}'])('preserves default settings for %j', async body => {
      const { env, mockStub } = createMockEnv();
      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST', headers: { 'Content-Length': body ? '002' : '0' }, body,
      });
      expect((await worker.fetch(request, env)).status).toBe(200);
      const forwarded = mockStub.fetch.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(forwarded.body))).toMatchObject({ numPlayers: 2, freeAdvisor: true, freeWeapons: false });
    });

    it('accepts a split UTF-8 BOM and empty chunks before a room configuration', async () => {
      const { env, mockStub } = createMockEnv();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0xef]));
          controller.enqueue(new Uint8Array());
          controller.enqueue(new Uint8Array([0xbb, 0xbf]));
          controller.enqueue(new TextEncoder().encode('{"numPlayers":3}'));
          controller.close();
        },
      });
      const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
      const response = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', init), env);
      expect(response.status).toBe(200);
      const forwarded = mockStub.fetch.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(forwarded.body))).toMatchObject({ numPlayers: 3 });
    });

    it('accepts exact 4096-byte UTF-8 payloads without Content-Type and rejects 4097-byte payloads', async () => {
      const { env, mockStub } = createMockEnv();
      const prefix = '{"numPlayers":4,"freeAdvisor":false,"pad":"';
      const suffix = '"}';
      const exactPayload = new TextEncoder().encode(
        `${prefix}${'é'.repeat(2000)}${'a'.repeat(4096 - prefix.length - suffix.length - 4000)}${suffix}`,
      );
      expect(exactPayload.byteLength).toBe(4096);

      const request = new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST', headers: { 'Content-Length': '4096' }, body: exactPayload,
      });
      expect(request.headers.has('Content-Type')).toBe(false);
      const okResponse = await worker.fetch(request, env);
      expect(okResponse.status).toBe(200);
      expect(mockStub.fetch).toHaveBeenCalledOnce();
      const forwarded = mockStub.fetch.mock.calls[0]?.[1] as RequestInit;
      expect(JSON.parse(String(forwarded.body))).toMatchObject({ numPlayers: 4, freeAdvisor: false });

      const tooLargePayload = new Uint8Array(4097);
      tooLargePayload.set(exactPayload);
      tooLargePayload[4096] = 0x20;
      const overflowCase = createMockEnv();
      const tooLargeResponse = await worker.fetch(new Request('https://tankwars.pages.dev/api/rooms', {
        method: 'POST',
        body: tooLargePayload,
      }), overflowCase.env);
      await expectBodyRejection(tooLargeResponse, 413);
      expect(overflowCase.mockNamespace.idFromName).not.toHaveBeenCalled();
    });
  });

  describe('/api/rooms/:roomId/join', () => {
    it.each(['absent', 'exact', 'maximum'] as const)('forwards the invitation untouched and returns non-cacheable settings (Content-Length %s)', async (length) => {
      const { env, mockStub } = createMockEnv();
      const settings = { ok: true, numPlayers: 2, freeWeapons: true, freeAdvisor: true };
      mockStub.fetch.mockResolvedValue(Response.json(settings));
      const invitation = { slot: 1, token: 'synthetic-token' };
      const body = new TextEncoder().encode(JSON.stringify(invitation).padEnd(length === 'maximum' ? 2048 : 0));
      const headers = new Headers({ 'Content-Type': 'application/json' });
      if (length !== 'absent') headers.set('Content-Length', String(body.byteLength));
      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
        method: 'POST', headers, body,
      });
      const response = await worker.fetch(request, env);
      expect(mockStub.fetch).toHaveBeenCalledExactlyOnceWith(request);
      expect(request.bodyUsed).toBe(false);
      expect(new URL(request.url).search).toBe('');
      await expect(request.json()).resolves.toEqual(invitation);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
      await expect(response.json()).resolves.toEqual(settings);
    });

    it('rejects a disallowed browser Origin before joining a room', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
        method: 'POST',
        headers: { Origin: 'https://malicious-site.com' },
      });

      const response = await worker.fetch(request, env);

      expect(response.status).toBe(403);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({
        error: 'Forbidden: Invalid Origin',
      });
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      expectSecurityHeaders(response);
    });

    it.each(['room1', 'a'.repeat(257), '11111111-1111-1111-8111-111111111111', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'])(
      'rejects non-UUIDv4 roomId (%s) without waking a GameRoom DO',
      async (badRoomId) => {
        const { env, mockNamespace } = createMockEnv();
        const request = new Request(`https://tankwars.pages.dev/api/rooms/${badRoomId}/join`, {
          method: 'POST',
        });
        const response = await worker.fetch(request, env);

        expect(response.status).toBe(400);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const data = (await response.json()) as { error: string };
        expect(data.error).toBe('Invalid room ID');
        expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      },
    );

    it('accepts valid UUIDv4 roomId', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
        method: 'POST',
      });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(200);
      expect(mockNamespace.idFromName).toHaveBeenCalledWith(TEST_ROOM_ID);
    });

    it('rejects multi-segment path traversal on /join without waking a GameRoom DO', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/extra/join`, {
        method: 'POST',
      });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid room ID' });
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it('enforces RATE_LIMITER on /api/rooms/:roomId/join before waking a GameRoom DO', async () => {
      const { env, mockNamespace } = createMockEnv();
      env.RATE_LIMITER = {
        idFromName: vi.fn().mockReturnValue({ toString: () => 'rate-limit-id' }),
        get: vi.fn().mockReturnValue({
          fetch: vi.fn().mockResolvedValue(
            new Response(null, { status: 429, headers: { 'Retry-After': '42' } }),
          ),
        }),
      } as unknown as DurableObjectNamespace;

      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
        method: 'POST',
      });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(429);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
      expect(response.headers.get('Retry-After')).toBe('42');
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it('marks REST WebSocket upgrade rejections on /join as non-cacheable', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
        method: 'POST',
        headers: { Upgrade: 'websocket' },
      });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it.each([
      ['2049', 413], ['9007199254740992', 413], ['9'.repeat(320), 413],
      ['0', 400], ['000', 400],
      ['2049, 2049', 400], ['abc', 400], ['-1', 400], ['', 400],
      ['0x1000', 400], ['1e5', 400], ['2.0', 400], ['+2', 400],
    ] as const)('rejects Content-Length %j on /api/rooms/:roomId/join with %i before either Durable Object', async (length, status) => {
      const { env, mockNamespace } = createMockEnv();
      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
        method: 'POST',
        headers: { 'Content-Length': length },
        body: '{}',
      });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expectSecurityHeaders(response);
      await expect(response.json()).resolves.toEqual({
        error: status === 413 ? 'Payload too large' : 'Invalid invitation payload',
      });
      expect(request.bodyUsed).toBe(false);
      expect(env.RATE_LIMITER.idFromName).not.toHaveBeenCalled();
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });

    it('marks forwarded join error responses as non-cacheable', async () => {
      const { env, mockStub } = createMockEnv();
      mockStub.fetch.mockResolvedValue(new Response('Invalid token for slot', { status: 403 }));
      const request = new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
        method: 'POST',
        body: JSON.stringify({ slot: 0, token: 'bad' }),
      });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ error: 'Invalid token for slot' });
    });
  });

  describe('/api/rooms/:roomId/ws', () => {
    const upgrade = (url: string, headers?: Record<string, string>) => new Request(url, {
      headers: { Upgrade: 'websocket', ...headers },
    });

    const validUrl = `http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0&token=123`;

    it('returns the exact upgrade response with its WebSocket', async () => {
      const { env, mockStub } = createMockEnv();
      const accepted = { status: 101, webSocket: {} };
      mockStub.fetch.mockResolvedValue(accepted);
      expect(await worker.fetch(upgrade(validUrl), env)).toBe(accepted);
    });

    it.each([400, 403, 404, 500])('adds common headers to a delegated HTTP %i refusal', async status => {
      const { env, mockStub } = createMockEnv();
      mockStub.fetch.mockResolvedValue(new Response('Rejected', {
        status, headers: { Vary: 'Accept', 'Cache-Control': 'public, max-age=60' },
      }));
      const response = await worker.fetch(upgrade(validUrl), env);
      expect(response.status).toBe(status);
      expectSecurityHeaders(response);
      expect(response.headers.get('Vary')).toBe('Accept, Origin');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.text()).toBe('Rejected');
    });

    it.each([
      ['POST', 'websocket', 405],
      ['GET', '', 426],
      ['GET', 'other', 426],
    ])('rejects a %s request with Upgrade=%s before resolving either object', async (method, header, status) => {
      const { env } = createMockEnv();
      const request = new Request(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0&token=123`, {
        method, headers: header ? { Upgrade: header } : {},
      });
      const response = await worker.fetch(request, env);
      expectSecurityHeaders(response);
      expect(response.status).toBe(status);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(env.RATE_LIMITER.idFromName).not.toHaveBeenCalled();
      expect(env.GAME_ROOM.idFromName).not.toHaveBeenCalled();
    });

    it.each(['/api/rooms', `/api/rooms/${TEST_ROOM_ID}/join`])('rejects upgrades on POST %s with a JSON error', async path => {
      const { env } = createMockEnv();
      const request = new Request(`http://localhost${path}`, {
        method: 'POST', headers: { Upgrade: 'websocket' },
      });
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toEqual({ error: 'Use the WebSocket endpoint for an upgrade' });
      expect(env.RATE_LIMITER.idFromName).not.toHaveBeenCalled();
      expect(env.GAME_ROOM.idFromName).not.toHaveBeenCalled();
    });

    it.each([
      ['GET', '/api/rooms/ws'],
      ['GET', '/api/rooms//ws'],
      ['POST', '/api/rooms/a/b/ws'],
    ])('rejects malformed route %s %s before checking method or Upgrade', async (method, path) => {
      const { env } = createMockEnv();
      const response = await worker.fetch(new Request(`http://localhost${path}`, { method }), env);
      expect(response.status).toBe(400);
      expect(env.RATE_LIMITER.idFromName).not.toHaveBeenCalled();
      expect(env.GAME_ROOM.idFromName).not.toHaveBeenCalled();
    });

    it.each(['', '&slot=', '&slot=%20', '&slot=0x0', '&slot=%2B1', '&slot=1.0', '&slot=04', '&slot=4', '&slot=0%0A'])(
      'rejects missing or noncanonical seat (%s) before admission',
      async query => {
        const { env } = createMockEnv();
        const response = await worker.fetch(upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?token=123${query}`), env);
        expect(response.status).toBe(400);
        expect(env.RATE_LIMITER.idFromName).not.toHaveBeenCalled();
        expect(env.GAME_ROOM.idFromName).not.toHaveBeenCalled();
      },
    );

    it.each(['', '&token=', '&token=%20', '&token=%20abc', '&token=a%0Ab', '&token=a%00b', '&token=%E2%82%AC', `&token=${'a'.repeat(257)}`])(
      'rejects missing or header-unsafe token (%s) before admission',
      async query => {
        const { env } = createMockEnv();
        const response = await worker.fetch(upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0${query}`), env);
        expect(response.status).toBe(400);
        expectSecurityHeaders(response);
        expect(env.RATE_LIMITER.idFromName).not.toHaveBeenCalled();
        expect(env.GAME_ROOM.idFromName).not.toHaveBeenCalled();
      },
    );

    it('forwards Latin-1 non-ASCII token values to GameRoom for constant-time rejection', async () => {
      const { env, mockStub } = createMockEnv();
      const response = await worker.fetch(upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0&token=%C3%A9`), env);
      expect(response.status).toBe(200);
      expect(mockStub.fetch).toHaveBeenCalledOnce();
      const forwarded: Request = mockStub.fetch.mock.calls[0][0];
      expect(forwarded.headers.get('x-token')).toBe('é');
    });

    it('accepts upgrade without Origin header (non-browser client)', async () => {
      const { env, mockStub } = createMockEnv();
      const request = upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0&token=123`);
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(200);
      expect(mockStub.fetch).toHaveBeenCalled();
    });

    it('accepts upgrade with allowed Origin header', async () => {
      const { env, mockStub } = createMockEnv();
      const request = upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0&token=123`, {
        Origin: 'https://tankwars.pages.dev',
      });
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(200);
      expect(mockStub.fetch).toHaveBeenCalled();
    });

    it('accepts upgrade with valid subdomain Origin header', async () => {
      const { env, mockStub } = createMockEnv();
      const request = upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0&token=123`, {
        Origin: 'https://pr-123.tankwars.pages.dev',
      });
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(200);
      expect(mockStub.fetch).toHaveBeenCalled();
    });

    it('rejects upgrade with disallowed Origin header', async () => {
      const { env } = createMockEnv();
      const request = upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0&token=123`, {
        Origin: 'https://malicious-site.com',
      });
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('Forbidden: Invalid Origin');
      expectSecurityHeaders(response);
    });

    it('rejects upgrade with missing token', async () => {
      const { env } = createMockEnv();
      const request = upgrade(`http://localhost/api/rooms/${TEST_ROOM_ID}/ws?slot=0`, {
        Origin: 'https://tankwars.pages.dev',
      });
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(400);
      expectSecurityHeaders(response);
    });

    it.each(['non-uuid-room', 'b'.repeat(257), 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'])(
      'rejects WebSocket upgrade with non-UUIDv4 roomId (%s) without waking a GameRoom DO',
      async (badRoomId) => {
        const { env, mockNamespace } = createMockEnv();
        const request = upgrade(`https://tankwars.pages.dev/api/rooms/${badRoomId}/ws?slot=0&token=secret-token`);
        const response = await worker.fetch(request, env);

        expect(response.status).toBe(400);
        const text = await response.text();
        expect(text).toBe('Missing or invalid room/slot/token');
        expect(mockNamespace.idFromName).not.toHaveBeenCalled();
      },
    );

    it('forwards WebSocket upgrades with valid parameters and normalizes the Upgrade value', async () => {
      const { env, mockNamespace, mockStub } = createMockEnv();
      const validRoomId = TEST_ROOM_ID;
      const request = upgrade(`https://tankwars.pages.dev/api/rooms/${validRoomId}/ws?slot=1&token=token123`, { Upgrade: 'WebSocket' });
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(200);
      expect(mockNamespace.idFromName).toHaveBeenCalledWith(validRoomId);
      expect(mockStub.fetch).toHaveBeenCalled();
      const forwarded: Request = mockStub.fetch.mock.calls[0][0];
      expect(forwarded.headers.get('Upgrade')).toBe('websocket');
    });

    it('rejects WebSocket upgrade with extra path segments without waking a GameRoom DO', async () => {
      const { env, mockNamespace } = createMockEnv();
      const request = upgrade(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/extra/ws?slot=1&token=token123`);
      const response = await worker.fetch(request, env);

      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Missing or invalid room/slot/token');
      expect(mockNamespace.idFromName).not.toHaveBeenCalled();
    });
  });

  it('sets a single Vary: Origin header value on CORS responses', async () => {
    const { env } = createMockEnv();
    const response = await worker.fetch(new Request(`https://tankwars.pages.dev/api/rooms/${TEST_ROOM_ID}/join`, {
      method: 'POST',
      headers: { Origin: 'https://tankwars.pages.dev' },
    }), env);

    expect(response.status).toBe(200);
    expect(response.headers.get('Vary')).toBe('Origin');
  });
});
