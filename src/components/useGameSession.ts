import { useSessionAdvisor } from "./advisor/useSessionAdvisor";
import { ShotRecorder } from "../game/diagnostics/archive";
import { COMBAT_GRAVITY } from "../game/combatConstants";
import { filterArchive } from "../game/diagnostics/export";
import type { ArchiveFilter } from "../game/diagnostics/export";
import {
  isCanvasPhaseActive,
  startCanvasLoop,
  type CanvasLoopController,
} from "./canvasLoop";
import { prepareScenarioRound } from "../game/endurance/scenario";
import type { EnduranceSession } from "../game/endurance/session";
import type { CombatObserver } from "../game/endurance/types";
import type { RoundMap } from "../game/round/prepareRound";
import { ONLINE_PROTOCOL_VERSION } from "../game/online/protocol";
import { useCallback, useEffect, useRef, useReducer, useState } from "react";
import { GameEngine, type ResolvedShotPreview } from "../game/engine/GameEngine";
import { AIByProfileStrategy } from "../game/entities/ai/AIByProfileStrategy";

function observedStrategy(strategy: AIByProfileStrategy, observer?: CombatObserver): AIByProfileStrategy {
  if (observer) {
    strategy.onDecisionObserved = observation => { observer.emit({ kind: "ai-detail", observation }); };
    strategy.onTargetSelected = (playerId, targetId) => {
      if (!observer.emit({ kind: "target", playerId, targetId })) throw new Error("LOCAL_TARGET_OBSERVATION_REJECTED");
    };
  }
  return strategy;
}
import {
  isInitialPlayerCount,
  type InitialPlayerCount,
} from "../game/entities/ai/aiShopHelper";
import type { Player } from "../types/player";
import type { WeaponId } from "../types/weapon";
import type { ShopItemId } from "../game/shop/shopTransaction";
import type { GamePhase } from "../types/game";
import {
  gameCanvasReducer,
  GUST_ANNOUNCEMENT_DURATION_MS,
  GUST_ANNOUNCEMENT_LOCK_MS,
  INITIAL_STATE,
  FIRE_REJECTION_DURATION_MS,
  type PendingFireIntent,
  type ShopClientSessionState,
} from "./gameCanvasReducer";
import type { GustV4Weather, LocalWeather } from "../game/wind";
import { trackEvent } from "../utils/analytics";
import { setRNG, getRNG, resetRNG, createSeededRNG, seedFromRoomRound } from "../utils/random";
import {
  type OnlineCanvasSnapshot,
} from "../utils/onlineSession";
import { attachOnlineCombat } from "./online/attachOnlineCombat";
import {
  buildOverlayAwards,
  createDemoPlayers,
} from "./sessionPresentation";
import {
  advanceToNextRoundDirect,
  applyAuthoritativeShopFinish,
  finishShopPhase,
  startShopPhase,
  type CompleteShopRoundHost,
} from "./shop/completeShopRound";
import { replenishRosterFreeWeapons } from "../game/shop/freeWeapons";
import { withInitialAdvisorTokens } from "../game/shop/shopTransaction";
import { shopBuySell, shopReady } from "./shop/shopPlayerActions";
import { usePersistOnlineCanvas } from "./usePersistOnlineCanvas";
import { useCombatWakeLock } from "./useCombatWakeLock";
import { wireEngineSessionCallbacks } from "./wireEngineSession";

function buildInitialCanvasState(
  { resume, skipCelebration }: { resume?: OnlineCanvasSnapshot; skipCelebration: boolean },
): typeof INITIAL_STATE {
  if (!resume) return INITIAL_STATE;
  // The aiming list is republished by the next HUD update (#372).
  return { ...INITIAL_STATE, ...resume, gamePhase: skipCelebration ? "SUMMARY" : resume.gamePhase, playerStatus: null };
}

const CANVAS_WIDTH = 800;
const CANVAS_HEIGHT = 480;

function matchStartRoster(
  players: readonly Player[] | undefined,
): readonly Player[] {
  return players && players.length >= 2 ? players : createDemoPlayers();
}

function requireInitialPlayerCount(playerCount: number): InitialPlayerCount {
  if (!isInitialPlayerCount(playerCount)) {
    throw new Error(`Match roster must be 2-4 players, got ${playerCount}`);
  }
  return playerCount;
}

function seedMatchRoster(
  rawPlayers: readonly Player[],
  opts: {
    gameMode: "local" | "online";
    isFreeWeapons: boolean;
    isFreeAdvisor: boolean;
    playerCount: InitialPlayerCount;
  },
): Player[] {
  const cloned = rawPlayers.map((player) => {
    const copy = { ...player };
    if (opts.gameMode !== "local" || opts.isFreeAdvisor) {
      delete copy.advisorTokens;
    }
    return copy;
  });
  const endowed =
    opts.gameMode === "local" && !opts.isFreeAdvisor
      ? withInitialAdvisorTokens(cloned, opts.playerCount)
      : cloned;
  return opts.gameMode === "local" && opts.isFreeWeapons
    ? replenishRosterFreeWeapons(endowed, opts.playerCount)
    : endowed;
}

export { buildOverlayAwards } from "./sessionPresentation";

interface UseGameSessionProps {
  endurance?: EnduranceSession;
  initialPlayers?: Player[];
  onReturnToMenu?: () => void;
  /** Online mode */
  gameMode?: 'local' | 'online';
  localPlayerId?: string;
  roomId?: string;
  initialMap?: RoundMap;
  initialCurrentPlayerIndex?: number;
  resumeCanvas?: OnlineCanvasSnapshot;
  slot?: number;
  token?: string;
  ws?: WebSocket;
  freeWeapons?: boolean;
  freeAdvisor?: boolean;
}

