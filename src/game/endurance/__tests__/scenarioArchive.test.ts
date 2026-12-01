import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import reference from "../../../../Scripts/endurance/scenarios/issue-361-rock-cliff.json";
import { validateScenario, prepareScenarioRound } from "../scenario";
import { IndexedEnduranceStorage, validateSessionRecord } from "../storage";
import { EnduranceSession } from "../session";
import { fixture } from "./helpers";
import { GameEngine } from "../../engine/GameEngine";
import { fingerprint, LINEAR_WIND_RULES_ID, QUADRATIC_WIND_RULES_ID, sealArchive } from "../../diagnostics/archive";
import { validateArchive } from "../../diagnostics/validate";
import { replayShot } from "../../diagnostics/replay";
import { buildBundle } from "../bundle/build";
import { validateBundle, extractShot } from "../bundle/read";
import { MemoryDisk } from "./bundleMemory";
import { jsonBytes } from "../bundle/io";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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

it.each(["quadratic-v1", "apex-gust-v1"] as const)("replays a %s shot after terrain damage", async (model) => {
  const f = fixture();
  const { wind: legacyWind, ...mapFields } = reference;
  expect(legacyWind).toBeTypeOf("number");
  const weather = { model, baseSpeed: 0, gustSpeed: 145, referenceY: Math.max(...reference.heights) };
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
    expect(engine.getWeather()).toEqual(weather);
    engine.getTurnManager().syncTurn(1);
    const actor = engine.getTankManager().getPlayers()[1];
    actor.tank.angle = 128; actor.tank.power = 83;
    let sawApexGust = false;
    engine.onPhysicsStep = projectiles => {
      sawApexGust ||= projectiles.some(p => p.gustElapsed !== undefined && p.gustElapsed > 0 && p.gustElapsed < 0.5);
    };
    expect(engine.getTurnManager().tryFire()).toBe(true);
    const update = Reflect.get(engine, "update") as (dt: number) => void;
    for (let step = 0; step < 10000 && !engine.getPendingShotResult(); step++) update.call(engine, 1 / 120);
    expect(engine.getPendingShotResult()).not.toBeNull();
    expect(sawApexGust).toBe(model === "apex-gust-v1");
    const archive = validateArchive(await run.exportArchive());
    const shot = archive.records.find(record => record.input.kind === "pre-shot");
    expect(shot?.input).toMatchObject({ snapshot: { state: { weather } } });
    expect(replayShot(archive, shot!.shotKey!)).toMatchObject({ complete: true, physicalDivergence: null });
    const disk = new MemoryDisk();
    const manifest = await buildBundle(await run.bundleSource(), disk);
    expect(manifest.terrain).toMatchObject({ schemaVersion: 2, weather });
    if (model === "quadratic-v1") {
      disk.files.set("manifest.json", jsonBytes({ ...manifest, rules: QUADRATIC_WIND_RULES_ID }));
    }
    const extracted = await extractShot(disk, shot!.shotKey!);
    expect(replayShot(extracted, shot!.shotKey!)).toMatchObject({ complete: true, physicalDivergence: null });
  } finally { await run.stop(); engine.stop(); storage.close(); }
});
