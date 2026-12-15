import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import {
  guestSeatNumber,
  guestTakenNames,
  hostSeatIndex,
  joinNameErrorMessage,
  lobbyAiName,
  namedLobbySeats,
  readReservedNameList,
  resolveGuestName,
  suggestionAfterRejection,
} from '../lobbyNames';
import type { LobbySlotConfig } from '../onlineLobbyTypes';
import { VGA_PALETTE } from '../../types/game';

const t = ((key: string, options?: Record<string, unknown>) =>
  options?.num !== undefined ? `${key}_${String(options.num)}` : key) as unknown as TFunction;
const tr = (key: string, options?: Record<string, unknown>) =>
  options?.name !== undefined ? `${key}:${String(options.name)}`
    : options?.max !== undefined ? `${key}:${String(options.max)}` : key;

const seats: LobbySlotConfig[] = [
  { id: 's0', type: 'ai', aiProfile: 'v3-sniper', color: VGA_PALETTE.BLUE, name: 'Sniper' },
  { id: 's1', type: 'human', color: VGA_PALETTE.RED },
  { id: 's2', type: 'human', color: VGA_PALETTE.ELECTRIC_CYAN },
  { id: 's3', type: 'ai', aiProfile: 'v3-sniper', color: VGA_PALETTE.VOLT_PURPLE, name: 'Robo' },
];

// Lobby names (#491).
describe('lobby names', () => {
  it('puts the host on the first human seat and names only the host and the AI seats', () => {
    expect(hostSeatIndex(seats)).toBe(1);
    expect(hostSeatIndex([seats[0], seats[3]])).toBe(-1);
    expect(namedLobbySeats(seats, 'Alice')).toEqual([
      { id: 's0', name: 'Sniper', isHuman: false, aiProfile: 'v3-sniper' },
      { id: 'host', name: 'Alice', isHuman: true },
      { id: 's3', name: 'Robo', isHuman: false, aiProfile: 'v3-sniper' },
    ]);
  });

  it('names an AI after the other AIs of its profile, even renamed, skipping taken suffixes', () => {
    expect(lobbyAiName(t, 'v3-sniper', seats, 'ai_name_sniper-1', 3)).toBe('ai_name_sniper-2');
    expect(lobbyAiName(t, 'v1-random', seats, 'Alice', 3)).toBe('ai_name_simple');
  });

  it('reads at most four valid, unique reserved names', () => {
    expect(readReservedNameList(['Alice', 'Robo'])).toEqual(['Alice', 'Robo']);
    for (const invalid of [undefined, 'Alice', ['Alice', 'ALICE'], [' Alice'], ['A', 'B', 'C', 'D', 'E'], [1]]) {
      expect(readReservedNameList(invalid)).toBeNull();
    }
  });

  it('keeps a reserved name, then the draft, then a free seat suggestion', () => {
    expect(guestSeatNumber(undefined)).toBe(1);
    expect(guestSeatNumber(2)).toBe(3);
    const taken = guestTakenNames(['Host', 'Joueur 2'], ['Joueur 2-1']);
    expect(taken).toEqual(['Host', 'Joueur 2', 'Joueur 2-1']);
    expect(guestTakenNames(undefined, [])).toEqual([]);
    expect(resolveGuestName('Bob', 'Draft', 'Joueur 2', taken)).toBe('Bob');
    expect(resolveGuestName(undefined, 'host', 'Joueur 2', taken)).toBe('host');
    expect(resolveGuestName(undefined, '', 'Joueur 2', taken)).toBe('');
    expect(resolveGuestName(undefined, null, 'Joueur 2', taken)).toBe('Joueur 2-2');
    expect(resolveGuestName(undefined, null, 'Joueur 3', taken)).toBe('Joueur 3');
  });

  it('derives a free name from a name already taken, or falls back to the seat suggestion', () => {
    expect(suggestionAfterRejection(t, { reason: 'DUPLICATE', name: 'Alice', takenNames: ['Alice', 'alice-1'] }, 2))
      .toBe('Alice-2');
    expect(suggestionAfterRejection(t, { reason: 'EMPTY', name: '', takenNames: ['Host'] }, 2)).toBe('default_player_n');
    expect(suggestionAfterRejection(t, { reason: 'TOO_LONG', name: 'X'.repeat(17), takenNames: ['default_player_n'] }, 2))
      .toBe('default_player-1');
    // The echo of a too long name is cut to 64 units, then trimmed: "Bob" + spaces + "x" comes back as "Bob".
    // That valid-looking echo is not the name the guest typed, so it is not derived into "Bob-1".
    expect(suggestionAfterRejection(t, { reason: 'TOO_LONG', name: 'Bob', takenNames: ['Host'] }, 2))
      .toBe('default_player_n');
  });

  it('names the refused or taken name in the field error', () => {
    const translate = tr as unknown as TFunction;
    expect(joinNameErrorMessage(translate, { kind: 'EMPTY' })).toBe('player_name_empty_error');
    // A name too long once trimmed has its own message, with the limit, distinct from the empty one.
    expect(joinNameErrorMessage(translate, { kind: 'TOO_LONG' })).toBe('player_name_too_long_error:16');
    expect(joinNameErrorMessage(translate, { kind: 'TAKEN', name: 'Alice' })).toBe('join_name_taken_error:Alice');
    expect(joinNameErrorMessage(translate, { kind: 'REJECTED', reason: 'DUPLICATE', name: 'Alice' }))
      .toBe('join_name_rejected_duplicate:Alice');
    expect(joinNameErrorMessage(translate, { kind: 'REJECTED', reason: 'TOO_LONG', name: 'X'.repeat(17) }))
      .toBe(`join_name_rejected_invalid:${'X'.repeat(17)}`);
    expect(joinNameErrorMessage(translate, { kind: 'REJECTED', reason: 'EMPTY', name: '' })).toBe('join_name_rejected_empty');
  });
});
