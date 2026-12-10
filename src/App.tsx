import { captureOnlineEntry, cleanParticipationUrl, clearParticipation, readOnlineEntry, type OnlineParticipation, type OnlineEntryMessage } from './utils/onlineParticipation';
import { onlineEntryMessagesReducer } from './utils/onlineEntryMessages';
import { OnlinePersistenceAlerts } from './components/OnlinePersistenceAlerts';
import { Activity, lazy, Suspense, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "./App.css";
import { GameCanvas } from "./components/GameCanvas";
import { MainMenu } from "./components/MainMenu";
import { OnlineLobby } from "./components/OnlineLobby";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import type { Player } from "./types/player";
import { SEO } from './components/SEO';
import { OnlineQuitConfirmDialog } from './components/RecoveryDialogs';
import {
  clearOnlineSession,
} from "./utils/onlineSession";
import {
  appReducer,
  createInitialAppState,
  type OnlineMeta,
} from "./appReducer";
import { isHotseatOnlyBuild } from "./utils/deploymentMode";
import { ContactScreen } from "./contact/ContactScreen";
import { useContactRoute } from "./contact/useContactRoute";
import {
  type AppLanguage,
  isMenuEntryPath,
  menuPathForLanguage,
  resolveAppLanguage,
  stripExplicitLanguageQuery,
} from "./utils/siteRoutes";
// Vite replaces MODE at build time: outside endurance, the false branch removes
// this dynamic import and its dedicated modules. Keep the import inside the gate.
const EnduranceScreen = import.meta.env.MODE === "endurance"
  ? lazy(() => import("./components/endurance/EnduranceScreen").then(module => ({ default: module.EnduranceScreen })))
  : null;

interface AppScreenProps {
  readonly onEndurance?: () => void;
  readonly onContact?: () => void;
  readonly showContact: boolean;
  readonly showMenu: boolean;
  readonly showOnlineLobby: boolean;
  readonly isOnlineJoin: boolean;
  readonly onlineMultiplayerEnabled: boolean;
  readonly participation: OnlineParticipation | null;
  readonly players: Player[] | null;
  readonly onlineMeta: OnlineMeta | null;
  readonly resumeCanvas: ReturnType<typeof createInitialAppState>["resumeCanvas"];
  readonly freeWeapons: boolean;
  readonly freeAdvisor: boolean;
  readonly quitConfirmationOpen: boolean;
  readonly onStartLocalGame: (players: Player[], options?: { freeWeapons?: boolean; freeAdvisor?: boolean }) => void;
  readonly onStartOnlineGame: (
    players: Player[],
    meta: OnlineMeta & { gameMode: "online" },
  ) => void;
  readonly onHideOnlineLobby: () => void;
  readonly onReturnToMenu: () => void;
  readonly onPersistenceWarning: (message: OnlineEntryMessage) => void;
}

function AppScreen({
  showMenu,
  showOnlineLobby,
  isOnlineJoin,
  onlineMultiplayerEnabled,
  participation,
  players,
  onlineMeta,
  resumeCanvas,
  freeWeapons,
  freeAdvisor,
  quitConfirmationOpen,
  onStartLocalGame,
  onStartOnlineGame,
  onHideOnlineLobby,
  onReturnToMenu,
  onPersistenceWarning,
  onEndurance,
  onContact,
  showContact,
}: AppScreenProps) {
  if (!showMenu) {
    return (
      <div className="game-stage-shell">
        <GameCanvas
          initialPlayers={players ?? undefined}
          onReturnToMenu={onReturnToMenu}
          gameMode={onlineMeta ? "online" : "local"}
          localPlayerId={onlineMeta?.localPlayerId}
          roomId={onlineMeta?.roomId}
          initialMap={onlineMeta?.initialMap}
          initialCurrentPlayerIndex={onlineMeta?.initialCurrentPlayerIndex}
          resumeCanvas={resumeCanvas ?? undefined}
          slot={onlineMeta?.slot}
          token={onlineMeta?.token}
          ws={onlineMeta?.ws}
          freeWeapons={freeWeapons}
          freeAdvisor={freeAdvisor}
          quitConfirmationOpen={quitConfirmationOpen}
        />
      </div>
    );
  }

  if (showOnlineLobby) {
    return (
      <OnlineLobby
        initialRoomId={isOnlineJoin ? participation!.room : undefined}
        initialSlot={isOnlineJoin ? participation!.slot : undefined}
        initialToken={isOnlineJoin ? participation!.token : undefined}
        initialParticipation={participation ?? undefined}
        onPersistenceWarning={onPersistenceWarning}
        onStartGame={onStartOnlineGame}
        onExitToLocalMenu={onHideOnlineLobby}
      />
    );
  }

  return (
    <Activity mode={showContact ? "hidden" : "visible"}>
      <MainMenu
        onEndurance={onEndurance}
        onContact={onContact}
        onStartGame={onStartLocalGame}
        onPlayOnline={onlineMultiplayerEnabled ? onHideOnlineLobby : undefined}
      />
    </Activity>
  );
}

/**
 * Bestter's TankWars - Root App (src/App.tsx)
 *
 * Gère le gamePhase haut niveau (React-owned) :
 * - 'MENU' → affiche MainMenu (pas de Canvas → économies ressources)
 * - 'COMBAT' / autres → monte GameCanvas (qui gère son propre sous-état de phases internes + overlays)
 *
 * Au démarrage depuis le menu : les Player[] sont créés + passés à GameCanvas
 * qui les injecte dans l'engine (TerrainManager.generate + TankManager.spawnTanks faits à l'intérieur).
 */

function resolveActiveScreen(
  showEndurance: boolean,
  hasEnduranceScreen: boolean,
  showMenu: boolean,
  showOnlineLobby: boolean,
): "endurance" | "combat" | "online-lobby" | "menu" {
  if (showEndurance && hasEnduranceScreen) return "endurance";
  if (!showMenu) return "combat";
  if (showOnlineLobby) return "online-lobby";
  return "menu";
}

function useScreenScroll(activeScreen: ReturnType<typeof resolveActiveScreen> | 'contact', mainRef: React.RefObject<HTMLElement | null>) {
  const previousScreen = useRef(activeScreen);
  useLayoutEffect(() => {
    if (previousScreen.current === activeScreen) return;
    if (previousScreen.current === 'contact' && activeScreen === 'menu') {
      mainRef.current?.focus({ preventScroll: true });
    }
    previousScreen.current = activeScreen;
    window.scrollTo(0, 0);
  }, [activeScreen, mainRef]);
}

function readActiveLanguage(i18nInstance?: { resolvedLanguage?: string; language?: string }): AppLanguage {
  return resolveAppLanguage(i18nInstance?.resolvedLanguage ?? i18nInstance?.language);
}

function useMenuLanguageUrlSync(menuVisible: boolean, currentLang: AppLanguage): void {
  useEffect(() => {
    if (!menuVisible) return;
    const base = import.meta.env.BASE_URL;
    const targetPath = menuPathForLanguage(currentLang, base);
    const alignMenuEntry = () => {
      const { pathname, search, hash } = window.location;
      // A popstate may already point at Contact before React switches screens.
      if (!isMenuEntryPath(pathname, base)) return;
      const nextSearch = stripExplicitLanguageQuery(search);
      if (pathname === targetPath && search === nextSearch) return;
      try {
        window.history.replaceState(window.history.state, '', `${targetPath}${nextSearch}${hash}`);
      } catch (error) {
        // Le message du navigateur peut contenir l’URL complète, y compris une invitation.
        const reason = error instanceof DOMException && (error.name === 'SecurityError' || error.name === 'DataCloneError')
          ? error.name : 'Unexpected error';
        console.error('[TankWars] Menu language history update failed', reason);
      }
    };
    alignMenuEntry();
    window.addEventListener('popstate', alignMenuEntry);
    return () => window.removeEventListener('popstate', alignMenuEntry);
  }, [menuVisible, currentLang]);
}

function collectReturnToMenuMessages(): OnlineEntryMessage[] {
  const clearedCombat = clearOnlineSession();
  const clearedLobby = clearParticipation();
  const cleaned = cleanParticipationUrl();
  const nextMessages: OnlineEntryMessage[] = [];
  if (!clearedCombat || !clearedLobby) {
    nextMessages.push('online_storage_clear_failed');
  }
  if (!cleaned) {
    nextMessages.push('online_url_cleanup_failed');
  }
  return nextMessages;
}

function resolveLocalStartOptions(options?: { freeWeapons?: boolean; freeAdvisor?: boolean }): {
  freeWeapons: boolean;
  freeAdvisor: boolean;
} {
  const freeWeapons = options?.freeWeapons ?? false;
  return {
    freeWeapons,
    freeAdvisor: freeWeapons || (options?.freeAdvisor ?? false),
  };
}

function useOnlineEntryMessages(
  entry: ReturnType<typeof readOnlineEntry>,
  onlineMultiplayerEnabled: boolean,
) {
  const [messages, setMessages] = useReducer(onlineEntryMessagesReducer, []);
  const captured = useRef(false);

  useEffect(() => {
    const warn = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const key: unknown = event.detail;
      if (key === 'online_storage_clear_failed' || key === 'online_restore_unavailable') {
        setMessages({ type: 'add', messages: [key] });
      }
    };
    window.addEventListener('online-persistence-warning', warn);
    return () => window.removeEventListener('online-persistence-warning', warn);
  }, []);

  useEffect(() => {
    if (captured.current) return;
    captured.current = true;
    setMessages({ type: 'replace', messages: captureOnlineEntry(entry, onlineMultiplayerEnabled) });
  }, [entry, onlineMultiplayerEnabled]);

  const handlePersistenceWarning = (message: OnlineEntryMessage) => {
    setMessages({ type: 'add', messages: [message] });
  };
  const resetAfterReturnToMenu = () => {
    setMessages({ type: 'replace', messages: collectReturnToMenuMessages() });
  };

  return { messages, handlePersistenceWarning, resetAfterReturnToMenu };
}

