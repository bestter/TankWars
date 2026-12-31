import { isRoundMap, hasValidCombatRoster, ROUND_HEIGHT, type RoundMap } from "../game/round/prepareRound";
import { isGustV4Weather, isSameRoundGustV4Weather, type GustV4Weather } from "../game/wind";
/**
 * Persists an in-progress online match in sessionStorage so a tab refresh or
 * accidental return to the menu can resume instead of dropping back into the lobby.
 */

import {
  FIRE_COMMAND_MAX_ANGLE,
  FIRE_COMMAND_MAX_POWER,
  FIRE_COMMAND_MIN_ANGLE,
  FIRE_COMMAND_MIN_POWER,
  type GamePhase,
  type RoundResult,
} from '../types/game';
import { FALL_DISTANCE_MAX_PX, type AiProfile, type Player, type TankHitReaction } from '../types/player';
import { ALL_WEAPON_IDS, type WeaponId } from '../types/weapon';
import type { EarningsOverlayState } from '../components/gameCanvasReducer';
import {
  createEmptyShopSession,
  type PendingFireIntent,
  type PendingShopIntent,
  type ShopClientSessionState,
} from '../components/gameCanvasReducer';
import { reinforcedShieldCapacity } from '../game/round/shield';
import {
  hasValidOnlinePlayerNames,
  isFireRejectedReason as isProtocolFireRejectedReason,
  isSafeRecordKey,
  isSafeRoomId,
  isShopDenial,
  isShopVisitCounters,
  readShopPurchaseTarget,
  type FireRejectedReason,
} from '../game/online/protocol';
import { isValidActionId } from '../game/online/actionId';
import { hasSameTankSeats, hasUniqueTankColors, isTankColor } from '../game/tankColors';

export interface OnlineSessionMeta {
  freeWeapons?: boolean;
  freeAdvisor?: boolean;
  roomId: string;
  localPlayerId: string;
  slot: number;
  token: string;
  initialMap?: RoundMap;
  initialCurrentPlayerIndex?: number;
}

export interface OnlineAdvisorPreferences {
  roundNumber: number;
  objective: 'OPTIMISER_PROFIT' | 'SURVIE';
  lockedTargetId?: string;
}

export interface OnlineCanvasSnapshot {
  advisorPreferences?: OnlineAdvisorPreferences;
  map: RoundMap;
  gamePhase: GamePhase;
  currentManche: number;
  uiPlayers: Player[];
  shopPlayers: Player[];
  currentShopIndex: number;
  roundResult: RoundResult | null;
  lastRoundOutcome: { isDraw: boolean; winner: Player | null } | null;
  wind: number;
  weather: GustV4Weather;
  authoritySlot: number | null;
  authorityEpoch: number;
  lastAppliedShotId: number;
  lastAppliedZeusStrikeId?: number;
  shopSession: ShopClientSessionState;
  lastAppliedShopEpoch: number;
  lastCompletedRoundNumber: number;
  lastSeenShotId: number;
  pendingFireIntent: PendingFireIntent | null;
  fireRejection: FireRejectedReason | null;
  roundEarningsByPlayer: Record<string, number>;
  earningsOverlay: EarningsOverlayState | null;
}

export interface PersistedOnlineSession {
  meta: OnlineSessionMeta;
  players: Player[];
  canvas: OnlineCanvasSnapshot;
}

const STORAGE_KEY = 'tankwars-online-session-v2';

const VALID_GAME_PHASES: ReadonlySet<string> = new Set<GamePhase>([
  'MENU',
  'SHOP',
  'COMBAT',
  'RESOLUTION',
  'CELEBRATION',
  'SUMMARY',
  'GAME_OVER',
]);

const VALID_AI_PROFILES: ReadonlySet<string> = new Set<AiProfile>([
  'v1-random',
  'v2-heuristic',
  'v3-sniper',
  'v4-smart',
]);

const VALID_WEAPON_IDS: ReadonlySet<string> = new Set(ALL_WEAPON_IDS);

export const isFireRejectedReason = isProtocolFireRejectedReason;

export { isShopDenial };

function isWeaponId(value: unknown): value is WeaponId {
  return typeof value === 'string' && VALID_WEAPON_IDS.has(value);
}

function isAdvisorPreferences(value: unknown): value is OnlineAdvisorPreferences {
  return isRecord(value) && isSafePositiveInteger(value.roundNumber) &&
    (value.objective === 'OPTIMISER_PROFIT' || value.objective === 'SURVIE') &&
    (value.lockedTargetId === undefined || isNonEmptyString(value.lockedTargetId));
}

function isGamePhase(value: unknown): value is GamePhase {
  return typeof value === 'string' && VALID_GAME_PHASES.has(value);
}

