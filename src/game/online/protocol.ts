import type { CombatCatchUpMessage } from "./combatCatchUp";
import { encodedCombatBytes, MAX_COMBAT_MESSAGE_BYTES } from "./combatTransport";
import { isRoundMap, hasValidSpawnRoster, ROUND_HEIGHT, type RoundMap } from "../round/prepareRound";
import { isGustV4Weather, type GustV4Weather } from "../wind";
import {
  FIRE_COMMAND_MAX_ANGLE,
  FIRE_COMMAND_MAX_POWER,
  FIRE_COMMAND_MIN_ANGLE,
  FIRE_COMMAND_MIN_POWER,
  VGA_PALETTE,
  type FireCommand,
} from "../../types/game";
import type { Player } from "../../types/player";
import { ALL_WEAPON_IDS, type WeaponId } from "../../types/weapon";
import {
  ADVISOR_TOKEN,
  ADVISOR_TOKEN_MAX_STOCK,
  REINFORCED_SHIELD,
  type FireInventoryDenial,
  type ShopDenial,
  type ShopPurchaseTarget,
  type ShopVisitCounters,
} from "../shop/shopTransaction";
import { reinforcedShieldCapacity } from "../round/shield";
import { isValidActionId } from "./actionId";
import { hasUniqueTankColors } from "../tankColors";
import { hasUniquePlayerNames, isReservedPlayerName, type PlayerNameIssue } from "../playerNames";

export const ONLINE_PROTOCOL_VERSION = 10 as const;
export const MINIMUM_CLIENT_PROTOCOL_VERSION = 10 as const;
export const PROTOCOL_MISMATCH_CLOSE_CODE = 4402 as const;
/** Refus d’un nom à la jonction : le client revient au formulaire sans reconnexion automatique. */
export const JOIN_NAME_REJECTED_CLOSE_CODE = 4409 as const;
/** Borne du nom refusé renvoyé au client (un nom refusé peut dépasser la limite de 16). */
export const JOIN_NAME_REJECTED_MAX_ECHO_LENGTH = 64;

export interface RequestGameStartMessage {
  type: "REQUEST_GAME_START";
  protocolVersion: typeof ONLINE_PROTOCOL_VERSION;
  roundNumber: number;
  lastSeenShotId: number;
  lastAppliedShopEpoch: number;
}

export interface ProtocolMismatchMessage {
  type: "PROTOCOL_MISMATCH";
  requiredVersion: number;
  receivedVersion: number | null;
}

export interface RoomSettings {
  freeWeapons: boolean;
  freeAdvisor: boolean;
}

export interface GameStartMessage extends RoomSettings {
  type: "GAME_START";
  protocolVersion: typeof ONLINE_PROTOCOL_VERSION;
  currentPlayerIndex: number;
  players: Player[];
  map: RoundMap;
}

export interface ClientFireMessage {
  type: "FIRE";
  actionId: string;
  command: FireCommand;
}

export interface ShopEnterMessage {
  type: "SHOP_ENTER";
  roundNumber: number;
}

interface ShopBuySellIntent {
  type: "SHOP_BUY_SELL";
  shopEpoch: number;
  actionId: string;
  delta: 1 | -1;
}

interface ShopWeaponBuySellMessage extends ShopBuySellIntent {
  weaponId: WeaponId;
  equipmentId?: never;
}

interface ShopEquipmentBuySellMessage extends ShopBuySellIntent {
  equipmentId: typeof REINFORCED_SHIELD | typeof ADVISOR_TOKEN;
  weaponId?: never;
}

export type ShopBuySellMessage = ShopWeaponBuySellMessage | ShopEquipmentBuySellMessage;

interface AdvisorRequestIdentity {
  roundNumber: number;
  turnId: number;
  requestId: number;
}

export interface AdvisorRequestMessage extends AdvisorRequestIdentity {
  type: "ADVISOR_REQUEST";
}

export interface AdvisorSettleMessage extends AdvisorRequestIdentity {
  type: "ADVISOR_SETTLE";
  applied: boolean;
}

export interface AdvisorResultMessage extends AdvisorRequestIdentity {
  type: "ADVISOR_RESULT";
  status: "AUTHORIZED" | "CONFIRMED" | "REFUNDED" | "REJECTED";
  tokens: number;
}

export interface AdvisorStateMessage {
  type: "ADVISOR_STATE";
  roundNumber: number;
  turnId: number;
  tokens: number;
  purchasedThisVisit: number;
  nextRequestNumber: number;
}

export interface ShopReadyMessage {
  type: "SHOP_READY";
  shopEpoch: number;
  actionId: string;
}

export interface AuthorityChangedMessage {
  type: "AUTHORITY_CHANGED";
  authoritySlot: number | null;
  authorityEpoch: number;
}

export interface ShotMessage {
  type: "SHOT";
  actionId: string;
  shotId: number;
  roundNumber: number;
  shotNumberInRound: number;
  isFirstShotOfRound: boolean;
  physicsSeed: number;
  eventSequence: number;
  slot: number;
  ownerId: string;
  command: FireCommand;
  weather: GustV4Weather;
  weatherCycle: number;
}

export interface ShopStateMessage {
  type: "SHOP_STATE";
  shopEpoch: number;
  roundNumber: number;
  readySlots: number[];
  players: Player[];
  purchasesByPlayerId: ShopVisitCounters;
  aiShopApplied: boolean;
  acknowledgedAction?: ShopActionAcknowledgement;
}

