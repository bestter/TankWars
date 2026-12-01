/**
 * Shared ballistic trajectory simulation for AI aiming strategies.
 * Single source of truth aligned with PhysicsEngine launch coordinates and drag.
 */

import type { TerrainManager } from "../../engine/Terrain";
import type { WeaponId } from "../../../types/weapon";
import { GRENADE_MAX_BOUNCES, grenadeBounceParams } from "../../../types/terrain";

import type { BallisticWind } from "../../wind";
import { BALLISTICS_DT, BALLISTICS_DRAG, launchFromBarrel, advanceProjectile, projectileOutOfBounds, type BallisticMotion } from "../../engine/projectileMotion";
import { insideTankHitbox, TANK_HITBOX_WIDTH, TANK_HITBOX_HEIGHT } from "../../combatConstants";
import type { Player } from "../../../types/player";
import { finalizeAdvancedAim, type AimCommand } from "./aimCorruption";

export const BALLISTICS_MAX_STEPS = 420;
/** Local EXPERT own shots only. Continues a trajectory still flying at 420. */
export const EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS = 600;

export const BULLDOZER_DIRECT_SEARCH_MAX_SIMULATIONS = 512;
export const BULLDOZER_DIRECT_COARSE_ANGLE_STEP = 5;
export const BULLDOZER_DIRECT_COARSE_POWER_STEP = 15;
export const BULLDOZER_DIRECT_FINE_ANGLE_STEP = 1.5;
export const BULLDOZER_DIRECT_FINE_POWER_STEP = 5;
export const BULLDOZER_DIRECT_FINE_WINDOW = 4.5;
export const BULLDOZER_DIRECT_NEAR_DISTANCE = 8;

export interface DirectBulldozerConfig {
  readonly shooter: Player;
  readonly target: Player;
  readonly players: readonly Player[];
  readonly terrain: TerrainManager;
  readonly wind: BallisticWind;
  readonly gravity: number;
}

export interface DirectBulldozerTrajectory {
  readonly terminal: "tank" | "terrain" | "out-of-bounds" | "incomplete";
  readonly targetId?: string;
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly steps: number;
  readonly nearDistance: number;
}

/** Pure first-event trace, with the same owner guard and roster order as combat. */
export function simulateDirectBulldozerTrajectory(
  config: DirectBulldozerConfig, command: Readonly<AimCommand>,
): DirectBulldozerTrajectory {
  const { shooter, target, players, terrain, wind, gravity } = config;
  const motion = launchFromBarrel(shooter.tank.position.x, shooter.tank.position.y, command.angle, command.power);
  let hasLeftOwnerHitbox = false;
  let nearDistance = Number.POSITIVE_INFINITY;
  for (let step = 1; step <= BALLISTICS_MAX_STEPS; step++) {
    advanceProjectile(motion, BALLISTICS_DT, gravity, wind);
    if (projectileOutOfBounds(motion, terrain.width, terrain.height)) {
      return { ...motion, terminal: "out-of-bounds", steps: step, nearDistance };
    }
    const position = target.tank.position;
    nearDistance = Math.min(nearDistance, Math.hypot(
      Math.max(0, Math.abs(motion.x - position.x) - TANK_HITBOX_WIDTH / 2),
      Math.max(0, position.y - TANK_HITBOX_HEIGHT - motion.y, motion.y - position.y),
    ));
    if (!insideTankHitbox(motion.x, motion.y, shooter.tank.position)) hasLeftOwnerHitbox = true;
    const hit = players.find((player) => !player.tank.isDead &&
      (player.id !== shooter.id || hasLeftOwnerHitbox) &&
      insideTankHitbox(motion.x, motion.y, player.tank.position));
    if (hit) return { ...motion, terminal: "tank", targetId: hit.id, steps: step, nearDistance };
    if (terrain.checkCollision(motion.x, motion.y)) {
      return { ...motion, terminal: "terrain", steps: step, nearDistance };
    }
  }
  return { ...motion, terminal: "incomplete", steps: BALLISTICS_MAX_STEPS, nearDistance };
}

