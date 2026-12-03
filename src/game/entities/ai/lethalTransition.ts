import type { GameState } from "../../../types/game";
import type { Player } from "../../../types/player";
import { BULLDOZER_PUSH_FACTOR, MAX_BULLDOZER_PUSH, WEAPON_REGISTRY, type WeaponId } from "../../../types/weapon";
import type { TerrainManager } from "../../engine/Terrain";
import { finalizeAdvancedAim } from "./aimCorruption";
import { searchDirectBulldozerSolutions } from "./BallisticsSimulator";
import { canThreatenWithBulldozer, isBulldozerCorridorSafe } from "./bulldozerThreat";
import { solveExpertAim } from "./expertAim";
import { expertTacticalPoints } from "./expertShotEvaluator";
import { possibleExpertThreatWeapons } from "./expertThreatWeapons";
import { FORECAST_SHOT_ID, getForecastAfterState, resolveBulldozerImpact, resolvePhysicalShot, type PhysicalResolution } from "./physicalShotForecast";

export const CRITICAL_SURVIVAL_EFFECTIVE_HEALTH = WEAPON_REGISTRY.MISSILE.damage;

function isProtectedPlayer(player: Player): boolean {
  return player.isHuman || player.aiProfile === "v4-smart";
}

function isLivingPlayer(player: Player): boolean {
  return !player.tank.isDead && player.tank.health > 0;
}

export function transitionCommandKey(
  weaponId: WeaponId,
  command: { readonly angle: number; readonly power: number },
): string {
  return `${weaponId}:${command.angle}:${command.power}`;
}

function isPhysicallyAffectedByForecast(
  forecast: PhysicalResolution,
  shooterId: string,
  victimId: string,
  beforeEffectiveHealth?: number,
  afterEffectiveHealth?: number,
): boolean {
  if (
    beforeEffectiveHealth !== undefined &&
    afterEffectiveHealth !== undefined &&
    afterEffectiveHealth < beforeEffectiveHealth
  ) {
    return true;
  }
  return (
    forecast.damage.some(
      (event) =>
        event.shotId === FORECAST_SHOT_ID &&
        event.shooterId === shooterId &&
        event.victimId === victimId &&
        event.healthDamageMilli + event.shieldLostMilli > 0,
    ) ||
    forecast.hits.some(
      (hit) => hit.shotId === FORECAST_SHOT_ID && hit.directTargetId === victimId,
    )
  );
}

export function hasCriticalProtectedSurvivor(
  forecast: PhysicalResolution,
  state: GameState,
  shooterId: string,
): boolean {
  if (!forecast.complete) return false;
  const stabilized = getForecastAfterState(forecast);
  if (!stabilized) return false;
  const survivorIds = new Set(forecast.survivors);
  const afterPlayersById = new Map(stabilized.state.players.map((candidate) => [candidate.id, candidate]));
  for (const player of state.players) {
    if (player.id === shooterId || !isLivingPlayer(player) || !isProtectedPlayer(player)) continue;
    if (!survivorIds.has(player.id)) continue;
    const victim = afterPlayersById.get(player.id);
    if (!victim) continue;
    const beforeEffectiveHealth = player.tank.health + player.tank.shield;
    const afterEffectiveHealth = victim.tank.health + victim.tank.shield;
    if (
      afterEffectiveHealth < CRITICAL_SURVIVAL_EFFECTIVE_HEALTH &&
      isPhysicallyAffectedByForecast(forecast, shooterId, player.id, beforeEffectiveHealth, afterEffectiveHealth)
    ) {
      return true;
    }
  }
  return false;
}

export interface ThreatSearchResult {
  readonly status: "found" | "absent" | "unknown";
  readonly cause?: string;
  readonly weaponId?: WeaponId;
  readonly weapons: readonly WeaponId[];
  readonly stock: Readonly<Partial<Record<WeaponId, number>>>;
  readonly searches: number;
  readonly forecasts: number;
  readonly elapsedMs: number;
  readonly bulldozer?: "not-run" | "not-eligible" | "safe-corridor" | "searched";
}