function isPendingFireIntent(value: unknown): value is PendingFireIntent {
  if (!isRecord(value) || !isValidActionId(value.actionId) || !isRecord(value.command)) {
    return false;
  }
  return (
    isFiniteNumber(value.command.angle) &&
    value.command.angle >= FIRE_COMMAND_MIN_ANGLE &&
    value.command.angle <= FIRE_COMMAND_MAX_ANGLE &&
    isFiniteNumber(value.command.power) &&
    value.command.power >= FIRE_COMMAND_MIN_POWER &&
    value.command.power <= FIRE_COMMAND_MAX_POWER &&
    isWeaponId(value.command.weaponId)
  );
}

function isPendingShopIntent(value: unknown): value is PendingShopIntent {
  if (!isRecord(value) || !isValidActionId(value.actionId) || !isSafeNonNegativeInteger(value.shopEpoch)) {
    return false;
  }
  if (value.kind === 'READY') {
    return true;
  }
  if (value.kind === 'BUY_SELL') {
    return (
      readShopPurchaseTarget(value) !== null &&
      (value.delta === 1 || value.delta === -1)
    );
  }
  return false;
}


export function isShopClientSessionState(value: unknown): value is ShopClientSessionState {
  if (!isRecord(value)) return false;
  const epochValid = value.epoch === null || isSafeNonNegativeInteger(value.epoch);
  const roundNumberValid = value.roundNumber === null || isSafeNonNegativeInteger(value.roundNumber);
  const readySlotsValid =
    Array.isArray(value.readySlots) && value.readySlots.every((slot) => isSafeNonNegativeInteger(slot));
  const aiShopAppliedValid = typeof value.aiShopApplied === 'boolean';
  const authoritativeReceivedValid = typeof value.authoritativeReceived === 'boolean';
  const pendingIntentValid = value.pendingIntent === null || isPendingShopIntent(value.pendingIntent);
  const denialValid = value.denial === null || isShopDenial(value.denial);
  const countersValid = isShopVisitCounters(value.counters);

  return (
    epochValid &&
    roundNumberValid &&
    readySlotsValid &&
    aiShopAppliedValid &&
    authoritativeReceivedValid &&
    pendingIntentValid &&
    denialValid &&
    countersValid
  );
}

/** Keep legacy snapshots readable while discarding useless excess fall distance. */
function normalizePersistedReaction(key: string, value: unknown): unknown {
  if (key !== 'hitReaction' || !isTankHitReaction(value)) return value;
  return { ...value, fallDistance: Math.min(FALL_DISTANCE_MAX_PX, value.fallDistance) };
}

export function persistOnlineSession(session: PersistedOnlineSession): boolean {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session, normalizePersistedReaction));
    return true;
  } catch {
    return false;
  }
}

