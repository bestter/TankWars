import { CombatCatchUpAssembler, type CombatCatchUpMessage, type CombatSnapshot } from "../../../src/game/online/combatCatchUp";
import type { RoundMap } from "../../../src/game/round/prepareRound";
import { hasValidSpawnRoster, prepareRound, ROUND_HEIGHT, ROUND_WIDTH, type PreparedRound } from "../../../src/game/round/prepareRound";
import { ONLINE_PROTOCOL_VERSION, type FreeRoundStartMessage, type GameStartMessage, type RoundReadyStateMessage, type ShopFinishMessage, type ShopActionAcknowledgement, type ShopStateMessage, type ShopRejectedMessage, type StateUpdateMessage, type ZeusStateMessage, type ZeusStrikeAppliedMessage } from "../../../src/game/online/protocol";
import { isGustV4Weather, type GustV4Weather } from "../../../src/game/wind";
import { describe, it, expect, expectTypeOf, vi, beforeEach, afterEach } from 'vitest';
import { GameRoom } from '../game-room';
import * as roomPhysics from '../../../src/game/online/roomPhysics';
import * as roomAI from '../roomAI';
import { earningsPlayers, validateEarnings } from '../../../src/game/online/earningsValidation';
import type { ShotEarningsMessage } from '../../../src/game/online/protocol';
import { DEFAULT_INVENTORY, type WeaponId } from '../../../src/types/weapon';
import { replenishRosterFreeWeapons } from '../../../src/game/shop/freeWeapons';
import type { Player } from '../../../src/types/player';
import type { ShotMessage } from '../../../src/game/online/protocol';
import type { AdvisorRequestMessage, AdvisorResultMessage, AdvisorStateMessage } from '../../../src/game/online/protocol';
import { autoBuyForAI } from '../../../src/game/entities/ai/aiShopHelper';
import * as shopTransactions from '../../../src/game/shop/shopTransaction';
import { normalizeInventoryAtShopOpen } from '../../../src/game/shop/shopTransaction';
import { createSeededRNG, getRNG, seedFromRoomRound, setRNG, type RNG } from '../../../src/utils/random';
import { TANK_COLOR_POOL, type TankColor } from '../../../src/game/tankColors';
import * as terrainTypes from '../../../src/types/terrain';
import { makeGustV4Weather } from '../../../src/game/__tests__/helpers';
import type { CreateRoomResponse, ServerRosterUpdate } from '../../../src/types/room';

// Node adapter for Cloudflare's extension; the workerd smoke test uses the real API.
beforeEach(() => {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]),
  });
});

class MockWebSocket {
  public sent: string[] = [];
  public readyState = 1; // WebSocket.OPEN
  public closeCode: number | undefined;
  public send(data: string): void {
    this.sent.push(data);
  }
  public close(code?: number, _reason?: string): void {
    this.closeCode = code;
    this.readyState = 3; // WebSocket.CLOSED
  }
  public getLastMessage<T>(): T | null {
    if (this.sent.length === 0) return null;
    return JSON.parse(this.sent[this.sent.length - 1]) as T;
  }
  public getAllMessages<T>(): T[] {
    return this.sent.map((s) => JSON.parse(s) as T);
  }
}

interface MockStorageState {
  storageData: Map<string, unknown>;
  alarmAt?: number;
}

function createMockCtx() {
  const storageData = new Map<string, unknown>();
  const mockStorage: MockStorageState = { storageData };

  let activeData = storageData;
  const storageOps = {
    get: vi.fn(async (key: string) => structuredClone(activeData.get(key))),
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") activeData.set(key, structuredClone(value));
      else for (const [entryKey, entryValue] of Object.entries(key)) activeData.set(entryKey, structuredClone(entryValue));
    }),
    delete: vi.fn(async (key: string | string[]) => {
      if (typeof key === "string") return activeData.delete(key);
      return key.reduce((count, entry) => count + Number(activeData.delete(entry)), 0);
    }),
    list: vi.fn(async (options: { prefix: string }) => new Map([...activeData].filter(([k]) => k.startsWith(options.prefix)).map(([k, v]) => [k, structuredClone(v)]))),
  };
  type MockTransaction = typeof storageOps & {
    setAlarm: (time: number | Date) => Promise<void>;
    deleteAlarm: () => Promise<void>;
  };
  const storage = {
    ...storageOps,
    deleteAll: vi.fn(async () => {
      activeData.clear();
      mockStorage.alarmAt = undefined;
    }),
    getAlarm: vi.fn(async () => mockStorage.alarmAt ?? null),
    setAlarm: vi.fn(async (time: number | Date) => { mockStorage.alarmAt = Number(time); }),
    transaction: vi.fn(async (callback: (txn: MockTransaction) => Promise<void>) => {
      const staged = structuredClone(storageData);
      let alarmAt = mockStorage.alarmAt;
      activeData = staged;
      try {
        await callback({
          ...storageOps,
          setAlarm: async (time: number | Date) => { alarmAt = Number(time); },
          deleteAlarm: async () => { alarmAt = undefined; },
        });
        storageData.clear(); for (const [key, value] of staged) storageData.set(key, value);
        mockStorage.alarmAt = alarmAt;
      } finally { activeData = storageData; }
    }),
  };
  const ctx = {
    blockConcurrencyWhile: vi.fn(async (cb: () => Promise<void>) => { await cb(); }),
    waitUntil: vi.fn(), storage,
  };

  return {
    ctx: ctx as unknown,
    mockStorage,
    storage,
    blockConcurrencyWhile: ctx.blockConcurrencyWhile,
    waitUntil: ctx.waitUntil,
  };
}

function catchUpSnapshot(ws: MockWebSocket): CombatSnapshot | null {
  const assembler = new CombatCatchUpAssembler();
  let snapshot: CombatSnapshot | null = null;
  for (const message of ws.getAllMessages<CombatCatchUpMessage>()) {
    if (message.type.startsWith("COMBAT_CATCH_UP_")) snapshot = assembler.accept(message) ?? snapshot;
  }
  return snapshot;
}

// Coordination/economy scenarios prescribe their casualties (including on cold restart).
// Only their physical resolver is doubled. The room still compares every submitted
// report to the configured outcome. Real engine/room parity is exercised below.
const stagedShotEffects = new Map<number, { players: Player[]; directHitVictimIds: string[] }>();
const actualRoomShot = roomPhysics.resolveRoomShot;
afterEach(() => { stagedShotEffects.clear(); vi.restoreAllMocks(); });
function reportPlayers(room: GameRoom, deadSlots: boolean[] = [], directHitVictimIds: string[] = []): Player[] {
  const players = structuredClone((Reflect.get(room, "state") as { players: Player[] }).players);
  for (const [index, player] of players.entries()) {
    if (deadSlots[index] === true) { player.tank.isDead = true; player.tank.health = 0; player.tank.shield = 0; }
  }
  const shot = room.getRoster()?.activeShot;
  if (shot) {
    stagedShotEffects.set(shot.physicsSeed, { players, directHitVictimIds });
    vi.spyOn(roomPhysics, "resolveRoomShot").mockImplementation((scene, request, wind) => {
      const fixture = stagedShotEffects.get(request.physicsSeed);
      if (!fixture) return actualRoomShot(scene, request, wind);
      const resolved = structuredClone(scene.players);
      for (const [slot, player] of resolved.entries()) {
        const { position, health, shield, isDead } = fixture.players[slot].tank;
        Object.assign(player.tank, { position: { ...position }, health, shield, isDead });
      }
      return { terrain: scene.terrain.clone(), players: resolved, directHitVictimIds: fixture.directHitVictimIds };
    });
  }
  return players;
}

describe('GameRoom combat persistence comparisons', () => {
  async function bootPersistence() {
    const setup = createMockCtx();
    const room = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(room, 'ctx', { value: setup.ctx });
    await room.fetchCreate(new Request('http://localhost/create', {
      method: 'POST',
      body: JSON.stringify({ roomId: 'comparison', numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }], origin: 'http://localhost:5173' }),
    }));
    const events: ShotMessage[] = [1, 2, 3, 4].map((id) => ({
      type: 'SHOT', actionId: `action-${id}`, shotId: id, roundNumber: 1,
      shotNumberInRound: id, isFirstShotOfRound: id === 1, physicsSeed: id,
      eventSequence: id, slot: 0, ownerId: 'player-0',
      command: { angle: 45, power: 60, weaponId: 'MISSILE' },
      weather: makeGustV4Weather(), weatherCycle: 1,
    }));
    const key = (id: number) => `combat:1:event:${id}`;
    const wrap = (event: ShotMessage) => ({ kind: 'event', key: String(event.eventSequence), value: event });
    for (const event of events) setup.mockStorage.storageData.set(key(event.eventSequence), structuredClone(wrap(event)));

    // Cold start with the persisted combat entries present in storage
    const restored = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(restored, 'ctx', { value: setup.ctx });
    await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;

    const state = restored.getRoster()!;
    state.combatJournal = structuredClone(events.slice(0, 3));
    state.combatJournal[2] = { ...events[2], command: { ...events[2].command, power: 70 } };
    state.combatJournal.push({ ...events[3], eventSequence: 5, shotId: 5 });
    const storage = (setup.ctx as { storage: { put: ReturnType<typeof vi.fn> } }).storage;
    const writtenKeys = () => storage.put.mock.calls.flatMap(([batch]) => Object.keys(batch as Record<string, unknown>)).sort();
    const save = () => (Reflect.get(restored, 'saveState') as () => Promise<void>).call(restored);
    storage.put.mockClear();
    return { ...setup, room: restored, storage, writtenKeys, save, key };
  }

  it('writes only deeply changed or new combat entries, including after a cold start', async () => {
    const setup = await bootPersistence();
    await setup.save();
    expect(setup.writtenKeys()).toEqual([setup.key(3), setup.key(5), 'state']);
    expect(setup.mockStorage.storageData.has(setup.key(4))).toBe(false);
    setup.storage.put.mockClear();
    await setup.save();
    expect(setup.writtenKeys()).toEqual(['state']);

    const restored = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(restored, 'ctx', { value: setup.ctx });
    await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
    setup.storage.put.mockClear();
    await (Reflect.get(restored, 'saveState') as () => Promise<void>).call(restored);
    expect(setup.writtenKeys()).toEqual(['state']);
  });

  it('retries changed entries after a failed transaction', async () => {
    const setup = await bootPersistence();
    await setup.save();
    const state = setup.room.getRoster()!;
    const changed = { ...state.combatJournal[0], eventSequence: 6 };
    state.combatJournal.push(changed);
    const before = structuredClone(setup.mockStorage.storageData);
    setup.storage.put.mockRejectedValueOnce(new Error('disk failure'));
    await expect(setup.save()).rejects.toThrow('disk failure');
    expect(setup.mockStorage.storageData).toEqual(before);
    setup.room.getRoster()!.combatJournal.push(changed);
    setup.storage.put.mockClear();
    await setup.save();
    expect(setup.writtenKeys()).toEqual([setup.key(6), 'state']);
  });

  it('skips re-serializing unchanged combat entries and only serializes modified or new entries on warm saves', async () => {
    const setup = await bootPersistence();
    await setup.save();
    const stringify = vi.spyOn(JSON, 'stringify');
    const list = (setup.ctx as { storage: { list: ReturnType<typeof vi.fn> } }).storage.list;
    list.mockClear();
    try {
      await setup.save();
      expect(stringify).toHaveBeenCalledTimes(0);
      expect(list).toHaveBeenCalledTimes(0);

      const state = setup.room.getRoster()!;
      const baseShot = state.combatJournal[0] as ShotMessage;
      state.combatJournal.push({ ...baseShot, eventSequence: 6, shotId: 6 });
      await setup.save();
      expect(stringify).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(0);
    } finally {
      stringify.mockRestore();
    }
  });

  it('writes an identical entry again after it was removed', async () => {
    const setup = await bootPersistence();
    await setup.save();
    const event = setup.room.getRoster()!.combatJournal.shift()!;
    await setup.save();
    expect(setup.mockStorage.storageData.has(setup.key(event.eventSequence))).toBe(false);
    setup.room.getRoster()!.combatJournal.push(event);
    setup.storage.put.mockClear();
    await setup.save();
    expect(setup.writtenKeys()).toEqual([setup.key(event.eventSequence), 'state']);
  });

  it('lists storage only on cold start or round transition and purges previous round entries atomically', async () => {
    const setup = await bootPersistence();
    const list = (setup.ctx as { storage: { list: ReturnType<typeof vi.fn> } }).storage.list;
    const del = (setup.ctx as { storage: { delete: ReturnType<typeof vi.fn> } }).storage.delete;
    await setup.save();
    setup.storage.put.mockClear();
    list.mockClear();
    del.mockClear();

    // Warm save with a modified ShopState -> ShopFinish entry (as in completeShopPhase before round increment)
    const state = setup.room.getRoster()!;
    state.processedShopActions['READY:0:r0'] = {
      slot: 0,
      result: {
        type: 'SHOP_STATE',
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [0],
        players: [],
        purchasesByPlayerId: {},
        aiShopApplied: true,
      },
    };
    await setup.save();
    expect(list).toHaveBeenCalledTimes(0);
    expect(setup.writtenKeys()).toEqual(['combat:1:shop:READY:0:r0', 'state']);

    // Mutate shop entry result in-place (simulating SHOP_STATE -> SHOP_FINISH upgrade) and advance round
    state.roundNumber = 2;
    state.combatJournal = [];
    state.earningsResults = {};
    state.processedFireActionsBySlot = {};
    state.processedShopActions = {};
    setup.storage.put.mockClear();
    del.mockClear();
    await setup.save();

    expect(list).toHaveBeenCalledTimes(1);
    const deletedKeys = del.mock.calls.flatMap(([keys]) => keys as string[]).sort();
    expect(deletedKeys).toEqual([
      'combat:1:event:1',
      'combat:1:event:2',
      'combat:1:event:3',
      'combat:1:event:5',
      'combat:1:shop:READY:0:r0',
    ]);
    expect(setup.writtenKeys()).toEqual(['state']);
  });
});

describe('Zeus v3 durable settlement', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

  async function boot(count = 2, mixed = false) {
    const setup = createMockCtx();
    const room = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(room, 'ctx', { value: setup.ctx });
    await room.fetchCreate(new Request('http://localhost/create', { method: 'POST', body: JSON.stringify({
      roomId: 'zeus-v3', numPlayers: count, origin: 'http://localhost:5173',
      slotConfigs: Array.from({ length: count }, (_, i) => mixed && i > 0
        ? { type: 'ai', aiProfile: 'v1-random' }
        : { type: 'human', ...(i === 0 ? { name: 'Human 0' } : {}) }),
    }) }));
    const sockets = Array.from({ length: count }, () => new MockWebSocket());
    const connections = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
    const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
    for (let i = 0; i < (mixed ? 1 : count); i++) { connections.set(i, sockets[i] as unknown as WebSocket); await claim.call(room, i, `Human ${i}`); }
    const send = (slot: number, message: object) => (Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>).call(room, slot, JSON.stringify(message));
    const fire = async (weaponId: WeaponId = 'MISSILE') => {
      const slot = room.getRoster()!.currentPlayerIndex;
      await send(slot, { type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId } });
      return room.getRoster()!.activeShot!;
    };
    const report = (shotId: number, amount = 0, directHitVictimIds: string[] = []) => {
      const state = room.getRoster()!;
      const players = reportPlayers(room, [], directHitVictimIds);
      const shooterId = state.activeShot?.ownerId ?? players[0].id;
      if (amount > 0) {
        const victim = players.find((p) => p.id !== shooterId && !p.tank.isDead);
        if (victim) {
          const damage = Math.max(1, Math.min(victim.tank.health - 1, Math.ceil(amount / 3)));
          victim.tank.health -= damage;
        }
      }
      return {
        type: 'SHOT_EARNINGS', shotId, authorityEpoch: state.authorityEpoch,
        players, awards: amount ? [{ playerId: shooterId, amount }] : [],
        deadSlots: players.map((p) => p.tank.isDead), directHitVictimIds,
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      };
    };
    const restart = async (reconnect = true) => {
      const now = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(now);
      const restored = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restored, 'ctx', { value: setup.ctx });
      await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
      const restoredConnections = Reflect.get(restored, 'sockets') as Map<number, WebSocket>;
      if (reconnect) {
        for (let i = 0; i < (mixed ? 1 : count); i++) restoredConnections.set(i, sockets[i] as unknown as WebSocket);
      }
      await vi.advanceTimersByTimeAsync(0);
      return restored;
    };
    return { room, setup, sockets, send, fire, report, restart };
  }

  it('type-checks the Worker with native crypto and without browser globals', () => {
    expectTypeOf<Extract<keyof typeof globalThis, 'window' | 'document' | 'HTMLCanvasElement'>>().toBeNever();
    expectTypeOf(crypto.subtle.timingSafeEqual).toBeFunction();
  });

  it('preserves the TTL of an empty AI room even during the last aiming pause', async () => {
    const { room, setup, restart } = await boot(2, true);
    const state = room.getRoster()!;
    state.currentPlayerIndex = 1;
    await (Reflect.get(room, 'saveState') as () => Promise<void>).call(room);
    const expires = state.lastActivityAt! + 24 * 60 * 60_000;
    const restored = await restart(false);
    const plan = vi.spyOn(roomAI, 'planRoomAITurn');
    for (const now of [state.lastActivityAt! + 10_000, expires - 500]) {
      vi.setSystemTime(now);
      setup.mockStorage.alarmAt = undefined; // Platform consumed the alarm.
      await restored.alarm();
      expect(setup.mockStorage.alarmAt).toBe(expires);
      await vi.advanceTimersByTimeAsync(1200);
      expect(restored.getRoster()?.shotHistory).toHaveLength(0);
    }
    await restored.alarm();
    expect(plan).not.toHaveBeenCalled();
    expect(restored.getRoster()).toBeNull();
  });

  it('paces AI retries, caps their delay and resets it after a successful shot', async () => {
    const { room, setup } = await boot(2, true);
    const state = room.getRoster()!;
    state.currentPlayerIndex = 1;
    const original = roomAI.planRoomAITurn;
    const plan = vi.spyOn(roomAI, 'planRoomAITurn').mockRejectedValue(new Error('temporary failure'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [index, delay] of [1200, 2400, 4800, 9600, 19200, 38400, 60000, 60000].entries()) {
      await room.alarm();
      await room.alarm(); // Duplicate triggers share one scheduled decision, including on error.
      await vi.advanceTimersByTimeAsync(1200);
      expect(plan).toHaveBeenCalledTimes(index + 1);
      const retryAt = Date.now() + delay;
      expect(setup.mockStorage.alarmAt).toBe(retryAt);
      await room.alarm();
      expect(setup.mockStorage.alarmAt).toBe(retryAt);
      vi.setSystemTime(retryAt);
    }
    plan.mockImplementation(original);
    await room.alarm();
    await vi.advanceTimersByTimeAsync(1200);
    expect(room.getRoster()?.activeShot?.ownerId).toBe(state.players[1].id);
    expect(Reflect.get(room, 'aiRetryDelayMs')).toBe(0);
  });

  it('keeps a failed AI retry alarm out of memory and allows the next trigger to recover', async () => {
    const { room, setup } = await boot(2, true);
    const state = room.getRoster()!;
    state.currentPlayerIndex = 1;
    const ctx = setup.ctx as DurableObjectState;
    const alarmFailure = new Error('storage unavailable');
    const plan = vi.spyOn(roomAI, 'planRoomAITurn').mockRejectedValueOnce(new Error('decision failed'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await room.alarm();
    vi.mocked(ctx.storage.setAlarm).mockRejectedValueOnce(alarmFailure);
    const task = vi.mocked(ctx.waitUntil).mock.lastCall![0];
    await Promise.all([expect(task).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(1200)]);
    expect(log).toHaveBeenCalledWith('[GameRoom] Failed to schedule the AI retry', {
      round: state.roundNumber, shotId: state.nextShotId, error: alarmFailure,
    });
    expect(Reflect.get(room, 'aiRetryAt')).toBeUndefined();
    expect(Reflect.get(room, 'aiRetryDelayMs')).toBe(0);
    await room.alarm();
    await vi.advanceTimersByTimeAsync(1200);
    expect(plan).toHaveBeenCalledTimes(2);
    expect(state.activeShot?.ownerId).toBe(state.players[1].id);
  });

  it('does not schedule a failed calculation again after its last client leaves', async () => {
    const { room, setup, sockets } = await boot(2, true);
    const state = room.getRoster()!;
    state.currentPlayerIndex = 1;
    let fail!: (reason: Error) => void;
    const calculation = new Promise<never>((_, reject) => { fail = reject; });
    const plan = vi.spyOn(roomAI, 'planRoomAITurn').mockReturnValue(calculation);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await room.alarm();
    await vi.advanceTimersByTimeAsync(1200);
    expect(plan).toHaveBeenCalledOnce();
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
    const left = disconnect.call(room, 0, sockets[0] as unknown as WebSocket);
    fail(new Error('interrupted'));
    await left;
    expect(setup.mockStorage.alarmAt).toBe(state.lastActivityAt! + 24 * 60 * 60_000);
    expect(state.activeShot).toBeNull();
  });

  it('rearms the TTL when an occupied AI seat cannot start a turn', async () => {
    const { room, setup } = await boot(2, true);
    const state = room.getRoster()!;
    state.currentPlayerIndex = 1;
    state.players[1].tank.isDead = true;
    setup.mockStorage.alarmAt = undefined;
    await room.alarm();
    expect(setup.mockStorage.alarmAt).toBe(state.lastActivityAt! + 24 * 60 * 60_000);
    expect(state.activeShot).toBeNull();
  });

  it('cancels a scheduled AI turn when the last human leaves during the aiming pause', async () => {
    const { room, setup, sockets } = await boot(2, true);
    const state = room.getRoster()!;
    state.currentPlayerIndex = 1;
    const plan = vi.spyOn(roomAI, 'planRoomAITurn');
    await room.alarm();
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
    await disconnect.call(room, 0, sockets[0] as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(1200);
    expect(plan).not.toHaveBeenCalled();
    expect(state.shotHistory).toHaveLength(0);
    expect(setup.mockStorage.alarmAt).toBe(state.lastActivityAt! + 24 * 60 * 60_000);
  });

  it.each([true, false])('does not resurrect an expired room by scheduling an AI shot at wakeup (human reconnected: %s)', async reconnect => {
    const { setup, sockets, restart } = await boot(2, true);
    const stored = structuredClone(setup.mockStorage.storageData.get('state')) as { currentPlayerIndex: number; lastActivityAt: number };
    stored.currentPlayerIndex = 1;
    stored.lastActivityAt = Date.now() - 24 * 60 * 60_000 - 1;
    setup.mockStorage.storageData.set('state', stored);
    const restored = await restart(false);
    await vi.advanceTimersByTimeAsync(1200);
    expect(restored.getRoster()?.activeShot).toBeNull();
    if (reconnect) {
      const connections = Reflect.get(restored, 'sockets') as Map<number, WebSocket>;
      const socket = sockets[0] as unknown as WebSocket;
      connections.set(0, socket);
      const claim = Reflect.get(restored, 'claimHumanSlot') as (slot: number, name: string, socket: WebSocket) => Promise<void>;
      await claim.call(restored, 0, 'Human 0', socket);
      await vi.advanceTimersByTimeAsync(1200);
      expect(restored.getRoster()?.shotHistory).toHaveLength(1);
    } else {
      await restored.alarm();
      expect(restored.getRoster()).toBeNull();
    }
  });

  it('extends a published terrain cache once per batch and discards any incomplete replay', async () => {
    const { room, fire } = await boot();
    const shot = await fire();
    const state = room.getRoster()!;
    const rebuild = () => (Reflect.get(room, 'getCombatPhysicsForDecision') as () => roomPhysics.RoomPhysicsScene).call(room);
    const before = rebuild();
    const heights = [...before.terrain.getHeightmap()];
    const event = state.combatJournal[0];
    if (event.type !== 'SHOT') throw new Error('missing first shot');
    state.activeShot = null;
    state.combatJournal.push({ ...event, shotId: shot.shotId + 1, eventSequence: 2 });
    state.nextEventSequence = 3;
    const clone = vi.spyOn(before.terrain, 'clone');
    const realReplay = roomPhysics.replayRoomEventInPlace;
    const replay = vi.spyOn(roomPhysics, 'replayRoomEventInPlace').mockImplementation((scene, entry, wind) => {
      if (entry.eventSequence === 2) throw new Error('incomplete replay');
      realReplay(scene, entry, wind);
    });
    expect(rebuild).toThrow('incomplete replay');
    expect(before.terrain.getHeightmap()).toEqual(heights);
    expect(clone).toHaveBeenCalledOnce();
    replay.mockImplementation(realReplay);
    clone.mockClear();
    const recovered = rebuild();
    expect(clone).toHaveBeenCalledOnce();
    expect(recovered.terrain).not.toBe(before.terrain);
    expect(rebuild().terrain).toBe(recovered.terrain);
    expect(replay.mock.calls.map(([, entry]) => entry.eventSequence)).toEqual([1, 2, 1, 2]);
  });

  it('requires every durable event up to the decision boundary when rebuilding', async () => {
    const { room } = await boot(2, true);
    const state = room.getRoster()!;
    state.nextEventSequence++; // persisted boundary includes an event absent from the loaded journal
    expect(() => (Reflect.get(room, "getCombatPhysicsForDecision") as () => unknown).call(room)).toThrow('Incomplete room combat journal');
  });

  it('rolls back an AI shot on storage failure, retries it after eviction, and replays the one durable decision', async () => {
    const { room, setup, sockets, restart } = await boot(2, true);
    const ctx = setup.ctx as { storage: { put: ReturnType<typeof vi.fn> }; waitUntil: ReturnType<typeof vi.fn> };
    const state = room.getRoster()!;
    state.currentPlayerIndex = 1;
    state.aiRngState = 218;
    const ai = state.players[1];
    ai.inventory = { GRENADE: 1 };
    ai.tank.currentWeapon = 'GRENADE';
    ai.tank.hitReaction = { wasDirectHit: true, fallDistance: 4 };
    await (Reflect.get(room, 'saveState') as () => Promise<void>).call(room);
    const before = structuredClone(state);
    const plan = vi.spyOn(roomAI, "planRoomAITurn");
    const schedule = (instance: GameRoom) => (Reflect.get(instance, "maybeRunAIServerTurn") as () => void).call(instance);
    const finishScheduled = async () => {
      const pending = ctx.waitUntil.mock.calls.map(([work]) => work as Promise<void>);
      await vi.advanceTimersByTimeAsync(1200);
      await Promise.all(pending);
      ctx.waitUntil.mockClear();
    };
    ctx.waitUntil.mockClear();
    ctx.storage.put.mockRejectedValueOnce(new Error("interrupted AI commit"));
    schedule(room);
    schedule(room);
    await finishScheduled();
    expect(plan).toHaveBeenCalledTimes(1);
    expect(room.getRoster()).toMatchObject({ players: before.players, aiRngState: before.aiRngState,
      activeShot: null, shotHistory: [], nextShotId: before.nextShotId });
    expect(room.getRoster()!.aiMemories).toEqual(before.aiMemories);
    expect(sockets[0].getAllMessages<{type: string}>().filter(message => message.type === "SHOT")).toHaveLength(0);

    const recovered = await restart();
    schedule(recovered);
    schedule(recovered); // duplicate triggers after reconnect
    await finishScheduled();
    const committed = recovered.getRoster()!;
    expect(plan).toHaveBeenCalledTimes(2);
    expect(await plan.mock.results[1].value).toEqual(await plan.mock.results[0].value);
    expect(committed.shotHistory).toHaveLength(1);
    expect(committed.activeShot).toMatchObject({ actionId: 'ai-1-1', shotId: 1, command: { weaponId: 'GRENADE' } });
    expect(committed.players[1].inventory.GRENADE).toBe(0);
    expect(committed.players[1].tank.hitReaction).toEqual({ wasDirectHit: false, fallDistance: 0 });
    expect(committed.aiMemories?.[ai.id]?.currentTargetAttempts).toBe(1);
    expect(committed.aiRngState).not.toBe(before.aiRngState);
    expect(sockets[0].getAllMessages<ShotMessage>().filter(message => message.type === "SHOT")).toEqual(committed.shotHistory);

    const afterCommit = await restart();
    schedule(afterCommit);
    await vi.advanceTimersByTimeAsync(1200);
    expect(plan).toHaveBeenCalledTimes(2);
    expect(afterCommit.getRoster()).toMatchObject({ activeShot: committed.activeShot, shotHistory: committed.shotHistory,
      players: committed.players, aiRngState: committed.aiRngState, aiMemories: committed.aiMemories });
  });

  it('logs a replay failure, rejects the report and permits its retry', async () => {
    const { room, sockets, send, fire, report } = await boot();
    const shot = await fire();
    const state = room.getRoster()!;
    const message = report(shot.shotId);
    const error = new Error('replay unavailable');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(roomPhysics, 'resolveRoomShot').mockImplementationOnce(() => { throw error; });
    const money = state.players.map(p => p.money);
    await send(0, message);
    expect(log).toHaveBeenCalledWith(expect.any(String), { roomId: state.roomId, roundNumber: state.roundNumber, shotId: shot.shotId, error });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'PHYSICS_MISMATCH' });
    expect(state.activeShot?.earningsApplied).toBe(false);
    expect(state.players.map(p => p.money)).toEqual(money);
    await send(0, message);
    expect(state.activeShot?.earningsApplied).toBe(true);
  });

  it.each([
    { field: 'health', settledValue: 67 },
    { field: 'shield', settledValue: 15 },
  ] as const)('settles two consecutive shots with a tolerated $field difference', async ({ field, settledValue }) => {
    const { room, sockets, send, fire, report } = await boot(3);
    const state = room.getRoster()!;
    state.players[2].tank.maxShield = 50;
    state.players[2].tank.shield = 20;
    const clientValue = settledValue + 0.0004;

    const first = await fire();
    const firstPhysical = report(first.shotId);
    firstPhysical.players[2].tank[field] = settledValue;
    const firstReport = structuredClone(firstPhysical);
    firstReport.players[2].tank[field] = clientValue;
    await send(0, firstReport);
    await send(0, { type: 'SHOT_SETTLED', shotId: first.shotId, slot: 0, deadSlots: firstReport.deadSlots });
    expect(state).toMatchObject({ lastResolvedShotId: first.shotId, currentPlayerIndex: 1 });
    expect(state.players[2].tank[field]).toBe(settledValue);

    const second = await fire();
    const secondReport = structuredClone(report(second.shotId));
    const awardForDrift = structuredClone(secondReport);
    awardForDrift.players[2].tank[field] = settledValue - 0.0004;
    awardForDrift.awards = [{ playerId: second.ownerId, amount: 1 }];
    const shooterMoney = state.players[1].money;
    await send(0, awardForDrift);
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'MALFORMED' });
    expect(state.players[1].money).toBe(shooterMoney);

    secondReport.players[2].tank[field] = clientValue;
    await send(0, secondReport);
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOT_EARNINGS_APPLIED', shotId: second.shotId });
    await send(1, { type: 'SHOT_SETTLED', shotId: second.shotId, slot: 1, deadSlots: secondReport.deadSlots });
    expect(state).toMatchObject({ lastResolvedShotId: second.shotId, currentPlayerIndex: 2, activeShot: null, roundEnded: false });
    expect(state.players[2].tank[field]).toBe(settledValue);
  });

  it.each(['health', 'shield'] as const)('allows the extra rounded dollar for a confirmed %s loss and persists the replay value', async field => {
    const { room, sockets, send, fire, report } = await boot();
    const state = room.getRoster()!;
    if (field === 'shield') {
      state.players[1].tank.maxShield = 20;
      state.players[1].tank.shield = 20;
    }
    const money = state.players[0].money;
    const shot = await fire();
    const physical = report(shot.shotId, 0, [state.players[1].id]);
    const replayed = state.players[1].tank[field] - 1;
    physical.players[1].tank[field] = replayed;
    const client = structuredClone(physical);
    client.players[1].tank[field] = replayed - 0.0005;
    // Two seats pay $3 per damage point. The client's slightly larger loss caps at $4.
    client.awards = [{ playerId: shot.ownerId, amount: 5 }];
    await send(0, client);
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'MALFORMED' });
    expect(state.players[0].money).toBe(money);
    client.awards[0].amount = 4;
    await send(0, client);
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOT_EARNINGS_APPLIED', awards: client.awards });
    expect(state.players[0].money).toBe(money + 4);
    expect(state.players[1].tank[field]).toBe(replayed);
  });

  it.each([true, false])('refuses physically divergent deaths before paying, then handles a relay (concordant report: %s)', async concordant => {
    const { room, sockets, send, fire, restart } = await boot();
    const beforeMoney = room.getRoster()!.players.map(p => p.money);
    const beforeStock = room.getRoster()!.players[0].inventory.GRENADE!;
    const shot = await fire('GRENADE');
    const state = room.getRoster()!;
    const predicted = actualRoomShot(roomPhysics.initialRoomScene(state.map!, state.players), shot, shot.weather);
    const players = earningsPlayers(predicted.players);
    expect(players.every(p => !p.tank.isDead)).toBe(true);
    const correct: ShotEarningsMessage = {
      type: 'SHOT_EARNINGS', shotId: shot.shotId, authorityEpoch: state.authorityEpoch, players,
      awards: [], deadSlots: players.map(p => p.tank.isDead), directHitVictimIds: predicted.directHitVictimIds,
      roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
    };
    const divergent = structuredClone(correct);
    Object.assign(divergent.players[1].tank, { isDead: true, health: 0, shield: 0 });
    divergent.deadSlots[1] = true;
    divergent.roundOutcome = { isRoundEnd: true, isDraw: false, roundWinnerId: players[0].id };
    divergent.awards.push({ playerId: players[0].id, amount: 50 });
    expect(validateEarnings(divergent, state.players, shot.ownerId, 'GRENADE', true).ok).toBe(true);
    await send(0, divergent);
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'PHYSICS_MISMATCH' });
    expect(state.players.map(p => p.money)).toEqual(beforeMoney);
    expect(state.currentPlayerIndex).toBe(0);
    expect(state.activeShot?.earningsApplied).toBe(false);
    expect(state.players.every(p => !p.tank.isDead)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    await room.alarm();
    expect(state.earningsAuthoritySlot).toBe(1);
    if (concordant) {
      correct.authorityEpoch = state.authorityEpoch;
      correct.players[0].tank.hitReaction = { wasDirectHit: true, fallDistance: 119 };
      await send(1, correct);
      await send(1, correct);
      expect(state.lastResolvedShotId).toBe(shot.shotId);
      expect(Object.keys(state.earningsResults)).toEqual([String(shot.shotId)]);
      expect(state.players[0].tank.hitReaction).toEqual(predicted.players[0].tank.hitReaction);
      const restored = await restart();
      const scene = (Reflect.get(restored, "getCombatPhysicsForDecision") as () => roomPhysics.RoomPhysicsScene).call(restored);
      expect(scene.terrain.getHeightmap()).toEqual(predicted.terrain.getHeightmap());
      expect(scene.terrain.getMaterials()).toEqual(predicted.terrain.getMaterials());
      expect(scene.players.map(p => p.tank)).toEqual(state.players.map(p => p.tank));
    } else {
      await send(1, { ...divergent, authorityEpoch: state.authorityEpoch });
      expect(sockets[1].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'PHYSICS_MISMATCH' });
      await vi.advanceTimersByTimeAsync(20_000);
      await room.alarm();
      expect(state).toMatchObject({ roundEnded: true, roundClosedWithoutReport: true });
      expect(state.players.every(p => !p.tank.isDead)).toBe(true);
    }
    expect(state.players.map(p => p.money)).toEqual(beforeMoney);
    expect(state.players[0].inventory.GRENADE).toBe(beforeStock - 1);
  });

  it('relays an unreported shot to the next connected authority and applies its report once', async () => {
    const { room, setup, sockets, send, fire, report } = await boot(3);
    const launchedAt = Date.now();
    const shot = await fire();
    const oldReport = report(shot.shotId, 15);
    const before = room.getRoster()!.players[0].money;
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 20_000);
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false, false] });

    await vi.advanceTimersByTimeAsync(19_999);
    // The platform consumes the stored alarm when the handler starts.
    setup.mockStorage.alarmAt = undefined;
    await room.alarm();
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(0);
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 20_000);
    await vi.advanceTimersByTimeAsync(1);
    await room.alarm();
    expect(room.getRoster()).toMatchObject({ earningsAuthoritySlot: 1, authorityEpoch: oldReport.authorityEpoch + 1 });
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 40_000);
    expect(catchUpSnapshot(sockets[1])).toMatchObject({ activeShotId: shot.shotId, authoritySlot: 1 });
    const relayMessages = sockets[1].getAllMessages<{ type: string }>().map(({ type }) => type);
    expect(relayMessages.filter((type) => type === 'COMBAT_CATCH_UP_END' || type === 'AUTHORITY_CHANGED'))
      .toEqual(['AUTHORITY_CHANGED', 'COMBAT_CATCH_UP_END', 'AUTHORITY_CHANGED']);

    await send(0, oldReport);
    await send(1, { ...oldReport, awards: [] });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'STALE_AUTHORITY' });
    expect(sockets[1].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'STALE_AUTHORITY' });
    expect(room.getRoster()!.players[0].money).toBe(before);

    await send(1, report(shot.shotId, 30));
    expect(setup.mockStorage.alarmAt).toBe(Date.now() + 24 * 60 * 60 * 1000);
    await send(1, report(shot.shotId, 90));
    await send(0, oldReport);
    await vi.advanceTimersByTimeAsync(20_000);
    await room.alarm();
    expect(room.getRoster()).toMatchObject({
      activeShot: null, currentPlayerIndex: 1, roundEnded: false, lastResolvedShotId: shot.shotId,
      roundEarningsByPlayer: { 'player-1': 30 },
    });
    expect(room.getRoster()!.players[0].money).toBe(before + 30);
    expect(sockets[2].getAllMessages<{ type: string }>().filter((m) => m.type === 'STATE_UPDATE')).toHaveLength(1);
  });

  it('gives the first live replacement a bounded window after a last-second disconnect', async () => {
    const { room, setup, sockets, send, fire, report } = await boot();
    const launchedAt = Date.now();
    const shot = await fire();
    await vi.advanceTimersByTimeAsync(19_800);
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>;
    await disconnect.call(room, 0, sockets[0]);
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(1);
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 39_800);
    expect(catchUpSnapshot(sockets[1])).toMatchObject({ activeShotId: shot.shotId, authoritySlot: 1 });
    await vi.advanceTimersByTimeAsync(200);
    await room.alarm();
    expect(room.getRoster()).toMatchObject({ roundEnded: false, earningsAuthoritySlot: 1 });
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 39_800);
    await send(1, report(shot.shotId, 30));
    expect(room.getRoster()).toMatchObject({ lastResolvedShotId: shot.shotId, roundEnded: false });
  });

  it('skips the timed-out seat when the replacement disconnects and keeps the final deadline', async () => {
    const { room, setup, sockets, fire, restart } = await boot(3);
    const launchedAt = Date.now();
    const shot = await fire();
    await vi.advanceTimersByTimeAsync(20_000);
    await room.alarm();
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(1);

    const restored = await restart();
    const disconnect = Reflect.get(restored, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>;
    await disconnect.call(restored, 1, sockets[1]);
    expect(restored.getRoster()!.earningsAuthoritySlot).toBe(2);
    expect(catchUpSnapshot(sockets[2])).toMatchObject({ activeShotId: shot.shotId, authoritySlot: 2 });
    await disconnect.call(restored, 2, sockets[2]);
    expect(restored.getRoster()!.earningsAuthoritySlot).toBeNull();
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 40_000);
    await vi.advanceTimersByTimeAsync(20_000);
    await restored.alarm();
    expect(restored.getRoster()).toMatchObject({ activeShot: null, roundEnded: true });
  });

  it.each(['cold start', 'empty room'])('grants only the first replacement a reporting window after a %s', async (scenario) => {
    const { room, fire, restart, setup, sockets } = await boot(3);
    const launchedAt = Date.now();
    const shot = await fire();
    await vi.advanceTimersByTimeAsync(19_900);
    const disconnect = (target: GameRoom, slot: number, socket: MockWebSocket) =>
      (Reflect.get(target, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>).call(target, slot, socket);
    if (scenario === 'empty room') {
      await disconnect(room, 2, sockets[2]);
      await disconnect(room, 1, sockets[1]);
      await disconnect(room, 0, sockets[0]);
      expect(room.getRoster()!.earningsAuthoritySlot).toBeNull();
    }
    const restored = scenario === 'cold start' ? await restart(false) : room;
    const socket = new MockWebSocket();
    const connections = Reflect.get(restored, 'sockets') as Map<number, MockWebSocket>;
    connections.set(1, socket);
    const claim = Reflect.get(restored, 'claimHumanSlot') as (slot: number, name: string, ws: MockWebSocket) => Promise<void>;
    const storage = (setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } }).storage;
    storage.transaction.mockClear();
    await claim.call(restored, 1, 'Renamed Human 1', socket);
    expect(storage.transaction).toHaveBeenCalledTimes(1);
    expect(catchUpSnapshot(socket)).toMatchObject({ activeShotId: shot.shotId, authoritySlot: 1 });
    expect(socket.getAllMessages<{ type: string }>().filter(({ type }) => type === 'COMBAT_CATCH_UP_BEGIN')).toHaveLength(1);
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 39_900);
    await vi.advanceTimersByTimeAsync(100);
    await restored.alarm();
    expect(restored.getRoster()).toMatchObject({ roundEnded: false, earningsAuthoritySlot: 1 });

    await disconnect(restored, 1, socket);
    const finalSocket = new MockWebSocket();
    connections.set(2, finalSocket);
    await claim.call(restored, 2, 'Human 2', finalSocket);
    expect(restored.getRoster()!.earningsAuthoritySlot).toBe(2);
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 39_900);
  });

  it('keeps the deadline when the original reporter reclaims its empty seat', async () => {
    const { room, setup, sockets, fire } = await boot(2, true);
    const launchedAt = Date.now();
    await fire();
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>;
    await disconnect.call(room, 0, sockets[0]);
    await vi.advanceTimersByTimeAsync(19_900);
    const socket = new MockWebSocket();
    const connections = Reflect.get(room, 'sockets') as Map<number, MockWebSocket>;
    connections.set(0, socket);
    const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string, ws: MockWebSocket) => Promise<void>;
    await claim.call(room, 0, 'Human 0', socket);
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(0);
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 20_000);
  });

  it.each(['shot', 'Zeus strike'])('expires the empty room after resolving an abandoned %s', async (action) => {
    const { room, setup, sockets, send, fire, report, restart } = await boot();
    if (action === 'Zeus strike') room.getRoster()!.zeusState.shotsWithoutEarnings = 9;
    const shot = await fire();
    if (action === 'Zeus strike') {
      await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
      await send(0, report(shot.shotId));
      await vi.advanceTimersByTimeAsync(0);
      expect(setup.mockStorage.alarmAt).toBe(room.getRoster()!.activeZeusStrike!.resolveAt);
    }
    const actionDeadline = setup.mockStorage.alarmAt!;
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>;
    await disconnect.call(room, 0, sockets[0]);
    await disconnect.call(room, 1, sockets[1]);
    expect(setup.mockStorage.alarmAt).toBe(actionDeadline);

    const restored = await restart(false);
    vi.clearAllTimers();
    vi.setSystemTime(actionDeadline);
    setup.mockStorage.alarmAt = undefined;
    await restored.alarm();
    expect(restored.getRoster()).toMatchObject({ activeShot: null, activeZeusStrike: null, roundEnded: true });
    const expiry = actionDeadline + 24 * 60 * 60 * 1000;
    expect(setup.mockStorage.alarmAt).toBe(expiry);

    vi.setSystemTime(expiry - 1);
    setup.mockStorage.alarmAt = undefined;
    await restored.alarm();
    expect(restored.getRoster()).not.toBeNull();
    expect(setup.mockStorage.alarmAt).toBe(expiry);

    vi.setSystemTime(expiry);
    setup.mockStorage.alarmAt = undefined;
    await restored.alarm();
    expect(restored.getRoster()).toBeNull();
    expect(setup.mockStorage.storageData.size).toBe(0);
  });

  it('keeps reconnect and IDENTIFY writes behind a failed shot transaction', async () => {
    const { room, setup, send, fire, sockets } = await boot();
    const storage = (setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } }).storage;
    storage.transaction.mockClear();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    storage.transaction.mockImplementationOnce(async () => {
      enter();
      await released;
      throw new Error('shot storage unavailable');
    });
    const firing = expect(fire('GRENADE')).rejects.toThrow('shot storage unavailable');
    await entered;
    const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string, ws: MockWebSocket) => Promise<void>;
    const reconnecting = claim.call(room, 1, 'Reconnected', sockets[1]);
    const identifying = send(1, { type: 'IDENTIFY', name: 'Identified' });
    const catchingUp = send(1, {
      type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0,
    });
    await Promise.resolve();
    const transactionsDuringFire = storage.transaction.mock.calls.length;
    release();
    await Promise.all([firing, reconnecting, identifying, catchingUp]);
    expect(transactionsDuringFire).toBe(1);
    // Neither a reconnect nor IDENTIFY renames a reserved seat (#491).
    expect(setup.mockStorage.storageData.get('state')).toMatchObject({
      activeShot: null,
      joinedHumans: { 1: { name: 'Human 1' } },
    });
    expect(room.getRoster()!.shotHistory).toEqual([]);
    expect(catchUpSnapshot(sockets[1])).toMatchObject({ activeShotId: null, events: [] });
    expect(setup.mockStorage.alarmAt).toBe(Date.now() + 24 * 60 * 60 * 1000);
  });

  it('resolves the watchdog waitUntil when human settlement cancels its timer', async () => {
    const { setup, fire, send } = await boot();
    const { waitUntil } = setup.ctx as { waitUntil: ReturnType<typeof vi.fn<(task: Promise<void>) => void>> };
    const shot = await fire();
    const watchdog = waitUntil.mock.calls.at(-1)![0];
    const settled = vi.fn();
    void watchdog.then(settled);
    expect(settled).not.toHaveBeenCalled();
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
    expect(settled).toHaveBeenCalledOnce();
  });

  it.each([false, true])('publishes committed earnings before concurrent settlement (round ends: %s)', async (roundEnds) => {
    const { room, setup, sockets, send, fire, report } = await boot();
    const launchedAt = Date.now();
    const shot = await fire();
    vi.setSystemTime(launchedAt + 19_999);
    type Transaction = (callback: (txn: unknown) => Promise<void>) => Promise<void>;
    const storage = (setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn<Transaction>> } }).storage;
    const transaction = storage.transaction.getMockImplementation()!;
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    storage.transaction.mockImplementationOnce(async (callback) => {
      enter();
      await released;
      return transaction(callback);
    });
    const reportMessage = report(shot.shotId, 30);
    if (roundEnds) {
      reportMessage.players = reportPlayers(room, [false, true]);
      reportMessage.deadSlots = [false, true];
      Object.assign(reportMessage.roundOutcome, {
        isRoundEnd: true, roundWinnerId: reportMessage.players[0].id,
      });
    }
    const reporting = send(0, reportMessage);
    await entered;
    const settling = send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: reportMessage.deadSlots });
    const alarm = room.alarm();
    release();
    await Promise.all([reporting, settling, alarm]);

    const messages = sockets[1].getAllMessages<{ type: string }>();
    expect(messages.map(({ type }) => type).filter((type) =>
      ['SHOT_EARNINGS_APPLIED', 'STATE_UPDATE', 'ROUND_END'].includes(type),
    )).toEqual(['SHOT_EARNINGS_APPLIED', roundEnds ? 'ROUND_END' : 'STATE_UPDATE']);
    expect(room.getRoster()).toMatchObject({ activeShot: null, lastResolvedShotId: shot.shotId, roundEnded: roundEnds });
    expect(setup.mockStorage.alarmAt).toBe(Date.now() + 24 * 60 * 60 * 1000);
  });

  it('preserves the final deadline on restart and replays a single draw with existing earnings intact', async () => {
    const { room, setup, sockets, send, fire, report, restart } = await boot();
    const first = await fire();
    await send(0, report(first.shotId, 25));
    await send(0, { type: 'SHOT_SETTLED', shotId: first.shotId, slot: 0, deadSlots: [false, false] });
    expect(setup.mockStorage.alarmAt).toBe(Date.now() + 24 * 60 * 60 * 1000);
    const launchedAt = Date.now();
    const grenades = room.getRoster()!.players[1].inventory.GRENADE!;
    const pending = await fire('GRENADE');
    await vi.advanceTimersByTimeAsync(20_000);
    await room.alarm();
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    const restored = await restart();
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 40_000);
    await restored.alarm();
    expect(restored.getRoster()!.activeShot?.shotId).toBe(pending.shotId);
    await vi.advanceTimersByTimeAsync(5_000);
    await restored.alarm();
    await restored.alarm();
    expect(restored.getRoster()).toMatchObject({
      activeShot: null, roundEnded: true, lastResolvedShotId: first.shotId,
      roundEarningsByPlayer: { 'player-1': 25 },
    });
    expect(Object.keys(restored.getRoster()!.earningsResults)).toEqual([String(first.shotId)]);
    const messages = () => sockets[0].getAllMessages<{ type: string }>().filter((m) => m.type === 'ROUND_END');
    expect(messages()).toHaveLength(1);
    const draw = messages()[0];
    expect(draw).toMatchObject({ roundWinnerId: null, isDraw: true, abandonedShotId: pending.shotId });
    const onceMore = await restart();
    const handle = (slot: number, message: object) => (Reflect.get(onceMore, 'handleClientMessage') as
      (slot: number, raw: string) => Promise<void>).call(onceMore, slot, JSON.stringify(message));
    await handle(0, { type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0 });
    expect(messages()).toEqual([draw, draw]);
    expect(catchUpSnapshot(sockets[0])).toMatchObject({ activeShotId: null, abandonedShotId: pending.shotId });
    await handle(1, { ...report(pending.shotId, 100), authorityEpoch: onceMore.getRoster()!.authorityEpoch });
    expect(sockets[1].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'WRONG_SHOT' });
    await handle(1, { type: 'FIRE', actionId: pending.actionId, command: pending.command });
    expect(onceMore.getRoster()!.shotHistory).toHaveLength(2);
    expect(onceMore.getRoster()!.players[1].inventory.GRENADE).toBe(grenades - 1);
    expect(onceMore.getRoster()!.roundEarningsByPlayer['player-1']).toBe(25);
  });

  it('rejects a report at the deadline even if the alarm has not run yet', async () => {
    const { room, setup, sockets, send, fire, report } = await boot();
    const shot = await fire();
    vi.setSystemTime(setup.mockStorage.alarmAt!);

    await send(0, report(shot.shotId, 50));
    expect(room.getRoster()).toMatchObject({ earningsAuthoritySlot: 1, activeShot: { earningsApplied: false }, earningsResults: {} });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED' });

    vi.setSystemTime(setup.mockStorage.alarmAt!);
    await send(1, report(shot.shotId, 50));
    expect(sockets[1].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'WRONG_SHOT' });
    expect(room.getRoster()).toMatchObject({ activeShot: null, roundEnded: true, earningsResults: {} });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'ROUND_END', isDraw: true, abandonedShotId: shot.shotId });
  });

  it('bounds a legacy pending shot after cold start when no alternate authority is available', async () => {
    const { setup, fire, restart } = await boot(2, true);
    const shot = await fire();
    const stored = setup.mockStorage.storageData.get('state') as { activeShot: { reportRecovery?: unknown } };
    delete stored.activeShot.reportRecovery;
    delete setup.mockStorage.alarmAt;
    const restored = await restart();
    expect(setup.mockStorage.alarmAt).toBe(Date.now() + 20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    await restored.alarm();
    expect(restored.getRoster()).toMatchObject({ roundEnded: true, activeShot: null, earningsResults: {} });
    expect(restored.getRoster()!.shotHistory.map((message) => message.shotId)).toEqual([shot.shotId]);
  });

  it('prevents a late-disconnecting timed-out authority from regaining authority and relays to survivor', async () => {
    const { room, sockets, send, fire, report } = await boot(2);
    const launchedAt = Date.now();
    const shot = await fire();
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>;
    const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string, ws: MockWebSocket) => Promise<void>;
    const connections = Reflect.get(room, 'sockets') as Map<number, WebSocket>;

    await vi.advanceTimersByTimeAsync(20_500);
    // Slot 0 disconnects after deadlineAt before alarm() runs; relay still caps at launchedAt + 40_000.
    await disconnect.call(room, 0, sockets[0]);
    expect(room.getRoster()).toMatchObject({
      earningsAuthoritySlot: 1,
      activeShot: {
        reportRecovery: {
          relayed: true,
          timedOutSlot: 0,
          deadlineAt: launchedAt + 40_000,
        },
      },
    });

    await disconnect.call(room, 1, sockets[1]);
    expect(room.getRoster()!.earningsAuthoritySlot).toBeNull();

    const reconnected0 = new MockWebSocket();
    connections.set(0, reconnected0 as unknown as WebSocket);
    await claim.call(room, 0, 'Human 0', reconnected0);
    expect(room.getRoster()!.earningsAuthoritySlot).toBeNull();

    const reconnected1 = new MockWebSocket();
    connections.set(1, reconnected1 as unknown as WebSocket);
    await claim.call(room, 1, 'Human 1', reconnected1);
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(1);

    await send(1, report(shot.shotId, 25));
    expect(room.getRoster()!.players[0].money).toBe(275);
  });

  it.each([false, true])('keeps the recovery alarm when SHOT_EARNINGS arrives before SHOT_SETTLED and completes on cold-start alarm (roundEnds=%s)', async (roundEnds) => {
    const { room, setup, sockets, send, fire, report, restart } = await boot(2);
    const launchedAt = Date.now();
    const shot = await fire();
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 20_000);

    const reportMessage = report(shot.shotId, 25);
    if (roundEnds) {
      reportMessage.players = reportPlayers(room, [false, true]);
      reportMessage.deadSlots = [false, true];
      Object.assign(reportMessage.roundOutcome, {
        isRoundEnd: true, roundWinnerId: reportMessage.players[0].id,
      });
    }
    await send(0, reportMessage);

    expect(room.getRoster()!.activeShot).toMatchObject({
      shotId: shot.shotId,
      earningsApplied: true,
      shooterSettled: false,
    });
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 20_000);

    vi.setSystemTime(launchedAt + 20_000);
    const restored = await restart();
    setup.mockStorage.alarmAt = undefined;
    await restored.alarm();

    expect(restored.getRoster()).toMatchObject({
      activeShot: null,
      currentPlayerIndex: roundEnds ? 0 : 1,
      roundEnded: roundEnds,
      lastResolvedShotId: shot.shotId,
      roundEarningsByPlayer: { 'player-1': 25 },
    });
    expect(setup.mockStorage.alarmAt).toBe(Date.now() + 24 * 60 * 60 * 1000);
    expect(sockets[1].getAllMessages<{ type: string }>().some((m) => m.type === (roundEnds ? 'ROUND_END' : 'STATE_UPDATE'))).toBe(true);
  });

  it('clears the recovery alarm once a delayed releaseAt shot finishes settling', async () => {
    const { room, setup, send, fire, report } = await boot(2);
    const launchedAt = Date.now();
    const shot = await fire();
    await send(0, report(shot.shotId, 10));

    const active = room.getRoster()!.activeShot!;
    active.releaseAt = launchedAt + 500;
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
    expect(setup.mockStorage.alarmAt).toBe(launchedAt + 500);
    expect(room.getRoster()!.activeShot).not.toBeNull();

    await vi.advanceTimersByTimeAsync(500);
    expect(room.getRoster()).toMatchObject({
      activeShot: null,
      currentPlayerIndex: 1,
      lastResolvedShotId: shot.shotId,
    });
    expect(setup.mockStorage.alarmAt).toBe(Date.now() + 24 * 60 * 60 * 1000);
  });

  it('serializes shop purchases, readiness, IDENTIFY and REQUEST_GAME_START through runShotOperation', async () => {
    const { room, setup, sockets, send } = await boot(2);
    room.getRoster()!.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    const shopEpoch = room.getRoster()!.shopSession!.shopEpoch;
    const grenadesBefore = room.getRoster()!.players[1].inventory.GRENADE ?? 0;
    await send(0, { type: 'SHOP_READY', shopEpoch, actionId: 'ready-0' });

    const storage = (setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } }).storage;
    const originalTransaction = storage.transaction.getMockImplementation()! as (cb: unknown) => Promise<void>;
    storage.transaction.mockClear();
    let enteredBuy!: () => void;
    let releaseBuy!: () => void;
    const buyEntered = new Promise<void>((resolve) => { enteredBuy = resolve; });
    const buyReleased = new Promise<void>((resolve) => { releaseBuy = resolve; });
    storage.transaction.mockImplementationOnce(async (callback) => {
      enteredBuy();
      await buyReleased;
      await originalTransaction(callback);
    });

    const buying = send(1, { type: 'SHOP_BUY_SELL', shopEpoch, actionId: 'buy-1', weaponId: 'GRENADE', delta: 1 });
    await buyEntered;

    const readying = send(1, { type: 'SHOP_READY', shopEpoch, actionId: 'ready-1' });
    const identifying = send(1, { type: 'IDENTIFY', name: 'UpdatedBob' });
    const catchingUp = send(0, { type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0 });
    await Promise.resolve();
    const transactionsWhilePaused = storage.transaction.mock.calls.length;

    releaseBuy();
    await Promise.all([buying, readying, identifying, catchingUp]);

    expect(transactionsWhilePaused).toBe(1);
    const state = room.getRoster()!;
    expect(state.roundNumber).toBe(2);
    expect(state.shopSession).toBeNull();
    expect(state.joinedHumans[1].name).toBe('Human 1');
    expect(state.players[1].inventory.GRENADE).toBe(grenadesBefore + 1);
    expect(sockets[0].getAllMessages<ShopFinishMessage>().some((m) => m.type === 'SHOP_FINISH' && m.nextRoundNumber === 2)).toBe(true);
    expect(catchUpSnapshot(sockets[0])?.roundNumber).toBe(2);
  });

  it('serializes completeZeusStrike behind in-flight shot transactions', async () => {
    const { room, setup, sockets, fire, send, report } = await boot(2);
    room.getRoster()!.zeusState.shotsWithoutEarnings = 9;
    const shot = await fire();
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
    await send(0, report(shot.shotId));
    await vi.advanceTimersByTimeAsync(0);
    const strike = room.getRoster()!.activeZeusStrike;
    expect(strike).not.toBeNull();

    await vi.advanceTimersByTimeAsync(699);
    const storage = (setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } }).storage;
    const originalTransaction = storage.transaction.getMockImplementation()! as (cb: unknown) => Promise<void>;
    storage.transaction.mockClear();
    let enteredHandoff!: () => void;
    let releaseHandoff!: () => void;
    const handoffEntered = new Promise<void>((resolve) => { enteredHandoff = resolve; });
    const handoffReleased = new Promise<void>((resolve) => { releaseHandoff = resolve; });
    storage.transaction.mockImplementationOnce(async (callback) => {
      enteredHandoff();
      await handoffReleased;
      await originalTransaction(callback);
    });

    // The authority's disconnect persists a handoff (IDENTIFY no longer writes, #491).
    const authority = room.getRoster()!.earningsAuthoritySlot!;
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>;
    const handingOff = disconnect.call(room, authority, sockets[authority]);
    await handoffEntered;
    await vi.advanceTimersByTimeAsync(1);
    const transactionsWhilePaused = storage.transaction.mock.calls.length;

    releaseHandoff();
    await handingOff;
    await (Reflect.get(room, 'shotOperation') as Promise<void>);

    expect(transactionsWhilePaused).toBe(1);
    const state = room.getRoster()!;
    expect(state.earningsAuthoritySlot).toBe(1 - authority);
    expect(state.activeZeusStrike).toBeNull();
    expect(state.combatJournal.filter((e) => e.type === 'ZEUS_STRIKE_APPLIED')).toHaveLength(1);
  });

  it('clears roundClosedWithoutReport after shopping and allows a normal Round 2 win', async () => {
    const { room, setup, sockets, send, fire, report } = await boot(2);
    await fire();
    await vi.advanceTimersByTimeAsync(20_000);
    setup.mockStorage.alarmAt = undefined;
    await room.alarm();
    await vi.advanceTimersByTimeAsync(20_000);
    await room.alarm();
    expect(room.getRoster()).toMatchObject({ roundEnded: true, roundClosedWithoutReport: true });

    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    const shopEpoch = room.getRoster()!.shopSession!.shopEpoch;
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch, actionId: 'buy-0', weaponId: 'GRENADE', delta: 1 });
    await send(0, { type: 'SHOP_READY', shopEpoch, actionId: 'ready-0' });
    await send(1, { type: 'SHOP_READY', shopEpoch, actionId: 'ready-1' });
    expect(room.getRoster()!.roundNumber).toBe(2);
    expect(room.getRoster()!.roundEnded).toBe(false);
    expect(room.getRoster()!.roundClosedWithoutReport).toBeUndefined();

    const shot2 = await fire();
    const roundTwoReport = report(shot2.shotId, 50);
    const deadPlayers = reportPlayers(room, [false, true]);
    const authoritySlot = room.getRoster()!.earningsAuthoritySlot!;
    await send(0, { type: 'SHOT_SETTLED', shotId: shot2.shotId, slot: 0, deadSlots: [false, true] });
    await send(authoritySlot, {
      ...roundTwoReport,
      players: deadPlayers,
      deadSlots: [false, true],
      roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: 'player-1' },
    });
    const roundEnds = sockets[0].getAllMessages<{
      type: string; roundNumber: number; isDraw: boolean; roundWinnerId: string | null;
    }>().filter((m) => m.type === 'ROUND_END');
    expect(roundEnds).toHaveLength(2);
    expect(roundEnds[1]).toMatchObject({ roundNumber: 2, isDraw: false, roundWinnerId: 'player-1' });
    expect(room.getRoster()!.roundClosedWithoutReport).toBeUndefined();
  });

  it('coordinates fetch WebSocket upgrades with an ignored IDENTIFY and REQUEST_GAME_START without duplicate writes or catch-ups', async () => {
    class MockUpgradeWebSocket extends MockWebSocket {
      private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
      public accept = vi.fn();
      public addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }
      public dispatch(type: string, event: { data?: unknown } = {}): void {
        for (const listener of this.listeners.get(type) ?? []) listener(event);
      }
    }

    const connectViaFetch = async (room: GameRoom, slot: number): Promise<MockUpgradeWebSocket> => {
      const OriginalResponse = globalThis.Response;
      let capturedServer!: MockUpgradeWebSocket;
      class MockWebSocketPair {
        public 0: MockUpgradeWebSocket;
        public 1: MockUpgradeWebSocket;
        constructor() {
          this[0] = new MockUpgradeWebSocket();
          this[1] = new MockUpgradeWebSocket();
          capturedServer = this[1];
        }
      }
      const WrappedResponse = function (body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        if (init?.status === 101) {
          return { status: 101, webSocket: init.webSocket } as unknown as Response;
        }
        return new OriginalResponse(body, init);
      } as unknown as typeof Response;

      vi.stubGlobal('WebSocketPair', MockWebSocketPair);
      vi.stubGlobal('Response', WrappedResponse);
      try {
        const state = room.getRoster()!;
        const token = state.tokens[slot];
        const response = await room.fetch(new Request(
          `http://localhost/ws?room=${state.roomId}&slot=${slot}&token=${token}&protocolVersion=${ONLINE_PROTOCOL_VERSION}`,
          { headers: { Upgrade: 'websocket' } },
        ));
        expect(response.status).toBe(101);
        return capturedServer;
      } finally {
        vi.unstubAllGlobals();
      }
    };

    const { room, setup, sockets, send, fire } = await boot(2);
    await send(0, { type: 'IDENTIFY', name: 'Ace' });
    const storage = (setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } }).storage;
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: MockWebSocket) => Promise<void>;

    // 1. IDENTIFY never renames; a reconnect without ?name= keeps the reserved name and skips saveState().
    expect(room.getRoster()!.joinedHumans[0].name).toBe('Human 0');
    await disconnect.call(room, 0, sockets[0]);
    storage.transaction.mockClear();
    const aceWs = await connectViaFetch(room, 0);
    await vi.advanceTimersByTimeAsync(0);
    await (Reflect.get(room, 'shotOperation') as Promise<void>);
    expect(room.getRoster()!.joinedHumans[0].name).toBe('Human 0');
    expect(storage.transaction).not.toHaveBeenCalled();

    // 2. REQUEST_GAME_START arriving before setTimeout(0) claims once, elects authority, and suppresses setTimeout duplicate.
    const shot = await fire();
    await disconnect.call(room, 1, sockets[1]);
    await disconnect.call(room, 0, aceWs);
    expect(room.getRoster()!.earningsAuthoritySlot).toBeNull();

    const earlyWs = await connectViaFetch(room, 0);
    earlyWs.dispatch('message', {
      data: JSON.stringify({
        type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0,
      }),
    });
    await (Reflect.get(room, 'shotOperation') as Promise<void>);
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(0);
    expect(earlyWs.getAllMessages<{ type: string }>().filter((m) => m.type === 'COMBAT_CATCH_UP_BEGIN')).toHaveLength(1);
    expect(catchUpSnapshot(earlyWs)).toMatchObject({ activeShotId: shot.shotId, authoritySlot: 0 });

    await vi.advanceTimersByTimeAsync(0);
    await (Reflect.get(room, 'shotOperation') as Promise<void>);
    expect(earlyWs.getAllMessages<{ type: string }>().filter((m) => m.type === 'COMBAT_CATCH_UP_BEGIN')).toHaveLength(1);

    // 3. When the lobby observes GAME_START before mounting combat, the combat
    // handler's first explicit request still receives the full catch-up.
    const lateWs = await connectViaFetch(room, 1);
    await vi.advanceTimersByTimeAsync(0);
    await (Reflect.get(room, 'shotOperation') as Promise<void>);
    expect(lateWs.getAllMessages<{ type: string }>().some((m) => m.type === 'GAME_START')).toBe(true);
    expect(catchUpSnapshot(lateWs)).toBeNull();

    lateWs.dispatch('message', {
      data: JSON.stringify({
        type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0,
      }),
    });
    await (Reflect.get(room, 'shotOperation') as Promise<void>);
    expect(lateWs.getAllMessages<{ type: string }>().filter((m) => m.type === 'COMBAT_CATCH_UP_BEGIN')).toHaveLength(1);
    expect(catchUpSnapshot(lateWs)).toMatchObject({ activeShotId: shot.shotId });

    lateWs.dispatch('message', {
      data: JSON.stringify({
        type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0,
      }),
    });
    await (Reflect.get(room, 'shotOperation') as Promise<void>);
    expect(lateWs.getAllMessages<{ type: string }>().filter((m) => m.type === 'COMBAT_CATCH_UP_BEGIN')).toHaveLength(2);
  });

  it.each([
    [{}, null, null], [{ shotId: 7 }, 7, null], [{ authorityEpoch: 3 }, null, 3],
    [{ shotId: '7', authorityEpoch: -1 }, null, null], [{ shotId: 7, authorityEpoch: 3 }, 7, 3],
  ])('rejects unreadable reports with independently nullable identifiers (%j)', async (header, shotId, authorityEpoch) => {
    const { room, sockets, send, fire } = await boot(); await fire();
    const before = structuredClone(room.getRoster()); const observerCount = sockets[1].sent.length;
    await send(0, { type: 'SHOT_EARNINGS', ...header });
    expect(sockets[0].getLastMessage()).toEqual({ type: 'EARNINGS_REJECTED', shotId, authorityEpoch, reason: 'MALFORMED' });
    expect(sockets[1].sent).toHaveLength(observerCount);
    expect(room.getRoster()).toEqual(before);
  });

  it('redelivers every acquired result before checking divergent retries, including shop and restart', async () => {
    const { room, sockets, send, fire, report, restart } = await boot();
    const first = await fire();
    await send(0, report(first.shotId, 10));
    const result = sockets[0].getAllMessages<{ type: string }>().find((m) => m.type === 'SHOT_EARNINGS_APPLIED');
    await send(0, { type: 'SHOT_SETTLED', shotId: first.shotId, slot: 0, deadSlots: [false, false] });
    const second = await fire(); await send(0, report(second.shotId, 20));
    await send(1, { type: 'SHOT_SETTLED', shotId: second.shotId, slot: 1, deadSlots: [false, false] });
    room.getRoster()!.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    const before = structuredClone(room.getRoster());
    const observerCount = sockets[0].sent.length;
    await send(1, { type: 'SHOT_EARNINGS', shotId: first.shotId, authorityEpoch: 'invalid', players: 'invalid' });
    expect(sockets[1].getLastMessage()).toEqual({ type: 'EARNINGS_REJECTED', shotId: first.shotId, authorityEpoch: null, reason: 'STALE_AUTHORITY' });
    expect(sockets[0].sent).toHaveLength(observerCount);
    await send(0, { type: 'SHOT_EARNINGS', shotId: first.shotId, authorityEpoch: 0, players: 'invalid' });
    expect(sockets[0].getLastMessage()).toEqual(result);
    expect(room.getRoster()).toEqual(before);
    const restored = await restart();
    const handle = Reflect.get(restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
    const restoredBefore = structuredClone(restored.getRoster());
    const countBefore = sockets[0].sent.length;
    await handle.call(restored, 1, JSON.stringify({ type: 'SHOT_EARNINGS', shotId: first.shotId }));
    expect(sockets[1].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'STALE_AUTHORITY' });
    expect(sockets[0].sent).toHaveLength(countBefore);
    await handle.call(restored, 0, JSON.stringify({ type: 'SHOT_EARNINGS', shotId: first.shotId }));
    expect(sockets[1].getLastMessage()).toEqual(result);
    expect(restored.getRoster()).toEqual(restoredBefore);
    expect(restored.getRoster()!.roundEarningsByPlayer['player-1']).toBe(10);
    expect(restored.getRoster()!.roundEarningsByPlayer['player-2']).toBe(20);
    for (const slot of [0, 1]) await handle.call(restored, slot, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: `ready-${slot}` }));
    expect(restored.getRoster()!.earningsResults).toEqual({});
    expect(restored.getRoster()!.roundEarningsByPlayer['player-1']).toBe(0);
    await handle.call(restored, 0, JSON.stringify({ ...report(first.shotId), authorityEpoch: restored.getRoster()!.authorityEpoch, players: reportPlayers(restored) }));
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'EARNINGS_REJECTED', reason: 'WRONG_SHOT' });
  });

  it.each(['health', 'shield'] as const)('rejects increasing %s without any combat/economic mutation or broadcast', async (field) => {
    const { room, setup, sockets, send, fire, report } = await boot();
    const state = room.getRoster()!;
    state.players[1].tank.health = 50;
    state.players[1].tank.maxShield = 50;
    state.players[1].tank.shield = 20;
    state.zeusState.shotsWithoutEarnings = 9;
    const shot = await fire();
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
    const correct = report(shot.shotId, 10);
    const bad = structuredClone(correct);
    bad.players[1].tank[field] = state.players[1].tank[field] + 0.002;
    const before = structuredClone(state);
    const storageBefore = structuredClone(setup.mockStorage.storageData);
    const observerCount = sockets[1].sent.length;
    await send(0, bad);
    expect(sockets[0].getLastMessage()).toEqual({ type: 'EARNINGS_REJECTED', shotId: shot.shotId, authorityEpoch: 1, reason: 'CAP_MISMATCH' });
    expect(sockets[1].sent).toHaveLength(observerCount);
    expect(room.getRoster()).toEqual(before);
    expect(setup.mockStorage.storageData).toEqual(storageBefore);
    await send(0, correct);
    expect(state.players[0].money).toBe(before.players[0].money + 10);
    expect(state.currentPlayerIndex).toBe(1);
  });

  it('restricts acquired retries to the current authority after transfer and persistent recovery', async () => {
    const { room, sockets, send, fire, report, restart } = await boot(3);
    const shot = await fire();
    await send(0, report(shot.shotId, 10));
    const result = sockets[0].getAllMessages<{ type: string }>().find((m) => m.type === 'SHOT_EARNINGS_APPLIED');
    expect(result).toBeDefined();
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false, false] });
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
    await disconnect.call(room, 0, sockets[0] as unknown as WebSocket);
    const connections = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
    connections.set(0, sockets[0] as unknown as WebSocket);
    await (Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>).call(room, 0, 'Human 0');
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(1);
    const restored = await restart();
    const before = structuredClone(restored.getRoster());
    const storageSend = (slot: number, message: object) => (Reflect.get(restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>).call(restored, slot, JSON.stringify(message));
    for (const slot of [0, 2]) {
      const counts = sockets.map((socket) => socket.sent.length);
      await storageSend(slot, { type: 'SHOT_EARNINGS', shotId: shot.shotId, authorityEpoch: 1, awards: 'invalid' });
      expect(sockets[slot].getLastMessage()).toEqual({ type: 'EARNINGS_REJECTED', shotId: shot.shotId, authorityEpoch: 1, reason: 'STALE_AUTHORITY' });
      sockets.forEach((socket, index) => expect(socket.sent.length).toBe(counts[index] + Number(index === slot)));
    }
    await storageSend(1, { type: 'SHOT_EARNINGS', shotId: shot.shotId, authorityEpoch: 1, awards: 'invalid' });
    sockets.forEach((socket) => expect(socket.getLastMessage()).toEqual(result));
    expect(restored.getRoster()).toEqual(before);
  });

  it.each([1, 2, 3])('resumes only missing settlement stages after durable checkpoint %i', async (checkpoint) => {
    const { room, send, fire, report, restart } = await boot();
    room.getRoster()!.zeusState.shotsWithoutEarnings = 9;
    room.getRoster()!.players[0].tank.health = 20;
    const shot = await fire();
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
    const save = Reflect.get(room, 'saveState') as () => Promise<void>;
    let calls = 0;
    Reflect.set(room, 'saveState', async () => { await save.call(room); if (++calls === checkpoint) throw new Error('simulated eviction'); });
    await expect(send(0, report(shot.shotId))).rejects.toThrow('simulated eviction');
    const restored = await restart();
    const state = restored.getRoster()!;
    expect(state.zeusState.activeZeusId).toBe('player-1');
    expect(state.zeusState.nextAppointmentId).toBe(2);
    expect(state.combatJournal.filter((e) => e.type === 'ZEUS_APPOINTED')).toHaveLength(1);
    expect(state.combatJournal.filter((e) => e.type === 'ZEUS_STRIKE')).toHaveLength(1);
    expect(state.earningsResults[String(shot.shotId)].awards).toEqual([]);
    await vi.advanceTimersByTimeAsync(800);
    expect(restored.getRoster()!.players[0].money).toBe(325);
    expect(restored.getRoster()!.roundEarningsByPlayer['player-1']).toBe(75);
    expect(restored.getRoster()!.combatJournal.filter((e) => e.type === 'ZEUS_STRIKE_APPLIED')).toHaveLength(1);
  });

  it('restores an allocated strike with the same target, seed state and id, without another draw', async () => {
    const { room, fire, send, report, restart } = await boot();
    room.getRoster()!.zeusState.shotsWithoutEarnings = 9;
    const shot = await fire();
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
    await send(0, report(shot.shotId)); await vi.advanceTimersByTimeAsync(0);
    const strike = structuredClone(room.getRoster()!.activeZeusStrike);
    const restored = await restart();
    expect(restored.getRoster()!.activeZeusStrike).toEqual(strike);
    const inventory = structuredClone(restored.getRoster()!.players[restored.getRoster()!.currentPlayerIndex].inventory);
    await (Reflect.get(restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>).call(restored,
      restored.getRoster()!.currentPlayerIndex, JSON.stringify({ type: 'FIRE', actionId: 'during-zeus', command: { angle: 45, power: 60, weaponId: 'GRENADE' } }));
    expect(restored.getRoster()!.players[restored.getRoster()!.currentPlayerIndex].inventory).toEqual(inventory);
    await vi.advanceTimersByTimeAsync(800);
    expect(restored.getRoster()!.players.filter((p) => p.tank.isDead)).toHaveLength(1);
  });

  it('rolls back all state, cache and journal writes on a transaction failure before broadcasting', async () => {
    const { room, setup, sockets, send, fire, report } = await boot();
    const shot = await fire();
    const storage = setup.ctx as { storage: { put: ReturnType<typeof vi.fn> } };
    const before = structuredClone(setup.mockStorage.storageData);
    const sent = sockets[0].sent.length;
    const original = storage.storage.put.getMockImplementation()! as (key: string | Record<string, unknown>, value?: unknown) => Promise<void>;
    storage.storage.put.mockImplementation(async (key: string | Record<string, unknown>, value?: unknown) => {
      if (key === 'state' || (typeof key === "object" && "state" in key)) throw new Error('disk failure');
      await original(key, value);
    });
    await expect(send(0, report(shot.shotId, 10))).rejects.toThrow('disk failure');
    expect(setup.mockStorage.storageData).toEqual(before);
    expect(sockets[0].sent).toHaveLength(sent);
    expect(room.getRoster()!.players[0].money).toBe(250);
    expect(room.getRoster()!.earningsResults).toEqual({});
    storage.storage.put.mockImplementation(original);
    await send(0, report(shot.shotId, 10));
    expect(room.getRoster()!.players[0].money).toBe(260);
    expect(setup.mockStorage.storageData.get('state')).not.toHaveProperty('combatJournal');
    expect([...setup.mockStorage.storageData.keys()].some((k) => k.includes(':earnings:'))).toBe(true);
  });

  it('accepts the eliminated human authority as a spectator and appoints a real AI slot', async () => {
    const { room, fire, send, report } = await boot(3, true);
    const shot = await fire();
    const deathReport = report(shot.shotId);
    deathReport.players[0].tank.isDead = true;
    deathReport.players[0].tank.health = 0;
    deathReport.players[0].tank.shield = 0;
    deathReport.deadSlots[0] = true;
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: deathReport.deadSlots });
    await send(0, deathReport);
    expect(room.getRoster()!.earningsAuthoritySlot).toBe(0);
    expect(room.getRoster()!.players[0].tank.isDead).toBe(true);
    room.getRoster()!.zeusState.shotsWithoutEarnings = 9;
    await vi.advanceTimersByTimeAsync(1200);
    const aiShot = room.getRoster()!.activeShot!;
    expect(aiShot.slot).toBe(1);
    await send(0, report(aiShot.shotId));
    await vi.advanceTimersByTimeAsync(0);
    const zeus = room.getRoster()!.players.find((p) => p.id === room.getRoster()!.zeusState.activeZeusId);
    expect(zeus?.isHuman).toBe(false);
    expect(room.getRoster()!.slotConfigs[room.getRoster()!.currentPlayerIndex].type).toBe('ai');
    expect(room.getRoster()!.activeZeusStrike).not.toBeNull();
  });

  it.each([3, 4, 6, 7])('requires a new match for an old schema (%i) even when its map and physical roster are complete', async (legacySchemaVersion) => {
    const { setup, restart, sockets } = await boot();
    const persisted = structuredClone(setup.mockStorage.storageData.get('state')) as Record<string, unknown>;
    persisted.combatSchemaVersion = legacySchemaVersion;
    setup.mockStorage.storageData.set('state', persisted);
    const restored = await restart();
    const before = structuredClone(restored.getRoster());
    await (Reflect.get(restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>).call(restored, 0,
      JSON.stringify({ type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 999, lastAppliedShopEpoch: 0 }));
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED' });
    expect(restored.getRoster()).toEqual(before);
    expect(restored.getRoster()!.activeShot).toBeNull();
    expect(restored.getRoster()!.activeZeusStrike).toBeNull();
  });

  it.each([
    { scenario: 'before deadline', advanceMs: 10_000, applyEarnings: false, disconnectPeer: false },
    { scenario: 'relay at deadline', advanceMs: 20_000, applyEarnings: false, disconnectPeer: false },
    { scenario: 'close round at deadline without peer', advanceMs: 20_000, applyEarnings: false, disconnectPeer: true },
    { scenario: 'complete shot when earnings already applied', advanceMs: 20_000, applyEarnings: true, disconnectPeer: false },
  ] as const)('ignores shot recovery alarm on persisted schema v4 without mutating state or broadcasting ($scenario)', async ({
    advanceMs,
    applyEarnings,
    disconnectPeer,
  }) => {
    const { setup, sockets, send, fire, report, restart } = await boot(2);
    const shot = await fire();
    if (applyEarnings) {
      await send(0, report(shot.shotId, 25));
      vi.setSystemTime(Date.now() + advanceMs);
    } else {
      await vi.advanceTimersByTimeAsync(advanceMs);
    }

    const persisted = structuredClone(setup.mockStorage.storageData.get('state')) as Record<string, unknown>;
    expect(persisted.activeShot).not.toBeNull();
    persisted.combatSchemaVersion = 4;
    setup.mockStorage.storageData.set('state', persisted);

    const restored = await restart(!disconnectPeer);
    const beforeState = structuredClone(restored.getRoster());
    const beforeStorage = structuredClone(setup.mockStorage.storageData);
    const beforeAlarm = setup.mockStorage.alarmAt;
    const storage = (setup.ctx as {
      storage: { transaction: ReturnType<typeof vi.fn>; setAlarm: ReturnType<typeof vi.fn> };
    }).storage;
    storage.transaction.mockClear();
    storage.setAlarm.mockClear();
    sockets[0].sent.length = 0;
    sockets[1].sent.length = 0;

    await restored.alarm();

    expect(storage.transaction).not.toHaveBeenCalled();
    expect(storage.setAlarm).toHaveBeenCalledWith(beforeAlarm);
    expect(restored.getRoster()).toEqual(beforeState);
    expect(setup.mockStorage.storageData).toEqual(beforeStorage);
    expect(setup.mockStorage.alarmAt).toBe(beforeAlarm);
    expect(sockets[0].sent).toEqual([]);
    expect(sockets[1].sent).toEqual([]);
  });

  it('still relays and closes a persisted schema v6 room via alarm', async () => {
    const { setup, sockets, fire, restart } = await boot(2);
    const shot = await fire();
    await vi.advanceTimersByTimeAsync(20_000);

    const restored = await restart();
    setup.mockStorage.alarmAt = undefined;
    await restored.alarm();
    expect(restored.getRoster()).toMatchObject({
      earningsAuthoritySlot: 1,
      roundEnded: false,
    });
    expect(sockets[1].getAllMessages<{ type: string }>().some((m) => m.type === 'AUTHORITY_CHANGED')).toBe(true);

    await vi.advanceTimersByTimeAsync(20_000);
    setup.mockStorage.alarmAt = undefined;
    await restored.alarm();
    expect(restored.getRoster()).toMatchObject({
      activeShot: null,
      roundEnded: true,
      roundClosedWithoutReport: true,
    });
    expect(sockets[0].getLastMessage()).toMatchObject({
      type: 'ROUND_END',
      isDraw: true,
      abandonedShotId: shot.shotId,
    });
  });

  it('restores a strike result committed before broadcast without another victim, credit or turn', async () => {
    const { room, fire, send, report, restart } = await boot();
    room.getRoster()!.zeusState.shotsWithoutEarnings = 9;
    const shot = await fire();
    await send(0, { type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false] });
    await send(0, report(shot.shotId)); await vi.advanceTimersByTimeAsync(0);
    const strikeId = room.getRoster()!.activeZeusStrike!.strikeId;
    const save = Reflect.get(room, 'saveState') as () => Promise<void>;
    Reflect.set(room, 'saveState', async () => { await save.call(room); throw new Error('evicted before broadcast'); });
    await expect((Reflect.get(room, 'completeZeusStrike') as (id: number) => Promise<void>).call(room, strikeId)).rejects.toThrow('evicted before broadcast');
    const restored = await restart();
    const before = structuredClone(restored.getRoster());
    await (Reflect.get(restored, 'completeZeusStrike') as (id: number) => Promise<void>).call(restored, strikeId);
    expect(restored.getRoster()).toEqual(before);
    expect(restored.getRoster()!.roundEnded).toBe(true);
    expect(restored.getRoster()!.players.filter((p) => p.tank.isDead)).toHaveLength(1);
    expect(Object.values(restored.getRoster()!.roundEarningsByPlayer).reduce((a, b) => a + b, 0)).toBe(75);
    expect(restored.getRoster()!.combatJournal.filter((e) => e.type === 'ZEUS_STRIKE_APPLIED')).toHaveLength(1);
  });
});

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invitationToken(url: string): string {
  const token = new URL(url).searchParams.get('token');
  if (token === null || token.length === 0) {
    throw new Error(`invitation URL missing token: ${url}`);
  }
  return token;
}

interface CreatedRoomSlots {
  slots: Array<{ slot: number; type: string; url: string | null }>;
}

function humanInvitationTokens(json: CreatedRoomSlots): string[] {
  return json.slots
    .filter((slot) => slot.type === 'human')
    .map((slot) => {
      expect(slot.url).toEqual(expect.any(String));
      if (slot.url === null) {
        throw new Error(`human slot ${slot.slot} missing invitation URL`);
      }
      const token = invitationToken(slot.url);
      expect(token).toMatch(UUID_V4);
      expect(slot.url).toContain(`token=${encodeURIComponent(token)}`);
      return token;
    });
}


describe('Authoritative free-weapon rounds', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  type Seat = { type: 'human' | 'ai'; aiProfile?: string; color?: TankColor };
  const humans: Seat[] = [{ type: 'human' }, { type: 'human' }];
  const ready = (roundNumber = 1) => ({ type: 'ROUND_READY', roundNumber });
  const request = (roundNumber = 1) => ({
    type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION,
    roundNumber, lastSeenShotId: 0, lastAppliedShopEpoch: 0,
  });
  const roomSocket = (room: GameRoom) => Reflect.get(room, 'sockets') as Map<number, MockWebSocket>;
  const send = (room: GameRoom, slot: number, value: object, socket?: MockWebSocket) =>
    (Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string, ws?: MockWebSocket) => Promise<void>)
      .call(room, slot, JSON.stringify(value), socket);

  async function boot(slotConfigs: Seat[] = humans, claim = true) {
    const setup = createMockCtx();
    const room = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(room, 'ctx', { value: setup.ctx });
    const response = await room.fetchCreate(new Request('http://localhost/create', {
      method: 'POST',
      body: JSON.stringify({ roomId: 'free-rounds', numPlayers: slotConfigs.length, slotConfigs, freeWeapons: true }),
    }));
    expect(response.status).toBe(200);
    const sockets = slotConfigs.map(() => new MockWebSocket());
    for (const [slot, config] of slotConfigs.entries()) {
      if (config.type !== 'human') continue;
      roomSocket(room).set(slot, sockets[slot]);
      if (claim) {
        await (Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>)
          .call(room, slot, "Seat " + slot);
      }
    }

    const restart = async () => {
      const restored = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restored, 'ctx', { value: setup.ctx });
      await setup.blockConcurrencyWhile.mock.results.at(-1)!.value;
      return restored;
    };

    return { ...setup, room, sockets, restart, created: await response.json<CreateRoomResponse>() };
  }

  async function finishRound(room: GameRoom, winningSlot = 0) {
    const state = room.getRoster()!;
    for (const [slot, player] of state.players.entries()) {
      if (slot !== winningSlot) Object.assign(player.tank, { health: 0, shield: 0, isDead: true });
    }
    const finish = Reflect.get(room, 'closeShotRound') as (winner: string, draw: boolean) => Promise<void>;
    await finish.call(room, state.players[winningSlot].id, false);
  }

  const profiles = ['v1-random', 'v2-heuristic', 'v3-sniper', 'v4-smart', undefined, 'unknown'];
  const rosterCases = ([2, 3, 4] as const).flatMap((count) =>
    profiles.map((aiProfile) => ({ count, aiProfile })),
  );

  const [blue, red, cyan, green, pink, yellow, orange, purple] = TANK_COLOR_POOL;
  it.each([
    { kind: 'default', colors: [], expected: [blue, red, cyan, green] },
    { kind: 'partial', colors: [undefined, undefined, blue], expected: [red, cyan, blue, green] },
    { kind: 'complete', colors: [pink, yellow, orange, purple], expected: [pink, yellow, orange, purple] },
    { kind: 'legacy', colors: [], expected: [blue, red, cyan, green] },
    { kind: 'corrupt', colors: [cyan, red, blue, green], expected: [cyan, red, blue, green] },
  ])('preserves $kind lobby colors by seat on restart and in FREE_ROUND_START', async ({ kind, colors, expected }) => {
    const configs: Seat[] = [
      { type: 'human', color: colors[0] },
      { type: 'ai', aiProfile: 'v1-random', color: colors[1] },
      { type: 'human', color: colors[2] },
      { type: 'ai', aiProfile: 'v1-random', color: colors[3] },
    ];
    const { created, mockStorage, restart } = await boot(configs, false);
    expect(created.slots.map((slot) => slot.color)).toEqual(expected);
    const saved = structuredClone(mockStorage.storageData.get('state')) as { slotConfigs: Seat[] };
    expect(saved.slotConfigs.map((slot) => slot.color)).toEqual(expected);
    if (kind === 'legacy') {
      for (const slot of saved.slotConfigs) delete slot.color;
      mockStorage.storageData.set('state', saved);
    }
    if (kind === 'corrupt') {
      // The historical default for seat 2 is already reserved by seat 0.
      Object.assign(saved.slotConfigs[2], { color: '#000000' });
      mockStorage.storageData.set('state', saved);
    }

    const restored = await restart();
    const response = await restored.fetch(new Request('http://localhost/api/rooms/free-rounds/join', {
      method: 'POST',
      body: JSON.stringify({ slot: 2, token: restored.getRoster()!.tokens[2] }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ color: expected[2] });
    expect(restored.getRoster()?.joinedHumans).toEqual({});

    const guest = new MockWebSocket();
    const host = new MockWebSocket();
    const claim = Reflect.get(restored, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
    roomSocket(restored).set(2, guest);
    await claim.call(restored, 2, 'Guest');
    const update = guest.getAllMessages<ServerRosterUpdate>().find((message) => message.type === 'ROSTER_UPDATE')!;
    expect(update.slotColors).toEqual(expected);
    expect(update.roster.map(({ slot, color }) => [slot, color])).toEqual([[2, expected[2]], [1, expected[1]], [3, expected[3]]]);
    roomSocket(restored).set(0, host);
    await claim.call(restored, 0, 'Host');

    await finishRound(restored);
    await send(restored, 0, ready(), host);
    await send(restored, 2, ready(), guest);
    for (const socket of [host, guest]) {
      const start = socket.getAllMessages<GameStartMessage>().find((message) => message.type === 'GAME_START');
      const next = socket.getAllMessages<FreeRoundStartMessage>().find((message) => message.type === 'FREE_ROUND_START');
      expect(start?.players.map((player) => player.tank.color)).toEqual(expected);
      expect(next?.players.map((player) => player.tank.color)).toEqual(expected);
    }
  });

  it.each(rosterCases)('uses the shared supply for $count seats and AI profile $aiProfile in both rounds', async ({ count, aiProfile }) => {
    const bots: Seat[] = Array.from({ length: count - 1 }, () => ({ type: 'ai', aiProfile }));
    const { room, sockets } = await boot([{ type: 'human' }, ...bots]);
    const state = room.getRoster()!;
    const first = sockets[0].getAllMessages<GameStartMessage>().find((message) => message.type === 'GAME_START')!;
    const withInitialStock = state.players.map((player) => ({ ...player, inventory: { ...DEFAULT_INVENTORY } }));
    const firstSupply = replenishRosterFreeWeapons(withInitialStock, count);
    expect(first).toMatchObject({ freeAdvisor: true, freeWeapons: true });
    expect(first.players).toEqual(firstSupply);
    expect(state.advisorAccounts).toEqual({});
    expect(state.players.every((player) => player.money === 250)).toBe(true);
    if (count === 2 && aiProfile === 'v1-random') {
      expect(first.players[1].inventory).toEqual({ GRENADE: 2, CLUSTER: 1 });
    }
    Object.assign(state.players[1].inventory, { GRENADE: 0, BULLET: 25, NUKE: 3, THERMONUCLEAR: 2 });
    state.players[1].money = 322;
    state.roundEarningsByPlayer[state.players[1].id] = 72;
    await finishRound(room);
    const expected = replenishRosterFreeWeapons(state.players, count);
    await send(room, 0, ready(), sockets[0]);

    expect(state.roundNumber).toBe(2);
    for (const roster of [state.players, state.initialRoundPlayers]) {
      expect(roster.map(({ inventory, money }) => ({ inventory, money })))
        .toEqual(expected.map(({ inventory, money }) => ({ inventory, money })));
      expect(roster[1].tank.isDead).toBe(false);
      expect(roster[1].inventory).toMatchObject({ BULLET: 25, NUKE: 2, THERMONUCLEAR: 1 });
    }
    expect(state.roundEarningsByPlayer[state.players[1].id]).toBe(0);
    expect(state.freeRoundEnd).toBeUndefined();
    expect(state.shopEpoch).toBe(0);
    expect(state.lastCompletedShop).toBeNull();
  });

  it.each([false, true])('rejects shop traffic without storage writes (started: %s)', async (started) => {
    const { room, sockets, storage } = await boot(humans, started);
    storage.transaction.mockClear();
    for (const command of [
      { type: 'SHOP_ENTER', roundNumber: 1 },
      { type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'buy', weaponId: 'GRENADE', delta: 1 },
      { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready' },
    ]) {
      await send(room, 0, command, sockets[0]);
      expect(sockets[0].getLastMessage()).toEqual({
        type: 'SHOP_REJECTED', shopEpoch: null, reason: 'SHOP_NOT_AVAILABLE',
      });
    }
    expect(storage.transaction).not.toHaveBeenCalled();
    expect(room.getRoster()!.shopSession).toBeNull();
  });

  it('serializes competing ready messages and binds them to the current connection and round', async () => {
    const { room, sockets, restart, mockStorage } = await boot();
    await finishRound(room);
    expect(sockets[1].getLastMessage<RoundReadyStateMessage>()).toEqual({
      type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [], humanSlots: [0, 1], preparationFailed: false,
    });

    let unlock!: () => void;
    const block = new Promise<void>((resolve) => { unlock = resolve; });
    const run = Reflect.get(room, 'runShotOperation') as (operation: () => Promise<void>) => Promise<void>;
    const blocked = run.call(room, () => block);
    const lost = send(room, 0, ready(), sockets[0]);
    const replacement = new MockWebSocket();
    roomSocket(room).set(0, replacement);
    unlock();
    await Promise.all([blocked, lost]);
    await send(room, 0, request(), replacement);
    expect(catchUpSnapshot(replacement)?.freeRoundEnd?.ready.readySlots).toEqual([]);

    await send(room, 0, ready(), replacement);
    expect(mockStorage.storageData.get('state')).toMatchObject({ freeRoundEnd: { ready: { readySlots: [0] } } });
    const restored = await restart();
    const connected = new MockWebSocket();
    roomSocket(restored).set(1, connected);
    await send(restored, 1, request(), connected);
    expect(catchUpSnapshot(connected)?.freeRoundEnd).toMatchObject({
      roundWinnerId: 'player-1', isDraw: false,
      ready: { readySlots: [0], humanSlots: [0, 1] },
    });
    expect(restored.getRoster()!.players[1].tank.isDead).toBe(true);

    const returning = new MockWebSocket();
    roomSocket(restored).set(0, returning);
    await Promise.all([
      send(restored, 1, ready(), connected),
      send(restored, 0, ready(), returning),
      send(restored, 1, ready(), connected),
    ]);
    const transitions = connected.getAllMessages<FreeRoundStartMessage>().filter((message) => message.type === 'FREE_ROUND_START');
    expect(transitions).toHaveLength(1);
    expect(returning.getAllMessages()).toContainEqual(transitions[0]);
    expect(mockStorage.storageData.get('state')).toMatchObject({
      roundNumber: 2, map: transitions[0].map, players: transitions[0].players, economicRevision: 1,
      currentPlayerIndex: 0, roundEnded: false, roundEarningsByPlayer: { 'player-1': 0, 'player-2': 0 },
    });
    const secondRoundFire = {
      type: 'FIRE', actionId: 'round-2-grenade',
      command: { weaponId: 'GRENADE', angle: 45, power: 60 },
    };
    await send(restored, 0, secondRoundFire, returning);
    await send(restored, 0, secondRoundFire, returning);
    const joining = new MockWebSocket();
    roomSocket(restored).set(0, joining);
    await send(restored, 0, request(2), joining);
    const snapshot = catchUpSnapshot(joining);
    expect(snapshot).toMatchObject({
      roundNumber: 2, freeWeapons: true,
      events: [{ type: 'SHOT', actionId: secondRoundFire.actionId }],
      activeShot: { roundNumber: 2, slot: 0 },
    });
    expect(snapshot!.initialPlayers[0].inventory.GRENADE).toBe(12);
    expect(snapshot!.players[0].inventory.GRENADE).toBe(11);
    expect(snapshot!.freeRoundEnd).toBeUndefined();

    await finishRound(restored);
    await send(restored, 0, ready(1), returning);
    expect(restored.getRoster()!.freeRoundEnd?.ready.readySlots).toEqual([]);
  });

  it.each(['ready', 'request'] as const)('preserves ready seats and final stocks across exhausted preparation and restart (%s)', async (trigger) => {
    const { room, sockets, restart } = await boot();
    room.getRoster()!.players[1].inventory.GRENADE = 3;
    await finishRound(room);
    const roster = structuredClone(room.getRoster()!.players);
    const prepare = room as unknown as { prepareRoomRound: (players: Player[], round: number) => PreparedRound };
    vi.spyOn(prepare, 'prepareRoomRound').mockReturnValueOnce({ ok: false, reason: 'ROUND_PREPARATION_FAILED' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(room, 0, ready(), sockets[0]);
    await send(room, 1, ready(), sockets[1]);
    error.mockRestore();
    expect(sockets[1].getAllMessages()).toContainEqual({ type: 'ROUND_PREPARATION_FAILED', reason: 'EXHAUSTED', roundNumber: 2 });
    expect(sockets[1].getLastMessage()).toMatchObject({
      type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [0, 1], preparationFailed: true,
    });
    expect(room.getRoster()!.players).toEqual(roster);

    const restored = await restart();
    expect(restored.getRoster()).toMatchObject({
      roundNumber: 1, players: roster, preparationAttempt: 1,
      freeRoundEnd: { ready: { readySlots: [0, 1], preparationFailed: true } },
    });
    const connected = new MockWebSocket();
    roomSocket(restored).set(1, connected);
    await send(restored, 1, trigger === 'ready' ? ready() : request(), connected);
    expect(connected.getAllMessages()).toContainEqual(expect.objectContaining({ type: 'FREE_ROUND_START', nextRoundNumber: 2 }));
    expect(restored.getRoster()).toMatchObject({ roundNumber: 2 });
    expect(restored.getRoster()!.players[1].inventory.GRENADE).toBe(12);
  });

  it('lets only the affected player retry an uncommitted confirmation', async () => {
    const { room, sockets, storage, mockStorage } = await boot();
    await finishRound(room);
    await send(room, 0, ready(), sockets[0]);
    storage.transaction.mockRejectedValueOnce(new Error('confirmation write failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(room, 1, ready(), sockets[1]);
    error.mockRestore();

    const failure = { type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [0],
      humanSlots: [0, 1], preparationFailed: false, writeFailure: 'CONFIRMATION' };
    expect(sockets[1].getLastMessage()).toEqual(failure);
    expect(sockets[0].getAllMessages()).not.toContainEqual(failure);
    expect(room.getRoster()).toMatchObject({ roundNumber: 1, freeRoundEnd: { ready: { readySlots: [0] } } });
    expect(mockStorage.storageData.get('state')).toMatchObject({ roundNumber: 1, freeRoundEnd: { ready: { readySlots: [0] } } });

    await send(room, 1, ready(), sockets[1]);
    expect(sockets[0].getAllMessages()).toContainEqual(expect.objectContaining({ type: 'FREE_ROUND_START', nextRoundNumber: 2 }));
    expect(room.getRoster()!.roundNumber).toBe(2);
  });

  it.each([false, true])('lets confirmed players retry after a transition write fails (preparation exhausted: %s)', async (exhausted) => {
    const { room, sockets, storage, mockStorage } = await boot();
    await finishRound(room);
    await send(room, 0, ready(), sockets[0]);
    if (exhausted) {
      const prepare = room as unknown as { prepareRoomRound: (players: Player[], round: number) => PreparedRound };
      vi.spyOn(prepare, 'prepareRoomRound').mockReturnValueOnce({ ok: false, reason: 'ROUND_PREPARATION_FAILED' });
    }
    storage.transaction.mockImplementationOnce(storage.transaction.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('round write failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(room, 1, ready(), sockets[1]);
    expect(mockStorage.storageData.get('state')).toMatchObject({ roundNumber: 1, freeRoundEnd: { ready: { readySlots: [0, 1] } } });
    expect(room.getRoster()).toMatchObject({ roundNumber: 1, freeRoundEnd: { ready: { readySlots: [0, 1] } } });
    const failure = { type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [0, 1],
      humanSlots: [0, 1], preparationFailed: false, writeFailure: 'TRANSITION' };
    for (const socket of sockets) {
      expect(socket.getLastMessage()).toEqual(failure);
      expect(socket.getAllMessages()).not.toContainEqual(expect.objectContaining({ type: 'FREE_ROUND_START' }));
    }

    storage.transaction.mockRejectedValueOnce(new Error('retry write failed'));
    await send(room, 1, request(), sockets[1]);
    error.mockRestore();
    expect(catchUpSnapshot(sockets[1])?.freeRoundEnd?.ready).toEqual(failure);

    await send(room, 0, { type: 'IDENTIFY', name: 'Renamed' }, sockets[0]);
    expect((mockStorage.storageData.get('state') as { freeRoundEnd?: { ready: RoundReadyStateMessage } })
      ?.freeRoundEnd?.ready).toEqual({
      type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [0, 1], humanSlots: [0, 1], preparationFailed: false,
    });

    const reconnecting = new MockWebSocket();
    roomSocket(room).set(1, reconnecting);
    (Reflect.get(room, 'pendingClaimNames') as Map<MockWebSocket, string | undefined>).set(reconnecting, 'Seat 1');
    await send(room, 1, request(), reconnecting);
    const catchUpBegins = reconnecting.getAllMessages<{ type: string; roundNumber: number }>()
      .filter(message => message.type === 'COMBAT_CATCH_UP_BEGIN');
    expect(catchUpBegins).toHaveLength(1);
    expect(catchUpBegins[0].roundNumber).toBe(2);
    expect(room.getRoster()!.roundNumber).toBe(2);
    for (const socket of [sockets[0], reconnecting]) {
      expect(socket.getAllMessages<FreeRoundStartMessage>().filter(message => message.type === 'FREE_ROUND_START'))
        .toEqual([expect.objectContaining({ nextRoundNumber: 2 })]);
    }
  });

  it('clears persisted preparationFailed cleanly when reporting a transition write failure', async () => {
    const { room, sockets, storage, mockStorage } = await boot();
    await finishRound(room);
    const prepare = room as unknown as { prepareRoomRound: (players: Player[], round: number) => PreparedRound };
    vi.spyOn(prepare, 'prepareRoomRound').mockReturnValueOnce({ ok: false, reason: 'ROUND_PREPARATION_FAILED' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(room, 0, ready(), sockets[0]);
    await send(room, 1, ready(), sockets[1]);
    expect(mockStorage.storageData.get('state')).toMatchObject({
      freeRoundEnd: { ready: { readySlots: [0, 1], preparationFailed: true } },
    });

    storage.transaction.mockRejectedValueOnce(new Error('retry write failed'));
    await send(room, 1, ready(), sockets[1]);
    error.mockRestore();

    expect(sockets[1].getLastMessage()).toEqual({
      type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [0, 1],
      humanSlots: [0, 1], preparationFailed: false, writeFailure: 'TRANSITION',
    });
    expect((mockStorage.storageData.get('state') as { freeRoundEnd?: { ready: RoundReadyStateMessage } })
      ?.freeRoundEnd?.ready).toEqual({
      type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [0, 1], humanSlots: [0, 1], preparationFailed: true,
    });
  });

  it('sends a single catch-up and does not emit duplicate transitions when an unclaimed reconnect hits another transition write failure', async () => {
    const { room, sockets, storage } = await boot();
    await finishRound(room);
    await send(room, 0, ready(), sockets[0]);
    storage.transaction.mockImplementationOnce(storage.transaction.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('round write failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(room, 1, ready(), sockets[1]);

    const reconnecting = new MockWebSocket();
    roomSocket(room).set(1, reconnecting);
    (Reflect.get(room, 'pendingClaimNames') as Map<MockWebSocket, string | undefined>).set(reconnecting, 'Seat 1');
    storage.transaction.mockRejectedValueOnce(new Error('retry write failed'));
    await send(room, 1, request(), reconnecting);
    error.mockRestore();

    const catchUpBegins = reconnecting.getAllMessages<{ type: string; roundNumber: number }>()
      .filter(message => message.type === 'COMBAT_CATCH_UP_BEGIN');
    expect(catchUpBegins).toHaveLength(1);
    expect(catchUpBegins[0].roundNumber).toBe(1);
    expect(catchUpSnapshot(reconnecting)?.freeRoundEnd?.ready).toEqual({
      type: 'ROUND_READY_STATE', roundNumber: 1, readySlots: [0, 1],
      humanSlots: [0, 1], preparationFailed: false, writeFailure: 'TRANSITION',
    });
  });

  it('does not send catch-up to a socket replaced while REQUEST_GAME_START awaits', async () => {
    const { room, sockets, storage } = await boot();
    await finishRound(room);
    await send(room, 0, ready(), sockets[0]);
    storage.transaction.mockImplementationOnce(storage.transaction.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('round write failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(room, 1, ready(), sockets[1]);
    error.mockRestore();

    const first = new MockWebSocket();
    const replacement = new MockWebSocket();
    roomSocket(room).set(1, first);
    const baseTx = storage.transaction.getMockImplementation()!;
    storage.transaction.mockImplementationOnce(async (cb) => {
      await Promise.resolve();
      roomSocket(room).set(1, replacement);
      return baseTx(cb);
    });

    await send(room, 1, request(), first);
    expect(first.getAllMessages<{ type: string }>().filter(m => m.type === 'COMBAT_CATCH_UP_BEGIN')).toHaveLength(0);
    expect(room.getRoster()!.roundNumber).toBe(2);
  });

  it('clears freeRoundTransitionWriteFailureRound when deleteExpiredRoom purges an expired room', async () => {
    const { room, sockets, storage } = await boot();
    await finishRound(room);
    await send(room, 0, ready(), sockets[0]);
    storage.transaction.mockImplementationOnce(storage.transaction.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('round write failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await send(room, 1, ready(), sockets[1]);
    error.mockRestore();
    expect(Reflect.get(room, 'freeRoundTransitionWriteFailureRound')).toBe(1);

    roomSocket(room).clear();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    await room.alarm();
    expect(room.getRoster()).toBeNull();
    expect(Reflect.get(room, 'freeRoundTransitionWriteFailureRound')).toBeNull();
  });

  it('settles an abandoned shot as a draw without restoring its ammunition during catch-up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { room, sockets, restart } = await boot();
    const fire = { type: 'FIRE', actionId: 'free-shot', command: { weaponId: 'GRENADE', angle: 45, power: 60 } };
    await send(room, 0, fire, sockets[0]);
    const shotId = room.getRoster()!.activeShot!.shotId;
    await send(room, 0, { ...fire, actionId: 'free-shot-refused' }, sockets[0]);
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'FIRE_REJECTED' });
    expect(room.getRoster()!.players[0].inventory.GRENADE).toBe(11);
    await vi.advanceTimersByTimeAsync(20_000);
    await room.alarm();
    await vi.advanceTimersByTimeAsync(20_000);
    await room.alarm();
    warn.mockRestore();

    const restored = await restart();
    const connected = new MockWebSocket();
    roomSocket(restored).set(0, connected);
    await send(restored, 0, request(), connected);
    expect(catchUpSnapshot(connected)).toMatchObject({
      abandonedShotId: shotId, activeShotId: null,
      players: [expect.objectContaining({ inventory: expect.objectContaining({ GRENADE: 11 }) }), expect.anything()],
      freeRoundEnd: { roundWinnerId: null, isDraw: true, ready: { readySlots: [] } },
    });
  });

  it('schedules seat zero to use its replenished stock if it is an AI', async () => {
    const plan = vi.spyOn(roomAI, 'planRoomAITurn').mockResolvedValue({
      command: { weaponId: 'GRENADE', angle: 45, power: 60 }, rngState: 123, fallback: false,
    });
    const { room, sockets } = await boot([{ type: 'ai', aiProfile: 'v1-random' }, { type: 'human' }]);
    await finishRound(room, 1);
    await send(room, 1, ready(), sockets[1]);
    await vi.advanceTimersByTimeAsync(1200);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(plan.mock.calls[0][0]).toMatchObject({ roundNumber: 2, currentPlayerIndex: 0 });
    expect(room.getRoster()).toMatchObject({ roundNumber: 2, activeShot: { slot: 0 } });
    expect(room.getRoster()!.players[0].inventory.GRENADE).toBe(1);
  });

  it.each([undefined, false] as const)('starts legacy waiting rooms in ordinary mode and preserves their advisor setting (%s)', async (freeAdvisor) => {
    const { mockStorage, restart } = await boot(humans, false);
    const oldLobby = structuredClone(mockStorage.storageData.get('state')) as Record<string, unknown>;
    oldLobby.combatSchemaVersion = 7;
    delete oldLobby.freeWeapons;
    if (freeAdvisor === undefined) delete oldLobby.freeAdvisor;
    else oldLobby.freeAdvisor = freeAdvisor;
    mockStorage.storageData.set('state', oldLobby);

    const restored = await restart();
    const sockets = [new MockWebSocket(), new MockWebSocket()];
    for (const [slot, socket] of sockets.entries()) {
      roomSocket(restored).set(slot, socket);
      await (Reflect.get(restored, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>)
        .call(restored, slot, "Seat " + slot);
    }
    expect(restored.getRoster()).toMatchObject({
      combatSchemaVersion: ONLINE_PROTOCOL_VERSION, freeWeapons: false, freeAdvisor: freeAdvisor ?? true, started: true,
    });
    expect(restored.getRoster()!.players.map((player) => player.inventory)).toEqual([DEFAULT_INVENTORY, DEFAULT_INVENTORY]);
  });

  it.each([
    { freeWeapons: null }, { freeWeapons: 'true' }, { freeAdvisor: null }, { freeAdvisor: 'true' },
    { freeWeapons: true, freeAdvisor: false },
  ])('refuses to create a room with invalid mode settings %o', async (settings) => {
    const setup = createMockCtx();
    const room = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(room, 'ctx', { value: setup.ctx });
    const response = await room.fetchCreate(new Request('http://localhost/create', {
      method: 'POST',
      body: JSON.stringify({ roomId: 'free-rounds', numPlayers: 2, slotConfigs: humans, ...settings }),
    }));
    expect(response.status).toBe(400);
    expect(room.getRoster()).toBeNull();
    expect(setup.storage.transaction).not.toHaveBeenCalled();
  });

  it.each([blue, '#000000', '#5555ff', null, 123])('refuses invalid or duplicate color %s without persisting', async (color) => {
    const setup = createMockCtx();
    const room = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(room, 'ctx', { value: setup.ctx });
    const response = await room.fetchCreate(new Request('http://localhost/create', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 'invalid-colors', numPlayers: 2, slotConfigs: [{ type: 'human', color: blue }, { type: 'ai', color }],
      }),
    }));
    expect(response.status).toBe(400);
    expect(room.getRoster()).toBeNull();
    expect(setup.storage.transaction).not.toHaveBeenCalled();
  });

  it('exposes settings only to the invited human seat and leaves it unclaimed', async () => {
    const { room, storage } = await boot([{ type: 'human' }, { type: 'ai' }], false);
    const token = room.getRoster()!.tokens[0];
    const read = (roomId: string, slot: number, candidateToken: string) => room.fetch(new Request(
      'http://localhost/api/rooms/' + roomId + '/join',
      { method: 'POST', body: JSON.stringify({ slot, token: candidateToken }) },
    ));
    storage.transaction.mockClear();

    expect((await read('unknown', 0, token)).status).toBe(404);
    expect((await read('free-rounds', -1, token)).status).toBe(400);
    expect((await read('free-rounds', 1, token)).status).toBe(400);
    expect((await read('free-rounds', 0, '')).status).toBe(403);
    expect((await read('free-rounds', 'bad' as unknown as number, token)).status).toBe(400);
    expect((await read('free-rounds', 2, token)).status).toBe(400);
    expect((await read('free-rounds', 0, 'x'.repeat(257))).status).toBe(403);
    expect((await room.fetch(new Request(
      'http://localhost/api/rooms/free-rounds/join',
      { method: 'POST', body: JSON.stringify({ slot: 0, token: 'a'.repeat(2100) }) },
    ))).status).toBe(413);
    expect((await room.fetch(new Request(
      'http://localhost/api/rooms/free-rounds/join',
      { method: 'POST' },
    ))).status).toBe(400);
    const response = await read('free-rounds', 0, token);
    expect(response.status).toBe(200);
    // The host seat was named at creation (a generated name for a historical request, #491).
    expect(await response.json()).toEqual({
      ok: true, numPlayers: 2, freeWeapons: true, freeAdvisor: true, color: blue,
      reservedName: 'Joueur-1', takenNames: ['Joueur-1', 'Simple'],
    });
    expect(room.getRoster()).toMatchObject({ joinedHumans: {}, started: false });
    expect(storage.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['2049', 413], ['9007199254740992', 413], ['9'.repeat(320), 413],
    ['0', 400], ['000', 400],
    ['2049, 2049', 400], ['abc', 400], ['-1', 400], ['', 400],
    ['0x1000', 400], ['1e5', 400], ['2.0', 400], ['+2', 400],
  ] as const)('rejects Content-Length %j directly in GameRoom with %i without reading the stream', async (length, status) => {
    const { room, storage } = await boot([{ type: 'human' }, { type: 'ai' }], false);
    storage.transaction.mockClear();
    const request = new Request('http://localhost/api/rooms/free-rounds/join', {
      method: 'POST',
      headers: { 'Content-Length': length },
      body: '{}',
    });
    const response = await room.fetch(request);
    expect(response.status).toBe(status);
    expect(request.bodyUsed).toBe(false);
    expect(storage.transaction).not.toHaveBeenCalled();
  });

  it.each([undefined, '10'])('returns 413 on an oversized invitation stream (Content-Length %s) without waiting for cancellation', async (length) => {
    const { room, waitUntil } = await boot([{ type: 'human' }, { type: 'ai' }], false);
    waitUntil.mockClear();
    let pulledChunks = 0;
    let finishCancellation: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks++;
        if (pulledChunks > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
      cancel() {
        return new Promise<void>((resolve) => { finishCancellation = resolve; });
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: length === undefined ? {} : { 'Content-Length': length },
      body,
      duplex: 'half',
    };
    const response = await room.fetch(new Request('http://localhost/api/rooms/free-rounds/join', init));
    expect(finishCancellation).toBeDefined();
    expect(waitUntil).toHaveBeenCalledOnce();
    finishCancellation?.();
    await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
    expect(response.status).toBe(413);
    expect(body.locked).toBe(false);
    expect(pulledChunks).toBeLessThanOrEqual(4);
  });

  it('handles cancellation failure after rejecting an oversized invitation without logging the token', async () => {
    const { room, waitUntil } = await boot([{ type: 'human' }, { type: 'ai' }], false);
    waitUntil.mockClear();
    const token = room.getRoster()!.tokens[0];
    const cancel = vi.fn().mockRejectedValue(new Error(token));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2049));
      },
      cancel,
    });
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await room.fetch(new Request('http://localhost/api/rooms/free-rounds/join', init));
      expect(response.status).toBe(413);
      expect(cancel).toHaveBeenCalledOnce();
      expect(waitUntil).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
      await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledExactlyOnceWith('[GameRoom] Failed to cancel oversized invitation body');
    } finally {
      log.mockRestore();
    }
  });

  it.each([-1, 1])('rejects a valid invitation when the declared length differs by %i byte', async (difference) => {
    const { room } = await boot([{ type: 'human' }, { type: 'ai' }], false);
    const token = room.getRoster()!.tokens[0];
    const body = new TextEncoder().encode(JSON.stringify({ slot: 0, token }));
    const response = await room.fetch(new Request('http://localhost/api/rooms/free-rounds/join', {
      method: 'POST',
      headers: { 'Content-Length': String(body.byteLength + difference) },
      body,
    }));
    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe('Invalid invitation payload');
  });

  it('rejects bodyUsed, locked, errored, and invalid UTF-8 invitation bodies without logging request data', async () => {
    const { room } = await boot([{ type: 'human' }, { type: 'ai' }], false);
    const token = room.getRoster()!.tokens[0];
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const consumed = new Request('http://localhost/api/rooms/free-rounds/join', {
        method: 'POST',
        body: JSON.stringify({ slot: 0, token }),
      });
      await consumed.text();
      expect((await room.fetch(consumed)).status).toBe(400);

      const locked = new Request('http://localhost/api/rooms/free-rounds/join', {
        method: 'POST',
        body: JSON.stringify({ slot: 0, token }),
      });
      const reader = locked.body?.getReader();
      try {
        expect((await room.fetch(locked)).status).toBe(400);
        expect(locked.body?.locked).toBe(true);
      } finally {
        reader?.releaseLock();
      }

      const failingBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ slot: 0, token })));
        },
        pull(controller) {
          controller.error(new Error(token));
        },
      });
      const failingInit: RequestInit & { duplex: 'half' } = { method: 'POST', body: failingBody, duplex: 'half' };
      expect((await room.fetch(new Request('http://localhost/api/rooms/free-rounds/join', failingInit))).status).toBe(400);
      expect(failingBody.locked).toBe(false);

      const invalidUtf8 = new TextEncoder().encode(JSON.stringify({ slot: 0, token, pad: 'x' }));
      invalidUtf8[invalidUtf8.byteLength - 3] = 0xff;
      expect((await room.fetch(new Request('http://localhost/api/rooms/free-rounds/join', {
        method: 'POST',
        body: invalidUtf8,
      }))).status).toBe(400);

      expect(JSON.stringify(log.mock.calls)).not.toContain(token);
      expect(log).toHaveBeenCalledWith('[GameRoom] Failed to read invitation body');
      expect(log).toHaveBeenCalledWith('[GameRoom] Invalid UTF-8 or JSON in invitation body');
    } finally {
      log.mockRestore();
    }
  });

  it.each([undefined, '2048'])('accepts 2048 bytes with split BOM and empty chunks (Content-Length %s), and rejects 2049 bytes', async (length) => {
    const { room } = await boot([{ type: 'human' }, { type: 'ai' }], false);
    const token = room.getRoster()!.tokens[0];
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const prefix = `{"slot":0,"token":${JSON.stringify(token)},"pad":"`;
    const suffix = '"}';
    const padChars = 'é'.repeat(900);
    const fixedLength = bom.byteLength + prefix.length + suffix.length + new TextEncoder().encode(padChars).byteLength;
    const exactJson = new TextEncoder().encode(`${prefix}${padChars}${'a'.repeat(2048 - fixedLength)}${suffix}`);
    expect(bom.byteLength + exactJson.byteLength).toBe(2048);

    const exactStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bom.subarray(0, 1));
        controller.enqueue(new Uint8Array());
        controller.enqueue(bom.subarray(1));
        controller.enqueue(exactJson);
        controller.close();
      },
    });
    const exactInit: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: length === undefined ? {} : { 'Content-Length': length },
      body: exactStream,
      duplex: 'half',
    };
    const okResponse = await room.fetch(new Request('http://localhost/api/rooms/free-rounds/join', exactInit));
    expect(okResponse.status).toBe(200);

    const tooLarge = new Uint8Array(2049);
    tooLarge.set(bom, 0);
    tooLarge.set(exactJson, bom.byteLength);
    tooLarge[2048] = 0x20;
    const rejected = await room.fetch(new Request('http://localhost/api/rooms/free-rounds/join', {
      method: 'POST',
      body: tooLarge,
    }));
    expect(rejected.status).toBe(413);
  });
});

describe('Authoritative safe round preparation', () => {
  async function startedRoom(withAI = false, freeAdvisor?: boolean) {
    const setup = createMockCtx();
    const room = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(room, 'ctx', { value: setup.ctx, writable: true });
    await room.fetchCreate(new Request('http://localhost/internal/create', {
      method: 'POST', body: JSON.stringify({ roomId: 'safe-round', freeAdvisor, numPlayers: withAI ? 3 : 2,
        slotConfigs: [{ type: 'human', color: '#B300FF' }, { type: 'human', color: '#FF8C00' }, ...(withAI ? [{ type: 'ai', aiProfile: 'v1-random' }] : [])], origin: 'http://localhost:5173' }),
    }));
    const sockets = [new MockWebSocket(), new MockWebSocket()];
    const connections = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
    sockets.forEach((ws, i) => connections.set(i, ws as unknown as WebSocket));
    const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
    await claim.call(room, 0, 'Alice'); await claim.call(room, 1, 'Bob');
    const state = Reflect.get(room, 'state') as {
      map: RoundMap; players: Player[]; initialRoundPlayers: Player[]; roundNumber: number;
      roundEnded: boolean; shopSession: {
        shopEpoch: number; readySlots: number[]; closingAction: ShopActionAcknowledgement | null;
        purchasesByPlayerId: Record<string, Record<string, number>>; aiShopApplied: boolean;
      } | null;
      preparationAttempt: number; lastCompletedShop: ShopFinishMessage | null;
      processedShopActions: Record<string, { slot: number; result: ShopStateMessage | ShopFinishMessage | ShopRejectedMessage }>;
    };
    const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
    const send = (slot: number, value: object) => handle.call(room, slot, JSON.stringify(value));
    return { setup, room, sockets, state, send };
  }

  it('persists the complete first map and roster and reuses them for two clients and retries', async () => {
    const { setup, state, sockets, send } = await startedRoom();
    const first = sockets[0].getAllMessages<GameStartMessage>().find((m) => m.type === 'GAME_START')!;
    const second = sockets[1].getAllMessages<GameStartMessage>().find((m) => m.type === 'GAME_START')!;
    expect(first).toEqual(second);
    expect(hasValidSpawnRoster(first.map, first.players)).toBe(true);
    expect(setup.mockStorage.storageData.get('state')).toMatchObject({ map: first.map, initialRoundPlayers: first.players });
    state.players[1].tank.health = 0;
    state.players[1].tank.isDead = true;
    await send(0, { type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0 });
    const retry = sockets[0].getAllMessages<GameStartMessage>().filter((m) => m.type === 'GAME_START').at(-1);
    expect(retry).toEqual(first); // initial combat baseline survives live damage
  });

  it('applies human SOFT preference in prepareRoomRound, broadcasts identical spawns for rounds 1 and 2, and reuses persisted maps on reconnect and restart', async () => {
    const spawnMaterialSpy = vi.spyOn(terrainTypes, 'spawnAcceptsMaterial');
    const hasHumanSoftRejection = () =>
      spawnMaterialSpy.mock.calls.some(
        ([material, isHuman], idx) =>
          material === terrainTypes.TERRAIN_MATERIAL.SOFT &&
          isHuman === true &&
          spawnMaterialSpy.mock.results[idx]?.value === false,
      );

    const { setup, room, sockets, state, send } = await startedRoom();
    expect(hasHumanSoftRejection()).toBe(true);
    const first0 = sockets[0].getAllMessages<GameStartMessage>().find((m) => m.type === 'GAME_START')!;
    const first1 = sockets[1].getAllMessages<GameStartMessage>().find((m) => m.type === 'GAME_START')!;
    expect(first0).toEqual(first1);
    expect(first0.map.wind).toBe(0);
    expect(first0.map.weather?.model).toBe('gust-v4');
    expect(hasValidSpawnRoster(first0.map, first0.players)).toBe(true);

    const round1Rng = createSeededRNG(seedFromRoomRound('safe-round:preparation:0', 1));
    const expectedRound1 = prepareRound(first0.players, ROUND_WIDTH, ROUND_HEIGHT, 1, () => round1Rng.next());
    expect(expectedRound1.ok).toBe(true);
    if (!expectedRound1.ok) throw new Error(expectedRound1.reason);
    expect(first0.map).toEqual(expectedRound1.map);
    expect(first0.players.map((p) => p.tank.position)).toEqual(expectedRound1.players.map((p) => p.tank.position));

    spawnMaterialSpy.mockClear();
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    const epoch = state.shopSession!.shopEpoch;
    await send(0, { type: 'SHOP_READY', shopEpoch: epoch, actionId: 'r2-ready-0' });
    await send(1, { type: 'SHOP_READY', shopEpoch: epoch, actionId: 'r2-ready-1' });
    expect(hasHumanSoftRejection()).toBe(true);
    const finish0 = sockets[0].getAllMessages<ShopFinishMessage>().find((m) => m.type === 'SHOP_FINISH')!;
    const finish1 = sockets[1].getAllMessages<ShopFinishMessage>().find((m) => m.type === 'SHOP_FINISH')!;
    expect(finish0.map).toEqual(finish1.map);
    expect(finish0.map.wind).toBe(0);
    expect(finish0.map.weather?.model).toBe('gust-v4');
    expect(finish0.players.map((p) => p.tank.position)).toEqual(finish1.players.map((p) => p.tank.position));
    expect(hasValidSpawnRoster(finish0.map, finish0.players)).toBe(true);

    const round2Rng = createSeededRNG(seedFromRoomRound('safe-round:preparation:0', 2));
    const expectedRound2 = prepareRound(finish0.players, ROUND_WIDTH, ROUND_HEIGHT, 2, () => round2Rng.next());
    expect(expectedRound2.ok).toBe(true);
    if (!expectedRound2.ok) throw new Error(expectedRound2.reason);
    expect(finish0.map).toEqual(expectedRound2.map);
    expect(finish0.players.map((p) => p.tank.position)).toEqual(expectedRound2.players.map((p) => p.tank.position));

    const livePrepareSpy = vi.spyOn(
      room as unknown as { prepareRoomRound: (players: Player[], round: number) => PreparedRound },
      'prepareRoomRound',
    );
    const reconnecting = new MockWebSocket();
    (Reflect.get(room, 'sockets') as Map<number, WebSocket>).set(0, reconnecting as unknown as WebSocket);
    await send(0, {
      type: 'REQUEST_GAME_START',
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 2,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: epoch,
    });
    expect(livePrepareSpy).not.toHaveBeenCalled();
    const reconnectSnap = catchUpSnapshot(reconnecting);
    expect(reconnectSnap?.map).toEqual(finish0.map);
    expect(reconnectSnap?.players.map((p) => p.tank.position)).toEqual(finish0.players.map((p) => p.tank.position));

    const restored = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(restored, 'ctx', { value: setup.ctx, writable: true });
    await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
    const restoredPrepareSpy = vi.spyOn(
      restored as unknown as { prepareRoomRound: (players: Player[], round: number) => PreparedRound },
      'prepareRoomRound',
    );
    const afterRestart = new MockWebSocket();
    (Reflect.get(restored, 'sockets') as Map<number, WebSocket>).set(1, afterRestart as unknown as WebSocket);
    const restoredHandle = Reflect.get(restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
    await restoredHandle.call(restored, 1, JSON.stringify({
      type: 'REQUEST_GAME_START',
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 2,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: epoch,
    }));
    expect(restoredPrepareSpy).not.toHaveBeenCalled();
    const restartSnap = catchUpSnapshot(afterRestart);
    expect(restartSnap?.map).toEqual(finish0.map);
    expect(restartSnap?.players.map((p) => p.tank.position)).toEqual(finish0.players.map((p) => p.tank.position));
  });

  it('rejects repeated empty-wallet requests without writing or consuming the nonce', async () => {
    const { room, setup, send, sockets } = await startedRoom(false, false);
    const request = { type: 'ADVISOR_REQUEST', roundNumber: 1, turnId: 0, requestId: 1 };
    for (const requestId of [1, 2]) {
      await send(0, { ...request, requestId });
      await send(0, { ...request, type: 'ADVISOR_SETTLE', requestId, applied: true });
    }
    const account = room.getRoster()!.advisorAccounts[0];
    const before = structuredClone(account);
    expect(before.tokens).toBe(0);
    const { storage } = setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } };
    storage.transaction.mockClear();
    await send(0, { ...request, requestId: 3 });
    await send(0, { ...request, requestId: 3 });
    expect(sockets[0].getAllMessages()).toContainEqual(expect.objectContaining({ type: 'ADVISOR_RESULT', requestId: 3, status: 'REJECTED', tokens: 0 }));
    expect(storage.transaction).not.toHaveBeenCalled();
    expect(account).toEqual(before);
  });

  it('debits only the active human, handles duplicates, uses the last token and refunds a manual shot once', async () => {
    const { room, sockets, send } = await startedRoom(false, false);
    const advisorState = (slot: number) => sockets[slot].getAllMessages<AdvisorStateMessage>()
      .filter(message => message.type === 'ADVISOR_STATE').at(-1)!;
    const result = (slot: number) => sockets[slot].getAllMessages<AdvisorResultMessage>()
      .filter(message => message.type === 'ADVISOR_RESULT').at(-1)!;
    const initial = advisorState(0);
    expect(initial).toMatchObject({ tokens: 2, nextRequestNumber: 1, purchasedThisVisit: 0 });
    const request: AdvisorRequestMessage = { type: 'ADVISOR_REQUEST', roundNumber: initial.roundNumber, turnId: initial.turnId, requestId: 1 };
    await send(1, request);
    expect(result(1)).toMatchObject({ status: 'REJECTED', tokens: 2 });
    const peerBefore = [...sockets[1].sent];
    await send(0, request);
    await send(0, request);
    await send(0, { ...request, requestId: 2 });
    expect(result(0)).toMatchObject({ status: 'REJECTED', tokens: 1 });
    await send(0, { ...request, type: 'ADVISOR_SETTLE', applied: true });
    await send(0, { ...request, type: 'ADVISOR_SETTLE', applied: false });
    expect(result(0)).toMatchObject({ status: 'CONFIRMED', tokens: 1 });
    const final = { ...request, requestId: 2 };
    await send(0, final);
    expect(result(0)).toMatchObject({ status: 'AUTHORIZED', tokens: 0 });
    expect(advisorState(0).nextRequestNumber).toBe(3);
    expect(sockets[1].sent).toEqual(peerBefore);
    await send(0, { type: 'FIRE', actionId: 'manual', command: { weaponId: 'MISSILE', angle: 45, power: 50 } });
    expect(advisorState(0).tokens).toBe(1);
    await send(0, { ...final, type: 'ADVISOR_SETTLE', applied: true });
    expect(result(0)).toMatchObject({ status: 'REFUNDED', tokens: 1 });
    expect(room.getRoster()!.activeShot?.actionId).toBe('manual');
  });

  it.each(['disconnect', 'replacement', 'restart'] as const)('refunds a pending consultation after %s and rejects late application', async (mode) => {
    const { room, setup, sockets, send } = await startedRoom(false, false);
    const request = { type: 'ADVISOR_REQUEST', roundNumber: 1, turnId: 0, requestId: 1 };
    await send(0, request);
    let active = room;
    if (mode === 'restart') {
      active = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(active, 'ctx', { value: setup.ctx });
      await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
    } else if (mode === 'disconnect') {
      const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
      await disconnect.call(room, 0, sockets[0] as unknown as WebSocket);
    }
    const replacement = new MockWebSocket();
    (Reflect.get(active, 'sockets') as Map<number, WebSocket>).set(0, replacement as unknown as WebSocket);
    const claim = Reflect.get(active, 'claimHumanSlot') as (slot: number, name: string, socket: WebSocket) => Promise<void>;
    await claim.call(active, 0, 'Alice', replacement as unknown as WebSocket);
    const handle = Reflect.get(active, 'handleClientMessage') as (slot: number, data: string) => Promise<void>;
    await handle.call(active, 0, JSON.stringify({
      type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0,
    }));
    await handle.call(active, 0, JSON.stringify({ ...request, type: 'ADVISOR_SETTLE', applied: true }));
    expect(replacement.getAllMessages()).toContainEqual(expect.objectContaining({ type: 'ADVISOR_RESULT', status: 'REFUNDED', tokens: 2 }));
    expect(catchUpSnapshot(replacement)?.freeAdvisor).toBe(false);
  });

  it('rejects a token purchase with a missing stock before charging money', async () => {
    const { room, sockets, send } = await startedRoom(true, false);
    const state = room.getRoster()!;
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    const player = state.players[0];
    const balance = player.money;
    const account = structuredClone(state.advisorAccounts[0]);
    const revision = state.economicRevision;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(shopTransactions, 'applyShopTransaction').mockReturnValueOnce({
      ok: true, player: { ...player, money: balance - 50 }, counters: {},
    });
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: 1, equipmentId: 'ADVISOR_TOKEN', delta: 1, actionId: 'no-stock-result' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'MALFORMED' });
    expect(state.players[0].money).toBe(balance);
    expect(state.economicRevision).toBe(revision);
    expect(state.advisorAccounts[0]).toEqual(account);
  });

  it('keeps token purchases, acknowledgement and visit count private while publishing accurate cash', async () => {
    const { room, sockets, state, send } = await startedRoom(true, false);
    const account = room.getRoster()!.advisorAccounts[0];
    expect(account.tokens).toBe(3);
    expect(room.getRoster()!.advisorAccounts[2]).toBeUndefined();
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    const intent = { type: 'SHOP_BUY_SELL', shopEpoch: 1, equipmentId: 'ADVISOR_TOKEN', delta: 1, actionId: 'private-purchase' };
    await send(0, { ...intent, delta: -1, actionId: 'sell-grant' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'NO_STOCK' });
    state.players[0].money = 49;
    await send(0, { ...intent, actionId: 'funds' });
    expect(sockets[0].getLastMessage()).toMatchObject({ reason: 'INSUFFICIENT_FUNDS' });
    state.players[0].money = 50;
    account.tokens = 98;
    await send(0, intent);
    await send(0, intent);
    expect(account).toMatchObject({ tokens: 99, purchasedThisVisit: 1 });
    expect(sockets[1].getLastMessage<ShopStateMessage>()?.players[0].money).toBe(0);
    await send(0, { ...intent, actionId: 'cap' });
    expect(sockets[0].getLastMessage()).toMatchObject({ reason: 'STOCK_CAP' });
    await send(1, { type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0 });
    expect(sockets[1].sent.join(' ')).not.toMatch(/ADVISOR_TOKEN|advisorTokens|private-purchase|sell-grant/);
    expect(sockets[0].getAllMessages()).toContainEqual(expect.objectContaining({
      type: 'SHOP_STATE', acknowledgedAction: { slot: 0, actionId: 'private-purchase' },
    }));
    await send(0, { ...intent, delta: -1, actionId: 'undo-token' });
    expect(account).toMatchObject({ tokens: 98, purchasedThisVisit: 0 });
    expect(state.players[0].money).toBe(50);
    await send(0, { ...intent, actionId: 'repurchase' });
    for (const slot of [0, 1]) await send(slot, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready' });
    expect(state.roundNumber).toBe(2);
    expect(account).toMatchObject({ tokens: 99, purchasedThisVisit: 0 });
    expect(sockets[1].sent.join(' ')).not.toMatch(/ADVISOR_TOKEN|advisorTokens|repurchase|private-purchase|undo-token/);
  });

  it('defaults to free advice and rejects token purchases without changing money', async () => {
    const { room, sockets, state, send } = await startedRoom();
    expect(room.getRoster()!.freeAdvisor).toBe(true);
    expect(room.getRoster()!.advisorAccounts).toEqual({});
    expect(sockets[0].sent.join('')).not.toContain('ADVISOR_STATE');
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: 1, equipmentId: 'ADVISOR_TOKEN', delta: 1, actionId: 'free-room' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'NOT_SOLD' });
    expect(state.players[0].money).toBe(250);
  });

  it('starts a waiting legacy lobby with free advice and rejects a malformed direct creation option', async () => {
    const { ctx, mockStorage } = createMockCtx();
    const original = new GameRoom(ctx as DurableObjectState, {});
    Object.defineProperty(original, 'ctx', { value: ctx });
    const create = (freeAdvisor?: unknown) => new Request('http://localhost/create', {
      method: 'POST', body: JSON.stringify({ roomId: 'legacy-advice', numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'ai' }], freeAdvisor }),
    });
    expect((await original.fetchCreate(create(null))).status).toBe(400);
    expect((await original.fetchCreate(create())).status).toBe(200);
    const old = structuredClone(mockStorage.storageData.get('state')) as Record<string, unknown>;
    delete old.freeAdvisor;
    delete old.advisorAccounts;
    old.combatSchemaVersion = 6;
    mockStorage.storageData.set('state', old);
    const restored = new GameRoom(ctx as DurableObjectState, {});
    Object.defineProperty(restored, 'ctx', { value: ctx });
    await (ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
    const socket = new MockWebSocket();
    (Reflect.get(restored, 'sockets') as Map<number, WebSocket>).set(0, socket as unknown as WebSocket);
    const claim = Reflect.get(restored, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
    await claim.call(restored, 0, 'Alice');
    expect(socket.getAllMessages()).toContainEqual(expect.objectContaining({ type: 'GAME_START', freeAdvisor: true, protocolVersion: ONLINE_PROTOCOL_VERSION }));
    expect(restored.getRoster()!.advisorAccounts).toEqual({});
  });

  it.each([
    ['last READY', false], ['earlier READY', false], ['REQUEST_GAME_START', false],
    ['last READY', true], ['earlier READY', true], ['REQUEST_GAME_START', true],
  ] as const)('keeps purchases and the closing ack on failure and retries via %s (restart: %s)', async (retry, restart) => {
    const { setup, room, sockets, state, send } = await startedRoom(true);
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    const epoch = state.shopSession!.shopEpoch;
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: epoch, actionId: 'buy-safe', weaponId: 'GRENADE', delta: 1 });
    const rosterBefore = structuredClone(state.players);
    const mapBefore = structuredClone(state.map);
    const original = Reflect.get(room, 'prepareRoomRound') as (players: Player[], roundNumber: number) => PreparedRound;
    const prepare = vi.fn().mockReturnValueOnce({ ok: false, reason: 'ROUND_PREPARATION_FAILED' })
      .mockImplementation((players: Player[], roundNumber: number) => original.call(room, players, roundNumber));
    Reflect.set(room, 'prepareRoomRound', prepare);
    await send(0, { type: 'SHOP_READY', shopEpoch: epoch, actionId: 'ready-0' });
    await send(1, { type: 'SHOP_READY', shopEpoch: epoch, actionId: 'ready-1' });
    expect(state.map).toEqual(mapBefore);
    expect(state.players).toEqual(rosterBefore);
    expect(state.roundNumber).toBe(1);
    expect(state.roundEnded).toBe(true);
    expect(state.shopSession).not.toBeNull();
    expect(state.shopSession?.closingAction).toEqual({ slot: 1, actionId: 'ready-1' });
    expect(state.processedShopActions['READY:1:ready-1'].result).toMatchObject({
      type: 'SHOP_STATE', readySlots: [0, 1], acknowledgedAction: { slot: 1, actionId: 'ready-1' },
    });
    expect(state.preparationAttempt).toBe(1);
    expect(sockets[0].getAllMessages<{ type: string }>().some((m) => m.type === 'SHOP_FINISH')).toBe(false);
    let retryRoom = room;
    if (restart) {
      setup.mockStorage.storageData.set('state', structuredClone(setup.mockStorage.storageData.get('state')));
      retryRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(retryRoom, 'ctx', { value: setup.ctx, writable: true });
      const context = setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> };
      await context.blockConcurrencyWhile.mock.results.at(-1)?.value;
      const restoredState = Reflect.get(retryRoom, 'state') as typeof state;
      expect(restoredState.shopSession).toEqual(state.shopSession);
      expect(restoredState.players).toEqual(rosterBefore);
      expect(restoredState.preparationAttempt).toBe(1);
      const connections = Reflect.get(retryRoom, 'sockets') as Map<number, WebSocket>;
      sockets.forEach((ws, i) => connections.set(i, ws as unknown as WebSocket));
      prepare.mockImplementation((players: Player[], roundNumber: number) => original.call(retryRoom, players, roundNumber));
      Reflect.set(retryRoom, 'prepareRoomRound', prepare);
    }
    const retryHandle = Reflect.get(retryRoom, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
    const retrySend = (slot: number, value: object) => retryHandle.call(retryRoom, slot, JSON.stringify(value));
    const retryState = Reflect.get(retryRoom, 'state') as typeof state;
    if (retry === 'REQUEST_GAME_START') {
      await retrySend(0, { type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0 });
    } else {
      const slot = retry === 'last READY' ? 1 : 0;
      await retrySend(slot, { type: 'SHOP_READY', shopEpoch: epoch, actionId: `ready-${slot}` });
      expect(sockets[slot].getLastMessage()).toMatchObject({
        type: 'SHOP_FINISH', acknowledgedAction: { slot, actionId: `ready-${slot}` },
      });
    }
    const finish = retryState.lastCompletedShop!;
    expect(finish.acknowledgedAction).toEqual({ slot: 1, actionId: 'ready-1' });
    expect(finish.map.roundNumber).toBe(2);
    expect(hasValidSpawnRoster(finish.map, finish.players)).toBe(true);
    expect(finish.players.map((p) => p.inventory)).toEqual(rosterBefore.map((p) => p.inventory));
    expect(finish.players.map((p) => p.money)).toEqual(rosterBefore.map((p) => p.money));
    expect(finish.players.map((p) => p.tank.color)).toEqual(rosterBefore.map((p) => p.tank.color));
    expect(setup.mockStorage.storageData.get('state')).toMatchObject({ map: finish.map, lastCompletedShop: finish });
    expect(sockets[0].getAllMessages<ShopFinishMessage>().find((m) => m.type === 'SHOP_FINISH'))
      .toEqual(sockets[1].getAllMessages<ShopFinishMessage>().find((m) => m.type === 'SHOP_FINISH'));
    retryState.players[0].tank.isDead = true;
    for (const slot of [0, 1]) {
      await retrySend(slot, { type: 'SHOP_READY', shopEpoch: epoch, actionId: `ready-${slot}` });
      expect(sockets[slot].getLastMessage()).toEqual({
        ...finish, acknowledgedAction: { slot, actionId: `ready-${slot}` },
      });
    }
    await retrySend(0, { type: 'SHOP_BUY_SELL', shopEpoch: epoch, actionId: 'buy-safe', weaponId: 'GRENADE', delta: 1 });
    expect(sockets[0].getLastMessage()).toEqual({ ...finish, acknowledgedAction: { slot: 0, actionId: 'buy-safe' } });
    expect(retryState.players[0].tank.isDead).toBe(true);
    expect(retryState.players.map((p) => p.inventory)).toEqual(rosterBefore.map((p) => p.inventory));
    expect(retryState.players.map((p) => p.money)).toEqual(rosterBefore.map((p) => p.money));
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(retryState.lastCompletedShop).toEqual(finish);
    expect(finish.players[0].tank.isDead).toBe(false);
  });

  it('rejects a persisted schema v7 closing shop session with NEW_GAME_REQUIRED without advancing or broadcasting round 2, while the current schema completes normally', async () => {
    const setupClosingShop = async (schemaVersion: number) => {
      const { setup, room, state, send } = await startedRoom(true);
      state.roundEnded = true;
      await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
      const epoch = state.shopSession!.shopEpoch;
      await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: epoch, actionId: 'buy-safe', weaponId: 'GRENADE', delta: 1 });

      const original = Reflect.get(room, 'prepareRoomRound') as (players: Player[], roundNumber: number) => PreparedRound;
      const prepare = vi.fn().mockReturnValueOnce({ ok: false, reason: 'ROUND_PREPARATION_FAILED' })
        .mockImplementation((players: Player[], roundNumber: number) => original.call(room, players, roundNumber));
      Reflect.set(room, 'prepareRoomRound', prepare);

      await send(0, { type: 'SHOP_READY', shopEpoch: epoch, actionId: 'ready-0' });
      await send(1, { type: 'SHOP_READY', shopEpoch: epoch, actionId: 'ready-1' });
      expect(state.roundNumber).toBe(1);
      expect(state.shopSession?.readySlots).toEqual([0, 1]);
      expect(state.shopSession?.closingAction).toEqual({ slot: 1, actionId: 'ready-1' });

      const persisted = structuredClone(setup.mockStorage.storageData.get('state')) as Record<string, unknown>;
      persisted.combatSchemaVersion = schemaVersion;
      setup.mockStorage.storageData.set('state', persisted);

      const restored = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restored, 'ctx', { value: setup.ctx, writable: true });
      const context = setup.ctx as {
        blockConcurrencyWhile: ReturnType<typeof vi.fn>;
        storage: { transaction: ReturnType<typeof vi.fn> };
      };
      await context.blockConcurrencyWhile.mock.results.at(-1)?.value;
      return { setup, restored, storage: context.storage };
    };

    // 1. Persisted v7 room: must refuse with NEW_GAME_REQUIRED before completeShopPhase / authority election / IDENTIFY
    const legacy = await setupClosingShop(7);
    const legacyBeforeState = structuredClone(legacy.restored.getRoster());
    const legacyBeforeStorage = structuredClone(legacy.setup.mockStorage.storageData);
    const ws0 = new MockWebSocket();
    const ws1 = new MockWebSocket();
    const connections = Reflect.get(legacy.restored, 'sockets') as Map<number, WebSocket>;
    connections.set(0, ws0 as unknown as WebSocket);
    connections.set(1, ws1 as unknown as WebSocket);
    legacy.storage.transaction.mockClear();

    const handleV4 = Reflect.get(legacy.restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
    await handleV4.call(legacy.restored, 0, JSON.stringify({
      type: 'REQUEST_GAME_START',
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 1,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: 0,
    }));
    await handleV4.call(legacy.restored, 0, JSON.stringify({ type: 'IDENTIFY', name: 'RenamedV4' }));
    expect(ws0.getAllMessages()).toHaveLength(1);
    await handleV4.call(legacy.restored, 0, JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }));
    const disconnectV4 = Reflect.get(legacy.restored, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
    await disconnectV4.call(legacy.restored, 0, ws0 as unknown as WebSocket);

    expect(ws0.getAllMessages()).toEqual([
      { type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: 1 },
      { type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: 1 },
    ]);
    expect(ws1.getAllMessages()).toEqual([]);
    expect(legacy.storage.transaction).not.toHaveBeenCalled();
    expect(legacy.restored.getRoster()).toEqual(legacyBeforeState);
    expect(legacy.setup.mockStorage.storageData).toEqual(legacyBeforeStorage);

    // 1b. Also verify real WebSocket upgrade path (claimHumanSlotLocked + pendingClaimNames) on v4
    class MockUpgradeWebSocket extends MockWebSocket {
      private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
      public accept = vi.fn();
      public addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }
      public dispatch(type: string, event: { data?: unknown } = {}): void {
        for (const listener of this.listeners.get(type) ?? []) listener(event);
      }
    }
    const OriginalResponse = globalThis.Response;
    let upgradedWs!: MockUpgradeWebSocket;
    class MockWebSocketPair {
      public 0: MockUpgradeWebSocket;
      public 1: MockUpgradeWebSocket;
      constructor() {
        this[0] = new MockUpgradeWebSocket();
        this[1] = new MockUpgradeWebSocket();
        upgradedWs = this[1];
      }
    }
    const WrappedResponse = function (body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
      if (init?.status === 101) {
        return { status: 101, webSocket: init.webSocket } as unknown as Response;
      }
      return new OriginalResponse(body, init);
    } as unknown as typeof Response;
    vi.stubGlobal('WebSocketPair', MockWebSocketPair);
    vi.stubGlobal('Response', WrappedResponse);
    try {
      const legacyState = legacy.restored.getRoster()!;
      const res = await legacy.restored.fetch(new Request(
        `http://localhost/ws?room=${legacyState.roomId}&slot=0&token=${legacyState.tokens[0]}&protocolVersion=${ONLINE_PROTOCOL_VERSION}`,
        { headers: { Upgrade: 'websocket' } },
      ));
      expect(res.status).toBe(101);
      upgradedWs.dispatch('message', {
        data: JSON.stringify({
          type: 'REQUEST_GAME_START',
          protocolVersion: ONLINE_PROTOCOL_VERSION,
          roundNumber: 1,
          lastSeenShotId: 0,
          lastAppliedShopEpoch: 0,
        }),
      });
      await (Reflect.get(legacy.restored, 'shotOperation') as Promise<void>);
      const waitUntilCalls = (legacy.setup.ctx as { waitUntil: ReturnType<typeof vi.fn> }).waitUntil.mock.calls;
      await waitUntilCalls.at(-1)?.[0];
      await (Reflect.get(legacy.restored, 'shotOperation') as Promise<void>);
      expect(upgradedWs.getAllMessages()).toEqual([
        { type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: 1 },
      ]);
      expect(legacy.storage.transaction).not.toHaveBeenCalled();
      expect(legacy.restored.getRoster()).toEqual(legacyBeforeState);
      expect(legacy.setup.mockStorage.storageData).toEqual(legacyBeforeStorage);
    } finally {
      vi.unstubAllGlobals();
    }

    // 2. Current room with identical closing shop session: must still advance to round 2 normally
    const current = await setupClosingShop(ONLINE_PROTOCOL_VERSION);
    const currentWs0 = new MockWebSocket();
    const currentWs1 = new MockWebSocket();
    const currentConnections = Reflect.get(current.restored, 'sockets') as Map<number, WebSocket>;
    currentConnections.set(0, currentWs0 as unknown as WebSocket);
    currentConnections.set(1, currentWs1 as unknown as WebSocket);
    const handleCurrent = Reflect.get(current.restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;

    await handleCurrent.call(current.restored, 0, JSON.stringify({
      type: 'REQUEST_GAME_START',
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 1,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: 0,
    }));

    expect(current.restored.getRoster()).toMatchObject({
      roundNumber: 2,
      roundEnded: false,
      shopSession: null,
    });
    expect(currentWs0.getAllMessages<{ type: string }>().map((m) => m.type)).toEqual(
      expect.arrayContaining(['SHOP_FINISH', 'STATE_UPDATE', 'GAME_START', 'COMBAT_CATCH_UP_BEGIN']),
    );
    expect(currentWs1.getAllMessages<{ type: string }>().map((m) => m.type)).toEqual(
      expect.arrayContaining(['SHOP_FINISH', 'STATE_UPDATE']),
    );
  });

  it.each(['ready-0', 'legacy-ready'] as const)('restores a legacy closing identity only via a valid READY (%s)', async (actionId) => {
    const { setup, room, state, send } = await startedRoom();
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-0' });
    // Older persisted sessions could contain all ready slots without a closing action or its index entry.
    state.shopSession!.readySlots = [0, 1];
    Reflect.deleteProperty(state.shopSession!, 'closingAction');
    setup.mockStorage.storageData.set('state', structuredClone(state));
    const restored = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(restored, 'ctx', { value: setup.ctx, writable: true });
    const context = setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> };
    await context.blockConcurrencyWhile.mock.results.at(-1)?.value;
    const restoredState = Reflect.get(restored, 'state') as typeof state;
    expect(restoredState.shopSession?.closingAction).toBeNull();
    const socket = new MockWebSocket();
    (Reflect.get(restored, 'sockets') as Map<number, WebSocket>).set(0, socket as unknown as WebSocket);
    const handle = Reflect.get(restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
    const prepare = vi.spyOn(restored as unknown as { prepareRoomRound: (players: Player[], round: number) => PreparedRound }, 'prepareRoomRound');
    await handle.call(restored, 0, JSON.stringify({ type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0 }));
    expect(prepare).not.toHaveBeenCalled();
    expect(socket.getAllMessages<{ type: string }>().some((m) => m.type === 'SHOP_STATE')).toBe(true);
    await handle.call(restored, 0, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 0, actionId }));
    expect(prepare).not.toHaveBeenCalled();
    expect(restoredState.shopSession?.closingAction).toBeNull();
    // Use a different ID after a persisted refusal: an action's original refusal must remain stable.
    const validId = actionId === 'legacy-ready' ? 'valid-legacy-ready' : actionId;
    await handle.call(restored, 0, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: validId }));
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(restoredState.lastCompletedShop?.acknowledgedAction).toEqual({ slot: 0, actionId: validId });
    expect(restoredState.shopSession).toBeNull();
    expect(room).not.toBe(restored);
  });

  it('rejects unknown IDs and wrong epochs, preserves refusals and clears the index only at the next shop', async () => {
    const { room, sockets, state, send } = await startedRoom();
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 1 });
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'refused-sale', weaponId: 'NUKE', delta: -1 });
    const refusal = sockets[0].getLastMessage();
    expect(refusal).toMatchObject({ type: 'SHOP_REJECTED' });
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'accepted-buy', weaponId: 'GRENADE', delta: 1 });
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-0' });
    const original = Reflect.get(room, 'prepareRoomRound') as (players: Player[], round: number) => PreparedRound;
    const prepare = vi.fn().mockReturnValueOnce({ ok: false, reason: 'ROUND_PREPARATION_FAILED' })
      .mockImplementation((players: Player[], round: number) => original.call(room, players, round));
    Reflect.set(room, 'prepareRoomRound', prepare);
    await send(1, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' });
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'unknown-ready' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'ALREADY_READY' });
    await send(0, { type: 'SHOP_READY', shopEpoch: 0, actionId: 'ready-0' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'STALE_SHOP_EPOCH' });
    expect(prepare).toHaveBeenCalledTimes(1);
    await send(1, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' });
    const finishedRoster = structuredClone(state.players);
    for (const value of [
      { type: 'SHOP_READY', shopEpoch: 2, actionId: 'ready-0' },
      { type: 'SHOP_BUY_SELL', shopEpoch: 0, actionId: 'accepted-buy', weaponId: 'GRENADE', delta: 1 },
    ]) {
      await send(0, value);
      expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'STALE_SHOP_EPOCH' });
    }
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'never-accepted' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'SHOP_CLOSED' });
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'refused-sale', weaponId: 'NUKE', delta: -1 });
    expect(sockets[0].getLastMessage()).toEqual(refusal);
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'unknown-ready' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'ALREADY_READY' });
    await send(0, { type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'accepted-buy', weaponId: 'GRENADE', delta: 1 });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_FINISH', acknowledgedAction: { slot: 0, actionId: 'accepted-buy' } });
    expect(state.players).toEqual(finishedRoster);
    expect(prepare).toHaveBeenCalledTimes(2);
    state.roundEnded = true;
    await send(0, { type: 'SHOP_ENTER', roundNumber: 2 });
    expect(state.processedShopActions).toEqual({});
    expect(state.shopSession?.closingAction).toBeNull();
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-0' });
    expect(sockets[0].getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', reason: 'STALE_SHOP_EPOCH' });
  });

  it('broadcasts the next map only after storage resolves', async () => {
    const { setup, room, sockets, state, send } = await startedRoom();
    state.roundEnded = true;
    const enter = Reflect.get(room, 'handleShopEnter') as (slot: number, round: number) => Promise<void>;
    await enter.call(room, 0, 1);
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-first' });
    const context = setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } };
    const transaction = context.storage.transaction.getMockImplementation()! as (cb: (txn: unknown) => Promise<void>) => Promise<void>;
    const releases: Array<() => void> = [];
    vi.spyOn(context.storage, "transaction").mockImplementation(async (cb) => {
      if (releases.length < 2) await new Promise<void>((resolve) => releases.push(resolve));
      await transaction(cb);
    });
    const completing = send(1, { type: "SHOP_READY", shopEpoch: 1, actionId: "ready-persist" });
    expect(sockets[0].getAllMessages<{ type: string }>().some((m) => m.type === "SHOP_FINISH")).toBe(false);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases[0]();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(sockets[0].getAllMessages<{ type: string }>().some((m) => m.type === "SHOP_FINISH")).toBe(false);
    releases[1](); await completing;
    expect(sockets[0].getAllMessages<{ type: string }>().some((m) => m.type === "SHOP_FINISH")).toBe(true);
  });

  it('retains previous action result on saveState failure during completeShopPhase and replays idempotently', async () => {
    const { setup, room, sockets, state, send } = await startedRoom();
    state.roundEnded = true;
    const enter = Reflect.get(room, 'handleShopEnter') as (slot: number, round: number) => Promise<void>;
    await enter.call(room, 0, 1);

    // Slot 0 becomes ready (saving SHOP_STATE for slot 0)
    await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-0' });
    expect(sockets[0].getAllMessages<{ type: string }>().some((m) => m.type === 'SHOP_FINISH')).toBe(false);

    // Prepare to intercept the second saveState during slot 1's SHOP_READY:
    // Slot 1's handleShopReady calls saveState once for the SHOP_STATE entry,
    // then completeShopPhase calls saveState a second time to persist the round transition.
    const context = setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } };
    const origTransaction = context.storage.transaction.getMockImplementation()! as (cb: (txn: unknown) => Promise<void>) => Promise<void>;
    let txnCount = 0;
    let failRoundTransition = true;
    vi.spyOn(context.storage, 'transaction').mockImplementation(async (cb) => {
      txnCount++;
      if (txnCount === 2 && failRoundTransition) {
        throw new Error('simulated disk failure on round transition save');
      }
      return origTransaction(cb);
    });

    // Slot 1 sends SHOP_READY. The second transaction in completeShopPhase will fail.
    await expect(send(1, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' })).rejects.toThrow(
      'simulated disk failure on round transition save',
    );

    // 1. Verify no SHOP_FINISH has been announced to any player
    expect(sockets[0].getAllMessages<{ type: string }>().some((m) => m.type === 'SHOP_FINISH')).toBe(false);
    expect(sockets[1].getAllMessages<{ type: string }>().some((m) => m.type === 'SHOP_FINISH')).toBe(false);

    // 2. Verify state was rolled back to round 1 and shopSession is preserved
    const rosterAfterFailure = room.getRoster()!;
    expect(rosterAfterFailure.roundNumber).toBe(1);
    expect(rosterAfterFailure.shopSession).not.toBeNull();

    // 3. Verify the previous action result was preserved as SHOP_STATE (not corrupted into SHOP_FINISH)
    const ready1ActionKey = 'READY:1:ready-1';
    expect(rosterAfterFailure.processedShopActions[ready1ActionKey]?.result.type).toBe('SHOP_STATE');

    // Allow transactions to succeed now
    failRoundTransition = false;

    // 4. Replay the same SHOP_READY with the exact same idempotence key
    await send(1, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' });

    // 5. Verify the server announces SHOP_FINISH only AFTER the successful save
    const finish0 = sockets[0].getAllMessages<ShopFinishMessage>().filter((m) => m.type === 'SHOP_FINISH');
    const finish1 = sockets[1].getAllMessages<ShopFinishMessage>().filter((m) => m.type === 'SHOP_FINISH');
    expect(finish0).toHaveLength(1);
    expect(finish1.length).toBeGreaterThanOrEqual(1);
    expect(finish0[0].nextRoundNumber).toBe(2);
    expect(sockets[1].getLastMessage()).toMatchObject({
      type: 'SHOP_FINISH',
      acknowledgedAction: { slot: 1, actionId: 'ready-1' },
    });

    // 6. Verify that exactly one next round (round 2) was created and committed
    const finalRoster = room.getRoster()!;
    expect(finalRoster.roundNumber).toBe(2);
    expect(finalRoster.shopSession).toBeNull();

    // 7. Replaying once more is a clean idempotent no-op (still round 2, no round 3 created)
    sockets[1].sent.length = 0;
    await send(1, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' });
    expect(finalRoster.roundNumber).toBe(2);
  });

  it('does not list storage on first shot of a synchronized round with empty combat cache', async () => {
    const { setup, sockets, send } = await startedRoom();
    const list = (setup.ctx as { storage: { list: ReturnType<typeof vi.fn> } }).storage.list;
    const storage = (setup.ctx as { storage: { put: ReturnType<typeof vi.fn> } }).storage;
    list.mockClear();
    storage.put.mockClear();

    const actionId = 'first-shot-action-id';
    await send(0, {
      type: 'FIRE',
      actionId,
      command: { angle: 45, power: 50, weaponId: 'MISSILE' },
    });

    // Verify no additional txn.list was executed during this shot
    expect(list).toHaveBeenCalledTimes(0);

    // Verify both entries (event and fire idempotence) as well as main state are persisted
    const writtenKeys = storage.put.mock.calls.flatMap(([batch]) => Object.keys(batch as Record<string, unknown>)).sort();
    expect(writtenKeys).toEqual([
      'combat:1:event:1',
      `combat:1:fire:0:${actionId}`,
      'state',
    ]);
    expect(setup.mockStorage.storageData.has('combat:1:event:1')).toBe(true);
    expect(setup.mockStorage.storageData.has(`combat:1:fire:0:${actionId}`)).toBe(true);

    // Verify shot was broadcasted to players
    expect(sockets[0].getAllMessages<{ type: string }>().some((m) => m.type === 'SHOT')).toBe(true);
  });

  it('loads the same map after restart and rejects a legacy room without generating a replacement', async () => {
    const { setup, state } = await startedRoom();
    const before = structuredClone(state.map);
    const restored = new GameRoom(setup.ctx as DurableObjectState, {});
    Object.defineProperty(restored, 'ctx', { value: setup.ctx, writable: true });
    const context = setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> };
    await context.blockConcurrencyWhile.mock.results.at(-1)?.value;
    const build = Reflect.get(restored, 'buildGameStartMessage') as () => GameStartMessage | null;
    expect(build.call(restored)?.map).toEqual(before);
    const legacy = Reflect.get(restored, 'state') as { map: RoundMap | null };
    legacy.map = null;
    const prepare = vi.fn(); Reflect.set(restored, 'prepareRoomRound', prepare);
    const socket = new MockWebSocket();
    const catchUp = Reflect.get(restored, 'sendCombatCatchUpToSocket') as (ws: WebSocket, slot: number) => void;
    catchUp.call(restored, socket as unknown as WebSocket, 0);
    expect(socket.getLastMessage()).toMatchObject({ type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED' });
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('GameRoom Durable Object', () => {
  let room: GameRoom;
  let mockCtx: ReturnType<typeof createMockCtx>['ctx'];

  beforeEach(() => {
    const setup = createMockCtx();
    mockCtx = setup.ctx;
    // Instantiate GameRoom and ensure ctx is attached
    room = new GameRoom(mockCtx as DurableObjectState, {});
    Object.defineProperty(room, 'ctx', { value: mockCtx, writable: true });
  });

  describe('fetchCreate', () => {
    it.each([
      ['https://tankwars-game.com', 'https://tankwars-game.com'],
      ['https://tankwars.pages.dev', 'https://tankwars.pages.dev'],
      ['https://preview.tankwars.pages.dev', 'https://preview.tankwars.pages.dev'],
      ['http://localhost:5173', 'http://localhost:5173'],
      ['https://other.example', 'https://tankwars.pages.dev'],
    ])('creates room invitation URLs for origin %s', async (origin, expectedOrigin) => {
      const payload = {
        roomId: 'room-123',
        numPlayers: 2,
        slotConfigs: [
          { type: 'human' },
          { type: 'human' },
        ],
        origin,
      };

      const req = new Request('http://localhost/api/room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const res = await room.fetchCreate(req);
      expect(res.status).toBe(200);

      const json = (await res.json()) as {
        roomId: string;
        numPlayers: number;
        slots: Array<{ slot: number; type: string; url: string }>;
      };

      expect(json.roomId).toBe('room-123');
      expect(json.numPlayers).toBe(2);
      expect(json.slots.length).toBe(2);
      expect(json.slots.map(slot => new URL(slot.url).origin)).toEqual([expectedOrigin, expectedOrigin]);
      expect(json.slots[0].url).toContain('room=room-123&slot=0&token=');
      expect(json.slots[1].url).toContain('room=room-123&slot=1&token=');
    });

    it('URL-encodes room IDs in invitation links', async () => {
      const roomId = 'room&admin=true#fragment';
      const req = new Request('http://localhost/api/room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId,
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        }),
      });

      const res = await room.fetchCreate(req);
      expect(res.status).toBe(200);

      const json = (await res.json()) as {
        slots: Array<{ url: string }>;
      };
      const invitationUrl = new URL(json.slots[0].url);

      expect(invitationUrl.searchParams.get('room')).toBe(roomId);
      expect(invitationUrl.searchParams.get('slot')).toBe('0');
      expect(invitationUrl.searchParams.has('token')).toBe(true);
      expect(invitationUrl.searchParams.has('admin')).toBe(false);
      expect(invitationUrl.hash).toBe('');
    });

    it('gives each human slot a distinct UUID v4 token encoded in its invitation URL', async () => {
      const req = new Request('http://localhost/api/room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: 'room-tokens',
          numPlayers: 3,
          slotConfigs: [
            { type: 'human' },
            { type: 'ai', aiProfile: 'v1-random' },
            { type: 'human' },
          ],
          origin: 'http://localhost:5173',
        }),
      });

      const res = await room.fetchCreate(req);
      expect(res.status).toBe(200);

      const json = (await res.json()) as CreatedRoomSlots;
      const tokens = humanInvitationTokens(json);

      expect(tokens).toHaveLength(2);
      expect(new Set(tokens).size).toBe(tokens.length);
      expect(json.slots[1].url).toBeNull();
    });

    it('issues different tokens for two separate room creations', async () => {
      const createBody = (roomId: string) =>
        JSON.stringify({
          roomId,
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        });

      const firstRes = await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: createBody('room-a'),
        }),
      );
      expect(firstRes.status).toBe(200);
      const firstTokens = humanInvitationTokens(
        (await firstRes.json()) as CreatedRoomSlots,
      );

      const setup2 = createMockCtx();
      const room2 = new GameRoom(setup2.ctx as DurableObjectState, {});
      Object.defineProperty(room2, 'ctx', { value: setup2.ctx, writable: true });

      const secondRes = await room2.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: createBody('room-b'),
        }),
      );
      expect(secondRes.status).toBe(200);
      const secondTokens = humanInvitationTokens(
        (await secondRes.json()) as CreatedRoomSlots,
      );

      expect(firstTokens).toHaveLength(2);
      expect(secondTokens).toHaveLength(2);
      expect(new Set([...firstTokens, ...secondTokens]).size).toBe(4);
    });

    it('rejects invalid creation payload with 400', async () => {
      const req = new Request('http://localhost/api/room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'missing-slots' }),
      });

      const res = await room.fetchCreate(req);
      expect(res.status).toBe(400);
    });

    it('rejects duplicate creation with 409 if room already exists', async () => {
      const payload = {
        roomId: 'room-dup',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'ai', aiProfile: 'v1-random' }],
        origin: 'http://localhost:5173',
      };

      const req1 = new Request('http://localhost/api/room', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const res1 = await room.fetchCreate(req1);
      expect(res1.status).toBe(200);

      const req2 = new Request('http://localhost/api/room', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const res2 = await room.fetchCreate(req2);
      expect(res2.status).toBe(409);
    });
  });

  describe('Lobby connection, Identify, and Auto-Start', () => {
    beforeEach(async () => {
      const payload = {
        roomId: 'room-lobby',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      const req = new Request('http://localhost/api/room', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await room.fetchCreate(req);
    });

    it('ignores IDENTIFY: an accepted name stays bound to its seat (#491)', async () => {
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(1, ws1 as unknown as WebSocket);

      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 1, 'InitialName');
      const lastMsg = ws1.getLastMessage<{ type: string; roster: Array<{ name: string; slot: number }> }>();
      expect(lastMsg?.type).toBe('ROSTER_UPDATE');
      expect(lastMsg?.roster.find((r) => r.slot === 1)?.name).toBe('InitialName');
      const sent = ws1.sent.length;

      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      await handleClientMessage.call(room, 1, JSON.stringify({ type: 'IDENTIFY', name: 'AceShooter' }));

      expect(ws1.sent).toHaveLength(sent);
      expect(room.getRoster()!.joinedHumans[1].name).toBe('InitialName');
      expect(room.getRoster()!.slotNames).toEqual(['Joueur-1', 'InitialName']);
    });

    it('auto-starts game when all human slots are connected and sends GAME_START', async () => {
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);

      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;

      // Host joins
      await claimMethod.call(room, 0, 'Alice');
      const initialMsg0 = ws0.getAllMessages<{ type: string }>().find((m) => m.type === 'GAME_START');
      expect(initialMsg0).toBeUndefined(); // Not started yet

      // Guest joins
      await claimMethod.call(room, 1, 'Bob');

      // Now both joined -> auto-start triggered!
      interface GameStartMsg {
        type: string;
        players: unknown[];
        map: RoundMap;
      }
      const startMsg0 = ws0.getAllMessages<GameStartMsg>().find(
        (m) => m.type === 'GAME_START'
      );
      const startMsg1 = ws1.getAllMessages<GameStartMsg>().find(
        (m) => m.type === 'GAME_START'
      );

      expect(startMsg0).toBeDefined();
      expect(startMsg1).toBeDefined();
      expect(startMsg0?.players.length).toBe(2);
      expect(startMsg0?.map.heights.length).toBe(800);
      expect(startMsg0?.map).toEqual(startMsg1?.map);
      expect(startMsg0?.players).toEqual(startMsg1?.players);
      expect(startMsg0?.map.materials.length).toBe(800);
    });

    it('includes persisted materials on every GAME_START', async () => {
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);

      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');

      const state = Reflect.get(room, 'state') as { map: RoundMap };
      const build = Reflect.get(room, 'buildGameStartMessage') as () => {
        type: string;
        map: RoundMap;
      };
      const msg = build.call(room);
      expect(msg.map.materials).toHaveLength(800);
      expect(msg.map).toEqual(state.map);
    });

    it('cleans up slot and notifies roster update on socket disconnect before game start', async () => {
      const ws0 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);

      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');

      // Disconnect socket 0
      const disconnectMethod = Reflect.get(room, 'handleSocketDisconnect') as (
        slot: number,
        ws: WebSocket
      ) => Promise<void>;

      await disconnectMethod.call(room, 0, ws0 as unknown as WebSocket);

      expect(internalSockets.has(0)).toBe(false);
      const roomState = Reflect.get(room, 'state') as { joinedHumans: Record<number, unknown> };
      expect(roomState.joinedHumans[0]).toBeUndefined();
    });

    it('does not clean up slot when an old replaced socket disconnects after a new socket joined', async () => {
      const wsGuest = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(1, wsGuest as unknown as WebSocket);

      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 1, 'GuestPlayer');

      // The same invitation reconnects from another tab: the reserved name wins over the new one.
      const wsNew = new MockWebSocket();
      internalSockets.set(1, wsNew as unknown as WebSocket);
      await claimMethod.call(room, 1, 'FirefoxPlayer');

      // Now old guest socket fires disconnect
      const disconnectMethod = Reflect.get(room, 'handleSocketDisconnect') as (
        slot: number,
        ws: WebSocket
      ) => Promise<void>;

      await disconnectMethod.call(room, 1, wsGuest as unknown as WebSocket);

      // Active socket must remain intact
      expect(internalSockets.get(1)).toBe(wsNew as unknown as WebSocket);
      const roomState = Reflect.get(room, 'state') as { joinedHumans: Record<number, { name: string }> };
      expect(roomState.joinedHumans[1]).toBeDefined();
      expect(roomState.joinedHumans[1].name).toBe('GuestPlayer');
    });
  });

  describe('Combat turn authority and FIRE handling', () => {
    let ws0: MockWebSocket;
    let ws1: MockWebSocket;

    beforeEach(async () => {
      const payload = {
        roomId: 'room-combat',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      const req = new Request('http://localhost/api/room', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await room.fetchCreate(req);

      ws0 = new MockWebSocket();
      ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);

      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');
    });

    it('accepts FIRE command from active player (slot 0) and broadcasts SHOT', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      const fireMsg = {
        type: 'FIRE',
        actionId: crypto.randomUUID(),
        command: { angle: 45, power: 60, weaponId: 'MISSILE' as WeaponId },
      };

      await handleClientMessage.call(room, 0, JSON.stringify(fireMsg));

      const shotMsg0 = ws0.getAllMessages<{ type: string; slot: number; command: { angle: number } }>().find(
        (m) => m.type === 'SHOT'
      );
      const shotMsg1 = ws1.getAllMessages<{ type: string; slot: number; command: { angle: number } }>().find(
        (m) => m.type === 'SHOT'
      );

      expect(shotMsg0).toBeDefined();
      expect(shotMsg1).toBeDefined();
      expect(shotMsg0?.slot).toBe(0);
      expect(shotMsg0?.command.angle).toBe(45);
    });

    it('rejects an unversioned REQUEST_GAME_START without catch-up', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({ type: 'REQUEST_GAME_START' }),
      );
      const types = ws0.getAllMessages<{ type: string }>().map((message) => message.type);
      expect(types).toContain('GAME_START');
      expect(types).not.toContain('COMBAT_CATCH_UP_BEGIN');
      expect(types).toContain('PROTOCOL_MISMATCH');
      expect(ws0.closeCode).toBe(4402);
    });

    it('rejects FIRE without actionId', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'FIRE',
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        }),
      );
      const shot = ws0
        .getAllMessages<{ type: string; actionId?: string }>()
        .find((message) => message.type === 'SHOT');
      expect(shot).toBeUndefined();
      expect(ws0.getLastMessage<{ type: string }>()?.type).toBe('FIRE_REJECTED');
      expect(ws0.closeCode).toBeUndefined();
    });

    it.each([4, 5, 6, 7, 99])('closes unsupported numeric protocol version %i with 4402', async (receivedVersion) => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'REQUEST_GAME_START',
        protocolVersion: receivedVersion,
      }));
      expect(
        ws0.getAllMessages<{ type: string; requiredVersion?: number; receivedVersion?: number | null }>(),
      ).toContainEqual({
        type: 'PROTOCOL_MISMATCH',
        requiredVersion: ONLINE_PROTOCOL_VERSION,
        receivedVersion,
      });
      expect(ws0.closeCode).toBe(4402);
    });

    it('accepts REQUEST_GAME_START with the current protocol version and still sends catch-up', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      ws0.sent.length = 0;
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'REQUEST_GAME_START',
          protocolVersion: ONLINE_PROTOCOL_VERSION,
          roundNumber: 1,
          lastSeenShotId: 0,
          lastAppliedShopEpoch: 0,
        }),
      );
      expect(ws0.closeCode).toBeUndefined();
      const types = ws0.getAllMessages<{ type: string }>().map((m) => m.type);
      expect(types).toContain('COMBAT_CATCH_UP_BEGIN');
      expect(types).toContain('GAME_START');
    });

    it.each([
      {
        weaponId: 'MISSILE' as const,
        inventory: {},
        expectedStock: undefined,
        expectedWeapon: 'MISSILE' as const,
      },
      {
        weaponId: 'GRENADE' as const,
        inventory: { GRENADE: 2 },
        expectedStock: 1,
        expectedWeapon: 'GRENADE' as const,
      },
      {
        weaponId: 'NUKE' as const,
        inventory: { NUKE: 1 },
        expectedStock: 0,
        expectedWeapon: 'MISSILE' as const,
      },
      {
        weaponId: 'THERMONUCLEAR' as const,
        inventory: { THERMONUCLEAR: 1 },
        expectedStock: 0,
        expectedWeapon: 'MISSILE' as const,
      },
    ])('validates and consumes $weaponId atomically in executeFire', async ({
      weaponId,
      inventory,
      expectedStock,
      expectedWeapon,
    }) => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      const state = Reflect.get(room, 'state') as { players: Player[] };
      state.players[0].inventory = inventory;

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'FIRE',
        actionId: `fire-matrix-${weaponId}`,
        command: { angle: 45, power: 60, weaponId },
      }));

      expect(
        ws0.getAllMessages<ShotMessage>().find(
          (message) =>
            message.type === 'SHOT' && message.command.weaponId === weaponId,
        ),
      ).toBeDefined();
      expect(state.players[0].inventory[weaponId]).toBe(expectedStock);
      expect(state.players[0].tank.currentWeapon).toBe(expectedWeapon);
    });

    it.each([
      {
        weaponId: 'GRENADE' as const,
        inventory: {},
        reason: 'NO_AMMO',
      },
      {
        weaponId: 'NUKE' as const,
        inventory: { NUKE: 3 },
        reason: 'ILLEGAL_INVENTORY',
      },
    ])('rejects $weaponId with $reason without mutation', async ({
      weaponId,
      inventory,
      reason,
    }) => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      const state = Reflect.get(room, 'state') as { players: Player[] };
      state.players[0].inventory = inventory;
      const before = structuredClone(state.players[0]);

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'FIRE',
        actionId: `fire-rejected-${weaponId}`,
        command: { angle: 45, power: 60, weaponId },
      }));

      expect(state.players[0]).toEqual(before);
      expect(
        ws0.getAllMessages<{ type: string; reason?: string }>().find(
          (message) =>
            message.type === 'FIRE_REJECTED' && message.reason === reason,
        ),
      ).toBeDefined();
      expect(
        ws0.getAllMessages<{ type: string }>().find(
          (message) => message.type === 'SHOT',
        ),
      ).toBeUndefined();
    });

    it('consumes the last ammo once and keeps an accepted FIRE idempotent', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      const state = Reflect.get(room, 'state') as {
        players: Player[];
      };
      state.players[0].inventory = { GRENADE: 1 };
      state.players[0].tank.currentWeapon = 'GRENADE';
      const fire = {
        type: 'FIRE',
        actionId: 'stable-fire-action',
        command: { angle: 45, power: 60, weaponId: 'GRENADE' },
      };

      await handleClientMessage.call(room, 0, JSON.stringify(fire));
      await handleClientMessage.call(room, 0, JSON.stringify(fire));

      const shooterShots = ws0
        .getAllMessages<{ type: string; actionId?: string; shotId?: number }>()
        .filter((message) => message.type === 'SHOT' && message.actionId === fire.actionId);
      const observerShots = ws1
        .getAllMessages<{ type: string; actionId?: string }>()
        .filter((message) => message.type === 'SHOT' && message.actionId === fire.actionId);
      expect(shooterShots).toHaveLength(2);
      expect(observerShots).toHaveLength(1);
      expect(shooterShots[0].shotId).toBe(shooterShots[1].shotId);
      expect(state.players[0].inventory.GRENADE).toBe(0);
      expect(state.players[0].tank.currentWeapon).toBe('MISSILE');

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED',
        shotId: shooterShots[0].shotId,
        slot: 0,
        deadSlots: [false, false],
      }));
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, false]),
        shotId: shooterShots[0].shotId,
        authorityEpoch: 1,
        awards: [],
        deadSlots: [false, false],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));
      ws0.sent.length = 0;
      ws1.sent.length = 0;
      const currentPlayerIndex = (
        Reflect.get(room, 'state') as { currentPlayerIndex: number }
      ).currentPlayerIndex;

      await handleClientMessage.call(room, 0, JSON.stringify(fire));
      const retriedShots = ws0
        .getAllMessages<{ type: string; shotId?: number }>()
        .filter((message) => message.type === 'SHOT');
      expect(retriedShots).toHaveLength(1);
      expect(retriedShots[0].shotId).toBe(shooterShots[0].shotId);
      expect(
        ws1.getAllMessages<{ type: string }>().filter((message) => message.type === 'SHOT'),
      ).toHaveLength(0);
      expect(state.players[0].inventory.GRENADE).toBe(0);
      expect(
        (Reflect.get(room, 'state') as { currentPlayerIndex: number }).currentPlayerIndex,
      ).toBe(currentPlayerIndex);
    });

    it('isolates identical FIRE actionIds by slot', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      const actionId = 'shared-fire-action';

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'FIRE',
        actionId,
        command: { angle: 45, power: 60, weaponId: 'MISSILE' },
      }));
      const firstShot = ws0
        .getAllMessages<ShotMessage>()
        .find((message) => message.type === 'SHOT' && message.actionId === actionId);
      expect(firstShot).toBeDefined();

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED',
        shotId: firstShot?.shotId,
        slot: 0,
        deadSlots: [false, false],
      }));
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, false]),
        shotId: firstShot?.shotId,
        authorityEpoch: 1,
        awards: [],
        deadSlots: [false, false],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));

      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'FIRE',
        actionId,
        command: { angle: 135, power: 55, weaponId: 'MISSILE' },
      }));
      const secondShot = ws1
        .getAllMessages<ShotMessage>()
        .find(
          (message) =>
            message.type === 'SHOT' &&
            message.actionId === actionId &&
            message.slot === 1,
        );

      expect(secondShot).toBeDefined();
      expect(secondShot?.shotId).not.toBe(firstShot?.shotId);
      const state = Reflect.get(room, 'state') as {
        processedFireActionsBySlot: Record<number, Record<string, { result: ShotMessage }>>;
      };
      expect(state.processedFireActionsBySlot[0][actionId].result).toMatchObject({
        type: 'SHOT',
        slot: 0,
      });
      expect(state.processedFireActionsBySlot[1][actionId].result).toMatchObject({
        type: 'SHOT',
        slot: 1,
      });
    });

    it('migrates the legacy global FIRE index on cold start and persists only the per-slot format', async () => {
      const setup = createMockCtx();
      const initialRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(initialRoom, 'ctx', { value: setup.ctx, writable: true });
      await initialRoom.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'room-fire-migration',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }),
      );
      const claimMethod = Reflect.get(initialRoom, 'claimHumanSlot') as (
        slot: number,
        name: string,
      ) => Promise<void>;
      await claimMethod.call(initialRoom, 0, 'Alice');
      await claimMethod.call(initialRoom, 1, 'Bob');

      interface MigratingFireState {
        processedFireActionsBySlot?: Record<number, Record<string, unknown>>;
        processedFireActions?: Record<string, unknown>;
        lastFireResultBySlot?: Record<number, unknown>;
      }
      const persisted = structuredClone(
        setup.mockStorage.storageData.get('state'),
      ) as MigratingFireState;
      persisted.processedFireActions = {
        'legacy-accepted-action': {
          slot: 1,
          result: {
            type: 'SHOT', physicsSeed: 1, eventSequence: 4,
            actionId: 'legacy-accepted-action',
            shotId: 4,
            roundNumber: 1,
            shotNumberInRound: 4,
            isFirstShotOfRound: false,
            slot: 1,
            ownerId: 'player-2',
            command: { angle: 135, power: 50, weaponId: 'MISSILE' },
            weather: makeGustV4Weather(),
            weatherCycle: 1,
          },
        },
        'legacy-rejected-action': {
          slot: 1,
          result: {
            type: 'FIRE_REJECTED',
            actionId: 'legacy-rejected-action',
            reason: 'NO_AMMO',
            inventory: {},
            currentWeapon: 'MISSILE',
          },
        },
      };
      persisted.lastFireResultBySlot = {
        0: {
          type: 'SHOT',
          actionId: 'old-shot-result',
          shotId: 3,
          roundNumber: 1,
          shotNumberInRound: 3,
          isFirstShotOfRound: false,
          slot: 0,
          ownerId: 'player-1',
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        },
        1: {
          type: 'FIRE_REJECTED',
          actionId: 'last-rejected-action',
          reason: 'NOT_YOUR_TURN',
          inventory: {},
          currentWeapon: 'MISSILE',
        },
      };
      delete persisted.processedFireActionsBySlot;
      setup.mockStorage.storageData.set('state', persisted);

      const restoredRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restoredRoom, 'ctx', { value: setup.ctx, writable: true });
      const initialization = (
        setup.ctx as {
          blockConcurrencyWhile: ReturnType<typeof vi.fn>;
        }
      ).blockConcurrencyWhile.mock.results.at(-1)?.value;
      if (initialization instanceof Promise) await initialization;

      const restoredState = Reflect.get(restoredRoom, 'state') as MigratingFireState;
      expect(restoredState.processedFireActions).toBeUndefined();
      expect(
        restoredState.processedFireActionsBySlot?.[1]?.['legacy-accepted-action'],
      ).toBeDefined();
      expect(
        restoredState.processedFireActionsBySlot?.[1]?.['legacy-rejected-action'],
      ).toBeUndefined();
      expect(restoredState.lastFireResultBySlot?.[0]).toBeUndefined();
      expect(restoredState.lastFireResultBySlot?.[1]).toMatchObject({
        type: 'FIRE_REJECTED',
        actionId: 'last-rejected-action',
      });
      const rePersisted = setup.mockStorage.storageData.get(
        'state',
      ) as MigratingFireState;
      expect(rePersisted.processedFireActions).toBeUndefined();
      expect(rePersisted.processedFireActionsBySlot).toBeUndefined();
      const storage = setup.ctx as { storage: { list: (o: { prefix: string }) => Promise<Map<string, { kind: string }>> } };
      const entries = await storage.storage.list({ prefix: "combat:" });
      expect([...entries.values()].some((entry) => entry.kind === "fire")).toBe(true);
    });

    it('rejects FIRE command from inactive player (slot 1 while turn is slot 0)', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      const fireMsg = {
        type: 'FIRE',
        actionId: crypto.randomUUID(),
        command: { angle: 45, power: 60, weaponId: 'MISSILE' as WeaponId },
      };

      // Player 1 tries to fire on Player 0's turn
      await handleClientMessage.call(room, 1, JSON.stringify(fireMsg));

      const shotMsg = ws0.getAllMessages<{ type: string }>().find((m) => m.type === 'SHOT');
      expect(shotMsg).toBeUndefined();
    });

    it('keeps only the latest FIRE rejection per slot', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      const command = { angle: 45, power: 60, weaponId: 'MISSILE' };

      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'FIRE',
        actionId: 'rejected-fire-1',
        command,
      }));
      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'FIRE',
        actionId: 'rejected-fire-2',
        command,
      }));

      const state = Reflect.get(room, 'state') as {
        processedFireActionsBySlot: Record<number, Record<string, unknown>>;
        lastFireResultBySlot: Record<number, { actionId?: string; reason: string }>;
      };
      expect(Object.keys(state.processedFireActionsBySlot[1] ?? {})).toHaveLength(0);
      expect(state.lastFireResultBySlot[1]).toMatchObject({
        actionId: 'rejected-fire-2',
        reason: 'NOT_YOUR_TURN',
      });

      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'FIRE',
        actionId: 'rejected-fire-2',
        command,
      }));
      expect(
        ws1
          .getAllMessages<{ type: string; actionId?: string }>()
          .filter(
            (message) =>
              message.type === 'FIRE_REJECTED' &&
              message.actionId === 'rejected-fire-2',
          ),
      ).toHaveLength(2);

      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'FIRE',
        actionId: 'x'.repeat(65),
        command,
      }));
      expect(state.lastFireResultBySlot[1].actionId).toBe('rejected-fire-2');
      expect(
        ws1.getLastMessage<{ type: string; actionId?: string; reason?: string }>(),
      ).toMatchObject({ type: 'FIRE_REJECTED', reason: 'MALFORMED' });
      expect(
        ws1.getLastMessage<{ actionId?: string }>()?.actionId,
      ).toBeUndefined();
    });

    it('lets a refreshed shooter settle the active shot without consuming ammo twice', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      const state = Reflect.get(room, 'state') as {
        players: Player[];
        activeShot: { shotId: number; shooterSettled: boolean } | null;
        currentPlayerIndex: number;
      };
      state.players[0].inventory = { GRENADE: 1 };
      state.players[0].tank.currentWeapon = 'GRENADE';

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'FIRE',
        actionId: 'refresh-mid-shot',
        command: { angle: 45, power: 60, weaponId: 'GRENADE' },
      }));
      const shot = ws0
        .getAllMessages<ShotMessage>()
        .find(
          (message) =>
            message.type === 'SHOT' && message.actionId === 'refresh-mid-shot',
        );
      expect(shot).toBeDefined();
      expect(state.players[0].inventory.GRENADE).toBe(0);

      ws0.sent.length = 0;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'REQUEST_GAME_START',
        protocolVersion: ONLINE_PROTOCOL_VERSION,
        roundNumber: 1,
        lastSeenShotId: shot?.shotId,
        lastAppliedShopEpoch: 0,
      }));
      const catchUp = catchUpSnapshot(ws0);
      expect(catchUp?.activeShotId).toBe(shot?.shotId);
      expect(catchUp?.events.filter((e) => e.type === "SHOT").map((e) => e.shotId)).toContain(shot?.shotId);
      expect(state.players[0].inventory.GRENADE).toBe(0);

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED',
        shotId: shot?.shotId,
        slot: 0,
        deadSlots: [false, false],
      }));
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, false]),
        shotId: shot?.shotId,
        authorityEpoch: 1,
        awards: [],
        deadSlots: [false, false],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));

      expect(state.activeShot).toBeNull();
      expect(state.currentPlayerIndex).toBe(1);
      expect(state.players[0].inventory.GRENADE).toBe(0);
    });

    it('advances turn to slot 1 after receiving SHOT_SETTLED from shooting slot 0', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      // 1. Slot 0 fires
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'FIRE',
          actionId: crypto.randomUUID(),
          command: { angle: 50, power: 70, weaponId: 'MISSILE' },
        })
      );

      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((m) => m.type === 'SHOT');
      expect(shot).toBeDefined();
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED', shotId: shot?.shotId, slot: 0, deadSlots: [false, false],
      }));
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, false]),
        shotId: shot?.shotId,
        authorityEpoch: 1,
        awards: [],
        deadSlots: [false, false],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));

      const stateUpdate = ws0.getAllMessages<{ type: string; currentPlayerIndex: number }>().find(
        (m) => m.type === 'STATE_UPDATE',
      );

      expect(stateUpdate).toBeDefined();
      expect(stateUpdate?.currentPlayerIndex).toBe(1);

      const roomState = Reflect.get(room, 'state') as { currentPlayerIndex: number };
      expect(roomState.currentPlayerIndex).toBe(1);
    });

    it('rejects FIRE intent sent by earnings authority during an AI turn', async () => {
      const setup = createMockCtx();
      const aiRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(aiRoom, 'ctx', { value: setup.ctx, writable: true });
      await aiRoom.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'room-ai-fire-guard',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'ai', aiProfile: 'v4-smart' }],
            origin: 'http://localhost:5173',
          }),
        }),
      );
      const wsHuman = new MockWebSocket();
      const internalSockets = Reflect.get(aiRoom, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, wsHuman as unknown as WebSocket);

      const claimMethod = Reflect.get(aiRoom, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(aiRoom, 0, 'Alice');

      const handleClientMessage = Reflect.get(aiRoom, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;

      // 1. Human (slot 0) fires and settles their shot to pass turn to AI (slot 1)
      await handleClientMessage.call(
        aiRoom,
        0,
        JSON.stringify({
          type: 'FIRE',
          actionId: 'human-fire-1',
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        }),
      );
      const shot = wsHuman.getAllMessages<{ type: string; shotId: number }>().find((m) => m.type === 'SHOT');
      await handleClientMessage.call(
        aiRoom,
        0,
        JSON.stringify({
          type: 'SHOT_SETTLED',
          shotId: shot?.shotId,
          slot: 0,
          deadSlots: [false, false],
        }),
      );
      await handleClientMessage.call(
        aiRoom,
        0,
        JSON.stringify({
          type: 'SHOT_EARNINGS', players: reportPlayers(aiRoom, [false, false]),
          shotId: shot?.shotId,
          authorityEpoch: 1,
          awards: [],
          deadSlots: [false, false],
          directHitVictimIds: [],
          roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
        }),
      );

      const aiState = Reflect.get(aiRoom, 'state') as { currentPlayerIndex: number; earningsAuthoritySlot: number; players: Player[] };
      expect(aiState.currentPlayerIndex).toBe(1);
      expect(aiState.earningsAuthoritySlot).toBe(0);

      // 2. Human tries to fire on AI's turn (slot 1) using NUKE
      aiState.players[1].inventory = { NUKE: 1 };
      wsHuman.sent.length = 0;
      await handleClientMessage.call(
        aiRoom,
        0,
        JSON.stringify({
          type: 'FIRE',
          actionId: 'spoofed-ai-fire',
          command: { angle: 30, power: 80, weaponId: 'NUKE' },
        }),
      );

      const rejection = wsHuman
        .getAllMessages<{ type: string; reason?: string; actionId?: string }>()
        .find((m) => m.type === 'FIRE_REJECTED');
      expect(rejection).toBeDefined();
      expect(rejection?.reason).toBe('NOT_YOUR_TURN');
      expect(rejection?.actionId).toBe('spoofed-ai-fire');
      expect(aiState.players[1].inventory.NUKE).toBe(1);
    });
  });

  describe('Parallel Shop Synchronization', () => {
    let ws0: MockWebSocket;
    let ws1: MockWebSocket;

    beforeEach(async () => {
      const payload = {
        roomId: 'room-shop',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      const req = new Request('http://localhost/api/room', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await room.fetchCreate(req);

      ws0 = new MockWebSocket();
      ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);

      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');
      const state = Reflect.get(room, 'state') as { roundEnded: boolean };
      state.roundEnded = true;
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_ENTER',
        roundNumber: 1,
      }));
    });

    it('keeps reinforcement isolated by slot and honors duplicate, cancelled and stale actions', async () => {
      const state = Reflect.get(room, 'state') as { players: Player[] };
      state.players[0].money = 420;
      state.players[1].money = 420;
      const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
      const buy = { type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'shield-buy', equipmentId: 'REINFORCED_SHIELD', delta: 1 };
      const send = (slot: number, msg: object) => handle.call(room, slot, JSON.stringify(msg));
      await send(0, { ...buy, shopEpoch: 0, actionId: 'shield-stale' });
      expect(ws0.getLastMessage()).toMatchObject({ reason: 'STALE_SHOP_EPOCH' });
      await send(0, buy);
      await send(0, buy);
      const purchase = { type: 'SHOP_STATE', purchasesByPlayerId: { 'player-1': { REINFORCED_SHIELD: 1 } }, players: [
        expect.objectContaining({ money: 0, reinforcedShieldPending: true, tank: expect.objectContaining({ shield: 40 }) }),
        expect.objectContaining({ money: 420 }),
      ] };
      expect(ws0.getLastMessage()).toMatchObject(purchase);
      expect(ws1.getLastMessage()).toMatchObject(purchase);
      const cancel = { ...buy, delta: -1, actionId: 'shield-cancel' };
      await send(0, cancel);
      await send(0, cancel);
      await send(0, { ...buy, actionId: 'shield-rebuy' });
      expect(ws0.getLastMessage()).toMatchObject({ reason: 'PURCHASE_LIMIT' });
      await send(1, buy);
      await send(0, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'shield-ready-0' });
      await send(1, { type: 'SHOP_READY', shopEpoch: 1, actionId: 'shield-ready-1' });
      for (const socket of [ws0, ws1]) {
        const finish = socket.getAllMessages<{ type: string }>().find(msg => msg.type === 'SHOP_FINISH');
        expect(finish).toMatchObject({ nextRoundNumber: 2, players: [
          expect.objectContaining({ money: 420, tank: expect.objectContaining({ shield: 40, maxShield: 40 }) }),
          expect.objectContaining({ money: 0, tank: expect.objectContaining({ shield: 160, maxShield: 40 }) }),
        ] });
      }
      expect(state.players.every(player => player.reinforcedShieldPending === undefined)).toBe(true);
    });

    it('synchronizes SHOP_BUY_SELL without clobbering other players', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      // Slot 0 purchases a grenade; no client-owned roster is accepted.
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOP_BUY_SELL',
          shopEpoch: 1,
          actionId: 'shop-buy-1',
          weaponId: 'GRENADE',
          delta: 1,
        })
      );

      const buyMsg = ws1.getAllMessages<{
        type: string;
        players: Array<{ id: string; money: number }>;
        acknowledgedAction?: { slot: number; actionId: string };
      }>().find(
        (m) => m.type === 'SHOP_STATE' && m.players.some((player) => player.money === 175)
      );

      expect(buyMsg).toBeDefined();
      expect(buyMsg?.players.find((p) => p.id === 'player-1')?.money).toBe(175);
      expect(buyMsg?.acknowledgedAction).toEqual({
        slot: 0,
        actionId: 'shop-buy-1',
      });
    });

    it('rejects legacy shop actions without changing authoritative players', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      const state = Reflect.get(room, 'state') as {
        players: Player[];
        shopSession: { readySlots: number[] } | null;
      };
      const authoritative = state.players[0];
      const legacySnapshot = {
        ...authoritative,
        name: 'Nom falsifié ignoré',
        money: authoritative.money - 75,
        inventory: {
          ...authoritative.inventory,
          GRENADE: (authoritative.inventory.GRENADE ?? 0) + 1,
        },
        tank: {
          ...authoritative.tank,
          health: 9_999,
        },
      };

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL',
        slot: 0,
        player: legacySnapshot,
      }));

      expect(state.players[0]).toEqual(authoritative);
      expect(state.players[0].name).toBe(authoritative.name);
      expect(state.players[0].tank.health).toBe(authoritative.tank.health);

      const moneyAfterValidTransaction = state.players[0].money;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL',
        slot: 0,
        player: {
          ...state.players[0],
          money: 999_999,
        },
      }));
      expect(state.players[0].money).toBe(moneyAfterValidTransaction);
      expect(
        ws0.getAllMessages<{ type: string; reason?: string }>().find(
          (message) =>
            message.type === 'SHOP_REJECTED' && message.reason === 'MALFORMED',
        ),
      ).toBeDefined();

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_READY',
        players: state.players,
      }));
      expect(state.shopSession?.readySlots).not.toContain(0);

      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'SHOP_ADVANCE',
        nextIndex: 0,
      }));
      expect(state.shopSession).not.toBeNull();
      expect(ws0.closeCode).toBeUndefined();
    });

    it('does not persist malformed BUY_SELL while keeping READY idempotent', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      const actionId = 'shared-shop-kind-action';

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId,
        delta: 1,
      }));
      expect(
        ws0
          .getAllMessages<{ type: string; actionId?: string; reason?: string }>()
          .find(
            (message) =>
              message.type === 'SHOP_REJECTED' && message.actionId === actionId,
          ),
      ).toMatchObject({ reason: 'MALFORMED' });

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_READY',
        shopEpoch: 1,
        actionId,
      }));

      const state = Reflect.get(room, 'state') as {
        shopSession: { readySlots: number[] } | null;
        processedShopActions: Record<string, unknown>;
      };
      expect(state.shopSession?.readySlots).toContain(0);
      expect(state.processedShopActions).not.toHaveProperty(`BUY_SELL:0:${actionId}`);
      expect(state.processedShopActions).toHaveProperty(`READY:0:${actionId}`);
    });

    it('replays the 33rd rejection after restart even when stock becomes available', async () => {
      const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
      const send = (target: GameRoom, actionId: string, delta: 1 | -1) => handle.call(target, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId, weaponId: 'GRENADE', delta,
      }));
      const state = room.getRoster()!;
      state.players[0].inventory.GRENADE = 0;
      state.players[0].money = 1000;
      for (let attempt = 1; attempt <= 33; attempt++) {
        await send(room, `sale-${attempt}`, -1);
      }
      const rejection = { type: 'SHOP_REJECTED', actionId: 'sale-33', reason: 'NO_STOCK' };
      expect(ws0.getLastMessage()).toMatchObject(rejection);
      await send(room, 'buy-stock', 1);
      expect(state.players[0].inventory.GRENADE).toBe(1);
      const { money } = state.players[0];
      const { economicRevision } = state;

      const restored = new GameRoom(mockCtx as DurableObjectState, {});
      Object.defineProperty(restored, 'ctx', { value: mockCtx });
      await (mockCtx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
      const restoredSocket = new MockWebSocket();
      (Reflect.get(restored, 'sockets') as Map<number, MockWebSocket>).set(0, restoredSocket);
      await send(restored, 'sale-33', -1);
      expect(restoredSocket.getLastMessage()).toMatchObject(rejection);
      expect(restored.getRoster()!.players[0]).toMatchObject({ money, inventory: { GRENADE: 1 } });
      expect(restored.getRoster()!.economicRevision).toBe(economicRevision);
      await send(restored, 'new-sale', -1);
      expect(restoredSocket.getLastMessage()).toMatchObject({ type: 'SHOP_STATE', acknowledgedAction: { slot: 0, actionId: 'new-sale' } });
      expect(restored.getRoster()!.players[0].inventory.GRENADE).toBe(0);
    });

    it('applies parallel purchases and retries each action exactly once', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      const buy0 = {
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId: 'parallel-buy-0',
        weaponId: 'GRENADE',
        delta: 1,
      };
      const buy1 = {
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId: 'parallel-buy-1',
        weaponId: 'DRILLER',
        delta: 1,
      };

      await handleClientMessage.call(room, 0, JSON.stringify(buy0));
      await handleClientMessage.call(room, 1, JSON.stringify(buy1));
      await handleClientMessage.call(room, 0, JSON.stringify(buy0));

      const state = Reflect.get(room, 'state') as { players: Player[] };
      expect(state.players[0]).toMatchObject({
        money: 175,
        inventory: { GRENADE: 3 },
      });
      expect(state.players[1]).toMatchObject({
        money: 160,
        inventory: { DRILLER: 1 },
      });
    });

    it('returns up-to-date SHOP_STATE on SHOP_BUY_SELL retry when intermediate purchases occurred', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;

      // 1. Slot 0 buys GRENADE
      const buy0 = {
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId: 'action-buy-alice',
        weaponId: 'GRENADE',
        delta: 1,
      };
      await handleClientMessage.call(room, 0, JSON.stringify(buy0));

      // 2. Slot 1 buys DRILLER
      const buy1 = {
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId: 'action-buy-bob',
        weaponId: 'DRILLER',
        delta: 1,
      };
      await handleClientMessage.call(room, 1, JSON.stringify(buy1));

      // 3. Slot 0 retries their initial buy0
      ws0.sent.length = 0;
      await handleClientMessage.call(room, 0, JSON.stringify(buy0));

      const responses = ws0.getAllMessages<{
        type: string;
        players?: Array<{ id: string; money: number; inventory: Record<string, number> }>;
      }>();
      const retryState = responses.find((m) => m.type === 'SHOP_STATE');
      expect(retryState).toBeDefined();

      // The retry must contain Bob's purchase (money 160, driller 1), not a stale snapshot from before Bob bought!
      const bobInRetry = retryState?.players?.find((p) => p.id === 'player-2');
      expect(bobInRetry?.money).toBe(160);
      expect(bobInRetry?.inventory?.DRILLER).toBe(1);
    });

    it('distinguishes composite idempotency keys across action kinds and slots', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;

      const sharedActionId = 'shared-action-123';

      // 1. Slot 0 executes a BUY_SELL with sharedActionId
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOP_BUY_SELL',
          shopEpoch: 1,
          actionId: sharedActionId,
          weaponId: 'GRENADE',
          delta: 1,
        }),
      );

      // 2. Slot 0 executes a SHOP_READY with the same sharedActionId — must be treated as READY, not as a duplicate BUY_SELL
      ws0.sent.length = 0;
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOP_READY',
          shopEpoch: 1,
          actionId: sharedActionId,
        }),
      );

      const state = Reflect.get(room, 'state') as {
        shopSession: { readySlots: number[] } | null;
      };
      expect(state.shopSession?.readySlots).toContain(0);

      // 3. Slot 1 attempts to use the same actionId on BUY_SELL from another slot — must be processed or isolated per slot
      await handleClientMessage.call(
        room,
        1,
        JSON.stringify({
          type: 'SHOP_BUY_SELL',
          shopEpoch: 1,
          actionId: sharedActionId,
          weaponId: 'DRILLER',
          delta: 1,
        }),
      );

      const stateAfter = Reflect.get(room, 'state') as { players: Player[] };
      expect(stateAfter.players[1].inventory.DRILLER).toBe(1);
    });

    it('rejects a stale shop epoch without mutating the roster', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      const state = Reflect.get(room, 'state') as { players: Player[] };
      const before = state.players[0].money;

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL',
        shopEpoch: 0,
        actionId: 'stale-buy',
        weaponId: 'GRENADE',
        delta: 1,
      }));

      expect(state.players[0].money).toBe(before);
      expect(
        ws0.getAllMessages<{ type: string; reason?: string }>().find(
          (message) =>
            message.type === 'SHOP_REJECTED' &&
            message.reason === 'STALE_SHOP_EPOCH',
        ),
      ).toBeDefined();
    });

    it('normalizes and shops for AI exactly once when the session opens', async () => {
      const setup = createMockCtx();
      const aiRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(aiRoom, 'ctx', { value: setup.ctx, writable: true });
      await aiRoom.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'room-ai-shop-once',
            numPlayers: 2,
            slotConfigs: [
              { type: 'human' },
              { type: 'ai', aiProfile: 'v4-smart' },
            ],
            origin: 'http://localhost:5173',
          }),
        }),
      );
      const socket = new MockWebSocket();
      const sockets = Reflect.get(aiRoom, 'sockets') as Map<number, WebSocket>;
      sockets.set(0, socket as unknown as WebSocket);
      const claim = Reflect.get(aiRoom, 'claimHumanSlot') as (
        slot: number,
        name: string,
      ) => Promise<void>;
      await claim.call(aiRoom, 0, 'Alice');
      const state = Reflect.get(aiRoom, 'state') as {
        shopEpoch: number;
        roundEnded: boolean;
        players: Player[];
        shopSession: {
          shopEpoch: number;
          purchasesByPlayerId: Record<string, Record<string, number>>;
        } | null;
      };
      state.roundEnded = true;
      state.players[1].money = 1_000;
      state.players[1].inventory = { NUKE: 9 };
      const expectedAutoBuy = autoBuyForAI(
        normalizeInventoryAtShopOpen(state.players[1]),
        2,
        {},
      );
      const handle = Reflect.get(aiRoom, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;

      await handle.call(aiRoom, 0, JSON.stringify({
        type: 'SHOP_ENTER',
        roundNumber: 1,
      }));
      expect(state.players[1]).toEqual(expectedAutoBuy.player);
      expect(state.shopSession?.purchasesByPlayerId).toEqual(
        expectedAutoBuy.counters,
      );
      const afterFirst = {
        shopEpoch: state.shopEpoch,
        sessionEpoch: state.shopSession?.shopEpoch,
        money: state.players[1].money,
        inventory: { ...state.players[1].inventory },
        counters: JSON.stringify(state.shopSession?.purchasesByPlayerId ?? {}),
      };
      await handle.call(aiRoom, 0, JSON.stringify({
        type: 'SHOP_ENTER',
        roundNumber: 1,
      }));

      expect(state.shopEpoch).toBe(afterFirst.shopEpoch);
      expect(state.shopSession?.shopEpoch).toBe(afterFirst.sessionEpoch);
      expect(state.players[1].money).toBe(afterFirst.money);
      expect(state.players[1].inventory).toEqual(afterFirst.inventory);
      expect(JSON.stringify(state.shopSession?.purchasesByPlayerId ?? {})).toBe(
        afterFirst.counters,
      );
      expect(state.players[1].inventory.NUKE).toBeLessThanOrEqual(2);

      const restoredRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restoredRoom, 'ctx', {
        value: setup.ctx,
        writable: true,
      });
      await Promise.resolve();
      await Promise.resolve();
      const restoredState = Reflect.get(restoredRoom, 'state') as typeof state;
      const restoredHandle = Reflect.get(
        restoredRoom,
        'handleClientMessage',
      ) as (slot: number, raw: string) => Promise<void>;

      await restoredHandle.call(restoredRoom, 0, JSON.stringify({
        type: 'SHOP_ENTER',
        roundNumber: 1,
      }));

      expect(restoredState.shopEpoch).toBe(afterFirst.shopEpoch);
      expect(restoredState.players[1].money).toBe(afterFirst.money);
      expect(restoredState.players[1].inventory).toEqual(afterFirst.inventory);
      expect(
        JSON.stringify(restoredState.shopSession?.purchasesByPlayerId ?? {}),
      ).toBe(afterFirst.counters);
    });

    it.each(['v1-random', 'v2-heuristic'] as const)(
      'rolls occasional nuclears at most once per shop epoch for %s across repeat SHOP_ENTER and GameRoom restore when rolls fail',
      async (aiProfile) => {
        const previousRng: RNG = getRNG();
        try {
          const rolls = [0.1, 0.05];
          let index = 0;
          let drawCount = 0;
          setRNG({
            next() {
              drawCount++;
              return rolls[index++] ?? 0.99;
            },
          });

          const setup = createMockCtx();
          const aiRoom = new GameRoom(setup.ctx as DurableObjectState, {});
          Object.defineProperty(aiRoom, 'ctx', { value: setup.ctx, writable: true });
          await aiRoom.fetchCreate(
            new Request('http://localhost/api/room', {
              method: 'POST',
              body: JSON.stringify({
                roomId: `room-ai-occasional-fail-${aiProfile}`,
                numPlayers: 2,
                slotConfigs: [
                  { type: 'human' },
                  { type: 'ai', aiProfile },
                ],
                origin: 'http://localhost:5173',
              }),
            }),
          );
          const socket = new MockWebSocket();
          const sockets = Reflect.get(aiRoom, 'sockets') as Map<number, WebSocket>;
          sockets.set(0, socket as unknown as WebSocket);
          const claim = Reflect.get(aiRoom, 'claimHumanSlot') as (
            slot: number,
            name: string,
          ) => Promise<void>;
          await claim.call(aiRoom, 0, 'Alice');

          const state = Reflect.get(aiRoom, 'state') as {
            shopEpoch: number;
            roundEnded: boolean;
            players: Player[];
            shopSession: {
              shopEpoch: number;
              purchasesByPlayerId: Record<string, Record<string, number>>;
            } | null;
          };
          state.roundEnded = true;
          state.players[1].money = 5_000;
          state.players[1].inventory = {};
          const handle = Reflect.get(aiRoom, 'handleClientMessage') as (
            slot: number,
            raw: string,
          ) => Promise<void>;

          await handle.call(
            aiRoom,
            0,
            JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }),
          );

          expect(drawCount).toBe(2);
          const expectedOrdinaryInventory =
            aiProfile === 'v1-random'
              ? { GRENADE: 1, CLUSTER: 1 }
              : { GRENADE: 6, CLUSTER: 6, DRILLER: 2, BULLDOZER: 2 };
          const expectedMoneyAfter =
            aiProfile === 'v1-random'
              ? 5_000 - (75 + 135 + 420)
              : 5_000 - (6 * 75 + 6 * 135 + 2 * 90 + 2 * 150 + 420);
          expect(state.players[1].inventory).toEqual(expectedOrdinaryInventory);
          expect(state.players[1].money).toBe(expectedMoneyAfter);
          expect(state.players[1].tank.currentWeapon).toBe('MISSILE');

          // Changer le RNG vers des tirages gagnants ne doit rien déclencher au RESUME ni après restauration
          setRNG({
            next() {
              drawCount++;
              return 0.01;
            },
          });

          await handle.call(
            aiRoom,
            0,
            JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }),
          );
          expect(drawCount).toBe(2);
          expect(state.players[1].inventory).toEqual(expectedOrdinaryInventory);
          expect(state.players[1].money).toBe(expectedMoneyAfter);

          const restoredRoom = new GameRoom(setup.ctx as DurableObjectState, {});
          Object.defineProperty(restoredRoom, 'ctx', {
            value: setup.ctx,
            writable: true,
          });
          await Promise.resolve();
          await Promise.resolve();
          const restoredState = Reflect.get(restoredRoom, 'state') as typeof state;
          const restoredHandle = Reflect.get(
            restoredRoom,
            'handleClientMessage',
          ) as (slot: number, raw: string) => Promise<void>;

          await restoredHandle.call(
            restoredRoom,
            0,
            JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }),
          );
          expect(drawCount).toBe(2);
          expect(restoredState.players[1].inventory).toEqual(
            expectedOrdinaryInventory,
          );
          expect(restoredState.players[1].money).toBe(expectedMoneyAfter);
        } finally {
          setRNG(previousRng);
        }
      },
    );

    it.each(['v1-random', 'v2-heuristic'] as const)(
      'persists and broadcasts occasional NUKE and THERMONUCLEAR purchases once for %s when rolls succeed',
      async (aiProfile) => {
        const previousRng: RNG = getRNG();
        try {
          const rolls = [0.09, 0.04];
          let index = 0;
          let drawCount = 0;
          setRNG({
            next() {
              drawCount++;
              return rolls[index++] ?? 0.99;
            },
          });

          const setup = createMockCtx();
          const aiRoom = new GameRoom(setup.ctx as DurableObjectState, {});
          Object.defineProperty(aiRoom, 'ctx', { value: setup.ctx, writable: true });
          await aiRoom.fetchCreate(
            new Request('http://localhost/api/room', {
              method: 'POST',
              body: JSON.stringify({
                roomId: `room-ai-occasional-win-${aiProfile}`,
                numPlayers: 2,
                slotConfigs: [
                  { type: 'human' },
                  { type: 'ai', aiProfile },
                ],
                origin: 'http://localhost:5173',
              }),
            }),
          );
          const socket = new MockWebSocket();
          const sockets = Reflect.get(aiRoom, 'sockets') as Map<number, WebSocket>;
          sockets.set(0, socket as unknown as WebSocket);
          const claim = Reflect.get(aiRoom, 'claimHumanSlot') as (
            slot: number,
            name: string,
          ) => Promise<void>;
          await claim.call(aiRoom, 0, 'Alice');

          const state = Reflect.get(aiRoom, 'state') as {
            roundEnded: boolean;
            players: Player[];
            shopSession: {
              purchasesByPlayerId: Record<string, Record<string, number>>;
            } | null;
          };
          state.roundEnded = true;
          state.players[1].money = 5_000;
          state.players[1].inventory = {};
          const handle = Reflect.get(aiRoom, 'handleClientMessage') as (
            slot: number,
            raw: string,
          ) => Promise<void>;

          socket.sent.length = 0;
          await handle.call(
            aiRoom,
            0,
            JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }),
          );

          const expectedInventory =
            aiProfile === 'v1-random'
              ? { GRENADE: 1, CLUSTER: 1, NUKE: 1, THERMONUCLEAR: 1 }
              : {
                  GRENADE: 6,
                  CLUSTER: 6,
                  DRILLER: 2,
                  BULLDOZER: 2,
                  NUKE: 1,
                  THERMONUCLEAR: 1,
                };
          const expectedMoneyAfter =
            aiProfile === 'v1-random'
              ? 5_000 - (75 + 135 + 420 + 2_500 + 420)
              : 5_000 - (6 * 75 + 6 * 135 + 2 * 90 + 2 * 150 + 420 + 2_500);

          expect(drawCount).toBe(2);
          expect(state.players[1].inventory).toEqual(expectedInventory);
          expect(state.players[1].money).toBe(expectedMoneyAfter);
          expect(state.players[1].tank.currentWeapon).toBe('MISSILE');
          expect(
            state.shopSession?.purchasesByPlayerId[state.players[1].id],
          ).toEqual(aiProfile === 'v1-random' ? { ...expectedInventory, REINFORCED_SHIELD: 1 } : expectedInventory);

          const shopStateMsg = socket
            .getAllMessages<ShopStateMessage>()
            .find((m) => m.type === 'SHOP_STATE');
          expect(shopStateMsg?.players[1].inventory).toEqual(expectedInventory);
          expect(shopStateMsg?.players[1].money).toBe(expectedMoneyAfter);

          await handle.call(
            aiRoom,
            0,
            JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }),
          );
          expect(drawCount).toBe(2);
        } finally {
          setRNG(previousRng);
        }
      },
    );

    it('broadcasts SHOP_FINISH only when all human slots have sent SHOP_READY', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      // Player 0 is ready
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOP_READY',
          shopEpoch: 1,
          actionId: 'ready-0',
        })
      );

      let shopFinish = ws0.getAllMessages<{ type: string }>().find((m) => m.type === 'SHOP_FINISH');
      expect(shopFinish).toBeUndefined(); // Player 1 is not ready yet

      // Player 1 is ready
      await handleClientMessage.call(
        room,
        1,
        JSON.stringify({
          type: 'SHOP_READY',
          shopEpoch: 1,
          actionId: 'ready-1',
        })
      );

      shopFinish = ws0.getAllMessages<{ type: string }>().find((m) => m.type === 'SHOP_FINISH');
      expect(shopFinish).toBeDefined();
      const persistedAfterFinish = Reflect.get(room, 'state') as {
        roundEnded: boolean;
        processedShopActions: Record<string, unknown>;
      };
      expect(Object.keys(persistedAfterFinish.processedShopActions)).toEqual([
        'READY:0:ready-0',
        'READY:1:ready-1',
      ]);

      ws0.sent.length = 0;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'REQUEST_GAME_START',
        protocolVersion: ONLINE_PROTOCOL_VERSION,
        roundNumber: 2,
        lastSeenShotId: 0,
        lastAppliedShopEpoch: 0,
      }));
      const catchUpTypes = ws0
        .getAllMessages<{ type: string }>()
        .map((message) => message.type);
      expect(catchUpTypes).toContain('COMBAT_CATCH_UP_BEGIN');
      expect(catchUpTypes).toContain('SHOP_FINISH');
      expect(catchUpTypes.indexOf('COMBAT_CATCH_UP_END')).toBeLessThan(
        catchUpTypes.indexOf('SHOP_FINISH'),
      );

      ws1.sent.length = 0;
      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'SHOP_READY',
        shopEpoch: 1,
        actionId: 'ready-1',
      }));
      expect(
        ws1.getAllMessages<{ type: string; shopEpoch?: number }>().find(
          (message) =>
            message.type === 'SHOP_FINISH' && message.shopEpoch === 1,
        ),
      ).toBeDefined();

      ws0.sent.length = 0;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId: 'buy-after-close',
        weaponId: 'GRENADE',
        delta: 1,
      }));
      expect(
        ws0.getAllMessages<{ type: string; reason?: string }>().find(
          (message) =>
            message.type === 'SHOP_REJECTED' && message.reason === 'SHOP_CLOSED',
        ),
      ).toBeDefined();

      persistedAfterFinish.roundEnded = true;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_ENTER',
        roundNumber: 2,
      }));
      expect(persistedAfterFinish.processedShopActions).toEqual({});
    });

    it('advances turn to slot 1 in round 2 when slot 1 died in round 1 and respawned', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      // 1. Simulate Round 1 ending with Slot 1 dead
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'ROUND_END',
          roundWinnerId: 'player-1',
          isDraw: false,
          players: [
            {
              id: 'player-1',
              name: 'Alice',
              isHuman: true,
              money: 300,
              inventory: {},
              tank: {
                id: 'tank-1',
                position: { x: 80, y: 280 },
                angle: 45,
                power: 50,
                health: 100,
                maxHealth: 100,
                shield: 40,
                maxShield: 40,
                isDead: false,
                color: '#5555FF',
                currentWeapon: 'MISSILE',
              },
            },
            {
              id: 'player-2',
              name: 'Bob',
              isHuman: true,
              money: 100,
              inventory: {},
              tank: {
                id: 'tank-2',
                position: { x: 600, y: 280 },
                angle: 135,
                power: 50,
                health: 0,
                maxHealth: 100,
                shield: 0,
                maxShield: 40,
                isDead: true,
                color: '#FF5555',
                currentWeapon: 'MISSILE',
              },
            },
          ],
        })
      );

      // 2. Both players ready up in shop (Round 2 starts)
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_READY', shopEpoch: 1, actionId: 'round-two-ready-0',
      }));
      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'SHOP_READY', shopEpoch: 1, actionId: 'round-two-ready-1',
      }));

      // 3. Slot 0 fires in Round 2
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'FIRE',
          actionId: crypto.randomUUID(),
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        })
      );

      const roundTwoShot = ws0.getAllMessages<{ type: string; shotId: number }>().filter((m) => m.type === 'SHOT').pop();
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOT_SETTLED',
          shotId: roundTwoShot?.shotId,
          slot: 0,
          deadSlots: [false, false],
        })
      );
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, false]), shotId: roundTwoShot?.shotId, authorityEpoch: 1,
        awards: [], deadSlots: [false, false],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));

      // 5. Turn MUST advance to slot 1 (Player 2), NOT remain stuck on slot 0!
      const lastStateUpdate = ws0
        .getAllMessages<{ type: string; currentPlayerIndex: number }>()
        .filter((m) => m.type === 'STATE_UPDATE')
        .pop();

      expect(lastStateUpdate?.currentPlayerIndex).toBe(1);
    });
  });

  describe('Security and edge cases', () => {
    async function startSecurityRoom(): Promise<{
      ws0: MockWebSocket;
      handle: (slot: number, raw: string) => Promise<void>;
    }> {
      await room.fetchCreate(new Request('http://localhost/api/room', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'room-security',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        }),
      }));
      const ws0 = new MockWebSocket();
      const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      sockets.set(0, ws0 as unknown as WebSocket);
      sockets.set(1, new MockWebSocket() as unknown as WebSocket);
      const claim = Reflect.get(room, 'claimHumanSlot') as (
        slot: number,
        name: string,
      ) => Promise<void>;
      await claim.call(room, 0, 'Alice');
      await claim.call(room, 1, 'Bob');
      const handle = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;
      return { ws0, handle };
    }

    it('rejects FIRE payloads with invalid weaponId', async () => {
      const { ws0, handle } = await startSecurityRoom();
      const payload = JSON.stringify({ type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 0, power: 50, weaponId: 'INVALID_WEAPON' } });
      await handle.call(room, 0, payload);
      expect(ws0.getAllMessages<{ type: string; reason?: string }>().some(
        (message) => message.type === 'FIRE_REJECTED' && message.reason === 'MALFORMED',
      )).toBe(true);
    });

    it('rejects FIRE payloads with power out of bounds', async () => {
      const { ws0, handle } = await startSecurityRoom();
      const payloadHigh = JSON.stringify({ type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 0, power: 150, weaponId: 'MISSILE' } });
      await handle.call(room, 0, payloadHigh);

      const payloadLow = JSON.stringify({ type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 0, power: -10, weaponId: 'MISSILE' } });
      await handle.call(room, 0, payloadLow);
      expect(ws0.getAllMessages<{ type: string; reason?: string }>().filter(
        (message) => message.type === 'FIRE_REJECTED' && message.reason === 'MALFORMED',
      )).toHaveLength(2);
    });

    it('rejects FIRE payloads with angle out of bounds', async () => {
      const { ws0, handle } = await startSecurityRoom();
      const payloadHigh = JSON.stringify({ type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 400, power: 50, weaponId: 'MISSILE' } });
      await handle.call(room, 0, payloadHigh);
      expect(ws0.getAllMessages<{ type: string; reason?: string }>().some(
        (message) => message.type === 'FIRE_REJECTED' && message.reason === 'MALFORMED',
      )).toBe(true);
    });

    it('handles invalid JSON gracefully without throwing', async () => {
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      await expect(handleClientMessage.call(room, 0, 'invalid{json')).resolves.toBeUndefined();
    });

    it('drops oversized payloads (>8192 chars)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;

      await handleClientMessage.call(room, 0, 'x'.repeat(9000));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropping oversized payload'));
      warnSpy.mockRestore();
    });

    it('rejects websocket upgrades with a bad token', async () => {
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'room-lobby',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }),
      );
      const res = await room.fetch(
        new Request('http://localhost/api/rooms/room-lobby/ws?slot=0&token=nope', {
          headers: {
            Upgrade: 'websocket',
            'x-room-id': 'room-lobby',
            'x-slot': '0',
            'x-token': 'nope',
          },
        }),
      );
      expect(res.status).toBe(403);
    });

    it('keeps invitation details out of the WebSocket upgrade 500 and its log', async () => {
      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({ roomId: 'upgrade-room', numPlayers: 2, slotConfigs: [{ type: 'human' }, { type: 'human' }] }),
      }));
      room.getRoster()!.tokens[0] = 'synthetic-token';
      const request = new Request(
        `http://localhost/api/rooms/upgrade-room/ws?slot=0&token=synthetic-token&protocolVersion=${ONLINE_PROTOCOL_VERSION}`,
        { headers: { Upgrade: 'websocket', 'x-room-id': 'upgrade-room' } },
      );
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.stubGlobal('WebSocketPair', class {
        constructor() { throw new Error(request.url); }
      });
      try {
        const response = await room.fetch(request);
        expect(response.status).toBe(500);
        expect(await response.text()).toBe('WebSocket upgrade failed');
        expect(log).toHaveBeenCalledExactlyOnceWith('[GameRoom] WebSocket upgrade failed', { slot: 0 });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('refuses mismatched tokens without changing the legitimate socket or room', async () => {
      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST', body: JSON.stringify({ roomId: 'synthetic-room', numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }], origin: 'http://localhost:5173' }),
      }));
      const state = Reflect.get(room, 'state') as { tokens: Record<number, string> };
      state.tokens[0] = 'synthetic-token';
      const legitimate = new MockWebSocket();
      const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      sockets.set(0, legitimate as unknown as WebSocket);
      const before = structuredClone(state);
      for (const token of ['Synthetic-token', 'synthetic-Token', 'synthetic-tokeN', '', 'short', 'synthetic-token-long', 'é']) {
        const response = await room.fetch(new Request(
          `http://localhost/ws?room=synthetic-room&slot=0&protocolVersion=${ONLINE_PROTOCOL_VERSION}&token=${encodeURIComponent(token)}`,
          { headers: { Upgrade: 'websocket' } },
        ));
        expect(response.status).toBe(403);
        expect(await response.text()).toBe('Invalid token for slot');
        expect(state).toEqual(before);
        expect(sockets.get(0)).toBe(legitimate);
        expect(legitimate.closeCode).toBeUndefined();
        expect(legitimate.sent).toEqual([]);
      }
    });

    it.each([
      ['protocolVersion=7', 7],
      ['missing protocolVersion', null],
    ] as const)('rejects WebSocket handshake with %s via PROTOCOL_MISMATCH and close 4402', async (_label, expectedReceived) => {
      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST', body: JSON.stringify({ roomId: 'ws-mismatch-room', numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }], origin: 'http://localhost:5173' }),
      }));
      const state = Reflect.get(room, 'state') as { tokens: Record<number, string> };
      const token = state.tokens[0];
      class MismatchSocket extends MockWebSocket {
        public accept = vi.fn();
      }
      let capturedServer!: MismatchSocket;
      class MockWebSocketPair {
        public 0: MismatchSocket;
        public 1: MismatchSocket;
        constructor() {
          this[0] = new MismatchSocket();
          this[1] = new MismatchSocket();
          capturedServer = this[1];
        }
      }
      const OriginalResponse = globalThis.Response;
      const WrappedResponse = function (body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        if (init?.status === 101) {
          return { status: 101, webSocket: init.webSocket } as unknown as Response;
        }
        return new OriginalResponse(body, init);
      } as unknown as typeof Response;
      vi.stubGlobal('WebSocketPair', MockWebSocketPair);
      vi.stubGlobal('Response', WrappedResponse);
      try {
        const versionQuery = expectedReceived === null ? '' : `&protocolVersion=${expectedReceived}`;
        const response = await room.fetch(new Request(
          `http://localhost/ws?room=ws-mismatch-room&slot=0${versionQuery}&token=${encodeURIComponent(token)}`,
          { headers: { Upgrade: 'websocket' } },
        ));
        expect(response.status).toBe(101);
        expect(capturedServer.accept).toHaveBeenCalledOnce();
        expect(capturedServer.getAllMessages()).toEqual([
          { type: 'PROTOCOL_MISMATCH', requiredVersion: ONLINE_PROTOCOL_VERSION, receivedVersion: expectedReceived },
        ]);
        expect(capturedServer.closeCode).toBe(4402);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('does not route sub-path /api/rooms/:id/create or GET /create to fetchCreate', async () => {
      const subPathRes = await room.fetch(
        new Request('http://localhost/api/rooms/room-sub/create', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'room-sub',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
          }),
        }),
      );
      expect(subPathRes.status).toBe(400);
      expect(await subPathRes.text()).toBe('GameRoom: unsupported');
      expect(room.getRoster()).toBeNull();

      const getCreateRes = await room.fetch(new Request('http://localhost/internal/create'));
      expect(getCreateRes.status).toBe(400);
      expect(await getCreateRes.text()).toBe('GameRoom: unsupported');
      expect(room.getRoster()).toBeNull();
    });

    it('rejects FIRE payloads that are not a finite command', async () => {
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'room-bad-fire',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }),
      );
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      const ws0 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, new MockWebSocket() as unknown as WebSocket);
      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');

      await handleClientMessage.call(room, 0, JSON.stringify({ type: 'FIRE', actionId: crypto.randomUUID() }));
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({ type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 12 } }),
      );

      const shots = ws0.getAllMessages<{ type: string }>().filter((m) => m.type === 'SHOT');
      expect(shots).toHaveLength(0);
    });
  });

  describe('Earnings authority and idempotent payment', () => {
    async function startTwoHumanRoom() {
      await room.fetchCreate(new Request('http://localhost/api/room', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'room-economy',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        }),
      }));
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      sockets.set(0, ws0 as unknown as WebSocket);
      sockets.set(1, ws1 as unknown as WebSocket);
      const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
      await claim.call(room, 0, 'Alice');
      await claim.call(room, 1, 'Bob');
      const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
      return { ws0, ws1, sockets, claim, handle };
    }

    it('elects the first human, transfers authority, and does not restore it on reconnect', async () => {
      const { ws0, ws1, sockets, claim } = await startTwoHumanRoom();
      const stateBefore = Reflect.get(room, 'state') as { earningsAuthoritySlot: number | null; authorityEpoch: number };
      expect(stateBefore.earningsAuthoritySlot).toBe(0);
      expect(stateBefore.authorityEpoch).toBe(1);

      const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
      await disconnect.call(room, 0, ws0 as unknown as WebSocket);
      const stateAfter = Reflect.get(room, 'state') as { earningsAuthoritySlot: number | null; authorityEpoch: number };
      expect(stateAfter.earningsAuthoritySlot).toBe(1);
      expect(stateAfter.authorityEpoch).toBe(2);

      sockets.set(0, ws0 as unknown as WebSocket);
      await claim.call(room, 0, 'Alice');
      expect((Reflect.get(room, 'state') as { earningsAuthoritySlot: number | null }).earningsAuthoritySlot).toBe(1);
      expect(ws1.getAllMessages<{ type: string }>().some((message) => message.type === 'AUTHORITY_CHANGED')).toBe(true);
    });

    it('rejects non-authority, stale epoch, and decimal awards', async () => {
      const { ws0, handle } = await startTwoHumanRoom();
      await handle.call(room, 0, JSON.stringify({
        type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((message) => message.type === 'SHOT');
      const damagedPlayers = reportPlayers(room, [false, false]);
      damagedPlayers[1].tank.health = 95;
      const base = {
        type: 'SHOT_EARNINGS', players: damagedPlayers, shotId: shot?.shotId, awards: [{ playerId: 'player-1', amount: 10 }],
        deadSlots: [false, false], directHitVictimIds: [], roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      };
      await handle.call(room, 1, JSON.stringify({ ...base, authorityEpoch: 1 }));
      await handle.call(room, 0, JSON.stringify({ ...base, authorityEpoch: 0 }));
      await handle.call(room, 0, JSON.stringify({ ...base, authorityEpoch: 1, awards: [{ playerId: 'player-1', amount: 1.5 }] }));
      await handle.call(room, 0, JSON.stringify({ ...base, authorityEpoch: 1, awards: [{ playerId: 'player-1', amount: 999_999 }] }));
      const players = (Reflect.get(room, 'state') as { players: Array<{ money: number }> }).players;
      expect(players[0].money).toBe(250);
    });

    it('applies a report atomically once and advances as soon as physics settles', async () => {
      const { ws0, handle } = await startTwoHumanRoom();
      await handle.call(room, 0, JSON.stringify({
        type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((message) => message.type === 'SHOT');
      const damagedPlayers = reportPlayers(room, [false, false]);
      damagedPlayers[1].tank.health = 95;
      const report = {
        type: 'SHOT_EARNINGS', players: damagedPlayers, shotId: shot?.shotId, authorityEpoch: 1,
        awards: [{ playerId: 'player-1', amount: 10 }], deadSlots: [false, false],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      };
      await handle.call(room, 0, JSON.stringify(report));
      await handle.call(room, 0, JSON.stringify(report));
      expect((Reflect.get(room, 'state') as { players: Array<{ money: number }> }).players[0].money).toBe(260);
      expect((Reflect.get(room, 'state') as { currentPlayerIndex: number }).currentPlayerIndex).toBe(0);

      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED', shotId: shot?.shotId, slot: 0, deadSlots: [false, false],
      }));
      expect((Reflect.get(room, 'state') as { currentPlayerIndex: number }).currentPlayerIndex).toBe(1);
    });

    it('advances immediately once physics and a zero-gain report are both present', async () => {
      const { ws0, handle } = await startTwoHumanRoom();
      await handle.call(room, 0, JSON.stringify({
        type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((message) => message.type === 'SHOT');
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED', shotId: shot?.shotId, slot: 0, deadSlots: [false, false],
      }));
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, false]), shotId: shot?.shotId, authorityEpoch: 1,
        awards: [], deadSlots: [false, false],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));
      expect((Reflect.get(room, 'state') as { currentPlayerIndex: number }).currentPlayerIndex).toBe(1);
    });

    it('records direct-hit revenge authoritatively and rejects BULLDOZER victim reports', async () => {
      const { ws0, handle } = await startTwoHumanRoom();
      await handle.call(room, 0, JSON.stringify({
        type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((message) => message.type === 'SHOT');
      const directHitPlayers = reportPlayers(room, [false, false], ['player-2']);
      directHitPlayers[1].tank.health = 95;
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: directHitPlayers, shotId: shot?.shotId, authorityEpoch: 1,
        awards: [], deadSlots: [false, false], directHitVictimIds: ['player-2'],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));
      const state = Reflect.get(room, 'state') as {
        lastDirectAttackerByPlayerId: Record<string, string>;
        players: Player[];
      };
      expect(state.lastDirectAttackerByPlayerId['player-2']).toBe('player-1');
      expect(state.players[1].tank.lastDirectAttackerId).toBe('player-1');
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED', shotId: shot?.shotId, slot: 0, deadSlots: [false, false],
      }));
      state.players[1].inventory.BULLDOZER = 1;
      await handle.call(room, 1, JSON.stringify({
        type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 'BULLDOZER' },
      }));
      const bulldozerShot = ws0.getAllMessages<{ type: string; shotId: number }>()
        .filter((message) => message.type === 'SHOT')
        .pop();
      const bulldozerPlayers = reportPlayers(room, [false, false]);
      bulldozerPlayers[0].tank.health = 95;
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: bulldozerPlayers, shotId: bulldozerShot?.shotId, authorityEpoch: 1,
        awards: [], deadSlots: [false, false], directHitVictimIds: ['player-1'],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));
      expect(state.lastDirectAttackerByPlayerId['player-1']).toBeUndefined();
    });

    it('appoints and persists Zeus after the authoritative zero-gain threshold', async () => {
      const { ws0, handle } = await startTwoHumanRoom();
      const state = Reflect.get(room, 'state') as {
        players: Player[];
        zeusState: { shotsWithoutEarnings: number; activeZeusId: string | null };
        currentPlayerIndex: number;
      };
      for (const player of state.players) player.isHuman = false;
      state.zeusState.shotsWithoutEarnings = 9;

      await handle.call(room, 0, JSON.stringify({
        type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((message) => message.type === 'SHOT');
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, false]), shotId: shot?.shotId, authorityEpoch: 1,
        awards: [], deadSlots: [false, false], directHitVictimIds: [],
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      }));
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED', shotId: shot?.shotId, slot: 0, deadSlots: [false, false],
      }));

      const appointment = ws0.getAllMessages<{
        type: string;
        zeusId: string;
        zeusSlot: number;
      }>().find((message) => message.type === 'ZEUS_APPOINTED');
      expect(appointment).toBeDefined();
      expect(state.zeusState.activeZeusId).toBe(appointment?.zeusId);
      expect(state.currentPlayerIndex).toBe(appointment?.zeusSlot);
      const stored = await (mockCtx as { storage: { get: (key: string) => Promise<unknown> } }).storage.get('state') as {
        zeusState: { activeZeusId: string | null };
      };
      expect(stored.zeusState.activeZeusId).toBe(appointment?.zeusId);
    });
  });

  describe('Persistence, catch-up and ROUND_END', () => {
    it('persists room state after creation', async () => {
      const payload = {
        roomId: 'room-persist',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'ai', aiProfile: 'v1-random' }],
        origin: 'http://localhost:5173',
      };
      const res = await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      expect(res.status).toBe(200);
      const put = (mockCtx as { storage: { put: ReturnType<typeof vi.fn> } }).storage.put;
      expect(put).toHaveBeenCalled();
    });

    it('writes a restorable snapshot to Durable Object storage', async () => {
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'restored-room',
            numPlayers: 2,
            slotConfigs: [
              { type: 'human' },
              { type: 'ai', aiProfile: 'v4-smart' },
            ],
            origin: 'http://localhost:5173',
          }),
        }),
      );
      const stored = await (mockCtx as { storage: { get: (k: string) => Promise<unknown> } }).storage.get(
        'state',
      );
      expect(stored).toMatchObject({ roomId: 'restored-room', numPlayers: 2 });
    });

    it('replays GAME_START on REQUEST_GAME_START after the match started', async () => {
      const payload = {
        roomId: 'room-catchup',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);
      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');
      ws0.sent.length = 0;

      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'REQUEST_GAME_START',
        protocolVersion: ONLINE_PROTOCOL_VERSION,
        roundNumber: 1,
        lastSeenShotId: 0,
        lastAppliedShopEpoch: 0,
      }));

      const types = ws0.getAllMessages<{ type: string }>().map((m) => m.type);
      expect(types).toContain('GAME_START');
      expect(types).toContain('COMBAT_CATCH_UP_END');

      const state = Reflect.get(room, 'state') as {
        map: RoundMap;
        shotHistory: ShotMessage[];
        activeShot: { shotId: number } | null;
      };
      const weather = state.map.weather as import('../../../src/game/wind').GustV4Weather;
      const createShot = (shotId: number): ShotMessage => ({
        type: 'SHOT',
        physicsSeed: 1, eventSequence: shotId,
        actionId: `catch-up-${shotId}`,
        shotId,
        roundNumber: 1,
        shotNumberInRound: shotId,
        isFirstShotOfRound: shotId === 1,
        slot: shotId % 2,
        ownerId: `player-${(shotId % 2) + 1}`,
        command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        weather,
        weatherCycle: 1,
      });
      state.shotHistory = [createShot(1), createShot(2), createShot(3)];
      Reflect.set(state, "combatJournal", state.shotHistory);
      Reflect.set(state, "nextEventSequence", 4);
      Reflect.set(state, "activeShot", { ...createShot(3), shooterSettled: false, earningsApplied: false, zeusEvaluated: false, releaseAt: null, appointment: null });
      ws0.sent.length = 0;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'REQUEST_GAME_START',
        protocolVersion: ONLINE_PROTOCOL_VERSION,
        roundNumber: 1,
        lastSeenShotId: 1,
        lastAppliedShopEpoch: 0,
      }));
      const catchUp = catchUpSnapshot(ws0);
      expect(catchUp?.activeShotId).toBe(3);
      expect(catchUp?.events.filter((e) => e.type === "SHOT").map((e) => e.shotId)).toEqual([1, 2, 3]);
    });

    it('broadcasts authoritative ROUND_END after settled earnings', async () => {
      const payload = {
        roomId: 'room-end',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);
      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');

      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'FIRE', actionId: crypto.randomUUID(), command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((message) => message.type === 'SHOT');
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOT_SETTLED', shotId: shot?.shotId, slot: 0, deadSlots: [false, true],
        }),
      );
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, true]), shotId: shot?.shotId, authorityEpoch: 1,
        awards: [], deadSlots: [false, true],
        directHitVictimIds: [],
        roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: 'player-1' },
      }));

      const end = ws0.getAllMessages<{ type: string }>().find((m) => m.type === 'ROUND_END');
      expect(end).toBeDefined();
      expect((Reflect.get(room, 'state') as { roundEnded: boolean }).roundEnded).toBe(true);
    });

    it('rejects unauthorized ROUND_END from non-host slot', async () => {
      const payload = {
        roomId: 'room-idor-round-end',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);
      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');
      ws0.sent.length = 0;
      ws1.sent.length = 0;

      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      const players = (
        Reflect.get(room, 'state') as { players: Array<Record<string, unknown>> }
      ).players;

      // Slot 1 (non-host) attempts to forcefully trigger ROUND_END
      await handleClientMessage.call(
        room,
        1,
        JSON.stringify({
          type: 'ROUND_END',
          roundWinnerId: 'player-2',
          isDraw: false,
          players,
        }),
      );

      // Round state must remain unchanged (not ended) and no ROUND_END broadcast
      expect((Reflect.get(room, 'state') as { roundEnded: boolean }).roundEnded).toBe(false);
      const roundEnd0 = ws0.getAllMessages<{ type: string }>().find((m) => m.type === 'ROUND_END');
      const roundEnd1 = ws1.getAllMessages<{ type: string }>().find((m) => m.type === 'ROUND_END');
      expect(roundEnd0).toBeUndefined();
      expect(roundEnd1).toBeUndefined();
    });

    it('ignores client-authored SHOP_FINISH snapshots', async () => {
      const payload = {
        roomId: 'room-idor-shop-finish',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);
      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');

      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      const currentPlayers = (
        Reflect.get(room, 'state') as { players: Array<{ id: string; money: number; tank: { id: string } }> }
      ).players;

      const spoofedPlayers = currentPlayers.map((p, idx) => ({
        ...p,
        money: idx === 1 ? 99999 : 0,
      }));

      // Slot 1 (non-host) attempts to force SHOP_FINISH with spoofed players
      await handleClientMessage.call(
        room,
        1,
        JSON.stringify({
          type: 'SHOP_FINISH',
          players: spoofedPlayers,
        }),
      );

      const postPlayers = (
        Reflect.get(room, 'state') as { players: Array<{ id: string; money: number }> }
      ).players;
      expect(postPlayers[1].money).not.toBe(99999);
    });

    it('ignores a roster attached to an otherwise valid SHOP_ENTER', async () => {
      const payload = {
        roomId: 'room-idor-shop-enter',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);
      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');

      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string
      ) => Promise<void>;
      const currentPlayers = (
        Reflect.get(room, 'state') as { players: Array<{ id: string; money: number; tank: { id: string } }> }
      ).players;
      (Reflect.get(room, 'state') as { roundEnded: boolean }).roundEnded = true;

      const spoofedPlayers = currentPlayers.map((p, idx) => ({
        ...p,
        money: idx === 1 ? 88888 : 0,
      }));

      // Slot 1 (non-host) sends SHOP_ENTER with a full spoofed roster
      await handleClientMessage.call(
        room,
        1,
        JSON.stringify({
          type: 'SHOP_ENTER',
          roundNumber: 1,
          players: spoofedPlayers,
        }),
      );

      const postPlayers = (
        Reflect.get(room, 'state') as { players: Array<{ id: string; money: number }> }
      ).players;
      expect(postPlayers[1].money).not.toBe(88888);
      expect((Reflect.get(room, 'state') as { shopSession: unknown }).shopSession).not.toBeNull();
    });

    it('clears shotHistory when completeShopPhase completes round transition', async () => {
      const payload = {
        roomId: 'room-shot-history-clean',
        numPlayers: 2,
        slotConfigs: [{ type: 'human' }, { type: 'human' }],
        origin: 'http://localhost:5173',
      };
      await room.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify(payload),
        }),
      );
      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);
      const claimMethod = Reflect.get(room, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(room, 0, 'Alice');
      await claimMethod.call(room, 1, 'Bob');

      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;

      // 1. Slot 0 fires in Round 1
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'FIRE',
          actionId: 'round-1-shot',
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        }),
      );

      const shot = ws0.getAllMessages<{ type: string; shotId: number }>().find((m) => m.type === 'SHOT');
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOT_SETTLED',
          shotId: shot?.shotId,
          slot: 0,
          deadSlots: [false, true],
        }),
      );
      await handleClientMessage.call(
        room,
        0,
        JSON.stringify({
          type: 'SHOT_EARNINGS', players: reportPlayers(room, [false, true]),
          shotId: shot?.shotId,
          authorityEpoch: 1,
          awards: [],
          deadSlots: [false, true],
          directHitVictimIds: [],
          roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: 'player-1' },
        }),
      );

      const stateBeforeShop = Reflect.get(room, 'state') as {
        shotHistory: ShotMessage[];
        roundEnded: boolean;
      };
      expect(stateBeforeShop.shotHistory.length).toBeGreaterThan(0);

      // 2. Enter shop
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_ENTER',
        roundNumber: 1,
      }));

      // 3. Both ready up to complete shop phase and advance to Round 2
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOP_READY',
        shopEpoch: 1,
        actionId: 'ready-r1-p0',
      }));
      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'SHOP_READY',
        shopEpoch: 1,
        actionId: 'ready-r1-p1',
      }));

      const stateAfterShop = Reflect.get(room, 'state') as {
        roundNumber: number;
        shotHistory: ShotMessage[];
      };
      expect(stateAfterShop.roundNumber).toBe(2);
      // shotHistory must be strictly emptied for Round 2!
      expect(stateAfterShop.shotHistory).toEqual([]);
    });

    it('restores pending reinforcement across Durable Object cold start and activates it once', async () => {
      const setup = createMockCtx();
      const initialRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(initialRoom, 'ctx', { value: setup.ctx, writable: true });

      await initialRoom.fetchCreate(
        new Request('http://localhost/api/room', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'room-cold-start-shop',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }),
      );

      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const internalSockets = Reflect.get(initialRoom, 'sockets') as Map<number, WebSocket>;
      internalSockets.set(0, ws0 as unknown as WebSocket);
      internalSockets.set(1, ws1 as unknown as WebSocket);
      const claimMethod = Reflect.get(initialRoom, 'claimHumanSlot') as (s: number, n: string) => Promise<void>;
      await claimMethod.call(initialRoom, 0, 'Alice');
      await claimMethod.call(initialRoom, 1, 'Bob');

      const handleInitial = Reflect.get(initialRoom, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;

      const initialState = Reflect.get(initialRoom, 'state') as { roundEnded: boolean; players: Player[] };
      initialState.roundEnded = true;
      initialState.players[0].money = 420;
      await handleInitial.call(initialRoom, 0, JSON.stringify({
        type: 'SHOP_ENTER',
        roundNumber: 1,
      }));

      // Slot 0 purchases the reinforcement and confirms the visit.
      await handleInitial.call(initialRoom, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId: 'pre-cold-buy-0',
        equipmentId: 'REINFORCED_SHIELD',
        delta: 1,
      }));
      await handleInitial.call(initialRoom, 0, JSON.stringify({
        type: 'SHOP_READY',
        shopEpoch: 1,
        actionId: 'pre-cold-ready-0',
      }));

      // Verify that state was written to DO storage
      const storedState = await (setup.ctx as { storage: { get: (k: string) => Promise<unknown> } }).storage.get('state');
      expect(storedState).toBeDefined();

      // 3. Simulate COLD START: create a new GameRoom instance backed by the same storage ctx
      const restoredRoom = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restoredRoom, 'ctx', { value: setup.ctx, writable: true });
      await Promise.resolve();
      await Promise.resolve();

      const restoredState = Reflect.get(restoredRoom, 'state') as {
        shopSession: {
          shopEpoch: number;
          roundNumber: number;
          readySlots: number[];
          purchasesByPlayerId: Record<string, Record<string, number>>;
        } | null;
        players: Player[];
      };
      expect(restoredState).toBeDefined();
      expect(restoredState.shopSession).not.toBeNull();
      expect(restoredState.shopSession?.shopEpoch).toBe(1);
      expect(restoredState.shopSession?.readySlots).toContain(0);
      expect(restoredState.players[0]).toMatchObject({ money: 0, reinforcedShieldPending: true, tank: { shield: 40 } });
      expect(restoredState.shopSession?.purchasesByPlayerId['player-1']).toMatchObject({ REINFORCED_SHIELD: 1 });

      // 4. Attach new WebSockets and complete the shop on the restored instance
      const restoredWs0 = new MockWebSocket();
      const restoredWs1 = new MockWebSocket();
      const restoredSockets = Reflect.get(restoredRoom, 'sockets') as Map<number, WebSocket>;
      restoredSockets.set(0, restoredWs0 as unknown as WebSocket);
      restoredSockets.set(1, restoredWs1 as unknown as WebSocket);

      const handleRestored = Reflect.get(restoredRoom, 'handleClientMessage') as (
        slot: number,
        raw: string,
      ) => Promise<void>;

      // Slot 1 buys DRILLER on the restored DO instance
      await handleRestored.call(restoredRoom, 1, JSON.stringify({
        type: 'SHOP_BUY_SELL',
        shopEpoch: 1,
        actionId: 'post-cold-buy-1',
        weaponId: 'DRILLER',
        delta: 1,
      }));

      expect(restoredState.players[1].inventory.DRILLER).toBe(1);

      // Slot 1 readies up to trigger completeShopPhase
      await handleRestored.call(restoredRoom, 1, JSON.stringify({
        type: 'SHOP_READY',
        shopEpoch: 1,
        actionId: 'post-cold-ready-1',
      }));

      const finalState = Reflect.get(restoredRoom, 'state') as {
        roundNumber: number;
        shopSession: unknown;
        players: Player[];
      };
      expect(finalState.roundNumber).toBe(2);
      expect(finalState.shopSession).toBeNull();
      expect(finalState.players[0]).toMatchObject({ money: 0, tank: { shield: 160, maxShield: 40 } });
      expect(finalState.players[0]).not.toHaveProperty('reinforcedShieldPending');
      expect(finalState.players[1].inventory.DRILLER).toBe(1);
    });

    it('does not persist SHOP_CLOSED rejections, drops oversized ArrayBuffer payloads, and cleans up idle rooms after 24h', async () => {
      vi.useFakeTimers();
      try {
        const baseNow = 1_700_000_000_000;
        vi.setSystemTime(baseNow);
        const setup = createMockCtx();
        const room = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(room, 'ctx', { value: setup.ctx });
        await room.fetchCreate(new Request('http://localhost/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'security-room',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }));

        const ws0 = new MockWebSocket();
        const ws1 = new MockWebSocket();
        const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
        sockets.set(0, ws0 as unknown as WebSocket);
        sockets.set(1, ws1 as unknown as WebSocket);
        const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
        await claim.call(room, 0, 'Alice');
        await claim.call(room, 1, 'Bob');

        const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: unknown) => Promise<void>;
        await handle.call(room, 0, new ArrayBuffer(9000));

        const state = Reflect.get(room, 'state') as {
          processedShopActions: Record<string, unknown>;
        };
        // Spam SHOP_BUY_SELL while shop is closed
        for (let i = 0; i < 5; i++) {
          await handle.call(room, 0, JSON.stringify({
            type: 'SHOP_BUY_SELL',
            shopEpoch: 1,
            actionId: `closed-${i}`,
            weaponId: 'GRENADE',
            delta: 1,
          }));
        }
        expect(Object.keys(state.processedShopActions)).toEqual([]);

        const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
        await disconnect.call(room, 0, ws0 as unknown as WebSocket);
        await disconnect.call(room, 1, ws1 as unknown as WebSocket);
        expect(setup.mockStorage.alarmAt).toBeDefined();

        vi.setSystemTime(baseNow + 24 * 60 * 60 * 1000 + 1);
        await room.alarm();
        expect(Reflect.get(room, 'state')).toBeNull();
        expect(setup.mockStorage.storageData.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('extends the 24h backup alarm on reconnect, protects occupied rooms, and expires restarted rooms without close or after POST /join', async () => {
      vi.useFakeTimers();
      const idleTtlMs = 24 * 60 * 60 * 1000;
      try {
        const baseNow = 1_700_000_000_000;
        vi.setSystemTime(baseNow);
        const setup = createMockCtx();
        const room = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(room, 'ctx', { value: setup.ctx });
        await room.fetchCreate(new Request('http://localhost/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'reconnect-alarm-room',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }));

        const ws0 = new MockWebSocket();
        const ws1 = new MockWebSocket();
        const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
        const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string, ws?: WebSocket) => Promise<void>;
        const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;

        sockets.set(0, ws0 as unknown as WebSocket);
        await claim.call(room, 0, 'Alice', ws0 as unknown as WebSocket);
        sockets.set(1, ws1 as unknown as WebSocket);
        await claim.call(room, 1, 'Bob', ws1 as unknown as WebSocket);
        expect(setup.mockStorage.alarmAt).toBe(baseNow + idleTtlMs);

        // Cas 1 : déconnexion complète puis reconnexion avec élection d'autorité (electEarningsAuthority)
        await disconnect.call(room, 0, ws0 as unknown as WebSocket);
        await disconnect.call(room, 1, ws1 as unknown as WebSocket);
        expect(setup.mockStorage.alarmAt).toBe(baseNow + idleTtlMs);

        const reconnect1At = baseNow + 10_000;
        vi.setSystemTime(reconnect1At);
        const ws0b = new MockWebSocket();
        sockets.set(0, ws0b as unknown as WebSocket);
        await claim.call(room, 0, 'Alice', ws0b as unknown as WebSocket);
        expect(setup.mockStorage.alarmAt).toBe(reconnect1At + idleTtlMs);
        expect(room.getRoster()?.lastActivityAt).toBe(reconnect1At);

        // Cas 2 : après démarrage à froid avec autorité déjà sur le slot 0,
        // reconnexion du slot 0 sans changement d'autorité ni de nom (needsIdleRefreshOnReconnect === true)
        const coldStarted = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(coldStarted, 'ctx', { value: setup.ctx });
        await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
        const reconnect2At = reconnect1At + 5_000;
        vi.setSystemTime(reconnect2At);
        const ws0c = new MockWebSocket();
        const coldSockets = Reflect.get(coldStarted, 'sockets') as Map<number, WebSocket>;
        coldSockets.set(0, ws0c as unknown as WebSocket);
        const coldClaim = Reflect.get(coldStarted, 'claimHumanSlot') as (slot: number, name: string, ws?: WebSocket) => Promise<void>;
        await coldClaim.call(coldStarted, 0, 'Alice', ws0c as unknown as WebSocket);
        expect(setup.mockStorage.alarmAt).toBe(reconnect2At + idleTtlMs);
        expect(coldStarted.getRoster()?.lastActivityAt).toBe(reconnect2At);

        // Cas 3 : la salle reste occupée lorsque l'alarme se déclenche -> préservée et reportée de 24 h
        const occupiedAlarmAt = reconnect2At + idleTtlMs;
        vi.setSystemTime(occupiedAlarmAt);
        setup.mockStorage.alarmAt = undefined;
        await coldStarted.alarm();
        expect(coldStarted.getRoster()).not.toBeNull();
        expect(coldStarted.getRoster()?.lastActivityAt).toBe(occupiedAlarmAt);
        expect(setup.mockStorage.alarmAt).toBe(occupiedAlarmAt + idleTtlMs);

        // Cas 4 : arrêt brutal du DO sans événement close ni requête ultérieure -> expire à l'échéance reportée
        const restartedWithoutClose = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(restartedWithoutClose, 'ctx', { value: setup.ctx });
        await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
        expect(setup.mockStorage.alarmAt).toBe(occupiedAlarmAt + idleTtlMs);

        vi.setSystemTime(occupiedAlarmAt + idleTtlMs - 1);
        setup.mockStorage.alarmAt = undefined;
        await restartedWithoutClose.alarm();
        expect(restartedWithoutClose.getRoster()).not.toBeNull();
        expect(setup.mockStorage.alarmAt).toBe(occupiedAlarmAt + idleTtlMs);

        // Même après un POST /join réussi sur le DO redémarré sans socket actif, l'alarme reste armée et purge la salle
        const joinResp = await restartedWithoutClose.fetch(
          new Request('https://internal/api/rooms/reconnect-alarm-room/join', {
            method: 'POST', body: JSON.stringify({ slot: 0, token: restartedWithoutClose.getRoster()!.tokens[0] }),
          }),
        );
        expect(joinResp.status).toBe(200);
        expect(setup.mockStorage.alarmAt).toBe(occupiedAlarmAt + idleTtlMs);

        vi.setSystemTime(occupiedAlarmAt + idleTtlMs);
        setup.mockStorage.alarmAt = undefined;
        await restartedWithoutClose.alarm();
        expect(restartedWithoutClose.getRoster()).toBeNull();
        expect(setup.mockStorage.storageData.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([false, true])('starts one idle window for an old compatible room without lastActivityAt (started=%s)', async (started) => {
      vi.useFakeTimers();
      try {
        const createdAt = 1_700_000_000_000;
        const idleTtl = 24 * 60 * 60 * 1000;
        vi.setSystemTime(createdAt);
        const setup = createMockCtx();
        const restore = async () => {
          const restored = new GameRoom(setup.ctx as DurableObjectState, {});
          Object.defineProperty(restored, 'ctx', { value: setup.ctx });
          await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
          return restored;
        };
        const fresh = await restore();
        await fresh.fetchCreate(new Request('http://localhost/internal/create', {
          method: 'POST',
          body: JSON.stringify({ roomId: 'old-compatible-room', numPlayers: 2, slotConfigs: [{ type: 'human' }, { type: 'human' }] }),
        }));
        if (started) {
          const claim = Reflect.get(fresh, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
          const sockets = Reflect.get(fresh, 'sockets') as Map<number, MockWebSocket>;
          sockets.set(0, new MockWebSocket());
          await claim.call(fresh, 0, 'Alice');
          sockets.set(1, new MockWebSocket());
          await claim.call(fresh, 1, 'Bob');
          expect(fresh.getRoster()).toMatchObject({ started: true, combatSchemaVersion: ONLINE_PROTOCOL_VERSION });
        }
        const persisted = setup.mockStorage.storageData.get('state') as { lastActivityAt?: number };
        delete persisted.lastActivityAt;
        setup.mockStorage.alarmAt = undefined;

        const firstWake = createdAt + 60_000;
        vi.setSystemTime(firstWake);
        const first = await restore();
        const join = await first.fetch(new Request('https://internal/api/rooms/old-compatible-room/join', {
          method: 'POST', body: JSON.stringify({ slot: 0, token: first.getRoster()!.tokens[0] }),
        }));
        expect(join.status).toBe(200);
        expect(setup.mockStorage.alarmAt).toBe(firstWake + idleTtl);
        expect(setup.mockStorage.storageData.get('state')).toMatchObject({ started, lastActivityAt: firstWake });

        vi.setSystemTime(firstWake + idleTtl / 2);
        const second = await restore();
        expect(setup.mockStorage.alarmAt).toBe(firstWake + idleTtl);
        vi.setSystemTime(firstWake + idleTtl);
        setup.mockStorage.alarmAt = undefined;
        await second.alarm();
        expect(second.getRoster()).toBeNull();
        expect(setup.mockStorage.storageData.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('self-heals missing idle alarms on cold start before POST /join and transitions from shot or Zeus deadlines in occupied rooms', async () => {
      vi.useFakeTimers();
      const idleTtlMs = 24 * 60 * 60 * 1000;
      try {
        const baseNow = 1_700_000_000_000;
        vi.setSystemTime(baseNow);
        const setup = createMockCtx();
        const room = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(room, 'ctx', { value: setup.ctx });
        await room.fetchCreate(new Request('http://localhost/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'deadline-handoff-room',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }));

        const ws0 = new MockWebSocket();
        const ws1 = new MockWebSocket();
        const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
        const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string, ws?: WebSocket) => Promise<void>;
        const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;

        sockets.set(0, ws0 as unknown as WebSocket);
        await claim.call(room, 0, 'Alice', ws0 as unknown as WebSocket);
        sockets.set(1, ws1 as unknown as WebSocket);
        await claim.call(room, 1, 'Bob', ws1 as unknown as WebSocket);

        // 1. Tir occupé : échéance de récupération (20 s) -> bascule vers l'échéance d'inactivité (24 h)
        const shot1At = baseNow + 1_000;
        vi.setSystemTime(shot1At);
        await handle.call(room, 0, JSON.stringify({
          type: 'FIRE',
          actionId: 'occupied-shot-1',
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        }));
        const shot1 = room.getRoster()!.activeShot!;
        expect(setup.mockStorage.alarmAt).toBe(shot1At + 20_000);

        const settle1At = shot1At + 500;
        vi.setSystemTime(settle1At);
        await handle.call(room, 0, JSON.stringify({
          type: 'SHOT_SETTLED',
          shotId: shot1.shotId,
          slot: 0,
          deadSlots: [false, false],
        }));
        await handle.call(room, 0, JSON.stringify({
          type: 'SHOT_EARNINGS',
          shotId: shot1.shotId,
          authorityEpoch: room.getRoster()!.authorityEpoch,
          players: reportPlayers(room),
          awards: [],
          deadSlots: [false, false],
          directHitVictimIds: [],
          roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
        }));
        expect(room.getRoster()!.activeShot).toBeNull();
        expect(setup.mockStorage.alarmAt).toBe(settle1At + idleTtlMs);

        // 2. Frappe Zeus occupée : échéance resolveAt (700 ms) -> bascule vers l'échéance d'inactivité (24 h)
        room.getRoster()!.zeusState.shotsWithoutEarnings = 9;
        const shot2At = settle1At + 1_000;
        vi.setSystemTime(shot2At);
        await handle.call(room, 1, JSON.stringify({
          type: 'FIRE',
          actionId: 'occupied-shot-2',
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        }));
        const shot2 = room.getRoster()!.activeShot!;
        await handle.call(room, 1, JSON.stringify({
          type: 'SHOT_SETTLED',
          shotId: shot2.shotId,
          slot: 1,
          deadSlots: [false, false],
        }));
        await handle.call(room, 0, JSON.stringify({
          type: 'SHOT_EARNINGS',
          shotId: shot2.shotId,
          authorityEpoch: room.getRoster()!.authorityEpoch,
          players: reportPlayers(room),
          awards: [],
          deadSlots: [false, false],
          directHitVictimIds: [],
          roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
        }));
        await vi.advanceTimersByTimeAsync(0);
        const strike = room.getRoster()!.activeZeusStrike!;
        expect(setup.mockStorage.alarmAt).toBe(strike.resolveAt);

        vi.setSystemTime(strike.resolveAt);
        await vi.advanceTimersByTimeAsync(700);
        expect(room.getRoster()!.activeZeusStrike).toBeNull();
        const afterZeusExpiry = Date.now() + idleTtlMs;
        expect(setup.mockStorage.alarmAt).toBe(afterZeusExpiry);

        // 3. Auto-réparation d'une salle persistée dont l'alarme manquait avant redémarrage + POST /join
        setup.mockStorage.alarmAt = undefined;
        const healedRoom = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(healedRoom, 'ctx', { value: setup.ctx });
        await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
        expect(setup.mockStorage.alarmAt).toBe(afterZeusExpiry);

        const joinResp = await healedRoom.fetch(
          new Request('https://internal/api/rooms/deadline-handoff-room/join', {
            method: 'POST', body: JSON.stringify({ slot: 0, token: healedRoom.getRoster()!.tokens[0] }),
          }),
        );
        expect(joinResp.status).toBe(200);

        vi.setSystemTime(afterZeusExpiry);
        setup.mockStorage.alarmAt = undefined;
        await healedRoom.alarm();
        expect(healedRoom.getRoster()).toBeNull();
        expect(setup.mockStorage.storageData.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('logs WebSocket rate-limit warnings at most once per window per slot', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const baseNow = 1_700_000_000_000;
        vi.setSystemTime(baseNow);
        const setup = createMockCtx();
        const room = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(room, 'ctx', { value: setup.ctx });
        await room.fetchCreate(new Request('http://localhost/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'rate-warn-room',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }));

        const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: unknown) => Promise<void>;
        for (let i = 0; i < 150; i++) {
          await handle.call(room, 0, '{}');
        }
        const rateWarnings = warnSpy.mock.calls.filter(([msg]) =>
          typeof msg === 'string' && msg.includes('Rate-limiting WebSocket messages'),
        );
        expect(rateWarnings).toHaveLength(1);

        vi.setSystemTime(baseNow + 5_001);
        for (let i = 0; i < 125; i++) {
          await handle.call(room, 0, '{}');
        }
        const rateWarningsAfterWindow = warnSpy.mock.calls.filter(([msg]) =>
          typeof msg === 'string' && msg.includes('Rate-limiting WebSocket messages'),
        );
        expect(rateWarningsAfterWindow).toHaveLength(2);
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('closes a WebSocket with 1008, detaches it immediately, shifts authority, ignores stale messages, and bounds UTF-8/warn spam', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const baseNow = 1_700_000_000_000;
        vi.setSystemTime(baseNow);
        const setup = createMockCtx();
        const room = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(room, 'ctx', { value: setup.ctx });
        await room.fetchCreate(new Request('http://localhost/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'rate-close-room',
            numPlayers: 2,
            slotConfigs: [{ type: 'human', name: 'Alice' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }));

        const ws0 = new MockWebSocket();
        const ws1 = new MockWebSocket();
        const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
        sockets.set(0, ws0 as unknown as WebSocket);
        sockets.set(1, ws1 as unknown as WebSocket);
        const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
        await claim.call(room, 0, 'Alice');
        await claim.call(room, 1, 'Bob');
        expect(room.getRoster()!.earningsAuthoritySlot).toBe(0);

        const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: unknown, ws?: WebSocket) => Promise<void>;
        // Multi-byte UTF-8 > 8192 bytes even though length === 3000 <= 8192; warnings are rate-limited.
        for (let i = 0; i < 5; i++) {
          await handle.call(room, 0, JSON.stringify({ type: 'IDENTIFY', name: '€'.repeat(3000) }), ws0 as unknown as WebSocket);
          await handle.call(room, 0, '123', ws0 as unknown as WebSocket);
        }
        const payloadWarnings = warnSpy.mock.calls.filter(([msg]) =>
          typeof msg === 'string' && (msg.includes('oversized payload') || msg.includes('Invalid message format')),
        );
        expect(payloadWarnings).toHaveLength(1);
        expect(room.getRoster()!.joinedHumans[0]?.name).toBe('Alice');

        // Remaining messages in the 5s window + 240 dropped messages trigger immediate 1008 detachment.
        for (let i = 0; i < 110 + 240; i++) {
          await handle.call(room, 0, '{}', ws0 as unknown as WebSocket);
        }
        expect(ws0.closeCode).toBe(1008);
        expect(sockets.has(0)).toBe(false);
        expect(room.getRoster()!.earningsAuthoritySlot).toBe(1);

        // Even after the rate-limit window expires, messages from the detached ws0 instance are ignored.
        vi.setSystemTime(baseNow + 10_000);
        await handle.call(room, 0, JSON.stringify({ type: 'IDENTIFY', name: 'Zombie' }), ws0 as unknown as WebSocket);
        expect(room.getRoster()!.joinedHumans[0]?.name).toBe('Alice');
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('isolates shop action budgets per human slot so one player cannot block another', async () => {
      const setup = createMockCtx();
      const room = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(room, 'ctx', { value: setup.ctx });
      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'shop-isolation-room',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        }),
      }));

      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      sockets.set(0, ws0 as unknown as WebSocket);
      sockets.set(1, ws1 as unknown as WebSocket);
      const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
      await claim.call(room, 0, 'Alice');
      await claim.call(room, 1, 'Bob');

      const state = room.getRoster()!;
      state.roundEnded = true;
      const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: unknown) => Promise<void>;
      await handle.call(room, 0, JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }));

      state.players[0].inventory.GRENADE = 10;
      state.players[1].inventory.GRENADE = 10;
      await handle.call(room, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'seed-0', weaponId: 'GRENADE', delta: -1,
      }));
      const seedResult = state.processedShopActions['BUY_SELL:0:seed-0'].result;
      if (seedResult.type !== 'SHOP_STATE') throw new Error('Missing seed sale');
      // Slot 0 consumes its full per-slot budget (255 = floor((512 - 2) / 2)).
      for (let i = 0; i < 254; i++) {
        const actionId = `spam-${i}`;
        state.processedShopActions[`BUY_SELL:0:${actionId}`] = {
          slot: 0, result: { ...seedResult, acknowledgedAction: { slot: 0, actionId } },
        };
      }

      await handle.call(room, 0, JSON.stringify({
        type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'slot0-blocked', weaponId: 'GRENADE', delta: -1,
      }));
      expect(ws0.getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', actionId: 'slot0-blocked', reason: 'PURCHASE_LIMIT' });

      // Slot 1 still transacts and both slots can confirm READY.
      await handle.call(room, 1, JSON.stringify({
        type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId: 'slot1-ok', weaponId: 'GRENADE', delta: -1,
      }));
      expect(ws1.getLastMessage()).toMatchObject({ type: 'SHOP_STATE', acknowledgedAction: { slot: 1, actionId: 'slot1-ok' } });

      await handle.call(room, 0, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-0' }));
      await handle.call(room, 1, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' }));
      expect(ws1.getAllMessages<{ type: string }>().some(message => message.type === 'SHOP_FINISH')).toBe(true);
    });

    it('retains accepted shop actions across saturation, restart and READY using compact completion markers', async () => {
      const setup = createMockCtx();
      const room = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(room, 'ctx', { value: setup.ctx });
      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'shop-cap-room',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        }),
      }));

      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      sockets.set(0, ws0 as unknown as WebSocket);
      sockets.set(1, ws1 as unknown as WebSocket);
      const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
      await claim.call(room, 0, 'Alice');
      await claim.call(room, 1, 'Bob');

      const state = room.getRoster()!;
      state.roundEnded = true;
      const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: unknown) => Promise<void>;
      await handle.call(room, 0, JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }));
      await handle.call(room, 0, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-0' }));

      state.players[1].inventory.GRENADE = 10;
      const sell = (actionId: string) => JSON.stringify({
        type: 'SHOP_BUY_SELL', shopEpoch: 1, actionId, weaponId: 'GRENADE', delta: -1,
      });
      await handle.call(room, 1, sell('first-sale'));
      const firstSale = state.processedShopActions['BUY_SELL:1:first-sale'].result;
      if (firstSale.type !== 'SHOP_STATE') throw new Error('Missing first accepted sale');
      for (let i = 0; i < 255; i++) {
        const actionId = `slot0-prior-${i}`;
        state.processedShopActions[`BUY_SELL:0:${actionId}`] = {
          slot: 0, result: { ...firstSale, acknowledgedAction: { slot: 0, actionId } },
        };
      }
      for (let i = 0; i < 253; i++) {
        const actionId = `prior-sale-${i}`;
        state.processedShopActions[`BUY_SELL:1:${actionId}`] = {
          slot: 1, result: { ...firstSale, acknowledgedAction: { slot: 1, actionId } },
        };
      }
      await handle.call(room, 1, sell('last-sale'));
      expect(Object.keys(state.processedShopActions)).toHaveLength(511);
      const inventory = structuredClone(state.players[1].inventory);
      const { money } = state.players[1];
      const { economicRevision } = state;

      const restored = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restored, 'ctx', { value: setup.ctx });
      await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
      const restoredSockets = Reflect.get(restored, 'sockets') as Map<number, WebSocket>;
      restoredSockets.set(0, ws0 as unknown as WebSocket);
      restoredSockets.set(1, ws1 as unknown as WebSocket);

      await handle.call(restored, 1, sell('over-capacity'));
      expect(ws1.getLastMessage()).toMatchObject({ type: 'SHOP_REJECTED', actionId: 'over-capacity', reason: 'PURCHASE_LIMIT' });
      await handle.call(restored, 1, sell('first-sale'));
      expect(ws1.getLastMessage()).toMatchObject({ type: 'SHOP_STATE', acknowledgedAction: { slot: 1, actionId: 'first-sale' } });
      expect(restored.getRoster()!.players[1]).toMatchObject({ inventory, money });
      expect(restored.getRoster()!.economicRevision).toBe(economicRevision);

      await handle.call(restored, 1, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' }));
      expect(ws1.getAllMessages<{ type: string }>().find(message => message.type === 'SHOP_FINISH'))
        .toMatchObject({ acknowledgedAction: { slot: 1, actionId: 'ready-1' } });
      const completedActions = restored.getRoster()!.processedShopActions;
      expect(Object.keys(completedActions)).toHaveLength(512);
      const compactEntry = completedActions['BUY_SELL:1:first-sale'].result;
      expect(compactEntry).toEqual({
        type: 'SHOP_COMPLETED_ACK',
        shopEpoch: 1,
        acknowledgedAction: { slot: 1, actionId: 'first-sale' },
      });
      expect('map' in compactEntry).toBe(false);

      await handle.call(restored, 1, sell('first-sale'));
      expect(ws1.getLastMessage()).toMatchObject({ type: 'SHOP_FINISH', acknowledgedAction: { slot: 1, actionId: 'first-sale' } });
      expect(restored.getRoster()!.players[1]).toMatchObject({ inventory, money });
    });

    it.each(['idle', 'shot', 'Zeus strike'])('expires an incompatible room with legacy %s state without rewriting combat', async (legacyState) => {
      vi.useFakeTimers();
      const idleTtlMs = 24 * 60 * 60 * 1000;
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const setup = createMockCtx();
        const room = new GameRoom(setup.ctx as DurableObjectState, {});
        Object.defineProperty(room, 'ctx', { value: setup.ctx });
        await room.fetchCreate(new Request('http://localhost/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 'legacy-alarm-room',
            numPlayers: 2,
            slotConfigs: [{ type: 'human' }, { type: 'human' }],
            origin: 'http://localhost:5173',
          }),
        }));

        const ws0 = new MockWebSocket();
        const ws1 = new MockWebSocket();
        const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
        sockets.set(0, ws0 as unknown as WebSocket);
        sockets.set(1, ws1 as unknown as WebSocket);
        const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
        await claim.call(room, 0, 'Alice');
        await claim.call(room, 1, 'Bob');

        const persisted = structuredClone(setup.mockStorage.storageData.get('state')) as Record<string, unknown>;
        persisted.combatSchemaVersion = 5;
        delete persisted.lastActivityAt;
        if (legacyState === 'shot') persisted.activeShot = { shotId: 1, slot: 0 };
        if (legacyState === 'Zeus strike') persisted.activeZeusStrike = { strikeId: 1, resolveAt: now + 100 };
        setup.mockStorage.storageData.set('state', persisted);
        setup.mockStorage.alarmAt = undefined;

        const restore = async () => {
          const restored = new GameRoom(setup.ctx as DurableObjectState, {});
          Object.defineProperty(restored, 'ctx', { value: setup.ctx });
          await (setup.ctx as { blockConcurrencyWhile: ReturnType<typeof vi.fn> }).blockConcurrencyWhile.mock.results.at(-1)!.value;
          return restored;
        };
        const reloaded = await restore();
        const originalExpiry = now + idleTtlMs;
        expect(setup.mockStorage.alarmAt).toBe(originalExpiry);
        expect(setup.mockStorage.storageData.get('state')).toEqual(persisted);

        let expiresAt = originalExpiry;
        if (legacyState !== 'idle') {
          const wsLegacy = new MockWebSocket();
          (Reflect.get(reloaded, 'sockets') as Map<number, WebSocket>).set(1, wsLegacy as unknown as WebSocket);
          const claimLegacy = Reflect.get(reloaded, 'claimHumanSlot') as (slot: number, name: string, ws: MockWebSocket) => Promise<void>;
          await claimLegacy.call(reloaded, 1, 'Bob', wsLegacy);
          expect(wsLegacy.getLastMessage()).toMatchObject({ reason: 'NEW_GAME_REQUIRED' });
          vi.setSystemTime(originalExpiry);
          setup.mockStorage.alarmAt = undefined;
          await reloaded.alarm();
          expiresAt += idleTtlMs;
          expect(setup.mockStorage.alarmAt).toBe(expiresAt);
        }

        vi.setSystemTime(expiresAt - 1);
        setup.mockStorage.alarmAt = undefined;
        const restored = await restore();
        expect(setup.mockStorage.alarmAt).toBe(expiresAt);
        expect(setup.mockStorage.storageData.get('state')).toEqual(persisted);
        vi.setSystemTime(expiresAt);
        setup.mockStorage.alarmAt = undefined;
        const cancelShotTimeout = vi.fn();
        if (legacyState === 'shot') {
          expect(Reflect.get(restored, 'shotInFlight')).toBe(true);
          expect(Reflect.get(restored, 'awaitingShotFromSlot')).toBe(0);
          Reflect.set(restored, 'cancelShotSettledTimeout', cancelShotTimeout);
        }
        await restored.alarm();
        expect(restored.getRoster()).toBeNull();
        expect(setup.mockStorage.storageData.size).toBe(0);
        expect(Reflect.get(restored, 'shotInFlight')).toBe(false);
        expect(Reflect.get(restored, 'awaitingShotFromSlot')).toBeNull();
        expect(Reflect.get(restored, 'cancelShotSettledTimeout')).toBeNull();
        expect(Reflect.get(restored, 'needsIdleRefreshOnReconnect')).toBe(true);
        expect(Reflect.get(restored, 'needsCombatStorageSync')).toBe(true);
        if (legacyState === 'shot') expect(cancelShotTimeout).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves null prototype on processedFireActionsBySlot after a failed saveState rollback', async () => {
      const setup = createMockCtx();
      const room = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(room, 'ctx', { value: setup.ctx });
      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'rollback-proto-room',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        }),
      }));

      const ws0 = new MockWebSocket();
      const ws1 = new MockWebSocket();
      const sockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      sockets.set(0, ws0 as unknown as WebSocket);
      sockets.set(1, ws1 as unknown as WebSocket);
      const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
      await claim.call(room, 0, 'Alice');
      await claim.call(room, 1, 'Bob');

      const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: unknown) => Promise<void>;
      await handle.call(room, 0, JSON.stringify({
        type: 'FIRE',
        actionId: 'fire-1',
        command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));

      const context = setup.ctx as { storage: { transaction: ReturnType<typeof vi.fn> } };
      context.storage.transaction.mockRejectedValueOnce(new Error('storage failure'));
      const saveState = Reflect.get(room, 'saveState') as () => Promise<void>;
      await expect(saveState.call(room)).rejects.toThrow('storage failure');

      const state = Reflect.get(room, 'state') as {
        processedFireActionsBySlot: Record<number, Record<string, unknown>>;
      };
      expect(Object.getPrototypeOf(state.processedFireActionsBySlot[0])).toBeNull();
    });

    it('validates slotConfigs in fetchCreate, treats Upgrade case-insensitively, and sends null for non-numeric protocolVersion', async () => {
      const setup = createMockCtx();
      const room = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(room, 'ctx', { value: setup.ctx });

      const badLength = await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'bad-slots-length',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }],
        }),
      }));
      expect(badLength.status).toBe(400);

      const badType = await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'bad-slots-type',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'evil' }],
        }),
      }));
      expect(badType.status).toBe(400);

      const postUpgrade = await room.fetch(new Request('http://localhost/internal/create', {
        method: 'POST',
        headers: { Upgrade: 'WebSocket' },
        body: JSON.stringify({
          roomId: 'ws-upgrade-post',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
        }),
      }));
      expect(postUpgrade.status).toBe(404);
      expect(room.getRoster()).toBeNull();

      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'ws-alpha-version-room',
          numPlayers: 2,
          slotConfigs: [
            { type: 'human', aiProfile: 'unused', extra: true },
            { type: 'ai', aiProfile: 'v1-random', extra: true },
          ],
          origin: 'http://localhost:5173',
        }),
      }));
      expect(setup.mockStorage.storageData.get('state')).toMatchObject({
        slotConfigs: [{ type: 'human' }, { type: 'ai', aiProfile: 'v1-random' }],
      });
      expect(room.getRoster()?.slotConfigs).toStrictEqual([
        { type: 'human', color: '#5555FF' }, { type: 'ai', aiProfile: 'v1-random', color: '#FF5555' },
      ]);
      const token = (Reflect.get(room, 'state') as { tokens: string[] }).tokens[0];

      class AlphaSocket extends MockWebSocket {
        public accept = vi.fn();
      }
      let capturedServer!: AlphaSocket;
      class AlphaWebSocketPair {
        public 0: AlphaSocket;
        public 1: AlphaSocket;
        constructor() {
          this[0] = new AlphaSocket();
          this[1] = new AlphaSocket();
          capturedServer = this[1];
        }
      }
      const OriginalResponse = globalThis.Response;
      const WrappedResponse = function (body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        if (init?.status === 101) {
          return { status: 101, webSocket: init.webSocket } as unknown as Response;
        }
        return new OriginalResponse(body, init);
      } as unknown as typeof Response;
      vi.stubGlobal('WebSocketPair', AlphaWebSocketPair);
      vi.stubGlobal('Response', WrappedResponse);
      try {
        const res = await room.fetch(new Request(
          `http://localhost/ws?room=ws-alpha-version-room&slot=0&protocolVersion=abc&token=${encodeURIComponent(token)}`,
          { headers: { Upgrade: 'WebSocket' } },
        ));
        expect(res.status).toBe(101);
        expect(capturedServer.getAllMessages()).toEqual([
          { type: 'PROTOCOL_MISMATCH', requiredVersion: ONLINE_PROTOCOL_VERSION, receivedVersion: null },
        ]);
        expect(capturedServer.closeCode).toBe(4402);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('online gust-v4 weather cycles and v10 protocol (#494)', () => {
    async function createStartedRoom(options: {
      roomId: string;
      numPlayers?: number;
      freeWeapons?: boolean;
      weatherDraws?: number[];
    }) {
      const numPlayers = options.numPlayers ?? 2;
      const setup = createMockCtx();
      const room = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(room, 'ctx', { value: setup.ctx, writable: true });
      const draws = [...(options.weatherDraws ?? [])];
      const nextWeatherRandomSpy = vi.fn(() => (draws.length > 0 ? draws.shift()! : 0.75));
      Object.defineProperty(room, 'nextWeatherRandom', { value: nextWeatherRandomSpy, configurable: true, writable: true });

      const slotConfigs = Array.from({ length: numPlayers }, () => ({ type: 'human' as const }));
      await room.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: options.roomId,
          numPlayers,
          slotConfigs,
          freeWeapons: options.freeWeapons ?? false,
          origin: 'http://localhost:5173',
        }),
      }));

      const sockets = Array.from({ length: numPlayers }, () => new MockWebSocket());
      const roomSockets = Reflect.get(room, 'sockets') as Map<number, WebSocket>;
      const handleClientMessage = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
      const claimHumanSlot = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
      for (let slot = 0; slot < numPlayers; slot++) {
        roomSockets.set(slot, sockets[slot] as unknown as WebSocket);
      }
      for (let slot = 0; slot < numPlayers; slot++) {
        await claimHumanSlot.call(room, slot, `P${slot}`);
      }

      let actionSeq = 0;
      const fireAndSettle = async (
        slot: number,
        deadSlots: boolean[],
        opts?: { awards?: Array<{ playerId: string; amount: number }>; isRoundEnd?: boolean; isDraw?: boolean; roundWinnerId?: string | null },
      ) => {
        const ws = sockets[slot];
        await handleClientMessage.call(room, slot, JSON.stringify({
          type: 'FIRE',
          actionId: `act-${slot}-${++actionSeq}`,
          command: { angle: 45, power: 50, weaponId: 'MISSILE' },
        }));
        const shot = ws.getAllMessages<ShotMessage>().filter((m) => m.type === 'SHOT').at(-1)!;
        const aliveIds = (Reflect.get(room, 'state') as { players: Player[] }).players
          .filter((_, idx) => !deadSlots[idx])
          .map((p) => p.id);
        const isRoundEnd = opts?.isRoundEnd ?? aliveIds.length <= 1;
        const isDraw = opts?.isDraw ?? aliveIds.length === 0;
        const roundWinnerId = opts?.roundWinnerId !== undefined ? opts.roundWinnerId : (aliveIds.length === 1 ? aliveIds[0] : null);
        await handleClientMessage.call(room, slot, JSON.stringify({
          type: 'SHOT_SETTLED', shotId: shot.shotId, slot, deadSlots,
        }));
        const state = Reflect.get(room, 'state') as { authorityEpoch: number; earningsAuthoritySlot: number };
        await handleClientMessage.call(room, state.earningsAuthoritySlot, JSON.stringify({
          type: 'SHOT_EARNINGS',
          players: reportPlayers(room, deadSlots),
          shotId: shot.shotId,
          authorityEpoch: state.authorityEpoch,
          awards: opts?.awards ?? [],
          deadSlots,
          directHitVictimIds: [],
          roundOutcome: { isRoundEnd, isDraw, roundWinnerId },
        }));
        return shot;
      };

      return { setup, room, sockets, handleClientMessage, nextWeatherRandomSpy, fireAndSettle };
    }

    it('leaves shot coordination, inventory and counters untouched without authoritative weather', async () => {
      const { room } = await createStartedRoom({ roomId: 'missing-shot-weather' });
      const state = Reflect.get(room, 'state') as { currentWeather: GustV4Weather | null; players: Player[] };
      state.players[0].inventory.GRENADE = 1;
      state.currentWeather = null;
      const before = structuredClone(state);
      const epoch = Reflect.get(room, 'shotEpoch');
      const fire = Reflect.get(room, 'executeFire') as (
        slot: number, command: ShotMessage['command'], actionId: string, requesterSlot: number,
      ) => Promise<void>;
      await expect(fire.call(room, 0, { weaponId: 'GRENADE', angle: 45, power: 50 }, 'no-weather', 0))
        .rejects.toThrow('Missing authoritative room weather for shot execution');
      expect(Reflect.get(room, 'shotInFlight')).toBe(false);
      expect(Reflect.get(room, 'shotEpoch')).toBe(epoch);
      expect(state).toEqual(before);
    });

    it('checks weather before applying Zeus damage, earnings or round end', async () => {
      const { room, fireAndSettle } = await createStartedRoom({ roomId: 'missing-zeus-weather' });
      const state = Reflect.get(room, 'state') as {
        currentWeather: GustV4Weather | null;
        zeusState: { shotsWithoutEarnings: number };
        activeZeusStrike: { strikeId: number } | null;
      };
      state.zeusState.shotsWithoutEarnings = 9;
      await fireAndSettle(0, [false, false]);
      const strike = state.activeZeusStrike;
      if (!strike) throw new Error('Expected an active strike');
      // Isolate the resolution guard from the earlier room compatibility check.
      const buildStart = Reflect.get(room, 'buildGameStartMessage') as () => GameStartMessage | null;
      const start = buildStart.call(room);
      expect(start).not.toBeNull();
      Object.defineProperty(room, 'buildGameStartMessage', { value: () => start });
      state.currentWeather = null;
      const before = structuredClone(state);
      const resolve = Reflect.get(room, 'resolveZeusStrike') as (id: number) => Promise<void>;
      await expect(resolve.call(room, strike.strikeId))
        .rejects.toThrow('Missing authoritative room weather for Zeus strike resolution');
      expect(state).toEqual(before);
    });

    it('prepares opening round with gust-v4 weather (wind=0) while preserving deterministic terrain and spawn positions', async () => {
      const { room, sockets } = await createStartedRoom({ roomId: 'gust-open-1', numPlayers: 2 });
      const state = Reflect.get(room, 'state') as {
        map: RoundMap;
        currentWeather: GustV4Weather;
        weatherCycle: number;
        weatherCyclePassages: number[];
        players: Player[];
      };

      expect(state.map.wind).toBe(0);
      expect(isGustV4Weather(state.map.weather, ROUND_HEIGHT)).toBe(true);
      expect(state.currentWeather).toEqual(state.map.weather);
      expect(state.weatherCycle).toBe(1);
      expect(state.weatherCyclePassages).toEqual([]);

      // Verify identical terrain heights, materials and spawn positions against direct prepareRound with same room seed
      const directRng = createSeededRNG(seedFromRoomRound('gust-open-1:preparation:0', 1));
      const direct = prepareRound(structuredClone(state.players), ROUND_WIDTH, ROUND_HEIGHT, 1, () => directRng.next());
      expect(direct.ok).toBe(true);
      if (!direct.ok) throw new Error(direct.reason);
      expect(state.map.heights).toEqual(direct.map.heights);
      expect(state.map.materials).toEqual(direct.map.materials);
      expect(state.map.weather).toEqual(direct.map.weather);
      for (let i = 0; i < state.players.length; i++) {
        expect(state.players[i].tank.position).toEqual(direct.players[i].tank.position);
      }

      const startMsg = sockets[0].getAllMessages<GameStartMessage>().find((m) => m.type === 'GAME_START');
      expect(startMsg?.map.wind).toBe(0);
      expect(startMsg?.map.weather).toEqual(state.map.weather);
    });

    it('advances weather cycles after all surviving players act (2 and 4 players, including mid-cycle and shooter self-elimination)', async () => {
      // 2-player cycle: draws [0.1, 0.2, 0.8] -> active gust (new) on cycle 2
      const twoP = await createStartedRoom({
        roomId: 'cycle-2p',
        numPlayers: 2,
        weatherDraws: [0.1, 0.8, 0.9, 0.9, 0.6],
      });
      const st2 = () => Reflect.get(twoP.room, 'state') as {
        currentWeather: GustV4Weather;
        weatherCycle: number;
        weatherCyclePassages: string[];
      };
      const openingWeather = { ...st2().currentWeather };
      const shot1 = await twoP.fireAndSettle(0, [false, false]);
      expect(shot1.weatherCycle).toBe(1);
      expect(shot1.weather).toEqual(openingWeather);
      expect(st2().weatherCycle).toBe(1);
      expect(st2().weatherCyclePassages).toEqual(['player-1']);

      const shot2 = await twoP.fireAndSettle(1, [false, false]);
      expect(shot2.weatherCycle).toBe(1);
      expect(st2().weatherCycle).toBe(2);
      expect(st2().weatherCyclePassages).toEqual([]);
      expect(st2().currentWeather.baseSpeed).toBe(openingWeather.baseSpeed);
      expect(st2().currentWeather.referenceY).toBe(openingWeather.referenceY);
      expect(st2().currentWeather.gustSpeed).not.toBe(0);

      // Next STATE_UPDATE carries cycle 2 weather
      const lastUpdate = twoP.sockets[0].getAllMessages<StateUpdateMessage>()
        .filter((m) => m.type === 'STATE_UPDATE')
        .at(-1);
      expect(lastUpdate?.weatherCycle).toBe(2);
      expect(lastUpdate?.weather).toEqual(st2().currentWeather);

      // 4-player cycle with mid-cycle elimination and shooter self-elimination:
      // Alive slots: 0, 1, 2, 3. Slot 0 eliminates slot 2 -> alive: 0, 1, 3.
      // Slot 1 acts -> passages [0, 1]. Slot 3 self-eliminates -> alive: 0, 1 -> cycle completes immediately!
      const fourP = await createStartedRoom({
        roomId: 'cycle-4p',
        numPlayers: 4,
        weatherDraws: [0.6], // calm cycle 2
      });
      const st4 = () => Reflect.get(fourP.room, 'state') as {
        currentWeather: GustV4Weather;
        weatherCycle: number;
        weatherCyclePassages: number[];
      };
      await fourP.fireAndSettle(0, [false, false, true, false]);
      expect(st4().weatherCycle).toBe(1);
      await fourP.fireAndSettle(1, [false, false, true, false]);
      expect(st4().weatherCycle).toBe(1);
      await fourP.fireAndSettle(3, [false, false, true, true]);
      expect(st4().weatherCycle).toBe(2);
      expect(st4().weatherCyclePassages).toEqual([]);
      expect(st4().currentWeather.gustSpeed).toBe(0);
    });

    it('supports repeated gust -> calm and resets repeat memory on new round via SHOP_FINISH and FREE_ROUND_START', async () => {
      // Paid shop room: force opening weather to have active gust, then repeat (0.1, 0.2), then calm (0.7)
      const paid = await createStartedRoom({
        roomId: 'repeat-paid',
        numPlayers: 2,
        weatherDraws: [0.1, 0.2, 0.7],
      });
      const pState = Reflect.get(paid.room, 'state') as {
        map: RoundMap;
        currentWeather: GustV4Weather;
        weatherCycle: number;
      };
      const activeOpening = makeGustV4Weather({ baseSpeed: pState.map.weather!.baseSpeed, gustSpeed: -140, referenceY: pState.map.weather!.referenceY });
      pState.map.weather = activeOpening;
      pState.currentWeather = { ...activeOpening };

      // Cycle 1 -> 2: draw 0.1 (presence), 0.2 (repeat) => identical gustSpeed -140
      await paid.fireAndSettle(0, [false, false]);
      await paid.fireAndSettle(1, [false, false]);
      expect(pState.weatherCycle).toBe(2);
      expect(pState.currentWeather.gustSpeed).toBe(-140);

      // Cycle 2 -> 3: draw 0.7 => calm (0)
      await paid.fireAndSettle(0, [false, false]);
      await paid.fireAndSettle(1, [false, false]);
      expect(pState.weatherCycle).toBe(3);
      expect(pState.currentWeather.gustSpeed).toBe(0);

      // End round 1 and complete shop -> round 2 resets to cycle 1 with fresh round map weather
      await paid.fireAndSettle(0, [false, true], { isRoundEnd: true, roundWinnerId: 'player-1' });
      await paid.handleClientMessage.call(paid.room, 0, JSON.stringify({ type: 'SHOP_ENTER', roundNumber: 1 }));
      await paid.handleClientMessage.call(paid.room, 0, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'r0' }));
      await paid.handleClientMessage.call(paid.room, 1, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'r1' }));
      const shopFinish = paid.sockets[0].getAllMessages<ShopFinishMessage>().find((m) => m.type === 'SHOP_FINISH');
      expect(shopFinish?.nextRoundNumber).toBe(2);
      expect(isGustV4Weather(shopFinish?.map.weather, ROUND_HEIGHT)).toBe(true);
      expect(pState.weatherCycle).toBe(1);
      expect(pState.currentWeather).toEqual(shopFinish?.map.weather);

      // Free-weapons room: end round 1 -> READY -> FREE_ROUND_START resets to cycle 1 with fresh map weather
      const free = await createStartedRoom({
        roomId: 'repeat-free',
        numPlayers: 2,
        freeWeapons: true,
        weatherDraws: [0.6],
      });
      const fState = Reflect.get(free.room, 'state') as {
        currentWeather: GustV4Weather;
        weatherCycle: number;
      };
      await free.fireAndSettle(0, [false, false]);
      await free.fireAndSettle(1, [false, false]);
      expect(fState.weatherCycle).toBe(2);
      await free.fireAndSettle(0, [false, true], { isRoundEnd: true, roundWinnerId: 'player-1' });
      await free.handleClientMessage.call(free.room, 0, JSON.stringify({ type: 'ROUND_READY', roundNumber: 1, actionId: 'fr0' }));
      await free.handleClientMessage.call(free.room, 1, JSON.stringify({ type: 'ROUND_READY', roundNumber: 1, actionId: 'fr1' }));
      const freeStart = free.sockets[0].getAllMessages<FreeRoundStartMessage>().find((m) => m.type === 'FREE_ROUND_START');
      expect(freeStart?.nextRoundNumber).toBe(2);
      expect(isGustV4Weather(freeStart?.map.weather, ROUND_HEIGHT)).toBe(true);
      expect(fState.weatherCycle).toBe(1);
      expect(fState.currentWeather).toEqual(freeStart?.map.weather);
    });

    it('defers cycle change on Zeus appointment until strike resolves, rolls if round continues, and skips roll if strike ends round', async () => {
      // 3-player room: Zeus strikes player 2 while players 0 and 1 survive -> cycle completes on strike resolution
      const cont = await createStartedRoom({
        roomId: 'zeus-cycle-continue',
        numPlayers: 3,
        weatherDraws: [0.1, 0.9, 0.8, 0.8], // active new gust for cycle 2
      });
      const cState = Reflect.get(cont.room, 'state') as {
        currentWeather: GustV4Weather;
        weatherCycle: number;
        weatherCyclePassages: string[];
        zeusState: { shotsWithoutEarnings: number; activeZeusId: string | null };
        players: Player[];
      };
      // Set shotsWithoutEarnings to threshold - 1 right before the last passage of cycle 1 (5 rotations * 3 alive - 1 = 14)
      await cont.fireAndSettle(0, [false, false, false]);
      await cont.fireAndSettle(1, [false, false, false]);
      cState.zeusState.shotsWithoutEarnings = 3 * 5 - 1;
      const beforeZeusWeather = { ...cState.currentWeather };
      cont.nextWeatherRandomSpy.mockClear();

      // Slot 2 fires the last passage of cycle 1 with 0 earnings -> triggers Zeus appointment!
      await cont.fireAndSettle(2, [false, false, false]);
      expect(cState.zeusState.activeZeusId).not.toBeNull();
      // Cycle must NOT advance yet before the Zeus strike executes
      expect(cState.weatherCycle).toBe(1);
      expect(cState.currentWeather).toEqual(beforeZeusWeather);
      expect(cont.nextWeatherRandomSpy).not.toHaveBeenCalled();

      // Now Zeus strike resolves -> 2 survivors remain -> cycle 2 rolls!
      const strikeId = (Reflect.get(cont.room, 'state') as { activeZeusStrike: { strikeId: number } | null }).activeZeusStrike?.strikeId;
      expect(strikeId).toBeDefined();
      const completeZeusStrike = Reflect.get(cont.room, 'completeZeusStrike') as (id: number) => Promise<void>;
      await completeZeusStrike.call(cont.room, strikeId!);

      expect(cState.weatherCycle).toBe(2);
      expect(cState.weatherCyclePassages).toEqual([]);
      expect(cState.currentWeather.gustSpeed).not.toBe(0);
      const applied = cont.sockets[0].getAllMessages<ZeusStrikeAppliedMessage>().find((m) => m.type === 'ZEUS_STRIKE_APPLIED');
      expect(applied?.weatherCycle).toBe(2);
      expect(applied?.weather).toEqual(cState.currentWeather);
      const zeusStateMsg = cont.sockets[0].getAllMessages<ZeusStateMessage>().filter((m) => m.type === 'ZEUS_STATE').at(-1);
      expect(zeusStateMsg?.weatherCycle).toBe(2);
      expect(zeusStateMsg?.weather).toEqual(cState.currentWeather);

      // 2-player room: Zeus strike ends the round -> NO weather roll
      const endRoom = await createStartedRoom({ roomId: 'zeus-cycle-end', numPlayers: 2 });
      const eState = Reflect.get(endRoom.room, 'state') as {
        currentWeather: GustV4Weather;
        weatherCycle: number;
        zeusState: { shotsWithoutEarnings: number; activeZeusId: string | null };
        activeZeusStrike: { strikeId: number } | null;
        players: Player[];
      };
      await endRoom.fireAndSettle(0, [false, false]);
      eState.zeusState.shotsWithoutEarnings = 2 * 5 - 1;
      endRoom.nextWeatherRandomSpy.mockClear();
      await endRoom.fireAndSettle(1, [false, false]);
      expect(eState.zeusState.activeZeusId).not.toBeNull();
      expect(eState.activeZeusStrike).not.toBeNull();
      await completeZeusStrike.call(endRoom.room, eState.activeZeusStrike!.strikeId);
      expect(endRoom.nextWeatherRandomSpy).not.toHaveBeenCalled();
      expect(eState.weatherCycle).toBe(1);
    });

    it('does not roll weather when an active shot is abandoned without report', async () => {
      const { room, handleClientMessage, nextWeatherRandomSpy, fireAndSettle } = await createStartedRoom({
        roomId: 'abandoned-no-roll',
        numPlayers: 2,
      });
      await fireAndSettle(0, [false, false]);
      nextWeatherRandomSpy.mockClear();
      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'FIRE',
        actionId: 'abandoned-shot',
        command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      // Disconnect all sockets and expire report recovery so the room closes the round without report (abandonedShotId)
      (Reflect.get(room, 'sockets') as Map<number, WebSocket>).clear();
      const activeShot = (Reflect.get(room, 'state') as { activeShot: { reportRecovery?: { deadlineAt: number } } }).activeShot;
      activeShot.reportRecovery = { deadlineAt: Date.now() - 1 };
      const recoverShotReport = Reflect.get(room, 'recoverShotReport') as () => Promise<void>;
      await recoverShotReport.call(room);
      expect(nextWeatherRandomSpy).not.toHaveBeenCalled();
      expect((Reflect.get(room, 'state') as { weatherCycle: number }).weatherCycle).toBe(1);
    });

    it('restores the committed turn and withholds STATE_UPDATE when persisting cycle 2 fails', async () => {
      const { setup, room, sockets, handleClientMessage, fireAndSettle, nextWeatherRandomSpy } = await createStartedRoom({
        roomId: 'rollback-cycle',
        numPlayers: 2,
        weatherDraws: [0.1, 0.9, 0.8, 0.8],
      });
      await fireAndSettle(0, [false, false]);

      // Slot 1 fires and settles; fail storage transaction when SHOT_EARNINGS tries to advance cycle
      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'FIRE',
        actionId: 'fail-cycle-shot',
        command: { angle: 45, power: 50, weaponId: 'MISSILE' },
      }));
      const shot2 = sockets[1].getAllMessages<ShotMessage>().filter((m) => m.type === 'SHOT').at(-1)!;
      await handleClientMessage.call(room, 1, JSON.stringify({
        type: 'SHOT_SETTLED', shotId: shot2.shotId, slot: 1, deadSlots: [false, false],
      }));

      const { currentWeather, authorityEpoch, earningsAuthoritySlot } = room.getRoster()!;
      if (earningsAuthoritySlot === null) throw new Error('Expected an earnings authority');
      const before = {
        currentWeather: structuredClone(currentWeather),
        weatherCycle: 1,
        weatherCyclePassages: ['player-1'],
        currentPlayerIndex: 1,
      };
      expect(room.getRoster()).toMatchObject(before);
      nextWeatherRandomSpy.mockClear();
      sockets[0].sent.length = 0;
      sockets[1].sent.length = 0;

      // Let earnings and Zeus evaluation commit. Fail only after the new cycle has been staged.
      const transaction = setup.storage.transaction.getMockImplementation()!;
      setup.storage.transaction.mockImplementation((callback) => transaction(async (txn) => {
        await callback(txn);
        const staged = await txn.get('state') as { weatherCycle: number };
        if (staged.weatherCycle === 2) throw new Error('cycle storage failure');
      }));

      await expect(
        handleClientMessage.call(room, earningsAuthoritySlot, JSON.stringify({
          type: 'SHOT_EARNINGS',
          players: reportPlayers(room, [false, false]),
          shotId: shot2.shotId,
          authorityEpoch,
          awards: [],
          deadSlots: [false, false],
          directHitVictimIds: [],
          roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
        })),
      ).rejects.toThrow('cycle storage failure');

      expect(nextWeatherRandomSpy).toHaveBeenCalled();
      const committed = {
        ...before,
        activeShot: { shotId: shot2.shotId, earningsApplied: true, zeusEvaluated: true },
      };
      expect(room.getRoster()).toMatchObject(committed);
      expect(setup.mockStorage.storageData.get('state')).toMatchObject(committed);
      for (const socket of sockets) {
        const types = socket.getAllMessages<{ type: string }>().map((m) => m.type);
        expect(types).toContain('SHOT_EARNINGS_APPLIED');
        expect(types).not.toContain('STATE_UPDATE');
      }
    });

    it('restores exact weather, weatherCycle, and weatherCyclePassages across DO restarts without calling nextWeatherRandom', async () => {
      const { setup, room, fireAndSettle } = await createStartedRoom({
        roomId: 'do-restart-weather',
        numPlayers: 2,
        weatherDraws: [0.1, 0.9, 0.85, 0.85],
      });
      // Complete cycle 1 -> cycle 2, then record 1 passage in cycle 2 (mid-cycle)
      await fireAndSettle(0, [false, false]);
      await fireAndSettle(1, [false, false]);
      await fireAndSettle(0, [false, false]);

      const before = Reflect.get(room, 'state') as {
        currentWeather: GustV4Weather;
        weatherCycle: number;
        weatherCyclePassages: string[];
      };
      expect(before.weatherCycle).toBe(2);
      expect(before.weatherCyclePassages).toEqual(['player-1']);

      const restored = new GameRoom(setup.ctx as DurableObjectState, {});
      Object.defineProperty(restored, 'ctx', { value: setup.ctx, writable: true });
      const restartRng = vi.fn(() => { throw new Error('must not roll on restart'); });
      Object.defineProperty(restored, 'nextWeatherRandom', { value: restartRng, configurable: true });
      const initPromise = setup.blockConcurrencyWhile.mock.results.at(-1)?.value;
      if (initPromise instanceof Promise) await initPromise;

      const after = Reflect.get(restored, 'state') as {
        currentWeather: GustV4Weather;
        weatherCycle: number;
        weatherCyclePassages: string[];
      };
      expect(after.currentWeather).toEqual(before.currentWeather);
      expect(after.weatherCycle).toBe(2);
      expect(after.weatherCyclePassages).toEqual(['player-1']);
      expect(restartRng).not.toHaveBeenCalled();
    });

    it('rejects SHOT_EARNINGS with PHYSICS_MISMATCH when client simulated with a different cycle weather', async () => {
      const { room, sockets, handleClientMessage } = await createStartedRoom({
        roomId: 'physics-mismatch-weather',
        numPlayers: 2,
      });
      const state = Reflect.get(room, 'state') as {
        map: RoundMap;
        currentWeather: GustV4Weather;
        players: Player[];
        initialRoundPlayers: Player[];
        authorityEpoch: number;
        earningsAuthoritySlot: number;
      };
      // Configure a strong gust on active cycle 1 and flat terrain so impact clearly depends on gustSpeed
      const gusty = makeGustV4Weather({ baseSpeed: 0, gustSpeed: 280, referenceY: 300 });
      state.map.heights.fill(300);
      state.map.materials.fill(terrainTypes.TERRAIN_MATERIAL.DIRT);
      state.map.weather = gusty;
      state.currentWeather = { ...gusty };
      state.players[0].tank.position = { x: 120, y: 300 };
      state.players[1].tank.position = { x: 300, y: 300 };
      state.initialRoundPlayers = structuredClone(state.players);
      await (Reflect.get(room, 'saveState') as () => Promise<void>).call(room);

      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'FIRE',
        actionId: 'mismatch-gust',
        command: { angle: 50, power: 55, weaponId: 'MISSILE' },
      }));
      const shot = sockets[0].getAllMessages<ShotMessage>().filter((m) => m.type === 'SHOT').at(-1)!;
      // Replay the exact same shot twice, changing only the gust direction.
      const wrongWeather = makeGustV4Weather({ baseSpeed: 0, gustSpeed: -280, referenceY: 300 });
      const scene = roomPhysics.initialRoomScene(state.map, state.players);
      const wrongScene = actualRoomShot(scene, shot, wrongWeather);
      const trueScene = actualRoomShot(scene, shot, gusty);
      expect(wrongScene.players[1].tank.health).not.toBe(trueScene.players[1].tank.health);
      await handleClientMessage.call(room, 0, JSON.stringify({
        type: 'SHOT_SETTLED', shotId: shot.shotId, slot: 0, deadSlots: [false, false],
      }));
      sockets[0].sent.length = 0;
      const report = (result: roomPhysics.ResolvedRoomShot): ShotEarningsMessage => ({
        type: 'SHOT_EARNINGS',
        players: earningsPlayers(result.players),
        shotId: shot.shotId,
        authorityEpoch: state.authorityEpoch,
        awards: [],
        deadSlots: result.players.map((p) => p.tank.isDead),
        directHitVictimIds: result.directHitVictimIds,
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      });

      await handleClientMessage.call(room, state.earningsAuthoritySlot, JSON.stringify(report(wrongScene)));
      expect(sockets[0].getAllMessages<{ type: string; reason?: string }>()).toContainEqual(
        expect.objectContaining({ type: 'EARNINGS_REJECTED', reason: 'PHYSICS_MISMATCH' }),
      );
      await handleClientMessage.call(room, state.earningsAuthoritySlot, JSON.stringify(report(trueScene)));
      expect(sockets[0].getAllMessages()).toContainEqual(
        expect.objectContaining({ type: 'SHOT_EARNINGS_APPLIED', shotId: shot.shotId }),
      );
    });

    it('handles v9 compatibility: rejects v9 clients with 4402, returns NEW_GAME_REQUIRED for started v9 rooms, and starts waiting v9 lobbies in v10', async () => {
      // 1. v9 client connecting to v10 room gets PROTOCOL_MISMATCH(10, 9) and close 4402
      const setup1 = createMockCtx();
      const room1 = new GameRoom(setup1.ctx as DurableObjectState, {});
      Object.defineProperty(room1, 'ctx', { value: setup1.ctx, writable: true });
      await room1.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'v9-client-reject',
          numPlayers: 2,
          slotConfigs: [{ type: 'human' }, { type: 'human' }],
          origin: 'http://localhost:5173',
        }),
      }));
      const token1 = (Reflect.get(room1, 'state') as { tokens: string[] }).tokens[0];
      class CompatSocket extends MockWebSocket {
        public accept = vi.fn();
      }
      let serverSocket!: CompatSocket;
      class CompatPair {
        public 0 = new CompatSocket();
        public 1 = new CompatSocket();
        constructor() { serverSocket = this[1]; }
      }
      const OrigResponse = globalThis.Response;
      vi.stubGlobal('WebSocketPair', CompatPair);
      vi.stubGlobal('Response', function (body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        if (init?.status === 101) return { status: 101, webSocket: init.webSocket } as unknown as Response;
        return new OrigResponse(body, init);
      } as unknown as typeof Response);
      try {
        await room1.fetch(new Request(
          `http://localhost/ws?room=v9-client-reject&slot=0&protocolVersion=9&token=${encodeURIComponent(token1)}`,
          { headers: { Upgrade: 'WebSocket' } },
        ));
        expect(serverSocket.getAllMessages()).toEqual([
          { type: 'PROTOCOL_MISMATCH', requiredVersion: 10, receivedVersion: 9 },
        ]);
        expect(serverSocket.closeCode).toBe(4402);
      } finally {
        vi.unstubAllGlobals();
      }

      // 2. Started v9 room (persisted scalar wind, no gust-v4 weather) responds NEW_GAME_REQUIRED without erasing stored data
      const started = await createStartedRoom({ roomId: 'v9-started-room', numPlayers: 2 });
      const persistedStarted = structuredClone(started.setup.mockStorage.storageData.get('state') as Record<string, unknown>);
      persistedStarted.combatSchemaVersion = 9;
      (persistedStarted.map as Record<string, unknown>).wind = 25;
      delete (persistedStarted.map as Record<string, unknown>).weather;
      delete persistedStarted.currentWeather;
      delete persistedStarted.weatherCycle;
      delete persistedStarted.weatherCyclePassages;
      started.setup.mockStorage.storageData.set('state', structuredClone(persistedStarted));

      const restoredStarted = new GameRoom(started.setup.ctx as DurableObjectState, {});
      Object.defineProperty(restoredStarted, 'ctx', { value: started.setup.ctx, writable: true });
      const initStarted = started.setup.blockConcurrencyWhile.mock.results.at(-1)?.value;
      if (initStarted instanceof Promise) await initStarted;

      const wsStarted = new MockWebSocket();
      (Reflect.get(restoredStarted, 'sockets') as Map<number, WebSocket>).set(0, wsStarted as unknown as WebSocket);
      const handleStarted = Reflect.get(restoredStarted, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
      await handleStarted.call(restoredStarted, 0, JSON.stringify({
        type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1,
        lastSeenShotId: 0, lastAppliedShopEpoch: 0,
      }));
      expect(wsStarted.getAllMessages()).toContainEqual({
        type: 'ROUND_PREPARATION_FAILED', roundNumber: 1, reason: 'NEW_GAME_REQUIRED',
      });
      // Stored data remains intact
      expect(started.setup.mockStorage.storageData.get('state')).toEqual(persistedStarted);

      // 3. Waiting v9 lobby preserves invitations, settings, colors, reserved names and starts in v10 with gust-v4
      const setupLobby = createMockCtx();
      const lobbyRoom = new GameRoom(setupLobby.ctx as DurableObjectState, {});
      Object.defineProperty(lobbyRoom, 'ctx', { value: setupLobby.ctx, writable: true });
      const color0 = TANK_COLOR_POOL[0];
      const color1 = TANK_COLOR_POOL[4];
      await lobbyRoom.fetchCreate(new Request('http://localhost/internal/create', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 'v9-waiting-lobby',
          numPlayers: 2,
          freeAdvisor: false,
          slotConfigs: [
            { type: 'human', name: 'Alice', color: color0 },
            { type: 'human', color: color1 },
          ],
          origin: 'http://localhost:5173',
        }),
      }));
      const lobbyWs0 = new MockWebSocket();
      (Reflect.get(lobbyRoom, 'sockets') as Map<number, WebSocket>).set(0, lobbyWs0 as unknown as WebSocket);
      const lobbyClaim = Reflect.get(lobbyRoom, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
      await lobbyClaim.call(lobbyRoom, 0, 'Alice');

      // Simulate v9 storage shape (missing currentWeather / weatherCycle / weatherCyclePassages)
      const persistedLobby = structuredClone(setupLobby.mockStorage.storageData.get('state') as Record<string, unknown>);
      persistedLobby.combatSchemaVersion = 9;
      delete persistedLobby.currentWeather;
      delete persistedLobby.weatherCycle;
      delete persistedLobby.weatherCyclePassages;
      setupLobby.mockStorage.storageData.set('state', persistedLobby);

      const restoredLobby = new GameRoom(setupLobby.ctx as DurableObjectState, {});
      Object.defineProperty(restoredLobby, 'ctx', { value: setupLobby.ctx, writable: true });
      const initLobby = setupLobby.blockConcurrencyWhile.mock.results.at(-1)?.value;
      if (initLobby instanceof Promise) await initLobby;

      const lobbyState = Reflect.get(restoredLobby, 'state') as {
        tokens: string[];
        freeAdvisor: boolean;
        slotConfigs: Array<{ color?: string }>;
        slotNames: Record<number, string>;
        players: Player[];
        started: boolean;
        map: RoundMap | null;
        currentWeather: GustV4Weather | null;
        weatherCycle: number;
      };
      expect(restoredLobby.getRoster()?.combatSchemaVersion).toBe(9);
      expect(lobbyState.tokens).toEqual(persistedLobby.tokens);
      expect(lobbyState.freeAdvisor).toBe(false);
      expect(lobbyState.slotConfigs.map((s) => s.color)).toEqual([color0, color1]);
      expect(lobbyState.slotNames[0]).toBe('Alice');

      const wsA = new MockWebSocket();
      const wsB = new MockWebSocket();
      const restoredSockets = Reflect.get(restoredLobby, 'sockets') as Map<number, WebSocket>;
      restoredSockets.set(0, wsA as unknown as WebSocket);
      restoredSockets.set(1, wsB as unknown as WebSocket);
      const restoredClaim = Reflect.get(restoredLobby, 'claimHumanSlot') as (slot: number, name: string) => Promise<void>;
      await restoredClaim.call(restoredLobby, 1, 'Bob');

      expect(restoredLobby.getRoster()?.combatSchemaVersion).toBe(10);
      expect(setupLobby.mockStorage.storageData.get('state')).toMatchObject({ combatSchemaVersion: 10, freeAdvisor: false });
      expect(lobbyState.started).toBe(true);
      expect(lobbyState.players[0].name).toBe('Alice');
      expect(lobbyState.players[1].name).toBe('Bob');
      expect(lobbyState.map?.wind).toBe(0);
      expect(isGustV4Weather(lobbyState.map?.weather, ROUND_HEIGHT)).toBe(true);
      expect(lobbyState.currentWeather).toEqual(lobbyState.map?.weather);
      expect(lobbyState.weatherCycle).toBe(1);
    });

    it('marks a started room incompatible when weatherCycle is 1 but currentWeather.gustSpeed differs from map.weather', async () => {
      const started = await createStartedRoom({ roomId: 'v10-cycle1-mismatch', numPlayers: 2 });
      const persisted = structuredClone(started.setup.mockStorage.storageData.get('state') as Record<string, unknown>);
      const mapWeather = (persisted.map as { weather: GustV4Weather }).weather;
      persisted.weatherCycle = 1;
      persisted.currentWeather = { ...mapWeather, gustSpeed: mapWeather.gustSpeed === 0 ? 120 : 0 };
      started.setup.mockStorage.storageData.set('state', persisted);

      const restored = new GameRoom(started.setup.ctx as DurableObjectState, {});
      Object.defineProperty(restored, 'ctx', { value: started.setup.ctx, writable: true });
      const init = started.setup.blockConcurrencyWhile.mock.results.at(-1)?.value;
      if (init instanceof Promise) await init;

      const ws = new MockWebSocket();
      (Reflect.get(restored, 'sockets') as Map<number, WebSocket>).set(0, ws as unknown as WebSocket);
      const handle = Reflect.get(restored, 'handleClientMessage') as (slot: number, raw: string) => Promise<void>;
      await handle.call(restored, 0, JSON.stringify({
        type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 1,
        lastSeenShotId: 0, lastAppliedShopEpoch: 0,
      }));
      expect(ws.getAllMessages()).toContainEqual({
        type: 'ROUND_PREPARATION_FAILED', roundNumber: 1, reason: 'NEW_GAME_REQUIRED',
      });
    });

    it('fails completeShopPhase cleanly without mutating shopSession or lastCompletedShop when prepared map lacks gust-v4 weather', async () => {
      const { room, sockets, handleClientMessage } = await createStartedRoom({ roomId: 'v10-shop-missing-gust', numPlayers: 2 });
      const state = Reflect.get(room, 'state') as { roundEnded: boolean; map: RoundMap | null; players: Player[] };
      state.roundEnded = true;
      const enter = Reflect.get(room, 'handleShopEnter') as (slot: number, round: number) => Promise<void>;
      await enter.call(room, 0, 1);
      await handleClientMessage.call(room, 0, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-0' }));

      const prepareSpy = vi.spyOn(room as unknown as { prepareRoomRound: (players: Player[], round: number) => unknown }, 'prepareRoomRound')
        .mockReturnValueOnce({
          ok: true,
          map: { ...state.map!, roundNumber: 2, wind: 10, weather: undefined },
          players: structuredClone(state.players),
        });

      await handleClientMessage.call(room, 1, JSON.stringify({ type: 'SHOP_READY', shopEpoch: 1, actionId: 'ready-1' }));
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      const after = room.getRoster()!;
      expect(after.shopSession).not.toBeNull();
      expect(after.lastCompletedShop).toBeNull();
      expect(after.roundNumber).toBe(1);
      expect(sockets[0].getAllMessages()).toContainEqual({
        type: 'ROUND_PREPARATION_FAILED', reason: 'EXHAUSTED', roundNumber: 2,
      });
    });
  });
});
