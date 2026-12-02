import { possibleExpertThreatWeapons } from "./expertThreatWeapons";
export { possibleExpertThreatWeapons } from "./expertThreatWeapons";
import { chooseTransitionSafePlan, LethalTransitionDetector, type TransitionSelectionTrace } from "./lethalTransition";
import { advisorAdmissible, advisorSelectionReason, compareAdvisorOutcomes, compareNeutralConsequences, type AdvisorObjective } from "./expertPolicy";
import { playerProfileScore } from "./profileScore";
import type { GameState } from "../../../types/game";
import type { Player } from "../../../types/player";
import { ALL_WEAPON_IDS, WEAPON_REGISTRY, type WeaponId } from "../../../types/weapon";
import { secureRandom } from "../../../utils/random";
import type { TerrainManager } from "../../engine/Terrain";
import { nextLivingPlayerIndex } from "../../online/turnOrder";
import type { AimMemory } from "./aimMemory";
import {
  createExpertForecastCache,
  evaluateExpertShot,
  isValidExpertShot,
  recordUnprofitableExpertShot,
  resolvePostSimulationPrimaryTarget,
  type ValidExpertShotResult,
  type ExpertForecastCache,
  type ExpertEvaluatedAim,
} from "./expertShotEvaluator";
import type { ExpertDecisionAim } from "./expertDecisionAim";
import type { AimSearchPolicy } from "./aimSearch";
import { compareExpertConsequences, type ExpertConsequences } from "./expertConsequences";
import { evaluateBulldozerThreat } from "./bulldozerThreat";

export interface ExpertPlan extends ExpertEvaluatedAim {
  readonly weaponId: WeaponId;
  readonly point: { readonly x: number; readonly y: number };
  readonly result?: ValidExpertShotResult;
  readonly targetIds?: readonly string[];
}

interface RankedPlan extends ExpertPlan {
  readonly targetIds: readonly string[];
  readonly result: ValidExpertShotResult;
  readonly profileScore: number;
  readonly nextTurnDelay: number;
  readonly nextTurnIndex: number;
  readonly weaponOrder: number;
  readonly order: number;
}

interface ExpertCandidateTrace extends ExpertConsequences {
  readonly weaponId: WeaponId;
  readonly targetIds: readonly string[];
  readonly primaryTargetId: string;
  readonly point: ExpertPlan["point"];
  readonly policy?: AimSearchPolicy;
  readonly pointOrder: number;
  readonly profit: number;
  readonly ammunitionCost: number;
  readonly predictedShooterReward: number;
  readonly shooterDestroyed: boolean;
  readonly destroyedIds: readonly string[];
  readonly profileScore: number;
  readonly nextTurnDelay: number;
  readonly requestedPoint: ExpertEvaluatedAim["requestedPoint"];
  readonly attempts: number;
  readonly offset: number;
  readonly predictedCommand: ExpertEvaluatedAim["command"];
  readonly rawCommand: ExpertEvaluatedAim["rawCommand"];
  readonly predictedImpacts?: readonly { x: number; y: number; directTargetId?: string }[];
  readonly predictedDamage?: readonly {
    victimId: string;
    source: string;
    classification: string;
    shield: number;
    shieldAbsorbed: number;
    shieldLost: number;
    health: number;
  }[];
  readonly predictedDestructions?: readonly { victimId: string; cause: string }[];
}

