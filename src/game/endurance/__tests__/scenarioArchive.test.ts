import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import reference from "../../../../Scripts/endurance/scenarios/issue-361-rock-cliff.json";
import { validateScenario, prepareScenarioRound, scenarioProvenance } from "../scenario";
import { IndexedEnduranceStorage, validateSessionRecord } from "../storage";
import { EnduranceSession } from "../session";
import type { EnduranceEvent } from "../types";
import { fixture } from "./helpers";
import { GameEngine } from "../../engine/GameEngine";
import { APEX_GUST_V1_RULES_ID, APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, fingerprint, LEGACY_SHIELD_RULES_ID, LINEAR_WIND_RULES_ID, QUADRATIC_WIND_RULES_ID, RULES_ID, sealArchive, ShotRecorder } from "../../diagnostics/archive";
import { validateArchive } from "../../diagnostics/validate";
import { replayShot } from "../../diagnostics/replay";
import { buildBundle, storedBundleSource } from "../bundle/build";
import { validateBundle, extractShot, readManifest } from "../bundle/read";
import { MemoryDisk } from "./bundleMemory";
import { jsonBytes, sha256 } from "../bundle/io";
import type { BundleManifest, CataloguePage } from "../bundle/format";
import type { ArchiveRecord } from "../../diagnostics/types";
import { BALLISTICS_DT, GUST_DURATION } from "../../engine/projectileMotion";
import { createSeededRNG, resetRNG, setRNG } from "../../../utils/random";
import { makeGameState, makePlayer, makeRoundMap, makeTank } from "../../__tests__/helpers";
import * as wind from "../../wind";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resetRNG(); });

it("rejects a pre-aborted custom-scenario bundle before reading or staging its terrain", async () => {
  const f = fixture();
  const storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession({ ...f.config, scenario: validateScenario(reference) }, storage);
  try {
    await run.start();
    const input = await run.bundleSource();
    const terrain = vi.spyOn(input, "terrain");
    const disk = new MemoryDisk();
    const read = vi.spyOn(disk, "get");
    const signal = AbortSignal.abort();
    await expect(buildBundle(input, disk, {}, signal)).rejects.toBe(signal.reason);
    expect(terrain).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(disk.tables.size).toBe(0);
    expect(disk.files.size).toBe(0);
  } finally {
    await run.stop();
    storage.close();
  }
});

it("exports the unconfirmed initial scenario after the first journal write fails", async () => {
  const f = fixture(), scenario = validateScenario(reference), storage = new IndexedEnduranceStorage();
  const write = vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("quota"));
  const run = new EnduranceSession({ ...f.config, scenario }, storage);
  try {
    await run.start();
    const source = await run.bundleSource();
    expect(write).toHaveBeenCalled();
    expect(source.status).toMatchObject({ persisted: 0, complete: false, error: expect.stringContaining("quota") });
    const initial = source.pending?.flatMap(row => row.event.kind === "archive" ? row.event.write.terrains : []) ?? [];
    expect(initial.map(terrain => terrain.id)).toEqual([scenario.terrainId]);
    const disk = new MemoryDisk(), manifest = await buildBundle(source, disk);
    expect(manifest).toMatchObject({ complete: false, unconfirmed: true, captureLast: 0, journal: { persisted: 0 } });
    expect(await validateBundle(disk)).toEqual(manifest);
    expect(disk.files.get("unconfirmed/terrains/part-000001.jsonl")).toEqual(jsonBytes(initial[0]));
    expect(new TextDecoder().decode(disk.files.get("unconfirmed/journal/part-000001.jsonl")))
      .toBe(source.pending?.map(row => JSON.stringify(row) + "\n").join(""));
    expect([...disk.files.keys()].some(path => path.startsWith("terrains/") || path.startsWith("captures/") || path.startsWith("journal/"))).toBe(false);
    for (const pending of [[], source.pending?.map(row => ({ ...row, sequence: 0 }))]) {
      await expect(buildBundle({ ...source, pending }, new MemoryDisk())).rejects.toThrow("ARCHIVE_DEPENDENCY_MISSING");
    }
  } finally { await run.stop(); storage.close(); }
});

it("persists initial terrain before firing, deduplicates modified terrain, replays shot two and recovers the config", async () => {
  const f = fixture(), scenario = validateScenario(reference), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession({ ...f.config, scenario }, storage);
  await run.start();
  const initial = validateArchive(await run.exportArchive());
  expect(initial.terrains.map(t => t.id)).toEqual([scenario.terrainId]);
  const emptyDisk = new MemoryDisk();
  expect((await buildBundle(await run.bundleSource(), emptyDisk)).terrain).toMatchObject({ mode: "custom", terrainId: scenario.terrainId });
  await validateBundle(emptyDisk);
  expect(JSON.parse(new TextDecoder().decode(emptyDisk.files.get("terrains/part-000001.jsonl"))) as unknown).toEqual(initial.terrains[0]);
  expect([...emptyDisk.files.keys()].some(path => path.startsWith("unconfirmed/"))).toBe(false);
  const engine = new GameEngine(800, 480, { headless: true, gravity: 260, baseShotSpeed: 420 });
  try {
    const prepared = prepareScenarioRound(scenario, run.session.config.players, 1);
    engine.diagnosticSink = input => run.diagnostic(input);
    engine.combatObserver = run; engine.getTurnManager().combatObserver = run;
    run.attach({ stop: () => engine.stop(), context: () => ({ players: [...engine.getTankManager().getPlayers()],
      ...engine.getCombatMap(1), phase: "COMBAT", windForce: 48.2 }) });
    engine.setPlayers(prepared.players.map(p => ({ ...p, isHuman: true })), prepared.map);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (const [index, angle, power] of [[1, 127.5, 96], [0, 60, 40]]) {
      engine.getTurnManager().syncTurn(index);
      const actor = engine.getTankManager().getPlayers()[index]; actor.tank.angle = angle; actor.tank.power = power;
      expect(engine.getTurnManager().tryFire()).toBe(true);
      for (let step = 0; step < 10000 && !engine.getPendingShotResult(); step++) update.call(engine, 1 / 120);
      expect(engine.getPendingShotResult()).not.toBeNull();
      // Apply the ordinary economic settlement before permitting the next shot.

    }
    const archive = validateArchive(await run.exportArchive());
    const shots = archive.records.filter(r => r.input.kind === "pre-shot");
    expect(shots).toHaveLength(2);
    const second = shots[1];
    expect(second.input.kind === "pre-shot" && second.input.snapshot.terrainId).not.toBe(scenario.terrainId);
    expect(archive.terrains.length).toBe(new Set(archive.terrains.map(t => t.id)).size);
    const historicalArchive = validateArchive(sealArchive({ ...archive, rules: LINEAR_WIND_RULES_ID }));
    const replay = replayShot(historicalArchive, second.shotKey!);
    expect(replay).toMatchObject({ complete: true, physicalDivergence: null, economicDivergence: null });
    const disk = new MemoryDisk(); await buildBundle(await run.bundleSource(), disk); await validateBundle(disk);
    const extracted = await extractShot(disk, second.shotKey!);
    expect(replayShot(extracted, second.shotKey!)).toMatchObject({ complete: true, physicalDivergence: null });
    await run.stop(); const saved = await storage.latest();
    expect(saved?.config.scenario).toEqual(scenario);
    expect(validateSessionRecord(saved).config.players[1].tank.position).toEqual({ x: 695.675, y: 339 });
    const legacy = structuredClone(saved!); delete legacy.config.scenario; delete legacy.terrain;
    expect(validateSessionRecord(legacy).config.scenario).toBeUndefined();
    expect(fingerprint({ width: 800, height: 480, heights: scenario.heights, materials: scenario.materials })).toBe(scenario.terrainId);
  } finally { engine.stop(); storage.close(); }
});

