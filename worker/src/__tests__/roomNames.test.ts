import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameRoom } from '../game-room';
import { fillReservedSeatNames, resolveRoomSeatNames } from '../roomSlots';
import {
  JOIN_NAME_REJECTED_CLOSE_CODE,
  ONLINE_PROTOCOL_VERSION,
  isStrictOnlineMessage,
  type GameStartMessage,
  type JoinNameRejectedMessage,
} from '../../../src/game/online/protocol';
import type { CreateRoomResponse, ServerRosterUpdate } from '../../../src/types/room';

// Unique and reserved names per seat in the online lobby (#491).

beforeEach(() => {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    value: (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]),
  });
});
afterEach(() => { vi.restoreAllMocks(); });

class MockWebSocket {
  public sent: string[] = [];
  public readyState = 1;
  public closeCode: number | undefined;
  public send(data: string): void { this.sent.push(data); }
  public close(code?: number): void { this.closeCode = code; this.readyState = 3; }
  public messages<T extends { type: string }>(type: T['type']): T[] {
    return this.sent.map((raw) => JSON.parse(raw) as T).filter((message) => message.type === type);
  }
}

type Seat = { type: 'human' | 'ai'; aiProfile?: string; name?: unknown };

function createMockCtx() {
  const storageData = new Map<string, unknown>();
  let activeData = storageData;
  const ops = {
    get: vi.fn(async (key: string) => structuredClone(activeData.get(key))),
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === 'string') activeData.set(key, structuredClone(value));
      else for (const [entryKey, entryValue] of Object.entries(key)) activeData.set(entryKey, structuredClone(entryValue));
    }),
    delete: vi.fn(async (key: string | string[]) => {
      if (typeof key === 'string') return activeData.delete(key);
      return key.reduce((count, entry) => count + Number(activeData.delete(entry)), 0);
    }),
    list: vi.fn(async (options: { prefix: string }) =>
      new Map([...activeData].filter(([key]) => key.startsWith(options.prefix)))),
  };
  const storage = {
    ...ops,
    deleteAll: vi.fn(async () => { activeData.clear(); }),
    getAlarm: vi.fn(async () => null),
    setAlarm: vi.fn(async () => {}),
    transaction: vi.fn(async (callback: (txn: typeof ops & { setAlarm: () => Promise<void>; deleteAlarm: () => Promise<void> }) => Promise<void>) => {
      const staged = structuredClone(storageData);
      activeData = staged;
      try {
        await callback({ ...ops, setAlarm: async () => {}, deleteAlarm: async () => {} });
        storageData.clear();
        for (const [key, value] of staged) storageData.set(key, value);
      } finally { activeData = storageData; }
    }),
  };
  const ctx = { blockConcurrencyWhile: vi.fn(async (cb: () => Promise<void>) => { await cb(); }), waitUntil: vi.fn(), storage };
  return { ctx, storage, storageData };
}

async function createRoom(slotConfigs: Seat[], extra: Record<string, unknown> = {}) {
  const setup = createMockCtx();
  const room = new GameRoom(setup.ctx as unknown as DurableObjectState, {});
  Object.defineProperty(room, 'ctx', { value: setup.ctx });
  const response = await room.fetchCreate(new Request('http://localhost/internal/create', {
    method: 'POST',
    body: JSON.stringify({ roomId: 'names', numPlayers: slotConfigs.length, slotConfigs, origin: 'http://localhost:5173', ...extra }),
  }));
  const restart = async (): Promise<GameRoom> => {
    const restored = new GameRoom(setup.ctx as unknown as DurableObjectState, {});
    Object.defineProperty(restored, 'ctx', { value: setup.ctx });
    await setup.ctx.blockConcurrencyWhile.mock.results.at(-1)!.value;
    return restored;
  };
  return { room, response, restart, ...setup };
}

function sockets(room: GameRoom): Map<number, WebSocket> {
  return Reflect.get(room, 'sockets') as Map<number, WebSocket>;
}

/** Connects a socket to the seat, then lets the room check its name as the deferred claim does. */
async function join(room: GameRoom, slot: number, name: string | undefined): Promise<MockWebSocket> {
  const socket = new MockWebSocket();
  sockets(room).set(slot, socket as unknown as WebSocket);
  const claim = Reflect.get(room, 'claimHumanSlot') as (slot: number, name: string | undefined, ws: WebSocket) => Promise<void>;
  await claim.call(room, slot, name, socket as unknown as WebSocket);
  return socket;
}