export interface ShopActionAcknowledgement {
  slot: number;
  actionId: string;
}

export interface ShopRejectedMessage {
  type: "SHOP_REJECTED";
  shopEpoch: number | null;
  actionId?: string;
  weaponId?: WeaponId;
  equipmentId?: typeof REINFORCED_SHIELD | typeof ADVISOR_TOKEN;
  delta?: 1 | -1;
  reason: ShopDenial;
}

export interface ShopFinishMessage {
  map: RoundMap;
  type: "SHOP_FINISH";
  shopEpoch: number;
  completedRoundNumber: number;
  nextRoundNumber: number;
  players: Player[];
  acknowledgedAction?: ShopActionAcknowledgement;
}

export type FireRejectedReason =
  | "MALFORMED"
  | "NOT_YOUR_TURN"
  | "ZEUS_TURN"
  | "SHOT_IN_FLIGHT"
  | "ROUND_ENDED"
  | FireInventoryDenial;

export interface FireRejectedMessage {
  type: "FIRE_REJECTED";
  actionId?: string;
  reason: FireRejectedReason;
  inventory: Partial<Record<WeaponId, number>>;
  currentWeapon: WeaponId;
}

export interface ShotSettledMessage {
  type: "SHOT_SETTLED";
  shotId: number;
  slot: number;
  deadSlots: boolean[];
}

export interface RoundOutcomeWire {
  isRoundEnd: boolean;
  isDraw: boolean;
  roundWinnerId: string | null;
}

export const EARNINGS_REJECTED_REASONS = ["MALFORMED", "MISSING_PLAYER", "DUPLICATE_PLAYER", "DEATH_INCONSISTENT", "RESURRECTION", "STALE_AUTHORITY", "WRONG_SHOT", "ROUND_MISMATCH", "IDENTITY_MISMATCH", "INVENTORY_MISMATCH", "CAP_MISMATCH", "ILLEGAL_VICTIM", "PHYSICS_MISMATCH"] as const;
export type EarningsRejectedReason = typeof EARNINGS_REJECTED_REASONS[number];
export interface EarningsRejectedMessage {
  type: "EARNINGS_REJECTED";
  shotId: number | null;
  authorityEpoch: number | null;
  reason: EarningsRejectedReason;
}

export interface ShotEarningsMessage {
  players: Player[];
  type: "SHOT_EARNINGS";
  shotId: number;
  authorityEpoch: number;
  awards: Array<{ playerId: string; amount: number }>;
  deadSlots: boolean[];
  roundOutcome: RoundOutcomeWire;
  directHitVictimIds: string[];
}

export interface ShotEarningsAppliedMessage {
  economicRevision: number;
  roundEarningsByPlayer: Record<string, number>;
  type: "SHOT_EARNINGS_APPLIED";
  shotId: number;
  awards: Array<{ playerId: string; amount: number }>;
  balances: Array<{ playerId: string; money: number }>;
  hasEarnings: boolean;
  blockDurationMs: number;
  roundOutcome: RoundOutcomeWire;
}

export interface StateUpdateMessage {
  type: "STATE_UPDATE";
  roundNumber?: number;
  eventSequence?: number;
  economicRevision?: number;
  currentPlayerIndex: number;
  roundEnded: boolean;
  players?: Player[];
  weather?: GustV4Weather;
  weatherCycle?: number;
}

export interface RoundEndMessage {
  type: "ROUND_END";
  players: Player[];
  roundWinnerId: string | null;
  isDraw: boolean;
  roundNumber: number;
  abandonedShotId?: number;
}

export interface RoundReadyMessage {
  type: "ROUND_READY";
  roundNumber: number;
}

export interface RoundReadyStateMessage {
  type: "ROUND_READY_STATE";
  roundNumber: number;
  readySlots: number[];
  humanSlots: number[];
  preparationFailed: boolean;
  writeFailure?: "CONFIRMATION" | "TRANSITION";
}

export interface FreeRoundStartMessage {
  type: "FREE_ROUND_START";
  completedRoundNumber: number;
  nextRoundNumber: number;
  map: RoundMap;
  players: Player[];
}

export interface ZeusAppointedMessage {
  roundNumber: number;
  eventSequence: number;
  afterShotId: number;
  type: "ZEUS_APPOINTED";
  appointmentId: number;
  zeusId: string;
  zeusSlot: number;
  rotationSlots: number[];
}

export interface ZeusStrikeMessage {
  roundNumber: number;
  eventSequence: number;
  afterShotId: number;
  type: "ZEUS_STRIKE";
  strikeId: number;
  zeusId: string;
  targetId: string;
  resolveAt: number;
}

export interface ZeusStrikeAppliedMessage {
  economicRevision: number;
  roundEarningsByPlayer: Record<string, number>;
  roundNumber: number;
  eventSequence: number;
  afterShotId: number;
  type: "ZEUS_STRIKE_APPLIED";
  strikeId: number;
  zeusId: string;
  targetId: string;
  award: { playerId: string; amount: number };
  balances: Array<{ playerId: string; money: number }>;
  deadSlots: boolean[];
  roundOutcome: RoundOutcomeWire;
  nextPlayerIndex: number | null;
  weather: GustV4Weather;
  weatherCycle: number;
}