it("checks the weather rules of initial-scenario before any shot snapshot exists", async () => {
  const { wind: legacyWind, ...mapFields } = reference;
  expect(legacyWind).toBeTypeOf("number");
  const weather = { model: "gust-v4", baseSpeed: 0, gustSpeed: -300, referenceY: Math.max(...reference.heights) };
  const scenario = validateScenario({ ...mapFields, schemaVersion: 2, weather });
  const storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession({ ...fixture().config, scenario }, storage);
  try {
    await run.start();
    const initial = validateArchive(await run.exportArchive());
    expect(initial.records.every(record => record.input.kind === "boundary")).toBe(true);
    expect(initial.records.some(record => record.input.kind === "boundary" && record.input.status === "initial-scenario")).toBe(true);
    const disk = new MemoryDisk();
    const manifest = await buildBundle(await run.bundleSource(), disk);
    expect(await validateBundle(disk)).toEqual(manifest);
    for (const rules of [LINEAR_WIND_RULES_ID, APEX_GUST_V3_RULES_ID]) {
      expect(() => validateArchive(sealArchive({ ...initial, rules }))).toThrow("INCOMPATIBLE_PHYSICS_RULES");
      disk.files.set("manifest.json", jsonBytes({ ...manifest, rules }));
      await expect(validateBundle(disk)).rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
    }
  } finally { await run.stop(); storage.close(); }
});

it("checks a generated round's journal weather before any shot has been recorded", async () => {
  const { config, host } = fixture(), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession(config, storage);
  const weather = { model: "gust-v4" as const, baseSpeed: 0, gustSpeed: -300, referenceY: 300 };
  try {
    await run.start();
    run.attach({ ...host, context: () => ({ ...host.context(), windForce: 0, weather }) });
    await run.stop();
    const source = await run.bundleSource();
    const rows = await source.journal(0);
    expect(rows.find(row => row.event.kind === "round-start")?.context?.weather).toEqual(weather);
    expect(rows.some(row => row.event.kind === "archive" && "snapshot" in row.event.write.record.input)).toBe(false);
    const disk = new MemoryDisk(), manifest = await buildBundle(source, disk);
    expect(manifest.terrain).toEqual({ mode: "generated" });
    expect(await validateBundle(disk)).toEqual(manifest);
    disk.files.set("manifest.json", jsonBytes({ ...manifest, rules: APEX_GUST_V3_RULES_ID }));
    await expect(validateBundle(disk)).rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
  } finally { await run.stop(); storage.close(); }
});

it("checks imposed weather when only the session-start metadata remains", () => {
  const recorder = new ShotRecorder("before-first-shot");
  const { wind: legacyWind, ...fields } = reference;
  expect(legacyWind).toBeTypeOf("number");
  const weather = { model: "gust-v4", baseSpeed: 0, gustSpeed: 0, referenceY: Math.max(...fields.heights) };
  const scenario = validateScenario({ ...fields, schemaVersion: 2, weather });
  recorder.record({ kind: "boundary", status: "session-start", detail: { kind: "session-start", metadata: { config: { scenario } } } });
  const archive = validateArchive(recorder.export());
  expect(() => validateArchive(sealArchive({ ...archive, rules: APEX_GUST_V3_RULES_ID }))).toThrow("INCOMPATIBLE_PHYSICS_RULES");
});

/** A fresh disk with only these bytes: validation re-verifies every file and catalogue page instead of reusing its read cache. */
function bundleCopy(files: ReadonlyMap<string, Uint8Array>, manifest: BundleManifest): MemoryDisk {
  const disk = new MemoryDisk();
  disk.files = new Map(files);
  disk.files.set("manifest.json", jsonBytes(manifest));
  return disk;
}

it.each([
  ["pending", "gust-v4"], ["checkpoint", "gust-v4"],
  ["pending", "apex-gust-v3"], ["checkpoint", "apex-gust-v3"],
] as const)("checks %s weather (%s) after the generated round's first write fails", async (location, model) => {
  const { config, host, clock } = fixture(), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession(config, storage, clock), reopened = new IndexedEnduranceStorage();
  const weather = { model, baseSpeed: 145, gustSpeed: -75, referenceY: 300 };
  try {
    await run.start();
    const before = await run.bundleSource(), upper = before.status.persisted;
    vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("journal quota"));
    run.attach({ ...host, context: () => ({ ...host.context(), windForce: 0, weather }) });
    if (location === "checkpoint") run.incident("warning", "BEFORE_FIRST_SHOT");
    else await run.readJournalText();
    await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
    let source = await run.bundleSource();
    expect(source.pending?.find(row => row.event.kind === "round-start")?.context?.weather).toEqual(weather);
    if (location === "checkpoint") {
      storage.close();
      const session = await reopened.latest(), status = await reopened.journalStatus(run.session.id);
      if (!session || !status) throw new Error("MISSING_RECOVERY_DATA");
      source = storedBundleSource(reopened, session, status);
    }
    const disk = new MemoryDisk(), manifest = await buildBundle(source, disk);
    expect(manifest).toMatchObject({ complete: false, unconfirmed: location === "pending", terrain: { mode: "generated" },
      summaryAtSequence: upper, journal: { complete: false, persisted: upper } });
    const path = location === "pending" ? "unconfirmed/journal/part-000001.jsonl" : "session/incidents/part-000001.jsonl";
    const expected = location === "pending"
      ? new TextEncoder().encode(source.pending?.map(row => JSON.stringify(row) + "\n").join(""))
      : jsonBytes({ capturedAtSequence: null, exportedAtSequence: upper, record: run.latestIncident });
    expect([...disk.files].filter(([key, bytes]) => !key.startsWith("derived/") &&
      new TextDecoder().decode(bytes).includes('"weather"')).map(([key]) => key)).toEqual([path]);
    expect(await validateBundle(bundleCopy(disk.files, manifest))).toEqual(manifest);
    const historical = { ...manifest, rules: APEX_GUST_V3_RULES_ID };
    const result = validateBundle(bundleCopy(disk.files, historical));
    if (model === "gust-v4") await expect(result).rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
    else expect(await result).toEqual(historical);
    expect(disk.files.get(path)).toEqual(expected);
    expect(manifest.journal).toEqual(source.status);
  } finally { await run.stop(); storage.close(); reopened.close(); }
});

