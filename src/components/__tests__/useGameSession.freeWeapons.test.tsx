// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useEffect } from "react";
import { render, act, cleanup } from "@testing-library/react";
import { useGameSession } from "../useGameSession";
import { makePlayer, makeTank } from "../../game/__tests__/helpers";
import * as aiShopHelper from "../../game/entities/ai/aiShopHelper";
import type { Player } from "../../types/player";
import { VGA_PALETTE } from "../../types/game";
import { GameEngine } from "../../game/engine/GameEngine";
import { AIByProfileStrategy } from "../../game/entities/ai/AIByProfileStrategy";
import { EnduranceSession, type EnduranceClock } from "../../game/endurance/session";
import { MemoryStorage } from "../../game/endurance/__tests__/helpers";
import { createLocalPlayers } from "../localPlayers";
import { defaultConfig } from "../../game/endurance/config";
import type { JournalEntry } from "../../game/endurance/journal";
import { prepareRound } from "../../game/round/prepareRound";

vi.mock("../../utils/analytics", () => ({ trackEvent: vi.fn() }));

type SessionApi = ReturnType<typeof useGameSession>;

function stubCanvas2d(): CanvasRenderingContext2D {
  return new Proxy(
    {},
    {
      get: () => () => undefined,
    },
  ) as CanvasRenderingContext2D;
}

function FreeWeaponsHarness({
  players,
  freeWeapons = true,
  freeAdvisor = false,
  sessionRef,
  endurance,
}: {
  players: Player[];
  freeWeapons?: boolean;
  freeAdvisor?: boolean;
  sessionRef: { current: SessionApi | null };
  endurance?: EnduranceSession;
}) {
  const session = useGameSession({
    initialPlayers: players,
    gameMode: "local",
    freeWeapons,
    freeAdvisor,
    endurance,
  });
  const { canvasRef } = session;
  useEffect(() => {
    sessionRef.current = session;
  });
  return <canvas ref={canvasRef} width={800} height={480} />;
}

