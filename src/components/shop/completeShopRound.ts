import type { Dispatch, MutableRefObject } from "react";
import { prepareScenarioRound } from "../../game/endurance/scenario";
import type { EnduranceSession } from "../../game/endurance/session";
import type { GameEngine } from "../../game/engine/GameEngine";
import type { RoundMap } from "../../game/round/prepareRound";
import { setRNG, createSeededRNG, seedFromRoomRound } from "../../utils/random";
import { trackEvent } from "../../utils/analytics";
import type { GamePhase } from "../../types/game";
import type { Player } from "../../types/player";
import type { InitialPlayerCount } from "../../game/entities/ai/aiShopHelper";
import type { ShopEnterMessage } from "../../game/online/protocol";
import { normalizeRosterAtShopOpen } from "../../game/shop/shopTransaction";
import { replenishRosterFreeWeapons } from "../../game/shop/freeWeapons";
import {
  INITIAL_STATE,
  type GameCanvasAction,
  type ShopClientSessionState,
} from "../gameCanvasReducer";
import {
  processNextShopperIfAI,
  type LocalHotseatShopHost,
} from "./localHotseatShop";

export interface CompleteShopRoundHost {
  readonly endurance?: EnduranceSession;
  readonly gameMode: "local" | "online";
  readonly freeAdvisor?: boolean;
  readonly advisorWallet?: { tokens: number; purchasedThisVisit: number };
  readonly initialPlayerCount: InitialPlayerCount;
  readonly roomId?: string;
  readonly localPlayerId?: string;
  readonly engineRef: MutableRefObject<GameEngine | null>;
  readonly shopFinishingRef: MutableRefObject<boolean>;
  readonly lastAppliedShopEpochRef: MutableRefObject<number>;
  readonly lastCompletedRoundNumberRef: MutableRefObject<number>;
  readonly gamePhaseRef: MutableRefObject<GamePhase>;
  readonly shopPlayersRef: MutableRefObject<Player[]>;
  readonly pendingShopFinishRef: MutableRefObject<{
    players: Player[];
    shopEpoch: number;
    nextRoundNumber: number;
    map: RoundMap;
  } | null>;
  readonly localShopDoneRef: MutableRefObject<boolean>;
  readonly currentMancheRef: MutableRefObject<number>;
  readonly currentShopIndexRef: MutableRefObject<number>;
  readonly shopSessionRef: MutableRefObject<ShopClientSessionState>;
  readonly shopAiTimeoutRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  readonly dispatch: Dispatch<GameCanvasAction>;
  readonly clearShopAiTimeout: () => void;
  readonly clearCelebrationTimer: () => void;
  readonly setLocalShopDone: (done: boolean) => void;
  readonly sendCombatMessage: (message: object) => void;
}

export function hotseatHostFrom(
  host: CompleteShopRoundHost,
): LocalHotseatShopHost {
  return {
    endurance: host.endurance,
    gameMode: host.gameMode,
    initialPlayerCount: host.initialPlayerCount,
    engineRef: host.engineRef,
    shopPlayersRef: host.shopPlayersRef,
    currentShopIndexRef: host.currentShopIndexRef,
    shopSessionRef: host.shopSessionRef,
    shopFinishingRef: host.shopFinishingRef,
    gamePhaseRef: host.gamePhaseRef,
    shopAiTimeoutRef: host.shopAiTimeoutRef,
    dispatch: host.dispatch,
    clearShopAiTimeout: host.clearShopAiTimeout,
    finishShopPhase: () => {
      finishShopPhase(host);
    },
  };
}