function toOnlineMeta(meta: OnlineMeta & { gameMode: 'online' }): OnlineMeta {
  return {
    roomId: meta.roomId,
    localPlayerId: meta.localPlayerId,
    initialMap: meta.initialMap,
    freeAdvisor: meta.freeAdvisor,
    freeWeapons: meta.freeWeapons,
    initialCurrentPlayerIndex: meta.initialCurrentPlayerIndex,
    slot: meta.slot,
    token: meta.token,
    ws: meta.ws,
  };
}

function deriveAppShellViewState(params: {
  state: ReturnType<typeof createInitialAppState>;
  onlineMultiplayerEnabled: boolean;
  isOnlineJoin: boolean;
  showEndurance: boolean;
  onlineQuitConfirmRequestId: number | null;
}) {
  const { state, onlineMultiplayerEnabled, isOnlineJoin, showEndurance, onlineQuitConfirmRequestId } = params;
  const showOnlineLobby =
    onlineMultiplayerEnabled &&
    !state.onlineMatchStarted &&
    (isOnlineJoin || state.forceShowOnlineLobby);
  const showMenu = state.phase === "MENU" && state.players === null;
  const quitConfirmationOpen =
    onlineQuitConfirmRequestId !== null && Boolean(state.onlineMeta);
  const gameScreen = resolveActiveScreen(
    showEndurance,
    Boolean(EnduranceScreen),
    showMenu,
    showOnlineLobby,
  );
  return {
    showOnlineLobby,
    showMenu,
    quitConfirmationOpen,
    gameScreen,
    shellClassName: `app-shell${showMenu ? " app-shell--menu" : ""}`,
  };
}

