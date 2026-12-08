import type { GameState } from "../../../types/game";
import type { Player } from "../../../types/player";
import { secureRandom } from "../../../utils/random";
import type { TerrainManager } from "../../engine/Terrain";
import { calculateImpactOffsetMagnitude, SHOTS_TO_HIT } from "./fallibleAim";
import { LethalTransitionDetector, transitionCommandKey, type TransitionAnalysis } from "./lethalTransition";
import { solveSniperAim } from "./sniperAim";
import { searchSniperFallbacks } from "./sniperFallbackSelection";
import {
  chooseSniperPhysicalShot,
  continueSniperSameTargetLethal,
  getSniperChoiceForecast,
  getSniperRankedAlternatives,
  type SniperContinuationOutcome,
  type SniperPhysicalChoice,
} from "./sniperPhysicalSelection";

interface VirtualChoice {
  readonly target: Player;
  readonly attempts: number;
  readonly offsetDirection: number;
  readonly offset: number;
  readonly choice: SniperPhysicalChoice;
}

function summary(value: VirtualChoice) {
  const { choice, target, ...aim } = value;
  return { targetId: target.id, ...aim, weaponId: choice.weaponId, reason: choice.reason,
    certified: choice.certified, rawCommand: choice.rawCommand, command: choice.command,
    selection: choice.trace };
}

