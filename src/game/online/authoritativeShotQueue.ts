import { validateZeusResult, type CombatEvent } from "./combatCatchUp";
import type { GamePhase } from "../../types/game";
import type { AuthoritativeReplayMode } from "../engine/TurnManager";
import type { ShotMessage, ZeusStrikeMessage } from "./protocol";

export interface QueuedAuthoritativeShot {
  readonly message: CombatEvent;
  readonly mode: AuthoritativeReplayMode;
}

export interface AuthoritativeShotQueueHost {
  /** Applies a Zeus event; `done` releases the queue once a strike result has been applied. */
  readonly executeCombatEvent: (message: Exclude<CombatEvent, ShotMessage>, mode: AuthoritativeReplayMode, done: () => void) => void;
  readonly getGamePhase: () => GamePhase;
  readonly isInterRoundPaused: () => boolean;
  readonly lastSeenShotId: () => number;
  readonly markSeen: (shotId: number) => void;
  readonly acknowledgePendingFire: (message: ShotMessage) => void;
  readonly executeRemoteFire: (
    message: ShotMessage,
    mode: AuthoritativeReplayMode,
  ) => void;
  readonly onIdle: () => void;
  readonly lockForCatchUp: () => void;
  readonly unlockAfterCatchUp: () => void;
}

export class AuthoritativeShotQueue {
  private readonly queued: QueuedAuthoritativeShot[] = [];
  private readonly economicShotIds = new Set<number>();
  private readonly replayedShotIds = new Set<number>();
  private replayActive = false;
  private activeShotId: number | null = null;
  private catchUpShotId: number | null = null;

  private receivingCatchUp = false;
  private generation = 0;
  private readonly eventIds = new Map<number, string>();
  private lastEventSequence = 0;
  private activeEventSequence: number | null = null;

  public get processedEventSequence(): number { return this.lastEventSequence; }
  private pendingZeusStrike: ZeusStrikeMessage | null = null;

  public startReceiving(): void {
    this.receivingCatchUp = true;
    this.host.lockForCatchUp();
  }

  public canResumeShot(shotId: number, events: readonly CombatEvent[]): boolean {
    const last = events.at(-1);
    return last?.type === "SHOT" && last.shotId === shotId &&
      this.activeShotId === shotId && this.queued.length === 0 &&
      (this.replayActive
        ? this.lastEventSequence === last.eventSequence - 1 && this.activeEventSequence === last.eventSequence
        : this.lastEventSequence === last.eventSequence) &&
      events.every((event) => this.eventIds.get(event.eventSequence) === JSON.stringify(event));
  }

  public abandonRound(roundNumber: number): void {
    this.generation++;
    this.receivingCatchUp = false;
    this.replayActive = false;
    this.activeShotId = null;
    this.activeEventSequence = null;
    this.pendingZeusStrike = null;
    this.catchUpShotId = null;
    this.purgeCompletedRound(roundNumber);
  }

  public halt(): void {
    this.generation++;
    this.receivingCatchUp = false;
    this.replayActive = false;
    this.activeShotId = null;
    this.activeEventSequence = null;
    this.pendingZeusStrike = null;
    this.catchUpShotId = null;
    this.queued.length = 0;
  }

  public resetForNextRound(): void {
    this.eventIds.clear(); this.economicShotIds.clear(); this.lastEventSequence = 0;
  }

  public beginReconstruction(): void {
    this.generation++;
    this.lastEventSequence = 0; this.activeEventSequence = null;
    this.queued.length = 0;
    this.replayedShotIds.clear(); this.eventIds.clear();
    this.replayActive = false; this.activeShotId = null; this.pendingZeusStrike = null;
    this.catchUpShotId = null;
    this.startReceiving();
  }

  public finishReceiving(): void {
    this.receivingCatchUp = false;
    this.drain();
  }

  public get isReceivingCatchUp(): boolean { return this.receivingCatchUp; }

  /** Checks the current round's journal and rejects a conflicting event at the same sequence. */
  public isDuplicateEvent(message: CombatEvent): boolean {
    const previous = this.eventIds.get(message.eventSequence);
    if (previous === undefined) return false;
    if (previous !== JSON.stringify(message)) throw new Error("Contradictory combat event");
    return true;
  }

  public enqueueCombat(events: readonly CombatEvent[], mode: AuthoritativeReplayMode | ((event: CombatEvent) => AuthoritativeReplayMode)): void {
    for (const message of events) {
      if (this.isDuplicateEvent(message)) continue;
      this.eventIds.set(message.eventSequence, JSON.stringify(message));
      const resolvedMode = typeof mode === "function" ? mode(message) : mode;
      this.queued.push({ message, mode: resolvedMode });
    }
    this.queued.sort((a, b) => a.message.eventSequence - b.message.eventSequence);
    this.drain();
  }

  private readonly host: AuthoritativeShotQueueHost;

  constructor(host: AuthoritativeShotQueueHost) {
    this.host = host;
  }