export interface ZeusStateMessage {
  roundNumber?: number;
  eventSequence?: number;
  type: "ZEUS_STATE";
  activeZeusId: string | null;
  currentPlayerIndex: number;
  rotationSlots: number[];
  deadSlots: boolean[];
  activeStrike: ZeusStrikeMessage | null;
  lastAppliedStrikeId: number;
  weather?: GustV4Weather;
  weatherCycle?: number;
}

export type JoinNameRejectedReason = PlayerNameIssue | "DUPLICATE";

/** Envoyé juste avant la fermeture `JOIN_NAME_REJECTED_CLOSE_CODE` d’une jonction refusée (#491). */
export interface JoinNameRejectedMessage {
  type: "JOIN_NAME_REJECTED";
  reason: JoinNameRejectedReason;
  /** Nom refusé borné à `JOIN_NAME_REJECTED_MAX_ECHO_LENGTH` unités, vide pour `EMPTY` et `MALFORMED`. */
  name: string;
  /** Noms réservés dans la salle au moment du refus. */
  takenNames: string[];
}

export interface RoundPreparationFailedMessage {
  type: "ROUND_PREPARATION_FAILED";
  reason: "EXHAUSTED" | "NEW_GAME_REQUIRED";
  roundNumber: number;
}

export type StrictOnlineMessage =
  | CombatCatchUpMessage
  | RoundPreparationFailedMessage
  | JoinNameRejectedMessage
  | RequestGameStartMessage
  | ProtocolMismatchMessage
  | GameStartMessage
  | ClientFireMessage
  | AdvisorRequestMessage
  | AdvisorSettleMessage
  | AdvisorResultMessage
  | AdvisorStateMessage
  | ShopEnterMessage
  | ShopBuySellMessage
  | ShopReadyMessage
  | AuthorityChangedMessage
  | ShotMessage
  | ShotSettledMessage
  | EarningsRejectedMessage
  | ShotEarningsMessage
  | ShotEarningsAppliedMessage
  | StateUpdateMessage
  | RoundEndMessage
  | RoundReadyMessage
  | RoundReadyStateMessage
  | FreeRoundStartMessage
  | ShopStateMessage
  | ShopRejectedMessage
  | ShopFinishMessage
  | FireRejectedMessage
  | ZeusAppointedMessage
  | ZeusStrikeMessage
  | ZeusStrikeAppliedMessage
  | ZeusStateMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRoomSettings(value: unknown): value is RoomSettings {
  return isRecord(value) && typeof value.freeWeapons === "boolean" &&
    typeof value.freeAdvisor === "boolean" && (!value.freeWeapons || value.freeAdvisor);
}

/** Creation accepts omitted options; messages and saved sessions require both effective values. */
export function parseRoomSettings(value: Record<string, unknown>): RoomSettings | null {
  const settings = {
    freeWeapons: value.freeWeapons === undefined ? false : value.freeWeapons,
    freeAdvisor: value.freeAdvisor === undefined ? true : value.freeAdvisor,
  };
  return isRoomSettings(settings) ? settings : null;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInteger(value: unknown): value is number {
  return isSafeNonNegativeInteger(value) && value >= 1;
}

function isOptionalCycleWeather(value: Record<string, unknown>): boolean {
  return (
    (value.weather === undefined && value.weatherCycle === undefined) ||
    (isGustV4Weather(value.weather, ROUND_HEIGHT) && isSafePositiveInteger(value.weatherCycle))
  );
}

function isAdvisorTurn(value: Record<string, unknown>): boolean {
  return isSafeNonNegativeInteger(value.roundNumber) && value.roundNumber >= 1 &&
    isSafeNonNegativeInteger(value.turnId);
}

function isAdvisorRequest(value: Record<string, unknown>): boolean {
  return isAdvisorTurn(value) && isSafeNonNegativeInteger(value.requestId) && value.requestId >= 1;
}

function isAdvisorStock(value: unknown): boolean {
  return isSafeNonNegativeInteger(value) && value <= ADVISOR_TOKEN_MAX_STOCK;
}

function isWeaponId(value: unknown): value is WeaponId {
  return (
    typeof value === "string" &&
    ALL_WEAPON_IDS.includes(value as WeaponId)
  );
}

function isNullableSlot(value: unknown): value is number | null {
  return value === null || isSafeNonNegativeInteger(value);
}

function isFireCommand(value: unknown): value is FireCommand {
  if (!isRecord(value)) return false;
  return (
    typeof value.angle === "number" &&
    Number.isFinite(value.angle) &&
    value.angle >= FIRE_COMMAND_MIN_ANGLE &&
    value.angle <= FIRE_COMMAND_MAX_ANGLE &&
    typeof value.power === "number" &&
    Number.isFinite(value.power) &&
    value.power >= FIRE_COMMAND_MIN_POWER &&
    value.power <= FIRE_COMMAND_MAX_POWER &&
    isWeaponId(value.weaponId)
  );
}

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_ROOM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isSafeRecordKey(key: string): boolean {
  return !FORBIDDEN_RECORD_KEYS.has(key) && !Object.hasOwn(Object.prototype, key);
}

export function isSafeRoomId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ROOM_ID_RE.test(value);
}

function isInventory(
  value: unknown,
): value is Partial<Record<WeaponId, number>> {
  if (!isRecord(value)) return false;
  for (const weaponId of Object.keys(value)) {
    if (!isSafeRecordKey(weaponId) || !isWeaponId(weaponId) || !isSafeNonNegativeInteger(value[weaponId])) {
      return false;
    }
  }
  return true;
}

