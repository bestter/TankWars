import { CombatCatchUpAssembler, isCombatEvent, validatedCombatSuffix, type CombatEvent, type CombatSnapshot } from "../../game/online/combatCatchUp";
import { MAX_COMBAT_MESSAGE_BYTES, MAX_COMBAT_TEXT_MESSAGE_LENGTH, utf8Bytes } from "../../game/online/combatTransport";
import { earningsPlayers } from "../../game/online/earningsValidation";
import { hasSameTankSeats } from "../../game/tankColors";
import { randomUUID } from "../../utils/randomUUID";
import { createSeededRNG, seedFromRoomRound, setRNG } from "../../utils/random";
import { ROUND_HEIGHT, type RoundMap } from "../../game/round/prepareRound";
import { isGustV4Weather, isSameRoundGustV4Weather, type GustV4Weather } from "../../game/wind";
import type { Dispatch, MutableRefObject } from "react";
import type { GameEngine, ResolvedShotPreview } from "../../game/engine/GameEngine";
import type { FireCommand, GamePhase, RoundResult } from "../../types/game";
import type { Player } from "../../types/player";
import { ALL_WEAPON_IDS, type WeaponId } from "../../types/weapon";
import { AuthoritativeShotQueue } from "../../game/online/authoritativeShotQueue";
import {
  DeferredTransitionBuffer,
  type DeferredAuthoritativeTransition,
} from "../../game/online/deferredTransitions";
import {
  flushDeferredTransitions,
  scheduleDeferredTransition,
} from "../../game/online/flushDeferredTransitions";
import {
  isStrictOnlineMessage,
  ONLINE_PROTOCOL_VERSION,
  PROTOCOL_MISMATCH_CLOSE_CODE,
  type ClientFireMessage,
  type FireRejectedMessage,
  type FreeRoundStartMessage,
  type RequestGameStartMessage,
  type RoundEndMessage,
  type RoundReadyStateMessage,
  type ShopBuySellMessage,
  type ShopEnterMessage,
  type ShopFinishMessage,
  type ShopReadyMessage,
  type ShopStateMessage,
  type ShotEarningsAppliedMessage,
  type ShotEarningsMessage,
  type ShotMessage,
  type StateUpdateMessage,
  type StrictOnlineMessage,
  type ZeusStateMessage,
} from "../../game/online/protocol";
import { getOnlineWsBase } from "../../utils/onlineApi";
import type {
  EarningsOverlayState,
  GameCanvasAction,
  PendingFireIntent,
  ShopClientSessionState,
} from "../gameCanvasReducer";
import { dispatchCombatMessage } from "./combatMessageDispatch";
import type { OnlineAdvisorClient } from "../advisor/OnlineAdvisorClient";

let combatWsEffectGen = 0;
export const SHOP_ACTION_ACK_RETRY_MS = 5_000;
export const FREE_ROUND_READY_TIMEOUT_MS = 5_000;
export const MAX_BUFFERED_COMBAT_MESSAGES = 512;

function pushBounded<T>(buffer: T[], item: T): void {
  if (buffer.length >= MAX_BUFFERED_COMBAT_MESSAGES) {
    throw new Error("Combat buffer overflow");
  }
  buffer.push(item);
}

interface AuthoritativeEconomyPlayer {
  readonly id: string;
  readonly money: number;
  readonly inventory: Partial<Record<WeaponId, number>>;
  readonly currentWeapon: WeaponId;
}

export interface AttachOnlineCombatOptions {
  readonly advisor?: OnlineAdvisorClient;
  readonly refreshAdvisor?: () => void;
  readonly engine: GameEngine;
  readonly dispatch: Dispatch<GameCanvasAction>;
  readonly roomId: string;
  readonly freeWeapons?: boolean;
  readonly slot: number;
  readonly token: string;
  readonly incomingWs: WebSocket | null | undefined;
  readonly gameWsRef: MutableRefObject<WebSocket | null>;
  readonly protocolMismatchRef: MutableRefObject<boolean>;
  readonly authoritySlotRef: MutableRefObject<number | null>;
  readonly authorityEpochRef: MutableRefObject<number>;
  readonly lastAppliedShotIdRef: MutableRefObject<number>;
  readonly lastSeenShotIdRef: MutableRefObject<number>;
  readonly lastAppliedShopEpochRef: MutableRefObject<number>;
  readonly lastCompletedRoundNumberRef: MutableRefObject<number>;
  readonly currentMancheRef: MutableRefObject<number>;
  readonly gamePhaseRef: MutableRefObject<GamePhase>;
  readonly shopSessionRef: MutableRefObject<ShopClientSessionState>;
  readonly shopPlayersRef: MutableRefObject<Player[]>;
  readonly localShopDoneRef: MutableRefObject<boolean>;
  readonly pendingFireRef: MutableRefObject<PendingFireIntent | null>;
  readonly fireRejectionTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  readonly pendingShotPreviewsRef: MutableRefObject<Map<number, ResolvedShotPreview>>;
  readonly submitShotEarningsRef: MutableRefObject<(preview: ResolvedShotPreview) => void>;
  readonly roundEndFromNetworkRef: MutableRefObject<boolean>;
  readonly getDisplayedRoundResult?: () => RoundResult | null;
  readonly applyShopFinish: (
    players: Player[],
    shopEpoch: number,
    nextRoundNumber: number,
    map: RoundMap,
  ) => void;
  readonly clearCelebrationTimer: () => void;
  readonly announceOnlineGust?: (
    roundNumber: number,
    weatherCycle: number,
    weather: GustV4Weather,
  ) => void;
  readonly clearGustAnnouncement?: (reason?: "catch-up") => void;
  readonly setLocalShopDone: (done: boolean) => void;
  readonly buildOverlayAwards: (
    awards: ReadonlyArray<{ playerId: string; amount: number }>,
    roster: ReadonlyArray<Player>,
  ) => EarningsOverlayState["awards"];
}

export interface OnlineCombatHandle {
  readonly send: (message: object) => void;
  readonly confirmFreeRound: (roundNumber: number) => void;
  readonly detach: () => void;
  readonly activeServerShotId: () => number | null;
  readonly isReceivingCatchUp: () => boolean;
}

