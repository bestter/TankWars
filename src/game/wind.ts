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
/** Historical gust speed limit (290 px/s) and reference for calibrating the apex impulse. */
export const LEGACY_MAX_GUST_SPEED = 2 * MAX_BASE_WIND_SPEED;
const MAX_GUST_WIND_MULTIPLIER = 5;
export const APEX_GUST_V2_MAX_SPEED = MAX_GUST_WIND_MULTIPLIER * MAX_BASE_WIND_SPEED;
/** Absolute gust speed cap for apex-gust-v3 generation, validation, and the HUD gauge. */
export const MAX_GUST_SPEED = 75;
export const GUST_CHANCE = 0.5;
const GUST_REPEAT_CHANCE = 0.5;
export const QUADRATIC_DRAG = 0.00055;
const MIN_GUST_SPEED = 5;
const MAX_LIGHT_WIND_GUST_SPEED = 25;

export interface LocalWeather {
  readonly model: "quadratic-v1" | "apex-gust-v1" | "apex-gust-v2" | "apex-gust-v3";
  readonly baseSpeed: number;
  /**
   * Signed gust speed in px/s. Sets the ceiling airflow contribution in
   * quadratic-v1 and scales the lateral pulse at the apex in the apex-gust models.
   */
  readonly gustSpeed: number;
  /** Y of the lowest point on the initial terrain surface. */
  readonly referenceY: number;
}

type ApexGustV3Weather = LocalWeather & { readonly model: "apex-gust-v3" };

export type BallisticWind = number | LocalWeather;

function readLocalWeatherDraw(rng: () => number): number {
  const draw = rng();
  if (!Number.isFinite(draw) || draw < 0 || draw >= 1) {
    throw new RangeError("Local weather RNG must return a value in [0, 1)");
  }
  return draw;
}

export function rollLocalWeather(referenceY: number, rng: () => number = secureRandom): LocalWeather {
  if (!Number.isFinite(referenceY) || referenceY < 0) {
    throw new RangeError("Invalid base wind speed or terrain reference for local weather");
  }
  let baseSpeed = 0;
  if (readLocalWeatherDraw(rng) >= CALM_CHANCE) {
    const direction = readLocalWeatherDraw(rng) < 0.5 ? -1 : 1;
    const r = readLocalWeatherDraw(rng);
    baseSpeed = direction * Math.round((10 + r * r * (MAX_BASE_WIND_SPEED - 10)) * 10) / 10;
  }

  return rollCycleWeather({ baseSpeed, referenceY }, rng);
}

function gustSpeedBounds(
  baseSpeed: number,
  model: "apex-gust-v2" | "apex-gust-v3",
): { min: number; max: number } {
  const magnitude = Math.abs(baseSpeed);
  const scaledSpeed = MAX_GUST_WIND_MULTIPLIER * magnitude;
  if (magnitude >= 10) {
    return model === "apex-gust-v2"
      ? { min: 0.5 * magnitude, max: scaledSpeed }
      : { min: MIN_GUST_SPEED, max: Math.min(MAX_GUST_SPEED, scaledSpeed) };
  }
  return {
    min: MIN_GUST_SPEED,
    max: magnitude === 0 ? MAX_LIGHT_WIND_GUST_SPEED :
      Math.max(MIN_GUST_SPEED, Math.min(MAX_LIGHT_WIND_GUST_SPEED, scaledSpeed)),
  };
}

export function rollCycleWeather(
  { model = "apex-gust-v3", baseSpeed, referenceY, gustSpeed: previousGustSpeed = 0 }:
    Pick<ApexGustV3Weather, "baseSpeed" | "referenceY"> & Partial<Pick<ApexGustV3Weather, "model" | "gustSpeed">>,
  rng: () => number = secureRandom,
): ApexGustV3Weather {
  if (model !== "apex-gust-v3") {
    throw new RangeError("Invalid model for cycle weather");
  }
  if (!Number.isFinite(baseSpeed) || Math.abs(baseSpeed) > MAX_BASE_WIND_SPEED ||
      !Number.isFinite(referenceY) || referenceY < 0) {
    throw new RangeError("Invalid base wind speed or terrain reference for local weather");
  }
  if (!Number.isFinite(previousGustSpeed) || !isValidGustSpeed(model, baseSpeed, previousGustSpeed)) {
    throw new RangeError("Invalid previous gust speed for local weather");
  }
  const weather = { model, baseSpeed, referenceY } as const;
  if (readLocalWeatherDraw(rng) >= GUST_CHANCE) return { ...weather, gustSpeed: 0 };
  if (previousGustSpeed !== 0 && readLocalWeatherDraw(rng) < GUST_REPEAT_CHANCE) {
    return { ...weather, gustSpeed: previousGustSpeed };
  }

  const direction = readLocalWeatherDraw(rng) < 0.5 ? -1 : 1;
  const { min, max } = gustSpeedBounds(baseSpeed, weather.model);
  // Six samples at 1 Hz yield four overlapping three-second averages.
  const samples = Array.from({ length: 6 }, () => min + readLocalWeatherDraw(rng) * (max - min));
  let peak = min;
  for (let i = 0; i < samples.length - 2; i++) {
    peak = Math.max(peak, (samples[i] + samples[i + 1] + samples[i + 2]) / 3);
  }
  return { ...weather, gustSpeed: direction * Math.min(peak, max) };
}

export function airSpeedAtY(weather: LocalWeather, y: number): number {
  const h = y <= 0 ? 1 : y >= weather.referenceY ? 0 : 1 - y / weather.referenceY;
  return weather.baseSpeed + weather.gustSpeed * h * h;
}

const WEATHER_KEYS = new Set(["model", "baseSpeed", "gustSpeed", "referenceY"]);

function isValidGustSpeed(model: LocalWeather["model"], baseSpeed: number, gustSpeed: number): boolean {
  if (gustSpeed === 0) return true;
  const magnitude = Math.abs(gustSpeed);
  if (model === "apex-gust-v2" || model === "apex-gust-v3") {
    const { min, max } = gustSpeedBounds(baseSpeed, model);
    return magnitude >= min && magnitude <= max;
  }
  return magnitude >= 1 && magnitude <= LEGACY_MAX_GUST_SPEED &&
    (baseSpeed === 0 || Math.sign(baseSpeed) === Math.sign(gustSpeed));
}

export function isLocalWeather(value: unknown, height: number): value is LocalWeather {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const { model, baseSpeed, gustSpeed, referenceY } = record;
  return Object.keys(record).every((key) => WEATHER_KEYS.has(key)) &&
    (model === "quadratic-v1" || model === "apex-gust-v1" || model === "apex-gust-v2" || model === "apex-gust-v3") &&
    typeof baseSpeed === "number" && Number.isFinite(baseSpeed) && Math.abs(baseSpeed) <= MAX_BASE_WIND_SPEED &&
    typeof gustSpeed === "number" && Number.isFinite(gustSpeed) && isValidGustSpeed(model, baseSpeed, gustSpeed) &&
    typeof referenceY === "number" && Number.isFinite(referenceY) && referenceY >= 0 && referenceY <= height;
}