export function isShopVisitCounters(value: unknown): value is ShopVisitCounters {
  if (!isRecord(value)) return false;
  for (const playerId of Object.keys(value)) {
    if (!isSafeRecordKey(playerId) || !playerId.trim()) return false;
    const playerCounters = value[playerId];
    if (!isRecord(playerCounters)) return false;
    for (const item of Object.keys(playerCounters)) {
      const count = playerCounters[item];
      if (!isSafeRecordKey(item) || (item === REINFORCED_SHIELD ? count !== 1 : !isWeaponId(item) || !isSafeNonNegativeInteger(count))) {
        return false;
      }
    }
  }
  return true;
}

const SHOP_DENIALS: readonly ShopDenial[] = [
  "STOCK_CAP",
  "SHIELD_ALREADY_REINFORCED",
  "PURCHASE_LIMIT",
  "INSUFFICIENT_FUNDS",
  "NO_STOCK",
  "NOT_SOLD",
  "ILLEGAL_INVENTORY",
  "MALFORMED",
  "NOT_YOUR_SLOT",
  "ALREADY_READY",
  "SHOP_CLOSED",
  "SHOP_NOT_AVAILABLE",
  "STALE_SHOP_EPOCH",
];

export function isShopDenial(value: unknown): value is ShopDenial {
  return (
    typeof value === "string" &&
    SHOP_DENIALS.includes(value as ShopDenial)
  );
}

const FIRE_REJECTION_REASONS: readonly FireRejectedReason[] = [
  "MALFORMED",
  "NOT_YOUR_TURN",
  "SHOT_IN_FLIGHT",
  "ZEUS_TURN",
  "ROUND_ENDED",
  "NO_AMMO",
  "ILLEGAL_INVENTORY",
];

export function isFireRejectedReason(value: unknown): value is FireRejectedReason {
  return (
    typeof value === "string" &&
    FIRE_REJECTION_REASONS.includes(value as FireRejectedReason)
  );
}

function isAwards(value: unknown): value is Array<{ playerId: string; amount: number }> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.playerId === "string" &&
        isSafeNonNegativeInteger(entry.amount),
    )
  );
}

function isBalances(value: unknown): value is Array<{ playerId: string; money: number }> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.playerId === "string" &&
        isSafeNonNegativeInteger(entry.money),
    )
  );
}

function isRoundOutcome(value: unknown): value is RoundOutcomeWire {
  return (
    isRecord(value) &&
    typeof value.isRoundEnd === "boolean" &&
    typeof value.isDraw === "boolean" &&
    (value.roundWinnerId === null || typeof value.roundWinnerId === "string")
  );
}

function isDeadSlots(value: unknown): value is boolean[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "boolean");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isSlotArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isSafeNonNegativeInteger);
}

function isDistinctRoomSlotArray(value: unknown): value is number[] {
  return isSlotArray(value) && value.length <= 4 && value.every((slot) => slot < 4) &&
    new Set(value).size === value.length;
}

function isShopActionAcknowledgement(
  value: unknown,
): value is ShopActionAcknowledgement {
  return (
    isRecord(value) &&
    isSafeNonNegativeInteger(value.slot) &&
    isValidActionId(value.actionId)
  );
}

function isCombatIdentity(value: Record<string, unknown>): boolean {
  return isSafeNonNegativeInteger(value.roundNumber) && isSafeNonNegativeInteger(value.eventSequence) && isSafeNonNegativeInteger(value.afterShotId);
}

function isEconomicResult(value: Record<string, unknown>): boolean {
  if (!isSafeNonNegativeInteger(value.economicRevision) || !isRecord(value.roundEarningsByPlayer)) {
    return false;
  }
  for (const key of Object.keys(value.roundEarningsByPlayer)) {
    if (!isSafeRecordKey(key) || !isSafeNonNegativeInteger(value.roundEarningsByPlayer[key])) {
      return false;
    }
  }
  return true;
}

function isZeusStrike(value: unknown): value is ZeusStrikeMessage {
  return (
    isRecord(value) &&
    value.type === "ZEUS_STRIKE" && isCombatIdentity(value) &&
    isSafeNonNegativeInteger(value.strikeId) &&
    typeof value.zeusId === "string" &&
    typeof value.targetId === "string" &&
    isSafeNonNegativeInteger(value.resolveAt)
  );
}

