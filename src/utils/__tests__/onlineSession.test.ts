import { makeGustV4Weather, makeRoundMap } from "../../game/__tests__/helpers";
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  persistOnlineSession,
  readOnlineSession,
  clearOnlineSession,
  isFireRejectedReason,
  isShopDenial,
  isShopClientSessionState,
  type PersistedOnlineSession,
} from '../onlineSession';
import { makePlayer, makeOnlineTank } from '../../game/__tests__/helpers';
import { createEmptyShopSession } from '../../components/gameCanvasReducer';
import { VGA_PALETTE } from '../../types/game';

function installSessionStorageMock(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  });
  return store;
}

function makeSession(overrides: Partial<PersistedOnlineSession> = {}): PersistedOnlineSession {
  const player = makePlayer({ id: 'player-1', name: 'Host', tank: makeOnlineTank(0, 120) });
  const guest = makePlayer({ id: 'player-2', name: 'Guest', tank: makeOnlineTank(1, 620) });
  return {
    meta: {
      roomId: 'room-abc',
      localPlayerId: 'player-1',
      slot: 0,
      token: 'TOKEN1',
      initialMap: makeRoundMap(),
      initialCurrentPlayerIndex: 0,
    },
    players: [player, guest],
    canvas: {
      map: makeRoundMap(),
      gamePhase: 'COMBAT',
      currentManche: 1,
      uiPlayers: [player, guest],
      shopPlayers: [player, guest],
      currentShopIndex: 0,
      roundResult: null,
      lastRoundOutcome: null,
      wind: 0,
      weather: makeGustV4Weather(),
      authoritySlot: 0,
      authorityEpoch: 1,
      lastAppliedShotId: 0,
      lastAppliedZeusStrikeId: 0,
      roundEarningsByPlayer: {},
      earningsOverlay: null,
      shopSession: createEmptyShopSession(),
      lastAppliedShopEpoch: 0,
      lastCompletedRoundNumber: 0,
      lastSeenShotId: 0,
      pendingFireIntent: null,
      fireRejection: null,
    },
    ...overrides,
  };
}

