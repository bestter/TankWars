import { planRoomAITurn, type RoomAIDecision } from "./roomAI";
import type { AimMemory } from "../../src/game/entities/ai/aimMemory";
import { COMBAT_GRAVITY } from "../../src/game/combatConstants";
import { tokenMatches } from './tokenComparison';
import { fillReservedSeatNames, isRequestedRoomSlot, recoverSeatNames, resolveRoomSeatNames } from './roomSlots';
import { MAX_INVITATION_BODY_BYTES, parseDeclaredContentLength, readBoundedJsonBody } from './roomRequestBody';
import { getPlayerNameIssue, hasUniquePlayerNames, normalizePlayerName, truncatePlayerName } from '../../src/game/playerNames';
import { createAdvisorAccount, processAdvisorMessage, refundPendingAdvice, type AdvisorAccount } from './advisorAccount';
import { isAllowedSiteOrigin, PAGES_ORIGIN } from './siteOrigin';
import { fragmentCombat, type ActiveCombatShot, type CombatEvent, type CombatSnapshot, type FreeRoundEnd } from "../../src/game/online/combatCatchUp";
import { confirmShotPhysics, validateEarnings } from "../../src/game/online/earningsValidation";
import { cloneRoomScene, initialRoomScene, replayRoomEventInPlace, resolveRoomShot, type ResolvedRoomShot, type RoomPhysicsScene } from "../../src/game/online/roomPhysics";
import { prepareRound, isRoundMap, ROUND_WIDTH, ROUND_HEIGHT, type RoundMap } from '../../src/game/round/prepareRound';
import { isGustV4Weather, isSameRoundGustV4Weather, rollCycleWeather, type GustV4Weather } from '../../src/game/wind';
import { createSeededRNG, seedFromRoomRound, seedFromRoomShot } from '../../src/utils/random';
import { replenishRosterFreeWeapons, resolveAiProfileForFreeWeapons } from '../../src/game/shop/freeWeapons';
import { isTankColor, resolveTankColors, TANK_COLOR_POOL, type TankColor } from '../../src/game/tankColors';
import type { ServerRosterUpdate } from '../../src/types/room';
/**
 * GameRoom Durable Object (worker/src/game-room.ts)
 *
 * Responsibilities of the online combat authority:
 * - Store room config (numPlayers, per-slot type human/ai + aiProfile)
 * - Generate per-slot join secrets/tokens
 * - Manage presence: human slots claim via WS with token
 * - Track "joined" humans vs AI (AI are always "ready")
 * - Auto-start when all human slots have joined
 * - Prepare and persist terrain, materials, validated spawns and wind for every round
 * - Accept FIRE commands only from the correct human slot on their turn
 * - Validate and consume each FIRE before persisting and broadcasting its SHOT
 * - Own shop transactions or free-round confirmations, depending on the room settings
 * - Persist shot history, active coordination and reconnect catch-up state
 *
 * The room reconstructs physical effects headlessly and validates client earnings reports.
 *
 * Round preparation uses a private injected RNG per room/round/attempt.
 */

import { DurableObject } from "cloudflare:workers";

import type { Player } from '../../src/types/player'; // share types from root (works in monorepo-style dev)
import {
  FIRE_COMMAND_MAX_ANGLE,
  FIRE_COMMAND_MAX_POWER,
  FIRE_COMMAND_MIN_ANGLE,
  FIRE_COMMAND_MIN_POWER,
} from '../../src/types/game';
import type { WeaponId } from '../../src/types/weapon';
import {
  DEFAULT_INVENTORY,
} from '../../src/types/weapon';
import { nextLivingPlayerIndex } from '../../src/game/online/turnOrder';
import {
  decodeFireMessage,
  decodeShopBuySellMessage,
  decodeShopReadyMessage,
  isRoomSettings,
  isStrictOnlineMessage,
  parseRoomSettings,
  JOIN_NAME_REJECTED_CLOSE_CODE,
  JOIN_NAME_REJECTED_MAX_ECHO_LENGTH,
  ONLINE_PROTOCOL_VERSION,
  PROTOCOL_MISMATCH_CLOSE_CODE,
  type GameStartMessage,
  type JoinNameRejectedMessage,
  type JoinNameRejectedReason,
  type AdvisorRequestMessage,
  type AdvisorSettleMessage,
  type AdvisorStateMessage,
  type AuthorityChangedMessage,
  type FireRejectedMessage,
  type FreeRoundStartMessage,
  type ProtocolMismatchMessage,
  type RequestGameStartMessage,
  type RoundEndMessage,
  type RoundReadyStateMessage,
  type ShopFinishMessage,
  type ShopActionAcknowledgement,
  type ShopBuySellMessage,
  type ShopRejectedMessage,
  type ShopReadyMessage,
  type ShopStateMessage,
  type ShotEarningsAppliedMessage,
  type EarningsRejectedReason,
  type ShotMessage,
  type ZeusAppointedMessage,
  type ZeusStateMessage,
  type ZeusStrikeAppliedMessage,
  type ZeusStrikeMessage,
} from '../../src/game/online/protocol';
import {
  autoBuyForAI,
  isInitialPlayerCount,
  type InitialPlayerCount,
} from '../../src/game/entities/ai/aiShopHelper';
import {
  ADVISOR_TOKEN,
  applyShopTransaction,
  consumeWeaponForFire,
  normalizeRosterAtShopOpen,
  type ShopVisitCounters,
} from '../../src/game/shop/shopTransaction';
import {
  guardShopAction,
  guardShopEnter,
} from '../../src/game/shop/shopSessionGuard';
import {
  allocateZeusStrike,
  createZeusState,
  evaluateZeusDeadlock,
  resetZeusRound,
  selectZeusTarget,
  type ZeusState,
} from '../../src/game/zeus/zeusDomain';
import { calculateZeusStrikeReward } from '../../src/game/zeus/zeusRewards';

const REPORT_WINDOW_MS = 20_000;
const AI_TURN_PAUSE_MS = 1_200;
const MAX_AI_RETRY_DELAY_MS = 60_000;
const ROOM_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const LEGACY_ROOM_EXPIRY_KEY = 'legacyIdleExpiresAt';
const TEXT_ENCODER = new TextEncoder();
const WS_RATE_LIMIT_WINDOW_MS = 5_000;
const WS_RATE_LIMIT_MAX_MESSAGES = 120;
const WS_RATE_LIMIT_MAX_DROPS_BEFORE_CLOSE = 240;
const MAX_PROCESSED_SHOP_ACTIONS = 512;
const NON_PERSISTED_SHOP_REJECTIONS = new Set<ShopRejectedMessage['reason']>([
  'MALFORMED',
  'SHOP_CLOSED',
  'STALE_SHOP_EPOCH',
  'SHOP_NOT_AVAILABLE',
  'NOT_YOUR_SLOT',
]);

interface ShotReportRecovery {
  deadlineAt: number;
  relayed: boolean;
  /** Older shots may lack this field, even if an authority was assigned. */
  initialAuthoritySlot?: number | null;
  timedOutSlot?: number;
}

interface PersistedActiveShot extends ActiveCombatShot {
  /** Absent in rooms persisted before the report watchdog. */
  reportRecovery?: ShotReportRecovery;
}

interface PersistedEarningsResult extends ShotEarningsAppliedMessage {
  deadSlots: boolean[];
  authorityEpoch: number;
  directHitVictimIds: string[];
}

interface CompactShopFinishAck {
  type: 'SHOP_COMPLETED_ACK';
  shopEpoch: number;
  acknowledgedAction?: ShopActionAcknowledgement;
}

type PersistedShopActionResult =
  | ShopStateMessage
  | ShopRejectedMessage
  | ShopFinishMessage
  | CompactShopFinishAck;

interface PersistedShopSession {
  shopEpoch: number;
  roundNumber: number;
  readySlots: number[];
  purchasesByPlayerId: ShopVisitCounters;
  aiShopApplied: boolean;
  closingAction: ShopActionAcknowledgement | null;
}

interface PersistedShopAction {
  slot: number;
  result: PersistedShopActionResult;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

type PersistedFireResult = ShotMessage | FireRejectedMessage;

interface PersistedFireAction {
  slot: number;
  result: ShotMessage;
}

interface LegacyPersistedFireAction {
  slot: number;
  result: PersistedFireResult;
}

// Very small serializable state for MVP (will be enriched with real engine state later)
interface RoomState {
  aiRngState?: number;
  aiMemories?: Record<string, AimMemory>;
  freeWeapons: boolean;
  freeAdvisor: boolean;
  advisorAccounts: Record<number, AdvisorAccount>;
  combatSchemaVersion: number;
  economicRevision: number;
  roundEarningsByPlayer: Record<string, number>;
  combatJournal: CombatEvent[];
  earningsResults: Record<string, PersistedEarningsResult>;
  nextEventSequence: number;
  lastResolvedShotId: number;
  roomId: string;
  numPlayers: InitialPlayerCount;
  slotConfigs: Array<{ type: 'human' | 'ai'; aiProfile?: string; color?: TankColor }>;
  // secrets per slot (the "token" part of the join URL)
  tokens: string[];
  /**
   * Reserved tank names by seat (#491): the host and AI seats from creation, each guest once
   * their name is accepted. A reservation is kept until the room ends, even while disconnected.
   */
  slotNames: Array<string | null>;
  /** A waiting lobby with inconsistent persisted names: only a new room can continue. */
  legacyNameConflict?: boolean;
  /** Presence of accepted humans in the waiting lobby; the name always mirrors `slotNames`. */
  joinedHumans: Record<number, { name: string; joinedAt: number; joinOrdinal: number }>;
  // When game has started
  started: boolean;
  startAt?: number;
  lastActivityAt?: number;
  // Authoritative game state (MVP single round)
  players: Player[];
  map: RoundMap | null;
  currentWeather: GustV4Weather | null;
  weatherCycle: number;
  weatherCyclePassages: string[];
  initialRoundPlayers: Player[];
  preparationAttempt: number;
  currentPlayerIndex: number;
  roundEnded: boolean;
  roundClosedWithoutReport?: boolean;
  freeRoundEnd?: FreeRoundEnd;
  authorityOrder: number[];
  earningsAuthoritySlot: number | null;
  authorityEpoch: number;
  nextJoinOrdinal: number;
  joinOrdinals: Record<number, number>;
  nextShotId: number;
  roundNumber: number;
  shotNumberInRound: number;
  activeShot: PersistedActiveShot | null;
  shotHistory: ShotMessage[];
  processedFireActionsBySlot: Record<number, Record<string, PersistedFireAction>>;
  /** Ancien index global, lu uniquement pour la migration des salles persistées. */
  processedFireActions?: Record<string, LegacyPersistedFireAction>;
  lastFireResultBySlot: Record<number, FireRejectedMessage>;
  lastAppliedEarnings: PersistedEarningsResult | null;
  shopEpoch: number;
  shopSession: PersistedShopSession | null;
  processedShopActions: Record<string, PersistedShopAction>;
  lastCompletedShop: ShopFinishMessage | null;
  zeusState: ZeusState;
  zeusRotationSlots: number[];
  lastDirectAttackerByPlayerId: Record<string, string>;
  // zeusRngState is deprecated
  activeZeusStrike: ZeusStrikeMessage | null;
  lastAppliedZeusStrike: ZeusStrikeAppliedMessage | null;
}

// Helper: generate a secure token for game invite links
function makeToken(): string {
  return crypto.randomUUID();
}

// Secure RNG for authoritative server-side logic
function secureRandom(): number {
  const array = new Uint32Array(1);
  crypto.getRandomValues(array);
  return array[0] / (0xffffffff + 1);
}
function makeShopActionKey(
  kind: 'BUY_SELL' | 'READY',
  slot: number,
  actionId: string,
): string {
  return `${kind}:${slot}:${actionId}`;
}

function isPersistedFireAction(value: unknown): value is LegacyPersistedFireAction {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.slot === 'number' &&
    Number.isSafeInteger(record.slot) &&
    record.slot >= 0 &&
    isStrictOnlineMessage(record.result) &&
    (record.result.type === 'SHOT' || record.result.type === 'FIRE_REJECTED')
  );
}

function migrateAcceptedFireActions(
  actionsBySlot: Record<number, Record<string, unknown>> | undefined,
  legacyActions: Record<string, unknown> | undefined,
): {
  actions: Record<number, Record<string, PersistedFireAction>>;
  changed: boolean;
} {
  const actions: Record<number, Record<string, PersistedFireAction>> = {};
  let sourceCount = 0;
  let acceptedCount = 0;

  const addAction = (actionId: string, value: unknown, expectedSlot?: number): void => {
    sourceCount++;
    if (!isPersistedFireAction(value) || value.result.type !== 'SHOT') return;
    const slot = expectedSlot ?? value.slot;
    if (value.slot !== slot || value.result.slot !== slot || value.result.actionId !== actionId) {
      return;
    }
    actions[slot] ??= Object.create(null);
    actions[slot][actionId] = { slot, result: value.result };
    acceptedCount++;
  };

  for (const [slotKey, slotActions] of Object.entries(actionsBySlot ?? {})) {
    const slot = Number(slotKey);
    if (!Number.isSafeInteger(slot) || slot < 0) {
      sourceCount += Object.keys(slotActions).length;
      continue;
    }
    for (const [actionId, action] of Object.entries(slotActions)) {
      addAction(actionId, action, slot);
    }
  }
  for (const [actionId, action] of Object.entries(legacyActions ?? {})) {
    addAction(actionId, action);
  }

  return {
    actions,
    changed: legacyActions !== undefined || acceptedCount !== sourceCount,
  };
}

const MAX_INVITATION_TOKEN_LENGTH = 256;

export class GameRoom extends DurableObject {
  private state: RoomState | null = null;
  private committedState: RoomState | null = null;
  private lastCombatStringified = new Map<string, string>();
  private lastCombatValues = new Map<string, unknown>();
  private needsCombatStorageSync = true;
  private syncedRoundNumber = 0;
  private sockets: Map<number, WebSocket> = new Map(); // slot -> ws (only connected humans)
  private aiProfiles: Map<number, string> = new Map();
  private cancelShotSettledTimeout: (() => void) | null = null;
  private shotOperation: Promise<void> = Promise.resolve();
  private pendingClaimNames = new WeakMap<WebSocket, string | undefined>();
  private wsMessageTimestamps = new Map<number, number[]>();
  private wsRateLimitWarnedUntil = new Map<number, number>();
  private wsRateLimitDroppedCount = new Map<number, number>();
  private wsPayloadWarnedUntil = new Map<number, number>();
  private needsIdleRefreshOnReconnect = true;
  /** Slot whose human shot the server is waiting on (null = not awaiting settlement). */
  private awaitingShotFromSlot: number | null = null;
  /**
   * True from executeFire until advanceTurnAndNotify completes.
   * Prevents double FIRE and double turn advances (SHOT_SETTLED vs 8s timeout races).
   */
  private shotInFlight = false;
  /**
   * Monotonic epoch bumped on every new shot and every successful turn advance.
   * Settlement timeouts capture the epoch at arm time and no-op if it changed.
   */
  private shotEpoch = 0;
  private scheduledAITurn?: string;
  private aiRetryDelayMs = 0;
  private aiRetryAt?: number;
  private physicsCache?: { round: number; through: number; scene: RoomPhysicsScene };
  private pendingPhysics?: { round: number; shotId: number; result: ResolvedRoomShot };
  private freeRoundTransitionWriteFailureRound: number | null = null;

  private effectiveFreeRoundReady(ready: RoundReadyStateMessage): RoundReadyStateMessage {
    if (this.freeRoundTransitionWriteFailureRound !== ready.roundNumber ||
        ready.readySlots.length !== ready.humanSlots.length) {
      return ready;
    }
    return { ...ready, preparationFailed: false, writeFailure: 'TRANSITION' };
  }

  private hasPendingRoundTransition(state: RoomState): boolean {
    const ready = state.freeRoundEnd?.ready;
    if (state.freeWeapons) {
      return state.roundEnded && Boolean(ready && ready.readySlots.length === ready.humanSlots.length);
    }
    return Boolean(state.shopSession?.closingAction && this.allHumansReady(state.shopSession));
  }