it("checks a snapshot in a partial journal suffix without requiring a confirmed terrain or a full queue", async () => {
  const { config } = fixture(), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession(config, storage), engine = new GameEngine(800, 480, { headless: true });
  try {
    await run.start();
    vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("journal quota"));
    engine.setPlayers([makePlayer({ id: "a", tank: makeTank("ta", 120, 300) }),
      makePlayer({ id: "b", tank: makeTank("tb", 620, 300) })], { ...makeRoundMap(),
      weather: { model: "gust-v4", baseSpeed: 0, gustSpeed: 225, referenceY: 300 } });
    run.diagnostic({ kind: "current", snapshot: engine.captureDiagnosticState() });
    await run.readJournalText();
    await vi.waitFor(() => expect(run.running || run.busy).toBe(false));
    const source = await run.bundleSource(), disk = new MemoryDisk();
    const manifest = await buildBundle(source, disk);
    expect(source.pending?.length).toBeLessThan(source.status.emitted - source.status.persisted);
    expect(manifest.complete).toBe(false);
    expect(await validateBundle(bundleCopy(disk.files, manifest))).toEqual(manifest);
    const historical = { ...manifest, rules: APEX_GUST_V3_RULES_ID };
    await expect(validateBundle(bundleCopy(disk.files, historical))).rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
    const truncated = bundleCopy(disk.files, historical);
    const path = "unconfirmed/journal/part-000001.jsonl";
    truncated.files.set(path, truncated.files.get(path)!.slice(0, -1));
    await expect(validateBundle(truncated)).rejects.toThrow("BUNDLE_FILE_INTEGRITY_FAILED");
  } finally { engine.stop(); await run.stop(); storage.close(); }
});

/** Drops every captures/ part from a one-page catalogue, as if the journal's archive writes had no capture. */
async function withoutCaptures(files: ReadonlyMap<string, Uint8Array>, manifest: BundleManifest) {
  const stripped = new Map([...files].filter(([path]) => !path.startsWith("captures/")));
  const cataloguePath = manifest.catalogue!;
  const catalogue = JSON.parse(new TextDecoder().decode(files.get(cataloguePath))) as CataloguePage;
  expect(catalogue.next).toBeNull();
  const kept = catalogue.files.filter(file => !file.path.startsWith("captures/"));
  expect(kept.length).toBeLessThan(catalogue.files.length);
  const catalogueBytes = jsonBytes({ ...catalogue, files: kept });
  stripped.set(cataloguePath, catalogueBytes);
  return { files: stripped, manifest: { ...manifest, captureFirst: 0, captureLast: 0, catalogueSha256: await sha256(catalogueBytes) } };
}

it("rejects a confirmed journal archive write that has no capture, whatever its weather", async () => {
  const { config } = fixture(), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession(config, storage), engine = new GameEngine(800, 480, { headless: true });
  try {
    await run.start();
    engine.setPlayers([makePlayer({ id: "a", tank: makeTank("ta", 120, 300) }),
      makePlayer({ id: "b", tank: makeTank("tb", 620, 300) })], { ...makeRoundMap(),
      weather: { model: "gust-v4", baseSpeed: 0, gustSpeed: 225, referenceY: 300 } });
    run.diagnostic({ kind: "current", snapshot: engine.captureDiagnosticState() });
    await run.stop();
    const disk = new MemoryDisk(), manifest = await buildBundle(await run.bundleSource(), disk);
    expect(manifest).toMatchObject({ unconfirmed: false, captureLast: expect.any(Number) as number });
    expect(manifest.captureLast).toBeGreaterThan(0);
    // Control: the capture carries the only gust-v4 weather, so its rules check rejects the historical identifier.
    expect(await validateBundle(bundleCopy(disk.files, manifest))).toEqual(manifest);
    await expect(validateBundle(bundleCopy(disk.files, { ...manifest, rules: APEX_GUST_V3_RULES_ID })))
      .rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
    // Without captures/, the journal's archive writes would otherwise escape every record check.
    const orphan = await withoutCaptures(disk.files, manifest);
    for (const rules of [manifest.rules, APEX_GUST_V3_RULES_ID]) {
      await expect(validateBundle(bundleCopy(orphan.files, { ...orphan.manifest, rules })))
        .rejects.toThrow("CAPTURE_BOUNDARY_MISMATCH");
    }
  } finally { engine.stop(); await run.stop(); storage.close(); }
});

/** Replace one JSONL part in a single-page catalogue and re-seal its reference. */
async function replacePart(files: ReadonlyMap<string, Uint8Array>, manifest: BundleManifest, path: string, bytes: Uint8Array) {
  const edited = new Map(files);
  edited.set(path, bytes);
  const cataloguePath = manifest.catalogue!;
  const catalogue = JSON.parse(new TextDecoder().decode(files.get(cataloguePath))) as CataloguePage;
  const reference = catalogue.files.find(file => file.path === path);
  if (!reference) throw new Error(`${path} outside the root catalogue page`);
  const count = bytes.reduce((total, byte) => total + Number(byte === 10), 0);
  Object.assign(reference, { bytes: bytes.length, sha256: await sha256(bytes), count });
  const catalogueBytes = jsonBytes(catalogue);
  edited.set(cataloguePath, catalogueBytes);
  return { files: edited, manifest: { ...manifest, catalogueSha256: await sha256(catalogueBytes) } };
}

