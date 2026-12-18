import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { APEX_GUST_V2_MAX_SPEED, formatWindDisplay, GUST_V4_BANDS, LEGACY_MAX_GUST_SPEED, MAX_BASE_WIND_SPEED, MAX_GUST_SPEED, WIND_ACCEL_MAX, type GustV4Band, type LocalWeather, type WindDisplay } from "../game/wind";
import { VGA_PALETTE } from "../types/game";
import { getWindDirectionKey } from "./windI18n";
import { gustDirection, gustHudLabel, readGust, type GustReading } from "./gustReading";

export interface WindBannerProps {
  windForce: number;
  weather?: LocalWeather;
}

/** Full-scale gauge speed of each historical model; gust-v4 uses discrete band steps instead. */
const GUST_GAUGE_MAX: Record<Exclude<LocalWeather["model"], "gust-v4">, number> = {
  "quadratic-v1": LEGACY_MAX_GUST_SPEED,
  "apex-gust-v1": LEGACY_MAX_GUST_SPEED,
  "apex-gust-v2": APEX_GUST_V2_MAX_SPEED,
  "apex-gust-v3": MAX_GUST_SPEED,
};

function getGaugeColor(fill: number) {
  if (fill > 36 / WIND_ACCEL_MAX) return VGA_PALETTE.RED;
  if (fill > 20 / WIND_ACCEL_MAX) return VGA_PALETTE.YELLOW;
  return VGA_PALETTE.GREEN;
}

interface GaugeProps {
  /** Fill ratio in [0, 1], which also selects the color. */
  readonly fill: number;
  /** Fill width in percent; defaults to `fill × 100`. */
  readonly percent?: number;
  /** Explicit bar color when discrete steps do not share the base-wind threshold scale. */
  readonly color?: string;
}

const GUST_V4_STEP_PERCENT = 100 / GUST_V4_BANDS.length;
const GUST_V4_LEVEL_COLOR: Record<GustV4Band["level"], string> = {
  1: VGA_PALETTE.GREEN,
  2: VGA_PALETTE.YELLOW,
  3: VGA_PALETTE.YELLOW,
  4: VGA_PALETTE.RED,
  5: VGA_PALETTE.RED,
};

/**
 * Gust gauge: five even steps (20 % … 100 %) for a gust-v4 band, so two speeds in the same band
 * render identically; historical models keep their continuous scale.
 */
function gustGauge(model: LocalWeather["model"], gustSpeed: number, reading: GustReading): GaugeProps {
  if (reading.kind === "band") {
    const percent = reading.band.level * GUST_V4_STEP_PERCENT;
    return { fill: percent / 100, percent, color: GUST_V4_LEVEL_COLOR[reading.band.level] };
  }
  if (reading.kind === "calm" || model === "gust-v4" || reading.display.direction === "CALM") return { fill: 0 };
  return { fill: Math.min(1, Math.abs(gustSpeed) / GUST_GAUGE_MAX[model]) };
}

function WindGauge({ fill, percent = fill * 100, color, width }: GaugeProps & { readonly width: number }) {
  return (
    <span aria-hidden="true" className="wind-banner-gauge" style={{ width }}>
      <span className="wind-banner-gauge-fill" style={{ width: `${percent}%`, background: color ?? getGaugeColor(fill) }} />
    </span>
  );
}

/** Base-wind gauge: local weather in px/s on a 72 px bar, numeric (online) wind on the historical 120 px bar. */
function baseGaugeProps(info: WindDisplay, weather: LocalWeather | undefined): GaugeProps & { readonly width: number } {
  if (!weather) return { fill: Math.min(1, Math.abs(info.strength) / WIND_ACCEL_MAX), width: 120 };
  return { fill: info.direction === "CALM" ? 0 : Math.min(1, Math.abs(weather.baseSpeed) / MAX_BASE_WIND_SPEED), width: 72 };
}

interface GustReadoutProps {
  readonly weather: LocalWeather;
  readonly reading: GustReading;
  /** Visible text, also appended to the banner's accessible name. */
  readonly label: string;
}

function describeGust(weather: LocalWeather, t: TFunction): GustReadoutProps {
  const reading = readGust(weather.model, weather.gustSpeed);
  return { weather, reading, label: gustHudLabel(reading, t) };
}

function GustReadout({ weather, reading, label }: GustReadoutProps) {
  return (
    <span className="wind-banner-gust">
      <span className="wind-banner-gust-label">
        <span className="wind-banner-gust-arrow" aria-hidden="true">{gustDirection(reading).arrow}</span>
        <span>{label}</span>
      </span>
      <WindGauge {...gustGauge(weather.model, weather.gustSpeed, reading)} width={72} />
    </span>
  );
}

export function WindBanner({ windForce, weather }: WindBannerProps) {
  const { t } = useTranslation();
  const info = formatWindDisplay(weather?.baseSpeed ?? windForce);
  const gust = weather && describeGust(weather, t);
  const directionLabel = t(getWindDirectionKey(info));
  const baseLabel = { label: directionLabel, strength: info.strength };

  return (
    <div
      role="group"
      aria-label={gust ? `${t("wind_base_label", baseLabel)}. ${gust.label}` : t("wind_aria_label", baseLabel)}
      className="wind-banner"
    >
      <span style={{ color: VGA_PALETTE.CYAN }}>{t(weather ? "wind_base_title" : "wind_title")}</span>
      <span
        aria-hidden="true"
        style={{
          color:
            info.direction === "CALM" ? VGA_PALETTE.GRAY : VGA_PALETTE.YELLOW,
          minWidth: 28,
          fontSize: 18,
          lineHeight: 1,
        }}
      >
        {info.arrow}
      </span>
      <span style={{ color: VGA_PALETTE.WHITE }}>{directionLabel}</span>
      {(weather || info.direction !== "CALM") && (
        <>
          <span style={{ color: VGA_PALETTE.GREEN }}>{info.strength}{weather && " px/s"}</span>
          <WindGauge {...baseGaugeProps(info, weather)} />
        </>
      )}
      {info.direction === "CALM" && !weather && (
        <span style={{ color: VGA_PALETTE.GRAY, fontSize: 12 }}>{t("wind_no_drift")}</span>
      )}
      {gust && <GustReadout {...gust} />}
    </div>
  );
}
