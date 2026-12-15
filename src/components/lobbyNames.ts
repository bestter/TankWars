import type { TFunction } from 'i18next';
import type { JoinNameRejectedMessage } from '../game/online/protocol';
import {
  DEFAULT_AI_PROFILE,
  findFreePlayerName,
  getPlayerNameIssue,
  getUniqueAiName,
  hasUniquePlayerNames,
  isReservedPlayerName,
  normalizePlayerName,
  PLAYER_NAME_MAX_LENGTH,
  type NamedPlayerConfig,
  type PlayerNameIssue,
} from '../game/playerNames';
import type { AiProfile } from '../types/player';
import type { JoinNameError, LobbySlotConfig } from './onlineLobbyTypes';
import { getAiBaseName, getFreeHumanName } from './playerNameUi';

/** Stable validation id of the host's name, whatever seat the host occupies. */
export const HOST_NAME_ID = 'host';

/** The host occupies the first human seat (#491); -1 when every seat is an AI. */
export function hostSeatIndex(configs: readonly LobbySlotConfig[]): number {
  return configs.findIndex((cfg) => cfg.type === 'human');
}

export function seatAiProfile(cfg: LobbySlotConfig): AiProfile {
  return cfg.aiProfile ?? DEFAULT_AI_PROFILE;
}

/** Names the host chooses at creation: their own and each AI's, in seat order. */
export function namedLobbySeats(configs: readonly LobbySlotConfig[], hostName: string): NamedPlayerConfig[] {
  const hostSlot = hostSeatIndex(configs);
  const named: NamedPlayerConfig[] = [];
  configs.forEach((cfg, index) => {
    if (index === hostSlot) {
      named.push({ id: HOST_NAME_ID, name: hostName, isHuman: true });
    } else if (cfg.type === 'ai') {
      named.push({ id: cfg.id, name: cfg.name ?? '', isHuman: false, aiProfile: seatAiProfile(cfg) });
    }
  });
  return named;
}

/** As in the local menu: count other AIs of the same profile, even renamed, then skip taken suffixes. */
export function lobbyAiName(
  t: TFunction,
  profile: AiProfile,
  configs: readonly LobbySlotConfig[],
  hostName: string,
  index: number,
): string {
  const seatId = configs[index]?.id;
  const others = namedLobbySeats(configs, hostName).filter((entry) => entry.id !== seatId);
  return getUniqueAiName(getAiBaseName(t, profile), profile, others, -1);
}

/** A reserved-name list received from the room: valid, unique names, at most one per seat. */
export function readReservedNameList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 4 || !value.every(isReservedPlayerName) ||
      !hasUniquePlayerNames(value)) return null;
  return [...value];
}

export function isNameTaken(name: string, takenNames: readonly string[]): boolean {
  const normalized = normalizePlayerName(name);
  return takenNames.some((taken) => normalizePlayerName(taken) === normalized);
}

/** Seat number shown to a guest; an invitation without a seat falls back to the first one. */
export function guestSeatNumber(slot: number | undefined): number {
  return (slot ?? 0) + 1;
}

/** Names the guest must avoid: the invitation's reservations and those learned from a refusal. */
export function guestTakenNames(
  invitationTakenNames: readonly string[] | undefined,
  rejectedTakenNames: readonly string[],
): string[] {
  return [...(invitationTakenNames ?? []), ...rejectedTakenNames];
}

/**
 * The guest's name field (#491): the seat's reserved name, shown read-only; otherwise the
 * guest's own draft, never overwritten; otherwise the seat suggestion moved past taken names.
 */
export function resolveGuestName(
  reservedName: string | undefined,
  draft: string | null,
  suggestion: string,
  takenNames: readonly string[],
): string {
  return reservedName ?? draft ?? findFreePlayerName(suggestion, takenNames);
}

/**
 * Free name proposed after a refusal: derived from a name already taken (`Alice-1`, `Alice-2`…),
 * otherwise the seat's free suggestion. The echo of a refused name is cut to 64 units then
 * trimmed, so a too long name can come back looking valid: only a duplicate is derived from it.
 */
export function suggestionAfterRejection(
  t: TFunction,
  rejection: Pick<JoinNameRejectedMessage, 'reason' | 'name' | 'takenNames'>,
  seatNumber: number,
): string {
  return rejection.reason === 'DUPLICATE' && getPlayerNameIssue(rejection.name) === null
    ? findFreePlayerName(rejection.name, rejection.takenNames, 1)
    : getFreeHumanName(t, seatNumber, rejection.takenNames);
}

/** Shared by the host, AI and guest name fields. */
export function playerNameIssueMessage(t: TFunction, issue: PlayerNameIssue): string {
  if (issue === 'EMPTY') return t('player_name_empty_error');
  if (issue === 'MALFORMED') return t('player_name_malformed_error');
  return t('player_name_too_long_error', { max: PLAYER_NAME_MAX_LENGTH });
}

/** The guest's field error, naming the refused or taken name (#491). */
export function joinNameErrorMessage(t: TFunction, error: JoinNameError): string {
  if (error.kind === 'TAKEN') return t('join_name_taken_error', { name: error.name });
  if (error.kind !== 'REJECTED') return playerNameIssueMessage(t, error.kind);
  if (error.reason === 'MALFORMED') return playerNameIssueMessage(t, error.reason);
  if (error.reason === 'DUPLICATE') return t('join_name_rejected_duplicate', { name: error.name });
  return error.name.trim()
    ? t('join_name_rejected_invalid', { name: error.name })
    : t('join_name_rejected_empty');
}
