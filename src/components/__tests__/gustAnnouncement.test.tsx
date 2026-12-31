// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { useGameSession } from "../useGameSession";
import { GUST_ANNOUNCEMENT_DURATION_MS, GUST_ANNOUNCEMENT_LOCK_MS } from "../gameCanvasReducer";
import { makeGustV4Weather, makeOnlineTank, makePlayer, makeRoundMap, makeTank } from "../../game/__tests__/helpers";
import type { Player } from "../../types/player";
import { AIByProfileStrategy } from "../../game/entities/ai/AIByProfileStrategy";
import { TerrainManager } from "../../game/engine/Terrain";
import { TankManager } from "../../game/entities/TankManager";
import { GameEngine } from "../../game/engine/GameEngine";
import { TurnManager } from "../../game/engine/TurnManager";
import { createSeededRNG, resetRNG, setRNG } from "../../utils/random";
import { fixture } from "../../game/endurance/__tests__/helpers";
import type { EnduranceSession } from "../../game/endurance/session";
import { fragmentCombat, type CombatSnapshot } from "../../game/online/combatCatchUp";
import * as wind from "../../game/wind";

vi.mock("../../utils/analytics", () => ({ trackEvent: vi.fn() }));

type SessionApi = ReturnType<typeof useGameSession>;

function stubCanvas2d(): CanvasRenderingContext2D {
  return new Proxy({}, { get: () => () => undefined }) as CanvasRenderingContext2D;
}

function Harness({
  players,
  sessionRef,
  gameMode = "local",
  endurance,
  initialMap,
}: {
  players: Player[];
  sessionRef: { current: SessionApi | null };
  gameMode?: "local" | "online";
  endurance?: EnduranceSession;
  initialMap?: ReturnType<typeof makeRoundMap>;
}) {
  const session = useGameSession({
    initialPlayers: players,
    gameMode,
    endurance,
    initialMap,
  });
  const { canvasRef } = session;
  useEffect(() => {
    sessionRef.current = session;
  });
  return <canvas ref={canvasRef} width={800} height={480} />;
}

function twoHumans(): Player[] {
  return [
    makePlayer({
      id: "h1",
      name: "Alice",
      isHuman: true,
      inventory: { GRENADE: 2 },
      tank: makeTank("t1", 120, 300),
    }),
    makePlayer({
      id: "h2",
      name: "Bob",
      isHuman: true,
      inventory: { GRENADE: 2 },
      tank: makeTank("t2", 620, 300),
    }),
  ];
}