type RecordLocation = "confirmed" | "pending";

/** A bundle that holds one real shot on an 800 × 480 terrain and a `current` capture 0.75 s into its flight. */
async function shotBundle(location: RecordLocation, weather?: wind.LocalWeather) {
  const { config } = fixture(), storage = new IndexedEnduranceStorage(), run = new EnduranceSession(config, storage);
  const engine = new GameEngine(800, 480, { headless: true });
  try {
    await run.start();
    // Every later write fails, so the whole shot stays in the unconfirmed suffix.
    if (location === "pending") vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("journal quota"));
    engine.diagnosticSink = input => run.diagnostic(input);
    engine.combatObserver = run; engine.getTurnManager().combatObserver = run;
    run.attach({ stop: () => engine.stop(), context: () => ({ players: [...engine.getTankManager().getPlayers()],
      ...engine.getCombatMap(1), phase: "COMBAT", windForce: 0 }) });
    engine.setPlayers(config.players.map((player, index) => ({ ...player, isHuman: true,
      tank: { ...player.tank, angle: 45, position: { x: 120 + 500 * index, y: 300 } } })), { ...makeRoundMap(), ...(weather && { weather }) });
    expect(engine.getTurnManager().tryFire()).toBe(true);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (let step = 0; step < 90; step++) update.call(engine, BALLISTICS_DT);
    run.diagnostic({ kind: "current", snapshot: engine.captureDiagnosticState() });
    await run.stop();
    const disk = new MemoryDisk(), manifest = await buildBundle(await run.bundleSource(), disk);
    return { files: disk.files as ReadonlyMap<string, Uint8Array>, manifest };
  } finally { engine.stop(); await run.stop(); storage.close(); }
}

type ShotBundle = Pick<Awaited<ReturnType<typeof shotBundle>>, "files" | "manifest">;
interface ArchiveWriteLine { record?: { shotKey: string | null; input: unknown }; terrains: unknown[] }
const CONFIRMED_JOURNAL = "journal/part-000001.jsonl", CONFIRMED_CAPTURES = "captures/part-000001.jsonl";
const PENDING_JOURNAL = "unconfirmed/journal/part-000001.jsonl";

/** Edits the only record of this kind in one part. Trailing spaces keep the byte ranges recorded by the shot index. */
async function editWrite(bundle: ShotBundle, path: string, kind: ArchiveRecord["input"]["kind"], edit: (write: ArchiveWriteLine) => void) {
  let edited = 0;
  const text = new TextDecoder().decode(bundle.files.get(path)).trimEnd().split("\n").map(line => {
    const value = JSON.parse(line) as ArchiveWriteLine & { event?: { write?: ArchiveWriteLine } };
    const write = path === CONFIRMED_CAPTURES ? value : value.event?.write;
    const input = write?.record?.input as { kind?: string } | undefined;
    if (!write || input?.kind !== kind) return line;
    edit(write); edited++;
    return JSON.stringify(value).padEnd(line.length);
  }).join("\n") + "\n";
  expect(edited).toBe(1);
  return replacePart(bundle.files, bundle.manifest, path, new TextEncoder().encode(text));
}
const editPreShot = (bundle: ShotBundle, path: string, edit: (write: ArchiveWriteLine) => void) => editWrite(bundle, path, "pre-shot", edit);

interface EditedInput {
  current: Extract<ArchiveRecord["input"], { kind: "settled" | "current" | "interrupted" }>;
  "projectile-launched": Extract<ArchiveRecord["input"], { kind: "projectile-launched" }>;
}

/** Edits one record wherever this location stores it and re-seals it, so only the edited value can be at fault. */
async function editRecord<K extends keyof EditedInput>(
  location: RecordLocation, bundle: ShotBundle, kind: K, edit: (input: EditedInput[K]) => void,
): Promise<ShotBundle> {
  let edited = bundle;
  for (const path of location === "pending" ? [PENDING_JOURNAL] : [CONFIRMED_JOURNAL, CONFIRMED_CAPTURES]) {
    edited = await editWrite(edited, path, kind, write => {
      const record = write.record as ArchiveRecord;
      edit(record.input as EditedInput[K]);
      record.integrity = fingerprint({ ...record, integrity: undefined });
    });
  }
  return edited;
}

it.each([
  { label: "a null input", change: () => null, error: "INVALID_ARCHIVE_RECORD" },
  { label: "a string input", change: () => "pre-shot", error: "INVALID_ARCHIVE_RECORD" },
  { label: "a null snapshot", change: (input: object) => ({ ...input, snapshot: null }), error: "MISSING_TERRAIN_REFERENCE" },
  { label: "a snapshot without terrainId", change: (input: object) => ({ ...input, snapshot: {} }), error: "MISSING_TERRAIN_REFERENCE" },
  { label: "a numeric terrainId", change: (input: object) => ({ ...input, snapshot: { terrainId: 42 } }), error: "MISSING_TERRAIN_REFERENCE" },
])("rejects a confirmed capture with $label before reading its terrain", async ({ change, error }) => {
  const original = await shotBundle("confirmed");
  let key: string | null = null;
  const edit = ({ record }: ArchiveWriteLine) => { key = record!.shotKey; record!.input = change(record!.input as object); };
  // The journal and its capture stay identical: only the shape of the record can be at fault.
  const { files, manifest } = await editPreShot(await editPreShot(original, CONFIRMED_JOURNAL, edit), CONFIRMED_CAPTURES, edit);
  expect(await validateBundle(bundleCopy(original.files, original.manifest))).toEqual(original.manifest);
  expect((await extractShot(bundleCopy(original.files, original.manifest), key!)).records.map(r => r.shotKey)).toContain(key);
  await expect(validateBundle(bundleCopy(files, manifest))).rejects.toThrow(error);
  await expect(extractShot(bundleCopy(files, manifest), key!)).rejects.toThrow(error);
});

it("rejects a dimension mismatch confined to a terrain supplied in the confirmed journal", async () => {
  const original = await shotBundle("confirmed");
  const { heights, materials } = makeRoundMap();
  const supply = (height: number) => editPreShot(original, CONFIRMED_JOURNAL, write => {
    const terrain = { width: heights.length, height, heights, materials };
    write.terrains = [{ id: fingerprint(terrain), ...terrain }];
  });
  const matching = await supply(480), mismatched = await supply(600);
  expect(await validateBundle(bundleCopy(matching.files, matching.manifest))).toEqual(matching.manifest);
  await expect(validateBundle(bundleCopy(mismatched.files, mismatched.manifest))).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
});

