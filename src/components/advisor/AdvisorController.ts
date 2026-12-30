import { writeDecisionConsole } from "../../utils/decisionConsole";
import type { AdvisorObjective } from "../../game/entities/ai/expertPolicy";
import type { AdvisorSnapshot } from "../../game/entities/ai/shotAdvisor";
import { isAdvisorResult, type AdvisorResult } from "../../game/entities/ai/advisorProtocol";
import { isOutOfPlayerStatus } from "../playerStatus";
import type { OnlineAdvisorClient } from "./OnlineAdvisorClient";

export interface AdvisorHost {
  online?: OnlineAdvisorClient;
  observing?(): boolean;
  observe?(event: { requestId: number; status: string; detail: unknown }): void;
  capture(): AdvisorSnapshot | null;
  apply(result: AdvisorResult): boolean;
  isControlsLocked?(): boolean;
  isFreeAdvisor?(): boolean;
  getTokens?(playerId: string): number;
  debitToken?(playerId: string): boolean;
  refundToken?(playerId: string): void;
}
export interface AdvisorView {
  playerId?: string;
  objective: AdvisorObjective;
  status: "idle" | "calculating" | "result" | "empty" | "error" | "expired";
  result?: AdvisorResult;
  names?: Readonly<Record<string, string>>;
  lockedTargetId?: string;
  locksByPlayer?: Readonly<Record<string, string>>;
  tokens?: number;
  settling?: boolean;
  refunding?: boolean;
  tokensByPlayer?: Readonly<Record<string, number>>;
  freeAdvisor?: boolean;
}

export function isAdvisorDepleted(view: AdvisorView, playerId: string | undefined, tokens: number | undefined): boolean {
  if (!playerId || view.freeAdvisor || tokens === undefined || tokens > 0) return false;
  return view.playerId !== playerId || (view.status !== "calculating" && !view.refunding);
}

export interface AdvisorWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: { snapshot: AdvisorSnapshot; objective: AdvisorObjective; requestId?: number; observe?: boolean; lockedTargetId?: string }): void;
  terminate(): void;
}

interface PendingAdvisorRequest {
  requestId: number;
  sessionGeneration: number;
  objective: AdvisorObjective;
  playerId: string;
  lockedTargetId?: string;
  tokenDebited: boolean;
  settled: boolean;
}

function snapshotKey(snapshot: AdvisorSnapshot | null): string | null {
  if (!snapshot) return null;
  if (!snapshot.state.players.some((player) => "advisorTokens" in player)) {
    return JSON.stringify(snapshot);
  }
  return JSON.stringify({
    ...snapshot,
    state: {
      ...snapshot.state,
      players: snapshot.state.players.map((player) => {
        if (!("advisorTokens" in player)) return player;
        const copy = { ...player };
        delete copy.advisorTokens;
        return copy;
      }),
    },
  });
}

function shallowNumberRecordEqual(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => a[key] === b[key]);
}

export class AdvisorController {
  private nextRequestId = 0;
  private sessionGeneration = 0;
  private pending: PendingAdvisorRequest | null = null;
  private observeTerminal(event: { requestId: number; status: string; detail: unknown }): void {
    try {
      this.host.observe?.(event);
    } catch (error) {
      console.error("[Shot advisor] Observer failed", { error, requestId: event.requestId, status: event.status });
    }
  }
  private terminal(status: string, decision?: unknown, summary?: unknown): void {
    if (!this.pending) return;
    const { requestId, objective, playerId, lockedTargetId } = this.pending;
    this.pending = null;
    const trace = { requestId, objective, playerId, ...(lockedTargetId ? { lockedTargetId } : {}) };
    this.observeTerminal({ requestId, status, detail: { ...trace, decision } });
    if (import.meta.env.DEV) {
      try {
        writeDecisionConsole("[Shot advisor] Décision", { ...trace, status, decision: summary }, { ...trace, status, decision });
      } catch (error) {
        console.error("[Shot advisor] Decision console failed", { error, requestId, status });
      }
    }
  }
  private preferences = new Map<string, AdvisorObjective>();
  private locks = new Map<string, string>();
  private lockEpoch = 0;
  private roundNumber: number | null = null;
  private worker: AdvisorWorker | null = null;
  private key: string | null = null;
  private view: AdvisorView = { objective: "OPTIMISER_PROFIT", status: "idle" };

