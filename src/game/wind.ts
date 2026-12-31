import { secureRandom } from "../utils/random.ts";
/**
 * Historical scalar wind bounds (px/s²), kept for local archive/scenario validation
 * and legacy HUD gauge scaling.
 */

export const WIND_ACCEL_MIN = -52;
export const WIND_ACCEL_MAX = 52;

/** ~10% chance of calm air each round. */
export const CALM_CHANCE = 0.1;

export interface WindDisplay {
  readonly direction: "CALM" | "WEST" | "EAST";
  readonly arrow: "—" | "←" | "→";
  readonly strength: number;
  readonly label: string;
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
/** Historical apex-gust-v3 absolute gust cap, kept for validation, replay and its HUD gauge. */
export const MAX_GUST_SPEED = 75;
export const GUST_CHANCE = 0.5;
export const GUST_REPEAT_CHANCE = 0.5;
export const QUADRATIC_DRAG = 0.00055;
const MIN_GUST_SPEED = 5;
const MAX_LIGHT_WIND_GUST_SPEED = 25;

/** Smallest nonzero gust-v4 speed (px/s). */
export const GUST_V4_MIN_SPEED = 5;
/** Largest gust-v4 speed (px/s). */
export const GUST_V4_MAX_SPEED = 300;
/** A previous gust above this magnitude never gets a repeat draw. */
export const GUST_V4_MAX_REPEAT_SPEED = 274;

export type LocalWeatherModel = "quadratic-v1" | "apex-gust-v1" | "apex-gust-v2" | "apex-gust-v3" | "gust-v4";

export interface LocalWeather {
  readonly model: LocalWeatherModel;
  readonly baseSpeed: number;
  /**
   * Signed gust speed in px/s. Sets the ceiling airflow contribution in
   * quadratic-v1, scales the lateral pulse at the apex in the apex-gust models
   * and drives the whole-flight push in gust-v4.
   */
  readonly gustSpeed: number;
  /** Y of the lowest point on the initial terrain surface. */
  readonly referenceY: number;
}

export type GustV4Weather = LocalWeather & { readonly model: "gust-v4" };

export type BallisticWind = number | LocalWeather;

/** A gust-v4 speed band: the only strength information the HUD may reveal. */
export interface GustV4Band {
  /** Inclusive lower bound in px/s. */
  readonly min: number;
  /** Inclusive upper bound in px/s. */
  readonly max: number;
  /** Discrete gauge step from 1 (20 %) to 5 (100 %). */
  readonly level: 1 | 2 | 3 | 4 | 5;
  /** A fresh draw below this cumulative threshold selects the band. */
  readonly threshold: number;
}

export const GUST_V4_BANDS: readonly GustV4Band[] = Object.freeze([
  Object.freeze({ min: 5, max: 74, level: 1, threshold: 0.2125 }),
  Object.freeze({ min: 75, max: 149, level: 2, threshold: 0.425 }),
  Object.freeze({ min: 150, max: 224, level: 3, threshold: 0.6375 }),
  Object.freeze({ min: 225, max: 274, level: 4, threshold: 0.85 }),
  Object.freeze({ min: 275, max: 300, level: 5, threshold: 1 }),
]);

/** Returns the band of a nonzero gust-v4 speed, or null for calm air and values outside the model. */
export function gustV4Band(gustSpeed: number): GustV4Band | null {
  if (!isValidGustV4Speed(gustSpeed) || gustSpeed === 0) return null;
  const magnitude = Math.abs(gustSpeed);
  return GUST_V4_BANDS.find(band => magnitude <= band.max) ?? null;
}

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

/**
 * Rolls one gust-v4 cycle: presence, then a repeat when the previous gust allows one,
 * then band, integer speed and direction. Each draw is validated without retrying.
 */
export function rollCycleWeather(
  { model = "gust-v4", baseSpeed, referenceY, gustSpeed: previousGustSpeed = 0 }:
    Pick<GustV4Weather, "baseSpeed" | "referenceY"> & Partial<Pick<GustV4Weather, "model" | "gustSpeed">>,
  rng: () => number = secureRandom,
): GustV4Weather {
  if (model !== "gust-v4") {
    throw new RangeError("Invalid model for cycle weather");
  }
  if (!Number.isFinite(baseSpeed) || Math.abs(baseSpeed) > MAX_BASE_WIND_SPEED ||
      !Number.isFinite(referenceY) || referenceY < 0) {
    throw new RangeError("Invalid base wind speed or terrain reference for local weather");
  }
  if (!isValidGustV4Speed(previousGustSpeed)) {
    throw new RangeError("Invalid previous gust speed for local weather");
  }
  const weather = { model, baseSpeed, referenceY } as const;
  if (readLocalWeatherDraw(rng) >= GUST_CHANCE) return { ...weather, gustSpeed: 0 };
  const previousMagnitude = Math.abs(previousGustSpeed);
  if (previousMagnitude >= GUST_V4_MIN_SPEED && previousMagnitude <= GUST_V4_MAX_REPEAT_SPEED &&
      readLocalWeatherDraw(rng) < GUST_REPEAT_CHANCE) {
    return { ...weather, gustSpeed: previousGustSpeed };
  }

  const bandDraw = readLocalWeatherDraw(rng);
  // The last threshold is 1 and every validated draw is below it.
  const band = GUST_V4_BANDS.find(candidate => bandDraw < candidate.threshold) ?? GUST_V4_BANDS[GUST_V4_BANDS.length - 1];
  const magnitude = band.min + Math.floor(readLocalWeatherDraw(rng) * (band.max - band.min + 1));
  const direction = readLocalWeatherDraw(rng) < 0.5 ? -1 : 1;
  return { ...weather, gustSpeed: direction * magnitude };
}

export function airSpeedAtY(weather: LocalWeather, y: number): number {
  const h = y <= 0 ? 1 : y >= weather.referenceY ? 0 : 1 - y / weather.referenceY;
  return weather.baseSpeed + weather.gustSpeed * h * h;
}

const WEATHER_KEYS = new Set(["model", "baseSpeed", "gustSpeed", "referenceY"]);
const LOCAL_WEATHER_MODELS: ReadonlySet<unknown> = new Set<LocalWeatherModel>([
  "quadratic-v1", "apex-gust-v1", "apex-gust-v2", "apex-gust-v3", "gust-v4",
]);

function isLocalWeatherModel(value: unknown): value is LocalWeatherModel {
  return LOCAL_WEATHER_MODELS.has(value);
}

/** gust-v4 speeds are 0 or integers with 5 ≤ |speed| ≤ 300, whatever the base wind. */
function isValidGustV4Speed(gustSpeed: unknown): gustSpeed is number {
  if (typeof gustSpeed !== "number" || !Number.isInteger(gustSpeed)) return false;
  const magnitude = Math.abs(gustSpeed);
  return magnitude === 0 || (magnitude >= GUST_V4_MIN_SPEED && magnitude <= GUST_V4_MAX_SPEED);
}

function isValidGustSpeed(model: LocalWeatherModel, baseSpeed: number, gustSpeed: number): boolean {
  if (model === "gust-v4") return isValidGustV4Speed(gustSpeed);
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
    isLocalWeatherModel(model) &&
    typeof baseSpeed === "number" && Number.isFinite(baseSpeed) && Math.abs(baseSpeed) <= MAX_BASE_WIND_SPEED &&
    typeof gustSpeed === "number" && Number.isFinite(gustSpeed) && isValidGustSpeed(model, baseSpeed, gustSpeed) &&
    typeof referenceY === "number" && Number.isFinite(referenceY) && referenceY >= 0 && referenceY <= height;
}

export function isGustV4Weather(value: unknown, height: number): value is GustV4Weather {
  return isLocalWeather(value, height) && value.model === "gust-v4";
}

export function isSameRoundGustV4Weather(
  value: unknown,
  roundWeather: GustV4Weather,
  height: number,
): value is GustV4Weather {
  return (
    isGustV4Weather(value, height) &&
    value.baseSpeed === roundWeather.baseSpeed &&
    value.referenceY === roundWeather.referenceY
  );
}
