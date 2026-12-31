import { describe, expect, it, vi } from "vitest";
import { makeGustV4Weather } from "../../__tests__/helpers";
import type { GamePhase } from "../../../types/game";
import type { AuthoritativeReplayMode } from "../../engine/TurnManager";
import type { ShotMessage, ZeusStrikeAppliedMessage } from "../protocol";
import type { CombatEvent } from "../combatCatchUp";
import {
  AuthoritativeShotQueue,
  type AuthoritativeShotQueueHost,
} from "../authoritativeShotQueue";

const command = { angle: 45, power: 50, weaponId: "MISSILE" as const };

function shot(id: number, roundNumber = 1): ShotMessage {
  return {
    type: "SHOT",
    physicsSeed: 1, eventSequence: id,
    actionId: `fire-${id}`,
    shotId: id,
    roundNumber,
    shotNumberInRound: id,
    isFirstShotOfRound: id === 1,
    slot: 0,
    ownerId: "p1",
    command,
    weather: makeGustV4Weather(),
    weatherCycle: 1,
  };
}

function createHost(
  initial: {
    phase?: GamePhase;
    paused?: boolean;
    lastSeenShotId?: number;
  } = {},
): AuthoritativeShotQueueHost & {
  phase: GamePhase;
  paused: boolean;
  seen: number;
  executed: Array<{ shotId: number; mode: AuthoritativeReplayMode }>;
  idleCalls: number;
} {
  const host = {
    phase: initial.phase ?? "COMBAT",
    paused: initial.paused ?? false,
    seen: initial.lastSeenShotId ?? 0,
    executed: [] as Array<{ shotId: number; mode: AuthoritativeReplayMode }>,
    idleCalls: 0,
    getGamePhase: () => host.phase,
    isInterRoundPaused: () => host.paused,
    lastSeenShotId: () => host.seen,
    markSeen: (shotId: number) => {
      host.seen = Math.max(host.seen, shotId);
    },
    acknowledgePendingFire: vi.fn(),
    executeCombatEvent: vi.fn<AuthoritativeShotQueueHost["executeCombatEvent"]>(),
    executeRemoteFire: (message: ShotMessage, mode: AuthoritativeReplayMode) => {
      host.executed.push({ shotId: message.shotId, mode });
    },
    onIdle: () => {
      host.idleCalls += 1;
    },
    lockForCatchUp: vi.fn(),
    unlockAfterCatchUp: vi.fn(),
  };
  return host;
}