describe("useGameSession free weapons mode (#355)", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: () => stubCanvas2d(),
    });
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
  });

  it("starts round 1 with replenished inventories for human and AI tanks", () => {
    const players: Player[] = [
      makePlayer({
        id: "human-1",
        name: "Joueur Humain",
        isHuman: true,
        money: 0,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "cpu-expert",
        name: "CPU Expert",
        isHuman: false,
        aiProfile: "v4-smart",
        money: 0,
        inventory: {},
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={true}
        sessionRef={sessionRef}
      />,
    );

    const uiPlayers = sessionRef.current?.state.uiPlayers;
    expect(uiPlayers).toBeDefined();
    expect(uiPlayers?.length).toBe(2);

    const human = uiPlayers?.find((p) => p.id === "human-1");
    expect(human?.inventory).toEqual({
      BULLET: 12,
      GRENADE: 12,
      CLUSTER: 12,
      DRILLER: 12,
      BULLDOZER: 12,
      NUKE: 2,
      THERMONUCLEAR: 1,
    });

    const cpu = uiPlayers?.find((p) => p.id === "cpu-expert");
    expect(cpu?.inventory).toEqual({
      GRENADE: 6,
      CLUSTER: 6,
      DRILLER: 6,
      BULLDOZER: 6,
      NUKE: 2,
      THERMONUCLEAR: 1,
    });
  });

  it("advances from SUMMARY to round 2 directly without entering SHOP phase", async () => {
    const setPlayersSpy = vi.spyOn(GameEngine.prototype, "setPlayers");
    const players: Player[] = [
      makePlayer({
        id: "human-1",
        name: "Joueur Humain",
        isHuman: true,
        money: 500,
        inventory: { BULLET: 5 },
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "cpu-1",
        name: "CPU OK",
        isHuman: false,
        aiProfile: "v2-heuristic",
        money: 500,
        inventory: { GRENADE: 2 },
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={true}
        sessionRef={sessionRef}
      />,
    );

    const engine = setPlayersSpy.mock.instances[0] as GameEngine;
    expect(sessionRef.current?.state.currentManche).toBe(1);
    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");

    // Spend some ammo during combat
    const humanTank = engine.getTankManager().getPlayers().find((p) => p.id === "human-1");
    if (humanTank) {
      humanTank.inventory.BULLET = 3;
      humanTank.inventory.NUKE = 0;
    }

    // Trigger end of round
    const roster = engine.getTankManager().getPlayers();
    roster[1].tank.isDead = true;
    await act(async () => {
      engine.onRoundEnded?.({
        survivors: [roster[0]],
        roundWinner: roster[0],
        isDraw: false,
      });
    });

    expect(sessionRef.current?.state.gamePhase).toBe("CELEBRATION");
    expect(sessionRef.current?.state.currentManche).toBe(2);

    // Skip celebration fireworks to SUMMARY
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(sessionRef.current?.state.gamePhase).toBe("SUMMARY");

    // Call handleNextRound while in freeWeapons mode
    await act(async () => {
      sessionRef.current?.handleNextRound();
    });

    // The phase advances directly to COMBAT for round 2 without going through SHOP
    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.currentManche).toBe(2);

    // Human inventory has been replenished back to full targets
    const nextHuman = sessionRef.current?.state.uiPlayers.find(
      (p) => p.id === "human-1",
    );
    expect(nextHuman?.inventory.BULLET).toBe(12);
    expect(nextHuman?.inventory.NUKE).toBe(2);
  });

  it("blocks handleShopBuySell and handleShopReady when freeWeapons is active", () => {
    const players: Player[] = [
      makePlayer({
        id: "human-1",
        name: "Joueur Humain",
        isHuman: true,
        money: 1000,
        inventory: { BULLET: 12 },
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "cpu-1",
        name: "CPU OK",
        isHuman: false,
        aiProfile: "v2-heuristic",
        money: 1000,
        inventory: {},
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={true}
        sessionRef={sessionRef}
      />,
    );

    const prevMoney = sessionRef.current?.state.uiPlayers[0].money;
    const prevInventory = {
      ...sessionRef.current?.state.uiPlayers[0].inventory,
    };

    act(() => {
      sessionRef.current?.handleShopBuySell("NUKE", 1);
      sessionRef.current?.handleShopReady();
    });

    expect(sessionRef.current?.state.uiPlayers[0].money).toBe(prevMoney);
    expect(sessionRef.current?.state.uiPlayers[0].inventory).toEqual(
      prevInventory,
    );
  });

  it("automatically advances round in endurance without shop events when freeWeapons is enabled", async () => {
    class MockJournalStorage extends MemoryStorage {
      entries: JournalEntry[] = [];
      async appendJournal(entries: readonly JournalEntry[]) {
        this.entries.push(...structuredClone(entries));
      }
      async readJournal(_sessionId: string, after: number, limit: number) {
        return this.entries
          .filter((entry) => entry.sequence > after)
          .slice(0, limit);
      }
    }

    const setPlayersSpy = vi.spyOn(GameEngine.prototype, "setPlayers");
    const players = createLocalPlayers([
      { name: "Simple", isHuman: false, aiProfile: "v1-random", color: VGA_PALETTE.BLUE },
      { name: "Expert", isHuman: false, aiProfile: "v4-smart", color: VGA_PALETTE.RED },
    ]);
    const config = { ...defaultConfig(players), freeWeapons: true, maxBlocks: 2 };
    const now = 0;
    let ids = 0;
    const clock: EnduranceClock = {
      now: () => now,
      date: () => new Date(100000 + now).toISOString(),
      id: () => `id-${++ids}`,
      seed: () => 4294967295,
    };
    const storage = new MockJournalStorage();
    const run = new EnduranceSession(config, storage, clock, "test-build");
    await run.start();

    const sessionRef = { current: null as SessionApi | null };
    render(
      <FreeWeaponsHarness
        players={structuredClone(players)}
        freeWeapons={true}
        sessionRef={sessionRef}
        endurance={run}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(1);
    });

    // Check round 1 started
    expect(run.session.roundsStarted).toBe(1);

    const engine = setPlayersSpy.mock.instances[0] as GameEngine;
    const roster = engine.getTankManager().getPlayers();
    roster[1].tank.isDead = true;

    // Simulate end of round 1
    await act(async () => {
      engine.onRoundEnded?.({
        survivors: [roster[0]],
        roundWinner: roster[0],
        isDraw: false,
      });
    });
    expect(sessionRef.current?.state.gamePhase).toBe("CELEBRATION");

    // Skip celebration fireworks to SUMMARY
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(sessionRef.current?.state.gamePhase).toBe("SUMMARY");

    // Endurance 3s timer advances directly to COMBAT for round 2
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.currentManche).toBe(2);
    expect(run.session.roundsStarted).toBe(2);

    // Verify that NO shop-start event exists in journal
    const hasShopStart = storage.entries.some((entry) => entry.event.kind === "shop-start");
    const hasPurchase = storage.entries.some((entry) => entry.event.kind === "purchase");
    expect(hasShopStart).toBe(false);
    expect(hasPurchase).toBe(false);

    await act(async () => {
      await run.stop();
    });
  });

  it("retries round preparation in round 1 with replenished weapons", () => {
    const players: Player[] = [
      makePlayer({
        id: "human-1",
        name: "Joueur Humain",
        isHuman: true,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "cpu-1",
        name: "CPU Simple",
        isHuman: false,
        aiProfile: "v1-random",
        inventory: {},
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={true}
        sessionRef={sessionRef}
      />,
    );

    expect(sessionRef.current?.state.currentManche).toBe(1);

    act(() => {
      sessionRef.current?.retryRoundPreparation();
    });

    const human = sessionRef.current?.state.uiPlayers.find((p) => p.id === "human-1");
    expect(human?.inventory.BULLET).toBe(12);
    expect(human?.inventory.NUKE).toBe(2);
    expect(sessionRef.current?.state.roundPreparationError).toBeNull();
  });

  it("keeps SIMPLE free of nuclear weapons and OK at NUKE=1 with zero autoBuyForAI shop rolls", async () => {
    const autoBuySpy = vi.spyOn(aiShopHelper, "autoBuyForAI");
    const setPlayersSpy = vi.spyOn(GameEngine.prototype, "setPlayers");
    const players: Player[] = [
      makePlayer({
        id: "cpu-simple",
        name: "CPU Simple",
        isHuman: false,
        aiProfile: "v1-random",
        money: 20_000,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "cpu-ok",
        name: "CPU OK",
        isHuman: false,
        aiProfile: "v2-heuristic",
        money: 20_000,
        inventory: {},
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={true}
        sessionRef={sessionRef}
      />,
    );

    const engine = setPlayersSpy.mock.instances[0] as GameEngine;
    const roster = engine.getTankManager().getPlayers();
    roster[1].tank.isDead = true;
    await act(async () => {
      engine.onRoundEnded?.({
        survivors: [roster[0]],
        roundWinner: roster[0],
        isDraw: false,
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(sessionRef.current?.state.gamePhase).toBe("SUMMARY");

    await act(async () => {
      sessionRef.current?.handleNextRound();
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(autoBuySpy).not.toHaveBeenCalled();

    const uiPlayers = sessionRef.current?.state.uiPlayers ?? [];
    const simpleAfter = uiPlayers.find((p) => p.id === "cpu-simple");
    const okAfter = uiPlayers.find((p) => p.id === "cpu-ok");
    expect(simpleAfter?.inventory).toEqual({ GRENADE: 1, CLUSTER: 1 });
    expect(simpleAfter?.inventory.NUKE).toBeUndefined();
    expect(simpleAfter?.inventory.THERMONUCLEAR).toBeUndefined();
    expect(okAfter?.inventory).toEqual({
      GRENADE: 6,
      CLUSTER: 6,
      DRILLER: 2,
      BULLDOZER: 2,
      NUKE: 1,
    });
    expect(okAfter?.inventory.THERMONUCLEAR).toBeUndefined();
    expect(simpleAfter?.money).toBe(20_000);
    expect(okAfter?.money).toBe(20_000);
  });

  it("endows every local player with playerCount tokens once, preserves across rounds/retry, and handles all 3 mode combinations", async () => {
    const setPlayersSpy = vi.spyOn(GameEngine.prototype, "setPlayers");
    const players: Player[] = [
      makePlayer({
        id: "human-1",
        name: "H1",
        isHuman: true,
        money: 200,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "human-2",
        name: "H2",
        isHuman: true,
        money: 200,
        inventory: {},
        tank: makeTank("tank-2", 360, 300),
      }),
      makePlayer({
        id: "cpu-1",
        name: "CPU-1",
        isHuman: false,
        aiProfile: "v1-random",
        money: 200,
        inventory: {},
        tank: makeTank("tank-3", 620, 300),
      }),
    ];

    // 1) All paid (freeWeapons: false, freeAdvisor: false): 3 players -> 3 tokens each
    const paidRef: { current: SessionApi | null } = { current: null };
    const paidView = render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={false}
        freeAdvisor={false}
        sessionRef={paidRef}
      />,
    );
    expect(paidRef.current?.isFreeAdvisor).toBe(false);
    expect(paidRef.current?.state.uiPlayers.map((p) => p.advisorTokens)).toEqual([3, 3, 3]);

    // Retry round 1 does NOT double the endowment
    act(() => {
      paidRef.current?.retryRoundPreparation();
    });
    expect(paidRef.current?.state.uiPlayers.map((p) => p.advisorTokens)).toEqual([3, 3, 3]);

    // Spend 1 token for H1, advance through SUMMARY -> SHOP -> round 2
    const engine1 = setPlayersSpy.mock.instances.at(-1) as GameEngine;
    expect(engine1.getTankManager().debitAdvisorToken("human-1")).toBe(true);
    expect(engine1.getTankManager().getAdvisorTokens("human-1")).toBe(2);

    const r1 = engine1.getTankManager().getPlayers();
    r1[1].tank.isDead = true;
    r1[2].tank.isDead = true;
    await act(async () => {
      engine1.onRoundEnded?.({ survivors: [r1[0]], roundWinner: r1[0], isDraw: false });
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(paidRef.current?.state.gamePhase).toBe("SUMMARY");

    act(() => {
      paidRef.current?.handleNextRound();
    });
    expect(paidRef.current?.state.gamePhase).toBe("SHOP");
    act(() => {
      paidRef.current?.handleShopReady();
    });
    act(() => {
      paidRef.current?.handleShopReady();
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(paidRef.current?.state.gamePhase).toBe("COMBAT");
    expect(paidRef.current?.state.uiPlayers.map((p) => p.advisorTokens)).toEqual([2, 3, 3]);

    // handleNewGame resets demo roster (2 players -> 2 tokens each)
    act(() => {
      paidRef.current?.handleNewGame();
    });
    expect(paidRef.current?.state.uiPlayers.map((p) => p.advisorTokens)).toEqual([2, 2]);
    paidView.unmount();

    // 2) Free advisor only (freeWeapons: false, freeAdvisor: true): shop opens between rounds, no endowment
    const freeAdvRef: { current: SessionApi | null } = { current: null };
    const freeAdvView = render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={false}
        freeAdvisor={true}
        sessionRef={freeAdvRef}
      />,
    );
    expect(freeAdvRef.current?.isFreeAdvisor).toBe(true);
    expect(freeAdvRef.current?.state.uiPlayers.every((p) => p.advisorTokens === undefined)).toBe(true);
    const engine2 = setPlayersSpy.mock.instances.at(-1) as GameEngine;
    const r2 = engine2.getTankManager().getPlayers();
    r2[1].tank.isDead = true;
    r2[2].tank.isDead = true;
    await act(async () => {
      engine2.onRoundEnded?.({ survivors: [r2[0]], roundWinner: r2[0], isDraw: false });
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    act(() => {
      freeAdvRef.current?.handleNextRound();
    });
    expect(freeAdvRef.current?.state.gamePhase).toBe("SHOP");
    freeAdvView.unmount();

    // 3) Free weapons + free advisor (freeWeapons: true, freeAdvisor: true): skips shop directly
    const bothFreeRef: { current: SessionApi | null } = { current: null };
    render(
      <FreeWeaponsHarness
        players={players}
        freeWeapons={true}
        freeAdvisor={true}
        sessionRef={bothFreeRef}
      />,
    );
    expect(bothFreeRef.current?.isFreeAdvisor).toBe(true);
    expect(bothFreeRef.current?.state.uiPlayers.every((p) => p.advisorTokens === undefined)).toBe(true);
  });

  it("strips pre-existing advisorTokens from input players in freeAdvisor and online modes", () => {
    const preSeeded: Player[] = [
      makePlayer({
        id: "human-1",
        name: "H1",
        isHuman: true,
        advisorTokens: 7,
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "human-2",
        name: "H2",
        isHuman: true,
        advisorTokens: 4,
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const freeRef: { current: SessionApi | null } = { current: null };
    const freeView = render(
      <FreeWeaponsHarness
        players={preSeeded}
        freeWeapons={false}
        freeAdvisor={true}
        sessionRef={freeRef}
      />,
    );
    expect(freeRef.current?.state.uiPlayers.every((p) => p.advisorTokens === undefined && !("advisorTokens" in p))).toBe(true);
    freeView.unmount();

    const prepared = prepareRound(preSeeded, 800, 480, 1, false, () => 0.5);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const initialOnlinePlayers = prepared.players;
    const initialOnlineMap = prepared.map;
    const onlineRef: { current: SessionApi | null } = { current: null };
    function OnlineHarness() {
      const session = useGameSession({
        initialPlayers: initialOnlinePlayers,
        gameMode: "online",
        localPlayerId: "human-1",
        roomId: "room-1",
        initialMap: initialOnlineMap,
        initialCurrentPlayerIndex: 0,
      });
      const { canvasRef } = session;
      useEffect(() => {
        onlineRef.current = session;
      });
      return <canvas ref={canvasRef} width={800} height={480} />;
    }
    render(<OnlineHarness />);
    expect(onlineRef.current?.state.uiPlayers.every((p) => p.advisorTokens === undefined && !("advisorTokens" in p))).toBe(true);
  });
});
