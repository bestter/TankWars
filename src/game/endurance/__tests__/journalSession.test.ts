import { describe, expect, it, vi } from "vitest";
import { EnduranceSession } from "../session";
import { buildBundle } from "../bundle/build";
import { MemoryDisk } from "./bundleMemory";
import { MemoryStorage, fixture } from "./helpers";
import type { JournalEntry, JournalStatus } from "../journal";
import type { TerrainRecord } from "../../diagnostics/types";
import { autoBuyForAI } from "../../entities/ai/aiShopHelper";
import { AISmartStrategy } from "../../entities/ai/AISmartStrategy";
import { AISniperStrategy } from "../../entities/ai/AISniperStrategy";
import { flatTerrain, makePlayer, makeTank } from "../../__tests__/helpers";
import { createSeededRNG, getRNG, setRNG } from "../../../utils/random";

class JournalMemory extends MemoryStorage {
  entries: JournalEntry[] = [];
  meta: JournalStatus | null = null;
  async appendJournal(rows: readonly JournalEntry[], status: JournalStatus) { this.entries.push(...structuredClone(rows)); this.meta = structuredClone(status); }
  async readJournal(sessionId: string, after: number, limit: number) { return this.entries.filter(e => e.sessionId === sessionId && e.sequence > after).slice(0, limit); }
  async journalStatus() { return this.meta; }
  async collectionPage() { return []; }
  async readTerrain(id: string): Promise<TerrainRecord> { throw new Error("Missing fixture terrain: " + id); }
}
async function readJournalRows(run: EnduranceSession): Promise<JournalEntry[]> {
  const rows: JournalEntry[] = [];
  let page = await run.readJournalText();
  while (page.lastSequence !== null) {
    rows.push(...page.text.trimEnd().split("\n").map(line => JSON.parse(line) as JournalEntry));
    page = await run.readJournalText(page.lastSequence);
  }
  return rows;
}

async function settled() { for (let i = 0; i < 100; i++) await Promise.resolve(); }

it("exports #370 ballistic counters through endurance JSONL with DEV false", async () => {
  vi.stubEnv("DEV", false);
  const previous = getRNG();
  try {
    const f = fixture(), run = new EnduranceSession(f.config, new JournalMemory());
    await run.start(); run.attach(f.host);
    const self = makePlayer({ id: "s", isHuman: false, aiProfile: "v3-sniper",
      inventory: { BULLET: 2, DRILLER: 1 }, tank: makeTank("s", 100, 336) });
    const target = makePlayer({ id: "c", tank: makeTank("c", 400, 336) });
    const state = { phase: "COMBAT" as const, players: [self, target], currentPlayerIndex: 0,
      turn: 1, roundNumber: 1, windForce: 0, gravity: 260 };
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const results = [];
    for (const observe of [false, true]) {
      const rng = createSeededRNG(12453), draws: number[] = [];
      setRNG({ next: () => { const value = rng.next(); draws.push(value); return value; } });
      const strategy = new AISniperStrategy();
      if (observe) {
        run.emit({ kind: "decision-start", playerId: self.id });
        strategy.onDecisionObserved = observation => { run.emit({ kind: "ai-detail", observation }); };
      }
      const command = await strategy.executeTurn("s", structuredClone(state), flatTerrain(800, 480));
      results.push({ command, draws });
    }
    expect(results[0]).toEqual(results[1]);
    await run.stop();
    const rows = await readJournalRows(run);
    const details = rows.filter(row => row.event?.kind === "combat" && row.event.event.kind === "ai-detail");
    expect(details).toHaveLength(1);
    expect(details[0]).toMatchObject({ event: { kind: "combat", event: { kind: "ai-detail", observation: {
      diagnostics: { searches: 9, solverCalls: 5, ballisticCacheHits: 4,
        lethalTransition: { selectionCounters: { searches: 9, solverCalls: 5, ballisticCacheHits: 4 } } },
    } } } });
    expect(log).not.toHaveBeenCalled();
  } finally { setRNG(previous); vi.unstubAllEnvs(); vi.restoreAllMocks(); }
});