export function attachOnlineCombat(
  opts: AttachOnlineCombatOptions,
): OnlineCombatHandle {
  const {
    engine,
    dispatch,
    roomId,
    slot,
    token,
    incomingWs,
    gameWsRef,
    protocolMismatchRef,
  } = opts;
  const tm = engine.getTurnManager();
  const localSlotNum = Number(slot);
  const wsBase = getOnlineWsBase();
  const pendingMessages: string[] = [];
  const assembler = new CombatCatchUpAssembler();
  let snapshotPending: { snapshot: CombatSnapshot; activeShotPaid: boolean } | null = null;
  let latestEconomicRevision = -1;
  let roundOpeningRevision = -1;
  let reconstructionGeneration = 0;
  let deferredControl: unknown[] = [];
  let liveBuffered: (CombatEvent | ShotEarningsAppliedMessage | StateUpdateMessage | ZeusStateMessage)[] = [];
  let nextRound: { roundNumber: number; shopEpoch?: number; messages: StrictOnlineMessage[] } | null = null;
  let receivingBatch: { catchUpId: string; roundNumber: number } | null = null;
  let recovery: "awaiting-snapshot" | "new-game-required" | null = null;
  let abandonedRoundNumber = 0;
  const seenBatchIds = new Set<string>();
  const authoritativeEconomyRef: { current: AuthoritativeEconomyPlayer[] } = {
    current: [],
  };
  const effectGeneration = ++combatWsEffectGen;
  let isMounted = true;
  let synchronized = false;
  let awaitingCatchUpResponse = false;
  let pendingNextRoundUnlock = false;
  let applyingRoundBuffer = false;
  let freeRoundReady: RoundReadyStateMessage | null = null;
  let pendingFreeRound: number | null = null;
  let freeRoundPendingTimer: ReturnType<typeof setTimeout> | null = null;
  let combatReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let combatStartTimer: ReturnType<typeof setTimeout> | null = null;
  let shopActionRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let gameWs: WebSocket | null = null;
  const initialEngineWeather = engine.getWeather();
  let activeWeatherCycle = 1;
  let activeWeather: GustV4Weather | undefined = isGustV4Weather(initialEngineWeather, ROUND_HEIGHT)
    ? { ...initialEngineWeather }
    : undefined;
  let trackedRoundWeather: GustV4Weather | undefined = (() => {
    const initialMapWeather = engine.getInitialRoundMap()?.weather;
    return isGustV4Weather(initialMapWeather, ROUND_HEIGHT) ? { ...initialMapWeather } : undefined;
  })();
  let journalWeatherCycle = activeWeatherCycle;
  let journalWeatherGustSpeed = activeWeather?.gustSpeed;
  let journalEventSequence = 0;
  const shotQueueRef: { current: AuthoritativeShotQueue | null } = {
    current: null,
  };
  const transitionBufferRef: { current: DeferredTransitionBuffer | null } = {
    current: null,
  };

  const resetRoundWeatherTracking = (map: RoundMap): void => {
    if (!isGustV4Weather(map.weather, ROUND_HEIGHT)) {
      throw new Error("Invalid combat weather");
    }
    trackedRoundWeather = { ...map.weather };
    activeWeatherCycle = 1;
    activeWeather = { ...map.weather };
    journalWeatherCycle = 1;
    journalWeatherGustSpeed = map.weather.gustSpeed;
    journalEventSequence = 0;
  };

  const assertValidOnlineWeather = (
    weather: GustV4Weather,
    weatherCycle: number,
    minCycle: number,
    sameCycleGustSpeed: number | undefined,
  ): void => {
    const map = engine.getInitialRoundMap();
    const mapWeather = map ? map.weather : trackedRoundWeather;
    const validMapWeather = isGustV4Weather(mapWeather, ROUND_HEIGHT);
    if (map && !validMapWeather) {
      throw new Error("Invalid combat weather");
    }
    const referenceWeather = validMapWeather ? mapWeather : activeWeather;
    const validWeather = referenceWeather
      ? isSameRoundGustV4Weather(weather, referenceWeather, ROUND_HEIGHT)
      : isGustV4Weather(weather, ROUND_HEIGHT);
    if (
      !validWeather ||
      !Number.isSafeInteger(weatherCycle) ||
      weatherCycle < minCycle ||
      (validMapWeather && weatherCycle === 1 && weather.gustSpeed !== mapWeather.gustSpeed) ||
      (weatherCycle === minCycle && sameCycleGustSpeed !== undefined && weather.gustSpeed !== sameCycleGustSpeed)
    ) {
      throw new Error("Invalid combat weather");
    }
  };

  const trackJournalWeather = (weather: GustV4Weather, weatherCycle: number): void => {
    assertValidOnlineWeather(weather, weatherCycle, journalWeatherCycle, journalWeatherGustSpeed);
    journalWeatherCycle = weatherCycle;
    journalWeatherGustSpeed = weather.gustSpeed;
  };

  const applyOnlineWeather = (weather: GustV4Weather, weatherCycle: number): void => {
    assertValidOnlineWeather(weather, weatherCycle, activeWeatherCycle, activeWeather?.gustSpeed);
    activeWeather = { ...weather };
    activeWeatherCycle = weatherCycle;
    if (weatherCycle > journalWeatherCycle) {
      journalWeatherCycle = weatherCycle;
      journalWeatherGustSpeed = weather.gustSpeed;
    } else if (weatherCycle === journalWeatherCycle && journalWeatherGustSpeed === undefined) {
      journalWeatherGustSpeed = weather.gustSpeed;
    }
    engine.setWindForce(0, activeWeather);
    opts.refreshAdvisor?.();
  };

  const maybeAnnounceCurrentOnlineCycle = (): void => {
    const queue = shotQueueRef.current;
    if (!isMounted || !synchronized || protocolMismatchRef.current || recovery !== null || !queue) return;
    if (opts.gamePhaseRef.current !== "COMBAT" || tm.isInterRoundPaused()) return;
    if (applyingRoundBuffer || receivingBatch !== null || snapshotPending !== null) return;
    if (queue.replayActiveNow || queue.pendingCount > 0 || queue.activeServerShotId !== null) return;
    const turnInfo = tm.getCurrentTurnInfo();
    if (engine.getActiveProjectiles().length > 0 || turnInfo?.isResolving ||
        turnInfo?.isAwaitingServerTurn || turnInfo?.isSpecialTurn) return;
    const roundNumber = engine.getInitialRoundMap()?.roundNumber;
    if (roundNumber === undefined || !activeWeather) return;
    opts.announceOnlineGust?.(roundNumber, activeWeatherCycle, activeWeather);
  };

  const flush = (): void => {
    if (protocolMismatchRef.current || recovery === "new-game-required") return;
    const ws = gameWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    while (pendingMessages.length > 0) {
      const payload = pendingMessages.shift();
      if (!payload) continue;
      try {
        ws.send(payload);
      } catch (e) {
        console.warn("[Game] Failed to flush combat message", e);
        pendingMessages.unshift(payload);
        break;
      }
    }
  };

  const lockForCatchUp = (): void => {
    opts.clearGustAnnouncement?.("catch-up");
    tm.lockForCatchUp();
  };

  const send = (obj: object): void => {
    if (protocolMismatchRef.current || recovery === "new-game-required") return;
    if (opts.freeWeapons && "type" in obj &&
        (obj.type === "SHOP_ENTER" || obj.type === "SHOP_BUY_SELL" || obj.type === "SHOP_READY")) return;
    if (
      "type" in obj &&
      (obj.type === "SHOP_BUY_SELL" || obj.type === "SHOP_READY")
    ) {
      schedulePendingShopRetry();
    }
    const payload = JSON.stringify(obj);
    const ws = gameWsRef.current;
    // Every new socket requests its own snapshot after retrying pending actions.
    // Never queue a second request that could cancel the new round's announcement.
    const requestsCatchUp = "type" in obj && obj.type === "REQUEST_GAME_START";
    if (ws && ws.readyState === WebSocket.OPEN) {
      // The Worker can broadcast the next turn before it answers this request.
      if (requestsCatchUp && opts.gamePhaseRef.current === "COMBAT") lockForCatchUp();
      try {
        ws.send(payload);
        if (requestsCatchUp) awaitingCatchUpResponse = true;
        return;
      } catch (e) {
        if (requestsCatchUp) {
          console.warn("[Game] Failed to request combat recovery, reconnecting", e);
          ws.close();
          return;
        }
        console.warn("[Game] WS send failed, queueuing", e);
      }
    }
    if (requestsCatchUp) return;
    pendingMessages.push(payload);
    console.warn(
      `[Game] Queued combat message type=${"type" in obj ? String(obj.type) : "unknown"} (ws readyState=${ws?.readyState ?? "null"})`,
    );
  };

  const buildCatchUpRequest = (): RequestGameStartMessage => ({
    type: "REQUEST_GAME_START",
    protocolVersion: ONLINE_PROTOCOL_VERSION,
    roundNumber: opts.currentMancheRef.current,
    lastSeenShotId: opts.lastSeenShotIdRef.current,
    lastAppliedShopEpoch: opts.lastAppliedShopEpochRef.current,
  });

  function publishFreeRoundReady(): void {
    const ready = freeRoundReady;
    dispatch({
      type: "SET_FREE_ROUND_READY",
      readiness: ready && {
        roundNumber: ready.roundNumber,
        readyCount: ready.readySlots.length,
        humanCount: ready.humanSlots.length,
        preparationFailed: ready.preparationFailed,
        ...(ready.writeFailure && { writeFailure: ready.writeFailure }),
        status: !synchronized ? "syncing"
          : pendingFreeRound === ready.roundNumber ? "pending"
          : ready.readySlots.includes(localSlotNum) ? "confirmed" : "ready",
      },
    });
  }

  const clearFreeRoundPendingTimer = (): void => {
    if (freeRoundPendingTimer !== null) {
      clearTimeout(freeRoundPendingTimer);
      freeRoundPendingTimer = null;
    }
  };

  function receiveFreeRoundReady(message: RoundReadyStateMessage): void {
    if (message.roundNumber !== engine.getInitialRoundMap()?.roundNumber) return;
    const roster = engine.getTankManager().getPlayers();
    const humanCount = roster.filter(player => player.isHuman).length;
    if (message.humanSlots.length !== humanCount ||
        message.humanSlots.some(slot => !roster[slot]?.isHuman)) {
      throw new Error("Invalid free round confirmation roster");
    }
    const confirmed = message.readySlots.includes(localSlotNum);
    // A peer's confirmation must not clear the local write error before a retry succeeds.
    freeRoundReady = !confirmed && !message.writeFailure && freeRoundReady?.roundNumber === message.roundNumber &&
      freeRoundReady.writeFailure === "CONFIRMATION" ? { ...message, writeFailure: "CONFIRMATION" } : message;
    if (confirmed || message.writeFailure === "CONFIRMATION") {
      pendingFreeRound = null;
      clearFreeRoundPendingTimer();
    }
    publishFreeRoundReady();
  }

  const confirmFreeRound = (roundNumber: number): void => {
    const ws = gameWsRef.current;
    if (!opts.freeWeapons || !isMounted || !synchronized || protocolMismatchRef.current ||
        opts.gamePhaseRef.current !== "SUMMARY" || ws?.readyState !== WebSocket.OPEN ||
        freeRoundReady?.roundNumber !== roundNumber || pendingFreeRound !== null ||
        (freeRoundReady.readySlots.includes(localSlotNum) && !freeRoundReady.preparationFailed &&
          freeRoundReady.writeFailure !== "TRANSITION")) return;
    pendingFreeRound = roundNumber;
    publishFreeRoundReady();
    try {
      // Confirmation belongs to this connection only. The generic sender retries queued messages.
      ws.send(JSON.stringify({ type: "ROUND_READY", roundNumber }));
      clearFreeRoundPendingTimer();
      freeRoundPendingTimer = setTimeout(() => {
        freeRoundPendingTimer = null;
        if (!isMounted || pendingFreeRound !== roundNumber) return;
        pendingFreeRound = null;
        publishFreeRoundReady();
      }, FREE_ROUND_READY_TIMEOUT_MS);
    } catch (error) {
      console.error("[Game] Failed to send round confirmation", { roundNumber, error });
      synchronized = false;
      pendingFreeRound = null;
      clearFreeRoundPendingTimer();
      publishFreeRoundReady();
      ws.close();
    }
  };

  const transitionBuffer = new DeferredTransitionBuffer();
  transitionBufferRef.current = transitionBuffer;

  const acknowledgePendingFire = (message: ShotMessage): void => {
    if (opts.pendingFireRef.current?.actionId !== message.actionId) return;
    opts.pendingFireRef.current = null;
    dispatch({ type: "SET_FIRE_PENDING", intent: null });
    dispatch({ type: "SET_FIRE_REJECTION", reason: null });
  };

  tm.setFireIntentHandler((command: FireCommand) => {
    if (opts.pendingFireRef.current) return;
    if (opts.fireRejectionTimerRef.current !== null) {
      clearTimeout(opts.fireRejectionTimerRef.current);
      opts.fireRejectionTimerRef.current = null;
    }
    const actionId = randomUUID();
    const pending: PendingFireIntent = {
      actionId,
      command: { ...command },
    };
    opts.pendingFireRef.current = pending;
    opts.refreshAdvisor?.();
    dispatch({ type: "SET_FIRE_PENDING", intent: pending });
    dispatch({ type: "SET_FIRE_REJECTION", reason: null });
    const message: ClientFireMessage = {
      type: "FIRE",
      actionId,
      command: pending.command,
    };
    send(message);
  });

  const clearCombatReconnect = (): void => {
    if (combatReconnectTimer !== null) {
      clearTimeout(combatReconnectTimer);
      combatReconnectTimer = null;
    }
  };

  const clearShopActionRetry = (): void => {
    if (shopActionRetryTimer !== null) {
      clearTimeout(shopActionRetryTimer);
      shopActionRetryTimer = null;
    }
  };

  const submitShotEarnings = (preview: ResolvedShotPreview): void => {
    // Only skip the report if the server already applied its receipt, either
    // in the replacement batch or live before the local replay settled.
    // Preserve the live authority's normal submission.
    if ((snapshotPending?.activeShotPaid && snapshotPending.snapshot.activeShotId === preview.shotId) ||
        shotQueueRef.current?.hasEconomicReceipt(preview.shotId)) {
      opts.pendingShotPreviewsRef.current.delete(preview.shotId);
      return;
    }
    if (opts.gamePhaseRef.current !== "COMBAT" || tm.isInterRoundPaused() || receivingBatch !== null ||
        opts.authoritySlotRef.current !== localSlotNum || shotQueueRef.current?.activeServerShotId !== preview.shotId) return;
    reapplyAuthoritativeEconomy();
    const message: ShotEarningsMessage = {
      type: "SHOT_EARNINGS",
      players: earningsPlayers(engine.getTankManager().getPlayers()),
      shotId: preview.shotId,
      authorityEpoch: opts.authorityEpochRef.current,
      awards: preview.awards.map(({ playerId, amount }) => ({
        playerId,
        amount,
      })),
      deadSlots: engine
        .getTankManager()
        .getPlayers()
        .map((player) => player.tank.isDead),
      roundOutcome: preview.roundOutcome,
      directHitVictimIds: preview.directHitVictimIds,
    };
    send(message);
  };
  opts.submitShotEarningsRef.current = submitShotEarnings;

  const reapplyAuthoritativeEconomy = (): void => {
    const livePlayers = engine.getTankManager().getPlayers();
    const livePlayersById = new Map(
      livePlayers.map((player) => [player.id, player]),
    );
    for (const update of authoritativeEconomyRef.current) {
      const livePlayer = livePlayersById.get(update.id);
      if (!livePlayer) continue;
      livePlayer.money = update.money;
      livePlayer.inventory = { ...update.inventory };
      livePlayer.tank.currentWeapon = update.currentWeapon;
    }
    dispatch({ type: "SET_UI_PLAYERS", players: [...livePlayers] });
  };

  const syncWireEconomy = (value: unknown, openingRevision?: number): void => {
    if (!Array.isArray(value)) return;
    const updates: AuthoritativeEconomyPlayer[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const wirePlayer = entry as Record<string, unknown>;
      if (
        typeof wirePlayer.id !== "string" ||
        typeof wirePlayer.money !== "number" ||
        !Number.isSafeInteger(wirePlayer.money) ||
        wirePlayer.money < 0
      )
        return;
      if (
        !wirePlayer.inventory ||
        typeof wirePlayer.inventory !== "object" ||
        Array.isArray(wirePlayer.inventory) ||
        !wirePlayer.tank ||
        typeof wirePlayer.tank !== "object" ||
        Array.isArray(wirePlayer.tank)
      )
        return;
      const inventory: Partial<Record<WeaponId, number>> = {};
      for (const [weaponId, stock] of Object.entries(
        wirePlayer.inventory as Record<string, unknown>,
      )) {
        if (
          !ALL_WEAPON_IDS.includes(weaponId as WeaponId) ||
          typeof stock !== "number" ||
          !Number.isSafeInteger(stock) ||
          stock < 0
        )
          return;
        inventory[weaponId as WeaponId] = stock;
      }
      const currentWeapon = (wirePlayer.tank as Record<string, unknown>)[
        "currentWeapon"
      ];
      if (
        typeof currentWeapon !== "string" ||
        !ALL_WEAPON_IDS.includes(currentWeapon as WeaponId)
      )
        return;
      updates.push({
        id: wirePlayer.id,
        money: wirePlayer.money,
        inventory,
        currentWeapon: currentWeapon as WeaponId,
      });
    }
    // Only a validated opening turn can raise the floor for receipts and snapshots.
    if (openingRevision !== undefined) {
      roundOpeningRevision = openingRevision;
      latestEconomicRevision = openingRevision;
    }
    authoritativeEconomyRef.current = updates;
    reapplyAuthoritativeEconomy();
  };

  const applyFireRejection = (message: FireRejectedMessage): void => {
    const pending = opts.pendingFireRef.current;
    if (
      !pending ||
      message.actionId === undefined ||
      pending.actionId !== message.actionId
    )
      return;
    const roster = engine.getTankManager().getPlayers();
    const localPlayer = roster[localSlotNum];
    if (localPlayer) {
      localPlayer.inventory = { ...message.inventory };
      localPlayer.tank.currentWeapon = message.currentWeapon;
      authoritativeEconomyRef.current = authoritativeEconomyRef.current.map(
        (entry) =>
          entry.id === localPlayer.id
            ? {
                ...entry,
                inventory: { ...message.inventory },
                currentWeapon: message.currentWeapon,
              }
            : entry,
      );
      dispatch({ type: "SET_UI_PLAYERS", players: [...roster] });
    }
    opts.pendingFireRef.current = null;
    dispatch({ type: "SET_FIRE_PENDING", intent: null });
    tm.rejectPendingFireIntent();
    dispatch({ type: "SET_FIRE_REJECTION", reason: message.reason });
  };

  const rememberAuthoritativeEconomy = (players: readonly Player[]): void => {
    authoritativeEconomyRef.current = players.map(({ id, money, inventory, tank }) => ({
      id, money, inventory: { ...inventory }, currentWeapon: tank.currentWeapon,
    }));
  };

  const clearCompletedShot = (): void => {
    opts.pendingShotPreviewsRef.current.clear();
    shotQueueRef.current?.clearActiveServerShotId();
    shotQueueRef.current?.setCatchUpActiveShotId(null);
    dispatch({ type: "CLEAR_EARNINGS_ERROR" });
  };

  const applyRoundEndMessage = (message: RoundEndMessage): void => {
    if (message.roundNumber <= opts.lastCompletedRoundNumberRef.current) return;
    if (opts.gamePhaseRef.current !== "COMBAT") return;
    opts.clearGustAnnouncement?.();
    opts.advisor?.reconcile(message.roundNumber, message.players, true);
    clearCompletedShot();
    rememberAuthoritativeEconomy(message.players);
    opts.lastCompletedRoundNumberRef.current = Math.max(
      opts.lastCompletedRoundNumberRef.current,
      message.roundNumber,
    );
    dispatch({
      type: "SET_LAST_COMPLETED_ROUND",
      roundNumber: message.roundNumber,
    });
    opts.roundEndFromNetworkRef.current = true;
    engine.syncRoundEndFromRemote(
      message.players,
      message.roundWinnerId,
      message.isDraw,
    );
  };

  const restoreFreeRoundSummary = (snapshot: CombatSnapshot, displayedResult?: RoundResult): void => {
    const ended = snapshot.freeRoundEnd;
    if (!ended) return;
    opts.clearGustAnnouncement?.();
    clearCompletedShot();
    opts.clearCelebrationTimer();
    engine.clearRoundCelebration();
    engine.enterInterRoundPhase();
    engine.getTankManager().setPlayers(snapshot.players);
    engine.restoreRoundEarningsByPlayer(snapshot.roundEarningsByPlayer);
    opts.advisor?.reconcile(snapshot.roundNumber, snapshot.players, true);
    opts.lastCompletedRoundNumberRef.current = snapshot.roundNumber;
    opts.currentMancheRef.current = snapshot.roundNumber + 1;
    opts.gamePhaseRef.current = "SUMMARY";
    const roundWinner = snapshot.players.find(player => player.id === ended.roundWinnerId) ?? null;
    const roundResult = engine.buildRoundResult();
    if (displayedResult) {
      roundResult.damageDealt = displayedResult.damageDealt;
      roundResult.terrainDestroyed = displayedResult.terrainDestroyed;
    }
    dispatch({
      type: "RESTORE_FREE_ROUND_SUMMARY",
      roundNumber: snapshot.roundNumber,
      players: snapshot.players,
      roundResult,
      roundWinner,
      isDraw: ended.isDraw,
    });
  };

  function startNextRoundJournal(roundNumber: number): void {
    const buffered = nextRound?.roundNumber === roundNumber ? nextRound.messages : [];
    nextRound = null;
    seenBatchIds.clear();
    shotQueue.resetForNextRound();
    // A retried READY can start the round before the requested snapshot arrives.
    // Keep the controls locked and announce only after that snapshot has settled.
    synchronized = !awaitingCatchUpResponse;
    pendingNextRoundUnlock = awaitingCatchUpResponse;
    if (awaitingCatchUpResponse) tm.lockForCatchUp();
    // The queue checks continuity only as each shot settles. Validate the whole
    // new journal before a later receipt can advance the economic revision.
    validatedCombatSuffix({
      roundNumber,
      map: engine.getInitialRoundMap() ?? undefined,
      initialPlayers: engine.getTankManager().getPlayers(),
      events: [],
    }, buffered.filter(message => isCombatEvent(message) || message.type === "STATE_UPDATE" || message.type === "ZEUS_STATE"));
    // An opening turn can precede an already received shot. Both transition
    // paths recheck the announcement once the entire buffer is in the queue.
    applyingRoundBuffer = true;
    try {
      const payments = new Map<number, "pending" | "paid">();
      for (const message of buffered) {
        if (message.type === "SHOT" && !payments.has(message.shotId)) payments.set(message.shotId, "pending");
        if (message.type === "SHOT_EARNINGS_APPLIED") {
          if (message.economicRevision <= latestEconomicRevision || payments.get(message.shotId) !== "pending") continue;
          payments.set(message.shotId, "paid");
        }
        dispatchMessage(message);
      }
    } finally {
      applyingRoundBuffer = false;
    }
  }

  const applyFreeRoundStart = (message: FreeRoundStartMessage): void => {
    if (message.completedRoundNumber !== opts.lastCompletedRoundNumberRef.current ||
        message.completedRoundNumber !== engine.getInitialRoundMap()?.roundNumber) {
      if (nextRound?.roundNumber === message.nextRoundNumber) nextRound = null;
      return;
    }
    clearCompletedShot();
    opts.clearCelebrationTimer();
    opts.gamePhaseRef.current = "COMBAT";
    opts.currentMancheRef.current = message.nextRoundNumber;
    if (!engine.startNextRound(message.map, message.players, message.nextRoundNumber)) {
      throw new Error("Invalid authoritative free round");
    }
    resetRoundWeatherTracking(message.map);
    opts.advisor?.reconcile(message.nextRoundNumber, message.players);
    rememberAuthoritativeEconomy(message.players);
    setRNG(createSeededRNG(seedFromRoomRound(roomId, message.nextRoundNumber)));
    tm.resumeForCombat();
    tm.syncTurn(0);
    tm.publishHud();
    freeRoundReady = null;
    pendingFreeRound = null;
    clearFreeRoundPendingTimer();
    dispatch({
      type: "ADVANCE_ROUND_FREE_WEAPONS",
      uiPlayers: [...engine.getTankManager().getPlayers()],
      nextRoundNumber: message.nextRoundNumber,
    });
    startNextRoundJournal(message.nextRoundNumber);
    maybeAnnounceCurrentOnlineCycle();
  };

  const applyShopStateMessage = (message: ShopStateMessage): void => {
    if (message.shopEpoch <= opts.lastAppliedShopEpochRef.current) return;
    opts.clearGustAnnouncement?.();
    clearCompletedShot();
    rememberAuthoritativeEconomy(message.players);
    const pending = opts.shopSessionRef.current.pendingIntent;
    const acknowledged =
      pending?.shopEpoch === message.shopEpoch &&
      message.acknowledgedAction?.slot === localSlotNum &&
      message.acknowledgedAction.actionId === pending.actionId;
    const relevantPending =
      pending?.shopEpoch === message.shopEpoch ? pending : null;
    const nextShopSession: ShopClientSessionState = {
      epoch: message.shopEpoch,
      roundNumber: message.roundNumber,
      counters: message.purchasesByPlayerId,
      readySlots: message.readySlots,
      aiShopApplied: message.aiShopApplied,
      authoritativeReceived: true,
      pendingIntent: acknowledged ? null : relevantPending,
      denial: null,
    };
    const liveById = new Map(
      engine.getTankManager().getPlayers().map((player) => [player.id, player]),
    );
    const mergedPlayers = message.players.map((authoritativePlayer) => {
      const livePlayer = liveById.get(authoritativePlayer.id);
      if (!livePlayer) return authoritativePlayer;
      return {
        ...authoritativePlayer,
        inventory: { ...authoritativePlayer.inventory },
        tank: {
          ...livePlayer.tank,
          shield: authoritativePlayer.tank.shield,
          maxShield: authoritativePlayer.tank.maxShield,
          currentWeapon: authoritativePlayer.tank.currentWeapon,
        },
      };
    });

    opts.clearCelebrationTimer();
    engine.clearRoundCelebration();
    opts.shopSessionRef.current = nextShopSession;
    engine.getTankManager().setPlayers(mergedPlayers);
    opts.shopPlayersRef.current = mergedPlayers;
    opts.localShopDoneRef.current = message.readySlots.includes(localSlotNum);
    opts.setLocalShopDone(opts.localShopDoneRef.current);
    dispatch({
      type: "APPLY_SHOP_STATE",
      shopEpoch: message.shopEpoch,
      roundNumber: message.roundNumber,
      readySlots: message.readySlots,
      players: mergedPlayers,
      counters: message.purchasesByPlayerId,
      aiShopApplied: message.aiShopApplied,
    });
    dispatch({
      type: "SET_SHOP_PENDING",
      intent: nextShopSession.pendingIntent,
    });
    opts.currentMancheRef.current = Math.max(
      opts.currentMancheRef.current,
      message.roundNumber + 1,
    );
    opts.lastCompletedRoundNumberRef.current = Math.max(
      opts.lastCompletedRoundNumberRef.current,
      message.roundNumber,
    );
    opts.gamePhaseRef.current = "SHOP";
    tm.pauseForInterRound();
    schedulePendingShopRetry();
  };

  function isAppliedShopFinish(message: ShopFinishMessage): boolean {
    const appliedEpoch = opts.lastAppliedShopEpochRef.current;
    if (message.shopEpoch > appliedEpoch) return false;
    if (nextRound?.shopEpoch !== undefined && nextRound.shopEpoch <= appliedEpoch) {
      nextRound = null;
    }
    return true;
  }

  function applyDeferredItem(item: DeferredAuthoritativeTransition): void {
    if (item.kind === "ROUND_END") {
      applyRoundEndMessage(item.message);
      return;
    }
    if (item.kind === "FREE_ROUND_START") {
      applyFreeRoundStart(item.message);
      return;
    }
    if (item.kind === "SHOP_STATE") {
      applyShopStateMessage(item.message);
      return;
    }
    if (isAppliedShopFinish(item.message)) return;
    opts.applyShopFinish(
      item.message.players,
      item.message.shopEpoch,
      item.message.nextRoundNumber,
      item.message.map,
    );
    schedulePendingShopRetry();
    if (opts.lastAppliedShopEpochRef.current < item.message.shopEpoch) return;
    clearCompletedShot();
    resetRoundWeatherTracking(item.message.map);
    opts.advisor?.reconcile(item.message.nextRoundNumber, item.message.players);
    rememberAuthoritativeEconomy(item.message.players);
    startNextRoundJournal(item.message.nextRoundNumber);
    if (
      opts.gamePhaseRef.current === "COMBAT" &&
      shotQueue.pendingCount > 0
    ) {
      shotQueue.drain();
    }
    maybeAnnounceCurrentOnlineCycle();
  }

  function applyEconomicResult(message: { economicRevision: number; roundEarningsByPlayer: Record<string, number>; balances: Array<{ playerId: string; money: number }> }): void {
    if (message.economicRevision <= latestEconomicRevision) return;
    if (!Number.isSafeInteger(message.economicRevision) || message.economicRevision < 0) throw new Error("Invalid economic revision");
    engine.syncAuthoritativeBalances(message.balances);
    engine.restoreRoundEarningsByPlayer(message.roundEarningsByPlayer);
    latestEconomicRevision = message.economicRevision;
    // isBalances does not enforce unique playerIds: Map keeps the last duplicate, unlike the former .find() (first).
    const balancesMap = new Map(message.balances.map(b => [b.playerId, b.money]));
    authoritativeEconomyRef.current = authoritativeEconomyRef.current.map((p) => ({ ...p,
      money: balancesMap.get(p.id) ?? p.money }));
  }

  const applySnapshotEconomy = (snapshot: CombatSnapshot): void => {
    if (snapshot.economicRevision < latestEconomicRevision) {
      reapplyAuthoritativeEconomy();
      return;
    }
    syncWireEconomy(snapshot.players);
    applyEconomicResult({ ...snapshot, balances: snapshot.players.map((p) => ({ playerId: p.id, money: p.money })) });
    // The snapshot already reflects every receipt up to its revision. A later copy
    // (the Worker rebroadcasts a stored receipt) must not confirm damage again.
    roundOpeningRevision = Math.max(roundOpeningRevision, snapshot.economicRevision);
  };

  const shotQueue = new AuthoritativeShotQueue({
    getGamePhase: () => opts.gamePhaseRef.current,
    isInterRoundPaused: () => tm.isInterRoundPaused(),
    lastSeenShotId: () => opts.lastSeenShotIdRef.current,
    markSeen: (shotId) => {
      opts.lastSeenShotIdRef.current = Math.max(
        opts.lastSeenShotIdRef.current,
        shotId,
      );
      dispatch({ type: "SET_LAST_SEEN_SHOT", shotId });
    },
    acknowledgePendingFire,
    executeCombatEvent: (message, mode, done) => {
      if (message.type === "ZEUS_APPOINTED") {
        const roster = engine.getTankManager().getPlayers();
        engine.applyRemoteZeusAppointment({ appointmentId: message.appointmentId, zeusId: message.zeusId,
          rotationPlayerIds: message.rotationSlots.map((slot) => roster[slot]?.id).filter((id): id is string => !!id) });
        tm.releaseSpecialTurn(); tm.syncTurn(message.zeusSlot, { eventSequence: message.eventSequence }); tm.lockSpecialTurn();
        done();
      } else if (message.type === "ZEUS_STRIKE") {
        engine.startRemoteZeusStrike(message, mode === "CATCH_UP" ? Date.now() + 700 : message.resolveAt);
      } else {
        if (mode !== "CATCH_UP") applyEconomicResult(message);
        const generation = reconstructionGeneration;
        const delay = mode === "CATCH_UP" ? 700 : 150;
        setTimeout(() => {
          if (!isMounted || generation !== reconstructionGeneration) return;
          resumeReplay(() => {
            engine.applyRemoteZeusStrikeResult(message);
            applyOnlineWeather(message.weather, message.weatherCycle);
            opts.advisor?.reconcile(message.roundNumber, engine.getTankManager().getPlayers());
            if (message.nextPlayerIndex !== null) tm.syncTurn(message.nextPlayerIndex, { eventSequence: message.eventSequence });
            done();
          });
        }, delay);
      }
    },
    executeRemoteFire: (message, mode) => {
      applyOnlineWeather(message.weather, message.weatherCycle);
      tm.executeRemoteFire(message.command, {
        fromSlot: message.slot,
        ownerId: message.ownerId,
        identity: {
          shotId: message.shotId,
          isFirstShotOfRound: message.isFirstShotOfRound,
          physicsSeed: message.physicsSeed,
          eventSequence: message.eventSequence,
          ...(opts.freeWeapons && mode === "CATCH_UP" && { countReplayDamage: true }),
        },
        mode,
      });
      if (mode === "LIVE_LOCAL" || mode === "LIVE_REMOTE") {
        const shooter = engine.getTankManager().getPlayers().find((p) => p.id === message.ownerId);
        if (shooter) authoritativeEconomyRef.current = authoritativeEconomyRef.current.map((entry) => entry.id === shooter.id ? {
          ...entry, inventory: { ...shooter.inventory }, currentWeapon: shooter.tank.currentWeapon,
        } : entry);
      }
    },
    onIdle: () => {
      if (snapshotPending) {
        const { snapshot } = snapshotPending;
        snapshotPending = null;
        if (snapshot.freeRoundEnd) {
          restoreFreeRoundSummary(snapshot);
        } else if (shotQueue.processedEventSequence === snapshot.events.length) {
          if (snapshot.activeShotId === null) shotQueue.clearActiveServerShotId();
          applyOnlineWeather(snapshot.weather, snapshot.weatherCycle);
          engine.syncRemoteZeusState(snapshot.zeus.activeZeusId);
          tm.releaseSpecialTurn();
          tm.syncTurn(snapshot.currentPlayerIndex, {
            eventSequence: snapshot.events.at(-1)?.eventSequence ?? 0,
          });
          if (snapshot.zeus.activeStrike || snapshot.players[snapshot.currentPlayerIndex]?.id === snapshot.zeus.activeZeusId) tm.lockSpecialTurn();
        }
      }
      const controls = deferredControl;
      deferredControl = [];
      for (const control of controls) dispatchMessage(control);
      reapplyAuthoritativeEconomy();
      flushDeferredTransitions(shotQueue, transitionBuffer, applyDeferredItem);
    },
    lockForCatchUp,
    unlockAfterCatchUp: () => {
      if (awaitingCatchUpResponse) return;
      tm.unlockAfterCatchUp();
      maybeAnnounceCurrentOnlineCycle();
    },
  });
  shotQueueRef.current = shotQueue;
  opts.advisor?.bind({
    available: () => isMounted && synchronized && !opts.protocolMismatchRef.current &&
      gameWsRef.current?.readyState === WebSocket.OPEN && !opts.pendingFireRef.current &&
      !shotQueue.replayActiveNow && shotQueue.pendingCount === 0 && shotQueue.activeServerShotId === null,
    send(message) {
      const socket = gameWsRef.current;
      if (!isMounted || socket?.readyState !== WebSocket.OPEN || opts.protocolMismatchRef.current) return false;
      try {
        socket.send(JSON.stringify(message));
        return true;
      } catch (error) {
        console.error("[Game] Unable to send private advisor request", { type: message.type, error });
        socket.close();
        return false;
      }
    },
  });

  function rejectCombatMessage(error: unknown): void {
    synchronized = false;
    pendingNextRoundUnlock = false;
    // A completed paid round receives shop state instead of a new combat journal.
    recovery = opts.gamePhaseRef.current === "COMBAT" &&
      opts.currentMancheRef.current > opts.lastCompletedRoundNumberRef.current ? "awaiting-snapshot" : null;
    opts.clearGustAnnouncement?.(recovery === "awaiting-snapshot" ? "catch-up" : undefined);
    nextRound = null;
    pendingFreeRound = null;
    clearFreeRoundPendingTimer();
    transitionBuffer.drain();
    if (shotQueue.replayActiveNow || shotQueue.pendingCount > 0 || shotQueue.activeServerShotId !== null) {
      // A first event may already be running when a later one contradicts it.
      // Invalidate its callbacks so it cannot unlock input before a fresh batch.
      reconstructionGeneration++;
      receivingBatch = null;
      snapshotPending = null;
      deferredControl = [];
      liveBuffered = [];
      engine.invalidateCombatSimulation();
      shotQueue.beginReconstruction();
    } else {
      tm.lockForCatchUp();
    }
    if (opts.freeWeapons && freeRoundReady) publishFreeRoundReady();
    console.error("[Game] invalid WS message", error);
    dispatch({ type: "SET_NETWORK_ERROR", key: "combat_catch_up_invalid" });
  }

  // These callbacks drain the queue outside ws.onmessage. Catch around the
  // entire drain so an invalid transition cannot fall through to its unlock.
  function resumeReplay(resume: () => void): void {
    if (recovery === "new-game-required") return;
    try {
      resume();
    } catch (error) {
      rejectCombatMessage(error);
    }
  }

  tm.onAuthoritativeShotSettled = (shotId) => {
    resumeReplay(() => shotQueue.onShotSettled(shotId));
  };

  const scheduleTransition = (
    item: DeferredAuthoritativeTransition,
  ): void => {
    if (item.kind === "ROUND_END" && opts.freeWeapons &&
        (item.message.roundNumber !== engine.getInitialRoundMap()?.roundNumber ||
          item.message.roundNumber === snapshotPending?.snapshot.freeRoundEnd?.ready.roundNumber)) return;
    if (item.kind === "ROUND_END" && item.message.abandonedShotId !== undefined) {
      const { roundNumber } = item.message;
      if (roundNumber !== opts.currentMancheRef.current ||
          roundNumber <= opts.lastCompletedRoundNumberRef.current || opts.gamePhaseRef.current !== "COMBAT") return;

      // The Worker closed this round on the last committed roster. Any replay
      // still running or queued for the round is now obsolete.
      abandonedRoundNumber = roundNumber;
      reconstructionGeneration++;
      receivingBatch = null;
      snapshotPending = null;
      deferredControl = [];
      liveBuffered = [];
      nextRound = null;
      engine.invalidateCombatSimulation();
      shotQueue.abandonRound(roundNumber);
      applyRoundEndMessage(item.message);
      flushDeferredTransitions(shotQueue, transitionBuffer, applyDeferredItem);
      return;
    }
    if (item.kind === "SHOP_FINISH") {
      if (isAppliedShopFinish(item.message)) return;
      const { nextRoundNumber, shopEpoch } = item.message;
      if (nextRound?.shopEpoch !== undefined && shopEpoch < nextRound.shopEpoch) return;
      // A direct transition can also fail. Keep its live events until the round starts.
      // When the target changes, only room-wide authority changes carry over.
      const messages = nextRound?.roundNumber === nextRoundNumber
        ? nextRound.messages
        : nextRound?.messages.filter((message) => message.type === "AUTHORITY_CHANGED") ?? [];
      nextRound = { roundNumber: nextRoundNumber, shopEpoch, messages };
    } else if (item.kind === "FREE_ROUND_START" && (shotQueue.replayActiveNow || shotQueue.pendingCount > 0)) {
      nextRound ??= { roundNumber: item.message.nextRoundNumber, messages: [] };
    }
    scheduleDeferredTransition(
      shotQueue,
      transitionBuffer,
      applyDeferredItem,
      item,
    );
  };

  const retryPendingShopAction = (): void => {
    const pendingShop = opts.shopSessionRef.current.pendingIntent;
    if (pendingShop?.kind === "BUY_SELL") {
      const retry: ShopBuySellMessage = {
        type: "SHOP_BUY_SELL",
        shopEpoch: pendingShop.shopEpoch,
        actionId: pendingShop.actionId,
        ...(pendingShop.equipmentId ? { equipmentId: pendingShop.equipmentId } : { weaponId: pendingShop.weaponId }),
        delta: pendingShop.delta,
      };
      send(retry);
    } else if (pendingShop?.kind === "READY") {
      const retry: ShopReadyMessage = {
        type: "SHOP_READY",
        shopEpoch: pendingShop.shopEpoch,
        actionId: pendingShop.actionId,
      };
      send(retry);
    }
  };

  function schedulePendingShopRetry(): void {
    clearShopActionRetry();
    if (
      !isMounted ||
      protocolMismatchRef.current ||
      recovery === "new-game-required" ||
      opts.gamePhaseRef.current !== "SHOP" ||
      !opts.shopSessionRef.current.pendingIntent
    ) {
      return;
    }
    shopActionRetryTimer = setTimeout(() => {
      shopActionRetryTimer = null;
      const ws = gameWsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        retryPendingShopAction();
      } else {
        schedulePendingShopRetry();
      }
    }, SHOP_ACTION_ACK_RETRY_MS);
  }

  const retryPendingActions = (): void => {
    const pendingFire = opts.pendingFireRef.current;
    if (pendingFire) {
      const retry: ClientFireMessage = {
        type: "FIRE",
        actionId: pendingFire.actionId,
        command: pendingFire.command,
      };
      send(retry);
    }
    const shopSession = opts.shopSessionRef.current;
    if (
      opts.gamePhaseRef.current === "SHOP" &&
      !shopSession.authoritativeReceived &&
      shopSession.roundNumber !== null
    ) {
      const retry: ShopEnterMessage = {
        type: "SHOP_ENTER",
        roundNumber: shopSession.roundNumber,
      };
      send(retry);
    }
    retryPendingShopAction();
  };

  // A valid roster can still contradict the seats established by GAME_START or the restored game.
  function assertSameSeats(players: readonly Player[]): void {
    if (!hasSameTankSeats(engine.getTankManager().getPlayers(), players)) {
      throw new Error("Inconsistent combat seats");
    }
  }

  function checkZeusResultRound(event: CombatEvent, roundNumber: number): void {
    // Strike IDs span rounds. A future result for the outstanding strike
    // contradicts the journal and would leave the queue waiting indefinitely.
    if (event.type === "ZEUS_STRIKE_APPLIED" && event.roundNumber > roundNumber &&
        shotQueue.expectsZeusResult(event.strikeId)) throw new Error("Invalid Zeus result round");
  }

  function dispatchMessage(parsed: unknown): void {
    const strict = isStrictOnlineMessage(parsed) ? parsed : null;
    if (recovery === "new-game-required") return;
    // A snapshot carries its own weather for the embedded Zeus state. A standalone
    // turn update must supply both fields before it can give the player control.
    if ((strict?.type === "STATE_UPDATE" || strict?.type === "ZEUS_STATE") &&
        (strict.weather === undefined || strict.weatherCycle === undefined)) return;
    // Silently skipping a broken journal entry would let its receipt advance the game.
    if (!strict && parsed && typeof parsed === "object" && "type" in parsed &&
        (parsed.type === "SHOT" || parsed.type === "ZEUS_APPOINTED" ||
          parsed.type === "ZEUS_STRIKE" || parsed.type === "ZEUS_STRIKE_APPLIED")) {
      if ("roundNumber" in parsed && typeof parsed.roundNumber === "number" &&
          Number.isSafeInteger(parsed.roundNumber) && parsed.roundNumber > 0 &&
          parsed.roundNumber <= opts.lastCompletedRoundNumberRef.current) return;
      throw new Error("Invalid combat event");
    }
    // A terminal refusal also applies to a shop transition that never started.
    // It must reach the UI immediately, before any round-specific buffering.
    if (strict?.type === "ROUND_PREPARATION_FAILED" && strict.reason === "NEW_GAME_REQUIRED") {
      recovery = "new-game-required";
      synchronized = false;
      awaitingCatchUpResponse = false;
      pendingNextRoundUnlock = false;
      opts.clearGustAnnouncement?.();
      reconstructionGeneration++;
      receivingBatch = null;
      snapshotPending = null;
      deferredControl = [];
      liveBuffered = [];
      nextRound = null;
      pendingMessages.length = 0;
      transitionBuffer.drain();
      engine.invalidateCombatSimulation();
      shotQueue.halt();
      opts.advisor?.disconnect();
      opts.refreshAdvisor?.();
      clearCombatReconnect();
      clearFreeRoundPendingTimer();
      dispatch({ type: "SET_NETWORK_ERROR", key: null });
    }
    // Reconstructing this round replaces its shop buffer. Keep the live
    // continuation (including contradictory future Zeus results) with its
    // receipts and turn updates until the batch is complete.
    if (receivingBatch && (strict?.type === "SHOT_EARNINGS_APPLIED" || strict?.type === "STATE_UPDATE" || strict?.type === "ZEUS_STATE" ||
        isCombatEvent(strict))) {
      if (strict.type === "STATE_UPDATE" && strict.players) assertSameSeats(strict.players);
      if (!isCombatEvent(strict) ||
          strict.roundNumber === receivingBatch.roundNumber ||
          strict.roundNumber > opts.lastCompletedRoundNumberRef.current) {
        pushBounded(liveBuffered, strict);
      }
      return;
    }
    // Even an idle queue can unlock input on the next live event. Only a complete
    // replacement batch can repair the prefix.
    if (recovery === "awaiting-snapshot" && strict?.type !== "PROTOCOL_MISMATCH") {
      return;
    }
    if (strict && (strict.type === "GAME_START" || strict.type === "STATE_UPDATE" ||
        strict.type === "ROUND_END" || strict.type === "SHOP_STATE" ||
        strict.type === "SHOP_FINISH" || strict.type === "FREE_ROUND_START") && strict.players) {
      assertSameSeats(strict.players);
    }
    const activeRound = engine.getInitialRoundMap()?.roundNumber ?? opts.currentMancheRef.current;
    if (strict?.type === "ZEUS_STRIKE_APPLIED") checkZeusResultRound(strict, activeRound);
    // A deferred strike is not in the queue yet. Let the same round check
    // run when its journal becomes active, unless a newer transition replaces it.
    if (nextRound && strict?.type === "ZEUS_STRIKE_APPLIED" && strict.roundNumber > nextRound.roundNumber) {
      const last = nextRound.messages.findLast(isCombatEvent);
      if (last?.type === "ZEUS_STRIKE" && last.strikeId === strict.strikeId) {
        pushBounded(nextRound.messages, strict);
        return;
      }
    }
    // The Worker reports a preparation failure only before it sends that round's
    // transition. Once the transition is held, a failure for the same round is
    // stale: it must neither pause the new round nor stall the current replay.
    if (strict?.type === "ROUND_PREPARATION_FAILED" && nextRound?.roundNumber === strict.roundNumber) return;
    // The round transition precedes live messages for the new round on the wire.
    // Keep their order while the previous round is still replaying.
    if (strict && nextRound && (
      ("roundNumber" in strict && strict.roundNumber === nextRound.roundNumber) ||
      strict.type === "SHOT_EARNINGS_APPLIED" || strict.type === "AUTHORITY_CHANGED"
    )) {
      pushBounded(nextRound.messages, strict);
      return;
    }
    const openingRevision = strict?.type === "STATE_UPDATE" && strict.roundNumber === activeRound &&
      strict.eventSequence === 0 && strict.players ? strict.economicRevision : undefined;
    if (openingRevision !== undefined && openingRevision < latestEconomicRevision) return;
    // An older receipt must not confirm damage or show an award in this round.
    if (strict?.type === "SHOT_EARNINGS_APPLIED" && strict.economicRevision <= roundOpeningRevision) return;
    if (opts.freeWeapons && strict) {
      switch (strict.type) {
        case "ROUND_READY_STATE":
          receiveFreeRoundReady(strict);
          return;
        case "FREE_ROUND_START":
          if (strict.completedRoundNumber === engine.getInitialRoundMap()?.roundNumber) {
            scheduleTransition({ kind: "FREE_ROUND_START", message: strict });
          }
          return;
        case "ROUND_PREPARATION_FAILED":
          if (strict.reason === "EXHAUSTED" &&
              strict.roundNumber === (engine.getInitialRoundMap()?.roundNumber ?? 0) + 1) return;
          break;
        case "SHOP_STATE":
        case "SHOP_FINISH":
        case "SHOP_REJECTED":
          return;
      }
    }
    if (strict && (strict.type === "SHOT" || strict.type === "ZEUS_APPOINTED" ||
        strict.type === "ZEUS_STRIKE" || strict.type === "ZEUS_STRIKE_APPLIED")) {
      if (strict.roundNumber <= opts.lastCompletedRoundNumberRef.current) return;
      // A late event for a superseded transition must never enter the current map's journal.
      if (strict.roundNumber !== activeRound) return;
      // An identical event can arrive again after its weather cycle has ended.
      if (shotQueue.isDuplicateEvent(strict)) return;
      if (strict.type === "SHOT" || strict.type === "ZEUS_STRIKE_APPLIED") {
        trackJournalWeather(strict.weather, strict.weatherCycle);
      }
      journalEventSequence = Math.max(journalEventSequence, strict.eventSequence);
    }
    dispatchCombatMessage({
      advisor: opts.advisor,
      engine, shotQueue, localSlotNum, dispatch, protocolMismatchRef,
      authoritySlotRef: opts.authoritySlotRef, authorityEpochRef: opts.authorityEpochRef,
      lastAppliedShotIdRef: opts.lastAppliedShotIdRef,
      pendingShotPreviewsRef: opts.pendingShotPreviewsRef,
      shopSessionRef: opts.shopSessionRef, gamePhaseRef: opts.gamePhaseRef,
      applyFireRejection, scheduleTransition, submitShotEarnings,
      syncWireEconomy: (players) => syncWireEconomy(players, openingRevision),
      applyEconomicResult,
      applyOnlineWeather: (weather, cycle) => {
        if (opts.gamePhaseRef.current === "COMBAT") applyOnlineWeather(weather, cycle);
        else assertValidOnlineWeather(weather, cycle, activeWeatherCycle, activeWeather?.gustSpeed);
      },
      onOnlineTurnReady: maybeAnnounceCurrentOnlineCycle,
      deferControl: (message) => {
        // Validate the next shot against this turn now, but leave in-flight physics alone.
        if (message.type !== "GAME_START" && message.eventSequence !== undefined &&
            message.eventSequence < journalEventSequence) return;
        if (message.type !== "GAME_START" && message.weather && message.weatherCycle !== undefined) {
          trackJournalWeather(message.weather, message.weatherCycle);
        }
        pushBounded(deferredControl, message);
      },
      buildOverlayAwards: opts.buildOverlayAwards,
    }, parsed);
  }

  // Pure check of the live continuation buffered during a batch. It runs before
  // the batch changes any local state, so a broken suffix leaves it untouched.
  const validatedLiveSuffix = (snapshot: CombatSnapshot): CombatEvent[] => {
    const boundary = snapshot.events.length;
    const suffix = validatedCombatSuffix(snapshot, liveBuffered.filter((event): event is CombatEvent | StateUpdateMessage | ZeusStateMessage => {
      if (event.type === "SHOT_EARNINGS_APPLIED" || event.roundNumber !== snapshot.roundNumber) return false;
      if (event.type === "STATE_UPDATE" || event.type === "ZEUS_STATE") {
        return event.eventSequence !== undefined && event.eventSequence >= boundary &&
          (event.type === "ZEUS_STATE" || (event.economicRevision !== undefined &&
            event.economicRevision >= Math.max(snapshot.economicRevision, latestEconomicRevision)));
      }
      return true;
    }));
    // Same rule as checkZeusResultRound, against the journal the queue will hold:
    // a future result for the strike that ends it would leave the queue waiting.
    const last = suffix.at(-1) ?? snapshot.events.at(-1);
    for (const message of liveBuffered) {
      if (message.type === "ZEUS_STRIKE_APPLIED" && message.roundNumber > snapshot.roundNumber &&
          last?.type === "ZEUS_STRIKE" && last.strikeId === message.strikeId) throw new Error("Invalid Zeus result round");
    }
    return suffix;
  };

  const finishCatchUpReception = (snapshot: CombatSnapshot, suffix: readonly CombatEvent[]): void => {
    const boundary = snapshot.events.length;
    // Validate incoming events against the end of the accepted journal, even
    // while the engine still needs earlier weather to replay its projectiles.
    const latest = suffix.findLast(event => event.type === "SHOT" || event.type === "ZEUS_STRIKE_APPLIED") ?? snapshot;
    journalWeatherCycle = latest.weatherCycle;
    journalWeatherGustSpeed = latest.weather.gustSpeed;
    journalEventSequence = boundary + suffix.length;
    shotQueue.enqueueCombat(suffix, "LIVE_REMOTE");
    // Apply concurrent confirmations only after validating their journal. Keep
    // the queue locked until replay has also finished locally.
    const unpaid = new Set<number>();
    if (snapshot.activeShot && !snapshot.activeShot.earningsApplied) unpaid.add(snapshot.activeShot.shotId);
    for (const event of suffix) if (event.type === "SHOT") unpaid.add(event.shotId);
    for (const message of liveBuffered) {
      if (message.type === "SHOT_EARNINGS_APPLIED") {
        if (message.economicRevision <= snapshot.economicRevision || !unpaid.delete(message.shotId)) continue;
        if (snapshotPending?.snapshot.activeShotId === message.shotId) snapshotPending.activeShotPaid = true;
        dispatchMessage(message);
      } else if ((message.type === "STATE_UPDATE" || message.type === "ZEUS_STATE") &&
          message.roundNumber === snapshot.roundNumber && message.eventSequence === journalEventSequence &&
          (message.type === "ZEUS_STATE" || (message.economicRevision !== undefined &&
            message.economicRevision >= latestEconomicRevision))) {
        dispatchMessage(message);
      }
    }
    liveBuffered = [];
    shotQueue.finishReceiving();
  };

  function bindCombatWsHandlers(ws: WebSocket): void {
    ws.onopen = () => {
      if (!isMounted || gameWsRef.current !== ws || recovery === "new-game-required") return;
      console.log("[Game] Combat WS connected to server");
      flush();
      retryPendingActions();
      send(buildCatchUpRequest());
    };

    ws.onmessage = (ev) => {
      if (!isMounted || gameWsRef.current !== ws || recovery === "new-game-required") return;
      try {
        const raw: unknown = ev.data;
        if (typeof raw !== "string") throw new Error("Expected text WebSocket message");
        if (raw.length > MAX_COMBAT_TEXT_MESSAGE_LENGTH) throw new Error("WebSocket text message exceeds its size limit");
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && "type" in parsed && typeof parsed.type === "string" && parsed.type.startsWith("COMBAT_CATCH_UP_")) {
          if (raw.length > MAX_COMBAT_MESSAGE_BYTES || utf8Bytes(raw) > MAX_COMBAT_MESSAGE_BYTES) {
            throw new Error("Combat envelope exceeds its UTF-8 size limit");
          }
          if (!isStrictOnlineMessage(parsed) ||
              (parsed.type !== "COMBAT_CATCH_UP_BEGIN" && parsed.type !== "COMBAT_CATCH_UP_FRAGMENT" && parsed.type !== "COMBAT_CATCH_UP_END")) {
            throw new Error("Invalid combat envelope");
          }
          const part = parsed;
          if (part.type === "COMBAT_CATCH_UP_BEGIN") awaitingCatchUpResponse = false;
          const lastCompleted = opts.lastCompletedRoundNumberRef.current;
          const oldBatch = opts.freeWeapons
            ? part.roundNumber < lastCompleted || part.roundNumber < (engine.getInitialRoundMap()?.roundNumber ?? 0)
            : part.roundNumber <= abandonedRoundNumber || part.roundNumber <= lastCompleted;
          if (oldBatch) {
            // The round ended while its snapshot was pending: nothing is left to replay.
            if (part.type === "COMBAT_CATCH_UP_BEGIN") {
              if (opts.gamePhaseRef.current !== "COMBAT") {
                pendingNextRoundUnlock = false;
                tm.unlockAfterCatchUp();
              } else if (pendingNextRoundUnlock && receivingBatch === null && recovery === null) {
                pendingNextRoundUnlock = false;
                synchronized = true;
                if (!shotQueue.replayActiveNow && shotQueue.pendingCount === 0 && shotQueue.activeServerShotId === null) {
                  tm.unlockAfterCatchUp();
                  opts.refreshAdvisor?.();
                  maybeAnnounceCurrentOnlineCycle();
                }
              }
            }
            if (part.type === "COMBAT_CATCH_UP_FRAGMENT" && part.kind === "EVENTS") {
              for (const event of part.events) {
                if (event.type === "SHOT") {
                  acknowledgePendingFire(event);
                  if (event.shotId > opts.lastSeenShotIdRef.current) {
                    opts.lastSeenShotIdRef.current = event.shotId;
                    dispatch({ type: "SET_LAST_SEEN_SHOT", shotId: event.shotId });
                  }
                }
              }
            }
            return;
          }
          if (part.type === "COMBAT_CATCH_UP_BEGIN" && !seenBatchIds.has(part.catchUpId)) {
            seenBatchIds.add(part.catchUpId); receivingBatch = part;
            pendingNextRoundUnlock = false;
            shotQueue.startReceiving();
            if (opts.freeWeapons && freeRoundReady) {
              synchronized = false;
              publishFreeRoundReady();
            }
            opts.refreshAdvisor?.();
            liveBuffered = [];
          }
          const snapshot = assembler.accept(part);
          if (snapshot && receivingBatch?.catchUpId === part.catchUpId) {
            receivingBatch = null;
            if (snapshot.freeWeapons !== Boolean(opts.freeWeapons)) {
              throw new Error("Unexpected room settings in combat snapshot");
            }
            assertSameSeats(snapshot.players);
            // An abandoned round discards its live continuation. Every other path
            // consumes it, so validate it before the first local mutation.
            const abandoned = snapshot.abandonedShotId !== undefined;
            const completedAbandoned = abandoned && !snapshot.freeRoundEnd &&
              snapshot.roundNumber <= opts.lastCompletedRoundNumberRef.current;
            if (!completedAbandoned &&
                snapshot.roundNumber < opts.currentMancheRef.current &&
                opts.gamePhaseRef.current === "COMBAT") {
              throw new Error("Old combat round");
            }
            const suffix = abandoned && !snapshot.freeRoundEnd ? [] : validatedLiveSuffix(snapshot);
            recovery = null;
            opts.advisor?.setFreeAdvisor(snapshot.freeAdvisor);
            opts.advisor?.reconcile(snapshot.roundNumber, snapshot.players);
            synchronized = true;
            const displayedResult = opts.getDisplayedRoundResult?.();
            if (snapshot.freeRoundEnd && displayedResult &&
                (opts.gamePhaseRef.current === "SUMMARY" || opts.gamePhaseRef.current === "CELEBRATION") &&
                snapshot.roundNumber === opts.lastCompletedRoundNumberRef.current) {
              // Confirmation can change without invalidating a locally restored summary.
              pendingFreeRound = null;
              clearFreeRoundPendingTimer();
              nextRound = null;
              transitionBuffer.drain();
              if (snapshot.authorityEpoch >= opts.authorityEpochRef.current) {
                opts.authoritySlotRef.current = snapshot.authoritySlot;
                opts.authorityEpochRef.current = snapshot.authorityEpoch;
              }
              dispatch({ type: "SET_NETWORK_ERROR", key: null });
              applySnapshotEconomy(snapshot);
              if (snapshot.lastFireResult) applyFireRejection(snapshot.lastFireResult);
              receiveFreeRoundReady(snapshot.freeRoundEnd.ready);
              restoreFreeRoundSummary(snapshot, displayedResult);
              finishCatchUpReception(snapshot, suffix);
              return;
            }
            if (abandoned) {
              for (const event of snapshot.events) {
                if (event.type === "SHOT") acknowledgePendingFire(event);
              }
              if (!snapshot.freeRoundEnd && snapshot.roundNumber <= opts.lastCompletedRoundNumberRef.current) {
                abandonedRoundNumber = snapshot.roundNumber;
                liveBuffered = [];
                shotQueue.finishReceiving();
                return;
              }
            }
            const active = snapshot.activeShot;
            // Completed journal shots have a committed report. Only the active
            // or explicitly abandoned shot can lack one.
            const lastConfirmedShot = snapshot.events.findLast((event) => event.type === "SHOT" &&
              event.shotId !== snapshot.abandonedShotId &&
              (event.shotId !== active?.shotId || active.earningsApplied));
            if (lastConfirmedShot?.type === "SHOT") engine.confirmOnlineShotDamage(lastConfirmedShot.shotId);
            if (active && !active.earningsApplied && snapshot.roundNumber === opts.currentMancheRef.current &&
                opts.gamePhaseRef.current === "COMBAT" && !tm.isInterRoundPaused() &&
                snapshot.authoritySlot === localSlotNum && snapshot.authorityEpoch > opts.authorityEpochRef.current &&
                (tm.isResolvingAuthoritativeShot(active.shotId) || opts.pendingShotPreviewsRef.current.has(active.shotId)) &&
                shotQueue.canResumeShot(active.shotId, snapshot.events)) {
              applySnapshotEconomy(snapshot);
              if (snapshot.lastFireResult) applyFireRejection(snapshot.lastFireResult);
              shotQueue.setCatchUpActiveShotId(active.shotId);
              finishCatchUpReception(snapshot, suffix);
              dispatchMessage({ type: "AUTHORITY_CHANGED", authoritySlot: snapshot.authoritySlot, authorityEpoch: snapshot.authorityEpoch });
              return;
            }
            reconstructionGeneration++;
            shotQueue.beginReconstruction();
            deferredControl = [];
            transitionBuffer.drain();
            nextRound = null;
            if (opts.freeWeapons) {
              opts.clearCelebrationTimer();
              pendingFreeRound = null;
              clearFreeRoundPendingTimer();
              if (!snapshot.freeRoundEnd && freeRoundReady) {
                freeRoundReady = null;
                publishFreeRoundReady();
              }
            }
            if (snapshot.completedShop && snapshot.completedShop.nextRoundNumber === snapshot.roundNumber) {
              const finish = snapshot.completedShop;
              opts.applyShopFinish(finish.players, finish.shopEpoch, finish.nextRoundNumber, finish.map);
            }
            engine.reconstructCombat(snapshot.map, snapshot.initialPlayers, opts.freeWeapons);
            resetRoundWeatherTracking(snapshot.map);
            opts.lastSeenShotIdRef.current = 0;
            opts.pendingShotPreviewsRef.current.clear();
            opts.authoritySlotRef.current = snapshot.authoritySlot;
            opts.authorityEpochRef.current = snapshot.authorityEpoch;
            opts.currentMancheRef.current = snapshot.roundNumber;
            opts.gamePhaseRef.current = "COMBAT";
            dispatch({ type: "SET_NETWORK_ERROR", key: null });
            dispatch({ type: "RESET_COMBAT_PROGRESS", roundNumber: snapshot.roundNumber });
            if (opts.freeWeapons) {
              setRNG(createSeededRNG(seedFromRoomRound(roomId, snapshot.roundNumber)));
              dispatch({
                type: "ADVANCE_ROUND_FREE_WEAPONS",
                uiPlayers: [...engine.getTankManager().getPlayers()],
                nextRoundNumber: snapshot.roundNumber,
              });
            }
            applySnapshotEconomy(snapshot);
            if (snapshot.freeWeapons) {
              engine.restoreRoundEarningsByPlayer(snapshot.roundEarningsByPlayer);
              if (lastConfirmedShot?.type === "SHOT") engine.confirmOnlineShotDamage(lastConfirmedShot.shotId);
            }
            if (snapshot.lastFireResult) applyFireRejection(snapshot.lastFireResult);
            if (abandoned && !snapshot.freeRoundEnd) {
              // ROUND_END follows this snapshot. Keep input locked until it is applied.
              snapshotPending = null;
              liveBuffered = [];
              return;
            }
            snapshotPending = { snapshot, activeShotPaid: active?.earningsApplied ?? false };
            if (snapshot.freeRoundEnd) receiveFreeRoundReady(snapshot.freeRoundEnd.ready);
            shotQueue.setCatchUpActiveShotId(snapshot.activeShotId);
            // The Worker can commit earnings before the shooter reports settlement.
            if (active?.earningsApplied) {
              shotQueue.noteCatchUpShotApplied(active.shotId);
              opts.lastAppliedShotIdRef.current = Math.max(opts.lastAppliedShotIdRef.current, active.shotId);
            }
            const replay = snapshot.freeRoundEnd && abandoned ? snapshot.events.slice(0, -1) : snapshot.events;
            shotQueue.enqueueCombat(replay, (event) => event.type === "SHOT" && event.shotId === snapshot.activeShotId ? "ACTIVE_RECOVERY" : "CATCH_UP");
            finishCatchUpReception(snapshot, suffix);
          }
        } else dispatchMessage(parsed);
      } catch (error) {
        rejectCombatMessage(error);
      }
      schedulePendingShopRetry();
    };

    ws.onclose = (ev: CloseEvent) => {
      console.log("[Game] Combat WS closed", ev.code, ev.reason);
      if (gameWsRef.current === ws) {
        gameWsRef.current = null;
        synchronized = false;
        awaitingCatchUpResponse = false;
        pendingNextRoundUnlock = false;
        nextRound = null;
        if (opts.freeWeapons) {
          transitionBuffer.drain();
          pendingFreeRound = null;
          clearFreeRoundPendingTimer();
          if (freeRoundReady) publishFreeRoundReady();
        }
        opts.advisor?.disconnect();
        opts.refreshAdvisor?.();
        if (
          ev.code === 4001 ||
          ev.code === PROTOCOL_MISMATCH_CLOSE_CODE ||
          (typeof ev.reason === "string" && ev.reason.includes("replaced"))
        ) {
          console.log(
            "[Game] Socket superseded by another connection, skipping reconnect",
          );
          return;
        }
        if (opts.gamePhaseRef.current !== "GAME_OVER" && recovery !== "new-game-required" && isMounted) {
          clearCombatReconnect();
          combatReconnectTimer = setTimeout(() => {
            combatReconnectTimer = null;
            connectCombatWs();
          }, 2000);
        }
      }
    };
    ws.onerror = (e) => {
      console.warn("[Game] Combat WS error", e);
    };
  }

  function connectCombatWs(): void {
    if (!isMounted) return;
    if (
      gameWsRef.current?.readyState === WebSocket.OPEN ||
      gameWsRef.current?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }
    const wsUrl = `${wsBase}/api/rooms/${encodeURIComponent(roomId)}/ws?protocolVersion=${ONLINE_PROTOCOL_VERSION}&slot=${slot}&token=${encodeURIComponent(token)}`;
    gameWs = new WebSocket(wsUrl);
    gameWsRef.current = gameWs;
    bindCombatWsHandlers(gameWs);
  }

  if (incomingWs && incomingWs.readyState === WebSocket.OPEN) {
    console.log("[Game] Re-using existing WebSocket connection from lobby");
    gameWs = incomingWs;
    gameWsRef.current = incomingWs;
    bindCombatWsHandlers(incomingWs);
    flush();
    retryPendingActions();
    send(buildCatchUpRequest());
  } else {
    console.log(
      "[Game] No existing active WS or not open. Connecting new WebSocket...",
    );
    combatStartTimer = setTimeout(connectCombatWs, 50);
  }

  return {
    send,
    confirmFreeRound,
    activeServerShotId: () => shotQueue.activeServerShotId,
    isReceivingCatchUp: () => shotQueue.isReceivingCatchUp,
    detach: () => {
      isMounted = false;
      nextRound = null;
      pendingFreeRound = null;
      clearFreeRoundPendingTimer();
      opts.advisor?.disconnect();
      if (combatStartTimer !== null) {
        clearTimeout(combatStartTimer);
        combatStartTimer = null;
      }
      clearCombatReconnect();
      clearShopActionRetry();
      tm.setFireIntentHandler(null);
      tm.onAuthoritativeShotSettled = undefined;
      transitionBufferRef.current?.drain();
      transitionBufferRef.current = null;
      shotQueueRef.current = null;
      const wsToClose = gameWs;
      const genAtCleanup = effectGeneration;
      setTimeout(() => {
        if (combatWsEffectGen !== genAtCleanup) return;
        if (wsToClose) {
          wsToClose.onopen = null;
          wsToClose.onmessage = null;
          wsToClose.onclose = null;
          wsToClose.onerror = null;
          if (
            wsToClose.readyState === WebSocket.OPEN ||
            wsToClose.readyState === WebSocket.CONNECTING
          ) {
            try {
              wsToClose.close();
            } catch {
              void 0;
            }
          }
        }
        if (gameWsRef.current === wsToClose) {
          gameWsRef.current = null;
        }
      }, 0);
    },
  };
}
