import { emptyArchive, sealArchive, SUPPORTED_BUNDLE_RULES_IDS } from "../../diagnostics/archive";
import { object, validateArchive, validateEventWeatherRules, validateIncidentWeatherRules,
  validateScenarioWeatherRules, validateSessionWeatherRules } from "../../diagnostics/validate";
import type { ArchiveRecord, ShotArchive, TerrainRecord } from "../../diagnostics/types";
import type { BundleManifest, CataloguePage, FileReference, Location } from "./format";
import { exportOptions } from "./format";
import { validateSessionRecord } from "../storage";
import { identity, jsonBytes, lines, readBytes, readJson, safePath, sha256, type BundleDisk } from "./io";

export async function readManifest(disk: BundleDisk): Promise<BundleManifest> {
  const value = await readJson(disk, "manifest.json");
  if (!object(value) || value.format !== "tankwars-endurance-bundle" || value.schemaVersion !== 1) throw new Error("UNSUPPORTED_BUNDLE_SCHEMA");
  if (typeof value.rules !== "string" || !SUPPORTED_BUNDLE_RULES_IDS.has(value.rules) ||
    !object(value.session) || typeof value.session.id !== "string" ||
    typeof value.session.build !== "string" || typeof value.session.gameVersion !== "string" || !object(value.journal) ||
    value.journal.sessionId !== value.session.id || !Number.isSafeInteger(value.journal.persisted) || Number(value.journal.persisted) < 0 ||
    !object(value.options) || !Number.isSafeInteger(value.options.partSizeMiB) || !Number.isSafeInteger(value.options.slowDecisionMs) ||
    typeof value.complete !== "boolean" || typeof value.reportComplete !== "boolean" ||
    (value.catalogue !== null && typeof value.catalogue !== "string") ||
    !(value.catalogueSha256 === null || typeof value.catalogueSha256 === "string") ||
    !(value.derivedCatalogue === null || typeof value.derivedCatalogue === "string") ||
    !(value.derivedCatalogueSha256 === null || typeof value.derivedCatalogueSha256 === "string") ||
    !(value.indexBoundary === null || (Number.isSafeInteger(value.indexBoundary) && Number(value.indexBoundary) >= 0)) ||
    !(value.reportError === null || typeof value.reportError === "string") ||
    !Number.isSafeInteger(value.captureFirst) || Number(value.captureFirst) < 0 ||
    !Number.isSafeInteger(value.captureLast) || Number(value.captureLast) < 0 ||
    !Number.isSafeInteger(value.summaryAtSequence) || Number(value.summaryAtSequence) < 0 ||
    typeof value.unconfirmed !== "boolean" ||
    typeof value.index !== "string" || !value.index.endsWith("index/root.json") || typeof value.generation !== "string" ||
    typeof value.journal.complete !== "boolean" || !(value.journal.error === null || typeof value.journal.error === "string") ||
    !Number.isSafeInteger(value.journal.emitted) || Number(value.journal.emitted) < Number(value.journal.persisted)) throw new Error("INVALID_BUNDLE_MANIFEST");
  const session = validateSessionRecord(value.session);
  validateScenarioWeatherRules(value.terrain, value.rules);
  validateSessionWeatherRules(session, value.rules);
  safePath(value.index);
  exportOptions(value.options);
  return value as unknown as BundleManifest;
}
export async function* catalogueFiles(disk: BundleDisk, manifest: BundleManifest): AsyncIterable<FileReference> {
  let path = manifest.catalogue, expectedHash = manifest.catalogueSha256, pages = 0;
  while (path) {
    safePath(path);
    if (await disk.get(`read-catalogue-${manifest.generation}`, path) !== undefined) throw new Error("CATALOGUE_CYCLE_OR_DUPLICATE");
    await disk.put(`read-catalogue-${manifest.generation}`, path, ++pages);
    const raw = await readBytes(disk, path);
    if (await sha256(raw) !== expectedHash) throw new Error("CATALOGUE_INTEGRITY_FAILED");
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (!object(value) || !Array.isArray(value.files) || value.files.length > 256 ||
      (value.next !== null && typeof value.next !== "string")) throw new Error("INVALID_CATALOGUE");
    const page = value as unknown as CataloguePage;
    for (const file of page.files) {
      if (!object(file) || typeof file.path !== "string" || typeof file.sha256 !== "string" ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !Number.isSafeInteger(file.count) || file.count < 0) throw new Error("INVALID_FILE_REFERENCE");
      safePath(file.path); yield file;
    }
    path = page.next;
    expectedHash = page.nextSha256;
  }
}
async function loadCatalogue(disk: BundleDisk, manifest: BundleManifest, table: "read-files" | "derived-files" = "read-files"): Promise<void> {
  // Persistent map, never a root list proportional to the session.
  const stateKey = `${table}:${manifest.generation}`;
  if (await disk.get("read-state", stateKey)) return;
  let sawRootIndex = false;
  for await (const file of catalogueFiles(disk, manifest)) {
    const prior = await disk.get(table, file.path);
    // index.html at the bundle root is rewritten for each published generation.
    const allowCrossGenerationRootUpdate = table === "derived-files" && file.path === "index.html" && !sawRootIndex;
    if (file.path === "index.html") sawRootIndex = true;
    if (prior && !allowCrossGenerationRootUpdate && JSON.stringify(prior) !== JSON.stringify(file)) throw new Error("BUNDLE_REFERENCE_CHANGED");
    await disk.put(table, file.path, file);
  }
  await disk.put("read-state", stateKey, true);
}
export async function verifyFile(disk: BundleDisk, path: string): Promise<void> {
  safePath(path);
  if (await disk.get("verified-files", path)) return;
  const reference = (await disk.get("read-files", path) ?? await disk.get("derived-files", path)) as FileReference | undefined;
  if (!reference) throw new Error("UNREFERENCED_BUNDLE_FILE");
  const bytes = await readBytes(disk, path);
  if (bytes.length !== reference.bytes || await sha256(bytes) !== reference.sha256) throw new Error("BUNDLE_FILE_INTEGRITY_FAILED");
  if (path.endsWith(".jsonl")) {
    let count = 0; for (const byte of bytes) if (byte === 10) count++;
    if (count !== reference.count || bytes.at(-1) !== 10) throw new Error("BUNDLE_RECORD_COUNT_MISMATCH");
  }
  await disk.put("verified-files", path, true);
}
async function locationJson(disk: BundleDisk, location: Location): Promise<unknown> {
  if (!object(location) || !Number.isSafeInteger(location.offset) || location.offset < 0 || !Number.isSafeInteger(location.length) || location.length <= 0) throw new Error("INVALID_BYTE_RANGE");
  await verifyFile(disk, location.path);
  const bytes = await readBytes(disk, location.path, location.offset, location.length);
  if (bytes.length !== location.length || bytes.at(-1) !== 10) throw new Error("INCOMPLETE_BYTE_RANGE");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
/** A standalone archive can choose its dimensions. A bundle has one validated session geometry. */
function requireSessionDimensions(value: unknown, runtime: BundleManifest["session"]["runtime"]): void {
  if (!object(value) || value.width !== runtime.width || value.height !== runtime.height) {
    throw new Error("BUNDLE_DIMENSION_MISMATCH");
  }
}

/** Checks what the reader needs from a JSONL record before validateArchive can see it with its terrain. */
function snapshotTerrainId({ input }: Record<string, unknown>): string | undefined {
  if (!object(input)) throw new Error("INVALID_ARCHIVE_RECORD");
  if (!("snapshot" in input)) return undefined;
  if (!object(input.snapshot) || typeof input.snapshot.terrainId !== "string") throw new Error("MISSING_TERRAIN_REFERENCE");
  return input.snapshot.terrainId;
}

async function terrain(disk: BundleDisk, id: string, manifest: BundleManifest): Promise<TerrainRecord> {
  const path = `index/terrains/${await identity(id)}.json`;
  await verifyFile(disk, path);
  const ref = await readJson(disk, path);
  if (!object(ref) || ref.id !== id || !object(ref.location)) throw new Error("MISSING_TERRAIN_REFERENCE");
  const value = await locationJson(disk, ref.location as unknown as Location);
  if (!object(value) || value.id !== id) throw new Error("MISSING_TERRAIN_REFERENCE");
  requireSessionDimensions(value, manifest.session.runtime);
  return value as unknown as TerrainRecord;
}
function archiveHeader(manifest: BundleManifest): ShotArchive {
  return { ...emptyArchive(manifest.session.id, manifest.session.build), gameVersion: manifest.session.gameVersion,
    rules: manifest.rules, complete: manifest.journal.complete, error: manifest.journal.error };
}
async function readIndexedShot(disk: BundleDisk, hash: string, key?: string): Promise<{ archive: ShotArchive; shotKey: string }> {
  const manifest = await readManifest(disk); await loadCatalogue(disk, manifest);
  if (manifest.derivedCatalogue) {
    const derivedManifest = { ...manifest, generation: `${manifest.generation}-derived`, catalogue: manifest.derivedCatalogue, catalogueSha256: manifest.derivedCatalogueSha256 };
    await loadCatalogue(disk, derivedManifest, "derived-files");
  }
  const prefix = manifest.index.slice(0, -"index/root.json".length);
  let path: string | null = `${prefix}index/shots/${hash}.json`;
  const records: ArchiveRecord[] = [], terrains = new Map<string, TerrainRecord>();
  let previous = 0;
  const visited = new Set<string>();
  while (path) {
    if (visited.has(path)) throw new Error("INVALID_SHOT_INDEX");
    visited.add(path);
    await verifyFile(disk, path);
    const page = await readJson(disk, path);
    if (!object(page) || typeof page.shotKey !== "string" || !Array.isArray(page.refs) || page.refs.length > 256 ||
      (page.next !== null && (typeof page.next !== "string" || page.next.length === 0))) throw new Error("INVALID_SHOT_INDEX");
    if (key === undefined) {
      if (await identity(page.shotKey) !== hash) throw new Error("INVALID_SHOT_INDEX");
      key = page.shotKey;
    } else if (page.shotKey !== key) throw new Error("INVALID_SHOT_INDEX");
    for (const ref of page.refs) {
      if (!object(ref) || !object(ref.location)) throw new Error("INVALID_CAPTURE_REFERENCE");
      // Validation advances a strict sequence and retains only this shot's context.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const value = await locationJson(disk, ref.location as unknown as Location);
      if (!object(value) || value.journalSequence !== ref.journalSequence || !object(value.record) || value.record.sequence !== ref.sequence || Number(value.record.sequence) <= previous) throw new Error("INVALID_CAPTURE_REFERENCE");
      const terrainId = snapshotTerrainId(value.record);
      const record = value.record as unknown as ArchiveRecord; previous = record.sequence;
      records.push(record);
      if (terrainId !== undefined && !terrains.has(terrainId)) terrains.set(terrainId, await terrain(disk, terrainId, manifest));
    }
    path = page.next !== null ? prefix + page.next : null;
  }
  if (key === undefined || !records.some(r => r.shotKey === key && r.input.kind === "pre-shot")) throw new Error("SHOT_NOT_FOUND");
  const archive = validateArchive(sealArchive({ ...archiveHeader(manifest), records, terrains: [...terrains.values()],
    firstSequence: records[0]?.sequence ?? 0, lastSequence: records.at(-1)?.sequence ?? 0 }));
  return { archive, shotKey: key };
}
export async function extractShot(disk: BundleDisk, key: string): Promise<ShotArchive> {
  return (await readIndexedShot(disk, await identity(key), key)).archive;
}
export async function extractShotByHash(disk: BundleDisk, hash: string): Promise<{ archive: ShotArchive; shotKey: string }> {
  if (hash.length !== 64 || /[^0-9a-f]/.test(hash)) throw new Error("INVALID_SHOT_HASH");
  return readIndexedShot(disk, hash);
}

async function* recoveryRows(disk: BundleDisk, prefix: string): AsyncIterable<Record<string, unknown>> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const row of disk.scan("read-files", prefix)) {
    for await (const line of lines(disk, row.key)) {
      const value: unknown = JSON.parse(decoder.decode(line.bytes));
      // The exporter writes only objects here: any other value could hide a record from the weather checks.
      if (!object(value)) throw new Error("INVALID_RECOVERY_RECORD");
      yield value;
    }
  }
}

