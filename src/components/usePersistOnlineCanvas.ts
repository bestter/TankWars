import { clearParticipation, reportOnlinePersistenceFailure } from '../utils/onlineParticipation';
import { ROUND_HEIGHT, type RoundMap } from "../game/round/prepareRound";
import { isGustV4Weather, isSameRoundGustV4Weather, type LocalWeather } from "../game/wind";
import { useEffect, type MutableRefObject } from "react";
import type { GameEngine } from "../game/engine/GameEngine";
import type { GamePhase } from "../types/game";
import type { Player } from "../types/player";
import {
  clearOnlineSession,
  persistOnlineSession,
  type OnlineCanvasSnapshot,
} from "../utils/onlineSession";
import type {
  EarningsOverlayState,
  PendingFireIntent,
  ShopClientSessionState,
} from "./gameCanvasReducer";
import type { FireRejectedReason } from "../game/online/protocol";
import type { RoundResult } from "../types/game";

export function usePersistOnlineCanvas(opts: {
  readonly gameMode: "local" | "online";
  readonly freeWeapons: boolean;
  readonly freeAdvisor?: boolean;
  readonly advisorPreferences?: OnlineCanvasSnapshot["advisorPreferences"];
  readonly roomId?: string;
  readonly slot?: number;
  readonly token?: string;
  readonly localPlayerId?: string;
  readonly gamePhase: GamePhase;
  readonly currentManche: number;
  readonly uiPlayers: Player[];
  readonly shopPlayers: Player[];
  readonly currentShopIndex: number;
  readonly roundResult: RoundResult | null;
  readonly lastRoundOutcome: { isDraw: boolean; winner: Player | null } | null;
  readonly canvasWind: number;
  readonly canvasWeather?: LocalWeather;
  readonly initialPlayers?: Player[];
  readonly initialMap?: RoundMap;
  readonly initialCurrentPlayerIndex?: number;
  readonly earningsOverlay: EarningsOverlayState | null;
  readonly shopSession: ShopClientSessionState;
  readonly lastAppliedShopEpoch: number;
  readonly lastCompletedRoundNumber: number;
  readonly lastSeenShotId: number;
  readonly pendingFireIntent: PendingFireIntent | null;
  readonly fireRejection: FireRejectedReason | null;
  readonly engineRef: MutableRefObject<GameEngine | null>;
  readonly authoritySlotRef: MutableRefObject<number | null>;
  readonly authorityEpochRef: MutableRefObject<number>;
  readonly lastAppliedShotIdRef: MutableRefObject<number>;
  readonly lastAppliedZeusStrikeIdRef: MutableRefObject<number>;
}): void {
  const {
    gameMode,
    freeWeapons,
    freeAdvisor = true,
    advisorPreferences,
    roomId,
    slot,
    token,
    localPlayerId,
    gamePhase,
    currentManche,
    uiPlayers,
    shopPlayers,
    currentShopIndex,
    roundResult,
    lastRoundOutcome,
    canvasWind,
    canvasWeather,
    initialPlayers,
    initialMap,
    initialCurrentPlayerIndex,
    earningsOverlay,
    shopSession,
    lastAppliedShopEpoch,
    lastCompletedRoundNumber,
    lastSeenShotId,
    pendingFireIntent,
    fireRejection,
    engineRef,
    authoritySlotRef,
    authorityEpochRef,
    lastAppliedShotIdRef,
    lastAppliedZeusStrikeIdRef,
  } = opts;

  useEffect(() => {
    if (
      gameMode !== "online" ||
      !roomId ||
      slot == null ||
      !token ||
      !localPlayerId
    ) {
      return;
    }
    if (gamePhase === "GAME_OVER") {
      const combatCleared = clearOnlineSession();
      const lobbyCleared = clearParticipation();
      if (!combatCleared || !lobbyCleared) reportOnlinePersistenceFailure('online_storage_clear_failed');
      return;
    }
    const roster = uiPlayers.length > 0 ? uiPlayers : (initialPlayers ?? []);
    const engine = engineRef.current;
    if (roster.length < 2 || !engine) return;
    // A pending React render can describe the previous round. Keep the last
    // readable session until both the phase and the engine agree on the map.
    const resolvedInitialMap = engine.getInitialRoundMap() ?? initialMap;
    if (!resolvedInitialMap || !isGustV4Weather(resolvedInitialMap.weather, ROUND_HEIGHT)) return;
    const { roundNumber } = resolvedInitialMap;
    if (roundNumber !== currentManche && !(gamePhase !== "COMBAT" && roundNumber === currentManche - 1)) return;
    const candidateWeather = engine.getWeather();
    if (!isSameRoundGustV4Weather(candidateWeather, resolvedInitialMap.weather, ROUND_HEIGHT)) return;

    const persisted = persistOnlineSession({
      meta: {
        roomId,
        freeWeapons,
        freeAdvisor,
        localPlayerId,
        slot,
        token,
        initialMap: resolvedInitialMap,
        initialCurrentPlayerIndex,
      },
      players: roster,
      canvas: {
        advisorPreferences,
        map: engine.getCombatMap(roundNumber),
        gamePhase,
        currentManche,
        uiPlayers: roster,
        shopPlayers,
        currentShopIndex,
        roundResult,
        lastRoundOutcome,
        wind: 0,
        weather: { ...candidateWeather },
        authoritySlot: authoritySlotRef.current,
        authorityEpoch: authorityEpochRef.current,
        lastAppliedShotId: lastAppliedShotIdRef.current,
        lastAppliedZeusStrikeId: lastAppliedZeusStrikeIdRef.current,
        roundEarningsByPlayer:
          engine.getRoundEarningsByPlayer() ??
          roundResult?.earningsByPlayer ??
          {},
        earningsOverlay,
        shopSession,
        lastAppliedShopEpoch,
        lastCompletedRoundNumber,
        lastSeenShotId,
        pendingFireIntent,
        fireRejection,
      },
    });
    if (persisted) {
      if (!clearParticipation()) reportOnlinePersistenceFailure('online_storage_clear_failed');
    } else reportOnlinePersistenceFailure('online_restore_unavailable');
  }, [
    gameMode,
    freeWeapons,
    freeAdvisor,
    advisorPreferences,
    roomId,
    slot,
    token,
    localPlayerId,
    gamePhase,
    currentManche,
    uiPlayers,
    shopPlayers,
    currentShopIndex,
    roundResult,
    lastRoundOutcome,
    canvasWind,
    canvasWeather,
    initialPlayers,
    initialMap,
    initialCurrentPlayerIndex,
    earningsOverlay,
    shopSession,
    lastAppliedShopEpoch,
    lastCompletedRoundNumber,
    lastSeenShotId,
    pendingFireIntent,
    fireRejection,
    engineRef,
    authoritySlotRef,
    authorityEpochRef,
    lastAppliedShotIdRef,
    lastAppliedZeusStrikeIdRef,
  ]);
}