/** Physical possibility only: neither economics nor the actor's real strategy is consulted. */
export function searchLethalThreat(state: GameState, terrain: TerrainManager, actor: Player, target: Player): ThreatSearchResult {
  const started = performance.now();
  const weapons = possibleExpertThreatWeapons(actor);
  const stock = Object.fromEntries(weapons.map((id) => [id, actor.inventory[id] ?? 0]));
  let searches = 0, forecasts = 0;
  let bulldozer: ThreatSearchResult["bulldozer"] = "not-run";
  let cause: string | undefined;
  const result = (status: ThreatSearchResult["status"], weaponId?: WeaponId): ThreatSearchResult => ({
    status, cause: status === "unknown" ? cause : undefined, weaponId, weapons, stock,
    searches, forecasts, bulldozer, elapsedMs: performance.now() - started,
  });
  for (const weaponId of weapons) {
    const commands = new Map<string, ReturnType<typeof resolvePhysicalShot>>();
    for (const point of expertTacticalPoints(actor, [target], weaponId, terrain, state.players, "adverse")) {
      searches++;
      const solution = solveExpertAim(actor, point.x, point.y, state.weather ?? state.windForce, state.gravity, terrain, weaponId);
      if (!solution.complete) { cause = "search-incomplete"; continue; }
      const command = finalizeAdvancedAim(solution.command);
      const key = JSON.stringify(command);
      let forecast = commands.get(key);
      if (!forecast) {
        forecasts++;
        forecast = resolvePhysicalShot(state, terrain, actor, weaponId, command);
        commands.set(key, forecast);
      }
      if (!forecast.complete) { cause = "forecast-incomplete"; continue; }
      const destroyed = forecast.destruction.some((event) => event.shotId === FORECAST_SHOT_ID &&
        event.shooterId === actor.id && event.victimId === target.id);
      // Destruction attribution proves enemy effect and the tank-point match.
      const matches = point.kind === "tank" || forecast.hits.some((hit) =>
        Math.hypot(hit.x - point.x, hit.y - point.y) <= Math.max(24, WEAPON_REGISTRY[weaponId].blastRadius));
      if (destroyed && matches) return result("found", weaponId);
    }
  }
  bulldozer = "not-eligible";
  if (canThreatenWithBulldozer(actor)) {
    weapons.push("BULLDOZER");
    stock.BULLDOZER = actor.inventory.BULLDOZER ?? 0;
    if (isBulldozerCorridorSafe(target, state.players, terrain)) {
      bulldozer = "safe-corridor";
      return result(cause ? "unknown" : "absent");
    }
    bulldozer = "searched";
    for (const { trajectory } of searchDirectBulldozerSolutions({ shooter: actor, target,
      players: state.players, terrain, wind: state.weather ?? state.windForce, gravity: state.gravity })) {
      searches++;
      if (trajectory.terminal !== "tank" || trajectory.targetId !== target.id ||
        Math.min(Math.abs(trajectory.vx) * BULLDOZER_PUSH_FACTOR, MAX_BULLDOZER_PUSH) <= 0) continue;
      forecasts++;
      const forecast = resolveBulldozerImpact(state, terrain, actor, trajectory);
      if (!forecast.complete) { cause = "bulldozer-fall-incomplete"; continue; }
      if (!forecast.survivors.includes(target.id)) return result("found", "BULLDOZER");
    }
  }
  return result(cause ? "unknown" : "absent");
}

export type TransitionResolutionPass = "pass-1" | "pass-2a" | "pass-2b";

export interface LethalTransitionDetectorOptions {
  readonly enforceSingleExistingThreat?: boolean;
  readonly collectAllRiskyVictims?: boolean;
  readonly scopedEnemyIds?: ReadonlySet<string>;
}

export interface TransitionAnalyzeOptions {
  readonly collectAllRiskyVictims?: boolean;
}

