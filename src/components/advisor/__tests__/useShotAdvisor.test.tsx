// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useShotAdvisor } from "../useShotAdvisor";
import type { AdvisorWorker } from "../AdvisorController";
import type { AdvisorResult } from "../../../game/entities/ai/advisorProtocol";
import { GameEngine } from "../../../game/engine/GameEngine";
import { makePlayer, makeTank } from "../../../game/__tests__/helpers";
import type { GamePhase } from "../../../types/game";

function fixture(gameMode: "local" | "online" = "local", phase: GamePhase = "COMBAT", freeAdvisor = false) {
  vi.useFakeTimers();
  const engine = new GameEngine(800, 480);
  engine.getTankManager().setPlayers([
    makePlayer({ id: "self", isHuman: true, advisorTokens: 2, tank: makeTank("self", 100, 336) }),
    makePlayer({ id: "other", isHuman: true, advisorTokens: 2, tank: makeTank("other", 400, 336) }),
  ]);
  const worker: AdvisorWorker = { onmessage: null, onerror: null, onmessageerror: null, postMessage: vi.fn(), terminate: vi.fn() };
  const create = vi.fn(function () { return worker; });
  vi.stubGlobal("Worker", create);
  const phaseRef = { current: phase };
  const engineRef = { current: engine };
  const countRef = { current: 4 };
  const hook = renderHook(() => useShotAdvisor(engineRef, phaseRef, gameMode, countRef, freeAdvisor));
  act(() => vi.advanceTimersByTime(100));
  return { engine, worker, create, phaseRef, ...hook };
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("advisor browser integration", () => {
  it("requests diagnostics with DEV false and captures request terrain separately from advisor detail", () => {
    vi.stubEnv("DEV", false);
    const f = fixture(); const observations: import("../../../game/diagnostics/types").DiagnosticInput[] = [];
    f.engine.diagnosticSink = input => observations.push(input);
    act(() => f.result.current.request());
    expect(f.worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ observe: true, requestId: 1 }));
    expect(observations[0]).toMatchObject({ kind: "current", requestId: 1, snapshot: { width: 800, height: 480 } });
    const request = observations.find(o => o.kind === "advisor");
    expect(request).toMatchObject({ kind: "advisor", requestId: 1, status: "calculating" });
    if (request?.kind === "advisor") expect(request.detail).not.toHaveProperty("snapshot");
  });

  it("posts an isolated snapshot with the initial match count and debits/applies automatically in TankManager", () => {
    const f = fixture();
    expect(f.result.current.view.playerId).toBe("self");
    expect(f.result.current.view.tokens).toBe(2);
    act(() => f.result.current.request());
    expect(f.engine.getTankManager().getAdvisorTokens("self")).toBe(1);
    expect(f.engine.getTankManager().getAdvisorTokens("other")).toBe(2);
    expect(f.create).toHaveBeenCalledWith(expect.any(URL), { type: "module" });
    expect(f.worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      objective: "OPTIMISER_PROFIT", snapshot: expect.objectContaining({ state: expect.objectContaining({
        localShotContext: { playerCountAtMatchStart: 4, isFirstShotOfRound: true },
      }) }),
    }));
    const advice: AdvisorResult = {
      objective: "OPTIMISER_PROFIT",
      command: { angle: 61, power: 72, weaponId: "MISSILE" },
      targetIds: ["other"],
      cost: 0,
      gain: 80,
      profit: 80,
      shooterDestroyed: false,
      consequences: [],
    };
    act(() => {
      f.worker.onmessage?.({ data: { advice } } as MessageEvent<unknown>);
    });
    expect(f.engine.getTurnManager().getCurrentPlayer()?.tank).toMatchObject({ angle: 61, power: 72, currentWeapon: "MISSILE" });
    expect(f.engine.getActiveProjectiles()).toHaveLength(0);
    expect(f.engine.getTankManager().getAdvisorTokens("self")).toBe(1);
    f.unmount(); expect(f.worker.terminate).toHaveBeenCalledOnce();
  });

  it("never debits in freeAdvisor mode", () => {
    const f = fixture("local", "COMBAT", true);
    expect(f.result.current.view.freeAdvisor).toBe(true);
    act(() => f.result.current.request());
    expect(f.engine.getTankManager().getAdvisorTokens("self")).toBe(2);
  });

  it("never starts a worker in online multiplayer", () => {
    const f = fixture("online"); act(() => f.result.current.request());
    expect(f.result.current.view.playerId).toBeUndefined(); expect(f.create).not.toHaveBeenCalled();
  });

  it.each(["MENU", "SHOP", "RESOLUTION", "SUMMARY", "CELEBRATION", "GAME_OVER"] as const)("is unavailable in %s", (phase) => {
    const f = fixture("local", phase); act(() => f.result.current.request());
    expect(f.result.current.view.playerId).toBeUndefined(); expect(f.create).not.toHaveBeenCalled();
  });

  it("manual aim during a pending worker keeps the result context, while phase exit cancels and refunds", () => {
    const f = fixture(); act(() => f.result.current.request());
    expect(f.engine.getTankManager().getAdvisorTokens("self")).toBe(1);
    const aimBefore = f.engine.getTurnManager().getCurrentPlayer()!.tank.angle;
    act(() => { f.engine.getTurnManager().adjustAngle(10); vi.advanceTimersByTime(100); });
    expect(f.engine.getTurnManager().getCurrentPlayer()!.tank.angle).toBe(aimBefore + 10);
    expect(f.result.current.view.status).toBe("calculating");
    expect(f.worker.terminate).not.toHaveBeenCalled();
    act(() => { f.phaseRef.current = "SHOP"; vi.advanceTimersByTime(100); });
    expect(f.worker.terminate).toHaveBeenCalledOnce(); expect(f.result.current.view.playerId).toBeUndefined();
    expect(f.engine.getTankManager().getAdvisorTokens("self")).toBe(2);
  });

  it("synchronizes view immediately via microtask when freeAdvisor changes and derives lockFor/isDepletedFor from React view", async () => {
    vi.useFakeTimers();
    const engine = new GameEngine(800, 480);
    engine.getTankManager().setPlayers([
      makePlayer({ id: "self", isHuman: true, advisorTokens: 0, tank: makeTank("self", 100, 336) }),
      makePlayer({ id: "other", isHuman: true, advisorTokens: 2, tank: makeTank("other", 400, 336) }),
    ]);
    const worker: AdvisorWorker = { onmessage: null, onerror: null, onmessageerror: null, postMessage: vi.fn(), terminate: vi.fn() };
    vi.stubGlobal("Worker", vi.fn(() => worker));
    const phaseRef = { current: "COMBAT" as GamePhase };
    const engineRef = { current: engine };
    const countRef = { current: 2 };

    const { result, rerender } = renderHook(
      ({ free }: { free: boolean }) => useShotAdvisor(engineRef, phaseRef, "local", countRef, free),
      { initialProps: { free: false } },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.view).toMatchObject({ playerId: "self", freeAdvisor: false, tokens: 0 });
    expect(result.current.isDepletedFor("self")).toBe(true);
    expect(result.current.isDepletedFor("other")).toBe(false);

    // Rerendering with freeAdvisor=true synchronizes on microtask without waiting 100 ms
    rerender({ free: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.view).toMatchObject({ playerId: "self", freeAdvisor: true });
    expect(result.current.view.tokens).toBeUndefined();
    expect(result.current.isDepletedFor("self")).toBe(false);

    act(() => result.current.toggleLock("other"));
    expect(result.current.lockFor("self")).toBe("other");
  });
});