export interface ExpertDecisionTrace {
  readonly exploration?: ExpertForecastCache["diagnostics"];
  readonly advisorFallback?: {
    readonly targetId: string;
    readonly targetSelectionReason: string;
    readonly weaponId: WeaponId;
    readonly kind: "evaluated" | "ordinary";
    readonly selectionReason?: string;
    readonly profit: number | null;
    readonly refusal: "uncertified" | null;
  };
  readonly targets?: readonly {
    readonly playerId: string;
    readonly profile: string;
    readonly dead: boolean;
    readonly candidateCount: number;
    readonly reason: "admissible" | "no-admissible-candidate" | "dead" | "excluded-by-lock";
    readonly best?: {
      readonly weaponId: WeaponId;
      readonly targetIds: readonly string[];
      readonly profit: number;
      readonly shooterDestroyed: boolean;
    };
  }[];
  readonly lethalTransition?: TransitionSelectionTrace;
  readonly lockedTargetId?: string;
  readonly phase: "SURVIE" | "OPTIMISER_PROFIT" | "REPLI";
  readonly transitionReason: string;
  readonly threats: readonly {
    playerId: string;
    weaponId: WeaponId;
    profileScore: number;
    turnsUntilShot: number;
    lethalProfit: number;
  }[];
  readonly selectedThreatId?: string;
  readonly survivalRoll?: number;
  readonly survivalCandidateCount: number;
  readonly availableWeapons: readonly WeaponId[];
  readonly candidateCount: number;
  readonly selected?: ExpertCandidateTrace;
  readonly selectionReason?: string;
  readonly runnerUp?: ExpertCandidateTrace;
  readonly bestByWeapon: readonly ExpertCandidateTrace[];
}

function traceCandidate(candidate: RankedPlan): ExpertCandidateTrace {
  const { result, weaponId } = candidate;
  const ammunitionCost = weaponId === "MISSILE" ? 0 : WEAPON_REGISTRY[weaponId].price;
  const forecast = result.forecast;
  return {
    weaponId,
    targetIds: candidate.targetIds,
    primaryTargetId: candidate.primaryTargetId,
    point: candidate.point,
    pointOrder: result.pointOrder,
    policy: result.policy,
    profit: result.profit,
    humanDestroyedCount: result.humanDestroyedCount,
    humanDamageMilli: result.humanDamageMilli,
    aiDestroyedCount: result.aiDestroyedCount,
    aiDamageMilli: result.aiDamageMilli,
    ammunitionCost,
    predictedShooterReward: result.profit + ammunitionCost,
    shooterDestroyed: result.shooterDestroyed,
    destroyedIds: [...result.destroyedIds],
    profileScore: candidate.profileScore,
    nextTurnDelay: candidate.nextTurnDelay,
    requestedPoint: candidate.requestedPoint,
    attempts: candidate.attempts,
    offset: candidate.offset,
    predictedCommand: candidate.command,
    rawCommand: candidate.rawCommand,
    predictedImpacts: forecast?.hits.map((hit) => ({
      x: hit.x, y: hit.y, directTargetId: hit.directTargetId,
    })),
    predictedDamage: forecast?.damage.map((event) => ({
      victimId: event.victimId,
      source: event.source,
      classification: event.classification,
      shield: event.shieldAbsorbedMilli / 1_000,
      shieldAbsorbed: event.shieldAbsorbedMilli / 1_000,
      shieldLost: event.shieldLostMilli / 1_000,
      health: event.healthDamageMilli / 1_000,
    })),
    predictedDestructions: forecast?.destruction.map((event) => ({
      victimId: event.victimId, cause: event.cause,
    })),
  };
}

function compareSurvivalPlans(a: RankedPlan, b: RankedPlan): number {
  return b.result.profit - a.result.profit ||
    compareExpertConsequences(a.result, b.result) ||
    a.weaponOrder - b.weaponOrder || a.order - b.order ||
    a.result.pointOrder - b.result.pointOrder;
}