it("names the malformed confirmed archive write instead of blaming its capture", async () => {
  const { files, manifest } = await editPreShot(await shotBundle("confirmed"), CONFIRMED_JOURNAL, write => { delete write.record; });
  await expect(validateBundle(bundleCopy(files, manifest))).rejects.toThrow("INVALID_ARCHIVE_RECORD");
});

const CALM_V4 = { model: "gust-v4", baseSpeed: 0, gustSpeed: 0, referenceY: 300 } as const;
const GUST_V4 = { ...CALM_V4, gustSpeed: 225 } as const;
const APEX_V3 = { ...CALM_V4, model: "apex-gust-v3", gustSpeed: 25 } as const;

it.each([
  { label: "no gustElapsed in calm gust-v4", weather: CALM_V4, gustElapsed: undefined, accepted: true },
  { label: "gustElapsed 0 in calm gust-v4", weather: CALM_V4, gustElapsed: 0, accepted: false },
  { label: "gustElapsed 0.75 in calm gust-v4", weather: CALM_V4, gustElapsed: 0.75, accepted: false },
  { label: "no gustElapsed yet under a gust-v4 gust", weather: GUST_V4, gustElapsed: undefined, accepted: true },
  { label: "gustElapsed 0.75 under a gust-v4 gust", weather: GUST_V4, gustElapsed: 0.75, accepted: true },
  { label: "a negative gustElapsed under a gust-v4 gust", weather: GUST_V4, gustElapsed: -BALLISTICS_DT, accepted: false },
  { label: "a completed apex-gust-v3 pulse", weather: APEX_V3, gustElapsed: GUST_DURATION, accepted: true },
  { label: "gustElapsed 0.75 under apex-gust-v3", weather: APEX_V3, gustElapsed: 0.75, accepted: false },
  { label: "gustElapsed 0.75 without structured weather", weather: undefined, gustElapsed: 0.75, accepted: false },
])("gives a confirmed and a pending in-flight capture the same verdict: $label", async ({ weather, gustElapsed, accepted }) => {
  for (const location of ["confirmed", "pending"] as const) {
    const original = await shotBundle(location, weather);
    expect(await validateBundle(bundleCopy(original.files, original.manifest)), location).toEqual(original.manifest);
    const { files, manifest } = await editRecord(location, original, "current", ({ snapshot }) => {
      expect(snapshot.projectiles).toHaveLength(1);
      // The second projectile carries the value: checking only the first one would miss it.
      delete snapshot.projectiles[0].gustElapsed;
      snapshot.projectiles.push({ ...snapshot.projectiles[0], munitionId: 1, gustElapsed });
    });
    const result = validateBundle(bundleCopy(files, manifest));
    if (accepted) expect(await result, location).toEqual(manifest);
    else await expect(result, location).rejects.toThrow("INVALID_CAPTURE_PROJECTILES");
  }
});

it.each(["confirmed", "pending"] as const)("keeps the 0.5 s launch limit of a %s projectile-launched record", async location => {
  const original = await shotBundle(location, GUST_V4);
  const launchedAt = (gustElapsed: number) =>
    editRecord(location, original, "projectile-launched", ({ projectile }) => { projectile.gustElapsed = gustElapsed; });
  const limit = await launchedAt(GUST_DURATION), beyond = await launchedAt(GUST_DURATION + BALLISTICS_DT);
  expect(await validateBundle(bundleCopy(limit.files, limit.manifest))).toEqual(limit.manifest);
  await expect(validateBundle(bundleCopy(beyond.files, beyond.manifest))).rejects.toThrow("INVALID_LAUNCHED_PROJECTILE");
});

it.each([
  { label: "calm", weather: CALM_V4, flightTime: undefined },
  { label: "gust", weather: GUST_V4, flightTime: expect.closeTo(0.75, 10) as number },
])("keeps a real $label in-flight capture recoverable and unconfirmed when its terrain is missing", async ({ weather, flightTime }) => {
  const original = await shotBundle("pending", weather);
  const { files, manifest } = await editRecord("pending", original, "current", ({ snapshot }) => {
    expect(snapshot.projectiles.map(p => p.gustElapsed)).toEqual([flightTime]);
    snapshot.terrainId = "missing";
  });
  expect(manifest).toMatchObject({ complete: false, unconfirmed: true, journal: { complete: false } });
  expect(manifest.journal.persisted).toBeLessThan(manifest.journal.emitted);
  for (const path of [CONFIRMED_JOURNAL, CONFIRMED_CAPTURES]) {
    expect(new TextDecoder().decode(files.get(path))).not.toContain('"kind":"current"');
  }
  const disk = bundleCopy(files, manifest), before = structuredClone(disk.files);
  expect(await validateBundle(disk)).toEqual(manifest);
  expect(disk.files).toEqual(before);
});

it("rejects a dimension mismatch confined to the separate unconfirmed terrain copy", async () => {
  const { config } = fixture(), scenario = validateScenario(reference), storage = new IndexedEnduranceStorage();
  vi.spyOn(storage, "appendJournal").mockRejectedValue(new Error("quota"));
  const run = new EnduranceSession({ ...config, scenario }, storage);
  try {
    await run.start();
    const disk = new MemoryDisk(), manifest = await buildBundle(await run.bundleSource(), disk);
    expect(await validateBundle(bundleCopy(disk.files, manifest))).toMatchObject({
      complete: false, unconfirmed: true, captureLast: 0, journal: { persisted: 0 },
    });
    // Leave the 800 × 480 journal write intact. The separate copy has a valid terrain ID and file digest.
    const terrain = { width: scenario.width, height: 600, heights: scenario.heights, materials: scenario.materials };
    const edited = await replacePart(disk.files, manifest, "unconfirmed/terrains/part-000001.jsonl",
      jsonBytes({ id: fingerprint(terrain), ...terrain }));
    await expect(validateBundle(bundleCopy(edited.files, edited.manifest))).rejects.toThrow("BUNDLE_DIMENSION_MISMATCH");
  } finally { await run.stop(); storage.close(); }
});