function App() {
  const [showEndurance, setShowEndurance] = useState(false);
  const [onlineQuitConfirmRequestId, setOnlineQuitConfirmRequestId] = useState<number | null>(null);
  const nextOnlineQuitConfirmRequestIdRef = useRef(0);
  const mainRef = useRef<HTMLElement>(null);
  const { t, i18n } = useTranslation();
  const currentLang = readActiveLanguage(i18n);
  const hotseatOnly = isHotseatOnlyBuild();
  const onlineMultiplayerEnabled = !hotseatOnly;
  const [entry] = useState(() => readOnlineEntry(onlineMultiplayerEnabled));
  const [participation, setParticipation] = useState(entry.participation);
  const { messages, handlePersistenceWarning, resetAfterReturnToMenu } = useOnlineEntryMessages(
    entry,
    onlineMultiplayerEnabled,
  );
  const [state, dispatch] = useReducer(appReducer, entry.session, createInitialAppState);
  const isOnlineJoin = participation !== null;
  const { showOnlineLobby, showMenu, quitConfirmationOpen, gameScreen, shellClassName } =
    deriveAppShellViewState({
      state,
      onlineMultiplayerEnabled,
      isOnlineJoin,
      showEndurance,
      onlineQuitConfirmRequestId,
    });

  const handleStartGame = (initialPlayers: Player[], options?: { freeWeapons?: boolean; freeAdvisor?: boolean }): void => {
    const { freeWeapons, freeAdvisor } = resolveLocalStartOptions(options);
    dispatch({ type: "START_LOCAL_GAME", players: initialPlayers, freeWeapons, freeAdvisor });
  };

  const handleStartOnlineGame = (
    initialPlayers: Player[],
    meta: OnlineMeta & { gameMode: 'online' },
  ): void => {
    dispatch({ type: "START_ONLINE_GAME", players: initialPlayers, meta: toOnlineMeta(meta) });
  };

  const handleReturnToMenu = (): void => {
    setOnlineQuitConfirmRequestId(null);
    dispatch({ type: "RETURN_TO_MENU" });
    setParticipation(null);
    resetAfterReturnToMenu();
  };

  const handleReturnToLobbyOrMenu = (): void => {
    if (state.onlineMeta) {
      nextOnlineQuitConfirmRequestIdRef.current += 1;
      setOnlineQuitConfirmRequestId(nextOnlineQuitConfirmRequestIdRef.current);
      return;
    }
    handleReturnToMenu();
  };

  const { players, onlineMeta, resumeCanvas } = state;
  const { contactAvailable, showContact, openContact, closeContact, navigationFailed } = useContactRoute(
    gameScreen === 'menu',
    hotseatOnly,
    currentLang,
  );
  useScreenScroll(showContact ? 'contact' : gameScreen, mainRef);

  const menuVisible = gameScreen === 'menu' && !showContact;
  useMenuLanguageUrlSync(menuVisible, currentLang);

  const handleOnlineMenuToggle = (): void => {
    if (showOnlineLobby) {
      dispatch({ type: "HIDE_ONLINE_LOBBY" });
      handleReturnToMenu();
      return;
    }
    dispatch({ type: "SHOW_ONLINE_LOBBY" });
  };

  return (
    <div className={shellClassName}>
      {!showContact && <SEO page="home" />}
      <header className="app-header">
        <a
          href="#main-content"
          className="skip-link visually-hidden"
          onClick={() => {
            mainRef.current?.focus();
          }}
        >
          {t("skip_to_content")}
        </a>
        {/* Sélecteur de langue disponible partout */}
        <div className="app-header-lang">
          <LanguageSwitcher />
        </div>
      </header>

      <main ref={mainRef} id="main-content" tabIndex={-1} className="app-main">
        <OnlinePersistenceAlerts messages={messages} />
        {navigationFailed && gameScreen === 'menu' && (
          <p className="contact-error" role="alert">{t('contact_navigation_error')}</p>
        )}
        {showEndurance && EnduranceScreen ? (
          <Suspense fallback={<p>{t("endurance_loading")}</p>}>
            <EnduranceScreen onExit={() => setShowEndurance(false)} />
          </Suspense>
        ) : (
          <AppScreen
            onEndurance={EnduranceScreen ? () => setShowEndurance(true) : undefined}
            onContact={openContact}
            showContact={showContact}
            showMenu={showMenu}
            showOnlineLobby={showOnlineLobby}
            isOnlineJoin={isOnlineJoin}
            onlineMultiplayerEnabled={onlineMultiplayerEnabled}
            participation={participation}
            players={players}
            onlineMeta={onlineMeta}
            resumeCanvas={resumeCanvas}
            freeWeapons={state.freeWeapons}
            freeAdvisor={state.freeAdvisor}
            quitConfirmationOpen={quitConfirmationOpen}
            onStartLocalGame={handleStartGame}
            onStartOnlineGame={handleStartOnlineGame}
            onHideOnlineLobby={handleOnlineMenuToggle}
            onReturnToMenu={handleReturnToLobbyOrMenu}
            onPersistenceWarning={handlePersistenceWarning}
          />
        )}
        <ContactScreen onBack={closeContact} available={contactAvailable} visible={showContact} />
        {quitConfirmationOpen && (
          <OnlineQuitConfirmDialog
            key={onlineQuitConfirmRequestId}
            onCancel={() => setOnlineQuitConfirmRequestId(null)}
            onConfirm={handleReturnToMenu}
          />
        )}
      </main>
    </div>
  );
}

export default App;