export function isPlayers(value: unknown, earnings = false, allowAdvisorTokens = true): value is Player[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) => {
        if (
          !isRecord(entry) ||
          typeof entry.id !== "string" ||
          entry.id.trim().length === 0 ||
          !isSafeRecordKey(entry.id) ||
          typeof entry.name !== "string" ||
          typeof entry.isHuman !== "boolean" ||
          !isSafeNonNegativeInteger(entry.money) ||
          !isInventory(entry.inventory) ||
          !isRecord(entry.tank)
        ) {
          return false;
        }

        const tank = entry.tank;
        return (
          typeof tank.id === "string" &&
          tank.id.trim().length > 0 &&
          isRecord(tank.position) &&
          typeof tank.position.x === "number" &&
          Number.isFinite(tank.position.x) &&
          typeof tank.position.y === "number" &&
          Number.isFinite(tank.position.y) &&
          typeof tank.angle === "number" &&
          Number.isFinite(tank.angle) &&
          tank.angle >= FIRE_COMMAND_MIN_ANGLE && tank.angle <= FIRE_COMMAND_MAX_ANGLE &&
          typeof tank.power === "number" &&
          Number.isFinite(tank.power) &&
          tank.power >= FIRE_COMMAND_MIN_POWER && tank.power <= FIRE_COMMAND_MAX_POWER &&
          typeof tank.health === "number" &&
          Number.isFinite(tank.health) &&
          typeof tank.maxHealth === "number" &&
          Number.isFinite(tank.maxHealth) &&
          tank.maxHealth >= 0 && (earnings || (tank.health >= 0 && tank.health <= tank.maxHealth)) &&
          typeof tank.shield === "number" &&
          Number.isFinite(tank.shield) &&
          typeof tank.maxShield === "number" &&
          Number.isFinite(tank.maxShield) &&
          tank.maxShield >= 0 && (earnings || (tank.shield >= 0 && tank.shield <= reinforcedShieldCapacity(tank.maxShield))) &&
          (entry.reinforcedShieldPending === undefined || entry.reinforcedShieldPending === true) &&
          (entry.advisorTokens === undefined ||
            (allowAdvisorTokens &&
              isSafeNonNegativeInteger(entry.advisorTokens) &&
              entry.advisorTokens <= ADVISOR_TOKEN_MAX_STOCK)) &&
          typeof tank.isDead === "boolean" &&
          typeof tank.color === "string" &&
          Object.values(VGA_PALETTE).some((color) => color === tank.color) &&
          (entry.aiProfile === undefined || entry.aiProfile === null || (typeof entry.aiProfile === "string" && ["v1-random", "v2-heuristic", "v3-sniper", "v4-smart"].includes(entry.aiProfile))) &&
          (tank.lastHitBy === undefined || (typeof tank.lastHitBy === "string" && tank.lastHitBy.length > 0)) &&
          (tank.lastDirectAttackerId === undefined || (typeof tank.lastDirectAttackerId === "string" && tank.lastDirectAttackerId.length > 0)) &&
          (tank.hitReaction === undefined || tank.hitReaction === null || (isRecord(tank.hitReaction) &&
            typeof tank.hitReaction.wasDirectHit === "boolean" &&
            typeof tank.hitReaction.fallDistance === "number" && Number.isFinite(tank.hitReaction.fallDistance) && tank.hitReaction.fallDistance >= 0)) &&
          isWeaponId(tank.currentWeapon)
        );
      },
    )
  );
}

/** Noms réservés d’une salle : 1 à 16 caractères sans espaces extérieurs, uniques sans égard à la casse. */
export function hasValidOnlinePlayerNames(players: readonly Player[]): boolean {
  return players.every((player) => isReservedPlayerName(player.name)) &&
    hasUniquePlayerNames(players.map((player) => player.name));
}

// Local diagnostics and endurance also use isPlayers and accept the full VGA palette and any name.
function isOnlinePlayers(value: unknown, earnings = false): value is Player[] {
  return isPlayers(value, earnings, false) && hasUniqueTankColors(value.map(player => player.tank.color)) &&
    hasValidOnlinePlayerNames(value);
}

function isShotMessage(value: unknown): value is ShotMessage {
  return (
    isRecord(value) &&
    value.type === "SHOT" &&
    isValidActionId(value.actionId) &&
    isSafeNonNegativeInteger(value.shotId) &&
    isSafeNonNegativeInteger(value.roundNumber) &&
    isSafeNonNegativeInteger(value.shotNumberInRound) &&
    isSafeNonNegativeInteger(value.physicsSeed) && value.physicsSeed <= 0xffffffff &&
    isSafeNonNegativeInteger(value.eventSequence) &&
    typeof value.isFirstShotOfRound === "boolean" &&
    isSafeNonNegativeInteger(value.slot) &&
    typeof value.ownerId === "string" &&
    isFireCommand(value.command) &&
    isGustV4Weather(value.weather, ROUND_HEIGHT) &&
    isSafePositiveInteger(value.weatherCycle)
  );
}