it.each(["42", "\"session\"", "null", "array"])("rejects a %s line among the retained session records", async line => {
  const { config } = fixture(), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession(config, storage);
  try {
    await run.start();
    await run.stop();
    const disk = new MemoryDisk(), manifest = await buildBundle(await run.bundleSource(), disk);
    const historical = { ...manifest, rules: APEX_GUST_V3_RULES_ID };
    expect(await validateBundle(bundleCopy(disk.files, historical))).toEqual(historical);
    const { wind: legacyWind, ...fields } = reference;
    expect(legacyWind).toBeTypeOf("number");
    const scenario = validateScenario({ ...fields, schemaVersion: 2,
      weather: { model: "gust-v4", baseSpeed: 0, gustSpeed: -300, referenceY: Math.max(...fields.heights) } });
    // An array would wrap the gust-v4 session out of reach of the historical rules check.
    const raw = line === "array" ? JSON.stringify([{ session: { ...run.session, terrain: scenarioProvenance(scenario) } }]) : line;
    const path = "session/metadata/part-000001.jsonl";
    const edited = await replacePart(disk.files, historical, path,
      new Uint8Array([...disk.files.get(path)!, ...new TextEncoder().encode(raw + "\n")]));
    await expect(validateBundle(bundleCopy(edited.files, edited.manifest))).rejects.toThrow("INVALID_RECOVERY_RECORD");
  } finally { await run.stop(); storage.close(); }
});

it.each(["blocks", "metadata"])("checks imposed weather preserved only in session/%s", async collection => {
  const { config } = fixture(), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession(config, storage);
  try {
    await run.start();
    const source = await run.bundleSource(), disk = new MemoryDisk();
    const { wind: legacyWind, ...fields } = reference;
    expect(legacyWind).toBeTypeOf("number");
    const scenario = validateScenario({ ...fields, schemaVersion: 2,
      weather: { model: "gust-v4", baseSpeed: 0, gustSpeed: -300, referenceY: Math.max(...fields.heights) } });
    if (collection === "blocks") {
      const block = { ...run.block, config: { ...config, scenario } };
      source.collection = async (name, after) => name === "blocks" && after === undefined ? [{ key: "block", value: block }] : [];
    } else source.session.terrain = scenarioProvenance(scenario);
    const manifest = await buildBundle(source, disk);
    const compatible = { ...manifest, session: run.session };
    expect(await validateBundle(bundleCopy(disk.files, compatible))).toEqual(compatible);
    await expect(validateBundle(bundleCopy(disk.files, { ...compatible, rules: APEX_GUST_V3_RULES_ID })))
      .rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
  } finally { await run.stop(); storage.close(); }
});

interface RecordedWeatherHolder { weather?: unknown }
interface JournalIncident {
  context: { game: RecordedWeatherHolder };
  lastProgress: JournalIncident["recent"][number];
  recent: { event: { kind: string; observation?: { environment: RecordedWeatherHolder | null } } }[];
}

/** Edits the single incident line of a one-page bundle journal and re-seals its catalogue reference. */
async function editJournalIncident(disk: MemoryDisk, manifest: BundleManifest, edit: (incident: JournalIncident) => void) {
  const files = new Map(disk.files);
  const journalPaths = [...files.keys()].filter(path => path.startsWith("journal/"));
  expect(journalPaths).toHaveLength(1);
  const [journalPath] = journalPaths;
  let edited = 0;
  const lines = new TextDecoder().decode(files.get(journalPath)).trimEnd().split("\n").map(line => {
    const entry = JSON.parse(line) as { event: { kind: string; incident?: JournalIncident } };
    if (entry.event.kind !== "incident" || !entry.event.incident) return line;
    edit(entry.event.incident); edited++;
    return JSON.stringify(entry);
  });
  expect(edited).toBe(1);
  const journal = new TextEncoder().encode(lines.join("\n") + "\n");
  files.set(journalPath, journal);
  const cataloguePath = manifest.catalogue!;
  const catalogue = JSON.parse(new TextDecoder().decode(files.get(cataloguePath))) as CataloguePage;
  const reference = catalogue.files.find(file => file.path === journalPath);
  if (!reference) throw new Error("journal reference outside the root catalogue page");
  Object.assign(reference, { bytes: journal.length, sha256: await sha256(journal), count: lines.length });
  const catalogueBytes = jsonBytes(catalogue);
  files.set(cataloguePath, catalogueBytes);
  return { files, manifest: { ...manifest, catalogueSha256: await sha256(catalogueBytes) } };
}

it.each(["context", "recent", "lastProgress"] as const)("checks weather recorded only inside journal incident.%s", async source => {
  const { config, host, players: [self, target] } = fixture(), storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession(config, storage);
  const weather = { model: "gust-v4" as const, baseSpeed: 0, gustSpeed: -75, referenceY: 300 };
  try {
    await run.start();
    // No natural record carries weather: only the tested incident path receives it below.
    run.attach({ ...host, context: () => ({ ...host.context(), windForce: 0 }) });
    expect(run.emit({ kind: "ai-detail", observation: {
      playerId: self.id, tankId: self.tank.id, profile: self.aiProfile ?? null, shooter: self, target: null,
      point: null, nominal: null, evaluated: null, final: { angle: 45, power: 50, weaponId: "MISSILE" },
      environment: { windForce: 0, gravity: 260 },
      initial: { state: makeGameState(self, target), memory: null, opponentNuclearStocks: "archived-only-never-known" },
      steps: [], reason: null, diagnostics: null,
    } })).toBe(true);
    run.incident("warning", "TEST_INCIDENT");
    await run.stop();
    const disk = new MemoryDisk(), manifest = await buildBundle(await run.bundleSource(), disk);
    // Control: the journal, the captures and the manifest bind nothing to gust-v4 before the injection.
    const historical = { ...manifest, rules: APEX_GUST_V3_RULES_ID };
    expect(await validateBundle(bundleCopy(disk.files, historical))).toEqual(historical);
    const recordIn = (recorded: unknown) => (incident: JournalIncident) => {
      const holder = source === "context"
        ? incident.context.game
        : (source === "lastProgress" ? incident.lastProgress : incident.recent.find(row => row.event.kind === "ai-detail"))
          ?.event.observation?.environment;
      if (!holder) throw new Error(`no incident.${source} weather holder`);
      holder.weather = recorded;
    };
    const tagged = await editJournalIncident(disk, manifest, recordIn(weather));
    expect(await validateBundle(bundleCopy(tagged.files, tagged.manifest))).toEqual(tagged.manifest);
    await expect(validateBundle(bundleCopy(tagged.files, { ...tagged.manifest, rules: APEX_GUST_V3_RULES_ID })))
      .rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
    const malformed = await editJournalIncident(disk, manifest, recordIn({ ...weather, gustSpeed: 3 }));
    await expect(validateBundle(bundleCopy(malformed.files, malformed.manifest))).rejects.toThrow("INVALID_RECORDED_WEATHER");
  } finally { await run.stop(); storage.close(); }
});