  private host: AdvisorHost;
  private createWorker: () => AdvisorWorker;
  private publish: (view: AdvisorView) => void;

  constructor(host: AdvisorHost, createWorker: () => AdvisorWorker, publish: (view: AdvisorView) => void) {
    this.host = host;
    this.createWorker = createWorker;
    this.publish = publish;
  }

  private hasTokenTracking(): boolean {
    return Boolean(this.host.isFreeAdvisor || this.host.getTokens || this.host.debitToken || this.host.refundToken);
  }

  private isFreeMode(): boolean {
    if (!this.hasTokenTracking()) return true;
    return this.host.isFreeAdvisor?.() ?? false;
  }

  private readTokens(playerId: string | undefined): number | undefined {
    if (!playerId || this.isFreeMode() || !this.host.getTokens) return undefined;
    return this.host.getTokens(playerId);
  }

  private settlePendingRefund(entry: PendingAdvisorRequest | null): void {
    if (!entry || !entry.tokenDebited || entry.settled) return;
    entry.settled = true;
    if (entry.sessionGeneration !== this.sessionGeneration) return;
    this.host.refundToken?.(entry.playerId);
  }

  private stop(refund = true): void {
    if (this.pending) {
      if (refund) this.settlePendingRefund(this.pending);
      else this.pending.settled = true;
    }
    this.terminal("cancelled");
    this.worker?.terminate();
    this.worker = null;
  }

  lockFor(playerId: string | undefined): string | undefined {
    return playerId ? this.locks.get(playerId) : undefined;
  }

  isDepletedFor(playerId: string | undefined): boolean {
    return isAdvisorDepleted(this.view, playerId, this.readTokens(playerId));
  }

  /** Absent, dead, or non-human shooter: refuse the new lock and keep the advice. */
  private canLock(snapshot: AdvisorSnapshot | null, playerId: string, targetId: string): boolean {
    const players = snapshot?.state.players;
    if (!players) return false;
    const self = players.find((player) => player.id === playerId);
    const target = players.find((player) => player.id === targetId);
    return self?.isHuman === true && !isOutOfPlayerStatus(self) && target !== undefined && !isOutOfPlayerStatus(target);
  }

