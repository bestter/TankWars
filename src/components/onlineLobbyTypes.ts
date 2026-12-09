import type { OnlineEntryMessage, OnlineParticipation } from '../utils/onlineParticipation';
import { type RoundMap } from "../game/round/prepareRound";
import type { Player } from '../types/player';

export type LobbyView = 'create' | 'waiting' | 'joining';

export type CopySlotStatus = 'copied' | 'failed';

export interface CopySlotFeedback {
  readonly status: CopySlotStatus;
  readonly appendAnnouncementSpace: boolean;
}

export interface SlotUI {
  slot: number;
  type: 'human' | 'ai';
  aiProfile?: string;
  url: string | null; // only for humans after create
}

export interface JoinedInfo {
  slot: number;
  name: string;
  type: 'human' | 'ai';
}

export interface OnlineLobbyProps {
  /** When provided via URL params we are in "join" mode for that slot */
  initialParticipation?: OnlineParticipation;
  initialRoomId?: string;
  initialSlot?: number;
  initialToken?: string;
  onPersistenceWarning?: (message: OnlineEntryMessage) => void;

  /** Called when the game actually starts (server sent GAME_START). Parent transitions to GameCanvas. */
  onStartGame: (players: Player[], meta: {
    roomId: string;
    localPlayerId: string;
    gameMode: 'online';
    freeAdvisor: boolean;
    freeWeapons: boolean;
    initialMap?: RoundMap;
    initialCurrentPlayerIndex?: number;
    slot?: number;
    token?: string;
    ws?: WebSocket;
  }) => void;

  /** Optional: return to the pure local MainMenu */
  onExitToLocalMenu?: () => void;
}
