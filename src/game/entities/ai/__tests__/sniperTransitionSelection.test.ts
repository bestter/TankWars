import { afterEach, describe, expect, it, vi } from "vitest";
import { flatTerrain, makePlayer, makeTank } from "../../../__tests__/helpers";
import type { GameState } from "../../../../types/game";
import type { AIObservation } from "../../../observation";
import * as random from "../../../../utils/random";
import * as selection from "../sniperPhysicalSelection";
import * as physical from "../physicalShotForecast";
import { LethalTransitionDetector, searchLethalThreat, type TransitionAnalysis } from "../lethalTransition";
import { chooseSniperTransitionShot } from "../sniperTransitionSelection";
import { AISniperStrategy } from "../AISniperStrategy";
import * as memory from "../aimMemory";
import { solveSniperAim } from "../sniperAim";
import * as aim from "../sniperAim";
import * as fallbackSelection from "../sniperFallbackSelection";
import type { WeaponId } from "../../../../types/weapon";
import { ADVANCED_GAFFES } from "../aimCorruption";

function transitionFixture(count = 3, health = 30) {
  const self = makePlayer({ id: "s", isHuman: false, aiProfile: "v3-sniper", inventory: {},
    tank: makeTank("s", 100, 336, { health }) });
  const target = makePlayer({ id: "c", inventory: {}, tank: makeTank("c", 400, 336, { health: 60 }) });
  const others = Array.from({ length: count - 2 }, (_, index) => makePlayer({ id: `a${index}`, isHuman: false,
    aiProfile: "v1-random", inventory: {}, tank: makeTank(`a${index}`, 650 + index * 150, 336) }));
  const state: GameState = { phase: "COMBAT", players: [self, target, ...others], currentPlayerIndex: 0,
    turn: 5, roundNumber: 12, windForce: 0, gravity: 260,
    localShotContext: { playerCountAtMatchStart: count, isFirstShotOfRound: true } };
  return { self, target, others, state, terrain: flatTerrain(1000, 480) };
}

function analysis(status: TransitionAnalysis["status"]): TransitionAnalysis {
  return { status, reason: status === "risk" ? "provoked-survival" : status === "safe" ? "no-new-threat" : "uncertified",
    initial: null, after: null, reply: null };
}
function choice(reason: selection.SniperChoiceReason = "bullet", angle = 40): selection.SniperPhysicalChoice {
  return { weaponId: reason === "bullet" ? "BULLET" : reason === "driller" ? "DRILLER" : "MISSILE",
    reason, certified: reason !== "missile-ordinary", point: { x: 400, y: 330, kind: "tank" }, variant: "full",
    rawCommand: { angle: angle + 0.04, power: 50 }, command: { angle, power: 50 },
    trace: { selectionReason: "seul candidat", admissible: [], refusals: [], searches: 2, solverCalls: 1, ballisticCacheHits: 1, forecasts: 1, cacheHits: 1 } };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fallbackForecast(targetId: string, weaponId: WeaponId = "MISSILE", loss = 1000,
  overrides: Partial<Extract<physical.PhysicalResolution, { complete: true }>> = {},
): physical.PhysicalResolution {
  return { complete: true, survivors: ["s", "c", "a0", "a1"], support: [], steps: 1,
    humanDamageMilli: 0, aiDamageMilli: 0, humanDestroyedCount: 0, aiDestroyedCount: 0,
    hits: [{ shotId: 1, munitionId: 0, x: 650, y: 330, weaponId, directTargetId: targetId }],
    damage: [{ shotId: 1, munitionId: 0, shooterId: "s", victimId: targetId, weaponId,
      source: "projectile", classification: "direct", healthDamageMilli: loss, shieldLostMilli: 0, shieldAbsorbedMilli: 0 }],
    destruction: [], ...overrides };
}

function usefulChoice(reason: "bullet" | "driller" | "missile-useful" = "bullet") {
  const result = choice(reason);
  selection.retainSniperChoiceForecast(result, fallbackForecast("c", result.weaponId));
  return result;
}

function threatResult(status: ReturnType<typeof searchLethalThreat>["status"]): ReturnType<typeof searchLethalThreat> {
  return { status, weapons: ["MISSILE"], stock: {}, searches: 1, forecasts: 1, elapsedMs: 0 };
}

function targetKill(targetId: string, weaponId: WeaponId, loss: number, survivors: string[]) {
  return fallbackForecast(targetId, weaponId, loss, {
    survivors,
    destruction: [{ shotId: 1, shooterId: "s", victimId: targetId, weaponId, cause: "health-zero" }],
  });
}

function distinctArcs() {
  return vi.spyOn(aim, "solveSniperAim").mockImplementation((_self, x, y, _wind, _gravity, _terrain, _weapon, variant) => ({
    complete: true,
    command: { angle: (x < 550 ? 40 : 50) + (variant === "high" ? 30 : 0) + (y === 330 ? 0 : 3), power: 50 },
  }));
}

function fallbackSetup(count = 4) {
  const f = transitionFixture(count);
  const initial = choice("missile-surviving");
  const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValue(initial);
  const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
  const solve = vi.spyOn(aim, "solveSniperAim").mockImplementation((_self, x, _y, _wind, _gravity, _terrain, _weapon, variant) => ({
    command: { angle: x < 700 ? variant === "full" ? 40.04 : 60.04 : variant === "full" ? 80.04 : 100.04, power: 50.2 }, complete: true,
  }));
  const resolve = vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) =>
    fallbackForecast(command.angle < 70 ? "a0" : "a1", weapon));
  const detector = new LethalTransitionDetector();
  const analyze = vi.spyOn(detector, "analyze").mockReturnValue(analysis("safe"));
  return { ...f, initial, pick, rng, solve, resolve, detector, analyze };
}

