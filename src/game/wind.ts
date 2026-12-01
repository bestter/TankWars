import { secureRandom } from "../utils/random";
/**
 * Round wind: horizontal acceleration on projectiles (px/s²).
 * Positive = pushes projectiles toward the right (east on screen).
 */

export const WIND_ACCEL_MIN = -52;
export const WIND_ACCEL_MAX = 52;

/** ~10% chance of calm air each round. */
const CALM_CHANCE = 0.1;

export interface WindDisplay {
  readonly direction: "CALM" | "WEST" | "EAST";
  readonly arrow: "—" | "←" | "→";
  readonly strength: number;
  readonly label: string;
}

/** Rolls a new wind value for the start of a combat round. */
export function rollRoundWind(rng: () => number = secureRandom): number {
  if (rng() < CALM_CHANCE) {
    return 0;
  }

  const sign = rng() < 0.5 ? -1 : 1;
  const t = rng();
  const magnitude = 10 + t * t * (WIND_ACCEL_MAX - 10);
  return Math.round(sign * magnitude * 10) / 10;
}

export function formatWindDisplay(force: number): WindDisplay {
  const abs = Math.abs(force);
  if (abs < 0.5) {
    return { direction: "CALM", arrow: "—", strength: 0, label: "CALM" };
  }
  if (force > 0) {
    return {
      direction: "EAST",
      arrow: "→",
      strength: Math.round(abs),
      label: "EAST",
    };
  }
  return {
    direction: "WEST",
    arrow: "←",
    strength: Math.round(abs),
    label: "WEST",
  };
}

export const MAX_BASE_WIND_SPEED = 145;
export const MAX_GUST_SPEED = 2 * MAX_BASE_WIND_SPEED;
export const GUST_CHANCE = 0.5;
export const QUADRATIC_DRAG = 0.00055;

export interface LocalWeather {
  readonly model: "quadratic-v1" | "apex-gust-v1";
  readonly baseSpeed: number;
  /** Signed maximum contribution at the ceiling, in px/s. */
  readonly gustSpeed: number;
  /** Y of the lowest point on the initial terrain surface. */
  readonly referenceY: number;
}

export type BallisticWind = number | LocalWeather;

export function rollLocalWeather(referenceY: number, rng: () => number = secureRandom): LocalWeather {
  let baseSpeed = 0;
  if (rng() >= CALM_CHANCE) {
    const direction = rng() < 0.5 ? -1 : 1;
    const r = rng();
    baseSpeed = direction * Math.round((10 + r * r * (MAX_BASE_WIND_SPEED - 10)) * 10) / 10;
  }

  let gustSpeed = 0;
  if (rng() < GUST_CHANCE) {
    const r = rng();
    const direction = Math.sign(baseSpeed) || (rng() < 0.5 ? -1 : 1);
    gustSpeed = direction * (1 + r * r * (MAX_GUST_SPEED - 1));
  }
  return { model: "apex-gust-v1", baseSpeed, gustSpeed, referenceY };
}

export function airSpeedAtY(weather: LocalWeather, y: number): number {
  const h = y <= 0 ? 1 : y >= weather.referenceY ? 0 : 1 - y / weather.referenceY;
  return weather.baseSpeed + weather.gustSpeed * h * h;
}

const WEATHER_KEYS = new Set(["model", "baseSpeed", "gustSpeed", "referenceY"]);

export function isLocalWeather(value: unknown, height: number): value is LocalWeather {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const { model, baseSpeed, gustSpeed, referenceY } = record;
  return Object.keys(record).every((key) => WEATHER_KEYS.has(key)) &&
    (model === "quadratic-v1" || model === "apex-gust-v1") &&
    typeof baseSpeed === "number" && Number.isFinite(baseSpeed) && Math.abs(baseSpeed) <= MAX_BASE_WIND_SPEED &&
    typeof gustSpeed === "number" && Number.isFinite(gustSpeed) && Math.abs(gustSpeed) <= MAX_GUST_SPEED &&
    (gustSpeed === 0 || (Math.abs(gustSpeed) >= 1 && (baseSpeed === 0 || Math.sign(baseSpeed) === Math.sign(gustSpeed)))) &&
    typeof referenceY === "number" && Number.isFinite(referenceY) && referenceY >= 0 && referenceY <= height;
}