export interface TransitionAnalysis {
  readonly status: "safe" | "risk" | "unknown";
  readonly reason: string;
  readonly initial: ThreatSearchResult | null;
  readonly after: ThreatSearchResult | null;
  readonly reply: ThreatSearchResult | null;
  readonly singleExistingThreatId?: string;
  readonly riskyVictimIds?: readonly string[];
}
export interface TransitionCandidate {
  readonly primaryTargetId: string;
  readonly weaponId: WeaponId;
  readonly command: { readonly angle: number; readonly power: number };
  readonly certified?: boolean;
  readonly result?: {
    readonly forecast?: PhysicalResolution;
    readonly rawCommand?: { readonly angle: number; readonly power: number };
    readonly profit?: number;
    readonly shooterDestroyed?: boolean;
  };
}
export interface TransitionAlternativeTrace {
  readonly targetId: string;
  readonly weaponId?: WeaponId;
  readonly pass?: TransitionResolutionPass;
  readonly accepted: boolean;
  readonly analysis: TransitionAnalysis;
}
export interface TransitionSelectionTrace {
  readonly reason: string;
  readonly winningPass?: TransitionResolutionPass;
  readonly initialTargetId?: string;
  readonly finalTargetId?: string;
  readonly round?: number;
  readonly turn: number;
  readonly initialWeaponId?: WeaponId;
  readonly finalWeaponId?: WeaponId;
  readonly initialCommand?: TransitionCandidate["command"];
  readonly finalCommand?: TransitionCandidate["command"];
  readonly initialRawCommand?: TransitionCandidate["command"];
  readonly finalRawCommand?: TransitionCandidate["command"];
  readonly analysis?: TransitionAnalysis;
  readonly alternatives: readonly TransitionAlternativeTrace[];
}
export interface TransitionSafePlanOptions<T extends TransitionCandidate = TransitionCandidate> {
  readonly extraPass1Candidates?: readonly T[];
  readonly deficitCandidates?: readonly T[];
  readonly comparePass1?: (a: T, b: T) => number;
  readonly comparePass2?: (a: T, b: T) => number;
}

