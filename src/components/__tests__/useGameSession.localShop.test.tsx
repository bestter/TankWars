// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useEffect } from "react";
import { render, act, cleanup } from "@testing-library/react";
import { useGameSession } from "../useGameSession";
import { makePlayer, makeTank } from "../../game/__tests__/helpers";
import * as aiShopHelper from "../../game/entities/ai/aiShopHelper";
import type { Player } from "../../types/player";
import { TurnManager } from "../../game/engine/TurnManager";
import { TankManager } from "../../game/entities/TankManager";
import { AIByProfileStrategy } from "../../game/entities/ai/AIByProfileStrategy";
import { GameEngine } from "../../game/engine/GameEngine";
import {
  createSeededRNG,
  getRNG,
  setRNG,
  type RNG,
} from "../../utils/random";

type SessionApi = ReturnType<typeof useGameSession>;

function stubCanvas2d(): CanvasRenderingContext2D {
  return new Proxy(
    {},
    {
      get: () => () => undefined,
    },
  ) as CanvasRenderingContext2D;
}

function ShopHarness({
  players,
  sessionRef,
}: {
  players: Player[];
  sessionRef: { current: SessionApi | null };
}) {
  const session = useGameSession({ initialPlayers: players, gameMode: "local" });
  const { canvasRef } = session;
  useEffect(() => {
    sessionRef.current = session;
  });
  return <canvas ref={canvasRef} width={800} height={480} />;
}