class MockUpgradeWebSocket extends MockWebSocket {
  public accept = vi.fn();
  public addEventListener = vi.fn();
}

/**
 * Opens the seat through the real upgrade route, so the room reads the name from the URL,
 * then waits for the deferred claim. Node refuses a 101 Response, hence the stubs.
 */
async function upgrade(
  room: GameRoom,
  ctx: { waitUntil: ReturnType<typeof vi.fn> },
  slot: number,
  name?: string,
): Promise<MockUpgradeWebSocket> {
  let server: MockUpgradeWebSocket | undefined;
  const OriginalResponse = globalThis.Response;
  vi.stubGlobal('WebSocketPair', class {
    public 0 = new MockUpgradeWebSocket();
    public 1 = new MockUpgradeWebSocket();
    constructor() { server = this[1]; }
  });
  vi.stubGlobal('Response', function (body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
    return init?.status === 101
      ? { status: 101, webSocket: init.webSocket } as unknown as Response
      : new OriginalResponse(body, init);
  });
  try {
    const query = new URLSearchParams({
      room: 'names', slot: String(slot), token: room.getRoster()!.tokens[slot],
      protocolVersion: String(ONLINE_PROTOCOL_VERSION),
    });
    if (name !== undefined) query.set('name', name);
    const response = await room.fetch(new Request(`http://localhost/ws?${query}`, { headers: { Upgrade: 'websocket' } }));
    expect(response.status).toBe(101);
    await ctx.waitUntil.mock.calls.at(-1)?.[0];
  } finally {
    vi.unstubAllGlobals();
  }
  if (!server) throw new Error('The upgrade did not open a server socket');
  return server;
}

function preview(room: GameRoom, slot: number) {
  return room.fetch(new Request('http://localhost/api/rooms/names/join', {
    method: 'POST', body: JSON.stringify({ slot, token: room.getRoster()!.tokens[slot] }),
  }));
}

