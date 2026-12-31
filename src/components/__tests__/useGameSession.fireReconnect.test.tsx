import { fragmentCombat } from "../../game/online/combatCatchUp";
import { ONLINE_PROTOCOL_VERSION, type ShotMessage } from "../../game/online/protocol";
import { makeGustV4Weather, makeRoundMap } from "../../game/__tests__/helpers";
// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePlayer, makeOnlineTank } from "../../game/__tests__/helpers";
import { TurnManager } from "../../game/engine/TurnManager";
import { GameEngine } from "../../game/engine/GameEngine";
import type { Player } from "../../types/player";
import type { OnlineCanvasSnapshot } from "../../utils/onlineSession";
import fr from "../../locales/fr.json";
import { CombatStatusAnnouncer } from "../CombatStatusAnnouncer";
import { createEmptyShopSession } from "../gameCanvasReducer";
import { initialRoomScene, replayRoomEventInPlace } from "../../game/online/roomPhysics";
import { useGameSession } from "../useGameSession";

type SessionApi = ReturnType<typeof useGameSession>;

function stubCanvas2d(): CanvasRenderingContext2D {
  return new Proxy(
    {},
    {
      get: () => () => undefined,
    },
  ) as CanvasRenderingContext2D;
}

class MockCombatWebSocket {
  public readonly readyState = WebSocket.OPEN;
  public readonly send = vi.fn();
  public readonly close = vi.fn();
  public onopen: ((event: Event) => void) | null = null;
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;
  public onclose: ((event: CloseEvent) => void) | null = null;

  public receiveCatchUp(players: Player[], payload: { type: string; roundNumber: number; activeShotId: number | null; shots: ReadonlyArray<ShotMessage>; lastFireResult: import("../../game/online/protocol").FireRejectedMessage | null }): void {
    const round = payload.roundNumber;
    const initialPlayers = structuredClone(players).map((p) => ({ ...p, tank: { ...p.tank, isDead: false, health: p.tank.maxHealth } }));
    const messages = fragmentCombat({ freeAdvisor: true, freeWeapons: false, roundNumber: round, map: makeRoundMap(round),
      weather: makeGustV4Weather(), weatherCycle: 1, initialPlayers, players,
      currentPlayerIndex: payload.shots.at(-1)?.slot ?? 0,
      economicRevision: 1, roundEarningsByPlayer: Object.fromEntries(players.map((p) => [p.id, 0])), activeShotId: payload.activeShotId,
      activeShot: payload.activeShotId === null ? null : { ...payload.shots.find((shot) => shot.shotId === payload.activeShotId)!, physicsSeed: 1,
        eventSequence: payload.shots.findIndex((shot) => shot.shotId === payload.activeShotId) + 1,
        shooterSettled: false, earningsApplied: false, zeusEvaluated: false, releaseAt: null, appointment: null },
      authoritySlot: 0, authorityEpoch: 1, lastFireResult: payload.lastFireResult,
      completedShop: round > 1 ? { type: "SHOP_FINISH", shopEpoch: round - 1, completedRoundNumber: round - 1, nextRoundNumber: round, players: initialPlayers, map: makeRoundMap(round) } : null,
      zeus: { type: "ZEUS_STATE", activeZeusId: null, currentPlayerIndex: 0, rotationSlots: [], deadSlots: players.map((p) => p.tank.isDead), activeStrike: null, lastAppliedStrikeId: 0 },
      events: payload.shots.map((shot, index) => ({ ...shot, physicsSeed: 1, eventSequence: index + 1 })),
    }, crypto.randomUUID());
    for (const message of messages) this.receive(message);
  }

  public receive(message: object): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }
}

function Harness({
  players,
  resumeCanvas,
  ws,
  sessionRef,
  slot = 0,
  freeWeapons = false,
  announcer = false,
}: {
  announcer?: boolean;
  slot?: number;
  freeWeapons?: boolean;
  players: Player[];
  resumeCanvas: OnlineCanvasSnapshot;
  ws: WebSocket;
  sessionRef: { current: SessionApi | null };
}) {
  const session = useGameSession({
    initialPlayers: players,
    gameMode: "online",
    roomId: "room-fire-reconnect",
    localPlayerId: players[slot].id,
    initialCurrentPlayerIndex: 0,
    resumeCanvas,
    initialMap: resumeCanvas.map,
    slot,
    freeWeapons,
    token: "TOKEN1",
    ws,
  });
  const { canvasRef } = session;
  useEffect(() => {
    sessionRef.current = session;
  });
  const { currentManche, turnInfo, wind, weather } = session.state;
  return <>
    <canvas ref={canvasRef} width={800} height={480} />
    {announcer && <CombatStatusAnnouncer gameMode="online" round={currentManche} turnInfo={turnInfo}
      wind={weather?.baseSpeed ?? wind} gustSpeed={weather?.gustSpeed} weatherModel={weather?.model} />}
  </>;
}

function createPlayers(): Player[] {
  return [
    makePlayer({
      id: "player-1",
      name: "Local",
      isHuman: true,
      inventory: { GRENADE: 1 },
      tank: makeOnlineTank(0, 120, 300, { currentWeapon: "GRENADE" }),
    }),
    makePlayer({
      id: "player-2",
      name: "Remote",
      isHuman: true,
      inventory: { GRENADE: 1 },
      tank: makeOnlineTank(1, 680, 300, { currentWeapon: "GRENADE" }),
    }),
  ];
}

function createResumeCanvas(
  players: Player[],
  overrides: Partial<OnlineCanvasSnapshot> = {},
): OnlineCanvasSnapshot {
  return {
    map: makeRoundMap(),
    gamePhase: "COMBAT",
    currentManche: 1,
    uiPlayers: players,
    shopPlayers: [],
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
    ...overrides,
  };
}

function getSentMessages(ws: MockCombatWebSocket): Record<string, unknown>[] {
  return ws.send.mock.calls.map(([payload]) =>
    JSON.parse(String(payload)) as Record<string, unknown>,
  );
}

function settleReplayedShot(engine: GameEngine): void {
  engine.getPhysicsEngine().clear(false);
  const tm = engine.getTurnManager();
  Reflect.set(tm, "awaitingTankStabilization", true);
  tm.update(0.016);
}

/** Runs the real physics until the shot launched by the client has settled. */
function flyShot(engine: GameEngine): void {
  const update = Reflect.get(engine, "update") as (dt: number) => void;
  const { shotId } = Reflect.get(engine, "activeShotLedger") as { shotId: number };
  const tm = engine.getTurnManager();
  for (let step = 0; step < 7_200 && tm.isResolvingAuthoritativeShot(shotId); step++) update.call(engine, 1 / 120);
  expect(tm.isResolvingAuthoritativeShot(shotId)).toBe(false);
}

