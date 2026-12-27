import { airSpeedAtY, GUST_V4_MAX_SPEED, GUST_V4_MIN_SPEED, LEGACY_MAX_GUST_SPEED, QUADRATIC_DRAG, type BallisticWind } from "../wind";

/** Shared launch and fixed-step motion; no combat state or side effects. */
export const BALLISTICS_BASE_SPEED = 6;
export const BALLISTICS_DT = 1 / 120;
export const BALLISTICS_DRAG = 0.28;
/** Apex pulse length of the historical apex-gust models (v1–v3). */
export const GUST_DURATION = 0.5;
export const MIN_GUST_ASCENT = 30;
export const REFERENCE_GUST_VELOCITY_CHANGE = 100;
/** gust-v4 launch kick decay constant (s). */
export const GUST_V4_KICK_DECAY = 0.23;
/** gust-v4 sustained push rise constant (s). */
export const GUST_V4_SUSTAIN_RISE = 0.7;

export const BARREL_LENGTH = 20;
export const BARREL_START_Y_OFFSET = 13;

export interface BallisticMotion {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** apex-gust models: climb accumulated before the apex (px). */
  gustAscent?: number;
  /**
   * apex-gust models: pulse progress, capped at GUST_DURATION.
   * gust-v4: uncapped flight time (s); stays undefined in calm air.
   */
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

/**
 * Domain of the gust-v4 push, shared by the engine, the aiming simulator and the trail:
 * a finite speed of at least GUST_V4_MIN_SPEED and a finite, non-negative flight time.
 */
export function gustV4Pushes(gustSpeed: number, flightTime = 0): boolean {
  // NaN and Infinity defeat ordered comparisons, so they must be rejected explicitly.
  return Number.isFinite(gustSpeed) && Math.abs(gustSpeed) >= GUST_V4_MIN_SPEED &&
    Number.isFinite(flightTime) && flightTime >= 0;
}

/**
 * Unsigned gust-v4 horizontal acceleration (px/s²) for a gust of `gustSpeed` px/s
 * after `flightTime` seconds of flight: a launch kick that fades plus a push that builds.
 * Returns 0 outside the gustV4Pushes domain.
 */
export function gustV4Acceleration(gustSpeed: number, flightTime: number): number {
  if (!gustV4Pushes(gustSpeed, flightTime)) return 0;
  const s = (Math.abs(gustSpeed) - GUST_V4_MIN_SPEED) / (GUST_V4_MAX_SPEED - GUST_V4_MIN_SPEED);
  return (110 + 10 * s) * Math.exp(-flightTime / GUST_V4_KICK_DECAY) +
    s * s * (40 + 150 * (1 - Math.exp(-flightTime / GUST_V4_SUSTAIN_RISE)));
}

/** gust-v4: pushes from the first step at any height; gustElapsed is the flight time at the start of the step. */
function applyFlightGust(p: BallisticMotion, dt: number, gustSpeed: number): void {
  const flightTime = p.gustElapsed ?? 0;
  // Test the domain, not a zero acceleration: a weak push can underflow to 0 while its flight time still runs.
  if (!gustV4Pushes(gustSpeed, flightTime)) return;
  p.vx += Math.sign(gustSpeed) * gustV4Acceleration(gustSpeed, flightTime) * dt;
  p.gustElapsed = flightTime + dt;
}

/**
 * Two-argument scaled hypotenuse avoiding V8's generic variadic `Math.hypot`
 * overhead inside fixed-step ballistic loops. Sharing this helper keeps
 * `advanceProjectile` and `BallisticsSimulator` bit-for-bit identical across
 * JS engines while preserving IEEE-754 overflow/underflow and edge-case semantics.
 */
export function hypot2(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  if (x < y) {
    const tmp = x;
    x = y;
    y = tmp;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return x === Infinity || y === Infinity ? Infinity : NaN;
  }
  if (x === 0) return 0;
  const r = y / x;
  return x * Math.sqrt(1 + r * r);
}

export function advanceProjectile(p: BallisticMotion, dt: number, gravity: number, wind: BallisticWind): void {
  if (typeof wind !== "number") {
    // Only quadratic-v1 blends the gust into the airflow; later models drag against the base wind.
    const dragsAgainstBaseWind = wind.model !== "quadratic-v1";
    const airSpeed = dragsAgainstBaseWind ? wind.baseSpeed : airSpeedAtY(wind, p.y);
    const ux = p.vx - airSpeed;
    const drag = QUADRATIC_DRAG * hypot2(ux, p.vy);
    p.vx -= drag * ux * dt;
    p.vy += (gravity - drag * p.vy) * dt;
    if (wind.gustSpeed !== 0) {
      if (wind.model === "gust-v4") applyFlightGust(p, dt, wind.gustSpeed);
      else if (dragsAgainstBaseWind) applyApexGust(p, dt, wind.gustSpeed);
    }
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

export function projectilePositionOutOfBounds(x: number, y: number, width: number, height: number): boolean {
  return x < -60 || x > width + 60 || y > height + 150;
}

export function projectileOutOfBounds(p: BallisticMotion, width: number, height: number): boolean {
  return projectilePositionOutOfBounds(p.x, p.y, width, height);
}
