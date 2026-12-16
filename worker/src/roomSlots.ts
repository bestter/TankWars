import {
  DEFAULT_AI_PROFILE,
  PLAYER_NAME_MAX_LENGTH,
  findFreePlayerName,
  getPlayerNameIssue,
  getUniqueAiName,
  hasUniquePlayerNames,
  type NamedPlayerConfig,
} from '../../src/game/playerNames';
import type { AiProfile } from '../../src/types/player';

interface RequestedRoomSlot {
  type: 'human' | 'ai';
  aiProfile?: string;
  color?: unknown;
  name?: unknown;
}

/** Both creation endpoints validate the seat shape before resolving colors and names as a group. */
export function isRequestedRoomSlot(value: unknown): value is RequestedRoomSlot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return 'type' in value && (value.type === 'human' || value.type === 'ai')
    && (!('aiProfile' in value) || value.aiProfile === undefined || typeof value.aiProfile === 'string');
}

/** Base AI names, identical in the French and English locales (`ai_name_*`). */
const AI_BASE_NAMES: Record<AiProfile, string> = {
  'v1-random': 'Simple',
  'v2-heuristic': 'OK',
  'v3-sniper': 'Sniper',
  'v4-smart': 'Expert',
};

function seatProfile(aiProfile: string | undefined): AiProfile {
  return aiProfile !== undefined && Object.hasOwn(AI_BASE_NAMES, aiProfile)
    ? aiProfile as AiProfile
    : DEFAULT_AI_PROFILE;
}

/** Server default for a human seat, matching the French client suggestion (`Joueur-1`, `Joueur 2`…). */
function defaultHumanName(slot: number): string {
  return slot === 0 ? 'Joueur-1' : `Joueur ${slot + 1}`;
}

/** Repair only damaged reservations, keeping all valid names ahead of any repair (#491). */
export function recoverSeatNames(
  seats: ReadonlyArray<{ type: 'human' | 'ai'; aiProfile?: string }>,
  names: ReadonlyArray<string | null>,
): Array<string | null> | null {
  if (names.length !== seats.length) return null;
  const taken = names.filter((name): name is string => name !== null && getPlayerNameIssue(name) === null);
  return names.map((name, slot) => {
    // v8 could slice through an emoji within the length limit. Leave other invalid names for the caller to reject.
    if (name === null || name.trim().length > PLAYER_NAME_MAX_LENGTH || getPlayerNameIssue(name) !== 'MALFORMED') return name;
    const base = name.replace(/\p{Surrogate}/gu, '').trim();
    const fallback = seats[slot].type === 'human'
      ? defaultHumanName(slot)
      : AI_BASE_NAMES[seatProfile(seats[slot].aiProfile)];
    const recovered = findFreePlayerName(base || fallback, taken);
    taken.push(recovered);
    return recovered;
  });
}

/**
 * Fills the missing names of every AI seat, and of `humanSlot` when given, in seat order.
 * Each generated name avoids every name already reserved, as the local menu does.
 */
export function fillReservedSeatNames(
  seats: ReadonlyArray<{ type: 'human' | 'ai'; aiProfile?: string }>,
  names: ReadonlyArray<string | null>,
  humanSlot: number | null,
): Array<string | null> {
  const filled = seats.map((_, slot) => names[slot] ?? null);
  for (const [slot, seat] of seats.entries()) {
    if (filled[slot] !== null || (seat.type === 'human' && slot !== humanSlot)) continue;
    const named: NamedPlayerConfig[] = [];
    for (const [other, otherSeat] of seats.entries()) {
      const name = filled[other];
      if (name === null) continue;
      named.push({
        id: String(other),
        name,
        isHuman: otherSeat.type === 'human',
        ...(otherSeat.type === 'ai' ? { aiProfile: seatProfile(otherSeat.aiProfile) } : {}),
      });
    }
    if (seat.type === 'human') {
      filled[slot] = findFreePlayerName(defaultHumanName(slot), named.map((entry) => entry.name));
    } else {
      const profile = seatProfile(seat.aiProfile);
      filled[slot] = getUniqueAiName(AI_BASE_NAMES[profile], profile, named, -1);
    }
  }
  return filled;
}

/**
 * Validates the names requested at room creation (#491) and reserves the missing ones.
 * The host occupies the first human seat. Returns null when there is no human seat, when a
 * guest seat carries a name, or when a name is malformed, empty, longer than 16 UTF-16
 * units after trim(), or duplicates another one (case-insensitive).
 */
export function resolveRoomSeatNames(
  seats: readonly RequestedRoomSlot[],
): { hostSlot: number; names: Array<string | null> } | null {
  const hostSlot = seats.findIndex((seat) => seat.type === 'human');
  if (hostSlot < 0) return null;
  const provided: Array<string | null> = [];
  for (const [slot, seat] of seats.entries()) {
    if (seat.name === undefined) {
      provided.push(null);
      continue;
    }
    if ((seat.type === 'human' && slot !== hostSlot) || typeof seat.name !== 'string' ||
        getPlayerNameIssue(seat.name) !== null) {
      return null;
    }
    provided.push(seat.name.trim());
  }
  if (!hasUniquePlayerNames(provided.filter((name): name is string => name !== null))) return null;
  return { hostSlot, names: fillReservedSeatNames(seats, provided, hostSlot) };
}