describe("SNIPER multi-target fallback #371", () => {
  it.each([1, 2, 3, 4])("examines exactly two ordinary arcs per other target with one amplitude, attempt=%s", attempts => {
    vi.stubEnv("DEV", false);
    const f = fallbackSetup();
    const dead = makePlayer({ id: "dead", tank: makeTank("dead", 500, 336, { isDead: true }) });
    f.state.players.push(dead);
    const before = structuredClone(f.state);
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, attempts, true, f.detector);
    expect(result.target.id).toBe("a0");
    expect(result.trace.reason).toBe("fallback-target-accepted");
    expect(result.attempts).toBe(1); expect(result.offset).toBe(-36.5);
    expect(f.rng).toHaveBeenCalledTimes(1);
    expect(result.trace.extraAmplitude).toBe(attempts >= 2 ? 0.25 : undefined);
    expect(f.pick).toHaveBeenCalledTimes(1); // Never recursively evaluates the principal selector.
    expect(f.solve.mock.calls.map(call => [call[1], call[2], call[6], call[7]])).toEqual([
      [613.5, 330, "MISSILE", "full"], [613.5, 330, "MISSILE", "high"],
      [763.5, 330, "MISSILE", "full"], [763.5, 330, "MISSILE", "high"],
    ]);
    expect(result.trace.selectionCounters).toEqual({ searches: 6, solverCalls: 5, ballisticCacheHits: 1, forecasts: 5, cacheHits: 1 });
    expect(f.resolve.mock.calls.every(call => call[5]?.captureAfterState)).toBe(true);
    expect(selection.getSniperChoiceForecast(result.choice)).toBe(f.resolve.mock.results[0].value);
    expect(f.state).toEqual(before);
    expect(JSON.stringify(result.trace)).not.toMatch(/"players"|"heights"|"forecast"/);
  });

  it("orders AI by health then roster before humans and preserves full before high ties", () => {
    const f = fallbackSetup(); f.others[1].tank.health = 50;
    f.state.players.push(makePlayer({ id: "human", tank: makeTank("human", 900, 336, { health: 1 }) }));
    // Match forecasts to the target actually searched, including equal-health stable ordering.
    f.resolve.mockImplementation((_state, _terrain, _self, weapon, command) => fallbackForecast(command.angle < 70 ? "a0" : "a1", weapon));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, f.detector);
    expect(result.target.id).toBe("a1"); expect(result.choice.variant).toBe("full");
    expect(f.solve.mock.calls.map(call => call[1])).toEqual([763.5, 763.5, 613.5, 613.5, 863.5, 863.5]);
  });

  it("ranks target destruction above target loss and ignores collateral damage", () => {
    const f = fallbackSetup();
    f.resolve.mockImplementation((_state, _terrain, _self, weapon, command) => command.angle === 100
      ? fallbackForecast("a1", weapon, 1, { destruction: [{ shotId: 1, shooterId: "s", victimId: "a1", weaponId: weapon, cause: "lava" }] })
      : fallbackForecast(command.angle < 70 ? "a0" : "a1", weapon, command.angle < 70 ? 10000 : 2000));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, f.detector);
    expect(result.target.id).toBe("a1"); expect(result.choice.variant).toBe("high");
    f.resolve.mockImplementation((_state, _terrain, _self, weapon, command) => fallbackForecast(command.angle < 70 ? "a0" : "a1", weapon,
      command.angle < 70 ? 1000 : 2000, { destruction: command.angle < 70
        ? [{ shotId: 1, shooterId: "s", victimId: "c", weaponId: weapon, cause: "lava" }] : [] }));
    const again = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, f.detector);
    expect(again.target.id).toBe("a1"); expect(again.choice.variant).toBe("full");
  });

  it.each(["safe", "unknown"] as const)("skips risky ranked arcs and accepts a %s analysis", status => {
    const f = fallbackSetup();
    f.analyze.mockReturnValueOnce(analysis("safe")).mockReturnValueOnce(analysis("risk")).mockReturnValue(analysis(status));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector);
    expect(result.choice.variant).toBe("high"); expect(result.target.id).toBe("a0");
    expect(result.trace.alternatives.map(value => value.accepted)).toEqual([false, true]);
  });

  it.each(["missile-surviving", "missile-ordinary"] as const)("retains exactly %s if all useful arcs are risky", reason => {
    const f = fallbackSetup(); const initial = choice(reason); f.pick.mockReturnValue(initial);
    f.analyze.mockReturnValue(analysis("risk"));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector);
    expect(result.choice).toBe(initial); expect(result.target).toBe(f.target);
    expect(result.trace.reason).toBe("initial-retained-no-alternative");
    expect(result.trace.alternatives).toHaveLength(4); expect(f.pick).toHaveBeenCalledTimes(1);
  });

  it.each([0, 500, 1000, 2000])("compares BULLET on the same command without solving again, loss=%s", loss => {
    const f = fallbackSetup(3); f.self.inventory.BULLET = 1;
    f.resolve.mockImplementation((_state, _terrain, _self, weapon) => fallbackForecast("a0", weapon, weapon === "BULLET" ? loss : 1000));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, f.detector);
    expect(result.choice.weaponId).toBe(loss >= 1000 ? "BULLET" : "MISSILE");
    expect(f.solve).toHaveBeenCalledTimes(2); expect(f.resolve).toHaveBeenCalledTimes(3);
    expect(f.resolve.mock.calls[2][4]).toEqual(f.resolve.mock.calls[0][4]);
    expect(result.trace.selectionCounters).toEqual({ searches: 5, solverCalls: 3, ballisticCacheHits: 2, forecasts: 4, cacheHits: 1 });
    expect(f.self.inventory.BULLET).toBe(1);
    expect(selection.getSniperChoiceForecast(result.choice)).toBe(f.resolve.mock.results[loss >= 1000 ? 2 : 0].value);
  });

  it.each(["MISSILE", "BULLET"] as const)("allows %s self damage only for a surviving target kill", weapon => {
    const f = fallbackSetup(3); f.self.inventory.BULLET = weapon === "BULLET" ? 1 : 0;
    let lethal = false;
    f.resolve.mockImplementation((_state, _terrain, _self, current) => {
      const value = fallbackForecast("a0", current, current === "BULLET" ? 5000 : 1000);
      return current !== weapon ? value : { ...value, damage: [...value.damage, {
        ...value.damage[0], victimId: "s", source: "fall", healthDamageMilli: 100,
      }], destruction: lethal ? [{ shotId: 1, shooterId: "s", victimId: "a0", weaponId: current, cause: "health-zero" }] : [] };
    });
    const rejected = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector);
    expect(rejected.choice.weaponId).toBe("MISSILE");
    expect(rejected.choice === f.initial).toBe(weapon === "MISSILE");
    lethal = true;
    const accepted = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector);
    expect(accepted.choice.weaponId).toBe(weapon); expect(accepted.target.id).toBe("a0");
    f.resolve.mockReturnValue(fallbackForecast("a0", weapon, 1000, { survivors: ["a0"] }));
    expect(chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector).choice).toBe(f.initial);
  });

  it("rejects incomplete searches and forecasts and reuses identical normalized forecasts per target", () => {
    const f = fallbackSetup(3);
    f.solve.mockReturnValue({ command: { angle: 40, power: 50 }, complete: false });
    expect(chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector).choice).toBe(f.initial);
    expect(f.resolve).not.toHaveBeenCalled();
    f.solve.mockReturnValue({ command: { angle: 40, power: 50 }, complete: true });
    f.resolve.mockReturnValue({ complete: false, damage: [], hits: [], destruction: [], survivors: [], support: [], steps: 2400 });
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector);
    expect(result.choice).toBe(f.initial); expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(result.trace.fallbackTargets[0].selection.refusals).toHaveLength(2);
    expect(result.trace.selectionCounters).toEqual({ searches: 4, solverCalls: 3, ballisticCacheHits: 1, forecasts: 2, cacheHits: 2 });
  });

  it("reuses physical BULLET forecasts across equal commands when every candidate is risky", () => {
    const f = fallbackSetup(3); f.self.inventory.BULLET = 1;
    f.solve.mockReturnValue({ command: { angle: 40, power: 50 }, complete: true });
    f.analyze.mockReturnValue(analysis("risk"));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector);
    expect(result.choice).toBe(f.initial); expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.solve).toHaveBeenCalledTimes(2);
    expect(f.analyze).toHaveBeenCalledTimes(2); // C0 and one distinct repli command.
    expect(result.trace.selectionCounters).toEqual({ searches: 6, solverCalls: 3, ballisticCacheHits: 3, forecasts: 3, cacheHits: 3 });
  });

  it("retains the exact harmless initial fallback when other arcs have only collateral effects", () => {
    const f = fallbackSetup(); f.resolve.mockReturnValue(fallbackForecast("c"));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, f.detector);
    expect(result.choice).toBe(f.initial); expect(result.trace.alternatives).toEqual([]);
    expect(result.trace.reason).toBe("initial-retained");
    expect(result.trace.fallbackTargets.every(target => target.selection.refusals.every(refusal => refusal.refusal === "sans effet"))).toBe(true);
  });

  it("keeps real stabilized forecast identity, isolated state and strict RNG with the real fallback solver", () => {
    const f = transitionFixture(3); f.others[0].tank.position.x = 400; f.target.tank.position.x = 1000;
    f.terrain = flatTerrain(1600, 480); f.self.inventory.BULLET = 1;
    f.terrain.setMaterialRange(0, 1599, "SOFT");
    const before = structuredClone(f.state), heights = [...f.terrain.getHeightmap()];
    vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValue(choice("missile-surviving"));
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0);
    const solve = vi.spyOn(aim, "solveSniperAim");
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true);
    expect(result.target).toBe(f.others[0]); expect(result.choice.certified).toBe(true);
    expect(solve).toHaveBeenCalledTimes(2); expect(rng).toHaveBeenCalledTimes(1);
    const forecast = selection.getSniperChoiceForecast(result.choice)!;
    const after = physical.getForecastAfterState(forecast)!;
    expect(forecast.complete).toBe(true); expect(after).toBeDefined();
    expect(after.state.players[0].inventory.BULLET).toBe(result.choice.weaponId === "BULLET" ? 0 : 1);
    expect(f.state).toEqual(before); expect(f.terrain.getHeightmap()).toEqual(heights);
  });

  it("commits only the final fallback target with production diagnostics and one reaction/gaffe", async () => {
    vi.stubEnv("DEV", false);
    const f = fallbackSetup(3); f.others[0].isHuman = true; f.self.inventory.BULLET = 1;
    f.rng.mockReturnValue(0.99);
    const record = vi.spyOn(memory, "recordAimAttempt");
    vi.spyOn(LethalTransitionDetector.prototype, "analyze").mockReturnValue(analysis("safe"));
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const strategy = new AISniperStrategy(), observations: AIObservation[] = [];
    const callback = vi.fn(); strategy.onTargetSelected = callback;
    strategy.onDecisionObserved = value => observations.push(value);
    await strategy.executeTurn("s", f.state, f.terrain);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.anything(), "a0");
    expect(callback).toHaveBeenCalledExactlyOnceWith("s", "a0");
    expect(observations).toHaveLength(1); expect(observations[0].target?.playerId).toBe("a0");
    expect(observations[0].steps.map(step => step.kind)).toEqual(["offset", "reaction", "gaffe", "finalize"]);
    expect(observations[0].steps[2].parameters).toMatchObject({ chance: 0, occurred: false });
    expect(JSON.stringify(observations[0].diagnostics)).toContain("fallback-target-accepted");
    expect(f.rng).toHaveBeenCalledTimes(2); expect(info).not.toHaveBeenCalled();
  });
});

