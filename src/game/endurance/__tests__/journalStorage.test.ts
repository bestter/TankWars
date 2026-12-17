import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexedEnduranceStorage } from "../storage";
import type { JournalEntry, JournalStatus } from "../journal";

beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange); });
afterEach(() => vi.unstubAllGlobals());
const status: JournalStatus = { schemaVersion: 1, sessionId: "s", emitted: 300, persisted: 300, complete: false, error: null };
const rows: JournalEntry[] = Array.from({ length: 300 }, (_, i) => ({
  schemaVersion: 1, sessionId: "s", sequence: i + 1, at: "2026-01-01", atMs: i,
  blockId: null, blockIndex: 0, seed: null, round: 0, turn: 0, phase: "PREPARATION", decisionId: null,
  event: { kind: "session-start", metadata: {} }, context: null, contextError: null,
}));
describe("additive IndexedDB journal migration", () => {
  it("preserves v1 records, pages the journal in sequence and atomically rejects duplicate sequences", async () => {
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("tankwars-endurance", 1);
      request.onupgradeneeded = () => {
        for (const name of ["sessions", "blocks", "rounds", "incidents"]) {
          const store = request.result.createObjectStore(name, { keyPath: "id" });
          store.createIndex(name === "sessions" ? "startedAt" : "sessionId", name === "sessions" ? "startedAt" : "sessionId");
        }
      };
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = old.transaction("blocks", "readwrite"); tx.objectStore("blocks").put({ id: "legacy", sessionId: "old", marker: 1 });
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    }); old.close();
    const storage = new IndexedEnduranceStorage();
    expect(await storage.journalStatus("old")).toBeNull();
    await storage.appendJournal(rows.slice(0, 256), { ...status, emitted: 256, persisted: 256 });
    await storage.appendJournal(rows.slice(256), status);
    expect(await storage.readJournal("s", 0, 256)).toEqual(rows.slice(0, 256));
    expect(await storage.readJournal("s", 256, 256)).toEqual(rows.slice(256));
    expect(await storage.readJournal("other", 0, 256)).toEqual([]);
    await expect(storage.appendJournal([rows[0]], { ...status, complete: true })).rejects.toThrow();
    expect(await storage.journalStatus("s")).toEqual(status);
    await expect(storage.readJournal("s", -1, 256)).rejects.toThrow("INVALID_JOURNAL_PAGE");
    await expect(storage.readJournal("s", 0, 257)).rejects.toThrow("INVALID_JOURNAL_PAGE");
    const check = await new Promise<IDBDatabase>(resolve => { const r = indexedDB.open("tankwars-endurance", 3); r.onsuccess = () => resolve(r.result); });
    const legacy = await new Promise<unknown>(resolve => { const r = check.transaction("blocks").objectStore("blocks").get("legacy"); r.onsuccess = () => resolve(r.result); });
    expect(legacy).toEqual({ id: "legacy", sessionId: "old", marker: 1 }); check.close(); storage.close();
  });
});
describe("stored collection checkpoints", () => {
  const incident = (id: string, fields: Record<string, unknown>) => ({
    id, sessionId: "s", reason: "TEST", kind: "warning", recent: [], ...fields,
  });
  async function write(record: Record<string, unknown>): Promise<IndexedEnduranceStorage> {
    const storage = new IndexedEnduranceStorage(); await storage.journalStatus("s");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("tankwars-endurance", 3);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("incidents", "readwrite"); tx.objectStore("incidents").put(record);
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    });
    db.close();
    return storage;
  }
  it.each([[undefined, null], [null, null], [0, 0], [7, 7]])("reads checkpoint sequence %s as %s", async (stored, expected) => {
    const storage = await write(incident("i", stored === undefined ? {} : { bundleCheckpointSequence: stored }));
    expect(await storage.collectionPage("incidents", "s")).toEqual([{
      key: "i", value: incident("i", {}), capturedAtSequence: expected,
    }]);
    storage.close();
  });
  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "3", true, {}])(
    "rejects a corrupt checkpoint sequence (%s) instead of treating the record as unconfirmed", async stored => {
      const storage = await write(incident("i", { bundleCheckpointSequence: stored }));
      await expect(storage.collectionPage("incidents", "s")).rejects.toThrow("INVALID_CHECKPOINT_SEQUENCE");
      storage.close();
    },
  );
  it.each([0, 1.5, "2"])("rejects a corrupt incident ordinal (%s)", async stored => {
    const storage = await write(incident("i", { bundleCheckpointSequence: 3, bundleIncidentOrdinal: stored }));
    await expect(storage.collectionPage("incidents", "s")).rejects.toThrow("INVALID_INCIDENT_ORDINAL");
    storage.close();
  });
});
