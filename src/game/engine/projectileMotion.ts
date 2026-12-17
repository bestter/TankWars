import { airSpeedAtY, LEGACY_MAX_GUST_SPEED, QUADRATIC_DRAG, type BallisticWind } from "../wind";

/** Shared launch and fixed-step motion; no combat state or side effects. */
export const BALLISTICS_BASE_SPEED = 6;
export const BALLISTICS_DT = 1 / 120;
export const BALLISTICS_DRAG = 0.28;
export const GUST_DURATION = 0.5;
export const MIN_GUST_ASCENT = 30;
export const REFERENCE_GUST_VELOCITY_CHANGE = 100;

export const BARREL_LENGTH = 20;
export const BARREL_START_Y_OFFSET = 13;

export interface BallisticMotion {
  x: number;
  y: number;
  vx: number;
  vy: number;
  gustAscent?: number;
  gustElapsed?: number;
}

export interface BarrelLaunchGeometry {
  startX: number;
  startY: number;
  cos: number;
  sin: number;
  unitVx: number;
  unitVy: number;
}

export function createEmptyBallisticMotion(): BallisticMotion {
  return { x: 0, y: 0, vx: 0, vy: 0, gustAscent: undefined, gustElapsed: undefined };
}

export function createEmptyBarrelLaunchGeometry(): BarrelLaunchGeometry {
  return { startX: 0, startY: 0, cos: 0, sin: 0, unitVx: 0, unitVy: 0 };
}

export function fillBarrelLaunchGeometry(
  out: BarrelLaunchGeometry,
  sx: number,
  sy: number,
  angleDeg: number,
): void {
  const radians = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  out.startX = sx + cos * BARREL_LENGTH;
  out.startY = sy - BARREL_START_Y_OFFSET - sin * BARREL_LENGTH;
  out.cos = cos;
  out.sin = sin;
  out.unitVx = cos * BALLISTICS_BASE_SPEED;
  out.unitVy = -sin * BALLISTICS_BASE_SPEED;
}

function applyBarrelMotion(
  motion: BallisticMotion,
  startX: number,
  startY: number,
  cos: number,
  sin: number,
  unitVx: number,
  unitVy: number,
  power: number,
  preserveUnitOrder: boolean,
): void {
  motion.x = startX;
  motion.y = startY;
  motion.gustAscent = undefined;
  motion.gustElapsed = undefined;
  if (preserveUnitOrder) {
    motion.vx = unitVx * power;
    motion.vy = unitVy * power;
    return;
  }
  const speed = power * BALLISTICS_BASE_SPEED;
  motion.vx = cos * speed;
  motion.vy = -sin * speed;
}

export function resetMotionFromBarrel(
  motion: BallisticMotion,
  geometry: Readonly<BarrelLaunchGeometry>,
  power: number,
  preserveUnitOrder: boolean,
): void {
  applyBarrelMotion(
    motion,
    geometry.startX,
    geometry.startY,
    geometry.cos,
    geometry.sin,
    geometry.unitVx,
    geometry.unitVy,
    power,
    preserveUnitOrder,
  );
}

export function resetMotionFromAngle(
  motion: BallisticMotion,
  sx: number,
  sy: number,
  angleDeg: number,
  power: number,
  preserveUnitOrder: boolean,
): void {
  const radians = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  applyBarrelMotion(
    motion,
    sx + cos * BARREL_LENGTH,
    sy - BARREL_START_Y_OFFSET - sin * BARREL_LENGTH,
    cos,
    sin,
    cos * BALLISTICS_BASE_SPEED,
    -sin * BALLISTICS_BASE_SPEED,
    power,
    preserveUnitOrder,
  );
}

export function launchFromBarrel(sx: number, sy: number, angle: number, power = 1): BallisticMotion {
  const radians = (angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const speed = power * BALLISTICS_BASE_SPEED;
  return {
    x: sx + cos * BARREL_LENGTH,
    y: sy - BARREL_START_Y_OFFSET - sin * BARREL_LENGTH,
    vx: cos * speed,
    vy: -sin * speed,
  };
}

/** Integrated pulse. Its slope is zero at the start and end and peaks halfway through. */
function gustFraction(progress: number): number {
  return progress * progress * (3 - 2 * progress);
}

function applyApexGust(p: BallisticMotion, dt: number, gustSpeed: number): void {
  if (p.gustElapsed === undefined) {
    if (p.vy < 0) {
      p.gustAscent = (p.gustAscent ?? 0) - p.vy * dt;
      return;
    }
    p.gustElapsed = (p.gustAscent ?? 0) >= MIN_GUST_ASCENT ? 0 : GUST_DURATION;
  }
  if (p.gustElapsed >= GUST_DURATION) return;

  const end = Math.min(GUST_DURATION, p.gustElapsed + dt);
  const fraction = gustFraction(end / GUST_DURATION) - gustFraction(p.gustElapsed / GUST_DURATION);
  p.vx += fraction * REFERENCE_GUST_VELOCITY_CHANGE * (gustSpeed / LEGACY_MAX_GUST_SPEED);
  p.gustElapsed = end;
}

export function advanceProjectile(p: BallisticMotion, dt: number, gravity: number, wind: BallisticWind): void {
  if (typeof wind !== "number") {
    const hasApexGust = wind.model !== "quadratic-v1";
    const airSpeed = hasApexGust ? wind.baseSpeed : airSpeedAtY(wind, p.y);
    const ux = p.vx - airSpeed;
    const drag = QUADRATIC_DRAG * Math.hypot(ux, p.vy);
    p.vx -= drag * ux * dt;
    p.vy += (gravity - drag * p.vy) * dt;
    if (hasApexGust && wind.gustSpeed !== 0) applyApexGust(p, dt, wind.gustSpeed);
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    return;
  }
  p.vy += gravity * dt;
  p.vx += wind * dt;
  const speed = Math.hypot(p.vx, p.vy);
  if (speed > 4) {
    const drag = BALLISTICS_DRAG * speed * dt;
    p.vx -= (p.vx / speed) * drag;
    p.vy -= (p.vy / speed) * drag;
  }
  p.x += p.vx * dt;
  p.y += p.vy * dt;
}

export function projectileOutOfBounds(p: BallisticMotion, width: number, height: number): boolean {
  return p.x < -60 || p.x > width + 60 || p.y > height + 150;
}