/** State identity and oriented pair are both part of this decision-local cache. */
export class LethalTransitionDetector {
  private readonly cache = new WeakMap<GameState, WeakMap<TerrainManager, Map<string, ThreatSearchResult>>>();
  private readonly singleThreatCache = new WeakMap<
    GameState,
    WeakMap<TerrainManager, Map<string, { target: Player; result: ThreatSearchResult } | null>>
  >();
  readonly counters = { searches: 0, forecasts: 0, cacheHits: 0 };
  private readonly search: typeof searchLethalThreat;
  private readonly enforceSingleExistingThreat: boolean;
  private readonly collectAllRiskyVictims: boolean;
  private readonly scopedEnemyIds?: ReadonlySet<string>;
  constructor(search = searchLethalThreat, options: LethalTransitionDetectorOptions = {}) {
    this.search = search;
    this.enforceSingleExistingThreat = options.enforceSingleExistingThreat ?? false;
    this.collectAllRiskyVictims = options.collectAllRiskyVictims ?? this.enforceSingleExistingThreat;
    this.scopedEnemyIds = options.scopedEnemyIds;
  }
  private threat(state: GameState, terrain: TerrainManager, actor: Player, target: Player): ThreatSearchResult {
    let terrains = this.cache.get(state);
    if (!terrains) { terrains = new WeakMap(); this.cache.set(state, terrains); }
    let pairs = terrains.get(terrain);
    if (!pairs) { pairs = new Map(); terrains.set(terrain, pairs); }
    const key = JSON.stringify([actor.id, target.id]);
    let value = pairs.get(key);
    if (!value) {
      value = this.search(state, terrain, actor, target); pairs.set(key, value);
      this.counters.searches += value.searches;
      this.counters.forecasts += value.forecasts;
    } else this.counters.cacheHits++;
    return value;
  }
  private findSingleExistingThreat(
    state: GameState,
    terrain: TerrainManager,
    self: Player,
  ): { target: Player; result: ThreatSearchResult } | null {
    let terrains = this.singleThreatCache.get(state);
    if (!terrains) { terrains = new WeakMap(); this.singleThreatCache.set(state, terrains); }
    let byActor = terrains.get(terrain);
    if (!byActor) { byActor = new Map(); terrains.set(terrain, byActor); }
    if (byActor.has(self.id)) return byActor.get(self.id) ?? null;

    let found: { target: Player; result: ThreatSearchResult } | null = null;
    for (const player of state.players) {
      if (player.id === self.id || !isLivingPlayer(player) || !isProtectedPlayer(player)) continue;
      if (this.scopedEnemyIds && !this.scopedEnemyIds.has(player.id)) continue;
      const result = this.threat(state, terrain, self, player);
      if (result.status === "unknown") {
        byActor.set(self.id, null);
        return null;
      }
      if (result.status === "found") {
        if (found) {
          byActor.set(self.id, null);
          return null;
        }
        found = { target: player, result };
      }
    }
    byActor.set(self.id, found);
    return found;
  }
  analyze(
    candidate: TransitionCandidate,
    self: Player,
    state: GameState,
    terrain: TerrainManager,
    analyzeOptions?: TransitionAnalyzeOptions,
  ): TransitionAnalysis {
    let initial: ThreatSearchResult | null = null, after: ThreatSearchResult | null = null;
    const reply: ThreatSearchResult | null = null;
    const conclude = (
      status: TransitionAnalysis["status"],
      reason: string,
      extras?: { singleExistingThreatId?: string; riskyVictimIds?: readonly string[] },
    ): TransitionAnalysis => ({
      status,
      reason,
      initial,
      after,
      reply,
      ...(extras?.singleExistingThreatId ? { singleExistingThreatId: extras.singleExistingThreatId } : {}),
      ...(extras?.riskyVictimIds && extras.riskyVictimIds.length > 0 ? { riskyVictimIds: extras.riskyVictimIds } : {}),
    });
    const forecast = candidate.result?.forecast;
    if (candidate.certified === false || !forecast?.complete) return conclude("unknown", "uncertified");
    const survivorIds = new Set(forecast.survivors);
    if (!survivorIds.has(self.id)) return conclude("safe", "shooter-destroyed");
    if (this.enforceSingleExistingThreat) {
      const singleThreat = this.findSingleExistingThreat(state, terrain, self);
      if (singleThreat && survivorIds.has(singleThreat.target.id)) {
        initial = singleThreat.result;
        return conclude("risk", "single-existing-threat", {
          singleExistingThreatId: singleThreat.target.id,
          riskyVictimIds: [singleThreat.target.id],
        });
      }
    }
    const primary = state.players.find((player) => player.id === candidate.primaryTargetId);
    const stabilized = getForecastAfterState(forecast);
    const afterPlayersById = new Map(stabilized?.state.players.map((player) => [player.id, player]) ?? []);
    const protectedSurvivors: Player[] = [];
    if (primary && primary.id !== self.id && isLivingPlayer(primary) && isProtectedPlayer(primary) && survivorIds.has(primary.id)) {
      protectedSurvivors.push(primary);
    }
    for (const player of state.players) {
      if (player.id === self.id || player.id === primary?.id || !isLivingPlayer(player) || !isProtectedPlayer(player)) {
        continue;
      }
      if (!survivorIds.has(player.id)) continue;
      const afterVictim = afterPlayersById.get(player.id);
      const beforeEffectiveHealth = player.tank.health + player.tank.shield;
      const afterEffectiveHealth = afterVictim ? afterVictim.tank.health + afterVictim.tank.shield : undefined;
      if (isPhysicallyAffectedByForecast(forecast, self.id, player.id, beforeEffectiveHealth, afterEffectiveHealth)) {
        protectedSurvivors.push(player);
      }
    }
    if (protectedSurvivors.length === 0) {
      if (!primary || !isProtectedPlayer(primary)) return conclude("safe", "target-type");
      return conclude("safe", "target-destroyed");
    }

    const collectAll = analyzeOptions?.collectAllRiskyVictims ?? this.collectAllRiskyVictims;
    const actor = afterPlayersById.get(self.id);
    const firstRiskState: { value: TransitionAnalysis | null } = { value: null };
    const riskyVictimIds: string[] = [];
    let firstSafe: TransitionAnalysis | null = null;
    let firstUnknown: TransitionAnalysis | null = null;
    const recordRisk = (targetId: string): TransitionAnalysis | null => {
      if (!collectAll) {
        return conclude("risk", "provoked-survival", { riskyVictimIds: [targetId] });
      }
      firstRiskState.value ??= conclude("risk", "provoked-survival");
      riskyVictimIds.push(targetId);
      return null;
    };

    for (const target of protectedSurvivors) {
      initial = null;
      after = null;
      const victim = afterPlayersById.get(target.id);
      const beforeEffectiveHealth = target.tank.health + target.tank.shield;
      const afterEffectiveHealth = victim ? victim.tank.health + victim.tank.shield : undefined;
      const isCriticalSurvivor =
        stabilized !== undefined &&
        actor !== undefined &&
        victim !== undefined &&
        afterEffectiveHealth !== undefined &&
        afterEffectiveHealth < CRITICAL_SURVIVAL_EFFECTIVE_HEALTH &&
        isPhysicallyAffectedByForecast(forecast, self.id, target.id, beforeEffectiveHealth, afterEffectiveHealth);

      if (isCriticalSurvivor) {
        initial = this.threat(state, terrain, self, target);
        if (initial.status === "found") {
          const immediate = recordRisk(target.id);
          if (immediate) return immediate;
          continue;
        }
        if (initial.status === "absent") {
          after = this.threat(stabilized.state, stabilized.terrain, actor, victim);
          if (after.status === "found" || this.search === searchLethalThreat) {
            const immediate = recordRisk(target.id);
            if (immediate) return immediate;
            continue;
          }
          if (after.status === "unknown") {
            firstUnknown ??= conclude("unknown", after.cause ?? "after-unknown");
            continue;
          }
          firstSafe ??= conclude("safe", "no-new-threat");
          continue;
        }
        if (this.search === searchLethalThreat) {
          const immediate = recordRisk(target.id);
          if (immediate) return immediate;
          continue;
        }
        firstUnknown ??= conclude("unknown", initial.cause ?? "initial-unknown");
        continue;
      }

      initial = this.threat(state, terrain, self, target);
      if (initial.status === "found") {
        firstSafe ??= conclude("safe", "existing-threat");
        continue;
      }
      if (initial.status === "unknown") {
        firstUnknown ??= conclude("unknown", initial.cause ?? "initial-unknown");
        continue;
      }
      if (!stabilized || !actor || !victim) {
        firstUnknown ??= conclude("unknown", "after-state-missing");
        continue;
      }
      after = this.threat(stabilized.state, stabilized.terrain, actor, victim);
      if (after.status === "absent") {
        firstSafe ??= conclude("safe", "no-new-threat");
        continue;
      }
      if (after.status === "unknown") {
        firstUnknown ??= conclude("unknown", after.cause ?? "after-unknown");
        continue;
      }
      const immediate = recordRisk(target.id);
      if (immediate) return immediate;
    }

    if (firstRiskState.value) {
      return {
        ...firstRiskState.value,
        ...(riskyVictimIds.length > 0 ? { riskyVictimIds } : {}),
      };
    }
    return firstUnknown ?? firstSafe ?? conclude("safe", "no-new-threat");
  }
}

