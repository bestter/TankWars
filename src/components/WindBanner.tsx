import { useTranslation } from "react-i18next";
import { APEX_GUST_V2_MAX_SPEED, formatWindDisplay, LEGACY_MAX_GUST_SPEED, MAX_BASE_WIND_SPEED, MAX_GUST_SPEED, WIND_ACCEL_MAX, type LocalWeather } from "../game/wind";
import { VGA_PALETTE } from "../types/game";
import { getWindDirectionKey } from "./windI18n";

export interface WindBannerProps {
  windForce: number;
  weather?: LocalWeather;
}

const GUST_GAUGE_MAX: Record<LocalWeather["model"], number> = {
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

function WindGauge({ strength, max, width }: { strength: number; max: number; width: number }) {
  const fill = Math.min(1, Math.abs(strength) / max);
  return (
    <span aria-hidden="true" className="wind-banner-gauge" style={{ width }}>
      <span className="wind-banner-gauge-fill" style={{ width: `${fill * 100}%`, background: getGaugeColor(fill) }} />
    </span>
  );
}

export function WindBanner({ windForce, weather }: WindBannerProps) {
  const { t } = useTranslation();
  const info = formatWindDisplay(weather?.baseSpeed ?? windForce);
  const gustSpeed = weather?.gustSpeed ?? 0;
  const gust = formatWindDisplay(gustSpeed);
  const gustLabel = t("wind_gust_max", { direction: t(getWindDirectionKey(gust)), strength: gust.strength });
  const directionLabel = t(getWindDirectionKey(info));
  const baseGauge = weather
    ? { strength: info.direction === "CALM" ? 0 : weather.baseSpeed, max: MAX_BASE_WIND_SPEED, width: 72 }
    : { strength: info.strength, max: WIND_ACCEL_MAX, width: 120 };

  return (
    <div
      role="group"
      aria-label={weather
        ? `${t("wind_base_label", { label: directionLabel, strength: info.strength })}. ${gustLabel}`
        : t("wind_aria_label", { label: directionLabel, strength: info.strength })}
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
          <WindGauge {...baseGauge} />
        </>
      )}
      {info.direction === "CALM" && !weather && (
        <span style={{ color: VGA_PALETTE.GRAY, fontSize: 12 }}>{t("wind_no_drift")}</span>
      )}
      {weather && (
        <span className="wind-banner-gust">
          <span className="wind-banner-gust-label">
            <span className="wind-banner-gust-arrow" aria-hidden="true">{gust.arrow}</span>
            <span>{gustLabel}</span>
          </span>
          <WindGauge
            strength={gust.direction === "CALM" ? 0 : gustSpeed}
            max={GUST_GAUGE_MAX[weather.model]}
            width={72}
          />
        </span>
      )}
    </div>
  );
}