function useOnlineSessionRefs(resumeCanvas?: OnlineCanvasSnapshot) {
  const authoritySlotRef = useRef<number | null>(resumeCanvas?.authoritySlot ?? null);
  const authorityEpochRef = useRef(resumeCanvas?.authorityEpoch ?? 0);
  const lastAppliedShotIdRef = useRef(resumeCanvas?.lastAppliedShotId ?? 0);
  const lastSeenShotIdRef = useRef(resumeCanvas?.lastSeenShotId ?? 0);
  const lastAppliedShopEpochRef = useRef(resumeCanvas?.lastAppliedShopEpoch ?? 0);
  const lastCompletedRoundNumberRef = useRef(
    resumeCanvas?.lastCompletedRoundNumber ?? 0,
  );
  const shopSessionRef = useRef<ShopClientSessionState>(
    resumeCanvas?.shopSession ?? INITIAL_STATE.shopSession,
  );
  const pendingFireRef = useRef<PendingFireIntent | null>(
    resumeCanvas?.pendingFireIntent ?? null,
  );
  const lastAppliedZeusStrikeIdRef = useRef(
    resumeCanvas?.lastAppliedZeusStrikeId ?? 0,
  );

  return {
    authoritySlotRef,
    authorityEpochRef,
    lastAppliedShotIdRef,
    lastSeenShotIdRef,
    lastAppliedShopEpochRef,
    lastCompletedRoundNumberRef,
    shopSessionRef,
    pendingFireRef,
    lastAppliedZeusStrikeIdRef,
  };
}