describe("TurnManager announcement input lock", () => {
  it("blocks local human actions and keyboard while active without changing TurnInfo.isInputLocked or isResolving", () => {
    const terrain = new TerrainManager(800, 480);
    terrain.generate();
    const tanks = new TankManager();
    tanks.setPlayers(twoHumans());
    const onFire = vi.fn();
    const tm = new TurnManager(tanks, terrain, onFire);
    tm.startFirstTurn();
    tm.setupInputListeners();

    try {
      tm.setAnnouncementInputLocked(true);
      expect(tm.getCurrentTurnInfo()).toMatchObject({
        isInputLocked: false,
        isResolving: false,
      });

      const p1 = tanks.getPlayers()[0];
      const initialAngle = p1.tank.angle;
      const initialPower = p1.tank.power;

      tm.adjustAngle(5);
      tm.adjustPower(5);
      expect(tm.selectWeapon("GRENADE")).toBe(false);
      expect(tm.cycleWeapon(1)).toBe(false);
      expect(tm.tryFire()).toBe(false);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " " }));

      expect(p1.tank.angle).toBe(initialAngle);
      expect(p1.tank.power).toBe(initialPower);
      expect(p1.tank.currentWeapon).toBe("MISSILE");
      expect(onFire).not.toHaveBeenCalled();

      tm.setAnnouncementInputLocked(false);
      tm.adjustAngle(5);
      expect(tm.selectWeapon("GRENADE")).toBe(true);
      expect(tm.tryFire()).toBe(true);
      expect(p1.tank.angle).toBe(initialAngle + 5);
      expect(onFire).toHaveBeenCalledOnce();

      // pauseForInterRound also clears a pending announcement lock
      tm.setAnnouncementInputLocked(true);
      tm.pauseForInterRound();
      tm.resumeForCombat();
      expect(tm.cycleWeapon(1)).toBe(true);
    } finally {
      tm.removeInputListeners();
    }
  });

  it("blocks applyAdvisorCommand during announcement lock and clears the lock on reset()", () => {
    const terrain = new TerrainManager(800, 480);
    terrain.generate();
    const tanks = new TankManager();
    tanks.setPlayers(twoHumans());
    const tm = new TurnManager(tanks, terrain, vi.fn());
    tm.startFirstTurn();

    const p1 = tanks.getPlayers()[0];
    const initialAngle = p1.tank.angle;
    const initialPower = p1.tank.power;

    tm.setAnnouncementInputLocked(true);
    expect(tm.applyAdvisorCommand({ angle: 60, power: 70, weaponId: "GRENADE" })).toBe(false);
    expect(p1.tank.angle).toBe(initialAngle);
    expect(p1.tank.power).toBe(initialPower);
    expect(p1.tank.currentWeapon).toBe("MISSILE");

    tm.setAnnouncementInputLocked(false);
    expect(tm.applyAdvisorCommand({ angle: 60, power: 70, weaponId: "GRENADE" })).toBe(true);
    expect(p1.tank.angle).toBe(60);
    expect(p1.tank.power).toBe(70);
    expect(p1.tank.currentWeapon).toBe("GRENADE");

    // reset() must clear announcementInputLocked
    tm.setAnnouncementInputLocked(true);
    tm.reset();
    tm.startFirstTurn();
    expect(tm.cycleWeapon(1)).toBe(true);
  });

  it("preserves announcement lock set by onWindChange during GameEngine.startNextRound()", () => {
    const engine = new GameEngine(800, 480, { headless: true });
    try {
      engine.setPlayers(twoHumans());
      engine.onWindChange = (_wind, weather) => {
        if (weather) engine.getTurnManager().setAnnouncementInputLocked(true);
      };
      expect(engine.startNextRound(undefined, undefined, 2)).toBe(true);
      expect(engine.getTurnManager().tryFire()).toBe(false);

      engine.getTurnManager().setAnnouncementInputLocked(false);
      expect(engine.getTurnManager().tryFire()).toBe(true);
    } finally {
      engine.stop();
    }
  });
});