it.each(["environment", "initial"] as const)("checks pre-shot weather recorded only in ai-detail.%s", source => {
  const recorder = new ShotRecorder("before-first-shot");
  const weather = { model: "gust-v4" as const, baseSpeed: 0, gustSpeed: 0, referenceY: 300 };
  const [self, target] = fixture().players;
  const state = { ...makeGameState(self, target), weather };
  recorder.record({ kind: "combat", event: { kind: "ai-detail", observation: {
    playerId: self.id, tankId: self.tank.id, profile: self.aiProfile ?? null, shooter: self, target: null,
    point: null, nominal: null, evaluated: null, final: { angle: 45, power: 50, weaponId: "MISSILE" },
    environment: source === "environment" ? { windForce: 0, gravity: 260, weather } : null,
    initial: source === "initial" ? { state, memory: null, opponentNuclearStocks: "archived-only-never-known" } : undefined,
    steps: [], reason: null, diagnostics: null,
  } } });
  const archive = validateArchive(recorder.export());
  expect(() => validateArchive(sealArchive({ ...archive, rules: APEX_GUST_V3_RULES_ID }))).toThrow("INCOMPATIBLE_PHYSICS_RULES");
});

it("checks each source of weather in a pre-shot bundle even when the other sources are compatible", async () => {
  const { wind: legacyWind, ...mapFields } = reference;
  expect(legacyWind).toBeTypeOf("number");
  const weather = { model: "apex-gust-v3", baseSpeed: 15, gustSpeed: 0, referenceY: Math.max(...reference.heights) };
  const scenario = validateScenario({ ...mapFields, schemaVersion: 2, weather });
  const storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession({ ...fixture().config, scenario }, storage);
  try {
    await run.start();
    const disk = new MemoryDisk();
    const manifest = await buildBundle(await run.bundleSource(), disk);
    const historical = { ...manifest, rules: APEX_GUST_V3_RULES_ID };
    disk.files.set("manifest.json", jsonBytes(historical));
    expect(await validateBundle(disk)).toEqual(historical);
    const { session } = historical;
    const future = { ...weather, model: "gust-v4", gustSpeed: -300 };
    for (const incompatible of [
      { ...historical, terrain: { ...historical.terrain, weather: future } },
      { ...historical, session: { ...session, terrain: { ...session.terrain, weather: future } } },
      { ...historical, session: { ...session, config: { ...session.config, scenario: { ...scenario, weather: future } } } },
    ]) {
      disk.files.set("manifest.json", jsonBytes(incompatible));
      await expect(readManifest(disk)).rejects.toThrow("INCOMPATIBLE_PHYSICS_RULES");
    }
    disk.files.set("manifest.json", jsonBytes({ ...manifest, terrain: { ...manifest.terrain, weather: { ...weather, model: "unknown" } } }));
    await expect(readManifest(disk)).rejects.toThrow("INVALID_SCENARIO_WEATHER");
  } finally { await run.stop(); storage.close(); }
});

it.each([
  { model: "quadratic-v1", baseSpeed: 0, gustSpeed: 145,
    accepted: [QUADRATIC_WIND_RULES_ID, APEX_GUST_V1_RULES_ID, APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, RULES_ID] },
  { model: "apex-gust-v1", baseSpeed: 0, gustSpeed: 145,
    accepted: [APEX_GUST_V1_RULES_ID, APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, RULES_ID] },
  { model: "apex-gust-v2", baseSpeed: -145, gustSpeed: 725,
    accepted: [APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, RULES_ID] },
  { model: "apex-gust-v3", baseSpeed: 145, gustSpeed: -75, accepted: [APEX_GUST_V3_RULES_ID, RULES_ID] },
  { model: "gust-v4", baseSpeed: 145, gustSpeed: -225, accepted: [RULES_ID] },
] satisfies { model: wind.LocalWeather["model"]; baseSpeed: number; gustSpeed: number; accepted: string[] }[])(
  "keeps imposed $model weather across cycles and replays it after terrain damage",
  async ({ model, baseSpeed, gustSpeed, accepted }) => {
  const f = fixture();
  const { wind: legacyWind, ...mapFields } = reference;
  expect(legacyWind).toBeTypeOf("number");
  const weather = { model, baseSpeed, gustSpeed, referenceY: Math.max(...reference.heights) };
  const scenario = validateScenario({ ...mapFields, schemaVersion: 2, weather });
  expect(() => validateScenario({ ...mapFields, schemaVersion: 2, weather: { ...weather, referenceY: 1 } }))
    .toThrow("INVALID_SCENARIO: local weather must use the lowest initial surface Y and speeds in px/s");
  const storage = new IndexedEnduranceStorage();
  const run = new EnduranceSession({ ...f.config, scenario }, storage);
  const engine = new GameEngine(800, 480, { headless: true });
  try {
    await run.start();
    const prepared = prepareScenarioRound(scenario, run.session.config.players, 1);
    engine.diagnosticSink = input => run.diagnostic(input);
    engine.combatObserver = run; engine.getTurnManager().combatObserver = run;
    run.attach({ stop: () => engine.stop(), context: () => ({ players: [...engine.getTankManager().getPlayers()],
      ...engine.getCombatMap(1), phase: "COMBAT", windForce: 0 }) });
    engine.setPlayers(prepared.players.map(p => ({ ...p, isHuman: true })), prepared.map);
    run.confirmRoundPreparation();
    const damaged = [...prepared.map.heights];
    damaged[390] = 470;
    engine.getTerrain().loadHeights(damaged, prepared.map.materials);
    for (let passage = 0; passage < 6; passage++) {
      expect(engine.getWeather()).toEqual(weather);
      engine.getTurnManager().nextTurn();
    }
    expect(engine.getTurnManager().getCurrentPlayer()?.id).toBe(prepared.players[0].id);
    engine.getTurnManager().nextTurn();
    const actor = engine.getTankManager().getPlayers()[1];
    actor.tank.angle = 128; actor.tank.power = 83;
    let sawGust = false;
    let sawGustAfterApexWindow = false;
    engine.onPhysicsStep = projectiles => {
      sawGust ||= projectiles.some(p => p.gustElapsed !== undefined && p.gustElapsed > 0 && p.gustElapsed < 0.5);
      sawGustAfterApexWindow ||= projectiles.some(p => p.gustElapsed !== undefined && p.gustElapsed > 0.5);
    };
    expect(engine.getTurnManager().tryFire()).toBe(true);
    engine.getTurnManager().nextTurn();
    expect(engine.getTurnManager().getCurrentPlayer()).toBe(actor);
    expect(engine.getWeather()).toEqual(weather);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (let step = 0; step < 10000 && !engine.getPendingShotResult(); step++) update.call(engine, 1 / 120);
    expect(engine.getPendingShotResult()).not.toBeNull();
    expect(sawGust).toBe(model !== "quadratic-v1");
    // Only gust-v4 keeps pushing (and counting) past the historical 0.5 s apex pulse.
    expect(sawGustAfterApexWindow).toBe(model === "gust-v4");
    const archive = validateArchive(await run.exportArchive());
    expect(archive.rules).toBe(RULES_ID);
    const shot = archive.records.find(record => record.input.kind === "pre-shot");
    expect(shot?.input).toMatchObject({ snapshot: { state: { weather } } });
    const key = shot!.shotKey!;
    const successfulReplay = { complete: true, physicalDivergence: null, economicDivergence: null };
    for (const rules of [LEGACY_SHIELD_RULES_ID, LINEAR_WIND_RULES_ID, QUADRATIC_WIND_RULES_ID, APEX_GUST_V1_RULES_ID, APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, RULES_ID]) {
      const capture = sealArchive({ ...archive, rules });
      if (accepted.includes(rules)) {
        expect(replayShot(validateArchive(capture), key)).toMatchObject(successfulReplay);
      } else {
        expect(() => validateArchive(capture)).toThrow("INCOMPATIBLE_PHYSICS_RULES");
      }
    }
    const disk = new MemoryDisk();
    const manifest = await buildBundle(await run.bundleSource(), disk);
    expect(manifest.rules).toBe(RULES_ID);
    expect(manifest.terrain).toMatchObject({ schemaVersion: 2, weather });
    const extracted = await extractShot(disk, key);
    expect(replayShot(extracted, key)).toMatchObject(successfulReplay);
    const historical = accepted[0];
    if (historical !== RULES_ID) {
      disk.files.set("manifest.json", jsonBytes({ ...manifest, rules: historical }));
      const extractedHistorical = await extractShot(disk, key);
      expect(extractedHistorical.rules).toBe(historical);
      expect(replayShot(extractedHistorical, key)).toMatchObject(successfulReplay);
    }
  } finally { await run.stop(); engine.stop(); storage.close(); }
});

