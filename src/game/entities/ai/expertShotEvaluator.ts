import { advisorAdmissible, advisorSelectionReason, compareAdvisorOutcomes, type AdvisorOutcome, type AdvisorPolicy } from "./expertPolicy";
import { playerProfileScore } from "./profileScore";
import type { GameState } from "../../../types/game";
import type { Player } from "../../../types/player";
import { WEAPON_REGISTRY, type WeaponId } from "../../../types/weapon";
import { TANK_HITBOX_HEIGHT, TANK_HITBOX_WIDTH } from "../../combatConstants";
import { calculateShotRewards } from "../../economy/shotRewards";
import { TerrainManager } from "../../engine/Terrain";
import { solveExpertAim, type ExpertAngleSearchCache } from "./expertAim";
import { finalizeAdvancedAim, type AimCommand } from "./aimCorruption";
import type { ExpertTargetAim } from "./expertDecisionAim";
import { compareExpertConsequences, type ExpertConsequences } from "./expertConsequences";
import type { BulldozerThreatSearch } from "./bulldozerThreat";

import { resolvePhysicalShot, retainForecastAfterState, FORECAST_SHOT_ID, type PhysicalResolution } from "./physicalShotForecast";
import { hasCriticalProtectedSurvivor, transitionCommandKey } from "./lethalTransition";
import { TERRAIN_MATERIAL } from "../../../types/terrain";
import { materialBoundaryPoints, bulldozerPoint } from "./materialCandidates";
import { hasAppliedPhysicalDamage, hasPhysicalEffect } from "./localMaterialPlanner";
import { aimSearchPolicyCacheToken, MATERIAL_AIM_VARIANTS, ORDINARY_AIM_POLICY, type AimSearchPolicy } from "./aimSearch";

export interface ExpertPoint {
  readonly x: number;
  readonly y: number;
  readonly origin?: "boundary";
  readonly kind: "tank" | "terrain" | "pair";
}

interface ExpertShotBase {
  readonly profit: number;
  readonly destroyedIds: ReadonlySet<string>;
  readonly shooterDestroyed: boolean;
  readonly pointOrder: number;
  /** Available for development diagnostics without repeating the physical forecast. */
  readonly forecast?: DecisionForecast;
  /** All distinct simulated proposals for this (group, weapon) before advisor/economic filtering. */
  readonly simulatedCandidates?: readonly ValidExpertShotResult[];
}

/** Retained in production too: corruption must use this proposal's raw command. */
export interface ExpertEvaluatedAim extends ExpertTargetAim {
  readonly kind: "evaluated";
  readonly requestedPoint: { readonly x: number; readonly y: number };
  readonly policy: AimSearchPolicy;
  readonly rawCommand: Readonly<AimCommand>;
  readonly command: Readonly<AimCommand>;
}

export interface ValidExpertShotResult extends ExpertShotBase, ExpertConsequences, ExpertEvaluatedAim {
  readonly destination: ExpertPoint;
  readonly affectedProfileScore?: number;
  readonly nonCriticalAlternative?: ValidExpertShotResult;
}

export type ExpertShotResult = ValidExpertShotResult | (ExpertShotBase & {
  readonly destination: -1;
});

export function isValidExpertShot(result: ExpertShotResult): result is ValidExpertShotResult {
  return result.destination !== -1;
}

export type PhysicalForecast = PhysicalResolution & { readonly profit: number };
type DecisionForecast = PhysicalResolution & { readonly profit: number | null };

function affectedProfileScore(forecast: PhysicalResolution, shooter: Player, players: readonly Player[]): number {
  let score = 0;
  for (const opponent of players) {
    if (opponent.id === shooter.id || opponent.tank.isDead || opponent.tank.health <= 0) continue;
    const profile = playerProfileScore(opponent);
    if (profile > score && hasPhysicalEffect(forecast, shooter, new Set([opponent.id]))) score = profile;
  }
  return score;
}

export interface ExpertUnprofitableShot {
  readonly weaponId: WeaponId;
  readonly targetIds: readonly string[];
  readonly profit: number;
  readonly shooterDestroyed: boolean;
}