describe("session journal lifecycle and reconciliation", () => {
  it("reconciles 20 rounds of applied credits and unit purchases, skips the final shop and resets the next block", async () => {
    const previous = getRNG();
    try {
      let draws = 0;
      setRNG({
        next() {
          draws++;
          return draws === 1 ? 0.05 : 0.99;
        },
      });
      const f = fixture(), storage = new JournalMemory(); const players = f.players;
      const run = new EnduranceSession({ ...f.config, roundsPerBlock: 20 }, storage);
      await run.start(); run.attach(f.host);
      const initial = structuredClone(players);
      for (let round = 1; round <= 20; round++) {
        if (round > 1) { players.forEach(p => { p.tank.isDead = false; }); run.beginRound(round); }
        for (const p of players) {
          const before = p.money; p.money += 100;
          run.emit({ kind: "credit", credit: { source: "shot", causalId: round, playerId: p.id, before, after: p.money, amount: 100, components: [] } });
        }
        players[1].tank.isDead = true; run.completeRound([players[0].id]);
        if (round < 20) {
          run.setPhase("SHOP");
          for (let i = 0; i < players.length; i++) {
            const visit = run.beginShopVisit(players[i])!;
            const result = autoBuyForAI(players[i], 2, {}, true);
            players[i] = result.player; run.endShopVisit(visit, players[i], result.purchases ?? []);
          }
        }
      }
      const final = structuredClone(players); run.finishPresentation(); await vi.waitFor(() => expect(run.block?.index).toBe(2));
      expect(run.block?.index).toBe(2);
      expect(run.block?.config.players).toEqual(initial);
      await run.stop();
      const rows = storage.entries;
      expect(rows.filter(e => e.event.kind === "shop-start")).toHaveLength(38);
      expect(rows.filter(e => e.event.kind === "shop-start" && e.round === 20)).toHaveLength(0);
      expect(rows.some(e => e.event.kind === "purchase" && e.event.purchase.playerId === players[0].id && e.event.purchase.weaponId === "NUKE")).toBe(true);
      for (const player of final) {
        const purchases = rows.flatMap(e => e.event.kind === "purchase" && e.event.purchase.playerId === player.id ? [e.event.purchase] : []);
        const origin = initial.find(p => p.id === player.id)!;
        expect(player.money).toBe(origin.money + 2000 - purchases.reduce((sum, p) => sum + p.price, 0));
        for (const purchase of purchases) {
          expect(purchase.moneyAfter).toBe(purchase.moneyBefore - purchase.price);
          if (purchase.weaponId !== undefined) expect(purchase.stockAfter).toBe(purchase.stockBefore + 1);
          else expect(purchase).toMatchObject({ equipmentId: "REINFORCED_SHIELD", price: 420 });
        }
        for (const [weapon, stock] of Object.entries(player.inventory)) {
          expect(stock).toBe((origin.inventory[weapon as keyof typeof origin.inventory] ?? 0) + purchases.filter(p => p.weaponId === weapon).length);
        }
      }
      expect((await run.readJournalText()).status).toMatchObject({ complete: true });
      expect(await readJournalRows(run)).toEqual(rows);
      expect(rows.map(e => e.sequence)).toEqual(rows.map((_e, i) => i + 1));
    } finally { setRNG(previous); }
  });
  it("cancels superseded and stopped decisions and never attaches late events to the next block", async () => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    run.emit({ kind: "decision-start", playerId: f.players[0].id });
    run.emit({ kind: "turn", playerId: f.players[1].id, turn: 1 });
    run.emit({ kind: "decision-start", playerId: f.players[1].id });
    await run.stop();
    expect(run.emit({ kind: "decision", playerId: f.players[1].id, durationMs: 1, command: { angle: 45, power: 50, weaponId: "MISSILE" } })).toBe(false);
    expect(storage.entries.filter(e => e.event.kind === "decision-cancelled").map(e => e.decisionId)).toHaveLength(2);
    expect(storage.entries.some(e => e.event.kind === "combat" && e.event.event.kind === "shot-launched")).toBe(false);
  });
  it("stops visibly on a journal error without reapplying the economic mutation, and exports retained entries", async () => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("quota"));
    const before = f.players[0].money;
    f.players[0].money += 10;
    run.emit({ kind: "credit", credit: { source: "shot", causalId: 1, playerId: f.players[0].id, amount: 10, before: f.players[0].money - 10, after: f.players[0].money, components: [] } });
    await run.readJournalText(); await settled();
    expect(run.session).toMatchObject({ status: "stopped", reason: "journal-failure", collection: "incomplete" });
    expect(run.journalStatus?.complete).toBe(false);
    expect(f.players[0].money).toBe(before + 10);
    const { pending } = await run.bundleSource();
    expect(pending?.some(row => row.event.kind === "combat" && row.event.event.kind === "credit")).toBe(true);
  });
  it("answers a source requested during the stop with session-stop confirmed", async () => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    // The interrupted block's checkpoint is the first save of the stop.
    vi.spyOn(storage, "save").mockImplementationOnce(async () => { await held; });
    const stopping = run.stop();
    expect(run.session.status).toBe("stopped");
    let answered = false;
    const requested = run.bundleSource().finally(() => { answered = true; });
    await settled();
    expect(answered).toBe(false);
    release(); await stopping;
    const source = await requested;
    expect(source.status).toMatchObject({ complete: true, error: null, persisted: source.status.emitted });
    expect(source.session).toMatchObject({ status: "stopped", collection: "complete", interrupted: 1 });
    expect((await source.journal(source.status.persisted - 1)).map(entry => entry.event.kind)).toEqual(["session-stop"]);
  });
  it.each(["round-start", "incident"])("includes a stop that starts while the source waits for %s", async kind => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    const append = storage.appendJournal.bind(storage);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<readonly JournalEntry[]>(resolve => {
      vi.spyOn(storage, "appendJournal").mockImplementationOnce(async (rows, status) => {
        resolve(rows);
        await held;
        await append(rows, status);
      });
    });
    if (kind === "incident") run.markDiagnostic();
    const requested = run.bundleSource();
    const batch = await writing;
    const stopping = run.stop();
    release();
    await stopping;
    const source = await requested;
    expect(batch.at(-1)?.event.kind).toBe(kind);
    expect(source.session).toMatchObject({ status: "stopped", collection: "complete", interrupted: 1 });
    expect(source.status).toMatchObject({ complete: true, error: null, persisted: source.status.emitted });
    expect((await source.journal(source.status.persisted - 1)).map(entry => entry.event.kind)).toEqual(["session-stop"]);
  });
  it("does not interfere with the final journal flush when a subscriber exports after block-end", async () => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    const blockSaved = new Promise<void>(resolve => {
      run.subscribe(() => {
        if (storage.entries.at(-1)?.event.kind === "block-end") resolve();
      });
    });
    const requested = blockSaved.then(() => run.bundleSource());
    await run.stop();
    expect(run.journalStatus?.complete).toBe(true);
    await expect(requested).resolves.toMatchObject({ status: { complete: true } });
  });
  it.each(["success", "checkpoint failure", "journal failure"])("waits for an already-ending block before stopping (%s)", async outcome => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    const finish = vi.spyOn(run.recorder, "finish"), close = vi.spyOn(storage, "close");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const failure = new Error("block persistence failed");
      const save = storage.save.bind(storage);
      const writing = outcome === "journal failure"
        ? vi.spyOn(storage, "appendJournal").mockImplementationOnce(async () => { await held; throw failure; })
        : vi.spyOn(storage, "save").mockImplementationOnce(async checkpoint => {
          await held;
          if (outcome === "checkpoint failure") throw failure;
          await save(checkpoint);
        });
      run.incident("exception", "test incident");
      await vi.waitFor(() => expect(writing).toHaveBeenCalledTimes(1));
      expect(run.block?.status).toBe("abandoned");
      const stopping = run.stop();
      await settled();
      expect(finish).not.toHaveBeenCalled();
      expect(run.busy).toBe(true);
      release();
      await stopping;
      expect(run.session).toMatchObject({ attempted: 1, abandoned: 1, collection: outcome === "success" ? "complete" : "incomplete" });
      expect(finish).toHaveBeenCalledExactlyOnceWith(outcome === "success" ? null : expect.stringContaining(failure.message));
      expect(run.busy).toBe(false);
      if (outcome === "success") expect(storage.entries.at(-1)?.event.kind).toBe("session-stop");
      run.close();
      expect(close).toHaveBeenCalledTimes(1);
    } finally { log.mockRestore(); }
  });
  it("releases a stop started by a block subscriber that then throws", async () => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    const failure = new Error("block subscriber failed"), finish = vi.spyOn(run.recorder, "finish");
    let stopping: Promise<void> | undefined;
    const unsubscribe = run.subscribe(() => {
      if (run.block?.status !== "abandoned") return;
      unsubscribe();
      stopping = run.stop();
      throw failure;
    });
    run.incident("exception", "test incident");
    await Promise.resolve();
    expect(stopping).toBeDefined();
    await expect(stopping).rejects.toBe(failure);
    expect(run.busy).toBe(false);
    expect(finish).not.toHaveBeenCalled();
    await expect(run.bundleSource()).resolves.toMatchObject({ session: { collection: "incomplete" }, status: { complete: false } });
  });
  it("still answers a source when an unexpected exception interrupts the stop", async () => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(storage, "save").mockImplementationOnce(async () => { await held; });
    vi.spyOn(run.recorder, "finish").mockImplementation(() => { throw new Error("recorder closed"); });
    const close = vi.spyOn(storage, "close"), notified = vi.fn();
    run.subscribe(() => notified(run.busy));
    const stopping = run.stop();
    const requested = run.bundleSource();
    run.close();
    expect(close).not.toHaveBeenCalled();
    release();
    await expect(stopping).rejects.toThrow("recorder closed");
    expect(run.busy).toBe(false);
    expect(notified).toHaveBeenLastCalledWith(false);
    // The journal never received session-stop: the source must say so rather than wait forever.
    const source = await requested;
    expect(source.status.complete).toBe(false);
    expect(source.session).toMatchObject({ collection: "incomplete", storageError: expect.stringContaining("recorder closed") });
    expect(storage.entries.some(entry => entry.event.kind === "session-stop")).toBe(false);
    run.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
  it.each([
    { concurrent: false, quota: false },
    { concurrent: false, quota: true },
    { concurrent: true, quota: false },
    { concurrent: true, quota: true },
  ])("exports queued entries after a failed stop (concurrent read: $concurrent, quota: $quota)", async ({ concurrent, quota }) => {
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    if (concurrent) await run.bundleSource(); // Confirm round-start so the next read finds an empty queue.
    const confirmed = storage.entries.length;
    const append = storage.appendJournal.bind(storage);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const write = vi.spyOn(storage, "appendJournal").mockImplementationOnce(async (rows, status) => {
      await held;
      if (quota) throw new Error("journal quota");
      await append(rows, status);
    });
    const close = vi.spyOn(storage, "close");
    const unsubscribe = run.subscribe(() => {
      unsubscribe();
      throw new Error("block notification failed");
    });
    const reading = concurrent ? run.bundleSource() : undefined;
    if (reading) await Promise.resolve(); // Let the reader start its flush before stop queues block-end.
    const stopped = expect(run.stop()).rejects.toThrow("block notification failed");
    const requested = reading ?? run.bundleSource();
    await settled();
    run.close();
    expect.soft(close).not.toHaveBeenCalled();
    expect.soft(run.busy).toBe(true);
    release();
    await stopped;
    expect(run.busy).toBe(false);
    const source = await requested;
    expect(source.session).toMatchObject({ collection: "incomplete", storageError: expect.stringContaining("block notification failed") });
    expect(source.status).toMatchObject({ complete: false, persisted: quota ? confirmed : source.status.emitted,
      error: quota ? expect.stringContaining("journal quota") : null });
    expect(write).toHaveBeenCalledTimes(1);
    const batch = write.mock.calls[0][0];
    const kinds = batch.map(row => row.event.kind);
    if (concurrent) expect(kinds).toEqual(["archive", "block-end"]);
    else expect(kinds).toEqual(expect.arrayContaining(["round-start", "block-end"]));
    expect(kinds).not.toContain("session-stop");
    expect(source.status.emitted).toBe(confirmed + batch.length);
    expect(source.pending).toEqual(quota ? batch : undefined);
    const retry = await run.bundleSource();
    expect(retry.status).toEqual(source.status);
    expect(retry.pending).toEqual(source.pending);
    expect(write).toHaveBeenCalledTimes(1);
    const disk = new MemoryDisk(), manifest = await buildBundle(retry, disk);
    expect(manifest).toMatchObject({ complete: !quota, unconfirmed: quota, journal: source.status });
    const jsonl = (rows: readonly JournalEntry[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
    expect(new TextDecoder().decode(disk.files.get("journal/part-000001.jsonl"))).toBe(jsonl(storage.entries));
    expect(new TextDecoder().decode(disk.files.get("unconfirmed/journal/part-000001.jsonl"))).toBe(quota ? jsonl(batch) : "");
    run.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
  it("releases the final snapshot even if a subscriber throws on the last notification", async () => {
    const run = new EnduranceSession(fixture().config, new JournalMemory());
    await run.start();
    run.subscribe(() => { if (!run.busy) throw new Error("subscriber failed"); });
    await expect(run.stop()).rejects.toThrow("subscriber failed");
    await expect(run.bundleSource()).resolves.toMatchObject({ status: { complete: true } });
  });
});


it("persists #352 reasons with DEV false through ai-detail and JSONL without altering RNG or commands", async () => {
  vi.stubEnv("DEV", false);
  const previous = getRNG();
  try {
    const self = makePlayer({ id: "s", isHuman: false, aiProfile: "v4-smart", inventory: {}, tank: makeTank("s", 100, 336) });
    const target = makePlayer({ id: "c", inventory: {}, tank: makeTank("c", 400, 336, { health: 60 }) });
    const state = { phase: "COMBAT" as const, players: [self, target], currentPlayerIndex: 0, turn: 4, roundNumber: 12,
      windForce: 0, gravity: 260, localShotContext: { playerCountAtMatchStart: 2, isFirstShotOfRound: false } };
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host);
    run.emit({ kind: "decision-start", playerId: self.id });
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const results = [];
    for (const observe of [false, true]) {
      const rng = createSeededRNG(12453), draws: number[] = [], targets: string[] = [];
      setRNG({ next: () => { const value = rng.next(); draws.push(value); return value; } });
      const strategy = new AISmartStrategy();
      await strategy.executeTurn("s", structuredClone(state), flatTerrain(800, 480));
      draws.length = 0;
      strategy.onTargetSelected = (_id, targetId) => targets.push(targetId);
      if (observe) strategy.onDecisionObserved = observation => { run.emit({ kind: "ai-detail", observation }); };
      const snapshot = structuredClone(state);
      const command = await strategy.executeTurn("s", snapshot, flatTerrain(800, 480));
      results.push({ command, draws, targets, snapshot });
    }
    expect(results[0]).toEqual(results[1]);
    expect(results[0].targets).toHaveLength(1);
    await run.stop();
    const rows = await readJournalRows(run);
    const details = rows.filter(row => row.event?.kind === "combat" && row.event.event.kind === "ai-detail");
    expect(details).toHaveLength(1);
    expect(JSON.stringify(details)).toContain('"lethalTransition"');
    expect(JSON.stringify(details)).toContain('"initialTargetId":"c"');
    expect(JSON.stringify(details)).toContain('"targets":[{"playerId":"c","profile":"human"');
    expect(JSON.stringify(details)).toContain('"targetSelection":{"source":"main-plan"');
    expect(JSON.stringify(details)).not.toContain('"offscreenCanvas"');
    expect(details[0].decisionId).not.toBeNull();
    expect(log).not.toHaveBeenCalled();
  } finally { setRNG(previous); vi.unstubAllEnvs(); vi.restoreAllMocks(); }
});


it("exports fallback target and weapon reasons through the endurance JSONL with DEV false", async () => {
  vi.stubEnv("DEV", false);
  const previous = getRNG();
  try {
    const self = makePlayer({ id: "s", isHuman: false, aiProfile: "v4-smart", inventory: {}, tank: makeTank("s", 100, 336) });
    const target = makePlayer({ id: "c", inventory: {}, tank: makeTank("c", 400, 336) });
    const state = { phase: "COMBAT" as const, players: [self, target], currentPlayerIndex: 0, turn: 4, roundNumber: 12,
      windForce: 0, gravity: 260 };
    const f = fixture(), storage = new JournalMemory(), run = new EnduranceSession(f.config, storage);
    await run.start(); run.attach(f.host); run.emit({ kind: "decision-start", playerId: self.id });
    const strategy = new AISmartStrategy();
    strategy.onDecisionObserved = observation => { run.emit({ kind: "ai-detail", observation }); };
    setRNG(createSeededRNG(12453));
    await strategy.executeTurn("s", state, flatTerrain(800, 480));
    await run.stop();
    const rows = await readJournalRows(run);
    const detail = rows.find(row => row.event?.kind === "combat" && row.event.event.kind === "ai-detail");
    expect(detail).toMatchObject({ event: { kind: "combat", event: { kind: "ai-detail", observation: { diagnostics: {
      planner: { phase: "REPLI" }, targetSelection: { source: "fallback", reason: "ordinary-target-order", targetId: "c" },
      fallbackChoice: { selectionReason: expect.any(String), rawCommand: expect.any(Object), evaluatedCommand: expect.any(Object) },
    } } } } });
  } finally { setRNG(previous); vi.unstubAllEnvs(); }
});
