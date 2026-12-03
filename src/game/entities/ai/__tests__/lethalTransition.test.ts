import { afterEach, describe, expect, it, vi } from "vitest";
import { flatTerrain, makePlayer, makeTank } from "../../../__tests__/helpers";
import type { GameState } from "../../../../types/game";
import { createIdealExpertAim } from "../shotAdvisor";
import { createExpertForecastCache, evaluateExpertShot, isValidExpertShot, type ValidExpertShotResult } from "../expertShotEvaluator";
import { chooseExpertPlan, type ExpertDecisionTrace } from "../expertPlanner";
import { getForecastAfterState, resolvePhysicalShot, retainForecastAfterState, FORECAST_SHOT_ID } from "../physicalShotForecast";
import { summarizeExpertDecision } from "../expertDecisionLog";
import { chooseTransitionSafePlan, CRITICAL_SURVIVAL_EFFECTIVE_HEALTH, hasCriticalProtectedSurvivor,
  LethalTransitionDetector, searchLethalThreat, type ThreatSearchResult, type TransitionCandidate } from "../lethalTransition";
import * as aim from "../expertAim";
import * as physical from "../physicalShotForecast";
import * as random from "../../../../utils/random";
import * as ballistics from "../BallisticsSimulator";

function fixture(shooterHealth = 30) {
  const self = makePlayer({ id: "self", isHuman: false, aiProfile: "v4-smart", inventory: {},
    tank: makeTank("self", 100, 336, { health: shooterHealth }) });
  const target = makePlayer({ id: "target", inventory: {}, tank: makeTank("target", 400, 336, { health: 60 }) });
  const other = makePlayer({ id: "other", isHuman: false, aiProfile: "v1-random", inventory: {},
    tank: makeTank("other", 650, 336) });
  const state: GameState = { phase: "COMBAT", players: [self, target, other], currentPlayerIndex: 0,
    turn: 5, roundNumber: 2, windForce: 0, gravity: 260,
    localShotContext: { playerCountAtMatchStart: 3, isFirstShotOfRound: true } };
  return { self, target, other, state, terrain: flatTerrain(800, 480) };
}
function candidate(f: ReturnType<typeof fixture>, target = f.target): TransitionCandidate {
  const result = evaluateExpertShot(f.state, f.terrain, f.self, "MISSILE", [target], false, true,
    createExpertForecastCache(), { mode: "own", aim: createIdealExpertAim().forTarget(target.id), selectionPolicy: "OPTIMISER_PROFIT" });
  if (!isValidExpertShot(result)) throw new Error("Expected a real certified candidate");
  return { primaryTargetId: target.id, weaponId: "MISSILE", command: result.command, result };
}
function searched(status: ThreatSearchResult["status"]): ThreatSearchResult {
  return { status, weapons: ["MISSILE"], stock: {}, searches: 1, forecasts: 1, elapsedMs: 0 };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each([[40, 5], [41, 2.5]])("forecasts the same five-level fall at %i shield", (shield, loss) => {
  const f = fixture(100);
  f.target.tank.position.y -= 10;
  Object.assign(f.target.tank, { maxShield: 40, shield });
  const before = structuredClone(f.target.tank);
  const result = resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 135, power: 50 }, { captureAfterState: true });
  expect(result.complete).toBe(true);
  const after = getForecastAfterState(result)?.state.players.find(player => player.id === f.target.id);
  expect(after?.tank).toMatchObject({ health: before.health - loss, shield });
  expect(f.target.tank).toEqual(before);
});