export function readOnlineSession(): PersistedOnlineSession | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw, normalizePersistedReaction);
    if (!isRecord(parsed) || !isRecord(parsed.meta) || !isRecord(parsed.canvas)) return null;
    const meta = parsed.meta;
    const canvas = parsed.canvas;
    if (
      (meta.freeWeapons !== undefined && typeof meta.freeWeapons !== 'boolean') ||
      (meta.freeAdvisor !== undefined && typeof meta.freeAdvisor !== 'boolean') ||
      (meta.freeWeapons === true && meta.freeAdvisor !== true) ||
      !isSafeRoomId(meta.roomId) ||
      !isNonEmptyString(meta.localPlayerId) ||
      !isSafeNonNegativeInteger(meta.slot) ||
      !isNonEmptyString(meta.token) ||
      !isPlayerArray(parsed.players) ||
      !isPlayerArray(canvas.uiPlayers) ||
      !isPlayerArray(canvas.shopPlayers) ||
      !isGamePhase(canvas.gamePhase) ||
      !isSafePositiveInteger(canvas.currentManche) ||
      !isSafeNonNegativeInteger(canvas.currentShopIndex) ||
      !isFiniteNumber(canvas.wind)
    ) return null;
    if (meta.freeWeapons === true && (canvas.gamePhase === 'SHOP' || canvas.shopPlayers.length > 0)) return null;
    if (
      meta.slot >= parsed.players.length ||
      parsed.players[meta.slot]?.id !== meta.localPlayerId ||
      (canvas.shopPlayers.length === 0
        ? canvas.currentShopIndex !== 0
        : canvas.currentShopIndex >= canvas.shopPlayers.length)
    ) {
      return null;
    }

    const parsedMeta: OnlineSessionMeta = {
      roomId: meta.roomId,
      ...(typeof meta.freeWeapons === 'boolean' && { freeWeapons: meta.freeWeapons }),
      ...(typeof meta.freeAdvisor === 'boolean' && { freeAdvisor: meta.freeAdvisor }),
      localPlayerId: meta.localPlayerId,
      slot: meta.slot,
      token: meta.token,
    };
    if (!isRoundMap(meta.initialMap) || !isRoundMap(canvas.map) ||
      meta.initialMap.roundNumber !== canvas.map.roundNumber ||
      canvas.wind !== 0 ||
      !isGustV4Weather(meta.initialMap.weather, ROUND_HEIGHT) ||
      !isSameRoundGustV4Weather(canvas.map.weather, meta.initialMap.weather, ROUND_HEIGHT) ||
      !isSameRoundGustV4Weather(canvas.weather, meta.initialMap.weather, ROUND_HEIGHT)) return null;
    const players = parsed.players;
    const uiPlayers = canvas.uiPlayers;
    // Names stay valid, unique and fixed per seat for the whole game (#491).
    if (!hasValidCombatRoster(canvas.map, players) || !hasValidCombatRoster(canvas.map, uiPlayers) ||
      !hasValidOnlinePlayerNames(players) ||
      !hasUniqueTankColors(players.map(player => player.tank.color)) ||
      !hasSameTankSeats(players, uiPlayers) ||
      (canvas.shopPlayers.length > 0 && !hasSameTankSeats(players, canvas.shopPlayers))) return null;
    if (canvas.map.roundNumber !== canvas.currentManche &&
      !(canvas.gamePhase !== 'COMBAT' && canvas.map.roundNumber === canvas.currentManche - 1)) return null;
    parsedMeta.initialMap = meta.initialMap;
    if (
      isSafeNonNegativeInteger(meta.initialCurrentPlayerIndex) &&
      meta.initialCurrentPlayerIndex < parsed.players.length
    ) {
      parsedMeta.initialCurrentPlayerIndex = meta.initialCurrentPlayerIndex;
    }

    const roundEarningsByPlayer = isSafeNonNegativeRecord(
      canvas.roundEarningsByPlayer,
    )
      ? { ...canvas.roundEarningsByPlayer }
      : {};

    return {
      meta: parsedMeta,
      players: parsed.players,
      canvas: {
        map: canvas.map,
        ...(isAdvisorPreferences(canvas.advisorPreferences) && { advisorPreferences: canvas.advisorPreferences }),
        gamePhase: canvas.gamePhase,
        currentManche: canvas.currentManche,
        uiPlayers: canvas.uiPlayers,
        shopPlayers: canvas.shopPlayers,
        currentShopIndex: canvas.currentShopIndex,
        roundResult: isRoundResult(canvas.roundResult) ? canvas.roundResult : null,
        lastRoundOutcome: isLastRoundOutcome(canvas.lastRoundOutcome)
          ? canvas.lastRoundOutcome
          : null,
        wind: 0,
        weather: { ...canvas.weather },
        authoritySlot:
          isSafeNonNegativeInteger(canvas.authoritySlot) &&
          canvas.authoritySlot < parsed.players.length
          ? canvas.authoritySlot
          : null,
        authorityEpoch: isSafeNonNegativeInteger(canvas.authorityEpoch)
          ? canvas.authorityEpoch
          : 0,
        lastAppliedShotId: isSafeNonNegativeInteger(canvas.lastAppliedShotId)
          ? canvas.lastAppliedShotId
          : 0,
        lastAppliedZeusStrikeId: isSafeNonNegativeInteger(canvas.lastAppliedZeusStrikeId)
          ? canvas.lastAppliedZeusStrikeId
          : 0,
        shopSession: isShopClientSessionState(canvas.shopSession)
          ? canvas.shopSession
          : createEmptyShopSession(),
        lastAppliedShopEpoch: isSafeNonNegativeInteger(canvas.lastAppliedShopEpoch)
          ? canvas.lastAppliedShopEpoch
          : 0,
        lastCompletedRoundNumber: isSafeNonNegativeInteger(canvas.lastCompletedRoundNumber)
          ? canvas.lastCompletedRoundNumber
          : 0,
        lastSeenShotId: isSafeNonNegativeInteger(canvas.lastSeenShotId)
          ? canvas.lastSeenShotId
          : 0,
        pendingFireIntent: isPendingFireIntent(canvas.pendingFireIntent)
          ? canvas.pendingFireIntent
          : null,
        fireRejection: isFireRejectedReason(canvas.fireRejection)
          ? canvas.fireRejection
          : null,
        roundEarningsByPlayer,
        earningsOverlay: isEarningsOverlayState(canvas.earningsOverlay)
          ? canvas.earningsOverlay
          : null,
      },
    };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInteger(value: unknown): value is number {
  return isSafeNonNegativeInteger(value) && value > 0;
}