/** Check retained copies without extending either confirmed sequence or requiring missing dependencies. */
async function validateRecoveryRecords(disk: BundleDisk, { rules, session }: BundleManifest): Promise<void> {
  for await (const { event, context } of recoveryRows(disk, "unconfirmed/journal/")) {
    validateEventWeatherRules(event, rules, context, session.runtime.height);
    // Pending archive writes have no corresponding record in captures/.
    if (object(event) && event.kind === "archive" && object(event.write)) {
      const { record, terrains } = event.write;
      if (object(record) && object(record.input)) {
        if ("snapshot" in record.input) requireSessionDimensions(record.input.snapshot, session.runtime);
        validateEventWeatherRules(record.input, rules, undefined, session.runtime.height);
      }
      if (Array.isArray(terrains)) for (const t of terrains) requireSessionDimensions(t, session.runtime);
    }
  }
  for await (const copy of recoveryRows(disk, "unconfirmed/terrains/")) requireSessionDimensions(copy, session.runtime);
  for await (const { record } of recoveryRows(disk, "session/incidents/")) validateIncidentWeatherRules(record, rules, session.runtime.height);
  for await (const { record } of recoveryRows(disk, "session/blocks/")) validateSessionWeatherRules(record, rules);
  for await (const { session: storedSession } of recoveryRows(disk, "session/metadata/")) validateSessionWeatherRules(storedSession, rules);
}

