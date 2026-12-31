import { memo, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { CurrentTurnInfo } from "../game/engine/TurnManager";
import { formatWindDisplay, type LocalWeatherModel } from "../game/wind";
import { getWindDirectionKey } from "./windI18n";
import { gustHudLabel, isGustActive, readGust } from "./gustReading";

export interface CombatStatusAnnouncerProps {
  readonly gameMode?: "local" | "online";
  readonly round: number;
  readonly turnInfo: CurrentTurnInfo | null;
  readonly wind: number;
  /** Signed gust speed; omitted for historical scalar wind. */
  readonly gustSpeed?: number;
  /**
   * Weather model. gust-v4 announces only the speed band and states calm air;
   * historical models (or an omitted model) keep the exact « Bourrasque max. » reading.
   */
  readonly weatherModel?: LocalWeatherModel;
}

interface TurnTracking {
  round: number;
  turn: number;
  playerId: string;
  hasAnnouncedResolving: boolean;
  hasAnnouncedFalling: boolean;
  hadActiveGust: boolean;
  skippedOnlineTurn: boolean;
}

function areAnnouncerPropsEqual(
  prev: CombatStatusAnnouncerProps,
  next: CombatStatusAnnouncerProps,
): boolean {
  if (prev.gameMode !== next.gameMode || prev.round !== next.round ||
    prev.wind !== next.wind || prev.gustSpeed !== next.gustSpeed ||
    prev.weatherModel !== next.weatherModel) return false;
  const a = prev.turnInfo;
  const b = next.turnInfo;
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.turn === b.turn &&
    a.playerId === b.playerId &&
    a.playerName === b.playerName &&
    a.isHuman === b.isHuman &&
    a.isInputLocked === b.isInputLocked &&
    a.isResolving === b.isResolving &&
    a.tanksAreFalling === b.tanksAreFalling &&
    a.isCatchUp === b.isCatchUp &&
    a.isSpecialTurn === b.isSpecialTurn &&
    a.isAwaitingServerTurn === b.isAwaitingServerTurn
  );
}

export const CombatStatusAnnouncer = memo(function CombatStatusAnnouncer({
  gameMode,
  round,
  turnInfo,
  wind,
  gustSpeed,
  weatherModel,
}: CombatStatusAnnouncerProps) {
  const { t } = useTranslation();
  const regionRef = useRef<HTMLDivElement>(null);
  const trackingRef = useRef<TurnTracking | null>(null);

  const hasTurnInfo = turnInfo !== null;
  const turn = turnInfo?.turn ?? 0;
  const playerId = turnInfo?.playerId ?? "";
  const playerName = turnInfo?.playerName ?? "";
  const isHuman = turnInfo?.isHuman ?? true;
  const isInputLocked = turnInfo?.isInputLocked ?? false;
  const isResolvingProp = turnInfo?.isResolving;
  const tanksAreFalling = turnInfo?.tanksAreFalling ?? false;
  const isCatchUp = turnInfo?.isCatchUp ?? false;
  const isSpecialTurn = turnInfo?.isSpecialTurn ?? false;
  const isAwaitingServerTurn = turnInfo?.isAwaitingServerTurn ?? false;

  useEffect(() => {
    return () => {
      trackingRef.current = null;
    };
  }, []);

  useEffect(() => {
    const el = regionRef.current;
    if (!el) return;

    if (!hasTurnInfo || isCatchUp) {
      trackingRef.current = null;
      el.textContent = "";
      return;
    }

    if (isAwaitingServerTurn) {
      // Keep the last announced gust to detect a transition to calm once the server advances.
      el.textContent = "";
      return;
    }

    const currentTracking = trackingRef.current;
    const isNewTurn =
      !currentTracking ||
      currentTracking.skippedOnlineTurn ||
      currentTracking.round !== round ||
      currentTracking.turn !== turn ||
      currentTracking.playerId !== playerId;

    // A queued LIVE_REMOTE shot can reach the HUD already resolving, outside catch-up.
    // Zeus can also strike before the queue applies the next cycle's weather; the
    // appointment has its own live region. Keep the last spoken gust, even if the
    // queue returns to the same player and turn.
    if (gameMode === "online" && (isSpecialTurn || (isNewTurn && isResolvingProp))) {
      if (currentTracking) currentTracking.skippedOnlineTurn = true;
      el.textContent = "";
      return;
    }

    if (isNewTurn) {
      const windInfo = formatWindDisplay(wind);
      let announcement: string;
      let hadActiveGust = false;

      if (gustSpeed !== undefined) {
        const gust = readGust(weatherModel, gustSpeed);
        const gustIsActive = isGustActive(gust);
        const gustEnded =
          !gustIsActive &&
          currentTracking !== null &&
          currentTracking.round === round &&
          turn >= currentTracking.turn &&
          currentTracking.hadActiveGust;
        hadActiveGust = gustIsActive;
        const base = t("wind_base_label", { label: t(getWindDirectionKey(windInfo)), strength: windInfo.strength });
        // gust-v4 also states calm air; historical models stay silent once the end was announced.
        const gustPart = gustIsActive
          ? gustHudLabel(gust, t)
          : gustEnded
            ? t("combat_status_gust_ended")
            : gust.kind === "calm"
              ? gustHudLabel(gust, t)
              : "";
        announcement = [
          t("combat_status_turn_player", { turn, player: playerName }),
          base,
          gustPart,
        ]
          .filter(Boolean)
          .join(". ");
      } else if (windInfo.direction === "CALM") {
        announcement = t("combat_status_turn_calm", {
          turn,
          player: playerName,
        });
      } else {
        announcement = t("combat_status_turn_wind", {
          turn,
          player: playerName,
          direction: t(getWindDirectionKey(windInfo)),
          strength: windInfo.strength,
        });
      }

      trackingRef.current = {
        round,
        turn,
        playerId,
        hasAnnouncedResolving: false,
        hasAnnouncedFalling: false,
        hadActiveGust,
        skippedOnlineTurn: false,
      };
      el.textContent = announcement;
      return;
    }

    // Même tour : gestion des transitions de tir et de chute
    const isResolving = isResolvingProp ?? (isHuman && isInputLocked);
    if (tanksAreFalling) {
      if (!currentTracking.hasAnnouncedFalling) {
        currentTracking.hasAnnouncedFalling = true;
        currentTracking.hasAnnouncedResolving = true;
        el.textContent = t("combat_status_falling");
      }
    } else if (isResolving) {
      if (!currentTracking.hasAnnouncedResolving) {
        currentTracking.hasAnnouncedResolving = true;
        el.textContent = t("combat_status_resolving");
      }
    }
  }, [
    gameMode,
    round,
    hasTurnInfo,
    turn,
    playerId,
    playerName,
    isHuman,
    isInputLocked,
    isResolvingProp,
    tanksAreFalling,
    isCatchUp,
    isSpecialTurn,
    isAwaitingServerTurn,
    wind,
    gustSpeed,
    weatherModel,
    t,
  ]);

  return (
    <div ref={regionRef} role="status" aria-live="polite" className="visually-hidden" />
  );
}, areAnnouncerPropsEqual);