export function endMatchFromShop(
  host: CompleteShopRoundHost,
  engine: GameEngine,
  survivors: Player[],
): void {
  host.clearShopAiTimeout();
  host.shopFinishingRef.current = true;
  engine.getTurnManager().pauseForInterRound();

  let matchWinner: Player | null = null;
  if (survivors.length === 1) {
    const winner = engine.getTankManager().getWinner();
    if (winner) {
      engine.declareMatchWinner(winner);
      matchWinner = winner;
    }
  } else if (!engine.isGameOver()) {
    engine.declareMatchDraw();
  }

  host.dispatch({ type: "END_MATCH_FROM_SHOP", winner: matchWinner });

  const winnerType = matchWinner
    ? matchWinner.isHuman
      ? "human"
      : "ai"
    : "draw";
  const winnerProfile =
    matchWinner && !matchWinner.isHuman
      ? (matchWinner.aiProfile ?? "v1-random")
      : undefined;

  trackEvent("game_over", {
    winnerId: matchWinner ? matchWinner.id : null,
    winnerType,
    winnerProfile,
    totalRounds: host.currentMancheRef.current,
  });

  setTimeout(
    () => host.dispatch({ type: "SHOW_NEW_GAME_BUTTON", show: true }),
    7000,
  );
  host.shopFinishingRef.current = false;
}

export function finishShopPhase(
  host: CompleteShopRoundHost,
  finalPlayers?: Player[],
  shopEpoch?: number,
  nextRoundNumber?: number,
  map?: RoundMap,
): void {
  if (host.shopFinishingRef.current) return;
  if (
    shopEpoch !== undefined &&
    shopEpoch <= host.lastAppliedShopEpochRef.current
  ) {
    return;
  }
  if (
    host.gamePhaseRef.current === "COMBAT" &&
    host.shopPlayersRef.current.length === 0
  ) {
    return;
  }

  const engine = host.engineRef.current;
  if (!engine) return;

  host.shopFinishingRef.current = true;
  host.clearShopAiTimeout();
  const tm = engine.getTurnManager();
  const roster = finalPlayers ?? [...engine.getTankManager().getPlayers()];
  if (roster.length < 2) {
    host.shopFinishingRef.current = false;
    endMatchFromShop(host, engine, [...roster]);
    return;
  }
  const phaseBeforeRound = host.gamePhaseRef.current;
  let combatPhaseOpen = false;
  const targetRoundNumber = nextRoundNumber ?? host.currentMancheRef.current;
  try {
    if (host.endurance && !host.endurance.beginRound(targetRoundNumber, true)) { host.shopFinishingRef.current = false; return; }
    if (host.gameMode === "online" && !map) throw new Error("INVALID_ROUND_MAP");
    // startNextRound publie le HUD du tour 1 avant la fin de cette fonction.
    host.gamePhaseRef.current = "COMBAT";
    combatPhaseOpen = true;
    const scenario = host.endurance?.session.config.scenario;
    const prepared = scenario ? prepareScenarioRound(scenario, roster, targetRoundNumber) : null;
    if (!engine.startNextRound(prepared?.map ?? map, prepared?.players ?? finalPlayers, targetRoundNumber)) {
      host.endurance?.cancelRoundPreparation();
      host.gamePhaseRef.current = phaseBeforeRound;
      combatPhaseOpen = false;
      host.shopFinishingRef.current = false;
      return;
    }
  } catch (error) {
    host.endurance?.cancelRoundPreparation();
    if (combatPhaseOpen) host.gamePhaseRef.current = phaseBeforeRound;
    console.error("[Shop] Round preparation failed", error);
    host.endurance?.incident("exception", "ROUND_PREPARATION_FAILED", 0, String(error));
    tm.pauseForInterRound();
    host.shopFinishingRef.current = false;
    host.dispatch({ type: "SET_ROUND_PREPARATION_ERROR", reason: "EXHAUSTED" });
    return;
  }
  host.endurance?.confirmRoundPreparation();
  host.dispatch({ type: "SET_ROUND_PREPARATION_ERROR", reason: null });
  host.pendingShopFinishRef.current = null;
  host.localShopDoneRef.current = false;
  host.setLocalShopDone(false);
  if (nextRoundNumber !== undefined) host.currentMancheRef.current = nextRoundNumber;
  engine.setRoundNumber(host.currentMancheRef.current);

  if (host.gameMode === "online" && host.roomId && map) {
    setRNG(createSeededRNG(seedFromRoomRound(host.roomId, map.roundNumber)));
  }

  tm.resumeForCombat();
  if (host.gameMode === "online") tm.syncTurn(0);
  tm.publishHud();

  const nextPlayers = [...engine.getTankManager().getPlayers()];
  const completedShopEpoch =
    shopEpoch ??
    (host.gameMode !== "online"
      ? (host.shopSessionRef.current.epoch ?? undefined)
      : undefined);
  if (completedShopEpoch !== undefined) {
    host.lastAppliedShopEpochRef.current = Math.max(
      host.lastAppliedShopEpochRef.current,
      completedShopEpoch,
    );
  }
  host.dispatch({
    type: "FINISH_SHOP",
    uiPlayers: nextPlayers,
    shopEpoch: completedShopEpoch,
    nextRoundNumber,
  });
  host.gamePhaseRef.current = "COMBAT";
  host.shopPlayersRef.current = [];
  host.currentShopIndexRef.current = 0;

  host.clearCelebrationTimer();
  host.shopFinishingRef.current = false;
}

