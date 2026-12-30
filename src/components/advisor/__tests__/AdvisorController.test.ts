import { afterEach, describe, expect, it, vi } from "vitest";
import { AdvisorController, type AdvisorView, type AdvisorWorker } from "../AdvisorController";
import type { AdvisorResult } from "../../../game/entities/ai/advisorProtocol";
import type { AdvisorSnapshot } from "../../../game/entities/ai/shotAdvisor";
import { flatTerrain, makePlayer, makeTank } from "../../../game/__tests__/helpers";

interface TokenFixtureOptions {
  observing?: boolean;
  freeAdvisor?: boolean;
  initialTokens?: Record<string, number>;
  withTokenHost?: boolean;
}

function fixture(options: boolean | TokenFixtureOptions = false) {
  const opts: TokenFixtureOptions = typeof options === "boolean" ? { observing: options } : options;
  const observing = opts.observing ?? false;
  const withTokenHost = opts.withTokenHost ?? true;
  const tokens = new Map<string, number>(
    Object.entries(opts.initialTokens ?? { human1: 2, human2: 2 }),
  );
  let freeAdvisor = opts.freeAdvisor ?? false;

  const players = [
    makePlayer({
      id: "human1",
      isHuman: true,
      advisorTokens: tokens.get("human1") ?? 0,
      tank: makeTank("human1", 100, 336),
    }),
    makePlayer({
      id: "human2",
      isHuman: true,
      advisorTokens: tokens.get("human2") ?? 0,
      tank: makeTank("human2", 400, 336),
    }),
  ];
  const terrain = flatTerrain(800, 480);
  let snapshot: AdvisorSnapshot | null = {
    state: {
      phase: "COMBAT",
      players,
      currentPlayerIndex: 0,
      turn: 1,
      roundNumber: 1,
      windForce: 0,
      gravity: 260,
      localShotContext: { playerCountAtMatchStart: 2, isFirstShotOfRound: true },
    },
    width: 800,
    height: 480,
    heights: [...terrain.getHeightmap()],
    materials: [...terrain.getMaterials()],
  };
  const workers: AdvisorWorker[] = [];
  const create = vi.fn(() => {
    const worker: AdvisorWorker = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage: vi.fn(),
      terminate: vi.fn(),
    };
    workers.push(worker);
    return worker;
  });
  const apply = vi.fn(() => true);
  const observe = vi.fn();
  const syncSnapshotTokens = () => {
    for (const p of players) {
      p.advisorTokens = tokens.get(p.id) ?? 0;
    }
  };
  let view: AdvisorView = { objective: "OPTIMISER_PROFIT", status: "idle" };
  const publish = vi.fn((next: AdvisorView) => {
    view = next;
  });
  const controller = new AdvisorController(
    {
      capture: () => snapshot,
      apply,
      ...(observing ? { observing: () => true, observe } : {}),
      ...(withTokenHost
        ? {
            isFreeAdvisor: () => freeAdvisor,
            getTokens: (id) => tokens.get(id) ?? 0,
            debitToken: (id) => {
              const current = tokens.get(id) ?? 0;
              if (current < 1) return false;
              tokens.set(id, current - 1);
              syncSnapshotTokens();
              return true;
            },
            refundToken: (id) => {
              tokens.set(id, (tokens.get(id) ?? 0) + 1);
              syncSnapshotTokens();
            },
          }
        : {}),
    },
    create,
    publish,
  );
  const result: AdvisorResult = {
    objective: "OPTIMISER_PROFIT",
    command: { angle: 45, power: 50, weaponId: "MISSILE" },
    targetIds: ["human2"],
    cost: 0,
    gain: 80,
    profit: 80,
    shooterDestroyed: false,
    consequences: [],
  };
  const reply = (advice: unknown = result, workerIndex = workers.length - 1) =>
    workers[workerIndex]?.onmessage?.({ data: { advice } } as MessageEvent<unknown>);
  return {
    controller,
    get worker() {
      return workers[workers.length - 1];
    },
    workers,
    create,
    apply,
    reply,
    publish,
    result,
    observe,
    tokens,
    setFreeAdvisor(next: boolean) {
      freeAdvisor = next;
    },
    setTokens(id: string, value: number) {
      tokens.set(id, value);
      syncSnapshotTokens();
    },
    get snapshot() {
      return snapshot;
    },
    set snapshot(next) {
      snapshot = next;
    },
    get view() {
      return view;
    },
  };
}
afterEach(() => vi.restoreAllMocks());