/** Coarse candidates first, then near-AABB seeds in their original traversal order. */
export function* searchDirectBulldozerSolutions(config: DirectBulldozerConfig): Generator<{
  command: Readonly<AimCommand>; trajectory: DirectBulldozerTrajectory;
}> {
  const right = config.target.tank.position.x > config.shooter.tank.position.x;
  const minimum = right ? 15 : 95;
  const maximum = right ? 85 : 165;
  const seen = new Set<string>();
  const seeds: AimCommand[] = [];
  function trial(angle: number, power: number) {
    const command = finalizeAdvancedAim({
      angle: Math.max(6, Math.min(174, angle)), power: Math.max(25, Math.min(95, power)),
    });
    const key = `${command.angle}:${command.power}`;
    if (seen.has(key)) return null;
    seen.add(key);
    return { command, trajectory: simulateDirectBulldozerTrajectory(config, command) };
  }
  for (let angle = minimum; angle <= maximum; angle += BULLDOZER_DIRECT_COARSE_ANGLE_STEP) {
    for (let power = 20; power <= 95; power += BULLDOZER_DIRECT_COARSE_POWER_STEP) {
      if (seen.size >= BULLDOZER_DIRECT_SEARCH_MAX_SIMULATIONS) return;
      const candidate = trial(angle, power);
      if (!candidate) continue;
      if (candidate.trajectory.nearDistance <= BULLDOZER_DIRECT_NEAR_DISTANCE) seeds.push({ angle, power });
      yield candidate;
    }
  }
  for (const seed of seeds) {
    const from = Math.max(minimum, seed.angle - BULLDOZER_DIRECT_FINE_WINDOW);
    const to = Math.min(maximum, seed.angle + BULLDOZER_DIRECT_FINE_WINDOW);
    for (let angle = from; angle <= to; angle += BULLDOZER_DIRECT_FINE_ANGLE_STEP) {
      for (let power = Math.max(20, seed.power - 15); power <= Math.min(95, seed.power + 15);
        power += BULLDOZER_DIRECT_FINE_POWER_STEP) {
        if (seen.size >= BULLDOZER_DIRECT_SEARCH_MAX_SIMULATIONS) return;
        const candidate = trial(angle, power);
        if (candidate) yield candidate;
      }
    }
  }
}

export interface ShotResult {
  landX: number;
  landY: number;
  hitTerrainEarly: boolean;
  /** False when the trajectory is still in flight at the step budget. */
  complete: boolean;
  /** Integration steps until collision, map exit, or the step budget. Tank stabilization is excluded. */
  steps: number;
}

export interface BallisticSearchConfig {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  wind: BallisticWind;
  gravity: number;
  terrain: TerrainManager;
  isRight: boolean;
  aMin: number;
  aMax: number;
  /** Coarse angle sweep step (degrees). */
  coarseStep: number;
  /** Fine refinement step around the coarse winner (degrees). */
  fineStep: number;
  /** Half-window (degrees) for fine refinement. */
  fineWindow: number;
  powerLo: number;
  powerHi: number;
  powerIterations: number;
  obstaclePenaltyHigh?: number;
  obstaclePenaltyLow?: number;
  selfHarmPenalty?: (landX: number, landY: number) => number;
  weaponId?: WeaponId;
  /** Stop refining once total error drops below this threshold. */
  earlyExitError?: number;
  /** Restricted searches must also bound the initial fallback. */
  projectFallbackToCone?: boolean;
  /** Steps for a trajectory still in flight. Defaults to BALLISTICS_MAX_STEPS. */
  maxSteps?: number;
}

export interface BallisticSearchResult {
  angle: number;
  power: number;
  err: number;
  /** False when the chosen trajectory exhausted its step bound or no trial was evaluated. */
  complete: boolean;
}

function createShotMotion(
  sx: number,
  sy: number,
  angleDeg: number,
  power: number,
  wind: BallisticWind,
): BallisticMotion {
  if (typeof wind !== "number") return launchFromBarrel(sx, sy, angleDeg, power);
  const launch = launchFromBarrel(sx, sy, angleDeg, 1);
  return { x: launch.x, y: launch.y, vx: launch.vx * power, vy: launch.vy * power };
}