export function isStrictOnlineMessage(value: unknown): value is StrictOnlineMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "COMBAT_CATCH_UP_BEGIN":
    case "COMBAT_CATCH_UP_FRAGMENT":
    case "COMBAT_CATCH_UP_END":
      return isCombatCatchUpMessage(value);
    case "REQUEST_GAME_START":
      return (
        value.protocolVersion === ONLINE_PROTOCOL_VERSION &&
        isSafeNonNegativeInteger(value.roundNumber) &&
        isSafeNonNegativeInteger(value.lastSeenShotId) &&
        isSafeNonNegativeInteger(value.lastAppliedShopEpoch)
      );
    case "PROTOCOL_MISMATCH":
      return (
        isSafeNonNegativeInteger(value.requiredVersion) &&
        (value.receivedVersion === null ||
          isSafeNonNegativeInteger(value.receivedVersion))
      );
    case "GAME_START":
      return (
        value.protocolVersion === ONLINE_PROTOCOL_VERSION &&
        isRoomSettings(value) &&
        isSafeNonNegativeInteger(value.currentPlayerIndex) &&
        isOnlinePlayers(value.players) && value.currentPlayerIndex < value.players.length &&
        isRoundMap(value.map) && hasValidSpawnRoster(value.map, value.players)
      );
    case "FIRE":
      return isValidActionId(value.actionId) && isFireCommand(value.command);
    case "ADVISOR_REQUEST":
      return isAdvisorRequest(value);
    case "ADVISOR_SETTLE":
      return isAdvisorRequest(value) && typeof value.applied === "boolean";
    case "ADVISOR_RESULT":
      return isAdvisorRequest(value) && isAdvisorStock(value.tokens) &&
        (value.status === "AUTHORIZED" || value.status === "CONFIRMED" ||
          value.status === "REFUNDED" || value.status === "REJECTED");
    case "ADVISOR_STATE":
      return isAdvisorTurn(value) && isAdvisorStock(value.tokens) && isAdvisorStock(value.purchasedThisVisit) &&
        isSafeNonNegativeInteger(value.nextRequestNumber) && value.nextRequestNumber >= 1;
    case "SHOP_ENTER":
      return isSafeNonNegativeInteger(value.roundNumber);
    case "SHOP_BUY_SELL":
      return (
        isSafeNonNegativeInteger(value.shopEpoch) &&
        isValidActionId(value.actionId) &&
        readShopPurchaseTarget(value) !== null &&
        (value.delta === 1 || value.delta === -1)
      );
    case "SHOP_READY":
      return (
        isSafeNonNegativeInteger(value.shopEpoch) &&
        isValidActionId(value.actionId)
      );
    case "AUTHORITY_CHANGED":
      return isNullableSlot(value.authoritySlot) && isSafeNonNegativeInteger(value.authorityEpoch);
    case "SHOT":
      return isShotMessage(value);
    case "SHOT_SETTLED":
      return (
        isSafeNonNegativeInteger(value.shotId) &&
        isSafeNonNegativeInteger(value.slot) &&
        isDeadSlots(value.deadSlots)
      );
    case "EARNINGS_REJECTED":
      return isNullableSlot(value.shotId) && isNullableSlot(value.authorityEpoch) &&
        EARNINGS_REJECTED_REASONS.some((reason) => reason === value.reason);
    case "SHOT_EARNINGS":
      return (
        isOnlinePlayers(value.players, true) &&
        isSafeNonNegativeInteger(value.shotId) &&
        isSafeNonNegativeInteger(value.authorityEpoch) &&
        isAwards(value.awards) &&
        isDeadSlots(value.deadSlots) &&
        isRoundOutcome(value.roundOutcome) &&
        isStringArray(value.directHitVictimIds)
      );
    case "SHOT_EARNINGS_APPLIED":
      return (
        isEconomicResult(value) &&
        isSafeNonNegativeInteger(value.shotId) &&
        isAwards(value.awards) &&
        isBalances(value.balances) &&
        typeof value.hasEarnings === "boolean" &&
        isSafeNonNegativeInteger(value.blockDurationMs) &&
        isRoundOutcome(value.roundOutcome)
      );
    case "STATE_UPDATE":
      return (
        (value.roundNumber === undefined || isSafeNonNegativeInteger(value.roundNumber)) &&
        (value.eventSequence === undefined || isSafeNonNegativeInteger(value.eventSequence)) &&
        (value.economicRevision === undefined || isSafeNonNegativeInteger(value.economicRevision)) &&
        isSafeNonNegativeInteger(value.currentPlayerIndex) &&
        typeof value.roundEnded === "boolean" &&
        (value.players === undefined || isOnlinePlayers(value.players)) &&
        isOptionalCycleWeather(value)
      );
    case "ROUND_END":
      return (
        isOnlinePlayers(value.players) &&
        (value.roundWinnerId === null || typeof value.roundWinnerId === "string") &&
        typeof value.isDraw === "boolean" &&
        isSafeNonNegativeInteger(value.roundNumber) &&
        (value.abandonedShotId === undefined ||
          (isSafeNonNegativeInteger(value.abandonedShotId) && value.abandonedShotId > 0 &&
            value.isDraw && value.roundWinnerId === null))
      );
    case "ROUND_READY":
      return isSafeNonNegativeInteger(value.roundNumber) && value.roundNumber > 0;
    case "ROUND_READY_STATE": {
      const { roundNumber, humanSlots, readySlots, preparationFailed, writeFailure } = value;
      if (!isDistinctRoomSlotArray(humanSlots) || humanSlots.length === 0) return false;
      const eligibleSlots = new Set(humanSlots);
      if (!isDistinctRoomSlotArray(readySlots) || !readySlots.every((slot) => eligibleSlots.has(slot))) return false;
      const allReady = readySlots.length === eligibleSlots.size;
      return isSafeNonNegativeInteger(roundNumber) && roundNumber > 0 &&
        typeof preparationFailed === "boolean" && (!preparationFailed || allReady) &&
        !(preparationFailed && writeFailure !== undefined) &&
        (writeFailure === undefined || writeFailure === (allReady ? "TRANSITION" : "CONFIRMATION"));
    }
    case "FREE_ROUND_START":
      return isSafeNonNegativeInteger(value.completedRoundNumber) && value.completedRoundNumber > 0 &&
        isSafeNonNegativeInteger(value.nextRoundNumber) && value.nextRoundNumber === value.completedRoundNumber + 1 &&
        isRoundMap(value.map) && value.map.roundNumber === value.nextRoundNumber &&
        isOnlinePlayers(value.players) && hasValidSpawnRoster(value.map, value.players);
    case "SHOP_STATE":
      return (
        isSafeNonNegativeInteger(value.shopEpoch) &&
        isSafeNonNegativeInteger(value.roundNumber) &&
        isSlotArray(value.readySlots) &&
        isOnlinePlayers(value.players) &&
        isShopVisitCounters(value.purchasesByPlayerId) &&
        typeof value.aiShopApplied === "boolean" &&
        (value.acknowledgedAction === undefined ||
          isShopActionAcknowledgement(value.acknowledgedAction))
      );
    case "SHOP_REJECTED":
      return (
        (value.shopEpoch === null ||
          isSafeNonNegativeInteger(value.shopEpoch)) &&
        (value.actionId === undefined || isValidActionId(value.actionId)) &&
        (value.weaponId === undefined || isWeaponId(value.weaponId)) &&
        (value.equipmentId === undefined || (value.weaponId === undefined &&
          (value.equipmentId === REINFORCED_SHIELD || value.equipmentId === ADVISOR_TOKEN))) &&
        (value.delta === undefined || value.delta === 1 || value.delta === -1) &&
        isShopDenial(value.reason)
      );
    case "ROUND_PREPARATION_FAILED":
      return (value.reason === "EXHAUSTED" || value.reason === "NEW_GAME_REQUIRED") &&
        isSafeNonNegativeInteger(value.roundNumber);
    case "JOIN_NAME_REJECTED":
      return ((value.name === "" && (value.reason === "EMPTY" || value.reason === "MALFORMED")) ||
          value.reason === "TOO_LONG" || value.reason === "DUPLICATE") &&
        typeof value.name === "string" && value.name === value.name.trim() &&
        value.name.length <= JOIN_NAME_REJECTED_MAX_ECHO_LENGTH && !/\p{Surrogate}/u.test(value.name) &&
        Array.isArray(value.takenNames) && value.takenNames.length <= 4 &&
        value.takenNames.every(isReservedPlayerName) && hasUniquePlayerNames(value.takenNames);
    case "SHOP_FINISH":
      return (
        isSafeNonNegativeInteger(value.shopEpoch) &&
        isSafeNonNegativeInteger(value.completedRoundNumber) &&
        isSafeNonNegativeInteger(value.nextRoundNumber) &&
        value.nextRoundNumber === Number(value.completedRoundNumber) + 1 &&
        isRoundMap(value.map) && value.map.roundNumber === value.nextRoundNumber &&
        isOnlinePlayers(value.players) && hasValidSpawnRoster(value.map, value.players) &&
        (value.acknowledgedAction === undefined ||
          isShopActionAcknowledgement(value.acknowledgedAction))
      );
    case "FIRE_REJECTED":
      return (
        (value.actionId === undefined || isValidActionId(value.actionId)) &&
        isFireRejectedReason(value.reason) &&
        isInventory(value.inventory) &&
        isWeaponId(value.currentWeapon)
      );
    case "ZEUS_APPOINTED":
      return (
        isCombatIdentity(value) &&
        isSafeNonNegativeInteger(value.appointmentId) &&
        typeof value.zeusId === "string" &&
        isSafeNonNegativeInteger(value.zeusSlot) &&
        isSlotArray(value.rotationSlots)
      );
    case "ZEUS_STRIKE":
      return isZeusStrike(value);
    case "ZEUS_STRIKE_APPLIED":
      return (
        isCombatIdentity(value) && isEconomicResult(value) &&
        isSafeNonNegativeInteger(value.strikeId) &&
        typeof value.zeusId === "string" &&
        typeof value.targetId === "string" &&
        isRecord(value.award) &&
        typeof value.award.playerId === "string" &&
        isSafeNonNegativeInteger(value.award.amount) &&
        isBalances(value.balances) &&
        isDeadSlots(value.deadSlots) &&
        isRoundOutcome(value.roundOutcome) &&
        isNullableSlot(value.nextPlayerIndex) &&
        isGustV4Weather(value.weather, ROUND_HEIGHT) &&
        isSafePositiveInteger(value.weatherCycle)
      );
    case "ZEUS_STATE":
      return (
        (value.roundNumber === undefined || isSafeNonNegativeInteger(value.roundNumber)) &&
        (value.eventSequence === undefined || isSafeNonNegativeInteger(value.eventSequence)) &&
        (value.activeZeusId === null || typeof value.activeZeusId === "string") &&
        isSafeNonNegativeInteger(value.currentPlayerIndex) &&
        isSlotArray(value.rotationSlots) &&
        isDeadSlots(value.deadSlots) &&
        (value.activeStrike === null || isZeusStrike(value.activeStrike)) &&
        isSafeNonNegativeInteger(value.lastAppliedStrikeId) &&
        isOptionalCycleWeather(value)
      );
    default:
      return false;
  }
}