describe("advisor delayed lifecycle and token billing", () => {
  it("debits 1 token immediately on request, ignores double clicks, and automatically applies valid advice once", () => {
    const f = fixture({ initialTokens: { human1: 2, human2: 3 } });
    f.controller.refresh();
    expect(f.view).toMatchObject({ tokens: 2, freeAdvisor: false });

    f.controller.request();
    f.controller.request();
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.tokens.get("human2")).toBe(3);
    expect(f.view).toMatchObject({ status: "calculating", tokens: 1 });
    expect(f.apply).not.toHaveBeenCalled();

    // Debiting a token does not invalidate the snapshot key
    f.controller.refresh();
    expect(f.view.status).toBe("calculating");
    expect(f.worker.terminate).not.toHaveBeenCalled();

    f.reply();
    expect(f.view).toMatchObject({ status: "result", result: f.result, tokens: 1 });
    expect(f.apply).toHaveBeenCalledExactlyOnceWith(f.result);
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.tokens.get("human2")).toBe(3);

    // Second consecutive consultation on the same turn works
    f.controller.request();
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.tokens.get("human1")).toBe(0);
    f.reply();
    expect(f.apply).toHaveBeenCalledTimes(2);
    expect(f.tokens.get("human1")).toBe(0);
  });

  it("allows unlimited consecutive consultations in free advisor mode without debiting", () => {
    const f = fixture({ freeAdvisor: true, initialTokens: { human1: 0, human2: 0 } });
    f.controller.refresh();
    expect(f.view).toMatchObject({ freeAdvisor: true });
    expect(f.view.tokens).toBeUndefined();

    f.controller.request();
    f.reply();
    f.controller.request();
    f.reply();

    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.apply).toHaveBeenCalledTimes(2);
    expect(f.tokens.get("human1")).toBe(0);
  });

  it("handles last token (1 -> 0) outcomes and idempotently refunds on empty, error, invalid payload, and expired apply", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1) Empty result refunds 0 -> 1
    const f1 = fixture({ initialTokens: { human1: 1, human2: 2 } });
    f1.controller.request();
    expect(f1.tokens.get("human1")).toBe(0);
    expect(f1.controller.isDepletedFor("human1")).toBe(false);
    f1.reply(null);
    expect(f1.view).toMatchObject({ status: "empty", tokens: 1 });
    expect(f1.tokens.get("human1")).toBe(1);
    expect(f1.apply).not.toHaveBeenCalled();

    // 2) Worker error refunds 0 -> 1
    f1.controller.request();
    expect(f1.tokens.get("human1")).toBe(0);
    f1.worker.onerror?.({ message: "failed" } as ErrorEvent);
    expect(f1.view).toMatchObject({ status: "error", tokens: 1 });
    expect(f1.tokens.get("human1")).toBe(1);
    expect(log).toHaveBeenCalled();

    // 3) Invalid worker payload refunds 0 -> 1
    f1.controller.request();
    f1.reply({ ...f1.result, command: { angle: 999, power: 50, weaponId: "MISSILE" } });
    expect(f1.view).toMatchObject({ status: "error", tokens: 1 });
    expect(f1.tokens.get("human1")).toBe(1);

    // 4) Refused applyAuthoritativeCommand ("expired") refunds 0 -> 1
    f1.apply.mockReturnValueOnce(false);
    f1.controller.request();
    f1.reply();
    expect(f1.view).toMatchObject({ status: "expired", result: undefined, tokens: 1 });
    expect(f1.tokens.get("human1")).toBe(1);
  });

  it("allows cancelling last-token calculation by changing objective and refunds 0 -> 1", () => {
    const f = fixture({ initialTokens: { human1: 1, human2: 2 } });
    f.controller.request();
    const late = f.worker.onmessage;
    expect(f.tokens.get("human1")).toBe(0);
    expect(f.view).toMatchObject({ status: "calculating", tokens: 0 });
    expect(f.controller.isDepletedFor("human1")).toBe(false);

    f.controller.setObjective("SURVIE");
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.view).toMatchObject({ objective: "SURVIE", status: "idle", tokens: 1 });
    expect(f.worker.terminate).toHaveBeenCalledOnce();

    // Late message from terminated worker does not apply or refund a second time
    late?.({ data: { advice: f.result } } as MessageEvent<unknown>);
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.tokens.get("human1")).toBe(1);

    // Can re-request after refund
    f.controller.request();
    expect(f.worker.postMessage).toHaveBeenLastCalledWith({
      snapshot: f.snapshot,
      objective: "SURVIE",
      requestId: 2,
    });
  });

  it("refunds only the debited player when turn changes or manual fire happens before worker reply", () => {
    const f = fixture({ initialTokens: { human1: 1, human2: 3 } });
    f.controller.request();
    const late = f.worker.onmessage;
    expect(f.tokens.get("human1")).toBe(0);

    // Turn changes to human2
    f.snapshot!.state.currentPlayerIndex = 1;
    f.snapshot!.state.turn = 2;
    f.controller.refresh();
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.tokens.get("human2")).toBe(3);
    expect(f.view).toMatchObject({ playerId: "human2", status: "idle", tokens: 3 });

    // Late response must neither apply to human2 nor double-refund human1
    late?.({ data: { advice: f.result } } as MessageEvent<unknown>);
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.tokens.get("human2")).toBe(3);

    // Manual fire / phase unavailable also refunds only the debited player once
    f.controller.request();
    const late2 = f.worker.onmessage;
    expect(f.tokens.get("human2")).toBe(2);
    f.snapshot = null;
    f.controller.refresh();
    expect(f.tokens.get("human2")).toBe(3);
    late2?.({ data: { advice: f.result } } as MessageEvent<unknown>);
    expect(f.tokens.get("human2")).toBe(3);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("never credits a new match or fires late results after reset() or dispose()", () => {
    const f = fixture({ initialTokens: { human1: 1, human2: 2 } });
    f.controller.request();
    const late = f.worker.onmessage;
    expect(f.tokens.get("human1")).toBe(0);

    // Simulate new match starting with fresh 2 tokens
    f.controller.reset();
    f.setTokens("human1", 2);
    f.controller.refresh();
    late?.({ data: { advice: f.result } } as MessageEvent<unknown>);
    expect(f.tokens.get("human1")).toBe(2);
    expect(f.apply).not.toHaveBeenCalled();

    // Dispose during pending request also suppresses late credits
    f.controller.request();
    const lateOnDispose = f.worker.onmessage;
    expect(f.tokens.get("human1")).toBe(1);
    f.controller.dispose();
    f.setTokens("human1", 2);
    lateOnDispose?.({ data: { advice: f.result } } as MessageEvent<unknown>);
    expect(f.tokens.get("human1")).toBe(2);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("disables requests, objective changes, and lock changes at 0 tokens while keeping memorized lock until recharge", () => {
    const f = fixture({ initialTokens: { human1: 1, human2: 2 } });
    f.controller.refresh();
    f.controller.toggleLock("human2");
    expect(f.view.lockedTargetId).toBe("human2");

    // Spend last token
    f.controller.request();
    f.reply();
    expect(f.tokens.get("human1")).toBe(0);
    expect(f.controller.isDepletedFor("human1")).toBe(true);
    expect(f.controller.isDepletedFor("human2")).toBe(false);

    // At 0 tokens outside calculation, request / setObjective / toggleLock are all blocked
    f.controller.request();
    f.controller.setObjective("SURVIE");
    f.controller.toggleLock("human2");
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");
    expect(f.view.lockedTargetId).toBe("human2");
    expect(f.controller.lockFor("human1")).toBe("human2");

    // After buying tokens in the shop, memorized lock and controls become usable again
    f.setTokens("human1", 2);
    f.controller.refresh();
    expect(f.controller.isDepletedFor("human1")).toBe(false);
    expect(f.view).toMatchObject({ tokens: 2, lockedTargetId: "human2" });
    f.controller.setObjective("SURVIE");
    expect(f.view.objective).toBe("SURVIE");
  });

  it("keeps objectives per human within a round, resets to OPTIMISER_PROFIT across rounds and on a new match", () => {
    const f = fixture();
    f.controller.refresh();
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");
    f.snapshot!.state.currentPlayerIndex = 1;
    f.controller.refresh();
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");

    f.snapshot!.state.currentPlayerIndex = 0;
    f.controller.refresh();
    f.controller.setObjective("SURVIE");
    expect(f.view.objective).toBe("SURVIE");
    f.snapshot!.state.currentPlayerIndex = 1;
    f.controller.refresh();
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");

    f.snapshot = null;
    f.controller.refresh();
    f.snapshot = {
      state: {
        phase: "COMBAT",
        players: [
          makePlayer({ id: "human1", isHuman: true, advisorTokens: 2, tank: makeTank("human1", 100, 336) }),
          makePlayer({ id: "human2", isHuman: true, advisorTokens: 2, tank: makeTank("human2", 400, 336) }),
        ],
        currentPlayerIndex: 0,
        turn: 2,
        roundNumber: 1,
        windForce: 0,
        gravity: 260,
        localShotContext: { playerCountAtMatchStart: 2, isFirstShotOfRound: false },
      },
      width: 800,
      height: 480,
      heights: [...flatTerrain(800, 480).getHeightmap()],
      materials: [...flatTerrain(800, 480).getMaterials()],
    };
    f.controller.refresh();
    expect(f.view.objective).toBe("SURVIE");

    f.snapshot.state.roundNumber = 2;
    f.controller.refresh();
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");

    f.controller.setObjective("SURVIE");
    expect(f.view.objective).toBe("SURVIE");
    f.controller.reset();
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");
    f.controller.refresh();
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");
  });

  it.each(["terrain", "position", "health", "shield", "stock", "wind", "gravity", "economy", "turn", "round", "unavailable"])(
    "invalidates %s at reception and refunds the debited token",
    (change) => {
      const mutate = (f: ReturnType<typeof fixture>) => {
        const state = f.snapshot!.state;
        switch (change) {
          case "terrain":
            f.snapshot = { ...f.snapshot!, heights: f.snapshot!.heights.map((h, i) => (i === 1 ? h - 1 : h)) };
            break;
          case "position":
            state.players[0].tank.position.x++;
            break;
          case "health":
            state.players[0].tank.health--;
            break;
          case "shield":
            state.players[0].tank.shield++;
            break;
          case "stock":
            state.players[0].inventory.NUKE = 1;
            break;
          case "wind":
            state.windForce++;
            break;
          case "gravity":
            state.gravity++;
            break;
          case "economy":
            state.localShotContext!.isFirstShotOfRound = false;
            break;
          case "turn":
            state.turn++;
            break;
          case "round":
            state.roundNumber = 2;
            break;
          case "unavailable":
            f.snapshot = null;
            break;
        }
      };
      const f = fixture({ initialTokens: { human1: 1, human2: 2 } });
      f.controller.request();
      expect(f.tokens.get("human1")).toBe(0);
      mutate(f);
      f.reply();
      expect(f.view.result).toBeUndefined();
      expect(f.worker.terminate).toHaveBeenCalledOnce();
      expect(f.apply).not.toHaveBeenCalled();
      expect(f.tokens.get("human1")).toBe(1);
    },
  );

  it("correlates one terminal conclusion and never cancels a successful completion", () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const f = fixture();
    f.controller.request();
    f.reply();
    f.controller.refresh();
    f.controller.dispose();
    const traces = log.mock.calls
      .filter(([line]) => String(line).startsWith("[Shot advisor] Décision {"))
      .map(([line]) => JSON.parse(String(line).slice("[Shot advisor] Décision ".length)) as { requestId: number; status: string });
    expect(traces.map((trace) => trace.status)).toEqual(["calculating", "result"]);
    expect(traces.every((trace) => trace.requestId === 1)).toBe(true);
  });

  it("records only one cancellation when refresh invalidates a result during onmessage", () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const f = fixture();
    f.controller.request();
    f.snapshot!.state.windForce++;
    f.reply();
    f.controller.dispose();
    const traces = log.mock.calls
      .filter(([line]) => String(line).startsWith("[Shot advisor] Décision {"))
      .map(([line]) => JSON.parse(String(line).slice("[Shot advisor] Décision ".length)) as { status: string });
    expect(traces.map((trace) => trace.status)).toEqual(["calculating", "cancelled"]);
  });

  it("keeps the current advice when a new lock target is absent or already dead", () => {
    const f = fixture({ initialTokens: { human1: 5, human2: 5 } });
    const dead = makePlayer({
      id: "dead",
      isHuman: false,
      aiProfile: "v1-random",
      tank: makeTank("dead", 500, 336, { isDead: true, health: 0 }),
    });
    const spent = makePlayer({
      id: "spent",
      isHuman: false,
      aiProfile: "v1-random",
      tank: makeTank("spent", 700, 336, { health: 0 }),
    });
    const cpu = makePlayer({
      id: "cpu",
      isHuman: false,
      aiProfile: "v1-random",
      tank: makeTank("cpu", 620, 336),
    });
    f.snapshot!.state.players.push(dead, spent, cpu);
    f.controller.refresh();
    f.controller.toggleLock("human2");
    f.controller.request();
    f.reply();
    const result = f.view.result;
    expect(f.view).toMatchObject({ status: "result", lockedTargetId: "human2" });
    expect(f.worker.terminate).toHaveBeenCalledOnce();

    f.controller.toggleLock("missing");
    f.controller.toggleLock("");
    f.controller.toggleLock("dead");
    f.controller.toggleLock("spent");
    f.controller.toggleLock("human1");
    expect(f.view).toMatchObject({ status: "result", lockedTargetId: "human2" });
    expect(f.view.result).toBe(result);
    expect(f.worker.terminate).toHaveBeenCalledOnce();

    f.controller.request();
    expect(f.view.status).toBe("calculating");
    f.controller.toggleLock("missing");
    expect(f.worker.terminate).not.toHaveBeenCalled();
    f.reply();
    expect(f.view).toMatchObject({ status: "result", lockedTargetId: "human2" });

    f.snapshot!.state.currentPlayerIndex = f.snapshot!.state.players.findIndex((player) => player.id === "cpu");
    f.controller.refresh();
    f.controller.toggleLock("human2");
    expect(f.view).toMatchObject({ playerId: "cpu" });
    expect(f.view.lockedTargetId).toBeUndefined();
    f.snapshot!.state.currentPlayerIndex = 0;
    f.controller.refresh();
    expect(f.view).toMatchObject({ playerId: "human1", lockedTargetId: "human2" });
  });

  it("keeps one lock per human, including across an AI turn, and drops only dead targets", () => {
    const f = fixture();
    const cpu = makePlayer({ id: "cpu", isHuman: false, aiProfile: "v1-random", tank: makeTank("cpu", 620, 336) });
    f.snapshot!.state.players.push(cpu);
    f.snapshot!.state.localShotContext!.playerCountAtMatchStart = 3;
    f.controller.refresh();
    f.controller.setObjective("SURVIE");
    f.controller.toggleLock("cpu");
    expect(f.view).toMatchObject({ playerId: "human1", objective: "SURVIE", lockedTargetId: "cpu" });
    f.controller.toggleLock("cpu");
    expect(f.view.lockedTargetId).toBeUndefined();
    expect(f.view.objective).toBe("SURVIE");
    f.controller.toggleLock("cpu");

    f.snapshot!.state.currentPlayerIndex = 1;
    f.controller.refresh();
    expect(f.view).toMatchObject({ playerId: "human2", objective: "OPTIMISER_PROFIT" });
    expect(f.view.lockedTargetId).toBeUndefined();
    f.controller.toggleLock("cpu");
    expect(f.view.lockedTargetId).toBe("cpu");

    f.snapshot!.state.currentPlayerIndex = 2;
    f.controller.refresh();
    expect(f.view).toMatchObject({ playerId: "cpu", objective: "OPTIMISER_PROFIT" });
    expect(f.view.lockedTargetId).toBeUndefined();

    f.snapshot!.state.currentPlayerIndex = 0;
    f.controller.refresh();
    expect(f.view).toMatchObject({ playerId: "human1", objective: "SURVIE", lockedTargetId: "cpu" });

    f.snapshot!.state.roundNumber = 2;
    f.controller.refresh();
    expect(f.view).toMatchObject({ objective: "OPTIMISER_PROFIT", lockedTargetId: "cpu" });

    f.controller.releaseDeadTargets(["human1"]);
    expect(f.view.lockedTargetId).toBe("cpu");
    f.controller.releaseDeadTargets(["cpu"]);
    expect(f.view.lockedTargetId).toBeUndefined();
    f.snapshot!.state.currentPlayerIndex = 1;
    f.controller.refresh();
    expect(f.view.lockedTargetId).toBeUndefined();

    f.controller.reset();
    f.snapshot!.state.currentPlayerIndex = 0;
    f.controller.refresh();
    expect(f.view.lockedTargetId).toBeUndefined();
    expect(f.view.objective).toBe("OPTIMISER_PROFIT");
  });

  it("ignores a stale reply after B to C to B and never applies advice from another lock", () => {
    const f = fixture({ initialTokens: { human1: 3, human2: 3 } });
    const cpu = makePlayer({ id: "cpu", isHuman: false, aiProfile: "v1-random", tank: makeTank("cpu", 620, 336) });
    f.snapshot!.state.players.push(cpu);
    f.controller.refresh();
    f.controller.setObjective("SURVIE");
    f.controller.toggleLock("human2");
    f.controller.request();
    const late = f.worker.onmessage;
    expect(f.tokens.get("human1")).toBe(2);

    f.controller.toggleLock("cpu");
    expect(f.tokens.get("human1")).toBe(3);
    f.controller.toggleLock("human2");
    expect(f.view).toMatchObject({ objective: "SURVIE", lockedTargetId: "human2", status: "idle" });
    f.controller.request();
    expect(f.worker.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      objective: "SURVIE",
      lockedTargetId: "human2",
      requestId: 2,
    }));
    late?.({ data: { advice: { ...f.result, objective: "SURVIE" } } } as MessageEvent<unknown>);
    expect(f.view.status).toBe("calculating");
    expect(f.view.result).toBeUndefined();
    expect(f.apply).not.toHaveBeenCalled();

    f.reply({ ...f.result, objective: "SURVIE" });
    expect(f.view.status).toBe("result");
    expect(f.apply).toHaveBeenCalledOnce();
    f.controller.toggleLock("cpu");
    expect(f.view).toMatchObject({ objective: "SURVIE", lockedTargetId: "cpu", status: "idle" });
    expect(f.view.result).toBeUndefined();
  });

  it("prints and observes the locked target and applied status on the advisor decision", () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const f = fixture({ observing: true });
    f.controller.refresh();
    f.controller.toggleLock("human2");
    f.controller.request();
    f.reply({ ...f.result, decision: { lockedTargetId: "human2", phase: "OPTIMISER_PROFIT" } });
    const traces = log.mock.calls
      .filter(([line]) => String(line).startsWith("[Shot advisor] Décision {"))
      .map(([line]) => JSON.parse(String(line).slice("[Shot advisor] Décision ".length)) as { status: string; lockedTargetId?: string });
    expect(traces.map((trace) => trace.status)).toEqual(["calculating", "result"]);
    expect(traces.every((trace) => trace.lockedTargetId === "human2")).toBe(true);
    expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({
      status: "calculating",
      detail: expect.objectContaining({ lockedTargetId: "human2" }),
    }));
    expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({
      status: "result",
      detail: expect.objectContaining({ lockedTargetId: "human2" }),
    }));
    expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({
      status: "applied",
      detail: expect.objectContaining({ objective: "OPTIMISER_PROFIT" }),
    }));
  });

  it("provides lockFor returning the memorized lock per human independently of current view", () => {
    const f = fixture();
    f.controller.refresh();
    expect(f.controller.lockFor("human1")).toBeUndefined();
    expect(f.controller.lockFor("human2")).toBeUndefined();
    f.controller.toggleLock("human2");
    expect(f.controller.lockFor("human1")).toBe("human2");
    expect(f.controller.lockFor("human2")).toBeUndefined();

    // Change current player to human2 without immediate refresh
    f.snapshot!.state.currentPlayerIndex = 1;
    expect(f.view.playerId).toBe("human1");
    expect(f.controller.lockFor("human1")).toBe("human2");
    expect(f.controller.lockFor("human2")).toBeUndefined();

    f.controller.refresh();
    expect(f.view.playerId).toBe("human2");
    expect(f.controller.lockFor("human1")).toBe("human2");
    expect(f.controller.lockFor("human2")).toBeUndefined();

    f.controller.toggleLock("human1");
    expect(f.controller.lockFor("human2")).toBe("human1");
    expect(f.controller.lockFor("human1")).toBe("human2");
  });

  it("refunds debited token and remains reusable when observe() or apply() throws", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1) observe() throws synchronously inside request() after debitToken
    const f1 = fixture({ observing: true, initialTokens: { human1: 2, human2: 2 } });
    f1.observe.mockImplementationOnce(() => {
      throw new Error("OBSERVE_BOOM");
    });
    f1.controller.request();
    expect(f1.tokens.get("human1")).toBe(2);
    expect(f1.view).toMatchObject({ status: "error", tokens: 2 });
    expect(f1.create).not.toHaveBeenCalled();

    // Controller remains usable after failure
    f1.controller.request();
    expect(f1.tokens.get("human1")).toBe(1);
    f1.reply();
    expect(f1.view).toMatchObject({ status: "result", tokens: 1 });

    // 2) apply() throws inside worker.onmessage -> terminates worker, refunds token, unlocks future requests
    f1.apply.mockImplementationOnce(() => {
      throw new Error("APPLY_BOOM");
    });
    f1.controller.request();
    expect(f1.tokens.get("human1")).toBe(0);
    f1.reply();
    expect(f1.worker.terminate).toHaveBeenCalledOnce();
    expect(f1.tokens.get("human1")).toBe(1);
    expect(f1.view).toMatchObject({ status: "error", result: undefined, tokens: 1 });

    f1.controller.request();
    expect(f1.create).toHaveBeenCalledTimes(3);
    f1.reply();
    expect(f1.view).toMatchObject({ status: "result", tokens: 0 });
    expect(errSpy).toHaveBeenCalled();
  });

  it("terminates worker, publishes final state, refunds once, and stays reusable when observe() throws on empty or expired outcomes", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture({ observing: true, initialTokens: { human1: 2, human2: 3 } });
    f.observe.mockImplementation((event: { requestId: number; status: string; detail: unknown }) => {
      if (event.status !== "calculating") {
        throw new Error(`OBSERVE_${event.status.toUpperCase()}_BOOM`);
      }
    });

    // 1) Empty outcome: observer throws on "empty" (and would also throw on "error")
    f.controller.request();
    const firstWorker = f.worker;
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.view).toMatchObject({ status: "calculating", tokens: 1 });

    f.reply(null);
    expect(firstWorker.terminate).toHaveBeenCalledOnce();
    expect(f.view).toMatchObject({ status: "empty", result: undefined, tokens: 2 });
    expect(f.tokens.get("human1")).toBe(2);
    expect(f.tokens.get("human2")).toBe(3);
    expect(f.apply).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();

    // 2) Next request starts normally; expired outcome also cleans up and refunds once when observer throws
    f.apply.mockReturnValueOnce(false);
    f.controller.request();
    const secondWorker = f.worker;
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.view).toMatchObject({ status: "calculating", tokens: 1 });

    f.reply();
    expect(secondWorker.terminate).toHaveBeenCalledOnce();
    expect(f.view).toMatchObject({ status: "expired", result: undefined, tokens: 2 });
    expect(f.tokens.get("human1")).toBe(2);
    expect(f.tokens.get("human2")).toBe(3);

    // 3) Controller still accepts a subsequent request
    f.controller.request();
    expect(f.create).toHaveBeenCalledTimes(3);
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.view).toMatchObject({ status: "calculating", tokens: 1 });
  });

  it("keeps applied result without refunding and stays reusable when observe() throws on result and applied notifications", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture({ observing: true, initialTokens: { human1: 2, human2: 3 } });
    f.observe.mockImplementation((event: { requestId: number; status: string; detail: unknown }) => {
      if (event.status === "result" || event.status === "applied" || event.status === "error") {
        throw new Error(`OBSERVE_${event.status.toUpperCase()}_BOOM`);
      }
    });

    f.controller.request();
    const firstWorker = f.worker;
    expect(f.tokens.get("human1")).toBe(1);

    f.reply();
    expect(f.apply).toHaveBeenCalledExactlyOnceWith(f.result);
    expect(firstWorker.terminate).toHaveBeenCalledOnce();
    expect(f.view).toMatchObject({ status: "result", result: f.result, tokens: 1 });
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.tokens.get("human2")).toBe(3);
    expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({ status: "result" }));
    expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({ status: "applied" }));
    expect(errSpy).toHaveBeenCalled();

    // Next request can start immediately after applied result
    f.controller.request();
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.tokens.get("human1")).toBe(0);
    expect(f.view).toMatchObject({ status: "calculating", tokens: 0 });
  });

  it("cancels and refunds instead of publishing stale error when worker.onerror fires after context change", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture({ initialTokens: { human1: 1, human2: 3 } });
    f.controller.request();
    expect(f.tokens.get("human1")).toBe(0);

    // Turn changes before 100 ms refresh poll, then old worker emits onerror
    f.snapshot!.state.currentPlayerIndex = 1;
    f.snapshot!.state.turn = 2;
    f.worker.onerror?.({ message: "late-fail" } as ErrorEvent);

    expect(f.tokens.get("human1")).toBe(1);
    expect(f.tokens.get("human2")).toBe(3);
    expect(f.view).toMatchObject({ playerId: "human2", status: "idle", tokens: 3 });
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("clears residual tokens and tokensByPlayer when switching dynamically to freeAdvisor mode", () => {
    const f = fixture({ initialTokens: { human1: 1, human2: 2 } });
    f.controller.refresh();
    expect(f.view).toMatchObject({
      freeAdvisor: false,
      tokens: 1,
      tokensByPlayer: { human1: 1, human2: 2 },
    });

    f.setFreeAdvisor(true);
    f.controller.request();
    expect(f.view.freeAdvisor).toBe(true);
    expect(f.view.tokens).toBeUndefined();
    expect(f.view.tokensByPlayer).toBeUndefined();

    f.reply();
    expect(f.view).toMatchObject({ status: "result", freeAdvisor: true });
    expect(f.view.tokens).toBeUndefined();
    expect(f.view.tokensByPlayer).toBeUndefined();
  });

  it("terminates worker, refunds once, publishes error, and stays reusable when capture() throws inside worker.onmessage", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let tokens = 2;
    let shouldThrowOnCapture = false;
    const terrain = flatTerrain(800, 480);
    const snapshot: AdvisorSnapshot = {
      state: {
        phase: "COMBAT",
        players: [
          makePlayer({ id: "human1", isHuman: true, advisorTokens: 2, tank: makeTank("human1", 100, 336) }),
          makePlayer({ id: "human2", isHuman: true, advisorTokens: 2, tank: makeTank("human2", 400, 336) }),
        ],
        currentPlayerIndex: 0,
        turn: 1,
        roundNumber: 1,
        windForce: 0,
        gravity: 260,
        localShotContext: { playerCountAtMatchStart: 2, isFirstShotOfRound: true },
      },
      width: 800,
      height: 480,
      heights: [...terrain.getHeightmap()],
      materials: [...terrain.getMaterials()],
    };
    const workers: AdvisorWorker[] = [];
    let view: AdvisorView = { objective: "OPTIMISER_PROFIT", status: "idle" };
    const controller = new AdvisorController(
      {
        capture: () => {
          if (shouldThrowOnCapture) throw new Error("CAPTURE_BOOM");
          return snapshot;
        },
        apply: vi.fn(() => true),
        isFreeAdvisor: () => false,
        getTokens: () => tokens,
        debitToken: () => {
          if (tokens < 1) return false;
          tokens -= 1;
          return true;
        },
        refundToken: () => {
          tokens += 1;
        },
      },
      () => {
        const w: AdvisorWorker = { onmessage: null, onerror: null, onmessageerror: null, postMessage: vi.fn(), terminate: vi.fn() };
        workers.push(w);
        return w;
      },
      (next) => {
        view = next;
      },
    );

    controller.request();
    expect(tokens).toBe(1);
    shouldThrowOnCapture = true;
    workers[0].onmessage?.({ data: { advice: null } } as MessageEvent<unknown>);

    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(tokens).toBe(2);
    expect(view).toMatchObject({ status: "error", result: undefined, tokens: 2 });
    expect(errSpy).toHaveBeenCalled();

    // Controller remains unlocked and accepts a subsequent request
    shouldThrowOnCapture = false;
    controller.request();
    expect(workers).toHaveLength(2);
    expect(tokens).toBe(1);
    expect(view).toMatchObject({ status: "calculating", tokens: 1 });
  });

  it("blocks request, setObjective, and toggleLock while announcement controls are locked", () => {
    let locked = true;
    const f = fixture({ initialTokens: { human1: 2, human2: 2 } });
    const create = vi.fn(() => ({
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage: vi.fn(),
      terminate: vi.fn(),
    }));
    let view: AdvisorView = { objective: "OPTIMISER_PROFIT", status: "idle" };
    const controller = new AdvisorController(
      {
        capture: () => f.snapshot,
        apply: vi.fn(() => true),
        isControlsLocked: () => locked,
        isFreeAdvisor: () => false,
        getTokens: (id) => f.tokens.get(id) ?? 0,
        debitToken: (id) => {
          const cur = f.tokens.get(id) ?? 0;
          if (cur < 1) return false;
          f.tokens.set(id, cur - 1);
          return true;
        },
        refundToken: (id) => {
          f.tokens.set(id, (f.tokens.get(id) ?? 0) + 1);
        },
      },
      create,
      (next) => {
        view = next;
      },
    );

    controller.setObjective("SURVIE");
    controller.toggleLock("human2");
    controller.request();

    expect(view.objective).toBe("OPTIMISER_PROFIT");
    expect(view.lockedTargetId).toBeUndefined();
    expect(view.status).toBe("idle");
    expect(create).not.toHaveBeenCalled();
    expect(f.tokens.get("human1")).toBe(2);

    locked = false;
    controller.setObjective("SURVIE");
    controller.toggleLock("human2");
    controller.request();
    expect(view.objective).toBe("SURVIE");
    expect(view.lockedTargetId).toBe("human2");
    expect(view.status).toBe("calculating");
    expect(create).toHaveBeenCalledOnce();
    expect(f.tokens.get("human1")).toBe(1);
  });

  it("cancels and refunds an in-flight advisor calculation when weather changes before apply", () => {
    const f = fixture({ initialTokens: { human1: 2, human2: 2 } });
    f.snapshot!.state.weather = { model: "gust-v4", baseSpeed: 10, gustSpeed: -90, referenceY: 300 };

    f.controller.request();
    expect(f.tokens.get("human1")).toBe(1);
    expect(f.view.status).toBe("calculating");

    // Weather changes on cycle advance before the worker replies
    f.snapshot = {
      ...f.snapshot!,
      state: {
        ...f.snapshot!.state,
        weather: { model: "gust-v4", baseSpeed: 10, gustSpeed: 140, referenceY: 300 },
      },
    };
    f.controller.refresh();
    expect(f.worker.terminate).toHaveBeenCalledOnce();
    expect(f.tokens.get("human1")).toBe(2);
    expect(f.view.status).toBe("idle");
    expect(f.apply).not.toHaveBeenCalled();
  });
});
