/**
 * TankWars Online - Shared network / room protocol types (strict, zero any).
 * Used by the client OnlineLobby + useGameSession (online mode) and by the Cloudflare Worker/DO.
 */

import type {
  GameStartMessage,
  RoomSettings,
  ClientFireMessage,
  ShotMessage,
  StateUpdateMessage,
} from '../game/online/protocol';
import type { TankColor } from '../game/tankColors';

/** Configuration chosen by the host when creating the room. */
export interface RoomSlotConfig {
  type: 'human' | 'ai';
  /** Only for type === 'ai' */
  aiProfile?: 'v1-random' | 'v2-heuristic' | 'v3-sniper' | 'v4-smart';
  color?: TankColor;
  id?: string;
  /**
   * Reserved tank name (#491). Only the host's seat (the first human seat) and AI seats
   * may carry one; each guest chooses their own name when joining.
   */
  name?: string;
}

export interface CreateRoomRequest {
  freeAdvisor?: boolean;
  freeWeapons?: boolean;
  numPlayers: 2 | 3 | 4;
  /** When supplied, exactly numPlayers entries ordered by slot. */
  slots?: RoomSlotConfig[];
}

export interface RoomSlotInfo {
  slot: number;
  type: 'human' | 'ai';
  aiProfile?: string;
  color?: TankColor;
  /** Name reserved at creation: the host's seat and every AI seat (#491). */
  name?: string;
  /** Full absolute URL the player must open (only present for human slots) */
  url: string | null;
}

export interface LobbyRoomSettings extends RoomSettings {
  numPlayers: 2 | 3 | 4;
}

export interface LobbyInvitationSettings extends LobbyRoomSettings {
  color?: TankColor;
  /** Name already reserved for this seat; the join form then shows it read-only. */
  reservedName?: string;
  /** Every name already reserved in the room, used to pre-validate the guest's choice. */
  takenNames: string[];
}

export interface CreateRoomResponse extends LobbyRoomSettings {
  ok: true;
  roomId: string;
  slots: RoomSlotInfo[];
}

/** Shared strict combat protocol aliases. */
export type { ClientFireMessage };
export type ServerShotMessage = ShotMessage;

/** Shared protocol alias; protocol.ts owns the wire contract. */
export type ServerStateUpdate = StateUpdateMessage;

/** Sent once when the lobby is full and the game begins. */
export type ServerGameStartMessage = GameStartMessage;

/** Roster update while still in the waiting lobby: present seats (connected humans + AI). */
export interface ServerRosterUpdate extends LobbyRoomSettings {
  type: 'ROSTER_UPDATE';
  roster: Array<{ slot: number; name: string; type: 'human' | 'ai'; color?: TankColor; aiProfile?: string }>;
  /** Authoritative colors indexed by seat, including humans who have yet to connect. */
  slotColors?: TankColor[];
  /** Reserved names indexed by seat (null until a guest's name is accepted), kept across disconnections. */
  slotNames?: Array<string | null>;
  /** True when the match has already started (late reconnect / catch-up). */
  gameStarted?: boolean;
}

export type ServerGameMessage =
  | ServerGameStartMessage
  | ServerShotMessage
  | ServerStateUpdate
  | ServerRosterUpdate;

export type ClientGameMessage = ClientFireMessage;

/** Internal / helper for the DO (not sent on wire) */
export interface RoomConfig {
  roomId: string;
  numPlayers: 2 | 3 | 4;
  slotConfigs: RoomSlotConfig[];
}