export type ShopBuySellDecodeResult =
  | { readonly ok: true; readonly message: ShopBuySellMessage }
  | { readonly ok: false; readonly rejection: ShopRejectedMessage };

export function readShopPurchaseTarget(value: Record<string, unknown>): ShopPurchaseTarget | null {
  if (value.equipmentId === undefined && isWeaponId(value.weaponId)) return { weaponId: value.weaponId };
  if (value.weaponId === undefined && (value.equipmentId === REINFORCED_SHIELD || value.equipmentId === ADVISOR_TOKEN)) {
    return { equipmentId: value.equipmentId };
  }
  return null;
}

export function decodeShopBuySellMessage(
  value: unknown,
): ShopBuySellDecodeResult {
  if (isRecord(value) && value.type === "SHOP_BUY_SELL") {
    const target = readShopPurchaseTarget(value);
    if (
      isSafeNonNegativeInteger(value.shopEpoch) &&
      isValidActionId(value.actionId) &&
      target !== null &&
      (value.delta === 1 || value.delta === -1)
    ) {
      return {
        ok: true,
        message: {
          type: "SHOP_BUY_SELL",
          shopEpoch: value.shopEpoch,
          actionId: value.actionId,
          ...target,
          delta: value.delta,
        },
      };
    }
    return {
      ok: false,
      rejection: {
        type: "SHOP_REJECTED",
        shopEpoch: isSafeNonNegativeInteger(value.shopEpoch)
          ? value.shopEpoch
          : null,
        ...(isValidActionId(value.actionId) ? { actionId: value.actionId } : {}),
        ...(target ?? {}),
        ...(value.delta === 1 || value.delta === -1
          ? { delta: value.delta }
          : {}),
        reason: "MALFORMED",
      },
    };
  }
  return {
    ok: false,
    rejection: {
      type: "SHOP_REJECTED",
      shopEpoch: null,
      reason: "MALFORMED",
    },
  };
}