it.each([
  { renewal: "repeat", draws: [0, 0], gustSpeed: -75 },
  { renewal: "fresh draw", draws: [0, 0.5, 0.5, 0.5, 0.5], gustSpeed: 187 },
  { renewal: "end", draws: [0.5], gustSpeed: 0 },
])("replays both generated shots across a cycle gust $renewal", ({ draws, gustSpeed }) => {
  setRNG(createSeededRNG(18));
  vi.spyOn(wind, "rollLocalWeather").mockImplementation(referenceY =>
    ({ model: "gust-v4", baseSpeed: 70, gustSpeed: -75, referenceY }));
  const engine = new GameEngine(800, 480, { headless: true });
  const recorder = new ShotRecorder("weather-cycle");
  engine.diagnosticSink = input => recorder.record(input);
  let refuseShot = true;
  const observer = { emit: (event: EnduranceEvent) => {
    if (event.kind === "shot" && refuseShot) return false;
    recorder.record({ kind: "combat", event });
    return true;
  } };
  engine.combatObserver = observer;
  const turns = engine.getTurnManager();
  turns.combatObserver = observer;
  engine.getPhysicsEngine().onPhysicalObserved = observation => { observer.emit({ kind: "physical", observation }); };
  try {
    engine.setPlayers(Array.from({ length: 4 }, (_, index) =>
      makePlayer({ id: `p${index}`, tank: makeTank(`t${index}`, 120 + 180 * index, 300) })));
    const first = engine.getWeather()!;
    for (let i = 0; i < 3; i++) turns.nextTurn();
    const actor = turns.getCurrentPlayer()!;
    actor.tank.angle = 75;
    actor.tank.power = 65;
    const next = vi.fn(() => 0.5);
    for (const draw of draws) next.mockReturnValueOnce(draw);
    setRNG({ next });
    turns.tryFire();
    expect(engine.getActiveProjectiles()).toHaveLength(0);
    expect(turns.getCurrentPlayer()).toBe(actor);
    expect(engine.getWeather()).toBe(first);
    refuseShot = false;
    expect(turns.tryFire()).toBe(true);
    turns.nextTurn();
    expect(turns.getCurrentPlayer()).toBe(actor);
    expect(engine.getWeather()).toBe(first);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (let step = 0; step < 10000 && !engine.getPendingShotResult(); step++) update.call(engine, 1 / 120);
    expect(engine.getPendingShotResult()).not.toBeNull();
    const second = { ...first, gustSpeed };
    expect(engine.getWeather()).toEqual(second);
    expect(engine.getWeather()).not.toBe(first);
    expect(next).toHaveBeenCalledTimes(draws.length);
    const nextActor = turns.getCurrentPlayer()!;
    nextActor.tank.angle = 75;
    nextActor.tank.power = 65;
    expect(turns.tryFire()).toBe(true);
    for (let step = 0; step < 10000 && !engine.getPendingShotResult(); step++) update.call(engine, 1 / 120);
    expect(engine.getPendingShotResult()).not.toBeNull();
    const archive = validateArchive(recorder.export());
    expect(archive.rules).toBe(RULES_ID);
    const shots = archive.records.filter(record => record.input.kind === "pre-shot");
    expect(shots.map(shot => shot.input)).toMatchObject([
      { snapshot: { state: { weather: first } } },
      { snapshot: { state: { weather: second } } },
    ]);
    for (const shot of shots) {
      expect(replayShot(archive, shot.shotKey!)).toMatchObject({ complete: true, physicalDivergence: null, economicDivergence: null });
    }
  } finally { engine.stop(); }
});