/** Existing search results only; no hypothetical terrain or full simulated roster. */
export interface ExpertProposalObservation {
  mode: "own" | "adverse"; shooterId: string; weaponId: WeaponId; targetIds: string[];
  point: ExpertPoint | null; requestedPoint: { x: number; y: number } | null;
  policy: AimSearchPolicy | null; rawCommand: AimCommand | null; command: AimCommand | null;
  searchComplete: boolean | null; forecastComplete: boolean | null; profit: number | null; ammunitionCost: number | null;
  shooterSurvives: boolean | null; status: string;
}

/** One cache belongs to one immutable decision snapshot. No entries survive the decision. */
export interface ExpertForecastCache {
  readonly bulldozer: Map<string, BulldozerThreatSearch>;
  readonly search: Map<string, ReturnType<typeof solveExpertAim>>;
  readonly physics: Map<string, DecisionForecast>;
  readonly survivors: WeakMap<DecisionForecast, ReadonlySet<string>>;
  readonly angleEvaluations?: ExpertAngleSearchCache;
  readonly diagnostics?: { ownProposals: number; adverseProposals: number; drillerRockRejections: number;
    rejectedUnprofitableShots: ExpertUnprofitableShot[]; proposals: ExpertProposalObservation[] };
}

export function createExpertForecastCache(collectDiagnostics = import.meta.env?.DEV): ExpertForecastCache {
  return { bulldozer: new Map(), search: new Map(), physics: new Map(), survivors: new WeakMap(), angleEvaluations: new WeakMap(), diagnostics: collectDiagnostics
    ? { ownProposals: 0, adverseProposals: 0, drillerRockRejections: 0, rejectedUnprofitableShots: [], proposals: [] } : undefined };
}

/** Compact DEV summary: keep the best rejected profit per weapon, group and survival outcome. */
export function recordUnprofitableExpertShot(cache: ExpertForecastCache, shot: ExpertUnprofitableShot): void {
  const rejected = cache.diagnostics?.rejectedUnprofitableShots;
  if (!rejected) return;
  const index = rejected.findIndex((entry) => entry.weaponId === shot.weaponId &&
    entry.shooterDestroyed === shot.shooterDestroyed &&
    entry.targetIds.length === shot.targetIds.length &&
    entry.targetIds.every((id, i) => id === shot.targetIds[i]));
  if (index < 0) rejected.push(shot);
  else if (shot.profit > rejected[index].profit) rejected[index] = shot;
}

/** Reused proposals share the same immutable forecast and its survival membership. */
function forecastSurvives(forecast: DecisionForecast, playerId: string, cache: ExpertForecastCache): boolean {
  let survivors = cache.survivors.get(forecast);
  if (!survivors) {
    survivors = new Set(forecast.survivors);
    cache.survivors.set(forecast, survivors);
  }
  return survivors.has(playerId);
}

function tankCenter(player: Player): ExpertPoint {
  return {
    x: player.tank.position.x,
    y: player.tank.position.y - TANK_HITBOX_HEIGHT / 2,
    kind: "tank",
  };
}

function groundPoint(x: number, terrain: TerrainManager): ExpertPoint | null {
  return x >= 0 && x < terrain.width
    ? { x, y: terrain.getHeightAt(x), kind: "terrain" }
    : null;
}

