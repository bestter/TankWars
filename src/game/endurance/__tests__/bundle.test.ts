import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryDisk, PagedDisk } from "./bundleMemory";
import { buildBundle, storedBundleSource, type BundleSource } from "../bundle/build";
import { exportOptions, PartWriter, publishDerived, type FileReference } from "../bundle/format";
import { encoder, identity, jsonBytes, one, readBytes, readJson, safePath, safeRelativeHref, sha256 } from "../bundle/io";
import { extractShot, extractShotByHash, readManifest, validateBundle } from "../bundle/read";
import { writeZip } from "../bundle/zip";
import { fixture } from "./helpers";
import type { JournalEntry } from "../journal";
import type { Incident } from "../types";
import { indexEntry, renderReport } from "../bundle/report";
import { GameEngine } from "../../engine/GameEngine";
import { makeGameState, makePlayer, makeTank, makeRoundMap } from "../../__tests__/helpers";
import { APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, emptyArchive, fingerprint, LEGACY_SHIELD_RULES_ID, LINEAR_WIND_RULES_ID, RULES_ID, ShotRecorder } from "../../diagnostics/archive";
import { replayShot } from "../../diagnostics/replay";
import { validateArchive } from "../../diagnostics/validate";
import type { ArchiveRecord } from "../../diagnostics/types";
import { IDBCursor, IDBFactory, IDBIndex, IDBKeyRange } from "fake-indexeddb";
import { IndexedEnduranceStorage } from "../storage";
import { EnduranceSession } from "../session";

beforeEach(() => { vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() }); });
afterEach(() => { vi.unstubAllGlobals(); });

function entry(sequence: number, event: JournalEntry["event"] = { kind: "phase", reason: null, players: [] }): JournalEntry {
  return { schemaVersion: 1, sessionId: "id-1", sequence, at: "2026-11-05T00:00:00Z", atMs: sequence,
    blockId: "b", blockIndex: 1, round: 1, turn: 1, seed: 1, phase: "COMBAT", decisionId: "journal-decision", context: null, contextError: null, event };
}
function source(rows: JournalEntry[]): BundleSource {
  const f = fixture();
  return { session: f.run.session, status: { schemaVersion: 1, sessionId: f.run.session.id, persisted: rows.length, emitted: rows.length, complete: true, error: null },
    journal: async after => rows.filter(row => row.sequence > after).slice(0, 256), terrain: async () => { throw new Error("MISSING_TERRAIN"); }, collection: async () => [] };
}
function tiedIncidentSource(incidents: Incident[], confirmedIndex: number): BundleSource {
  const input = source([entry(1), entry(2, { kind: "incident", incident: incidents[confirmedIndex] })]);
  input.status.complete = false;
  input.session.incidents = incidents.length;
  input.collection = async (kind, after) => kind === "incidents" && after === undefined
    ? incidents.map(value => ({ key: value.id, value, capturedAtSequence: 2 })) : [];
  return input;
}

async function reportEvents(disk: MemoryDisk, count: number) {
  const label = "Tous les événements / All events", id = await identity(label);
  await disk.put("views", id, { id, label });
  const location = { path: "journal/part-000001.jsonl", offset: 0, length: 1 };
  disk.tables.set(`view-${id}`, new Map(Array.from({ length: count }, (_, i) =>
    [String(i).padStart(6, "0"), { sequence: i + 1, kind: "phase", role: "session", location }])));
  return id;
}