describe("SNIPER lethal transitions with real first-shot and hypothesis physics", () => {
  it.each([false, true])("reuses a safe non-lethal lateral MISSILE forecast, with economic context=%s", (context) => {
    const f = transitionFixture(2);
    if (!context) delete f.state.localShotContext;
    const before = structuredClone(f.state), heights = [...f.terrain.getHeightmap()];
    const rng = vi.spyOn(random, "secureRandom").mockImplementation(() => { throw new Error("unexpected RNG"); });
    const resolve = vi.spyOn(physical, "resolvePhysicalShot");
    const search = vi.fn(searchLethalThreat);
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, new LethalTransitionDetector(search));
    expect(result.trace.analysis).toMatchObject({ status: "risk", reason: "provoked-survival", initial: { status: "absent" },
      after: { status: "found" }, reply: null });
    expect(result.trace.reason).toBe("alternative-accepted");
    expect(result.trace.explanation).toBe("tir mesuré sur la cible sans nouvelle menace provoquée");
    expect(result.trace.continuation).toMatchObject({ attempted: true, accepted: false, analysis: null });
    expect(result.choice.point.kind).not.toBe("tank");
    expect(result.trace.extraAmplitude).toBeUndefined();
    const forecast = selection.getSniperChoiceForecast(result.choice)!;
    const after = physical.getForecastAfterState(forecast)!;
    expect(forecast.survivors).toContain(f.target.id);
    expect(result.trace.alternatives.at(-1)).toMatchObject({ accepted: true, analysis: { status: "safe" } });
    expect(search.mock.calls[0][0]).toBe(f.state);
    expect(search.mock.calls.at(-1)?.[0]).toBe(after.state);
    expect(after.state.localShotContext?.isFirstShotOfRound).toBe(context ? false : undefined);
    const selectionCalls = resolve.mock.calls.filter(call => call[5]?.captureAfterState);
    expect(selectionCalls).toHaveLength(result.trace.selectionCounters.forecasts);
    expect(selectionCalls.filter(call => call[4].angle === result.choice.command.angle &&
      call[4].power === result.choice.command.power)).toHaveLength(1);
    expect(after.terrain.getHeightmap()).not.toEqual(heights);
    expect(f.state).toEqual(before);
    expect(f.terrain.getHeightmap()).toEqual(heights);
    expect(rng).not.toHaveBeenCalled();
    expect(JSON.stringify(result.trace)).not.toMatch(/copiedTerrain|"players"|"heights"/);
  });

  it("keeps the original real forecast when all useful arcs in the duel provoke SURVIE", () => {
    const f = transitionFixture(2, 100);
    const detector = new LethalTransitionDetector(state => threatResult(state === f.state ? "absent" : "found"));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    expect(result.trace.analysis).toMatchObject({ status: "risk", reason: "provoked-survival",
      initial: { status: "absent" }, after: { status: "found" }, reply: null });
    expect(result.trace.reason).toBe("initial-retained-no-alternative");
    expect(result.choice.command).toEqual(result.trace.initial.command);
    expect(result.trace.alternatives.length).toBeGreaterThan(0);
    expect(result.trace.alternatives.every(alternative => alternative.analysis?.status === "risk")).toBe(true);
  });

  it("accepts a useful alternative with real physics while retaining the original forecast identity", () => {
    const f = transitionFixture(3);
    f.terrain = flatTerrain(1600, 480);
    vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
    const detector = new LethalTransitionDetector(state => threatResult(state === f.state ? "absent" : "found"));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    expect(result.trace.analysis.status).toBe("risk");
    expect(result.target.id).toBe("a0");
    expect(result.choice.reason).toBe("missile-useful");
    expect(result.trace.alternatives.at(-1)).toMatchObject({ accepted: true, analysis: { status: "safe", reason: "target-type" } });
    expect(physical.getForecastAfterState(selection.getSniperChoiceForecast(result.choice)!)).toBeDefined();
    expect(f.self.tank.currentWeapon).toBe("MISSILE");
  });

  it("captures the last BULLET once on material-preserving isolated copies without serializing it", () => {
    const f = transitionFixture(2); f.self.inventory.BULLET = 1;
    f.terrain.setMaterialRange(0, 999, "ROCK");
    const resolve = vi.spyOn(physical, "resolvePhysicalShot");
    const selected = selection.chooseSniperPhysicalShot(f.self, f.target, f.state, f.terrain, 0,
      (point, weapon, variant) => {
        // The selector uses the real solver and real physics, without a fabricated final state.
        return solveSniper(f, point, weapon, variant);
      });
    expect(selected.weaponId).toBe("BULLET");
    const forecast = selection.getSniperChoiceForecast(selected)!;
    const stabilized = physical.getForecastAfterState(forecast)!;
    expect(stabilized.state.players[0].inventory.BULLET).toBe(0);
    expect(f.self.inventory.BULLET).toBe(1);
    expect(stabilized.terrain.getMaterials()).toEqual(f.terrain.getMaterials());
    expect(resolve).toHaveBeenCalledTimes(selected.trace.forecasts);
    expect(JSON.stringify(selected)).not.toContain('"forecast":');
  });
});

function solveSniper(f: ReturnType<typeof transitionFixture>, point: { x: number; y: number },
  weapon: Parameters<typeof solveSniperAim>[6], variant: Parameters<typeof solveSniperAim>[7]) {
  return solveSniperAim(f.self, point.x, point.y, f.state.windForce, f.state.gravity, f.terrain, weapon, variant);
}

