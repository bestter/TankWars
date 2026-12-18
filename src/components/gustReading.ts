import type { TFunction } from "i18next";
import { formatWindDisplay, gustV4Band, type GustV4Band, type LocalWeatherModel, type WindDisplay } from "../game/wind";
import { getWindDirectionKey } from "./windI18n";

/**
 * What the HUD, the gust banner and the screen-reader announcer may say about a gust.
 *
 * - `exact`: historical models (quadratic-v1, apex-gust-v1..v3) keep their rounded exact speed,
 *   including calm air (direction CALM, strength 0).
 * - `band` / `calm`: gust-v4 only reveals the direction and the speed band; the exact signed
 *   speed stays in the engine, the AI and the advisor.
 */
export type GustReading =
  | { readonly kind: "exact"; readonly display: WindDisplay }
  | { readonly kind: "band"; readonly direction: Pick<WindDisplay, "direction" | "arrow" | "label">; readonly band: GustV4Band }
  | { readonly kind: "calm"; readonly direction: Pick<WindDisplay, "direction" | "arrow" | "label"> };

const CALM_DIRECTION = formatWindDisplay(0);

/** Reads a gust for display; an unknown model (`undefined`) keeps the historical exact reading. */
export function readGust(model: LocalWeatherModel | undefined, gustSpeed: number): GustReading {
  if (model !== "gust-v4") return { kind: "exact", display: formatWindDisplay(gustSpeed) };
  // Validated gust-v4 weather is 0 or an integer in a band, so `null` only means calm air.
  const band = gustV4Band(gustSpeed);
  if (!band) return { kind: "calm", direction: pickDirection(CALM_DIRECTION) };
  return { kind: "band", direction: pickDirection(formatWindDisplay(gustSpeed)), band };
}

/** True when the reading describes an active gust (a nonzero direction). */
export function isGustActive(reading: GustReading): boolean {
  return reading.kind === "band" || (reading.kind === "exact" && reading.display.direction !== "CALM");
}

/** Direction fields shared by every reading, for arrows and localized direction labels. */
export function gustDirection(reading: GustReading): Pick<WindDisplay, "direction" | "arrow" | "label"> {
  return reading.kind === "exact" ? pickDirection(reading.display) : reading.direction;
}

function pickDirection({ direction, arrow, label }: WindDisplay): Pick<WindDisplay, "direction" | "arrow" | "label"> {
  return { direction, arrow, label };
}

/** HUD and screen-reader wording: « Bourrasque EST, 75–149 px/s » or the historical « Bourrasque max. EST, 22 px/s ». */
export function gustHudLabel(reading: GustReading, t: TFunction): string {
  const direction = t(getWindDirectionKey(gustDirection(reading)));
  switch (reading.kind) {
    case "exact": return t("wind_gust_max", { direction, strength: reading.display.strength });
    case "band": return t("wind_gust_range", { direction, min: reading.band.min, max: reading.band.max });
    case "calm": return t("wind_gust_calm", { direction });
  }
}

/** Temporary banner wording: « BOURRASQUE : EST 75–149 px/s » or « BOURRASQUE : CALME (0 px/s) ». */
export function gustBannerLabel(reading: GustReading, t: TFunction): string {
  const direction = t(getWindDirectionKey(gustDirection(reading)));
  if (reading.kind === "band") {
    return t("gust_announcement_range", { direction, min: reading.band.min, max: reading.band.max });
  }
  return reading.kind === "exact" && isGustActive(reading)
    ? t("gust_announcement_active", { direction, strength: reading.display.strength })
    : t("gust_announcement_calm", { direction });
}