/** Tactical points are generated in ticket order, with no edge clamping. */
export function expertTacticalPoints(
  shooter: Player,
  targets: readonly Player[],
  weaponId: WeaponId,
  terrain: TerrainManager,
  roster: readonly Player[],
  mode: ExpertEvaluationMode = "adverse",
): ExpertPoint[] {
  const radius = WEAPON_REGISTRY[weaponId].blastRadius;
  const points: ExpertPoint[] = [];
  if (targets.length === 1) {
    const target = targets[0];
    const center = tankCenter(target);
    if (center.x >= 0 && center.x < terrain.width) points.push(center);
    if (radius > 0) {
      for (const x of [center.x - radius / 2, center.x + radius / 2]) {
        const point = groundPoint(x, terrain);
        if (point) points.push(point);
      }
    }
  } else if (targets.length === 2) {
    const a = tankCenter(targets[0]);
    const b = tankCenter(targets[1]);
    const midpoint = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, kind: "pair" as const };
    if (midpoint.x >= 0 && midpoint.x < terrain.width) points.push(midpoint);
  }
  if (weaponId === "DRILLER" && targets.length > 0) {
    const nearest = targets.toSorted((a, b) =>
      Math.abs(a.tank.position.x - shooter.tank.position.x) -
        Math.abs(b.tank.position.x - shooter.tank.position.x) ||
      roster.indexOf(a) - roster.indexOf(b))[0];
    const side = shooter.tank.position.x <= nearest.tank.position.x ? -1 : 1;
    const offset = TANK_HITBOX_WIDTH / 2 + radius / 2;
    const point = groundPoint(nearest.tank.position.x + side * offset, terrain);
    if (point) points.push(point);
  }
  if (mode === "own") points.push(...materialBoundaryPoints(targets, weaponId, terrain, roster));
  const seen = new Set<string>();
  return points.filter((point) => {
    const key = JSON.stringify([point.x, point.y]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function forecastPhysicalShot(
  state: GameState, terrain: TerrainManager, shooter: Player, weaponId: WeaponId,
  command: { angle: number; power: number }, isFirstShotOfRound: boolean, captureAfterState = false,
): PhysicalForecast {
  const resolution = resolvePhysicalShot(state, terrain, shooter, weaponId, command, { captureAfterState });
  if (!resolution.complete) return { ...resolution, profit: 0 };
  if (!state.localShotContext) throw new Error("Economic forecast requires a round context");
  const reward = calculateShotRewards({
    shotId: FORECAST_SHOT_ID, shooterId: shooter.id, weaponId,
    playerCountAtMatchStart: state.localShotContext.playerCountAtMatchStart,
    isFirstShotOfRound,
    aliveBeforeShot: state.players.filter((player) => !player.tank.isDead).map((player) => player.id),
    survivorsAfterShot: [...resolution.survivors],
    damageEvents: [...resolution.damage], destructionEvents: [...resolution.destruction],
  });
  const award = reward.awards.find((entry) => entry.playerId === shooter.id)?.amount ?? 0;
  return retainForecastAfterState(resolution, { ...resolution, profit: award - (weaponId === "MISSILE" ? 0 : WEAPON_REGISTRY[weaponId].price) });
}

export interface PostSimulationImpactContext {
  readonly forecast?: {
    readonly destruction: readonly { readonly shotId: number; readonly shooterId: string; readonly victimId: string }[];
    readonly damage: readonly {
      readonly shotId: number;
      readonly shooterId: string;
      readonly victimId: string;
      readonly healthDamageMilli: number;
      readonly shieldLostMilli: number;
      readonly shieldAbsorbedMilli?: number;
    }[];
    readonly hits: readonly { readonly shotId: number; readonly directTargetId?: string }[];
  };
  readonly destroyedIds?: ReadonlySet<string>;
}

export function resolvePostSimulationPrimaryTarget(
  impact: PostSimulationImpactContext,
  targets: readonly Player[],
  roster: readonly Player[],
  shooter: Player,
): Player {
  const measure = (player: Player) => {
    const destroyed = impact.forecast
      ? impact.forecast.destruction.some((event) =>
          event.shotId === FORECAST_SHOT_ID && event.shooterId === shooter.id && event.victimId === player.id)
      : (impact.destroyedIds?.has(player.id) ?? false);

    let damageMilli = 0;
    if (impact.forecast) {
      for (const event of impact.forecast.damage) {
        if (event.shotId === FORECAST_SHOT_ID && event.shooterId === shooter.id && event.victimId === player.id) {
          damageMilli += event.healthDamageMilli + event.shieldLostMilli;
        }
      }
    }

    const directHit = impact.forecast
      ? impact.forecast.hits.some((hit) => hit.shotId === FORECAST_SHOT_ID && hit.directTargetId === player.id)
      : false;

    const affected = destroyed || damageMilli > 0 || directHit;
    return { player, destroyed, damageMilli, directHit, affected };
  };

  const targetsWithImpact = targets.map(measure);
  const anyTargetAffected = targetsWithImpact.some((entry) => entry.affected);

  let basin = targetsWithImpact;
  if (!anyTargetAffected) {
    const otherLivingEnemies = roster
      .filter((p) => p.id !== shooter.id && !p.tank.isDead && !targets.some((t) => t.id === p.id))
      .map(measure);
    const affectedOthers = otherLivingEnemies.filter((entry) => entry.affected);
    if (affectedOthers.length > 0) {
      basin = affectedOthers;
    }
  }

  const sorted = basin.toSorted((a, b) =>
    Number(b.destroyed) - Number(a.destroyed) ||
    b.damageMilli - a.damageMilli ||
    Number(b.directHit) - Number(a.directHit) ||
    (a.player.tank.health + a.player.tank.shield) - (b.player.tank.health + b.player.tank.shield) ||
    playerProfileScore(b.player) - playerProfileScore(a.player) ||
    roster.indexOf(a.player) - roster.indexOf(b.player)
  );

  return sorted[0]?.player ?? targets[0] ?? shooter;
}

const INVALID: ExpertShotResult = {
  destination: -1,
  profit: 0,
  destroyedIds: new Set<string>(),
  shooterDestroyed: false,
  pointOrder: -1,
};

export type ExpertEvaluationMode = "own" | "adverse";
export type ExpertEvaluationContext = { readonly mode: "adverse" } |
  { readonly mode: "own"; readonly aim: ExpertTargetAim;
    readonly selectionPolicy?: "SURVIE" | "OPTIMISER_PROFIT"; readonly advisor?: AdvisorPolicy };

/** Search and physical caches belong to one decision, including its ordinary fallback. */
function* expertProposals(
  state: GameState, terrain: TerrainManager, shooter: Player, weaponId: WeaponId,
  targets: readonly Player[], isFirstShotOfRound: boolean, cache: ExpertForecastCache,
  context: ExpertEvaluationContext,
): Generator<ExpertEvaluatedAim & { point: ExpertPoint; pointOrder: number; forecast: DecisionForecast; observation?: ExpertProposalObservation }> {
  const { mode } = context;
  const aim = mode === "own" ? context.aim : { primaryTargetId: targets[0].id, attempts: 0, offset: 0 };
  const points = weaponId === "BULLDOZER" ? [bulldozerPoint(targets[0])] :
    expertTacticalPoints(shooter, targets, weaponId, terrain, state.players, mode);
  const variants = mode === "own" ? MATERIAL_AIM_VARIANTS : ["full"] as const;
  for (const [pointOrder, point] of points.entries()) {
    for (const variant of variants) {
      if (cache.diagnostics) {
        if (mode === "own") cache.diagnostics.ownProposals++;
        else cache.diagnostics.adverseProposals++;
      }
      const policy: AimSearchPolicy = context.mode === "own"
        ? {
            variant,
            penalizeProximity: false,
            ...(context.advisor ? {} : { extendOpenFlight: true as const }),
          }
        : ORDINARY_AIM_POLICY;
      const requestedPoint = { x: point.x + aim.offset, y: point.y };
      const searchKey = JSON.stringify([shooter.id, weaponId, requestedPoint.x, requestedPoint.y,
        state.weather ?? state.windForce, state.gravity, aimSearchPolicyCacheToken(policy)]);
      let solution = cache.search.get(searchKey);
      if (!solution) {
        solution = solveExpertAim(shooter, requestedPoint.x, requestedPoint.y, state.weather ?? state.windForce, state.gravity, terrain, weaponId, policy, cache.angleEvaluations);
        cache.search.set(searchKey, solution);
      }
      const observation: ExpertProposalObservation | undefined = cache.diagnostics ? {
        mode, shooterId: shooter.id, weaponId, targetIds: targets.map(t => t.id), point, requestedPoint, policy,
        rawCommand: solution.command, command: null, searchComplete: solution.complete, forecastComplete: null,
        profit: null, ammunitionCost: state.localShotContext ? weaponId === "MISSILE" ? 0 : WEAPON_REGISTRY[weaponId].price : null,
        shooterSurvives: null, status: solution.complete ? "search-complete" : "search-incomplete",
      } : undefined;
      if (observation) cache.diagnostics!.proposals.push(observation);
      if (!solution.complete) continue;
      const command = finalizeAdvancedAim(solution.command);
      const physicsKey = JSON.stringify([shooter.id, weaponId, command.angle, command.power,
        state.weather ?? state.windForce, state.gravity, state.localShotContext?.playerCountAtMatchStart, isFirstShotOfRound]);
      let forecast = cache.physics.get(physicsKey);
      if (!forecast) {
        forecast = state.localShotContext
          // A failed EXPERT or advisor survival attempt can lend this exact forecast to the general plan.
          // Retain its physical state up front, including when another group shares the command.
          ? forecastPhysicalShot(state, terrain, shooter, weaponId, command, isFirstShotOfRound,
              mode === "own" && context.selectionPolicy !== undefined)
          : { ...resolvePhysicalShot(state, terrain, shooter, weaponId, command), profit: null };
        cache.physics.set(physicsKey, forecast);
      }
      if (observation) Object.assign(observation, { command, forecastComplete: forecast.complete,
        profit: forecast.complete ? forecast.profit : null,
        shooterSurvives: forecast.complete ? forecast.survivors.includes(shooter.id) : null,
        status: forecast.complete ? "evaluated" : "forecast-incomplete" });
      yield { ...aim, kind: "evaluated", point, requestedPoint, pointOrder, policy,
        rawCommand: solution.command, command, forecast, observation };
    }
  }
}

export function evaluateExpertShot(
  state: GameState,
  terrain: TerrainManager,
  shooter: Player,
  weaponId: WeaponId,
  targets: readonly Player[],
  requireTargetDestruction: boolean,
  isFirstShotOfRound: boolean,
  cache: ExpertForecastCache,
  context: ExpertEvaluationContext = { mode: "adverse" },
): ExpertShotResult {
  const { mode } = context;
  if (weaponId === "BULLDOZER" ||
      (weaponId !== "MISSILE" && (shooter.inventory[weaponId] ?? 0) <= 0) ||
      !state.localShotContext || targets.length < 1 || targets.length > 2) return INVALID;
  if (mode === "own" && weaponId === "DRILLER" && targets.some((target) =>
    terrain.getMaterialAt(Math.floor(target.tank.position.x)) === TERRAIN_MATERIAL.ROCK)) {
    if (cache.diagnostics) {
      cache.diagnostics.drillerRockRejections++;
      cache.diagnostics.proposals.push({ mode, shooterId: shooter.id, weaponId, targetIds: targets.map(t => t.id),
        point: null, requestedPoint: null, policy: null, rawCommand: null, command: null,
        searchComplete: null, forecastComplete: null, profit: null, ammunitionCost: WEAPON_REGISTRY[weaponId].price,
        shooterSurvives: null, status: "rock-veto" });
    }
    return INVALID;
  }
  let best = INVALID;
  let bestIsCritical = false;
  let bestNonCritical = INVALID;
  const optimizeProfit = context.mode === "own" && context.selectionPolicy === "OPTIMISER_PROFIT";
  const simulatedByCommand = optimizeProfit ? new Map<string, ValidExpertShotResult>() : null;
  const advisor = context.mode === "own" ? context.advisor : undefined;
  const isBetterCandidate = (candidate: ValidExpertShotResult, current: ExpertShotResult): boolean => {
    if (!isValidExpertShot(current)) return true;
    const survivalComparison = Number(candidate.shooterDestroyed) - Number(current.shooterDestroyed);
    const profitComparison = current.profit - candidate.profit;
    return (
      ((advisor
        ? compareAdvisorOutcomes(candidate, current, advisor)
        : (optimizeProfit ? profitComparison || survivalComparison : survivalComparison || profitComparison) ||
          compareExpertConsequences(candidate, current)) ||
        candidate.pointOrder - current.pointOrder) < 0
    );
  };
  const enemyIds = new Set(state.players.filter((player) => player.id !== shooter.id).map((player) => player.id));
  const targetIds = new Set([targets[0].id]);
  for (const { point, pointOrder, forecast, observation, ...evaluatedAim } of expertProposals(
    state, terrain, shooter, weaponId, targets, isFirstShotOfRound, cache, context,
  )) {
    if (!forecast.complete || forecast.profit === null) continue;
    const destroyedIds = new Set(forecast.destruction
      .filter((event) => event.shotId === FORECAST_SHOT_ID && event.shooterId === shooter.id)
      .map((event) => event.victimId));
    const hasEnemyEffect = mode === "own" ? hasPhysicalEffect(forecast, shooter, enemyIds) : forecast.damage.some((event) =>
      event.victimId !== shooter.id && event.shooterId === shooter.id &&
      event.shieldAbsorbedMilli + event.healthDamageMilli > 0) ||
      [...destroyedIds].some((id) => id !== shooter.id);
    if (!hasEnemyEffect || (requireTargetDestruction && !destroyedIds.has(targets[0].id))) {
      if (observation) observation.status = !hasEnemyEffect ? "no-enemy-effect" : "target-not-destroyed";
      continue;
    }
    const pointMatches = point.kind === "tank"
      ? forecast.hits.some((hit) => hit.directTargetId === targets[0].id) ||
        forecast.damage.some((event) => mode === "own"
          ? hasAppliedPhysicalDamage(event, shooter.id, targetIds)
          : event.victimId === targets[0].id && event.shieldAbsorbedMilli + event.healthDamageMilli > 0) ||
        destroyedIds.has(targets[0].id)
      : forecast.hits.some((hit) => Math.hypot(hit.x - point.x, hit.y - point.y) <=
          Math.max(24, WEAPON_REGISTRY[weaponId].blastRadius));
    if (!pointMatches) { if (observation) observation.status = "point-not-reached"; continue; }
    const resolvedTarget = mode === "own"
      ? resolvePostSimulationPrimaryTarget({ forecast, destroyedIds }, targets, state.players, shooter)
      : targets[0];
    const candidate: ValidExpertShotResult = {
      ...evaluatedAim,
      primaryTargetId: resolvedTarget.id,
      humanDestroyedCount: forecast.humanDestroyedCount,
      humanDamageMilli: forecast.humanDamageMilli,
      aiDestroyedCount: forecast.aiDestroyedCount,
      aiDamageMilli: forecast.aiDamageMilli,
      destination: point,
      profit: forecast.profit,
      destroyedIds,
      shooterDestroyed: mode === "own" ? !forecastSurvives(forecast, shooter.id, cache) : destroyedIds.has(shooter.id),
      pointOrder,
      forecast,
      ...(advisor?.objective === "OPTIMISER_PROFIT" && {
        affectedProfileScore: affectedProfileScore(forecast, shooter, state.players),
      }),
    };
    if (simulatedByCommand) {
      const commandKey = transitionCommandKey(weaponId, candidate.command);
      if (!simulatedByCommand.has(commandKey)) {
        simulatedByCommand.set(commandKey, candidate);
      }
    }
    if (advisor && !advisorAdmissible(advisor, weaponId, candidate.profit, candidate.shooterDestroyed)) {
      if (observation) observation.status = "advisor-policy"; continue;
    }
    if (observation) observation.status = "ranked-candidate";
    const improvesBest = isBetterCandidate(candidate, best);
    const improvesNonCritical = optimizeProfit && isBetterCandidate(candidate, bestNonCritical);
    const isCritical =
      optimizeProfit && (improvesBest || improvesNonCritical)
        ? hasCriticalProtectedSurvivor(forecast, state, shooter.id)
        : false;
    if (improvesBest) {
      best = candidate;
      bestIsCritical = isCritical;
    }
    if (improvesNonCritical && !isCritical) {
      bestNonCritical = candidate;
    }
  }
  const simulatedCandidates = simulatedByCommand && simulatedByCommand.size > 0
    ? [...simulatedByCommand.values()]
    : undefined;
  if (isValidExpertShot(best)) {
    if (
      optimizeProfit &&
      bestIsCritical &&
      isValidExpertShot(bestNonCritical) &&
      (bestNonCritical.command.angle !== best.command.angle || bestNonCritical.command.power !== best.command.power)
    ) {
      return {
        ...best,
        nonCriticalAlternative: bestNonCritical,
        ...(simulatedCandidates ? { simulatedCandidates } : {}),
      };
    }
    return simulatedCandidates ? { ...best, simulatedCandidates } : best;
  }
  return simulatedCandidates ? { ...INVALID, simulatedCandidates } : best;
}

interface ExpertFallbackBase {
  readonly weaponId: WeaponId;
  readonly point: ExpertPoint;
  readonly useful: boolean;
  readonly selectionReason?: string;
  readonly conservationReason?: string;
}
export type ExpertFallbackChoice = (ExpertFallbackBase & ExpertEvaluatedAim & {
  readonly forecast: Extract<DecisionForecast, { complete: true }>;
}) | (ExpertFallbackBase & ExpertTargetAim & {
  readonly kind: "ordinary";
  readonly policy: AimSearchPolicy;
  readonly requestedPoint: { readonly x: number; readonly y: number };
  readonly rawCommand: Readonly<AimCommand>;
  readonly command: Readonly<AimCommand>;
  readonly searchComplete: boolean;
  readonly forecast?: never;
});

export function chooseExpertFallback(
  state: GameState, terrain: TerrainManager, self: Player, target: Player,
  ordinary: WeaponId, cache: ExpertForecastCache,
  aim: ExpertTargetAim,
  advisor?: AdvisorPolicy,
): ExpertFallbackChoice {
  const economic = state.localShotContext !== undefined;
  const choices: (Extract<ExpertFallbackChoice, { kind: "evaluated" }> & {
    insertionIndex: number;
    advisorOutcome?: AdvisorOutcome;
  })[] = [];
  const seenCommands = new Set<string>();
  const victims = new Set(state.players.filter((player) => player.id !== self.id).map((player) => player.id));
  for (const weaponId of [...new Set([ordinary, "MISSILE" as const])]) {
    if ((weaponId !== "MISSILE" && (self.inventory[weaponId] ?? 0) <= 0) ||
      (weaponId === "DRILLER" && terrain.getMaterialAt(target.tank.position.x) === TERRAIN_MATERIAL.ROCK)) continue;
    for (const proposal of expertProposals(
      state, terrain, self, weaponId, [target], state.localShotContext?.isFirstShotOfRound ?? false, cache, { mode: "own", aim, advisor },
    )) {
      const { point, forecast, observation, ...evaluatedProposal } = proposal;
      if (!forecast.complete) continue;
      const shooterDestroyed = !forecastSurvives(forecast, self.id, cache);
      const useful = hasPhysicalEffect(forecast, self, victims);
      if (advisor && (forecast.profit === null || !advisorAdmissible(advisor, weaponId, forecast.profit, shooterDestroyed))) {
        if (observation) observation.status = "advisor-policy"; continue;
      }
      if (economic) {
        if (forecast.profit === null) continue;
        if (weaponId !== "MISSILE" && forecast.profit < 0) {
          if (observation) observation.status = "negative-profit";
          if (useful && cache.diagnostics) recordUnprofitableExpertShot(cache, {
            weaponId, targetIds: [target.id], profit: forecast.profit, shooterDestroyed,
          });
          continue;
        }
      } else if (shooterDestroyed) { if (observation) observation.status = "shooter-destroyed"; continue; }
      const commandKey = JSON.stringify([weaponId, proposal.command.angle, proposal.command.power]);
      if (seenCommands.has(commandKey)) { if (observation) observation.status = "duplicate-command"; continue; }
      seenCommands.add(commandKey);
      if (observation) observation.status = "admissible-fallback";
      const advisorOutcome = advisor && forecast.profit !== null ? {
        ...forecast, profit: forecast.profit, shooterDestroyed,
        ...(advisor.objective === "OPTIMISER_PROFIT" && {
          affectedProfileScore: affectedProfileScore(forecast, self, state.players),
        }),
      } : undefined;
      choices.push({ ...evaluatedProposal, weaponId, point, useful, forecast, advisorOutcome, insertionIndex: choices.length });
    }
  }
  choices.sort((a, b) => {
    const left = a.forecast;
    const right = b.forecast;
    if (advisor && a.advisorOutcome && b.advisorOutcome) return compareAdvisorOutcomes(
      a.advisorOutcome, b.advisorOutcome, advisor,
    ) || a.insertionIndex - b.insertionIndex;
    return (economic && left.profit !== null && right.profit !== null
      ? right.profit - left.profit ||
        Number(!forecastSurvives(left, self.id, cache)) - Number(!forecastSurvives(right, self.id, cache))
      : Number(b.useful) - Number(a.useful)) || compareExpertConsequences(left, right) || a.insertionIndex - b.insertionIndex;
  });
  const best = choices[0];
  const conservationReason = cache.diagnostics && economic &&
    cache.diagnostics?.rejectedUnprofitableShots.length &&
    !choices.some((choice) => choice.weaponId !== "MISSILE") &&
    (!best || best.forecast.profit === 0 && !best.useful)
    ? "MISSILE gratuit : conservation des munitions payantes déficitaires" : undefined;
  if (best) {
    const next = choices[1];
    const selectionReason = !cache.diagnostics ? undefined : !next ? "seul candidat admissible" :
      advisor && best.advisorOutcome && next.advisorOutcome
        ? advisorSelectionReason(best.advisorOutcome, next.advisorOutcome, advisor) ?? "ordre stable des armes, des points ou des arcs" :
      economic && best.forecast.profit !== next.forecast.profit ? "profit net supérieur" :
      economic && forecastSurvives(best.forecast, self.id, cache) !== forecastSurvives(next.forecast, self.id, cache)
        ? "EXPERT survit, contrairement au suivant" :
      !economic && best.useful !== next.useful ? "effet adverse utile" :
      compareExpertConsequences(best.forecast, next.forecast) !== 0
        ? "conséquences physiques préférées" : "ordre stable des armes, des points ou des arcs";
    return { ...best, selectionReason, conservationReason };
  }
  const point: ExpertPoint = {
    x: target.tank.position.x, y: target.tank.position.y - 6, kind: "tank",
  };
  const requestedPoint = { x: point.x + aim.offset, y: point.y };
  // No evaluated choice exists. This single ordinary search certifies no outcome.
  const solution = solveExpertAim(self, requestedPoint.x, requestedPoint.y,
    state.weather ?? state.windForce, state.gravity, terrain, "MISSILE", ORDINARY_AIM_POLICY, cache.angleEvaluations);
  const command = finalizeAdvancedAim(solution.command);
  cache.diagnostics?.proposals.push({ mode: "own", shooterId: self.id, weaponId: "MISSILE", targetIds: [target.id],
    point, requestedPoint, policy: ORDINARY_AIM_POLICY, rawCommand: solution.command, command, searchComplete: solution.complete,
    forecastComplete: null, profit: null, ammunitionCost: economic ? 0 : null, shooterSurvives: null, status: "uncertified-ordinary-fallback" });
  return { ...aim, kind: "ordinary", weaponId: "MISSILE", point, requestedPoint,
    policy: ORDINARY_AIM_POLICY, useful: false, rawCommand: solution.command,
    command, searchComplete: solution.complete,
    conservationReason,
    selectionReason: cache.diagnostics ? "dernier MISSILE ordinaire non certifié" : undefined };
}