  // Load state from storage on cold start
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as Record<string, unknown>);
    ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get<RoomState>("state");
      if (stored) {
        this.state = stored;
        if (this.state.combatSchemaVersion !== ONLINE_PROTOCOL_VERSION) {
          // Free weapons exist since v8: a waiting v8 lobby keeps its setting (#491).
          if (this.state.started || !(this.state.combatSchemaVersion >= 8) ||
              typeof this.state.freeWeapons !== 'boolean') {
            this.state.freeWeapons = false;
          }
          if (this.state.freeAdvisor === undefined) this.state.freeAdvisor = true;
        }
        this.state.advisorAccounts ??= {};
        this.state.combatJournal = [];
        this.state.earningsResults = {};
        this.state.shotHistory = [];
        this.state.processedFireActionsBySlot = {};
        this.state.processedShopActions = {};
        this.lastCombatStringified.clear();
        this.lastCombatValues.clear();
        for (const [key, value] of await ctx.storage.list({ prefix: "combat:" })) {
          const entry = value as { kind: string; key: string; slot?: number; value: unknown };
          if (entry.kind === "event") this.state.combatJournal.push(entry.value as CombatEvent);
          if (entry.kind === "earnings") this.state.earningsResults[entry.key] = entry.value as PersistedEarningsResult;
          if (entry.kind === "fire" && entry.slot !== undefined) {
            this.state.processedFireActionsBySlot[entry.slot] ??= Object.create(null);
            this.state.processedFireActionsBySlot[entry.slot][entry.key] = entry.value as PersistedFireAction;
          }
          if (entry.kind === "shop") this.state.processedShopActions[entry.key] = entry.value as PersistedShopAction;
          this.lastCombatValues.set(key, entry.value);
          this.lastCombatStringified.set(key, JSON.stringify(value));
        }
        this.state.combatJournal.sort((a, b) => a.eventSequence - b.eventSequence);
        this.state.shotHistory = this.state.combatJournal.filter((e): e is ShotMessage => e.type === "SHOT");
        this.state.economicRevision ??= 0;
        this.state.roundEarningsByPlayer ??= {};
        this.state.nextEventSequence ??= 1;
        this.state.lastResolvedShotId ??= 0;
        let shouldPersistMigration = false;
        this.state.map ??= null;
        this.state.currentWeather ??= null;
        this.state.weatherCycle ??= 1;
        this.state.weatherCyclePassages ??= [];
        this.state.initialRoundPlayers ??= [];
        this.state.preparationAttempt ??= 0;
        this.state.authorityOrder ??= [];
        this.state.earningsAuthoritySlot ??= null;
        this.state.authorityEpoch ??= 0;
        this.state.nextJoinOrdinal ??= Object.keys(this.state.joinedHumans).length;
        this.state.joinOrdinals ??= Object.fromEntries(
          Object.entries(this.state.joinedHumans).map(([slot, info]) => [slot, info.joinOrdinal]),
        );
        const savedNames = Array.isArray(this.state.slotNames) ? this.state.slotNames : undefined;
        if (!savedNames || (!this.state.started && (savedNames.length !== this.state.slotConfigs.length ||
            savedNames.some(name => typeof name === 'string' && getPlayerNameIssue(name) === 'MALFORMED')))) {
          this.migrateLegacySeatNames(this.state, savedNames);
          shouldPersistMigration ||= !this.state.started;
        }
        this.state.nextShotId ??= 1;
        this.state.roundNumber ??= 1;
        this.state.shotNumberInRound ??= 0;
        this.state.activeShot ??= null;
        this.state.shotHistory ??= [];
        const legacyFireActions = this.state.processedFireActions;
        const migratedFireActions = migrateAcceptedFireActions(
          this.state.processedFireActionsBySlot,
          legacyFireActions,
        );
        this.state.processedFireActionsBySlot = migratedFireActions.actions;
        shouldPersistMigration ||= migratedFireActions.changed;
        if (legacyFireActions !== undefined) {
          delete this.state.processedFireActions;
        }
        this.syncedRoundNumber = this.state.roundNumber;
        this.needsCombatStorageSync = migratedFireActions.changed;
        const lastFireRejections: Record<number, FireRejectedMessage> = {};
        for (const [slotKey, result] of Object.entries(
          this.state.lastFireResultBySlot ?? {},
        )) {
          const slot = Number(slotKey);
          if (
            Number.isSafeInteger(slot) &&
            slot >= 0 &&
            isStrictOnlineMessage(result) &&
            result.type === 'FIRE_REJECTED'
          ) {
            lastFireRejections[slot] = result;
          } else {
            shouldPersistMigration = true;
          }
        }
        this.state.lastFireResultBySlot = lastFireRejections;
        this.state.lastAppliedEarnings ??= null;
        this.state.shopEpoch ??= 0;
        this.state.shopSession ??= null;
        if (this.state.shopSession && this.state.shopSession.closingAction === undefined) {
          this.state.shopSession.closingAction = null;
          shouldPersistMigration = true;
        }
        this.state.processedShopActions ??= {};
        this.state.lastCompletedShop ??= null;
        if (this.state.lastAppliedEarnings) {
          this.state.lastAppliedEarnings.directHitVictimIds ??= [];
        }
        this.state.zeusState ??= createZeusState();
        this.state.zeusRotationSlots ??= [];
        this.state.lastDirectAttackerByPlayerId ??= {};
        this.state.activeZeusStrike ??= null;
        this.state.lastAppliedZeusStrike ??= null;
        this.shotInFlight = this.state.activeShot !== null;
        this.awaitingShotFromSlot = this.state.activeShot?.slot ?? null;
        // Restore AI profiles in memory if reloaded
        if (this.state.slotConfigs) {
          this.state.slotConfigs.forEach((cfg, idx) => {
            if (cfg.type === 'ai' && cfg.aiProfile) this.aiProfiles.set(idx, cfg.aiProfile);
          });
        }
        const { combatJournal, earningsResults, shotHistory,
          processedFireActionsBySlot, processedShopActions, ...mainSource } = this.state;
        const clonedFire: Record<number, Record<string, PersistedFireAction>> = {};
        for (const [slot, actions] of Object.entries(processedFireActionsBySlot)) {
          clonedFire[Number(slot)] = Object.assign(Object.create(null), actions);
        }
        this.committedState = {
          ...structuredClone(mainSource),
          combatJournal: [...combatJournal],
          shotHistory: [...shotHistory],
          earningsResults: { ...earningsResults },
          processedFireActionsBySlot: clonedFire,
          processedShopActions: { ...processedShopActions },
        };
        if (this.isIncompatibleStartedRoom()) {
          const expiresAt = await ctx.storage.get<number>(LEGACY_ROOM_EXPIRY_KEY);
          if (expiresAt === undefined || await ctx.storage.getAlarm() === null) {
            await this.armLegacyRoomExpiry(expiresAt ?? (this.state.lastActivityAt ?? Date.now()) + ROOM_IDLE_TTL_MS);
          }
          return;
        }
        // A cold start loses the sockets to which authorizations were granted.
        for (const account of Object.values(this.state.advisorAccounts)) {
          if (refundPendingAdvice(account)) shouldPersistMigration = true;
        }
        if (this.state.activeZeusStrike && this.buildGameStartMessage()) {
          this.scheduleZeusStrikeCompletion(this.state.activeZeusStrike);
        }
        if (this.state.combatSchemaVersion === ONLINE_PROTOCOL_VERSION && this.buildGameStartMessage()) {
          if (this.state.activeShot) {
            if ((!this.state.activeShot.earningsApplied || !this.state.activeShot.shooterSettled) && !this.state.activeShot.reportRecovery) {
              const deadlineAt = Date.now() + REPORT_WINDOW_MS;
              this.state.activeShot.reportRecovery = {
                deadlineAt, relayed: false, initialAuthoritySlot: this.state.earningsAuthoritySlot,
              };
              await this.saveState(deadlineAt);
              shouldPersistMigration = false;
            } else if (shouldPersistMigration) {
              await this.saveState();
              shouldPersistMigration = false;
            }
            if (!this.state.activeShot.shooterSettled && this.state.slotConfigs[this.state.activeShot.slot]?.type === "human") {
              this.armShotSettledTimeout(this.state.activeShot.shotId);
            }
            await this.maybeCompleteActiveShot();
          } else {
            this.maybeRunAIServerTurn();
          }
        }
        const idle = !this.state.activeShot && !this.state.activeZeusStrike;
        const lastActivityAt = this.state.lastActivityAt;
        if (shouldPersistMigration || (idle && lastActivityAt === undefined)) {
          // Persist the first idle window with its alarm for pre-TTL rooms.
          await this.saveState();
        } else if (idle && lastActivityAt !== undefined) {
          const existingAlarm = await ctx.storage.getAlarm?.();
          if (existingAlarm == null) {
            await ctx.storage.setAlarm(Math.max(Date.now(), lastActivityAt + ROOM_IDLE_TTL_MS));
          }
        }
      }
    });
  }

  private async saveState(alarmAt?: number): Promise<void> {
    if (!this.state) return;
    this.state.lastActivityAt = Date.now();
    const idleDeadline = this.idleExpiryAt(this.state.lastActivityAt);
    const nextAlarmAt = this.state.activeZeusStrike?.resolveAt ??
      (idleDeadline !== undefined && this.sockets.size > 0 && this.aiRetryAt !== undefined
        ? Math.min(idleDeadline, this.aiRetryAt) : idleDeadline) ?? alarmAt;
    const { combatJournal, earningsResults, shotHistory,
      processedFireActionsBySlot, processedShopActions, ...mainSource } = this.state;
    const main = structuredClone(mainSource);
    const entries = new Map<string, { kind: string; key: string; slot?: number; value: unknown }>();
    const prefix = `combat:${main.roundNumber}:`;
    for (const event of combatJournal) entries.set(`${prefix}event:${event.eventSequence}`, { kind: "event", key: String(event.eventSequence), value: event });
    for (const [key, value] of Object.entries(earningsResults)) entries.set(`${prefix}earnings:${key}`, { kind: "earnings", key, value });
    for (const [slot, actions] of Object.entries(processedFireActionsBySlot)) {
      for (const [key, value] of Object.entries(actions)) entries.set(`${prefix}fire:${slot}:${key}`, { kind: "fire", slot: Number(slot), key, value });
    }
    for (const [key, value] of Object.entries(processedShopActions)) entries.set(`${prefix}shop:${key}`, { kind: "shop", key, value });
    try {
      const stringified = new Map<string, string>();
      const committedValues = new Map<string, unknown>();
      const nextJournal: CombatEvent[] = [];
      const nextEarnings: Record<string, PersistedEarningsResult> = {};
      const nextFire: Record<number, Record<string, PersistedFireAction>> = {};
      const nextShop: Record<string, PersistedShopAction> = {};
      for (const [key, entry] of entries) {
        const cachedStr = this.lastCombatStringified.get(key);
        const cachedVal = this.lastCombatValues.get(key);
        const isSameRef = cachedStr !== undefined && cachedVal === entry.value;
        const valueStr = isSameRef ? cachedStr : JSON.stringify(entry);
        const clonedValue = isSameRef ? cachedVal : structuredClone(entry.value);
        stringified.set(key, valueStr);
        committedValues.set(key, clonedValue);
        entry.value = clonedValue;
        if (entry.kind === "event") nextJournal.push(clonedValue as CombatEvent);
        else if (entry.kind === "earnings") nextEarnings[entry.key] = clonedValue as PersistedEarningsResult;
        else if (entry.kind === "fire" && entry.slot !== undefined) {
          nextFire[entry.slot] ??= Object.create(null);
          nextFire[entry.slot][entry.key] = clonedValue as PersistedFireAction;
        } else if (entry.kind === "shop") nextShop[entry.key] = clonedValue as PersistedShopAction;
      }
      const needsStorageList = this.needsCombatStorageSync ||
        this.syncedRoundNumber !== main.roundNumber;
      await this.ctx.storage.transaction(async (txn) => {
        const stored = needsStorageList ? await txn.list({ prefix: "combat:" }) : null;
        const sourceKeys = stored ? stored.keys() : this.lastCombatStringified.keys();
        const obsolete = [...sourceKeys].filter((key) => !entries.has(key));
        const changed: Array<[string, unknown]> = [["state", main]];
        // Reference equality against committed snapshots skips unchanged entries; modified or new entries serialize once.
        for (const [key, value] of entries) {
          const s = stored ? stored.get(key) : undefined;
          const valueStr = stringified.get(key)!;
          const storedStr = this.lastCombatStringified.get(key) ?? (s !== undefined ? JSON.stringify(s) : undefined);
          if (storedStr === undefined || (stored !== null && s === undefined) || storedStr !== valueStr) {
            changed.push([key, value]);
          }
        }
        // Durable Objects batch put/delete accept at most 128 keys. All operations
        // belong to this transaction and complete before any broadcast.
        const deleteBatches = Array.from({ length: Math.ceil(obsolete.length / 128) }, (_, i) => obsolete.slice(i * 128, (i + 1) * 128));
        const putBatches = Array.from({ length: Math.ceil(changed.length / 128) }, (_, i) => Object.fromEntries(changed.slice(i * 128, (i + 1) * 128)));
        await Promise.all([...deleteBatches.map((keys) => txn.delete(keys)), ...putBatches.map((values) => txn.put(values))]);
        if (nextAlarmAt !== undefined) await txn.setAlarm(nextAlarmAt);
      });
      // Publish only committed serializations; replacing the map also removes obsolete keys.
      this.lastCombatStringified = stringified;
      this.lastCombatValues = committedValues;
      this.needsCombatStorageSync = false;
      this.syncedRoundNumber = main.roundNumber;
      if (this.sockets.size > 0 && !this.state.activeShot && !this.state.activeZeusStrike) {
        this.needsIdleRefreshOnReconnect = false;
      }
      this.state.combatJournal = [...nextJournal];
      const nextShots = shotHistory.length === 0 && nextJournal.length === 0
        ? []
        : nextJournal.filter((e): e is ShotMessage => e.type === "SHOT");
      this.state.shotHistory = [...nextShots];
      this.state.earningsResults = { ...nextEarnings };
      const stateFire: Record<number, Record<string, PersistedFireAction>> = {};
      for (const [slot, actions] of Object.entries(nextFire)) {
        stateFire[Number(slot)] = Object.assign(Object.create(null), actions);
      }
      this.state.processedFireActionsBySlot = stateFire;
      this.state.processedShopActions = { ...nextShop };
      this.committedState = {
        ...main,
        combatJournal: nextJournal,
        shotHistory: nextShots,
        earningsResults: nextEarnings,
        processedFireActionsBySlot: nextFire,
        processedShopActions: nextShop,
      };
    } catch (error) {
      // Discard unpublished mutations; reload the durable state on the next activation.
      this.restoreCommittedStateOnFailure();
      throw error;
    }
  }

  private restoreCommittedStateOnFailure(): void {
    if (!this.committedState) {
      this.state = null;
    } else {
      const { combatJournal, earningsResults, shotHistory,
        processedFireActionsBySlot, processedShopActions, ...main } = this.committedState;
      const restoredFire: Record<number, Record<string, PersistedFireAction>> = {};
      for (const [slot, actions] of Object.entries(processedFireActionsBySlot)) {
        restoredFire[Number(slot)] = Object.assign(Object.create(null), actions);
      }
      this.state = {
        ...structuredClone(main),
        combatJournal: [...combatJournal],
        shotHistory: [...shotHistory],
        earningsResults: { ...earningsResults },
        processedFireActionsBySlot: restoredFire,
        processedShopActions: { ...processedShopActions },
      };
    }
    this.shotInFlight = this.state?.activeShot !== null;
    this.awaitingShotFromSlot = this.state?.activeShot?.slot ?? null;
  }

  private appendCombatEvent<T extends CombatEvent>(event: T): T {
    if (!this.state) throw new Error("Room unavailable");
    event.eventSequence = this.state.nextEventSequence++;
    this.state.combatJournal.push(event);
    return event;
  }

  private clearShotSettledTimeout(): void {
    this.cancelShotSettledTimeout?.();
    this.cancelShotSettledTimeout = null;
  }

  /** Clears in-flight shot bookkeeping (timeouts, epoch, awaiting slot). */
  private resetShotCoordination(): void {
    this.clearShotSettledTimeout();
    this.awaitingShotFromSlot = null;
    this.shotInFlight = false;
    this.pendingPhysics = undefined;
    this.physicsCache = undefined;
    this.aiRetryDelayMs = 0;
    this.aiRetryAt = undefined;
    if (this.state) this.state.activeShot = null;
    this.shotEpoch++;
  }

  /** Catch-up payload for a socket that (re)joins an in-progress match. */
  private sendCombatCatchUpToSocket(
    ws: WebSocket,
    slot: number,
    request: RequestGameStartMessage = {
      type: 'REQUEST_GAME_START',
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 0,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: 0,
    },
  ): void {
    this.sendGameStartToSocket(ws);
    if (!this.state?.started || !this.buildGameStartMessage()) return;

    let activeShot: ActiveCombatShot | null = null;
    if (this.state.activeShot) {
      const { reportRecovery: _reportRecovery, ...wireShot } = this.state.activeShot;
      activeShot = wireShot;
    }
    const abandoned = this.state.roundClosedWithoutReport === true;
    const abandonedShotId = abandoned ? this.state.shotHistory.at(-1)?.shotId : undefined;
    const snapshot: CombatSnapshot = {
      freeAdvisor: this.state.freeAdvisor,
      freeWeapons: this.state.freeWeapons,
      ...(this.state.freeRoundEnd ? {
        freeRoundEnd: {
          ...this.state.freeRoundEnd,
          ready: this.effectiveFreeRoundReady(this.state.freeRoundEnd.ready),
        },
      } : {}),
      roundNumber: this.state.roundNumber, map: this.state.map!,
      weather: this.state.currentWeather!, weatherCycle: this.state.weatherCycle,
      initialPlayers: this.state.initialRoundPlayers, players: this.state.players,
      economicRevision: this.state.economicRevision, roundEarningsByPlayer: this.state.roundEarningsByPlayer,
      currentPlayerIndex: this.state.currentPlayerIndex, zeus: this.buildZeusStateMessage(),
      activeShotId: activeShot?.shotId ?? null, activeShot,
      abandonedShotId,
      completedShop: this.state.lastCompletedShop,
      lastFireResult: this.state.lastFireResultBySlot[slot] ?? null,
      authoritySlot: this.state.earningsAuthoritySlot, authorityEpoch: this.state.authorityEpoch,
      events: this.state.combatJournal,
    };
    try {
      for (const message of fragmentCombat(snapshot, crypto.randomUUID())) ws.send(JSON.stringify(message));
      if (!this.state.shopSession &&
        this.state.lastCompletedShop &&
        this.state.lastCompletedShop.shopEpoch > request.lastAppliedShopEpoch
      ) {
        ws.send(JSON.stringify(this.state.lastCompletedShop));
      }
      if (this.state.roundEnded) {
        const alive = this.state.players.filter((p) => !p.tank.isDead && p.tank.health > 0);
        const roundEnd: RoundEndMessage = {
          type: 'ROUND_END',
          players: this.state.players,
          roundWinnerId: this.state.freeRoundEnd
            ? this.state.freeRoundEnd.roundWinnerId
            : !abandoned && alive.length === 1 ? alive[0].id : null,
          isDraw: this.state.freeRoundEnd?.isDraw ?? (abandoned || alive.length === 0),
          roundNumber: this.state.roundNumber,
          abandonedShotId,
        };
        ws.send(JSON.stringify(roundEnd));
      }
      if (this.state.shopSession) ws.send(JSON.stringify(this.buildShopStateMessage()));
      this.sendAdvisorState(slot);
    } catch {
      // ignore stale
    }
  }

  private buildZeusStateMessage(): ZeusStateMessage {
    if (!this.state) {
      return {
        type: 'ZEUS_STATE',
        roundNumber: 0, eventSequence: 0,
        activeZeusId: null,
        currentPlayerIndex: 0,
        rotationSlots: [],
        deadSlots: [],
        activeStrike: null,
        lastAppliedStrikeId: 0,
      };
    }
    return {
      type: 'ZEUS_STATE',
      roundNumber: this.state.roundNumber, eventSequence: this.state.nextEventSequence - 1,
      activeZeusId: this.state.zeusState.activeZeusId,
      currentPlayerIndex: this.state.currentPlayerIndex,
      rotationSlots: [...this.state.zeusRotationSlots],
      deadSlots: this.state.players.map((player) => player.tank.isDead),
      activeStrike: this.state.activeZeusStrike,
      lastAppliedStrikeId: this.state.lastAppliedZeusStrike?.strikeId ?? 0,
      ...(this.state.currentWeather
        ? { weather: { ...this.state.currentWeather }, weatherCycle: this.state.weatherCycle }
        : {}),
    };
  }


  // --- REST entry from the Worker (create room) ---
  async fetchCreate(request: Request): Promise<Response> {
    let body: Record<string, unknown> = {};
    try {
      const parsed = await request.json();
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // Failed to parse or body is empty
      body = {};
    }

    const roomId = typeof body.roomId === 'string' ? body.roomId : undefined;
    const numPlayers = typeof body.numPlayers === 'number' ? body.numPlayers : undefined;
    const requestedSlots: unknown[] | undefined = Array.isArray(body.slotConfigs) ? body.slotConfigs : undefined;
    const settings = parseRoomSettings(body);
    if (!roomId || numPlayers === undefined || !isInitialPlayerCount(numPlayers) || requestedSlots?.length !== numPlayers ||
        !requestedSlots.every(isRequestedRoomSlot) || !settings) {
      return new Response(JSON.stringify({ error: 'Invalid create payload' }), { status: 400 });
    }
    const colors = resolveTankColors(requestedSlots.map((slot) => slot.color));
    // The host takes the first human seat; host and AI names are reserved right away (#491).
    const seatNames = resolveRoomSeatNames(requestedSlots);
    if (!colors || !seatNames) {
      return new Response(JSON.stringify({ error: 'Invalid create payload' }), { status: 400 });
    }
    const slotConfigs: RoomState['slotConfigs'] = requestedSlots.map((slot, index) => ({
      type: slot.type,
      ...(slot.type === 'ai' && slot.aiProfile !== undefined ? { aiProfile: slot.aiProfile } : {}),
      color: colors[index],
    }));

    if (this.state) {
      return new Response(JSON.stringify({ error: 'Room already exists' }), { status: 409 });
    }

    const tokens: string[] = [];
    for (let s = 0; s < numPlayers; s++) {
      tokens.push(makeToken());
    }

    this.state = {
      ...settings,
      advisorAccounts: {},
      combatSchemaVersion: ONLINE_PROTOCOL_VERSION, economicRevision: 0, roundEarningsByPlayer: {},
      combatJournal: [], earningsResults: {}, nextEventSequence: 1, lastResolvedShotId: 0,
      roomId,
      numPlayers,
      slotConfigs,
      tokens,
      slotNames: seatNames.names,
      joinedHumans: {},
      started: false,
      lastActivityAt: Date.now(),
      players: [],
      map: null,
      currentWeather: null,
      weatherCycle: 1,
      weatherCyclePassages: [],
      initialRoundPlayers: [],
      preparationAttempt: 0,
      currentPlayerIndex: 0,
      roundEnded: false,
      authorityOrder: [],
      earningsAuthoritySlot: null,
      authorityEpoch: 0,
      nextJoinOrdinal: 0,
      joinOrdinals: {},
      nextShotId: 1,
      roundNumber: 1,
      shotNumberInRound: 0,
      activeShot: null,
      shotHistory: [],
      processedFireActionsBySlot: {},
      lastFireResultBySlot: {},
      lastAppliedEarnings: null,
      shopEpoch: 0,
      shopSession: null,
      processedShopActions: {},
      lastCompletedShop: null,
      zeusState: createZeusState(),
      zeusRotationSlots: [],
      lastDirectAttackerByPlayerId: {},
      activeZeusStrike: null,
      lastAppliedZeusStrike: null,
    };

    // Pre-register AI profiles for server-driven turns
    slotConfigs.forEach((cfg, idx) => {
      if (cfg.type === 'ai' && cfg.aiProfile) this.aiProfiles.set(idx, cfg.aiProfile);
    });

    // Revalidate the origin forwarded by the Worker, including its allowed local origins.
    const origin = isAllowedSiteOrigin(body.origin, true) ? body.origin : PAGES_ORIGIN;
    const slots = slotConfigs.map((cfg, idx) => ({
      slot: idx,
      type: cfg.type,
      aiProfile: cfg.aiProfile,
      color: cfg.color,
      ...(seatNames.names[idx] !== null ? { name: seatNames.names[idx] } : {}),
      // Full join URL for humans (host also gets one)
      url: cfg.type === 'human'
        ? `${origin}/?room=${encodeURIComponent(roomId)}&slot=${encodeURIComponent(idx)}&token=${encodeURIComponent(tokens[idx])}`
        : null,
    }));

    await this.saveState();

    return new Response(
      JSON.stringify({
        ok: true,
        roomId,
        numPlayers,
        ...settings,
        slots,
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  }

  // --- Main fetch (dispatches WS upgrade or internal create) ---
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const isWebSocketUpgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';

    if (
      (url.pathname === '/internal/create' || url.pathname === '/create') &&
      request.method === 'POST' &&
      !isWebSocketUpgrade
    ) {
      return this.fetchCreate(request);
    }

    // WebSocket upgrade path (the worker already added x- headers)
    if (isWebSocketUpgrade) {
      const roomId = request.headers.get('x-room-id') || url.searchParams.get('room') || '';
      const slot = Number(request.headers.get('x-slot') ?? url.searchParams.get('slot') ?? -1);
      const token = request.headers.get('x-token') || url.searchParams.get('token') || '';

      if (!this.state || this.state.roomId !== roomId) {
        return new Response('Room not found', { status: 404 });
      }
      if (!Number.isInteger(slot) || slot < 0 || slot >= this.state.numPlayers) {
        return new Response('Invalid slot', { status: 400 });
      }

      const cfg = this.state.slotConfigs[slot];
      if (cfg.type === 'ai') {
        return new Response('AI slots do not use WS connections', { status: 400 });
      }
      if (!tokenMatches(token, this.state.tokens[slot])) {
        return new Response('Invalid token for slot', { status: 403 });
      }

      const receivedVersion = url.searchParams.get('protocolVersion');
      if (receivedVersion !== String(ONLINE_PROTOCOL_VERSION)) {
        const parsedVersion =
          receivedVersion !== null &&
          /^\d+$/.test(receivedVersion) &&
          Number.isSafeInteger(Number(receivedVersion))
            ? Number(receivedVersion)
            : null;
        const pair = new WebSocketPair();
        pair[1].accept();
        pair[1].send(JSON.stringify({ type: 'PROTOCOL_MISMATCH', requiredVersion: ONLINE_PROTOCOL_VERSION,
          receivedVersion: parsedVersion }));
        pair[1].close(PROTOCOL_MISMATCH_CLOSE_CODE, 'Unsupported protocol');
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      // Clean any previous connection for this slot (prevents ghost connections and multiple "lost" during lobby->game transition or re-joins)
      const old = this.sockets.get(slot);
      if (old) {
        this.sockets.delete(slot);
        this.pendingClaimNames.delete(old);
        try {
          old.close(4001, 'replaced by new connection for same slot');
        } catch (error: unknown) {
          console.warn('[GameRoom] Failed to close replaced socket', { slot, error });
        }
      }

      try {
        // Accept the WebSocket and attach it to this slot
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];

        // Store the socket (we will send messages to it)
        this.sockets.set(slot, server);

        // Handle messages from this player
        server.accept();
        server.addEventListener('message', (evt) => {
          if (this.sockets.get(slot) !== server) return;
          this.handleClientMessage(slot, evt.data, server).catch((err) => {
            const errorMessage = err instanceof Error ? err.message : String(err);
            console.error('[GameRoom] Error handling client message from slot=', slot, ':', errorMessage);
          });
        });
        server.addEventListener('close', () => {
          this.handleSocketDisconnect(slot, server).catch((err) => {
            const errorMessage = err instanceof Error ? err.message : String(err);
            console.error('[GameRoom] Error on socket disconnect for slot=', slot, ':', errorMessage);
          });
        });
        server.addEventListener('error', () => {
          this.handleSocketDisconnect(slot, server).catch((err) => {
            const errorMessage = err instanceof Error ? err.message : String(err);
            console.error('[GameRoom] Error on socket error for slot=', slot, ':', errorMessage);
          });
        });

        // Defer post-connection tasks (claiming the slot and sending game start) to the next tick.
        // This ensures we return the 101 Switching Protocols response first, letting the runtime
        // complete the WebSocket handshake before we try to perform any async database transactions
        // or send data down the socket. Prevents segment faults/unhandled errors in workerd.
        // Keep the whole name (its size is bounded by the request URL): cutting it first, then
        // trimming, could shorten a too long name into a valid one. The claim validates it in
        // full and rejectJoinName bounds only the refusal echo (#491).
        const name = url.searchParams.get('name') ?? undefined;
        this.pendingClaimNames.set(server, name);
        const postSetupPromise = new Promise<void>((resolve) => {
          setTimeout(() => {
            if (!this.pendingClaimNames.has(server)) {
              resolve();
              return;
            }
            this.claimHumanSlot(slot, name, server)
              .then(resolve)
              .catch((err) => {
                const errorMessage = err instanceof Error ? err.message : String(err);
                console.error('[GameRoom] Error in post-connection setup for slot=', slot, ':', errorMessage);
                resolve();
              });
          }, 0);
        });
        this.ctx.waitUntil(postSetupPromise);

        return new Response(null, { status: 101, webSocket: client });
      } catch {
        // An exception can include the invitation URL. Only log the validated slot.
        console.error('[GameRoom] WebSocket upgrade failed', { slot });
        return new Response('WebSocket upgrade failed', { status: 500 });
      }
    }

    const joinPath = /^\/api\/rooms\/([^/]+)\/join$/.exec(url.pathname);
    if (joinPath && request.method === 'POST') {
      return this.fetchInvitationSettings(request, joinPath[1]);
    }

    return new Response('GameRoom: unsupported', { status: 400 });
  }

  private async fetchInvitationSettings(request: Request, roomId: string): Promise<Response> {
    const state = this.state;
    if (!state || state.roomId !== roomId) return new Response('Room not found', { status: 404 });

    const rejectBody = (status: 400 | 413) => new Response(
      status === 413 ? 'Payload too large' : 'Invalid invitation payload',
      { status },
    );
    const declared = parseDeclaredContentLength(request, MAX_INVITATION_BODY_BYTES);
    if (!declared.ok) return rejectBody(declared.status);
    if (declared.length === 0) return rejectBody(400);
    const parsed = await readBoundedJsonBody(request, declared.length, {
      maxBytes: MAX_INVITATION_BODY_BYTES,
      logPrefix: '[GameRoom]',
      bodyLabel: 'invitation body',
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
    if (!parsed.ok) return rejectBody(parsed.status);
    const body = parsed.data;
    if (body === undefined) return rejectBody(400);
    if (typeof body !== 'object' || body === null || Array.isArray(body) ||
        !('slot' in body) || typeof body.slot !== 'number' || !Number.isInteger(body.slot) ||
        body.slot < 0 || body.slot >= state.numPlayers ||
        state.slotConfigs[body.slot]?.type !== 'human') {
      return new Response('Invalid human slot', { status: 400 });
    }
    const token = 'token' in body && typeof body.token === 'string' && body.token.length <= MAX_INVITATION_TOKEN_LENGTH
      ? body.token
      : '';
    if (!tokenMatches(token, state.tokens[body.slot])) {
      return new Response('Invalid token for slot', { status: 403 });
    }
    if (!isRoomSettings(state)) return new Response('Room settings unavailable', { status: 503 });

    const reservedName = state.slotNames[body.slot] ?? null;
    return Response.json({ ok: true, numPlayers: state.numPlayers, freeWeapons: state.freeWeapons,
      freeAdvisor: state.freeAdvisor, color: this.getSlotColor(state, body.slot),
      ...(reservedName !== null ? { reservedName } : {}), takenNames: this.reservedNames(state) });
  }

  private isSlotMessageRateLimited(slot: number): boolean {
    const now = Date.now();
    const timestamps = this.wsMessageTimestamps.get(slot);
    if (timestamps) {
      let start = 0;
      while (start < timestamps.length && now - timestamps[start] >= WS_RATE_LIMIT_WINDOW_MS) {
        start++;
      }
      if (start > 0) {
        timestamps.splice(0, start);
      }
      if (timestamps.length >= WS_RATE_LIMIT_MAX_MESSAGES) {
        return true;
      }
      timestamps.push(now);
    } else {
      this.wsMessageTimestamps.set(slot, [now]);
    }
    this.wsRateLimitDroppedCount.delete(slot);
    return false;
  }

  private shouldWarnRateLimit(slot: number): boolean {
    const now = Date.now();
    const warnedUntil = this.wsRateLimitWarnedUntil.get(slot) ?? 0;
    if (now < warnedUntil) return false;
    this.wsRateLimitWarnedUntil.set(slot, now + WS_RATE_LIMIT_WINDOW_MS);
    return true;
  }

  private shouldWarnPayload(slot: number): boolean {
    const now = Date.now();
    const warnedUntil = this.wsPayloadWarnedUntil.get(slot) ?? 0;
    if (now < warnedUntil) return false;
    this.wsPayloadWarnedUntil.set(slot, now + WS_RATE_LIMIT_WINDOW_MS);
    return true;
  }

  // --- Client message handler (only FIRE for now in MVP) ---
  private async handleClientMessage(slot: number, raw: unknown, ws?: WebSocket): Promise<void> {
    if (ws && this.sockets.get(slot) !== ws) return;
    if (this.isSlotMessageRateLimited(slot)) {
      const drops = (this.wsRateLimitDroppedCount.get(slot) ?? 0) + 1;
      this.wsRateLimitDroppedCount.set(slot, drops);
      if (this.shouldWarnRateLimit(slot)) {
        console.warn(`[GameRoom] Rate-limiting WebSocket messages from slot ${slot}`);
      }
      if (drops >= WS_RATE_LIMIT_MAX_DROPS_BEFORE_CLOSE) {
        console.warn(`[GameRoom] Closing WebSocket for slot ${slot} after sustained rate-limit violations (${drops} dropped messages)`);
        this.wsRateLimitDroppedCount.delete(slot);
        const activeWs = ws ?? this.sockets.get(slot);
        if (activeWs) {
          await this.handleSocketDisconnect(slot, activeWs, 1008, 'rate limit exceeded');
        }
      }
      return;
    }
    // Enforce payload size limit to prevent memory exhaustion / DoS
    if (typeof raw === 'string') {
      if (raw.length > 8192 || (raw.length > 2730 && TEXT_ENCODER.encode(raw).byteLength > 8192)) {
        if (this.shouldWarnPayload(slot)) {
          console.warn(`[GameRoom] Dropping oversized payload from slot ${slot} (length: ${raw.length})`);
        }
        return;
      }
    } else if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
      if (raw.byteLength > 8192 && this.shouldWarnPayload(slot)) {
        console.warn(`[GameRoom] Dropping oversized binary payload from slot ${slot} (size: ${raw.byteLength})`);
      }
      return;
    }
    let msg: Record<string, unknown>;
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (this.shouldWarnPayload(slot)) {
          console.warn(`[GameRoom] Invalid message format from slot ${slot}`);
        }
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (!this.state) return;
    const strictMessage = isStrictOnlineMessage(msg) ? msg : null;

    if (
      typeof msg.protocolVersion === 'number' &&
      msg.protocolVersion !== ONLINE_PROTOCOL_VERSION
    ) {
      this.rejectProtocolMismatch(slot, msg.protocolVersion);
      return;
    }

    if (msg?.type === 'REQUEST_GAME_START') {
      if (strictMessage?.type !== 'REQUEST_GAME_START') {
        this.rejectProtocolMismatch(slot, typeof msg.protocolVersion === 'number' ? msg.protocolVersion : null);
        return;
      }
      await this.runShotOperation(async () => {
        if (!this.state || (ws && this.sockets.get(slot) !== ws)) return;
        const wsConn = this.sockets.get(slot);
        const deferCatchUp = this.state.started && Boolean(this.buildGameStartMessage()) &&
          this.hasPendingRoundTransition(this.state);
        let handledInitialCatchUp = false;
        if (wsConn && this.pendingClaimNames.has(wsConn)) {
          const hadStarted = this.state.started;
          await this.claimHumanSlotLocked(
            slot,
            this.pendingClaimNames.get(wsConn),
            wsConn,
            deferCatchUp ? undefined : strictMessage,
            deferCatchUp,
          );
          // A refused name closed this socket: the request cannot bypass the claim (#491).
          if (this.sockets.get(slot) !== wsConn) return;
          handledInitialCatchUp = hadStarted && !deferCatchUp;
        }
        if (!this.state.started) await this.maybeAutoStart();
        if (this.state.started && !this.buildGameStartMessage()) {
          if (wsConn && this.sockets.get(slot) === wsConn && !handledInitialCatchUp) {
            this.sendGameStartToSocket(wsConn);
          }
          return;
        }
        const beforePreparation = this.state.roundNumber;
        const session = this.state.shopSession;
        if (this.state.freeWeapons) {
          if (this.state.slotConfigs[slot]?.type === 'human') {
            await this.completeFreeRound();
          }
        } else if (session?.closingAction && this.allHumansReady(session)) {
          await this.completeShopPhase();
        }
        if (this.state.started && wsConn && this.sockets.get(slot) === wsConn) {
          if (this.state.roundNumber === beforePreparation && handledInitialCatchUp) {
            return;
          }
          this.sendCombatCatchUpToSocket(wsConn, slot, strictMessage);
        }
      });
      return;
    }

    // A seat's name is reserved once by the join claim and never renamed (#491).
    if (msg.type === 'IDENTIFY') return;

    if (this.state.freeWeapons &&
        (msg.type === 'SHOP_ENTER' || msg.type === 'SHOP_BUY_SELL' || msg.type === 'SHOP_READY')) {
      this.sendToSlot(slot, {
        type: 'SHOP_REJECTED', shopEpoch: null, reason: 'SHOP_NOT_AVAILABLE',
      } satisfies ShopRejectedMessage);
      return;
    }

    if (!this.state.started) return;

    if (!this.buildGameStartMessage()) {
      this.sendToSlot(slot, { type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: this.state.roundNumber });
      return;
    }

    if (strictMessage?.type === 'SHOT_SETTLED') {
      console.log(
        `[GameRoom] Received SHOT_SETTLED from slot ${slot}. currentPlayerIndex=${this.state?.currentPlayerIndex}, awaitingShotFromSlot=${this.awaitingShotFromSlot}, shotInFlight=${this.shotInFlight}`,
      );
      await this.runShotOperation(async () => {
        if (this.shotInFlight && slot === this.state?.currentPlayerIndex && slot === this.awaitingShotFromSlot) {
          await this.markShooterSettled(strictMessage.shotId);
        }
      });
      return;
    }

    if (strictMessage?.type === 'ADVISOR_REQUEST' || strictMessage?.type === 'ADVISOR_SETTLE') {
      await this.runShotOperation(async () => {
        if (ws && (this.sockets.get(slot) !== ws || this.pendingClaimNames.has(ws))) return;
        await this.handleAdvisorMessage(slot, strictMessage);
      });
      return;
    }

    if (msg?.type === 'SHOT_EARNINGS') {
      await this.runShotOperation(() => this.applyAuthoritativeEarnings(slot, msg));
      return;
    }

    if (strictMessage?.type === 'ROUND_READY') {
      await this.runShotOperation(async () => {
        if (ws && (this.sockets.get(slot) !== ws || this.pendingClaimNames.has(ws))) return;
        await this.handleFreeRoundReady(slot, strictMessage.roundNumber);
      });
      return;
    }

    if (msg?.type === 'SHOP_BUY_SELL') {
      const decoded = decodeShopBuySellMessage(msg);
      await this.runShotOperation(() =>
        decoded.ok
          ? this.handleShopBuySell(slot, decoded.message)
          : this.rejectShopAction(slot, decoded.rejection, 'BUY_SELL'),
      );
      return;
    }
    if (msg?.type === 'SHOP_ENTER') {
      await this.runShotOperation(async () => {
        if (!this.state) return;
        if (strictMessage?.type !== 'SHOP_ENTER') {
          this.sendToSlot(slot, {
            type: 'SHOP_REJECTED',
            shopEpoch: this.state.shopSession?.shopEpoch ?? null,
            reason: 'MALFORMED',
          } satisfies ShopRejectedMessage);
          return;
        }
        await this.handleShopEnter(slot, strictMessage.roundNumber);
      });
      return;
    }
    if (msg?.type === 'SHOP_READY') {
      const decoded = decodeShopReadyMessage(msg);
      await this.runShotOperation(() =>
        decoded.ok
          ? this.handleShopReady(slot, decoded.message)
          : this.rejectShopAction(slot, decoded.rejection, 'READY'),
      );
      return;
    }

    if (msg && msg.type === 'FIRE') {
      await this.runShotOperation(() => this.handleFireIntent(slot, msg));
      return;
    }
  }

  // Broadcast helper (only to connected human sockets)
  private broadcast(obj: unknown) {
    const data = JSON.stringify(obj);
    for (const ws of this.sockets.values()) {
      try {
        ws.send(data);
      } catch {
        // ignore stale
      }
    }
  }

  private sendToSlot(slot: number, obj: unknown): void {
    const socket = this.sockets.get(slot);
    if (!socket) return;
    try {
      socket.send(JSON.stringify(obj));
    } catch {
      // ignore stale
    }
  }

  private sendAdvisorState(slot: number): void {
    const state = this.state;
    const account = state?.advisorAccounts[slot];
    if (!state || !account) return;
    this.sendToSlot(slot, {
      type: 'ADVISOR_STATE', roundNumber: state.roundNumber, turnId: state.nextEventSequence - 1,
      tokens: account.tokens, purchasedThisVisit: account.purchasedThisVisit,
      nextRequestNumber: account.nextRequestNumber,
    } satisfies AdvisorStateMessage);
  }

  private sendAdvisorStates(): void {
    if (!this.state || this.state.freeAdvisor) return;
    for (const slot of this.sockets.keys()) this.sendAdvisorState(slot);
  }

  private async handleAdvisorMessage(slot: number, message: AdvisorRequestMessage | AdvisorSettleMessage): Promise<void> {
    const state = this.state;
    if (!state) return;
    const player = state.players[slot];
    const current = !state.freeAdvisor && state.started && !state.roundEnded && !state.shopSession &&
      !state.activeShot && !this.shotInFlight && !state.activeZeusStrike && player?.isHuman && !player.tank.isDead &&
      player.id !== state.zeusState.activeZeusId && state.currentPlayerIndex === slot &&
      state.roundNumber === message.roundNumber && state.nextEventSequence - 1 === message.turnId;
    const { result, changed } = processAdvisorMessage(state.advisorAccounts[slot], message, current);
    if (changed) await this.saveState();
    this.sendToSlot(slot, result);
    this.sendAdvisorState(slot);
  }

  private rejectProtocolMismatch(
    slot: number,
    receivedVersion: number | null,
  ): void {
    const mismatch: ProtocolMismatchMessage = {
      type: 'PROTOCOL_MISMATCH',
      requiredVersion: ONLINE_PROTOCOL_VERSION,
      receivedVersion,
    };
    this.sendToSlot(slot, mismatch);
    const socket = this.sockets.get(slot);
    if (!socket) return;
    try {
      socket.close(PROTOCOL_MISMATCH_CLOSE_CODE, 'protocol-mismatch');
    } catch {
      // ignore stale
    }
  }

  private sendRosterUpdate() {
    const state = this.state;
    if (!state || state.legacyNameConflict) return;
    const slotColors = state.slotConfigs.map((_, slot) => this.getSlotColor(state, slot));
    const slotNames = state.slotConfigs.map((_, slot) => state.slotNames[slot] ?? null);
    // Only present seats (#491): accepted humans who are still connected, then the AI seats.
    const roster: ServerRosterUpdate['roster'] = [];
    for (const type of ['human', 'ai'] as const) {
      state.slotConfigs.forEach((cfg, slot) => {
        const name = slotNames[slot];
        if (cfg.type !== type || name === null || (type === 'human' && !this.isHumanPresent(slot))) return;
        roster.push({
          slot, name, type, color: slotColors[slot],
          ...(type === 'ai' && cfg.aiProfile !== undefined ? { aiProfile: cfg.aiProfile } : {}),
        });
      });
    }
    this.broadcast({
      type: 'ROSTER_UPDATE',
      roster,
      slotColors,
      slotNames,
      numPlayers: state.numPlayers,
      freeWeapons: state.freeWeapons,
      freeAdvisor: state.freeAdvisor,
      gameStarted: state.started,
    });
  }

  private async handleSocketDisconnect(
    slot: number,
    ws: WebSocket,
    closeCode = 1000,
    closeReason = 'connection closed',
  ): Promise<void> {
    if (this.sockets.get(slot) !== ws) {
      try {
        ws.close(1000, 'connection closed');
      } catch {
        // ignore if already closed
      }
      return;
    }
    this.sockets.delete(slot);
    this.pendingClaimNames.delete(ws);
    this.wsRateLimitDroppedCount.delete(slot);
    if (this.sockets.size === 0) this.needsIdleRefreshOnReconnect = true;
    try {
      ws.close(closeCode, closeReason);
    } catch {
      // ignore if already closed
    }
    await this.runShotOperation(async () => {
      if (!this.state || this.sockets.has(slot)) return;
      if (this.state.started) {
        if (refundPendingAdvice(this.state.advisorAccounts[slot])) await this.saveState();
        if (this.buildGameStartMessage() && this.state.earningsAuthoritySlot === slot) {
          const active = this.state.activeShot;
          const next = active && !active.earningsApplied ? this.nextReportingAuthority() : undefined;
          await this.electEarningsAuthority(next);
          return;
        }
      } else if (
        // A pre-v9 lobby in conflict keeps its humans as saved: it only asks for a new game (#491).
        !this.state.legacyNameConflict &&
        this.state.slotConfigs[slot]?.type === 'human' && this.state.joinedHumans[slot]
      ) {
        delete this.state.joinedHumans[slot];
        await this.saveState();
        this.sendRosterUpdate();
        return;
      }
      if (this.sockets.size === 0) {
        if (this.isIncompatibleStartedRoom()) {
          await this.armLegacyRoomExpiry(Date.now() + ROOM_IDLE_TTL_MS);
        } else if (this.idleExpiryAt(Date.now()) !== undefined) {
          await this.saveState();
        }
      }
    });
  }

  private buildGameStartMessage(): GameStartMessage | null {
    if (this.state?.started && this.state.combatSchemaVersion !== ONLINE_PROTOCOL_VERSION) return null;
    if (!this.state?.started || !isRoundMap(this.state.map) ||
      this.state.map.roundNumber !== this.state.roundNumber) return null;
    const roundWeather = this.state.map.weather;
    if (!isGustV4Weather(roundWeather, ROUND_HEIGHT) ||
      !isSameRoundGustV4Weather(this.state.currentWeather, roundWeather, ROUND_HEIGHT) ||
      !isSafeNonNegativeInteger(this.state.weatherCycle) || this.state.weatherCycle < 1 ||
      (this.state.weatherCycle === 1 && this.state.currentWeather.gustSpeed !== roundWeather.gustSpeed) ||
      !Array.isArray(this.state.weatherCyclePassages) ||
      !this.state.weatherCyclePassages.every((id) => typeof id === 'string')) return null;
    if (!this.hasValidFreeRoundEnd(this.state)) return null;
    const message = {
      type: 'GAME_START',
      freeAdvisor: this.state.freeAdvisor,
      freeWeapons: this.state.freeWeapons,
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      players: this.state.initialRoundPlayers,
      map: this.state.map,
      currentPlayerIndex: this.state.currentPlayerIndex,
    };
    return isStrictOnlineMessage(message) && message.type === 'GAME_START' ? message : null;
  }

  private hasValidFreeRoundEnd(state: RoomState): boolean {
    const summary = state.freeRoundEnd;
    if (!state.freeWeapons || !state.roundEnded) return summary === undefined;
    if (typeof summary !== 'object' || summary === null || state.activeShot || state.activeZeusStrike) return false;
    const humanSlots = new Set(this.getHumanSlots());
    return isStrictOnlineMessage(summary.ready) && summary.ready.type === 'ROUND_READY_STATE' &&
      summary.ready.roundNumber === state.roundNumber &&
      summary.ready.humanSlots.length === humanSlots.size &&
      summary.ready.humanSlots.every((slot) => humanSlots.has(slot)) &&
      (summary.isDraw === true
        ? summary.roundWinnerId === null
        : summary.isDraw === false && state.players.some((player) => player.id === summary.roundWinnerId));
  }

  private prepareRoomRound(players: Player[], roundNumber: number) {
    const rng = createSeededRNG(seedFromRoomRound(
      `${this.state!.roomId}:preparation:${this.state!.preparationAttempt}`, roundNumber,
    ));
    const roster = this.state!.freeWeapons
      ? replenishRosterFreeWeapons(players, this.state!.numPlayers)
      : players;
    return prepareRound(roster, ROUND_WIDTH, ROUND_HEIGHT, roundNumber, () => rng.next());
  }

  private async preparationFailed(roundNumber: number): Promise<void> {
    this.state!.preparationAttempt++;
    await this.saveState();
    console.error('[GameRoom] Round preparation exhausted', { roomId: this.state!.roomId, roundNumber });
    this.broadcast({ type: 'ROUND_PREPARATION_FAILED', reason: 'EXHAUSTED', roundNumber });
  }

  private sendGameStartToSocket(ws: WebSocket): void {
    const msg = this.buildGameStartMessage();
    if (!msg) {
      if (this.state?.started) {
        try {
          ws.send(JSON.stringify({
            type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: this.state.roundNumber,
          }));
        } catch {
          // ignore stale socket
        }
      }
      return;
    }
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore stale socket
    }
  }

  // Claim a human slot (called on WS connect for the slot)
  private claimHumanSlot(slot: number, name?: string, socket?: WebSocket): Promise<void> {
    return this.runShotOperation(() => this.claimHumanSlotLocked(slot, name, socket));
  }

  private async claimHumanSlotLocked(
    slot: number,
    name?: string,
    socket?: WebSocket,
    request?: RequestGameStartMessage,
    deferInitialSend = false,
  ): Promise<void> {
    if (socket) this.pendingClaimNames.delete(socket);
    if (this.state?.slotConfigs[slot]?.type !== 'human' ||
        (socket && this.sockets.get(slot) !== socket)) return;
    if (this.state.started && !this.buildGameStartMessage()) {
      if (socket) this.sendGameStartToSocket(socket);
      return;
    }
    if (!this.state.started && this.state.legacyNameConflict) {
      if (socket) this.sendNewGameRequired(socket);
      return;
    }

    // A reserved seat keeps its name whatever the claim carries. Otherwise the name is
    // checked and reserved here, atomically within runShotOperation (#491).
    let acceptedName = this.state.slotNames[slot] ?? (this.state.started ? this.state.players[slot]?.name : undefined);
    if (acceptedName === undefined) {
      const reason = this.validateRequestedName(slot, name);
      if (reason !== null) {
        this.rejectJoinName(slot, reason, name, socket);
        return;
      }
      acceptedName = (name ?? '').trim();
      this.state.slotNames[slot] = acceptedName;
    }

    if (socket && refundPendingAdvice(this.state.advisorAccounts[slot])) await this.saveState();

    const existing = this.state.joinedHumans[slot];
    const rosterChanged = existing?.name !== acceptedName || this.state.joinOrdinals[slot] === undefined;
    if (rosterChanged) {
      const joinOrdinal = this.state.joinOrdinals[slot] ?? this.state.nextJoinOrdinal++;
      this.state.joinOrdinals[slot] = joinOrdinal;
      this.state.joinedHumans[slot] = {
        name: acceptedName, joinedAt: existing?.joinedAt ?? Date.now(), joinOrdinal: existing?.joinOrdinal ?? joinOrdinal,
      };
    }

    const wasStarted = this.state.started;
    const reconnectingIdleCombat = wasStarted && this.needsIdleRefreshOnReconnect &&
      !this.state.activeShot && !this.state.activeZeusStrike;
    const authority = this.state.earningsAuthoritySlot;
    let elected: number | null | undefined;
    if (wasStarted && (authority === null || !this.sockets.has(authority))) {
      const active = this.state.activeShot;
      const next = active && !active.earningsApplied ? this.nextReportingAuthority() : undefined;
      elected = await this.electEarningsAuthority(next);
    }
    if (
      elected === undefined &&
      (rosterChanged || (this.needsIdleRefreshOnReconnect && !this.state.activeShot && !this.state.activeZeusStrike))
    ) {
      await this.saveState();
    }
    if (!wasStarted) {
      this.sendRosterUpdate();
      await this.maybeAutoStart();
    }
    if (reconnectingIdleCombat) this.maybeRunAIServerTurn();
    if (!deferInitialSend && wasStarted && socket && this.state.started && this.sockets.get(slot) === socket) {
      if (!(elected === slot && this.state.activeShot)) {
        // A lobby only consumes GAME_START. Its combat handler requests the journal
        // once it takes over the socket. An authority handoff still sends it first.
        if (request) this.sendCombatCatchUpToSocket(socket, slot, request);
        else this.sendGameStartToSocket(socket);
      }
    }
  }

  // Auto-start once every human seat is both reserved and connected (#491)
  private async maybeAutoStart(): Promise<void> {
    if (!this.state || this.state.started || this.state.legacyNameConflict) return;
    const state = this.state;

    const humanSlots = this.getHumanSlots();

    // Require a live, accepted WebSocket for every human slot — prevents ghost entries in
    // joinedHumans from starting the match while the host tab is disconnected.
    const allHumansJoined = humanSlots.every((s) => this.isHumanPresent(s));
    const names = state.slotConfigs.map((_, slot) => state.slotNames[slot] ?? null);
    if (!allHumansJoined || names.some((name) => name === null)) return;

    // Build the initial authoritative roster (same shape the local MainMenu produces)
    const players: Player[] = state.slotConfigs.map((cfg, idx) => {
      const isHuman = cfg.type === 'human';
      const configProfile = resolveAiProfileForFreeWeapons(cfg.aiProfile);
      // The free supply accepts unknown profiles, while the roster only carries recognized profiles.
      const profile = configProfile === cfg.aiProfile ? configProfile : undefined;
      // The reserved names stay the same from the lobby to the last round.
      const name = names[idx] ?? '';

      return {
        id: `player-${idx + 1}`,
        name,
        isHuman,
        aiProfile: isHuman ? undefined : profile,
        tank: {
          id: `tank-${idx + 1}`,
          position: { x: 80 + idx * 160, y: 280 }, // will be overwritten by spawn
          angle: idx < Math.ceil(state.numPlayers / 2) ? -32 : 32,
          power: 50,
          health: 100,
          maxHealth: 100,
          shield: 40,
          maxShield: 40,
          isDead: false,
          color: this.getSlotColor(state, idx),
          currentWeapon: 'MISSILE' as WeaponId,
        },
        money: 250,
        inventory: { ...DEFAULT_INVENTORY },
      };
    });

    const prepared = this.prepareRoomRound(players, 1);
    if (!prepared.ok || !isGustV4Weather(prepared.map.weather, ROUND_HEIGHT)) {
      await this.preparationFailed(1);
      return;
    }
    this.state.players = prepared.players;
    this.state.initialRoundPlayers = structuredClone(prepared.players);
    if (!this.state.freeAdvisor) {
      this.state.advisorAccounts = Object.fromEntries(humanSlots.map(slot =>
        [slot, createAdvisorAccount(this.state!.numPlayers)]));
    }
    this.state.map = prepared.map;
    this.state.currentWeather = { ...prepared.map.weather };
    this.state.weatherCycle = 1;
    this.state.weatherCyclePassages = [];
    this.state.currentPlayerIndex = 0;
    this.state.started = true;
    this.state.combatSchemaVersion = ONLINE_PROTOCOL_VERSION;
    this.state.roundEarningsByPlayer = Object.fromEntries(this.state.players.map((p) => [p.id, 0]));
    this.state.startAt = Date.now();
    this.state.authorityOrder = [...humanSlots].sort((left, right) => {
      const leftJoin = this.state!.joinedHumans[left]?.joinOrdinal ?? Number.MAX_SAFE_INTEGER;
      const rightJoin = this.state!.joinedHumans[right]?.joinOrdinal ?? Number.MAX_SAFE_INTEGER;
      return leftJoin - rightJoin;
    });
    this.state.earningsAuthoritySlot = this.state.authorityOrder[0] ?? null;
    this.state.authorityEpoch++;
    this.resetShotCoordination();

    await this.saveState();

    // Tell everyone the game is starting + give them the full initial snapshot
    const gameStart = this.buildGameStartMessage();
    if (gameStart) {
      this.broadcast(gameStart);
      this.sendAdvisorStates();
      this.broadcastAuthorityChanged();
      // Belt-and-suspenders: also send directly to each human socket (missed broadcast recovery)
      for (const humanSlot of humanSlots) {
        const wsConn = this.sockets.get(humanSlot);
        if (wsConn) this.sendGameStartToSocket(wsConn as WebSocket);
      }
    }

    // Notify lobby clients that the match is live (enables REQUEST_GAME_START catch-up).
    this.sendRosterUpdate();

    // If the very first player is an AI, the server immediately plays it (MVP)
    this.maybeRunAIServerTurn();
  }

  /** An accepted human whose current WebSocket has finished its join claim. */
  private isHumanPresent(slot: number): boolean {
    const socket = this.sockets.get(slot);
    return Boolean(this.state?.joinedHumans[slot] && socket && !this.pendingClaimNames.has(socket));
  }

  private reservedNames(state: RoomState): string[] {
    return state.slotNames.filter((name): name is string => typeof name === 'string');
  }

  private validateRequestedName(slot: number, name: string | undefined): JoinNameRejectedReason | null {
    const issue = getPlayerNameIssue(name ?? '');
    if (issue !== null) return issue;
    const normalized = normalizePlayerName(name ?? '');
    const taken = this.state?.slotNames.some((reserved, other) =>
      other !== slot && reserved !== null && normalizePlayerName(reserved) === normalized);
    return taken ? 'DUPLICATE' : null;
  }

  /** Leaves every reservation untouched and closes the socket with a code the client never retries. */
  private rejectJoinName(
    slot: number,
    reason: JoinNameRejectedReason,
    name: string | undefined,
    socket: WebSocket | undefined,
  ): void {
    if (!this.state || !socket) return;
    const message: JoinNameRejectedMessage = {
      type: 'JOIN_NAME_REJECTED',
      reason,
      name: reason === 'EMPTY' || reason === 'MALFORMED'
        ? '' : truncatePlayerName(name ?? '', JOIN_NAME_REJECTED_MAX_ECHO_LENGTH),
      takenNames: this.reservedNames(this.state),
    };
    if (this.sockets.get(slot) === socket) this.sockets.delete(slot);
    try {
      socket.send(JSON.stringify(message));
      socket.close(JOIN_NAME_REJECTED_CLOSE_CODE, 'name-rejected');
    } catch {
      // ignore stale socket
    }
  }

  private sendNewGameRequired(socket: WebSocket): void {
    try {
      socket.send(JSON.stringify({
        type: 'ROUND_PREPARATION_FAILED', reason: 'NEW_GAME_REQUIRED', roundNumber: this.state?.roundNumber ?? 1,
      }));
    } catch {
      // ignore stale socket
    }
  }

  /**
   * Waiting lobbies persisted before v9 keep their invitations, settings, colors and distinct
   * human names; missing AI names avoid those human names. Duplicate human names require a
   * new room rather than a silent rename. Started legacy rooms are already incompatible.
   */
  private migrateLegacySeatNames(state: RoomState, reservations?: ReadonlyArray<string | null>): void {
    if (state.started) {
      state.slotNames = state.slotConfigs.map((_, slot) => state.players[slot]?.name ?? null);
      return;
    }
    // An earlier migration may already have persisted the broken name, even for an absent guest.
    const savedNames = reservations ?? state.slotConfigs.map((cfg, slot) => {
      const name = cfg.type === 'human' ? state.joinedHumans[slot]?.name : undefined;
      return typeof name === 'string' ? name.trim() : null;
    });
    const names = recoverSeatNames(state.slotConfigs, savedNames);
    const kept = names?.filter((name): name is string => name !== null) ?? [];
    if (!names || kept.some((name) => getPlayerNameIssue(name) !== null) || !hasUniquePlayerNames(kept)) {
      state.legacyNameConflict = true;
      state.slotNames = state.slotConfigs.map(() => null);
      return;
    }
    for (const [slot, name] of names.entries()) {
      const joined = state.joinedHumans[slot];
      if (joined && name !== null) joined.name = name;
    }
    state.slotNames = fillReservedSeatNames(state.slotConfigs, names, null);
  }

  private broadcastAuthorityChanged(): void {
    if (!this.state) return;
    const message: AuthorityChangedMessage = {
      type: 'AUTHORITY_CHANGED',
      authoritySlot: this.state.earningsAuthoritySlot,
      authorityEpoch: this.state.authorityEpoch,
    };
    this.broadcast(message);
  }

  private nextReportingAuthority(): number | null {
    if (!this.state) return null;
    const { authorityOrder, earningsAuthoritySlot, activeShot } = this.state;
    const timedOutSlot = activeShot?.reportRecovery?.timedOutSlot;
    const start = earningsAuthoritySlot === null ? -1 : authorityOrder.indexOf(earningsAuthoritySlot);
    const ordered = [...authorityOrder.slice(start + 1), ...authorityOrder.slice(0, start + 1)];
    return ordered.find((slot) =>
      slot !== earningsAuthoritySlot && slot !== timedOutSlot && this.sockets.has(slot)
    ) ?? null;
  }

  private getReportRelay(next: number | null): ShotReportRecovery | undefined {
    const active = this.state?.activeShot;
    const recovery = active?.reportRecovery;
    if (!this.state || !active || active.earningsApplied || !recovery || recovery.relayed || next === null) return;
    const current = this.state.earningsAuthoritySlot;
    const initial = recovery.initialAuthoritySlot === undefined ? (current ?? undefined) : recovery.initialAuthoritySlot;
    const now = Date.now();
    const limit = recovery.deadlineAt + REPORT_WINDOW_MS;
    if (initial === undefined || next === initial || now >= limit) return;
    return {
      ...recovery,
      initialAuthoritySlot: initial,
      deadlineAt: Math.min(now + REPORT_WINDOW_MS, limit),
      relayed: true,
      timedOutSlot: now >= recovery.deadlineAt ? (current ?? initial ?? undefined) : undefined,
    };
  }

  private async electEarningsAuthority(
    next = this.state?.authorityOrder.find((slot) => this.sockets.has(slot)) ?? null,
    relay = this.getReportRelay(next),
  ): Promise<number | null | undefined> {
    if (!this.state || next === this.state.earningsAuthoritySlot) return;
    const active = this.state.activeShot;
    const recovery = active?.reportRecovery;
    if (active && relay) {
      active.reportRecovery = relay;
    } else if (recovery && recovery.initialAuthoritySlot === undefined &&
        !recovery.relayed && this.state.earningsAuthoritySlot !== null) {
      // Capture the known authority before a legacy shot loses its last connection.
      recovery.initialAuthoritySlot = this.state.earningsAuthoritySlot;
    }
    this.state.earningsAuthoritySlot = next;
    this.state.authorityEpoch++;
    await this.saveState(relay?.deadlineAt);
    if (next !== null && active) {
      const socket = this.sockets.get(next);
      // Send the journal before announcing the new epoch so the client can verify its replay.
      if (socket) this.sendCombatCatchUpToSocket(socket, next);
    }
    this.broadcastAuthorityChanged();
    return next;
  }

  private getSlotColor(state: RoomState, slot: number): TankColor {
    const combatColor = state.started ? state.players[slot]?.tank.color : undefined;
    if (isTankColor(combatColor)) return combatColor;
    const configured = state.slotConfigs[slot]?.color;
    if (isTankColor(configured)) return configured;
    // Preserve legacy order without taking another seat's color on a partial restore.
    const colors = resolveTankColors(state.slotConfigs.map(({ color }) => isTankColor(color) ? color : undefined));
    return colors?.[slot] ?? TANK_COLOR_POOL[slot] ?? TANK_COLOR_POOL[0];
  }

  private buildFireRejection(
    slot: number,
    reason: FireRejectedMessage['reason'],
    actionId?: string,
  ): FireRejectedMessage {
    const player = this.state?.players?.[slot];
    return {
      type: 'FIRE_REJECTED',
      ...(actionId ? { actionId } : {}),
      reason,
      inventory: { ...(player?.inventory ?? {}) },
      currentWeapon: player?.tank.currentWeapon ?? 'MISSILE',
    };
  }

  private async rejectFire(
    slot: number,
    reason: FireRejectedMessage['reason'],
    actionId?: string,
  ): Promise<void> {
    if (!this.state) return;
    const rejection = this.buildFireRejection(slot, reason, actionId);
    if (actionId) {
      this.state.lastFireResultBySlot[slot] = rejection;
      await this.saveState();
    }
    this.sendToSlot(slot, rejection);
  }

  private async handleFireIntent(slot: number, value: unknown): Promise<void> {
    if (!this.state) return;
    const decoded = decodeFireMessage(value);
    if (!decoded.ok) {
      await this.rejectFire(slot, 'MALFORMED', decoded.actionId);
      return;
    }

    const { actionId, command } = decoded.message;
    const slotActions = Object.hasOwn(this.state.processedFireActionsBySlot, slot)
      ? this.state.processedFireActionsBySlot[slot]
      : undefined;
    const previous = slotActions && Object.hasOwn(slotActions, actionId)
      ? slotActions[actionId]
      : undefined;
    if (previous) {
      this.sendToSlot(slot, previous.result);
      return;
    }
    const previousRejection = this.state.lastFireResultBySlot[slot];
    if (previousRejection?.actionId === actionId) {
      this.sendToSlot(slot, previousRejection);
      return;
    }

    const fromSlot = this.state.currentPlayerIndex;
    await this.executeFire(fromSlot, command, actionId, slot);
  }

  // Execute a fire (either from human WS or from server AI)
  private async executeFire(
    fromSlot: number,
    command: { angle: number; power: number; weaponId: WeaponId },
    actionId: string,
    requesterSlot?: number,
    decision?: RoomAIDecision,
  ): Promise<void> {
    if (!this.state) return;

    const rejectRequester = async (
      reason: FireRejectedMessage['reason'],
    ): Promise<void> => {
      if (requesterSlot !== undefined) {
        await this.rejectFire(requesterSlot, reason, actionId);
      }
    };

    if (
      !Number.isFinite(command.power) ||
      command.power < FIRE_COMMAND_MIN_POWER ||
      command.power > FIRE_COMMAND_MAX_POWER ||
      !Number.isFinite(command.angle) ||
      command.angle < FIRE_COMMAND_MIN_ANGLE ||
      command.angle > FIRE_COMMAND_MAX_ANGLE
    ) {
      await rejectRequester('MALFORMED');
      return;
    }
    if (this.state.roundEnded || this.state.shopSession) {
      await rejectRequester('ROUND_ENDED');
      return;
    }

    if (this.state.activeZeusStrike || this.state.players[this.state.currentPlayerIndex]?.id === this.state.zeusState.activeZeusId) {
      await rejectRequester("ZEUS_TURN");
      return;
    }
    // Defense in depth: AI timer + human FIRE path both funnel here.
    if (this.shotInFlight || this.state.activeShot) {
      console.warn(
        `[GameRoom] executeFire ignored for slot ${fromSlot} — shot already in flight`,
      );
      await rejectRequester('SHOT_IN_FLIGHT');
      return;
    }

    const currentConfig = this.state.slotConfigs[fromSlot];
    const authorized = requesterSlot === undefined
      ? currentConfig?.type === 'ai'
      : currentConfig?.type === 'human' && requesterSlot === fromSlot;
    if (!authorized) {
      await rejectRequester('NOT_YOUR_TURN');
      return;
    }

    const currentPlayer = this.state.players[fromSlot];
    if (!currentPlayer) {
      await rejectRequester('MALFORMED');
      return;
    }
    const consumed = consumeWeaponForFire(currentPlayer, command.weaponId);
    if (!consumed.ok) {
      await rejectRequester(consumed.reason);
      return;
    }

    if (!this.state.currentWeather) {
      throw new Error('Missing authoritative room weather for shot execution');
    }
    const shotWeather: GustV4Weather = { ...this.state.currentWeather };
    const weatherCycle = this.state.weatherCycle;
    console.log('[GameRoom] executeFire: fromSlot=', fromSlot, ', command=', command);
    const ownerId = currentPlayer.id;

    // Toutes les validations sont terminées avant la première mutation autoritaire.
    const advisorRefunded = refundPendingAdvice(this.state.advisorAccounts[fromSlot]);
    if (decision) {
      this.state.aiRngState = decision.rngState;
      if (!decision.fallback) {
        if (decision.memory) (this.state.aiMemories ??= {})[currentPlayer.id] = decision.memory;
        consumed.player.tank.hitReaction = decision.reaction;
      }
    }
    this.state.players[fromSlot] = consumed.player;
    this.state.economicRevision++;
    this.clearShotSettledTimeout();
    this.shotInFlight = true;
    this.shotEpoch++;
    const shotId = this.state.nextShotId++;
    const reportDeadlineAt = Date.now() + REPORT_WINDOW_MS;
    this.state.shotNumberInRound++;
    this.state.activeShot = {
      shotId,
      physicsSeed: seedFromRoomShot(this.state.roomId, this.state.roundNumber, shotId),
      eventSequence: this.state.nextEventSequence,
      roundNumber: this.state.roundNumber,
      shotNumberInRound: this.state.shotNumberInRound,
      isFirstShotOfRound: this.state.shotNumberInRound === 1,
      actionId,
      slot: fromSlot,
      command,
      ownerId,
      weather: shotWeather,
      weatherCycle,
      shooterSettled: false,
      earningsApplied: false,
      releaseAt: null,
      zeusEvaluated: false, appointment: null,
      reportRecovery: {
        deadlineAt: reportDeadlineAt, relayed: false, initialAuthoritySlot: this.state.earningsAuthoritySlot,
      },
    };
    const shotEvent: ShotMessage = {
      type: 'SHOT',
      actionId,
      shotId,
      physicsSeed: seedFromRoomShot(this.state.roomId, this.state.roundNumber, shotId),
      eventSequence: this.state.nextEventSequence,
      roundNumber: this.state.roundNumber,
      shotNumberInRound: this.state.shotNumberInRound,
      isFirstShotOfRound: this.state.shotNumberInRound === 1,
      slot: fromSlot,
      command,
      ownerId,
      weather: { ...shotWeather },
      weatherCycle,
    };
    this.appendCombatEvent(shotEvent);
    this.state.shotHistory.push(shotEvent);
    this.state.processedFireActionsBySlot[fromSlot] ??= Object.create(null);
    this.state.processedFireActionsBySlot[fromSlot][actionId] = {
      slot: fromSlot,
      result: shotEvent,
    };
    await this.saveState(reportDeadlineAt);
    if (advisorRefunded) this.sendAdvisorState(fromSlot);
    this.broadcast(shotEvent);

    if (currentConfig?.type === 'human') {
      this.awaitingShotFromSlot = fromSlot;
      console.log(`[GameRoom] executeFire: active slot ${fromSlot} is Human. Waiting for SHOT_SETTLED... (8s watchdog armed)`);
      this.armShotSettledTimeout(shotId);
    }
  }

  private armShotSettledTimeout(shotId: number): void {
    this.clearShotSettledTimeout();
    const watchdog = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.cancelShotSettledTimeout = null;
        console.warn('[GameRoom] Human settlement watchdog elapsed; marking physics settled only.');
        this.completeSettlementWatchdog(shotId).then(resolve);
      }, 8000);
      this.cancelShotSettledTimeout = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.ctx.waitUntil(watchdog);
  }

  private runShotOperation(operation: () => Promise<void>): Promise<void> {
    // Publish each committed shot step before another event can settle or advance it.
    const result = this.shotOperation.then(operation);
    this.shotOperation = result.catch(() => {});
    return result;
  }

  private async markShooterSettled(shotId: number): Promise<void> {
    if (!this.buildGameStartMessage()) return;
    const active = this.state?.activeShot;
    if (!active || active.shotId !== shotId || active.shooterSettled) return;
    active.shooterSettled = true;
    await this.saveState();
    this.clearShotSettledTimeout();
    await this.maybeCompleteActiveShot();
  }

  private async completeSettlementWatchdog(shotId: number): Promise<void> {
    try {
      await this.runShotOperation(() => this.markShooterSettled(shotId));
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('[GameRoom] Shot recovery failed:', errorMessage);
    }
  }

  private isIncompatibleStartedRoom(): boolean {
    return !!this.state?.started && !this.buildGameStartMessage();
  }

  private idleExpiryAt(lastActivityAt: number): number | undefined {
    if (this.state && !this.state.activeShot && !this.state.activeZeusStrike) {
      return lastActivityAt + ROOM_IDLE_TTL_MS;
    }
  }

  private async armLegacyRoomExpiry(expiresAt: number): Promise<void> {
    // Store the deadline alongside the alarm without rewriting the old combat state.
    await this.ctx.storage.transaction(async txn => {
      await txn.put(LEGACY_ROOM_EXPIRY_KEY, expiresAt);
      await txn.setAlarm(Math.max(Date.now(), expiresAt));
    });
  }

  private async deleteExpiredRoom(): Promise<void> {
    await this.ctx.storage.deleteAll();
    this.state = null;
    this.committedState = null;
    this.freeRoundTransitionWriteFailureRound = null;
    this.resetShotCoordination();
    this.needsIdleRefreshOnReconnect = true;
    this.needsCombatStorageSync = true;
    this.syncedRoundNumber = 0;
    this.lastCombatStringified.clear();
    this.lastCombatValues.clear();
    this.wsMessageTimestamps.clear();
    this.wsRateLimitWarnedUntil.clear();
    this.wsRateLimitDroppedCount.clear();
    this.wsPayloadWarnedUntil.clear();
    this.aiProfiles.clear();
  }

  async alarm(): Promise<void> {
    await this.runShotOperation(async () => {
      const now = Date.now();
      if (this.isIncompatibleStartedRoom()) {
        const savedExpiry = await this.ctx.storage.get<number>(LEGACY_ROOM_EXPIRY_KEY);
        const expiresAt = savedExpiry ?? (this.state?.lastActivityAt ?? now) + ROOM_IDLE_TTL_MS;
        if (expiresAt <= now) {
          if (this.sockets.size > 0) await this.armLegacyRoomExpiry(now + ROOM_IDLE_TTL_MS);
          else await this.deleteExpiredRoom();
        } else if (savedExpiry === undefined) {
          await this.armLegacyRoomExpiry(expiresAt);
        } else {
          await this.ctx.storage.setAlarm(expiresAt);
        }
        return;
      }
      const strike = this.state?.activeZeusStrike;
      if (strike && this.buildGameStartMessage()) {
        if (Date.now() < strike.resolveAt) await this.ctx.storage.setAlarm(strike.resolveAt);
        else await this.resolveZeusStrike(strike.strikeId);
        return;
      }
      if (this.state?.activeShot) {
        await this.recoverShotReport();
        return;
      }
      const state = this.state;
      if (this.sockets.size > 0 && state?.slotConfigs[state.currentPlayerIndex]?.type === "ai") {
        if (this.aiRetryAt !== undefined && this.aiRetryAt > now) {
          await this.ctx.storage.setAlarm(this.aiRetryAt);
          return;
        }
        if (this.maybeRunAIServerTurn()) return;
      }
      const lastActivityAt = this.state?.lastActivityAt;
      const expiresAt = this.idleExpiryAt(lastActivityAt ?? now);
      if (expiresAt === undefined) return;
      if (this.sockets.size > 0) {
        if (expiresAt <= now || lastActivityAt === undefined) {
          await this.saveState();
        } else {
          await this.ctx.storage.setAlarm(expiresAt);
        }
        return;
      }
      if (lastActivityAt === undefined) {
        await this.saveState();
      } else if (expiresAt <= now) {
        await this.deleteExpiredRoom();
      } else {
        await this.ctx.storage.setAlarm(expiresAt);
      }
    });
  }

  private async recoverShotReport(): Promise<void> {
    const active = this.state?.activeShot;
    if (!this.state || !active || !this.buildGameStartMessage()) return;
    if (active.earningsApplied && active.shooterSettled) {
      await this.maybeCompleteActiveShot();
      return;
    }
    const recovery = active.reportRecovery;
    if (!recovery) return;
    const now = Date.now();
    if (now < recovery.deadlineAt) {
      await this.ctx.storage.setAlarm(recovery.deadlineAt);
      return;
    }

    if (active.earningsApplied) {
      // Also recover a committed report if the settlement timer was lost.
      if (!active.shooterSettled) {
        active.shooterSettled = true;
        this.clearShotSettledTimeout();
        await this.saveState();
      }
      await this.maybeCompleteActiveShot();
      return;
    }

    const next = this.nextReportingAuthority();
    const relay = this.getReportRelay(next);
    if (relay) {
      await this.electEarningsAuthority(next, relay);
      return;
    }

    // Without a report we have no authoritative post-shot physics. End the
    // round using its last committed roster and keep the debit for the shot.
    this.state.roundClosedWithoutReport = true;
    await this.closeShotRound(null, true, active.shotId);
  }

  private async closeShotRound(roundWinnerId: string | null, isDraw: boolean, abandonedShotId?: number): Promise<void> {
    if (!this.state) return;
    this.resetShotCoordination();
    this.markRoundEnded(roundWinnerId, isDraw);
    await this.saveState();
    const roundEnd: RoundEndMessage = {
      type: 'ROUND_END',
      players: this.state.players,
      roundWinnerId,
      isDraw,
      roundNumber: this.state.roundNumber,
      abandonedShotId,
    };
    this.broadcast(roundEnd);
    if (this.state.freeRoundEnd) this.broadcast(this.state.freeRoundEnd.ready);
  }

  private markRoundEnded(roundWinnerId: string | null, isDraw: boolean): void {
    if (!this.state) return;
    this.freeRoundTransitionWriteFailureRound = null;
    this.state.roundEnded = true;
    if (this.state.freeWeapons) {
      this.state.freeRoundEnd = {
        roundWinnerId,
        isDraw,
        ready: {
          type: 'ROUND_READY_STATE',
          roundNumber: this.state.roundNumber,
          readySlots: [],
          humanSlots: this.getHumanSlots(),
          preparationFailed: false,
        },
      };
    }
    this.resetZeusRoundState();
  }

  private async advanceTurnAndNotify(): Promise<void> {
    if (!this.state || this.state.roundEnded) return;

    // Idempotent: only one advance per in-flight shot (SHOT_SETTLED + timeout race).
    if (!this.shotInFlight) {
      console.warn('[GameRoom] advanceTurnAndNotify ignored — no shot in flight');
      return;
    }

    this.clearShotSettledTimeout();
    this.awaitingShotFromSlot = null;
    this.shotInFlight = false;
    this.state.activeShot = null;
    // Invalidate any timeout still racing into this method.
    this.shotEpoch++;

    const prev = this.state.currentPlayerIndex;
    const players = this.state.players;
    this.completeWeatherCycle(players[prev]?.id);
    const next = nextLivingPlayerIndex(
      this.state.currentPlayerIndex,
      this.state.numPlayers,
      (i) => !!players[i]?.tank?.isDead,
    );
    this.state.currentPlayerIndex = next;
    console.log(`[GameRoom] advanceTurnAndNotify: currentPlayerIndex changed from ${prev} to ${next}`);

    await this.saveState();

    // The client may advance only after the report and human settlement are committed.
    const update = {
      type: 'STATE_UPDATE',
      roundNumber: this.state.roundNumber, eventSequence: this.state.nextEventSequence - 1, economicRevision: this.state.economicRevision,
      currentPlayerIndex: this.state.currentPlayerIndex,
      roundEnded: false,
      ...(this.state.currentWeather
        ? { weather: { ...this.state.currentWeather }, weatherCycle: this.state.weatherCycle }
        : {}),
    };
    this.broadcast(update);
    this.sendAdvisorStates();
    this.broadcast(this.buildZeusStateMessage());

    // If next is AI, let server drive it immediately (demo)
    this.maybeRunAIServerTurn();
  }

  private getCombatPhysicsForDecision(): RoomPhysicsScene {
    const state = this.state;
    if (!state?.map) throw new Error("Missing room map for combat reconstruction");
    if (state.combatJournal.length !== state.nextEventSequence - 1) throw new Error("Incomplete room combat journal");
    const through = state.activeShot ? state.activeShot.eventSequence - 1 : state.nextEventSequence - 1;
    let cached = this.physicsCache;
    if (!cached || cached.round !== state.roundNumber || cached.through > through) {
      cached = { round: state.roundNumber, through: 0, scene: initialRoomScene(state.map, state.initialRoundPlayers) };
    } else if (cached.through < through) {
      // Publish the extended cache only after every event succeeds.
      cached = { ...cached, scene: cloneRoomScene(cached.scene) };
    }
    for (let index = cached.through; index < through; index++) {
      const event = state.combatJournal[index];
      if (!event || event.eventSequence !== index + 1) throw new Error("Incomplete room combat journal");
      replayRoomEventInPlace(cached.scene, event, event.type === "SHOT" ? event.weather : undefined);
      cached.through = event.eventSequence;
    }
    this.physicsCache = cached;
    // The committed roster includes shop/shot debits and tactical reactions consumed by prior AI decisions.
    return { terrain: cached.scene.terrain, players: structuredClone(state.players) };
  }

  private resolveActiveShotPhysics(shot: ActiveCombatShot): ResolvedRoomShot {
    if (this.pendingPhysics?.round === shot.roundNumber && this.pendingPhysics.shotId === shot.shotId) return this.pendingPhysics.result;
    if (!this.state?.map) throw new Error("Missing room map for shot resolution");
    const result = resolveRoomShot(this.getCombatPhysicsForDecision(), shot, shot.weather);
    this.pendingPhysics = { round: shot.roundNumber, shotId: shot.shotId, result };
    return result;
  }

  private async applyAuthoritativeEarnings(slot: number, raw: unknown): Promise<void> {
    if (!this.state) return;
    const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const shotId = isSafeNonNegativeInteger(record.shotId) ? record.shotId : null;
    const authorityEpoch = isSafeNonNegativeInteger(record.authorityEpoch) ? record.authorityEpoch : null;
    const previous = shotId === null ? undefined : this.state.earningsResults[String(shotId)];
    const reject = (reason: EarningsRejectedReason): void => this.sendToSlot(slot, {
      type: "EARNINGS_REJECTED", shotId, authorityEpoch, reason,
    });
    if (previous) {
      if (slot !== this.state.earningsAuthoritySlot) { reject("STALE_AUTHORITY"); return; }
      this.broadcast(previous);
      return;
    }
    if (!isStrictOnlineMessage(raw) || raw.type !== "SHOT_EARNINGS") { reject("MALFORMED"); return; }
    const message = raw;
    if (slot !== this.state.earningsAuthoritySlot || authorityEpoch !== this.state.authorityEpoch) { reject("STALE_AUTHORITY"); return; }
    const active = this.state.activeShot;
    if (!active || shotId !== active.shotId) { reject("WRONG_SHOT"); return; }
    if (active.reportRecovery && Date.now() >= active.reportRecovery.deadlineAt) {
      await this.recoverShotReport();
      reject("WRONG_SHOT");
      return;
    }
    let physical: ResolvedRoomShot;
    try {
      physical = this.resolveActiveShotPhysics(active);
    } catch (error) {
      console.error("[GameRoom] Failed to resolve shot physics", {
        roomId: this.state.roomId, roundNumber: this.state.roundNumber, shotId, error,
      });
      reject("PHYSICS_MISMATCH");
      return;
    }
    const players = confirmShotPhysics(message, physical);
    // Keep specific report errors, even when the reported physics does not match the replay.
    const validated = validateEarnings(message, this.state.players, active.ownerId, active.command.weaponId,
      active.isFirstShotOfRound, players ?? undefined);
    if (!validated.ok) { reject(validated.reason); return; }
    if (!players) { reject("PHYSICS_MISMATCH"); return; }
    const totals = { ...this.state.roundEarningsByPlayer };
    for (const award of message.awards) {
      const total = (totals[award.playerId] ?? 0) + award.amount;
      if (!Number.isSafeInteger(total)) { reject("MALFORMED"); return; }
      totals[award.playerId] = total;
    }
    const awardsByPlayer = new Map(message.awards.map((award) => [award.playerId, award.amount]));
    const directVictims = new Set(message.directHitVictimIds);
    for (const player of players) {
      player.money += awardsByPlayer.get(player.id) ?? 0;
      if (directVictims.has(player.id)) {
        this.state.lastDirectAttackerByPlayerId[player.id] = active.ownerId;
      }
      // Network Zeus uses confirmed direct victims, independently from AI revenge and geometric contacts.
      player.tank.lastDirectAttackerId = this.state.lastDirectAttackerByPlayerId[player.id];
    }
    this.state.players = players;
    this.state.roundEarningsByPlayer = totals;
    const applied: PersistedEarningsResult = {
      type: "SHOT_EARNINGS_APPLIED", shotId: active.shotId,
      economicRevision: ++this.state.economicRevision, roundEarningsByPlayer: { ...totals },
      awards: message.awards, balances: players.map((p) => ({ playerId: p.id, money: p.money })),
      hasEarnings: message.awards.some((a) => a.amount > 0), blockDurationMs: 0,
      roundOutcome: validated.roundOutcome, deadSlots: message.deadSlots,
      authorityEpoch: message.authorityEpoch, directHitVictimIds: message.directHitVictimIds,
    };
    this.state.lastAppliedEarnings = applied;
    this.state.earningsResults[String(active.shotId)] = applied;
    active.earningsApplied = true;
    active.releaseAt = Date.now();
    if (this.state.slotConfigs[active.slot]?.type === "ai") active.shooterSettled = true;
    await this.saveState(active.shooterSettled ? undefined : active.reportRecovery?.deadlineAt);
    this.physicsCache = { round: active.roundNumber, through: active.eventSequence, scene: physical };
    this.pendingPhysics = undefined;
    this.broadcast(applied);
    await this.maybeCompleteActiveShot();
  }

  private async maybeCompleteActiveShot(): Promise<void> {
    if (!this.buildGameStartMessage()) return;
    if (!this.state?.activeShot || !this.state.lastAppliedEarnings) return;
    const active = this.state.activeShot;
    if (!active.shooterSettled || !active.earningsApplied) return;
    const releaseAt = active.releaseAt ?? 0;
    const remaining = Math.max(0, releaseAt - Date.now());
    if (remaining > 0) {
      await this.ctx.storage.setAlarm(releaseAt);
      const shotId = active.shotId;
      const releasePromise = new Promise<void>((resolve) => {
        setTimeout(() => {
          this.runShotOperation(async () => {
            if (this.state?.activeShot?.shotId === shotId) await this.maybeCompleteActiveShot();
          }).then(resolve, (error: unknown) => {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error('[GameRoom] Delayed shot completion failed:', errorMessage);
            resolve();
          });
        }, remaining);
      });
      this.ctx.waitUntil(releasePromise);
      return;
    }

    const outcome = this.state.lastAppliedEarnings.roundOutcome;
    if (!active.zeusEvaluated) {
      const evaluation = evaluateZeusDeadlock(this.state.zeusState, this.state.players,
        this.state.lastAppliedEarnings.hasEarnings, () => this.nextZeusRandom());
      this.state.zeusState = evaluation.state;
      if (evaluation.zeusRevoked) this.state.zeusRotationSlots = [];
      active.appointment = evaluation.appointment;
      active.zeusEvaluated = true;
      this.state.lastResolvedShotId = active.shotId;
      await this.saveState();
    }
    if (this.state.activeShot !== active) return;
    if (outcome.isRoundEnd) {
      await this.closeShotRound(outcome.roundWinnerId, outcome.isDraw);
      return;
    }
    if (active.appointment) {
      await this.applyZeusAppointment(active.appointment);
      return;
    }
    await this.advanceTurnAndNotify();
  }

  private nextZeusRandom(): number {
    return secureRandom();
  }

  private nextWeatherRandom(): number {
    return secureRandom();
  }

  private recordWeatherCyclePassage(playerId: string | undefined): void {
    if (!this.state || !playerId) return;
    if (!this.state.weatherCyclePassages.includes(playerId)) {
      this.state.weatherCyclePassages.push(playerId);
    }
  }

  private completeWeatherCycle(playerId: string | undefined): void {
    const state = this.state;
    if (!state || !state.currentWeather) return;
    this.recordWeatherCyclePassage(playerId);
    const alive = state.players.filter((player) => !player.tank.isDead && player.tank.health > 0);
    const passages = new Set(state.weatherCyclePassages);
    if (alive.length < 2 || !alive.every((player) => passages.has(player.id))) {
      return;
    }
    state.weatherCyclePassages = [];
    state.weatherCycle++;
    state.currentWeather = rollCycleWeather(state.currentWeather, () => this.nextWeatherRandom());
  }

  private async applyZeusAppointment(
    appointment: import('../../src/game/zeus/zeusDomain').ZeusAppointment,
  ): Promise<void> {
    if (!this.state) return;
    const zeusSlot = this.state.players.findIndex((player) => player.id === appointment.zeusId);
    if (zeusSlot < 0) return;

    this.recordWeatherCyclePassage(this.state.players[this.state.currentPlayerIndex]?.id);
    this.clearShotSettledTimeout();
    this.awaitingShotFromSlot = null;
    this.shotInFlight = false;
    this.state.activeShot = null;
    this.shotEpoch++;
    this.state.currentPlayerIndex = zeusSlot;
    const rotationSlots: number[] = [];
    for (const playerId of appointment.rotationPlayerIds) {
      const slot = this.state.players.findIndex((player) => player.id === playerId);
      if (slot >= 0) rotationSlots.push(slot);
    }
    this.state.zeusRotationSlots = rotationSlots;

    const message: ZeusAppointedMessage = {
      type: 'ZEUS_APPOINTED',
      roundNumber: this.state.roundNumber, eventSequence: 0, afterShotId: this.state.lastResolvedShotId,
      appointmentId: appointment.appointmentId,
      zeusId: appointment.zeusId,
      zeusSlot,
      rotationSlots: [...this.state.zeusRotationSlots],
    };
    this.appendCombatEvent(message);
    await this.saveState();
    this.broadcast(message);
    this.broadcast(this.buildZeusStateMessage());
    this.broadcast({
      type: 'STATE_UPDATE',
      roundNumber: this.state.roundNumber, eventSequence: this.state.nextEventSequence - 1, economicRevision: this.state.economicRevision,
      currentPlayerIndex: zeusSlot,
      roundEnded: false,
      ...(this.state.currentWeather
        ? { weather: { ...this.state.currentWeather }, weatherCycle: this.state.weatherCycle }
        : {}),
    });
    this.sendAdvisorStates();
    this.maybeRunAIServerTurn();
  }

  private beginZeusStrike(): Promise<void> {
    return this.runShotOperation(async () => {
      if (!this.state || !this.buildGameStartMessage() || this.state.roundEnded || this.state.activeZeusStrike) return;
      const zeusId = this.state.zeusState.activeZeusId;
      const current = this.state.players[this.state.currentPlayerIndex];
      if (!zeusId || current?.id !== zeusId || current.tank.isDead) return;
      const selection = selectZeusTarget(
        this.state.players,
        zeusId,
        () => this.nextZeusRandom(),
      );
      if (!selection) return;

      current.tank.lastDirectAttackerId = undefined;
      delete this.state.lastDirectAttackerByPlayerId[zeusId];
      const allocation = allocateZeusStrike(this.state.zeusState, zeusId, selection.targetId);
      this.state.zeusState = allocation.state;
      const strike: ZeusStrikeMessage = {
        type: 'ZEUS_STRIKE',
        roundNumber: this.state.roundNumber, eventSequence: 0, afterShotId: this.state.lastResolvedShotId,
        ...allocation.strike,
        resolveAt: Date.now() + 700,
      };
      this.appendCombatEvent(strike);
      this.state.activeZeusStrike = strike;
      await this.saveState();
      this.broadcast(strike);
      this.scheduleZeusStrikeCompletion(strike);
    });
  }

  private scheduleZeusStrikeCompletion(strike: ZeusStrikeMessage): void {
    const remaining = Math.max(0, strike.resolveAt - Date.now());
    const completion = new Promise<void>((resolve) => {
      setTimeout(() => {
        this.completeZeusStrike(strike.strikeId).then(resolve).catch((error: unknown) => {
          console.error('[GameRoom] Zeus strike completion failed:', String(error));
          resolve();
        });
      }, remaining);
    });
    this.ctx.waitUntil(completion);
  }

  private completeZeusStrike(strikeId: number): Promise<void> {
    return this.runShotOperation(() => this.resolveZeusStrike(strikeId));
  }

  private async resolveZeusStrike(strikeId: number): Promise<void> {
    if (!this.buildGameStartMessage()) return;
    if (!this.state) return;
    const strike = this.state.activeZeusStrike;
    if (!strike || strike.strikeId !== strikeId) return;
    if (!this.state.currentWeather) {
      throw new Error('Missing authoritative room weather for Zeus strike resolution');
    }
    const target = this.state.players.find((player) => player.id === strike.targetId);
    const zeus = this.state.players.find((player) => player.id === strike.zeusId);
    if (!target || !zeus || target.tank.isDead || zeus.tank.isDead) {
      this.state.activeZeusStrike = null;
      await this.saveState();
      return;
    }

    const survivors = this.state.players.filter((player) => player.id !== target.id && !player.tank.isDead && player.tank.health > 0);
    const reward = calculateZeusStrikeReward(zeus.id, this.state.numPlayers, survivors.map((player) => player.id));
    const balances = this.state.players.map((player) => {
      const amount = player.id === reward.award.playerId ? reward.award.amount : 0;
      const money = player.money + amount;
      if (!Number.isSafeInteger(money)) throw new RangeError("Zeus balance overflow.");
      return { playerId: player.id, money };
    });
    const total = (this.state.roundEarningsByPlayer[reward.award.playerId] ?? 0) + reward.award.amount;
    if (!Number.isSafeInteger(total)) throw new RangeError("Zeus round earnings overflow.");
    target.tank.health = 0; target.tank.shield = 0; target.tank.isDead = true;
    for (const [index, player] of this.state.players.entries()) player.money = balances[index].money;
    this.state.roundEarningsByPlayer[reward.award.playerId] = total;
    const nextPlayerIndex = reward.roundOutcome.isRoundEnd
      ? null
      : nextLivingPlayerIndex(
          this.state.currentPlayerIndex,
          this.state.numPlayers,
          (index) => !!this.state?.players[index]?.tank.isDead,
        );
    if (reward.roundOutcome.isRoundEnd) {
      this.markRoundEnded(reward.roundOutcome.roundWinnerId, reward.roundOutcome.isDraw);
    } else if (nextPlayerIndex !== null) {
      this.completeWeatherCycle(zeus.id);
      this.state.currentPlayerIndex = nextPlayerIndex;
    }
    const result: ZeusStrikeAppliedMessage = {
      type: 'ZEUS_STRIKE_APPLIED',
      roundNumber: this.state.roundNumber, eventSequence: 0, afterShotId: this.state.lastResolvedShotId,
      economicRevision: ++this.state.economicRevision, roundEarningsByPlayer: { ...this.state.roundEarningsByPlayer },
      strikeId,
      zeusId: strike.zeusId,
      targetId: strike.targetId,
      award: reward.award,
      balances,
      deadSlots: this.state.players.map((player) => player.tank.isDead),
      roundOutcome: reward.roundOutcome,
      nextPlayerIndex,
      weather: { ...this.state.currentWeather },
      weatherCycle: this.state.weatherCycle,
    };
    this.state.activeZeusStrike = null;
    this.appendCombatEvent(result);
    this.state.lastAppliedZeusStrike = result;
    await this.saveState();
    this.broadcast(result);
    this.broadcast(this.buildZeusStateMessage());
    this.sendAdvisorStates();

    if (reward.roundOutcome.isRoundEnd) {
      const roundEnd: RoundEndMessage = {
        type: 'ROUND_END',
        players: this.state.players,
        roundWinnerId: reward.roundOutcome.roundWinnerId,
        isDraw: reward.roundOutcome.isDraw,
        roundNumber: this.state.roundNumber,
      };
      this.broadcast(roundEnd);
      if (this.state.freeRoundEnd) this.broadcast(this.state.freeRoundEnd.ready);
      return;
    }
    this.broadcast({
      type: 'STATE_UPDATE',
      roundNumber: this.state.roundNumber, eventSequence: this.state.nextEventSequence - 1, economicRevision: this.state.economicRevision,
      currentPlayerIndex: this.state.currentPlayerIndex,
      roundEnded: false,
      weather: { ...this.state.currentWeather },
      weatherCycle: this.state.weatherCycle,
    });
    this.maybeRunAIServerTurn();
  }

  private resetZeusRoundState(): void {
    if (!this.state) return;
    this.state.zeusState = resetZeusRound(this.state.zeusState);
    this.state.zeusRotationSlots = [];
    this.state.lastDirectAttackerByPlayerId = {};
    this.state.activeZeusStrike = null;
    for (const player of this.state.players) player.tank.lastDirectAttackerId = undefined;
  }

  private maybeRunAIServerTurn(): boolean {
    if (!this.buildGameStartMessage() || !this.state ||
        this.state.roundEnded || this.state.shopSession || this.state.activeShot ||
        this.shotInFlight || this.state.activeZeusStrike) return false;
    if (this.aiRetryAt !== undefined && Date.now() < this.aiRetryAt) return false;
    const idx = this.state.currentPlayerIndex;
    const cfg = this.state.slotConfigs[idx];

    // Skip dead AI slots (authoritative roster may lag mid-combat; still safe).
    if (this.state.players[idx]?.tank?.isDead) {
      // A dead seat cannot start a turn.
      return false;
    }

    if (this.state.players[idx]?.id === this.state.zeusState.activeZeusId) {
      // A Zeus settlement needs no client report and can resume from a durable checkpoint.
      const expiresAt = this.idleExpiryAt(this.state.lastActivityAt ?? Date.now());
      if (!this.sockets.size && expiresAt !== undefined && expiresAt <= Date.now()) return false;
      const zeusTurnPromise = this.beginZeusStrike().catch((error: unknown) => {
        console.error('[GameRoom] Error starting Zeus strike:', String(error));
      });
      this.ctx.waitUntil(zeusTurnPromise);
      return true;
    }

    if (this.sockets.size === 0 || cfg?.type !== 'ai') return false;

    const round = this.state.roundNumber;
    const shotId = this.state.nextShotId;
    const epoch = this.shotEpoch;
    const weatherCycle = this.state.weatherCycle;
    const turnKey = `${round}:${idx}:${shotId}:${epoch}:${weatherCycle}`;
    if (this.scheduledAITurn === turnKey) return true;
    this.scheduledAITurn = turnKey;
    this.aiRetryAt = undefined;
    const isCurrent = () => {
      const state = this.state;
      return !!state && state.started && state.combatSchemaVersion === ONLINE_PROTOCOL_VERSION &&
        state.roundNumber === round && state.nextShotId === shotId && epoch === this.shotEpoch &&
        state.weatherCycle === weatherCycle &&
        this.sockets.size > 0 &&
        !state.roundEnded && !state.shopSession && !this.shotInFlight && !state.activeShot &&
        !state.activeZeusStrike && state.currentPlayerIndex === idx && state.slotConfigs[idx]?.type === "ai" &&
        !state.players[idx].tank.isDead && state.players[idx].id !== state.zeusState.activeZeusId;
    };
    // Keep the existing pause so people can see whose turn is starting.
    const pause = new Promise<void>((resolve) => setTimeout(resolve, AI_TURN_PAUSE_MS));
    this.ctx.waitUntil(pause.then(() => this.runShotOperation(async () => {
      const state = this.state;
      if (!state?.map || !state.currentWeather || !isCurrent()) return;
      const { players, terrain } = this.getCombatPhysicsForDecision();
      const playerId = players[idx].id;
      const rngState = state.aiRngState ?? seedFromRoomRound(state.roomId + "/ai", 1);
      const zeusTurns = state.combatJournal.filter(event => event.type === "ZEUS_STRIKE_APPLIED").length;
      const decision = await planRoomAITurn({
        phase: "COMBAT", players, currentPlayerIndex: idx, roundNumber: round,
        turn: 1 + state.shotNumberInRound + zeusTurns, gravity: COMBAT_GRAVITY,
        windForce: 0,
        weather: { ...state.currentWeather },
        localShotContext: { playerCountAtMatchStart: state.numPlayers, isFirstShotOfRound: state.shotNumberInRound === 0 },
      }, terrain, rngState, state.aiMemories?.[playerId], isCurrent);
      if (!decision || !isCurrent()) return;
      await this.executeFire(idx, decision.command, `ai-${round}-${shotId}`, undefined, decision);
      this.aiRetryDelayMs = 0;
      this.aiRetryAt = undefined;
    })).catch(async (error: unknown) => {
      console.error("[GameRoom] Failed to commit the AI turn", { round, shotId, error });
      if (this.sockets.size > 0 && this.state?.roundNumber === round && this.state.currentPlayerIndex === idx &&
          this.state.nextShotId === shotId && !this.state.activeShot && !this.state.roundEnded && !this.state.shopSession) {
        const delay = Math.min(MAX_AI_RETRY_DELAY_MS, Math.max(AI_TURN_PAUSE_MS, this.aiRetryDelayMs * 2));
        const retryAt = Date.now() + delay;
        try {
          await this.ctx.storage.setAlarm(retryAt);
          this.aiRetryDelayMs = delay;
          this.aiRetryAt = retryAt;
        } catch (error) {
          console.error("[GameRoom] Failed to schedule the AI retry", { round, shotId, error });
        }
      }
    }).finally(() => {
      if (this.scheduledAITurn === turnKey) this.scheduledAITurn = undefined;
    }));
    return true;
  }

  private getHumanSlots(): number[] {
    if (!this.state) return [];
    const slots: number[] = [];
    this.state.slotConfigs.forEach((cfg, i) => {
      if (cfg.type === 'human') slots.push(i);
    });
    return slots;
  }

  private buildShopStateMessage(
    acknowledgedAction?: ShopActionAcknowledgement,
  ): ShopStateMessage {
    if (!this.state?.shopSession) {
      throw new Error('Aucune session boutique active.');
    }
    return {
      type: 'SHOP_STATE',
      shopEpoch: this.state.shopSession.shopEpoch,
      roundNumber: this.state.shopSession.roundNumber,
      readySlots: [...this.state.shopSession.readySlots],
      players: this.state.players,
      purchasesByPlayerId: this.state.shopSession.purchasesByPlayerId,
      aiShopApplied: this.state.shopSession.aiShopApplied,
      ...(acknowledgedAction ? { acknowledgedAction } : {}),
    };
  }

  private async rejectShopAction(
    slot: number,
    rejection: ShopRejectedMessage,
    kind: 'BUY_SELL' | 'READY',
  ): Promise<void> {
    if (!this.state) return;
    if (
      this.state.shopSession !== null &&
      rejection.actionId &&
      !NON_PERSISTED_SHOP_REJECTIONS.has(rejection.reason)
    ) {
      const actionKey = makeShopActionKey(kind, slot, rejection.actionId);
      const { total, slotNonReady } = this.countShopActions(this.state.processedShopActions, slot);
      if (
        !Object.hasOwn(this.state.processedShopActions, actionKey) &&
        total < this.shopActionBudget(this.state.shopSession) &&
        slotNonReady < this.slotShopActionBudget()
      ) {
        this.state.processedShopActions[actionKey] = {
          slot,
          result: rejection,
        };
        await this.saveState();
      }
    }
    this.sendToSlot(slot, rejection);
  }

  /** Ouvre la boutique depuis le dernier ROUND_END; aucun snapshot client n'est lu. */
  private async handleShopEnter(
    slot: number,
    requestedRoundNumber: number,
  ): Promise<void> {
    if (!this.state) return;
    const guard = guardShopEnter({
      isHumanSlot: this.state.slotConfigs[slot]?.type === 'human',
      roundEnded: this.state.roundEnded,
      shotInFlight: this.shotInFlight || this.state.activeShot !== null,
      zeusStrikeActive: this.state.activeZeusStrike !== null,
      serverRoundNumber: this.state.roundNumber,
      requestedRoundNumber,
      session: this.state.shopSession
        ? {
            epoch: this.state.shopSession.shopEpoch,
            roundNumber: this.state.shopSession.roundNumber,
            readySlots: this.state.shopSession.readySlots,
          }
        : null,
    });
    if (!guard.ok) {
      this.sendToSlot(slot, {
        type: 'SHOP_REJECTED',
        shopEpoch: this.state.shopSession?.shopEpoch ?? null,
        reason: guard.reason,
      } satisfies ShopRejectedMessage);
      return;
    }
    if (guard.mode === 'RESUME') {
      this.sendAdvisorState(slot);
      this.sendToSlot(slot, this.buildShopStateMessage());
      return;
    }

    this.state.shopEpoch++;
    this.state.processedShopActions = {};
    let players = normalizeRosterAtShopOpen(this.state.players);
    let counters: ShopVisitCounters = {};
    for (let index = 0; index < players.length; index++) {
      const player = players[index];
      if (player.isHuman) continue;
      const autoBuy = autoBuyForAI(player, this.state.numPlayers, counters);
      players = players.map((candidate, playerIndex) =>
        playerIndex === index ? autoBuy.player : candidate,
      );
      counters = autoBuy.counters;
    }
    this.state.players = players;
    this.state.economicRevision++;
    this.state.shopSession = {
      shopEpoch: this.state.shopEpoch,
      roundNumber: this.state.roundNumber,
      readySlots: [],
      purchasesByPlayerId: counters,
      aiShopApplied: true,
      closingAction: null,
    };
    await this.saveState();
    this.broadcast(this.buildShopStateMessage());
  }

  private shopActionBudget(session: { readySlots: readonly number[] }): number {
    // Leave an entry for each human who still has to confirm READY.
    const readySlots = new Set(session.readySlots);
    const remainingReady = this.getHumanSlots().filter(slot => !readySlots.has(slot)).length;
    return MAX_PROCESSED_SHOP_ACTIONS - remainingReady;
  }

  private slotShopActionBudget(): number {
    const humanCount = Math.max(1, this.getHumanSlots().length);
    // Reserve 1 READY entry per human and split the remaining budget evenly per human slot.
    return Math.floor((MAX_PROCESSED_SHOP_ACTIONS - humanCount) / humanCount);
  }

  private countShopActions(actions: RoomState['processedShopActions'], slot: number) {
    const entries = Object.entries(actions);
    let slotNonReady = 0;
    for (const [key, entry] of entries) {
      if (entry.slot === slot && (entry.result.type === 'SHOP_REJECTED' || !key.startsWith('READY:'))) {
        slotNonReady++;
      }
    }
    return { total: entries.length, slotNonReady };
  }

  private resolvePersistedShopResult(
    slot: number,
    actionId: string,
    result: PersistedShopActionResult,
  ): ShopStateMessage | ShopFinishMessage | ShopRejectedMessage {
    if (result.type === 'SHOP_STATE' && this.state?.shopSession) {
      return this.buildShopStateMessage({ slot, actionId });
    }
    if (result.type === 'SHOP_COMPLETED_ACK') {
      const completed = this.state?.lastCompletedShop;
      if (completed && completed.shopEpoch === result.shopEpoch) {
        return {
          ...completed,
          ...(result.acknowledgedAction ? { acknowledgedAction: result.acknowledgedAction } : {}),
        };
      }
      return {
        type: 'SHOP_REJECTED',
        shopEpoch: this.state?.shopSession?.shopEpoch ?? null,
        actionId,
        reason: 'SHOP_CLOSED',
      };
    }
    return result;
  }

  private async handleShopBuySell(
    slot: number,
    message: ShopBuySellMessage,
  ): Promise<void> {
    if (!this.state) return;
    const target = message.equipmentId ? { equipmentId: message.equipmentId } : { weaponId: message.weaponId };
    const actionKey = makeShopActionKey('BUY_SELL', slot, message.actionId);
    const previous = Object.hasOwn(this.state.processedShopActions, actionKey)
      ? this.state.processedShopActions[actionKey]
      : undefined;
    if (previous) {
      if (previous.slot === slot) {
        this.sendAdvisorState(slot);
        if (previous.result.type !== 'SHOP_REJECTED' && previous.result.shopEpoch !== message.shopEpoch) {
          await this.rejectShopAction(slot, {
            type: 'SHOP_REJECTED', shopEpoch: previous.result.shopEpoch,
            actionId: message.actionId, ...target, delta: message.delta,
            reason: 'STALE_SHOP_EPOCH',
          }, 'BUY_SELL');
          return;
        }
        this.sendToSlot(slot, this.resolvePersistedShopResult(slot, message.actionId, previous.result));
      }
      else {
        this.sendToSlot(slot, {
          type: 'SHOP_REJECTED',
          shopEpoch: this.state.shopSession?.shopEpoch ?? null,
          actionId: message.actionId,
          ...target,
          delta: message.delta,
          reason: 'MALFORMED',
        } satisfies ShopRejectedMessage);
      }
      return;
    }
    const session = this.state.shopSession;
    const guard = guardShopAction({
      isHumanSlot: this.state.slotConfigs[slot]?.type === 'human',
      slot,
      actionId: message.actionId,
      requestedEpoch: message.shopEpoch,
      session: session
        ? {
            epoch: session.shopEpoch,
            roundNumber: session.roundNumber,
            readySlots: session.readySlots,
          }
        : null,
    });
    if (!guard.ok || !session) {
      await this.rejectShopAction(slot, {
        type: 'SHOP_REJECTED',
        shopEpoch: session?.shopEpoch ?? null,
        actionId: message.actionId,
        ...target,
        delta: message.delta,
        reason: guard.ok ? 'SHOP_CLOSED' : guard.reason,
      }, 'BUY_SELL');
      return;
    }
    const { total, slotNonReady } = this.countShopActions(this.state.processedShopActions, slot);
    if (total >= this.shopActionBudget(session) || slotNonReady >= this.slotShopActionBudget()) {
      this.sendToSlot(slot, {
        type: 'SHOP_REJECTED', shopEpoch: session.shopEpoch,
        actionId: message.actionId, ...target, delta: message.delta, reason: 'PURCHASE_LIMIT',
      } satisfies ShopRejectedMessage);
      return;
    }
    const player = this.state.players[slot];
    if (!player) {
      await this.rejectShopAction(slot, {
        type: 'SHOP_REJECTED',
        shopEpoch: session.shopEpoch,
        actionId: message.actionId,
        ...target,
        delta: message.delta,
        reason: 'MALFORMED',
      }, 'BUY_SELL');
      return;
    }
    const tokenPurchase = message.equipmentId === ADVISOR_TOKEN;
    const account = tokenPurchase ? this.state.advisorAccounts[slot] : undefined;
    if (tokenPurchase && !account) {
      await this.rejectShopAction(slot, {
        type: 'SHOP_REJECTED', shopEpoch: session.shopEpoch,
        actionId: message.actionId, ...target, delta: message.delta, reason: 'NOT_SOLD',
      }, 'BUY_SELL');
      return;
    }
    const result = applyShopTransaction({
      player: account ? { ...player, advisorTokens: account.tokens } : player,
      counters: account ? { [player.id]: { [ADVISOR_TOKEN]: account.purchasedThisVisit } } : session.purchasesByPlayerId,
      ...target,
      delta: message.delta,
    });
    if (!result.ok) {
      await this.rejectShopAction(slot, {
        type: 'SHOP_REJECTED',
        shopEpoch: session.shopEpoch,
        actionId: message.actionId,
        ...target,
        delta: message.delta,
        reason: result.reason,
      }, 'BUY_SELL');
      return;
    }
    if (account) {
      if (result.player.advisorTokens === undefined) {
        console.error("[GameRoom] Advisor purchase returned no stock", { slot, actionId: message.actionId });
        await this.rejectShopAction(slot, { type: 'SHOP_REJECTED', shopEpoch: session.shopEpoch,
          actionId: message.actionId, ...target, delta: message.delta, reason: 'MALFORMED' }, 'BUY_SELL');
        return;
      }
      // Roster, snapshots and action records are shared. Keep the token ledger separate.
      account.tokens = result.player.advisorTokens;
      account.purchasedThisVisit = result.counters[player.id]?.[ADVISOR_TOKEN] ?? 0;
      this.state.players[slot] = { ...player, money: result.player.money };
    } else {
      this.state.players[slot] = result.player;
      session.purchasesByPlayerId = result.counters;
    }
    this.state.economicRevision++;
    const acknowledgedAction = { slot, actionId: message.actionId };
    const stateMessage = this.buildShopStateMessage(acknowledgedAction);
    this.state.processedShopActions[actionKey] = {
      slot,
      result: stateMessage,
    };
    await this.saveState();
    if (account) {
      this.sendAdvisorState(slot);
      const publicState = this.buildShopStateMessage();
      for (const recipient of this.sockets.keys()) this.sendToSlot(recipient, recipient === slot ? stateMessage : publicState);
    } else {
      this.broadcast(stateMessage);
    }
  }

  private async handleShopReady(
    slot: number,
    message: ShopReadyMessage,
  ): Promise<void> {
    if (!this.state) return;
    const actionKey = makeShopActionKey('READY', slot, message.actionId);
    const previous = Object.hasOwn(this.state.processedShopActions, actionKey)
      ? this.state.processedShopActions[actionKey]
      : undefined;
    if (previous) {
      if (previous.slot === slot) {
        if (previous.result.type !== 'SHOP_REJECTED' && previous.result.shopEpoch !== message.shopEpoch) {
          await this.rejectShopAction(slot, {
            type: 'SHOP_REJECTED', shopEpoch: previous.result.shopEpoch,
            actionId: message.actionId, reason: 'STALE_SHOP_EPOCH',
          }, 'READY');
          return;
        }
        const session = this.state.shopSession;
        if (previous.result.type === 'SHOP_STATE' && session && this.allHumansReady(session)) {
          // Une ancienne session peut manquer l'identité de clôture. Un READY accepté la rétablit.
          if (!session.closingAction) {
            session.closingAction = { slot, actionId: message.actionId };
            await this.saveState();
          }
          await this.completeShopPhase();
        }
        const current = this.state.processedShopActions[actionKey];
        this.sendToSlot(slot, this.resolvePersistedShopResult(slot, message.actionId, current.result));
      }
      return;
    }
    const session = this.state.shopSession;
    const guard = guardShopAction({
      isHumanSlot: this.state.slotConfigs[slot]?.type === 'human',
      slot,
      actionId: message.actionId,
      requestedEpoch: message.shopEpoch,
      session: session
        ? {
            epoch: session.shopEpoch,
            roundNumber: session.roundNumber,
            readySlots: session.readySlots,
          }
        : null,
    });
    const canRestoreClosingAction = session && !session.closingAction &&
      !guard.ok && guard.reason === 'ALREADY_READY' && this.allHumansReady(session);
    if ((!guard.ok && !canRestoreClosingAction) || !session) {
      await this.rejectShopAction(slot, {
        type: 'SHOP_REJECTED',
        shopEpoch: session?.shopEpoch ?? null,
        actionId: message.actionId,
        reason: guard.ok ? 'SHOP_CLOSED' : guard.reason,
      }, 'READY');
      return;
    }
    if (!session.readySlots.includes(slot)) {
      session.readySlots = [...session.readySlots, slot].sort(
        (left, right) => left - right,
      );
    }
    const acknowledgedAction = { slot, actionId: message.actionId };
    if (this.allHumansReady(session)) session.closingAction ??= acknowledgedAction;
    const stateMessage = this.buildShopStateMessage(acknowledgedAction);
    this.state.processedShopActions[actionKey] = {
      slot,
      result: stateMessage,
    };
    await this.saveState();
    if (session.closingAction && this.allHumansReady(session)) {
      await this.completeShopPhase();
      return;
    }
    this.broadcast(stateMessage);
  }

  private async handleFreeRoundReady(slot: number, roundNumber: number): Promise<void> {
    const ready = this.state?.freeRoundEnd?.ready;
    if (!ready || ready.roundNumber !== roundNumber || !ready.humanSlots.includes(slot)) return;
    if (ready.readySlots.includes(slot)) {
      if (ready.readySlots.length < ready.humanSlots.length) {
        this.sendToSlot(slot, ready);
        return;
      }
    } else {
      ready.readySlots = [...ready.readySlots, slot].sort((left, right) => left - right);
      try {
        await this.saveState();
      } catch (error) {
        console.error('[GameRoom] Failed to save round confirmation', { roundNumber, slot, error });
        const restored = this.state?.freeRoundEnd?.ready;
        if (restored?.roundNumber === roundNumber) {
          this.sendToSlot(slot, { ...restored, writeFailure: 'CONFIRMATION' } satisfies RoundReadyStateMessage);
        }
        return;
      }
      this.broadcast(ready);
    }
    await this.completeFreeRound();
  }

  private async completeFreeRound(): Promise<void> {
    if (!this.state?.freeWeapons || !this.state.roundEnded) return;
    const ready = this.state.freeRoundEnd?.ready;
    if (!ready || ready.readySlots.length !== ready.humanSlots.length) return;
    const nextRoundNumber = ready.roundNumber + 1;
    const prepared = this.prepareRoomRound(this.state.players, nextRoundNumber);
    try {
      if (!prepared.ok || !isGustV4Weather(prepared.map.weather, ROUND_HEIGHT)) {
        this.freeRoundTransitionWriteFailureRound = null;
        delete ready.writeFailure;
        ready.preparationFailed = true;
        await this.preparationFailed(nextRoundNumber);
        this.broadcast(ready);
        return;
      }
      const start: FreeRoundStartMessage = {
        type: 'FREE_ROUND_START',
        completedRoundNumber: ready.roundNumber,
        nextRoundNumber,
        map: prepared.map,
        players: structuredClone(prepared.players),
      };
      this.installNextRound(this.state, prepared.map, prepared.players);
      await this.saveState();
      this.broadcast(start);
    } catch (error) {
      console.error('[GameRoom] Failed to save free round transition', { roundNumber: nextRoundNumber, error });
      const restored = this.state?.freeRoundEnd?.ready;
      if (restored?.roundNumber === ready.roundNumber) {
        // The confirmations are already committed. Keep the transient failure out of RoomState.
        this.freeRoundTransitionWriteFailureRound = ready.roundNumber;
        this.broadcast(this.effectiveFreeRoundReady(restored));
      }
      return;
    }
    this.broadcastNextRoundState();
  }

  private async completeShopPhase(): Promise<void> {
    if (!this.buildGameStartMessage()) return;
    const session = this.state?.shopSession;
    if (!this.state || !session?.closingAction || !this.allHumansReady(session)) return;
    const completedRoundNumber = session.roundNumber;
    const shopEpoch = session.shopEpoch;
    const nextRoundNumber = completedRoundNumber + 1;
    const prepared = this.prepareRoomRound(this.state.players, nextRoundNumber);
    if (!prepared.ok || !isGustV4Weather(prepared.map.weather, ROUND_HEIGHT)) {
      await this.preparationFailed(nextRoundNumber);
      return;
    }
    const nextPlayers = prepared.players;
    const finish: ShopFinishMessage = {
      type: 'SHOP_FINISH',
      map: prepared.map,
      shopEpoch,
      completedRoundNumber,
      nextRoundNumber,
      players: structuredClone(nextPlayers),
      acknowledgedAction: session.closingAction,
    };

    // Chaque action acceptée conserve un accusé compact sans dupliquer la carte. Les refus restent des refus.
    this.state.lastCompletedShop = finish;
    const upgradedShopActions: Record<string, PersistedShopAction> = {};
    for (const [actionKey, action] of Object.entries(this.state.processedShopActions)) {
      if (action.result.type === 'SHOP_STATE' && action.result.shopEpoch === shopEpoch) {
        upgradedShopActions[actionKey] = {
          slot: action.slot,
          result: {
            type: 'SHOP_COMPLETED_ACK',
            shopEpoch,
            ...(action.result.acknowledgedAction
              ? { acknowledgedAction: action.result.acknowledgedAction }
              : {}),
          },
        };
      } else {
        upgradedShopActions[actionKey] = action;
      }
    }
    this.state.processedShopActions = upgradedShopActions;
    this.state.shopSession = null;
    for (const account of Object.values(this.state.advisorAccounts)) {
      account.purchasedThisVisit = 0;
    }
    this.installNextRound(this.state, prepared.map, nextPlayers);
    await this.saveState();

    this.broadcast(finish);
    this.broadcastNextRoundState();
  }

  private installNextRound(state: RoomState, map: RoundMap, players: Player[]): void {
    if (!isGustV4Weather(map.weather, ROUND_HEIGHT)) {
      throw new Error('Prepared online round is missing gust-v4 weather');
    }
    this.freeRoundTransitionWriteFailureRound = null;
    state.players = players;
    state.economicRevision++;
    state.initialRoundPlayers = structuredClone(players);
    state.map = map;
    state.currentWeather = { ...map.weather };
    state.weatherCycle = 1;
    state.weatherCyclePassages = [];
    this.resetShotCoordination();
    state.roundEnded = false;
    delete state.roundClosedWithoutReport;
    delete state.freeRoundEnd;
    state.roundNumber = map.roundNumber;
    state.shotNumberInRound = 0;
    state.shotHistory = [];
    state.combatJournal = [];
    state.earningsResults = {};
    state.nextEventSequence = 1;
    state.lastResolvedShotId = 0;
    state.roundEarningsByPlayer = Object.fromEntries(players.map((player) => [player.id, 0]));
    state.lastAppliedEarnings = null;
    state.lastAppliedZeusStrike = null;
    state.processedFireActionsBySlot = {};
    state.lastFireResultBySlot = {};
    this.resetZeusRoundState();
    state.currentPlayerIndex = 0;
  }

  private broadcastNextRoundState(): void {
    if (!this.state) return;
    this.sendAdvisorStates();
    this.broadcast({
      type: 'STATE_UPDATE',
      roundNumber: this.state.roundNumber, eventSequence: 0, economicRevision: this.state.economicRevision,
      currentPlayerIndex: 0,
      roundEnded: false,
      players: this.state.players,
      ...(this.state.currentWeather
        ? { weather: { ...this.state.currentWeather }, weatherCycle: this.state.weatherCycle }
        : {}),
    });
    this.maybeRunAIServerTurn();
  }

  private allHumansReady(session: PersistedShopSession): boolean {
    const ready = new Set(session.readySlots);
    return this.getHumanSlots().every((slot) => ready.has(slot));
  }

  // Public helper if we later expose REST status
  getRoster() {
    return this.state;
  }
}
