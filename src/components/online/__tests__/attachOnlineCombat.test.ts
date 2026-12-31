import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameEngine, type ResolvedShotPreview } from "../../../game/engine/GameEngine";
import { makeGustV4Weather, makePlayer, makeRoundMap, makeOnlineTank, makeTank } from "../../../game/__tests__/helpers";
import { fragmentCombat, type CombatSnapshot } from "../../../game/online/combatCatchUp";
import { MAX_COMBAT_MESSAGE_BYTES, MAX_COMBAT_TEXT_MESSAGE_LENGTH, utf8Bytes } from "../../../game/online/combatTransport";
import { isStrictOnlineMessage, ONLINE_PROTOCOL_VERSION, type ShopFinishMessage, type ShotEarningsAppliedMessage, type ShotMessage } from "../../../game/online/protocol";
import { createEmptyShopSession, gameCanvasReducer, INITIAL_STATE, type GameCanvasAction } from "../../gameCanvasReducer";
import { getHudWaitCauseKey, getTerrainCursor } from "../../combatWaitStatus";
import { attachOnlineCombat, MAX_BUFFERED_COMBAT_MESSAGES, type AttachOnlineCombatOptions } from "../attachOnlineCombat";
import { OnlineAdvisorClient } from "../../advisor/OnlineAdvisorClient";
import { applyAuthoritativeShopFinish } from "../../shop/completeShopRound";
import { getRNG, setRNG } from "../../../utils/random";
import type { RoundResult } from "../../../types/game";

