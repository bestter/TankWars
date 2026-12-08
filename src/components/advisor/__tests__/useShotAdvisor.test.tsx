// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useShotAdvisor } from "../useShotAdvisor";
import type { AdvisorWorker } from "../AdvisorController";
import type { AdvisorResult } from "../../../game/entities/ai/advisorProtocol";
import { GameEngine } from "../../../game/engine/GameEngine";
import { makePlayer, makeTank } from "../../../game/__tests__/helpers";
import type { GamePhase } from "../../../types/game";
import { OnlineAdvisorClient } from "../OnlineAdvisorClient";

function fixture(gameMode: "local" | "online" = "local", phase: GamePhase = "COMBAT", freeAdvisor = false, online?: OnlineAdvisorClient) {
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
  const hook = renderHook(() => useShotAdvisor(engineRef, phaseRef, gameMode, countRef, freeAdvisor, online));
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

  it("blocks online access without a synchronized connection", () => {
    const f = fixture("online"); act(() => f.result.current.request());
    expect(f.result.current.view.playerId).toBeUndefined(); expect(f.create).not.toHaveBeenCalled();
  });

  it("runs free advice privately on the active player's device and ignores a stale result after disconnect", () => {
    const online = new OnlineAdvisorClient("self", { roundNumber: 1, objective: "SURVIE", lockedTargetId: "other" });
    const send = vi.fn(() => true);
    let connected = true;
    online.bind({ available: () => connected, send });
    online.setFreeAdvisor(true);
    const f = fixture("online", "COMBAT", true, online);
    act(() => f.result.current.request());
    expect(f.worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ objective: "SURVIE", lockedTargetId: "other" }));
    expect(send).not.toHaveBeenCalled();
    connected = false;
    act(() => { online.disconnect(); f.result.current.refresh(); });
    expect(f.worker.terminate).toHaveBeenCalledOnce();
    expect(f.result.current.view.playerId).toBeUndefined();
    expect(f.engine.getActiveProjectiles()).toHaveLength(0);
  });

  it("does not offer another seat's active turn", () => {
    const online = new OnlineAdvisorClient("other");
    online.bind({ available: () => true, send: () => true });
    online.setFreeAdvisor(true);
    const f = fixture("online", "COMBAT", true, online);
    act(() => f.result.current.request());
    expect(f.result.current.view.playerId).toBeUndefined();
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each([true, false])("waits for settlement and wallet sync before a new consultation (applied: %s)", async applied => {
    const online = new OnlineAdvisorClient("self");
    const send = vi.fn(() => true);
    online.bind({ available: () => true, send });
    online.setFreeAdvisor(false);
    const epoch = { roundNumber: 1, turnId: 4 };
    const wallet = (tokens: number, nextRequestNumber: number) =>
      online.receive({ type: "ADVISOR_STATE", ...epoch, tokens, nextRequestNumber, purchasedThisVisit: 0 });
    wallet(2, 1);
    const f = fixture("online", "COMBAT", false, online);
    act(() => f.result.current.request());
    await act(async () => {
      online.receive({ type: "ADVISOR_RESULT", ...epoch, requestId: 1, status: "AUTHORIZED", tokens: 1 });
      wallet(1, 2);
    });
    const advice: AdvisorResult | null = applied ? { objective: "OPTIMISER_PROFIT", targetIds: ["other"], cost: 0,
      gain: 30, profit: 30, command: { angle: 73, power: 29, weaponId: "MISSILE" }, shooterDestroyed: false, consequences: [] } : null;
    act(() => f.worker.onmessage?.({ data: { advice } } as MessageEvent));
    const status = applied ? "result" : "empty";
    const balance = applied ? 1 : 2;
    const click = () => act(() => f.result.current.request());
    click();
    expect(f.result.current.view).toMatchObject({ playerId: "self", status, settling: true });
    act(() => online.receive({ type: "ADVISOR_RESULT", ...epoch, requestId: 1, status: applied ? "CONFIRMED" : "REFUNDED", tokens: balance }));
    click();
    expect(f.result.current.view).toMatchObject({ status, settling: true });
    expect(send).toHaveBeenCalledTimes(2);
    act(() => wallet(balance, 2));
    click();
    expect(send).toHaveBeenLastCalledWith({ type: "ADVISOR_REQUEST", ...epoch, requestId: 2 });
    expect(f.result.current.view.status).toBe("calculating");
  });

  it("blocks advice for the local Zeus and permits it while another seat holds the title", () => {
    const online = new OnlineAdvisorClient("self");
    online.bind({ available: () => true, send: vi.fn() });
    online.setFreeAdvisor(true);
    const f = fixture("online", "COMBAT", true, online);
    const zeus = vi.spyOn(f.engine, "getActiveZeusId").mockReturnValue("self");
    act(() => f.result.current.request());
    expect(f.result.current.view.playerId).toBeUndefined();
    expect(f.create).not.toHaveBeenCalled();
    zeus.mockReturnValue("other");
    act(() => f.result.current.request());
    expect(f.create).toHaveBeenCalledOnce();
  });

  it("waits for the private debit, cancels the last token, and applies a second request once without firing", async () => {
    const online = new OnlineAdvisorClient("self");
    const send = vi.fn(() => true);
    online.bind({ available: () => true, send });
    online.setFreeAdvisor(false);
    const epoch = { roundNumber: 1, turnId: 9 };
    const wallet = (tokens: number, nextRequestNumber: number) =>
      online.receive({ type: "ADVISOR_STATE", ...epoch, tokens, nextRequestNumber, purchasedThisVisit: 0 });
    wallet(1, 1);
    const f = fixture("online", "COMBAT", false, online);
    const request = () => act(() => { f.result.current.request(); f.result.current.request(); });
    const grant = (requestId: number) => act(async () => {
      online.receive({ type: "ADVISOR_RESULT", ...epoch, requestId, status: "AUTHORIZED", tokens: 0 });
      wallet(0, requestId + 1);
    });
    request();
    expect(f.create).not.toHaveBeenCalled();
    expect(send.mock.calls).toEqual([[{ type: "ADVISOR_REQUEST", ...epoch, requestId: 1 }]]);
    await grant(1);
    expect(f.create).toHaveBeenCalledOnce();
    act(() => f.result.current.toggleLock("other"));
    expect(send).toHaveBeenLastCalledWith({ type: "ADVISOR_SETTLE", ...epoch, requestId: 1, applied: false });
    expect(f.worker.terminate).toHaveBeenCalledOnce();
    expect(f.result.current.view).toMatchObject({ tokens: 0, settling: true, refunding: true });
    expect(f.result.current.isDepletedFor("self")).toBe(false);
    act(() => {
      f.result.current.toggleLock("other");
      f.result.current.setObjective("SURVIE");
      f.result.current.request();
    });
    expect(f.result.current.view.lockedTargetId).toBeUndefined();
    expect(f.result.current.view.objective).toBe("SURVIE");
    expect(send).toHaveBeenCalledTimes(2);
    act(() => {
      online.receive({ type: "ADVISOR_RESULT", ...epoch, requestId: 1, status: "REFUNDED", tokens: 1 });
      f.result.current.refresh();
    });
    expect(f.result.current.view).toMatchObject({ tokens: 0, settling: true, refunding: true });
    expect(f.result.current.isDepletedFor("self")).toBe(false);
    act(() => {
      wallet(1, 2);
      f.result.current.refresh();
    });
    expect(f.result.current.view).toMatchObject({ tokens: 1, settling: false, refunding: false });
    request();
    await grant(2);
    const advice: AdvisorResult = { objective: "SURVIE", targetIds: ["other"], cost: 0, gain: 30, profit: 30,
      command: { angle: 73, power: 29, weaponId: "MISSILE" }, shooterDestroyed: false, consequences: [] };
    act(() => {
      f.worker.onmessage?.({ data: { advice } } as MessageEvent);
      f.worker.onmessage?.({ data: { advice } } as MessageEvent);
    });
    expect(send.mock.calls).toEqual([
      [{ type: "ADVISOR_REQUEST", ...epoch, requestId: 1 }], [{ type: "ADVISOR_SETTLE", ...epoch, requestId: 1, applied: false }],
      [{ type: "ADVISOR_REQUEST", ...epoch, requestId: 2 }], [{ type: "ADVISOR_SETTLE", ...epoch, requestId: 2, applied: true }],
    ]);
    expect(f.engine.getTurnManager().getCurrentPlayer()?.tank).toMatchObject({ angle: 73, power: 29 });
    expect(f.engine.getActiveProjectiles()).toHaveLength(0);
    expect(f.result.current.isDepletedFor("self")).toBe(true);
    expect(f.result.current.view.tokensByPlayer).toEqual({ self: 0 });
    expect(f.engine.getTankManager().getAdvisorTokens("self")).toBe(2);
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