function stepBallisticMotion(motion: BallisticMotion, gravity: number, wind: BallisticWind): void {
  if (typeof wind === "number") {
    motion.vy += gravity * BALLISTICS_DT;
    motion.vx += wind * BALLISTICS_DT;
    const speed = Math.sqrt(motion.vx * motion.vx + motion.vy * motion.vy);
    if (speed > 4) {
      const drag = BALLISTICS_DRAG * speed * BALLISTICS_DT;
      motion.vx -= (motion.vx / speed) * drag;
      motion.vy -= (motion.vy / speed) * drag;
    }
    motion.x += motion.vx * BALLISTICS_DT;
    motion.y += motion.vy * BALLISTICS_DT;
    return;
  }
  advanceProjectile(motion, BALLISTICS_DT, gravity, wind);
}

/** Standard projectile trajectory (missile, driller, bullet, etc.). */
export function simulateShot(
  sx: number,
  sy: number,
  angleDeg: number,
  power: number,
  wind: BallisticWind,
  gravity: number,
  terrain: TerrainManager,
  maxSteps: number = BALLISTICS_MAX_STEPS,
): ShotResult {
  const motion = createShotMotion(sx, sy, angleDeg, power, wind);
  let landX = motion.x;
  let landY = motion.y;
  let hitEarly = false;
  let complete = false;
  let steps = 0;

  for (let step = 0; step < maxSteps; step++) {
    steps = step + 1;
    stepBallisticMotion(motion, gravity, wind);

    if (terrain.checkCollision(motion.x, motion.y)) {
      landX = motion.x;
      landY = motion.y;
      hitEarly = true;
      complete = true;
      break;
    }
    if (motion.x < -80 || motion.x > terrain.width + 80 || motion.y > terrain.height + 120) {
      complete = true;
      break;
    }

    landX = motion.x;
    landY = motion.y;
  }

  return { landX, landY, hitTerrainEarly: hitEarly, complete, steps };
}

/** Grenade bounce + cluster-aware trajectory for Expert AI weapon selection. */
export function simulateSmartShot(
  sx: number,
  sy: number,
  angleDeg: number,
  power: number,
  wind: BallisticWind,
  gravity: number,
  terrain: TerrainManager,
  weaponId: WeaponId,
  maxSteps: number = BALLISTICS_MAX_STEPS,
): ShotResult {
  const motion = createShotMotion(sx, sy, angleDeg, power, wind);
  let landX = motion.x;
  let landY = motion.y;
  let hitEarly = false;
  let complete = false;
  let bounceCount = 0;
  let steps = 0;

  const isGrenade = weaponId === "GRENADE";

  for (let step = 0; step < maxSteps; step++) {
    steps = step + 1;
    const prevVy = motion.vy;
    stepBallisticMotion(motion, gravity, wind);

    // Cluster apex split is a no-op in search (central submunition continues)
    void (weaponId === "CLUSTER" && prevVy < 0 && motion.vy >= 0);

    if (terrain.checkCollision(motion.x, motion.y)) {
      if (isGrenade) {
        const surfaceY = terrain.getHeightAt(motion.x);
        motion.y = surfaceY - 1.2;
        bounceCount++;
        const bounce = grenadeBounceParams(terrain.getMaterialAt(motion.x), () => 0.5);

        const speed = Math.hypot(motion.vx, motion.vy);
        const shouldExplode =
          bounce.explodeOnContact ||
          bounceCount >= GRENADE_MAX_BOUNCES ||
          speed < 3.2 ||
          Math.abs(motion.vy) < 2.0;
        if (shouldExplode) {
          landX = motion.x;
          landY = motion.y;
          complete = true;
          break;
        }
        motion.vy = -motion.vy * bounce.restitution;
        motion.vx *= bounce.friction;
      } else {
        landX = motion.x;
        landY = motion.y;
        hitEarly = true;
        complete = true;
        break;
      }
    }
    if (motion.x < -80 || motion.x > terrain.width + 80 || motion.y > terrain.height + 120) {
      complete = true;
      break;
    }

    landX = motion.x;
    landY = motion.y;
  }

  return { landX, landY, hitTerrainEarly: hitEarly, complete, steps };
}