export function advanceToNextRoundDirect(host: CompleteShopRoundHost): void {
  if (host.shopFinishingRef.current) return;
  const engine = host.engineRef.current;
  if (!engine) return;

  host.shopFinishingRef.current = true;
  host.clearShopAiTimeout();
  const tm = engine.getTurnManager();
  const rawRoster = [...engine.getTankManager().getPlayers()];
  if (rawRoster.length < 2) {
    host.shopFinishingRef.current = false;
    endMatchFromShop(host, engine, rawRoster);
    return;
  }

  const replenished = replenishRosterFreeWeapons(
    rawRoster,
    host.initialPlayerCount,
  );
  engine.getTankManager().setPlayers(replenished);

  const nextRoundNumber = host.currentMancheRef.current;
  const phaseBeforeRound = host.gamePhaseRef.current;
  let combatPhaseOpen = false;
  try {
    if (host.endurance && !host.endurance.beginRound(nextRoundNumber, true)) {
      host.shopFinishingRef.current = false;
      return;
    }
    // Le résumé est encore la phase React au moment du premier HUD de manche.
    host.gamePhaseRef.current = "COMBAT";
    combatPhaseOpen = true;
    const scenario = host.endurance?.session.config.scenario;
    const prepared = scenario ? prepareScenarioRound(scenario, replenished, nextRoundNumber) : null;
    if (!engine.startNextRound(prepared?.map, prepared?.players ?? replenished, nextRoundNumber)) {
      host.endurance?.cancelRoundPreparation();
      host.gamePhaseRef.current = phaseBeforeRound;
      combatPhaseOpen = false;
      host.shopFinishingRef.current = false;
      return;
    }
  } catch (error) {
    host.endurance?.cancelRoundPreparation();
    if (combatPhaseOpen) host.gamePhaseRef.current = phaseBeforeRound;
    console.error("[Game] Free weapons round preparation failed", error);
    host.endurance?.incident(
      "exception",
      "ROUND_PREPARATION_FAILED",
      0,
      String(error),
    );
    tm.pauseForInterRound();
    host.shopFinishingRef.current = false;
    host.dispatch({ type: "SET_ROUND_PREPARATION_ERROR", reason: "EXHAUSTED" });
    return;
  }

  host.endurance?.confirmRoundPreparation();
  host.dispatch({ type: "SET_ROUND_PREPARATION_ERROR", reason: null });
  host.pendingShopFinishRef.current = null;
  host.localShopDoneRef.current = false;
  host.setLocalShopDone(false);
  engine.setRoundNumber(nextRoundNumber);

  tm.resumeForCombat();
  tm.publishHud();

  const nextPlayers = [...engine.getTankManager().getPlayers()];
  host.dispatch({
    type: "ADVANCE_ROUND_FREE_WEAPONS",
    uiPlayers: nextPlayers,
    nextRoundNumber,
  });
  host.gamePhaseRef.current = "COMBAT";
  host.shopPlayersRef.current = [];
  host.currentShopIndexRef.current = 0;

  host.clearCelebrationTimer();
  host.shopFinishingRef.current = false;
}