export async function validateBundle(disk: BundleDisk): Promise<BundleManifest> {
  const manifest = await readManifest(disk); await loadCatalogue(disk, manifest);
  for await (const row of disk.scan("read-files")) await verifyFile(disk, row.key);
  // Sequence ordering is global even when catalog pages are linked backwards.
  let journalSequence = 0, captureSequence = 0, journalArchives = 0;
  for await (const row of disk.scan("read-files", "terrains/")) {
    for await (const line of lines(disk, row.key)) {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line.bytes));
      if (!object(value) || typeof value.id !== "string" || await disk.get("validated-terrains", value.id)) throw new Error("DUPLICATE_TERRAIN_ID");
      validateArchive({ ...archiveHeader(manifest), records: [], terrains: [value as unknown as TerrainRecord] });
      requireSessionDimensions(value, manifest.session.runtime);
      await disk.put("validated-terrains", value.id, { path: row.key, offset: line.offset, length: line.bytes.length });
    }
  }
  for await (const row of disk.scan("read-files", "journal/")) {
    for await (const line of lines(disk, row.key)) {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line.bytes));
      if (!object(value) || value.sessionId !== manifest.session.id || value.sequence !== ++journalSequence) throw new Error("JOURNAL_SEQUENCE_GAP");
      validateEventWeatherRules(value.event, manifest.rules, value.context, manifest.session.runtime.height);
      if (object(value.event) && value.event.kind === "archive") {
        const { write } = value.event;
        if (!object(write) || !object(write.record)) throw new Error("INVALID_ARCHIVE_RECORD");
        // Storage keeps terrains apart and confirms an empty list. A copy left here still belongs to this session.
        if (Array.isArray(write.terrains)) for (const t of write.terrains) requireSessionDimensions(t, manifest.session.runtime);
        journalArchives++;
        await disk.put("journal-captures", String(journalSequence), await sha256(jsonBytes(write.record)));
      }
    }
  }
  if (journalSequence !== manifest.journal.persisted) throw new Error("JOURNAL_BOUNDARY_MISMATCH");
  // The exporter writes exactly one capture per confirmed archive write. Each capture below must match its
  // own journal write, so equal counts leave no confirmed write outside the full record validation.
  if (journalArchives !== manifest.captureLast) throw new Error("CAPTURE_BOUNDARY_MISMATCH");
  for await (const row of disk.scan("read-files", "captures/")) {
    for await (const line of lines(disk, row.key)) {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line.bytes));
      if (!object(value) || !object(value.record) || value.record.sequence !== ++captureSequence) throw new Error("CAPTURE_SEQUENCE_GAP");
      const record = value.record as unknown as ArchiveRecord;
      if (await disk.get("journal-captures", String(value.journalSequence)) !== await sha256(jsonBytes(record))) throw new Error("CAPTURE_JOURNAL_MISMATCH");
      const terrainId = snapshotTerrainId(value.record);
      const dependencies = terrainId !== undefined ? [await terrain(disk, terrainId, manifest)] : [];
      validateArchive({ ...archiveHeader(manifest), records: [record], terrains: dependencies, firstSequence: record.sequence, lastSequence: record.sequence });
      // validateArchive ties snapshots to their terrain. A standalone observation has no such dependency.
      if (terrainId === undefined) validateEventWeatherRules(record.input, manifest.rules, undefined, manifest.session.runtime.height);
      if (record.input.kind === "pre-shot") {
        if (typeof record.shotKey !== "string" || await disk.get("validated-shots", record.shotKey)) throw new Error("DUPLICATE_SHOT_KEY");
        await disk.put("validated-shots", record.shotKey, true);
      }
    }
  }
  if (captureSequence !== manifest.captureLast) throw new Error("CAPTURE_BOUNDARY_MISMATCH");
  await validateRecoveryRecords(disk, manifest);
  return manifest;
}