function computeShotError(res: ShotResult, config: BallisticSearchConfig): number {
  const {
    sx,
    tx,
    ty,
    isRight,
    obstaclePenaltyHigh = 10000,
    obstaclePenaltyLow = 0,
    selfHarmPenalty,
  } = config;

  const xErr = Math.abs(res.landX - tx);
  const yErr = Math.abs(res.landY - ty) * 0.35;

  let obstaclePenalty = 0;
  if (res.hitTerrainEarly) {
    const isBetween = isRight
      ? res.landX > sx + 20 && res.landX < tx - 35
      : res.landX < sx - 20 && res.landX > tx + 35;
    obstaclePenalty = isBetween ? obstaclePenaltyHigh : obstaclePenaltyLow;
  }

  const selfPenalty = selfHarmPenalty ? selfHarmPenalty(res.landX, res.landY) : 0;
  return xErr + yErr + obstaclePenalty + selfPenalty;
}

function evaluateAnglePower(
  angle: number,
  config: BallisticSearchConfig,
): { power: number; err: number; complete: boolean } {
  let lo = config.powerLo;
  let hi = config.powerHi;
  let bestPower = (lo + hi) / 2;
  let bestErr = 999999;
  let bestComplete = false;
  const budget = config.maxSteps ?? BALLISTICS_MAX_STEPS;

  for (let iter = 0; iter < config.powerIterations; iter++) {
    const p = (lo + hi) / 2;
    const res =
      config.weaponId &&
      (config.weaponId === "GRENADE" || config.weaponId === "CLUSTER")
        ? simulateSmartShot(
            config.sx,
            config.sy,
            angle,
            p,
            config.wind,
            config.gravity,
            config.terrain,
            config.weaponId,
            budget,
          )
        : simulateShot(
            config.sx,
            config.sy,
            angle,
            p,
            config.wind,
            config.gravity,
            config.terrain,
            budget,
          );

    const err = computeShotError(res, config);
    // A truncated endpoint must not displace a resolved trajectory.
    if ((res.complete && !bestComplete) || (res.complete === bestComplete && err < bestErr)) {
      bestErr = err;
      bestPower = p;
      bestComplete = res.complete;
    }

    if (res.landX < config.tx) {
      if (config.isRight) lo = p;
      else hi = p;
    } else {
      if (config.isRight) hi = p;
      else lo = p;
    }
  }

  return { power: bestPower, err: bestErr, complete: bestComplete };
}

function sweepAngles(
  config: BallisticSearchConfig,
  step: number,
  from: number,
  to: number,
  seed: BallisticSearchResult,
): BallisticSearchResult {
  let best = seed;

  for (let a = from; a <= to; a += step) {
    const { power, err, complete } = evaluateAnglePower(a, config);
    if ((complete && !best.complete) || (complete === best.complete && err < best.err)) {
      best = { angle: a, power, err, complete };
    }
    if (best.complete && config.earlyExitError != null && best.err <= config.earlyExitError) {
      break;
    }
  }

  return best;
}

/**
 * Two-phase ballistic search: coarse sweep then fine refinement around the best angle.
 */
export function searchBallisticSolution(
  config: BallisticSearchConfig,
): BallisticSearchResult {
  const fallback = {
    angle: config.projectFallbackToCone
      ? Math.max(config.aMin, Math.min(config.aMax, config.isRight ? 55 : 125))
      : config.isRight ? 55 : 125,
    power: 60,
    err: 999999,
    complete: false,
  };

  let best = sweepAngles(config, config.coarseStep, config.aMin, config.aMax, fallback);

  if (config.fineStep > 0 && config.fineWindow > 0) {
    const fineMin = Math.max(config.aMin, best.angle - config.fineWindow);
    const fineMax = Math.min(config.aMax, best.angle + config.fineWindow);
    best = sweepAngles(config, config.fineStep, fineMin, fineMax, best);
  }

  return best;
}
