import type { BallisticWind } from "../../wind";
import type { Player } from "../../../types/player";
import { WEAPON_REGISTRY, type WeaponId } from "../../../types/weapon";
import { TANK_HITBOX_WIDTH } from "../../combatConstants";
import type { TerrainManager } from "../../engine/Terrain";
import type { AimCommand } from "./aimCorruption";
import { aimCone, ORDINARY_AIM_POLICY, type AimSearchPolicy } from "./aimSearch";
import {
  BALLISTICS_MAX_STEPS,
  EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS,
  searchBallisticSolution,
  type BallisticAngleResult,
} from "./BallisticsSimulator";

/**
 * Per-decision angle evaluation cache keyed by immutable TerrainManager snapshot.
 * Never reuse across in-place terrain mutations (e.g. loadHeights or crater carving).
 */
export type ExpertAngleSearchCache = WeakMap<
  TerrainManager,
  Map<string, Map<number, BallisticAngleResult>>
>;

function formatNumberKey(value: number): string {
  return Object.is(value, -0) ? "-0" : String(value);
}

function getExpertAngleCache(
  cache: ExpertAngleSearchCache,
  terrain: TerrainManager,
  sx: number,
  sy: number,
  targetX: number,
  targetY: number,
  wind: BallisticWind,
  gravity: number,
  isGrenade: boolean,
  proximityBlastRadius: number | null,
  maxSteps: number,
): Map<number, BallisticAngleResult> {
  let byConfig = cache.get(terrain);
  if (!byConfig) {
    byConfig = new Map();
    cache.set(terrain, byConfig);
  }
  const windKey = typeof wind === "number"
    ? `n:${formatNumberKey(wind)}`
    : `w:${wind.model}:${formatNumberKey(wind.baseSpeed)}:${formatNumberKey(wind.gustSpeed)}:${formatNumberKey(wind.referenceY)}`;
  const proximityKey = proximityBlastRadius === null ? "off" : formatNumberKey(proximityBlastRadius);
  const key = `${formatNumberKey(sx)}|${formatNumberKey(sy)}|${formatNumberKey(targetX)}|${formatNumberKey(targetY)}|${windKey}|${formatNumberKey(gravity)}|${isGrenade ? 1 : 0}|${proximityKey}|${maxSteps}`;
  let byAngle = byConfig.get(key);
  if (!byAngle) {
    byAngle = new Map();
    byConfig.set(key, byAngle);
  }
  return byAngle;
}

/** Bounded #212 search: ideal adverse shots, offset own proposals, ordinary last resort. */
export function solveExpertAim(
  self: Player,
  targetX: number,
  targetY: number,
  wind: BallisticWind,
  gravity: number,
  terrain: TerrainManager,
  weaponId: WeaponId,
  policy: AimSearchPolicy = ORDINARY_AIM_POLICY,
  angleCache?: ExpertAngleSearchCache,
): { command: AimCommand; complete: boolean } {
  const sx = self.tank.position.x;
  const sy = self.tank.position.y;
  const isRight = targetX - sx > 0;
  const blastRadius = WEAPON_REGISTRY[weaponId].blastRadius;
  const maxSteps = policy.extendOpenFlight === true ? EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS : BALLISTICS_MAX_STEPS;
  // Blast radius only affects the error function when proximity penalty is active; null disables it explicitly.
  const proximityBlastRadius = policy.penalizeProximity ? blastRadius : null;
  const angleCacheForSearch = angleCache
    ? getExpertAngleCache(
        angleCache,
        terrain,
        sx,
        sy,
        targetX,
        targetY,
        wind,
        gravity,
        weaponId === "GRENADE",
        proximityBlastRadius,
        maxSteps,
      )
    : undefined;
  const best = searchBallisticSolution({
    sx,
    sy,
    tx: targetX,
    ty: targetY,
    wind,
    gravity,
    terrain,
    isRight,
    ...aimCone(isRight, isRight ? 15 : 95, isRight ? 85 : 165, policy.variant),
    projectFallbackToCone: policy.variant !== "full",
    coarseStep: 5,
    fineStep: 1.5,
    fineWindow: 4,
    powerLo: 20,
    powerHi: 95,
    powerIterations: 10,
    obstaclePenaltyHigh: 10000,
    obstaclePenaltyLow: 20,
    weaponId,
    earlyExitError: 4,
    maxSteps,
    selfHarmPenalty: policy.penalizeProximity ? (landX, landY) =>
      Math.hypot(landX - sx, landY - sy) <= blastRadius + TANK_HITBOX_WIDTH ? 50000 : 0 : undefined,
    ...(angleCacheForSearch ? { angleCache: angleCacheForSearch } : {}),
  });
  return {
    command: {
      angle: Math.max(6, Math.min(174, best.angle)),
      power: Math.max(25, Math.min(95, best.power)),
    },
    complete: best.complete,
  };
}
