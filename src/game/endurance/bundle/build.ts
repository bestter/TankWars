import { scenarioProvenance } from "../scenario";
import { emptyArchive, RULES_ID } from "../../diagnostics/archive";
import { validateArchive } from "../../diagnostics/validate";
import type { ArchiveRecord, TerrainRecord } from "../../diagnostics/types";
import type { JournalEntry, JournalStatus } from "../journal";
import type { SessionRecord } from "../types";
import { formatJournalTextPage } from "../journalJsonl";
import type { CollectionRow, EnduranceStorage } from "../storage";
import { Catalogue, exportOptions, PartWriter, publishDerived, type BundleManifest, type ExportOptions, type Location } from "./format";
import { cancellableDisk, escapeHtml, identity, jsonBytes, one, safeRelativeHref, sha256, type BundleDisk } from "./io";
import { indexCollection, indexEntry, renderReport } from "./report";

export interface BundleSource {
  session: SessionRecord; status: JournalStatus;
  journal(after: number): Promise<JournalEntry[]>;
  terrain(id: string): Promise<TerrainRecord>;
  collection(name: "blocks" | "rounds" | "incidents", after?: IDBValidKey, signal?: AbortSignal): Promise<CollectionRow[]>;
  pending?: readonly JournalEntry[];
}
export function storedBundleSource(storage: EnduranceStorage, session: SessionRecord, status: JournalStatus): BundleSource {
  if (!storage.readJournal || !storage.readTerrain || !storage.collectionPage) throw new Error("BUNDLE_PAGINATION_UNAVAILABLE");
  return { session: structuredClone(session), status: { ...status },
    journal: after => storage.readJournal!(session.id, after, 256),
    terrain: id => storage.readTerrain!(id),
    collection: (name, after, signal) => storage.collectionPage!(name, session.id, after, signal) };
}
export interface BundleProgress { stage: string; sequence: number; upper: number }
async function rememberUnconfirmedTerrain(disk: BundleDisk, terrain: TerrainRecord): Promise<boolean> {
  const previous = await disk.get("unconfirmed-terrains", terrain.id);
  if (previous !== undefined) {
    if (JSON.stringify(previous) !== JSON.stringify(terrain)) throw new Error("TERRAIN_ID_COLLISION");
    return false;
  }
  await disk.put("unconfirmed-terrains", terrain.id, terrain);
  return true;
}
export async function buildBundle(source: BundleSource, target: BundleDisk, input: Partial<ExportOptions> = {},
  signal?: AbortSignal, progress: (value: BundleProgress) => void = () => {}): Promise<BundleManifest> {
  signal?.throwIfAborted();
  const disk = cancellableDisk(target, signal);
  const options = exportOptions(input), limit = options.partSizeMiB * 1048576;
  const catalogue = new Catalogue(disk, limit), publish = catalogue.add.bind(catalogue);
  const previous = await disk.get("export-state", "manifest") as BundleManifest | undefined;
  signal?.throwIfAborted();
  const generationNumber = Number(await disk.get("export-state", "generation") ?? 0) + 1;
  signal?.throwIfAborted();
  await disk.put("export-state", "generation", generationNumber);
  if (previous && (previous.session.id !== source.session.id || JSON.stringify(previous.options) !== JSON.stringify(options) || previous.journal.persisted > source.status.persisted)) throw new Error("EXPORT_GENERATION_MISMATCH");
  signal?.throwIfAborted();
  await catalogue.restore(previous?.catalogue ?? null, previous?.catalogueSha256 ?? null);
  signal?.throwIfAborted();
  const journal = new PartWriter(disk, "journal", limit, publish);
  const captures = new PartWriter(disk, "captures", limit, publish);
  const terrains = new PartWriter(disk, "terrains", limit, publish);
  const manifest: BundleManifest = { format: "tankwars-endurance-bundle", schemaVersion: 1, terrain: scenarioProvenance(source.session.config.scenario),
    generation: `${source.status.persisted}-${generationNumber}-${Date.now()}`, createdAt: new Date().toISOString(),
    session: structuredClone(source.session), journal: { ...source.status }, options, rules: RULES_ID,
    catalogue: null, catalogueSha256: null, index: previous?.index ?? "index/root.json", complete: source.status.error === null,
    reportComplete: false, reportError: null, captureFirst: previous?.captureFirst ?? 0, captureLast: previous?.captureLast ?? 0,
    summaryAtSequence: source.status.persisted, unconfirmed: Boolean(source.pending?.length),
    derivedCatalogue: previous?.derivedCatalogue ?? null, derivedCatalogueSha256: previous?.derivedCatalogueSha256 ?? null,
    indexBoundary: previous?.indexBoundary ?? null };
  const addTerrain = async (id: string, supplied?: TerrainRecord) => {
    signal?.throwIfAborted();
    const prior = await disk.get("terrains", id);
    signal?.throwIfAborted();
    if (prior !== undefined && !supplied) return;
    const value = supplied ?? await source.terrain(id);
    signal?.throwIfAborted();
    if (prior !== undefined) {
      if (supplied && JSON.stringify(await disk.get("terrain-content", id)) !== JSON.stringify(value)) throw new Error("TERRAIN_ID_COLLISION");
      return;
    }
    validateArchive({ ...emptyArchive(source.session.id, source.session.build), terrains: [value] });
    const location = await terrains.append(jsonBytes(value));
    await disk.put("terrains", id, location); await disk.put("terrain-content", id, value);
    const path = `index/terrains/${await identity(id)}.json`, bytes = jsonBytes({ id, location });
    await disk.write(path, one(bytes));
    await publish({ path, type: "terrain-index", order: 0, bytes: bytes.length, sha256: await sha256(bytes), count: 1,
      firstSequence: null, lastSequence: null, oversized: bytes.length > limit });
  };
  const scenario = source.session.config.scenario;
  // A failed first write leaves the initial terrain in the unconfirmed suffix only.
  const pendingScenario = scenario && source.pending?.some(entry => entry.sequence > source.status.persisted &&
    entry.event.kind === "archive" && entry.event.write.terrains.some(terrain => terrain.id === scenario.terrainId));
  if (scenario && !pendingScenario) await addTerrain(scenario.terrainId);
  let after = previous?.journal.persisted ?? 0;
  while (after < source.status.persisted) {
    signal?.throwIfAborted();
    // A fixed confirmed upper boundary excludes later writes without pausing combat.
    const rows = await source.journal(after);
    signal?.throwIfAborted();
    formatJournalTextPage(rows, source.session.id, after, 256, source.status);
    for (const entry of rows) {
      signal?.throwIfAborted();
      if (entry.sequence > source.status.persisted) break;
      const location = await journal.append(jsonBytes(entry), entry.sequence);
      let capture: { record: ArchiveRecord; location: Location } | undefined;
      if (entry.event.kind === "archive") {
        const { record, terrains: supplied } = entry.event.write;
        if (record.sequence !== manifest.captureLast + 1) throw new Error("CAPTURE_SEQUENCE_GAP");
        manifest.captureFirst ||= record.sequence; manifest.captureLast = record.sequence;
        // Terrain deduplication and byte offsets share one ordered writer.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        for (const terrain of supplied) await addTerrain(terrain.id, terrain);
        if ("snapshot" in record.input) await addTerrain(record.input.snapshot.terrainId);
        const dependencies = "snapshot" in record.input ? [await disk.get("terrain-content", record.input.snapshot.terrainId) as TerrainRecord] : [];
        validateArchive({ ...emptyArchive(source.session.id, source.session.build), gameVersion: source.session.gameVersion,
          records: [record], terrains: dependencies, firstSequence: record.sequence, lastSequence: record.sequence });
        if (record.input.kind === "pre-shot") {
          if (record.shotKey === null || await disk.get("recorded-shots", record.shotKey)) throw new Error("DUPLICATE_SHOT_KEY");
          await disk.put("recorded-shots", record.shotKey, true);
        }
        capture = { record, location: await captures.append(jsonBytes({ journalSequence: entry.sequence, record }), entry.sequence) };
        await disk.put("captures", String(record.sequence).padStart(16, "0"), { ...capture, journalSequence: entry.sequence });
      }
      await indexEntry(disk, entry, location, capture, options.slowDecisionMs);
      after = entry.sequence;
    }
    signal?.throwIfAborted();
    progress({ stage: "data", sequence: after, upper: source.status.persisted });
  }
  signal?.throwIfAborted();
  await journal.flush();
  signal?.throwIfAborted();
  await captures.flush();
  signal?.throwIfAborted();
  await terrains.flush();
  for (const name of ["blocks", "rounds", "incidents"] as const) {
    const writer = new PartWriter(disk, `session/${name}`, limit, publish);
    let cursor: IDBValidKey | undefined;
    let seen = 0;
    let wroteLegacyTies = false;
    let latest: { sequence: number; key: string; value: unknown; ordered: boolean; tiesPrefix?: string } | undefined;
    const append = async (key: string, value: unknown, capturedAtSequence: number | null) => {
      // An incident record never changes, but its confirmation can: a later export
      // appends it again once its checkpoint enters the journal. Blocks and rounds
      // keep a value-only signature, since every checkpoint moves their sequence.
      const signature = await identity(JSON.stringify(name === "incidents" ? { capturedAtSequence, value } : value));
      if (await disk.get(`collection-${name}`, key) === signature) return;
      const location = await writer.append(jsonBytes({ capturedAtSequence, exportedAtSequence: source.status.persisted, record: value }));
      await indexCollection(disk, name, value, location, capturedAtSequence);
      await disk.put(`collection-${name}`, key, signature);
    };
    const collect = async (row: CollectionRow) => {
      const { value, capturedAtSequence: sequence = null } = row;
      const key = typeof value === "object" && value !== null && "id" in value ? String(value.id) : JSON.stringify(row.key);
      const newer = sequence !== null && sequence > source.status.persisted;
      // Several incidents can share the last sequence after an exhausted action.
      // Only the ordinal recorded with the frozen session count identifies its last incident.
      if (name === "incidents" && !source.status.complete && sequence !== null &&
          (newer || !(await disk.get("confirmed-incidents", key)))) {
        const ordered = row.incidentOrdinal !== undefined;
        if (ordered && row.incidentOrdinal !== source.session.incidents) return;
        // At the same sequence, the recorded ordinal outranks rows without one.
        if (!latest || sequence > latest.sequence || (sequence === latest.sequence && ordered && !latest.ordered)) {
          latest = { sequence, key, value, ordered };
        } else if (sequence === latest.sequence && !ordered && !latest.ordered) {
          // Older databases have no ordinal. Keep every tie on disk rather than
          // inferring chronology from UUIDs or buffering incident payloads in RAM.
          latest.tiesPrefix ??= `${manifest.generation}/${sequence}/`;
          wroteLegacyTies = true;
          await disk.put("legacy-incident-ties", latest.tiesPrefix + key, value);
        }
        return;
      }
      if (!newer) await append(key, value, sequence);
    };
    for (;;) {
      signal?.throwIfAborted();
      const rows = await source.collection(name, cursor, signal);
      signal?.throwIfAborted();
      if (!rows.length) break;
      seen += rows.length;
      for (const row of rows) {
        signal?.throwIfAborted();
        // Each row advances the same bounded writer and its publication cursor.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await collect(row);
      }
      cursor = rows[rows.length - 1].key;
    }
    // A later checkpoint in another tab can add incidents after the session snapshot was frozen,
    // even while these pages are read. The frozen ordinal proves the candidate's membership on
    // its own; only legacy rows without one still depend on the frozen incident count.
    if (latest && (latest.ordered || seen === source.session.incidents)) {
      manifest.complete = false;
      await append(latest.key, latest.value, null);
      if (latest.tiesPrefix) {
        for await (const { key, value } of disk.scan("legacy-incident-ties", latest.tiesPrefix)) {
          signal?.throwIfAborted();
          await append(key.slice(latest.tiesPrefix.length), value, null);
        }
      }
    }
    signal?.throwIfAborted();
    await writer.flush();
    // Only a successful collection needs to free scratch rows for reuse. On failure
    // the owner disposes of the entire disk under the shared cleanup deadline.
    if (wroteLegacyTies) {
      try {
        await disk.clear?.("legacy-incident-ties", `${manifest.generation}/`);
      } catch (error) {
        signal?.throwIfAborted();
        console.warn("[Endurance] Legacy incident ties cleanup failed", error);
      }
    }
  }
  signal?.throwIfAborted();
  const sessionWriter = new PartWriter(disk, "session/metadata", limit, publish);
  await sessionWriter.append(jsonBytes({ session: source.session, journal: source.status, capturedAtSequence: source.status.persisted }));
  signal?.throwIfAborted();
  await sessionWriter.flush();
  if (source.pending?.length) {
    // The automatic report and later ZIPs share immutable parts. Only actual
    // queued entries count here: emitted can advance after the queue has failed.
    const published = Math.max(source.status.persisted, Number(await disk.get("export-state", "unconfirmed-through") ?? 0));
    let through = published;
    const newTerrains = new Set<string>();
    const pending = new PartWriter(disk, "unconfirmed/journal", limit, publish);
    for (const entry of source.pending) {
      signal?.throwIfAborted();
      if (entry.sequence <= through) continue;
      // Preserve the unconfirmed native suffix's sequence and byte offsets.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await pending.append(jsonBytes(entry), entry.sequence);
      through = entry.sequence;
      if (entry.event.kind === "archive") for (const terrain of entry.event.write.terrains) {
        signal?.throwIfAborted();
        // The dependency map must finish each update before the next suffix record.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        if (await rememberUnconfirmedTerrain(disk, terrain)) newTerrains.add(terrain.id);
      }
    }
    signal?.throwIfAborted();
    await pending.flush();
    if (newTerrains.size) {
      const dependencies = new PartWriter(disk, "unconfirmed/terrains", limit, publish);
      // Terrain fingerprints are ASCII, so this matches the index's key order.
      for (const id of [...newTerrains].toSorted()) {
        signal?.throwIfAborted();
        // Keep part appends ordered and read only terrain added by this preparation.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const terrain = await disk.get("unconfirmed-terrains", id);
        if (terrain === undefined) throw new Error("MISSING_UNCONFIRMED_TERRAIN");
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await dependencies.append(jsonBytes(terrain));
      }
      signal?.throwIfAborted();
      await dependencies.flush();
    }
    if (through > published) await disk.put("export-state", "unconfirmed-through", through);
  }
  signal?.throwIfAborted();
  await catalogue.flush(); manifest.catalogue = catalogue.head;
  manifest.catalogueSha256 = catalogue.headSha256;
  // Data manifest remains usable even when derived views cannot be generated.
  signal?.throwIfAborted();
  await disk.write("manifest.json", one(jsonBytes(manifest)));
  signal?.throwIfAborted();
  try {
    progress({ stage: "report", sequence: after, upper: source.status.persisted });
    const prefix = `derived/${manifest.generation}/`;
    await renderReport(target, manifest, signal, prefix);
    signal?.throwIfAborted();
    await disk.write("index.html", one(new TextEncoder().encode(`<!doctype html><meta charset="utf-8"><title>Endurance</title><a href="${prefix}index.html">Rapport hors ligne / Offline report</a><p>Borne / Boundary: ${manifest.journal.persisted}</p><p>Signé / Signed : Codex — GPT-6</p>`)));
    signal?.throwIfAborted();
    await publishDerived(target, manifest, prefix, signal);
    manifest.index = `${prefix}index/root.json`;
    manifest.reportComplete = true;
  } catch (error) {
    signal?.throwIfAborted();
    manifest.reportError = `rapport incomplet / report incomplete: ${String(error)}`;
    console.warn("[Endurance] Derived report failed", error);
    try {
      const rawPath = previous?.index?.replace("index/root.json", "index.html") ?? "";
      const safeHref = safeRelativeHref(rawPath);
      const link = safeHref !== "#" && previous ? `<a href="${safeHref}">Dernier rapport / Last report (${escapeHtml(previous.indexBoundary)})</a>` : "";
      await disk.write("index.html", one(new TextEncoder().encode(`<!doctype html><meta charset="utf-8"><title>Rapport incomplet / Incomplete report</title><h1>Rapport incomplet / Incomplete report</h1><p>Données confirmées / Confirmed data: ${manifest.journal.persisted}</p>${link}<p>Régénération / Regeneration: node Scripts/endurance/build-report.mjs manifest.json --output new-folder</p><p>Signé / Signed : Codex — GPT-6</p>`)));
    } catch (warning) {
      signal?.throwIfAborted();
      console.warn("[Endurance] Incomplete report notice could not be written", warning);
    }
  }
  signal?.throwIfAborted();
  await disk.write("manifest.json", one(jsonBytes(manifest)));
  signal?.throwIfAborted();
  await disk.put("export-state", "manifest", manifest);
  signal?.throwIfAborted();
  if (manifest.reportComplete) {
    try {
      const prefix = `derived/${manifest.generation}/`, catalogPrefix = `catalog-reports/${manifest.generation}/`;
      for await (const row of disk.scan("files")) {
        signal?.throwIfAborted();
        if ((row.key.startsWith("derived/") && !row.key.startsWith(prefix)) ||
          (row.key.startsWith("catalog-reports/") && !row.key.startsWith(catalogPrefix))) {
          await disk.remove(row.key);
          signal?.throwIfAborted();
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.warn("[Endurance] Old derived generation cleanup failed", error);
    }
    signal?.throwIfAborted();
  }
  return manifest;
}