export type ShopReadyDecodeResult =
  | { readonly ok: true; readonly message: ShopReadyMessage }
  | { readonly ok: false; readonly rejection: ShopRejectedMessage };

export function decodeShopReadyMessage(value: unknown): ShopReadyDecodeResult {
  if (
    isRecord(value) &&
    value.type === "SHOP_READY" &&
    isSafeNonNegativeInteger(value.shopEpoch) &&
    isValidActionId(value.actionId)
  ) {
    return {
      ok: true,
      message: {
        type: "SHOP_READY",
        shopEpoch: value.shopEpoch,
        actionId: value.actionId,
      },
    };
  }
  const record = isRecord(value) ? value : {};
  return {
    ok: false,
    rejection: {
      type: "SHOP_REJECTED",
      shopEpoch: isSafeNonNegativeInteger(record.shopEpoch)
        ? record.shopEpoch
        : null,
      ...(isValidActionId(record.actionId) ? { actionId: record.actionId } : {}),
      reason: "MALFORMED",
    },
  };
}

export type FireDecodeResult =
  | { readonly ok: true; readonly message: ClientFireMessage }
  | { readonly ok: false; readonly actionId?: string };

export function decodeFireMessage(value: unknown): FireDecodeResult {
  if (
    isRecord(value) &&
    value.type === "FIRE" &&
    isValidActionId(value.actionId) &&
    isFireCommand(value.command)
  ) {
    return {
      ok: true,
      message: {
        type: "FIRE",
        actionId: value.actionId,
        command: value.command,
      },
    };
  }
  if (isRecord(value) && isValidActionId(value.actionId)) {
    return { ok: false, actionId: value.actionId };
  }
  return { ok: false };
}

function isCombatCatchUpMessage(value: Record<string, unknown>): boolean {
  if (typeof value.catchUpId !== "string" || value.catchUpId.length === 0 || value.catchUpId.length > 128 ||
      !isSafeNonNegativeInteger(value.roundNumber) || value.roundNumber === 0 ||
      !isSafeNonNegativeInteger(value.fragmentCount) || value.fragmentCount === 0 ||
      !isSafeNonNegativeInteger(value.boundary)) return false;
  if (value.type !== "COMBAT_CATCH_UP_FRAGMENT") {
    if ([value.index, value.kind, value.data, value.events, value.firstSequence, value.lastSequence].some((field) => field !== undefined)) return false;
  } else {
    if (!isSafeNonNegativeInteger(value.index) || value.index >= value.fragmentCount) return false;
    if (value.kind === "BASE") {
      if (typeof value.data !== "string" || value.data.length === 0 || value.events !== undefined ||
          value.firstSequence !== undefined || value.lastSequence !== undefined) return false;
    } else if (value.kind === "EVENTS") {
      if (value.data !== undefined || !Array.isArray(value.events) || value.events.length === 0 ||
          !isSafeNonNegativeInteger(value.firstSequence) || value.firstSequence === 0 ||
          !isSafeNonNegativeInteger(value.lastSequence) || value.lastSequence < value.firstSequence ||
          value.lastSequence > value.boundary || value.events.length !== value.lastSequence - value.firstSequence + 1) return false;
      const firstSequence = value.firstSequence;
      const roundNumber = value.roundNumber;
      if (!value.events.every((event: unknown, index) => isRecord(event) &&
          typeof event.type === "string" && ["SHOT", "ZEUS_APPOINTED", "ZEUS_STRIKE", "ZEUS_STRIKE_APPLIED"].includes(event.type) &&
          isStrictOnlineMessage(event) && "eventSequence" in event && "roundNumber" in event &&
          event.roundNumber === roundNumber && event.eventSequence === firstSequence + index)) return false;
    } else return false;
  }
  try {
    return encodedCombatBytes(value) <= MAX_COMBAT_MESSAGE_BYTES;
  } catch {
    return false;
  }
}

export function readProtocolVersion(value: unknown): number | null {
  if (!isRecord(value)) return null;
  return isSafeNonNegativeInteger(value.protocolVersion)
    ? value.protocolVersion
    : null;
}