describe("AuthoritativeShotQueue", () => {
  const strike = { type: "ZEUS_STRIKE", roundNumber: 1, eventSequence: 1, afterShotId: 0,
    strikeId: 1, zeusId: "p1", targetId: "p2", resolveAt: 700 } as const;
  const result = (id: number, eventSequence: number, afterShotId: number): ZeusStrikeAppliedMessage => ({
    type: "ZEUS_STRIKE_APPLIED", roundNumber: 1, eventSequence, afterShotId, strikeId: id, zeusId: "p1", targetId: "p2", nextPlayerIndex: 1,
    economicRevision: id, roundEarningsByPlayer: { p1: id * 100, p2: 0 }, award: { playerId: "p1", amount: 100 },
    balances: [{ playerId: "p1", money: 1000 }], deadSlots: [false, true], roundOutcome: { isRoundEnd: false, isDraw: false, roundWinnerId: null },
    weather: makeGustV4Weather(), weatherCycle: 1,
  });

  it.each(["live", "queued"] as const)("rejects mismatched %s Zeus results before applying them", delivery => {
    for (const change of [{ eventSequence: 3 }, { roundNumber: 2 }, { afterShotId: 1 },
      { strikeId: 2 }, { zeusId: "p3" }, { targetId: "p3" }]) {
      const executeCombatEvent = vi.fn();
      const queue = new AuthoritativeShotQueue({ ...createHost(), executeCombatEvent });
      const invalid = { ...result(1, 2, 0), ...change };
      if (delivery === "live") queue.enqueueCombat([strike], "LIVE_REMOTE");
      const events = delivery === "live" ? [invalid] : [strike, invalid];
      expect(() => queue.enqueueCombat(events, "LIVE_REMOTE"), JSON.stringify(change))
        .toThrow("eventSequence" in change ? "Discontinuous combat journal" : "Invalid Zeus result");
      expect(executeCombatEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ZEUS_STRIKE_APPLIED" }),
        expect.anything(), expect.anything());
    }
  });

  it("rejects an orphan result or an event inserted between a strike and its result", () => {
    const host = createHost();
    const queue = new AuthoritativeShotQueue(host);
    expect(() => queue.enqueueCombat([result(1, 1, 0)], "LIVE_REMOTE")).toThrow("Invalid Zeus result");
    queue.beginReconstruction();
    queue.enqueueCombat([strike, shot(2), result(1, 3, 0)], "CATCH_UP");
    expect(() => queue.finishReceiving()).toThrow("Missing Zeus result");
    expect(host.executed).toEqual([]);
  });

  it("orders multiple Zeus pairs around shots and lets each result finish its occupied action", () => {
    const host = createHost();
    const order: string[] = [];
    let finishStrike: (() => void) | null = null;
    const executeCombatEvent: AuthoritativeShotQueueHost["executeCombatEvent"] = (event, _mode, done) => {
      order.push(event.type);
      if (event.type === "ZEUS_STRIKE_APPLIED") finishStrike = done;
      else if (event.type === "ZEUS_APPOINTED") done();
    };
    const queue = new AuthoritativeShotQueue({ ...host, executeCombatEvent });
    const events: CombatEvent[] = [shot(1), { type: "ZEUS_APPOINTED", roundNumber: 1, eventSequence: 2, afterShotId: 1,
      appointmentId: 1, zeusId: "p1", zeusSlot: 0, rotationSlots: [0, 1] },
      { type: "ZEUS_STRIKE", roundNumber: 1, eventSequence: 3, afterShotId: 1, strikeId: 1, zeusId: "p1", targetId: "p2", resolveAt: 700 },
      result(1, 4, 1), { ...shot(2), eventSequence: 5 },
      { type: "ZEUS_STRIKE", roundNumber: 1, eventSequence: 6, afterShotId: 2, strikeId: 2, zeusId: "p1", targetId: "p2", resolveAt: 1400 }, result(2, 7, 2)];
    queue.beginReconstruction(); queue.enqueueCombat(events, "CATCH_UP");
    expect(host.executed).toEqual([]);
    queue.finishReceiving();
    expect(host.executed).toEqual([{ shotId: 1, mode: "CATCH_UP" }]);
    queue.onShotSettled(1);
    expect(order).toEqual(["ZEUS_APPOINTED", "ZEUS_STRIKE", "ZEUS_STRIKE_APPLIED"]);
    expect(queue.replayActiveNow).toBe(true);
    expect(host.executed).toHaveLength(1);
    (finishStrike as (() => void) | null)?.();
    expect(host.executed.at(-1)?.shotId).toBe(2);
    queue.onShotSettled(2);
    (finishStrike as (() => void) | null)?.();
    expect(order).toEqual(["ZEUS_APPOINTED", "ZEUS_STRIKE", "ZEUS_STRIKE_APPLIED", "ZEUS_STRIKE", "ZEUS_STRIKE_APPLIED"]);
    expect(queue.pendingCount).toBe(0);
    expect(queue.replayActiveNow).toBe(false);
    queue.enqueueCombat(events, "CATCH_UP");
    expect(host.executed).toHaveLength(2);
  });
  it("calls onIdle once when drained empty", () => {
    const host = createHost();
    const queue = new AuthoritativeShotQueue(host);
    queue.drain();
    expect(host.idleCalls).toBe(1);
    expect(host.executed).toEqual([]);
  });

  it("does not drain while a replay is active", () => {
    const host = createHost();
    const queue = new AuthoritativeShotQueue(host);
    queue.enqueueCombat([shot(1)], "LIVE_REMOTE");
    expect(host.executed).toEqual([{ shotId: 1, mode: "LIVE_REMOTE" }]);
    queue.enqueueCombat([shot(2)], "LIVE_REMOTE");
    expect(host.executed).toHaveLength(1);
    queue.drain();
    expect(host.executed).toHaveLength(1);
  });

  it("purges the abandoned round and starts the new round at event sequence one", () => {
    const host = createHost();
    const queue = new AuthoritativeShotQueue(host);
    host.paused = true;
    queue.enqueueCombat([shot(1, 1)], "LIVE_REMOTE");
    queue.abandonRound(1);
    expect(host.executed).toEqual([]);
    expect(host.seen).toBe(1);
    expect(queue.pendingCount).toBe(0);

    queue.resetForNextRound();
    host.paused = false;
    queue.enqueueCombat([{ ...shot(2, 2), eventSequence: 1, shotNumberInRound: 1, isFirstShotOfRound: true }], "LIVE_REMOTE");
    expect(host.executed).toEqual([{ shotId: 2, mode: "LIVE_REMOTE" }]);
  });

  it("consumes a shot already seen before checking the next event's continuity", () => {
    const host = createHost({ lastSeenShotId: 1 });
    const queue = new AuthoritativeShotQueue(host);
    queue.enqueueCombat([shot(1), shot(2)], "LIVE_REMOTE");
    expect(host.executed).toEqual([{ shotId: 2, mode: "LIVE_REMOTE" }]);
    expect(queue.processedEventSequence).toBe(1);
    queue.onShotSettled(2);
    expect(queue.processedEventSequence).toBe(2);
  });

  it("requires a host executor so no Zeus event can leave the queue occupied", () => {
    const { executeCombatEvent, ...withoutExecutor } = createHost();
    // @ts-expect-error Only the host can apply a Zeus event and report its completion.
    const incomplete: AuthoritativeShotQueueHost = withoutExecutor;
    expect(incomplete).not.toHaveProperty("executeCombatEvent");
    vi.mocked(executeCombatEvent).mockImplementation((_event, _mode, done) => done());
    const queue = new AuthoritativeShotQueue({ ...withoutExecutor, executeCombatEvent });
    queue.enqueueCombat([{ type: "ZEUS_APPOINTED", roundNumber: 1, eventSequence: 1, afterShotId: 0,
      appointmentId: 1, zeusId: "p1", zeusSlot: 0, rotationSlots: [0, 1] }], "LIVE_REMOTE");
    expect(queue.replayActiveNow).toBe(false);
    expect(queue.processedEventSequence).toBe(1);
  });

  it("skips a duplicate already-replayed shotId", () => {
    const host = createHost();
    const queue = new AuthoritativeShotQueue(host);
    queue.enqueueCombat([shot(1)], "LIVE_REMOTE");
    queue.onShotSettled(1);
    host.executed.length = 0;
    queue.enqueueCombat([shot(1)], "LIVE_REMOTE");
    expect(host.executed).toEqual([]);
    expect(queue.pendingCount).toBe(0);
  });

  it("clears activeServerShotId on noteCatchUpShotApplied only after local shot settlement", () => {
    const host = createHost();
    const queue = new AuthoritativeShotQueue(host);
    queue.enqueueCombat([shot(1)], "LIVE_LOCAL");
    expect(queue.activeServerShotId).toBe(1);

    // While the shot is still replaying, an early receipt keeps activeServerShotId until onShotSettled.
    queue.startReceiving();
    queue.noteCatchUpShotApplied(1);
    expect(queue.activeServerShotId).toBe(1);
    queue.onShotSettled(1);
    expect(queue.activeServerShotId).toBeNull();
    queue.finishReceiving();

    // Once settled before catch-up, receiving the receipt during catch-up must release activeServerShotId immediately.
    queue.enqueueCombat([{ ...shot(2), eventSequence: 2 }], "LIVE_LOCAL");
    queue.onShotSettled(2);
    expect(queue.activeServerShotId).toBe(2);
    queue.startReceiving();
    queue.noteCatchUpShotApplied(2);
    expect(queue.activeServerShotId).toBeNull();
    queue.finishReceiving();
    expect(host.unlockAfterCatchUp).toHaveBeenCalled();
  });
});
