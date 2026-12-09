import { ShotAdvisorPanel, type ShotAdvisorPanelProps } from "./advisor/ShotAdvisorPanel";
import { isAdvisorDepleted } from "./advisor/AdvisorController";
import { lazy, Suspense, useEffect, useRef } from "react";
const DiagnosticPanel = import.meta.env.DEV || import.meta.env.MODE === "endurance" ? lazy(() => import("./diagnostics/DiagnosticPanel")) : null;
import { PlayerStatusList } from "./PlayerStatusList";
import { isAimingInspectionVisible } from "./playerStatus";
import type { EnduranceSession } from "../game/endurance/session";
import { type RoundMap } from "../game/round/prepareRound";
import { useTranslation } from "react-i18next";
import type { Player } from "../types/player";
import { GameHUD } from "./GameHUD";
import { WindBanner } from "./WindBanner";
import { RoundSummary } from "./RoundSummary";
import { GameControlsExplanation } from "./GameControlsExplanation";
import { GameOverOverlay } from "./GameOverOverlay";
import { useGameSession } from "./useGameSession";
import { MobileControls } from "./MobileControls";
import type { OnlineCanvasSnapshot } from "../utils/onlineSession";
import { ShotEarningsOverlay } from "./ShotEarningsOverlay";
import type { FireRejectedReason } from "../game/online/protocol";
import { GameShopOverlay } from "./GameShopOverlay";
import type { GameCanvasState, GustAnnouncementState } from "./gameCanvasReducer";
import type { WeaponId } from "../types/weapon";
import type { ShopItemId } from "../game/shop/shopTransaction";
import { CombatStatusAnnouncer } from "./CombatStatusAnnouncer";
import { formatWindDisplay, type LocalWeather } from "../game/wind";
import { getWindDirectionKey } from "./windI18n";
import { getTerrainCursor, isAdvisorOpenForTurn } from "./combatWaitStatus";
import { ProtocolMismatchDialog, SessionErrorDialog } from "./RecoveryDialogs";

const FIRE_REJECTION_KEYS = {
  ZEUS_TURN: "fire_rejected_zeus_turn",
  MALFORMED: "fire_rejected_malformed",
  NOT_YOUR_TURN: "fire_rejected_not_your_turn",
  SHOT_IN_FLIGHT: "fire_rejected_shot_in_flight",
  ROUND_ENDED: "fire_rejected_round_ended",
  NO_AMMO: "fire_rejected_no_ammo",
  ILLEGAL_INVENTORY: "fire_rejected_illegal_inventory",
} as const satisfies Record<FireRejectedReason, string>;

