import type { AdvisorRequestMessage, AdvisorResultMessage, AdvisorSettleMessage, AdvisorStateMessage } from "../../game/online/protocol";
import type { Player } from "../../types/player";
import type { OnlineAdvisorPreferences } from "../../utils/onlineSession";

type Preferences = OnlineAdvisorPreferences;
type Wallet = Pick<AdvisorStateMessage, "roundNumber" | "turnId" | "tokens" | "purchasedThisVisit" | "nextRequestNumber">;
type RequestIdentity = Pick<AdvisorRequestMessage, "roundNumber" | "turnId" | "requestId">;
type AdvisorIntent = AdvisorRequestMessage | AdvisorSettleMessage;

interface PrivateAdvisorState {
  freeAdvisor?: boolean;
  wallet?: Wallet;
  preferences?: Preferences;
}

/** Private state of this seat. Only a request identity and its outcome cross the socket. */
export class OnlineAdvisorClient {
  readonly playerId: string;
  private state: PrivateAdvisorState;
  private listeners = new Set<() => void>();
  private pending?: {
    identity: RequestIdentity;
    authorize: (allowed: boolean) => void;
    settlement?: { applied: boolean; acknowledged: boolean };
    authorized: boolean;
  };
  private retryTimer?: ReturnType<typeof setTimeout>;
  private transport?: {
    available: () => boolean;
    send: (message: AdvisorIntent) => boolean;
  };

  constructor(playerId: string, preferences?: Preferences) {
    this.playerId = playerId;
    this.state = { preferences };
  }
  getSnapshot = (): PrivateAdvisorState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private update(change: Partial<PrivateAdvisorState>): void {
    this.state = { ...this.state, ...change };
    this.listeners.forEach(listener => listener());
  }

  bind(transport: NonNullable<OnlineAdvisorClient["transport"]>): void {
    this.transport = transport;
  }
  available(): boolean { return this.transport?.available() ?? false; }
  private clearRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
  /** A storage failure can leave an open socket without an acknowledgement. Keep the original identity. */
  private sendUntilAcknowledged(message: AdvisorIntent): void {
    this.clearRetry();
    if (!this.transport?.send(message)) {
      this.disconnect();
      return;
    }
    this.retryTimer = setTimeout(() => this.sendUntilAcknowledged(message), 5_000);
  }
  disconnect(): void {
    this.clearRetry();
    this.pending?.authorize(false);
    this.pending = undefined;
    if (this.state.wallet) this.update({ wallet: undefined });
  }

  setFreeAdvisor(value: boolean): void {
    if (this.state.freeAdvisor !== value) this.update({ freeAdvisor: value });
  }
  receive(message: AdvisorStateMessage | AdvisorResultMessage): void {
    if (message.type === "ADVISOR_STATE") {
      const previous = this.state.wallet;
      if (previous && (previous.roundNumber !== message.roundNumber || previous.turnId !== message.turnId)) {
        this.clearRetry();
        this.pending?.authorize(false);
        this.pending = undefined;
      }
      if (this.pending?.settlement?.acknowledged) this.pending = undefined;
      this.update({ wallet: message });
      return;
    }
    const pending = this.pending;
    if (!pending || pending.identity.roundNumber !== message.roundNumber ||
        pending.identity.turnId !== message.turnId || pending.identity.requestId !== message.requestId) return;
    const authorized = message.status === "AUTHORIZED";
    if (!authorized || !pending.settlement) this.clearRetry();
    if (!authorized) {
      // The following private wallet carries the balance and nonce for the next request.
      if (pending.settlement) pending.settlement.acknowledged = true;
      else this.pending = undefined;
    }
    pending.authorized = authorized;
    pending.authorize(authorized && !pending.settlement);
  }
  requestToken(): Promise<boolean> {
    const wallet = this.state.wallet;
    if (this.pending || !wallet || wallet.tokens === 0 || !this.available()) return Promise.resolve(false);
    const identity = { roundNumber: wallet.roundNumber, turnId: wallet.turnId, requestId: wallet.nextRequestNumber };
    return new Promise(resolve => {
      this.pending = { identity, authorize: resolve, authorized: false };
      this.sendUntilAcknowledged({ type: "ADVISOR_REQUEST", ...identity });
    });
  }
  isSettling(): boolean { return this.pending?.settlement !== undefined; }
  isRefunding(): boolean { return this.pending?.settlement?.applied === false; }
  isAuthorized(): boolean { return Boolean(this.pending?.authorized && !this.pending.settlement); }
  settle(applied: boolean): void {
    const pending = this.pending;
    if (!pending || pending.settlement) return;
    pending.settlement = { applied, acknowledged: false };
    this.sendUntilAcknowledged({ type: "ADVISOR_SETTLE", ...pending.identity, applied });
  }

  remember(preferences: Preferences): void {
    this.update({ preferences });
  }
  /** A living roster proves continuity within a round; only its final roster proves it across respawn. */
  reconcile(roundNumber: number, players: readonly Player[], final = false): void {
    const saved = this.state.preferences;
    if (!saved || roundNumber < saved.roundNumber) return;
    const target = players.find(p => p.id === saved.lockedTargetId && p.id !== this.playerId);
    const lockedTargetId = saved.roundNumber === roundNumber && target && !target.tank.isDead && target.tank.health > 0
      ? target.id : undefined;
    const nextRound = final ? roundNumber + 1 : roundNumber;
    if (nextRound === saved.roundNumber && saved.lockedTargetId === lockedTargetId) return;
    this.remember({ roundNumber: nextRound, objective: nextRound === saved.roundNumber ? saved.objective : "OPTIMISER_PROFIT",
      ...(lockedTargetId ? { lockedTargetId } : {}) });
  }
}