  get replayActiveNow(): boolean {
    return this.replayActive || this.receivingCatchUp || this.pendingZeusStrike !== null;
  }

  get pendingCount(): number {
    return this.queued.length;
  }

  get activeServerShotId(): number | null {
    return this.activeShotId;
  }

  expectsZeusResult(strikeId: number): boolean {
    // A strike may still be queued behind a shot or a catch-up batch.
    const last = this.queued.at(-1)?.message ?? this.pendingZeusStrike;
    return last?.type === "ZEUS_STRIKE" && last.strikeId === strikeId;
  }

  setCatchUpActiveShotId(shotId: number | null): void {
    this.catchUpShotId = shotId;
  }

  clearActiveServerShotId(): void {
    this.activeShotId = null;
  }

  /** True once the server's receipt for this shot was applied in the current round. */
  hasEconomicReceipt(shotId: number): boolean {
    return this.economicShotIds.has(shotId);
  }

  noteCatchUpShotApplied(shotId: number): void {
    this.economicShotIds.add(shotId);
    if (!this.replayActive && this.activeShotId === shotId) {
      this.activeShotId = null;
    }
    if (this.catchUpShotId !== shotId) return;
    this.catchUpShotId = null;
    if (!this.replayActiveNow && this.queued.length === 0) {
      this.host.unlockAfterCatchUp();
    }
  }

  purgeCompletedRound(completedRoundNumber: number): void {
    const retained: QueuedAuthoritativeShot[] = [];
    for (const queued of this.queued) {
      if (queued.message.roundNumber <= completedRoundNumber) {
        if (queued.message.type === "SHOT") this.acknowledgeWithoutReplay(queued.message);
      } else {
        retained.push(queued);
      }
    }
    this.queued.length = 0;
    this.queued.push(...retained);
    if (!this.replayActiveNow && retained.length === 0) {
      this.catchUpShotId = null;
      this.host.unlockAfterCatchUp();
    }
  }

  drain(): void {
    if (this.replayActive || this.receivingCatchUp) return;

    const next = this.queued[0];
    if (!next) {
      if (this.pendingZeusStrike) return;
      this.host.onIdle();
      if (!this.replayActiveNow && this.queued.length === 0 && this.catchUpShotId === null) this.host.unlockAfterCatchUp();
      return;
    }
    if (
      this.host.getGamePhase() !== "COMBAT" ||
      this.host.isInterRoundPaused()
    ) {
      return;
    }

    if (next.message.eventSequence !== this.lastEventSequence + 1) throw new Error("Discontinuous combat journal");
    // Live and buffered results must both be the very next event after their strike.
    if (next.message.type === "ZEUS_STRIKE_APPLIED") validateZeusResult(this.pendingZeusStrike, next.message);
    else if (this.pendingZeusStrike) throw new Error("Missing Zeus result");
    this.queued.shift();
    if (next.message.type !== "SHOT") {
      const message = next.message;
      if (message.type === "ZEUS_STRIKE") {
        this.pendingZeusStrike = message;
        this.lastEventSequence = message.eventSequence;
        this.host.executeCombatEvent(message, next.mode, () => {});
        this.drain();
        return;
      }
      const generation = this.generation;
      this.pendingZeusStrike = null;
      this.replayActive = true;
      this.host.executeCombatEvent(message, next.mode, () => {
        if (generation !== this.generation) return;
        this.lastEventSequence = message.eventSequence;
        this.replayActive = false; this.drain();
      });
      return;
    }
    if (
      this.replayedShotIds.has(next.message.shotId) ||
      (next.mode !== "ACTIVE_RECOVERY" &&
        next.message.shotId <= this.host.lastSeenShotId())
    ) {
      // The skipped shot still occupies its journal position.
      this.lastEventSequence = next.message.eventSequence;
      this.drain();
      return;
    }

    this.replayActive = true;
    this.activeShotId = next.message.shotId;
    this.activeEventSequence = next.message.eventSequence;
    this.host.acknowledgePendingFire(next.message);
    this.host.executeRemoteFire(next.message, next.mode);
  }

  onShotSettled(shotId: number): void {
    if (this.activeShotId !== shotId) return;
    this.replayActive = false;
    if (this.economicShotIds.has(shotId)) {
      this.activeShotId = null;
      if (this.catchUpShotId === shotId) this.catchUpShotId = null;
    }
    if (this.activeEventSequence !== null) this.lastEventSequence = this.activeEventSequence;
    this.activeEventSequence = null;
    this.replayedShotIds.add(shotId);
    this.host.markSeen(shotId);
    this.drain();
  }

  private acknowledgeWithoutReplay(message: ShotMessage): void {
    this.host.acknowledgePendingFire(message);
    this.replayedShotIds.add(message.shotId);
    if (message.shotId <= this.host.lastSeenShotId()) return;
    this.host.markSeen(message.shotId);
  }
}