export interface GameCanvasProps {
  endurance?: EnduranceSession;
  /** Joueurs pré-configurés depuis le MainMenu (phase initiale 'MENU'). Si absent → démo 2 joueurs. */
  initialPlayers?: Player[];
  /** Permet de retourner à l'écran titre (démontage engine + ressources). */
  onReturnToMenu?: () => void;
  quitConfirmationOpen?: boolean;
  /** Online multiplayer info (passed from lobby start) */
  gameMode?: "local" | "online";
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

function MenuButton({
  onReturnToMenu,
}: {
  readonly onReturnToMenu?: () => void;
}) {
  const { t } = useTranslation();
  if (!onReturnToMenu) return null;
  return (
    <div className="combat-topbar">
      <button
        type="button"
        className="combat-menu-btn"
        onClick={onReturnToMenu}
        title={t("btn_menu_title")}
      >
        {t("btn_menu")}
      </button>
    </div>
  );
}

function AimingPlayerStatus({
  players,
  gamePhase,
  turnInfo,
  gameMode,
  lockedTargetId,
  lockDisabled,
  onToggleLock,
}: {
  readonly players: GameCanvasState["playerStatus"];
  readonly gamePhase: GameCanvasState["gamePhase"];
  readonly turnInfo: GameCanvasState["turnInfo"];
  readonly gameMode: GameCanvasProps["gameMode"];
  readonly lockedTargetId?: string;
  readonly lockDisabled?: boolean;
  readonly onToggleLock?: (playerId: string) => void;
}) {
  if (!players || !turnInfo || !isAimingInspectionVisible({ gamePhase, turnInfo })) return null;
  return (
    <PlayerStatusList
      players={players}
      currentPlayerId={turnInfo.playerId}
      gameMode={gameMode === "online" ? "online" : "local"}
      lockedTargetId={lockedTargetId}
      lockDisabled={lockDisabled}
      onToggleLock={onToggleLock}
    />
  );
}

function CombatAdvisor({
  gameMode,
  gamePhase,
  turnInfo,
  advisor,
  disabled = false,
}: {
  readonly gameMode: GameCanvasProps["gameMode"];
  readonly gamePhase: GameCanvasState["gamePhase"];
  readonly turnInfo: GameCanvasState["turnInfo"];
  readonly advisor: ShotAdvisorPanelProps;
  readonly disabled?: boolean;
}) {
  const open = isAdvisorOpenForTurn({
    gameMode,
    gamePhase,
    turnInfo,
    advisorPlayerId: advisor.view.playerId,
  });
  if (!open) return null;
  const view =
    advisor.view.status === "calculating" && !advisor.view.playerId && turnInfo?.playerId
      ? { ...advisor.view, playerId: turnInfo.playerId }
      : advisor.view;
  return <ShotAdvisorPanel {...advisor} view={view} disabled={disabled} />;
}

function CombatHudOverlay({
  gameMode,
  round,
  gamePhase,
  wind,
  weather,
  turnInfo,
  controlsLocked = false,
  onWeaponSelect,
}: {
  readonly gameMode: GameCanvasProps["gameMode"];
  readonly round: number;
  readonly gamePhase: GameCanvasState["gamePhase"];
  readonly wind: number;
  readonly weather?: LocalWeather;
  readonly turnInfo: GameCanvasState["turnInfo"];
  readonly controlsLocked?: boolean;
  readonly onWeaponSelect: (weaponId: WeaponId) => void;
}) {
  const active = gamePhase === "COMBAT" || gamePhase === "RESOLUTION";
  if (!active) return null;
  return (
    <>
      <CombatStatusAnnouncer round={round} turnInfo={turnInfo} wind={weather?.baseSpeed ?? wind} gustSpeed={weather?.gustSpeed} />
      <div className="combat-hud-stack">
        <WindBanner windForce={wind} weather={weather} />
        <GameHUD
          turnInfo={turnInfo}
          gameMode={gameMode}
          controlsLocked={controlsLocked}
          onWeaponSelect={onWeaponSelect}
        />
      </div>
    </>
  );
}

function GustAnnouncementBanner({
  announcement,
}: {
  readonly announcement: GustAnnouncementState;
}) {
  const { t } = useTranslation();
  const gust = formatWindDisplay(announcement.gustSpeed);
  const isCalm = gust.direction === "CALM";
  const direction = t(getWindDirectionKey(gust));
  return (
    <div
      className={`gust-announcement ${isCalm ? "gust-announcement--calm" : "gust-announcement--active"}`}
      role="status"
      // Annonce vocale déjà assurée par CombatStatusAnnouncer pour éviter les doublons
      aria-live="off"
    >
      {!isCalm && (
        <span className="gust-announcement-arrow" aria-hidden="true">
          {gust.arrow}
        </span>
      )}
      <span>
        {isCalm
          ? t("gust_announcement_calm", { direction })
          : t("gust_announcement_active", { direction, strength: gust.strength })}
      </span>
    </div>
  );
}

function TransientOverlays({
  earningsOverlay,
  zeusAnnouncement,
  gustAnnouncement,
  fireRejection,
  protocolMismatch,
  quitConfirmationOpen,
  gamePhase,
  canvasWidth,
  canvasHeight,
  onDismissEarnings,
}: {
  readonly earningsOverlay: GameCanvasState["earningsOverlay"];
  readonly zeusAnnouncement: GameCanvasState["zeusAnnouncement"];
  readonly gustAnnouncement: GameCanvasState["gustAnnouncement"];
  readonly fireRejection: GameCanvasState["fireRejection"];
  readonly protocolMismatch: GameCanvasState["protocolMismatch"];
  readonly quitConfirmationOpen: boolean;
  readonly gamePhase: GameCanvasState["gamePhase"];
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly onDismissEarnings: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {earningsOverlay && (
        <ShotEarningsOverlay
          overlay={earningsOverlay}
          canvasWidth={canvasWidth}
          canvasHeight={canvasHeight}
          onDismiss={onDismissEarnings}
        />
      )}
      {zeusAnnouncement && (
        <div className="zeus-announcement" role="status" aria-live="polite">
          {t("zeus_appointed_announcement", { name: zeusAnnouncement.playerName })}
        </div>
      )}
      {gustAnnouncement &&
        gamePhase === "COMBAT" &&
        !protocolMismatch &&
        !quitConfirmationOpen && (
          <GustAnnouncementBanner announcement={gustAnnouncement} />
        )}
      {fireRejection && gamePhase === "COMBAT" && !protocolMismatch && (
        <div className="fire-rejection-toast" role="alert">
          {t(FIRE_REJECTION_KEYS[fireRejection])}
        </div>
      )}
      {protocolMismatch && <ProtocolMismatchDialog />}
    </>
  );
}

function roundSummaryPosition(
  state: GameCanvasState,
  online: boolean,
  freeWeapons?: boolean,
) {
  if (!online || !freeWeapons) return { round: state.currentManche };
  return {
    round: state.lastCompletedRoundNumber || state.currentManche,
    onlineReadiness: state.freeRoundReady,
  };
}

function RoundPhaseOverlay({
  state,
  gameMode,
  isLocalShopTurn,
  shopDisplayPlayer,
  localShopDone,
  freeWeapons,
  freeAdvisor,
  advisorWallet,
  quitConfirmationOpen,
  onNextRound,
  onNewGameFromSummary,
  onShopBuySell,
  onShopReady,
  onRetry,
  onReturnToMenu,
}: {
  readonly state: GameCanvasState;
  readonly gameMode: GameCanvasProps["gameMode"];
  readonly isLocalShopTurn: boolean;
  readonly shopDisplayPlayer: Player | null;
  readonly localShopDone: boolean;
  readonly freeWeapons?: boolean;
  readonly freeAdvisor?: boolean;
  readonly advisorWallet?: { tokens: number; purchasedThisVisit: number };
  readonly quitConfirmationOpen: boolean;
  readonly onNextRound: () => void;
  readonly onNewGameFromSummary: () => void;
  readonly onShopBuySell: (item: ShopItemId, delta: 1 | -1) => void;
  readonly onShopReady: () => void;
  readonly onRetry: () => void;
  readonly onReturnToMenu?: () => void;
}) {
  const { t } = useTranslation();
  if (state.protocolMismatch) return null;
  if (isBlockingModalErrorActive(state)) {
    return (
      <SessionErrorDialog
        roundPreparationError={state.roundPreparationError}
        networkError={state.networkError}
        onRetry={onRetry}
        onReturnToMenu={onReturnToMenu}
      />
    );
  }
  switch (state.gamePhase) {
    case "SUMMARY":
      return quitConfirmationOpen ? null : (
        <RoundSummary
          {...roundSummaryPosition(state, gameMode === "online", freeWeapons)}
          players={state.uiPlayers}
          result={state.roundResult}
          roundOutcome={state.lastRoundOutcome}
          onNextRound={onNextRound}
          onNewGame={onNewGameFromSummary}
          freeWeapons={freeWeapons}
          onRetryPreparation={onRetry}
        />
      );
    case "SHOP":
      return !quitConfirmationOpen && state.shopPlayers.length > 0 ? (
        <GameShopOverlay
          gameMode={gameMode}
          freeAdvisor={freeAdvisor}
          advisorWallet={advisorWallet}
          shopPlayers={state.shopPlayers}
          currentShopIndex={state.currentShopIndex}
          shopDisplayPlayer={shopDisplayPlayer}
          isLocalShopTurn={isLocalShopTurn}
          localShopDone={localShopDone}
          shopSession={state.shopSession}
          onBuySell={onShopBuySell}
          onReady={onShopReady}
        />
      ) : null;
    case "CELEBRATION":
      return <div className="celebration-banner">{t("celebration_banner")}</div>;
    case "GAME_OVER":
      return <GameOverOverlay winner={state.winner} />;
    default:
      return null;
  }
}

function NewGameButton({
  visible,
  onNewGame,
}: {
  readonly visible: boolean;
  readonly onNewGame: () => void;
}) {
  const { t } = useTranslation();
  if (!visible) return null;
  return (
    <button type="button" onClick={onNewGame} className="retro-newgame-btn">
      {t("btn_new_game")}
    </button>
  );
}

function InlineSessionErrors({
  suppressed,
  networkError,
  roundPreparationError,
  onRetry,
}: {
  readonly suppressed: boolean;
  readonly networkError: GameCanvasState["networkError"];
  readonly roundPreparationError: GameCanvasState["roundPreparationError"];
  readonly onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (suppressed) return null;
  return (
    <>
      {networkError && (
        <div role="alert">
          {t(networkError, { defaultValue: networkError })}{" "}
          <button type="button" className="combat-menu-btn" onClick={onRetry}>
            {t("btn_retry")}
          </button>
        </div>
      )}
      {roundPreparationError && (
        <div role="alert">
          {t(
            roundPreparationError === "NEW_GAME_REQUIRED"
              ? "round_new_game_required"
              : "round_preparation_failed",
          )}
          {roundPreparationError === "EXHAUSTED" && (
            <button type="button" className="combat-menu-btn" onClick={onRetry}>
              {t("btn_retry")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function isBlockingModalErrorActive(state: GameCanvasState): boolean {
  if (state.protocolMismatch) return true;
  return (
    (state.gamePhase === "SHOP" || state.gamePhase === "SUMMARY") &&
    Boolean(state.roundPreparationError || state.networkError)
  );
}

function noop(): void {}

function resolveAdvisorLockedTargetId(
  advisor: ReturnType<typeof useGameSession>["advisor"],
  playerId: string | undefined,
): string | undefined {
  if (advisor.lockFor) return advisor.lockFor(playerId);
  return advisor.view.playerId === playerId ? advisor.view.lockedTargetId : undefined;
}

function resolveAdvisorLockDisabled(
  advisor: ReturnType<typeof useGameSession>["advisor"],
  playerId: string | undefined,
): boolean {
  if (advisor.isDepletedFor) return advisor.isDepletedFor(playerId);
  if (!playerId || advisor.view.playerId !== playerId) return false;
  return isAdvisorDepleted(advisor.view, playerId, advisor.view.tokens ?? 0);
}

function CombatAuxiliaryHeader({
  endurance,
  gameMode,
  diagnostics,
}: {
  readonly endurance?: EnduranceSession;
  readonly gameMode?: "local" | "online";
  readonly diagnostics: ReturnType<typeof useGameSession>["diagnostics"];
}) {
  const { t } = useTranslation();
  if (endurance) return null;
  const showDiagnostics = gameMode === "local" && Boolean(diagnostics) && Boolean(DiagnosticPanel);
  return (
    <>
      <h1 className="visually-hidden">{t("combat_heading")}</h1>
      {showDiagnostics && diagnostics && DiagnosticPanel && (
        <Suspense fallback={null}>
          <DiagnosticPanel source={diagnostics} />
        </Suspense>
      )}
    </>
  );
}

export function GameCanvas({
  endurance,
  initialPlayers,
  onReturnToMenu,
  quitConfirmationOpen = false,
  gameMode,
  localPlayerId,
  roomId,
  initialMap,
  initialCurrentPlayerIndex,
  resumeCanvas,
  slot,
  token,
  ws,
  freeWeapons,
  freeAdvisor,
}: GameCanvasProps = {}) {
  const { t } = useTranslation();

  const {
    diagnostics,
    advisor,
    isFreeAdvisor,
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
    isLocalShopTurn,
    shopDisplayPlayer,
    advisorWallet,
    localShopDone,
    dismissEarningsOverlay,
  } = useGameSession({ endurance, initialPlayers, onReturnToMenu, gameMode, localPlayerId, roomId, initialMap, initialCurrentPlayerIndex, resumeCanvas, slot, token, ws, freeWeapons, freeAdvisor });

  const {
    gamePhase,
    wind,
    weather,
    turnInfo,
    showNewGameButton,
    earningsOverlay,
    zeusAnnouncement,
    gustAnnouncement,
    gustControlsLocked,
    fireRejection,
    protocolMismatch,
  } = state;

  const hasBlockingModalError = isBlockingModalErrorActive(state);
  const isGustControlsLocked = Boolean(gustControlsLocked);
  const isCombatActive = gamePhase === "COMBAT" || gamePhase === "RESOLUTION";
  const combatShellRef = useRef<HTMLDivElement>(null);
  const mobileControlsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const shell = combatShellRef.current;
    const controls = mobileControlsRef.current;
    if (!shell || !controls || typeof ResizeObserver !== "function") return;

    const observer = new ResizeObserver(([entry]) => {
      shell.style.setProperty("--combat-controls-height", `${entry.contentRect.height}px`);
    });
    observer.observe(controls);
    return () => observer.disconnect();
  }, []);
  const terrainCursor = getTerrainCursor({
    gameMode,
    gamePhase,
    turnInfo,
    advisorView: advisor.view,
    winner: state.winner,
    hasBlockingError: hasBlockingModalError,
  });
  const lockedTargetId = resolveAdvisorLockedTargetId(advisor, turnInfo?.playerId);
  const lockDisabled = resolveAdvisorLockDisabled(advisor, turnInfo?.playerId);
  const handleCanvasKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>): void => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      handleCanvasClick();
    }
  };

  return (
    <div className="combat-shell" ref={combatShellRef}>
      <CombatAuxiliaryHeader endurance={endurance} gameMode={gameMode} diagnostics={diagnostics} />
      <InlineSessionErrors
        suppressed={hasBlockingModalError}
        networkError={state.networkError}
        roundPreparationError={state.roundPreparationError}
        onRetry={retryRoundPreparation}
      />
      <MenuButton onReturnToMenu={endurance ? undefined : onReturnToMenu} />

      <div className="combat-battlefield">
        <CombatHudOverlay
          gameMode={gameMode}
          round={state.currentManche}
          gamePhase={gamePhase}
          wind={wind}
          weather={weather}
          turnInfo={turnInfo}
          controlsLocked={isGustControlsLocked}
          onWeaponSelect={handleWeaponSelect}
        />

        <div className="combat-canvas-stage">
          <TransientOverlays
            earningsOverlay={earningsOverlay}
            zeusAnnouncement={zeusAnnouncement}
            gustAnnouncement={gustAnnouncement}
            fireRejection={fireRejection}
            protocolMismatch={protocolMismatch}
            quitConfirmationOpen={quitConfirmationOpen}
            gamePhase={gamePhase}
            canvasWidth={CANVAS_WIDTH}
            canvasHeight={CANVAS_HEIGHT}
            onDismissEarnings={dismissEarningsOverlay}
          />

          <canvas
            ref={canvasRef}
            className="game-canvas"
            onClick={handleCanvasClick}
            onKeyDown={handleCanvasKeyDown}
            tabIndex={0}
            role="img"
            aria-label={t("canvas_game_aria_label")}
            style={{ cursor: isGustControlsLocked ? "wait" : terrainCursor }}
          />

          <RoundPhaseOverlay
            state={state}
            gameMode={gameMode}
            isLocalShopTurn={isLocalShopTurn}
            shopDisplayPlayer={shopDisplayPlayer}
            localShopDone={localShopDone}
            freeWeapons={freeWeapons}
            freeAdvisor={isFreeAdvisor}
            advisorWallet={advisorWallet}
            quitConfirmationOpen={quitConfirmationOpen}
            onNextRound={endurance ? noop : handleNextRound}
            onNewGameFromSummary={endurance ? noop : handleNewGameFromSummary}
            onShopBuySell={handleShopBuySell}
            onShopReady={handleShopReady}
            onRetry={retryRoundPreparation}
            onReturnToMenu={endurance ? undefined : onReturnToMenu}
          />
        </div>
      </div>

      <div className="combat-mobile-controls" ref={mobileControlsRef}>
        {isCombatActive && (
          <MobileControls
            turnInfo={turnInfo}
            disabled={quitConfirmationOpen || hasBlockingModalError || isGustControlsLocked}
            onAdjustAngle={handleAdjustAngle}
            onAdjustPower={handleAdjustPower}
            onCycleWeapon={handleCycleWeapon}
            onFire={handleFire}
          />
        )}
      </div>

      <AimingPlayerStatus
        players={state.playerStatus}
        gamePhase={gamePhase}
        turnInfo={turnInfo}
        gameMode={gameMode}
        lockedTargetId={lockedTargetId}
        lockDisabled={lockDisabled || isGustControlsLocked}
        onToggleLock={gameMode === "online" && advisor.view.playerId !== turnInfo?.playerId ? undefined : advisor.toggleLock}
      />

      <CombatAdvisor
        gameMode={gameMode}
        gamePhase={gamePhase}
        turnInfo={turnInfo}
        advisor={advisor}
        disabled={isGustControlsLocked}
      />

      {!hasBlockingModalError && gamePhase === "SUMMARY" && (
        <div className="retro-badge">PHASE: {gamePhase}</div>
      )}

      <NewGameButton visible={showNewGameButton} onNewGame={handleNewGame} />

      <GameControlsExplanation />
    </div>
  );
}
