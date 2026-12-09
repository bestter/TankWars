import { type RoundMap } from "./game/round/prepareRound";
import type { GamePhase } from "./types/game";
import type { Player } from "./types/player";
import type {
  OnlineCanvasSnapshot,
  PersistedOnlineSession,
} from "./utils/onlineSession";

export interface OnlineMeta {
  freeAdvisor?: boolean;
  freeWeapons?: boolean;
  roomId: string;
  localPlayerId: string;
  initialMap?: RoundMap;
  initialCurrentPlayerIndex?: number;
  slot?: number;
  token?: string;
  ws?: WebSocket;
}

export interface AppState {
  phase: GamePhase;
  players: Player[] | null;
  onlineMeta: OnlineMeta | null;
  forceShowOnlineLobby: boolean;
  onlineMatchStarted: boolean;
  resumeCanvas: OnlineCanvasSnapshot | null;
  freeWeapons: boolean;
  freeAdvisor: boolean;
}

export type AppAction =
  | { type: "START_LOCAL_GAME"; players: Player[]; freeWeapons?: boolean; freeAdvisor?: boolean }
  | {
      type: "START_ONLINE_GAME";
      players: Player[];
      meta: OnlineMeta;
    }
  | { type: "RETURN_TO_MENU" }
  | { type: "SHOW_ONLINE_LOBBY" }
  | { type: "HIDE_ONLINE_LOBBY" };

export function createInitialAppState(
  savedSession: PersistedOnlineSession | null,
): AppState {
  return {
    phase: savedSession ? "COMBAT" : "MENU",
    players: savedSession?.players ?? null,
    onlineMeta: savedSession?.meta ?? null,
    forceShowOnlineLobby: false,
    onlineMatchStarted: !!savedSession,
    resumeCanvas: savedSession?.canvas ?? null,
    freeWeapons: savedSession?.meta.freeWeapons ?? false,
    freeAdvisor: savedSession?.meta.freeAdvisor ?? !!savedSession,
  };
}

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "START_LOCAL_GAME": {
      const freeWeapons = action.freeWeapons ?? false;
      const freeAdvisor = freeWeapons || (action.freeAdvisor ?? false);
      return {
        ...state,
        players: action.players,
        freeWeapons,
        freeAdvisor,
        phase: "COMBAT",
      };
    }
    case "START_ONLINE_GAME": {
      const freeWeapons = action.meta.freeWeapons ?? false;
      return {
        ...state,
        players: action.players,
        onlineMeta: action.meta,
        resumeCanvas: null,
        onlineMatchStarted: true,
        forceShowOnlineLobby: false,
        freeWeapons,
        freeAdvisor: freeWeapons || (action.meta.freeAdvisor ?? true),
        phase: "COMBAT",
      };
    }
    case "RETURN_TO_MENU":
      return {
        ...state,
        players: null,
        onlineMeta: null,
        resumeCanvas: null,
        onlineMatchStarted: false,
        forceShowOnlineLobby: false,
        freeWeapons: false,
        freeAdvisor: false,
        phase: "MENU",
      };
    case "SHOW_ONLINE_LOBBY":
      return { ...state, forceShowOnlineLobby: true };
    case "HIDE_ONLINE_LOBBY":
      return { ...state, forceShowOnlineLobby: false };
    default:
      return state;
  }
}