describe("SNIPER safety net #479", () => {
  it("uses the real verdict for successive lethal arcs when a unique initial threat survives BULLET", () => {
    const f = transitionFixture(3);
    f.self.inventory.BULLET = 1;
    const collateral = f.others[0];
    collateral.aiProfile = "v4-smart";
    const stabilized = physical.resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 40, power: 50 },
      { captureAfterState: true });
    const after = physical.getForecastAfterState(stabilized)!;
    after.state.players.find(player => player.id === collateral.id)!.tank.health = 20;
    const hazardous = targetKill("c", "MISSILE", 60_000, ["s", "a0"]);
    const forecast = physical.retainForecastAfterState(stabilized, {
      ...hazardous, damage: [...hazardous.damage, ...fallbackForecast("a0", "MISSILE", 80_000).damage],
    });
    distinctArcs();
    const resolve = vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
      if (weapon === "BULLET") return fallbackForecast("c", weapon, 10_000);
      return command.angle === 40 ? forecast : targetKill("c", weapon, 55_000, ["s", "a0"]);
    });
    const search = vi.fn<typeof searchLethalThreat>((state, _terrain, _actor, victim) =>
      threatResult(state === after.state || victim.id === "c" ? "found" : "absent"));
    const detector = new LethalTransitionDetector(search, { enforceSingleExistingThreat: true });
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);

    expect(f.target.tank.health).toBeGreaterThanOrEqual(35);
    expect(result.trace.analysis).toMatchObject({ status: "risk", reason: "single-existing-threat", singleExistingThreatId: "c" });
    expect(result.trace.reason).toBe("same-target-lethal-accepted");
    expect(result.trace.explanation).toBe("élimination de la menace existante unique");
    expect(result.trace.explication).toBe(result.trace.explanation);
    expect(result.choice.command.angle).toBe(70);
    expect(result.trace.alternatives).toMatchObject([
      { choice: { command: { angle: 40 } }, accepted: false, analysis: { status: "risk", reason: "provoked-survival" } },
    ]);
    expect(result.trace.continuation).toMatchObject({ attempted: true, accepted: true,
      analysis: { status: "safe", reason: "target-destroyed" }, counters: { searches: 4 } });
    expect(search.mock.calls.map(([state, , , victim]) => [state === f.state, victim.id])).toEqual([
      [true, "c"], [true, "a0"], [false, "a0"],
    ]);
    expect(resolve).toHaveBeenCalledTimes(6);
  });

  it.each(["bullet", "missile-surviving"] as const)("keeps the exact risky %s if no safe kill is possible", initialReason => {
    const f = transitionFixture(3);
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
    f.self.inventory.BULLET = Number(initialReason === "bullet");
    distinctArcs();
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot");
    const fallback = vi.spyOn(fallbackSelection, "searchSniperFallbacks");
    vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
      if (weapon === "BULLET") return fallbackForecast("c", weapon);
      if (command.angle === 70) return targetKill("c", weapon, 60_000, ["a0"]);
      if (initialReason === "bullet" && command.angle === 43) return targetKill("c", weapon, 60_000, ["s", "a0"]);
      return initialReason === "bullet" ? fallbackForecast("c", weapon) : fallbackForecast("c", weapon, 0, { damage: [], hits: [] });
    });
    const detector = new LethalTransitionDetector(() => threatResult("found"), { enforceSingleExistingThreat: true });
    if (initialReason === "bullet") {
      vi.spyOn(detector, "analyze").mockReturnValueOnce({ ...analysis("risk"), reason: "single-existing-threat", singleExistingThreatId: "c" })
        .mockReturnValue(analysis("risk"));
    }
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, detector);
    expect(result.choice).toBe(pick.mock.results[0].value);
    expect(result.choice.reason).toBe(initialReason);
    expect(result.trace.reason).toBe("initial-retained-no-alternative");
    expect(result.trace.analysis.reason).toBe("single-existing-threat");
    expect(result.trace.continuation.accepted).toBe(false);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    expect(rng).toHaveBeenCalledTimes(1);
  });

  it.each(["lethal", "measured", "other"] as const)("reuses the ranked BULLET for a %s rescue", rescue => {
    const f = transitionFixture(3);
    f.self.inventory.BULLET = 1;
    f.others[0].aiProfile = "v4-smart";
    const solve = distinctArcs();
    const resolve = vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
      if (weapon === "MISSILE") return fallbackForecast("c", weapon, 0, { damage: [], hits: [] });
      if (command.angle === 40 || (rescue === "lethal" && command.angle === 70)) {
        return targetKill("c", weapon, command.angle === 40 ? 60_000 : 55_000, ["s", "a0"]);
      }
      return fallbackForecast(command.angle === 70 ? "c" : "a0", weapon,
        command.angle === 50 ? 2000 : 1000);
    });
    const detector = new LethalTransitionDetector();
    const analyze = vi.spyOn(detector, "analyze").mockImplementation(({ primaryTargetId, command }) => {
      if (command.angle === (rescue === "other" ? 80 : 70)) {
        return { ...analysis("safe"), reason: primaryTargetId === "c" && rescue === "lethal" ? "target-destroyed" : "no-new-threat" };
      }
      return analysis("risk");
    });
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    const choiceCalls = rescue === "other" ? [["c", 40], ["c", 70], ["a0", 50], ["a0", 80]] : [["c", 40], ["c", 70]];
    expect(analyze.mock.calls.map(([value]) => [value.primaryTargetId, value.command.angle])).toEqual(choiceCalls);
    expect(result.choice.weaponId).toBe("BULLET");
    expect(result.choice.command.angle).toBe(rescue === "other" ? 80 : 70);
    expect(result.trace.reason).toBe(rescue === "lethal" ? "same-target-lethal-accepted" : "alternative-accepted");
    expect(result.trace.continuation.attempted).toBe(rescue !== "lethal");
    expect(solve.mock.calls.some(call => call[1] > 550 && call[6] === "MISSILE")).toBe(false);
    expect(resolve.mock.calls.filter(call => call[3] === "BULLET" && call[4].angle === result.choice.command.angle)).toHaveLength(1);
  });

  it("does not search threats on an uncertified C0 and checks the unique threat for each #371 candidate", () => {
    const f = fallbackSetup();
    f.pick.mockReturnValue(choice("missile-ordinary"));
    // Both arcs have an effect on a0, but only the high arc also kills c.
    f.resolve.mockImplementation((_state, _terrain, _self, weapon, command) => {
      if (command.angle !== 60) return fallbackForecast(command.angle < 70 ? "a0" : "a1", weapon, 2000);
      const lethal = targetKill("c", weapon, 60_000, ["s", "a0", "a1"]);
      return { ...lethal, damage: [...lethal.damage, ...fallbackForecast("a0").damage] };
    });
    const search = vi.fn<typeof searchLethalThreat>(() => threatResult("found"));
    const detector = new LethalTransitionDetector(search, { enforceSingleExistingThreat: true });
    const analyze = detector.analyze.bind(detector);
    vi.spyOn(detector, "analyze").mockImplementation((candidate, ...args) => {
      const result = analyze(candidate, ...args);
      if (!candidate.certified) expect(search).not.toHaveBeenCalled();
      return result;
    });
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    expect(result.trace.analysis).toMatchObject({ status: "unknown", reason: "uncertified" });
    expect(result.trace.alternatives[0]).toMatchObject({ accepted: false,
      analysis: { status: "risk", reason: "single-existing-threat" } });
    expect(result.trace.alternatives.at(-1)).toMatchObject({ accepted: true, analysis: { status: "safe" } });
    expect(result.trace.reason).toBe("fallback-target-accepted");
    expect(result.choice.command.angle).toBe(60);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("commits the unique threat target and reports the final weapon with DEV=%s", async dev => {
    vi.stubEnv("DEV", dev);
    const f = transitionFixture(3);
    const simple = f.others[0];
    simple.tank.position.x = 400;
    f.target.tank.position.x = 650;
    f.self.inventory.BULLET = 1;
    distinctArcs();
    vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) =>
      weapon === "MISSILE" ? targetKill("c", weapon, 60_000, ["s", "a0"]) :
        fallbackForecast(command.angle === 40 || command.angle === 70 ? "a0" : "c", weapon));
    const detector = vi.spyOn(LethalTransitionDetector.prototype, "analyze").mockImplementation(candidate =>
      candidate.weaponId === "MISSILE" ? { ...analysis("safe"), reason: "target-destroyed" } :
        { ...analysis("risk"), reason: "single-existing-threat", singleExistingThreatId: "c" });
    const record = vi.spyOn(memory, "recordAimAttempt");
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const strategy = new AISniperStrategy(), observations: AIObservation[] = [];
    const callback = vi.fn();
    strategy.onTargetSelected = callback;
    strategy.onDecisionObserved = observation => observations.push(observation);

    const fired = await strategy.executeTurn("s", f.state, f.terrain);
    expect(fired.weaponId).toBe("MISSILE");
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.anything(), "c");
    expect(callback).toHaveBeenCalledExactlyOnceWith("s", "c");
    expect(observations).toHaveLength(1);
    expect(observations[0].target?.playerId).toBe("c");
    expect(observations[0].steps[2].parameters).toMatchObject({ chance: 0.05, occurred: false });
    expect(rng).toHaveBeenCalledTimes(2);
    expect(detector.mock.calls.every(call => call[4]?.collectAllRiskyVictims === false)).toBe(true);
    const diagnostics = JSON.stringify(observations[0].diagnostics);
    expect(diagnostics).toContain("single-existing-threat-accepted");
    expect(diagnostics).toContain('"targetRule":"élimination menace existante unique"');
    expect(diagnostics).not.toMatch(/"players"|"heights"|"copiedTerrain"|"forecast"/);
    if (dev) expect(info).toHaveBeenCalledWith("[AI SNIPER] Décision",
      expect.stringContaining('"targetRule":"élimination menace existante unique"'));
    else expect(info).not.toHaveBeenCalled();
  });

  it.each([
    [1, "primary"], [2, "primary"], [1, "ranked"], [3, "continuation"], [1, "none"], [2, "none"],
  ] as const)("targets the unique threat elsewhere at attempt %i with %s outcome", (attempts, outcome) => {
    const f = transitionFixture(4);
    const simple = f.others[0], third = f.others[1];
    simple.tank.position.x = 400;
    f.target.tank.position.x = 650;
    third.aiProfile = "v4-smart";
    f.self.inventory.BULLET = 1;
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
    const solve = distinctArcs();
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot");
    vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
      if ([40, 43, 70, 73].includes(command.angle)) return fallbackForecast(simple.id, weapon);
      if (weapon === "BULLET" && (outcome === "primary" || outcome === "ranked")) {
        return targetKill("c", weapon, command.angle === 50 ? 60_000 : 55_000, ["s", "a0", "a1"]);
      }
      if (weapon === "MISSILE" && outcome === "continuation") return targetKill("c", weapon, 60_000, ["s", "a0", "a1"]);
      return fallbackForecast("c", weapon);
    });
    const detector = new LethalTransitionDetector((_state, _terrain, _actor, victim) =>
      threatResult(victim.id === "c" ? "found" : "absent"), { enforceSingleExistingThreat: true, collectAllRiskyVictims: false });
    if (outcome === "ranked") {
      const analyze = detector.analyze.bind(detector);
      vi.spyOn(detector, "analyze").mockImplementation((candidate, ...args) => candidate.primaryTargetId === "c" && candidate.command.angle === 50
        ? analysis("unknown") : analyze(candidate, ...args));
    }
    const result = chooseSniperTransitionShot(f.self, simple, f.state, f.terrain, attempts, true, detector);
    expect(result.trace.analysis).toMatchObject({ status: "risk", reason: "single-existing-threat", singleExistingThreatId: "c" });
    expect(pick.mock.calls.map(call => call[1].id)).toEqual(["a0", "c"]);
    expect(solve.mock.calls.filter(call => call[1] < 550).map(call => call[6])).toEqual(["BULLET", "BULLET"]);
    expect(result.trace.continuation).toEqual({ attempted: false, accepted: false });
    expect(rng).toHaveBeenCalledTimes(1);
    expect(result.trace.extraAmplitude).toBe(attempts >= 2 ? 0.25 : undefined);
    expect(solve.mock.calls.filter(call => call[2] === 330 && call[1] >= 550).map(call => call[1]))
      .toContain(650 - 36.5);
    const { searches, solverCalls, ballisticCacheHits } = result.trace.selectionCounters;
    expect(searches).toBe(outcome === "primary" || outcome === "ranked" ? 4 : 8);
    expect(solverCalls + ballisticCacheHits).toBe(searches);
    if (outcome === "none") {
      expect(result.target).toBe(simple);
      expect(result.choice).toBe(pick.mock.results[0].value);
      expect(result.trace.reason).toBe("initial-retained-no-alternative");
    } else {
      expect(result.target).toBe(f.target);
      expect(result.attempts).toBe(1);
      expect(result.trace.reason).toBe("single-existing-threat-accepted");
      expect(result.trace.explanation).toBe("élimination de la menace existante unique");
      expect(result.choice.weaponId).toBe(outcome === "continuation" ? "MISSILE" : "BULLET");
      expect(result.trace.alternatives.at(-1)).toMatchObject({ accepted: true, choice: { targetId: "c" } });
    }
  });

  it.each([false, true])("keeps initial refusals immutable during continuation and assigns accurate traces to ranked alternatives, thirdCandidate=%s", thirdCandidate => {
    const f = transitionFixture(2);
    f.self.inventory = { BULLET: 1, DRILLER: thirdCandidate ? 1 : 0 };
    f.target.isHuman = true;
    vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
    distinctArcs();
    vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
      if (weapon === "BULLET" && command.angle === 40) return targetKill("c", "BULLET", 60_000, ["s"]);
      if (weapon === "BULLET" && command.angle === 70) return fallbackForecast("c", "BULLET", 2_000, { survivors: ["s", "c"] });
      if (weapon === "DRILLER" && command.angle === 43) {
        return {
          complete: true,
          survivors: ["s", "c"],
          support: [{ playerId: "c", x: 400, before: 336, after: 360 }],
          steps: 1,
          humanDamageMilli: 1_000,
          aiDamageMilli: 0,
          humanDestroyedCount: 0,
          aiDestroyedCount: 0,
          hits: [{ shotId: 1, munitionId: 0, x: 380, y: 336, weaponId: "DRILLER" }],
          damage: [{
            shotId: 1, munitionId: 0, shooterId: "s", victimId: "c", weaponId: "DRILLER",
            source: "fall", classification: "indirect", healthDamageMilli: 1_000, shieldLostMilli: 0, shieldAbsorbedMilli: 0,
          }],
          destruction: [],
        };
      }
      if (weapon === "DRILLER") return fallbackForecast("c", "DRILLER", 0, { survivors: ["s", "c"] });
      return fallbackForecast("c", "MISSILE", 0, { hits: [], damage: [], survivors: ["s", "c"] });
    });
    const detector = new LethalTransitionDetector();
    vi.spyOn(detector, "analyze")
      .mockReturnValueOnce(analysis("risk"))
      .mockReturnValueOnce({ ...analysis("safe"), reason: "no-new-threat" });

    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    expect(result.trace.continuation.attempted).toBe(true);
    expect(result.trace.initial.selection.refusals.some(refusal => refusal.weaponId === "MISSILE")).toBe(false);
    expect(result.choice.command.angle).toBe(70);
    expect(result.choice.trace.refusals.some(refusal => refusal.weaponId === "MISSILE")).toBe(false);
    if (thirdCandidate) {
      expect(result.choice.trace.selectionReason).toBe("perte réelle supérieure");
      expect(result.choice.trace.runnerUp).toMatchObject({ weaponId: "DRILLER", command: { angle: 43 }, loss: 1_000 });
    } else {
      expect(result.choice.trace.selectionReason).toBe("seul candidat");
      expect(result.choice.trace.runnerUp).toBeUndefined();
    }
  });

  it("short-circuits analyze on non-lethal threat-primary and records non-useful primary on unique threat", () => {
    const f = transitionFixture(3);
    const simple = f.others[0];
    simple.tank.position.x = 400;
    f.target.tank.position.x = 650;
    f.self.inventory.BULLET = 1;
    vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
    distinctArcs();
    vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
      if (command.angle === 40 || command.angle === 70) return fallbackForecast(simple.id, weapon);
      if (weapon === "MISSILE" && command.angle === 50) return targetKill("c", weapon, 60_000, ["s", "a0"]);
      return fallbackForecast("c", weapon, 1_000, { survivors: ["s", "c", "a0"] });
    });
    const detector = new LethalTransitionDetector(undefined, { enforceSingleExistingThreat: true });
    const analyzeSpy = vi.spyOn(detector, "analyze").mockImplementation(candidate => {
      if (candidate.primaryTargetId === "a0") return { ...analysis("risk"), reason: "single-existing-threat", singleExistingThreatId: "c" };
      if (candidate.weaponId === "MISSILE") return { ...analysis("safe"), reason: "target-destroyed" };
      return analysis("risk");
    });

    const result = chooseSniperTransitionShot(f.self, simple, f.state, f.terrain, 3, true, detector);
    expect(result.trace.reason).toBe("single-existing-threat-accepted");
    expect(result.choice.weaponId).toBe("MISSILE");
    expect(result.trace.alternatives[0]).toMatchObject({
      choice: { targetId: "c", weaponId: "BULLET", command: { angle: 50 } },
      accepted: false,
      analysis: null,
    });
    expect(analyzeSpy.mock.calls.some(([candidate]) => candidate.primaryTargetId === "c" && candidate.weaponId === "BULLET")).toBe(false);

    f.self.inventory.BULLET = 0;
    vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
      if (command.angle === 40 || command.angle === 70) return fallbackForecast(simple.id, weapon);
      return fallbackForecast("c", weapon, 0, { hits: [], damage: [], survivors: ["s", "c", "a0"] });
    });
    const noPrincipalResult = chooseSniperTransitionShot(f.self, simple, f.state, f.terrain, 3, true, detector);
    expect(noPrincipalResult.trace.reason).toBe("initial-retained-no-alternative");
    expect(noPrincipalResult.trace.alternatives[0]).toMatchObject({
      choice: { targetId: "c", reason: "missile-surviving" },
      accepted: false,
      analysis: null,
    });
  });

  it.each(["self", "dead"] as const)("ignores invalid singleExistingThreatId pointing to %s", kind => {
    const f = transitionFixture(3);
    const dead = makePlayer({ id: "dead", tank: makeTank("dead", 850, 336, { isDead: true }) });
    f.state.players.push(dead);
    const invalidId = kind === "self" ? f.self.id : dead.id;
    const rng = vi.spyOn(random, "secureRandom");
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValue(usefulChoice("bullet"));
    const detector = new LethalTransitionDetector();
    vi.spyOn(detector, "analyze").mockReturnValue({ ...analysis("risk"), reason: "single-existing-threat", singleExistingThreatId: invalidId });

    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    expect(result.trace.reason).toBe("initial-retained-no-alternative");
    expect(result.target).toBe(f.target);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(rng).not.toHaveBeenCalled();
  });
});