describe("progressive endurance bundle", () => {
  it("rejects a pre-aborted empty bundle before its first disk access", async () => {
    const disk = new MemoryDisk();
    const read = vi.spyOn(disk, "get");
    const cancelled = AbortSignal.abort();
    await expect(buildBundle(source([]), disk, {}, cancelled)).rejects.toBe(cancelled.reason);
    expect(read).not.toHaveBeenCalled();
    expect(disk.tables.size).toBe(0);
    expect(disk.files.size).toBe(0);
  });

  it.each(["report", "notice", "cleanup"])("keeps the cancellation reason over a concurrent %s error", async stage => {
    const disk = new MemoryDisk(), controller = new AbortController();
    const reason = new Error("export stopped");
    const fail = () => { controller.abort(reason); throw new Error("late disk error"); };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (stage === "cleanup") {
        await disk.put("files", "derived/old/index.html", {});
        vi.spyOn(disk, "remove").mockImplementationOnce(fail);
      } else {
        vi.spyOn(disk, "write").mockImplementation(async (path, data) => {
          if (path.startsWith("derived/")) {
            if (stage === "report") fail();
            throw new Error("report failed");
          }
          if (path === "index.html") fail();
          await MemoryDisk.prototype.write.call(disk, path, data);
        });
      }
      await expect(buildBundle(source([]), disk, {}, controller.signal)).rejects.toBe(reason);
      expect(warn).toHaveBeenCalledTimes(stage === "notice" ? 1 : 0);
    } finally { warn.mockRestore(); }
  });

  it("stops before journaling rows if cancellation arrives while reading a page", async () => {
    const disk = new MemoryDisk();
    const input = source([entry(1)]);
    const controller = new AbortController();
    input.journal = async () => {
      controller.abort();
      return [entry(1)];
    };
    const progress = vi.fn();
    await expect(buildBundle(input, disk, {}, controller.signal, progress)).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.files.size).toBe(0);
    expect(progress).not.toHaveBeenCalled();
  });

  it("stops before indexing a phase cancelled while opening the journal writer", async () => {
    const disk = new MemoryDisk(), controller = new AbortController(), input = source([entry(1)]);
    const get = vi.spyOn(disk, "get");
    const accesses = [get, vi.spyOn(disk, "put"), vi.spyOn(disk, "read"), vi.spyOn(disk, "write"),
      vi.spyOn(disk, "scan"), vi.spyOn(disk, "size"), vi.spyOn(disk, "remove"), vi.spyOn(disk, "clear")];
    get.mockImplementation(async (table, key) => {
      if (table === "writer-order" && key === "journal" && !controller.signal.aborted) {
        for (const access of accesses) access.mockClear();
        controller.abort();
      }
      return MemoryDisk.prototype.get.call(disk, table, key);
    });
    await expect(buildBundle(input, disk, {}, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    for (const access of accesses) expect(access).not.toHaveBeenCalled();
    expect(await buildBundle(input, disk)).toMatchObject({ reportComplete: true, journal: { persisted: 1 } });
  });

  it.each(["events", "turn-captures", "profiles", "durations", "empty final page"])(
    "stops report rendering on the cancelled page of %s", async stage => {
      const manifest = await buildBundle(source([]), new MemoryDisk());
      const disk = new PagedDisk(), controller = new AbortController();
      const finalPage = stage === "empty final page";
      if (stage === "events" || finalPage) {
        disk.pagedTable = `view-${await reportEvents(disk, finalPage ? 1 : 601)}`;
      } else if (stage === "turn-captures") {
        disk.pagedTable = stage;
        await disk.put("shot-contexts", "b:1:1", "b/1/1");
        const prefix = await identity("b/1/1");
        for (let i = 0; i < 300; i++) await disk.put(stage, `${prefix}/${i}`, { sequence: i });
      } else {
        disk.pagedTable = stage === "profiles" ? "profiles" : "durations-p";
        await disk.put("profiles", "p", "v2-heuristic");
        await disk.put("duration-count", "p", 300);
        for (let i = 0; i < 300; i++) await disk.put("durations-p", String(i), { durationMs: 300 - i });
      }
      const write = vi.spyOn(disk, "write"), get = vi.spyOn(disk, "get");
      disk.onRequest = after => {
        if (controller.signal.aborted || (finalPage && after === undefined)) return;
        write.mockClear();
        get.mockClear();
        controller.abort();
      };
      const result = await renderReport(disk, manifest, controller.signal).catch((error: unknown) => error);
      expect(controller.signal.aborted).toBe(true);
      expect({ requests: disk.requests.length, rows: disk.rowsYielded, writes: write.mock.calls.length })
        .toEqual({ requests: finalPage ? 2 : 1, rows: 1, writes: 0 });
      expect(get).not.toHaveBeenCalled();
      expect(result).toBe(controller.signal.reason);
    });

  it("stops report rendering when cancelled while checking a confirmed incident", async () => {
    const manifest = await buildBundle(source([]), new MemoryDisk());
    const disk = new PagedDisk(), controller = new AbortController();
    const label = "Examen / Review incident", id = await identity(label);
    await disk.put("views", id, { id, label });
    disk.pagedTable = "incident-metadata";
    await disk.put("incident-metadata", "confirmed", {});
    await disk.put("confirmed-incidents", "confirmed", true);
    vi.spyOn(disk, "get").mockImplementation(async (table, key) => {
      if (table === "confirmed-incidents") controller.abort();
      return MemoryDisk.prototype.get.call(disk, table, key);
    });
    await expect(renderReport(disk, manifest, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.requests).toEqual([undefined]);
    expect(disk.files.size).toBe(0);
  });

  it.each([false, true])("stops report rendering after an in-flight HTML write (cached: %s)", async cached => {
    const manifest = await buildBundle(source([]), new MemoryDisk());
    const disk = new MemoryDisk(), controller = new AbortController();
    const id = await reportEvents(disk, 201);
    if (cached) await renderReport(disk, manifest, undefined, "first/");
    const write = vi.spyOn(disk, "write").mockImplementation(async (path, data) => {
      await MemoryDisk.prototype.write.call(disk, path, data);
      controller.abort();
    });
    const read = vi.spyOn(disk, "read");
    await expect(renderReport(disk, manifest, controller.signal, "next/")).rejects.toMatchObject({ name: "AbortError" });
    expect(write.mock.calls.map(([path]) => path)).toEqual([`next/report/${id}-1.html`]);
    expect(read.mock.calls.map(([path]) => path)).toEqual(cached ? [`first/report/${id}-1.html`] : []);
    expect(await disk.get("closed-views", `${id}/1`)).toEqual(cached ? expect.objectContaining({ html: `first/report/${id}-1.html` }) : undefined);
  });

  it("preserves report bytes and write order with a live signal, including cached pages", async () => {
    const manifest = await buildBundle(source([]), new MemoryDisk());
    const disk = new MemoryDisk();
    await reportEvents(disk, 201);
    await renderReport(disk, manifest, undefined, "first/");
    const first = [...disk.files.keys()];
    await renderReport(disk, manifest, new AbortController().signal, "next/");
    const next = [...disk.files.keys()].slice(first.length);
    expect(next).toEqual(first.map(path => path.replace("first/", "next/")));
    first.forEach((path, i) => expect(Buffer.compare(disk.files.get(path)!, disk.files.get(next[i])!), path).toBe(0));
  });

  it("validates safe integer export settings without changing game configuration", () => {
    expect(exportOptions()).toEqual({ partSizeMiB: 20, slowDecisionMs: 1000 });
    for (const partSizeMiB of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) expect(() => exportOptions({ partSizeMiB })).toThrow("INVALID_EXPORT_OPTIONS");
    expect(() => exportOptions({ slowDecisionMs: 0 })).toThrow();
    for (const path of ["../secret", "/tmp/file", "C:/outside", "a/../b", "a//b", "a/%2e%2e/b"]) expect(() => safePath(path)).toThrow("INVALID_BUNDLE_PATH");
  });
  it("rotates exact UTF-8 bytes before records, permits equality, isolates oversized lines", async () => {
    const disk = new MemoryDisk(), files: FileReference[] = [];
    const bytes = encoder.encode('é😀\u2028\n'), writer = new PartWriter(disk, "journal", bytes.length * 2, async file => { files.push(file); });
    await writer.append(bytes, 1); await writer.append(bytes, 2); await writer.append(bytes, 3);
    const big = encoder.encode("x".repeat(bytes.length * 3) + "\n"); await writer.append(big, 4); await writer.append(bytes, 5); await writer.flush();
    expect(files.map(f => f.count)).toEqual([2, 1, 1, 1]); expect(files[0].bytes).toBe(bytes.length * 2);
    expect(files.map(f => f.oversized)).toEqual([false, false, true, false]);
    expect(await readBytes(disk, files[2].path)).toEqual(big);
  });
  it("exports and validates an empty session without inventing shots or statistics", async () => {
    const disk = new MemoryDisk(), manifest = await buildBundle(source([]), disk);
    expect(manifest.reportComplete).toBe(true); expect(manifest.captureLast).toBe(0);
    expect(await validateBundle(disk)).toMatchObject({ journal: { persisted: 0 } });
    await expect(extractShot(disk, "missing")).rejects.toThrow();
  });
  it("freezes the upper boundary and appends immutable parts for the next generation", async () => {
    const rows = [entry(1), entry(2)], input = source(rows), disk = new MemoryDisk(); input.status.persisted = 1;
    const first = await buildBundle(input, disk); const bytes = disk.files.get("journal/part-000001.jsonl")!.slice();
    input.status.persisted = 2;
    const second = await buildBundle(input, disk);
    expect(first.journal.persisted).toBe(1); expect(second.journal.persisted).toBe(2);
    expect(disk.files.get("journal/part-000001.jsonl")).toEqual(bytes);
    expect(disk.files.has("journal/part-000002.jsonl")).toBe(true);
    expect(second.catalogue).not.toBe(first.catalogue);
  });
  it("keeps a live export's current block snapshot after later stop/checkpoint writes", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), f = fixture(), run = new EnduranceSession(f.config, storage);
    await run.start(); const snapshot = await run.bundleSource(), upper = snapshot.status.persisted;
    run.incident("warning", "AFTER_SNAPSHOT");
    await run.stop("manual");
    const cancelled = AbortSignal.abort();
    await expect(snapshot.collection("blocks", undefined, cancelled)).rejects.toBe(cancelled.reason);
    const first = await snapshot.collection("blocks");
    expect(first).toHaveLength(1); expect(first[0].value).toMatchObject({ status: "running", reason: null });
    expect(await snapshot.collection("blocks", first[0].key)).toEqual([]);
    const disk = new MemoryDisk(), manifest = await buildBundle(snapshot, disk);
    expect(manifest.journal.persisted).toBe(upper); expect(manifest.session.status).toBe("running");
    expect([...disk.files.keys()].some(path => path.startsWith("session/incidents/"))).toBe(false);
    const html = [...disk.files].filter(([path]) => path.endsWith(".html")).map(([, bytes]) => new TextDecoder().decode(bytes)).join("");
    expect(html).toContain("Recorded state"); expect(html).toContain("Configuration"); expect(html).toContain("running");
    expect(new TextDecoder().decode(await readBytes(disk, "journal/part-000001.jsonl"))).not.toContain('"kind":"session-stop"');
    storage.close();
  });
  it("stops on the first physical page even when the frozen block hides every row", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), f = fixture(), run = new EnduranceSession(f.config, storage, f.clock);
    try {
      await run.start();
      await run.stop();
      const input = await run.bundleSource(), controller = new AbortController(), disk = new MemoryDisk();
      const read = storage.collectionPage.bind(storage);
      const pages = vi.spyOn(storage, "collectionPage").mockImplementationOnce(async (...args) => {
        const rows = await read(...args);
        expect(args[0]).toBe("blocks");
        expect(rows).toMatchObject([{ key: run.block?.id }]);
        controller.abort();
        return rows;
      });
      const result = await buildBundle(input, disk, {}, controller.signal).catch((error: unknown) => error);
      expect(result).toBe(controller.signal.reason);
      expect(pages).toHaveBeenCalledTimes(1);
      expect(disk.files.has("manifest.json")).toBe(false);

      const retry = new MemoryDisk(), manifest = await buildBundle(input, retry, {}, new AbortController().signal);
      expect(manifest).toMatchObject({ complete: true, reportComplete: true });
      expect(await validateBundle(retry)).toEqual(manifest);
      expect(retry.files.get("session/blocks/part-000001.jsonl")).toEqual(jsonBytes({
        capturedAtSequence: input.status.persisted, exportedAtSequence: input.status.persisted, record: run.block,
      }));
    } finally { await run.stop(); storage.close(); }
  });
  it("lets the collection transaction finish without advancing the IndexedDB cursor after cancellation", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), f = fixture(), run = new EnduranceSession(f.config, storage, f.clock);
    const controller = new AbortController(), complete = vi.fn(), aborted = vi.fn();
    const open = IDBIndex.prototype.openCursor;
    const cursor = vi.spyOn(IDBIndex.prototype, "openCursor").mockImplementationOnce(function (this: IDBIndex, ...args) {
      const request = open.apply(this, args);
      this.objectStore.transaction.addEventListener("complete", complete);
      this.objectStore.transaction.addEventListener("abort", aborted);
      controller.abort();
      return request;
    });
    const advance = vi.spyOn(IDBCursor.prototype, "continue");
    try {
      await run.start();
      await run.stop();
      const input = storedBundleSource(storage, run.session, run.journalStatus!);
      const result = await buildBundle(input, new MemoryDisk(), {}, controller.signal).catch((error: unknown) => error);
      expect(result).toBe(controller.signal.reason);
      expect(advance).not.toHaveBeenCalled();
      expect(complete).toHaveBeenCalledTimes(1);
      expect(aborted).not.toHaveBeenCalled();
      expect(await buildBundle(input, new MemoryDisk())).toMatchObject({ reportComplete: true });
    } finally { advance.mockRestore(); cursor.mockRestore(); await run.stop(); storage.close(); }
  });
  it.each(["live", "recovered"] as const)("keeps a saved incident beyond the confirmed journal exactly once in the %s ZIP", async mode => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), f = fixture(), run = new EnduranceSession(f.config, storage, f.clock);
    const reopened = new IndexedEnduranceStorage();
    try {
      await run.start();
      const before = await run.bundleSource(), upper = before.status.persisted;
      const confirmed = new MemoryDisk();
      await buildBundle(before, confirmed);
      const save = storage.save.bind(storage);
      vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("journal quota"));
      vi.spyOn(storage, "save").mockImplementation(checkpoint => {
        if (checkpoint.incident) return save(checkpoint);
        throw new Error("checkpoint quota");
      });
      run.incident("warning", "ÉCHEC_TARDIF");
      await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
      expect(run.session.storageError).toContain("checkpoint quota");
      const saved = await storage.collectionPage("incidents", run.session.id);
      expect(saved).toMatchObject([{ capturedAtSequence: upper + 2, value: run.latestIncident }]);
      let input = await run.bundleSource();
      expect(input.pending).toContainEqual(expect.objectContaining({ sequence: upper + 2,
        event: { kind: "incident", incident: run.latestIncident } }));
      if (mode === "recovered") {
        storage.close();
        const session = await reopened.latest(), status = await reopened.journalStatus(run.session.id);
        if (!session || !status) throw new Error("MISSING_RECOVERY_DATA");
        input = storedBundleSource(reopened, session, status);
      }
      const disk = new MemoryDisk(), manifest = await buildBundle(input, disk);
      await writeZip(disk);
      const expected = jsonBytes({ capturedAtSequence: null, exportedAtSequence: upper, record: saved[0].value });
      expect(disk.files.get("session/incidents/part-000001.jsonl")).toEqual(expected);
      // ZIP64 STORE embeds each JSONL part verbatim.
      const zip = Buffer.from(await readBytes(disk, "bundle.zip"));
      expect(zip.indexOf(expected)).toBeGreaterThan(0);
      expect(zip.lastIndexOf(expected)).toBe(zip.indexOf(expected));
      expect(manifest).toMatchObject({ complete: false, reportComplete: true, summaryAtSequence: upper, journal: { persisted: upper, complete: false },
        session: { collection: "incomplete" } });
      const id = await identity("Examen / Review incident");
      const prefix = `derived/${manifest.generation}/`;
      const path = "session/incidents/part-000001.jsonl";
      const index = await readJson(disk, `${prefix}index/views/${id}-1.json`);
      expect(index).toMatchObject({ metadata: { capturedAtSequence: null,
        record: { id: run.latestIncident?.id, reason: "ÉCHEC_TARDIF" },
        location: { path, offset: 0, length: expected.length } }, rows: [] });
      const html = new TextDecoder().decode(await readBytes(disk, `${prefix}report/${id}-1.html`));
      expect(html).toContain("Incident hors borne / Unconfirmed incident");
      expect(html).toContain("ÉCHEC_TARDIF");
      expect(html).toContain(`href="../../../${path}"`);
      expect(zip.includes(html)).toBe(true);
      for (const path of ["journal/part-000001.jsonl", "captures/part-000001.jsonl"]) {
        expect(disk.files.get(path)).toEqual(confirmed.files.get(path));
      }
      expect(disk.files.get("unconfirmed/journal/part-000001.jsonl")).toEqual(
        input.pending && encoder.encode(input.pending.map(row => JSON.stringify(row) + "\n").join("")));
      expect(await validateBundle(disk)).toEqual(manifest);
      expect(await reopened.collectionPage("incidents", run.session.id)).toEqual(saved);
    } finally { await run.stop(); storage.close(); reopened.close(); }
  });
  it.each([["a", "z"], ["z", "a"]])("uses checkpoint order for tied incidents %s then %s in both ZIPs", async (first, last) => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), reader = new IndexedEnduranceStorage();
    const f = fixture(), run = new EnduranceSession(f.config, storage, f.clock);
    try {
      await run.start();
      run.attach(f.host);
      run.emit({ kind: "decision-start", playerId: f.players[0].id });
      const upper = (await run.bundleSource()).status.persisted;
      Reflect.set(run, "actionReserve", run.archiveMetrics.maxActionBytes);
      vi.spyOn(f.clock, "id").mockReturnValueOnce(first).mockReturnValueOnce(last);
      // Both checkpoints are queued before the journal failure stops the session.
      run.markDiagnostic();
      run.incident("exception", "BROWSER_ERROR", 0, "last error detail");
      await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
      const live = await run.bundleSource();
      const session = await reader.latest(), status = await reader.journalStatus(run.session.id);
      if (!session || !status) throw new Error("MISSING_RECOVERY_DATA");
      expect(run.latestIncident?.id).toBe(last);
      expect((await reader.collectionPage("incidents", run.session.id)).map(row => row.capturedAtSequence)).toEqual([upper, upper]);
      const proof = jsonBytes({ capturedAtSequence: null, exportedAtSequence: upper, record: run.latestIncident });
      for (const input of [live, storedBundleSource(reader, session, status)]) {
        const disk = new MemoryDisk(), manifest = await buildBundle(input, disk);
        expect(manifest).toMatchObject({ complete: false, summaryAtSequence: upper, session: { incidents: 2 } });
        await writeZip(disk);
        const zip = Buffer.from(await readBytes(disk, "bundle.zip"));
        expect(zip.indexOf(proof)).toBeGreaterThan(0);
        expect(zip.lastIndexOf(proof)).toBe(zip.indexOf(proof));
        expect(await readBytes(disk, "session/incidents/part-000001.jsonl")).toEqual(proof);
        expect(await validateBundle(disk)).toEqual(manifest);
      }
    } finally { await run.stop(); storage.close(); reader.close(); }
  });
  it.each(["live", "recovered"] as const)("excludes a later incident at the same boundary from a frozen %s ZIP", async mode => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), reader = new IndexedEnduranceStorage();
    const f = fixture(), run = new EnduranceSession(f.config, storage, f.clock);
    try {
      await run.start();
      run.attach(f.host);
      run.incident("warning", "EARLIER");
      run.emit({ kind: "decision-start", playerId: f.players[0].id });
      let before = await run.bundleSource();
      if (mode === "recovered") {
        const session = await reader.latest(), status = await reader.journalStatus(run.session.id);
        if (!session || !status) throw new Error("MISSING_RECOVERY_DATA");
        before = storedBundleSource(reader, session, status);
      }
      const upper = before.status.persisted;
      // Both the diagnostic boundary and the incident miss the journal.
      Reflect.set(run, "actionReserve", run.archiveMetrics.maxActionBytes);
      run.markDiagnostic();
      await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
      const after = await run.bundleSource();
      expect(after.status).toMatchObject({ persisted: upper, emitted: upper, error: expect.stringContaining("RESERVATION_EXCEEDED") });
      expect(await before.collection("incidents")).toContainEqual(expect.objectContaining({
        capturedAtSequence: upper, value: run.latestIncident,
      }));

      const disk = new MemoryDisk(), view = await identity("Examen / Review incident");
      const frozen = await buildBundle(before, disk);
      await writeZip(disk);
      const zip = Buffer.from(await readBytes(disk, "bundle.zip"));
      expect(frozen).toMatchObject({ complete: true, reportComplete: true, summaryAtSequence: upper, session: { incidents: 1 } });
      expect(zip.includes("EARLIER")).toBe(true);
      expect(zip.includes("MANUAL_DIAGNOSTIC")).toBe(false);
      expect(await readJson(disk, `derived/${frozen.generation}/index/views/${view}-1.json`)).not.toHaveProperty("metadata");
      expect(await validateBundle(disk)).toEqual(frozen);

      const current = await buildBundle(after, disk);
      await writeZip(disk);
      const updated = Buffer.from(await readBytes(disk, "bundle.zip"));
      const proof = jsonBytes({ capturedAtSequence: null, exportedAtSequence: upper, record: run.latestIncident });
      expect(current).toMatchObject({ complete: false, summaryAtSequence: upper, session: { incidents: 2 } });
      expect(updated.indexOf(proof)).toBeGreaterThan(0);
      expect(updated.lastIndexOf(proof)).toBe(updated.indexOf(proof));
      expect(await validateBundle(disk)).toEqual(current);
    } finally { await run.stop(); storage.close(); reader.close(); }
  });
  it.each(["between exports", "during pagination"] as const)("keeps the frozen last incident when a later checkpoint is saved %s", async timing => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), reopened = new IndexedEnduranceStorage();
    const f = fixture(), run = new EnduranceSession(f.config, storage, f.clock);
    try {
      await run.start();
      // Keys sort in checkpoint order, so one-row pages read A, then B, then C.
      vi.spyOn(f.clock, "id").mockReturnValueOnce("incident-a");
      run.incident("warning", "CONFIRMED_A");
      await run.bundleSource();
      const save = storage.save.bind(storage);
      vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("journal quota"));
      vi.spyOn(storage, "save").mockImplementation(checkpoint => {
        if (checkpoint.incident) return save(checkpoint);
        throw new Error("checkpoint quota");
      });
      vi.spyOn(f.clock, "id").mockReturnValueOnce("incident-b");
      run.incident("warning", "UNCONFIRMED_B");
      await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
      storage.close();
      const session = await reopened.latest(), status = await reopened.journalStatus(run.session.id), b = run.latestIncident;
      if (!session || !status || !b) throw new Error("MISSING_RECOVERY_DATA");
      const frozen = storedBundleSource(reopened, session, status), upper = status.persisted;
      const [a, saved] = await frozen.collection("incidents");
      expect(frozen.session.incidents).toBe(2);
      expect([a, saved]).toMatchObject([{ key: "incident-a", incidentOrdinal: 1 }, { key: "incident-b", incidentOrdinal: 2, value: b }]);
      expect(a.capturedAtSequence).toBeLessThanOrEqual(upper);
      const sequence = saved.capturedAtSequence ?? 0;
      expect(sequence).toBeGreaterThan(upper);
      // Another tab records C after the snapshot froze two incidents.
      const later = () => reopened.save({ journalSequence: sequence + 2, session: { ...session, incidents: 3 }, block: null,
        incident: { ...b, id: "incident-c", reason: "LATER_C" } });
      const proof = jsonBytes({ capturedAtSequence: null, exportedAtSequence: upper, record: b });
      const path = "session/incidents/part-000001.jsonl", view = await identity("Examen / Review incident");
      const exported = async (disk: MemoryDisk) => {
        const manifest = await buildBundle(frozen, disk);
        await writeZip(disk);
        const zip = Buffer.from(await readBytes(disk, "bundle.zip"));
        expect(manifest).toMatchObject({ complete: false, reportComplete: true, summaryAtSequence: upper,
          journal: { persisted: upper, complete: false }, session: { incidents: 2 } });
        expect(zip.indexOf(proof)).toBeGreaterThan(0);
        expect(zip.lastIndexOf(proof)).toBe(zip.indexOf(proof));
        expect(zip.includes("LATER_C")).toBe(false);
        expect(zip.includes("incident-c")).toBe(false);
        const prefix = `derived/${manifest.generation}/`;
        const index = await readJson(disk, `${prefix}index/views/${view}-1.json`);
        expect(index).toMatchObject({ metadata: { capturedAtSequence: null, record: { id: "incident-b", reason: "UNCONFIRMED_B" },
          location: { path, length: proof.length } } });
        expect(index).not.toHaveProperty("additionalMetadata");
        const html = new TextDecoder().decode(await readBytes(disk, `${prefix}report/${view}-1.html`));
        expect(html).toContain("Incident hors borne / Unconfirmed incident");
        expect(html).toContain("UNCONFIRMED_B");
        expect(html).toContain(`href="../../../${path}"`);
        expect(html).not.toContain("LATER_C");
        expect(await validateBundle(disk)).toEqual(manifest);
      };
      const pages: string[] = [];
      if (timing === "between exports") {
        const incremental = new MemoryDisk();
        await exported(incremental);
        await later();
        await exported(incremental);
      } else {
        const read = frozen.collection;
        frozen.collection = async (name, after) => {
          const rows = (await read(name, after)).slice(0, 1);
          if (name !== "incidents") return rows;
          if (!pages.length) await later();
          pages.push(...rows.map(row => String(row.key)));
          return rows;
        };
      }
      await exported(new MemoryDisk());
      if (timing === "during pagination") expect(pages).toEqual(["incident-a", "incident-b", "incident-c"]);
      expect((await reopened.collectionPage("incidents", run.session.id)).map(row => [row.key, row.incidentOrdinal]))
        .toEqual([["incident-a", 1], ["incident-b", 2], ["incident-c", 3]]);
    } finally { await run.stop(); storage.close(); reopened.close(); }
  });
  it.each(["live", "recovered"] as const)("links an incident refused before journal admission in the %s ZIP", async mode => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), reopened = new IndexedEnduranceStorage();
    const f = fixture(), run = new EnduranceSession(f.config, storage, f.clock);
    try {
      await run.start();
      run.attach(f.host);
      run.incident("warning", "CONFIRMED");
      const confirmed = await run.bundleSource();
      run.emit({ kind: "shot", shotId: 1, playerId: f.players[0].id, command: { angle: 60, power: 60, weaponId: "MISSILE" } });
      const before = await run.bundleSource();
      // Exhaust the action budget without allocating an oversized incident.
      Reflect.set(run, "actionReserve", run.archiveMetrics.maxActionBytes + 4096);
      run.markDiagnostic();
      await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
      let input = await run.bundleSource();
      if (mode === "recovered") {
        storage.close();
        const session = await reopened.latest(), status = await reopened.journalStatus(run.session.id);
        if (!session || !status) throw new Error("MISSING_RECOVERY_DATA");
        input = storedBundleSource(reopened, session, status);
      }
      // The recorder's boundary fits, but the incident itself never enters the journal.
      const upper = before.status.persisted + 1;
      expect(await input.journal(before.status.persisted)).toMatchObject([{ event: { kind: "archive" } }]);
      expect(input.status).toMatchObject({ persisted: upper, emitted: upper, complete: false,
        error: expect.stringContaining("ARCHIVE_ACTION_RESERVATION_EXCEEDED") });
      const rows = await input.collection("incidents");
      expect(rows).toContainEqual(expect.objectContaining({ capturedAtSequence: upper, value: run.latestIncident }));
      const disk = new MemoryDisk(), manifest = await buildBundle(input, disk);
      await writeZip(disk);
      expect(manifest).toMatchObject({ complete: false, reportComplete: true, summaryAtSequence: upper });
      const expected = jsonBytes({ capturedAtSequence: null, exportedAtSequence: upper, record: run.latestIncident });
      const path = "session/incidents/part-000001.jsonl";
      const bytes = Buffer.from(await readBytes(disk, path));
      const offset = bytes.indexOf(expected);
      expect(offset).toBeGreaterThanOrEqual(0);
      const zip = Buffer.from(await readBytes(disk, "bundle.zip"));
      expect(zip.indexOf(expected)).toBeGreaterThan(0);
      expect(zip.lastIndexOf(expected)).toBe(zip.indexOf(expected));
      const id = await identity("Examen / Review incident"), prefix = `derived/${manifest.generation}/`;
      expect(await readJson(disk, `${prefix}index/views/${id}-1.json`)).toMatchObject({
        rows: [{ sequence: confirmed.status.persisted, kind: "incident" }],
        metadata: { capturedAtSequence: null, record: { reason: "MANUAL_DIAGNOSTIC" }, location: { path, offset, length: expected.length } },
      });
      const html = new TextDecoder().decode(await readBytes(disk, `${prefix}report/${id}-1.html`));
      expect(html).toContain("MANUAL_DIAGNOSTIC");
      expect(html).toContain(`href="../../../${path}"`);
      expect(await validateBundle(disk)).toEqual(manifest);
      // A crash can leave only the previous journal status, without the final error.
      const interrupted = { ...input, status: { ...input.status, error: null } };
      expect((await buildBundle(interrupted, disk)).complete).toBe(false);
      expect([...disk.files.keys()].filter(key => key.startsWith("session/incidents/"))).toEqual([path]);
    } finally { await run.stop(); storage.close(); reopened.close(); }
  });
  it("keeps the original checkpoint of an already confirmed incident after a later failure", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), run = new EnduranceSession(fixture().config, storage);
    try {
      await run.start();
      run.incident("warning", "CONFIRMED");
      const before = await run.bundleSource();
      vi.spyOn(storage, "save").mockRejectedValueOnce(new Error("checkpoint quota"));
      await run.stop();
      const disk = new MemoryDisk(), manifest = await buildBundle(await run.bundleSource(), disk);
      expect(manifest.complete).toBe(false);
      expect(await readBytes(disk, "session/incidents/part-000001.jsonl")).toEqual(jsonBytes({
        capturedAtSequence: before.status.persisted, exportedAtSequence: manifest.journal.persisted, record: run.latestIncident,
      }));
      const id = await identity("Examen / Review incident");
      const view = await readJson(disk, `derived/${manifest.generation}/index/views/${id}-1.json`);
      expect(view).not.toHaveProperty("metadata");
      expect(view).toMatchObject({ rows: [{ sequence: before.status.persisted, kind: "incident" }] });
    } finally { storage.close(); }
  });
  it("removes the unconfirmed notice when a later export confirms the same incident", async () => {
    const { run } = fixture();
    await run.start();
    run.incident("warning", "warn <tag>");
    const incident = run.latestIncident!;
    await run.stop();
    const input = source([entry(1, { kind: "incident", incident })]);
    input.collection = async (kind, after) => kind === "incidents" && after === undefined
      ? [{ key: incident.id, value: incident, capturedAtSequence: null }] : [];
    const disk = new MemoryDisk(), id = await identity("Examen / Review incident");
    const first = await buildBundle({ ...input, status: { ...input.status, persisted: 0, complete: false } }, disk);
    const html = new TextDecoder().decode(await readBytes(disk, `derived/${first.generation}/report/${id}-1.html`));
    expect(html).toContain("warn &lt;tag&gt;");
    const second = await buildBundle(input, disk);
    const view = await readJson(disk, `derived/${second.generation}/index/views/${id}-1.json`);
    expect(view).not.toHaveProperty("metadata");
    expect(view).toMatchObject({ rows: [{ sequence: 1, kind: "incident" }] });
  });
  it("retains only the latest out-of-bounds incident across pages and skips writes newer than the snapshot", async () => {
    const { run } = fixture();
    await run.start();
    run.incident("warning", "CONFIRMED");
    await run.stop();
    const input = source([entry(1, { kind: "incident", incident: { ...run.latestIncident!, id: "b" } })]);
    input.status.complete = false;
    input.session.incidents = 3;
    const rows = [
      { key: "a", capturedAtSequence: 7, value: { id: "a" } },
      { key: "b", capturedAtSequence: 1, value: { id: "b" } },
      { key: "c", capturedAtSequence: 5, value: { id: "c" } },
    ];
    input.collection = async (name, after) => name === "incidents"
      ? rows.filter(row => after === undefined || row.key > String(after)).slice(0, 1) : [];
    const disk = new MemoryDisk();
    await buildBundle(input, disk);
    await buildBundle(input, disk);
    const path = "session/incidents/part-000001.jsonl";
    expect([...disk.files.keys()].filter(key => key.startsWith("session/incidents/"))).toEqual([path]);
    expect(new TextDecoder().decode(await readBytes(disk, path))).toBe(
      '{"capturedAtSequence":1,"exportedAtSequence":1,"record":{"id":"b"}}\n' +
      '{"capturedAtSequence":null,"exportedAtSequence":1,"record":{"id":"a"}}\n');

    rows.push({ key: "d", capturedAtSequence: 9, value: { id: "d" } });
    const stale = new MemoryDisk();
    await buildBundle(input, stale);
    expect(await readBytes(stale, path)).toEqual(jsonBytes({ capturedAtSequence: 1, exportedAtSequence: 1, record: { id: "b" } }));
  });
  it("preserves ambiguous legacy incidents at the last sequence without certifying either", async () => {
    const input = source([entry(1)]), disk = new MemoryDisk();
    input.status.complete = false;
    input.session.incidents = 3;
    const rows = [
      { key: "a", capturedAtSequence: 5, value: { id: "a" } },
      { key: "b", capturedAtSequence: 4, value: { id: "b" } },
      { key: "c", capturedAtSequence: 5, value: { id: "c" } },
    ];
    input.collection = async (name, after) => name === "incidents"
      ? rows.filter(row => after === undefined || row.key > String(after)).slice(0, 1) : [];
    await buildBundle(input, disk);
    const current = await buildBundle(input, disk);
    expect(current.complete).toBe(false);
    const paths = [...disk.files.keys()].filter(key => key.startsWith("session/incidents/"));
    expect(paths).toHaveLength(1);
    expect(new TextDecoder().decode(await readBytes(disk, paths[0]))).toBe(
      '{"capturedAtSequence":null,"exportedAtSequence":1,"record":{"id":"a"}}\n' +
      '{"capturedAtSequence":null,"exportedAtSequence":1,"record":{"id":"c"}}\n');
    expect(disk.tables.get("legacy-incident-ties")?.size ?? 0).toBe(0);
  });
  it.each([1, 0])("links both tied legacy incidents until the journal confirms incident %i", async confirmedIndex => {
    const { run } = fixture();
    await run.start();
    run.incident("warning", "ÉCHEC <a>");
    const a = { ...run.latestIncident!, id: "a" };
    const incidents = [a, { ...a, id: "b", reason: "ÉCHEC B" }];
    await run.stop();
    const incident = incidents[confirmedIndex];
    const input = tiedIncidentSource(incidents, confirmedIndex);
    const disk = new MemoryDisk(), id = await identity("Examen / Review incident");
    const path = "session/incidents/part-000001.jsonl";
    const lines = incidents.map(record => jsonBytes({ capturedAtSequence: null, exportedAtSequence: 1, record }));
    const original = Buffer.concat(lines);
    const links = incidents.map(({ id, kind, reason }, i) => ({
      record: { id, kind, reason }, capturedAtSequence: null,
      location: { path, offset: i === 0 ? 0 : lines[0].length, length: lines[i].length },
    }));
    const review = async (persisted: number) => {
      const manifest = await buildBundle({ ...input, status: { ...input.status, persisted } }, disk);
      expect(manifest).toMatchObject({ complete: false, reportComplete: true, summaryAtSequence: persisted });
      await writeZip(disk);
      const prefix = `derived/${manifest.generation}/`;
      const html = new TextDecoder().decode(await readBytes(disk, `${prefix}report/${id}-1.html`));
      const index = await readJson(disk, `${prefix}index/views/${id}-1.json`);
      const zip = Buffer.from(await readBytes(disk, "bundle.zip"));
      expect(zip.includes(html)).toBe(true);
      expect(zip.includes(Buffer.from(jsonBytes(index)))).toBe(true);
      expect(zip.includes(original)).toBe(true);
      expect(await readBytes(disk, path)).toEqual(new Uint8Array(original));
      return { html, index };
    };
    const first = await review(1);
    expect(first.index).toMatchObject({ metadata: links[0], additionalMetadata: [links[1]], rows: [] });
    expect(first.html.match(/Incident hors borne/g)).toHaveLength(2);
    expect(first.html).toContain("ÉCHEC &lt;a&gt;");
    for (const { location, record } of links) {
      expect(first.html).toContain(`href="../../../${path}">Preuve / Evidence ${location.offset}+${location.length} · ${record.id}</a>`);
    }
    const second = await review(2), remaining = links[1 - confirmedIndex];
    expect(second.index).toMatchObject({ metadata: remaining, rows: [{ sequence: 2, detail: { incident } }] });
    expect(second.index).not.toHaveProperty("additionalMetadata");
    expect(second.html.match(/Incident hors borne/g)).toHaveLength(1);
    expect(second.html).toContain(`href="../../../${path}">Preuve / Evidence ${remaining.location.offset}+${remaining.location.length}`);
    expect(await readBytes(disk, "session/incidents/part-000002.jsonl")).toEqual(
      jsonBytes({ capturedAtSequence: 2, exportedAtSequence: 2, record: incident }));
    await validateBundle(disk);
  });
  it("refreshes a closed review page when a later link on it is confirmed", async () => {
    const { run } = fixture();
    await run.start();
    run.incident("warning", "TIED");
    await run.stop();
    const incidents = Array.from({ length: 201 }, (_, i) => ({ ...run.latestIncident!, id: String(100 + i) }));
    const input = tiedIncidentSource(incidents, 1);
    const disk = new MemoryDisk(), id = await identity("Examen / Review incident");
    const first = await buildBundle({ ...input, status: { ...input.status, persisted: 1 } }, disk);
    const next = `index/views/${id}-2.json`;
    expect(await readJson(disk, `derived/${first.generation}/index/views/${id}-1.json`)).toMatchObject({
      metadata: { record: { id: "100" } }, additionalMetadata: incidents.slice(1, 200).map(({ id }) => ({ record: { id } })), next,
    });
    expect(await readJson(disk, `derived/${first.generation}/${next}`)).toMatchObject({ metadata: { record: { id: "300" } } });
    const second = await buildBundle(input, disk);
    expect(await readJson(disk, `derived/${second.generation}/index/views/${id}-1.json`)).toMatchObject({
      metadata: { record: { id: "100" } }, additionalMetadata: incidents.slice(2).map(({ id }) => ({ record: { id } })), next,
    });
    const last = await readJson(disk, `derived/${second.generation}/${next}`);
    expect(last).not.toHaveProperty("metadata");
    expect(last).toMatchObject({ next: null, rows: [{ sequence: 2, detail: { incident: { id: "101" } } }] });
  });
  it.each([["legacy", "ordered"], ["ordered", "legacy"]] as const)(
    "lets the recorded ordinal identify the last incident among legacy rows (%s first)", async (...order) => {
      const input = source([entry(1)]), disk = new MemoryDisk();
      input.status.complete = false;
      input.session.incidents = 2;
      const candidates = {
        legacy: { key: "legacy", capturedAtSequence: 5, value: { id: "legacy" } },
        ordered: { key: "ordered", capturedAtSequence: 5, value: { id: "ordered" }, incidentOrdinal: 2 },
      };
      const rows = order.map(kind => candidates[kind]);
      input.collection = async (name, after) => name === "incidents"
        ? rows.slice(after === undefined ? 0 : rows.findIndex(row => row.key === after) + 1).slice(0, 1) : [];
      const manifest = await buildBundle(input, disk);
      expect(manifest.complete).toBe(false);
      expect(new TextDecoder().decode(await readBytes(disk, "session/incidents/part-000001.jsonl"))).toBe(
        '{"capturedAtSequence":null,"exportedAtSequence":1,"record":{"id":"ordered"}}\n');
    },
  );
  it("does not attribute a legacy incident without ordinal when the store outgrows the frozen count", async () => {
    const input = source([entry(1)]), disk = new MemoryDisk();
    input.status.complete = false;
    input.session.incidents = 2;
    // Without an ordinal, only the frozen count can tie the latest row to the snapshot.
    const rows = [3, 5, 7].map((capturedAtSequence, i) => ({ key: `legacy-${i}`, capturedAtSequence, value: { id: `legacy-${i}` } }));
    input.collection = async (name, after) => name === "incidents"
      ? rows.slice(after === undefined ? 0 : rows.findIndex(row => row.key === after) + 1).slice(0, 1) : [];
    await buildBundle(input, disk);
    expect([...disk.files.keys()].filter(key => key.startsWith("session/incidents/"))).toEqual([]);
    rows.pop();
    const exact = new MemoryDisk(), manifest = await buildBundle(input, exact);
    expect(manifest.complete).toBe(false);
    expect(new TextDecoder().decode(await readBytes(exact, "session/incidents/part-000001.jsonl"))).toBe(
      '{"capturedAtSequence":null,"exportedAtSequence":1,"record":{"id":"legacy-1"}}\n');
  });
  it("appends the capture sequence once a later export confirms an unconfirmed incident", async () => {
    const { run } = fixture();
    await run.start();
    run.incident("warning", "LATE_CONFIRMATION");
    const incident = run.latestIncident!;
    await run.stop();
    const input = source([entry(1), entry(2, { kind: "incident", incident })]);
    input.status.complete = false;
    input.session.incidents = 1;
    input.collection = async (kind, after) => kind === "incidents" && after === undefined
      ? [{ key: incident.id, value: incident, capturedAtSequence: 2 }] : [];
    const disk = new MemoryDisk(), id = await identity("Examen / Review incident");
    const first = await buildBundle({ ...input, status: { ...input.status, persisted: 1 } }, disk);
    expect(first.complete).toBe(false);
    expect(await readBytes(disk, "session/incidents/part-000001.jsonl")).toEqual(
      jsonBytes({ capturedAtSequence: null, exportedAtSequence: 1, record: incident }));
    const second = await buildBundle(input, disk);
    expect(second.complete).toBe(true);
    expect(await readBytes(disk, "session/incidents/part-000002.jsonl")).toEqual(
      jsonBytes({ capturedAtSequence: 2, exportedAtSequence: 2, record: incident }));
    expect(await readJson(disk, `derived/${second.generation}/index/views/${id}-1.json`)).not.toHaveProperty("metadata");
    expect(await validateBundle(disk)).toEqual(second);
    await buildBundle(input, disk);
    expect([...disk.files.keys()].filter(key => key.startsWith("session/incidents/"))).toHaveLength(2);
  });
  it("keeps partial metrics and the latest unsaved incident in an incomplete bundle", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const storage = new IndexedEnduranceStorage(), f = fixture(), run = new EnduranceSession(f.config, storage);
    try {
      await run.start(); run.attach(f.host);
      run.incident("warning", "SAVED_WARNING");
      await run.bundleSource();
      const saved = await storage.collectionPage("incidents", run.session.id);
      expect(saved).toMatchObject([{ capturedAtSequence: expect.any(Number), value: { reason: "SAVED_WARNING" } }]);

      run.emit({ kind: "shot", shotId: 1, playerId: f.players[0].id, command: { angle: 60, power: 60, weaponId: "MISSILE" } });
      const active = await run.bundleSource();
      expect(active.session.partialMetrics.total.shots).toBe(1);
      expect(run.session.partialMetrics.total.shots).toBe(0);

      vi.spyOn(storage, "save").mockRejectedValueOnce(new Error("quota"));
      run.emit({ kind: "failure", reason: "AI_DECISION_FAILED" });
      await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
      expect(await storage.collectionPage("incidents", run.session.id)).toEqual(saved);
      const disk = new MemoryDisk();
      const manifest = await buildBundle(await run.bundleSource(), disk);
      expect(manifest).toMatchObject({ complete: false, journal: { complete: false, error: expect.stringContaining("quota") },
        session: { collection: "incomplete", reason: "storage-failure", abandoned: 1, partialMetrics: { total: { shots: 1 } } } });
      const blockBytes = await readBytes(disk, "session/blocks/part-000001.jsonl");
      expect(JSON.parse(new TextDecoder().decode(blockBytes)) as unknown).toMatchObject({
        capturedAtSequence: null, record: { status: "abandoned", partialMetrics: { total: { shots: 1 } } },
      });
      const bytes = await readBytes(disk, "session/incidents/part-000001.jsonl");
      const incidents = new TextDecoder().decode(bytes).trimEnd().split("\n").map(line => JSON.parse(line) as unknown);
      expect(incidents).toMatchObject([
        { capturedAtSequence: null, record: { reason: "AI_DECISION_FAILED" } },
        { capturedAtSequence: saved[0].capturedAtSequence, record: { reason: "SAVED_WARNING" } },
      ]);
      expect(await validateBundle(disk)).toEqual(manifest);
    } finally { await run.stop(); storage.close(); }
  });
  it("rejects holes, changed files and missing parts instead of presenting a full export", async () => {
    await expect(buildBundle(source([entry(2)]), new MemoryDisk())).rejects.toThrow("JOURNAL_SEQUENCE_GAP");
    const disk = new MemoryDisk(); await buildBundle(source([entry(1)]), disk);
    disk.files.get("journal/part-000001.jsonl")![0] ^= 1;
    await expect(validateBundle(disk)).rejects.toThrow("BUNDLE_FILE_INTEGRITY_FAILED");
    const missing = new MemoryDisk(); await buildBundle(source([entry(1)]), missing); missing.files.delete("journal/part-000001.jsonl");
    await expect(validateBundle(missing)).rejects.toThrow("MISSING_FILE");
  });
  it("retains a valid data manifest when only derived rendering fails", async () => {
    class FailedReport extends MemoryDisk { override async write(path: string, chunks: AsyncIterable<Uint8Array>) { if (path === "index.html") throw new Error("REPORT_DISK_FULL"); await super.write(path, chunks); } }
    const disk = new FailedReport(); const manifest = await buildBundle(source([]), disk);
    expect(manifest.complete).toBe(true); expect(manifest.reportComplete).toBe(false); expect(manifest.reportError).toContain("rapport incomplet");
    expect(await validateBundle(disk)).toMatchObject({ complete: true });
  });
  it("indexes a reinforced shield purchase as equipment and counts it once", async () => {
    const disk = new MemoryDisk();
    const row = entry(1, { kind: "purchase", visitId: "visit", purchase: {
      playerId: "buyer", profile: "v2-heuristic", equipmentId: "REINFORCED_SHIELD", quantity: 1,
      price: 420, moneyBefore: 500, moneyAfter: 80,
    } });
    await indexEntry(disk, row, { path: "journal/part-000001.jsonl", offset: 0, length: 100 }, undefined, 1000);
    const label = "Équipement / Equipment REINFORCED_SHIELD";
    expect(await disk.get("views", await identity(label))).toMatchObject({ label });
    expect(await disk.get("player-totals", "buyer")).toMatchObject({ purchases: 1 });
  });
  it("does not conflate canceled decisions, launches, roles or captured duplicates", async () => {
    const disk = new MemoryDisk(), f = fixture(), player = f.players[0];
    const decision = entry(1, { kind: "combat", event: { kind: "decision", playerId: player.id, durationMs: 1000, command: { weaponId: "MISSILE", angle: 45, power: 50 } } });
    decision.context = { players: f.players, windForce: 0 }; player.name = '<script>"😀</script>';
    await indexEntry(disk, decision, { path: "journal/part-000001.jsonl", offset: 0, length: 100 }, undefined, 1000);
    await indexEntry(disk, entry(2, { kind: "decision-cancelled", reason: "replaced" }), { path: "journal/part-000001.jsonl", offset: 100, length: 100 }, undefined, 1000);
    expect(await disk.get("player-totals", player.id)).toMatchObject({ decisions: 1, shots: 0 });
    const manifest = await buildBundle(source([]), new MemoryDisk()); await renderReport(disk, manifest);
    const pages = [...disk.files].filter(([name]) => name.endsWith(".html")).map(([, value]) => new TextDecoder().decode(value));
    expect(pages.some(value => value.includes("&lt;script&gt;"))).toBe(true); expect(pages.every(value => !value.includes("<script>"))).toBe(true);
    expect(pages.join("")).not.toContain("fetch(");
    const root = await readJson(disk, "index/root.json") as { statistics: Array<{ median: number; p95: number }> };
    expect(root.statistics[0]).toMatchObject({ median: 1000, p95: 1000 });
  });
  it("writes a streaming ZIP64 with valid descriptors and a disk-backed central directory", async () => {
    const disk = new MemoryDisk(); await disk.write("index.html", one(encoder.encode("é😀"))); await writeZip(disk);
    const bytes = await readBytes(disk, "bundle.zip"), view = new DataView(bytes.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(bytes.length - 98, true)).toBe(0x06064b50);
    expect(view.getUint32(bytes.length - 22, true)).toBe(0x06054b50);
    expect(view.getBigUint64(bytes.length - 98 + 32, true)).toBe(1n);
  });
  it.each([[[], null, null], [[7], 7, 7], [[1, 3], 2, 3], [[1, 2, 9], 2, 9], [Array.from({ length: 20 }, (_, i) => i + 1), 10.5, 19]])("computes exact duration ranks for %j", async (durations, median, p95) => {
    const disk = new MemoryDisk(), f = fixture(), player = f.players[0]; let sequence = 0;
    const emit = async (event: JournalEntry["event"]) => {
      const row = entry(++sequence, event); row.context = { players: f.players, windForce: 0 };
      await indexEntry(disk, row, { path: "journal/part-000001.jsonl", offset: sequence, length: 1 }, undefined, 1000);
    };
    await emit({ kind: "combat", event: { kind: "decision-start", playerId: player.id } });
    for (const durationMs of durations as number[]) await emit({ kind: "combat", event: { kind: "decision", playerId: player.id, durationMs,
      command: { weaponId: "MISSILE", angle: 45, power: 50 } } });
    await renderReport(disk, await buildBundle(source([]), new MemoryDisk()));
    const root = await readJson(disk, "index/root.json") as { statistics: unknown[] };
    expect(root.statistics[0]).toMatchObject({ count: durations.length, median, p95 });
  });
  it("keeps a failed later generation from replacing the last report pointer", async () => {
    class FailingDisk extends MemoryDisk { fail = false; override async write(path: string, data: AsyncIterable<Uint8Array>) { if (this.fail && path.includes("/report/")) throw new Error("derived failure"); return super.write(path, data); } }
    const disk = new FailingDisk(), input = source([entry(1)]);
    const first = await buildBundle(input, disk); disk.fail = true;
    input.status.persisted = 2; input.status.emitted = 2; input.journal = async after => [entry(1), entry(2)].filter(e => e.sequence > after);
    const second = await buildBundle(input, disk);
    expect(second.reportComplete).toBe(false); expect(second.index).toBe(first.index); expect(second.journal.persisted).toBe(2);
  });
  it("reuses closed view content and removes superseded derived generations after publication", async () => {
    class ObservedDisk extends MemoryDisk {
      reads: string[] = [];
      override async *read(path: string, offset?: number, length?: number) { this.reads.push(path); yield* super.read(path, offset, length); }
    }
    const rows = Array.from({ length: 205 }, (_, i) => entry(i + 1)), input = source(rows), disk = new ObservedDisk();
    const first = await buildBundle(input, disk);
    disk.reads = []; rows.push(entry(206)); input.status.persisted = 206; input.status.emitted = 206;
    await buildBundle(input, disk);
    expect(disk.reads.some(path => path.startsWith(`derived/${first.generation}/report/`))).toBe(true);
    expect([...disk.files.keys()].some(path => path.startsWith(`derived/${first.generation}/`))).toBe(false);
  });
  it.each([
    { format: "current with linear wind", rules: RULES_ID, weather: undefined },
    { format: "v0.17.1", rules: LINEAR_WIND_RULES_ID, weather: undefined },
    { format: "gust-v4", rules: RULES_ID, weather: { model: "gust-v4", baseSpeed: 145, gustSpeed: -300, referenceY: 300 } },
    { format: "apex-gust-v3", rules: APEX_GUST_V3_RULES_ID, weather: { model: "apex-gust-v3", baseSpeed: 145, gustSpeed: -75, referenceY: 300 } },
    { format: "apex-gust-v3 in a v4 bundle", rules: RULES_ID, weather: { model: "apex-gust-v3", baseSpeed: 145, gustSpeed: -75, referenceY: 300 } },
    { format: "apex-gust-v2", rules: APEX_GUST_V2_RULES_ID, weather: { model: "apex-gust-v2", baseSpeed: -145, gustSpeed: 725, referenceY: 300 } },
    { format: "apex-gust-v2 in a v4 bundle", rules: RULES_ID, weather: { model: "apex-gust-v2", baseSpeed: -145, gustSpeed: 725, referenceY: 300 } },
  ] as const)("extracts and replays a real $format shot across parts with an earlier terrain dependency", async ({ rules, weather }) => {
    const engine = new GameEngine(800, 480, { headless: true }), recorder = new ShotRecorder("test-session");
    recorder.context("Bloc d’essai numéro 1");
    engine.setPlayers([makePlayer({ id: "a", tank: makeTank("ta", 120, 300) }), makePlayer({ id: "b", tank: makeTank("tb", 420, 300) })],
      { ...makeRoundMap(), wind: weather ? 0 : 20, weather });
    engine.diagnosticSink = input => recorder.record(input);
    const observer = { emit: (event: import("../types").EnduranceEvent) => { recorder.record({ kind: "combat", event }); return true; } };
    engine.combatObserver = observer; engine.getTurnManager().combatObserver = observer;
    const actor = engine.getTankManager().getPlayers()[0]; actor.tank.angle = 50; actor.tank.power = 55;
    expect(engine.getTurnManager().tryFire()).toBe(true);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (let i = 0; i < 10000 && !engine.getPendingShotResult(); i++) update.call(engine, 1 / 120);
    const original = recorder.export(); engine.stop();
    const shot = original.records.find(r => r.input.kind === "pre-shot");
    if (weather) expect(shot?.input).toMatchObject({ snapshot: { state: { weather } } });
    const key = shot!.shotKey!;
    expect(replayShot(validateArchive(original), key))
      .toMatchObject({ complete: true, physicalDivergence: null, economicDivergence: null });
    const records: ArchiveRecord[] = [];
    for (const record of original.records) {
      records.push(structuredClone(record));
      if (record.input.kind === "pre-shot") for (let n = 0; n < 3; n++) records.push({ ...record,
        input: { kind: "boundary", status: "padding", detail: "é".repeat(300000) } });
    }
    records.forEach((record, i) => { record.sequence = i + 1; record.integrity = fingerprint({ ...record, integrity: undefined }); });
    const rows = records.map((record, i) => entry(i + 1, { kind: "archive", write: { record, terrains: [] } }));
    const input = source(rows); input.terrain = async id => original.terrains.find(t => t.id === id)!;
    const disk = new MemoryDisk(); const manifest = await buildBundle(input, disk, { partSizeMiB: 1 });
    expect(manifest.rules).toBe(RULES_ID);
    if (rules !== RULES_ID) {
      const gameVersion = rules === LINEAR_WIND_RULES_ID ? "0.17.1" : rules === APEX_GUST_V3_RULES_ID ? "0.19.1" : "0.17.6";
      await disk.write("manifest.json", one(jsonBytes({ ...manifest, rules, session: { ...manifest.session, gameVersion } })));
    }
    expect([...disk.files.keys()].filter(p => p.startsWith("captures/")).length).toBeGreaterThanOrEqual(3);
    const hash = await identity(key);
    const prefix = manifest.index.slice(0, -"index/root.json".length);
    const html = new TextDecoder().decode(await readBytes(disk, `${prefix}report/shot-${hash}.html`));
    expect(html).toContain(`<code>${hash}</code>`);
    expect(html).toContain(`href="../index/shots/${hash}.json"`);
    expect(html).not.toContain("node Scripts/read-shot-archive.mjs");
    const archive = await extractShot(disk, key);
    expect(archive.rules).toBe(rules);
    const selected = await extractShotByHash(disk, hash);
    expect(selected).toEqual({ archive, shotKey: key });
    const replay = replayShot(selected.archive, selected.shotKey);
    expect(replay.complete).toBe(true); expect(replay.physicalDivergence).toBeNull(); expect(replay.economicDivergence).toBeNull();
    // A fresh reader validates the full source independently of a prior targeted read.
    disk.tables.delete("verified-files");
    expect(await validateBundle(disk)).toMatchObject({ rules, captureLast: records.length });
    expect(await extractShot(disk, key)).toEqual(archive);
  });
  it.each([
    { rules: RULES_ID, weather: { model: "gust-v4", baseSpeed: 145, gustSpeed: -300, referenceY: 300 }, referenceY: 480, error: null },
    { rules: RULES_ID, weather: { model: "gust-v4", baseSpeed: 145, gustSpeed: -300, referenceY: 300 }, referenceY: 481, error: "INVALID_RECORDED_WEATHER" },
    { rules: APEX_GUST_V3_RULES_ID, weather: { model: "apex-gust-v3", baseSpeed: 145, gustSpeed: -75, referenceY: 300 }, referenceY: 480, error: null },
    { rules: APEX_GUST_V3_RULES_ID, weather: { model: "apex-gust-v3", baseSpeed: 145, gustSpeed: -75, referenceY: 300 }, referenceY: 481, error: "INVALID_RECORDED_WEATHER" },
  ] as const)("gives full validation and shot extraction one verdict on a confirmed $weather.model ai-detail with referenceY $referenceY", async ({ rules, weather, referenceY, error }) => {
    const engine = new GameEngine(800, 480, { headless: true }), recorder = new ShotRecorder("test-session");
    recorder.context("Bloc météo");
    engine.setPlayers([makePlayer({ id: "a", tank: makeTank("ta", 120, 300) }), makePlayer({ id: "b", tank: makeTank("tb", 420, 300) })],
      { ...makeRoundMap(), wind: 0, weather });
    engine.diagnosticSink = input => recorder.record(input);
    const actor = engine.getTankManager().getPlayers()[0]; actor.tank.angle = 50; actor.tank.power = 55;
    expect(engine.getTurnManager().tryFire()).toBe(true);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (let i = 0; i < 10000 && !engine.getPendingShotResult(); i++) update.call(engine, 1 / 120);
    const original = recorder.export(); engine.stop();
    const preShot = original.records.find(r => r.input.kind === "pre-shot")!, key = preShot.shotKey!;
    // The AI observation of the turn, reported before launch: it has no snapshot, hence no terrain of its own.
    const aiDetail = (recordedY: number): Extract<JournalEntry["event"], { kind: "combat" }> => ({ kind: "combat", event: { kind: "ai-detail", observation: {
      playerId: actor.id, tankId: actor.tank.id, profile: null, shooter: actor, target: null, point: null, nominal: null, evaluated: null,
      final: { angle: 50, power: 55, weaponId: "MISSILE" }, environment: { windForce: 0, gravity: 260, weather: { ...weather, referenceY: recordedY } },
      steps: [], reason: null, diagnostics: null } } });
    // Same block, round and turn as the pre-shot: the shot index groups it with that turn's 480 px terrain.
    const observation: ArchiveRecord = { ...structuredClone(preShot), shotKey: null, input: aiDetail(referenceY) };
    const records = original.records.flatMap(record => record === preShot ? [observation, structuredClone(record)] : [structuredClone(record)]);
    records.forEach((record, i) => { record.sequence = i + 1; record.integrity = fingerprint({ ...record, integrity: undefined }); });
    // As in a session, the direct journal copy follows the archive write; it keeps the engine's weather, so only the capture differs.
    const rows: JournalEntry[] = [];
    for (const record of records) {
      rows.push(entry(rows.length + 1, { kind: "archive", write: { record, terrains: [] } }));
      if (record === observation) rows.push(entry(rows.length + 1, aiDetail(weather.referenceY)));
    }
    const input = source(rows); input.terrain = async id => original.terrains.find(t => t.id === id)!;
    const disk = new MemoryDisk(), manifest = await buildBundle(input, disk);
    if (rules !== RULES_ID) await disk.write("manifest.json", one(jsonBytes({ ...manifest, rules, session: { ...manifest.session, gameVersion: "0.19.1" } })));
    // Each read starts from the bundle bytes alone, without a cache left by the other one.
    const reader = () => { const copy = new MemoryDisk(); copy.files = new Map(disk.files); return copy; };
    if (error) {
      await expect(extractShot(reader(), key)).rejects.toThrow(error);
      await expect(validateBundle(reader())).rejects.toThrow(error);
    } else {
      const extracted = await extractShot(reader(), key);
      expect(extracted.records.flatMap(r => r.input.kind === "combat" && r.input.event.kind === "ai-detail" ? [r.input.event.observation.environment] : []))
        .toEqual([{ windForce: 0, gravity: 260, weather: { ...weather, referenceY } }]);
      expect(await validateBundle(reader())).toMatchObject({ rules, captureLast: records.length });
    }
  });
  describe.each([
    { model: "apex-gust-v3", rules: APEX_GUST_V3_RULES_ID },
    { model: "gust-v4", rules: RULES_ID },
  ] as const)("$model session dimensions", ({ model, rules }) => {
    function capture(height: number, referenceY: number, observationY?: number) {
      const rows: JournalEntry[] = [];
      const recorder = new ShotRecorder("id-1", write => rows.push(entry(rows.length + 1, { kind: "archive", write })));
      const shooter = makePlayer({ id: "a", tank: makeTank("ta", 120, referenceY) });
      const target = makePlayer({ id: "b", tank: makeTank("tb", 420, referenceY) });
      const weather = { model, baseSpeed: 145, gustSpeed: 75, referenceY };
      const command = { weaponId: "MISSILE" as const, angle: 45, power: 55 };
      // The index groups the observation and pre-shot by block, round and turn.
      recorder.context("b", 1, 1);
      if (observationY !== undefined) recorder.record({ kind: "combat", event: { kind: "ai-detail", observation: {
        playerId: shooter.id, tankId: shooter.tank.id, profile: null, shooter, target: null, point: null, nominal: null, evaluated: null,
        final: command, environment: { windForce: 0, gravity: 260, weather: { ...weather, referenceY: observationY } },
        steps: [], reason: null, diagnostics: null,
      } } });
      const { width, heights, materials } = makeRoundMap(1, referenceY);
      recorder.record({ kind: "pre-shot", shot: { shotId: 1, playerId: shooter.id, command, origin: shooter.tank.position, isFirstShotOfRound: true },
        snapshot: { width, height, heights, materials, state: { ...makeGameState(shooter, target), weather },
          motion: { velocities: [], fallenDistances: [], isVoidFall: [], fallAttributions: [] },
          localMatch: true, freeWeapons: false, initialPlayerCount: 2, projectiles: [], step: 0, inProgress: false } });
      const archive = recorder.export();
      async function bundle(pending = false) {
        const input = source(pending ? rows.slice(0, -1) : rows);
        if (pending) {
          input.pending = rows.slice(-1);
          input.status = { ...input.status, emitted: rows.length, complete: false, error: "storage" };
        }
        const disk = new MemoryDisk(), manifest = await buildBundle(input, disk);
        disk.files.set("manifest.json", jsonBytes({ ...manifest, rules }));
        // Reopen the same bytes with independent verification caches.
        return () => {
          const reader = new MemoryDisk();
          reader.files = new Map(disk.files);
          return reader;
        };
      }
      return { archive, key: archive.records.at(-1)!.shotKey!, bundle };
    }

    it("rejects a 300 px terrain before accepting a turn's ai-detail at 450 px", async () => {
      const { archive, key, bundle } = capture(300, 250, 450);
      expect(() => validateArchive(archive)).toThrow("INVALID_RECORDED_WEATHER");
      const confirmed = await bundle();
      await expect(validateBundle(confirmed())).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
      await expect(extractShot(confirmed(), key)).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
    });

    it("rejects the same 600 px snapshot at 550 px whether confirmed or pending", async () => {
      const { archive, key, bundle } = capture(600, 550);
      expect(validateArchive(archive)).toEqual(archive);
      const confirmed = await bundle(), pending = await bundle(true);
      await expect(validateBundle(confirmed())).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
      await expect(extractShot(confirmed(), key)).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
      await expect(validateBundle(pending())).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
    });

    it("accepts 450 px on a 480 px terrain without promoting a pending shot", async () => {
      const { key, bundle } = capture(480, 450, 450);
      const confirmed = await bundle(), pending = await bundle(true);
      expect(await validateBundle(confirmed())).toMatchObject({ rules, complete: true, captureLast: 3 });
      expect((await extractShot(confirmed(), key)).records.map(r => r.input.kind)).toContain("combat");
      expect(await validateBundle(pending())).toMatchObject({ complete: false, unconfirmed: true,
        captureLast: 2, journal: { persisted: 2, emitted: 3, complete: false } });
    });
  });

  it("appends only new unconfirmed entries and keeps each pending terrain once across generations", async () => {
    const { width, heights, materials } = makeRoundMap();
    const terrain = { width, height: 480, heights, materials };
    const pending: JournalEntry[] = [];
    const recorder = new ShotRecorder("id-1", write => pending.push(entry(pending.length + 1, { kind: "archive", write })));
    const initial = { ...terrain, id: fingerprint(terrain) };
    recorder.record({ kind: "boundary", status: "initial-scenario", detail: {} }, initial);
    const input = source([]), disk = new MemoryDisk();
    const scan = vi.spyOn(disk, "scan");
    input.pending = pending;
    // Emitted can exceed the last recoverable sequence after a storage failure.
    input.status = { ...input.status, emitted: pending.length + 1, complete: false, error: "storage" };
    await buildBundle(input, disk);
    const first = disk.files.get("unconfirmed/journal/part-000001.jsonl");
    expect(first).toBeDefined();
    recorder.record({ kind: "boundary", status: "initial-scenario", detail: {} }, initial);
    await buildBundle(input, disk);
    const newTerrains = [1, 2].map(offset => {
      const changed = { ...terrain, heights: heights.map(y => y + offset) };
      return { ...changed, id: fingerprint(changed) };
    }).sort((a, b) => a.id < b.id ? -1 : 1);
    for (const next of newTerrains.toReversed()) recorder.record({ kind: "boundary", status: "initial-scenario", detail: {} }, next);
    input.status.emitted = pending.length;
    await buildBundle(input, disk);
    const manifest = await buildBundle(input, disk);
    expect(manifest).toMatchObject({ complete: false, unconfirmed: true, journal: { persisted: 0 } });
    expect(disk.files.get("unconfirmed/journal/part-000001.jsonl")).toBe(first);
    expect([...disk.files.keys()].filter(path => path.startsWith("unconfirmed/"))).toHaveLength(5);
    expect(disk.files.get("unconfirmed/journal/part-000002.jsonl")).toEqual(jsonBytes(pending[2]));
    expect(new TextDecoder().decode(disk.files.get("unconfirmed/journal/part-000003.jsonl")))
      .toBe(pending.slice(3).map(row => JSON.stringify(row) + "\n").join(""));
    expect(disk.files.get("unconfirmed/terrains/part-000001.jsonl")).toEqual(jsonBytes(initial));
    expect(new TextDecoder().decode(disk.files.get("unconfirmed/terrains/part-000002.jsonl")))
      .toBe(newTerrains.map(row => JSON.stringify(row) + "\n").join(""));
    expect(scan.mock.calls.some(([table]) => table === "unconfirmed-terrains")).toBe(false);
    expect(await validateBundle(disk)).toEqual(manifest);
  });

  it("checks the width of a pending terrain even before the first snapshot", async () => {
    const terrain = { width: 1, height: 480, heights: [300], materials: ["DIRT" as const] };
    const pending: JournalEntry[] = [];
    const recorder = new ShotRecorder("id-1", write => pending.push(entry(pending.length + 1, { kind: "archive", write })));
    recorder.record({ kind: "boundary", status: "initial-scenario", detail: {} }, { ...terrain, id: fingerprint(terrain) });
    const input = source([]), disk = new MemoryDisk();
    input.pending = pending;
    input.status = { ...input.status, emitted: pending.length, complete: false, error: "storage" };
    await buildBundle(input, disk);
    await expect(validateBundle(disk)).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
  });
  it("extracts shots across consecutive bundle generations on the same disk", async () => {
    const engine = new GameEngine(800, 480, { headless: true }), recorder = new ShotRecorder("test-session");
    recorder.context("Bloc d’essai numéro 2");
    engine.setPlayers([makePlayer({ id: "a", tank: makeTank("ta", 120, 300) }), makePlayer({ id: "b", tank: makeTank("tb", 420, 300) })], makeRoundMap());
    engine.diagnosticSink = input => recorder.record(input);
    const observer = { emit: (event: import("../types").EnduranceEvent) => { recorder.record({ kind: "combat", event }); return true; } };
    engine.combatObserver = observer; engine.getTurnManager().combatObserver = observer;
    const actor = engine.getTankManager().getPlayers()[0]; actor.tank.angle = 50; actor.tank.power = 55;
    expect(engine.getTurnManager().tryFire()).toBe(true);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (let i = 0; i < 10000 && !engine.getPendingShotResult(); i++) update.call(engine, 1 / 120);
    const original = recorder.export(); engine.stop();
    const key = original.records.find(r => r.input.kind === "pre-shot")!.shotKey!;
    const rows = original.records.map((record, i) => entry(i + 1, { kind: "archive", write: { record, terrains: [] } }));
    const tail = entry(rows.length + 1);
    const input = source([...rows, tail]);
    input.terrain = async id => original.terrains.find(t => t.id === id)!;
    input.status.persisted = rows.length;
    input.status.emitted = rows.length;
    const disk = new MemoryDisk();
    const first = await buildBundle(input, disk);
    const hash = await identity(key);
    const extractedFirst = await extractShotByHash(disk, hash);
    expect(extractedFirst.shotKey).toBe(key);
    input.status.persisted = rows.length + 1;
    input.status.emitted = rows.length + 1;
    const second = await buildBundle(input, disk);
    expect(second.generation).not.toBe(first.generation);
    expect(await extractShotByHash(disk, hash)).toEqual(extractedFirst);
    expect(await extractShot(disk, key)).toEqual(extractedFirst.archive);
  });
  it("requires a canonical SHA-256 selector and verifies it against the indexed shot key", async () => {
    const disk = new MemoryDisk();
    await expect(extractShotByHash(disk, "é".repeat(64))).rejects.toThrow("INVALID_SHOT_HASH");
    const manifest = await buildBundle(source([]), disk);
    const prefix = manifest.index.slice(0, -"index/root.json".length);
    const hash = await identity("Séance A");
    const path = `${prefix}index/shots/${hash}.json`;
    const bytes = jsonBytes({ shotKey: "Séance B", refs: [], next: null });
    await disk.write(path, one(bytes));
    await disk.put("derived-files", path, { path, bytes: bytes.length, sha256: await sha256(bytes) });
    await expect(extractShotByHash(disk, hash)).rejects.toThrow("INVALID_SHOT_INDEX");
    const emptyNext = jsonBytes({ shotKey: "Séance A", refs: [], next: "" });
    await disk.write(path, one(emptyNext));
    await disk.put("derived-files", path, { path, bytes: emptyNext.length, sha256: await sha256(emptyNext) });
    await expect(extractShotByHash(disk, hash)).rejects.toThrow("INVALID_SHOT_INDEX");
  });
  it("rejects incomplete options or invalid fields in readManifest", async () => {
    const disk = new MemoryDisk();
    await buildBundle(source([]), disk);
    const raw = await readJson(disk, "manifest.json") as Record<string, unknown>;
    const copy = { ...raw, options: { slowDecisionMs: 1000 } };
    await disk.write("manifest.json", one(jsonBytes(copy)));
    await expect(readManifest(disk)).rejects.toThrow("INVALID_BUNDLE_MANIFEST");
    const copy2 = { ...raw, captureFirst: -1 };
    await disk.write("manifest.json", one(jsonBytes(copy2)));
    await expect(readManifest(disk)).rejects.toThrow("INVALID_BUNDLE_MANIFEST");
  });
  it("accepts legacy shield rules for standalone archives only", async () => {
    const disk = new MemoryDisk();
    const manifest = await buildBundle(source([]), disk);
    const rules = LEGACY_SHIELD_RULES_ID;
    expect(validateArchive({ ...emptyArchive(manifest.session.id), rules }).rules).toBe(rules);
    await disk.write("manifest.json", one(jsonBytes({ ...manifest, rules })));
    await expect(readManifest(disk)).rejects.toThrow("INVALID_BUNDLE_MANIFEST");
  });
  it("detects cycle in shot index pages in extractShot", async () => {
    const disk = new MemoryDisk();
    const manifest = await buildBundle(source([]), disk);
    const prefix = manifest.index.slice(0, -"index/root.json".length);
    const key = "test-shot-key";
    const path = `${prefix}index/shots/${await identity(key)}.json`;
    const cyclicPage = {
      shotKey: key,
      refs: [],
      next: `index/shots/${await identity(key)}.json`,
    };
    await disk.write(path, one(jsonBytes(cyclicPage)));
    const cyclicBytes = jsonBytes(cyclicPage);
    await disk.put("derived-files", path, { path, bytes: cyclicBytes.length, sha256: await sha256(cyclicBytes), count: 0, order: 1, type: "index", firstSequence: null, lastSequence: null, oversized: false });
    await expect(extractShot(disk, key)).rejects.toThrow("INVALID_SHOT_INDEX");
  });
  it("enforces strict fatal UTF-8 decoding during validateBundle", async () => {
    const disk = new MemoryDisk();
    await buildBundle(source([entry(1)]), disk);
    const invalidBytes = new Uint8Array([0xff, 0x0a]);
    await disk.write("journal/part-000001.jsonl", one(invalidBytes));
    const ref = await disk.get("read-files", "journal/part-000001.jsonl") as FileReference;
    if (ref) {
      ref.bytes = invalidBytes.length;
      ref.sha256 = await sha256(invalidBytes);
      ref.count = 1;
      await disk.put("read-files", "journal/part-000001.jsonl", ref);
    }
    await expect(validateBundle(disk)).rejects.toThrow();
  });
  it("keeps manifest.index consistent when publishDerived fails after renderReport", async () => {
    class FailPublishDisk extends MemoryDisk {
      failPublish = false;
      override async write(path: string, chunks: AsyncIterable<Uint8Array>) {
        if (this.failPublish && path.startsWith("catalog-reports/")) throw new Error("CATALOG_REPORT_DISK_FULL");
        return super.write(path, chunks);
      }
    }
    const disk = new FailPublishDisk(), input = source([entry(1)]);
    const first = await buildBundle(input, disk);
    disk.failPublish = true;
    input.status.persisted = 2; input.status.emitted = 2;
    input.journal = async after => [entry(1), entry(2)].filter(e => e.sequence > after);
    const second = await buildBundle(input, disk);
    expect(second.reportComplete).toBe(false);
    expect(second.index).toBe(first.index);
    const notice = new TextDecoder().decode(await readBytes(disk, "index.html"));
    expect(notice).toContain(`href="${first.index?.replace("index/root.json", "index.html")}"`);
  });
  it.each([
    { stage: "first", abortsOn: (_path: string, read: number) => read === 1 },
    { stage: "last", abortsOn: (path: string) => path === "index.html" },
  ])("stops the derived catalogue when cancelled while reading its $stage report file", async ({ abortsOn }) => {
    const disk = new MemoryDisk(), controller = new AbortController(), input = source([entry(1)]);
    const rows = structuredClone(await input.journal(0));
    let publishing = false;
    let chunksRequested = 0;
    const reads: string[] = [];
    vi.spyOn(disk, "write").mockImplementation(async (path, data) => {
      await MemoryDisk.prototype.write.call(disk, path, data);
      // The root notice is the last write before the derived catalogue is published.
      if (path === "index.html") publishing = true;
    });
    vi.spyOn(disk, "read").mockImplementation((path, offset, length) => {
      const chunks = MemoryDisk.prototype.read.call(disk, path, offset, length);
      if (!publishing) return chunks;
      reads.push(path);
      if (!abortsOn(path, reads.length)) return chunks;
      return (async function* () {
        for await (const chunk of chunks) {
          if (++chunksRequested === 1) controller.abort();
          yield chunk;
        }
      })();
    });
    await expect(buildBundle(input, disk, {}, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    const aborted = reads.findIndex((path, index) => abortsOn(path, index + 1));
    expect(aborted).toBeGreaterThanOrEqual(0);
    // No later chunk or report file is read, and the derived catalogue is never written.
    expect(chunksRequested).toBe(1);
    expect(reads).toHaveLength(aborted + 1);
    expect([...disk.files.keys()].filter(path => path.startsWith("catalog-reports/"))).toEqual([]);
    expect(await disk.get("export-state", "manifest")).toBeUndefined();
    // The source is untouched and a new attempt still publishes a complete report.
    expect(await input.journal(0)).toEqual(rows);
    const retried = await buildBundle(input, new MemoryDisk());
    expect(retried).toMatchObject({ reportComplete: true, reportError: null });
    expect(retried.derivedCatalogue).toMatch(/^catalog-reports\//);
  });
  it.each([
    { stage: "final", count: 1, pages: 1 },
    { stage: "intermediate", count: 257, pages: 2 },
  ])("leaves the manifest untouched when cancelled during the $stage derived catalogue write", async ({ count, pages }) => {
    const disk = new MemoryDisk(), controller = new AbortController();
    const manifest = { ...await buildBundle(source([entry(1)]), new MemoryDisk()),
      derivedCatalogue: null, derivedCatalogueSha256: null, indexBoundary: null };
    // The 257th reference forces a flush inside Catalogue.add.
    const bytes = encoder.encode("report");
    await Promise.all(Array.from({ length: count }, (_, i) => disk.write(`report/${i}.html`, one(bytes))));
    const put = vi.spyOn(disk, "put");
    vi.spyOn(disk, "write").mockImplementationOnce(async (path, data) => {
      await MemoryDisk.prototype.write.call(disk, path, data);
      if (path.startsWith("catalog-reports/")) controller.abort();
    });
    await expect(publishDerived(disk, manifest, "", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(put).not.toHaveBeenCalledWith("catalogue-state", expect.anything(), expect.anything());
    expect(manifest).toMatchObject({ derivedCatalogue: null, derivedCatalogueSha256: null, indexBoundary: null });
    await publishDerived(disk, manifest);
    expect(await disk.get("catalogue-state", `catalog-reports/${manifest.generation}`)).toBe(pages);
    expect(manifest).toMatchObject({ derivedCatalogue: expect.stringMatching(/^catalog-reports\//), indexBoundary: 1 });
  });

  it("stops the derived catalogue when cancelled while fetching the first page of non-report files after index.html", async () => {
    const pageSize = PagedDisk.pageSize;
    const disk = new PagedDisk(), controller = new AbortController(), input = source([entry(1)]);
    let publishing = false;
    const published: string[] = [], lateReads: string[] = [];
    vi.spyOn(disk, "write").mockImplementation(async (path, data) => {
      await MemoryDisk.prototype.write.call(disk, path, data);
      if (path !== "index.html") return;
      // The root notice is the last write before the derived catalogue. Its page ends on index.html,
      // and 512 staged files outside the report follow it, as in a long session.
      const through = [...disk.tables.get("files")!.keys()].filter(key => key <= "index.html").length;
      for (let i = 0; i < (pageSize - through % pageSize) % pageSize; i++) await disk.put("files", `captures/staged-${String(i).padStart(6, "0")}`, {});
      for (let i = 0; i < 4 * pageSize; i++) await disk.put("files", `journal/staged-${String(i).padStart(6, "0")}`, {});
      disk.requests = [];
      publishing = true;
    });
    vi.spyOn(disk, "read").mockImplementation((path, offset, length) => {
      if (controller.signal.aborted) lateReads.push(path);
      else if (publishing) published.push(path);
      return MemoryDisk.prototype.read.call(disk, path, offset, length);
    });
    disk.onRequest = after => { if (publishing && after === "index.html") controller.abort(); };
    await expect(buildBundle(input, disk, {}, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    // Every report file, index.html last, was hashed before the cancellation.
    expect(published.at(-1)).toBe("index.html");
    // The page that saw the cancellation is the last one requested, and nothing else is read.
    expect(disk.requests.at(-1)).toBe("index.html");
    expect(disk.requests.filter(after => after === "index.html")).toHaveLength(1);
    expect(lateReads).toEqual([]);
    expect([...disk.files.keys()].filter(path => path.startsWith("catalog-reports/"))).toEqual([]);
    expect(await disk.get("export-state", "manifest")).toBeUndefined();
  });
  it.each([
    " javascript:alert(1)",
    "\tjavascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "//evil.example/report.html",
    "derived\\..\\evil.html",
    "/abs/path.html",
  ])("omits the previous report link when its path is unsafe (%s)", async (badPath) => {
    expect(safeRelativeHref(badPath)).toBe("#");

    class FailReportDisk extends MemoryDisk {
      failReport = false;
      override async write(path: string, chunks: AsyncIterable<Uint8Array>) {
        if (this.failReport && path.startsWith("derived/") && path.endsWith(".html")) throw new Error("REPORT_FAIL");
        return super.write(path, chunks);
      }
    }
    const disk = new FailReportDisk(), input = source([entry(1)]);
    await buildBundle(input, disk);
    const saved = await disk.get("export-state", "manifest") as { index: string };
    saved.index = badPath;
    await disk.put("export-state", "manifest", saved);
    disk.failReport = true;
    input.status.persisted = 2; input.status.emitted = 2;
    input.journal = async after => [entry(1), entry(2)].filter(e => e.sequence > after);
    await buildBundle(input, disk);
    const noticeHtml = new TextDecoder().decode(await readBytes(disk, "index.html"));
    expect(noticeHtml).not.toContain("<a ");
    expect(noticeHtml).toContain("Confirmed data: 2");
  });
  it("marks the derived report incomplete when the stored view ID is invalid", async () => {
    const disk = new MemoryDisk();
    const viewId = await identity("Test view");
    await disk.put("views", viewId, { id: "invalid-view-id", label: "Test view" });
    const manifest = await buildBundle(source([entry(1)]), disk);
    expect(manifest.reportComplete).toBe(false);
    expect(manifest.reportError).toContain("INVALID_REPORT_VIEW");
    await expect(validateBundle(disk)).resolves.toMatchObject({ journal: { persisted: 1 } });
  });
  it("sanitizes unsafe location paths and shotHash values when rendering report pages", async () => {
    const disk = new MemoryDisk();
    const manifest = await buildBundle(source([]), disk);
    const viewId = await identity("Test view");
    await disk.put("views", viewId, { id: viewId, label: "Test view" });
    await disk.put(`view-${viewId}`, "0000000000000001/shooter/p1", {
      sequence: 1, blockId: "b", round: 1, turn: 1, kind: "shot",
      location: { path: " javascript:alert(1)", offset: 0, length: 10 },
      shotKey: "1:1:1", shotHash: 'abc" onclick="alert(1)',
      playerId: "p1", name: "P1", profile: "ok", role: "tireur",
      weapon: "MISSILE", durationMs: 1, detail: {}, reasons: [],
    });
    await renderReport(disk, manifest);
    const html = new TextDecoder().decode(await readBytes(disk, `report/${viewId}-1.html`));
    expect(html).toContain('href="#"');
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("onclick=");
  });
  it("flags v2-heuristic uncertified fallback in report.ts only when diagnostics.certified === false (#498)", async () => {
    const disk = new MemoryDisk();
    const f = fixture();
    f.players[0].aiProfile = "v2-heuristic";
    const makeObservation = (certified: boolean): import("../../observation").AIObservation => ({
      playerId: f.players[0].id,
      tankId: f.players[0].tank.id,
      profile: "v2-heuristic",
      shooter: structuredClone(f.players[0]),
      target: { playerId: f.players[1].id, tankId: f.players[1].tank.id, position: { ...f.players[1].tank.position } },
      point: { x: 400, y: 330 },
      nominal: null,
      raw: { weaponId: "MISSILE", angle: 45, power: 50 },
      evaluated: { weaponId: "MISSILE", angle: 45, power: 50 },
      final: { weaponId: "MISSILE", angle: 45, power: 50 },
      environment: { windForce: 0, gravity: 260 },
      steps: [],
      reason: certified ? "surviving" : "ordinary",
      diagnostics: { certified },
    });
    const uncertified = entry(1, { kind: "combat", event: { kind: "ai-detail", observation: makeObservation(false) } });
    uncertified.context = { players: f.players, windForce: 0 };
    const certified = entry(2, { kind: "combat", event: { kind: "ai-detail", observation: makeObservation(true) } });
    certified.context = { players: f.players, windForce: 0 };
    await indexEntry(disk, uncertified, { path: "journal/part-000001.jsonl", offset: 0, length: 100 }, undefined, 1000);
    await indexEntry(disk, certified, { path: "journal/part-000001.jsonl", offset: 100, length: 100 }, undefined, 1000);

    const viewId = await identity("Examen / Review repli non certifié / uncertified fallback");
    expect(await disk.get("views", viewId)).toMatchObject({ label: "Examen / Review repli non certifié / uncertified fallback" });
    const rows: unknown[] = [];
    for await (const row of disk.scan(`view-${viewId}`)) rows.push(row.value);
    expect(rows.some((r) => (r as { sequence: number }).sequence === 1)).toBe(true);
    expect(rows.some((r) => (r as { sequence: number }).sequence === 2)).toBe(false);
  });
  it.each(["view-metadata", "incident-metadata"] as const)(
    "marks the derived report incomplete when %s contains corrupt metadata", async (table) => {
      const disk = new MemoryDisk();
      const viewId = table === "view-metadata"
        ? await identity("Corrupt view")
        : await identity("Examen / Review incident");
      await disk.put("views", viewId, {
        id: viewId,
        label: table === "view-metadata" ? "Corrupt view" : "Examen / Review incident",
      });
      await disk.put(table, table === "view-metadata" ? viewId : "inc-bad", {
        record: { id: "bad" },
        location: { path: "session/incidents/part-000001.jsonl", offset: -1, length: 10 },
        capturedAtSequence: null,
      });

      const manifest = await buildBundle(source([entry(1)]), disk);
      expect(manifest.reportComplete).toBe(false);
      expect(manifest.reportError).toContain("INVALID_REPORT_METADATA");
    },
  );
  it("warns without failing export or masking AbortError when legacy tie cleanup rejects", async () => {
    const input = source([entry(1)]);
    input.status.complete = false;
    input.session.incidents = 2;
    const rows = [
      { key: "a", capturedAtSequence: 5, value: { id: "a" } },
      { key: "b", capturedAtSequence: 5, value: { id: "b" } },
    ];
    input.collection = async (name, after) => name === "incidents"
      ? rows.filter(row => after === undefined || row.key > String(after)).slice(0, 1) : [];

    const clearFailure = new Error("CLEAR_FAILED");
    const disk = new MemoryDisk();
    vi.spyOn(disk, "clear").mockRejectedValue(clearFailure);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const manifest = await buildBundle(input, disk);
    expect(manifest.complete).toBe(false);
    expect(warn).toHaveBeenCalledWith("[Endurance] Legacy incident ties cleanup failed", clearFailure);

    const abortDisk = new MemoryDisk();
    const controller = new AbortController();
    const reason = new DOMException("Aborted", "AbortError");
    vi.spyOn(abortDisk, "clear").mockImplementationOnce(async () => {
      controller.abort(reason);
      throw clearFailure;
    });
    await expect(buildBundle(input, abortDisk, {}, controller.signal)).rejects.toBe(reason);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