/** Virtual attempts never mutate memory, the current weapon or hit reaction. */
export function chooseSniperTransitionShot(self: Player, initialTarget: Player, state: GameState,
  terrain: TerrainManager, initialAttempts: number, observe = false,
  detector = new LethalTransitionDetector(undefined, { enforceSingleExistingThreat: true, collectAllRiskyVictims: false }),
  random = secureRandom,
) {
  const started = performance.now();
  let amplitude = initialAttempts < SHOTS_TO_HIT["v3-sniper"] ? random() : undefined;
  let extraAmplitude: number | undefined;
  const evaluate = (target: Player, attempts: number): VirtualChoice => {
    const x = target.tank.position.x;
    const offsetDirection = (x > terrain.width - x ? -1 : 1) * (attempts === 2 ? -1 : 1);
    const magnitude = calculateImpactOffsetMagnitude(attempts, "v3-sniper", state.roundNumber, amplitude ?? 0);
    const offset = magnitude === 0 ? 0 : offsetDirection * magnitude;
    const choice = chooseSniperPhysicalShot(self, target, state, terrain, offset,
      (point, weapon, variant) => solveSniperAim(self, point.x, point.y, state.weather ?? state.windForce, state.gravity, terrain, weapon, variant), observe);
    return { target, attempts, offsetDirection, offset, choice };
  };
  const analyze = (value: VirtualChoice) => detector.analyze({
    primaryTargetId: value.target.id, weaponId: value.choice.weaponId, command: value.choice.command,
    certified: value.choice.certified,
    result: { forecast: getSniperChoiceForecast(value.choice), rawCommand: value.choice.rawCommand },
  }, self, state, terrain, { collectAllRiskyVictims: false });
  const initial = evaluate(initialTarget, initialAttempts);
  const selectionCounters = { searches: initial.choice.trace.searches, solverCalls: initial.choice.trace.solverCalls,
    ballisticCacheHits: initial.choice.trace.ballisticCacheHits, forecasts: initial.choice.trace.forecasts, cacheHits: initial.choice.trace.cacheHits };
  const analysis = analyze(initial);
  const alternatives: { choice: ReturnType<typeof summary>; accepted: boolean; analysis: TransitionAnalysis | null }[] = [];
  let reason = "initial-retained";
  let explanation: string | undefined;
  let fallbackTargets: ReturnType<typeof searchSniperFallbacks>["evaluations"] = [];
  const getOthers = () => state.players.filter(player => player.id !== self.id && player.id !== initialTarget.id && !player.tank.isDead)
    .toSorted((a, b) => Number(a.isHuman) - Number(b.isHuman) || a.tank.health - b.tank.health);
  const ensureAmplitude = () => {
    if (amplitude === undefined) { amplitude = random(); extraAmplitude = amplitude; }
    return amplitude;
  };
  const continuation: {
    attempted: boolean;
    accepted: boolean;
    analysis?: TransitionAnalysis | null;
    counters?: typeof selectionCounters;
  } = { attempted: false, accepted: false };

  const addCounters = (counters: typeof selectionCounters) => {
    for (const key of Object.keys(selectionCounters) as (keyof typeof selectionCounters)[]) {
      selectionCounters[key] += counters[key];
    }
  };
  const seenByTarget = new Map<string, Set<string>>();
  const markCommand = ({ target, choice }: VirtualChoice) => {
    const key = transitionCommandKey(choice.weaponId, choice.command);
    const seen = seenByTarget.get(target.id);
    if (seen?.has(key)) return false;
    if (seen) seen.add(key);
    else seenByTarget.set(target.id, new Set([key]));
    return true;
  };
  markCommand(initial);

  const tryChoices = (base: VirtualChoice, choices: readonly SniperPhysicalChoice[],
    required: "lethal" | "non-lethal" | "useful" | "threat-primary", initialLethalContinuation = false,
  ): VirtualChoice | undefined => {
    for (const choice of choices) {
      const forecast = getSniperChoiceForecast(choice);
      if (!choice.certified || !forecast?.complete || !forecast.survivors.includes(self.id)) continue;
      const lethal = !forecast.survivors.includes(base.target.id);
      if ((required === "lethal" && !lethal) || (required === "non-lethal" && lethal)) continue;
      const alternative = { ...base, choice };
      if (required === "threat-primary" && !lethal) {
        if (markCommand(alternative)) {
          alternatives.push({ choice: summary(alternative), accepted: false, analysis: null });
        }
        continue;
      }
      if (!markCommand(alternative)) continue;
      const evaluated = analyze(alternative);
      const accepted = evaluated.status === "safe";
      if (initialLethalContinuation) {
        continuation.analysis = evaluated;
        continuation.accepted = accepted;
      }
      if (!initialLethalContinuation || !accepted) {
        alternatives.push({ choice: summary(alternative), accepted, analysis: evaluated });
      }
      if (accepted) return alternative;
    }
  };
  const evaluateOther = (target: Player) => {
    ensureAmplitude();
    const alternative = evaluate(target, 1);
    addCounters(alternative.choice.trace);
    return alternative;
  };
  const usefulPrincipal = ({ choice }: VirtualChoice) =>
    ["bullet", "driller", "missile-useful"].includes(choice.reason) ? [choice] : [];

  const runContinuation = (base: VirtualChoice): SniperContinuationOutcome | null => {
    const outcome = continueSniperSameTargetLethal(base.choice);
    if (outcome) {
      addCounters(outcome.counters);
      if (base === initial) {
        continuation.attempted = true;
        continuation.analysis = null;
        continuation.counters = outcome.counters;
      }
    }
    return outcome;
  };

  let replacement: VirtualChoice | undefined;
  const confirmedRisk = analysis.status === "risk";
  const uniqueThreatId = confirmedRisk ? analysis.singleExistingThreatId : undefined;
  if (confirmedRisk) reason = "initial-retained-no-alternative";
  if (uniqueThreatId && uniqueThreatId !== initialTarget.id) {
    const threat = state.players.find(
      player => player.id === uniqueThreatId && player.id !== self.id && !player.tank.isDead,
    );
    if (threat) {
      const base = evaluateOther(threat);
      const principal = usefulPrincipal(base);
      if (!principal.length) alternatives.push({ choice: summary(base), accepted: false, analysis: null });
      replacement = tryChoices(base, principal, "threat-primary") ??
        tryChoices(base, getSniperRankedAlternatives(base.choice), "lethal") ??
        tryChoices(base, runContinuation(base)?.lethalCandidates.map(candidate => candidate.choice) ?? [], "lethal");
      if (replacement) {
        reason = "single-existing-threat-accepted";
        explanation = "élimination de la menace existante unique";
      }
    }
  } else if (confirmedRisk) {
    const ranked = getSniperRankedAlternatives(initial.choice);
    replacement = tryChoices(initial, ranked, "lethal");
    const outcome = replacement ? null : runContinuation(initial);
    replacement ??= tryChoices(initial, outcome?.lethalCandidates.map(candidate => candidate.choice) ?? [], "lethal", true);
    if (replacement) {
      reason = "same-target-lethal-accepted";
      explanation = uniqueThreatId ? "élimination de la menace existante unique" : "élimination de la cible initiale";
    } else if (!uniqueThreatId) {
      replacement = tryChoices(initial, ranked, "non-lethal") ??
        tryChoices(initial, outcome?.usefulCandidates.map(candidate => candidate.choice) ?? [], "non-lethal");
      if (replacement) {
        reason = "alternative-accepted";
        explanation = "tir mesuré sur la cible sans nouvelle menace provoquée";
      }
    }
  }

  if (!replacement && !uniqueThreatId) {
    if (["missile-surviving", "missile-ordinary"].includes(initial.choice.reason)) {
      const fallback = searchSniperFallbacks(self, getOthers(), state, terrain, target => {
        const x = target.tank.position.x;
        const offsetDirection = x > terrain.width - x ? -1 : 1;
        return { offsetDirection, offset: offsetDirection * calculateImpactOffsetMagnitude(1, "v3-sniper", state.roundNumber, ensureAmplitude()) };
      }, observe);
      fallbackTargets = fallback.evaluations;
      for (const candidate of fallback.candidates) {
        const alternative: VirtualChoice = { target: candidate.target, attempts: 1, offset: candidate.offset,
          offsetDirection: candidate.offsetDirection, choice: fallback.withBullet(candidate) };
        if (!markCommand(alternative)) continue;
        const evaluated = analyze(alternative);
        const accepted = evaluated.status !== "risk";
        alternatives.push({ choice: summary(alternative), accepted, analysis: evaluated });
        if (accepted) { replacement = alternative; reason = "fallback-target-accepted"; break; }
      }
      addCounters(fallback.counters);
    } else if (confirmedRisk) {
      for (const target of getOthers()) {
        const base = evaluateOther(target);
        const principal = usefulPrincipal(base);
        if (!principal.length) alternatives.push({ choice: summary(base), accepted: false, analysis: null });
        replacement = tryChoices(base, principal, "useful") ??
          tryChoices(base, getSniperRankedAlternatives(base.choice), "useful");
        if (replacement) { reason = "alternative-accepted"; break; }
      }
    }
  }
  const selected = replacement ?? initial;
  // Preserve the French alias explication alongside explanation as required by #479 diagnostics.
  return { ...selected, trace: { reason, explanation, explication: explanation, continuation, initial: summary(initial), final: summary(selected), analysis, alternatives, fallbackTargets,
    shooterStock: { MISSILE: self.inventory.MISSILE ?? 0, BULLET: self.inventory.BULLET ?? 0, DRILLER: self.inventory.DRILLER ?? 0 },
    selectionCounters, detectionCounters: { ...detector.counters }, extraAmplitude, elapsedMs: performance.now() - started } };
}
