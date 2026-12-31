/**
 * Shared ballistic trajectory simulation for AI aiming strategies.
 * Single source of truth aligned with PhysicsEngine launch coordinates and drag.
 */

import type { TerrainManager } from "../../engine/Terrain";
import type { WeaponId } from "../../../types/weapon";
import {
  GRENADE_MAX_BOUNCES,
  GRENADE_SURFACE_OFFSET,
  GRENADE_MIN_BOUNCE_SPEED_SQUARED,
  GRENADE_MIN_BOUNCE_VERTICAL_SPEED,
  GRENADE_LIFTOFF_THRESHOLD_VY,
  GRENADE_LIFTOFF_RANDOM_SPAN,
  GRENADE_MAX_BOUNCE_HORIZONTAL_SPEED,
  grenadeBounceParams,
} from "../../../types/terrain";

import { GUST_V4_MAX_SPEED, GUST_V4_MIN_SPEED, LEGACY_MAX_GUST_SPEED, QUADRATIC_DRAG, type BallisticWind, type LocalWeather } from "../../wind";
import {
  BALLISTICS_DT,
  BALLISTICS_DRAG,
  GUST_DURATION,
  GUST_V4_KICK_DECAY,
  GUST_V4_SUSTAIN_RISE,
  MIN_GUST_ASCENT,
  REFERENCE_GUST_VELOCITY_CHANGE,
  createEmptyBallisticMotion,
  createEmptyBarrelLaunchGeometry,
  fillBarrelLaunchGeometry,
  gustV4Acceleration,
  gustV4Pushes,
  hypot2,
  launchFromBarrel,
  advanceProjectile,
  projectileOutOfBounds,
  projectilePositionOutOfBounds,
  resetMotionFromAngle,
  resetMotionFromBarrel,
  type BallisticMotion,
  type BarrelLaunchGeometry,
} from "../../engine/projectileMotion";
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

const NEUTRAL_BOUNCE_DRAW = 0.5;
const NEUTRAL_BOUNCE_RNG = (): number => NEUTRAL_BOUNCE_DRAW;
const NEUTRAL_BOUNCE_LIFTOFF_VY = GRENADE_LIFTOFF_THRESHOLD_VY - NEUTRAL_BOUNCE_DRAW * GRENADE_LIFTOFF_RANDOM_SPAN;

