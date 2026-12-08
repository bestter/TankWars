import { memo, useId } from "react";
import { useTranslation } from "react-i18next";
import {
  formatStatusNumber,
  playerStatusProfileKey,
  visibleStatusWeapons,
  type PlayerStatusCard,
} from "./playerStatus";
import { WEAPON_I18N_KEYS, weaponShortLabel } from "./weaponShortLabel";
import { getAccessibleTankTextColor } from "./accessibleColor";

export interface PlayerStatusListProps {
  readonly players: readonly PlayerStatusCard[];
  readonly currentPlayerId: string;
  readonly gameMode: "local" | "online";
  readonly lockedTargetId?: string;
  readonly lockDisabled?: boolean;
  readonly onToggleLock?: (playerId: string) => void;
}

export const PlayerStatusList = memo(function PlayerStatusList({
  players,
  currentPlayerId,
  gameMode,
  lockedTargetId,
  lockDisabled = false,
  onToggleLock,
}: PlayerStatusListProps) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const language = i18n.resolvedLanguage ?? i18n.language ?? "fr";

  return (
    <section className="player-status" aria-labelledby={titleId}>
      <h2 id={titleId} className="player-status-title">
        {t("player_status_title")}
      </h2>
      <ul className="player-status-list" role="list">
        {players.map((player) => {
          const current = player.id === currentPlayerId;
          const weapons = visibleStatusWeapons(player.inventory);
          return (
            <li
              key={player.id}
              className="player-status-card"
              style={{ borderColor: current ? player.color : "#555555" }}
            >
              <div className="player-status-head">
                <span
                  className="player-status-swatch"
                  aria-hidden="true"
                  style={{ backgroundColor: player.color }}
                />
                <span className="player-status-name" style={{ color: getAccessibleTankTextColor(player.color) }}>
                  {player.name}
                </span>
                <span className="player-status-profile">{t(playerStatusProfileKey(player))}</span>
                {current && <span className="player-status-you">{t("player_status_you")}</span>}
              </div>
              <p className="player-status-meters">
                <span>
                  {t("player_status_health", {
                    current: formatStatusNumber(player.health, language, "current", "health"),
                    max: formatStatusNumber(player.maxHealth, language, "max", "health"),
                  })}
                </span>
                <span>
                  {t("player_status_shield", {
                    current: formatStatusNumber(player.shield, language, "current", "shield"),
                    max: formatStatusNumber(player.maxShield, language, "max", "shield"),
                  })}
                </span>
              </p>
              <div className="player-status-weapons">
                {weapons.map((weapon) => {
                  const quantity = weapon.quantity === null ? "∞" : String(weapon.quantity);
                  return (
                    <span key={weapon.id} className="player-status-chip">
                      <span aria-hidden="true">{weaponShortLabel(weapon.id)}:{quantity}</span>
                      <span className="visually-hidden">{t(WEAPON_I18N_KEYS[weapon.id])} {quantity}</span>
                    </span>
                  );
                })}
              </div>
              {!current && (gameMode !== "online" || onToggleLock) && (
                <button
                  type="button"
                  className="player-status-lock"
                  data-lock-target={player.id}
                  disabled={lockDisabled}
                  aria-pressed={player.id === lockedTargetId}
                  aria-label={t(player.id === lockedTargetId ? "player_status_locked_name" : "player_status_lock_name", { name: player.name })}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onToggleLock?.(player.id);
                  }}
                >
                  {t(player.id === lockedTargetId ? "player_status_locked" : "player_status_lock")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
});