export function useGameSession({
  endurance,
  initialPlayers,
  onReturnToMenu,
  gameMode = 'local',
  localPlayerId,
  roomId,
  initialMap,
  initialCurrentPlayerIndex,
  resumeCanvas,
  slot,
  token,
  ws,
  freeWeapons = false,
  freeAdvisor,
}: UseGameSessionProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<GameEngine | null>(null);
  const diagnosticsRef = useRef<ShotRecorder | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const gameWsRef = useRef<WebSocket | null>(null);
  const initialWsRef = useRef(ws);
  const roundEndFromNetworkRef = useRef(false);
  const {
    authoritySlotRef,
    authorityEpochRef,
    lastAppliedShotIdRef,
    lastSeenShotIdRef,
    lastAppliedShopEpochRef,
    lastCompletedRoundNumberRef,
    shopSessionRef,
    pendingFireRef,
    lastAppliedZeusStrikeIdRef,
  } = useOnlineSessionRefs(resumeCanvas);
  const fireRejectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const protocolMismatchRef = useRef(false);
  const combatSendRef = useRef<(message: object) => void>(() => {});
  const confirmFreeRoundRef = useRef<(roundNumber: number) => void>(() => {});
  const combatActiveShotIdRef = useRef<() => number | null>(() => null);
  // Appointment IDs only deduplicate broadcasts during this mounted session.
  // Reconnects restore the active Zeus from ZEUS_STATE without replaying the appointment.
  const lastZeusAppointmentIdRef = useRef(0);
  const pendingShotPreviewsRef = useRef<Map<number, ResolvedShotPreview>>(new Map());
  const submitShotEarningsRef = useRef<(preview: ResolvedShotPreview) => void>(() => {});
  /** Shop WS messages received before this client entered SHOP (SUMMARY/CELEBRATION lag). */
  const pendingShopFinishRef = useRef<{
    players: Player[];
    shopEpoch: number;
    nextRoundNumber: number;
    map: RoundMap;
  } | null>(null);
  const applyShopFinishRef = useRef<
    (players: Player[], shopEpoch: number, nextRoundNumber: number, map: RoundMap) => void
  >(() => {});

  const skipSavedCelebration = gameMode === "online" && freeWeapons && resumeCanvas?.gamePhase === "CELEBRATION";
  const [state, dispatch] = useReducer(
    gameCanvasReducer,
    { resume: resumeCanvas, skipCelebration: skipSavedCelebration },
    buildInitialCanvasState,
  );
  useCombatWakeLock(state);
  const phaseActive = isCanvasPhaseActive(state);
  const phaseActiveRef = useRef(phaseActive);
  const canvasLoopRef = useRef<CanvasLoopController | null>(null);
  const {
    gamePhase,
    shopPlayers,
    currentShopIndex,
    uiPlayers,
    currentManche,
    roundResult,
    lastRoundOutcome,
    wind: canvasWind,
    weather: canvasWeather,
    shopSession,
    lastAppliedShopEpoch,
    lastCompletedRoundNumber,
    lastSeenShotId,
  } = state;
  const displayedRoundResultRef = useRef(roundResult);
  useEffect(() => {
    displayedRoundResultRef.current = roundResult;
  }, [roundResult]);

  // Ref to avoid stale closure in engine callbacks registered in mount effect (gamePhase updates)
  const gamePhaseRef = useRef<GamePhase>(gamePhase);

  // Refs to avoid stale closures in the setTimeout-based AI shopping chain (process/advance).
  const shopPlayersRef = useRef<Player[]>([]);
  const currentShopIndexRef = useRef(0);
  /** Prevents double finishShopPhase from chained AI timeouts */
  const shopFinishingRef = useRef(false);
  const shopAiTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Snapshot des joueurs initiaux au montage (évite de mettre initialPlayers dans les deps du useEffect one-shot)
  const initialPlayersRef = useRef(initialPlayers);
  const [initialPlayerCount, setInitialPlayerCount] = useState<InitialPlayerCount>(
    () => requireInitialPlayerCount(matchStartRoster(initialPlayers).length),
  );
  const initialPlayerCountRef = useRef(initialPlayerCount);

  const advisorSession = useSessionAdvisor({ gameMode, engineRef, gamePhaseRef, initialPlayerCountRef,
    localPlayerId, resumeCanvas, endurance, freeWeapons, freeAdvisor });
  const { isFreeWeapons, controls } = advisorSession;
  const { advisor, isFreeAdvisor, advisorWallet } = controls;

  // Timer for round celebration fireworks (10s auto-advance or skip with SPACE)
  const celebrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const zeusAnnouncementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gustAnnouncementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gustLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gustAnnouncementIdRef = useRef(0);
  const gustAnnouncementActiveRef = useRef(false);
  const lastAnnouncedOnlineCycleRef = useRef<{ roundNumber: number; weatherCycle: number } | null>(null);

  // Sync refs to avoid stale closures
  useEffect(() => {
    phaseActiveRef.current = phaseActive;
    canvasLoopRef.current?.setPhaseActive(phaseActive);
  }, [phaseActive]);

  useEffect(() => {
    gamePhaseRef.current = gamePhase;
  }, [gamePhase]);

  useEffect(() => {
    shopPlayersRef.current = shopPlayers;
  }, [shopPlayers]);

  useEffect(() => {
    currentShopIndexRef.current = currentShopIndex;
  }, [currentShopIndex]);

  const currentMancheRef = useRef(1);
  useEffect(() => {
    currentMancheRef.current = state.currentManche;
  }, [state.currentManche]);

  useEffect(() => {
    shopSessionRef.current = shopSession;
  }, [shopSession, shopSessionRef]);

  useEffect(() => {
    lastAppliedShopEpochRef.current = lastAppliedShopEpoch;
  }, [lastAppliedShopEpoch, lastAppliedShopEpochRef]);

  useEffect(() => {
    lastCompletedRoundNumberRef.current = lastCompletedRoundNumber;
  }, [lastCompletedRoundNumber, lastCompletedRoundNumberRef]);

  useEffect(() => {
    lastSeenShotIdRef.current = lastSeenShotId;
  }, [lastSeenShotId, lastSeenShotIdRef]);

  useEffect(() => {
    if (state.fireRejection === null) return;
    const timeoutId = setTimeout(() => {
      if (fireRejectionTimerRef.current === timeoutId) {
        fireRejectionTimerRef.current = null;
      }
      dispatch({ type: "SET_FIRE_REJECTION", reason: null });
    }, FIRE_REJECTION_DURATION_MS);
    fireRejectionTimerRef.current = timeoutId;
    return () => {
      clearTimeout(timeoutId);
      if (fireRejectionTimerRef.current === timeoutId) {
        fireRejectionTimerRef.current = null;
      }
    };
  }, [state.fireRejection]);

  usePersistOnlineCanvas({
    gameMode,
    freeWeapons: isFreeWeapons,
    freeAdvisor: isFreeAdvisor,
    advisorPreferences: advisorSession.preferences,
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
    earningsOverlay: state.earningsOverlay,
    shopSession,
    lastAppliedShopEpoch,
    lastCompletedRoundNumber,
    lastSeenShotId,
    pendingFireIntent: state.pendingFireIntent,
    fireRejection: state.fireRejection,
    engineRef,
    authoritySlotRef,
    authorityEpochRef,
    lastAppliedShotIdRef,
    lastAppliedZeusStrikeIdRef,
  });

  const clearShopAiTimeout = useCallback((): void => {
    if (shopAiTimeoutRef.current !== null) {
      clearTimeout(shopAiTimeoutRef.current);
      shopAiTimeoutRef.current = null;
    }
  }, []);

  const sendCombatMessage = useCallback((obj: object): void => {
    combatSendRef.current(obj);
  }, []);

  /**
   * Online: parallel boutique — each human shops their own tank until they press Ready.
   * Local/hotseat: sequential index (classic).
   */
  const [localShopDone, setLocalShopDone] = useState(false);
  const localShopDoneRef = useRef(false);

  const onlineShopPlayer =
    gameMode === 'online' && localPlayerId
      ? shopPlayers.find((p) => p.id === localPlayerId) ?? null
      : null;

  const isLocalShopTurn =
    gameMode === 'online'
      ? !localShopDone && !!onlineShopPlayer?.isHuman
      : !localPlayerId ||
        (!!shopPlayers[currentShopIndex]?.isHuman &&
          shopPlayers[currentShopIndex]?.id === localPlayerId);

  /** Player shown in the shop UI (self online; sequential index offline). */
  const shopDisplayPlayer =
    gameMode === 'online'
      ? onlineShopPlayer
      : (shopPlayers[currentShopIndex] ?? null);

  const clearCelebrationTimer = useCallback(() => {
    if (celebrationTimerRef.current !== null) {
      clearTimeout(celebrationTimerRef.current);
      celebrationTimerRef.current = null;
    }
  }, []);

  const clearZeusAnnouncement = useCallback((): void => {
    if (zeusAnnouncementTimerRef.current !== null) {
      clearTimeout(zeusAnnouncementTimerRef.current);
      zeusAnnouncementTimerRef.current = null;
    }
    dispatch({ type: "HIDE_ZEUS_ANNOUNCEMENT" });
  }, []);

  const clearGustAnnouncement = useCallback((targetEngine?: GameEngine, reason?: "catch-up"): void => {
    if (gustAnnouncementTimerRef.current !== null) {
      clearTimeout(gustAnnouncementTimerRef.current);
      gustAnnouncementTimerRef.current = null;
    }
    // A replacement batch hides the banner without changing the original unlock deadline.
    const keepLock = reason === "catch-up";
    const lockTimer = gustLockTimerRef.current;
    const cancelLock = !keepLock && lockTimer !== null;
    if (cancelLock) {
      clearTimeout(lockTimer);
      gustLockTimerRef.current = null;
    }
    if (!keepLock) (targetEngine ?? engineRef.current)?.getTurnManager().setAnnouncementInputLocked(false);
    if (gustAnnouncementActiveRef.current || cancelLock) {
      gustAnnouncementActiveRef.current = false;
      dispatch({ type: "HIDE_GUST_ANNOUNCEMENT", keepLock });
    }
  }, []);

  const showGustAnnouncement = useCallback(
    (weather: LocalWeather, targetEngine?: GameEngine): void => {
      if (endurance) return;
      if (gustAnnouncementTimerRef.current !== null) {
        clearTimeout(gustAnnouncementTimerRef.current);
        gustAnnouncementTimerRef.current = null;
      }
      if (gustLockTimerRef.current !== null) {
        clearTimeout(gustLockTimerRef.current);
        gustLockTimerRef.current = null;
      }
      const announcementId = ++gustAnnouncementIdRef.current;
      gustAnnouncementActiveRef.current = true;
      (targetEngine ?? engineRef.current)?.getTurnManager().setAnnouncementInputLocked(true);
      dispatch({
        type: "SHOW_GUST_ANNOUNCEMENT",
        announcement: {
          announcementId,
          model: weather.model,
          gustSpeed: weather.gustSpeed,
          displayedAt: Date.now(),
        },
        lockControls: true,
      });
      gustLockTimerRef.current = setTimeout(() => {
        gustLockTimerRef.current = null;
        if (gustAnnouncementIdRef.current !== announcementId) return;
        (targetEngine ?? engineRef.current)?.getTurnManager().setAnnouncementInputLocked(false);
        dispatch({ type: "UNLOCK_GUST_CONTROLS", announcementId });
      }, GUST_ANNOUNCEMENT_LOCK_MS);
      gustAnnouncementTimerRef.current = setTimeout(() => {
        gustAnnouncementTimerRef.current = null;
        if (gustAnnouncementIdRef.current !== announcementId) return;
        gustAnnouncementActiveRef.current = false;
        (targetEngine ?? engineRef.current)?.getTurnManager().setAnnouncementInputLocked(false);
        dispatch({ type: "HIDE_GUST_ANNOUNCEMENT" });
      }, GUST_ANNOUNCEMENT_DURATION_MS);
    },
    [endurance],
  );

  const announceOnlineGust = useCallback(
    (roundNumber: number, weatherCycle: number, weather: GustV4Weather, targetEngine?: GameEngine): void => {
      if (gameMode !== "online" || endurance) return;
      // A replacement snapshot may replay older cycles of the same match.
      const last = lastAnnouncedOnlineCycleRef.current;
      if (last && (roundNumber < last.roundNumber ||
          (roundNumber === last.roundNumber && weatherCycle <= last.weatherCycle))) {
        // Reconstruction resets TurnManager. Its lock must still match the running timer.
        if (gustLockTimerRef.current !== null) {
          (targetEngine ?? engineRef.current)?.getTurnManager().setAnnouncementInputLocked(true);
        }
        return;
      }
      lastAnnouncedOnlineCycleRef.current = { roundNumber, weatherCycle };
      showGustAnnouncement(weather, targetEngine);
    },
    [gameMode, endurance, showGustAnnouncement],
  );

  const goToSummary = useCallback(() => {
    clearCelebrationTimer();
    const eng = engineRef.current;
    if (eng) {
      eng.clearRoundCelebration();
    }
    dispatch({ type: "GO_TO_SUMMARY" });
    gamePhaseRef.current = "SUMMARY";
  }, [clearCelebrationTimer]);

  const dismissEarningsOverlay = useCallback((): void => {
    dispatch({ type: "HIDE_EARNINGS" });
  }, []);

  // Stable render function that delegates to the engine
  const renderFrame = () => {
    const ctx = ctxRef.current;
    const engine = engineRef.current;
    if (ctx && engine) {
      engine.render(ctx);
    }
  };

  // react-doctor-disable-next-line react-doctor/effect-needs-cleanup
  useEffect(() => {
    const initialize = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // === CANVAS SETUP (never during render) ===
    canvas.width = CANVAS_WIDTH;
    canvas.height = CANVAS_HEIGHT;

    const ctx = canvas.getContext("2d", {
      alpha: false,
      desynchronized: true,
    });
    if (!ctx) return;

    ctxRef.current = ctx;

    // === GAME ENGINE ===
    const previousRNG = endurance ? getRNG() : null;
    if (endurance?.block) setRNG(createSeededRNG(endurance.block.seed));
    let engine: GameEngine;
    try { engine = new GameEngine(CANVAS_WIDTH, CANVAS_HEIGHT, {
      gravity: COMBAT_GRAVITY,
      baseShotSpeed: 420,
    }); } catch (error) {
      if (previousRNG) setRNG(previousRNG);
      endurance?.incident("exception", "ENGINE_CREATION_FAILED", 0, String(error));
      if (!endurance) throw error;
      return;
    }
    const tm = engine.getTurnManager();
    const resetGustAnnouncementTimers = () => {
      if (gustAnnouncementTimerRef.current !== null) {
        clearTimeout(gustAnnouncementTimerRef.current);
        gustAnnouncementTimerRef.current = null;
      }
      if (gustLockTimerRef.current !== null) {
        clearTimeout(gustLockTimerRef.current);
        gustLockTimerRef.current = null;
      }
      gustAnnouncementActiveRef.current = false;
      tm.setAnnouncementInputLocked(false);
    };
    let stopRendering = () => {};
    let stopped = false;
    const stopExecution = () => {
      if (stopped) return;
      stopped = true;
      if (engine.diagnosticSink && engine.getTankManager().getPlayers().length >= 2) {
        const snapshot = engine.captureDiagnosticState();
        engine.diagnosticSink({ kind: snapshot.inProgress ? "interrupted" : "current", snapshot });
        engine.diagnosticSink({ kind: "boundary", status: "execution-stopped", detail: { inProgress: snapshot.inProgress } });
      }
      clearShopAiTimeout(); clearCelebrationTimer();
      if (zeusAnnouncementTimerRef.current !== null) clearTimeout(zeusAnnouncementTimerRef.current);
      resetGustAnnouncementTimers();
      if (fireRejectionTimerRef.current !== null) clearTimeout(fireRejectionTimerRef.current);
      try { engine.stop(); tm.removeInputListeners(); }
      finally {
        stopRendering();
        if (previousRNG) setRNG(previousRNG);
        engineRef.current = null; ctxRef.current = null;
      }
    };
    const enduranceHost = {
      captureCurrent: () => engine.diagnosticSink?.({ kind: "current", snapshot: engine.captureDiagnosticState() }),
      stop: stopExecution,
      context: () => ({ players: structuredClone([...engine.getTankManager().getPlayers()]),
        heights: [...engine.getTerrain().getHeightmap()], materials: [...engine.getTerrain().getMaterials()], phase: gamePhaseRef.current, windForce: engine.getWindForce(), weather: engine.getWeather() }),
    };
    let diagnosticStrategy: AIByProfileStrategy | null = null;
    if ((import.meta.env.DEV || import.meta.env.MODE === "endurance") && (endurance || gameMode === "local")) {
      if (!endurance && !diagnosticsRef.current) diagnosticsRef.current = new ShotRecorder(crypto.randomUUID());
      const recorder = endurance?.recorder ?? diagnosticsRef.current!;
      engine.diagnosticFreeWeapons = isFreeWeapons;
      engine.diagnosticPhase = () => gamePhaseRef.current;
      engine.diagnosticSink = input => {
        if (endurance) endurance.diagnostic(input);
        else recorder.record(input);
      };
      const blockId = endurance?.block?.id;
      const observer = { emit: (event: Parameters<EnduranceSession["emit"]>[0]) => {
        if (stopped) return false;
        if (endurance) return endurance.block?.id === blockId && endurance.emit(event);
        recorder.record({ kind: "combat", event }); return true;
      } };
      endurance?.attach(enduranceHost, true);
      engine.combatObserver = observer; tm.combatObserver = observer;
      engine.getPhysicsEngine().onPhysicalObserved = observation => { observer.emit({ kind: "physical", observation }); };
      diagnosticStrategy = observedStrategy(new AIByProfileStrategy(() => !stopped && (!endurance || endurance.running)), observer);
      if (endurance) engine.setAIEngine(diagnosticStrategy);
      engine.getTankManager().onBulldozerDisplacement = (playerId, distance) => {
        observer.emit({ kind: "displacement", playerId, distance, recoil: tm.getCurrentPlayer()?.id === playerId });
      };
    }

    // Keep the existing deterministic combat RNG; the authoritative map consumes no draws here.
    if (gameMode === "online" && roomId && initialMap) {
      setRNG(createSeededRNG(seedFromRoomRound(roomId, initialMap.roundNumber)));
    }

    let onlineCombat: ReturnType<typeof attachOnlineCombat> | null = null;
    if (gameMode === "online" && roomId && slot != null && token) {
      onlineCombat = attachOnlineCombat({
        engine,
        advisor: advisorSession.online,
        refreshAdvisor: advisorSession.refresh,
        dispatch,
        roomId,
        slot,
        token,
        incomingWs: initialWsRef.current,
        freeWeapons: isFreeWeapons,
        gameWsRef,
        protocolMismatchRef,
        authoritySlotRef,
        authorityEpochRef,
        lastAppliedShotIdRef,
        lastSeenShotIdRef,
        lastAppliedShopEpochRef,
        lastCompletedRoundNumberRef,
        currentMancheRef,
        gamePhaseRef,
        shopSessionRef,
        shopPlayersRef,
        localShopDoneRef,
        pendingFireRef,
        fireRejectionTimerRef,
        pendingShotPreviewsRef,
        submitShotEarningsRef,
        roundEndFromNetworkRef,
        getDisplayedRoundResult: () => displayedRoundResultRef.current,
        applyShopFinish: (players, shopEpoch, nextRoundNumber, map) => {
          applyShopFinishRef.current(players, shopEpoch, nextRoundNumber, map);
        },
        clearCelebrationTimer,
        announceOnlineGust: (roundNumber, weatherCycle, weather) =>
          announceOnlineGust(roundNumber, weatherCycle, weather, engine),
        clearGustAnnouncement: (reason) => clearGustAnnouncement(engine, reason),
        setLocalShopDone,
        buildOverlayAwards,
      });
      combatSendRef.current = onlineCombat.send;
      confirmFreeRoundRef.current = onlineCombat.confirmFreeRound;
      combatActiveShotIdRef.current = onlineCombat.activeServerShotId;
    }

    // Avant setPlayers / syncTurn : le tour 1 publie le HUD pendant que la phase est déjà connue (#372).
    wireEngineSessionCallbacks({
      engine,
      endurance,
      dispatch,
      gameMode,
      localPlayerId,
      slot,
      sendCombatMessage,
      combatActiveShotId: () => combatActiveShotIdRef.current(),
      gamePhaseRef,
      currentMancheRef,
      lastCompletedRoundNumberRef,
      lastZeusAppointmentIdRef,
      lastAppliedZeusStrikeIdRef,
      zeusAnnouncementTimerRef,
      celebrationTimerRef,
      pendingShotPreviewsRef,
      submitShotEarningsRef,
      roundEndFromNetworkRef,
      clearZeusAnnouncement,
      showGustAnnouncement: (weather) => showGustAnnouncement(weather, engine),
      clearGustAnnouncement: () => clearGustAnnouncement(engine),
      clearCelebrationTimer,
      goToSummary,
      releaseDeadTargets: (deadIds) => advisor.releaseDeadTargets(deadIds),
    });

    // === PLAYERS: provenance MainMenu (via props) OU démo 2 joueurs (standalone / New Game) ===
    const rawPlayers = matchStartRoster(initialPlayersRef.current);
    const matchPlayerCount = requireInitialPlayerCount(rawPlayers.length);
    initialPlayerCountRef.current = matchPlayerCount;
    setInitialPlayerCount(matchPlayerCount);
    const players = seedMatchRoster(rawPlayers, {
      gameMode,
      isFreeWeapons,
      isFreeAdvisor,
      playerCount: matchPlayerCount,
    });

    // Online: set local player id BEFORE setPlayers so startFirstTurn locks input correctly.
    engine.setLocalMatch(gameMode !== "online");
    if (localPlayerId) {
      engine.setLocalPlayerId(localPlayerId);
    }

    let initialRoundPrepFailed = false;
    const resumed = resumeCanvas;
    if (resumed && resumed.uiPlayers.length >= 2) {
      if (!initialMap) throw new Error("INVALID_ROUND_MAP");
      engine.restoreRoundTerrain(resumed.map, initialMap);
      engine.getTankManager().setPlayers(resumed.uiPlayers.map((p) => ({ ...p })));
      engine.restoreRoundEarningsByPlayer(resumed.roundEarningsByPlayer);
      engine.setRoundNumber(resumed.map.roundNumber);
      gamePhaseRef.current = skipSavedCelebration ? "SUMMARY" : resumed.gamePhase;
      shopPlayersRef.current = resumed.shopPlayers;
      currentShopIndexRef.current = resumed.currentShopIndex;

      if (resumed.gamePhase === 'COMBAT') {
        tm.resumeForCombat();
        tm.setupInputListeners();
        if (typeof initialCurrentPlayerIndex === 'number' && Number.isInteger(initialCurrentPlayerIndex)) {
          tm.syncTurn(initialCurrentPlayerIndex);
        } else {
          tm.publishHud();
        }
      } else {
        engine.enterInterRoundPhase();
      }
      if (resumed.weather) {
        engine.setWindForce(0, resumed.weather);
      }
      dispatch({ type: "SET_UI_PLAYERS", players: resumed.uiPlayers });
    } else {
      try {
        if (gameMode === "online" && !initialMap) throw new Error("INVALID_ROUND_MAP");
        const scenario = endurance?.session.config.scenario;
        const prepared = scenario ? prepareScenarioRound(scenario, players, 1) : null;
        engine.setPlayers(prepared?.players ?? players, prepared?.map ?? (gameMode === "online" ? initialMap : undefined));
        endurance?.confirmRoundPreparation();
      } catch (error) {
        console.error("[Game] Initial round preparation failed", error);
        if (endurance) {
          endurance.cancelRoundPreparation();
          endurance.incident("exception", "ROUND_PREPARATION_FAILED", 0, String(error));
          return () => { stopExecution(); endurance.detach(enduranceHost); };
        }
        initialRoundPrepFailed = true;
        engine.enterInterRoundPhase();
        dispatch({ type: "SET_ROUND_PREPARATION_ERROR", reason: "EXHAUSTED" });
      }
      const roundNumber = initialMap?.roundNumber ?? 1;
      engine.setRoundNumber(roundNumber);
      currentMancheRef.current = roundNumber;
      dispatch({ type: "SET_CURRENT_MANCHE", roundNumber });
      if (gameMode === 'online' && typeof initialCurrentPlayerIndex === 'number' && Number.isInteger(initialCurrentPlayerIndex)) {
        tm.syncTurn(initialCurrentPlayerIndex);
      }
      dispatch({ type: "SET_UI_PLAYERS", players: [...engine.getTankManager().getPlayers()] });
    }

    if (gameMode === "online") tm.lockForCatchUp();

    const playerStats = players.reduce(
      (acc, p) => {
        if (p.isHuman) {
          acc.humanCount++;
        } else {
          acc.aiProfiles.push(p.aiProfile ?? "v1-random");
        }
        return acc;
      },
      { humanCount: 0, aiProfiles: [] as string[] }
    );

    // Endurance observations stay local and must not generate analytics traffic.
    if (!endurance) trackEvent("game_start", {
      playerCount: players.length,
      humanCount: playerStats.humanCount,
      aiCount: players.length - playerStats.humanCount,
      aiProfiles: playerStats.aiProfiles,
    });

    // L'IA locale reste après setPlayers : une décision ne doit pas partir avant
    // le verrou de rattrapage en ligne. L'endurance a déjà installé la sienne.
    if (!endurance) engine.setAIEngine(diagnosticStrategy ?? new AIByProfileStrategy());

    engineRef.current = engine;
    dispatch({ type: "SET_WIND", wind: engine.getWindForce(), weather: engine.getWeather() });

    // Start the internal physics loop
    engine.start();

    // === CONTINUOUS RENDERING LOOP ===
    const loopController = startCanvasLoop(
      () => {
        if (stopped) return;
        ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        renderFrame();
      },
      {
        canvas,
        initialPhaseActive: phaseActiveRef.current && !initialRoundPrepFailed,
      },
    );
    canvasLoopRef.current = loopController;
    stopRendering = () => {
      loopController.dispose();
      if (canvasLoopRef.current === loopController) {
        canvasLoopRef.current = null;
      }
    };

    return () => {
      stopExecution();
      endurance?.detach(enduranceHost);
      onlineCombat?.detach();
      lastAnnouncedOnlineCycleRef.current = null;
      if (gameMode === "online") resetRNG();
      combatSendRef.current = () => {};
      confirmFreeRoundRef.current = () => {};
      combatActiveShotIdRef.current = () => null;
      if (celebrationTimerRef.current !== null) {
        clearTimeout(celebrationTimerRef.current);
        celebrationTimerRef.current = null;
      }
      if (shopAiTimeoutRef.current !== null) {
        clearTimeout(shopAiTimeoutRef.current);
        shopAiTimeoutRef.current = null;
      }
      clearShopAiTimeout();
      clearCelebrationTimer();
      if (fireRejectionTimerRef.current !== null) {
        clearTimeout(fireRejectionTimerRef.current);
        fireRejectionTimerRef.current = null;
      }
      if (zeusAnnouncementTimerRef.current !== null) {
        clearTimeout(zeusAnnouncementTimerRef.current);
        zeusAnnouncementTimerRef.current = null;
      }
      resetGustAnnouncementTimers();

      tm.setFireIntentHandler(null);
      tm.onAuthoritativeShotSettled = undefined;
      tm.removeInputListeners();
      engineRef.current = null;
      ctxRef.current = null;
    };
    };
    if (!endurance) return initialize();
    // StrictMode's probe mount must not start a second real block or consume its RNG.
    let dispose: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (!endurance.ready) return;
      try { dispose = initialize(); }
      catch (error) { endurance.incident("exception", "SESSION_INITIALIZATION_FAILED", 0, String(error)); }
    }, 0);
    return () => { clearTimeout(timer); dispose?.(); };
  }, [announceOnlineGust, clearCelebrationTimer, clearGustAnnouncement, clearShopAiTimeout, clearZeusAnnouncement, goToSummary, showGustAnnouncement, endurance]); // eslint-disable-line react-hooks/exhaustive-deps -- one engine per mounted game session

  // Global SPACE to skip round celebration fireworks
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (typeof document !== "undefined" && document.querySelector("dialog[open]") !== null) return;
      if (
        gamePhaseRef.current === "CELEBRATION" &&
        (e.key === " " ||
          e.key === "Spacebar" ||
          e.key.toLowerCase() === "space")
      ) {
        e.preventDefault();
        goToSummary();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [goToSummary]);

  /** Canvas click = Spacebar: fire current human tank's selected weapon. */
  const handleCanvasClick = (): void => {
    const engine = engineRef.current;
    if (!engine) return;
    if (gamePhaseRef.current === "CELEBRATION") {
      goToSummary();
      return;
    }
    if (
      gamePhaseRef.current !== "COMBAT" &&
      gamePhaseRef.current !== "RESOLUTION"
    ) {
      return;
    }
    engine.getTurnManager().tryFire();
  };

  // Weapon selection from HUD (clicks). Delegates to TurnManager (decoupled)
  const handleWeaponSelect = (weaponId: WeaponId): void => {
    const engine = engineRef.current;
    if (!engine) return;
    const tm = engine.getTurnManager();
    tm.selectWeapon(weaponId);
  };

  const shopRoundHost: CompleteShopRoundHost = {
    endurance,
    gameMode,
    freeAdvisor: isFreeAdvisor,
    advisorWallet,
    get initialPlayerCount() {
      return initialPlayerCountRef.current;
    },
    roomId,
    localPlayerId,
    engineRef,
    shopFinishingRef,
    lastAppliedShopEpochRef,
    lastCompletedRoundNumberRef,
    gamePhaseRef,
    shopPlayersRef,
    pendingShopFinishRef,
    localShopDoneRef,
    currentMancheRef,
    currentShopIndexRef,
    shopSessionRef,
    shopAiTimeoutRef,
    dispatch,
    clearShopAiTimeout,
    clearCelebrationTimer,
    setLocalShopDone,
    sendCombatMessage,
  };

  const handleNextRound = (): void => {
    if (endurance && !endurance.ready) return;
    if (isFreeWeapons) {
      if (gameMode === "online") {
        if (gamePhaseRef.current === "SUMMARY") {
          confirmFreeRoundRef.current(lastCompletedRoundNumberRef.current);
        }
        return;
      }
      advanceToNextRoundDirect(shopRoundHost);
      return;
    }
    startShopPhase(shopRoundHost);
  };

  useEffect(() => {
    if (!endurance) return;
    endurance.setPhase(gamePhase);
    if (gamePhase !== "SUMMARY" || !endurance.ready) return;
    const timer = setTimeout(() => {
      if (!endurance.ready) return;
      if (endurance.block && endurance.block.roundsCompleted >= endurance.session.config.roundsPerBlock) endurance.finishPresentation();
      else if (isFreeWeapons) advanceToNextRoundDirect(shopRoundHost);
      else startShopPhase(shopRoundHost);
    }, 3000);
    return () => clearTimeout(timer);
  // The phase timer belongs to this block/phase, not to HUD renders.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endurance, gamePhase, isFreeWeapons]);

  const handleNewGameFromSummary = (): void => {
    if (gameMode === "online") {
      onReturnToMenu?.();
      return;
    }
    advisor.reset();
    clearGustAnnouncement();
    const engine = engineRef.current;
    if (engine) {
      engine.resetGame();
    }
    if (onReturnToMenu) {
      onReturnToMenu();
    }
  };

  const handleShopBuySell = (item: ShopItemId, delta: 1 | -1): void => {
    if (isFreeWeapons) return;
    shopBuySell(shopRoundHost, item, delta);
  };

  const handleShopReady = (): void => {
    if (isFreeWeapons) return;
    shopReady(shopRoundHost);
  };

  useEffect(() => {
    applyShopFinishRef.current = (players, shopEpoch, nextRoundNumber, map) => {
      applyAuthoritativeShopFinish(
        shopRoundHost,
        players,
        shopEpoch,
        nextRoundNumber,
        map,
      );
    };

    // No cleanup here: this effect refreshes handler refs on every render.
    // Clearing shopAiTimeout on each paint cancelled the local AI shop delay
    // (human Ready → overlay "IA fait ses achats…" → stuck until next round).
  });

  const handleNewGame = () => {
    advisor.reset();
    lastAnnouncedOnlineCycleRef.current = null;
    const engine = engineRef.current;
    clearGustAnnouncement(engine ?? undefined);
    if (!engine) return;

    const rawNewPlayers = createDemoPlayers();
    const nextPlayerCount = requireInitialPlayerCount(rawNewPlayers.length);
    initialPlayerCountRef.current = nextPlayerCount;
    setInitialPlayerCount(nextPlayerCount);
    if (diagnosticsRef.current) diagnosticsRef.current.context(crypto.randomUUID());
    engine.setAIEngine(observedStrategy(new AIByProfileStrategy(), engine.combatObserver));
    const newPlayers = seedMatchRoster(rawNewPlayers, {
      gameMode,
      isFreeWeapons,
      isFreeAdvisor,
      playerCount: nextPlayerCount,
    });
    const phaseBeforeReset = gamePhaseRef.current;
    gamePhaseRef.current = "COMBAT";
    try {
      engine.resetGame(newPlayers);
    } catch (error) {
      clearGustAnnouncement(engine);
      gamePhaseRef.current = phaseBeforeReset;
      console.error("[Game] New match preparation failed", error);
      dispatch({ type: "SET_ROUND_PREPARATION_ERROR", reason: "EXHAUSTED" });
      return;
    }
    engine.setRoundNumber(1);

    dispatch({ type: "RESET_GAME", newPlayers: [...engine.getTankManager().getPlayers()] });
    clearGustAnnouncement(engine);
    shopPlayersRef.current = [];
    currentShopIndexRef.current = 0;
    clearCelebrationTimer();
    // RESET_GAME efface le HUD publié pendant resetGame.
    engine.getTurnManager().publishHud();
    if (gameMode !== "online" && !endurance) {
      const nextWeather = engine.getWeather();
      if (nextWeather) showGustAnnouncement(nextWeather, engine);
    }
  };

  const retryRoundPreparation = (): void => {
    if (gameMode === "online") {
      const pending = shopSessionRef.current.pendingIntent;
      if (!isFreeWeapons && pending?.kind === "READY") {
        sendCombatMessage({ type: "SHOP_READY", shopEpoch: pending.shopEpoch, actionId: pending.actionId });
      } else {
        sendCombatMessage({ type: "REQUEST_GAME_START", protocolVersion: ONLINE_PROTOCOL_VERSION,
          roundNumber: currentMancheRef.current, lastSeenShotId: lastSeenShotIdRef.current,
          lastAppliedShopEpoch: lastAppliedShopEpochRef.current });
      }
      return;
    }
    if (gamePhaseRef.current === "SHOP") {
      finishShopPhase(shopRoundHost);
      return;
    }
    const engine = engineRef.current;
    if (!engine) return;
    if (isFreeWeapons && currentMancheRef.current > 1) {
      advanceToNextRoundDirect(shopRoundHost);
      return;
    }
    try {
      const players = seedMatchRoster(matchStartRoster(initialPlayersRef.current), {
        gameMode,
        isFreeWeapons,
        isFreeAdvisor,
        playerCount: initialPlayerCountRef.current,
      });
      engine.setPlayers(players);
      dispatch({ type: "SET_UI_PLAYERS", players: [...engine.getTankManager().getPlayers()] });
      dispatch({ type: "SET_ROUND_PREPARATION_ERROR", reason: null });
      const tm = engine.getTurnManager();
      tm.resumeForCombat();
      tm.publishHud();
    } catch (error) {
      console.error("[Game] Round preparation retry failed", error);
    }
  };

  const handleAdjustAngle = (delta: number): void => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.getTurnManager().adjustAngle(delta);
  };

  const handleAdjustPower = (delta: number): void => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.getTurnManager().adjustPower(delta);
  };

  const handleCycleWeapon = (delta: 1 | -1): void => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.getTurnManager().cycleWeapon(delta);
  };

  const handleFire = (): void => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.getTurnManager().tryFire();
  };

  return {
    diagnostics: (import.meta.env.DEV || import.meta.env.MODE === "endurance") ? {
      read: async (filter?: ArchiveFilter) => endurance ? endurance.exportArchive(filter) :
        diagnosticsRef.current ? filterArchive(diagnosticsRef.current.export(), filter) : null,
      capture: () => {
        const engine = engineRef.current;
        engine?.diagnosticSink?.({ kind: "current", snapshot: engine.captureDiagnosticState() });
      },
      mark: () => {
        if (endurance) endurance.markDiagnostic();
        else {
          const engine = engineRef.current;
          engine?.diagnosticSink?.({ kind: "current", snapshot: engine.captureDiagnosticState() });
          engine?.diagnosticSink?.({ kind: "boundary", status: "manual-incident", detail: null });
        }
      },
    } : undefined,
    ...controls,
    canvasRef,
    state,
    CANVAS_WIDTH,
    CANVAS_HEIGHT,
    handleCanvasClick,
    handleWeaponSelect,
    handleShopBuySell,
    handleShopReady,
    handleNextRound,
    retryRoundPreparation,
    handleNewGameFromSummary,
    handleNewGame,
    handleAdjustAngle,
    handleAdjustPower,
    handleCycleWeapon,
    handleFire,
    dismissEarningsOverlay,
    isLocalShopTurn,
    shopDisplayPlayer,
    localShopDone,
  };
}