/** Candidates arrive in their existing ranking. Never search a fallback or a lesser variant. */
export function chooseTransitionSafePlan<T extends TransitionCandidate>(
  candidates: readonly T[],
  self: Player,
  state: GameState,
  terrain: TerrainManager,
  applicable: boolean,
  detector = new LethalTransitionDetector(),
  options: TransitionSafePlanOptions<T> = {},
): { choice: T | undefined; trace: TransitionSelectionTrace } {
  const initial = candidates[0];
  const alternatives: TransitionAlternativeTrace[] = [];
  const finish = (
    choice: T | undefined,
    reason: string,
    analysis?: TransitionAnalysis,
    winningPass?: TransitionResolutionPass,
  ) => ({
    choice,
    trace: {
      reason,
      ...(winningPass ? { winningPass } : {}),
      round: state.roundNumber,
      turn: state.turn,
      initialWeaponId: initial?.weaponId,
      finalWeaponId: choice?.weaponId,
      initialTargetId: initial?.primaryTargetId,
      finalTargetId: choice?.primaryTargetId,
      initialCommand: initial?.command,
      finalCommand: choice?.command,
      analysis,
      alternatives,
      initialRawCommand: initial?.result?.rawCommand,
      finalRawCommand: choice?.result?.rawCommand,
    },
  });
  if (!applicable || !initial) return finish(initial, "not-applicable");
  const analysis = detector.analyze(initial, self, state, terrain, {
    collectAllRiskyVictims: (options.deficitCandidates?.length ?? 0) > 0,
  });
  if (analysis.status !== "risk") return finish(initial, "initial-retained", analysis);

  const initialTargetId = initial.primaryTargetId;
  const isSingleExistingThreat = analysis.reason === "single-existing-threat";
  const requiredKillId = isSingleExistingThreat ? (analysis.singleExistingThreatId ?? initialTargetId) : undefined;
  const livingPlayerIds = new Set(
    state.players.filter(isLivingPlayer).map((player) => player.id),
  );
  const seenCommands = new Set<string>([transitionCommandKey(initial.weaponId, initial.command)]);

  // Passe 1 : commandes économiques rentables déjà simulées, non suicidaires, sans blocage par cible.
  const pass1Pool = [...candidates.slice(1), ...(options.extraPass1Candidates ?? [])];
  if (options.comparePass1) pass1Pool.sort(options.comparePass1);
  for (const candidate of pass1Pool) {
    const cmdKey = transitionCommandKey(candidate.weaponId, candidate.command);
    if (seenCommands.has(cmdKey)) continue;
    const forecast = candidate.result?.forecast;
    if (candidate.certified === false || !forecast?.complete) continue;
    const survivorIds = new Set(forecast.survivors);
    if (candidate.result?.shooterDestroyed === true || !survivorIds.has(self.id)) continue;
    if (candidate.primaryTargetId !== initialTargetId && !livingPlayerIds.has(candidate.primaryTargetId)) {
      continue;
    }
    if (requiredKillId && survivorIds.has(requiredKillId)) continue;
    if (
      !requiredKillId &&
      candidate.primaryTargetId === initialTargetId &&
      survivorIds.has(initialTargetId) &&
      hasCriticalProtectedSurvivor(forecast, state, self.id)
    ) {
      continue;
    }
    seenCommands.add(cmdKey);
    const evaluated = detector.analyze(candidate, self, state, terrain, { collectAllRiskyVictims: false });
    const accepted = evaluated.status === "safe" && (!requiredKillId || !survivorIds.has(requiredKillId));
    alternatives.push({
      targetId: candidate.primaryTargetId,
      weaponId: candidate.weaponId,
      pass: "pass-1",
      accepted,
      analysis: evaluated,
    });
    if (accepted) return finish(candidate, "alternative-accepted", analysis, "pass-1");
  }

  // Passe 2 : arsenal payant déficitaire déjà simulé (survie du tireur obligatoire).
  const rawDeficit = options.deficitCandidates ?? [];
  if (rawDeficit.length > 0) {
    const comparePass2 = options.comparePass2 ?? ((a: T, b: T) => (b.result?.profit ?? 0) - (a.result?.profit ?? 0));
    const sortedDeficit = [...rawDeficit].sort(comparePass2);
    const seenPass2 = new Set(seenCommands);
    const pass2a: { candidate: T; survivorIds: ReadonlySet<string> }[] = [];
    const pass2b: { candidate: T; survivorIds: ReadonlySet<string> }[] = [];
    const riskyIds = analysis.riskyVictimIds && analysis.riskyVictimIds.length > 0
      ? analysis.riskyVictimIds
      : [initialTargetId];

    for (const candidate of sortedDeficit) {
      if (candidate.weaponId === "MISSILE" || candidate.weaponId === "BULLDOZER") continue;
      const profit = candidate.result?.profit;
      if (profit === undefined || profit >= 0) continue;
      const forecast = candidate.result?.forecast;
      if (candidate.certified === false || !forecast?.complete) continue;
      const survivorIds = new Set(forecast.survivors);
      if (candidate.result?.shooterDestroyed === true || !survivorIds.has(self.id)) continue;
      if (candidate.primaryTargetId !== initialTargetId && !livingPlayerIds.has(candidate.primaryTargetId)) {
        continue;
      }
      const cmdKey = transitionCommandKey(candidate.weaponId, candidate.command);
      if (seenPass2.has(cmdKey)) continue;
      seenPass2.add(cmdKey);

      if (requiredKillId) {
        if (!survivorIds.has(requiredKillId)) pass2a.push({ candidate, survivorIds });
      } else if (riskyIds.some((id) => !survivorIds.has(id))) {
        pass2a.push({ candidate, survivorIds });
      } else {
        pass2b.push({ candidate, survivorIds });
      }
    }

    const evaluateDeficitPool = (
      pool: readonly { candidate: T; survivorIds: ReadonlySet<string> }[],
      pass: "pass-2a" | "pass-2b",
    ) => {
      for (const { candidate, survivorIds } of pool) {
        const evaluated = detector.analyze(candidate, self, state, terrain, { collectAllRiskyVictims: false });
        const accepted = evaluated.status === "safe" && (!requiredKillId || !survivorIds.has(requiredKillId));
        alternatives.push({
          targetId: candidate.primaryTargetId,
          weaponId: candidate.weaponId,
          pass,
          accepted,
          analysis: evaluated,
        });
        if (accepted) return finish(candidate, "deficit-rescue-accepted", analysis, pass);
      }
      return null;
    };

    const winner2a = evaluateDeficitPool(pass2a, "pass-2a");
    if (winner2a) return winner2a;
    if (!requiredKillId) {
      const winner2b = evaluateDeficitPool(pass2b, "pass-2b");
      if (winner2b) return winner2b;
    }
  }

  return finish(initial, "initial-retained-no-alternative", analysis);
}