function selectionReason(
  phase: ExpertDecisionTrace["phase"], winner: RankedPlan, runnerUp: RankedPlan | undefined,
): string {
  if (!runnerUp) return "seul candidat admissible";
  if (winner.result.profit !== runnerUp.result.profit) return "profit net supérieur";
  if (winner.result.shooterDestroyed !== runnerUp.result.shooterDestroyed) {
    return "EXPERT survit, contrairement au suivant";
  }
  if (winner.result.humanDestroyedCount !== runnerUp.result.humanDestroyedCount) return "moins d'humains détruits";
  if (winner.result.humanDamageMilli !== runnerUp.result.humanDamageMilli) return "moins de dégâts aux humains";
  if (winner.result.aiDestroyedCount !== runnerUp.result.aiDestroyedCount) return "davantage d'IA détruites";
  if (winner.result.aiDamageMilli !== runnerUp.result.aiDamageMilli) return "davantage de dégâts aux IA";
  if (phase === "OPTIMISER_PROFIT") {
    if (winner.profileScore !== runnerUp.profileScore) return "score de profil supérieur";
    if (winner.nextTurnDelay !== runnerUp.nextTurnDelay) return "adversaire jouant plus tôt";
    if (winner.nextTurnIndex !== runnerUp.nextTurnIndex) return "ordre du roster";
  }
  if (winner.weaponOrder !== runnerUp.weaponOrder) return "ordre stable des armes";
  return "ordre stable des groupes ou des points";
}


function nextDelay(state: GameState, player: Player): number {
  const targetIndex = state.players.indexOf(player);
  let index = state.currentPlayerIndex;
  for (let delay = 1; delay <= state.players.length; delay++) {
    index = nextLivingPlayerIndex(index, state.players.length,
      (candidate) => state.players[candidate].tank.isDead);
    if (index === targetIndex) return delay;
  }
  return Number.POSITIVE_INFINITY;
}

export function primaryTarget(targets: readonly Player[], roster: readonly Player[]): Player {
  return targets.toSorted((a, b) =>
    a.tank.health + a.tank.shield - b.tank.health - b.tank.shield ||
    playerProfileScore(b) - playerProfileScore(a) ||
    roster.indexOf(a) - roster.indexOf(b))[0];
}

export function ordinaryExpertTarget(
  self: Player,
  players: readonly Player[],
  memory: Readonly<AimMemory>,
  neutral = false,
): Player | undefined {
  const enemies = players.filter((player) => player.id !== self.id && !player.tank.isDead);
  return (!neutral && enemies.find((player) => player.id === memory.currentTargetId)) ||
    enemies.toSorted((a, b) =>
      (neutral ? 0 : Number(a.isHuman) - Number(b.isHuman)) ||
      a.tank.health - b.tank.health ||
      players.indexOf(a) - players.indexOf(b))[0];
}