describe("SNIPER virtual alternatives and random sequence", () => {
  it("certification precedes target type even when a complete forecast exists", () => {
    const f = transitionFixture(3);
    const complete = physical.resolvePhysicalShot(f.state, f.terrain, f.self, "MISSILE", { angle: 40, power: 50 });
    const search = vi.fn(searchLethalThreat), detector = new LethalTransitionDetector(search);
    for (const target of [f.target, f.others[0]]) {
      expect(detector.analyze({ primaryTargetId: target.id, weaponId: "MISSILE", command: { angle: 40, power: 50 },
        certified: false, result: { forecast: complete } }, f.self, f.state, f.terrain)).toMatchObject({
        status: "unknown", reason: "uncertified", initial: null, after: null, reply: null,
      });
    }
    expect(search).not.toHaveBeenCalled();
  });

  it.each([false, true])("plateau alternative draw stays consumed on return to C0, reaction=%s", async reaction => {
    vi.stubEnv("DEV", false);
    const f = transitionFixture(3), observations: AIObservation[] = [];
    const strategy = new AISniperStrategy();
    strategy.onDecisionObserved = value => observations.push(value);
    const initial = choice("driller");
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValue(initial);
    const analyze = vi.spyOn(LethalTransitionDetector.prototype, "analyze").mockReturnValue(analysis("safe"));
    vi.spyOn(random, "secureRandom").mockReturnValue(0.99);
    await strategy.executeTurn("s", f.state, f.terrain);
    // At plateau, a rejected ordinary alternative consumes one amplitude and nothing else.
    pick.mockClear().mockReturnValueOnce(initial).mockReturnValue(choice("missile-ordinary"));
    analyze.mockReturnValueOnce(analysis("risk"));
    f.self.tank.hitReaction = { wasDirectHit: reaction, fallDistance: 0 };
    const draws = [0.25, ...(reaction ? [0.1, 0.9] : []), 0.99];
    let index = 0;
    vi.spyOn(random, "secureRandom").mockImplementation(() => {
      const value = draws[index++]; if (value === undefined) throw new Error("Unexpected RNG"); return value;
    });
    const result = await strategy.executeTurn("s", f.state, f.terrain);
    expect(index).toBe(draws.length);
    expect(result.weaponId).toBe("DRILLER");
    const last = observations.at(-1)!;
    expect(last.evaluated).toEqual({ ...initial.command, weaponId: "DRILLER" });
    expect(last.steps[0].parameters.offset).toBe(0);
    expect(last.diagnostics).toMatchObject({ lethalTransition: { extraAmplitude: 0.25, final: { attempts: 2 } } });
    expect(last.steps[2].parameters.occurred).toBe(false);
    expect(last.target?.playerId).toBe("a0");
    expect(pick).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["safe", "bullet"], ["safe", "driller"], ["safe", "missile-useful"],
    ["unknown", "bullet"], ["unknown", "driller"], ["unknown", "missile-useful"],
  ] as const)("keeps the initial %s %s without examining alternatives", (status, reason) => {
    const f = transitionFixture(4);
    const initial = choice(reason);
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValue(initial);
    const detector = new LethalTransitionDetector();
    vi.spyOn(detector, "analyze").mockReturnValue(analysis(status));
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.3);
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, false, detector);
    expect(result.target).toBe(f.target); expect(pick).toHaveBeenCalledTimes(1); expect(rng).not.toHaveBeenCalled();
    expect(result.choice).toBe(initial);
    expect(result.trace.alternatives).toEqual([]);
    expect(result.trace.fallbackTargets).toEqual([]);
    expect(result.trace.selectionCounters).toEqual({ searches: initial.trace.searches, solverCalls: initial.trace.solverCalls,
      ballisticCacheHits: initial.trace.ballisticCacheHits, forecasts: initial.trace.forecasts, cacheHits: initial.trace.cacheHits });
  });

  it.each([1, 2, 3, 4])("shares exactly one amplitude on alternative examination, initial attempt %s", attempts => {
    const f = transitionFixture(4);
    const initial = choice("driller", 41);
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValueOnce(initial).mockReturnValue(usefulChoice());
    const detector = new LethalTransitionDetector();
    const analyze = vi.spyOn(detector, "analyze").mockReturnValueOnce(analysis("risk"))
      .mockReturnValueOnce(analysis("unknown")).mockReturnValue(analysis("safe"));
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, attempts, false, detector);
    expect(result.target).toBe(f.others[1]);
    expect(rng).toHaveBeenCalledTimes(1);
    expect(result.trace.extraAmplitude).toBe(attempts < 2 ? undefined : 0.25);
    expect(pick.mock.calls.map(call => call[1].id)).toEqual(["c", "a0", "a1"]);
    expect(pick.mock.calls[0][4]).toBe(attempts === 1 ? 36.5 : 0);
    expect(pick.mock.calls[1][4]).toBe(-36.5); expect(pick.mock.calls[2][4]).toBe(-36.5);
    expect(analyze).toHaveBeenCalledTimes(3);
    expect(result.trace.selectionCounters).toEqual({ searches: 6, solverCalls: 3, ballisticCacheHits: 3, forecasts: 3, cacheHits: 3 });
    expect(f.self.tank.currentWeapon).toBe("MISSILE");
  });

  it("orders AI before humans, health then roster; stops at the first safe useful choice", () => {
    const f = transitionFixture(4);
    const human = makePlayer({ id: "human", tank: makeTank("human", 800, 336, { health: 1 }) });
    f.others[0].tank.health = 80; f.others[1].tank.health = 70;
    f.state.players.push(human);
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValue(usefulChoice());
    const detector = new LethalTransitionDetector();
    vi.spyOn(detector, "analyze").mockReturnValueOnce(analysis("risk")).mockReturnValue(analysis("safe"));
    vi.spyOn(random, "secureRandom").mockReturnValue(0.5);
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, detector);
    expect(result.target.id).toBe("a1"); expect(pick.mock.calls.map(call => call[1].id)).toEqual(["c", "a1"]);
  });

  it.each(["missile-surviving", "missile-ordinary"] as const)("rejects alternative %s without trying another variant", reason => {
    const f = transitionFixture(4), detector = new LethalTransitionDetector();
    const initial = choice();
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValueOnce(initial)
      .mockReturnValueOnce(choice(reason)).mockReturnValue(usefulChoice("missile-useful"));
    const analyze = vi.spyOn(detector, "analyze").mockReturnValueOnce(analysis("risk")).mockReturnValue(analysis("safe"));
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    expect(result.target.id).toBe("a1"); expect(pick).toHaveBeenCalledTimes(3); expect(analyze).toHaveBeenCalledTimes(2);
    expect(result.trace.alternatives[0]).toMatchObject({ accepted: false, analysis: null });
  });

  it.each([2, 4])("keeps the exact initial choice after exhausted alternatives with %s players", count => {
    const f = transitionFixture(count), detector = new LethalTransitionDetector(), initial = choice("bullet");
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValueOnce(initial).mockReturnValue(usefulChoice());
    vi.spyOn(detector, "analyze").mockReturnValue(analysis("risk"));
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.5);
    const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);
    expect(result.choice).toBe(initial); expect(result.offset).toBe(0);
    expect(result.target).toBe(f.target); expect(pick).toHaveBeenCalledTimes(count - 1);
    expect(rng).toHaveBeenCalledTimes(count === 2 ? 0 : 1);
  });

  it("commits the final target once, preserves A → B → A resets, and exposes production observations", async () => {
    const f = transitionFixture(3);
    vi.stubEnv("DEV", false);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const pick = vi.spyOn(selection, "chooseSniperPhysicalShot").mockReturnValue(usefulChoice());
    const analyze = vi.spyOn(LethalTransitionDetector.prototype, "analyze").mockReturnValue(analysis("safe"));
    const rng = vi.spyOn(random, "secureRandom").mockReturnValue(0.99);
    const record = vi.spyOn(memory, "recordAimAttempt");
    const strategy = new AISniperStrategy(), observations: AIObservation[] = [];
    strategy.onDecisionObserved = value => observations.push(value);
    const callback = vi.fn(); strategy.onTargetSelected = callback;
    // C0 initially follows the ordinary AI-first rule.
    await strategy.executeTurn("s", f.state, f.terrain);
    analyze.mockReturnValueOnce(analysis("risk")).mockReturnValue(analysis("safe"));
    await strategy.executeTurn("s", f.state, f.terrain);
    analyze.mockReturnValueOnce(analysis("risk")).mockReturnValue(analysis("safe"));
    await strategy.executeTurn("s", f.state, f.terrain);
    expect(callback.mock.calls.map(call => call[1])).toEqual(["a0", "c", "a0"]);
    expect(record.mock.calls.map(call => call[1])).toEqual(["a0", "c", "a0"]);
    expect(observations.map(value => value.target?.playerId)).toEqual(["a0", "c", "a0"]);
    expect(observations.map(value => value.steps[0].parameters.offset)).toEqual([-37.98, 37.98, -37.98]);
    expect(observations).toHaveLength(3); expect(info).not.toHaveBeenCalled();
    expect(pick.mock.calls.every(call => call[6] === true)).toBe(true);
    const serialized = JSON.stringify(observations.at(-1)?.diagnostics);
    expect(serialized).toContain('"lethalTransition"'); expect(serialized).not.toContain('"players"');
    expect(rng).toHaveBeenCalledTimes(6); // Shared offset and BULLET's zero-chance gaffe decision.
    f.state.roundNumber = 13;
    analyze.mockReturnValue(analysis("safe"));
    await strategy.executeTurn("s", f.state, f.terrain);
    expect(pick.mock.calls.at(-1)?.[4]).toBeCloseTo(-37.98);
  });

  describe("SNIPER same-target lethal continuation #374", () => {
    it("replaces a risky non-lethal BULLET with a lethal MISSILE on the same target", () => {
      const f = transitionFixture(2);
      f.self.inventory = { BULLET: 1 };
      f.target.isHuman = true;
      vi.spyOn(random, "secureRandom").mockReturnValue(0.25);

      // Mock resolvePhysicalShot: BULLET does non-lethal damage, MISSILE kills target
      vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon) => {
        if (weapon === "BULLET") {
          return fallbackForecast("c", "BULLET", 1000, {
            survivors: ["s", "c"],
            destruction: [],
          });
        }
        // MISSILE
        return fallbackForecast("c", "MISSILE", 60000, {
          survivors: ["s"], // target c eliminated
          destruction: [{ shotId: 1, shooterId: "s", victimId: "c", weaponId: "MISSILE", cause: "health-zero" }],
        });
      });

      const detector = new LethalTransitionDetector();
      // First analysis of BULLET is risk (provoked-survival)
      vi.spyOn(detector, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });

      const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, detector);
      expect(result.target.id).toBe("c");
      expect(result.choice.weaponId).toBe("MISSILE");
      expect(result.choice.certified).toBe(true);
      expect(result.trace.reason).toBe("same-target-lethal-accepted");
      expect(result.trace.explanation).toBe("élimination de la cible initiale");
      expect(result.trace.continuation).toMatchObject({
        attempted: true,
        accepted: true,
        analysis: { status: "safe", reason: "target-destroyed" },
      });
      expect(result.trace.continuation?.counters?.searches).toBeGreaterThan(0);
      expect(result.trace.alternatives).toHaveLength(0);
      expect(result.trace.extraAmplitude).toBeUndefined();
    });

    it("follows a non-lethal missile-useful with an alternative lethal missile arc on the same target", () => {
      const f = transitionFixture(2);
      f.self.inventory = {}; // Only MISSILE
      f.target.isHuman = true;
      vi.spyOn(random, "secureRandom").mockReturnValue(0.25);

      let missileCall = 0;
      vi.spyOn(physical, "resolvePhysicalShot").mockImplementation(() => {
        missileCall++;
        if (missileCall === 1) {
          // First arc is non-lethal missile-useful
          return fallbackForecast("c", "MISSILE", 1000, {
            survivors: ["s", "c"],
            destruction: [],
          });
        }
        // Second arc is lethal
        return fallbackForecast("c", "MISSILE", 60000, {
          survivors: ["s"],
          destruction: [{ shotId: 1, shooterId: "s", victimId: "c", weaponId: "MISSILE", cause: "health-zero" }],
        });
      });

      const detector = new LethalTransitionDetector();
      vi.spyOn(detector, "analyze")
        .mockReturnValueOnce(analysis("risk"))
        .mockReturnValueOnce({ ...analysis("safe"), reason: "target-destroyed" });

      const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, detector);
      expect(result.target.id).toBe("c");
      expect(result.choice.weaponId).toBe("MISSILE");
      expect(result.choice.certified).toBe(true);
      expect(result.trace.reason).toBe("same-target-lethal-accepted");
      expect(result.trace.continuation?.accepted).toBe(true);
    });

    it("selects higher targetLoss among multiple lethal MISSILE arcs and preserves stable order on tie", () => {
      const f = transitionFixture(2);
      f.self.inventory = { BULLET: 1 };
      f.target.isHuman = true;
      vi.spyOn(random, "secureRandom").mockReturnValue(0.25);

      let callIndex = 0;
      vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon) => {
        callIndex++;
        if (weapon === "BULLET") {
          return fallbackForecast("c", "BULLET", 1000, { survivors: ["s", "c"] });
        }
        // Consecutive missile arcs with different losses
        const loss = callIndex === 2 ? 20000 : 35000;
        return fallbackForecast("c", "MISSILE", loss, {
          survivors: ["s"],
          destruction: [{ shotId: 1, shooterId: "s", victimId: "c", weaponId: "MISSILE", cause: "health-zero" }],
        });
      });

      const detector = new LethalTransitionDetector();
      vi.spyOn(detector, "analyze")
        .mockReturnValueOnce(analysis("risk"))
        .mockReturnValueOnce({ ...analysis("safe"), reason: "target-destroyed" });

      const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, detector);
      expect(result.trace.reason).toBe("same-target-lethal-accepted");
      // Picked the higher loss candidate
      expect(result.choice.trace.admissible[0]?.loss).toBe(35000);
    });

    it("tries a different target when the measured BULLET is risky and the MISSILE destroys the shooter", () => {
      const f = transitionFixture(3);
      f.self.inventory = { BULLET: 1 };
      f.target.isHuman = true;
      vi.spyOn(random, "secureRandom").mockReturnValue(0.25);
      vi.spyOn(aim, "solveSniperAim").mockImplementation((_self, x, _y, _wind, _gravity, _terrain, _weapon, variant) => ({
        command: { angle: x < 550 ? (variant === "full" ? 40.04 : 60.04) : (variant === "full" ? 65.04 : 75.04), power: 50.2 },
        complete: true,
      }));

      vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon, command) => {
        // Any shot not aimed at target c is for alternative target a0
        if (command.angle > 60 || command.power > 70) {
          return fallbackForecast("a0", "BULLET", 1000, {
            survivors: ["s", "a0"],
            hits: [{ shotId: 1, munitionId: 0, x: 650, y: 330, weaponId: "BULLET", directTargetId: "a0" }],
            damage: [{ shotId: 1, munitionId: 0, shooterId: "s", victimId: "a0", weaponId: "BULLET", source: "projectile", classification: "direct", healthDamageMilli: 1000, shieldLostMilli: 0, shieldAbsorbedMilli: 0 }],
          });
        }
        if (weapon === "BULLET") {
          return fallbackForecast("c", "BULLET", 1000, { survivors: ["s", "c"] });
        }
        // MISSILE: suicide kill (shooter dies too)
        return fallbackForecast("c", "MISSILE", 60000, {
          survivors: [], // shooter s is dead
          destruction: [
            { shotId: 1, shooterId: "s", victimId: "c", weaponId: "MISSILE", cause: "health-zero" },
            { shotId: 1, shooterId: "s", victimId: "s", weaponId: "MISSILE", cause: "health-zero" },
          ],
        });
      });

      const detector = new LethalTransitionDetector();
      vi.spyOn(detector, "analyze")
        .mockImplementation(candidate => candidate.primaryTargetId === "c" ? analysis("risk") : analysis("safe"));

      const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true, detector);
      // Continuation failed because shooter died, so it fell back to other target a0
      expect(result.trace.continuation).toMatchObject({ attempted: true, accepted: false });
      expect(result.target.id).toBe("a0");
      expect(result.trace.reason).toBe("alternative-accepted");
    });

    it("respects aggregated budgets 2/4/4 and 10 with solverCalls + ballisticCacheHits === searches", () => {
      const f = transitionFixture(2);
      f.self.inventory = { BULLET: 2, DRILLER: 1 };
      f.target.isHuman = true;
      vi.spyOn(random, "secureRandom").mockReturnValue(0.25);

      const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 1, true);
      const counters = result.trace.selectionCounters;
      expect(counters.searches).toBeLessThanOrEqual(10);
      expect(counters.solverCalls + counters.ballisticCacheHits).toBe(counters.searches);
    });

    it("in AISniperStrategy, switching from BULLET to MISSILE applies MISSILE gaffe rules and commits only once", async () => {
      vi.stubEnv("DEV", false);
      const f = transitionFixture(2);
      f.self.inventory = { BULLET: 1 };
      f.target.isHuman = true;
      vi.spyOn(random, "secureRandom").mockReturnValue(0.25);

      // Mock resolvePhysicalShot so BULLET is non-lethal and MISSILE is lethal
      vi.spyOn(physical, "resolvePhysicalShot").mockImplementation((_state, _terrain, _self, weapon) => {
        if (weapon === "BULLET") {
          return fallbackForecast("c", "BULLET", 1000, { survivors: ["s", "c"] });
        }
        return fallbackForecast("c", "MISSILE", 60000, {
          survivors: ["s"],
          destruction: [{ shotId: 1, shooterId: "s", victimId: "c", weaponId: "MISSILE", cause: "health-zero" }],
        });
      });

      vi.spyOn(LethalTransitionDetector.prototype, "analyze")
        .mockReturnValueOnce({ status: "risk", reason: "provoked-survival", initial: null, after: null, reply: null })
        .mockReturnValueOnce({ status: "safe", reason: "target-destroyed", initial: null, after: null, reply: null });

      const record = vi.spyOn(memory, "recordAimAttempt");
      const strategy = new AISniperStrategy(), observations: AIObservation[] = [];
      const callback = vi.fn();
      strategy.onTargetSelected = callback;
      strategy.onDecisionObserved = (value) => observations.push(value);

      const shot = await strategy.executeTurn("s", f.state, f.terrain);

      // Final weapon is MISSILE
      expect(shot.weaponId).toBe("MISSILE");
      expect(f.self.tank.currentWeapon).toBe("MISSILE");
      // Committed exactly once on target "c"
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.anything(), "c");
      expect(callback).toHaveBeenCalledExactlyOnceWith("s", "c");
      expect(observations).toHaveLength(1);
      expect(observations[0].target?.playerId).toBe("c");
      // Gaffe step for MISSILE has non-zero chance (whereas BULLET would have 0)
      const gaffeStep = observations[0].steps.find((s) => s.kind === "gaffe");
      expect(gaffeStep?.parameters.chance).toBe(ADVANCED_GAFFES["v3-sniper"].chance);
      expect(JSON.stringify(observations[0].diagnostics)).toContain("same-target-lethal-accepted");
    });

    it.each(["found", "unknown"] as const)("stops at the first provoked-survival victim with a second initial threat %s", secondThreat => {
      const f = transitionFixture(4, 100);
      f.self.inventory = {};
      f.target.isHuman = true;
      f.target.tank.health = 60;
      f.others[0].aiProfile = "v4-smart";
      f.others[0].tank.position.x = 415; // Collateral protected survivor within blast radius
      f.others[0].tank.health = 60;
      f.others[1].aiProfile = "v4-smart";

      // Ensure C0 hits both `c` and `a0` and leaves both alive in provoked-survival
      const baseForecast = physical.resolvePhysicalShot(
        f.state, f.terrain, f.self, "MISSILE", { angle: 45, power: 50 }, { captureAfterState: true },
      );
      if (!baseForecast.complete) throw new Error("Expected complete baseForecast");
      const after = physical.getForecastAfterState(baseForecast)!;
      after.state.players.find((p) => p.id === "c")!.tank.health = 25;
      after.state.players.find((p) => p.id === "a0")!.tank.health = 25;

      const multiVictimForecast = physical.retainForecastAfterState<physical.PhysicalResolution>(baseForecast, {
        ...baseForecast,
        survivors: ["s", "c", "a0"],
        hits: [{ shotId: physical.FORECAST_SHOT_ID, munitionId: 0, x: 400, y: 330, weaponId: "MISSILE", directTargetId: "c" }],
        damage: [
          {
            shotId: physical.FORECAST_SHOT_ID, munitionId: 0, shooterId: "s", victimId: "c",
            weaponId: "MISSILE", source: "projectile", classification: "direct",
            healthDamageMilli: 35_000, shieldLostMilli: 0, shieldAbsorbedMilli: 0,
          },
          {
            shotId: physical.FORECAST_SHOT_ID, munitionId: 0, shooterId: "s", victimId: "a0",
            weaponId: "MISSILE", source: "projectile", classification: "indirect",
            healthDamageMilli: 35_000, shieldLostMilli: 0, shieldAbsorbedMilli: 0,
          },
        ],
      });

      vi.spyOn(aim, "solveSniperAim").mockReturnValue({ command: { angle: 45, power: 50 }, complete: true });
      vi.spyOn(physical, "resolvePhysicalShot").mockReturnValue(multiVictimForecast);
      vi.spyOn(random, "secureRandom").mockReturnValue(0.25);

      const search = vi.fn<typeof searchLethalThreat>((state, _terrain, _actor, victim) => {
        if (state !== f.state) return threatResult("found");
        if (victim.id === "c") return threatResult("absent");
        return threatResult(victim.id === "a1" ? secondThreat : "found");
      });
      const detector = new LethalTransitionDetector(search, { enforceSingleExistingThreat: true });
      const analyze = vi.spyOn(detector, "analyze");
      const result = chooseSniperTransitionShot(f.self, f.target, f.state, f.terrain, 3, true, detector);

      expect(result.trace.analysis).toMatchObject({ status: "risk", reason: "provoked-survival", riskyVictimIds: ["c"] });
      expect(result.trace.analysis.singleExistingThreatId).toBeUndefined();
      expect(search.mock.calls.map(([state, , , victim]) => [state === f.state, victim.id])).toEqual([
        [true, "c"], [true, "a0"], [true, "a1"], [false, "c"],
      ]);
      expect(analyze.mock.calls.every(call => call[4]?.collectAllRiskyVictims === false)).toBe(true);
      expect(detector.counters.searches).toBe(4);
      expect(detector.counters.forecasts).toBe(4);
      expect(result.trace.reason).toBe("initial-retained-no-alternative");
      expect(result.target).toBe(f.target);
      expect(result.choice.command).toEqual(result.trace.initial.command);
    });
  });
});