describe("online authoritative economy updates", () => {
  const cleanups: Array<() => void> = [];
  const openingWeather = { weather: makeGustV4Weather(), weatherCycle: 1 };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("WebSocket", { OPEN: 1, CONNECTING: 0 });
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setup(advisor?: OnlineAdvisorClient, freeWeapons = false, displayedRoundResult?: RoundResult, slot = 0) {
    const engine = new GameEngine(800, 480);
    const players = [
      makePlayer({ id: "a", name: "Player a", money: 1000, tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: "b", name: "Player b", money: 800, tank: makeOnlineTank(1, 620) }),
    ];
    if (slot === 2) players.push(makePlayer({ id: "c", name: "Player c", tank: makeOnlineTank(2, 360) }));
    engine.getTankManager().setPlayers(players);
    engine.setLocalMatch(false);
    if (freeWeapons) {
      const previousRNG = getRNG();
      cleanups.push(() => setRNG(previousRNG));
      engine.reconstructCombat(makeRoundMap(), players);
    }
    const ws = {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      onmessage: null,
    } as unknown as WebSocket;
    const dispatch = vi.fn<(action: GameCanvasAction) => void>();
    const opts: AttachOnlineCombatOptions = {
      engine, dispatch, advisor, roomId: "room", slot, token: "token", incomingWs: ws,
      freeWeapons,
      gameWsRef: { current: null },
      protocolMismatchRef: { current: false },
      authoritySlotRef: { current: 0 },
      authorityEpochRef: { current: 1 },
      lastAppliedShotIdRef: { current: 0 },
      lastSeenShotIdRef: { current: 0 },
      lastAppliedShopEpochRef: { current: 0 },
      lastCompletedRoundNumberRef: { current: 0 },
      currentMancheRef: { current: 1 },
      gamePhaseRef: { current: "COMBAT" },
      shopSessionRef: { current: createEmptyShopSession() },
      shopPlayersRef: { current: [] },
      localShopDoneRef: { current: false },
      pendingFireRef: { current: null },
      fireRejectionTimerRef: { current: null },
      pendingShotPreviewsRef: { current: new Map() },
      submitShotEarningsRef: { current: vi.fn() },
      roundEndFromNetworkRef: { current: false },
      getDisplayedRoundResult: () => displayedRoundResult ?? null,
      applyShopFinish: vi.fn(), clearCelebrationTimer: vi.fn(), setLocalShopDone: vi.fn(),
      buildOverlayAwards: () => [],
    };
    const handle = attachOnlineCombat(opts);
    cleanups.push(() => {
      handle.detach();
      engine.getTurnManager().removeInputListeners();
    });

    const deliverRaw = (data: unknown): void => {
      const activeWs = opts.gameWsRef.current;
      activeWs?.onmessage?.call(activeWs, { data } as MessageEvent<unknown>);
    };
    const deliver = (message: object): void => {
      expect(isStrictOnlineMessage(message)).toBe(true);
      deliverRaw(JSON.stringify(message));
    };
    const receive = (message: object): void => {
      deliver(message);
      expect(dispatch).not.toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    };
    receive({ type: "STATE_UPDATE", ...openingWeather, currentPlayerIndex: 0, roundEnded: false, players });
    dispatch.mockClear();

    // Submission reapplies the private authoritative economy before reading live players.
    const reapplyEconomy = (): void => {
      vi.spyOn(engine.getTurnManager(), "executeRemoteFire").mockImplementation(() => {});
      receive(shot(2, 1, 1));
      opts.submitShotEarningsRef.current(preview(2));
    };
    return { engine, players, dispatch, receive, deliver, deliverRaw, reapplyEconomy, opts, send: vi.mocked(ws.send), handle };
  }

  function shot(shotId: number, roundNumber = 1, eventSequence = shotId): ShotMessage {
    return {
      type: "SHOT", shotId, roundNumber, shotNumberInRound: eventSequence, eventSequence, physicsSeed: shotId,
      isFirstShotOfRound: eventSequence === 1, ownerId: "a", slot: 0, actionId: `shot-${shotId}`,
      command: { angle: 45, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    };
  }

  function shopFinish(players: ShopFinishMessage["players"], epoch = 1, nextRound = epoch + 1): ShopFinishMessage {
    return { type: "SHOP_FINISH", shopEpoch: epoch, completedRoundNumber: nextRound - 1, nextRoundNumber: nextRound, players, map: makeRoundMap(nextRound) };
  }

  function mockAppliedShopFinish(engine: GameEngine, opts: AttachOnlineCombatOptions) {
    return vi.mocked(opts.applyShopFinish).mockImplementation((players, epoch, nextRound, map) => {
      expect(engine.startNextRound(map, players, nextRound)).toBe(true);
      opts.lastAppliedShopEpochRef.current = epoch;
      opts.currentMancheRef.current = nextRound;
      opts.gamePhaseRef.current = "COMBAT";
      engine.getTurnManager().resumeForCombat();
    });
  }

  function relaySnapshot(players: CombatSnapshot["players"], events: ShotMessage[]): CombatSnapshot {
    const active = events.at(-1)!;
    return {
      freeAdvisor: true, freeWeapons: false, roundNumber: 1, map: makeRoundMap(),
      weather: makeGustV4Weather(), weatherCycle: 1,
      initialPlayers: structuredClone(players), players,
      currentPlayerIndex: 0, economicRevision: 1, roundEarningsByPlayer: { a: 0, b: 0 },
      authoritySlot: 0, authorityEpoch: 2, activeShotId: active.shotId, events,
      activeShot: { ...active, shooterSettled: false, earningsApplied: false, releaseAt: null, zeusEvaluated: false, appointment: null },
      zeus: { type: "ZEUS_STATE", activeZeusId: null, currentPlayerIndex: 0, rotationSlots: [], deadSlots: [false, false], activeStrike: null, lastAppliedStrikeId: 0 },
    };
  }

  it.each([0, 1])("checks the original catch-up text at 64 KiB + %i bytes", extraBytes => {
    const { players, dispatch, deliverRaw, handle } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const [begin] = fragmentCombat(relaySnapshot(players, [shot(1)]), "utf8-🚀");
    const json = JSON.stringify(begin);
    const raw = json + " ".repeat(MAX_COMBAT_MESSAGE_BYTES - utf8Bytes(json) + extraBytes);
    expect(utf8Bytes(raw)).toBe(MAX_COMBAT_MESSAGE_BYTES + extraBytes);
    expect(isStrictOnlineMessage(JSON.parse(raw))).toBe(true);

    deliverRaw(raw);

    const invalid = { type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" };
    if (extraBytes === 0) {
      expect(handle.isReceivingCatchUp()).toBe(true);
      expect(dispatch).not.toHaveBeenCalledWith(invalid);
    } else {
      expect(handle.isReceivingCatchUp()).toBe(false);
      expect(dispatch).toHaveBeenCalledWith(invalid);
    }
  });

  it("rejects binary WebSocket messages without coercing them into text", () => {
    const { dispatch, deliverRaw, handle } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const coerce = vi.fn(() => "[object ArrayBuffer]");
    const binary = Object.assign(new ArrayBuffer(8), { toString: coerce });
    deliverRaw(binary);
    expect(coerce).not.toHaveBeenCalled();
    expect(handle.isReceivingCatchUp()).toBe(false);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
  });

  it.each([0, 1])("bounds WebSocket text before parsing at the limit + %i UTF-16 units", (extraUnits) => {
    const { players, dispatch, deliverRaw } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const json = JSON.stringify({ type: "STATE_UPDATE", ...openingWeather, currentPlayerIndex: 0, roundEnded: false, players });
    const raw = json.padEnd(MAX_COMBAT_TEXT_MESSAGE_LENGTH + extraUnits);
    const parse = vi.spyOn(JSON, "parse");

    deliverRaw(raw);

    const invalid = { type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" };
    if (extraUnits === 0) {
      expect(parse).toHaveBeenCalledWith(raw);
      expect(dispatch).not.toHaveBeenCalledWith(invalid);
    } else {
      expect(parse).not.toHaveBeenCalledWith(raw);
      expect(dispatch).toHaveBeenCalledWith(invalid);
    }
  });

  it.each([false, true])("holds the first shot of a paid round until the shop transition succeeds (retry=%s)", retry => {
    const { engine, players, receive, opts } = setup();
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const apply = mockAppliedShopFinish(engine, opts);
    if (retry) apply.mockImplementationOnce(() => {});

    receive(shot(1));
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
    const finish = shopFinish(players);
    receive(finish);
    receive(shot(2, 2, 1));
    expect(opts.applyShopFinish).not.toHaveBeenCalled();
    expect(fire).toHaveBeenCalledTimes(1);

    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");

    if (retry) {
      expect(fire).toHaveBeenCalledTimes(1);
      receive(finish);
    }
    expect(opts.applyShopFinish).toHaveBeenCalledTimes(retry ? 2 : 1);
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(fire).toHaveBeenCalledTimes(2);
    expect(fire).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      identity: expect.objectContaining({ shotId: 2 }),
    }));
    receive(shot(2, 2, 1));
    expect(fire).toHaveBeenCalledTimes(2);
  });

  it.each(["contradiction", "gap", "contradiction on retry"] as const)("keeps the engine running through a deferred journal %s and a full recovery", fault => {
    const { engine, players, opts, receive, deliver, dispatch } = setup(undefined, false, undefined, 1);
    const tm = engine.getTurnManager();
    engine.setLocalMatch(false);
    engine.reconstructCombat(makeRoundMap(), players);
    tm.setLocalPlayerId("b");
    tm.unlockAfterCatchUp();
    const apply = mockAppliedShopFinish(engine, opts);
    if (fault === "contradiction on retry") apply.mockImplementationOnce(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const frame = vi.fn((callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal("requestAnimationFrame", frame);
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    cleanups.push(() => engine.stop());
    engine.start();

    receive(shot(1));
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
    receive(shopFinish(players));
    const next = shot(2, 2, 1);
    if (fault !== "gap") {
      receive(next);
      receive({ ...next, physicsSeed: 3 });
    } else receive(shot(2, 2, 2));
    expect(opts.applyShopFinish).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    if (fault === "contradiction on retry") {
      expect(opts.lastAppliedShopEpochRef.current).toBe(0);
      deliver(shopFinish(players));
      vi.advanceTimersByTime(5_000);
    }
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(error).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({
      message: fault === "gap" ? "Discontinuous combat journal" : "Contradictory combat event",
    }));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);

    dispatch.mockClear();
    const snapshot = { ...relaySnapshot(players, [next]), roundNumber: 2, map: makeRoundMap(2),
      activeShotId: null, activeShot: null, currentPlayerIndex: 1 };
    const parts = fragmentCombat(snapshot, "recover-round-2");
    for (const part of parts.slice(0, -1)) receive(part);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(dispatch).not.toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: null });
    receive(parts.at(-1)!);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: null });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    frame.mockClear();
    vi.advanceTimersByTime(5_000);
    expect(frame).toHaveBeenCalled();
    expect(opts.lastSeenShotIdRef.current).toBe(2);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it.each(["contradiction", "gap", "future result"] as const)("requires a fresh batch after a deferred Zeus %s", fault => {
    const { engine, players, opts, receive, deliver, dispatch, send } = setup(undefined, false, undefined, 2);
    const tm = engine.getTurnManager();
    engine.setLocalMatch(false);
    tm.setLocalPlayerId("c");
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockAppliedShopFinish(engine, opts);
    const appointed = { type: "ZEUS_APPOINTED" as const, roundNumber: 2, eventSequence: 1, afterShotId: 0,
      appointmentId: 1, zeusId: "a", zeusSlot: 0, rotationSlots: [0, 1, 2] };
    const strike = { roundNumber: 2, afterShotId: 0, strikeId: 1, zeusId: "a", targetId: "b" };
    const start = { type: "ZEUS_STRIKE" as const, ...strike, eventSequence: 2, resolveAt: Date.now() + 700 };
    const result = { type: "ZEUS_STRIKE_APPLIED", ...strike, eventSequence: 3, nextPlayerIndex: 2,
      economicRevision: 2, roundEarningsByPlayer: { a: 100, b: 0, c: 0 }, award: { playerId: "a", amount: 100 },
      balances: [{ playerId: "a", money: 1100 }], deadSlots: [false, true, false],
      roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      weather: makeGustV4Weather(), weatherCycle: 1 };

    receive(shot(1));
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
    receive(shopFinish(players));
    receive(appointed);
    if (fault === "contradiction") receive({ ...appointed, appointmentId: 2 });
    else {
      receive(start);
      receive(fault === "gap" ? { ...result, eventSequence: 4 } : { ...result, roundNumber: 3 });
    }
    expect(opts.applyShopFinish).not.toHaveBeenCalled();
    tm.onAuthoritativeShotSettled?.(1, "LIVE_REMOTE");
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);

    // Live events cannot repair the invalid prefix, even if the queue was idle.
    deliver(start);
    deliver(result);
    vi.advanceTimersByTime(150);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(tm.tryFire()).toBe(false);
    expect(send).not.toHaveBeenCalledWith(expect.stringContaining('"FIRE"'));
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
    expect(engine.getTankManager().getPlayers()[1].tank.isDead).toBe(false);

    dispatch.mockClear();
    const snapshot: CombatSnapshot = {
      freeAdvisor: true, freeWeapons: false, roundNumber: 2, map: makeRoundMap(2),
      weather: makeGustV4Weather(), weatherCycle: 1,
      players, initialPlayers: players,
      authoritySlot: 0, authorityEpoch: 2, economicRevision: 1, roundEarningsByPlayer: { a: 0, b: 0, c: 0 },
      currentPlayerIndex: 0, activeShotId: null, activeShot: null, events: [appointed, start],
      zeus: { type: "ZEUS_STATE", activeZeusId: "a", currentPlayerIndex: 0, rotationSlots: [0, 1, 2],
        deadSlots: [false, false, false], activeStrike: start, lastAppliedStrikeId: 0 },
    };
    const apply = vi.spyOn(engine, "applyRemoteZeusStrikeResult");
    const parts = fragmentCombat(snapshot, "repair-zeus");
    for (const part of parts.slice(0, -1)) receive(part);
    // A live result received during the replacement batch follows its confirmed prefix exactly once.
    receive(result);
    receive(result);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
    receive(parts.at(-1)!);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    vi.advanceTimersByTime(150);
    expect(apply).toHaveBeenCalledExactlyOnceWith(result);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1100);
    expect(engine.getTankManager().getPlayers()[1].tank.isDead).toBe(true);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    expect(tm.tryFire()).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.stringContaining('"FIRE"'));
  });

  it("keeps the deferred Zeus result when an unrelated future strike arrives first", () => {
    const { engine, players, opts, receive } = setup();
    const tm = engine.getTurnManager();
    mockAppliedShopFinish(engine, opts);
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const apply = vi.spyOn(engine, "applyRemoteZeusStrikeResult");
    const strike = { roundNumber: 2, afterShotId: 0, strikeId: 1, zeusId: "a", targetId: "b" };
    const payment = { type: "ZEUS_STRIKE_APPLIED", ...strike, eventSequence: 3, nextPlayerIndex: null,
      economicRevision: 1, roundEarningsByPlayer: { a: 100, b: 0 }, award: { playerId: "a", amount: 100 },
      balances: [{ playerId: "a", money: 1100 }], deadSlots: [false, true],
      roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "a" },
      weather: makeGustV4Weather(), weatherCycle: 1 };
    receive(shot(1));
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
    receive(shopFinish(players));
    receive({ type: "ZEUS_APPOINTED", roundNumber: 2, afterShotId: 0, eventSequence: 1,
      appointmentId: 1, zeusId: "a", zeusSlot: 0, rotationSlots: [0, 1] });
    receive({ type: "ZEUS_STRIKE", ...strike, eventSequence: 2, resolveAt: Date.now() + 700 });
    receive({ ...payment, roundNumber: 3, strikeId: 2 });
    receive(payment);
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    receive({ type: "ROUND_END", players, roundNumber: 2, roundWinnerId: "a", isDraw: false });
    vi.advanceTimersByTime(150);
    expect(apply).toHaveBeenCalledExactlyOnceWith(payment);
    expect(opts.lastCompletedRoundNumberRef.current).toBe(2);
  });

  it.each(["gap", "late gap", "wrong target", "future result", "initial batch"] as const)(
    "rejects concurrent earnings before a broken live suffix can change the balance (%s)", fault => {
      const { engine, players, opts, deliver, receive, dispatch } = setup();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
      const fire = vi.spyOn(engine.getTurnManager(), "executeRemoteFire").mockImplementation(() => {});
      const snapshot = relaySnapshot(structuredClone(players), [shot(1)]);
      snapshot.events = [];
      snapshot.activeShot = null;
      snapshot.activeShotId = null;
      snapshot.economicRevision = 0;
      if (fault !== "initial batch") {
        deliver(shot(1, 1, 2));
        expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
        dispatch.mockClear();
      }
      const parts = fragmentCombat(snapshot, "broken-suffix");
      for (const part of parts.slice(0, -1)) receive(part);
      receive(shot(1, 1, fault === "gap" || fault === "initial batch" ? 2 : 1));
      receive(result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]));
      if (fault === "late gap") receive(shot(2, 1, 3));
      if (fault === "future result" || fault === "wrong target") {
        const strike = { roundNumber: 1, afterShotId: 1, strikeId: 1, zeusId: "a", targetId: "b" };
        receive({ type: "ZEUS_STRIKE", ...strike, eventSequence: 2, resolveAt: Date.now() + 700 });
        receive({ type: "ZEUS_STRIKE_APPLIED", ...strike, eventSequence: 3, nextPlayerIndex: null,
          ...(fault === "future result" ? { roundNumber: 2 } : { targetId: "c" }),
          economicRevision: 2, roundEarningsByPlayer: { a: 300, b: 0 }, award: { playerId: "a", amount: 100 },
          balances: [{ playerId: "a", money: 1300 }], deadSlots: [false, true],
          roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "a" },
          weather: makeGustV4Weather(), weatherCycle: 1 });
      }
      expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
      deliver(parts.at(-1)!);
      expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
      expect(fire).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(opts.lastAppliedShotIdRef.current).toBe(0);
      expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
      dispatch.mockClear();
      for (const part of fragmentCombat(snapshot, "clean-retry")) receive(part);
      expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
      expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 0, b: 0 });
      receive(shot(1));
      receive({ ...result([{ playerId: "a", money: 1100 }, { playerId: "b", money: 800 }]),
        roundEarningsByPlayer: { a: 100, b: 0 } });
      expect(engine.getTankManager().getPlayers()[0].money).toBe(1100);
    },
  );

  it.each(["gap", "future result"] as const)(
    "leaves local state untouched when a replacement batch has a broken live suffix (%s)", fault => {
      const advisor = new OnlineAdvisorClient("a");
      const { engine, players, opts, deliver, receive, dispatch } = setup(advisor);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(engine.getTurnManager(), "executeRemoteFire").mockImplementation(() => {});
      const reconstruct = vi.spyOn(engine, "reconstructCombat");
      const reconcile = vi.spyOn(advisor, "reconcile");
      const setFreeAdvisor = vi.spyOn(advisor, "setFreeAdvisor");
      const snapshot: CombatSnapshot = {
        ...relaySnapshot(structuredClone(players), [shot(1, 2, 1)]),
        roundNumber: 2, map: makeRoundMap(2), authorityEpoch: 5, completedShop: shopFinish(structuredClone(players)),
      };
      snapshot.activeShot = { ...snapshot.activeShot!, earningsApplied: true, releaseAt: Date.now() };
      const parts = fragmentCombat(snapshot, "atomic-broken");
      for (const part of parts.slice(0, -1)) receive(part);
      if (fault === "gap") receive(shot(2, 2, 3));
      else {
        const strike = { roundNumber: 2, afterShotId: 1, strikeId: 1, zeusId: "a", targetId: "b" };
        receive({ type: "ZEUS_STRIKE", ...strike, eventSequence: 2, resolveAt: Date.now() + 700 });
        receive({ type: "ZEUS_STRIKE_APPLIED", ...strike, roundNumber: 3, eventSequence: 3, nextPlayerIndex: null,
          economicRevision: 2, roundEarningsByPlayer: { a: 300, b: 0 }, award: { playerId: "a", amount: 100 },
          balances: [{ playerId: "a", money: 1300 }], deadSlots: [false, true],
          roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "a" },
          weather: makeGustV4Weather(), weatherCycle: 1 });
      }
      deliver(parts.at(-1)!);
      expect(error).toHaveBeenCalledExactlyOnceWith("[Game] invalid WS message", expect.objectContaining({
        message: fault === "gap" ? "Discontinuous combat journal" : "Invalid Zeus result round",
      }));
      expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
      expect(dispatch).not.toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: null });
      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "RESET_COMBAT_PROGRESS" }));
      expect(reconstruct).not.toHaveBeenCalled();
      expect(opts.applyShopFinish).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
      expect(setFreeAdvisor).not.toHaveBeenCalled();
      expect(opts.currentMancheRef.current).toBe(1);
      expect(opts.authorityEpochRef.current).toBe(1);
      expect(opts.lastAppliedShotIdRef.current).toBe(0);
      expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);

      dispatch.mockClear();
      for (const part of fragmentCombat(snapshot, "atomic-clean")) receive(part);
      expect(reconstruct).toHaveBeenCalledOnce();
      expect(opts.applyShopFinish).toHaveBeenCalledOnce();
      expect(opts.currentMancheRef.current).toBe(2);
      expect(opts.authorityEpochRef.current).toBe(5);
      expect(opts.lastAppliedShotIdRef.current).toBe(1);
    },
  );

  it("validates the live suffix before restoring a completed free round", () => {
    const f = setup(undefined, true, {
      damageDealt: { a: 32 }, earningsByPlayer: { a: 250, b: 0 }, terrainDestroyed: 0, survivors: ["a"],
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    f.opts.lastCompletedRoundNumberRef.current = 1;
    f.opts.currentMancheRef.current = 2;
    f.opts.gamePhaseRef.current = "SUMMARY";
    const snapshot: CombatSnapshot = { ...endedFreeSnapshot(f.players, [0]), authorityEpoch: 4 };
    const parts = fragmentCombat(snapshot, "free-broken");
    for (const part of parts.slice(0, -1)) f.receive(part);
    f.receive(shot(2, 1, 2));
    f.deliver(parts.at(-1)!);
    expect(error).toHaveBeenCalledExactlyOnceWith("[Game] invalid WS message", expect.objectContaining({
      message: "Discontinuous combat journal",
    }));
    expect(f.dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "RESTORE_FREE_ROUND_SUMMARY" }));
    expect(f.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "SET_FREE_ROUND_READY" }));
    expect(f.opts.authorityEpochRef.current).toBe(1);

    f.dispatch.mockClear();
    for (const part of fragmentCombat(snapshot, "free-clean")) f.receive(part);
    expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "RESTORE_FREE_ROUND_SUMMARY" }));
    expect(f.opts.authorityEpochRef.current).toBe(4);
  });

  it("ignores a receipt already covered by a reconstructed snapshot", () => {
    const { engine, players, opts, receive } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const snapshot = relaySnapshot(structuredClone(players), [shot(1), shot(2)]);
    snapshot.activeShot = null;
    snapshot.activeShotId = null;
    snapshot.economicRevision = 3;
    for (const part of fragmentCombat(snapshot, "covered-receipts")) receive(part);
    tm.onAuthoritativeShotSettled?.(1, "CATCH_UP");
    tm.onAuthoritativeShotSettled?.(2, "CATCH_UP");
    const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
    // The Worker rebroadcasts a stored receipt when the shot's report is sent again.
    receive({ ...result([{ playerId: "a", money: 1200 }]), shotId: 1, economicRevision: 2 });
    expect(confirm).not.toHaveBeenCalled();
    expect(opts.lastAppliedShotIdRef.current).toBe(0);

    receive(shot(3));
    receive({ ...result([{ playerId: "a", money: 1300 }]), shotId: 3, economicRevision: 4 });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(3);
    expect(opts.lastAppliedShotIdRef.current).toBe(3);
  });

  it("drops a stale preparation failure for a round whose transition is already held", () => {
    const { engine, players, receive, dispatch, opts } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const apply = mockAppliedShopFinish(engine, opts);
    const pause = vi.spyOn(engine, "enterInterRoundPhase");
    const finish = shopFinish(players);
    receive(shot(1));
    receive(finish);
    receive({ type: "ROUND_PREPARATION_FAILED", roundNumber: 2, reason: "EXHAUSTED" });
    expect(pause).not.toHaveBeenCalled();
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    expect(apply).toHaveBeenCalledExactlyOnceWith(players, 1, 2, finish.map);
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(tm.isInterRoundPaused()).toBe(false);
    expect(pause).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "SET_ROUND_PREPARATION_ERROR" }));
  });

  it("still reports a preparation failure that precedes its round transition", () => {
    const { engine, players, receive, dispatch } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    receive(shot(1));
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
    receive({ type: "ROUND_PREPARATION_FAILED", roundNumber: 2, reason: "EXHAUSTED" });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_ROUND_PREPARATION_ERROR", reason: "EXHAUSTED" });
  });

  it("does not report earnings again for a concurrent suffix shot paid during the batch", () => {
    const { engine, players, receive, send, opts } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const snapshot = relaySnapshot(structuredClone(players), [shot(1)]);
    snapshot.activeShot = null;
    snapshot.activeShotId = null;
    const parts = fragmentCombat(snapshot, "paid-suffix");
    for (const part of parts.slice(0, -1)) receive(part);
    receive(shot(2));
    receive({ ...result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]), shotId: 2, economicRevision: 2 });
    receive(parts.at(-1)!);
    tm.onAuthoritativeShotSettled?.(1, "CATCH_UP");
    expect(opts.authoritySlotRef.current).toBe(0);
    send.mockClear();
    opts.pendingShotPreviewsRef.current.set(2, preview(2));
    opts.submitShotEarningsRef.current(preview(2));
    expect(send).not.toHaveBeenCalledWith(expect.stringContaining('"SHOT_EARNINGS"'));
    expect(opts.pendingShotPreviewsRef.current.has(2)).toBe(false);
  });

  it.each(["initial", "replacement"])("accepts one payment for a duplicated live shot during the %s batch", mode => {
    const { engine, players, receive, deliver, dispatch, opts } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const snapshot = relaySnapshot(structuredClone(players), [shot(1)]);
    snapshot.activeShot = null;
    snapshot.activeShotId = null;
    if (mode === "replacement") {
      deliver(shot(1, 1, 2));
      dispatch.mockClear();
    }
    const parts = fragmentCombat(snapshot, "valid-suffix");
    for (const part of parts.slice(0, -1)) receive(part);
    const sync = vi.spyOn(tm, "syncTurn");
    const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
    const payment = { ...result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]),
      shotId: 2, economicRevision: 2 };
    receive(shot(2));
    receive(payment);
    receive(shot(2));
    receive(payment);
    receive({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 1, eventSequence: 2, currentPlayerIndex: 1,
      roundEnded: false, economicRevision: 2 });
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
    receive(parts.at(-1)!);
    expect(sync).not.toHaveBeenCalledWith(1, { eventSequence: 2 });
    tm.onAuthoritativeShotSettled?.(1, "CATCH_UP");
    tm.onAuthoritativeShotSettled?.(2, "LIVE_REMOTE");
    expect(fire).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledWith(1, { eventSequence: 2 });
    expect(confirm.mock.calls.filter(([shotId]) => shotId === 2)).toHaveLength(1);
    expect(opts.lastAppliedShotIdRef.current).toBe(2);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
    expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 200, b: 0 });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it.each(["snapshot only", "before retry", "during retry"] as const)("recovers an active paid shot (%s) without a second receipt", timing => {
    const { engine, players, receive, deliver, dispatch, send, handle, opts } = setup(undefined, false, undefined, 1);
    const tm = engine.getTurnManager();
    engine.setLocalMatch(false);
    engine.reconstructCombat(makeRoundMap(), players);
    tm.setLocalPlayerId("b");
    tm.unlockAfterCatchUp();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const payment = result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]);
    const snapshot = relaySnapshot(structuredClone(players), [shot(1)]);
    snapshot.authoritySlot = 1;
    const advance = { type: "STATE_UPDATE", ...openingWeather, roundNumber: 1, eventSequence: 1, currentPlayerIndex: 1,
      roundEnded: false, economicRevision: 1 };
    if (timing !== "snapshot only") {
      receive(shot(1));
      deliver({ ...shot(1), physicsSeed: 2 });
      expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
      dispatch.mockClear();
    }
    if (timing === "before retry") receive(payment);
    if (timing === "during retry") {
      snapshot.economicRevision = 0;
    } else {
      snapshot.activeShot!.earningsApplied = true;
      snapshot.activeShot!.releaseAt = Date.now();
      snapshot.players[0].money = 1200;
      snapshot.roundEarningsByPlayer = payment.roundEarningsByPlayer;
    }
    const parts = fragmentCombat(snapshot, "recover-paid");
    for (const part of parts.slice(0, -1)) receive(part);
    if (timing === "during retry") {
      receive({ ...payment, shotId: 2, economicRevision: 2, balances: [{ playerId: "a", money: 1400 }] });
      receive(payment);
      receive(advance);
    }
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
    expect(tm.tryFire()).toBe(false);
    receive(parts.at(-1)!);
    if (timing !== "during retry") receive(advance);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(tm.tryFire()).toBe(false);
    expect(handle.activeServerShotId()).toBe(1);
    expect(opts.lastAppliedShotIdRef.current).toBe(1);
    opts.pendingShotPreviewsRef.current.set(1, preview(1));
    opts.submitShotEarningsRef.current(preview(1));
    expect(opts.pendingShotPreviewsRef.current.has(1)).toBe(false);
    expect(send).not.toHaveBeenCalledWith(expect.stringContaining('"SHOT_EARNINGS"'));

    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);
    expect(handle.activeServerShotId()).toBeNull();
    expect(tm.getCurrentTurnInfo()).toMatchObject({ playerId: "b", isCatchUp: false });
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
    expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 200, b: 0 });
    send.mockClear();
    expect(tm.tryFire()).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"FIRE"'));
    receive(payment);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
    expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 200, b: 0 });
  });

  it("replaces a retryable journal error with NEW_GAME_REQUIRED and ignores late fragments", () => {
    const { engine, players, deliver, dispatch } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(console, "error").mockImplementation(() => {});
    deliver(shot(1, 1, 2));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    const parts = fragmentCombat(relaySnapshot(players, [shot(1)]), "interrupted");
    deliver(parts[0]);
    deliver({ type: "ROUND_PREPARATION_FAILED", roundNumber: 1, reason: "NEW_GAME_REQUIRED" });
    for (const part of parts.slice(1)) deliver(part);
    deliver(shot(1));
    const state = dispatch.mock.calls.reduce((state, [action]) => gameCanvasReducer(state, action), INITIAL_STATE);
    expect(state.roundPreparationError).toBe("NEW_GAME_REQUIRED");
    expect(state.networkError).toBeNull();
    expect(tm.isInterRoundPaused()).toBe(true);
    expect(tm.tryFire()).toBe(false);
    expect(engine.getInitialRoundMap()).toBeNull();
  });

  it.each(["live", "queued", "recovery"] as const)("reports a future round on a %s Zeus result instead of hanging", mode => {
    const { engine, players, opts, deliver, receive, dispatch } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const apply = vi.spyOn(engine, "applyRemoteZeusStrikeResult");
    const pair = { strikeId: 1, afterShotId: mode === "queued" ? 1 : 0, zeusId: "a", targetId: "b" };
    const first = pair.afterShotId + 1;
    const appointment = { type: "ZEUS_APPOINTED" as const, roundNumber: 1, eventSequence: first, afterShotId: pair.afterShotId,
      appointmentId: 1, zeusId: "a", zeusSlot: 0, rotationSlots: [0, 1] };
    const strike = { type: "ZEUS_STRIKE" as const, ...pair, roundNumber: 1, eventSequence: first + 1, resolveAt: Date.now() + 700 };
    const result = { type: "ZEUS_STRIKE_APPLIED", ...pair, roundNumber: 2, eventSequence: first + 2, nextPlayerIndex: null,
      economicRevision: 2, roundEarningsByPlayer: { a: 100, b: 0 }, award: { playerId: "a", amount: 100 },
      balances: [{ playerId: "a", money: 1100 }], deadSlots: [false, true],
      roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "a" },
      weather: makeGustV4Weather(), weatherCycle: 1 };
    if (mode === "recovery") {
      const snapshot = relaySnapshot(players, [shot(1)]);
      snapshot.activeShot = null;
      snapshot.activeShotId = null;
      snapshot.events = [appointment, strike];
      snapshot.zeus = { ...snapshot.zeus, activeZeusId: "a", activeStrike: strike };
      const parts = fragmentCombat(snapshot, "pending-zeus");
      for (const part of parts.slice(0, -1)) receive(part);
      deliver(result);
      deliver(parts.at(-1)!);
    } else {
      if (mode === "queued") {
        vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
        receive(shot(1));
      }
      receive(appointment);
      receive(strike);
      deliver(result);
      if (mode === "queued") tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    }
    deliver({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: "a", isDraw: false });
    vi.advanceTimersByTime(800);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(opts.lastCompletedRoundNumberRef.current).toBe(0);
    expect(apply).not.toHaveBeenCalled();
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
  });

  it("handles a gap when the Zeus timer resumes the deferred journal", () => {
    const { engine, receive, players, opts, dispatch } = setup();
    mockAppliedShopFinish(engine, opts);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const strike = { roundNumber: 1, afterShotId: 0, strikeId: 1, zeusId: "a", targetId: "b" };
    receive({ type: "ZEUS_STRIKE", ...strike, eventSequence: 1, resolveAt: Date.now() + 700 });
    receive({ type: "ZEUS_STRIKE_APPLIED", ...strike, eventSequence: 2, nextPlayerIndex: null,
      economicRevision: 1, roundEarningsByPlayer: { a: 100, b: 0 }, award: { playerId: "a", amount: 100 },
      balances: [{ playerId: "a", money: 1100 }], deadSlots: [false, true],
      roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "a" },
      weather: makeGustV4Weather(), weatherCycle: 1 });
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: "a", isDraw: false });
    receive(shopFinish(players));
    receive(shot(2, 2, 2));
    expect(opts.applyShopFinish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(engine.getTurnManager().getCurrentTurnInfo()?.isCatchUp).toBe(true);
  });

  it.each([1, 2])("ignores a superseded round's late event at sequence %i during a paid transition", sequence => {
    const { engine, players, receive, opts } = setup();
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const apply = mockAppliedShopFinish(engine, opts);
    const older = shopFinish(players);
    const newer = shopFinish(players, 2);

    receive(shot(1));
    receive(older);
    receive(shot(2, 2, 1));
    receive({ type: "AUTHORITY_CHANGED", authoritySlot: 1, authorityEpoch: 2 });
    receive(newer);
    receive(older);
    receive(shot(2, 2, sequence));
    receive(shot(3, 3, 1));

    expect(apply).not.toHaveBeenCalled();
    expect(fire).toHaveBeenCalledTimes(1);
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");

    expect(apply).toHaveBeenCalledExactlyOnceWith(players, 2, 3, newer.map);
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(3);
    expect(opts.authorityEpochRef.current).toBe(2);
    expect(fire).toHaveBeenCalledTimes(2);
    expect(fire).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      identity: expect.objectContaining({ shotId: 3 }),
    }));
  });

  it.each(["previous", "superseded", "stale revision", "no opening update", "after activation"] as const)(
    "ignores a late payment while starting a paid round (%s)", fault => {
      const { engine, players, opts, receive } = setup();
      const tm = engine.getTurnManager();
      vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
      const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
      mockAppliedShopFinish(engine, opts);
      const roster = structuredClone(players);
      roster[0].money = 400;
      const round = fault === "superseded" ? 3 : 2;
      receive(shot(1));
      receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
      if (round === 3) {
        receive(shopFinish(players));
        receive(shot(2, 2, 1));
      }
      receive(shopFinish(roster, round - 1));
      if (fault === "after activation") tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
      if (fault !== "no opening update") receive({
        type: "STATE_UPDATE", ...openingWeather, roundNumber: round, eventSequence: 0, economicRevision: 4,
        currentPlayerIndex: 0, roundEnded: false, players: roster,
      });
      if (fault === "stale revision") receive(shot(3, round, 1));
      receive({ ...result([{ playerId: "a", money: 800 }]), economicRevision: 3,
        shotId: fault === "stale revision" ? 3 : round - 1 });
      if (fault !== "after activation") tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
      expect(engine.getInitialRoundMap()?.roundNumber).toBe(round);
      expect(engine.getTankManager().getPlayers()[0].money).toBe(400);
      expect(engine.getRoundEarningsByPlayer()).toEqual({});
      expect(opts.lastAppliedShotIdRef.current).toBe(0);
      expect(confirm).not.toHaveBeenCalled();

      if (fault !== "stale revision") receive(shot(3, round, 1));
      receive({ ...result([{ playerId: "a", money: 600 }]), shotId: 3, economicRevision: 5 });
      expect(engine.getTankManager().getPlayers()[0].money).toBe(600);
      expect(confirm).toHaveBeenCalledExactlyOnceWith(3);
    },
  );

  it.each(["deferred", "failed"])("keeps the first live shot during a new-round batch after a %s shop transition", mode => {
    const { engine, players, opts, receive } = setup(undefined, false, undefined, 1);
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
    const apply = mockAppliedShopFinish(engine, opts);
    if (mode === "failed") apply.mockImplementationOnce(() => {});
    const finish = shopFinish(players), next = shot(2, 2, 1);
    receive(shot(1));
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
    receive(finish);
    if (mode === "failed") tm.onAuthoritativeShotSettled?.(1, "LIVE_REMOTE");
    expect(opts.lastAppliedShopEpochRef.current).toBe(0);
    const snapshot = { ...relaySnapshot(structuredClone(players), [next]), roundNumber: 2, map: finish.map,
      completedShop: finish, events: [], activeShot: null, activeShotId: null, economicRevision: 4 };
    const parts = fragmentCombat(snapshot, "shop-recovery");
    for (const part of parts.slice(0, -1)) receive(part);
    receive(next);
    receive({ ...result([{ playerId: "a", money: 1200 }]), shotId: 2, economicRevision: 5 });
    receive({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 2, eventSequence: 1, economicRevision: 5,
      currentPlayerIndex: 1, roundEnded: false });
    expect(fire).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    const sync = vi.spyOn(tm, "syncTurn");
    receive(parts.at(-1)!);
    expect(fire).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(2);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
    expect(sync).not.toHaveBeenCalledWith(1, { eventSequence: 1 });
    tm.onAuthoritativeShotSettled?.(2, "LIVE_REMOTE");
    expect(sync).toHaveBeenCalledWith(1, { eventSequence: 1 });
    receive(shot(3, 2, 2));
    expect(fire.mock.calls.map(([, options]) => options?.identity?.shotId)).toEqual([1, 2, 3]);
  });

  it.each(["gap", "late gap", "reused shot id"])("rejects a deferred %s before confirming any payment", fault => {
    const { engine, players, opts, receive, dispatch } = setup();
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockAppliedShopFinish(engine, opts);
    const next = shot(2, 2, 1);
    receive(shot(1));
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
    receive(shopFinish(players));
    receive({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 2, eventSequence: 0, economicRevision: 4,
      currentPlayerIndex: 0, roundEnded: false, players });
    receive(next);
    if (fault === "gap") receive(shot(4, 2, 3));
    receive({ ...result([{ playerId: "a", money: 1200 }]), shotId: fault === "gap" ? 4 : 2, economicRevision: 5 });
    if (fault === "late gap") receive(shot(4, 2, 3));
    if (fault === "reused shot id") receive(shot(2, 2, 2));
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    expect(confirm).not.toHaveBeenCalled();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(opts.lastAppliedShotIdRef.current).toBe(0);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    dispatch.mockClear();
    const snapshot = { ...relaySnapshot(players, [next]), roundNumber: 2, map: makeRoundMap(2),
      events: [], activeShot: null, activeShotId: null, economicRevision: 4 };
    for (const part of fragmentCombat(snapshot, "clean-round")) receive(part);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    receive(next);
    receive({ ...result([{ playerId: "a", money: 1100 }]), shotId: 2, economicRevision: 5 });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(2);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1100);
  });

  it("keeps the new round's buffered payment exactly once when a shop transition is retried", () => {
    const { engine, players, opts, receive } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
    mockAppliedShopFinish(engine, opts).mockImplementationOnce(() => {});
    const finish = shopFinish(players);
    receive(finish);
    receive({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 2, eventSequence: 0, economicRevision: 4,
      currentPlayerIndex: 0, roundEnded: false, players });
    receive(shot(2, 2, 1));
    const payment = { ...result([{ playerId: "a", money: 1200 }]), shotId: 2, economicRevision: 5 };
    receive(payment);
    receive(payment);
    receive(shot(2, 2, 1));
    receive({ ...payment, economicRevision: 6, balances: [{ playerId: "a", money: 1400 }] });
    expect(confirm).not.toHaveBeenCalled();
    receive(finish);
    tm.onAuthoritativeShotSettled?.(2, "LIVE_LOCAL");
    expect(confirm).toHaveBeenCalledExactlyOnceWith(2);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
    expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 200, b: 0 });
  });

  it("stops retrying when the Worker requires a new game after a failed shop transition", () => {
    const { engine, players, opts, receive, dispatch, handle, send } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    opts.gamePhaseRef.current = "SHOP";
    opts.lastCompletedRoundNumberRef.current = 1;
    const start = vi.spyOn(engine, "startNextRound").mockImplementationOnce(() => { throw new Error("failed"); });
    vi.mocked(opts.applyShopFinish).mockImplementation((...args) => applyAuthoritativeShopFinish({
      ...opts, gameMode: "online", initialPlayerCount: 2, engineRef: { current: engine },
      shopFinishingRef: { current: false }, pendingShopFinishRef: { current: null },
      currentShopIndexRef: { current: 0 }, shopAiTimeoutRef: { current: null },
      clearShopAiTimeout: vi.fn(), sendCombatMessage: handle.send,
    }, ...args));
    const finish = shopFinish(players);
    receive(finish);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_ROUND_PREPARATION_ERROR", reason: "EXHAUSTED" });
    const retry = { type: "REQUEST_GAME_START", protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 2, lastSeenShotId: 0, lastAppliedShopEpoch: 0 };
    handle.send(retry);
    expect(send).toHaveBeenCalledWith(JSON.stringify(retry));
    receive({ type: "ROUND_PREPARATION_FAILED", roundNumber: 2, reason: "NEW_GAME_REQUIRED" });
    const state = dispatch.mock.calls.reduce((state, [action]) => gameCanvasReducer(state, action), INITIAL_STATE);
    expect(state.roundPreparationError).toBe("NEW_GAME_REQUIRED");
    expect(state.networkError).toBeNull();
    send.mockClear();
    handle.send(retry);
    receive(finish);
    expect(start).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    const ws = opts.gameWsRef.current!;
    ws.onclose?.call(ws, { code: 1006 } as CloseEvent);
    vi.advanceTimersByTime(2500);
    expect(opts.gameWsRef.current).toBeNull();
  });

  it("keeps the current journal after a direct shop transition fails", () => {
    const { engine, players, receive, opts } = setup();
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const apply = mockAppliedShopFinish(engine, opts).mockImplementationOnce(() => {});
    const finish = shopFinish(players);

    receive(shot(1));
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    receive(finish);
    expect(opts.lastAppliedShopEpochRef.current).toBe(0);

    receive(shot(2, 1, 2));
    receive(shot(3, 2, 1));
    expect(fire).toHaveBeenCalledTimes(2);
    tm.onAuthoritativeShotSettled?.(2, "LIVE_LOCAL");
    receive(finish);

    expect(apply).toHaveBeenCalledTimes(2);
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(fire).toHaveBeenCalledTimes(3);
    expect(fire).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      identity: expect.objectContaining({ shotId: 3 }),
    }));
  });

  it("clears the matching deferred buffer when the shop epoch was already applied", () => {
    const { engine, players, receive, opts } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const finish = shopFinish(players);

    receive(shot(1));
    receive(finish);
    opts.lastAppliedShopEpochRef.current = finish.shopEpoch;
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    receive({ type: "AUTHORITY_CHANGED", authoritySlot: 1, authorityEpoch: 2 });

    expect(opts.applyShopFinish).not.toHaveBeenCalled();
    expect(opts.authorityEpochRef.current).toBe(2);
  });

  it("clears an older obsolete shop buffer when a newer already-applied SHOP_FINISH arrives", () => {
    const { engine, players, receive, opts } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const older = shopFinish(players, 1, 2);
    const newer = shopFinish(players, 2, 3);

    receive(shot(1));
    receive(older);
    opts.lastAppliedShopEpochRef.current = newer.shopEpoch;
    receive(newer);
    receive({ type: "AUTHORITY_CHANGED", authoritySlot: 1, authorityEpoch: 2 });

    expect(opts.applyShopFinish).not.toHaveBeenCalled();
    expect(opts.authorityEpochRef.current).toBe(2);
  });

  it.each(["GAME_START", "STATE_UPDATE", "ROUND_END", "SHOP_STATE", "SHOP_FINISH", "FREE_ROUND_START", "CATCH_UP"])(
    "rejects swapped names before applying %s, even if the message is internally consistent", (type) => {
      const f = setup(undefined, type === "FREE_ROUND_START");
      const players = f.players.map((player, index) => ({ ...player, name: f.players[1 - index].name }));
      const transition = { type, players, completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2) };
      const reconstruct = vi.spyOn(f.engine, "reconstructCombat");
      const advance = vi.spyOn(f.engine, "startNextRound");
      vi.spyOn(console, "error").mockImplementation(() => {});
      switch (type) {
        case "CATCH_UP":
          for (const part of fragmentCombat(relaySnapshot(players, [shot(1)]), "swapped")) f.deliver(part);
          break;
        case "GAME_START":
          f.deliver({ type, players, map: makeRoundMap(), protocolVersion: ONLINE_PROTOCOL_VERSION,
            currentPlayerIndex: 0, freeAdvisor: true, freeWeapons: false });
          break;
        case "STATE_UPDATE":
          f.deliver({ type, ...openingWeather, players, currentPlayerIndex: 1, roundEnded: false });
          break;
        case "ROUND_END":
          f.deliver({ type, players, roundNumber: 1, roundWinnerId: "a", isDraw: false });
          break;
        case "SHOP_STATE":
          f.deliver({ type, players, shopEpoch: 1, roundNumber: 1, readySlots: [], purchasesByPlayerId: {}, aiShopApplied: true });
          break;
        case "SHOP_FINISH":
          f.deliver({ ...transition, shopEpoch: 1 });
          break;
        case "FREE_ROUND_START":
          f.opts.lastCompletedRoundNumberRef.current = 1;
          f.deliver(transition);
          break;
      }
      expect(f.dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
      expect(f.opts.applyShopFinish).not.toHaveBeenCalled();
      expect(reconstruct).not.toHaveBeenCalled();
      expect(advance).not.toHaveBeenCalled();
      expect(f.opts.gamePhaseRef.current).toBe("COMBAT");
      expect(f.engine.getTankManager().getPlayers().map(player => player.name)).toEqual(["Player a", "Player b"]);
    },
  );

  function readyState(readySlots: number[]) {
    return { type: "ROUND_READY_STATE" as const, roundNumber: 1, humanSlots: [0, 1], readySlots, preparationFailed: false };
  }

  function endedFreeSnapshot(players: CombatSnapshot["players"], readySlots: number[]): CombatSnapshot {
    const snapshot = relaySnapshot(players, [shot(1)]);
    return {
      ...snapshot,
      freeWeapons: true,
      players: players.map((player, index) => index === 0 ? { ...player, money: 1250 } : {
        ...player,
        tank: { ...player.tank, health: 0, shield: 0, isDead: true },
      }),
      roundEarningsByPlayer: { a: 250, b: 0 },
      freeRoundEnd: { roundWinnerId: "a", isDraw: false, ready: readyState(readySlots) },
      activeShotId: null, activeShot: null, events: [],
    };
  }

  it("recovers the completed free round and only advances from an authoritative start", () => {
    const f = setup(undefined, true);
    for (const part of fragmentCombat(endedFreeSnapshot(f.players, [1]), "free-ended")) f.receive(part);
    expect(f.opts.gamePhaseRef.current).toBe("SUMMARY");
    expect(f.opts.currentMancheRef.current).toBe(2);
    expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "RESTORE_FREE_ROUND_SUMMARY",
      roundNumber: 1,
      roundWinner: expect.objectContaining({ id: "a", money: 1250 }),
      roundResult: expect.objectContaining({ earningsByPlayer: { a: 250, b: 0 } }),
    }));
    f.handle.confirmFreeRound(1);
    f.handle.confirmFreeRound(1);
    f.handle.confirmFreeRound(2);
    expect(f.send.mock.calls.map(([data]) => JSON.parse(String(data))).filter(message => message.type === "ROUND_READY"))
      .toEqual([{ type: "ROUND_READY", roundNumber: 1 }]);
    expect(f.dispatch).toHaveBeenCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: 1, humanCount: 2, preparationFailed: false, status: "pending" },
    });
    f.receive({ ...readyState([0, 1]), preparationFailed: true });
    expect(f.opts.gamePhaseRef.current).toBe("SUMMARY");
    expect(f.dispatch).toHaveBeenLastCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: 2, humanCount: 2, preparationFailed: true, status: "confirmed" },
    });
    vi.spyOn(f.engine, "startNextRound");
    f.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players: f.players });
    expect(f.engine.startNextRound).toHaveBeenCalledWith(makeRoundMap(2), f.players, 2);
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(f.opts.gamePhaseRef.current).toBe("COMBAT");
    expect(f.opts.applyShopFinish).not.toHaveBeenCalled();
  });

  it.each(["CONFIRMATION", "TRANSITION"] as const)("releases a failed %s for a retry on the same connection", (writeFailure) => {
    const f = setup(undefined, true);
    for (const part of fragmentCombat(endedFreeSnapshot(f.players, []), "ended-with-retry")) f.receive(part);
    f.send.mockClear();
    f.handle.confirmFreeRound(1);

    const transition = writeFailure === "TRANSITION";
    const readySlots = transition ? [0, 1] : [];
    if (transition) f.receive(readyState(readySlots));
    const failure = { ...readyState(readySlots), writeFailure };
    f.receive(failure);
    if (!transition) f.receive(readyState([1]));
    expect(f.dispatch).toHaveBeenLastCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: transition ? 2 : 1, humanCount: 2, preparationFailed: false,
        writeFailure, status: transition ? "confirmed" : "ready" },
    });

    f.handle.confirmFreeRound(2);
    f.handle.confirmFreeRound(1);
    f.handle.confirmFreeRound(1);
    expect(f.send.mock.calls).toEqual(Array.from({ length: 2 }, () => [JSON.stringify({ type: "ROUND_READY", roundNumber: 1 })]));
    expect(f.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "SET_FREE_ROUND_READY",
      readiness: expect.objectContaining({ status: "pending", writeFailure }),
    }));

    f.receive({ ...failure, readySlots: transition ? [0, 1] : [1] });
    f.handle.confirmFreeRound(1);
    expect(f.send).toHaveBeenCalledTimes(3);
    if (!transition) f.receive(readyState([0, 1]));
    f.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players: f.players });
    expect(f.opts.gamePhaseRef.current).toBe("COMBAT");
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(2);
  });

  it.each([false, true])("applies the next round's first settlement after replaying the previous round (lethal=%s)", (lethal) => {
    const f = setup(undefined, true, undefined, 1);
    const tm = f.engine.getTurnManager();
    tm.setLocalPlayerId("b");
    const announceOnlineGust = vi.fn();
    Object.assign(f.opts, { announceOnlineGust });
    const execute = vi.spyOn(tm, "executeRemoteFire");
    const finishRound = vi.spyOn(f.engine, "syncRoundEndFromRemote");
    const snapshot = { ...endedFreeSnapshot(f.players, [1]), events: [shot(1)] };
    for (const part of fragmentCombat(snapshot, "free-ended-with-replay")) f.receive(part);
    expect(execute).toHaveBeenCalledTimes(1);

    const players = [{ ...f.players[0], money: 1250 }, f.players[1]];
    f.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players });
    f.receive({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 2, eventSequence: 0, currentPlayerIndex: 0, roundEnded: false, players });
    f.receive(shot(2, 2, 1));
    f.receive({
      ...result([{ playerId: "a", money: 1300 }, { playerId: "b", money: 800 }]),
      shotId: 2,
      economicRevision: 2,
      roundEarningsByPlayer: { a: 50, b: 0 },
      roundOutcome: { isRoundEnd: lethal, isDraw: false, roundWinnerId: lethal ? "a" : null },
    });
    const finalPlayers = [
      { ...players[0], money: 1300 },
      { ...players[1], tank: { ...players[1].tank, health: 0, shield: 0, isDead: true } },
    ];
    if (lethal) {
      f.receive({ type: "ROUND_END", roundNumber: 2, players: finalPlayers, roundWinnerId: "a", isDraw: false });
      f.receive({ ...readyState([]), roundNumber: 2 });
    } else {
      f.receive({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 2, eventSequence: 1, currentPlayerIndex: 1, roundEnded: false });
    }
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(1);
    expect(f.opts.lastAppliedShotIdRef.current).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);

    const settleReplay = () => {
      f.engine.getPhysicsEngine().clear(false);
      Reflect.set(tm, "awaitingTankStabilization", true);
      tm.update(0.016);
    };
    settleReplay();
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      identity: expect.objectContaining({ shotId: 2 }),
    }));
    expect(finishRound).not.toHaveBeenCalled();
    expect(announceOnlineGust).not.toHaveBeenCalled();
    settleReplay();

    if (lethal) {
      expect(announceOnlineGust).not.toHaveBeenCalled();
      expect(finishRound).toHaveBeenCalledExactlyOnceWith(finalPlayers, "a", false);
      expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({
        type: "SET_FREE_ROUND_READY",
        readiness: expect.objectContaining({ roundNumber: 2, readyCount: 0, status: "ready" }),
      }));
    } else {
      expect(tm.getCurrentTurnInfo()).toMatchObject({ playerId: "b", isAwaitingServerTurn: false, isInputLocked: false });
      expect(announceOnlineGust).toHaveBeenCalledWith(2, 1, openingWeather.weather);
    }
    expect(f.engine.buildRoundResult().earningsByPlayer).toEqual({ a: 50, b: 0 });
    expect(f.opts.lastAppliedShotIdRef.current).toBe(2);
    expect(f.handle.activeServerShotId()).toBeNull();
  });

  it("requires a fresh click if confirmation was lost and restores an acknowledgement lost after commit", () => {
    class ReconnectSocket {
      static readonly OPEN = 1;
      static readonly CONNECTING = 0;
      readonly readyState = 1;
      readonly send = vi.fn();
      readonly close = vi.fn();
    }
    vi.stubGlobal("WebSocket", ReconnectSocket);
    const f = setup(undefined, true);
    const recover = (batch: string, readySlots: number[]) => {
      for (const part of fragmentCombat(endedFreeSnapshot(f.players, readySlots), batch)) f.receive(part);
    };
    const reconnect = () => {
      const previous = f.opts.gameWsRef.current!;
      previous.onclose?.call(previous, { code: 1006 } as CloseEvent);
      vi.advanceTimersByTime(2_000);
      const socket = f.opts.gameWsRef.current!;
      socket.onopen?.call(socket, new Event("open"));
      return vi.mocked(socket.send);
    };
    recover("first", []);
    f.handle.confirmFreeRound(1);
    const second = reconnect();
    f.handle.confirmFreeRound(1);
    recover("before-commit", []);
    expect(second).not.toHaveBeenCalledWith(JSON.stringify({ type: "ROUND_READY", roundNumber: 1 }));
    expect(f.dispatch).toHaveBeenCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: 0, humanCount: 2, preparationFailed: false, status: "ready" },
    });
    f.handle.confirmFreeRound(1);
    expect(second).toHaveBeenLastCalledWith(JSON.stringify({ type: "ROUND_READY", roundNumber: 1 }));
    const third = reconnect();
    recover("after-commit", [0]);
    f.handle.confirmFreeRound(1);
    expect(third).not.toHaveBeenCalledWith(JSON.stringify({ type: "ROUND_READY", roundNumber: 1 }));
    expect(f.dispatch).toHaveBeenCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: 1, humanCount: 2, preparationFailed: false, status: "confirmed" },
    });
  });

  it("updates confirmations during the celebration without entering the summary", () => {
    const f = setup(undefined, true);
    f.opts.gamePhaseRef.current = "CELEBRATION";
    f.receive(readyState([1]));
    expect(f.opts.gamePhaseRef.current).toBe("CELEBRATION");
    expect(f.opts.clearCelebrationTimer).not.toHaveBeenCalled();
    f.handle.confirmFreeRound(1);
    expect(f.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "ROUND_READY", roundNumber: 1 }));
  });

  it("restores confirmed free-round damage and leaves the abandoned shot spent", () => {
    const f = setup(undefined, true);
    const finalPlayers = f.players.map((player, index) =>
      index === 0 ? { ...player, money: 1250, inventory: { ...player.inventory, GRENADE: 2 } } : player);
    const snapshot: CombatSnapshot = {
      ...endedFreeSnapshot(f.players, []),
      players: finalPlayers,
      events: [shot(1), { ...shot(2), command: { angle: 45, power: 50, weaponId: "GRENADE" } }],
      abandonedShotId: 2,
      freeRoundEnd: { roundWinnerId: null, isDraw: true, ready: readyState([]) },
    };
    const turnManager = f.engine.getTurnManager();
    const fire = vi.spyOn(turnManager, "executeRemoteFire");
    for (const part of fragmentCombat(snapshot, "free-abandoned")) f.receive(part);
    const [projectile] = f.engine.getActiveProjectiles();
    const [, target] = f.engine.getTankManager().getPlayers();
    f.engine.getTankManager().applyExplosionDamage({
      explosionX: target.tank.position.x,
      explosionY: target.tank.position.y,
      radius: 80,
      maxDamage: 20,
      shooterId: "a",
      weaponId: "MISSILE",
      isDirectHit: false,
      shotId: 1,
      munitionId: projectile.munitionId,
    });
    const finalize = Reflect.get(f.engine, "finalizeActiveShot") as () => ResolvedShotPreview | null;
    expect(finalize.call(f.engine)).toBeNull();
    turnManager.onAuthoritativeShotSettled?.(1, "CATCH_UP");
    expect(fire).toHaveBeenCalledTimes(1);
    expect(f.opts.gamePhaseRef.current).toBe("SUMMARY");
    expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "RESTORE_FREE_ROUND_SUMMARY",
      isDraw: true,
      roundResult: expect.objectContaining({ damageDealt: { a: 20 }, earningsByPlayer: { a: 250, b: 0 } }),
    }));
    expect(f.engine.getTankManager().getPlayers()[0].inventory.GRENADE).toBe(2);
  });

  it("refreshes confirmations in an already restored summary without replaying it", () => {
    const f = setup(undefined, true, {
      damageDealt: { a: 32 }, earningsByPlayer: { a: 250, b: 0 }, terrainDestroyed: 0, survivors: ["a"],
    });
    f.opts.lastCompletedRoundNumberRef.current = 1;
    f.opts.currentMancheRef.current = 2;
    f.opts.gamePhaseRef.current = "SUMMARY";
    const reconstruct = vi.spyOn(f.engine, "reconstructCombat");
    for (const part of fragmentCombat(endedFreeSnapshot(f.players, [0]), "saved-summary")) f.receive(part);
    expect(reconstruct).not.toHaveBeenCalled();
    expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "RESTORE_FREE_ROUND_SUMMARY",
      roundResult: expect.objectContaining({ damageDealt: { a: 32 } }),
    }));
    expect(f.dispatch).toHaveBeenCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: 1, humanCount: 2, preparationFailed: false, status: "confirmed" },
    });
  });

  it("clears the next-round buffer when FREE_ROUND_START is ignored and keeps subsequent settlements", () => {
    const f = setup(undefined, true);
    const tm = f.engine.getTurnManager();
    tm.setLocalPlayerId("a");
    vi.spyOn(tm, "executeRemoteFire");
    f.receive(shot(1, 1, 1));
    // FREE_ROUND_START arrives while replay is active, but lastCompletedRoundNumberRef is still 0.
    f.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players: f.players });
    f.engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);

    f.dispatch.mockClear();
    f.receive(result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]));
    expect(f.opts.lastAppliedShotIdRef.current).toBe(1);
    expect(f.engine.getTankManager().getPlayers()[0].money).toBe(1200);
  });

  it("purges nextFreeRound on WebSocket close so stale buffered messages do not apply after reconnect", () => {
    class ReconnectSocket {
      static readonly OPEN = 1;
      static readonly CONNECTING = 0;
      readonly readyState = 1;
      readonly send = vi.fn();
      readonly close = vi.fn();
    }
    vi.stubGlobal("WebSocket", ReconnectSocket);
    const f = setup(undefined, true);
    const tm = f.engine.getTurnManager();
    tm.setLocalPlayerId("a");
    vi.spyOn(tm, "executeRemoteFire");
    const snapshot = { ...endedFreeSnapshot(f.players, [1]), events: [shot(1)] };
    for (const part of fragmentCombat(snapshot, "replay-then-drop")) f.receive(part);

    const round2Players = [{ ...f.players[0], money: 1333 }, f.players[1]];
    f.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players: round2Players });
    f.receive({
      ...result([{ playerId: "a", money: 1555 }, { playerId: "b", money: 800 }]),
      shotId: 2,
      economicRevision: 2,
      roundEarningsByPlayer: { a: 555, b: 0 },
    });

    const previous = f.opts.gameWsRef.current!;
    previous.onclose?.call(previous, { code: 1006 } as CloseEvent);
    vi.advanceTimersByTime(2_000);
    // Replay settles without applying the stale FREE_ROUND_START or buffered messages from the closed socket.
    f.engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(1);
    expect(f.opts.gamePhaseRef.current).toBe("SUMMARY");
    expect(f.opts.lastAppliedShotIdRef.current).toBe(0);
    expect(f.engine.getTankManager().getPlayers()[0].money).toBe(1250);
  });

  it("purges transitionBuffer on catch-up reconstruction so deferred round transitions do not outlive a catch-up", () => {
    const f = setup(undefined, true);
    const tm = f.engine.getTurnManager();
    tm.setLocalPlayerId("a");
    vi.spyOn(tm, "executeRemoteFire");
    const snapshot = { ...endedFreeSnapshot(f.players, [1]), events: [shot(1)] };
    for (const part of fragmentCombat(snapshot, "replay-before-catchup")) f.receive(part);

    const round2Players = [{ ...f.players[0], money: 1333 }, f.players[1]];
    f.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players: round2Players });
    f.receive({
      ...result([{ playerId: "a", money: 1555 }, { playerId: "b", money: 800 }]),
      shotId: 2,
      economicRevision: 2,
      roundEarningsByPlayer: { a: 555, b: 0 },
    });

    const replacement = { ...endedFreeSnapshot(f.players, [0, 1]), events: [shot(1)] };
    for (const part of fragmentCombat(replacement, "fresh-round-1-catchup")) f.receive(part);
    f.engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(1);
    expect(f.opts.gamePhaseRef.current).toBe("SUMMARY");
    expect(f.opts.lastAppliedShotIdRef.current).toBe(0);
    expect(f.engine.getTankManager().getPlayers()[0].money).toBe(1250);
  });

  it("releases a timed-out pending free-round confirmation so the player can retry", () => {
    const f = setup(undefined, true);
    for (const part of fragmentCombat(endedFreeSnapshot(f.players, []), "pending-timeout")) f.receive(part);
    f.send.mockClear();

    f.handle.confirmFreeRound(1);
    f.handle.confirmFreeRound(1);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.dispatch).toHaveBeenLastCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: 0, humanCount: 2, preparationFailed: false, status: "pending" },
    });

    vi.advanceTimersByTime(5_000);
    expect(f.dispatch).toHaveBeenLastCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: { roundNumber: 1, readyCount: 0, humanCount: 2, preparationFailed: false, status: "ready" },
    });

    f.handle.confirmFreeRound(1);
    expect(f.send).toHaveBeenCalledTimes(2);

    f.receive({ ...readyState([0, 1]), writeFailure: "TRANSITION" });
    f.handle.confirmFreeRound(1);
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(f.dispatch).toHaveBeenLastCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: {
        roundNumber: 1, readyCount: 2, humanCount: 2, preparationFailed: false,
        writeFailure: "TRANSITION", status: "pending",
      },
    });
    vi.advanceTimersByTime(5_000);
    expect(f.dispatch).toHaveBeenLastCalledWith({
      type: "SET_FREE_ROUND_READY",
      readiness: {
        roundNumber: 1, readyCount: 2, humanCount: 2, preparationFailed: false,
        writeFailure: "TRANSITION", status: "confirmed",
      },
    });
  });

  it.each(["SUMMARY", "CELEBRATION"] as const)(
    "clears network errors and restores free-round summary without full replay from %s",
    (phase) => {
      const f = setup(undefined, true, {
        damageDealt: { a: 32 }, earningsByPlayer: { a: 250, b: 0 }, terrainDestroyed: 0, survivors: ["a"],
      });
      f.opts.lastCompletedRoundNumberRef.current = 1;
      f.opts.currentMancheRef.current = 2;
      f.opts.gamePhaseRef.current = phase;
      const reconstruct = vi.spyOn(f.engine, "reconstructCombat");
      for (const part of fragmentCombat(endedFreeSnapshot(f.players, [0]), `fast-${phase}`)) f.receive(part);
      expect(reconstruct).not.toHaveBeenCalled();
      expect(f.dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: null });
      expect(f.dispatch).toHaveBeenCalledWith(expect.objectContaining({
        type: "RESTORE_FREE_ROUND_SUMMARY",
        roundResult: expect.objectContaining({ damageDealt: { a: 32 } }),
      }));
    },
  );

  it("syncs authority, applies lastFireResult, and drains deferred transitions on the summary fast path", () => {
    const f = setup(undefined, true, {
      damageDealt: { a: 32 }, earningsByPlayer: { a: 250, b: 0 }, terrainDestroyed: 0, survivors: ["a"],
    });
    f.opts.lastCompletedRoundNumberRef.current = 1;
    f.opts.currentMancheRef.current = 2;
    f.opts.gamePhaseRef.current = "SUMMARY";
    f.opts.authoritySlotRef.current = 1;
    f.opts.authorityEpochRef.current = 2;
    f.opts.pendingFireRef.current = { actionId: "rejected-free-fire", command: { angle: 45, power: 50, weaponId: "MISSILE" } };

    const snapshot: CombatSnapshot = {
      ...endedFreeSnapshot(f.players, [0]),
      authoritySlot: 0,
      authorityEpoch: 4,
      lastFireResult: {
        type: "FIRE_REJECTED",
        actionId: "rejected-free-fire",
        reason: "ROUND_ENDED",
        inventory: f.players[0].inventory,
        currentWeapon: "MISSILE",
      },
    };
    const parts = fragmentCombat(snapshot, "fast-sync");
    const reconstruct = vi.spyOn(f.engine, "reconstructCombat");
    f.receive(parts[0]);
    const round2Players = [{ ...f.players[0], money: 1333 }, f.players[1]];
    f.receive({ type: "FREE_ROUND_START", completedRoundNumber: 1, nextRoundNumber: 2, map: makeRoundMap(2), players: round2Players });
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(1);

    for (const part of parts.slice(1)) f.receive(part);

    expect(reconstruct).not.toHaveBeenCalled();
    expect(f.opts.authoritySlotRef.current).toBe(0);
    expect(f.opts.authorityEpochRef.current).toBe(4);
    expect(f.opts.pendingFireRef.current).toBeNull();
    expect(f.dispatch).toHaveBeenCalledWith({ type: "SET_FIRE_REJECTION", reason: "ROUND_ENDED" });
    expect(f.engine.getInitialRoundMap()?.roundNumber).toBe(1);
    expect(f.opts.gamePhaseRef.current).toBe("SUMMARY");

    // A stale catch-up with an older authority epoch must not downgrade the client's epoch.
    const olderSnapshot: CombatSnapshot = {
      ...endedFreeSnapshot(f.players, [0, 1]),
      authoritySlot: 1,
      authorityEpoch: 3,
    };
    for (const part of fragmentCombat(olderSnapshot, "fast-stale-epoch")) f.receive(part);
    expect(f.opts.authoritySlotRef.current).toBe(0);
    expect(f.opts.authorityEpochRef.current).toBe(4);
  });

  it("ignores stale combat events from an earlier round when joining directly on round 2 in free-weapons mode", () => {
    const f = setup(undefined, true);
    const snapshot: CombatSnapshot = {
      ...endedFreeSnapshot(f.players, []),
      roundNumber: 2,
      map: makeRoundMap(2),
      freeRoundEnd: undefined,
      events: [],
    };
    for (const part of fragmentCombat(snapshot, "join-round-2")) f.receive(part);
    f.opts.lastCompletedRoundNumberRef.current = 0;
    const executeSpy = vi.spyOn(f.engine.getTurnManager(), "executeRemoteFire");

    f.receive(shot(1, 1, 1));
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it("reseeds combat RNG on direct round reconstruction in free-weapons mode", async () => {
    const { createSeededRNG, seedFromRoomRound, secureRandom } = await import("../../../utils/random");
    const f = setup(undefined, true);
    const snapshot: CombatSnapshot = {
      ...endedFreeSnapshot(f.players, []),
      roundNumber: 2,
      map: makeRoundMap(2),
      freeRoundEnd: undefined,
      events: [],
    };
    for (const part of fragmentCombat(snapshot, "reseed-round-2")) f.receive(part);
    const expected = createSeededRNG(seedFromRoomRound("room", 2));
    expect(secureRandom()).toBe(expected.next());
  });

  function preview(shotId: number): ResolvedShotPreview {
    return {
      shotId, awards: [], balances: [], damageDealtMilliByPlayer: {},
      hasEarnings: false, directHitVictimIds: [],
      roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
    };
  }

  it("admits the private advisor only after the complete catch-up and drops an outstanding grant on disconnect", async () => {
    const advisor = new OnlineAdvisorClient("a");
    const f = setup(advisor);
    const snapshot = { ...relaySnapshot(f.players, [shot(1)]), activeShotId: null, activeShot: null, events: [], freeAdvisor: false };
    const fragments = fragmentCombat(snapshot, "advisor-reconnect");
    const epoch = { roundNumber: 1, turnId: 11 };
    const wallet = { type: "ADVISOR_STATE", ...epoch, nextRequestNumber: 4, purchasedThisVisit: 1, tokens: 2 };
    f.receive(wallet);
    for (const part of fragments.slice(0, -1)) f.receive(part);
    expect(advisor.available()).toBe(false);
    f.receive(fragments.at(-1)!);
    expect(advisor.available()).toBe(true);
    expect(advisor.getSnapshot()).toMatchObject({ wallet, freeAdvisor: false });
    expect(f.engine.getTankManager().getPlayers().map(p => p.advisorTokens)).toEqual([undefined, undefined]);
    const grant = advisor.requestToken();
    expect(f.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "ADVISOR_REQUEST", ...epoch, requestId: 4 }));
    const ws = f.opts.gameWsRef.current!;
    ws.onclose?.call(ws, { code: 4001 } as CloseEvent);
    expect(await grant).toBe(false);
    expect(advisor.available()).toBe(false);
    expect(advisor.getSnapshot().wallet).toBeUndefined();
  });

  it("retains a lock on a surviving target across a verified round end only", () => {
    const saved = { roundNumber: 2, objective: "SURVIE" as const, lockedTargetId: "b" };
    const advisor = new OnlineAdvisorClient("a", saved);
    const deadOwner = makePlayer({ id: "a", name: "Player a", tank: makeTank("a", 80, 300, { isDead: true, health: 0 }) });
    const living = makePlayer({ id: "b", name: "Player b" });
    advisor.reconcile(2, [deadOwner, living]);
    expect(advisor.getSnapshot().preferences).toEqual(saved);
    advisor.reconcile(2, [deadOwner, living], true);
    expect(advisor.getSnapshot().preferences).toEqual({ roundNumber: 3, objective: "OPTIMISER_PROFIT", lockedTargetId: "b" });
    advisor.reconcile(4, [deadOwner, living]);
    expect(advisor.getSnapshot().preferences).toEqual({ roundNumber: 4, objective: "OPTIMISER_PROFIT" });
    advisor.remember(saved);
    advisor.reconcile(2, [deadOwner, { ...living, tank: { ...living.tank, health: 0 } }], true);
    advisor.reconcile(3, [deadOwner, living]);
    expect(advisor.getSnapshot().preferences).toEqual({ roundNumber: 3, objective: "OPTIMISER_PROFIT" });
  });

  it("retries an unacknowledged debit or refund with the same identity and ignores an old authorization", async () => {
    const advisor = new OnlineAdvisorClient("a");
    const send = vi.fn(() => true);
    advisor.bind({ available: () => true, send });
    const identity = { roundNumber: 2, turnId: 8, requestId: 5 };
    advisor.receive({ type: "ADVISOR_STATE", roundNumber: 2, turnId: 8, tokens: 1, purchasedThisVisit: 0, nextRequestNumber: 5 });
    const authorization = advisor.requestToken();
    vi.advanceTimersByTime(5_000);
    const request = { type: "ADVISOR_REQUEST", ...identity };
    expect(send.mock.calls).toEqual([[request], [request]]);
    advisor.receive({ type: "ADVISOR_RESULT", ...identity, status: "AUTHORIZED", tokens: 0 });
    expect(await authorization).toBe(true);
    advisor.settle(false);
    // A duplicate authorization may cross the refund; it cannot reopen the grant or cancel its retry.
    advisor.receive({ type: "ADVISOR_RESULT", ...identity, status: "AUTHORIZED", tokens: 0 });
    expect(advisor.isAuthorized()).toBe(false);
    vi.advanceTimersByTime(5_000);
    const refund = { type: "ADVISOR_SETTLE", ...identity, applied: false };
    expect(send.mock.calls.slice(2)).toEqual([[refund], [refund]]);
    advisor.receive({ type: "ADVISOR_RESULT", ...identity, status: "REFUNDED", tokens: 1 });
    advisor.receive({ type: "ADVISOR_RESULT", ...identity, status: "AUTHORIZED", tokens: 0 });
    vi.advanceTimersByTime(10_000);
    expect(send).toHaveBeenCalledTimes(4);
    expect(advisor.isAuthorized()).toBe(false);
  });

  it.each([true, false])("restores a private lock after respawn only if the target survived ROUND_END (survival=%s)", targetSurvived => {
    const advisor = new OnlineAdvisorClient("a", { roundNumber: 1, objective: "SURVIE", lockedTargetId: "b" });
    const { engine, receive, players, opts } = setup(advisor);
    mockAppliedShopFinish(engine, opts);
    const reconcile = vi.spyOn(advisor, "reconcile");
    const survivor = targetSurvived ? "b" : "a";
    const finalRoster = players.map(player => player.id === survivor ? player :
      { ...player, tank: { ...player.tank, health: 0, shield: 0, isDead: true } });
    receive({ type: "ROUND_END", roundNumber: 1, players: finalRoster, isDraw: false, roundWinnerId: survivor });
    opts.gamePhaseRef.current = "SHOP";
    receive(shopFinish(players));
    expect(engine.getInitialRoundMap()?.roundNumber).toBe(2);
    expect(opts.gamePhaseRef.current).toBe("COMBAT");
    expect(reconcile).toHaveBeenLastCalledWith(2, players);
    expect(advisor.getSnapshot().preferences).toEqual({ roundNumber: 2, objective: "OPTIMISER_PROFIT",
      ...(targetSurvived && { lockedTargetId: "b" }) });
  });

  function result(balances: ShotEarningsAppliedMessage["balances"]): ShotEarningsAppliedMessage {
    return {
      type: "SHOT_EARNINGS_APPLIED", shotId: 1, economicRevision: 1,
      roundEarningsByPlayer: { a: 200, b: 0 }, balances, awards: [],
      hasEarnings: true, blockDurationMs: 0,
      roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
    };
  }

  it.each(["before settlement", "after settlement", "in a catch-up"] as const)(
    "counts confirmed damage once and discards abandoned damage (confirmation %s)",
    (confirmation) => {
      const { engine, players, receive } = setup();
      engine.setLocalMatch(false);
      engine.getTankManager().setPlayers(structuredClone(players));
      const finalize = Reflect.get(engine, "finalizeActiveShot") as () => ResolvedShotPreview;
      const settleDamagingShot = (shotId: number, damage: number): void => {
        const [shooter, target] = engine.getTankManager().getPlayers();
        const { command, physicsSeed } = shot(shotId);
        expect(engine.fireProjectile(shooter.tank.position, command, shooter.id, {
          shotId, physicsSeed, isFirstShotOfRound: shotId === 1,
        })).toBe(true);
        const projectile = engine.getActiveProjectiles()[0];
        engine.getTankManager().applyExplosionDamage({
          explosionX: target.tank.position.x, explosionY: target.tank.position.y,
          radius: 80, maxDamage: damage, shooterId: shooter.id, weaponId: "MISSILE",
          isDirectHit: false, shotId, munitionId: projectile.munitionId,
        });
        expect(finalize.call(engine).damageDealtMilliByPlayer).toEqual({ a: damage * 1_000 });
        engine.getPhysicsEngine().clear(false);
      };

      const applied = result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]);
      const committedPlayers = structuredClone(players);
      committedPlayers[1].tank.health = 80;
      if (confirmation === "before settlement") receive(applied);
      settleDamagingShot(1, 20);
      if (confirmation !== "before settlement") {
        expect(engine.buildRoundResult().damageDealt).toEqual({});
      }
      if (confirmation === "in a catch-up") {
        const snapshot = relaySnapshot(players, [shot(1)]);
        snapshot.activeShot = null;
        snapshot.activeShotId = null;
        snapshot.players = committedPlayers;
        const tm = engine.getTurnManager();
        vi.spyOn(tm, "executeRemoteFire").mockImplementationOnce(() => {});
        for (const part of fragmentCombat(snapshot, "confirmed")) receive(part);
        tm.onAuthoritativeShotSettled?.(1, "CATCH_UP");
      } else {
        receive(applied);
      }
      expect(engine.buildRoundResult().damageDealt).toEqual({ a: 20 });
      receive(applied);
      expect(engine.buildRoundResult().damageDealt).toEqual({ a: 20 });

      settleDamagingShot(2, 30);
      receive({ type: "ROUND_END", players: committedPlayers, roundNumber: 1, roundWinnerId: null, isDraw: true, abandonedShotId: 2 });
      expect(engine.buildRoundResult().damageDealt).toEqual({ a: 20 });
      expect(engine.getTankManager().getPlayers()[1].tank.health).toBe(80);
    },
  );

  it.each(["report", "draw"] as const)("clears a report error after the Worker confirms the %s", (resolution) => {
    const { engine, players, dispatch, receive, opts } = setup();
    const reject = (reason: string) => receive({ type: "EARNINGS_REJECTED", reason, shotId: 1, authorityEpoch: 1 });
    const reduceMessages = () => dispatch.mock.calls.reduce(
      (state, [action]) => gameCanvasReducer(state, action),
      INITIAL_STATE,
    );
    reject("MALFORMED");
    expect(reduceMessages().networkError).toBe("earnings_rejected_malformed");
    if (resolution === "report") {
      receive(result([{ playerId: "a", money: 1200 }]));
    } else {
      const syncEnd = vi.spyOn(engine, "syncRoundEndFromRemote");
      receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true });
      expect(syncEnd).toHaveBeenCalledWith(players, null, true);
      opts.gamePhaseRef.current = "SUMMARY";
      receive({ type: "EARNINGS_REJECTED", reason: "MALFORMED", shotId: null, authorityEpoch: null });
      opts.gamePhaseRef.current = "SHOP";
    }
    reject("MALFORMED");
    reject("STALE_AUTHORITY");
    reject("WRONG_SHOT");
    expect(reduceMessages().networkError).toBeNull();
    const unrelated = { ...INITIAL_STATE, networkError: "combat_catch_up_invalid" };
    expect(gameCanvasReducer(unrelated, { type: "CLEAR_EARNINGS_ERROR" })).toBe(unrelated);
  });

  it.each(["SHOP_STATE", "SHOP_FINISH"] as const)("clears a report error on a direct %s transition", (type) => {
    const { engine, players, dispatch, receive, opts } = setup();
    const reduceMessages = () => dispatch.mock.calls.reduce(
      (state, [action]) => gameCanvasReducer(state, action),
      INITIAL_STATE,
    );
    receive({ type: "EARNINGS_REJECTED", reason: "CAP_MISMATCH", shotId: 1, authorityEpoch: 1 });
    expect(reduceMessages().networkError).toBe("earnings_rejected_cap_mismatch");
    if (type === "SHOP_STATE") {
      receive({ type, players, shopEpoch: 1, roundNumber: 1,
        readySlots: [], purchasesByPlayerId: {}, aiShopApplied: true });
      expect(opts.gamePhaseRef.current).toBe("SHOP");
    } else {
      const apply = mockAppliedShopFinish(engine, opts);
      const finish = shopFinish(players);
      receive(finish);
      expect(apply).toHaveBeenCalledWith(players, 1, 2, finish.map);
    }
    expect(reduceMessages().networkError).toBeNull();
  });

  it("ignores a stale EARNINGS_REJECTED for an earlier shot once a newer shot is active", () => {
    const { engine, dispatch, receive } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});

    receive({
      type: "SHOT", shotId: 1, roundNumber: 1, shotNumberInRound: 1, eventSequence: 1, physicsSeed: 1,
      isFirstShotOfRound: true, ownerId: "a", slot: 0, actionId: "shot-1",
      command: { angle: 45, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    });
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    receive({
      type: "SHOT", shotId: 2, roundNumber: 1, shotNumberInRound: 2, eventSequence: 2, physicsSeed: 2,
      isFirstShotOfRound: false, ownerId: "b", slot: 1, actionId: "shot-2",
      command: { angle: 135, power: 55, weaponId: "MISSILE" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    });
    dispatch.mockClear();

    receive({ type: "EARNINGS_REJECTED", reason: "CAP_MISMATCH", shotId: 1, authorityEpoch: 1 });
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "SET_NETWORK_ERROR" }),
    );

    receive({ type: "EARNINGS_REJECTED", reason: "CAP_MISMATCH", shotId: 2, authorityEpoch: 1 });
    expect(dispatch).toHaveBeenCalledWith({
      type: "SET_NETWORK_ERROR",
      key: "earnings_rejected_cap_mismatch",
    });
  });

  it.each(["settled", "in flight", "settles during reception", "missing history", "different journal"])("handles relay with a %s local shot after 24 seconds of history", (state) => {
    const { engine, players, receive, opts, send } = setup();
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const reconstruct = vi.spyOn(engine, "reconstructCombat");
    opts.authoritySlotRef.current = 1;
    const events = Array.from({ length: 7 }, (_, index) => shot(index + 1));
    const activeId = events.length;
    if (state !== "missing history") {
      for (const event of events.slice(0, -1)) {
        receive(state === "different journal" && event.shotId === 1 ? { ...event, physicsSeed: 10 } : event);
        vi.advanceTimersByTime(4_000);
        tm.onAuthoritativeShotSettled?.(event.shotId, "LIVE_LOCAL");
      }
      receive(events.at(-1)!);
      if (state === "settled") {
        opts.pendingShotPreviewsRef.current.set(activeId, preview(activeId));
        tm.onAuthoritativeShotSettled?.(activeId, "LIVE_LOCAL");
      } else {
        vi.spyOn(tm, "isResolvingAuthoritativeShot").mockImplementation((id) => id === activeId);
      }
    }
    send.mockClear();
    const [begin, ...parts] = fragmentCombat(relaySnapshot(players, events), "relay");
    receive(begin);
    if (state === "settles during reception") {
      opts.pendingShotPreviewsRef.current.set(activeId, preview(activeId));
      opts.submitShotEarningsRef.current(preview(activeId));
      tm.onAuthoritativeShotSettled?.(activeId, "LIVE_LOCAL");
      expect(send).not.toHaveBeenCalled();
    }
    for (const part of parts) receive(part);
    receive({ type: "AUTHORITY_CHANGED", authoritySlot: 0, authorityEpoch: 2 });
    if (state === "missing history" || state === "different journal") {
      expect(reconstruct).toHaveBeenCalledOnce();
      expect(fire).toHaveBeenCalledWith(events[0].command, expect.objectContaining({ mode: "CATCH_UP" }));
      expect(send).not.toHaveBeenCalled();
      const roundEnd = vi.spyOn(engine, "syncRoundEndFromRemote");
      receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true, abandonedShotId: activeId });
      expect(roundEnd).toHaveBeenCalledOnce();
      return;
    }
    expect(reconstruct).not.toHaveBeenCalled();
    expect(fire).toHaveBeenCalledTimes(events.length);
    if (state === "in flight") {
      expect(send).not.toHaveBeenCalled();
      opts.submitShotEarningsRef.current(preview(activeId));
    }
    receive({ type: "AUTHORITY_CHANGED", authoritySlot: 1, authorityEpoch: 1 });
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.calls[0][0] as string)).toMatchObject({ type: "SHOT_EARNINGS", shotId: activeId, authorityEpoch: 2 });
    expect(opts.authoritySlotRef.current).toBe(0);
  });

  it("still waits for local settlement at a normal round end", () => {
    const { engine, players, receive } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const roundEnd = vi.spyOn(engine, "syncRoundEndFromRemote");
    receive(shot(1));
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: "a", isDraw: false });
    expect(roundEnd).not.toHaveBeenCalled();
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    expect(roundEnd).toHaveBeenCalledOnce();
  });

  it.each(["COMBAT", "SHOP"] as const)("restores an abandoned round from %s without starting historical shots", (phase) => {
    const { engine, players, receive, opts, handle } = setup();
    const fire = vi.spyOn(engine.getTurnManager(), "executeRemoteFire");
    const roundEnd = vi.spyOn(engine, "syncRoundEndFromRemote");
    engine.onRoundEnded = () => { opts.gamePhaseRef.current = "SUMMARY"; };
    if (phase === "SHOP") {
      opts.gamePhaseRef.current = "SHOP";
      opts.currentMancheRef.current = 2;
      opts.lastCompletedRoundNumberRef.current = 1;
    }
    const snapshot = relaySnapshot(players, [shot(1), shot(2)]);
    snapshot.activeShot = null;
    snapshot.activeShotId = null;
    snapshot.abandonedShotId = 2;
    snapshot.roundEarningsByPlayer.a = 200;
    for (const part of fragmentCombat(snapshot, "abandoned")) receive(part);
    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true, abandonedShotId: 2 });
    expect(fire).not.toHaveBeenCalled();
    expect(roundEnd).toHaveBeenCalledTimes(phase === "COMBAT" ? 1 : 0);
    expect(opts.gamePhaseRef.current).toBe(phase === "COMBAT" ? "SUMMARY" : "SHOP");
    if (phase === "COMBAT") expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 200, b: 0 });
    expect(handle.isReceivingCatchUp()).toBe(false);
    expect(engine.getTurnManager().getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it("ignores stale COMBAT_CATCH_UP batches for completed rounds without locking TurnManager and acknowledges pending fires", () => {
    const { engine, players, dispatch, receive, opts, handle } = setup();
    const tm = engine.getTurnManager();
    const lockSpy = vi.spyOn(tm, "lockForCatchUp");
    opts.gamePhaseRef.current = "SHOP";
    opts.currentMancheRef.current = 2;
    opts.lastCompletedRoundNumberRef.current = 1;
    opts.pendingFireRef.current = { actionId: "shot-2", command: shot(2).command };

    const snapshot = relaySnapshot(players, [shot(1), shot(2)]);
    const parts = fragmentCombat(snapshot, "stale-shop-batch");
    // Omit COMBAT_CATCH_UP_END to confirm a truncated stale batch never leaves catch-up locked.
    for (const part of parts.slice(0, -1)) receive(part);

    expect(lockSpy).not.toHaveBeenCalled();
    expect(handle.isReceivingCatchUp()).toBe(false);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    expect(opts.pendingFireRef.current).toBeNull();
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_FIRE_PENDING", intent: null });
  });

  it("requests just one fresh snapshot when a failed request is retried while disconnected", () => {
    const { opts, handle, send } = setup();
    const failed = opts.gameWsRef.current!;
    const reconnect = { readyState: 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    vi.stubGlobal("WebSocket", Object.assign(vi.fn(function () { return reconnect; }), { OPEN: 1, CONNECTING: 0 }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const request = { type: "REQUEST_GAME_START", protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 1, lastSeenShotId: 0, lastAppliedShopEpoch: 0 };
    send.mockImplementationOnce(() => { throw new Error("socket unavailable"); });
    handle.send(request);
    expect(failed.close).toHaveBeenCalledOnce();
    failed.onclose?.call(failed, { code: 1006 } as CloseEvent);
    handle.send(request);
    opts.lastSeenShotIdRef.current = 2;
    vi.advanceTimersByTime(2000);
    reconnect.onopen?.call(reconnect, new Event("open"));
    expect(reconnect.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ ...request, lastSeenShotId: 2 }));
  });

  function idleSnapshot(players: CombatSnapshot["players"]): CombatSnapshot {
    return { ...relaySnapshot(players, [shot(1)]), events: [], activeShot: null, activeShotId: null };
  }

  it("releases the reconnection lock when the round ends before its old snapshot arrives", () => {
    const { engine, players, opts, receive } = setup();
    const tm = engine.getTurnManager();
    engine.onRoundEnded = () => {
      opts.gamePhaseRef.current = "SUMMARY";
      opts.lastCompletedRoundNumberRef.current = 1;
    };
    for (const part of fragmentCombat(idleSnapshot(players), "initial")) receive(part);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);

    const dropped = opts.gameWsRef.current!;
    const reconnect = { readyState: 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    vi.stubGlobal("WebSocket", Object.assign(vi.fn(function () { return reconnect; }), { OPEN: 1, CONNECTING: 0 }));
    dropped.onclose?.call(dropped, { code: 1006 } as CloseEvent);
    vi.advanceTimersByTime(2000);
    reconnect.onopen?.call(reconnect, new Event("open"));
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);

    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: "a", isDraw: false });
    expect(opts.gamePhaseRef.current).toBe("SUMMARY");
    for (const part of fragmentCombat(idleSnapshot(players), "completed")) receive(part);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it("does not lock a reconnection outside combat", () => {
    const { engine, players, opts, receive } = setup();
    const tm = engine.getTurnManager();
    for (const part of fragmentCombat(idleSnapshot(players), "initial")) receive(part);
    opts.gamePhaseRef.current = "SHOP";
    opts.lastCompletedRoundNumberRef.current = 1;
    const dropped = opts.gameWsRef.current!;
    const reconnect = { readyState: 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    vi.stubGlobal("WebSocket", Object.assign(vi.fn(function () { return reconnect; }), { OPEN: 1, CONNECTING: 0 }));
    dropped.onclose?.call(dropped, { code: 1006 } as CloseEvent);
    vi.advanceTimersByTime(2000);
    reconnect.onopen?.call(reconnect, new Event("open"));
    expect(reconnect.send).toHaveBeenCalledOnce();
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it("announces a normal shop transition after reconnecting to an already completed round", () => {
    const { engine, players, opts, receive } = setup();
    const announceOnlineGust = vi.fn();
    Object.assign(opts, { announceOnlineGust });
    opts.gamePhaseRef.current = "SHOP";
    opts.currentMancheRef.current = 2;
    opts.lastCompletedRoundNumberRef.current = 1;
    mockAppliedShopFinish(engine, opts);
    for (const part of fragmentCombat(relaySnapshot(players, [shot(1)]), "completed-shop")) receive(part);
    const finish = shopFinish(players);
    receive(finish);
    expect(announceOnlineGust).toHaveBeenCalledExactlyOnceWith(2, 1, finish.map.weather);
    expect(engine.getTurnManager().getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it("clears seenBatchIds on SHOP_FINISH so catch-up batch tracking stays bounded per round", () => {
    const { engine, players, receive, opts, handle } = setup();
    const tm = engine.getTurnManager();
    const lockSpy = vi.spyOn(tm, "lockForCatchUp");
    vi.mocked(opts.applyShopFinish).mockImplementation((nextPlayers, epoch, nextRound) => {
      engine.getTankManager().setPlayers(nextPlayers);
      opts.lastAppliedShopEpochRef.current = epoch;
      opts.currentMancheRef.current = nextRound;
      opts.gamePhaseRef.current = "COMBAT";
    });

    const round1Parts = fragmentCombat(relaySnapshot(players, [shot(1)]), "reused-id");
    receive(round1Parts[0]);
    expect(handle.isReceivingCatchUp()).toBe(true);
    expect(lockSpy).toHaveBeenCalledTimes(1);

    // A duplicate COMBAT_CATCH_UP_BEGIN in the same round is deduplicated by seenBatchIds.
    receive(round1Parts[0]);
    expect(lockSpy).toHaveBeenCalledTimes(1);
    for (const part of round1Parts.slice(1)) receive(part);

    receive({ type: "ROUND_END", players, roundNumber: 1, roundWinnerId: null, isDraw: true, abandonedShotId: 1 });
    expect(handle.isReceivingCatchUp()).toBe(false);
    receive({
      type: "SHOP_STATE", shopEpoch: 1, roundNumber: 1, players,
      readySlots: [], purchasesByPlayerId: {}, aiShopApplied: true,
    });
    receive({
      type: "SHOP_FINISH", shopEpoch: 1, completedRoundNumber: 1, nextRoundNumber: 2,
      map: makeRoundMap(2), players,
    });

    lockSpy.mockClear();
    const round2Snapshot = { ...relaySnapshot(players, [shot(2, 2, 1)]), map: makeRoundMap(2), roundNumber: 2 };
    const [beginRound2] = fragmentCombat(round2Snapshot, "reused-id");
    receive(beginRound2);
    expect(handle.isReceivingCatchUp()).toBe(true);
    expect(lockSpy).toHaveBeenCalled();
    for (const part of fragmentCombat(round2Snapshot, "round2-complete")) receive(part);
    expect(handle.isReceivingCatchUp()).toBe(false);
  });

  it("abandons a never-settled shot immediately and retains committed earnings and shop economy", () => {
    const { engine, players, receive, opts, send } = setup();
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire");
    const roundEnd = vi.spyOn(engine, "syncRoundEndFromRemote");
    engine.onRoundEnded = () => {
      opts.gamePhaseRef.current = "SUMMARY";
    };
    vi.mocked(opts.applyShopFinish).mockImplementation((nextPlayers, epoch, nextRound) => {
      engine.getTankManager().setPlayers(nextPlayers);
      opts.lastAppliedShopEpochRef.current = epoch;
      opts.currentMancheRef.current = nextRound;
      opts.gamePhaseRef.current = "COMBAT";
      vi.spyOn(tm, "isInterRoundPaused").mockReturnValue(false);
    });
    receive(result([{ playerId: "a", money: 1200 }]));
    fire.mockImplementationOnce(() => {});
    receive(shot(1));
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    const abandoned = shot(2);
    receive(abandoned);
    expect(engine.getPhysicsEngine().hasActiveProjectiles()).toBe(true);
    const draw = { type: "ROUND_END", players: structuredClone(players), roundNumber: 1, roundWinnerId: null, isDraw: true, abandonedShotId: 2 };
    opts.pendingShotPreviewsRef.current.set(2, preview(2));
    receive(draw);
    expect(roundEnd).toHaveBeenCalledOnce();
    expect(opts.gamePhaseRef.current).toBe("SUMMARY");
    expect(engine.getPhysicsEngine().hasActiveProjectiles()).toBe(false);
    expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 200, b: 0 });
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
    expect(opts.pendingShotPreviewsRef.current.size).toBe(0);
    tm.onAuthoritativeShotSettled?.(2, "LIVE_LOCAL");
    receive(draw);
    receive(abandoned);
    expect(roundEnd).toHaveBeenCalledOnce();
    expect(fire).toHaveBeenCalledTimes(2);

    const shopPlayers = structuredClone(players);
    shopPlayers[0].money = 700;
    shopPlayers[0].inventory.GRENADE = 4;
    receive({
      type: "SHOP_STATE", shopEpoch: 1, roundNumber: 1, players: shopPlayers,
      readySlots: [], purchasesByPlayerId: {}, aiShopApplied: true,
    });
    send.mockClear();
    receive({ type: "AUTHORITY_CHANGED", authoritySlot: 0, authorityEpoch: 2 });
    expect(send).not.toHaveBeenCalled();
    expect(engine.getTankManager().getPlayers()[0]).toMatchObject({ money: 700, inventory: { GRENADE: 4 } });

    const finalPlayers = structuredClone(shopPlayers);
    finalPlayers[0].money = 600;
    finalPlayers[0].inventory.GRENADE = 5;
    receive({
      type: "SHOP_FINISH", shopEpoch: 1, completedRoundNumber: 1, nextRoundNumber: 2,
      map: makeRoundMap(2), players: finalPlayers,
    });
    receive({ type: "AUTHORITY_CHANGED", authoritySlot: 0, authorityEpoch: 3 });
    receive(abandoned);
    receive(draw);
    expect(send).not.toHaveBeenCalled();
    opts.submitShotEarningsRef.current(preview(2));
    expect(send).not.toHaveBeenCalled();
    receive(shot(3, 2, 1));
    opts.submitShotEarningsRef.current(preview(3));
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.calls[0][0] as string)).toMatchObject({
      type: "SHOT_EARNINGS", shotId: 3,
      players: [expect.objectContaining({ money: 600, inventory: { MISSILE: 99, GRENADE: 5 } }), expect.anything()],
    });
  });

  it("updates live balances and retains them in the authoritative economy", () => {
    const { engine, players, dispatch, receive, reapplyEconomy } = setup();
    // Deliberately reverse the balance order and include zero to cover ID lookup and ?? fallback.
    receive(result([{ playerId: "b", money: 0 }, { playerId: "a", money: 1200 }]));
    expect(players.map((player) => player.money)).toEqual([1200, 0]);
    expect(engine.getRoundEarningsByPlayer()).toEqual({ a: 200, b: 0 });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_UI_PLAYERS", players });

    players[0].money = 7;
    players[1].money = 9;
    reapplyEconomy();
    expect(players.map((player) => player.money)).toEqual([1200, 0]);
  });

  it("preserves the previous authoritative balance for a player absent from balances", () => {
    const { players, receive, reapplyEconomy } = setup();
    receive(result([{ playerId: "a", money: 1200 }]));
    expect(players.map((player) => player.money)).toEqual([1200, 800]);

    players[0].money = 7;
    players[1].money = 9;
    reapplyEconomy();
    expect(players.map((player) => player.money)).toEqual([1200, 800]);
  });

  it("retains the last duplicate balance for both live and authoritative players", () => {
    const { players, receive, reapplyEconomy } = setup();
    receive(result([{ playerId: "a", money: 1100 }, { playerId: "a", money: 1200 }]));
    expect(players[0].money).toBe(1200);

    players[0].money = 7;
    reapplyEconomy();
    expect(players.map((player) => player.money)).toEqual([1200, 800]);
  });

  it("does not re-display AI wait status when SHOT_EARNINGS_APPLIED arrives before STATE_UPDATE after reconnect", () => {
    const { engine, receive, opts } = setup();
    const announceOnlineGust = vi.fn();
    Object.assign(opts, { announceOnlineGust });
    const tm = engine.getTurnManager();
    tm.setLocalPlayerId("a");
    const reconnectPlayers = [
      makePlayer({ id: "a", name: "Player a", isHuman: true, money: 1000, tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: "b", name: "Player b", isHuman: false, money: 800, tank: makeOnlineTank(1, 620) }),
    ];
    const aiActiveShot: ShotMessage = {
      type: "SHOT",
      shotId: 1,
      roundNumber: 1,
      shotNumberInRound: 1,
      eventSequence: 1,
      physicsSeed: 1,
      isFirstShotOfRound: true,
      ownerId: "b",
      slot: 1,
      actionId: "ai-shot-1",
      command: { angle: 135, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    };
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(reconnectPlayers, [aiActiveShot]),
      currentPlayerIndex: 1,
    };

    for (const part of fragmentCombat(snapshot, "reconnect-ai-active")) {
      receive(part);
    }

    // Active AI shot settles locally during catch-up before server earnings/turn messages arrive.
    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);

    // 1. Deliver SHOT_EARNINGS_APPLIED first (before STATE_UPDATE). The Worker
    // commits it after the snapshot, so it carries the next economic revision.
    receive({ ...result([{ playerId: "a", money: 1000 }, { playerId: "b", money: 800 }]), economicRevision: 2 });

    const infoAfterEarnings = tm.getCurrentTurnInfo();
    expect(infoAfterEarnings?.isCatchUp).toBe(false);
    expect(infoAfterEarnings?.isAwaitingServerTurn).toBe(true);
    expect(announceOnlineGust).not.toHaveBeenCalled();
    expect(getHudWaitCauseKey(infoAfterEarnings, "online")).toBeNull();
    expect(
      getTerrainCursor({
        gameMode: "online",
        gamePhase: "COMBAT",
        turnInfo: infoAfterEarnings,
        advisorView: { status: "idle" },
        winner: null,
      }),
    ).toBe("crosshair");

    // 2. Deliver STATE_UPDATE separately to confirm turn advancement.
    const weather = makeGustV4Weather({ gustSpeed: 120 });
    receive({ type: "STATE_UPDATE", currentPlayerIndex: 0, roundEnded: false, players: reconnectPlayers, weather, weatherCycle: 2 });
    expect(announceOnlineGust).toHaveBeenCalledExactlyOnceWith(1, 2, weather);

    const infoAfterStateUpdate = tm.getCurrentTurnInfo();
    expect(infoAfterStateUpdate?.playerId).toBe("a");
    expect(infoAfterStateUpdate?.isAwaitingServerTurn).toBe(false);
    expect(getHudWaitCauseKey(infoAfterStateUpdate, "online")).toBeNull();
    expect(
      getTerrainCursor({
        gameMode: "online",
        gamePhase: "COMBAT",
        turnInfo: infoAfterStateUpdate,
        advisorView: { status: "idle" },
        winner: null,
      }),
    ).toBe("crosshair");
  });

  it("displays AI wait status for the next AI when SHOT_EARNINGS_APPLIED and STATE_UPDATE arrive during active recovery replay", () => {
    const { engine, receive } = setup();
    const tm = engine.getTurnManager();
    tm.setLocalPlayerId("a");
    const reconnectPlayers = [
      makePlayer({ id: "a", name: "Player a", isHuman: true, money: 1000, tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: "b", name: "Player b", isHuman: false, money: 800, tank: makeOnlineTank(1, 420) }),
      makePlayer({ id: "c", name: "Player c", isHuman: false, money: 800, tank: makeOnlineTank(2, 620) }),
    ];
    const ai1ActiveShot: ShotMessage = {
      type: "SHOT",
      shotId: 1,
      roundNumber: 1,
      shotNumberInRound: 1,
      eventSequence: 1,
      physicsSeed: 1,
      isFirstShotOfRound: true,
      ownerId: "b",
      slot: 1,
      actionId: "ai-shot-1",
      command: { angle: 135, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    };
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(reconnectPlayers, [ai1ActiveShot]),
      currentPlayerIndex: 1,
      roundEarningsByPlayer: { a: 0, b: 0, c: 0 },
      zeus: {
        type: "ZEUS_STATE",
        activeZeusId: null,
        currentPlayerIndex: 1,
        rotationSlots: [],
        deadSlots: [false, false, false],
        activeStrike: null,
        lastAppliedStrikeId: 0,
      },
    };

    engine.getTankManager().setPlayers(structuredClone(reconnectPlayers));
    for (const part of fragmentCombat(snapshot, "reconnect-ai-to-ai")) {
      receive(part);
    }

    // Both SHOT_EARNINGS_APPLIED and STATE_UPDATE (advancing to AI-2 at slot 2) arrive while AI-1's recovered shot is still replaying.
    receive({
      ...result([
        { playerId: "a", money: 1000 },
        { playerId: "b", money: 1000 },
        { playerId: "c", money: 800 },
      ]),
      economicRevision: 2,
      roundEarningsByPlayer: { a: 0, b: 200, c: 0 },
    });
    receive({
      type: "STATE_UPDATE", ...openingWeather,
      roundNumber: 1,
      eventSequence: 1,
      economicRevision: 2,
      currentPlayerIndex: 2,
      roundEnded: false,
      players: reconnectPlayers,
    });

    // Now finish the local replay of the recovered shot.
    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);

    const infoAfterUnlock = tm.getCurrentTurnInfo();
    expect(infoAfterUnlock?.playerId).toBe("c");
    expect(infoAfterUnlock?.isHuman).toBe(false);
    expect(infoAfterUnlock?.isCatchUp).toBe(false);
    expect(infoAfterUnlock?.isAwaitingServerTurn).toBe(false);
    expect(getHudWaitCauseKey(infoAfterUnlock, "online")).toBe("status_ai_waiting");
    expect(
      getTerrainCursor({
        gameMode: "online",
        gamePhase: "COMBAT",
        turnInfo: infoAfterUnlock,
        advisorView: { status: "idle" },
        winner: null,
      }),
    ).toBe("wait");
  });

  it("hides AI wait status until STATE_UPDATE confirms the next AI after active recovery replay", () => {
    const { engine, receive } = setup();
    const tm = engine.getTurnManager();
    tm.setLocalPlayerId("a");
    const reconnectPlayers = [
      makePlayer({ id: "a", name: "Player a", isHuman: true, money: 1000, tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: "b", name: "Player b", isHuman: false, money: 800, tank: makeOnlineTank(1, 420) }),
      makePlayer({ id: "c", name: "Player c", isHuman: false, money: 800, tank: makeOnlineTank(2, 620) }),
    ];
    const ai1ActiveShot: ShotMessage = {
      type: "SHOT",
      shotId: 1,
      roundNumber: 1,
      shotNumberInRound: 1,
      eventSequence: 1,
      physicsSeed: 1,
      isFirstShotOfRound: true,
      ownerId: "b",
      slot: 1,
      actionId: "ai-shot-1",
      command: { angle: 135, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    };
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(reconnectPlayers, [ai1ActiveShot]),
      currentPlayerIndex: 1,
      roundEarningsByPlayer: { a: 0, b: 0, c: 0 },
      zeus: {
        type: "ZEUS_STATE",
        activeZeusId: null,
        currentPlayerIndex: 1,
        rotationSlots: [],
        deadSlots: [false, false, false],
        activeStrike: null,
        lastAppliedStrikeId: 0,
      },
    };

    engine.getTankManager().setPlayers(structuredClone(reconnectPlayers));
    for (const part of fragmentCombat(snapshot, "reconnect-ai-to-ai-after-replay")) {
      receive(part);
    }

    // Finish local replay of AI-1 before SHOT_EARNINGS_APPLIED or STATE_UPDATE arrive.
    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);

    // 1. SHOT_EARNINGS_APPLIED arrives alone while the snapshot still points to AI-1 (slot 1).
    receive({
      ...result([
        { playerId: "a", money: 1000 },
        { playerId: "b", money: 1000 },
        { playerId: "c", money: 800 },
      ]),
      economicRevision: 2,
      roundEarningsByPlayer: { a: 0, b: 200, c: 0 },
    });

    const infoAfterEarnings = tm.getCurrentTurnInfo();
    expect(infoAfterEarnings?.playerId).toBe("b");
    expect(infoAfterEarnings?.isCatchUp).toBe(false);
    expect(infoAfterEarnings?.isAwaitingServerTurn).toBe(true);
    expect(getHudWaitCauseKey(infoAfterEarnings, "online")).toBeNull();
    expect(
      getTerrainCursor({
        gameMode: "online",
        gamePhase: "COMBAT",
        turnInfo: infoAfterEarnings,
        advisorView: { status: "idle" },
        winner: null,
      }),
    ).toBe("crosshair");

    // 2. Server STATE_UPDATE confirms AI-2 (slot 2) after the replay.
    receive({
      type: "STATE_UPDATE", ...openingWeather,
      roundNumber: 1,
      eventSequence: 1,
      economicRevision: 2,
      currentPlayerIndex: 2,
      roundEnded: false,
      players: reconnectPlayers,
    });

    const infoAfterStateUpdate = tm.getCurrentTurnInfo();
    expect(infoAfterStateUpdate?.playerId).toBe("c");
    expect(infoAfterStateUpdate?.isHuman).toBe(false);
    expect(infoAfterStateUpdate?.isCatchUp).toBe(false);
    expect(infoAfterStateUpdate?.isAwaitingServerTurn).toBe(false);
    expect(getHudWaitCauseKey(infoAfterStateUpdate, "online")).toBe("status_ai_waiting");
    expect(
      getTerrainCursor({
        gameMode: "online",
        gamePhase: "COMBAT",
        turnInfo: infoAfterStateUpdate,
        advisorView: { status: "idle" },
        winner: null,
      }),
    ).toBe("wait");
  });

  it("unlocks local human controls when human -> AI -> same human completes during catch-up and the intermediate STATE_UPDATE is dropped as stale", () => {
    const { engine, receive, send } = setup();
    const tm = engine.getTurnManager();
    tm.setLocalPlayerId("a");
    const syncTurnSpy = vi.spyOn(tm, "syncTurn");
    const reconnectPlayers = [
      makePlayer({ id: "a", name: "Player a", isHuman: true, money: 1000, tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: "b", name: "Player b", isHuman: false, money: 800, tank: makeOnlineTank(1, 620) }),
    ];
    const humanActiveShot = shot(1, 1, 1);
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(reconnectPlayers, [humanActiveShot]),
      currentPlayerIndex: 0,
    };

    for (const part of fragmentCombat(snapshot, "reconnect-human-ai-human")) {
      receive(part);
    }

    // While the local human's recovered shot #1 is still replaying, the server settles #1,
    // plays AI shot #2, and advances the turn back to slot 0 (human).
    receive({
      ...result([
        { playerId: "a", money: 1200 },
        { playerId: "b", money: 800 },
      ]),
      shotId: 1,
      economicRevision: 2,
    });
    receive({
      type: "STATE_UPDATE", ...openingWeather,
      roundNumber: 1,
      eventSequence: 1,
      economicRevision: 2,
      currentPlayerIndex: 1,
      roundEnded: false,
      players: reconnectPlayers,
    });
    receive({
      type: "SHOT",
      shotId: 2,
      roundNumber: 1,
      shotNumberInRound: 2,
      eventSequence: 2,
      physicsSeed: 2,
      isFirstShotOfRound: false,
      ownerId: "b",
      slot: 1,
      actionId: "ai-shot-2",
      command: { angle: 135, power: 50, weaponId: "MISSILE" },
      weather: makeGustV4Weather(),
      weatherCycle: 1,
    });
    receive({
      ...result([
        { playerId: "a", money: 1200 },
        { playerId: "b", money: 1000 },
      ]),
      shotId: 2,
      economicRevision: 3,
      roundEarningsByPlayer: { a: 200, b: 200 },
    });
    receive({
      type: "STATE_UPDATE", ...openingWeather,
      roundNumber: 1,
      eventSequence: 2,
      economicRevision: 3,
      currentPlayerIndex: 0,
      roundEnded: false,
      players: reconnectPlayers,
    });

    // Settle recovered human shot #1, triggering queued AI shot #2.
    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);

    // Settle AI shot #2, advancing processedEventSequence to 2 and flushing deferredControl.
    // The intermediate STATE_UPDATE (eventSequence: 1, slot: 1) is ignored as stale.
    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);

    expect(syncTurnSpy).toHaveBeenCalledTimes(1);
    expect(syncTurnSpy).toHaveBeenCalledWith(0, { eventSequence: 2 });

    const infoAfterCatchUp = tm.getCurrentTurnInfo();
    expect(infoAfterCatchUp?.playerId).toBe("a");
    expect(infoAfterCatchUp?.isCatchUp).toBe(false);
    expect(infoAfterCatchUp?.isAwaitingServerTurn).toBe(false);
    expect(infoAfterCatchUp?.isInputLocked).toBe(false);
    expect(tm.isAwaitingServerTurnAfterLocalShot()).toBe(false);
    expect(getHudWaitCauseKey(infoAfterCatchUp, "online")).toBeNull();
    expect(
      getTerrainCursor({
        gameMode: "online",
        gamePhase: "COMBAT",
        turnInfo: infoAfterCatchUp,
        advisorView: { status: "idle" },
        winner: null,
      }),
    ).toBe("crosshair");

    send.mockClear();
    expect(tm.tryFire()).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][0] as string)).toMatchObject({
      type: "FIRE",
    });
  });

  it("keeps local human controls locked while the snapshot repeats the initial shot without server advancement", () => {
    const { engine, receive, send } = setup();
    const tm = engine.getTurnManager();
    tm.setLocalPlayerId("a");
    const reconnectPlayers = [
      makePlayer({ id: "a", name: "Player a", isHuman: true, money: 1000, tank: makeOnlineTank(0, 120) }),
      makePlayer({ id: "b", name: "Player b", isHuman: false, money: 800, tank: makeOnlineTank(1, 620) }),
    ];
    const humanActiveShot = shot(1, 1, 1);
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(reconnectPlayers, [humanActiveShot]),
      currentPlayerIndex: 0,
    };

    for (const part of fragmentCombat(snapshot, "reconnect-human-repeats-shot")) {
      receive(part);
    }

    // Settle recovered shot #1 locally before server advancement arrives;
    // onIdle applies snapshotPending (slot 0, eventSequence 1).
    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);

    // SHOT_EARNINGS_APPLIED unlocks catchUpLocked, but server has not advanced the turn yet.
    receive({
      ...result([
        { playerId: "a", money: 1200 },
        { playerId: "b", money: 800 },
      ]),
      shotId: 1,
      economicRevision: 2,
    });

    send.mockClear();
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    expect(tm.getCurrentTurnInfo()?.isAwaitingServerTurn).toBe(true);
    expect(tm.isAwaitingServerTurnAfterLocalShot()).toBe(true);
    expect(tm.getCurrentTurnInfo()?.isInputLocked).toBe(true);
    expect(tm.tryFire()).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // A STATE_UPDATE repeating the initial turn at the same sequence must still keep controls locked.
    receive({
      type: "STATE_UPDATE", ...openingWeather,
      roundNumber: 1,
      eventSequence: 1,
      economicRevision: 2,
      currentPlayerIndex: 0,
      roundEnded: false,
      players: reconnectPlayers,
    });

    expect(tm.isAwaitingServerTurnAfterLocalShot()).toBe(true);
    expect(tm.getCurrentTurnInfo()?.isInputLocked).toBe(true);
    expect(tm.tryFire()).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // Once the server advances to AI slot 1, the local shot wait clears.
    receive({
      type: "STATE_UPDATE", ...openingWeather,
      roundNumber: 1,
      eventSequence: 1,
      economicRevision: 2,
      currentPlayerIndex: 1,
      roundEnded: false,
      players: reconnectPlayers,
    });

    const infoOnAiTurn = tm.getCurrentTurnInfo();
    expect(tm.isAwaitingServerTurnAfterLocalShot()).toBe(false);
    expect(infoOnAiTurn?.playerId).toBe("b");
    expect(infoOnAiTurn?.isAwaitingServerTurn).toBe(false);
    expect(getHudWaitCauseKey(infoOnAiTurn, "online")).toBe("status_ai_waiting");
  });

  it("catches a contradictory future-round Zeus result arriving during catch-up even when nextRound is buffered", () => {
    const { engine, players, opts, deliver, receive, dispatch } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    mockAppliedShopFinish(engine, opts);

    // Keep round 1 busy so SHOP_FINISH buffers nextRound = 2.
    receive(shot(1));
    receive(shopFinish(players));

    // A replacement batch for round 1 starts while nextRound = 2 is still active.
    const snapshot = relaySnapshot(structuredClone(players), [shot(1)]);
    const parts = fragmentCombat(snapshot, "zeus-during-next-round");
    for (const part of parts.slice(0, -1)) receive(part);

    const strike = { roundNumber: 1, afterShotId: 1, strikeId: 7, zeusId: "a", targetId: "b" };
    receive({ type: "ZEUS_STRIKE", ...strike, eventSequence: 2, resolveAt: Date.now() + 700 });
    // Contradictory result claiming round 2 must enter liveBuffered and fail validatedLiveSuffix, not nextRound.
    receive({
      type: "ZEUS_STRIKE_APPLIED", ...strike, roundNumber: 2, eventSequence: 3, nextPlayerIndex: null,
      economicRevision: 2, roundEarningsByPlayer: { a: 100, b: 0 }, award: { playerId: "a", amount: 100 },
      balances: [{ playerId: "a", money: 1100 }], deadSlots: [false, true],
      roundOutcome: { isRoundEnd: true, isDraw: false, roundWinnerId: "a" },
      weather: makeGustV4Weather(), weatherCycle: 1,
    });

    deliver(parts.at(-1)!);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
  });

  it("releases activeServerShotId and restores advisor availability when canResumeShot receives SHOT_EARNINGS_APPLIED in liveBuffered", () => {
    const advisor = new OnlineAdvisorClient("a");
    const { engine, players, receive, handle, opts } = setup(advisor);
    const tm = engine.getTurnManager();
    engine.setLocalMatch(false);
    engine.reconstructCombat(makeRoundMap(), players);
    tm.setLocalPlayerId("a");
    tm.unlockAfterCatchUp();

    receive({ type: "ADVISOR_STATE", roundNumber: 1, turnId: 1, tokens: 2, purchasedThisVisit: 0, nextRequestNumber: 1 });
    receive(shot(1));
    // Shot #1 settles locally before its economic receipt arrives, leaving activeServerShotId = 1
    // and its resolved preview awaiting authority confirmation.
    opts.pendingShotPreviewsRef.current.set(1, preview(1));
    engine.getPhysicsEngine().clear(false);
    Reflect.set(tm, "awaitingTankStabilization", true);
    tm.update(0.016);
    expect(handle.activeServerShotId()).toBe(1);
    expect(advisor.available()).toBe(false);

    // Authority transfers to local slot on reconnect (canResumeShot path), while receipt arrives during catch-up.
    opts.authorityEpochRef.current = 1;
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(structuredClone(players), [shot(1)]),
      economicRevision: 0,
      authoritySlot: 0,
      authorityEpoch: 2,
    };
    const parts = fragmentCombat(snapshot, "resume-settled-receipt");
    for (const part of parts.slice(0, -1)) receive(part);
    receive({
      ...result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]),
      shotId: 1,
      economicRevision: 2,
    });
    receive(parts.at(-1)!);

    expect(handle.activeServerShotId()).toBeNull();
    expect(advisor.available()).toBe(true);
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
  });

  it("rejects an old combat round snapshot before mutating advisor state", () => {
    const advisor = new OnlineAdvisorClient("a");
    const { players, opts, deliver, dispatch } = setup(advisor);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const setFreeAdvisor = vi.spyOn(advisor, "setFreeAdvisor");
    const reconcile = vi.spyOn(advisor, "reconcile");

    opts.currentMancheRef.current = 2;
    opts.gamePhaseRef.current = "COMBAT";
    const oldSnapshot: CombatSnapshot = {
      ...relaySnapshot(structuredClone(players), [shot(1)]),
      roundNumber: 1,
      freeAdvisor: true,
    };
    for (const part of fragmentCombat(oldSnapshot, "old-round")) deliver(part);

    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(setFreeAdvisor).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("rejects overflowing combat buffers during catch-up", () => {
    const { engine, players, deliver, receive, dispatch } = setup();
    const tm = engine.getTurnManager();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const snapshot = relaySnapshot(structuredClone(players), [shot(1)]);
    const parts = fragmentCombat(snapshot, "overflow-batch");
    for (const part of parts.slice(0, -1)) receive(part);

    for (let i = 0; i < MAX_BUFFERED_COMBAT_MESSAGES; i++) {
      receive({ ...shot(2 + i, 1, 2 + i), eventSequence: 2 + i });
    }
    expect(dispatch).not.toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });

    deliver({ ...shot(2 + MAX_BUFFERED_COMBAT_MESSAGES, 1, 2 + MAX_BUFFERED_COMBAT_MESSAGES), eventSequence: 2 + MAX_BUFFERED_COMBAT_MESSAGES });
    expect(error).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: "Combat buffer overflow" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(tm.tryFire()).toBe(false);
  });

  it("invalidates simulation, clears pending messages, and disconnects advisor on NEW_GAME_REQUIRED", () => {
    const advisor = new OnlineAdvisorClient("a");
    const { engine, players, opts, handle, deliver, receive, dispatch, send } = setup(advisor);
    const invalidate = vi.spyOn(engine, "invalidateCombatSimulation");
    const disconnect = vi.spyOn(advisor, "disconnect");

    // Start a catch-up batch and queue an outbound message while disconnected before NEW_GAME_REQUIRED.
    const [begin] = fragmentCombat(relaySnapshot(structuredClone(players), [shot(1)]), "halted-batch");
    receive(begin);
    expect(handle.isReceivingCatchUp()).toBe(true);

    const openWs = opts.gameWsRef.current!;
    Object.assign(openWs, { readyState: 0 });
    handle.send({ type: "SHOT_SETTLED", shotId: 1 });
    opts.advisor?.reconcile(1, engine.getTankManager().getPlayers());

    deliver({ type: "ROUND_PREPARATION_FAILED", roundNumber: 1, reason: "NEW_GAME_REQUIRED" });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(handle.isReceivingCatchUp()).toBe(false);
    expect(handle.activeServerShotId()).toBeNull();
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: null });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_ROUND_PREPARATION_ERROR", reason: "NEW_GAME_REQUIRED" });

    send.mockClear();
    Object.assign(openWs, { readyState: WebSocket.OPEN });
    openWs.onopen?.call(openWs, {} as Event);
    expect(send).not.toHaveBeenCalledWith(expect.stringContaining('"SHOT_SETTLED"'));
  });

  it("rejects overflowing deferredControl buffers during an active replay", () => {
    const { engine, players, deliver, receive, dispatch } = setup();
    const tm = engine.getTurnManager();
    engine.setLocalMatch(false);
    engine.reconstructCombat(makeRoundMap(), players);
    tm.unlockAfterCatchUp();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});

    receive(shot(1));
    for (let i = 0; i < MAX_BUFFERED_COMBAT_MESSAGES; i++) {
      receive({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 1, eventSequence: 1, currentPlayerIndex: 0, roundEnded: false });
    }
    expect(dispatch).not.toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });

    deliver({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 1, eventSequence: 1, currentPlayerIndex: 0, roundEnded: false });
    expect(error).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: "Combat buffer overflow" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
  });

  it.each(["STATE_UPDATE", "ZEUS_STATE"] as const)("rejects inconsistent %s weather before changing the roster or revision", type => {
    const { engine, players, receive, deliver, dispatch } = setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const snapshot = { ...relaySnapshot(players, [shot(1)]), economicRevision: 0,
      activeShot: null, activeShotId: null, events: [] };
    for (const part of fragmentCombat(snapshot, "opening")) receive(part);
    const roster = structuredClone(players);
    roster[0].money = 1990;
    roster[0].inventory.GRENADE = 27;
    const control = type === "STATE_UPDATE"
      ? { type, roundEnded: false, economicRevision: 1, players: roster }
      : { ...snapshot.zeus, activeZeusId: "b", deadSlots: [true, false] };
    deliver({ ...control, roundNumber: 1, eventSequence: 0, currentPlayerIndex: 1,
      weather: makeGustV4Weather({ baseSpeed: 18 }), weatherCycle: 1 });
    expect(error).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: "Invalid combat weather" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    const tm = engine.getTurnManager();
    expect(tm.getCurrentTurnInfo()).toMatchObject({ playerId: "a", isCatchUp: true });
    const expectUnchanged = () => {
      expect(engine.getActiveZeusId()).toBeNull();
      expect(engine.getTankManager().getPlayers()[0]).toMatchObject({
        money: 1000, inventory: { GRENADE: 3 }, tank: { health: 100, isDead: false },
      });
    };
    expectUnchanged();
    dispatch.mockClear();
    for (const part of fragmentCombat(snapshot, "repair")) receive(part);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    expectUnchanged();
    // The first legitimate payment at revision 1 must still be accepted.
    receive(shot(1));
    receive(result([{ playerId: "a", money: 1200 }]));
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
  });

  it("ignores stale opening weather and revision before a valid payment", () => {
    const { engine, players, receive } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const snapshot = { ...relaySnapshot(players, [shot(1)]), economicRevision: 0 };
    for (const part of fragmentCombat(snapshot, "active")) receive(part);
    tm.onAuthoritativeShotSettled?.(1, "ACTIVE_RECOVERY");
    receive({ type: "STATE_UPDATE", roundNumber: 1, eventSequence: 0, economicRevision: 5,
      currentPlayerIndex: 0, roundEnded: false, players, weather: makeGustV4Weather({ baseSpeed: 18 }), weatherCycle: 1 });
    receive(result([{ playerId: "a", money: 1200 }]));
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1200);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it.each(["STATE_UPDATE", "ZEUS_STATE"] as const)("never grants the next turn on a standalone %s without cycle weather", type => {
    const { engine, players, receive } = setup();
    const tm = engine.getTurnManager();
    tm.setLocalPlayerId("a");
    const snapshot = { ...relaySnapshot(players, [shot(1)]), currentPlayerIndex: 1,
      activeShot: null, activeShotId: null, events: [] };
    for (const part of fragmentCombat(snapshot, "turn-weather")) receive(part);
    const control = type === "STATE_UPDATE" ? { type, roundEnded: false } : snapshot.zeus;
    const turn = { ...control, currentPlayerIndex: 0, roundNumber: 1, eventSequence: 0 };
    receive(turn);
    expect(tm.getCurrentTurnInfo()?.playerId).toBe("b");
    expect(tm.captureAdvisorState()).toBeNull();
    expect(tm.tryFire()).toBe(false);
    const weather = makeGustV4Weather({ gustSpeed: 135 });
    receive({ ...turn, weather, weatherCycle: 2 });
    expect(tm.getCurrentTurnInfo()?.playerId).toBe("a");
    expect(engine.getWeather()).toEqual(weather);
    expect(tm.captureAdvisorState()).not.toBeNull();
  });

  it.each([NaN, 1.5, Number.MAX_SAFE_INTEGER + 1])("ignores unsafe weather cycle %s before applying a turn", weatherCycle => {
    const { engine, players, deliverRaw } = setup();
    engine.reconstructCombat(makeRoundMap(), players);
    const message = { type: "STATE_UPDATE", currentPlayerIndex: 1, roundEnded: false,
      weather: makeGustV4Weather({ gustSpeed: 75 }), weatherCycle };
    expect(isStrictOnlineMessage(message)).toBe(false);
    deliverRaw(JSON.stringify(message));
    expect(engine.getWeather()).toEqual(makeGustV4Weather());
    expect(engine.getTurnManager().getCurrentTurnInfo()?.playerId).toBe("a");
  });

  it("waits for the regular turn after recovering a Zeus appointment before announcing the gust", () => {
    const { engine, players, opts, receive } = setup();
    const announceOnlineGust = vi.fn();
    Object.assign(opts, { announceOnlineGust });
    const snapshot = relaySnapshot(players, [shot(1)]);
    const zeus = { ...snapshot.zeus, activeZeusId: "a", rotationSlots: [0, 1] };
    for (const part of fragmentCombat({
      ...snapshot, zeus, activeShot: null, activeShotId: null,
      events: [{ type: "ZEUS_APPOINTED", roundNumber: 1, eventSequence: 1, afterShotId: 0,
        appointmentId: 1, zeusId: "a", zeusSlot: 0, rotationSlots: [0, 1] }],
    }, "recover-zeus-turn")) receive(part);
    expect(engine.getTurnManager().getCurrentTurnInfo()?.isSpecialTurn).toBe(true);
    expect(announceOnlineGust).not.toHaveBeenCalled();

    receive({ ...zeus, ...openingWeather, currentPlayerIndex: 1 });
    expect(announceOnlineGust).toHaveBeenCalledExactlyOnceWith(1, 1, snapshot.weather);
  });

  it.each([
    { source: "snapshot", withSuffix: false, cycle: 1, gust: 0 },
    { source: "snapshot", withSuffix: false, cycle: 2, gust: 95 },
    { source: "suffix", withSuffix: true, cycle: 2, gust: 80 },
    { source: "suffix", withSuffix: true, cycle: 3, gust: 95 },
  ])("rejects live cycle $cycle gust $gust contradicting the $source before replay settles", ({ withSuffix, cycle, gust }) => {
    const { engine, players, receive, deliver, dispatch } = setup();
    const tm = engine.getTurnManager();
    const replay = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(players, [shot(1)]), activeShot: null, activeShotId: null,
      weather: makeGustV4Weather({ gustSpeed: 80 }), weatherCycle: 2,
    };
    const parts = fragmentCombat(snapshot, "weather-replay");
    for (const part of parts.slice(0, -1)) receive(part);
    if (withSuffix) receive({ ...shot(2), weatherCycle: 3, weather: makeGustV4Weather({ gustSpeed: -170 }) });
    receive(parts.at(-1)!);
    expect(engine.getWeather()).toEqual(shot(1).weather);
    expect(replay).toHaveBeenCalledTimes(1);

    deliver({ ...shot(withSuffix ? 3 : 2), weatherCycle: cycle, weather: makeGustV4Weather({ gustSpeed: gust }) });
    expect(error).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: "Invalid combat weather" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(replay).toHaveBeenCalledTimes(1);
  });

  it("accepts live weather matching the buffered suffix without changing a historical shot in flight", () => {
    const { engine, players, receive } = setup();
    const tm = engine.getTurnManager();
    const winds: number[] = [];
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => { winds.push(engine.getWeather()!.gustSpeed); });
    const parts = fragmentCombat({
      ...relaySnapshot(players, [shot(1)]), activeShot: null, activeShotId: null,
      weather: makeGustV4Weather({ gustSpeed: 80 }), weatherCycle: 2,
    }, "matching-suffix");
    const weather = makeGustV4Weather({ gustSpeed: -170 });
    for (const part of parts.slice(0, -1)) receive(part);
    receive({ ...shot(2), weather, weatherCycle: 3 });
    receive(parts.at(-1)!);
    receive({ ...shot(3), weather, weatherCycle: 3 });
    expect(winds).toEqual([0]);
    expect(engine.getWeather()).toEqual(shot(1).weather);
    tm.onAuthoritativeShotSettled?.(1, "CATCH_UP");
    tm.onAuthoritativeShotSettled?.(2, "LIVE_REMOTE");
    expect(winds).toEqual([0, -170, -170]);
  });

  it("ignores an identical old Zeus result after a cycle change but rejects a conflicting copy", () => {
    const { engine, players, receive, deliver, dispatch } = setup(undefined, false, undefined, 2);
    const applied = vi.spyOn(engine, "applyRemoteZeusStrikeResult");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const strike = { roundNumber: 1, afterShotId: 0, strikeId: 1, zeusId: "a", targetId: "b" };
    const payment = {
      type: "ZEUS_STRIKE_APPLIED" as const, ...strike, eventSequence: 2, nextPlayerIndex: 2,
      economicRevision: 2, roundEarningsByPlayer: { a: 100, b: 0, c: 0 }, award: { playerId: "a", amount: 100 },
      balances: [{ playerId: "a", money: 1100 }], deadSlots: [false, true, false],
      roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
      weather: makeGustV4Weather(), weatherCycle: 1,
    };
    const weather = makeGustV4Weather({ gustSpeed: 150 });
    for (const part of fragmentCombat({
      ...relaySnapshot(players, [shot(1)]), activeShot: null, activeShotId: null, currentPlayerIndex: 2,
      events: [{ type: "ZEUS_STRIKE", ...strike, eventSequence: 1, resolveAt: Date.now() + 700 }, payment],
      economicRevision: 2, roundEarningsByPlayer: payment.roundEarningsByPlayer, weather, weatherCycle: 2,
    }, "delayed-zeus")) receive(part);
    vi.advanceTimersByTime(700);
    expect(engine.getWeather()).toEqual(weather);
    receive(payment);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(engine.getWeather()).toEqual(weather);

    deliver({ ...payment, targetId: "c" });
    expect(error).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: "Contradictory combat event" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
  });

  it.each(["STATE_UPDATE", "ZEUS_STATE"] as const)("uses deferred %s weather to validate the next shot before firing", type => {
    const { engine, players, receive, deliver, dispatch } = setup();
    const tm = engine.getTurnManager();
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const snapshot = relaySnapshot(players, [shot(1)]);
    engine.reconstructCombat(snapshot.map, players);
    receive(shot(1));
    const weather = makeGustV4Weather({ gustSpeed: 120 });
    const control = type === "STATE_UPDATE" ? { type, roundEnded: false } : snapshot.zeus;
    receive({ ...control, roundNumber: 1, eventSequence: 1, currentPlayerIndex: 1, weather, weatherCycle: 2 });
    expect(engine.getWeather()).toEqual(shot(1).weather);
    deliver({ ...shot(2), ownerId: "b", slot: 1 });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    expect(fire).toHaveBeenCalledTimes(1);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
  });

  it.each(["STATE_UPDATE", "ZEUS_STATE"] as const)("validates buffered %s weather before a catch-up can change the scene or pay a shot", type => {
    const { engine, players, receive, deliver, dispatch } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reconstruct = vi.spyOn(engine, "reconstructCombat");
    const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
    const snapshot = { ...relaySnapshot(players, [shot(1)]), activeShot: null, activeShotId: null };
    const parts = fragmentCombat(snapshot, "buffered-weather");
    for (const part of parts.slice(0, -1)) receive(part);
    const control = type === "STATE_UPDATE" ? { type, roundEnded: false, economicRevision: 1 } : snapshot.zeus;
    receive({ ...control, roundNumber: 1, eventSequence: 1, currentPlayerIndex: 1,
      weather: makeGustV4Weather({ gustSpeed: 120 }), weatherCycle: 2 });
    receive({ ...shot(2), ownerId: "b", slot: 1, weatherCycle: 2, weather: makeGustV4Weather({ gustSpeed: -120 }) });
    receive({ ...result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]), shotId: 2, economicRevision: 2 });
    deliver(parts.at(-1)!);
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(reconstruct).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each(["STATE_UPDATE", "ZEUS_STATE"] as const)("keeps the latest buffered %s through replay and ignores older controls", type => {
    const { engine, players, receive } = setup();
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    const snapshot = { ...relaySnapshot(players, [shot(1)]), activeShot: null, activeShotId: null };
    const parts = fragmentCombat(snapshot, "buffered-turn");
    for (const part of parts.slice(0, -1)) receive(part);
    const control = type === "STATE_UPDATE" ? { type, roundEnded: false, economicRevision: 1 } : snapshot.zeus;
    const weather = makeGustV4Weather({ gustSpeed: 120 });
    const next = { ...control, roundNumber: 1, eventSequence: 2, currentPlayerIndex: 1, weather, weatherCycle: 2 };
    const stale = { ...next, eventSequence: 1, currentPlayerIndex: 0, weather: snapshot.weather, weatherCycle: 1 };
    receive(shot(2));
    receive(next);
    receive(stale);
    receive(parts.at(-1)!);
    receive(stale);
    receive({ ...stale, roundNumber: 2, eventSequence: 2 });
    tm.onAuthoritativeShotSettled?.(1, "CATCH_UP");
    expect(engine.getWeather()).toEqual(snapshot.weather);
    tm.onAuthoritativeShotSettled?.(2, "LIVE_REMOTE");
    expect(engine.getWeather()).toEqual(weather);
    expect(tm.getCurrentTurnInfo()?.playerId).toBe("b");
  });

  it.each([true, false])("checks duplicates of the catch-up prefix before reconstructing (same weather: %s)", identical => {
    const { engine, players, receive, deliver, dispatch } = setup();
    const fire = vi.spyOn(engine.getTurnManager(), "executeRemoteFire").mockImplementation(() => {});
    const reconstruct = vi.spyOn(engine, "reconstructCombat");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const snapshot = { ...relaySnapshot(players, [shot(1)]), activeShot: null, activeShotId: null,
      weatherCycle: 2, weather: makeGustV4Weather({ gustSpeed: 130 }) };
    const parts = fragmentCombat(snapshot, "prefix-duplicate");
    for (const part of parts.slice(0, -1)) receive(part);
    receive(identical ? shot(1) : { ...shot(1), weather: makeGustV4Weather({ baseSpeed: 12 }) });
    if (identical) {
      receive(parts.at(-1)!);
      expect(fire).toHaveBeenCalledTimes(1);
    } else {
      deliver(parts.at(-1)!);
      expect(error).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: "Contradictory combat event" }));
      expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
      expect(reconstruct).not.toHaveBeenCalled();
      expect(fire).not.toHaveBeenCalled();
    }
  });

  it("blocks payments and turn changes after a SHOT with missing weather until a valid catch-up", () => {
    const { engine, players, deliverRaw, deliver, dispatch, receive } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    engine.reconstructCombat(makeRoundMap(), players);
    const tm = engine.getTurnManager();
    const confirm = vi.spyOn(engine, "confirmOnlineShotDamage");
    const fire = vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    deliverRaw(JSON.stringify({ ...shot(1), weather: undefined }));
    deliver(result([{ playerId: "a", money: 1200 }, { playerId: "b", money: 800 }]));
    deliver({ type: "STATE_UPDATE", ...openingWeather, roundNumber: 1, eventSequence: 1, currentPlayerIndex: 1, roundEnded: false });
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(confirm).not.toHaveBeenCalled();
    expect(tm.getCurrentTurnInfo()).toMatchObject({ playerId: "a", isCatchUp: true });
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
    dispatch.mockClear();
    const snapshot = { ...relaySnapshot(players, [shot(1)]), activeShot: null, activeShotId: null, currentPlayerIndex: 1 };
    for (const part of fragmentCombat(snapshot, "repair-missing-weather")) receive(part);
    expect(fire).toHaveBeenCalledTimes(1);
    tm.onAuthoritativeShotSettled?.(1, "CATCH_UP");
    expect(tm.getCurrentTurnInfo()).toMatchObject({ playerId: "b", isCatchUp: false });
  });

  it("handles a lagging client receiving a cycle change mid-flight and executes back-to-back multi-cycle shots with each shot's weather", () => {
    const { engine, players, opts, receive } = setup();
    const w1 = makeGustV4Weather({ baseSpeed: 12, gustSpeed: -160, referenceY: 300 });
    const w2 = makeGustV4Weather({ baseSpeed: 12, gustSpeed: 190, referenceY: 300 });
    const announceOnlineGust = vi.fn();
    Object.assign(opts, { announceOnlineGust });
    const tm = engine.getTurnManager();

    // Synchronize on round 1 cycle 1 first
    const openSnap: CombatSnapshot = {
      ...relaySnapshot(structuredClone(players), [shot(1, 1, 1)]),
      map: makeRoundMap(1, 300, w1),
      weather: w1,
      weatherCycle: 1,
      events: [],
      activeShotId: null,
      activeShot: null,
    };
    for (const part of fragmentCombat(openSnap, "lag-open")) receive(part);
    expect(announceOnlineGust).toHaveBeenCalledTimes(1);
    expect(announceOnlineGust).toHaveBeenLastCalledWith(1, 1, w1);
    announceOnlineGust.mockClear();

    const appliedWeathers: number[] = [];
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {
      appliedWeathers.push(engine.getWeather()?.gustSpeed ?? NaN);
    });

    // Shot 1 starts with cycle 1 weather
    receive({ ...shot(1, 1, 1), weather: w1, weatherCycle: 1 });
    expect(appliedWeathers).toEqual([-160]);
    expect(announceOnlineGust).not.toHaveBeenCalled();

    // While shot 1 is still in flight locally, server advances to cycle 2 and queues shot 2
    receive({
      type: "STATE_UPDATE", roundNumber: 1, eventSequence: 1, economicRevision: 1,
      currentPlayerIndex: 1, roundEnded: false, players, weather: w2, weatherCycle: 2,
    });
    // Weather must NOT change on the engine while shot 1 is still in flight (control is deferred)
    expect(engine.getWeather()?.gustSpeed).toBe(-160);

    receive({ ...shot(2, 1, 2), ownerId: "b", slot: 1, weather: w2, weatherCycle: 2 });
    // Still queued behind shot 1
    expect(appliedWeathers).toEqual([-160]);

    // Settle shot 1 -> shot 2 immediately starts with w2 (no premature banner between queued shots)
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    expect(appliedWeathers).toEqual([-160, 190]);
    expect(engine.getWeather()).toEqual(w2);
    expect(announceOnlineGust).not.toHaveBeenCalled();

    // Settle shot 2 -> pay receipt & idle, announces only cycle 2 (never skipped cycle 1)
    tm.onAuthoritativeShotSettled?.(2, "LIVE_REMOTE");
    receive({
      ...result([{ playerId: "a", money: 1000 }, { playerId: "b", money: 800 }]),
      shotId: 2,
      economicRevision: 2,
    });
    receive({
      type: "STATE_UPDATE", roundNumber: 1, eventSequence: 2, economicRevision: 2,
      currentPlayerIndex: 0, roundEnded: false, players, weather: w2, weatherCycle: 2,
    });
    expect(announceOnlineGust).toHaveBeenCalledWith(1, 2, w2);
  });

  it("never announces skipped cycles during catch-up and only announces the final active cycle once caught up", () => {
    const { engine, players, opts, receive } = setup();
    const w1 = makeGustV4Weather({ baseSpeed: 10, gustSpeed: -100, referenceY: 300 });
    const w2 = makeGustV4Weather({ baseSpeed: 10, gustSpeed: 0, referenceY: 300 });
    const w3 = makeGustV4Weather({ baseSpeed: 10, gustSpeed: 210, referenceY: 300 });
    const announceOnlineGust = vi.fn();
    Object.assign(opts, { announceOnlineGust });
    const tm = engine.getTurnManager();
    vi.spyOn(tm, "executeRemoteFire").mockImplementation((_cmd, options) => {
      if (options?.identity?.shotId !== undefined && options.mode) {
        tm.onAuthoritativeShotSettled?.(options.identity.shotId, options.mode);
      }
    });

    const snap: CombatSnapshot = {
      ...relaySnapshot(structuredClone(players), [
        { ...shot(1, 1, 1), weather: w1, weatherCycle: 1 },
        { ...shot(2, 1, 2), ownerId: "b", slot: 1, weather: w2, weatherCycle: 2 },
      ]),
      map: makeRoundMap(1, 300, w1),
      weather: w3,
      weatherCycle: 3,
      activeShotId: null,
      activeShot: null,
    };

    for (const part of fragmentCombat(snap, "skip-cycles")) {
      receive(part);
    }

    expect(announceOnlineGust).toHaveBeenCalledTimes(1);
    expect(announceOnlineGust).toHaveBeenCalledWith(1, 3, w3);
    expect(engine.getWeather()).toEqual(w3);
  });

  it.each([
    { kind: "identical", power: 50, error: null },
    { kind: "contradictory", power: 60, error: "Contradictory combat event" },
  ])("handles a delayed $kind SHOT acknowledgement from the previous weather cycle", ({ power, error }) => {
    const { engine, players, deliver, receive, dispatch } = setup();
    const w1 = makeGustV4Weather({ gustSpeed: -100, referenceY: 300 });
    const w2 = makeGustV4Weather({ gustSpeed: 210, referenceY: 300 });
    const firstShot = { ...shot(1), weather: w1 };
    const secondShot = { ...shot(2), ownerId: "b", slot: 1, weather: w1 };
    const tm = engine.getTurnManager();
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const replay = vi.spyOn(tm, "executeRemoteFire").mockImplementation((_command, options) => {
      if (options?.identity?.shotId !== undefined && options.mode) {
        tm.onAuthoritativeShotSettled?.(options.identity.shotId, options.mode);
      }
    });
    const snapshot: CombatSnapshot = {
      ...relaySnapshot(players, [firstShot, secondShot]),
      map: makeRoundMap(1, 300, w1),
      weather: w2,
      weatherCycle: 2,
      activeShotId: null,
      activeShot: null,
    };
    for (const part of fragmentCombat(snapshot, "delayed-shot")) receive(part);
    expect(engine.getWeather()).toEqual(w2);
    expect(replay).toHaveBeenCalledTimes(2);
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    dispatch.mockClear();

    deliver({ ...firstShot, command: { ...firstShot.command, power } });

    expect(replay).toHaveBeenCalledTimes(2);
    expect(engine.getWeather()).toEqual(w2);
    const invalid = { type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" };
    if (error) {
      expect(logError).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: error }));
      expect(dispatch).toHaveBeenCalledWith(invalid);
      expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    } else {
      expect(dispatch).not.toHaveBeenCalledWith(invalid);
      expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
      receive({ ...shot(3), weather: w2, weatherCycle: 2 });
      expect(replay).toHaveBeenCalledTimes(3);
    }
  });

  it("refreshes the online advisor when weather changes on ZEUS_STRIKE_APPLIED and ZEUS_STATE", () => {
    const advisor = new OnlineAdvisorClient("a");
    const { engine, players, opts, receive } = setup(advisor);
    const w1 = makeGustV4Weather({ baseSpeed: 15, gustSpeed: -80, referenceY: 300 });
    const w2 = makeGustV4Weather({ baseSpeed: 15, gustSpeed: 140, referenceY: 300 });
    const refreshAdvisor = vi.fn();
    Object.assign(opts, { refreshAdvisor });
    engine.reconstructCombat(makeRoundMap(1, 300, w1), players);
    engine.getTurnManager().unlockAfterCatchUp();

    refreshAdvisor.mockClear();
    receive({
      type: "ZEUS_STATE",
      activeZeusId: null,
      currentPlayerIndex: 0,
      rotationSlots: [0, 1],
      deadSlots: [false, false],
      activeStrike: null,
      lastAppliedStrikeId: 0,
      weather: w2,
      weatherCycle: 2,
    });
    expect(engine.getWeather()).toEqual(w2);
    expect(refreshAdvisor).toHaveBeenCalled();
  });

  it("rejects a buffered future-sequence STATE_UPDATE with invalid weather before applying round earnings", () => {
    const { engine, players, opts, receive, dispatch } = setup();
    mockAppliedShopFinish(engine, opts);
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const w1 = makeGustV4Weather({ baseSpeed: 10, gustSpeed: 80, referenceY: 300 });
    const round2Map = makeRoundMap(2, 300, w1);
    const round2Shot: ShotMessage = {
      ...shot(1, 2, 1),
      weather: w1,
      weatherCycle: 1,
    };
    const round2Receipt: ShotEarningsAppliedMessage = {
      ...result([{ playerId: "a", money: 1500 }, { playerId: "b", money: 700 }]),
      shotId: 1,
      economicRevision: 5,
    };
    const invalidFutureControl = {
      type: "STATE_UPDATE",
      roundNumber: 2,
      eventSequence: 2,
      economicRevision: 5,
      currentPlayerIndex: 1,
      roundEnded: false,
      weather: makeGustV4Weather({ baseSpeed: -20, gustSpeed: 80, referenceY: 300 }),
      weatherCycle: 1,
    };

    const finish: ShopFinishMessage = {
      type: "SHOP_FINISH",
      shopEpoch: 1,
      completedRoundNumber: 1,
      nextRoundNumber: 2,
      players,
      map: round2Map,
    };
    // Queue a shot in round 1 so SHOP_FINISH stays deferred while round 2 messages buffer.
    vi.spyOn(engine.getTurnManager(), "executeRemoteFire").mockImplementation(() => {});
    receive(shot(1, 1, 1));
    receive(finish);
    receive(round2Shot);
    receive(round2Receipt);
    receive(invalidFutureControl);

    // Finish round 1 to drain SHOP_FINISH and call startNextRoundJournal(2).
    engine.getTurnManager().onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");

    expect(logError).toHaveBeenCalledWith("[Game] invalid WS message", expect.objectContaining({ message: "Invalid combat weather" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
    expect(engine.getTankManager().getPlayers()[0].money).toBe(1000);
  });

  it("locks controls if REQUEST_GAME_START fails to send and clears awaitingCatchUpResponse on close", () => {
    class MockReconnectSocket {
      static readonly OPEN = 1;
      static readonly CONNECTING = 0;
      readyState = MockReconnectSocket.OPEN;
      send = vi.fn();
      close = vi.fn();
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
    }
    vi.stubGlobal("WebSocket", MockReconnectSocket);
    const { engine, opts, handle, send, receive, players } = setup();
    mockAppliedShopFinish(engine, opts);
    const tm = engine.getTurnManager();
    const clearGustAnnouncement = vi.fn();
    Object.assign(opts, { clearGustAnnouncement });
    const ws = opts.gameWsRef.current!;
    const closeSpy = vi.spyOn(ws, "close");
    send.mockImplementationOnce(() => {
      throw new Error("socket send failed");
    });

    handle.send({
      type: "REQUEST_GAME_START",
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 1,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: 0,
    });

    expect(clearGustAnnouncement).toHaveBeenCalledWith("catch-up");
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Closing the socket resets awaitingCatchUpResponse so settling the next round's shot unlocks cleanly.
    ws.onclose?.call(ws, { code: 1006, reason: "" } as CloseEvent);
    vi.advanceTimersByTime(2_000);
    expect(opts.gameWsRef.current).not.toBeNull();
    expect(opts.gameWsRef.current).not.toBe(ws);
    vi.spyOn(tm, "executeRemoteFire").mockImplementation(() => {});
    receive(shopFinish(players, 1, 2));
    receive(shot(1, 2, 1));
    tm.onAuthoritativeShotSettled?.(1, "LIVE_LOCAL");
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
  });

  it("clears gust announcement banner and lock timers on NEW_GAME_REQUIRED", () => {
    const { opts, receive } = setup();
    const clearGustAnnouncement = vi.fn();
    Object.assign(opts, { clearGustAnnouncement });

    receive({
      type: "ROUND_PREPARATION_FAILED",
      reason: "NEW_GAME_REQUIRED",
      roundNumber: 1,
    });

    expect(clearGustAnnouncement).toHaveBeenCalledWith();
  });

  it("restores synchronization, unlocks controls, and announces the new cycle if an oldBatch COMBAT_CATCH_UP_BEGIN arrives after transitioning to COMBAT", () => {
    const { engine, players, opts, handle, receive } = setup();
    mockAppliedShopFinish(engine, opts);
    const tm = engine.getTurnManager();
    const announceOnlineGust = vi.fn();
    const refreshAdvisor = vi.fn();
    Object.assign(opts, { announceOnlineGust, refreshAdvisor });

    // Request catch-up while still in round 1 combat.
    handle.send({
      type: "REQUEST_GAME_START",
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 1,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: 0,
    });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);

    // Transition to round 2 completes before the old round-1 catch-up begins.
    const round2Weather = makeGustV4Weather({ baseSpeed: 10, gustSpeed: 150, referenceY: 300 });
    const round2Map = makeRoundMap(2, 300, round2Weather);
    opts.lastCompletedRoundNumberRef.current = 1;
    receive({
      type: "SHOP_FINISH",
      shopEpoch: 1,
      completedRoundNumber: 1,
      nextRoundNumber: 2,
      players,
      map: round2Map,
    });
    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(announceOnlineGust).not.toHaveBeenCalled();
    refreshAdvisor.mockClear();

    // Defensive path: round 1 COMBAT_CATCH_UP_BEGIN arrives after round 2 is already in COMBAT.
    receive({
      type: "COMBAT_CATCH_UP_BEGIN",
      catchUpId: "old-round-1-batch",
      roundNumber: 1,
      fragmentCount: 2,
      boundary: 0,
    });

    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(false);
    expect(refreshAdvisor).toHaveBeenCalledTimes(1);
    expect(announceOnlineGust).toHaveBeenCalledWith(2, 1, round2Weather);
  });

  it("keeps a restored unsynchronized round locked when an oldBatch COMBAT_CATCH_UP_BEGIN arrives without pendingNextRoundUnlock", () => {
    const { engine, opts, receive } = setup();
    const tm = engine.getTurnManager();
    const announceOnlineGust = vi.fn();
    const refreshAdvisor = vi.fn();
    Object.assign(opts, { announceOnlineGust, refreshAdvisor });

    // Simulate a restored round-2 session awaiting its own catch-up (no SHOP_FINISH / FREE_ROUND_START on this socket).
    opts.lastCompletedRoundNumberRef.current = 1;
    opts.currentMancheRef.current = 2;
    opts.gamePhaseRef.current = "COMBAT";
    tm.lockForCatchUp();
    refreshAdvisor.mockClear();

    receive({
      type: "COMBAT_CATCH_UP_BEGIN",
      catchUpId: "stale-round-1-batch",
      roundNumber: 1,
      fragmentCount: 2,
      boundary: 0,
    });

    expect(tm.getCurrentTurnInfo()?.isCatchUp).toBe(true);
    expect(refreshAdvisor).not.toHaveBeenCalled();
    expect(announceOnlineGust).not.toHaveBeenCalled();
  });
});