describe("gust announcement lifecycle in useGameSession", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: () => stubCanvas2d(),
    });
    setRNG(createSeededRNG(18));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(AIByProfileStrategy.prototype, "executeTurn").mockImplementation(
      () => new Promise(() => {}),
    );
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetRNG();
  });

  it("shows the gust banner for 3.5s and locks controls for 1s on local start, on an identical repeat and on a calm cycle", () => {
    const gustSpeed = -22;
    vi.spyOn(wind, "rollLocalWeather").mockImplementation(referenceY =>
      ({ model: "gust-v4", baseSpeed: 50, gustSpeed, referenceY }));
    const capturedEngines: GameEngine[] = [];
    const origSetPlayers = GameEngine.prototype.setPlayers;
    vi.spyOn(GameEngine.prototype, "setPlayers").mockImplementation(function (this: GameEngine, ...args) {
      capturedEngines.push(this);
      return origSetPlayers.apply(this, args);
    });

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<Harness players={twoHumans()} sessionRef={sessionRef} />);

    // 1. Round start: banner visible + controls locked for 1s
    expect(sessionRef.current?.state.gustAnnouncement).toMatchObject({
      announcementId: 1,
      model: "gust-v4",
      gustSpeed,
    });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);
    act(() => {
      sessionRef.current?.handleFire();
    });
    expect(sessionRef.current?.state.turnInfo?.isResolving).toBe(false);

    // 2. After 1s: controls unlock while banner remains visible
    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_LOCK_MS);
    });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
    expect(sessionRef.current?.state.gustAnnouncement).not.toBeNull();

    // 3. After 3.5s total: banner hides automatically
    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_DURATION_MS - GUST_ANNOUNCEMENT_LOCK_MS);
    });
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);

    // 4. Advance a full cycle with two draws below 0.5: presence and repeat.
    const engine = capturedEngines[0];
    expect(engine).toBeDefined();
    const next = vi.fn(() => 0);
    setRNG({ next });
    act(() => {
      engine.getTurnManager().nextTurn();
      engine.getTurnManager().nextTurn();
    });
    expect(sessionRef.current?.state.gustAnnouncement).toMatchObject({
      announcementId: 2,
      model: "gust-v4",
      gustSpeed,
    });
    expect(next).toHaveBeenCalledTimes(2);
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);
    act(() => {
      sessionRef.current?.handleFire();
    });
    expect(sessionRef.current?.state.turnInfo?.isResolving).toBe(false);

    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_LOCK_MS);
    });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
    expect(sessionRef.current?.state.gustAnnouncement).toMatchObject({
      announcementId: 2,
    });
    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_DURATION_MS - GUST_ANNOUNCEMENT_LOCK_MS);
    });
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();

    // 5. A calm cycle is announced too and still locks controls for 1s.
    const calm = vi.fn(() => 0.5);
    setRNG({ next: calm });
    act(() => {
      engine.getTurnManager().nextTurn();
      engine.getTurnManager().nextTurn();
    });
    expect(calm).toHaveBeenCalledOnce();
    expect(sessionRef.current?.state.gustAnnouncement).toMatchObject({
      announcementId: 3,
      model: "gust-v4",
      gustSpeed: 0,
    });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);
    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_LOCK_MS);
    });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
  });

  it("dismisses the gust banner immediately when the first shot enters resolution before 3.5s", () => {
    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<Harness players={twoHumans()} sessionRef={sessionRef} />);

    expect(sessionRef.current?.state.gustAnnouncement).not.toBeNull();
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);

    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_LOCK_MS);
    });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
    expect(sessionRef.current?.state.gustAnnouncement).not.toBeNull();

    act(() => {
      sessionRef.current?.handleFire();
    });
    expect(sessionRef.current?.state.turnInfo?.isResolving).toBe(true);
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
  });

  it("keeps endurance silent while online mode waits for server synchronization before announcing", () => {
    const onlineRef: { current: SessionApi | null } = { current: null };
    render(
      <Harness
        players={twoHumans()}
        sessionRef={onlineRef}
        gameMode="online"
        initialMap={makeRoundMap(1)}
      />,
    );
    // Online mode does not show a premature banner before attachOnlineCombat confirms synchronization.
    expect(onlineRef.current?.state.gustAnnouncement).toBeNull();
    expect(onlineRef.current?.state.gustControlsLocked).toBe(false);

    cleanup();

    const f = fixture();
    const enduranceRef: { current: SessionApi | null } = { current: null };
    render(
      <Harness
        players={f.players}
        sessionRef={enduranceRef}
        endurance={f.run}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(enduranceRef.current?.state.gustAnnouncement).toBeNull();
    expect(enduranceRef.current?.state.gustControlsLocked).toBe(false);
  });

  it("announces online cycles once per (round, cycle), locks for 1s, skips duplicates, and re-announces on fresh reload", () => {
    const cycle1 = makeGustV4Weather({ baseSpeed: 20, gustSpeed: -110, referenceY: 300 });
    const cycle2 = makeGustV4Weather({ baseSpeed: 20, gustSpeed: -110, referenceY: 300 });
    const cycle3 = makeGustV4Weather({ baseSpeed: 20, gustSpeed: 0, referenceY: 300 });
    const map = makeRoundMap(1, 300, cycle1);

    const makeWs = () => {
      const ws = {
        readyState: 1,
        send: vi.fn(),
        close: vi.fn(),
        onopen: null as (() => void) | null,
        onmessage: null as ((ev: MessageEvent<unknown>) => void) | null,
        onclose: null as ((ev: CloseEvent) => void) | null,
      };
      return ws;
    };
    const origWs = globalThis.WebSocket;
    vi.stubGlobal("WebSocket", Object.assign(vi.fn(), { OPEN: 1, CONNECTING: 0 }));

    try {
      const ws = makeWs();
      const players: Player[] = [
        makePlayer({ id: "h1", name: "Alice", isHuman: true, inventory: { GRENADE: 2 }, tank: makeOnlineTank(0, 120, 300) }),
        makePlayer({ id: "h2", name: "Bob", isHuman: true, inventory: { GRENADE: 2 }, tank: makeOnlineTank(1, 620, 300) }),
      ];
      const onlineRef: { current: SessionApi | null } = { current: null };
      function OnlineHarness({ socket }: { socket: WebSocket }) {
        const session = useGameSession({
          initialPlayers: players,
          gameMode: "online",
          roomId: "room-gust",
          localPlayerId: "h1",
          slot: 0,
          token: "tok-1",
          initialMap: map,
          initialCurrentPlayerIndex: 0,
          ws: socket,
        });
        const { canvasRef } = session;
        useEffect(() => {
          onlineRef.current = session;
        });
        return <canvas ref={canvasRef} width={800} height={480} />;
      }

      const makeOpeningSnapshot = (weather: typeof cycle1, weatherCycle: number): CombatSnapshot => ({
        freeAdvisor: true,
        freeWeapons: false,
        roundNumber: 1,
        map,
        weather,
        weatherCycle,
        initialPlayers: structuredClone(players),
        players: structuredClone(players),
        currentPlayerIndex: 0,
        economicRevision: 0,
        roundEarningsByPlayer: { h1: 0, h2: 0 },
        authoritySlot: 0,
        authorityEpoch: 1,
        activeShotId: null,
        activeShot: null,
        events: [],
        zeus: {
          type: "ZEUS_STATE",
          activeZeusId: null,
          currentPlayerIndex: 0,
          rotationSlots: [],
          deadSlots: [false, false],
          activeStrike: null,
          lastAppliedStrikeId: 0,
        },
      });

      const { unmount } = render(<OnlineHarness socket={ws as unknown as WebSocket} />);
      const sendMsg = (msg: object, socket = ws) => {
        act(() => {
          socket.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent<unknown>);
        });
      };

      // Synchronize cycle 1 via initial catch-up: banner visible + 1s lock
      for (const part of fragmentCombat(makeOpeningSnapshot(cycle1, 1), "open-c1")) {
        sendMsg(part);
      }
      expect(onlineRef.current?.state.gustAnnouncement).toMatchObject({
        announcementId: 1,
        model: "gust-v4",
        gustSpeed: -110,
      });
      expect(onlineRef.current?.state.gustControlsLocked).toBe(true);

      // Duplicate STATE_UPDATE for same (round 1, cycle 1) must NOT re-announce or re-lock
      act(() => {
        vi.advanceTimersByTime(GUST_ANNOUNCEMENT_DURATION_MS);
      });
      expect(onlineRef.current?.state.gustAnnouncement).toBeNull();
      expect(onlineRef.current?.state.gustControlsLocked).toBe(false);
      sendMsg({
        type: "STATE_UPDATE",
        roundNumber: 1,
        eventSequence: 0,
        economicRevision: 0,
        currentPlayerIndex: 0,
        roundEnded: false,
        players,
        weather: cycle1,
        weatherCycle: 1,
      });
      expect(onlineRef.current?.state.gustAnnouncement).toBeNull();
      expect(onlineRef.current?.state.gustControlsLocked).toBe(false);

      // Cycle 2 with identical gustSpeed announces again and re-arms 1s lock
      sendMsg({
        type: "STATE_UPDATE",
        roundNumber: 1,
        eventSequence: 0,
        economicRevision: 0,
        currentPlayerIndex: 0,
        roundEnded: false,
        players,
        weather: cycle2,
        weatherCycle: 2,
      });
      expect(onlineRef.current?.state.gustAnnouncement).toMatchObject({
        announcementId: 2,
        gustSpeed: -110,
      });
      expect(onlineRef.current?.state.gustControlsLocked).toBe(true);
      act(() => {
        vi.advanceTimersByTime(GUST_ANNOUNCEMENT_LOCK_MS);
      });
      expect(onlineRef.current?.state.gustControlsLocked).toBe(false);

      // Rebuilding an earlier prefix and catching up again must not re-arm either lock.
      for (const cycle of [1, 2]) {
        for (const part of fragmentCombat(makeOpeningSnapshot(cycle1, cycle), `repeat-${cycle}`)) {
          sendMsg(part);
        }
        expect(onlineRef.current?.state.gustAnnouncement).toBeNull();
        expect(onlineRef.current?.state.gustControlsLocked).toBe(false);
      }

      // Cycle 3 calm announces calm and dismisses immediately on ROUND_END
      sendMsg({
        type: "STATE_UPDATE",
        roundNumber: 1,
        eventSequence: 0,
        economicRevision: 0,
        currentPlayerIndex: 0,
        roundEnded: false,
        players,
        weather: cycle3,
        weatherCycle: 3,
      });
      expect(onlineRef.current?.state.gustAnnouncement).toMatchObject({
        announcementId: 3,
        gustSpeed: 0,
      });
      const roundEnd = {
        type: "ROUND_END",
        roundNumber: 1,
        players,
        roundWinnerId: "h1",
        isDraw: false,
      };
      sendMsg(roundEnd);
      expect(onlineRef.current?.state.gustAnnouncement).toBeNull();
      expect(onlineRef.current?.state.gustControlsLocked).toBe(false);

      // Fresh mount (page reload): announces the active cycle once
      unmount();
      const ws2 = makeWs();
      render(<OnlineHarness socket={ws2 as unknown as WebSocket} />);
      for (const part of fragmentCombat(makeOpeningSnapshot(cycle2, 2), "reload-c2")) {
        sendMsg(part, ws2);
      }
      expect(onlineRef.current?.state.gustAnnouncement).toMatchObject({
        announcementId: 1,
        gustSpeed: -110,
      });
      expect(onlineRef.current?.state.gustControlsLocked).toBe(true);

      // A newer cycle supersedes the remaining lock even when both banners were hidden.
      act(() => { vi.advanceTimersByTime(100); });
      for (const part of fragmentCombat(makeOpeningSnapshot(cycle2, 2), "repeat-before-cycle-change")) {
        sendMsg(part, ws2);
      }
      for (const part of fragmentCombat(makeOpeningSnapshot(cycle3, 3), "reload-c3")) {
        sendMsg(part, ws2);
      }
      expect(onlineRef.current?.state.gustAnnouncement?.announcementId).toBe(2);
      act(() => { vi.advanceTimersByTime(GUST_ANNOUNCEMENT_LOCK_MS - 100); });
      expect(onlineRef.current?.state.gustControlsLocked).toBe(true);

      // A round end must release the original lock even after a rebuild hid its banner.
      for (const part of fragmentCombat(makeOpeningSnapshot(cycle3, 3), "repeat-before-round-end")) {
        sendMsg(part, ws2);
      }
      expect(onlineRef.current?.state.gustAnnouncement).toBeNull();
      expect(onlineRef.current?.state.gustControlsLocked).toBe(true);
      sendMsg(roundEnd, ws2);
      expect(onlineRef.current?.state.gustControlsLocked).toBe(false);
    } finally {
      vi.stubGlobal("WebSocket", origWs);
    }
  });

  it("re-announces the gust and re-arms the 1s lock when starting a new local game via handleNewGame", () => {
    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<Harness players={twoHumans()} sessionRef={sessionRef} />);

    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_DURATION_MS);
    });
    expect(sessionRef.current?.state.gustAnnouncement).toBeNull();
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);

    act(() => {
      sessionRef.current?.handleNewGame();
    });
    expect(sessionRef.current?.state.gustAnnouncement).not.toBeNull();
    expect(sessionRef.current?.state.gustControlsLocked).toBe(true);
    act(() => {
      sessionRef.current?.handleFire();
    });
    expect(sessionRef.current?.state.turnInfo?.isResolving).toBe(false);

    act(() => {
      vi.advanceTimersByTime(GUST_ANNOUNCEMENT_LOCK_MS);
    });
    expect(sessionRef.current?.state.gustControlsLocked).toBe(false);
    expect(sessionRef.current?.state.gustAnnouncement).not.toBeNull();
  });
});