const GUST_V4_KICK_EXP = new Float64Array(EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
const GUST_V4_SUSTAIN_FACTOR = new Float64Array(EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
{
  let t = 0;
  for (let i = 0; i < EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS; i++) {
    GUST_V4_KICK_EXP[i] = Math.exp(-t / GUST_V4_KICK_DECAY);
    GUST_V4_SUSTAIN_FACTOR[i] = 1 - Math.exp(-t / GUST_V4_SUSTAIN_RISE);
    t += BALLISTICS_DT;
  }
}

function buildBulldozerTrajectory(
  motion: Readonly<BallisticMotion>,
  terminal: DirectBulldozerTrajectory["terminal"],
  steps: number,
  minNearDistSq: number,
  bestNearDx: number,
  bestNearDy: number,
  targetId?: string,
): DirectBulldozerTrajectory {
  const nearDistance =
    minNearDistSq < Number.POSITIVE_INFINITY
      ? Math.hypot(bestNearDx, bestNearDy)
      : Number.POSITIVE_INFINITY;
  if (targetId !== undefined) {
    return {
      x: motion.x,
      y: motion.y,
      vx: motion.vx,
      terminal,
      targetId,
      steps,
      nearDistance,
    };
  }
  return {
    x: motion.x,
    y: motion.y,
    vx: motion.vx,
    terminal,
    steps,
    nearDistance,
  };
}

/** Pure first-event trace, with the same owner guard and roster order as combat. */
export function simulateDirectBulldozerTrajectory(
  config: DirectBulldozerConfig, command: Readonly<AimCommand>,
): DirectBulldozerTrajectory {
  const { shooter, target, players, terrain, wind, gravity } = config;
  const shooterPos = shooter.tank.position;
  const shooterId = shooter.id;
  const targetPos = target.tank.position;
  const playerCount = players.length;
  const motion = launchFromBarrel(shooterPos.x, shooterPos.y, command.angle, command.power);
  let hasLeftOwnerHitbox = false;
  let minNearDistSq = Number.POSITIVE_INFINITY;
  let bestNearDx = 0;
  let bestNearDy = 0;
  for (let step = 1; step <= BALLISTICS_MAX_STEPS; step++) {
    advanceProjectile(motion, BALLISTICS_DT, gravity, wind);
    if (projectileOutOfBounds(motion, terrain.width, terrain.height)) {
      return buildBulldozerTrajectory(motion, "out-of-bounds", step, minNearDistSq, bestNearDx, bestNearDy);
    }
    const dx = Math.max(0, Math.abs(motion.x - targetPos.x) - TANK_HITBOX_WIDTH / 2);
    const dy = Math.max(0, targetPos.y - TANK_HITBOX_HEIGHT - motion.y, motion.y - targetPos.y);
    const distSq = dx * dx + dy * dy;
    if (distSq < minNearDistSq) {
      minNearDistSq = distSq;
      bestNearDx = dx;
      bestNearDy = dy;
    }
    if (!hasLeftOwnerHitbox && !insideTankHitbox(motion.x, motion.y, shooterPos)) {
      hasLeftOwnerHitbox = true;
    }
    let hitId: string | undefined;
    for (let i = 0; i < playerCount; i++) {
      const player = players[i];
      if (
        !player.tank.isDead &&
        (player.id !== shooterId || hasLeftOwnerHitbox) &&
        insideTankHitbox(motion.x, motion.y, player.tank.position)
      ) {
        hitId = player.id;
        break;
      }
    }
    if (hitId !== undefined) {
      return buildBulldozerTrajectory(motion, "tank", step, minNearDistSq, bestNearDx, bestNearDy, hitId);
    }
    if (terrain.checkCollision(motion.x, motion.y)) {
      return buildBulldozerTrajectory(motion, "terrain", step, minNearDistSq, bestNearDx, bestNearDy);
    }
  }
  return buildBulldozerTrajectory(motion, "incomplete", BALLISTICS_MAX_STEPS, minNearDistSq, bestNearDx, bestNearDy);
}

/** Coarse candidates first, then near-AABB seeds in their original traversal order. */
export function* searchDirectBulldozerSolutions(config: DirectBulldozerConfig): Generator<{
  command: Readonly<AimCommand>; trajectory: DirectBulldozerTrajectory;
}> {
  const right = config.target.tank.position.x > config.shooter.tank.position.x;
  const minimum = right ? 15 : 95;
  const maximum = right ? 85 : 165;
  const seen = new Set<number>();
  const seeds: AimCommand[] = [];
  function trial(angle: number, power: number) {
    const command = finalizeAdvancedAim({
      angle: Math.max(6, Math.min(174, angle)), power: Math.max(25, Math.min(95, power)),
    });
    // Pack finalized (angle in [0, 180] rounded to 0.1°, integer power in [1, 99]) without string allocation.
    const key = Math.round(command.angle * 10) * 128 + command.power;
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
  /**
   * Optional per-snapshot cache keyed by exact angle. Callers must share a Map
   * only across searches with identical launch/target coordinates (sx, sy, tx, ty),
   * direction (isRight), wind, gravity, weaponId === "GRENADE", immutable terrain
   * snapshot, power bounds, iterations, step budget, and error/penalty functions.
   */
  readonly angleCache?: Map<number, BallisticAngleResult>;
}

export interface BallisticAngleResult {
  readonly power: number;
  readonly err: number;
  readonly complete: boolean;
}

export interface BallisticSearchResult {
  angle: number;
  power: number;
  err: number;
  /** False when the chosen trajectory exhausted its step bound or no trial was evaluated. */
  complete: boolean;
}

interface BallisticSearchScratch {
  readonly geometry: BarrelLaunchGeometry;
  readonly motion: BallisticMotion;
  readonly shot: ShotResult;
  readonly best: BallisticSearchResult;
}

function applyGrenadeBounce(
  motion: BallisticMotion,
  terrain: TerrainManager,
  bounceCount: number,
): boolean {
  const surfaceY = terrain.getHeightAt(motion.x);
  motion.y = surfaceY - GRENADE_SURFACE_OFFSET;
  const material = terrain.getMaterialAt(motion.x);
  const bounceParams = grenadeBounceParams(material, NEUTRAL_BOUNCE_RNG);

  const speedSq = motion.vx * motion.vx + motion.vy * motion.vy;
  const shouldExplode =
    bounceParams.explodeOnContact ||
    bounceCount >= GRENADE_MAX_BOUNCES ||
    speedSq < GRENADE_MIN_BOUNCE_SPEED_SQUARED ||
    Math.abs(motion.vy) < GRENADE_MIN_BOUNCE_VERTICAL_SPEED;
  if (shouldExplode) {
    return true;
  }
  // Neutral draws cancel the velocity jitter in PhysicsEngine.bounceGrenade.
  motion.vy = -motion.vy * bounceParams.restitution;
  if (motion.vy > GRENADE_LIFTOFF_THRESHOLD_VY) motion.vy = NEUTRAL_BOUNCE_LIFTOFF_VY;
  motion.vx *= bounceParams.friction;
  if (Math.abs(motion.vx) > GRENADE_MAX_BOUNCE_HORIZONTAL_SPEED) {
    motion.vx = Math.sign(motion.vx) * GRENADE_MAX_BOUNCE_HORIZONTAL_SPEED;
  }
  return false;
}

const TRAJECTORY_BOUNDS_X_MARGIN = 80;
const TRAJECTORY_BOUNDS_Y_MARGIN = 120;

function writeShotResult(
  out: ShotResult,
  landX: number,
  landY: number,
  hitTerrainEarly: boolean,
  complete: boolean,
  steps: number,
): void {
  out.landX = landX;
  out.landY = landY;
  out.hitTerrainEarly = hitTerrainEarly;
  out.complete = complete;
  out.steps = steps;
}

function runNumericTrajectory(
  motion: BallisticMotion,
  wind: number,
  gravity: number,
  terrain: TerrainManager,
  maxSteps: number,
  isGrenade: boolean,
  out: ShotResult,
): void {
  let x = motion.x;
  let y = motion.y;
  let vx = motion.vx;
  let vy = motion.vy;
  let landX = x;
  let landY = y;
  let hitEarly = false;
  let complete = false;
  let bounceCount = 0;
  let steps = 0;
  const gravityDt = gravity * BALLISTICS_DT;
  const windDt = wind * BALLISTICS_DT;
  const maxX = terrain.width + TRAJECTORY_BOUNDS_X_MARGIN;
  const maxY = terrain.height + TRAJECTORY_BOUNDS_Y_MARGIN;

  for (let step = 0; step < maxSteps; step++) {
    steps = step + 1;
    vy += gravityDt;
    vx += windDt;
    const speed = Math.sqrt(vx * vx + vy * vy);
    if (speed > 4) {
      const drag = BALLISTICS_DRAG * speed * BALLISTICS_DT;
      vx -= (vx / speed) * drag;
      vy -= (vy / speed) * drag;
    }
    x += vx * BALLISTICS_DT;
    y += vy * BALLISTICS_DT;

    if (terrain.checkCollision(x, y)) {
      if (isGrenade) {
        bounceCount++;
        motion.x = x;
        motion.y = y;
        motion.vx = vx;
        motion.vy = vy;
        if (applyGrenadeBounce(motion, terrain, bounceCount)) {
          landX = motion.x;
          landY = motion.y;
          complete = true;
          break;
        }
        x = motion.x;
        y = motion.y;
        vx = motion.vx;
        vy = motion.vy;
      } else {
        landX = x;
        landY = y;
        hitEarly = true;
        complete = true;
        break;
      }
    }
    if (x < -TRAJECTORY_BOUNDS_X_MARGIN || x > maxX || y > maxY) {
      complete = true;
      break;
    }
    landX = x;
    landY = y;
  }

  writeShotResult(out, landX, landY, hitEarly, complete, steps);
}

function runQuadraticTrajectory(
  motion: BallisticMotion,
  baseSpeed: number,
  gustSpeed: number,
  referenceY: number,
  gravity: number,
  terrain: TerrainManager,
  maxSteps: number,
  isGrenade: boolean,
  out: ShotResult,
): void {
  let x = motion.x;
  let y = motion.y;
  let vx = motion.vx;
  let vy = motion.vy;
  let landX = x;
  let landY = y;
  let hitEarly = false;
  let complete = false;
  let bounceCount = 0;
  let steps = 0;
  const maxX = terrain.width + TRAJECTORY_BOUNDS_X_MARGIN;
  const maxY = terrain.height + TRAJECTORY_BOUNDS_Y_MARGIN;

  for (let step = 0; step < maxSteps; step++) {
    steps = step + 1;
    const h = y <= 0 ? 1 : y >= referenceY ? 0 : 1 - y / referenceY;
    const airSpeed = baseSpeed + gustSpeed * h * h;
    const ux = vx - airSpeed;
    const drag = QUADRATIC_DRAG * hypot2(ux, vy);
    vx -= drag * ux * BALLISTICS_DT;
    vy += (gravity - drag * vy) * BALLISTICS_DT;
    x += vx * BALLISTICS_DT;
    y += vy * BALLISTICS_DT;

    if (terrain.checkCollision(x, y)) {
      if (isGrenade) {
        bounceCount++;
        motion.x = x;
        motion.y = y;
        motion.vx = vx;
        motion.vy = vy;
        if (applyGrenadeBounce(motion, terrain, bounceCount)) {
          landX = motion.x;
          landY = motion.y;
          complete = true;
          break;
        }
        x = motion.x;
        y = motion.y;
        vx = motion.vx;
        vy = motion.vy;
      } else {
        landX = x;
        landY = y;
        hitEarly = true;
        complete = true;
        break;
      }
    }
    if (x < -TRAJECTORY_BOUNDS_X_MARGIN || x > maxX || y > maxY) {
      complete = true;
      break;
    }
    landX = x;
    landY = y;
  }

  writeShotResult(out, landX, landY, hitEarly, complete, steps);
}

/** Calm apex models and gust-v4 share drag against base wind, with no apex pulse. */
function runBaseWindTrajectory(
  motion: BallisticMotion,
  wind: LocalWeather,
  gravity: number,
  terrain: TerrainManager,
  maxSteps: number,
  isGrenade: boolean,
  out: ShotResult,
): void {
  const { baseSpeed } = wind;
  const useEngineBounds = wind.model === "gust-v4";
  let flightTime = motion.gustElapsed ?? 0;
  // An unvalidated speed or flight time outside the engine's domain pushes nothing for the whole flight.
  const flightGustSpeed = useEngineBounds && gustV4Pushes(wind.gustSpeed, flightTime) ? wind.gustSpeed : 0;
  const { width, height } = terrain;
  const gustDirection = Math.sign(flightGustSpeed);
  const useTable = motion.gustElapsed === undefined;
  const s = flightGustSpeed !== 0
    ? (Math.abs(flightGustSpeed) - GUST_V4_MIN_SPEED) / (GUST_V4_MAX_SPEED - GUST_V4_MIN_SPEED)
    : 0;
  const kickAmp = 110 + 10 * s;
  const sSq = s * s;
  let x = motion.x;
  let y = motion.y;
  let vx = motion.vx;
  let vy = motion.vy;
  let landX = x;
  let landY = y;
  let hitEarly = false;
  let complete = false;
  let bounceCount = 0;
  let steps = 0;
  const legacyMaxX = width + TRAJECTORY_BOUNDS_X_MARGIN;
  const legacyMaxY = height + TRAJECTORY_BOUNDS_Y_MARGIN;

  for (let step = 0; step < maxSteps; step++) {
    steps = step + 1;
    const ux = vx - baseSpeed;
    const drag = QUADRATIC_DRAG * hypot2(ux, vy);
    vx -= drag * ux * BALLISTICS_DT;
    vy += (gravity - drag * vy) * BALLISTICS_DT;
    if (flightGustSpeed !== 0) {
      const accel = useTable && step < GUST_V4_KICK_EXP.length
        ? kickAmp * GUST_V4_KICK_EXP[step] + sSq * (40 + 150 * GUST_V4_SUSTAIN_FACTOR[step])
        : gustV4Acceleration(flightGustSpeed, flightTime);
      vx += gustDirection * accel * BALLISTICS_DT;
      // Keep the engine's accumulation order, including across grenade bounces.
      flightTime += BALLISTICS_DT;
    }
    x += vx * BALLISTICS_DT;
    y += vy * BALLISTICS_DT;

    // A gust can reverse the shot after the engine has already removed it.
    if (useEngineBounds && projectilePositionOutOfBounds(x, y, width, height)) {
      complete = true;
      break;
    }
    if (terrain.checkCollision(x, y)) {
      if (isGrenade) {
        bounceCount++;
        motion.x = x;
        motion.y = y;
        motion.vx = vx;
        motion.vy = vy;
        if (applyGrenadeBounce(motion, terrain, bounceCount)) {
          landX = motion.x;
          landY = motion.y;
          complete = true;
          break;
        }
        x = motion.x;
        y = motion.y;
        vx = motion.vx;
        vy = motion.vy;
      } else {
        landX = x;
        landY = y;
        hitEarly = true;
        complete = true;
        break;
      }
    }
    if (!useEngineBounds && (x < -TRAJECTORY_BOUNDS_X_MARGIN || x > legacyMaxX || y > legacyMaxY)) {
      complete = true;
      break;
    }
    landX = x;
    landY = y;
  }

  writeShotResult(out, landX, landY, hitEarly, complete, steps);
}

function runGustApexTrajectory(
  motion: BallisticMotion,
  baseSpeed: number,
  gustFactor: number,
  gravity: number,
  terrain: TerrainManager,
  maxSteps: number,
  isGrenade: boolean,
  out: ShotResult,
): void {
  let x = motion.x;
  let y = motion.y;
  let vx = motion.vx;
  let vy = motion.vy;
  let landX = x;
  let landY = y;
  let hitEarly = false;
  let complete = false;
  let bounceCount = 0;
  let steps = 0;
  const maxX = terrain.width + TRAJECTORY_BOUNDS_X_MARGIN;
  const maxY = terrain.height + TRAJECTORY_BOUNDS_Y_MARGIN;
  let gustAscent = motion.gustAscent ?? 0;
  let gustElapsed = motion.gustElapsed ?? -1;
  let prevGustFraction = 0;
  if (gustElapsed > 0 && gustElapsed < GUST_DURATION) {
    const startProgress = gustElapsed / GUST_DURATION;
    prevGustFraction = startProgress * startProgress * (3 - 2 * startProgress);
  }

  for (let step = 0; step < maxSteps; step++) {
    steps = step + 1;
    const ux = vx - baseSpeed;
    const drag = QUADRATIC_DRAG * hypot2(ux, vy);
    vx -= drag * ux * BALLISTICS_DT;
    vy += (gravity - drag * vy) * BALLISTICS_DT;
    if (gustElapsed < 0) {
      if (vy < 0) {
        gustAscent -= vy * BALLISTICS_DT;
      } else {
        gustElapsed = gustAscent >= MIN_GUST_ASCENT ? 0 : GUST_DURATION;
        prevGustFraction = 0;
      }
    }
    if (gustElapsed >= 0 && gustElapsed < GUST_DURATION) {
      const end = Math.min(GUST_DURATION, gustElapsed + BALLISTICS_DT);
      const endProgress = end / GUST_DURATION;
      const endFraction = endProgress * endProgress * (3 - 2 * endProgress);
      vx += (endFraction - prevGustFraction) * REFERENCE_GUST_VELOCITY_CHANGE * gustFactor;
      prevGustFraction = endFraction;
      gustElapsed = end;
    }
    x += vx * BALLISTICS_DT;
    y += vy * BALLISTICS_DT;

    if (terrain.checkCollision(x, y)) {
      if (isGrenade) {
        bounceCount++;
        motion.x = x;
        motion.y = y;
        motion.vx = vx;
        motion.vy = vy;
        if (applyGrenadeBounce(motion, terrain, bounceCount)) {
          landX = motion.x;
          landY = motion.y;
          complete = true;
          break;
        }
        x = motion.x;
        y = motion.y;
        vx = motion.vx;
        vy = motion.vy;
      } else {
        landX = x;
        landY = y;
        hitEarly = true;
        complete = true;
        break;
      }
    }
    if (x < -TRAJECTORY_BOUNDS_X_MARGIN || x > maxX || y > maxY) {
      complete = true;
      break;
    }
    landX = x;
    landY = y;
  }

  writeShotResult(out, landX, landY, hitEarly, complete, steps);
}

/**
 * Integrates one trajectory in place into `out` using scalar locals specialized
 * per wind regime so inner ballistic searches avoid per-step heap property access
 * and wind-model dispatch. LocalWeather regimes match advanceProjectile bit for bit
 * (keep aligned with projectileMotion.ts and airSpeedAtY in wind.ts); legacy numeric
 * wind preserves the historical Math.sqrt drag step. `motion` is used strictly as
 * an internal scratch buffer (mutated only during GRENADE bounce handling).
 */
function runBallisticTrajectory(
  motion: BallisticMotion,
  wind: BallisticWind,
  gravity: number,
  terrain: TerrainManager,
  maxSteps: number,
  isGrenade: boolean,
  out: ShotResult,
): void {
  if (typeof wind === "number") {
    runNumericTrajectory(motion, wind, gravity, terrain, maxSteps, isGrenade, out);
    return;
  }
  switch (wind.model) {
    case "quadratic-v1":
      runQuadraticTrajectory(
        motion,
        wind.baseSpeed,
        wind.gustSpeed,
        wind.referenceY,
        gravity,
        terrain,
        maxSteps,
        isGrenade,
        out,
      );
      return;
    case "gust-v4":
      runBaseWindTrajectory(motion, wind, gravity, terrain, maxSteps, isGrenade, out);
      return;
    case "apex-gust-v1":
    case "apex-gust-v2":
    case "apex-gust-v3":
      if (wind.gustSpeed === 0) {
        runBaseWindTrajectory(motion, wind, gravity, terrain, maxSteps, isGrenade, out);
      } else {
        runGustApexTrajectory(
          motion,
          wind.baseSpeed,
          wind.gustSpeed / LEGACY_MAX_GUST_SPEED,
          gravity,
          terrain,
          maxSteps,
          isGrenade,
          out,
        );
      }
      return;
    default: {
      const _exhaustive: never = wind.model;
      throw new Error(`Unsupported wind model: ${String(_exhaustive)}`);
    }
  }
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
  const motion = createEmptyBallisticMotion();
  resetMotionFromAngle(motion, sx, sy, angleDeg, power, typeof wind === "number");
  const out: ShotResult = { landX: 0, landY: 0, hitTerrainEarly: false, complete: false, steps: 0 };
  runBallisticTrajectory(motion, wind, gravity, terrain, maxSteps, false, out);
  return out;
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
  const motion = createEmptyBallisticMotion();
  resetMotionFromAngle(motion, sx, sy, angleDeg, power, typeof wind === "number");
  const out: ShotResult = { landX: 0, landY: 0, hitTerrainEarly: false, complete: false, steps: 0 };
  runBallisticTrajectory(motion, wind, gravity, terrain, maxSteps, weaponId === "GRENADE", out);
  return out;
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
  isGrenade: boolean,
  scratch: BallisticSearchScratch,
): void {
  const angleCache = config.angleCache;
  const cached = angleCache?.get(angle);
  let bestPower: number;
  let bestErr: number;
  let bestComplete: boolean;

  if (cached) {
    bestPower = cached.power;
    bestErr = cached.err;
    bestComplete = cached.complete;
  } else {
    const iterations = config.powerIterations;
    let lo = config.powerLo;
    let hi = config.powerHi;
    bestPower = (lo + hi) / 2;
    bestErr = 999999;
    bestComplete = false;

    if (iterations > 0) {
      const budget = config.maxSteps ?? BALLISTICS_MAX_STEPS;
      // Angle, barrel tip, and unit velocity are constant across all power bisection steps.
      const { geometry, motion, shot } = scratch;
      fillBarrelLaunchGeometry(geometry, config.sx, config.sy, angle);
      const numericWind = typeof config.wind === "number";

      for (let iter = 0; iter < iterations; iter++) {
        const p = (lo + hi) / 2;
        resetMotionFromBarrel(motion, geometry, p, numericWind);

        runBallisticTrajectory(motion, config.wind, config.gravity, config.terrain, budget, isGrenade, shot);

        const err = computeShotError(shot, config);
        // A truncated endpoint must not displace a resolved trajectory.
        if ((shot.complete && !bestComplete) || (shot.complete === bestComplete && err < bestErr)) {
          bestErr = err;
          bestPower = p;
          bestComplete = shot.complete;
        }

        if (shot.landX < config.tx) {
          if (config.isRight) lo = p;
          else hi = p;
        } else {
          if (config.isRight) hi = p;
          else lo = p;
        }
      }
    }

    angleCache?.set(angle, { power: bestPower, err: bestErr, complete: bestComplete });
  }

  const { best } = scratch;
  if ((bestComplete && !best.complete) || (bestComplete === best.complete && bestErr < best.err)) {
    best.angle = angle;
    best.power = bestPower;
    best.err = bestErr;
    best.complete = bestComplete;
  }
}

function sweepAngles(
  config: BallisticSearchConfig,
  step: number,
  from: number,
  to: number,
  isGrenade: boolean,
  scratch: BallisticSearchScratch,
): void {
  const { best } = scratch;
  for (let a = from; a <= to; a += step) {
    evaluateAnglePower(a, config, isGrenade, scratch);
    if (best.complete && config.earlyExitError != null && best.err <= config.earlyExitError) {
      break;
    }
  }
}

/**
 * Two-phase ballistic search: coarse sweep then fine refinement around the best angle.
 */
export function searchBallisticSolution(
  config: BallisticSearchConfig,
): BallisticSearchResult {
  const scratch: BallisticSearchScratch = {
    geometry: createEmptyBarrelLaunchGeometry(),
    motion: createEmptyBallisticMotion(),
    shot: { landX: 0, landY: 0, hitTerrainEarly: false, complete: false, steps: 0 },
    best: {
      angle: config.projectFallbackToCone
        ? Math.max(config.aMin, Math.min(config.aMax, config.isRight ? 55 : 125))
        : config.isRight ? 55 : 125,
      power: 60,
      err: 999999,
      complete: false,
    },
  };
  const isGrenade = config.weaponId === "GRENADE";

  sweepAngles(config, config.coarseStep, config.aMin, config.aMax, isGrenade, scratch);

  if (config.fineStep > 0 && config.fineWindow > 0) {
    const fineMin = Math.max(config.aMin, scratch.best.angle - config.fineWindow);
    const fineMax = Math.min(config.aMax, scratch.best.angle + config.fineWindow);
    sweepAngles(config, config.fineStep, fineMin, fineMax, isGrenade, scratch);
  }

  return scratch.best;
}