describe('seat names at room creation (#491)', () => {
  it('reserves the host and AI names, trims them and keeps seat order', async () => {
    const { room, response } = await createRoom([
      { type: 'ai', aiProfile: 'v4-smart', name: 'Robo' },
      { type: 'human', name: ' Alice ' },
      { type: 'human' },
    ]);
    expect(response.status).toBe(200);
    const created = await response.json() as CreateRoomResponse;
    expect(created.slots.map(({ slot, type, name }) => ({ slot, type, name }))).toEqual([
      { slot: 0, type: 'ai', name: 'Robo' },
      { slot: 1, type: 'human', name: 'Alice' },
      { slot: 2, type: 'human', name: undefined },
    ]);
    expect(room.getRoster()!.slotNames).toEqual(['Robo', 'Alice', null]);
  });

  it('generates the names a historical request omits, avoiding every reserved name', async () => {
    const { room } = await createRoom([
      { type: 'ai' }, { type: 'human' }, { type: 'ai', aiProfile: 'v1-random', name: 'Joueur 2' }, { type: 'ai' },
    ]);
    // Seat 1 would be "Joueur 2", already taken by an AI; both unnamed AIs count the Simple profile.
    expect(room.getRoster()!.slotNames).toEqual(['Simple-1', 'Joueur 2-1', 'Joueur 2', 'Simple-2']);
  });

  it.each([
    ['no human seat', [{ type: 'ai' }, { type: 'ai' }]],
    ['a name on a guest seat', [{ type: 'human' }, { type: 'human', name: 'Guest' }]],
    ['an empty name', [{ type: 'human', name: ' ' }, { type: 'ai' }]],
    ['a lone high surrogate in JSON', [{ type: 'human', name: 'A\ud83d' }, { type: 'ai' }]],
    ['a lone low surrogate in JSON', [{ type: 'human' }, { type: 'ai', name: '\ude00B' }]],
    ['a name over 16 characters', [{ type: 'human', name: 'X'.repeat(17) }, { type: 'ai' }]],
    ['a non-string name', [{ type: 'human', name: ['Alice'] }, { type: 'ai' }]],
    ['a case-insensitive duplicate', [{ type: 'human', name: 'Éric' }, { type: 'ai', name: 'éRIC' }]],
  ] as Array<[string, Seat[]]>)('refuses %s with HTTP 400 without creating the room', async (_label, seats) => {
    const { room, response, storage } = await createRoom(seats);
    expect(response.status).toBe(400);
    expect(room.getRoster()).toBeNull();
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('reserves complete emoji up to the UTF-16 limit', async () => {
    const name = 'A'.repeat(14) + '😀';
    const { room, response } = await createRoom([{ type: 'human', name }, { type: 'ai', name: '🤖' }]);
    expect(response.status).toBe(200);
    expect(room.getRoster()!.slotNames).toEqual([name, '🤖']);
  });

  it('resolves names without truncation and fills AI seats like the local menu', () => {
    expect(resolveRoomSeatNames([{ type: 'human', name: 'X'.repeat(16) }, { type: 'ai' }]))
      .toEqual({ hostSlot: 0, names: ['X'.repeat(16), 'Simple'] });
    expect(fillReservedSeatNames(
      [{ type: 'human' }, { type: 'ai', aiProfile: 'v3-sniper' }, { type: 'ai', aiProfile: 'v3-sniper' }],
      ['Sniper-1', null, null],
      null,
    )).toEqual(['Sniper-1', 'Sniper', 'Sniper-2']);
  });
});

describe('join preview (#491)', () => {
  it('stays read-only and lists the reserved names, with the seat\'s own reservation', async () => {
    const { room, storage } = await createRoom([{ type: 'human', name: 'Alice' }, { type: 'human' }, { type: 'ai', name: 'Robo' }]);
    storage.transaction.mockClear();
    const guest = await preview(room, 1);
    expect(await guest.json()).toMatchObject({ takenNames: ['Alice', 'Robo'] });
    const host = await preview(room, 0);
    expect(await host.json()).toMatchObject({ reservedName: 'Alice', takenNames: ['Alice', 'Robo'] });
    expect(storage.transaction).not.toHaveBeenCalled();
    expect(room.getRoster()!.slotNames).toEqual(['Alice', null, 'Robo']);
  });
});

describe('guest name reservation (#491)', () => {
  const seats: Seat[] = [{ type: 'human', name: 'Alice' }, { type: 'human' }, { type: 'human' }, { type: 'ai', name: 'Robo' }];

  it.each([
    ['DUPLICATE', ' alice ', 'alice'],
    ['DUPLICATE', 'ROBO', 'ROBO'],
    ['EMPTY', undefined, ''],
    ['EMPTY', '   ', ''],
    ['MALFORMED', 'A\ud83d', ''],
    ['MALFORMED', `${'Y'.repeat(17)}\ud83d`, ''],
    ['TOO_LONG', 'Y'.repeat(17), 'Y'.repeat(17)],
  ])('refuses a %s name with a structured message and the 4409 close, without changing anything', async (reason, name, echoed) => {
    const { room, storage } = await createRoom(seats);
    const host = await join(room, 0, 'Alice');
    const hostMessages = host.sent.length;
    storage.transaction.mockClear();
    const guest = await join(room, 1, name);
    const [rejection] = guest.messages<JoinNameRejectedMessage>('JOIN_NAME_REJECTED');
    expect(rejection).toEqual({ type: 'JOIN_NAME_REJECTED', reason, name: echoed, takenNames: ['Alice', 'Robo'] });
    expect(isStrictOnlineMessage(rejection)).toBe(true);
    expect(guest.closeCode).toBe(JOIN_NAME_REJECTED_CLOSE_CODE);
    expect(sockets(room).has(1)).toBe(false);
    expect(room.getRoster()!.slotNames).toEqual(['Alice', null, null, 'Robo']);
    expect(room.getRoster()!.joinedHumans[1]).toBeUndefined();
    expect(storage.transaction).not.toHaveBeenCalled();
    expect(host.sent).toHaveLength(hostMessages);
  });

  it.each([
    // Cutting at 64 units and then trimming would shorten this to an acceptable "Bob".
    ['spaces crossing the echo bound', `Bob${' '.repeat(61)}X`, 'Bob'],
    ['a name longer than the echo bound', 'Z'.repeat(100), 'Z'.repeat(64)],
  ])('validates the whole URL name before bounding its echo: %s', async (_label, name, echoed) => {
    const { room, ctx, storage } = await createRoom(seats);
    const host = await join(room, 0, 'Alice');
    const hostMessages = host.sent.length;
    storage.transaction.mockClear();
    const guest = await upgrade(room, ctx, 1, name);
    const [rejection] = guest.messages<JoinNameRejectedMessage>('JOIN_NAME_REJECTED');
    expect(rejection).toEqual({ type: 'JOIN_NAME_REJECTED', reason: 'TOO_LONG', name: echoed, takenNames: ['Alice', 'Robo'] });
    expect(isStrictOnlineMessage(rejection)).toBe(true);
    expect(guest.closeCode).toBe(JOIN_NAME_REJECTED_CLOSE_CODE);
    expect(sockets(room).has(1)).toBe(false);
    expect(room.getRoster()!.slotNames).toEqual(['Alice', null, null, 'Robo']);
    expect(room.getRoster()!.joinedHumans[1]).toBeUndefined();
    expect(storage.transaction).not.toHaveBeenCalled();
    expect(host.sent).toHaveLength(hostMessages);
  });

  it('reserves a valid URL name with inner spaces as sent, trimmed only at its ends', async () => {
    const { room, ctx } = await createRoom(seats);
    const guest = await upgrade(room, ctx, 1, '  Bob   Lee  ');
    expect(guest.messages('JOIN_NAME_REJECTED')).toHaveLength(0);
    expect(guest.closeCode).toBeUndefined();
    expect(room.getRoster()!.slotNames).toEqual(['Alice', 'Bob   Lee', null, 'Robo']);
  });

  it('accepts the first claim of a name and refuses the concurrent one', async () => {
    const { room } = await createRoom(seats);
    const [first, second] = await Promise.all([join(room, 1, 'Bob'), join(room, 2, ' BOB ')]);
    expect(first.messages('JOIN_NAME_REJECTED')).toHaveLength(0);
    expect(second.messages<JoinNameRejectedMessage>('JOIN_NAME_REJECTED')[0]).toMatchObject({
      reason: 'DUPLICATE', name: 'BOB', takenNames: ['Alice', 'Bob', 'Robo'],
    });
    expect(room.getRoster()!.slotNames).toEqual(['Alice', 'Bob', null, 'Robo']);
    expect(room.getRoster()!.started).toBe(false);
  });

  it('drops a replaced socket’s pending name even before the old socket reports its close', async () => {
    const { room, ctx } = await createRoom(seats);
    const old = new MockWebSocket();
    const oldSocket = old as unknown as WebSocket;
    const pending = Reflect.get(room, 'pendingClaimNames') as WeakMap<WebSocket, string | undefined>;
    sockets(room).set(1, oldSocket);
    pending.set(oldSocket, 'OldPilot');

    const replacement = await upgrade(room, ctx, 1, 'NewPilot');
    expect(old.closeCode).toBe(4001);
    expect(pending.has(oldSocket)).toBe(false);
    expect(sockets(room).get(1)).toBe(replacement);
    expect(room.getRoster()!.slotNames[1]).toBe('NewPilot');
  });

  it('keeps a reservation through a disconnect: presence leaves, the name stays and wins on reconnect', async () => {
    const { room } = await createRoom(seats);
    const host = await join(room, 0, 'Alice');
    const bob = await join(room, 1, 'Bob');
    const roster = () => host.messages<ServerRosterUpdate>('ROSTER_UPDATE').at(-1)!;
    expect(roster().roster.map(({ slot, name }) => [slot, name])).toEqual([[0, 'Alice'], [1, 'Bob'], [3, 'Robo']]);
    const ai = roster().roster.find(({ slot }) => slot === 3)!;
    expect(ai.type).toBe('ai');
    expect('aiProfile' in ai).toBe(false);

    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
    await disconnect.call(room, 1, bob as unknown as WebSocket);
    expect(room.getRoster()!.joinedHumans[1]).toBeUndefined();
    expect(roster().roster.map(({ slot }) => slot)).toEqual([0, 3]);
    expect(roster().slotNames).toEqual(['Alice', 'Bob', null, 'Robo']);
    expect(await (await preview(room, 1)).json()).toMatchObject({ reservedName: 'Bob' });

    // Another name, or none, never renames the seat.
    const back = await join(room, 1, 'Mallory');
    expect(back.messages('JOIN_NAME_REJECTED')).toHaveLength(0);
    expect(room.getRoster()!.joinedHumans[1].name).toBe('Bob');
    const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string, ws?: WebSocket) => Promise<void>;
    await handle.call(room, 1, JSON.stringify({ type: 'IDENTIFY', name: 'Eve' }), back as unknown as WebSocket);
    expect(room.getRoster()!.slotNames).toEqual(['Alice', 'Bob', null, 'Robo']);
  });

  it('refuses a REQUEST_GAME_START that tries to claim a taken name before the deferred claim', async () => {
    const { room } = await createRoom(seats);
    const socket = new MockWebSocket();
    sockets(room).set(1, socket as unknown as WebSocket);
    (Reflect.get(room, 'pendingClaimNames') as WeakMap<WebSocket, string | undefined>).set(socket as unknown as WebSocket, 'Alice');
    const handle = Reflect.get(room, 'handleClientMessage') as (slot: number, raw: string, ws?: WebSocket) => Promise<void>;
    await handle.call(room, 1, JSON.stringify({
      type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 0, lastSeenShotId: 0, lastAppliedShopEpoch: 0,
    }), socket as unknown as WebSocket);
    expect(socket.messages('JOIN_NAME_REJECTED')).toHaveLength(1);
    expect(socket.messages('GAME_START')).toHaveLength(0);
    expect(room.getRoster()!.slotNames[1]).toBeNull();
  });

  it('starts once every human seat is reserved and connected, with the reserved names, and lets an AI on seat 0 play first', async () => {
    const { room } = await createRoom([{ type: 'ai', aiProfile: 'v4-smart', name: 'Robo' }, { type: 'human', name: 'Alice' }, { type: 'human' }]);
    const host = await join(room, 1, 'Alice');
    expect(room.getRoster()!.started).toBe(false);
    await join(room, 2, 'Bob');
    // The room broadcasts GAME_START and resends it to each human socket (missed-broadcast recovery).
    const starts = host.messages<GameStartMessage>('GAME_START');
    expect(starts.length).toBeGreaterThan(0);
    expect(new Set(starts.map((start) => JSON.stringify(start))).size).toBe(1);
    expect(room.getRoster()!.started).toBe(true);
    expect(starts[0].players.map(({ name, isHuman }) => [name, isHuman])).toEqual([['Robo', false], ['Alice', true], ['Bob', true]]);
    expect(starts[0].currentPlayerIndex).toBe(0);
    expect(isStrictOnlineMessage(starts[0])).toBe(true);
  });
});

describe('waiting lobbies persisted before v9 (#491)', () => {
  async function legacyLobby(joined: Record<number, string>, freeWeapons = true) {
    const setup = await createRoom([{ type: 'human' }, { type: 'human' }, { type: 'ai' }], { freeWeapons: true, freeAdvisor: true });
    const saved = structuredClone(setup.storageData.get('state')) as Record<string, unknown>;
    delete saved.slotNames;
    saved.combatSchemaVersion = 8;
    saved.freeWeapons = freeWeapons;
    saved.joinedHumans = Object.fromEntries(Object.entries(joined).map(([slot, name], index) =>
      [slot, { name, joinedAt: 1, joinOrdinal: index }]));
    setup.storageData.set('state', saved);
    return { ...setup, room: await setup.restart(), saved };
  }

  it('keeps invitations, settings, colors and distinct human names, and names the AIs around them', async () => {
    const { room, saved, storageData } = await legacyLobby({ 0: ' Simple ' });
    const state = room.getRoster()!;
    expect(state.slotNames).toEqual(['Simple', null, 'Simple-1']);
    expect(state.joinedHumans[0].name).toBe('Simple');
    expect(state).toMatchObject({ freeWeapons: true, freeAdvisor: true, tokens: saved.tokens, slotConfigs: saved.slotConfigs });
    expect((storageData.get('state') as { slotNames: unknown }).slotNames).toEqual(['Simple', null, 'Simple-1']);
    const guest = await join(room, 1, 'Bob');
    expect(guest.messages('JOIN_NAME_REJECTED')).toHaveLength(0);
  });

  it('recovers a v8 name cut inside an emoji and reconnects without sending a name', async () => {
    const prefix = 'abcdefghijklmno';
    const truncated = (prefix + '😀').slice(0, 16);
    expect(() => encodeURIComponent(truncated)).toThrow(URIError);
    const { room, ctx, restart, saved } = await legacyLobby({ 1: truncated });
    expect(await (await preview(room, 1)).json()).toMatchObject({ reservedName: prefix, takenNames: [prefix, 'Simple'] });
    const restored = await restart();
    expect(restored.getRoster()).toMatchObject({ tokens: saved.tokens, joinedHumans: { 1: { name: prefix } } });
    const back = await upgrade(restored, ctx, 1);
    expect(back.messages<ServerRosterUpdate>('ROSTER_UPDATE').at(-1)?.slotNames).toEqual([null, prefix, 'Simple']);
    await upgrade(restored, ctx, 0, 'Pilote😀');
    const start = back.messages<GameStartMessage>('GAME_START')[0];
    expect(isStrictOnlineMessage(start)).toBe(true);
    expect(start.players.map(player => player.name)).toEqual(['Pilote😀', prefix, 'Simple']);
  });

  it('keeps valid names first when removing a lone surrogate would cause a collision', async () => {
    const { room } = await legacyLobby({ 0: 'Simple\ud83d', 1: 'SIMPLE' });
    expect(room.getRoster()!.slotNames).toEqual(['Simple-1', 'SIMPLE', 'Simple-2']);
  });

  it('repairs an already migrated reservation even if the seat is disconnected', async () => {
    const { storageData, restart } = await legacyLobby({ 0: 'Pilote😀' });
    const state = storageData.get('state') as Record<string, unknown>;
    state.slotNames = ['Pilote😀', '\ud83d', 'Joueur 2'];
    const restored = await restart();
    expect(restored.getRoster()!.slotNames).toEqual(['Pilote😀', 'Joueur 2-1', 'Joueur 2']);
    expect(restored.getRoster()!.joinedHumans[1]).toBeUndefined();
    expect((await restart()).getRoster()!.slotNames).toEqual(restored.getRoster()!.slotNames);
  });

  it.each([
    { names: ['Alice', null], reason: 'too few persisted names' },
    { names: ['Alice', null, 'Simple', '\ud83d'], reason: 'a broken name beyond the last seat' },
    { names: ['Alice', `${'X'.repeat(17)}\ud83d`, 'Simple'], reason: 'a broken name beyond the v8 limit' },
  ])('requires a new game after restoring $reason', async ({ names }) => {
    const { storageData, restart } = await legacyLobby({ 0: 'Alice' });
    const state = storageData.get('state') as Record<string, unknown>;
    state.slotNames = names;
    const restored = await restart();
    expect(restored.getRoster()).toMatchObject({ legacyNameConflict: true, joinedHumans: { 0: { name: 'Alice' } } });
    const socket = await join(restored, 1, 'Bob');
    expect(socket.messages('ROUND_PREPARATION_FAILED')).toEqual([
      { type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: 1 },
    ]);
    expect(socket.messages('ROSTER_UPDATE')).toHaveLength(0);
    expect((await restart()).getRoster()!.legacyNameConflict).toBe(true);
  });

  it('requires a new game for a legacy lobby with duplicate human names, without renaming anyone', async () => {
    const { room } = await legacyLobby({ 0: 'Alice', 1: 'alice' });
    expect(room.getRoster()!.legacyNameConflict).toBe(true);
    const socket = await join(room, 1, 'Bob');
    expect(socket.messages('ROUND_PREPARATION_FAILED')).toEqual([
      { type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: 1 },
    ]);
    expect(socket.messages('ROSTER_UPDATE')).toHaveLength(0);
    expect(room.getRoster()!.joinedHumans).toMatchObject({ 0: { name: 'Alice' }, 1: { name: 'alice' } });
    expect(room.getRoster()!.started).toBe(false);
  });

  it('leaves a legacy lobby in conflict untouched when a socket of that room disconnects', async () => {
    const { room, storageData } = await legacyLobby({ 0: 'Alice', 1: 'alice' });
    const socket = await join(room, 1, 'Bob');
    const disconnect = Reflect.get(room, 'handleSocketDisconnect') as (slot: number, ws: WebSocket) => Promise<void>;
    await disconnect.call(room, 1, socket as unknown as WebSocket);

    expect(sockets(room).has(1)).toBe(false);
    // The idle expiry may be refreshed, but neither the room nor its saved copy loses a human.
    expect(room.getRoster()!.joinedHumans).toMatchObject({ 0: { name: 'Alice' }, 1: { name: 'alice' } });
    expect((storageData.get('state') as { joinedHumans: unknown }).joinedHumans)
      .toMatchObject({ 0: { name: 'Alice' }, 1: { name: 'alice' } });
    expect(room.getRoster()!.legacyNameConflict).toBe(true);
    expect(socket.messages('ROSTER_UPDATE')).toHaveLength(0);
  });
});