/** Returns null when context or all physically valid tactical shots are unavailable. */
export function chooseExpertPlan(
  self: Player,
  state: GameState,
  terrain: TerrainManager,
  aim: ExpertDecisionAim,
  evaluate: typeof evaluateExpertShot = evaluateExpertShot,
  onDecision?: (trace: ExpertDecisionTrace) => void,
  cache: ExpertForecastCache = createExpertForecastCache(),
  advisorObjective?: AdvisorObjective,
  lockedTargetId?: string,
): ExpertPlan | null {
  if (!state.localShotContext) {
    onDecision?.({
      lethalTransition: { reason: "not-applicable", turn: state.turn, round: state.roundNumber, alternatives: [] },
      phase: "REPLI",
      transitionReason: "contexte économique absent : plan principal indisponible",
      threats: [], survivalCandidateCount: 0, availableWeapons: [],
      candidateCount: 0, bestByWeapon: [],
    });
    return null;
  }
  const enemies = state.players.filter((player) => player.id !== self.id && !player.tank.isDead);
  const lockedEnemy = lockedTargetId
    ? enemies.find((player) => player.id === lockedTargetId && player.tank.health > 0)
    : undefined;
  const searchEnemies = lockedEnemy ? [lockedEnemy] : enemies;
  const shooterWeapons = ALL_WEAPON_IDS.filter((id) => id !== "BULLDOZER" &&
    (id === "MISSILE" || (self.inventory[id] ?? 0) > 0));

  const threats: { player: Player; weaponId: WeaponId; result: { readonly profit: number; readonly shooterDestroyed: boolean } }[] = [];
  for (const enemy of advisorObjective === "OPTIMISER_PROFIT" ? [] : searchEnemies) {
    let best: { readonly profit: number; readonly shooterDestroyed: boolean } | null = null;
    let bestWeapon: WeaponId | undefined;
    for (const weapon of possibleExpertThreatWeapons(enemy)) {
      const result = evaluate(state, terrain, enemy, weapon, [self], true, false, cache, { mode: "adverse" });
      if (!isValidExpertShot(result)) continue;
      if (!best ||
          Number(best.shooterDestroyed) > Number(result.shooterDestroyed) ||
          (best.shooterDestroyed === result.shooterDestroyed && result.profit > best.profit)) {
        best = result;
        bestWeapon = weapon;
      }
    }
    const bulldozer = evaluateBulldozerThreat(state, terrain, enemy, self, cache).best;
    if (bulldozer && (!best || Number(bulldozer.shooterDestroyed) < Number(best.shooterDestroyed) ||
      (bulldozer.shooterDestroyed === best.shooterDestroyed && bulldozer.profit > best.profit))) {
      best = bulldozer;
      bestWeapon = "BULLDOZER";
    }
    if (best && bestWeapon !== undefined) threats.push({ player: enemy, weaponId: bestWeapon, result: best });
  }
  threats.sort((a, b) =>
    (advisorObjective === "SURVIE" ? playerProfileScore(b.player) - playerProfileScore(a.player) : 0) ||
    nextDelay(state, a.player) - nextDelay(state, b.player) ||
    (advisorObjective ? 0 : playerProfileScore(b.player) - playerProfileScore(a.player)) ||
    b.result.profit - a.result.profit ||
    state.players.indexOf(a.player) - state.players.indexOf(b.player));

  const threat = threats[0]?.player;
  let selectedThreat = advisorObjective === "SURVIE" ? undefined : threat;
  let survivalRoll: number | undefined;
  let survivalCandidateCount = 0;
  let profitTransition = threat
    ? "jet de SURVIE refusé : optimisation sur tous les adversaires"
    : "aucune menace létale prévue : optimisation sur tous les adversaires";
  const report = (
    phase: ExpertDecisionTrace["phase"],
    transitionReason: string,
    ranked: readonly RankedPlan[],
    selected?: RankedPlan,
    lethalTransition: TransitionSelectionTrace = { reason: "not-applicable", turn: state.turn, round: state.roundNumber, alternatives: [] },
  ): void => {
    if (!onDecision) return;
    const bestByWeapon: ExpertCandidateTrace[] = [];
    const seenWeapons = new Set<WeaponId>();
    for (const candidate of ranked) {
      if (seenWeapons.has(candidate.weaponId)) continue;
      seenWeapons.add(candidate.weaponId);
      bestByWeapon.push(traceCandidate(candidate));
    }
    const runnerUp = ranked[0] === selected ? ranked[1] : ranked[0];
    onDecision({
      phase,
      ...(lockedEnemy ? { lockedTargetId: lockedEnemy.id } : {}),
      lethalTransition,
      targets: state.players.filter(player => player.id !== self.id).map(player => {
        const proposals = ranked.filter(candidate => candidate.primaryTargetId === player.id ||
          (lockedEnemy?.id === player.id && candidate.targetIds.includes(player.id)));
        const best = proposals[0];
        const excludedByLock = lockedEnemy !== undefined && !player.tank.isDead && player.id !== lockedEnemy.id && !best;
        return { playerId: player.id, profile: player.isHuman ? "human" : player.aiProfile ?? "unknown",
          dead: player.tank.isDead, candidateCount: proposals.length,
          reason: player.tank.isDead ? "dead" as const : best ? "admissible" as const :
            excludedByLock ? "excluded-by-lock" as const : "no-admissible-candidate" as const,
          best: best && { weaponId: best.weaponId, targetIds: best.targetIds,
            profit: best.result.profit, shooterDestroyed: best.result.shooterDestroyed } };
      }),
      transitionReason,
      threats: threats.map(({ player, weaponId, result }) => ({
        playerId: player.id,
        weaponId,
        profileScore: playerProfileScore(player),
        turnsUntilShot: nextDelay(state, player),
        lethalProfit: result.profit,
      })),
      selectedThreatId: selectedThreat?.id,
      survivalRoll,
      survivalCandidateCount,
      availableWeapons: shooterWeapons,
      candidateCount: ranked.length,
      selected: selected && traceCandidate(selected),
      selectionReason: selected && (lethalTransition.reason === "alternative-accepted"
        ? (lethalTransition.analysis?.reason === "single-existing-threat"
          ? "élimination économique de la menace unique existante"
          : selected.primaryTargetId === lethalTransition.initialTargetId
            ? (selected.result.destroyedIds.has(selected.primaryTargetId) ||
               (selected.result.forecast !== undefined && !selected.result.forecast.survivors.includes(selected.primaryTargetId))
              ? "élimination de la cible sans nouvelle menace provoquée"
              : "tir mesuré sur la cible sans nouvelle menace provoquée")
            : "autre cible sans nouvelle menace provoquée")
        : lethalTransition.reason === "deficit-rescue-accepted"
          ? (lethalTransition.analysis?.reason === "single-existing-threat"
            ? "secours déficitaire : élimination de la menace unique existante"
            : lethalTransition.winningPass === "pass-2a"
              ? "secours déficitaire létal pour éviter une SURVIE provoquée"
              : "secours déficitaire non létal pour éviter une SURVIE provoquée")
        : advisorObjective && runnerUp
          ? advisorSelectionReason(selected.result, runnerUp.result, {
            objective: advisorObjective, neutralize: phase === "SURVIE",
          }) ?? "ordre stable des cibles, des armes ou des points"
          : selectionReason(phase, selected, runnerUp)),
      runnerUp: runnerUp && traceCandidate(runnerUp),
      bestByWeapon,
    });
  };
  let enterSurvival = false;
  if (threat && advisorObjective === "SURVIE") {
    enterSurvival = true;
  } else if (threat && !advisorObjective) {
    const threatScore = playerProfileScore(threat);
    if (threatScore === 1) {
      enterSurvival = true;
    } else {
      survivalRoll = secureRandom();
      enterSurvival = survivalRoll < threatScore;
    }
  }
  if (enemies.length > 0) aim.reserve();
  const compareSurvival = (a: RankedPlan, b: RankedPlan) => advisorObjective
    ? compareAdvisorOutcomes(a.result, b.result, { objective: advisorObjective, neutralize: true }) ||
      a.nextTurnDelay - b.nextTurnDelay || a.nextTurnIndex - b.nextTurnIndex ||
      a.weaponOrder - b.weaponOrder || a.order - b.order || a.result.pointOrder - b.result.pointOrder
    : compareSurvivalPlans(a, b);
  const threatsToNeutralize = advisorObjective === "SURVIE" ? threats.map(({ player }) => player) :
    enterSurvival && threat ? [threat] : [];
  for (const threat of threatsToNeutralize) {
    let bestSurvival: RankedPlan | null = null;
    const survivalCandidates: RankedPlan[] | null = onDecision ? [] : null;
    let order = 0;
    for (const weapon of shooterWeapons) {
      const groups: Player[][] = lockedEnemy
        ? [[threat]]
        : [[threat], ...enemies
          .filter((enemy) => enemy.id !== threat.id)
          .map((enemy) => [threat, enemy])];
      for (const group of groups) {
        const targetAim = aim.forTarget(primaryTarget(group, state.players).id);
        const result = evaluate(state, terrain, self, weapon, group, true,
          state.localShotContext.isFirstShotOfRound, cache, { mode: "own", aim: targetAim, selectionPolicy: "SURVIE", ...(advisorObjective && { advisor: { objective: advisorObjective, neutralize: true } }) });
        if (!isValidExpertShot(result) || result.shooterDestroyed) {
          order++;
          continue;
        }
        const candidate: RankedPlan = {
          kind: "evaluated", ...targetAim,
          primaryTargetId: resolvePostSimulationPrimaryTarget(result, group, state.players, self).id,
          requestedPoint: result.requestedPoint,
          rawCommand: result.rawCommand,
          command: result.command,
          weaponId: weapon,
          point: result.destination,
          policy: result.policy,
          targetIds: group.map((player) => player.id),
          result,
          profileScore: playerProfileScore(threat),
          nextTurnDelay: nextDelay(state, threat),
          nextTurnIndex: state.players.indexOf(threat),
          weaponOrder: ALL_WEAPON_IDS.indexOf(weapon),
          order: order++,
        };
        survivalCandidateCount++;
        survivalCandidates?.push(candidate);
        if (!bestSurvival || compareSurvival(candidate, bestSurvival) < 0) {
          bestSurvival = candidate;
        }
      }
    }
    if (bestSurvival) {
      selectedThreat = threat;
      if (survivalCandidates) {
        survivalCandidates.sort(compareSurvival);
        report("SURVIE", `menace ${threat.id} à neutraliser par un tir non suicidaire`,
          survivalCandidates, bestSurvival);
      }
      return bestSurvival;
    }
    profitTransition = `aucun tir sûr ne détruit la menace ${threat.id} : optimisation sur tous les adversaires`;
  }
  if (advisorObjective === "SURVIE" && threatsToNeutralize.length > 1) {
    profitTransition = "aucune menace confirmée ne peut être neutralisée par un tir sûr : optimisation sur tous les adversaires";
  }

  const groups: Player[][] = lockedEnemy
    ? [[lockedEnemy]]
    : [...enemies.map((enemy) => [enemy])];
  if (!lockedEnemy) {
    for (let i = 0; i < enemies.length; i++) {
      for (let j = i + 1; j < enemies.length; j++) groups.push([enemies[i], enemies[j]]);
    }
  }
  const candidates: RankedPlan[] = [];
  const extraPass1Candidates: RankedPlan[] = [];
  const deficitCandidates: RankedPlan[] = [];
  let order = 0;
  for (const group of groups) {
    const targetAim = aim.forTarget(primaryTarget(group, state.players).id);
    const earliest = group.toSorted((a, b) =>
      nextDelay(state, a) - nextDelay(state, b) ||
      state.players.indexOf(a) - state.players.indexOf(b))[0];
    for (const weapon of shooterWeapons) {
      const result = evaluate(state, terrain, self, weapon, group, false,
        state.localShotContext.isFirstShotOfRound, cache, { mode: "own", aim: targetAim, selectionPolicy: "OPTIMISER_PROFIT", ...(advisorObjective && { advisor: { objective: advisorObjective } }) });
      const makeRanked = (entry: ValidExpertShotResult): RankedPlan => ({
        kind: "evaluated", ...targetAim,
        primaryTargetId: resolvePostSimulationPrimaryTarget(entry, group, state.players, self).id,
        requestedPoint: entry.requestedPoint,
        rawCommand: entry.rawCommand,
        command: entry.command,
        weaponId: weapon,
        point: entry.destination,
        policy: entry.policy,
        targetIds: group.map((player) => player.id),
        result: entry,
        profileScore: advisorObjective === "OPTIMISER_PROFIT" ? entry.affectedProfileScore ?? 0 :
          group.reduce((sum, player) => sum + playerProfileScore(player), 0),
        nextTurnDelay: nextDelay(state, earliest),
        nextTurnIndex: state.players.indexOf(earliest),
        weaponOrder: ALL_WEAPON_IDS.indexOf(weapon),
        order: order++,
      });
      const mainCommandKeys = new Set<string>();
      if (isValidExpertShot(result)) {
        const entries = [
          result,
          ...(result.nonCriticalAlternative ? [result.nonCriticalAlternative] : []),
        ];
        for (const entry of entries) {
          if (advisorObjective &&
              !advisorAdmissible({ objective: advisorObjective }, weapon, entry.profit, entry.shooterDestroyed)) continue;
          if (weapon !== "MISSILE" && entry.profit < 0) {
            if (entry === result && cache.diagnostics) recordUnprofitableExpertShot(cache, {
              weaponId: weapon, targetIds: group.map((player) => player.id),
              profit: entry.profit, shooterDestroyed: entry.shooterDestroyed,
            });
            continue;
          }
          mainCommandKeys.add(JSON.stringify([weapon, entry.command.angle, entry.command.power]));
          candidates.push(makeRanked(entry));
        }
      }
      const simulatedEntries: ValidExpertShotResult[] = [];
      const seenLocalCommands = new Set<string>();
      const pushSimulated = (entry: ValidExpertShotResult | undefined) => {
        if (!entry) return;
        const key = JSON.stringify([weapon, entry.command.angle, entry.command.power]);
        if (seenLocalCommands.has(key)) return;
        seenLocalCommands.add(key);
        simulatedEntries.push(entry);
      };
      if (isValidExpertShot(result)) {
        pushSimulated(result);
        pushSimulated(result.nonCriticalAlternative);
      }
      for (const simulated of result.simulatedCandidates ?? []) {
        pushSimulated(simulated);
      }
      for (const entry of simulatedEntries) {
        const key = JSON.stringify([weapon, entry.command.angle, entry.command.power]);
        if (mainCommandKeys.has(key)) continue;
        if (entry.shooterDestroyed) continue;
        if (weapon !== "MISSILE" && entry.profit < 0) {
          deficitCandidates.push(makeRanked(entry));
        } else if (!advisorObjective || advisorAdmissible({ objective: advisorObjective }, weapon, entry.profit, entry.shooterDestroyed)) {
          extraPass1Candidates.push(makeRanked(entry));
        }
      }
    }
  }
  const compareProfitPlan = (a: RankedPlan, b: RankedPlan): number => (advisorObjective ?
    compareAdvisorOutcomes(a.result, b.result, { objective: advisorObjective }) ||
    a.nextTurnDelay - b.nextTurnDelay || a.nextTurnIndex - b.nextTurnIndex ||
    a.weaponOrder - b.weaponOrder || a.order - b.order || a.result.pointOrder - b.result.pointOrder :
    b.result.profit - a.result.profit ||
    Number(a.result.shooterDestroyed) - Number(b.result.shooterDestroyed) ||
    compareExpertConsequences(a.result, b.result) ||
    b.profileScore - a.profileScore ||
    a.nextTurnDelay - b.nextTurnDelay ||
    a.nextTurnIndex - b.nextTurnIndex ||
    a.weaponOrder - b.weaponOrder ||
    a.order - b.order ||
    a.result.pointOrder - b.result.pointOrder);
  const compareDeficitPlan = (a: RankedPlan, b: RankedPlan): number =>
    b.result.profit - a.result.profit ||
    (advisorObjective
      ? compareNeutralConsequences(a.result, b.result)
      : compareExpertConsequences(a.result, b.result)) ||
    a.nextTurnDelay - b.nextTurnDelay ||
    a.nextTurnIndex - b.nextTurnIndex ||
    a.weaponOrder - b.weaponOrder ||
    a.order - b.order ||
    a.result.pointOrder - b.result.pointOrder;
  candidates.sort(compareProfitPlan);
  const transitionApplicable = Boolean(advisorObjective || self.aiProfile === "v4-smart");
  const detector = new LethalTransitionDetector(undefined, {
    enforceSingleExistingThreat: true,
    ...(lockedEnemy ? { scopedEnemyIds: new Set([lockedEnemy.id]) } : {}),
  });
  const selection = chooseTransitionSafePlan(candidates, self, state, terrain, transitionApplicable, detector, {
    extraPass1Candidates,
    deficitCandidates,
    comparePass1: compareProfitPlan,
    comparePass2: compareDeficitPlan,
  });
  report(candidates.length > 0 ? "OPTIMISER_PROFIT" : "REPLI",
    candidates.length > 0 ? profitTransition : `${profitTransition}; aucun tir prévu admissible`,
    candidates, selection.choice, selection.trace);
  return selection.choice ?? null;
}