function isInventory(value: unknown): value is Player['inventory'] {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([weaponId, stock]) =>
      isWeaponId(weaponId) && isSafeNonNegativeInteger(stock),
  );
}

function isTankHitReaction(value: unknown): value is TankHitReaction {
  return (
    isRecord(value) &&
    typeof value.wasDirectHit === 'boolean' &&
    isFiniteNumber(value.fallDistance) &&
    value.fallDistance >= 0
  );
}

function isPlayer(value: unknown): value is Player {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.name) ||
    typeof value.isHuman !== 'boolean' ||
    !isSafeNonNegativeInteger(value.money) ||
    !isInventory(value.inventory) ||
    !isRecord(value.tank)
  ) {
    return false;
  }

  const tank = value.tank;
  const optionalAttackerIdsValid =
    (tank.lastHitBy === undefined || isNonEmptyString(tank.lastHitBy)) &&
    (tank.lastDirectAttackerId === undefined ||
      isNonEmptyString(tank.lastDirectAttackerId));
  const hitReactionValid =
    tank.hitReaction === undefined || isTankHitReaction(tank.hitReaction);
  const aiProfileValid =
    value.aiProfile === undefined ||
    (typeof value.aiProfile === 'string' && VALID_AI_PROFILES.has(value.aiProfile));

  return (
    !Array.isArray(tank.position) &&
    isRecord(tank.position) &&
    isNonEmptyString(tank.id) &&
    isFiniteNumber(tank.position.x) &&
    isFiniteNumber(tank.position.y) &&
    isFiniteNumber(tank.angle) &&
    isFiniteNumber(tank.power) &&
    tank.power >= FIRE_COMMAND_MIN_POWER &&
    tank.power <= FIRE_COMMAND_MAX_POWER &&
    isFiniteNumber(tank.health) &&
    isFiniteNumber(tank.maxHealth) &&
    tank.maxHealth >= 0 &&
    isFiniteNumber(tank.shield) &&
    isFiniteNumber(tank.maxShield) &&
    tank.maxShield >= 0 &&
    tank.shield >= 0 &&
    tank.shield <= reinforcedShieldCapacity(tank.maxShield) &&
    (value.reinforcedShieldPending === undefined || value.reinforcedShieldPending === true) &&
    typeof tank.isDead === 'boolean' &&
    isTankColor(tank.color) &&
    isWeaponId(tank.currentWeapon) &&
    optionalAttackerIdsValid &&
    hitReactionValid &&
    aiProfileValid
  );
}

function isPlayerArray(value: unknown): value is Player[] {
  return Array.isArray(value) && value.every(isPlayer);
}

function isFiniteNonNegativeRecord(value: unknown): value is Record<string, number> {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([identifier, amount]) =>
      isSafeRecordKey(identifier) && identifier.trim().length > 0 && isFiniteNumber(amount) && amount >= 0,
  );
}

function isSafeNonNegativeRecord(value: unknown): value is Record<string, number> {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([identifier, amount]) =>
      isSafeRecordKey(identifier) && identifier.trim().length > 0 && isSafeNonNegativeInteger(amount),
  );
}

function isRoundResult(value: unknown): value is RoundResult {
  return (
    isRecord(value) &&
    isFiniteNonNegativeRecord(value.damageDealt) &&
    isSafeNonNegativeRecord(value.earningsByPlayer) &&
    isFiniteNumber(value.terrainDestroyed) &&
    value.terrainDestroyed >= 0 &&
    Array.isArray(value.survivors) &&
    value.survivors.every(isNonEmptyString)
  );
}

function isLastRoundOutcome(
  value: unknown,
): value is { isDraw: boolean; winner: Player | null } {
  return (
    isRecord(value) &&
    typeof value.isDraw === 'boolean' &&
    (value.winner === null || isPlayer(value.winner))
  );
}

function isEarningsOverlayState(value: unknown): value is EarningsOverlayState {
  if (
    !isRecord(value) ||
    !isSafeNonNegativeInteger(value.shotId) ||
    !isSafeNonNegativeInteger(value.displayedAt) ||
    !Array.isArray(value.awards)
  ) {
    return false;
  }

  return value.awards.every(
    (award) =>
      isRecord(award) &&
      isNonEmptyString(award.playerId) &&
      isNonEmptyString(award.playerName) &&
      isTankColor(award.color) &&
      isSafeNonNegativeInteger(award.amount) &&
      isFiniteNumber(award.x) &&
      isFiniteNumber(award.y),
  );
}

export function clearOnlineSession(): boolean {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