  private locksSnapshot(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.locks);
  }

  private tokenMeta(
    playerId: string | undefined,
    players?: readonly { readonly id: string }[],
  ): Pick<AdvisorView, "tokens" | "tokensByPlayer" | "freeAdvisor" | "settling" | "refunding"> {
    const freeAdvisor = this.isFreeMode();
    if (freeAdvisor || !this.host.getTokens) {
      return { freeAdvisor, tokens: undefined, tokensByPlayer: undefined };
    }
    const tokens = this.readTokens(playerId);
    let tokensByPlayer: Readonly<Record<string, number>> | undefined;
    if (this.host.online) {
      tokensByPlayer = { [this.host.online.playerId]: this.readTokens(this.host.online.playerId) ?? 0 };
    } else if (players) {
      tokensByPlayer = Object.fromEntries(
        players.map((player) => [player.id, this.readTokens(player.id) ?? 0]),
      );
    } else if (playerId && tokens !== undefined) {
      tokensByPlayer = { ...this.view.tokensByPlayer, [playerId]: tokens };
    } else {
      tokensByPlayer = this.view.tokensByPlayer;
    }
    return { freeAdvisor, tokens, tokensByPlayer, settling: this.host.online?.isSettling(), refunding: this.host.online?.isRefunding() };
  }

  private idleView(
    playerId: string | undefined,
    objective: AdvisorObjective,
    players?: readonly { readonly id: string }[],
  ): AdvisorView {
    const lockedTargetId = this.lockFor(playerId);
    return {
      playerId,
      objective,
      status: "idle",
      ...(lockedTargetId ? { lockedTargetId } : {}),
      locksByPlayer: this.locksSnapshot(),
      ...this.tokenMeta(playerId, players),
    };
  }

  /** Poll relevance, not physics frame state. Publish only on a relevant change. */
  refresh(): AdvisorSnapshot | null {
    const snapshot = this.host.capture();
    if (snapshot !== null) {
      const nextRound = snapshot.state.roundNumber ?? 1;
      if (nextRound !== this.roundNumber) {
        this.preferences.clear();
        this.roundNumber = nextRound;
      }
      const online = this.host.online;
      if (online) {
        const saved = online.getSnapshot().preferences;
        const objective = saved?.roundNumber === nextRound ? saved.objective : "OPTIMISER_PROFIT";
        const lockedTargetId = saved?.roundNumber === nextRound ? saved.lockedTargetId : undefined;
        if (this.locks.get(online.playerId) !== lockedTargetId ||
            (this.preferences.get(online.playerId) ?? "OPTIMISER_PROFIT") !== objective) {
          this.stop(true);
          if (lockedTargetId) this.locks.set(online.playerId, lockedTargetId);
          else this.locks.delete(online.playerId);
          this.preferences.set(online.playerId, objective);
          this.key = null;
        }
      }
    }
    const key = snapshotKey(snapshot);
    const players = snapshot?.state.players;
    const playerId = snapshot ? players?.[snapshot.state.currentPlayerIndex]?.id : undefined;
    if (key !== this.key) {
      this.stop(true);
      this.key = key;
      this.view = this.idleView(
        playerId,
        playerId ? this.preferences.get(playerId) ?? "OPTIMISER_PROFIT" : "OPTIMISER_PROFIT",
        players,
      );
      this.publish(this.view);
      return snapshot;
    }
    const meta = this.tokenMeta(playerId, players);
    if (
      this.view.tokens !== meta.tokens ||
      this.view.freeAdvisor !== meta.freeAdvisor ||
      this.view.settling !== meta.settling ||
      this.view.refunding !== meta.refunding ||
      !shallowNumberRecordEqual(this.view.tokensByPlayer, meta.tokensByPlayer)
    ) {
      this.view = { ...this.view, ...meta };
      this.publish(this.view);
    }
    return snapshot;
  }

  setObjective(objective: AdvisorObjective): void {
    if (this.host.isControlsLocked?.()) return;
    const snapshot = this.refresh();
    if (!this.view.playerId || objective === this.view.objective || this.isDepletedFor(this.view.playerId)) return;
    this.preferences.set(this.view.playerId, objective);
    this.rememberOnlinePreferences(this.view.playerId, objective);
    this.stop(true);
    this.view = this.idleView(this.view.playerId, objective, snapshot?.state.players);
    this.publish(this.view);
  }

  private rememberOnlinePreferences(playerId: string, objective: AdvisorObjective): void {
    const lockedTargetId = this.locks.get(playerId);
    if (this.roundNumber !== null) this.host.online?.remember({ roundNumber: this.roundNumber, objective,
      ...(lockedTargetId ? { lockedTargetId } : {}) });
  }

  /** One lock per human. A second click on the same target removes it. */
  toggleLock(targetId: string): void {
    if (this.host.isControlsLocked?.()) return;
    const snapshot = this.refresh();
    const playerId = this.view.playerId;
    if (!playerId || playerId === targetId || this.isDepletedFor(playerId)) return;
    if (this.locks.get(playerId) === targetId) this.locks.delete(playerId);
    else if (!this.canLock(snapshot, playerId, targetId)) return;
    else this.locks.set(playerId, targetId);
    this.rememberOnlinePreferences(playerId, this.view.objective);
    this.lockEpoch += 1;
    this.stop(true);
    this.view = this.idleView(playerId, this.view.objective, snapshot?.state.players);
    this.publish(this.view);
  }

  /** Drop every human lock that points at a tank already dead before respawn. */
  releaseDeadTargets(deadIds: readonly string[]): void {
    if (deadIds.length === 0) return;
    const dead = new Set(deadIds);
    let removed = false;
    for (const [owner, targetId] of this.locks) {
      if (!dead.has(targetId)) continue;
      this.locks.delete(owner);
      removed = true;
    }
    if (!removed) return;
    this.lockEpoch += 1;
    const lockedTargetId = this.lockFor(this.view.playerId);
    const locksByPlayer = this.locksSnapshot();
    if (this.view.lockedTargetId === lockedTargetId) {
      this.view = { ...this.view, locksByPlayer };
      this.publish(this.view);
      return;
    }
    const playerId = this.view.playerId;
    const objective = this.view.objective;
    this.stop(true);
    this.view = this.idleView(playerId, objective);
    this.publish(this.view);
  }

  request(): void {
    if (this.host.isControlsLocked?.()) return;
    const snapshot = this.refresh();
    const playerId = this.view.playerId;
    if (!snapshot || this.pending || !playerId || this.host.online?.isSettling()) return;
    const players = snapshot.state.players;
    const freeAdvisor = this.isFreeMode();
    let tokenDebited = false;
    if (!freeAdvisor) {
      if (this.host.online ? (this.readTokens(playerId) ?? 0) < 1 : !this.host.debitToken?.(playerId)) {
        const meta = this.tokenMeta(playerId, players);
        if (
          this.view.tokens !== meta.tokens ||
          this.view.freeAdvisor !== meta.freeAdvisor ||
          !shallowNumberRecordEqual(this.view.tokensByPlayer, meta.tokensByPlayer)
        ) {
          this.view = { ...this.view, ...meta };
          this.publish(this.view);
        }
        return;
      }
      tokenDebited = true;
    }
    const objective = this.view.objective;
    const lockedTargetId = this.view.lockedTargetId;
    const names = Object.fromEntries(players.map((player) => [player.id, player.name]));
    const requestId = ++this.nextRequestId;
    const pending: PendingAdvisorRequest = {
      requestId,
      sessionGeneration: this.sessionGeneration,
      objective,
      playerId,
      ...(lockedTargetId ? { lockedTargetId } : {}),
      tokenDebited,
      settled: false,
    };
    this.pending = pending;
    this.view = { ...this.view, status: "calculating", result: undefined, names, ...this.tokenMeta(playerId, players) };
    this.publish(this.view);
    if (!freeAdvisor && this.host.online) {
      void this.host.online.requestToken().then(allowed => {
        if (this.pending !== pending) return;
        this.refresh();
        if (this.pending !== pending) return;
        if (allowed) this.startWorker(snapshot, pending);
        else {
          this.terminal("expired");
          this.view = { ...this.view, status: "expired", ...this.tokenMeta(playerId, players) };
          this.publish(this.view);
        }
      }).catch(error => {
        if (this.pending !== pending) return;
        console.error("[Shot advisor] Unable to authorize consultation", { playerId, error });
        this.settlePendingRefund(pending);
        this.terminal("error");
        this.view = { ...this.view, status: "error", result: undefined, ...this.tokenMeta(playerId, players) };
        this.publish(this.view);
      });
      return;
    }
    this.startWorker(snapshot, pending);
  }

  private startWorker(snapshot: AdvisorSnapshot, pending: PendingAdvisorRequest): void {
    const { requestId, playerId, objective, lockedTargetId } = pending;
    const players = snapshot.state.players;
    const key = this.key;
    const lockEpoch = this.lockEpoch;
    try {
      const trace = { requestId, objective, playerId, ...(lockedTargetId ? { lockedTargetId } : {}) };
      this.host.observe?.({
        requestId,
        status: "calculating",
        detail: {
          state: snapshot.state,
          width: snapshot.width,
          height: snapshot.height,
          objective,
          playerId,
          ...(lockedTargetId ? { lockedTargetId } : {}),
        },
      });
      if (import.meta.env.DEV) writeDecisionConsole("[Shot advisor] Décision", { ...trace, status: "calculating" });
      const worker = this.createWorker();
      this.worker = worker;
      const fail = (error: unknown, skipRefresh = false) => {
        if (this.worker !== worker) return;
        if (!skipRefresh) {
          try {
            this.refresh();
          } catch (refreshError) {
            console.error("[Shot advisor] Refresh failed during error handling", { error: refreshError, playerId });
          }
          if (this.worker !== worker || this.key !== key || this.view.objective !== objective || this.lockEpoch !== lockEpoch) return;
        }
        console.error("[Shot advisor] Worker failed", { error, playerId });
        this.settlePendingRefund(pending);
        this.terminal("error");
        this.stop(false);
        this.view = { ...this.view, status: "error", result: undefined, ...this.tokenMeta(playerId, players) };
        this.publish(this.view);
      };
      worker.onerror = (error) => fail(error);
      worker.onmessageerror = () => fail("MESSAGE_ERROR");
      worker.onmessage = (event) => {
        if (this.worker !== worker) return;
        try {
          this.refresh();
          if (this.worker !== worker || this.key !== key || this.view.objective !== objective || this.lockEpoch !== lockEpoch) return;
          const data = event.data;
          if (typeof data !== "object" || data === null || !("advice" in data)) {
            fail("INVALID_RESULT", true); return;
          }
          if (data.advice !== null && (!isAdvisorResult(data.advice) || data.advice.objective !== objective ||
            (objective === "SURVIE" && data.advice.shooterDestroyed))) { fail("INVALID_ADVICE", true); return; }
          const decision = "decision" in data ? data.decision : undefined;
          const summary = { planner: "decisionSummary" in data ? data.decisionSummary : undefined, advice: data.advice };
          if (data.advice === null) {
            this.settlePendingRefund(pending);
            this.terminal("empty", decision, summary);
            this.stop(false);
            this.view = { ...this.view, status: "empty", result: undefined, ...this.tokenMeta(playerId, players) };
            this.publish(this.view);
            return;
          }
          const authorized = !pending.tokenDebited || !this.host.online || this.host.online.isAuthorized();
          const applied = authorized && this.host.apply(data.advice);
          if (!applied) {
            this.settlePendingRefund(pending);
            this.terminal("expired", decision, summary);
            this.stop(false);
            this.view = { ...this.view, status: "expired", result: undefined, ...this.tokenMeta(playerId, players) };
            this.publish(this.view);
            return;
          }
          pending.settled = true;
          if (pending.tokenDebited) this.host.online?.settle(true);
          this.terminal("result", decision, summary);
          this.observeTerminal({ requestId, status: "applied", detail: data.advice });
          this.stop(false);
          this.view = { ...this.view, status: "result", result: data.advice, ...this.tokenMeta(playerId, players) };
          this.publish(this.view);
        } catch (error) {
          fail(error, true);
        }
      };
      worker.postMessage({ snapshot, objective, requestId, ...(lockedTargetId ? { lockedTargetId } : {}), ...(this.host.observing?.() ? { observe: true } : {}) });
    } catch (error) {
      console.error("[Shot advisor] Unable to start worker", error);
      this.settlePendingRefund(pending);
      this.terminal("error");
      this.stop(false);
      this.view = { ...this.view, status: "error", result: undefined, ...this.tokenMeta(playerId, players) };
      this.publish(this.view);
    }
  }

  reset(): void {
    this.sessionGeneration += 1;
    this.stop(false);
    this.preferences.clear();
    this.locks.clear();
    this.lockEpoch += 1;
    this.roundNumber = null;
    this.key = null;
    this.view = {
      objective: "OPTIMISER_PROFIT",
      status: "idle",
      locksByPlayer: {},
      freeAdvisor: this.isFreeMode(),
    };
    this.publish(this.view);
  }

  dispose(): void {
    this.sessionGeneration += 1;
    this.stop(false);
  }
}
