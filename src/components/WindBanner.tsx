import { useTranslation } from "react-i18next";
import { formatWindDisplay, MAX_BASE_WIND_SPEED, WIND_ACCEL_MAX, type LocalWeather } from "../game/wind";
import { VGA_PALETTE } from "../types/game";
import { getWindDirectionKey } from "./windI18n";

export interface WindBannerProps {
  windForce: number;
  weather?: LocalWeather;
}

function getGaugeColor(fill: number) {
  if (fill > 36 / WIND_ACCEL_MAX) return VGA_PALETTE.RED;
  if (fill > 20 / WIND_ACCEL_MAX) return VGA_PALETTE.YELLOW;
  return VGA_PALETTE.GREEN;
}

export function WindBanner({ windForce, weather }: WindBannerProps) {
  const { t } = useTranslation();
  const info = formatWindDisplay(weather?.baseSpeed ?? windForce);
  const gust = formatWindDisplay(weather?.gustSpeed ?? 0);
  const gustLabel = gust.direction === "CALM" ? "" :
    t("wind_gust_max", { direction: t(getWindDirectionKey(gust)), strength: gust.strength });
  const directionLabel = t(getWindDirectionKey(info));
  const barMax = weather ? MAX_BASE_WIND_SPEED : WIND_ACCEL_MAX;
  const fill =
    info.direction === "CALM" ? 0 : Math.min(1, info.strength / barMax);
  const barWidth = Math.round(fill * 120);

  return (
    <div
      role="group"
      aria-label={weather
        ? [t("wind_base_label", { label: directionLabel, strength: info.strength }), gustLabel].filter(Boolean).join(". ")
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
      {info.direction !== "CALM" && (
        <>
          <span style={{ color: VGA_PALETTE.GREEN }}>{info.strength}{weather && " px/s"}</span>
          <div
            aria-hidden="true"
            className="wind-banner-gauge"
            style={{
              width: 120,
              height: 8,
              background: VGA_PALETTE.DARK_GRAY,
              border: `1px solid ${VGA_PALETTE.GRAY}`,
            }}
          >
            <div
              className="wind-banner-gauge-fill"
              style={{
                width: barWidth,
                height: "100%",
                background: getGaugeColor(fill),
              }}
            />
          </div>
        </>
      )}
      {info.direction === "CALM" && !weather && (
        <span style={{ color: VGA_PALETTE.GRAY, fontSize: 12 }}>{t("wind_no_drift")}</span>
      )}
      {gustLabel && <span style={{ color: VGA_PALETTE.YELLOW }}>{gustLabel}</span>}
    </div>
  );
}