describe('onlineSession', () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = installSessionStorageMock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists and reads a valid online session round-trip', () => {
    const session = makeSession();
    persistOnlineSession(session);

    expect(readOnlineSession()).toEqual(session);
    expect(store.has('tankwars-online-session-v2')).toBe(true);
  });

  it('restores distinct custom colors in an existing v2 session', () => {
    const session = makeSession();
    session.players[0].tank.color = VGA_PALETTE.VOLT_PURPLE;
    session.players[1].tank.color = VGA_PALETTE.FLUO_ORANGE;
    persistOnlineSession(session);
    expect(readOnlineSession()).toEqual(session);
  });

  it.each([VGA_PALETTE.CYAN, VGA_PALETTE.BLUE])('rejects invalid or duplicate tank color %s across all copies', color => {
    const session = makeSession();
    session.players[1].tank.color = color;
    persistOnlineSession(session);
    expect(readOnlineSession()).toBeNull();
  });

  it.each(['uiPlayers', 'shopPlayers'] as const)('rejects a conflicting seat color in %s', key => {
    const session = makeSession();
    session.canvas[key] = structuredClone(session.players);
    session.canvas[key][0].tank.color = VGA_PALETTE.NEON_PINK;
    persistOnlineSession(session);
    expect(readOnlineSession()).toBeNull();
  });

  it('restores the room option and private advisor preferences from validated data', () => {
    const session = makeSession();
    session.meta.freeAdvisor = false;
    session.canvas.advisorPreferences = { roundNumber: 1, objective: 'SURVIE', lockedTargetId: 'player-2' };
    persistOnlineSession(session);
    expect(readOnlineSession()).toEqual(session);
    store.set('tankwars-online-session-v2', JSON.stringify({ ...session,
      canvas: { ...session.canvas, advisorPreferences: { objective: 'invalid' } } }));
    expect(readOnlineSession()?.canvas.advisorPreferences).toBeUndefined();
    store.set('tankwars-online-session-v2', JSON.stringify({ ...session, meta: { ...session.meta, freeAdvisor: 'false' } }));
    expect(readOnlineSession()).toBeNull();
  });

  it('restores free weapons and rejects invalid or contradictory room settings', () => {
    const session = makeSession();
    session.meta.freeWeapons = true;
    session.meta.freeAdvisor = true;
    session.canvas.shopPlayers = [];
    persistOnlineSession(session);
    expect(readOnlineSession()).toEqual(session);
    const storeMeta = (meta: object) => {
      store.set('tankwars-online-session-v2', JSON.stringify({ ...session, meta: { ...session.meta, ...meta } }));
    };
    storeMeta({ freeWeapons: "true" });
    expect(readOnlineSession()).toBeNull();
    storeMeta({ freeWeapons: null });
    expect(readOnlineSession()).toBeNull();
    storeMeta({ freeAdvisor: false });
    expect(readOnlineSession()).toBeNull();
    storeMeta({ freeAdvisor: undefined });
    expect(readOnlineSession()).toBeNull();
  });

  it('accepts the two-field hitReaction contract', () => {
    const session = makeSession();
    const player = {
      ...session.players[0],
      tank: {
        ...session.players[0].tank,
        hitReaction: { wasDirectHit: true, fallDistance: 42 },
      },
    };
    session.players[0] = player;
    session.canvas.uiPlayers[0] = player;
    session.canvas.shopPlayers[0] = player;

    persistOnlineSession(session);
    expect(readOnlineSession()?.players[0].tank.hitReaction).toEqual({
      wasDirectHit: true,
      fallDistance: 42,
    });
  });

  it('keeps accepting a legacy snapshot with an ignored shotStep field', () => {
    const session = makeSession();
    const player = {
      ...session.players[0],
      tank: {
        ...session.players[0].tank,
        hitReaction: {
          wasDirectHit: true,
          fallDistance: 42,
          shotStep: 2,
        },
      },
    };
    session.players[0] = player;
    session.canvas.uiPlayers[0] = player;
    session.canvas.shopPlayers[0] = player;

    persistOnlineSession(session);
    expect(readOnlineSession()).not.toBeNull();
  });

  it.each([42, 120, Number.MAX_VALUE])('normalizes persisted reaction distance %s without mutating live state', (distance) => {
    const session = makeSession();
    session.players[0].tank.hitReaction = { wasDirectHit: true, fallDistance: distance };
    persistOnlineSession(session);
    const serialized = store.get('tankwars-online-session-v2') ?? '';
    expect(serialized).toContain('"fallDistance":' + Math.min(120, distance));
    expect(session.players[0].tank.hitReaction.fallDistance).toBe(distance);

    // Bypass the writer to exercise snapshots produced before the cap existed.
    store.set('tankwars-online-session-v2', JSON.stringify(session));
    const restored = readOnlineSession();
    for (const player of [
      ...(restored?.players ?? []),
      ...(restored?.canvas.uiPlayers ?? []),
      ...(restored?.canvas.shopPlayers ?? []),
    ].filter((player) => player.id === 'player-1')) {
      expect(player.tank.hitReaction).toEqual({
        wasDirectHit: true,
        fallDistance: Math.min(120, distance),
      });
    }
    expect(restored).not.toBeNull();
  });

  it('persists a pending FIRE intent with its original actionId and command', () => {
    const session = makeSession();
    session.canvas.pendingFireIntent = {
      actionId: 'fire-before-refresh',
      command: { angle: 42, power: 73, weaponId: 'GRENADE' },
    };

    persistOnlineSession(session);

    expect(readOnlineSession()?.canvas.pendingFireIntent).toEqual(
      session.canvas.pendingFireIntent,
    );
  });

  it('drops persisted FIRE and shop intents whose actionId exceeds 64 characters', () => {
    const session = makeSession();
    store.set(
      'tankwars-online-session-v2',
      JSON.stringify({
        ...session,
        canvas: {
          ...session.canvas,
          pendingFireIntent: {
            actionId: 'f'.repeat(65),
            command: { angle: 42, power: 73, weaponId: 'GRENADE' },
          },
          shopSession: {
            ...createEmptyShopSession(),
            epoch: 1,
            roundNumber: 1,
            pendingIntent: {
              kind: 'READY',
              actionId: 's'.repeat(65),
              shopEpoch: 1,
            },
          },
        },
      }),
    );

    const restored = readOnlineSession();
    expect(restored).not.toBeNull();
    expect(restored?.canvas.pendingFireIntent).toBeNull();
    expect(restored?.canvas.shopSession).toEqual(createEmptyShopSession());
  });

  it('returns null when storage is empty', () => {
    expect(readOnlineSession()).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    store.set('tankwars-online-session-v2', '{not-json');
    expect(readOnlineSession()).toBeNull();
  });

  it('returns null when roomId is missing', () => {
    const session = makeSession();
    persistOnlineSession({
      ...session,
      meta: { ...session.meta, roomId: '' },
    });
    expect(readOnlineSession()).toBeNull();
  });

  it.each([
    ['localPlayerId', ''],
    ['token', '   '],
    ['slot', Number.MAX_SAFE_INTEGER + 1],
  ] as const)('returns null when meta.%s is invalid', (key, value) => {
    const session = makeSession();
    store.set(
      'tankwars-online-session-v2',
      JSON.stringify({
        ...session,
        meta: { ...session.meta, [key]: value },
      }),
    );

    expect(readOnlineSession()).toBeNull();
  });

  it('returns null when players is not an array', () => {
    store.set(
      'tankwars-online-session-v2',
      JSON.stringify({
        meta: { roomId: 'x', localPlayerId: 'p1', slot: 0, token: 't' },
        players: null,
        canvas: makeSession().canvas,
      }),
    );
    expect(readOnlineSession()).toBeNull();
  });

  it('rejects a player whose nested weapon is not valid', () => {
    const session = makeSession();
    const invalidPlayer = {
      ...session.players[0],
      tank: { ...session.players[0].tank, currentWeapon: 'LASER' },
    };
    store.set(
      'tankwars-online-session-v2',
      JSON.stringify({
        ...session,
        players: [invalidPlayer],
      }),
    );

    expect(readOnlineSession()).toBeNull();
  });

  it('drops an invalid FIRE intent, result and overlay instead of casting them', () => {
    const session = makeSession();
    store.set(
      'tankwars-online-session-v2',
      JSON.stringify({
        ...session,
        meta: {
          ...session.meta,
        },
        canvas: {
          ...session.canvas,
          pendingFireIntent: {
            actionId: 'invalid-fire',
            command: { angle: 45, power: 50, weaponId: 'LASER' },
          },
          roundResult: { damageDealt: {} },
          lastRoundOutcome: { isDraw: 'yes', winner: null },
          earningsOverlay: {
            shotId: 1,
            awards: [{ playerId: '', amount: 10 }],
            displayedAt: 100,
          },
        },
      }),
    );

    const read = readOnlineSession();
    expect(read).not.toBeNull();
    expect(read?.meta.initialMap?.materials).toEqual(session.meta.initialMap?.materials);
    expect(read?.canvas.pendingFireIntent).toBeNull();
    expect(read?.canvas.roundResult).toBeNull();
    expect(read?.canvas.lastRoundOutcome).toBeNull();
    expect(read?.canvas.earningsOverlay).toBeNull();
  });

  it('keeps fully validated round results and earnings overlays', () => {
    const session = makeSession();
    session.canvas.roundResult = {
      damageDealt: { 'player-1': 12.5 },
      earningsByPlayer: { 'player-1': 38 },
      terrainDestroyed: 44.25,
      survivors: ['player-1'],
    };
    session.canvas.lastRoundOutcome = {
      isDraw: false,
      winner: session.players[0],
    };
    session.canvas.earningsOverlay = {
      shotId: 4,
      awards: [{
        playerId: 'player-1',
        playerName: 'Host',
        color: session.players[0].tank.color,
        amount: 38,
        x: 120,
        y: 300,
      }],
      displayedAt: 1_000,
    };

    persistOnlineSession(session);

    const read = readOnlineSession();
    expect(read?.canvas.roundResult).toEqual(session.canvas.roundResult);
    expect(read?.canvas.lastRoundOutcome).toEqual(session.canvas.lastRoundOutcome);
    expect(read?.canvas.earningsOverlay).toEqual(session.canvas.earningsOverlay);

    // Optional display data must not prevent recovery of a valid combat session.
    session.canvas.lastRoundOutcome.winner = structuredClone(session.players[0]);
    session.canvas.lastRoundOutcome.winner.tank.color = VGA_PALETTE.CYAN;
    session.canvas.earningsOverlay.awards[0].color = VGA_PALETTE.CYAN;
    persistOnlineSession(session);
    expect(readOnlineSession()?.canvas).toMatchObject({ lastRoundOutcome: null, earningsOverlay: null });
  });

  it('clearOnlineSession removes persisted data', () => {
    persistOnlineSession(makeSession());
    clearOnlineSession();
    expect(readOnlineSession()).toBeNull();
    expect(store.has('tankwars-online-session-v2')).toBe(false);
  });


  it('swallows errors on clearOnlineSession', () => {
    vi.stubGlobal('sessionStorage', {
      removeItem: () => {
        throw new Error('Access Denied');
      },
      getItem: () => null,
      setItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    });

    expect(() => clearOnlineSession()).not.toThrow();
  });

  it('swallows sessionStorage quota errors on persist', () => {
    vi.stubGlobal('sessionStorage', {
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
      getItem: () => null,
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    });

    expect(() => persistOnlineSession(makeSession())).not.toThrow();
    expect(readOnlineSession()).toBeNull();
  });

  it('validates FireRejectedReason and ShopDenial guards accurately', () => {
    expect(isFireRejectedReason('NOT_YOUR_TURN')).toBe(true);
    expect(isFireRejectedReason('NO_AMMO')).toBe(true);
    expect(isFireRejectedReason('UNKNOWN_REASON')).toBe(false);
    expect(isFireRejectedReason(123)).toBe(false);

    expect(isShopDenial('STOCK_CAP')).toBe(true);
    expect(isShopDenial('STALE_SHOP_EPOCH')).toBe(true);
    expect(isShopDenial('INVALID_DENIAL')).toBe(false);
  });

  it('validates isShopClientSessionState accurately', () => {
    expect(isShopClientSessionState(createEmptyShopSession())).toBe(true);
    expect(isShopClientSessionState({ epoch: -1 })).toBe(false);
    expect(isShopClientSessionState(null)).toBe(false);
  });

  it('safely falls back to empty shop session when persisted shopSession is malformed', () => {
    const rawSession = makeSession();
    store.set(
      'tankwars-online-session-v2',
      JSON.stringify({
        ...rawSession,
        canvas: {
          ...rawSession.canvas,
          shopSession: {
            epoch: -1, // invalid negative epoch
            roundNumber: 'not-a-number',
            readySlots: 'invalid',
          },
        },
      }),
    );

    const read = readOnlineSession();
    expect(read).not.toBeNull();
    expect(read?.canvas.shopSession).toEqual(createEmptyShopSession());
  });

  it('safely falls back to null fireRejection when persisted string is not a valid FireRejectedReason', () => {
    const rawSession = makeSession();
    store.set(
      'tankwars-online-session-v2',
      JSON.stringify({
        ...rawSession,
        canvas: {
          ...rawSession.canvas,
          fireRejection: 'UNAUTHORIZED_HACKER_REASON',
        },
      }),
    );

    const read = readOnlineSession();
    expect(read).not.toBeNull();
    expect(read?.canvas.fireRejection).toBeNull();
  });

  it('correctly reads valid active shopSession with counters and pendingIntent', () => {
    const rawSession = makeSession();
    const activeShopSession = {
      epoch: 2,
      roundNumber: 1,
      counters: {
        'player-1': { GRENADE: 2 },
      },
      readySlots: [0],
      aiShopApplied: true,
      authoritativeReceived: true,
      pendingIntent: {
        kind: 'BUY_SELL' as const,
        actionId: 'action-intent-1',
        shopEpoch: 2,
        weaponId: 'GRENADE' as const,
        delta: 1 as const,
      },
      denial: null,
    };
    rawSession.canvas.shopSession = activeShopSession;
    rawSession.canvas.fireRejection = 'NO_AMMO';
    persistOnlineSession(rawSession);

    const read = readOnlineSession();
    expect(read).not.toBeNull();
    expect(read?.canvas.shopSession).toEqual(activeShopSession);
    expect(read?.canvas.fireRejection).toBe('NO_AMMO');
  });

  it('restores reinforcement counters, an in-flight cancellation and a partially used shield', () => {
    const session = makeSession();
    Object.assign(session.players[0].tank, { maxShield: 40, shield: 75 });
    session.canvas.shopPlayers = structuredClone(session.players);
    session.canvas.shopPlayers[1].reinforcedShieldPending = true;
    session.canvas.shopSession = {
      ...session.canvas.shopSession,
      epoch: 2,
      counters: { [session.players[1].id]: { REINFORCED_SHIELD: 1 } },
      pendingIntent: { kind: 'BUY_SELL', actionId: 'recover-shield', shopEpoch: 2,
        equipmentId: 'REINFORCED_SHIELD', delta: -1 },
      denial: 'SHIELD_ALREADY_REINFORCED',
    };
    expect(persistOnlineSession(session)).toBe(true);
    expect(readOnlineSession()).toMatchObject({ players: session.players, canvas: {
      shopPlayers: session.canvas.shopPlayers, shopSession: session.canvas.shopSession,
    } });
  });

  it('accepts and restores ZEUS_TURN as a valid FireRejectedReason', () => {
    expect(isFireRejectedReason('ZEUS_TURN')).toBe(true);
    const rawSession = makeSession();
    rawSession.canvas.fireRejection = 'ZEUS_TURN';
    persistOnlineSession(rawSession);

    const read = readOnlineSession();
    expect(read).not.toBeNull();
    expect(read?.canvas.fireRejection).toBe('ZEUS_TURN');
  });

  it('rejects unsafe roomIds and ignores prototype-polluting keys in economic records', () => {
    const rawSession = makeSession();
    rawSession.meta.roomId = '../admin';
    persistOnlineSession(rawSession);
    expect(readOnlineSession()).toBeNull();

    const validSession = makeSession();
    persistOnlineSession(validSession);
    const parsed = JSON.parse(store.get('tankwars-online-session-v2')!) as {
      canvas: Record<string, unknown>;
    };
    parsed.canvas.roundEarningsByPlayer = JSON.parse('{"__proto__":10,"player-1":5}');
    parsed.canvas.roundResult = {
      damageDealt: JSON.parse('{"toString":10}'),
      earningsByPlayer: { 'player-1': 5 },
      terrainDestroyed: 0,
      survivors: ['player-1'],
    };
    store.set('tankwars-online-session-v2', JSON.stringify(parsed));

    const restored = readOnlineSession();
    expect(restored).not.toBeNull();
    expect(restored?.canvas.roundEarningsByPlayer).toEqual({});
    expect(restored?.canvas.roundResult).toBeNull();
  });

  it('persists cycle-updated gust-v4 weather and rejects legacy or inconsistent saved weather', () => {
    const cycle2Weather = makeGustV4Weather({ baseSpeed: 18, gustSpeed: -145, referenceY: 300 });
    const roundMap = makeRoundMap(1, 300, makeGustV4Weather({ baseSpeed: 18, gustSpeed: 0, referenceY: 300 }));
    const session = makeSession({
      meta: { ...makeSession().meta, initialMap: roundMap },
      canvas: { ...makeSession().canvas, map: roundMap, wind: 0, weather: cycle2Weather },
    });
    expect(persistOnlineSession(session)).toBe(true);
    expect(readOnlineSession()?.canvas.weather).toEqual(cycle2Weather);

    // Reject missing weather
    const rawMissing = JSON.parse(store.get('tankwars-online-session-v2')!) as { canvas: Record<string, unknown> };
    delete rawMissing.canvas.weather;
    store.set('tankwars-online-session-v2', JSON.stringify(rawMissing));
    expect(readOnlineSession()).toBeNull();

    // Reject legacy non-gust-v4 model
    const rawLegacy = structuredClone(session) as unknown as { canvas: Record<string, unknown> };
    rawLegacy.canvas.weather = { model: 'apex-gust-v3', baseSpeed: 18, gustSpeed: -60, referenceY: 300 };
    store.set('tankwars-online-session-v2', JSON.stringify(rawLegacy));
    expect(readOnlineSession()).toBeNull();

    // Reject non-zero scalar wind
    const rawScalar = structuredClone(session) as unknown as { canvas: Record<string, unknown> };
    rawScalar.canvas.wind = 15;
    store.set('tankwars-online-session-v2', JSON.stringify(rawScalar));
    expect(readOnlineSession()).toBeNull();

    // Reject weather with different baseSpeed than round map
    const rawMismatch = structuredClone(session) as unknown as { canvas: Record<string, unknown> };
    rawMismatch.canvas.weather = makeGustV4Weather({ baseSpeed: -12, gustSpeed: 0, referenceY: 300 });
    store.set('tankwars-online-session-v2', JSON.stringify(rawMismatch));
    expect(readOnlineSession()).toBeNull();
  });
});