export function startShopPhase(host: CompleteShopRoundHost): void {
  if (host.endurance && !host.endurance.ready) return;
  host.endurance?.setPhase("SHOP");
  const engine = host.engineRef.current;
  if (!engine) return;

  host.clearShopAiTimeout();
  host.shopFinishingRef.current = false;
  host.localShopDoneRef.current = false;
  host.setLocalShopDone(false);
  engine.getTurnManager().pauseForInterRound();

  let roster = [...engine.getTankManager().getPlayers()];
  if (roster.length < 2) {
    endMatchFromShop(host, engine, roster);
    return;
  }

  const completedRoundNumber =
    host.gameMode === "online"
      ? host.lastCompletedRoundNumberRef.current
      : Math.max(1, host.currentMancheRef.current - 1);

  if (host.gameMode !== "online") {
    roster = normalizeRosterAtShopOpen(roster);
    engine.getTankManager().setPlayers(roster);
  }

  host.dispatch({
    type: "START_SHOP",
    roster,
    mode: host.gameMode,
    completedRoundNumber,
  });
  const nextShopEpoch =
    host.gameMode === "online" ? null : host.lastAppliedShopEpochRef.current + 1;
  host.shopSessionRef.current = {
    ...INITIAL_STATE.shopSession,
    epoch: nextShopEpoch,
    roundNumber: completedRoundNumber,
    authoritativeReceived: host.gameMode !== "online",
  };
  host.shopPlayersRef.current = roster;
  host.currentShopIndexRef.current = 0;
  host.gamePhaseRef.current = "SHOP";

  const pendingFinish = host.pendingShopFinishRef.current;
  if (pendingFinish !== null) {
    host.pendingShopFinishRef.current = null;
    finishShopPhase(
      host,
      pendingFinish.players,
      pendingFinish.shopEpoch,
      pendingFinish.nextRoundNumber,
      pendingFinish.map,
    );
    return;
  }

  if (host.gameMode === "online") {
    const message: ShopEnterMessage = {
      type: "SHOP_ENTER",
      roundNumber: completedRoundNumber,
    };
    host.sendCombatMessage(message);
    return;
  }

  if (!roster[0]?.isHuman) {
    host.shopAiTimeoutRef.current = setTimeout(() => {
      host.shopAiTimeoutRef.current = null;
      processNextShopperIfAI(hotseatHostFrom(host));
    }, 50);
  }
}

export function applyAuthoritativeShopFinish(
  host: CompleteShopRoundHost,
  finalPlayers: Player[],
  shopEpoch: number,
  nextRoundNumber: number,
  map: RoundMap,
): void {
  if (host.shopFinishingRef.current) return;
  if (shopEpoch <= host.lastAppliedShopEpochRef.current) return;

  const phase = host.gamePhaseRef.current;
  if (phase !== "SHOP") {
    host.lastCompletedRoundNumberRef.current = Math.max(
      host.lastCompletedRoundNumberRef.current,
      nextRoundNumber - 1,
    );
    host.currentMancheRef.current = Math.max(
      host.currentMancheRef.current,
      nextRoundNumber,
    );
    host.pendingShopFinishRef.current = {
      players: finalPlayers,
      shopEpoch,
      nextRoundNumber,
      map,
    };
    if (phase === "CELEBRATION") {
      host.clearCelebrationTimer();
      host.engineRef.current?.clearRoundCelebration();
    }
    if (phase === "COMBAT" || phase === "CELEBRATION") {
      host.dispatch({ type: "GO_TO_SUMMARY" });
      host.gamePhaseRef.current = "SUMMARY";
    }
    if (phase === "COMBAT" || phase === "CELEBRATION" || phase === "SUMMARY") {
      startShopPhase(host);
    }
    return;
  }
  finishShopPhase(host, finalPlayers, shopEpoch, nextRoundNumber, map);
}