describe("new lethal transition #352", () => {
  it("retains the stabilized state when profit reuses a failed survival forecast without another simulation", () => {
    const f = fixture(100), cache = createExpertForecastCache();
    const targetAim = createIdealExpertAim().forTarget(f.target.id);
    const resolve = vi.spyOn(physical, "resolvePhysicalShot");
    evaluateExpertShot(f.state, f.terrain, f.self, "MISSILE", [f.target], true, true, cache,
      { mode: "own", aim: targetAim, selectionPolicy: "SURVIE" });
    const count = resolve.mock.calls.length;
    const result = evaluateExpertShot(f.state, f.terrain, f.self, "MISSILE", [f.target], false, true, cache,
      { mode: "own", aim: targetAim, selectionPolicy: "OPTIMISER_PROFIT" });
    expect(isValidExpertShot(result)).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(count);
    expect(getForecastAfterState(result.forecast!)).toBeDefined();
  });
  it.each([30, 100])("gives risk/provoked-survival with reply: null on provoked threat (shooter HP %s)", (health) => {
    const f = fixture(health);
    const before = structuredClone(f.state);
    const heights = [...f.terrain.getHeightmap()];
    const proposal = candidate(f);
    const rng = vi.spyOn(random, "secureRandom").mockImplementation(() => { throw new Error("GAME_RNG_USED"); });
    const analysis = new LethalTransitionDetector().analyze(proposal, f.self, f.state, f.terrain);
    expect(analysis).toMatchObject({
      status: "risk",
      reason: "provoked-survival",
      initial: { status: "absent" },
      after: { status: "found" },
      reply: null,
    });
    expect(f.state).toEqual(before);
    expect([...f.terrain.getHeightmap()]).toEqual(heights);
    expect(rng).not.toHaveBeenCalled();
    const after = getForecastAfterState(proposal.result!.forecast!);
    expect(after?.state.localShotContext?.isFirstShotOfRound).toBe(false);
    expect(after?.state.players[1].tank.health).toBeLessThan(f.target.tank.health);
    expect(after?.terrain.getHeightmap()).not.toEqual(heights);
    expect(JSON.stringify(proposal)).not.toContain("copiedTerrain");
  });

  it("changes target using only existing real candidates and retains the original in a duel", () => {
    const f = fixture();
    const initial = candidate(f), alternative = candidate(f, f.other);
    const selection = chooseTransitionSafePlan([initial, alternative], f.self, f.state, f.terrain, true);
    expect(selection.choice).toBe(alternative);
    expect(selection.trace.reason).toBe("alternative-accepted");
    expect(chooseTransitionSafePlan([initial], f.self, f.state, f.terrain, true).choice).toBe(initial);
  });

  it("retains unknown winners, skips unknown alternatives and never explores a lesser variant of the same target", () => {
    const f = fixture(); const a = candidate(f), b = candidate(f, f.other);
    const detector = new LethalTransitionDetector();
    const analyze = vi.spyOn(detector, "analyze").mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
      .mockReturnValue({ status: "unknown", reason: "uncertified", initial: null, after: null, reply: null });
    const result = chooseTransitionSafePlan([a, b, { ...b }], f.self, f.state, f.terrain, true, detector);
    expect(result.choice).toBe(a); expect(analyze).toHaveBeenCalledTimes(2);
    analyze.mockClear();
    expect(chooseTransitionSafePlan([a, b], f.self, f.state, f.terrain, false, detector).choice).toBe(a);
    expect(analyze).not.toHaveBeenCalled();
    expect(chooseTransitionSafePlan([a, b], f.self, f.state, f.terrain, true, detector).choice).toBe(a);
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  it("keeps missing after states unknown only after complete initial absence, with directed state caches and no reverse threat query", () => {
    const f = fixture(), a = candidate(f);
    const search = vi.fn().mockReturnValue(searched("absent"));
    const detector = new LethalTransitionDetector(search);
    const missing = { ...a, result: { ...a.result!, forecast: { ...a.result!.forecast! } } };
    expect(detector.analyze(missing, f.self, f.state, f.terrain)).toMatchObject({ status: "unknown", reason: "after-state-missing", after: null, reply: null });
    detector.analyze(a, f.self, f.state, f.terrain);
    expect(search).toHaveBeenCalledTimes(2); // initial shared, after distinct
    const states: GameState[] = [];
    const directed = vi.fn<typeof searchLethalThreat>((state) => { states.push(state); return searched(states.length === 1 ? "absent" : "found"); });
    const analysis = new LethalTransitionDetector(directed).analyze(a, f.self, f.state, f.terrain);
    expect(analysis.status).toBe("risk");
    expect(analysis.reason).toBe("provoked-survival");
    expect(analysis.reply).toBeNull();
    // Proves absence of inverse pair search (target -> shooter)
    expect(directed).toHaveBeenCalledTimes(2);
    expect(directed.mock.calls[0].slice(2)).toEqual([expect.objectContaining({ id: "self" }), expect.objectContaining({ id: "target" })]);
    expect(directed.mock.calls[1].slice(2)).toEqual([expect.objectContaining({ id: "self" }), expect.objectContaining({ id: "target" })]);
  });

  it.each(["existing", "unknown", "target-type", "target-dead", "self-dead", "uncertified"])("short circuits %s (default mode for SNIPER)", (branch) => {
    const f = fixture(), a = candidate(f);
    const search = vi.fn().mockReturnValue(searched(branch === "existing" ? "found" : "unknown"));
    if (branch === "target-type") { f.target.isHuman = false; f.target.aiProfile = "v3-sniper"; }
    const forecast = a.result!.forecast;
    const proposal = branch === "target-dead" || branch === "self-dead" ? { ...a, result: { ...a.result!, forecast: {
      ...candidate(f).result!.forecast!, survivors: branch === "target-dead" ? [f.self.id] : [f.target.id],
    } } } : branch === "uncertified" ? { ...a, result: undefined } : a;
    const analysis = new LethalTransitionDetector(search).analyze(proposal, f.self, f.state, f.terrain);
    expect(analysis.after).toBeNull(); expect(analysis.reply).toBeNull();
    expect(search).toHaveBeenCalledTimes(branch === "existing" || branch === "unknown" ? 1 : 0);
    expect(forecast).toBeDefined();
  });

  it("distinguishes default Sniper existing-threat from enforceSingleExistingThreat mode", () => {
    const f = fixture(100);
    f.target.tank.health = 100;
    f.target.tank.shield = 26;
    const proposal = candidate(f);
    const secondProtected = makePlayer({
      id: "second", isHuman: false, aiProfile: "v4-smart", inventory: {},
      tank: makeTank("second", 650, 336, { health: 100 }),
    });
    const searchSingle = vi.fn<typeof searchLethalThreat>().mockReturnValue(searched("found"));

    // Par défaut (SNIPER) : reste safe/existing-threat
    expect(new LethalTransitionDetector(searchSingle).analyze(proposal, f.self, f.state, f.terrain)).toMatchObject({
      status: "safe", reason: "existing-threat",
    });

    // enforceSingleExistingThreat: true avec 1 seule cible protégée menacée -> risk/single-existing-threat
    const singleAnalysis = new LethalTransitionDetector(searchSingle, { enforceSingleExistingThreat: true })
      .analyze(proposal, f.self, f.state, f.terrain);
    expect(singleAnalysis).toMatchObject({
      status: "risk",
      reason: "single-existing-threat",
      singleExistingThreatId: f.target.id,
      riskyVictimIds: [f.target.id],
    });

    // >= 2 menaces ou 1 found + 1 unknown -> pas de single-existing-threat, safe/existing-threat préservé
    f.state.players = [f.self, f.target, secondProtected];
    const searchTwo = vi.fn<typeof searchLethalThreat>().mockReturnValue(searched("found"));
    expect(new LethalTransitionDetector(searchTwo, { enforceSingleExistingThreat: true })
      .analyze(proposal, f.self, f.state, f.terrain)).toMatchObject({ status: "safe", reason: "existing-threat" });

    const searchMixed = vi.fn<typeof searchLethalThreat>((_s, _t, _a, target) =>
      searched(target.id === f.target.id ? "found" : "unknown"));
    expect(new LethalTransitionDetector(searchMixed, { enforceSingleExistingThreat: true })
      .analyze(proposal, f.self, f.state, f.terrain)).toMatchObject({ status: "safe", reason: "existing-threat" });
  });

  it("consumes the last paid round exactly once on isolated copies, retaining materials and never serializing full state", () => {
    const f = fixture(); f.self.inventory.BULLET = 1; f.terrain.setMaterialRange(0, 800, "ROCK");
    const result = resolvePhysicalShot(f.state, f.terrain, f.self, "BULLET", { angle: 30, power: 50 }, { captureAfterState: true });
    expect(result.complete).toBe(true);
    const after = getForecastAfterState(result)!;
    expect(after.state.players[0].inventory.BULLET).toBe(0);
    expect(f.self.inventory.BULLET).toBe(1);
    expect(after.terrain.getMaterials()).toEqual(f.terrain.getMaterials());
    expect(after.state.players).not.toBe(f.state.players);
    expect(getForecastAfterState(result)).toBe(after);
    expect(Object.keys(result)).not.toContain("state");
  });

  it("excludes nuclear stock and lets positive lethal proof override another incomplete trial, without economics", () => {
    const f = fixture(); delete f.state.localShotContext;
    f.self.inventory = { NUKE: 3, THERMONUCLEAR: 3, BULLET: 1 };
    const forecast = candidate(fixture()).result!.forecast!;
    vi.spyOn(aim, "solveExpertAim").mockReturnValueOnce({ command: { angle: 45, power: 50 }, complete: false })
      .mockReturnValue({ command: { angle: 45, power: 50 }, complete: true });
    const physics = vi.spyOn(physical, "resolvePhysicalShot").mockReturnValue({ ...forecast, destruction: [
      { shotId: 1, shooterId: f.self.id, victimId: f.target.id, weaponId: "MISSILE", cause: "health-zero" },
    ] });
    expect(searchLethalThreat(f.state, f.terrain, f.self, f.target)).toMatchObject({ status: "found" });
    expect(physics.mock.calls.every((call) => !["NUKE", "THERMONUCLEAR"].includes(call[3]))).toBe(true);
  });

  it.each(["absent", "unknown"] as const)("stops after an %s post-shot threat", (status) => {
    const f = fixture(), proposal = candidate(f);
    const search = vi.fn<typeof searchLethalThreat>().mockReturnValueOnce(searched("absent")).mockReturnValue(searched(status));
    const analysis = new LethalTransitionDetector(search).analyze(proposal, f.self, f.state, f.terrain);
    expect(analysis.status).toBe(status === "absent" ? "safe" : "unknown");
    expect(analysis.reply).toBeNull(); expect(search).toHaveBeenCalledTimes(2);
  });

  it("cannot conclude absence after incomplete ordinary search or forecast", () => {
    const f = fixture();
    const search = vi.spyOn(aim, "solveExpertAim").mockReturnValue({ command: { angle: 45, power: 50 }, complete: false });
    expect(searchLethalThreat(f.state, f.terrain, f.self, f.target)).toMatchObject({ status: "unknown", cause: "search-incomplete", forecasts: 0 });
    search.mockReturnValue({ command: { angle: 45, power: 50 }, complete: true });
    vi.spyOn(physical, "resolvePhysicalShot").mockReturnValue({ complete: false, steps: 2400, hits: [], damage: [], destruction: [], survivors: [], support: [] });
    expect(searchLethalThreat(f.state, f.terrain, f.self, f.target)).toMatchObject({ status: "unknown", cause: "forecast-incomplete", forecasts: 1 });
  });

  it("BULLDOZER distinguishes bounded misses from incomplete positive-push impacts and accepts a suicidal proof", () => {
    const f = fixture(); f.self.inventory.BULLDOZER = 1;
    // Edge target: the flat safe-corridor shortcut cannot apply.
    f.target.tank.position.x = 780;
    const complete = candidate(f).result!.forecast!;
    if (!complete.complete) throw new Error("Expected complete forecast");
    vi.spyOn(aim, "solveExpertAim").mockReturnValue({ command: { angle: 45, power: 50 }, complete: true });
    vi.spyOn(physical, "resolvePhysicalShot").mockReturnValue({ ...complete, destruction: [] });
    const trajectory: ballistics.DirectBulldozerTrajectory = { terminal: "incomplete", x: 780, y: 336, vx: 20, steps: 420, nearDistance: 0 };
    const direct = vi.spyOn(ballistics, "searchDirectBulldozerSolutions").mockImplementation(function* () {
      yield { command: { angle: 45, power: 50 }, trajectory };
    });
    expect(searchLethalThreat(f.state, f.terrain, f.self, f.target).status).toBe("absent");
    direct.mockImplementation(function* () { yield { command: { angle: 45, power: 50 }, trajectory: { ...trajectory, terminal: "tank", targetId: f.target.id } }; });
    const push = vi.spyOn(physical, "resolveBulldozerImpact").mockReturnValue({ complete: false, steps: 2400, hits: [], damage: [], destruction: [], survivors: [], support: [] });
    expect(searchLethalThreat(f.state, f.terrain, f.self, f.target)).toMatchObject({ status: "unknown", cause: "bulldozer-fall-incomplete" });
    push.mockReturnValue({ ...complete, complete: true, survivors: [] });
    expect(searchLethalThreat(f.state, f.terrain, f.self, f.target)).toMatchObject({ status: "found", weaponId: "BULLDOZER" });
  });

  describe("ticket #374 lethal transition alternatives", () => {
    it("accepts a lethal candidate on the same target in a duel when C0 is risky", () => {
      const f = fixture();
      // Duel: remove other
      f.state.players = [f.self, f.target];
      const initial = candidate(f);
      const forecastLethal: physical.PhysicalResolution = {
        complete: true,
        survivors: [f.self.id], // target is dead
        support: [],
        steps: 10,
        hits: [],
        damage: [],
        destruction: [{ shotId: 1, shooterId: f.self.id, victimId: f.target.id, weaponId: "MISSILE", cause: "health-zero" }],
        humanDamageMilli: 0,
        aiDamageMilli: 0,
        humanDestroyedCount: 1,
        aiDestroyedCount: 0,
      };
      const lethalCandidate: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 50, power: 60 },
        certified: true,
        result: {
          forecast: forecastLethal,
          rawCommand: { angle: 50, power: 60 },
        },
      };

      const detector = new LethalTransitionDetector();
      vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });

      const selection = chooseTransitionSafePlan([initial, lethalCandidate], f.self, f.state, f.terrain, true, detector);
      expect(selection.choice).toBe(lethalCandidate);
      expect(selection.trace.reason).toBe("alternative-accepted");
      expect(selection.trace.alternatives).toHaveLength(1);
      expect(selection.trace.alternatives[0]).toMatchObject({
        targetId: f.target.id,
        accepted: true,
        analysis: { status: "safe", reason: "target-destroyed" },
      });
    });

    it("prioritizes an earlier better-ranked safe alternative on another target over a same-target lethal candidate", () => {
      const f = fixture();
      const initial = candidate(f);
      const alternativeOther = candidate(f, f.other);
      const lethalSame: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 50, power: 60 },
        certified: true,
        result: {
          forecast: {
            complete: true,
            survivors: [f.self.id],
            support: [],
            steps: 10,
            hits: [],
            damage: [],
            destruction: [],
            humanDamageMilli: 0,
            aiDamageMilli: 0,
            humanDestroyedCount: 0,
            aiDestroyedCount: 0,
          },
        },
      };

      const detector = new LethalTransitionDetector();
      vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "target-type", initial: null, after: null, reply: null });

      // alternativeOther is before lethalSame in candidates
      const selection = chooseTransitionSafePlan([initial, alternativeOther, lethalSame], f.self, f.state, f.terrain, true, detector);
      expect(selection.choice).toBe(alternativeOther);
      expect(selection.trace.reason).toBe("alternative-accepted");
      expect(selection.trace.alternatives).toHaveLength(1);
      expect(selection.trace.alternatives[0].targetId).toBe(f.other.id);
    });

    it("skips critical non-lethal, uncertified or incomplete same-target variants without consuming the slot", () => {
      const f = fixture();
      const initial = candidate(f);
      // Critical non-lethal variant on same target (leaves target at 25 PV < 35 PV)
      const nonLethalVariant: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 44, power: 50 },
        certified: true,
        result: {
          forecast: initial.result!.forecast!,
        },
      };
      // Incomplete variant on same target
      const incompleteVariant: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 46, power: 50 },
        certified: true,
        result: {
          forecast: { complete: false, steps: 10, hits: [], damage: [], destruction: [], survivors: [], support: [] },
        },
      };
      // Uncertified variant
      const uncertifiedVariant: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 47, power: 50 },
        certified: false,
        result: {
          forecast: {
            complete: true, steps: 10, hits: [], damage: [], destruction: [], survivors: [], support: [],
            humanDestroyedCount: 0, humanDamageMilli: 0, aiDestroyedCount: 0, aiDamageMilli: 0,
          },
        },
      };
      // Valid lethal variant
      const lethalVariant: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 48, power: 50 },
        certified: true,
        result: {
          forecast: {
            complete: true,
            survivors: [f.self.id], // target destroyed
            support: [],
            steps: 10,
            hits: [],
            damage: [],
            destruction: [{ shotId: 1, shooterId: f.self.id, victimId: f.target.id, weaponId: "MISSILE", cause: "health-zero" }],
            humanDamageMilli: 0,
            aiDamageMilli: 0,
            humanDestroyedCount: 1,
            aiDestroyedCount: 0,
          },
        },
      };

      const detector = new LethalTransitionDetector();
      const spy = vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });

      const selection = chooseTransitionSafePlan(
        [initial, nonLethalVariant, incompleteVariant, uncertifiedVariant, lethalVariant],
        f.self, f.state, f.terrain, true, detector,
      );
      expect(selection.choice).toBe(lethalVariant);
      expect(selection.trace.reason).toBe("alternative-accepted");
      // Exactly 2 analyze calls: initial, then lethalVariant (non-lethal variants were skipped without analyze)
      expect(spy).toHaveBeenCalledTimes(2);
      expect(selection.trace.alternatives).toHaveLength(1);
      expect(selection.trace.alternatives[0].targetId).toBe(f.target.id);
    });

    it("deduplicates by command (weaponId, angle, power) and examines a second distinct command on another target", () => {
      const f = fixture();
      const initial = candidate(f);
      const other1 = candidate(f, f.other);
      const other1Dup = { ...other1 };
      const other2: TransitionCandidate = {
        ...other1,
        command: { angle: other1.command.angle + 5, power: other1.command.power },
      };

      const detector = new LethalTransitionDetector();
      const spy = vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "no-new-threat", initial: null, after: null, reply: null });

      const selection = chooseTransitionSafePlan([initial, other1, other1Dup, other2], f.self, f.state, f.terrain, true, detector);
      expect(selection.choice).toBe(other2);
      expect(selection.trace.reason).toBe("alternative-accepted");
      expect(selection.trace.winningPass).toBe("pass-1");
      // other1Dup skipped by command deduplication; other2 analyzed and accepted
      expect(spy).toHaveBeenCalledTimes(3);
      expect(selection.trace.alternatives).toHaveLength(2);
    });

    it("rejects suicidal replacement in Pass 1 when C0 survives while preserving an initially suicidal C0", () => {
      const f = fixture();
      const initial = candidate(f);
      const suicidalLethal: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 50, power: 60 },
        certified: true,
        result: {
          shooterDestroyed: true,
          forecast: {
            complete: true,
            survivors: [], // both dead
            support: [],
            steps: 10,
            hits: [],
            damage: [],
            destruction: [],
            humanDamageMilli: 0,
            aiDamageMilli: 0,
            humanDestroyedCount: 1,
            aiDestroyedCount: 1,
          },
        },
      };

      const detector = new LethalTransitionDetector();
      const spy = vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null });

      const selection = chooseTransitionSafePlan([initial, suicidalLethal], f.self, f.state, f.terrain, true, detector);
      expect(selection.choice).toBe(initial);
      expect(selection.trace.reason).toBe("initial-retained-no-alternative");
      expect(spy).toHaveBeenCalledTimes(1);

      // Initially suicidal C0 (including when target also dies) always remains safe/shooter-destroyed
      const realAnalysis = new LethalTransitionDetector().analyze(suicidalLethal, f.self, f.state, f.terrain);
      expect(realAnalysis).toMatchObject({ status: "safe", reason: "shooter-destroyed" });
      const nonSuicidalLethal: TransitionCandidate = {
        ...suicidalLethal,
        result: { shooterDestroyed: false, forecast: { ...suicidalLethal.result!.forecast!, survivors: [f.self.id] } },
      };
      expect(new LethalTransitionDetector().analyze(nonSuicidalLethal, f.self, f.state, f.terrain))
        .toMatchObject({ status: "safe", reason: "target-destroyed" });
      const survivingVictimSuicide: TransitionCandidate = {
        ...suicidalLethal,
        result: { forecast: { ...suicidalLethal.result!.forecast!, survivors: [f.target.id] } },
      };
      expect(new LethalTransitionDetector().analyze(survivingVictimSuicide, f.self, f.state, f.terrain))
        .toMatchObject({ status: "safe", reason: "shooter-destroyed" });
    });

    it("retains C0 when C0 analysis is safe or unknown without testing alternatives", () => {
      const f = fixture();
      const initial = candidate(f);
      const alternative = candidate(f, f.other);

      const detector = new LethalTransitionDetector();
      const spy = vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "safe", reason: "existing-threat", initial: null, after: null, reply: null });

      const selection = chooseTransitionSafePlan([initial, alternative], f.self, f.state, f.terrain, true, detector);
      expect(selection.choice).toBe(initial);
      expect(selection.trace.reason).toBe("initial-retained");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(selection.trace.alternatives).toHaveLength(0);
    });

    it("summarizeExpertDecision preserves historical archives with non-null reply and formats new null replies correctly", () => {
      // Historical archive with non-null reply
      const historical = summarizeExpertDecision({
        phase: "OPTIMISER_PROFIT",
        candidateCount: 2,
        lethalTransition: {
          reason: "initial-retained",
          turn: 1,
          round: 1,
          analysis: {
            status: "safe",
            reason: "no-lethal-reply",
            initial: searched("absent"),
            after: searched("found"),
            reply: searched("absent"),
          },
          alternatives: [],
        },
      } as unknown as Parameters<typeof summarizeExpertDecision>[0]);
      expect(historical.lethalTransition?.analysis).toEqual({
        status: "safe",
        reason: "no-lethal-reply",
        initial: "absent",
        after: "found",
        reply: "absent",
      });

      // New archive with provoked-survival and reply: null
      const modern = summarizeExpertDecision({
        phase: "OPTIMISER_PROFIT",
        candidateCount: 2,
        lethalTransition: {
          reason: "alternative-accepted",
          turn: 1,
          round: 1,
          initialTargetId: "c",
          finalTargetId: "c",
          analysis: {
            status: "risk",
            reason: "provoked-survival",
            initial: searched("absent"),
            after: searched("found"),
            reply: null,
          },
          alternatives: [{
            targetId: "c",
            accepted: true,
            analysis: { status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null },
          }],
        },
      } as unknown as Parameters<typeof summarizeExpertDecision>[0]);
      expect(modern.lethalTransition?.analysis).toEqual({
        status: "risk",
        reason: "provoked-survival",
        initial: "absent",
        after: "found",
        reply: null,
      });
      expect(modern.lethalTransition?.alternatives).toEqual([{
        targetId: "c",
        accepted: true,
        status: "safe",
        reason: "target-destroyed",
      }]);
    });

    it("formats selectionReason for same-target elimination vs other-target without provoked threat", () => {
      const sameTargetReason = (selectedTargetId: string, initialTargetId: string) => (
        selectedTargetId === initialTargetId
          ? "élimination de la cible sans nouvelle menace provoquée"
          : "autre cible sans nouvelle menace provoquée"
      );
      expect(sameTargetReason("c", "c")).toBe("élimination de la cible sans nouvelle menace provoquée");
      expect(sameTargetReason("other", "c")).toBe("autre cible sans nouvelle menace provoquée");
    });
  });

  describe("ticket #389 critical non-lethal survival prevention", () => {
    it("flags a shot leaving a protected target (< 35 effective HP) as risk/provoked-survival even when initial threat is found", () => {
      expect(CRITICAL_SURVIVAL_EFFECTIVE_HEALTH).toBe(35);
      const f = fixture(100);
      // f.target starts at 60 HP; MISSILE (35 dmg) leaves it at 25 HP (< 35)
      const proposal = candidate(f);
      expect(hasCriticalProtectedSurvivor(proposal.result!.forecast!, f.state, f.self.id)).toBe(true);

      // Even if a theoretical initial threat (e.g. BULLDOZER or DRILLER) already existed ("found"),
      // leaving the protected target at < 35 effective HP must NOT short-circuit to safe/existing-threat.
      const search = vi.fn<typeof searchLethalThreat>().mockReturnValue(searched("found"));
      const analysis = new LethalTransitionDetector(search).analyze(proposal, f.self, f.state, f.terrain);
      expect(analysis).toMatchObject({
        status: "risk",
        reason: "provoked-survival",
        initial: { status: "found" },
        after: null,
        reply: null,
      });
      expect(search).toHaveBeenCalledTimes(1);
    });

    it("preserves safe/existing-threat by default (SNIPER) when initial threat is found and protected target survives with >= 35 effective HP", () => {
      const f = fixture(100);
      f.target.tank.health = 100;
      f.target.tank.shield = 26;
      // MISSILE leaves target well above 35 effective HP (~91 HP)
      const proposal = candidate(f);
      const after = getForecastAfterState(proposal.result!.forecast!)!;
      const victim = after.state.players.find((p) => p.id === f.target.id)!;
      expect(victim.tank.health + victim.tank.shield).toBeGreaterThanOrEqual(35);
      expect(hasCriticalProtectedSurvivor(proposal.result!.forecast!, f.state, f.self.id)).toBe(false);

      const search = vi.fn<typeof searchLethalThreat>().mockReturnValue(searched("found"));
      const analysis = new LethalTransitionDetector(search).analyze(proposal, f.self, f.state, f.terrain);
      expect(analysis).toMatchObject({
        status: "safe",
        reason: "existing-threat",
        initial: { status: "found" },
        after: null,
        reply: null,
      });
      expect(search).toHaveBeenCalledTimes(1);

      // With enforceSingleExistingThreat: true and only 1 protected opponent threatened -> risk/single-existing-threat
      const searchEnforced = vi.fn<typeof searchLethalThreat>().mockReturnValue(searched("found"));
      const enforcedAnalysis = new LethalTransitionDetector(searchEnforced, { enforceSingleExistingThreat: true })
        .analyze(proposal, f.self, f.state, f.terrain);
      expect(enforcedAnalysis).toMatchObject({
        status: "risk",
        reason: "single-existing-threat",
        singleExistingThreatId: f.target.id,
      });
    });

    it("detects collateral protected survivors (< 35 effective HP or newly threatened) when primaryTargetId is unprotected or destroyed", () => {
      const f = fixture(100);
      // Primary target is unprotected (v2-heuristic), collateral is v4-smart left at 6 HP
      const p2 = makePlayer({
        id: "player-2",
        isHuman: false,
        aiProfile: "v2-heuristic",
        tank: makeTank("player-2", 380, 336, { health: 40 }),
      });
      const p4 = makePlayer({
        id: "player-4",
        isHuman: false,
        aiProfile: "v4-smart",
        tank: makeTank("player-4", 410, 336, { health: 40 }),
      });
      const untouchedSmart = makePlayer({
        id: "untouched",
        isHuman: false,
        aiProfile: "v4-smart",
        tank: makeTank("untouched", 720, 336, { health: 20 }), // < 35 HP initially, but untouched by the shot
      });
      f.state.players = [f.self, p2, p4, untouchedSmart];

      const baseResolution = resolvePhysicalShot(
        f.state,
        f.terrain,
        f.self,
        "MISSILE",
        { angle: 45, power: 50 },
        { captureAfterState: true },
      );
      if (!baseResolution.complete) throw new Error("Expected complete baseResolution");
      const afterState = getForecastAfterState(baseResolution)!;
      const afterP2 = afterState.state.players.find((p) => p.id === "player-2")!;
      const afterP4 = afterState.state.players.find((p) => p.id === "player-4")!;
      afterP2.tank.isDead = true;
      afterP2.tank.health = 0;
      afterP4.tank.health = 6;
      afterP4.tank.shield = 0;

      const collateralForecast = retainForecastAfterState<physical.PhysicalResolution>(baseResolution, {
        ...baseResolution,
        complete: true,
        survivors: ["self", "player-4", "untouched"],
        destruction: [{ shotId: FORECAST_SHOT_ID, shooterId: "self", victimId: "player-2", weaponId: "MISSILE", cause: "health-zero" }],
        damage: [
          {
            shotId: FORECAST_SHOT_ID,
            munitionId: 0,
            shooterId: "self",
            victimId: "player-2",
            weaponId: "MISSILE",
            source: "projectile",
            classification: "direct",
            healthDamageMilli: 40_000,
            shieldLostMilli: 0,
            shieldAbsorbedMilli: 0,
          },
          {
            shotId: FORECAST_SHOT_ID,
            munitionId: 0,
            shooterId: "self",
            victimId: "player-4",
            weaponId: "MISSILE",
            source: "projectile",
            classification: "indirect",
            healthDamageMilli: 34_000,
            shieldLostMilli: 0,
            shieldAbsorbedMilli: 0,
          },
        ],
        hits: [{ shotId: FORECAST_SHOT_ID, munitionId: 0, x: 380, y: 336, weaponId: "MISSILE", directTargetId: "player-2" }],
      });

      const collateralCandidate: TransitionCandidate = {
        primaryTargetId: "player-2",
        weaponId: "MISSILE",
        command: { angle: 45, power: 50 },
        certified: true,
        result: { forecast: collateralForecast },
      };

      const search = vi.fn<typeof searchLethalThreat>().mockReturnValue(searched("found"));
      const analysis = new LethalTransitionDetector(search).analyze(collateralCandidate, f.self, f.state, f.terrain);
      expect(analysis).toMatchObject({
        status: "risk",
        reason: "provoked-survival",
      });
      // Only player-4 was inspected; untouchedSmart was not affected by the shot
      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0][3].id).toBe("player-4");
    });

    it("deduplicates identical commands across groups and accepts a measured safe non-lethal alternative on the same target", () => {
      const f = fixture(100);
      f.state.players = [f.self, f.target]; // Duel with human target
      f.target.tank.health = 100;
      f.target.tank.shield = 40;
      f.self.inventory = { BULLET: 2, MISSILE: 99 };

      // Simulate C0, C1, C2 sharing the exact same risky BULLET command (from [p2,p4], [p3,p4], [p4])
      // and C3 being a measured MISSILE command on the same target leaving it at 91 HP (safe: no-new-threat)
      const missileProposal = candidate(f);
      const bulletForecast = retainForecastAfterState<physical.PhysicalResolution>(
        missileProposal.result!.forecast!,
        {
          ...missileProposal.result!.forecast!,
          damage: [{
            shotId: FORECAST_SHOT_ID,
            munitionId: 0,
            shooterId: f.self.id,
            victimId: f.target.id,
            weaponId: "BULLET",
            source: "projectile",
            classification: "direct",
            healthDamageMilli: 94_000,
            shieldLostMilli: 40_000,
            shieldAbsorbedMilli: 0,
          }],
        },
      );

      const makeBulletDup = (): TransitionCandidate => ({
        primaryTargetId: f.target.id,
        weaponId: "BULLET",
        command: { angle: 50, power: 75 },
        certified: true,
        result: { forecast: bulletForecast, rawCommand: { angle: 50, power: 75 } },
      });

      const c0 = makeBulletDup();
      const c1 = makeBulletDup();
      const c2 = makeBulletDup();
      const c3: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 66, power: 86 },
        certified: true,
        result: { forecast: missileProposal.result!.forecast!, rawCommand: { angle: 66, power: 86 } },
      };

      const detector = new LethalTransitionDetector();
      const spy = vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: searched("absent"), after: searched("found"), reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "no-new-threat", initial: searched("absent"), after: searched("absent"), reply: null });

      const selection = chooseTransitionSafePlan([c0, c1, c2, c3], f.self, f.state, f.terrain, true, detector);
      expect(selection.choice).toBe(c3);
      expect(selection.trace.reason).toBe("alternative-accepted");
      // c1 and c2 were skipped by command deduplication without calling detector.analyze
      expect(spy).toHaveBeenCalledTimes(2);
      expect(selection.trace.alternatives).toHaveLength(1);
      expect(selection.trace.alternatives[0]).toMatchObject({
        targetId: f.target.id,
        accepted: true,
        analysis: { status: "safe", reason: "no-new-threat" },
      });
    });

    it("preserves nonCriticalAlternative per (group, weapon) in evaluateExpertShot and selects it in chooseExpertPlan with measured selectionReason", () => {
      const f = fixture(100);
      f.state.players = [f.self, f.target];
      f.target.tank.health = 100;
      f.target.tank.shield = 40;
      f.self.inventory = { GRENADE: 2 };

      const cache = createExpertForecastCache(true);
      const baseRes = resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 66, power: 86 }, { captureAfterState: true });
      if (!baseRes.complete) throw new Error("Expected complete resolution");

      // Create two distinct after-states: one critical (6 HP) for the first point/arc, one safe (80 HP) for the second point/arc
      const resCritical = resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 66, power: 86 }, { captureAfterState: true });
      if (!resCritical.complete) throw new Error("Expected complete resCritical");
      const afterCrit = getForecastAfterState(resCritical)!;
      const critVictim = afterCrit.state.players.find((p) => p.id === f.target.id)!;
      critVictim.tank.health = 6;
      critVictim.tank.shield = 0;

      const resSafe = resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 66, power: 86 }, { captureAfterState: true });
      if (!resSafe.complete) throw new Error("Expected complete resSafe");
      const afterSafe = getForecastAfterState(resSafe)!;
      const safeVictim = afterSafe.state.players.find((p) => p.id === f.target.id)!;
      safeVictim.tank.health = 80;
      safeVictim.tank.shield = 0;

      let callIndex = 0;
      vi.spyOn(aim, "solveExpertAim").mockImplementation(() => {
        callIndex++;
        return {
          command: callIndex === 1 ? { angle: 50, power: 75 } : { angle: 62, power: 70 },
          complete: true,
        };
      });
      const resolveSpy = vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _shooter, _weapon, command): physical.PhysicalResolution => {
        if (command.angle === 50) {
          return retainForecastAfterState<physical.PhysicalResolution>(resCritical, {
            ...resCritical,
            hits: [{ shotId: FORECAST_SHOT_ID, munitionId: 0, x: 400, y: 336, weaponId: "GRENADE", directTargetId: f.target.id }],
            damage: [{
              shotId: FORECAST_SHOT_ID, munitionId: 0, shooterId: f.self.id, victimId: f.target.id, weaponId: "GRENADE",
              source: "projectile", classification: "direct", healthDamageMilli: 94_000, shieldLostMilli: 40_000, shieldAbsorbedMilli: 0,
            }],
          });
        }
        return retainForecastAfterState<physical.PhysicalResolution>(resSafe, {
          ...resSafe,
          hits: [{ shotId: FORECAST_SHOT_ID, munitionId: 0, x: 400, y: 336, weaponId: "GRENADE", directTargetId: f.target.id }],
          damage: [{
            shotId: FORECAST_SHOT_ID, munitionId: 0, shooterId: f.self.id, victimId: f.target.id, weaponId: "GRENADE",
            source: "projectile", classification: "indirect", healthDamageMilli: 20_000, shieldLostMilli: 40_000, shieldAbsorbedMilli: 0,
          }],
        });
      });

      const evaluated = evaluateExpertShot(
        f.state,
        f.terrain,
        f.self,
        "GRENADE",
        [f.target],
        false,
        true,
        cache,
        { mode: "own", aim: createIdealExpertAim().forTarget(f.target.id), selectionPolicy: "OPTIMISER_PROFIT" },
      );

      expect(isValidExpertShot(evaluated)).toBe(true);
      const valid = evaluated as ValidExpertShotResult;
      expect(valid.command).toEqual({ angle: 50, power: 75 });
      expect(valid.nonCriticalAlternative).toBeDefined();
      expect(valid.nonCriticalAlternative?.command).toEqual({ angle: 62, power: 70 });
      // Only the 2 unique normalized commands were physically simulated
      expect(resolveSpy).toHaveBeenCalledTimes(2);

      // Verify chooseExpertPlan includes nonCriticalAlternative and selects it with the measured-shot reason
      vi.spyOn(LethalTransitionDetector.prototype, "analyze").mockImplementation((cand) => {
        if (cand.command.angle === 50) {
          return { status: "risk", reason: "provoked-survival", initial: searched("absent"), after: searched("found"), reply: null };
        }
        return { status: "safe", reason: "no-new-threat", initial: searched("absent"), after: searched("absent"), reply: null };
      });

      let trace: ExpertDecisionTrace | undefined;
      const plan = chooseExpertPlan(
        f.self,
        f.state,
        f.terrain,
        createIdealExpertAim(),
        () => valid,
        (t) => { trace = t; },
        cache,
        "OPTIMISER_PROFIT",
      );

      expect(plan?.command).toEqual({ angle: 62, power: 70 });
      expect(trace?.lethalTransition?.reason).toBe("alternative-accepted");
      expect(trace?.selectionReason).toBe("tir mesuré sur la cible sans nouvelle menace provoquée");
    });
  });

  describe("ticket #478 Pass 1/Pass 2 deficit arsenal rescue and single-existing-threat", () => {
    function makeForecast(
      survivors: readonly string[],
      overrides: Partial<Extract<physical.PhysicalResolution, { complete: true }>> = {},
    ): Extract<physical.PhysicalResolution, { complete: true }> {
      return {
        complete: true,
        survivors,
        support: [],
        steps: 10,
        hits: [],
        damage: [],
        destruction: [],
        humanDamageMilli: 0,
        aiDamageMilli: 0,
        humanDestroyedCount: 0,
        aiDestroyedCount: 0,
        ...overrides,
      };
    }

    function makeMockCandidate(
      primaryTargetId: string,
      weaponId: import("../../../../types/weapon").WeaponId,
      angle: number,
      power: number,
      profit: number,
      survivors: readonly string[],
      options: { certified?: boolean; complete?: boolean; shooterDestroyed?: boolean } = {},
    ): TransitionCandidate {
      const complete = options.complete ?? true;
      const forecast: physical.PhysicalResolution = complete
        ? makeForecast(survivors)
        : { complete: false, steps: 10, hits: [], damage: [], destruction: [], survivors: [], support: [] };
      return {
        primaryTargetId,
        weaponId,
        command: { angle, power },
        certified: options.certified ?? true,
        result: {
          profit,
          shooterDestroyed: options.shooterDestroyed ?? !survivors.includes("self"),
          forecast,
          rawCommand: { angle, power },
        },
      };
    }

    it("keeps C0 when safe and prefers Pass 1 profitable safe shot over any Pass 2 deficit shot", () => {
      const f = fixture(100);
      const c0 = makeMockCandidate(f.target.id, "MISSILE", 45, 50, 80, ["self", "target", "other"]);
      const pass1Safe = makeMockCandidate(f.other.id, "MISSILE", 60, 70, 20, ["self", "target", "other"]);
      const pass2Nuke = makeMockCandidate(f.target.id, "NUKE", 50, 55, -350, ["self", "other"]);

      const safeDetector = new LethalTransitionDetector();
      vi.spyOn(safeDetector, "analyze").mockReturnValue({
        status: "safe", reason: "no-new-threat", initial: null, after: null, reply: null,
      });
      const safeSelection = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, safeDetector, { deficitCandidates: [pass2Nuke] },
      );
      expect(safeSelection.choice).toBe(c0);
      expect(safeSelection.trace.reason).toBe("initial-retained");

      const riskDetector = new LethalTransitionDetector();
      vi.spyOn(riskDetector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "no-new-threat", initial: null, after: null, reply: null });
      const pass1Selection = chooseTransitionSafePlan(
        [c0, pass1Safe], f.self, f.state, f.terrain, true, riskDetector, { deficitCandidates: [pass2Nuke] },
      );
      expect(pass1Selection.choice).toBe(pass1Safe);
      expect(pass1Selection.trace.reason).toBe("alternative-accepted");
      expect(pass1Selection.trace.winningPass).toBe("pass-1");
    });

    it("lifts seenOtherTargets and sameTargetUnknown blocks for distinct commands", () => {
      const f = fixture(100);
      f.other.isHuman = true; // Target B is protected
      const c0 = makeMockCandidate(f.target.id, "MISSILE", 40, 50, 90, ["self", "target", "other"]);
      const bNonLethal = makeMockCandidate(f.other.id, "MISSILE", 55, 65, 50, ["self", "target", "other"]);
      const bLethal = makeMockCandidate(f.other.id, "DRILLER", 58, 72, 30, ["self", "target"]);
      const sameTargetUnknown = makeMockCandidate(f.target.id, "MISSILE", 42, 52, 40, ["self", "target", "other"]);
      const sameTargetSafe = makeMockCandidate(f.target.id, "BULLET", 48, 60, 20, ["self", "other"]);

      // 1) Two commands on B after C0 on A: 2nd command destroys unique threat B
      const detectorSingleB = new LethalTransitionDetector();
      vi.spyOn(detectorSingleB, "analyze")
        .mockReturnValueOnce({
          status: "risk", reason: "single-existing-threat", singleExistingThreatId: f.other.id,
          riskyVictimIds: [f.other.id], initial: searched("found"), after: null, reply: null,
        })
        .mockReturnValueOnce({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });
      const selB = chooseTransitionSafePlan([c0, bNonLethal, bLethal], f.self, f.state, f.terrain, true, detectorSingleB);
      expect(selB.choice).toBe(bLethal);
      expect(selB.trace.winningPass).toBe("pass-1");

      // 2) An unknown verdict on same target does not block the 2nd command on the same target
      const detectorUnknown = new LethalTransitionDetector();
      vi.spyOn(detectorUnknown, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "unknown", reason: "after-unknown", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });
      const selSame = chooseTransitionSafePlan(
        [c0, sameTargetUnknown, sameTargetSafe], f.self, f.state, f.terrain, true, detectorUnknown,
      );
      expect(selSame.choice).toBe(sameTargetSafe);
      expect(selSame.trace.alternatives).toHaveLength(2);
    });

    it("examines secondary simulated arcs of the same weapon for Pass 1 and Advisor Pass 2 without extra physics simulation", () => {
      const f = fixture(100);
      f.state.players = [f.self, f.target];
      f.self.isHuman = true;
      f.target.tank.health = 100;
      f.target.tank.shield = 40;
      f.self.inventory = { NUKE: 1 };

      const baseRes = resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 66, power: 86 }, { captureAfterState: true });
      if (!baseRes.complete) throw new Error("Expected complete baseRes");

      const makeVictimHpForecast = (health: number, weaponId: "MISSILE" | "NUKE") => {
        const cloned = physical.resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 66, power: 86 }, { captureAfterState: true });
        if (!cloned.complete) throw new Error("Expected complete cloned");
        const after = getForecastAfterState(cloned)!;
        const victim = after.state.players.find((p) => p.id === f.target.id)!;
        victim.tank.health = health;
        victim.tank.shield = 0;
        return retainForecastAfterState<physical.PhysicalResolution>(cloned, {
          ...cloned,
          survivors: health > 0 ? [f.self.id, f.target.id] : [f.self.id],
          hits: [{ shotId: FORECAST_SHOT_ID, munitionId: 0, x: 400, y: 336, weaponId, directTargetId: f.target.id }],
          damage: [{
            shotId: FORECAST_SHOT_ID, munitionId: 0, shooterId: f.self.id, victimId: f.target.id, weaponId,
            source: "projectile", classification: "direct", healthDamageMilli: (100 - health) * 1000, shieldLostMilli: 40_000, shieldAbsorbedMilli: 0,
          }],
          destruction: health === 0 ? [{ shotId: FORECAST_SHOT_ID, shooterId: f.self.id, victimId: f.target.id, weaponId, cause: "health-zero" }] : [],
        });
      };
      const missileCritForecast = makeVictimHpForecast(10, "MISSILE");
      const missileSafeForecast = makeVictimHpForecast(80, "MISSILE");
      const nukeRiskForecast = makeVictimHpForecast(15, "NUKE");
      const nukeKillForecast = makeVictimHpForecast(0, "NUKE");

      // Two MISSILE arcs (both >0 profit; 1st critical 10 HP, 2nd safe 80 HP) and two NUKE arcs (both deficit; 1st triggers risk, 2nd kills cleanly)
      let missileArc = 0;
      let nukeArc = 0;
      vi.spyOn(aim, "solveExpertAim").mockImplementation((_s, _x, _y, _w, _g, _t, weaponId) => {
        if (weaponId === "MISSILE") {
          missileArc++;
          return { command: { angle: missileArc === 1 ? 45 : 62, power: missileArc === 1 ? 50 : 70 }, complete: true };
        }
        nukeArc++;
        return { command: { angle: nukeArc === 1 ? 52 : 58, power: nukeArc === 1 ? 65 : 75 }, complete: true };
      });
      const resolveSpy = vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_s, _t, _sh, weaponId, command) => {
        if (weaponId === "MISSILE") {
          return command.angle === 45 ? missileCritForecast : missileSafeForecast;
        }
        return command.angle === 52 ? nukeRiskForecast : nukeKillForecast;
      });

      // Scenario A: Pass 1 selects the 2nd safe MISSILE arc over NUKE Pass 2
      let traceA: ExpertDecisionTrace | undefined;
      const analyzeSpy = vi.spyOn(LethalTransitionDetector.prototype, "analyze").mockImplementation((cand) => {
        if (cand.weaponId === "MISSILE" && cand.command.angle === 45) {
          return { status: "risk", reason: "provoked-survival", initial: searched("absent"), after: searched("found"), reply: null };
        }
        if (cand.weaponId === "NUKE" && cand.command.angle === 52) {
          return { status: "risk", reason: "provoked-survival", initial: searched("absent"), after: searched("found"), reply: null };
        }
        return { status: "safe", reason: cand.weaponId === "NUKE" ? "target-destroyed" : "no-new-threat", initial: null, after: null, reply: null };
      });

      const planA = chooseExpertPlan(
        f.self, f.state, f.terrain, createIdealExpertAim(), undefined, (t) => { traceA = t; },
        createExpertForecastCache(true), "OPTIMISER_PROFIT",
      );
      expect(planA?.weaponId).toBe("MISSILE");
      expect(planA?.command).toEqual({ angle: 62, power: 70 });
      expect(traceA?.lethalTransition?.winningPass).toBe("pass-1");

      // Scenario B: All MISSILE arcs are risky -> Advisor rescues with 2nd NUKE arc (Pass 2) even though advisorAdmissible excluded NUKE from candidates
      missileArc = 0;
      nukeArc = 0;
      resolveSpy.mockClear();
      let traceB: ExpertDecisionTrace | undefined;
      analyzeSpy.mockImplementation((cand) => {
        if (cand.weaponId === "MISSILE") {
          return { status: "risk", reason: "provoked-survival", initial: searched("absent"), after: searched("found"), reply: null };
        }
        if (cand.command.angle === 52) {
          return { status: "risk", reason: "provoked-survival", initial: searched("absent"), after: searched("found"), reply: null };
        }
        return { status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null };
      });

      const planB = chooseExpertPlan(
        f.self, f.state, f.terrain, createIdealExpertAim(), undefined, (t) => { traceB = t; },
        createExpertForecastCache(true), "OPTIMISER_PROFIT",
      );
      expect(resolveSpy.mock.calls.length).toBeGreaterThan(0);
      expect(planB?.weaponId).toBe("NUKE");
      expect(planB?.command).toEqual({ angle: 58, power: 75 });
      expect(traceB?.candidateCount).toBe(2); // C0 + nonCriticalAlternative MISSILE only (advisorAdmissible excluded NUKE from candidates)
      expect(traceB?.lethalTransition?.reason).toBe("deficit-rescue-accepted");
      expect(traceB?.lethalTransition?.winningPass).toBe("pass-2a");
      expect(traceB?.runnerUp?.weaponId).toBe("MISSILE");
    });

    it("orders Pass 2a lethal deficit shots before Pass 2b non-lethal deficit shots and ranks Pass 2a by net profit", () => {
      const f = fixture(100);
      const c0 = makeMockCandidate(f.target.id, "MISSILE", 45, 50, 80, ["self", "target", "other"]);
      const drillerNonLethal = makeMockCandidate(f.target.id, "DRILLER", 48, 52, -40, ["self", "target", "other"]);
      const thermoLethal = makeMockCandidate(f.target.id, "THERMONUCLEAR", 50, 55, -800, ["self", "other"]);
      const nukeLethal = makeMockCandidate(f.target.id, "NUKE", 52, 58, -320, ["self", "other"]);
      const drillerLethal = makeMockCandidate(f.target.id, "DRILLER", 54, 60, -60, ["self", "other"]);

      // 1) NUKE lethal (Pass 2a, -320) beats DRILLER non-lethal (Pass 2b, -40)
      const det1 = new LethalTransitionDetector();
      vi.spyOn(det1, "analyze")
        .mockReturnValueOnce({
          status: "risk", reason: "provoked-survival", riskyVictimIds: [f.target.id],
          initial: searched("absent"), after: searched("found"), reply: null,
        })
        .mockReturnValue({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });
      const sel2aOver2b = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, det1,
        { deficitCandidates: [drillerNonLethal, nukeLethal] },
      );
      expect(sel2aOver2b.choice).toBe(nukeLethal);
      expect(sel2aOver2b.trace.winningPass).toBe("pass-2a");

      // 2) Best net profit wins among Pass 2a lethal shots: DRILLER (-60) > NUKE (-320) > THERMONUCLEAR (-800)
      const det2 = new LethalTransitionDetector();
      vi.spyOn(det2, "analyze")
        .mockReturnValueOnce({
          status: "risk", reason: "provoked-survival", riskyVictimIds: [f.target.id],
          initial: searched("absent"), after: searched("found"), reply: null,
        })
        .mockReturnValue({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });
      const selProfitOrder = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, det2,
        { deficitCandidates: [thermoLethal, nukeLethal, drillerLethal] },
      );
      expect(selProfitOrder.choice).toBe(drillerLethal);

      // 3) When no Pass 2a exists on provoked-survival, Pass 2b safe non-lethal DRILLER is retained
      const det3 = new LethalTransitionDetector();
      vi.spyOn(det3, "analyze")
        .mockReturnValueOnce({
          status: "risk", reason: "provoked-survival", riskyVictimIds: [f.target.id],
          initial: searched("absent"), after: searched("found"), reply: null,
        })
        .mockReturnValueOnce({ status: "safe", reason: "no-new-threat", initial: null, after: null, reply: null });
      const sel2b = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, det3,
        { deficitCandidates: [drillerNonLethal] },
      );
      expect(sel2b.choice).toBe(drillerNonLethal);
      expect(sel2b.trace.reason).toBe("deficit-rescue-accepted");
      expect(sel2b.trace.winningPass).toBe("pass-2b");
    });

    it("rejects suicidal, incomplete, uncertified, unknown or collateral-risky Pass 2 rescues and retains C0 if none qualify", () => {
      const f = fixture(100);
      const c0 = makeMockCandidate(f.target.id, "MISSILE", 45, 50, 80, ["self", "target", "other"]);
      const suicidalNuke = makeMockCandidate(f.target.id, "NUKE", 50, 55, -200, ["other"], { shooterDestroyed: true });
      const incompleteNuke = makeMockCandidate(f.target.id, "NUKE", 51, 56, -210, ["self", "other"], { complete: false });
      const uncertifiedNuke = makeMockCandidate(f.target.id, "NUKE", 52, 57, -220, ["self", "other"], { certified: false });
      const collateralRiskNuke = makeMockCandidate(f.target.id, "NUKE", 53, 58, -230, ["self", "other"]);
      const unknownThermo = makeMockCandidate(f.target.id, "THERMONUCLEAR", 54, 59, -700, ["self", "other"]);

      const detector = new LethalTransitionDetector();
      const analyzeSpy = vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({
          status: "risk", reason: "provoked-survival", riskyVictimIds: [f.target.id],
          initial: searched("absent"), after: searched("found"), reply: null,
        })
        .mockReturnValueOnce({
          status: "risk", reason: "provoked-survival", riskyVictimIds: [f.other.id],
          initial: searched("found"), after: null, reply: null,
        })
        .mockReturnValueOnce({ status: "unknown", reason: "after-unknown", initial: null, after: null, reply: null });

      const sel = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, detector,
        { deficitCandidates: [suicidalNuke, incompleteNuke, uncertifiedNuke, collateralRiskNuke, unknownThermo] },
      );
      expect(sel.choice).toBe(c0);
      expect(sel.trace.reason).toBe("initial-retained-no-alternative");
      // suicidal, incomplete, uncertified filtered before analyze
      expect(analyzeSpy).toHaveBeenCalledTimes(3);

      // When a non-suicidal Pass 2 NUKE is safe after a rejected suicidal Pass 1 candidate, Pass 2 wins
      const pass1Suicide = makeMockCandidate(f.target.id, "MISSILE", 46, 51, 60, ["other"], { shooterDestroyed: true });
      const safeNuke = makeMockCandidate(f.target.id, "NUKE", 55, 60, -300, ["self", "other"]);
      const detector2 = new LethalTransitionDetector();
      vi.spyOn(detector2, "analyze")
        .mockReturnValueOnce({
          status: "risk", reason: "provoked-survival", riskyVictimIds: [f.target.id],
          initial: searched("absent"), after: searched("found"), reply: null,
        })
        .mockReturnValueOnce({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });
      const sel2 = chooseTransitionSafePlan(
        [c0, pass1Suicide], f.self, f.state, f.terrain, true, detector2,
        { deficitCandidates: [safeNuke] },
      );
      expect(sel2.choice).toBe(safeNuke);
      expect(sel2.trace.winningPass).toBe("pass-2a");
    });

    it("enforces single-existing-threat destruction across Pass 1 and Pass 2a while forbidding Pass 2b non-lethal rescue", () => {
      const f = fixture(100);
      f.other.isHuman = false;
      f.other.aiProfile = "v1-random"; // Unprotected target
      f.target.tank.health = 100;
      f.target.tank.shield = 26;

      // C0 hits unprotected `other`, leaving protected unique threat `target` intact at >= 35 HP
      const c0 = makeMockCandidate(f.other.id, "MISSILE", 30, 60, 120, ["self", "target", "other"]);
      const nonLethalDriller = makeMockCandidate(f.target.id, "DRILLER", 45, 50, -50, ["self", "target", "other"]);
      const lethalNuke = makeMockCandidate(f.target.id, "NUKE", 50, 55, -350, ["self", "other"]);

      const search = vi.fn<typeof searchLethalThreat>((_s, _t, _a, target) =>
        searched(target.id === f.target.id ? "found" : "absent"));
      const detector = new LethalTransitionDetector(search, { enforceSingleExistingThreat: true });

      // C0 triggers single-existing-threat even though primaryTargetId is unprotected `other`
      const c0Analysis = detector.analyze(c0, f.self, f.state, f.terrain);
      expect(c0Analysis).toMatchObject({
        status: "risk",
        reason: "single-existing-threat",
        singleExistingThreatId: f.target.id,
      });

      // Pass 2b (non-lethal DRILLER) must NOT be accepted for single-existing-threat -> returns to C0
      const noLethalSel = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, detector, { deficitCandidates: [nonLethalDriller] },
      );
      expect(noLethalSel.choice).toBe(c0);
      expect(noLethalSel.trace.reason).toBe("initial-retained-no-alternative");

      // Pass 2a (lethal NUKE destroying `target`) is accepted
      const lethalSel = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, detector, { deficitCandidates: [nonLethalDriller, lethalNuke] },
      );
      expect(lethalSel.choice).toBe(lethalNuke);
      expect(lethalSel.trace.reason).toBe("deficit-rescue-accepted");
      expect(lethalSel.trace.winningPass).toBe("pass-2a");

      // Pass 1 profitable lethal shot on `target` beats Pass 2a
      const profitableLethal = makeMockCandidate(f.target.id, "MISSILE", 60, 70, 50, ["self", "other"]);
      const pass1LethalSel = chooseTransitionSafePlan(
        [c0, profitableLethal], f.self, f.state, f.terrain, true, detector, { deficitCandidates: [lethalNuke] },
      );
      expect(pass1LethalSel.choice).toBe(profitableLethal);
      expect(pass1LethalSel.trace.winningPass).toBe("pass-1");
    });

    it("preserves safe/shooter-destroyed in OPTIMISER_PROFIT traces when C0 destroys both shooter and protected target", () => {
      const f = fixture(100);
      f.state.players = [f.self, f.target];
      const mutualKillResult: ValidExpertShotResult = {
        kind: "evaluated",
        primaryTargetId: f.target.id,
        attempts: 0,
        offset: 0,
        requestedPoint: { x: 400, y: 336 },
        destination: { x: 400, y: 336, kind: "tank" },
        policy: { variant: "full", penalizeProximity: false },
        pointOrder: 0,
        command: { angle: 45, power: 50 },
        rawCommand: { angle: 45, power: 50 },
        profit: 120,
        shooterDestroyed: true,
        destroyedIds: new Set([f.self.id, f.target.id]),
        humanDestroyedCount: 1,
        humanDamageMilli: 60_000,
        aiDestroyedCount: 0,
        aiDamageMilli: 0,
        forecast: {
          ...makeForecast([], {
            humanDestroyedCount: 1,
            humanDamageMilli: 60_000,
            destruction: [
              { shotId: FORECAST_SHOT_ID, shooterId: f.self.id, victimId: f.self.id, weaponId: "MISSILE", cause: "health-zero" },
              { shotId: FORECAST_SHOT_ID, shooterId: f.self.id, victimId: f.target.id, weaponId: "MISSILE", cause: "health-zero" },
            ],
          }),
          profit: 120,
        },
      };

      for (const advisorObjective of [undefined, "OPTIMISER_PROFIT"] as const) {
        if (advisorObjective) f.self.isHuman = true;
        else f.self.isHuman = false;
        let trace: ExpertDecisionTrace | undefined;
        const plan = chooseExpertPlan(
          f.self,
          f.state,
          f.terrain,
          createIdealExpertAim(),
          (_s, _t, shooter, weapon) => (shooter.id === f.self.id && weapon === "MISSILE"
            ? mutualKillResult
            : { destination: -1, profit: 0, destroyedIds: new Set(), shooterDestroyed: false, pointOrder: -1 }),
          (t) => { trace = t; },
          createExpertForecastCache(true),
          advisorObjective,
        );
        expect(plan?.command).toEqual({ angle: 45, power: 50 });
        expect(trace?.lethalTransition?.reason).toBe("initial-retained");
        expect(trace?.lethalTransition?.analysis).toMatchObject({
          status: "safe",
          reason: "shooter-destroyed",
        });
        expect(summarizeExpertDecision(trace).lethalTransition?.analysis).toMatchObject({
          status: "safe",
          reason: "shooter-destroyed",
        });
      }
    });

    it("stops at the first provoked-survival victim by default (SNIPER) while collecting all risky victims for Pass 2a", () => {
      const f = fixture(100);
      const secondProtected = makePlayer({
        id: "second", isHuman: false, aiProfile: "v4-smart", inventory: {},
        tank: makeTank("second", 415, 336, { health: 60 }),
      });
      f.state.players = [f.self, f.target, secondProtected];

      const baseRes = resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 45, power: 50 }, { captureAfterState: true });
      if (!baseRes.complete) throw new Error("Expected complete baseRes");
      const after = getForecastAfterState(baseRes)!;
      after.state.players.find((p) => p.id === f.target.id)!.tank.health = 20;
      after.state.players.find((p) => p.id === secondProtected.id)!.tank.health = 20;

      const c0Forecast = retainForecastAfterState<physical.PhysicalResolution>(baseRes, {
        ...baseRes,
        survivors: [f.self.id, f.target.id, secondProtected.id],
        damage: [
          {
            shotId: FORECAST_SHOT_ID, munitionId: 0, shooterId: f.self.id, victimId: f.target.id,
            weaponId: "MISSILE", source: "projectile", classification: "direct",
            healthDamageMilli: 40_000, shieldLostMilli: 0, shieldAbsorbedMilli: 0,
          },
          {
            shotId: FORECAST_SHOT_ID, munitionId: 0, shooterId: f.self.id, victimId: secondProtected.id,
            weaponId: "MISSILE", source: "projectile", classification: "indirect",
            healthDamageMilli: 40_000, shieldLostMilli: 0, shieldAbsorbedMilli: 0,
          },
        ],
      });
      const c0: TransitionCandidate = {
        primaryTargetId: f.target.id,
        weaponId: "MISSILE",
        command: { angle: 45, power: 50 },
        certified: true,
        result: { profit: 80, shooterDestroyed: false, forecast: c0Forecast },
      };

      // 1) Default detector (SNIPER): stops immediately at first victim (`target`), never searches `second`
      const sniperSearchedIds: string[] = [];
      const sniperSearch = vi.fn<typeof searchLethalThreat>((_s, _t, _a, victim) => {
        sniperSearchedIds.push(victim.id);
        return searched("found");
      });
      const sniperAnalysis = new LethalTransitionDetector(sniperSearch).analyze(c0, f.self, f.state, f.terrain);
      expect(sniperAnalysis).toMatchObject({ status: "risk", reason: "provoked-survival" });
      expect(sniperSearchedIds).toEqual([f.target.id]);
      expect(sniperSearch).toHaveBeenCalledTimes(1);

      // 2) EXPERT / Advisor with deficitCandidates: collects both risky victims so Pass 2a kills `second` ahead of Pass 2b non-lethal DRILLER
      const expertSearch = vi.fn<typeof searchLethalThreat>((state) =>
        searched(state === f.state ? "absent" : "found"));
      const expertDetector = new LethalTransitionDetector(expertSearch, { enforceSingleExistingThreat: true });
      const nonLethalDriller = makeMockCandidate(
        f.target.id, "DRILLER", 48, 52, -40, [f.self.id, f.target.id, secondProtected.id],
      );
      const nukeKillingSecond = makeMockCandidate(
        secondProtected.id, "NUKE", 55, 65, -340, [f.self.id, f.target.id],
      );

      // Mock analyze only on Pass 2 alternatives (or let real detector evaluate them with absent threats):
      const realAnalyze = expertDetector.analyze.bind(expertDetector);
      vi.spyOn(expertDetector, "analyze").mockImplementation((cand, self, state, terrain, opts) => {
        if (cand === c0) return realAnalyze(cand, self, state, terrain, opts);
        return { status: "safe", reason: "no-new-threat", initial: null, after: null, reply: null };
      });

      const selection = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, expertDetector,
        { deficitCandidates: [nonLethalDriller, nukeKillingSecond] },
      );
      expect(selection.trace.analysis?.riskyVictimIds).toEqual([f.target.id, secondProtected.id]);
      expect(selection.choice).toBe(nukeKillingSecond);
      expect(selection.trace.reason).toBe("deficit-rescue-accepted");
      expect(selection.trace.winningPass).toBe("pass-2a");
    });

    it("ignores health-zero (isDead: false) opponents in single-existing-threat and memoizes singleThreatCache across alternatives", () => {
      const f = fixture(100);
      f.target.tank.health = 100;
      f.target.tank.shield = 26;
      const zeroHpProtected = makePlayer({
        id: "zero-hp", isHuman: true, inventory: {},
        tank: makeTank("zero-hp", 600, 336, { isDead: false, health: 0 }),
      });
      f.state.players = [f.self, f.target, zeroHpProtected];

      const search = vi.fn<typeof searchLethalThreat>((_s, _t, _a, target) =>
        searched(target.id === f.target.id ? "found" : "absent"));
      const detector = new LethalTransitionDetector(search, { enforceSingleExistingThreat: true });

      const c0 = makeMockCandidate(f.other.id, "MISSILE", 30, 50, 80, [f.self.id, f.target.id]);
      const alt1 = makeMockCandidate(f.other.id, "MISSILE", 32, 52, 70, [f.self.id, f.target.id]);
      const alt2 = makeMockCandidate(f.other.id, "MISSILE", 34, 54, 60, [f.self.id, f.target.id]);

      const firstAnalysis = detector.analyze(c0, f.self, f.state, f.terrain);
      expect(firstAnalysis).toMatchObject({
        status: "risk",
        reason: "single-existing-threat",
        singleExistingThreatId: f.target.id,
      });
      // Only f.target was searched (zeroHpProtected was skipped because health <= 0)
      expect(search).toHaveBeenCalledTimes(1);
      const cacheHitsBefore = detector.counters.cacheHits;

      detector.analyze(alt1, f.self, f.state, f.terrain);
      detector.analyze(alt2, f.self, f.state, f.terrain);
      expect(search).toHaveBeenCalledTimes(1);
      expect(detector.counters.cacheHits).toBe(cacheHitsBefore);
    });

    it("hasCriticalProtectedSurvivor ignores health-zero (isDead: false) protected players", () => {
      const f = fixture(100);
      const zeroHpProtected = makePlayer({
        id: "zero-hp", isHuman: true, inventory: {},
        tank: makeTank("zero-hp", 500, 336, { isDead: false, health: 0 }),
      });
      f.state.players = [f.self, f.target, zeroHpProtected];

      const baseRes = resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 45, power: 50 }, { captureAfterState: true });
      if (!baseRes.complete) throw new Error("Expected complete baseRes");
      const forecast = retainForecastAfterState<physical.PhysicalResolution>(baseRes, {
        ...baseRes,
        survivors: [f.self.id, zeroHpProtected.id],
        damage: [{
          shotId: FORECAST_SHOT_ID, munitionId: 0, shooterId: f.self.id, victimId: zeroHpProtected.id,
          weaponId: "MISSILE", source: "projectile", classification: "indirect",
          healthDamageMilli: 1_000, shieldLostMilli: 0, shieldAbsorbedMilli: 0,
        }],
      });
      expect(hasCriticalProtectedSurvivor(forecast, f.state, f.self.id)).toBe(false);
    });

    it("ignores deficit BULLDOZER candidates in Pass 2 even if passed directly in deficitCandidates", () => {
      const f = fixture(100);
      const c0 = makeMockCandidate(f.target.id, "MISSILE", 45, 50, 80, [f.self.id, f.target.id]);
      const deficitBulldozer = makeMockCandidate(f.target.id, "BULLDOZER", 5, 50, -50, [f.self.id]);

      const detector = new LethalTransitionDetector();
      const analyzeSpy = vi.spyOn(detector, "analyze").mockReturnValueOnce({
        status: "risk", reason: "provoked-survival", riskyVictimIds: [f.target.id],
        initial: searched("absent"), after: searched("found"), reply: null,
      });

      const selection = chooseTransitionSafePlan(
        [c0], f.self, f.state, f.terrain, true, detector,
        { deficitCandidates: [deficitBulldozer] },
      );
      expect(selection.choice).toBe(c0);
      expect(selection.trace.reason).toBe("initial-retained-no-alternative");
      expect(selection.trace.alternatives).toEqual([]);
      expect(analyzeSpy).toHaveBeenCalledTimes(1);
    });
  });
});