describe("useGameSession local shop AI advance", () => {
  let previousRng: RNG;

  beforeEach(() => {
    previousRng = getRNG();
    setRNG(createSeededRNG(218));
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: () => stubCanvas2d(),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    setRNG(previousRng);
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("finishes the shop after human ready and retains AI purchases in TankManager and uiPlayers", () => {
    const setPlayersSpy = vi.spyOn(TankManager.prototype, "setPlayers");
    const players: Player[] = [
      makePlayer({
        id: "player-1",
        name: "Joueur-1",
        isHuman: true,
        money: 1000,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "player-2",
        name: "CPU-1",
        isHuman: false,
        aiProfile: "v4-smart",
        money: 1000,
        inventory: {},
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<ShopHarness players={players} sessionRef={sessionRef} />);

    expect(sessionRef.current).not.toBeNull();

    act(() => {
      sessionRef.current?.handleNextRound();
    });
    expect(sessionRef.current?.state.gamePhase).toBe("SHOP");
    expect(sessionRef.current?.state.currentShopIndex).toBe(0);
    expect(sessionRef.current?.state.shopPlayers[0]?.isHuman).toBe(true);

    act(() => {
      sessionRef.current?.handleShopReady();
    });
    expect(sessionRef.current?.state.gamePhase).toBe("SHOP");
    expect(sessionRef.current?.state.currentShopIndex).toBe(1);
    expect(sessionRef.current?.state.shopPlayers[1]?.isHuman).toBe(false);

    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.shopPlayers).toEqual([]);

    // Check uiPlayers at COMBAT phase
    const uiPlayers = sessionRef.current?.state.uiPlayers;
    expect(uiPlayers).toBeDefined();
    expect(uiPlayers?.[0].money).toBe(1000);
    expect(uiPlayers?.[1].money).toBe(40);
    expect(uiPlayers?.[1].inventory).toEqual({
      NUKE: 1,
      GRENADE: 6,
      DRILLER: 1,
    });

    // Verify TankManager.setPlayers was called during AI shopping with the updated AI player
    const lastSetPlayersCall = setPlayersSpy.mock.calls.at(-1)?.[0];
    expect(lastSetPlayersCall).toBeDefined();
    expect(lastSetPlayersCall?.[1].money).toBe(uiPlayers?.[1].money);
    expect(lastSetPlayersCall?.[1].inventory).toEqual(uiPlayers?.[1].inventory);
  });

  it("cancels pending AI purchases when unmounted during the shop", () => {
    const autoBuySpy = vi.spyOn(aiShopHelper, "autoBuyForAI");
    const setPlayersSpy = vi.spyOn(TankManager.prototype, "setPlayers");
    const players: Player[] = [
      makePlayer({ id: "human", isHuman: true }),
      makePlayer({
        id: "ai",
        isHuman: false,
        aiProfile: "v4-smart",
        money: 1000,
        inventory: {},
      }),
    ];
    const sessionRef: { current: SessionApi | null } = { current: null };
    const { unmount } = render(
      <ShopHarness players={players} sessionRef={sessionRef} />,
    );

    act(() => {
      sessionRef.current?.handleNextRound();
    });
    act(() => {
      sessionRef.current?.handleShopReady();
    });

    expect(sessionRef.current?.state.gamePhase).toBe("SHOP");
    expect(sessionRef.current?.state.currentShopIndex).toBe(1);
    expect(autoBuySpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const setPlayersCallCount = setPlayersSpy.mock.calls.length;

    unmount();

    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(autoBuySpy).not.toHaveBeenCalled();
    expect(setPlayersSpy).toHaveBeenCalledTimes(setPlayersCallCount);
  });

  it("stops a deferred AI turn when unmounted after the shop", async () => {
    let resolveDecision:
      | ((decision: { angle: number; power: number; weaponId: "MISSILE" }) => void)
      | undefined;
    const executeTurnSpy = vi
      .spyOn(AIByProfileStrategy.prototype, "executeTurn")
      .mockReturnValue(new Promise((resolve) => {
        resolveDecision = resolve;
      }));
    const fireProjectileSpy = vi.spyOn(GameEngine.prototype, "fireProjectile");
    const stopSpy = vi.spyOn(GameEngine.prototype, "stop");
    const aiPlayers = Array.from({ length: 2 }, (_, index) => makePlayer({
      id: `ai-${index + 1}`,
      name: `CPU-${index + 1}`,
      isHuman: false,
      aiProfile: "v1-random",
      tank: makeTank(`tank-ai-${index + 1}`, 160 + index * 420, 300),
    }));
    const sessionRef: { current: SessionApi | null } = { current: null };
    const { unmount } = render(
      <ShopHarness players={aiPlayers} sessionRef={sessionRef} />,
    );

    act(() => {
      sessionRef.current?.handleNextRound();
      vi.advanceTimersByTime(400);
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(executeTurnSpy).toHaveBeenCalledOnce();

    unmount();
    expect(stopSpy).toHaveBeenCalledOnce();
    const stoppedEngine = stopSpy.mock.instances.at(-1) as GameEngine | undefined;
    expect(stoppedEngine?.getTurnManager().getCurrentPlayer()?.id).toBe("ai-1");
    resolveDecision?.({ angle: 45, power: 60, weaponId: "MISSILE" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fireProjectileSpy).not.toHaveBeenCalled();
    expect(stoppedEngine?.getTurnManager().getCurrentPlayer()?.id).toBe("ai-1");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains purchases for all AI players in a pure 4-AI match across round transition", () => {
    const setPlayersSpy = vi.spyOn(TankManager.prototype, "setPlayers");
    const aiPlayers = [
      makePlayer({
        id: "ai-1",
        name: "CPU-1",
        isHuman: false,
        aiProfile: "v4-smart",
        money: 1000,
        inventory: {},
        tank: makeTank("tank-ai-1", 100, 300),
      }),
      makePlayer({
        id: "ai-2",
        name: "CPU-2",
        isHuman: false,
        aiProfile: "v3-sniper",
        money: 1000,
        inventory: {},
        tank: makeTank("tank-ai-2", 260, 300),
      }),
      makePlayer({
        id: "ai-3",
        name: "CPU-3",
        isHuman: false,
        aiProfile: "v2-heuristic",
        money: 1000,
        inventory: {},
        tank: makeTank("tank-ai-3", 420, 300),
      }),
      makePlayer({
        id: "ai-4",
        name: "CPU-4",
        isHuman: false,
        aiProfile: "v1-random",
        money: 1000,
        inventory: {},
        tank: makeTank("tank-ai-4", 580, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<ShopHarness players={aiPlayers} sessionRef={sessionRef} />);

    act(() => {
      sessionRef.current?.handleNextRound();
      // Advance timers across all AI shopping steps (50ms + 80ms * 3 + 80ms)
      vi.advanceTimersByTime(600);
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.shopPlayers).toEqual([]);

    const uiPlayers = sessionRef.current?.state.uiPlayers;
    expect(uiPlayers).toBeDefined();
    expect(uiPlayers?.length).toBe(4);

    for (let i = 0; i < 4; i++) {
      const p = uiPlayers?.[i];
      expect(p?.money).toBeLessThan(1000);
      expect(Object.keys(p?.inventory ?? {}).length).toBeGreaterThan(0);
    }

    const lastSetPlayersCall = setPlayersSpy.mock.calls.at(-1)?.[0];
    expect(lastSetPlayersCall).toBeDefined();
    for (let i = 0; i < 4; i++) {
      expect(lastSetPlayersCall?.[i].money).toBe(uiPlayers?.[i].money);
      expect(lastSetPlayersCall?.[i].inventory).toEqual(uiPlayers?.[i].inventory);
    }
  });

  it("retains AI purchases even if React re-renders during the shop phase", () => {
    const players: Player[] = [
      makePlayer({
        id: "player-1",
        name: "Joueur-1",
        isHuman: true,
        money: 1000,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "player-2",
        name: "CPU-1",
        isHuman: false,
        aiProfile: "v4-smart",
        money: 1000,
        inventory: {},
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    const { rerender } = render(<ShopHarness players={players} sessionRef={sessionRef} />);

    act(() => {
      sessionRef.current?.handleNextRound();
    });

    act(() => {
      sessionRef.current?.handleShopReady();
    });

    // Advance enough for AI to auto-buy, but before finishShopPhase completes
    act(() => {
      vi.advanceTimersByTime(80);
    });

    // Trigger an extra React re-render
    rerender(<ShopHarness players={players} sessionRef={sessionRef} />);

    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    const uiPlayers = sessionRef.current?.state.uiPlayers;
    expect(uiPlayers?.[1].money).toBe(40);
    expect(uiPlayers?.[1].inventory).toEqual({
      NUKE: 1,
      GRENADE: 6,
      DRILLER: 1,
    });
  });

  it("safely handles AI player inventories containing forbidden prototype keys", () => {
    const maliciousInventory = Object.create(null) as Record<string, unknown>;
    maliciousInventory["__proto__"] = { hacked: true };
    maliciousInventory["prototype"] = { hacked: true };
    maliciousInventory["constructor"] = { hacked: true };

    const players: Player[] = [
      makePlayer({
        id: "player-1",
        name: "Joueur-1",
        isHuman: true,
        money: 1000,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "player-2",
        name: "CPU-1",
        isHuman: false,
        aiProfile: "v4-smart",
        money: 1000,
        inventory: maliciousInventory as unknown as Player["inventory"],
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<ShopHarness players={players} sessionRef={sessionRef} />);

    act(() => {
      sessionRef.current?.handleNextRound();
    });

    act(() => {
      sessionRef.current?.handleShopReady();
      vi.advanceTimersByTime(200);
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    const uiPlayers = sessionRef.current?.state.uiPlayers;
    expect(uiPlayers?.[1].money).toBeLessThan(1000);
    expect((Object.prototype as unknown as Record<string, unknown>).hacked).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(uiPlayers?.[1].inventory ?? {}, "__proto__")).toBe(false);
  });

  it("does not invalidate the first AI turn when a four-AI second round starts", () => {
    const aiPlayers = Array.from({ length: 4 }, (_, index) => makePlayer({
      id: `ai-${index + 1}`,
      name: `CPU-${index + 1}`,
      isHuman: false,
      aiProfile: "v1-random",
      tank: makeTank(`tank-ai-${index + 1}`, 120 + index * 160, 300),
    }));
    const syncTurn = vi.spyOn(TurnManager.prototype, "syncTurn");
    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<ShopHarness players={aiPlayers} sessionRef={sessionRef} />);

    act(() => {
      sessionRef.current?.handleNextRound();
      vi.advanceTimersByTime(400);
    });

    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.shopPlayers).toEqual([]);
    expect(syncTurn).not.toHaveBeenCalled();
  });

  it("uses 2-player shop targets after handleNewGame from a 4-player match", () => {
    const autoBuySpy = vi.spyOn(aiShopHelper, "autoBuyForAI");
    const players = Array.from({ length: 4 }, (_, index) =>
      makePlayer({
        id: `ai-${index + 1}`,
        name: `CPU-${index + 1}`,
        isHuman: false,
        aiProfile: "v4-smart",
        money: 1000,
        inventory: {},
        tank: makeTank(`tank-ai-${index + 1}`, 100 + index * 160, 300),
      }),
    );

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<ShopHarness players={players} sessionRef={sessionRef} />);

    act(() => {
      sessionRef.current?.handleNextRound();
      vi.advanceTimersByTime(600);
    });

    expect(autoBuySpy.mock.calls.map(([, playerCount]) => playerCount)).toEqual([
      4, 4, 4, 4,
    ]);

    act(() => {
      sessionRef.current?.handleNewGame();
    });
    autoBuySpy.mockClear();

    act(() => {
      sessionRef.current?.handleNextRound();
    });
    act(() => {
      sessionRef.current?.handleShopReady();
      vi.advanceTimersByTime(600);
    });

    expect(autoBuySpy.mock.calls.map(([, playerCount]) => playerCount)).toEqual([
      2,
    ]);
  });

  it.each(["v1-random", "v2-heuristic"] as const)(
    "evaluates occasional NUKE and THERMONUCLEAR once per shop visit with locked RNG for %s",
    (profile) => {
      const originalAutoBuy = aiShopHelper.autoBuyForAI;
      let inAutoBuy = false;
      const autoBuySpy = vi
        .spyOn(aiShopHelper, "autoBuyForAI")
        .mockImplementation((...args) => {
          inAutoBuy = true;
          try {
            return originalAutoBuy(...args);
          } finally {
            inAutoBuy = false;
          }
        });
      const setPlayersSpy = vi.spyOn(TankManager.prototype, "setPlayers");

      const runShopVisit = (rolls: readonly number[]) => {
        let index = 0;
        let drawCount = 0;
        setRNG({
          next() {
            if (!inAutoBuy) {
              return previousRng.next();
            }
            drawCount++;
            return rolls[index++] ?? 0.99;
          },
        });
        autoBuySpy.mockClear();

        const players: Player[] = [
          makePlayer({
            id: "human-1",
            name: "Joueur-1",
            isHuman: true,
            money: 1_000,
            inventory: {},
            tank: makeTank("tank-1", 120, 300),
          }),
          makePlayer({
            id: "cpu-1",
            name: "CPU-1",
            isHuman: false,
            aiProfile: profile,
            money: 5_000,
            inventory: {},
            tank: makeTank("tank-2", 620, 300, { maxShield: 40 }),
          }),
        ];

        const sessionRef: { current: SessionApi | null } = { current: null };
        const view = render(
          <ShopHarness players={players} sessionRef={sessionRef} />,
        );

        act(() => {
          sessionRef.current?.handleNextRound();
        });
        act(() => {
          sessionRef.current?.handleShopReady();
        });
        act(() => {
          vi.advanceTimersByTime(200);
        });

        const result = {
          phase: sessionRef.current?.state.gamePhase,
          aiPlayer: sessionRef.current?.state.uiPlayers[1],
          tankManagerAi: setPlayersSpy.mock.calls.at(-1)?.[0]?.[1],
          drawCount,
          autoBuyCalls: autoBuySpy.mock.calls.length,
        };
        view.unmount();
        return result;
      };

      const ordinaryExpected =
        profile === "v1-random"
          ? { GRENADE: 1, CLUSTER: 1 }
          : { GRENADE: 6, CLUSTER: 6, DRILLER: 2, BULLDOZER: 2 };
      const ordinaryCost =
        profile === "v1-random"
          ? 75 + 135
          : 6 * 75 + 6 * 135 + 2 * 90 + 2 * 150;

      const won = runShopVisit([0.09, 0.04]);
      expect(won.phase).toBe("COMBAT");
      expect(won.autoBuyCalls).toBe(1);
      expect(won.drawCount).toBe(2);
      expect(won.aiPlayer?.inventory).toEqual({
        ...ordinaryExpected,
        NUKE: 1,
        THERMONUCLEAR: 1,
      });
      expect(won.aiPlayer?.money).toBe(5_000 - ordinaryCost - 420 - 2_500 - (profile === "v1-random" ? 420 : 0));
      expect(won.aiPlayer?.tank.currentWeapon).toBe("MISSILE");
      expect(won.tankManagerAi?.inventory).toEqual(won.aiPlayer?.inventory);
      expect(won.tankManagerAi?.money).toBe(won.aiPlayer?.money);

      const lost = runShopVisit([0.1, 0.05]);
      expect(lost.phase).toBe("COMBAT");
      expect(lost.autoBuyCalls).toBe(1);
      expect(lost.drawCount).toBe(2);
      expect(lost.aiPlayer?.inventory).toEqual(ordinaryExpected);
      expect(lost.aiPlayer?.money).toBe(5_000 - ordinaryCost - 420);
      expect(lost.aiPlayer?.tank.currentWeapon).toBe("MISSILE");
    },
  );

  it("persists local advisor token buy and visit cancellation across TankManager, uiPlayers, and round combat", () => {
    const players: Player[] = [
      makePlayer({
        id: "human-1",
        name: "Joueur-1",
        isHuman: true,
        money: 200,
        inventory: {},
        tank: makeTank("tank-1", 120, 300),
      }),
      makePlayer({
        id: "cpu-1",
        name: "CPU-1",
        isHuman: false,
        aiProfile: "v1-random",
        money: 0,
        inventory: {},
        tank: makeTank("tank-2", 620, 300),
      }),
    ];

    const sessionRef: { current: SessionApi | null } = { current: null };
    render(<ShopHarness players={players} sessionRef={sessionRef} />);

    // Initial token endowment equals player count (2)
    expect(sessionRef.current?.state.uiPlayers[0].advisorTokens).toBe(2);
    expect(sessionRef.current?.state.uiPlayers[1].advisorTokens).toBe(2);

    act(() => {
      sessionRef.current?.handleNextRound();
    });
    expect(sessionRef.current?.state.gamePhase).toBe("SHOP");

    // Cannot cancel initial endowment tokens
    act(() => {
      sessionRef.current?.handleShopBuySell("ADVISOR_TOKEN", -1);
    });
    expect(sessionRef.current?.state.shopSession.denial).toBe("NO_STOCK");
    expect(sessionRef.current?.state.shopPlayers[0].advisorTokens).toBe(2);

    // Buy 2 tokens (-100$), then cancel 1 (+50$)
    act(() => {
      sessionRef.current?.handleShopBuySell("ADVISOR_TOKEN", 1);
      sessionRef.current?.handleShopBuySell("ADVISOR_TOKEN", 1);
      sessionRef.current?.handleShopBuySell("ADVISOR_TOKEN", -1);
    });
    expect(sessionRef.current?.state.shopPlayers[0]).toMatchObject({ money: 150, advisorTokens: 3 });
    expect(sessionRef.current?.state.shopSession.counters["human-1"]?.ADVISOR_TOKEN).toBe(1);

    act(() => {
      sessionRef.current?.handleShopReady();
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(sessionRef.current?.state.gamePhase).toBe("COMBAT");
    expect(sessionRef.current?.state.uiPlayers[0]).toMatchObject({ money: 150, advisorTokens: 3 });
    expect(sessionRef.current?.state.uiPlayers[1]).toMatchObject({ money: 0, advisorTokens: 2 });
  });
});