describe("useGameSession FIRE reconnect", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: () => stubCanvas2d(),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([false, true])("keeps the original gust lock through a second snapshot (replay: %s)", replay => {
    const players = createPlayers();
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const reconstruct = vi.spyOn(GameEngine.prototype, "reconstructCombat");
    render(<Harness players={players} resumeCanvas={createResumeCanvas(players)}
      ws={ws as unknown as WebSocket} sessionRef={sessionRef} />);
    const shots: ShotMessage[] = replay ? [{
      type: "SHOT", physicsSeed: 1, eventSequence: 1, actionId: "previous-shot",
      shotId: 1, roundNumber: 1, shotNumberInRound: 1, isFirstShotOfRound: true,
      slot: 0, ownerId: "player-1", command: { angle: 47, power: 63, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    }] : [];
    const receiveSnapshot = () => act(() => {
      ws.receiveCatchUp(players, { type: "SHOT_CATCH_UP", roundNumber: 1, activeShotId: null, shots, lastFireResult: null });
      if (replay) settleReplayedShot(reconstruct.mock.instances.at(-1) as GameEngine);
    });

    receiveSnapshot();
    const tm = (reconstruct.mock.instances.at(-1) as GameEngine).getTurnManager();
    expect(sessionRef.current?.state.gustAnnouncement?.announcementId).toBe(1);
    expect(tm.tryFire()).toBe(false);
    act(() => { vi.advanceTimersByTime(100); });
    receiveSnapshot();
    expect(reconstruct).toHaveBeenCalledTimes(2);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);
    act(() => { vi.advanceTimersByTime(899); });
    const command = { angle: 53, power: 42, weaponId: "MISSILE" } as const;
    expect(tm.applyAdvisorCommand(command)).toBe(false);
    expect(tm.tryFire()).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
    act(() => {
      expect(tm.applyAdvisorCommand(command)).toBe(true);
      expect(tm.tryFire()).toBe(true);
    });
    expect(getSentMessages(ws)).toContainEqual(expect.objectContaining({ type: "FIRE", command }));
  });

  /** The local player saw shot 1, then lost the socket while the opponent fired shot 2. */
  function reconnectAfterMissedShot() {
    const players = createPlayers();
    const map = makeRoundMap();
    const gust = makeGustV4Weather({ gustSpeed: 95 });
    const shots = [0, 1].map((slot): ShotMessage => ({
      type: "SHOT", shotId: slot + 1, eventSequence: slot + 1, shotNumberInRound: slot + 1, roundNumber: 1,
      isFirstShotOfRound: slot === 0, physicsSeed: slot + 1, actionId: `shot-${slot + 1}`,
      slot, ownerId: players[slot].id, command: { angle: slot === 0 ? 70 : 110, power: 40, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    }));
    const earnings = { "player-1": 0, "player-2": 0 };
    const zeus = { type: "ZEUS_STATE" as const, activeZeusId: null, currentPlayerIndex: 0, rotationSlots: [],
      deadSlots: [false, false], activeStrike: null, lastAppliedStrikeId: 0 };
    const scene = initialRoomScene(map, players);
    const snapshot = (eventCount: number, id: string) => fragmentCombat({
      freeAdvisor: true, freeWeapons: false, roundNumber: 1, map, initialPlayers: players,
      players: structuredClone([...scene.players]), currentPlayerIndex: eventCount % 2,
      weather: eventCount === 2 ? gust : shots[0].weather, weatherCycle: eventCount === 2 ? 2 : 1,
      economicRevision: eventCount, roundEarningsByPlayer: earnings, activeShot: null, activeShotId: null,
      authoritySlot: 1, authorityEpoch: 1, events: shots.slice(0, eventCount), zeus,
    }, id);
    const turn = { roundNumber: 1, eventSequence: 2, weather: gust, weatherCycle: 2, currentPlayerIndex: 0 };
    const liveTurn = [
      { type: "SHOT_EARNINGS_APPLIED", shotId: 2, economicRevision: 2, awards: [], roundEarningsByPlayer: earnings,
        balances: players.map(({ id, money }) => ({ playerId: id, money })), hasEarnings: false, blockDurationMs: 0,
        roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null } },
      { type: "STATE_UPDATE", ...turn, economicRevision: 2, roundEnded: false },
      { ...zeus, ...turn },
    ];

    const initial = new MockCombatWebSocket();
    const sockets: MockCombatWebSocket[] = [];
    vi.stubGlobal("WebSocket", Object.assign(vi.fn(function () {
      const socket = new MockCombatWebSocket();
      sockets.push(socket);
      return socket;
    }), { OPEN: 1, CONNECTING: 0 }));
    const reconstruct = vi.spyOn(GameEngine.prototype, "reconstructCombat");
    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<Harness players={players} resumeCanvas={createResumeCanvas(players)}
      ws={initial as unknown as WebSocket} sessionRef={sessionRef} />);
    replayRoomEventInPlace(scene, shots[0], shots[0].weather);
    act(() => { for (const part of snapshot(1, "before-drop")) initial.receive(part); });
    const engine = reconstruct.mock.instances[0] as GameEngine;
    const tm = engine.getTurnManager();
    act(() => flyShot(engine));
    act(() => { vi.advanceTimersByTime(3_500); });
    expect(tm.getCurrentTurnInfo()).toMatchObject({ playerId: "player-2", isCatchUp: false });
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    expect(engine.getTerrain().getHeightmap()).toEqual(scene.terrain.getHeightmap());

    replayRoomEventInPlace(scene, shots[1], shots[1].weather);
    const reconnect = (socket: MockCombatWebSocket): MockCombatWebSocket => {
      act(() => {
        socket.onclose?.(new CloseEvent("close", { code: 1006 }));
        vi.advanceTimersByTime(2_000);
        sockets.at(-1)?.onopen?.(new Event("open"));
      });
      return sockets.at(-1)!;
    };
    const expectLocked = (socket: MockCombatWebSocket): void => {
      const catchingUp = tm.getCurrentTurnInfo()?.isCatchUp;
      const tank = engine.getTankManager().getPlayers()[0].tank;
      const { angle, power } = tank;
      act(() => {
        tm.adjustAngle(1);
        tm.adjustPower(1);
        expect(tm.cycleWeapon(1)).toBe(false);
        if (catchingUp) expect(tm.captureAdvisorState()).toBeNull();
        expect(tm.applyAdvisorCommand({ angle: 53, power: 42, weaponId: "MISSILE" })).toBe(false);
        expect(tm.tryFire()).toBe(false);
      });
      expect(tank).toMatchObject({ angle, power });
      expect(getSentMessages(socket).some(message => message.type === "FIRE")).toBe(false);
    };
    return { engine, tm, sessionRef, scene, gust, initial, liveTurn, snapshot, reconnect, expectLocked };
  }

  it("locks a reconnecting player until the missed shot is rebuilt, then for one second of the new gust", () => {
    const f = reconnectAfterMissedShot();
    const ws = f.reconnect(f.initial);
    expect(getSentMessages(ws)).toEqual([expect.objectContaining({ type: "REQUEST_GAME_START", lastSeenShotId: 1 })]);

    // The Worker already broadcasts to this socket, but it answers the request after these messages.
    act(() => { for (const message of f.liveTurn) ws.receive(message); });
    expect(f.tm.getCurrentTurnInfo()).toMatchObject({ playerId: "player-1", isCatchUp: true });
    expect(f.engine.getTerrain().getHeightmap()).not.toEqual(f.scene.terrain.getHeightmap());
    f.expectLocked(ws);
    expect(f.sessionRef.current?.state.gustAnnouncement).toBeNull();

    const [begin, ...rest] = f.snapshot(2, "after-drop");
    act(() => ws.receive(begin));
    f.expectLocked(ws);
    act(() => { for (const part of rest) ws.receive(part); });
    f.expectLocked(ws);
    act(() => flyShot(f.engine));
    f.expectLocked(ws);
    expect(f.sessionRef.current?.state.gustAnnouncement).toBeNull();
    act(() => flyShot(f.engine));

    expect(f.engine.getTerrain().getHeightmap()).toEqual(f.scene.terrain.getHeightmap());
    expect(f.engine.getTankManager().getPlayers().map(({ tank }) => [tank.position, tank.health, tank.shield]))
      .toEqual(f.scene.players.map(({ tank }) => [tank.position, tank.health, tank.shield]));
    expect(f.engine.getWeather()).toEqual(f.gust);
    expect(f.tm.getCurrentTurnInfo()).toMatchObject({ playerId: "player-1", isCatchUp: false });
    expect(f.sessionRef.current?.state.gustAnnouncement).toMatchObject({ announcementId: 2, gustSpeed: 95 });
    act(() => { vi.advanceTimersByTime(999); });
    f.expectLocked(ws);
    act(() => { vi.advanceTimersByTime(1); });
    act(() => { expect(f.tm.tryFire()).toBe(true); });
    expect(getSentMessages(ws).filter(message => message.type === "FIRE")).toHaveLength(1);
  });

  it("stays locked across a second drop and neither repeats nor extends the same gust", () => {
    const f = reconnectAfterMissedShot();
    const unanswered = f.reconnect(f.initial);
    act(() => { for (const message of f.liveTurn) unanswered.receive(message); });
    const answered = f.reconnect(unanswered);
    f.expectLocked(answered);
    act(() => {
      for (const part of f.snapshot(2, "second-drop")) answered.receive(part);
      flyShot(f.engine);
      flyShot(f.engine);
    });
    expect(f.sessionRef.current?.state.gustAnnouncement).toMatchObject({ announcementId: 2, gustSpeed: 95 });

    // The one-second lock ends during the two-second reconnection delay.
    const resumed = f.reconnect(answered);
    expect(f.sessionRef.current?.state.gustAnnouncement).toBeNull();
    f.expectLocked(resumed);
    act(() => {
      for (const part of f.snapshot(2, "same-cycle")) resumed.receive(part);
      flyShot(f.engine);
      flyShot(f.engine);
    });
    expect(f.sessionRef.current?.state.gustAnnouncement).toBeNull();
    act(() => { expect(f.tm.tryFire()).toBe(true); });
    expect(getSentMessages(resumed).filter(message => message.type === "FIRE")).toHaveLength(1);
  });

  it.each([
    { nextShotQueued: true, nextPlayer: "Local" },
    { nextShotQueued: false, nextPlayer: "Carla" },
  ])("keeps the accessible region silent through a late Zeus result, then announces $nextPlayer", async ({ nextShotQueued, nextPlayer }) => {
    const players = ["Local", "Bruno", "Carla", "Denis"].map((name, slot) => makePlayer({
      id: `player-${slot + 1}`, name, tank: makeOnlineTank(slot as 0 | 1 | 2 | 3, 120 + slot * 180),
    }));
    const gust = makeGustV4Weather({ gustSpeed: 115 });
    const map = makeRoundMap(1, 300, gust);
    const earnings = Object.fromEntries(players.map(({ id }) => [id, 0]));
    const balances = players.map(({ id, money }) => ({ playerId: id, money }));
    const roundOutcome = { isRoundEnd: false, isDraw: false, roundWinnerId: null };
    const zeusTurn = { roundNumber: 1, afterShotId: 1, zeusId: "player-2" };
    const nextCycle = { weather: makeGustV4Weather(), weatherCycle: 2 };
    const shot = (shotId: number, eventSequence: number, weather: Pick<ShotMessage, "weather" | "weatherCycle">): ShotMessage => ({
      type: "SHOT", shotId, eventSequence, shotNumberInRound: shotId, roundNumber: 1, isFirstShotOfRound: shotId === 1,
      physicsSeed: shotId, actionId: `shot-${shotId}`, slot: 2, ownerId: "player-3",
      command: { angle: 90, power: 30, weaponId: "MISSILE" }, ...weather,
    });
    const paid = (shotId: number, economicRevision: number) => ({
      type: "SHOT_EARNINGS_APPLIED", shotId, economicRevision, awards: [], balances, roundEarningsByPlayer: earnings,
      hasEarnings: false, blockDurationMs: 0, roundOutcome,
    });
    const i18n = createInstance();
    await i18n.init({ lng: "fr", resources: { fr: { translation: fr } } });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const reconstruct = vi.spyOn(GameEngine.prototype, "reconstructCombat");
    render(<I18nextProvider i18n={i18n}><Harness players={players} resumeCanvas={createResumeCanvas(players, { map, weather: gust })}
      ws={ws as unknown as WebSocket} sessionRef={sessionRef} announcer /></I18nextProvider>);
    const region = screen.getByRole("status");
    // Each message is its own task, so every published HUD state is rendered.
    const receive = (message: object): void => { act(() => ws.receive(message)); };
    act(() => {
      for (const part of fragmentCombat({
        freeAdvisor: true, freeWeapons: false, roundNumber: 1, map, initialPlayers: players, players,
        weather: gust, weatherCycle: 1, currentPlayerIndex: 2, economicRevision: 0, roundEarningsByPlayer: earnings,
        activeShot: null, activeShotId: null, authoritySlot: 1, authorityEpoch: 1, events: [],
        zeus: { type: "ZEUS_STATE", activeZeusId: null, currentPlayerIndex: 2, rotationSlots: [],
          deadSlots: [false, false, false, false], activeStrike: null, lastAppliedStrikeId: 0 },
      }, "opening")) ws.receive(part);
    });
    const engine = reconstruct.mock.instances[0] as GameEngine;
    expect(region.textContent).toBe("Tour 1, Carla. Vent de base CALME, 0 px/s. Bourrasque EST, 75–149 px/s");
    receive(shot(1, 1, { weather: gust, weatherCycle: 1 }));
    expect(region.textContent).toBe("Résolution du tir");

    // The Worker is already past Zeus while this client still animates the first shot.
    receive(paid(1, 1));
    receive({ type: "ZEUS_APPOINTED", ...zeusTurn, eventSequence: 2, appointmentId: 1, zeusSlot: 1, rotationSlots: [1, 2, 3, 0] });
    receive({ type: "ZEUS_STRIKE", ...zeusTurn, eventSequence: 3, strikeId: 1, targetId: "player-4", resolveAt: Date.now() });
    receive({ type: "ZEUS_STRIKE_APPLIED", ...zeusTurn, ...nextCycle, eventSequence: 4, strikeId: 1, targetId: "player-4",
      economicRevision: 2, award: { playerId: "player-2", amount: 0 }, balances, roundEarningsByPlayer: earnings,
      deadSlots: [false, false, false, true], roundOutcome, nextPlayerIndex: 2 });
    if (nextShotQueued) {
      receive(shot(2, 5, nextCycle));
      receive(paid(2, 3));
      receive({ type: "STATE_UPDATE", roundNumber: 1, eventSequence: 5, economicRevision: 3, currentPlayerIndex: 0,
        roundEnded: false, ...nextCycle });
    }

    act(() => flyShot(engine));
    expect(sessionRef.current?.state.zeusAnnouncement?.playerName).toBe("Bruno");
    expect(sessionRef.current?.state.turnInfo).toMatchObject({ playerName: "Bruno", isSpecialTurn: true, isResolving: false, isCatchUp: false });
    expect(sessionRef.current?.state.weather).toEqual(gust);
    expect(region.textContent).toBe("");
    act(() => { vi.advanceTimersByTime(150); });
    if (nextShotQueued) {
      expect(sessionRef.current?.state.turnInfo).toMatchObject({ playerName: "Carla", isResolving: true });
      expect(region.textContent).toBe("");
      act(() => flyShot(engine));
    }
    expect(sessionRef.current?.state.turnInfo).toMatchObject({ playerName: nextPlayer, isResolving: false, isSpecialTurn: false });
    expect(region.textContent).toBe(`Tour 1, ${nextPlayer}. Vent de base CALME, 0 px/s. Bourrasque terminée, 0 px/s`);
  });

  it("retries the persisted FIRE and applies only its correlated catch-up rejection", () => {
    const players = createPlayers();
    const pendingFireIntent = {
      actionId: "fire-survives-refresh",
      command: { angle: 47, power: 63, weaponId: "GRENADE" as const },
    };
    const resumeCanvas = createResumeCanvas(players, {
      pendingFireIntent,
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    const sentMessages = getSentMessages(ws);
    expect(sentMessages).toContainEqual({
      type: "FIRE",
      actionId: pendingFireIntent.actionId,
      command: pendingFireIntent.command,
    });

    act(() => {
      ws.receive({
        type: "FIRE_REJECTED",
        actionId: "stale-fire",
        reason: "NO_AMMO",
        inventory: { GRENADE: 0 },
        currentWeapon: "MISSILE",
      });
    });
    expect(sessionRef.current?.state.pendingFireIntent).toEqual(
      pendingFireIntent,
    );
    expect(sessionRef.current?.state.fireRejection).toBeNull();

    act(() => {
      ws.receiveCatchUp(players, {
        type: "SHOT_CATCH_UP",
        roundNumber: 1,
        activeShotId: null,
        shots: [],
        lastFireResult: {
          type: "FIRE_REJECTED",
          actionId: pendingFireIntent.actionId,
          reason: "NO_AMMO",
          inventory: { GRENADE: 0 },
          currentWeapon: "MISSILE",
        },
      });
    });

    expect(sessionRef.current?.state.pendingFireIntent).toBeNull();
    expect(sessionRef.current?.state.fireRejection).toBe("NO_AMMO");
    expect(
      sessionRef.current?.state.uiPlayers[0].inventory.GRENADE,
    ).toBe(0);
  });

  it("expires a persisted fire rejection after reconnecting", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players, {
      fireRejection: "NO_AMMO",
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    expect(sessionRef.current?.state.fireRejection).toBe("NO_AMMO");
    act(() => vi.advanceTimersByTime(3499));
    expect(sessionRef.current?.state.fireRejection).toBe("NO_AMMO");
    act(() => vi.advanceTimersByTime(1));
    expect(sessionRef.current?.state.fireRejection).toBeNull();
  });

  it("keeps a restored SUMMARY phase outside combat", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: "SUMMARY",
      currentManche: 2,
      lastCompletedRoundNumber: 1,
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    act(() => {
      ws.receive({
        type: "ROUND_END",
        players,
        roundWinnerId: "player-1",
        isDraw: false,
        roundNumber: 2,
      });
    });

    expect(sessionRef.current?.state.gamePhase).toBe("SUMMARY");
    expect(sessionRef.current?.state.lastCompletedRoundNumber).toBe(1);
  });

  it("recovers an unopened SHOP without replaying completed shots", () => {
    const players = createPlayers();
    const completedShot = {
      type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
      actionId: "completed-round-one-shot",
      shotId: 5,
      roundNumber: 1,
      shotNumberInRound: 3,
      isFirstShotOfRound: false,
      slot: 1,
      ownerId: "player-2",
      command: { angle: 133, power: 58, weaponId: "GRENADE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    } as const;
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: "SHOP",
      currentManche: 2,
      shopPlayers: players,
      lastCompletedRoundNumber: 1,
      pendingFireIntent: {
        actionId: completedShot.actionId,
        command: completedShot.command,
      },
      shopSession: {
        ...createEmptyShopSession(),
        epoch: null,
        roundNumber: 1,
        authoritativeReceived: false,
      },
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi.spyOn(
      TurnManager.prototype,
      "executeRemoteFire",
    );

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    const recoveryMessages = getSentMessages(ws);
    expect(
      recoveryMessages.filter((message) => message.type === "SHOP_ENTER"),
    ).toEqual([{ type: "SHOP_ENTER", roundNumber: 1 }]);
    expect(recoveryMessages).toContainEqual({
      type: "REQUEST_GAME_START",
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 2,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: 0,
    });
    expect(sessionRef.current?.state.shopSession.authoritativeReceived).toBe(
      false,
    );

    act(() => {
      ws.receiveCatchUp(players, {
        type: "SHOT_CATCH_UP",
        roundNumber: 1,
        activeShotId: null,
        shots: [completedShot],
        lastFireResult: null,
      });
      ws.receive({
        type: "SHOP_STATE",
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [0],
        players,
        purchasesByPlayerId: {},
        aiShopApplied: true,
      });
    });

    expect(executeRemoteFire).not.toHaveBeenCalled();
    expect(sessionRef.current?.state.pendingFireIntent).toBeNull();
    expect(sessionRef.current?.state.lastSeenShotId).toBe(5);
    expect(sessionRef.current?.state.gamePhase).toBe("SHOP");
    expect(sessionRef.current?.state.shopSession.authoritativeReceived).toBe(
      true,
    );

    act(() => {
      ws.receive({
        type: "SHOP_FINISH",
        map: makeRoundMap(2),
        shopEpoch: 1,
        completedRoundNumber: 1,
        nextRoundNumber: 2,
        players,
      });
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");

    act(() => {
      ws.receive({
        type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
        actionId: "round-two-shot",
        shotId: 6,
        roundNumber: 2,
        shotNumberInRound: 1,
        isFirstShotOfRound: true,
        slot: 0,
        ownerId: "player-1",
        command: { angle: 47, power: 63, weaponId: "GRENADE" },
        weather: makeGustV4Weather(),
        weatherCycle: 1,
      });
    });

    expect(executeRemoteFire).toHaveBeenCalledTimes(1);
    expect(executeRemoteFire).toHaveBeenCalledWith(
      expect.objectContaining({ weaponId: "GRENADE" }),
      expect.objectContaining({
        mode: "LIVE_LOCAL",
        identity: expect.objectContaining({ shotId: 6 }),
      }),
    );
  });

  it("drains an active next-round catch-up shot after SHOP_FINISH", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: "SHOP",
      currentManche: 2,
      shopPlayers: players,
      lastCompletedRoundNumber: 1,
      shopSession: {
        ...createEmptyShopSession(),
        epoch: 1,
        roundNumber: 1,
        aiShopApplied: true,
        authoritativeReceived: true,
      },
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi.spyOn(
      TurnManager.prototype,
      "executeRemoteFire",
    );
    const nextRoundShot = {
      type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
      actionId: "active-round-two-shot",
      shotId: 6,
      roundNumber: 2,
      shotNumberInRound: 1,
      isFirstShotOfRound: true,
      slot: 0,
      ownerId: "player-1",
      command: { angle: 47, power: 63, weaponId: "GRENADE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    } as const;

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    act(() => {
      ws.receiveCatchUp(players, {
        type: "SHOT_CATCH_UP",
        roundNumber: 2,
        activeShotId: nextRoundShot.shotId,
        shots: [nextRoundShot],
        lastFireResult: null,
      });
    });

    expect(executeRemoteFire).toHaveBeenCalledTimes(1);

    act(() => {
      ws.receive({
        type: "SHOP_FINISH",
        map: makeRoundMap(2),
        shopEpoch: 1,
        completedRoundNumber: 1,
        nextRoundNumber: 2,
        players,
      });
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(executeRemoteFire).toHaveBeenCalledTimes(1);
    expect(executeRemoteFire).toHaveBeenCalledWith(
      nextRoundShot.command,
      expect.objectContaining({
        mode: "ACTIVE_RECOVERY",
        identity: expect.objectContaining({ shotId: nextRoundShot.shotId }),
      }),
    );
  });

  it.each([false, true])("preserves the replay sequence after duplicate SHOP_FINISH (during replay: %s)", (duringReplay) => {
    const players = createPlayers();
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi.spyOn(TurnManager.prototype, "executeRemoteFire")
      .mockImplementation(() => undefined);
    render(<Harness players={players} ws={ws as unknown as WebSocket} sessionRef={sessionRef}
      resumeCanvas={createResumeCanvas(players, { gamePhase: "SHOP", currentManche: 2,
        shopPlayers: players, lastCompletedRoundNumber: 1 })} />);
    const shot: ShotMessage = {
      type: "SHOT", physicsSeed: 1, eventSequence: 1, actionId: "replayed-round-two",
      shotId: 6, roundNumber: 2, shotNumberInRound: 1, isFirstShotOfRound: true,
      slot: 0, ownerId: "player-1", command: { angle: 47, power: 63, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    };
    act(() => ws.receiveCatchUp(players, { type: "SHOT_CATCH_UP", roundNumber: 2,
      activeShotId: null, shots: [shot], lastFireResult: null }));
    const tm = executeRemoteFire.mock.instances.at(-1) as TurnManager;
    expect(executeRemoteFire).toHaveBeenCalledTimes(1);
    expect(sessionRef.current?.state.lastAppliedShopEpoch).toBe(1);
    const duplicate = { type: "SHOP_FINISH", map: makeRoundMap(2), shopEpoch: 1,
      completedRoundNumber: 1, nextRoundNumber: 2, players };
    act(() => {
      if (duringReplay) ws.receive(duplicate);
      tm.onAuthoritativeShotSettled?.(6, "CATCH_UP");
      if (!duringReplay) ws.receive(duplicate);
      ws.receive({ ...shot, actionId: "next-live-shot", shotId: 7, eventSequence: 2,
        shotNumberInRound: 2, isFirstShotOfRound: false });
    });
    expect(sessionRef.current?.state.networkError).toBeNull();
    expect(executeRemoteFire).toHaveBeenCalledTimes(2);
    expect(executeRemoteFire).toHaveBeenLastCalledWith(shot.command,
      expect.objectContaining({ identity: expect.objectContaining({ shotId: 7 }) }));
  });

  it("rebuilds the current combat and ignores stale shop states from the previous round", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: "SHOP",
      currentManche: 2,
      shopPlayers: players,
      lastCompletedRoundNumber: 1,
      shopSession: {
        ...createEmptyShopSession(),
        epoch: null,
        roundNumber: 1,
        authoritativeReceived: false,
      },
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi.spyOn(
      TurnManager.prototype,
      "executeRemoteFire",
    );
    const nextRoundShot = {
      type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
      actionId: "queued-round-two-shot",
      shotId: 6,
      roundNumber: 2,
      shotNumberInRound: 1,
      isFirstShotOfRound: true,
      slot: 0,
      ownerId: "player-1",
      command: { angle: 47, power: 63, weaponId: "GRENADE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    } as const;

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    act(() => {
      ws.receiveCatchUp(players, {
        type: "SHOT_CATCH_UP",
        roundNumber: 2,
        activeShotId: nextRoundShot.shotId,
        shots: [nextRoundShot],
        lastFireResult: null,
      });
      ws.receive({
        type: "SHOP_STATE",
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [0],
        players,
        purchasesByPlayerId: {},
        aiShopApplied: true,
      });
    });

    expect(executeRemoteFire).toHaveBeenCalledTimes(1);
    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.lastAppliedShopEpoch).toBe(1);
  });

  it("keeps a pending shop intent until its correlated rejection arrives", () => {
    const players = createPlayers();
    const pendingIntent = {
      kind: "BUY_SELL" as const,
      actionId: "valid-buy-in-flight",
      shopEpoch: 1,
      weaponId: "GRENADE" as const,
      delta: 1 as const,
    };
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: "SHOP",
      currentManche: 2,
      shopPlayers: players,
      lastCompletedRoundNumber: 1,
      shopSession: {
        ...createEmptyShopSession(),
        epoch: 1,
        roundNumber: 1,
        authoritativeReceived: true,
        pendingIntent,
      },
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    expect(
      getSentMessages(ws).filter((message) => message.type === "SHOP_ENTER"),
    ).toHaveLength(0);

    act(() => {
      ws.receive({
        type: "SHOP_REJECTED",
        shopEpoch: 1,
        reason: "MALFORMED",
      });
      ws.receive({
        type: "SHOP_REJECTED",
        shopEpoch: 1,
        actionId: "orphaned-buy",
        reason: "MALFORMED",
      });
    });

    expect(sessionRef.current?.state.shopSession.pendingIntent).toEqual(
      pendingIntent,
    );
    expect(sessionRef.current?.state.shopSession.denial).toBeNull();

    act(() => {
      ws.receive({
        type: "SHOP_REJECTED",
        shopEpoch: 1,
        actionId: pendingIntent.actionId,
        weaponId: pendingIntent.weaponId,
        delta: pendingIntent.delta,
        reason: "MALFORMED",
      });
    });

    expect(sessionRef.current?.state.shopSession.pendingIntent).toBeNull();
    expect(sessionRef.current?.state.shopSession.denial).toBe("MALFORMED");
  });

  it("applies concurrent shop state, retries the same actionId, and unlocks only on its ack", () => {
    const players = createPlayers();
    const pendingIntent = {
      kind: "BUY_SELL" as const,
      actionId: "shop-action-awaiting-ack",
      shopEpoch: 1,
      weaponId: "GRENADE" as const,
      delta: 1 as const,
    };
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: "SHOP",
      currentManche: 2,
      shopPlayers: players,
      lastCompletedRoundNumber: 1,
      shopSession: {
        ...createEmptyShopSession(),
        epoch: 1,
        roundNumber: 1,
        authoritativeReceived: true,
        pendingIntent,
      },
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    const shopRetries = (): Record<string, unknown>[] =>
      getSentMessages(ws).filter(
        (message) => message.type === "SHOP_BUY_SELL",
      );
    expect(shopRetries()).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(shopRetries()).toHaveLength(2);
    expect(shopRetries()[1]).toEqual(shopRetries()[0]);

    const concurrentPlayers = players.map((player, index) =>
      index === 1 ? { ...player, money: player.money + 25 } : player,
    );
    act(() => {
      ws.receive({
        type: "SHOP_STATE",
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [],
        players: concurrentPlayers,
        purchasesByPlayerId: {},
        aiShopApplied: true,
        acknowledgedAction: { slot: 1, actionId: "remote-action" },
      });
    });

    expect(sessionRef.current?.state.shopPlayers[1].money).toBe(
      players[1].money + 25,
    );
    expect(sessionRef.current?.state.shopSession.pendingIntent).toEqual(
      pendingIntent,
    );

    const acknowledgedPlayers = concurrentPlayers.map((player, index) =>
      index === 0 ? { ...player, money: player.money - 25 } : player,
    );
    act(() => {
      ws.receive({
        type: "SHOP_STATE",
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [],
        players: acknowledgedPlayers,
        purchasesByPlayerId: {},
        aiShopApplied: true,
        acknowledgedAction: {
          slot: 0,
          actionId: pendingIntent.actionId,
        },
      });
      vi.advanceTimersByTime(10_000);
    });

    expect(sessionRef.current?.state.shopSession.pendingIntent).toBeNull();
    expect(sessionRef.current?.state.shopPlayers[0].money).toBe(
      players[0].money - 25,
    );
    expect(shopRetries()).toHaveLength(2);
  });

  it("starts the free round gust lock only after the buffered opening shot settles", () => {
    const players = createPlayers();
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const reconstruct = vi.spyOn(GameEngine.prototype, "reconstructCombat");
    render(<Harness players={players} resumeCanvas={createResumeCanvas(players)} slot={1} freeWeapons
      ws={ws as unknown as WebSocket} sessionRef={sessionRef} />);
    const shot: ShotMessage = {
      type: "SHOT", physicsSeed: 1, eventSequence: 1, actionId: "first",
      shotId: 1, roundNumber: 1, shotNumberInRound: 1, isFirstShotOfRound: true,
      slot: 0, ownerId: "player-1", command: { angle: 45, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    };
    const ended = structuredClone(players);
    Object.assign(ended[1].tank, { health: 0, shield: 0, isDead: true });
    const earnings = { "player-1": 0, "player-2": 0 };
    const map = makeRoundMap(2);
    act(() => {
      for (const part of fragmentCombat({
        freeAdvisor: true, freeWeapons: true, roundNumber: 1, map: makeRoundMap(),
        weather: shot.weather, weatherCycle: 1, initialPlayers: players, players: ended,
        currentPlayerIndex: 0, economicRevision: 1, roundEarningsByPlayer: earnings,
        activeShot: null, activeShotId: null, events: [shot], authoritySlot: 0, authorityEpoch: 1,
        zeus: { type: "ZEUS_STATE", activeZeusId: null, currentPlayerIndex: 0, rotationSlots: [],
          deadSlots: [false, true], activeStrike: null, lastAppliedStrikeId: 0 },
        freeRoundEnd: { roundWinnerId: "player-1", isDraw: false,
          ready: { type: "ROUND_READY_STATE", roundNumber: 1, humanSlots: [0, 1], readySlots: [1], preparationFailed: false } },
      }, "free-replay")) ws.receive(part);
      ws.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map, players });
      const turn = { type: "STATE_UPDATE", roundNumber: 2, roundEnded: false, weather: map.weather, weatherCycle: 1 };
      ws.receive({ ...turn, currentPlayerIndex: 0, eventSequence: 0, economicRevision: 1, players });
      ws.receive({ ...shot, shotId: 2, actionId: "second", roundNumber: 2 });
      ws.receive({ type: "SHOT_EARNINGS_APPLIED", shotId: 2, economicRevision: 2, awards: [],
        roundEarningsByPlayer: earnings, balances: players.map(({ id, money }) => ({ playerId: id, money })),
        hasEarnings: false, blockDurationMs: 0, roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null } });
      ws.receive({ ...turn, currentPlayerIndex: 1, eventSequence: 1, economicRevision: 2 });
    });
    const engine = reconstruct.mock.instances.at(-1) as GameEngine;
    const tm = engine.getTurnManager();
    act(() => settleReplayedShot(engine));
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    act(() => settleReplayedShot(engine));
    expect(tm.getCurrentTurnInfo()?.playerId).toBe("player-2");
    expect(sessionRef.current?.state.gustAnnouncement?.announcementId).toBe(1);
    act(() => { vi.advanceTimersByTime(999); });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);
    expect(tm.tryFire()).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
    act(() => { expect(tm.tryFire()).toBe(true); });
  });

  it.each([1000, 3500])("waits for the journal after a retried READY and accepts a shot at %i ms", fireAt => {
    const players = createPlayers();
    const ready = { type: "SHOP_READY", shopEpoch: 1, actionId: "retry-closing-ready" };
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: "SHOP", currentManche: 2, shopPlayers: players, lastCompletedRoundNumber: 1,
      shopSession: {
        ...createEmptyShopSession(), epoch: 1, roundNumber: 1, readySlots: [1],
        aiShopApplied: true, authoritativeReceived: true,
        pendingIntent: { kind: "READY", shopEpoch: 1, actionId: ready.actionId },
      },
    });
    const initial = new MockCombatWebSocket();
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const syncTurn = vi.spyOn(TurnManager.prototype, "syncTurn");
    vi.stubGlobal("WebSocket", Object.assign(vi.fn(function () { return ws; }), { OPEN: 1, CONNECTING: 0 }));
    render(<Harness players={players} resumeCanvas={resumeCanvas}
      ws={initial as unknown as WebSocket} sessionRef={sessionRef} />);
    act(() => {
      initial.onclose?.(new CloseEvent("close", { code: 1006 }));
      vi.advanceTimersByTime(2000);
      ws.onopen?.(new Event("open"));
    });
    expect(getSentMessages(ws)).toEqual([ready, expect.objectContaining({ type: "REQUEST_GAME_START" })]);
    const map = makeRoundMap(2);
    act(() => {
      ws.receive({ type: "SHOP_FINISH", shopEpoch: 1, completedRoundNumber: 1, nextRoundNumber: 2,
        players, map, acknowledgedAction: { slot: 0, actionId: ready.actionId } });
      ws.receive({ type: "STATE_UPDATE", roundNumber: 2, eventSequence: 0, economicRevision: 1,
        currentPlayerIndex: 0, players, roundEnded: false, weather: map.weather, weatherCycle: 1 });
    });
    const tm = syncTurn.mock.instances.at(-1) as TurnManager;
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    expect(tm.tryFire()).toBe(false);
    expect(tm.captureAdvisorState()).toBeNull();
    act(() => {
      vi.advanceTimersByTime(50);
      ws.receive({ type: "GAME_START", protocolVersion: ONLINE_PROTOCOL_VERSION, freeAdvisor: true,
        freeWeapons: false, currentPlayerIndex: 0, players, map });
      ws.receiveCatchUp(players, { type: "SHOT_CATCH_UP", roundNumber: 2, activeShotId: null, shots: [], lastFireResult: null });
    });
    expect(sessionRef.current?.state.gustAnnouncement).toMatchObject({ announcementId: 1, gustSpeed: 0 });
    act(() => { vi.advanceTimersByTime(999); });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);
    const command = { angle: 53, power: 42, weaponId: "MISSILE" } as const;
    act(() => { sessionRef.current?.advisor.request(); });
    expect(sessionRef.current?.advisor.view.status).toBe("idle");
    expect(tm.applyAdvisorCommand(command)).toBe(false);
    expect(tm.tryFire()).toBe(false);
    expect(getSentMessages(ws).some(message => message.type === "FIRE")).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
    act(() => { expect(tm.applyAdvisorCommand(command)).toBe(true); });
    if (fireAt === 3500) {
      act(() => { vi.advanceTimersByTime(2499); });
      expect(sessionRef.current?.state.gustAnnouncement?.announcementId).toBe(1);
      act(() => { vi.advanceTimersByTime(1); });
      expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    }
    act(() => { expect(tm.tryFire()).toBe(true); });
    expect(getSentMessages(ws)).toContainEqual(expect.objectContaining({ type: "FIRE", command }));
  });

  it.each([true, false])("recovers after preparation failure and lost SHOP_FINISH exactly once (pending READY: %s)", (pendingReady) => {
    const players = createPlayers();
    const ready = { type: 'SHOP_READY', shopEpoch: 1, actionId: 'original-ready' };
    const resumeCanvas = createResumeCanvas(players, {
      gamePhase: 'SHOP', currentManche: 2, shopPlayers: players, lastCompletedRoundNumber: 1,
      shopSession: {
        ...createEmptyShopSession(), epoch: 1, roundNumber: 1, readySlots: [0, 1],
        aiShopApplied: true, authoritativeReceived: true,
        pendingIntent: pendingReady ? { kind: 'READY', shopEpoch: 1, actionId: ready.actionId } : null,
      },
    });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const nextRound = vi.spyOn(GameEngine.prototype, 'startNextRound');
    const mounted = render(<Harness players={players} resumeCanvas={resumeCanvas}
      ws={ws as unknown as WebSocket} sessionRef={sessionRef} />);
    act(() => ws.receive({ type: 'ROUND_PREPARATION_FAILED', reason: 'EXHAUSTED', roundNumber: 2 }));
    expect(sessionRef.current?.state.roundPreparationError).toBe('EXHAUSTED');
    expect(sessionRef.current?.state.gamePhase).toBe('SHOP');
    expect(nextRound).not.toHaveBeenCalled();
    ws.send.mockClear();
    act(() => sessionRef.current?.retryRoundPreparation());
    expect(getSentMessages(ws)).toContainEqual(pendingReady ? ready : {
      type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 2,
      lastSeenShotId: 0, lastAppliedShopEpoch: 0,
    });
    // The server succeeds, but its SHOP_FINISH is lost. Reconnect with the saved SHOP state.
    const saved = createResumeCanvas(players, {
      ...resumeCanvas, shopSession: sessionRef.current!.state.shopSession,
    });
    mounted.unmount();
    const reconnected = new MockCombatWebSocket();
    render(<Harness players={players} resumeCanvas={saved}
      ws={reconnected as unknown as WebSocket} sessionRef={sessionRef} />);
    expect(getSentMessages(reconnected)).toContainEqual({
      type: 'REQUEST_GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, roundNumber: 2,
      lastSeenShotId: 0, lastAppliedShopEpoch: 0,
    });
    if (pendingReady) expect(getSentMessages(reconnected)).toContainEqual(ready);
    const finish = {
      type: 'SHOP_FINISH', map: makeRoundMap(2), shopEpoch: 1, completedRoundNumber: 1,
      nextRoundNumber: 2, players, acknowledgedAction: { slot: 1, actionId: 'closing-ready' },
    };
    act(() => {
      reconnected.receive({ type: 'SHOT_CATCH_UP', roundNumber: 2, activeShotId: null, shots: [], lastFireResult: null });
      reconnected.receive(finish);
    });
    expect(sessionRef.current?.state.gamePhase).toBe('COMBAT');
    expect(sessionRef.current?.state.currentManche).toBe(2);
    expect(sessionRef.current?.state.lastAppliedShopEpoch).toBe(1);
    expect(sessionRef.current?.state.shopSession.pendingIntent).toBeNull();
    expect(sessionRef.current?.state.roundPreparationError).toBeNull();
    act(() => {
      reconnected.receive({ ...finish, acknowledgedAction: { slot: 0, actionId: ready.actionId } });
      reconnected.receive(finish);
      reconnected.receive({ type: 'SHOP_STATE', shopEpoch: 1, roundNumber: 1, readySlots: [0, 1],
        players, purchasesByPlayerId: {}, aiShopApplied: true });
      vi.advanceTimersByTime(10_000);
    });
    expect(nextRound).toHaveBeenCalledTimes(1);
    expect(sessionRef.current?.state.gamePhase).toBe('COMBAT');
    expect(getSentMessages(reconnected).filter((message) => message.type === 'SHOP_READY'))
      .toHaveLength(pendingReady ? 1 : 0);
  });

  it("recovers the local active shot and emits settlement plus earnings", () => {
    const players = createPlayers();
    players[0].inventory.GRENADE = 0;
    players[0].tank.currentWeapon = "MISSILE";
    const resumeCanvas = createResumeCanvas(players, { lastSeenShotId: 999, lastAppliedShotId: 7 });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi.spyOn(
      TurnManager.prototype,
      "executeRemoteFire",
    );

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );
    ws.send.mockClear();

    act(() => {
      ws.receiveCatchUp(players, {
        type: "SHOT_CATCH_UP",
        roundNumber: 1,
        activeShotId: 7,
        shots: [
          {
            type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
            actionId: "active-local-recovery",
            shotId: 7,
            roundNumber: 1,
            shotNumberInRound: 1,
            isFirstShotOfRound: true,
            slot: 0,
            ownerId: "player-1",
            command: { angle: 47, power: 63, weaponId: "GRENADE" },
            weather: makeGustV4Weather(),
            weatherCycle: 1,
          },
        ],
        lastFireResult: null,
      });
    });

    expect(executeRemoteFire).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mode: "ACTIVE_RECOVERY", fromSlot: 0 }),
    );
    expect(sessionRef.current?.state.uiPlayers[0].inventory.GRENADE).toBe(0);
    act(() => ws.receive({ type: "SHOT_EARNINGS_APPLIED", shotId: 7, economicRevision: 1,
      roundEarningsByPlayer: { "player-1": 0, "player-2": 0 }, balances: players.map((p) => ({ playerId: p.id, money: p.money })),
      awards: [], hasEarnings: false, blockDurationMs: 0, roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null } }));
    const manager = executeRemoteFire.mock.instances.at(-1);
    if (!manager) throw new Error("TurnManager de reprise introuvable.");
    const finishShotResolution = Reflect.get(
      manager,
      "finishShotResolution",
    ) as () => void;
    act(() => finishShotResolution.call(manager));

    expect(sessionRef.current?.state.lastSeenShotId).toBe(7);
    const sentMessages = getSentMessages(ws);
    const report = sentMessages.find((message) => message.type === "SHOT_EARNINGS") as { players: Player[] } | undefined;
    expect(report?.players[0].inventory.GRENADE).toBe(0);
    expect(report?.players[0].tank.currentWeapon).toBe("MISSILE");
    expect(sentMessages).toContainEqual(
      expect.objectContaining({ type: "SHOT_SETTLED", shotId: 7 }),
    );
    expect(sentMessages).toContainEqual(
      expect.objectContaining({ type: "SHOT_EARNINGS", shotId: 7 }),
    );
  });

  it("lets a distinct authority recover earnings without settling for the shooter", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players, { lastSeenShotId: 8 });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi.spyOn(
      TurnManager.prototype,
      "executeRemoteFire",
    );

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );
    ws.send.mockClear();

    act(() => {
      ws.receiveCatchUp(players, {
        type: "SHOT_CATCH_UP",
        roundNumber: 1,
        activeShotId: 8,
        shots: [
          {
            type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
            actionId: "active-authority-recovery",
            shotId: 8,
            roundNumber: 1,
            shotNumberInRound: 2,
            isFirstShotOfRound: false,
            slot: 1,
            ownerId: "player-2",
            command: { angle: 133, power: 58, weaponId: "GRENADE" },
            weather: makeGustV4Weather(),
            weatherCycle: 1,
          },
        ],
        lastFireResult: null,
      });
    });

    expect(executeRemoteFire).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mode: "ACTIVE_RECOVERY", fromSlot: 1 }),
    );
    const manager = executeRemoteFire.mock.instances.at(-1);
    if (!manager) throw new Error("TurnManager de reprise introuvable.");
    const finishShotResolution = Reflect.get(
      manager,
      "finishShotResolution",
    ) as () => void;
    act(() => finishShotResolution.call(manager));

    const sentMessages = getSentMessages(ws);
    expect(
      sentMessages.some((message) => message.type === "SHOT_SETTLED"),
    ).toBe(false);
    expect(sentMessages).toContainEqual(
      expect.objectContaining({ type: "SHOT_EARNINGS", shotId: 8 }),
    );
  });

  it("surfaces PROTOCOL_MISMATCH and does not reconnect on close 4402", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players);
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    const wsCtor = vi.spyOn(globalThis, "WebSocket");

    act(() => {
      ws.receive({
        type: "PROTOCOL_MISMATCH",
        requiredVersion: ONLINE_PROTOCOL_VERSION,
        receivedVersion: 9,
      });
      ws.onclose?.({
        code: 4402,
        reason: "protocol-mismatch",
      } as CloseEvent);
    });

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(sessionRef.current?.state.protocolMismatch).toEqual({
      requiredVersion: ONLINE_PROTOCOL_VERSION,
      receivedVersion: 9,
    });
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it("applies SHOP_STATE then SHOP_FINISH after an in-flight shot replay", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players, { lastSeenShotId: 4 });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi
      .spyOn(TurnManager.prototype, "executeRemoteFire")
      .mockImplementation(() => undefined);

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    act(() => {
      ws.receive({
        type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
        actionId: "live-round-one",
        shotId: 5,
        roundNumber: 1,
        shotNumberInRound: 5,
        isFirstShotOfRound: false,
        slot: 0,
        ownerId: "player-1",
        command: { angle: 47, power: 63, weaponId: "GRENADE" },
        weather: makeGustV4Weather(),
        weatherCycle: 1,
      });
    });

    const capturedTm = executeRemoteFire.mock.instances.at(-1) as
      | TurnManager
      | undefined;
    expect(capturedTm).toBeDefined();

    act(() => {
      ws.receive({
        type: "ROUND_END",
        players,
        roundWinnerId: "player-1",
        isDraw: false,
        roundNumber: 1,
      });
      ws.receive({
        type: "SHOP_STATE",
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [0],
        players,
        purchasesByPlayerId: {},
        aiShopApplied: true,
      });
      ws.receive({
        type: "SHOP_FINISH",
        map: makeRoundMap(2),
        shopEpoch: 1,
        completedRoundNumber: 1,
        nextRoundNumber: 2,
        players,
      });
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.lastAppliedShopEpoch).toBe(0);

    act(() => {
      capturedTm?.onAuthoritativeShotSettled?.(5, "LIVE_REMOTE");
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.currentManche).toBe(2);
    expect(sessionRef.current?.state.lastAppliedShopEpoch).toBe(1);
  });

  it("accepts sequence one again after a new shop epoch", () => {
    const players = createPlayers();
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi.spyOn(TurnManager.prototype, "executeRemoteFire")
      .mockImplementation(() => undefined);
    render(<Harness players={players} ws={ws as unknown as WebSocket}
      sessionRef={sessionRef} resumeCanvas={createResumeCanvas(players)} />);
    const shot: ShotMessage = {
      type: "SHOT", physicsSeed: 1, eventSequence: 1, actionId: "round-one",
      shotId: 1, roundNumber: 1, shotNumberInRound: 1, isFirstShotOfRound: true,
      slot: 0, ownerId: "player-1", command: { angle: 47, power: 63, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    };
    act(() => ws.receive(shot));
    const tm = executeRemoteFire.mock.instances.at(-1) as TurnManager;
    act(() => {
      ws.receive({ type: "ROUND_END", players, roundWinnerId: "player-1", isDraw: false, roundNumber: 1 });
      ws.receive({ type: "SHOP_STATE", shopEpoch: 1, roundNumber: 1, readySlots: [0],
        players, purchasesByPlayerId: {}, aiShopApplied: true });
      ws.receive({ type: "SHOP_FINISH", map: makeRoundMap(2), shopEpoch: 1,
        completedRoundNumber: 1, nextRoundNumber: 2, players });
      tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    });
    expect(sessionRef.current?.state.lastAppliedShopEpoch).toBe(1);
    act(() => ws.receive({ ...shot, actionId: "round-two", shotId: 2, roundNumber: 2 }));
    expect(sessionRef.current?.state.networkError ?? null).toBeNull();
    expect(executeRemoteFire).toHaveBeenCalledTimes(2);
    expect(executeRemoteFire).toHaveBeenLastCalledWith(shot.command,
      expect.objectContaining({ identity: expect.objectContaining({ shotId: 2 }) }));
  });

  it("does not reopen SHOP when a late SHOP_STATE follows SHOP_FINISH during replay", () => {
    const players = createPlayers();
    const resumeCanvas = createResumeCanvas(players, { lastSeenShotId: 4 });
    const ws = new MockCombatWebSocket();
    const sessionRef: { current: SessionApi | null } = { current: null };
    const executeRemoteFire = vi
      .spyOn(TurnManager.prototype, "executeRemoteFire")
      .mockImplementation(() => undefined);

    render(
      <Harness
        players={players}
        resumeCanvas={resumeCanvas}
        ws={ws as unknown as WebSocket}
        sessionRef={sessionRef}
      />,
    );

    act(() => {
      ws.receive({
        type: "SHOT",
      physicsSeed: 1, eventSequence: 1,
        actionId: "live-round-one",
        shotId: 5,
        roundNumber: 1,
        shotNumberInRound: 5,
        isFirstShotOfRound: false,
        slot: 0,
        ownerId: "player-1",
        command: { angle: 47, power: 63, weaponId: "GRENADE" },
        weather: makeGustV4Weather(),
        weatherCycle: 1,
      });
      ws.receive({
        type: "SHOP_FINISH",
        map: makeRoundMap(2),
        shopEpoch: 1,
        completedRoundNumber: 1,
        nextRoundNumber: 2,
        players,
      });
      ws.receive({
        type: "SHOP_STATE",
        shopEpoch: 1,
        roundNumber: 1,
        readySlots: [],
        players,
        purchasesByPlayerId: {},
        aiShopApplied: true,
      });
    });

    const capturedTm = executeRemoteFire.mock.instances.at(-1) as
      | TurnManager
      | undefined;
    expect(capturedTm).toBeDefined();

    act(() => {
      capturedTm?.onAuthoritativeShotSettled?.(5, "LIVE_REMOTE");
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.currentManche).toBe(2);
    expect(sessionRef.current?.state.lastAppliedShopEpoch).toBe(1);
  });
});
