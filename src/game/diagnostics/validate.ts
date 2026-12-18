import { isLocalWeather, type LocalWeather } from "../wind";
import { GUST_DURATION } from "../engine/projectileMotion";
import { ROUND_HEIGHT } from "../round/prepareRound";
import { isPlayers } from "../online/protocol";
import { ALL_WEAPON_IDS } from "../../types/weapon";
import { APEX_GUST_V1_RULES_ID, APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, canonical, fingerprint, QUADRATIC_WIND_RULES_ID, RULES_ID, sealArchive, SUPPORTED_ARCHIVE_RULES_IDS } from "./archive";
import type { ShotArchive, StoredState } from "./types";

const PROJECTILE_KEYS = new Set(["shotId", "munitionId", "x", "y", "vx", "vy", "weaponId", "ownerId", "ownerColor", "isSubmunition", "lastVy", "initialAngle", "initialPower", "bounceCount", "hasLeftOwnerHitbox", "gustAscent", "gustElapsed"]);
const EVENT_KINDS = new Set(["pre-shot", "projectile-launched", "settled", "current", "interrupted", "impact", "combat", "advisor", "boundary"]);
/** Rules identifiers able to replay each weather model; older identifiers never accept a newer model. */
const WEATHER_COMPATIBILITY: Readonly<Record<LocalWeather["model"], readonly string[]>> = {
  "quadratic-v1": [QUADRATIC_WIND_RULES_ID, APEX_GUST_V1_RULES_ID, APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, RULES_ID],
  "apex-gust-v1": [APEX_GUST_V1_RULES_ID, APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, RULES_ID],
  "apex-gust-v2": [APEX_GUST_V2_RULES_ID, APEX_GUST_V3_RULES_ID, RULES_ID],
  "apex-gust-v3": [APEX_GUST_V3_RULES_ID, RULES_ID],
  "gust-v4": [RULES_ID],
};

export function object(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function requireValue(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(code); }

function requireWeatherRules(weather: LocalWeather | undefined, rules: string): void {
  requireValue(!weather || WEATHER_COMPATIBILITY[weather.model].includes(rules), "INCOMPATIBLE_PHYSICS_RULES");
}

/** Both the manifest and the initial scenario can carry imposed weather. */
export function validateScenarioWeatherRules(source: unknown, rules: string): void {
  if (source == null) return;
  requireValue(object(source), "INVALID_SCENARIO_WEATHER");
  if (source.weather === undefined && source.schemaVersion !== 2) return;
  requireValue(isLocalWeather(source.weather, ROUND_HEIGHT), "INVALID_SCENARIO_WEATHER");
  requireWeatherRules(source.weather, rules);
}

function validateRecordedWeather(source: unknown, rules: string, maxHeight = ROUND_HEIGHT): void {
  if (!object(source) || source.weather === undefined) return;
  requireValue(isLocalWeather(source.weather, maxHeight), "INVALID_RECORDED_WEATHER");
  requireWeatherRules(source.weather, rules);
}

/** Session and block checkpoints can retain their own copy of an imposed scenario. */
export function validateSessionWeatherRules(source: unknown, rules: string): void {
  if (!object(source)) return;
  validateScenarioWeatherRules(source.terrain, rules);
  if (object(source.config)) validateScenarioWeatherRules(source.config.scenario, rules);
}

function validateCombatObservationWeather(combatEvent: unknown, rules: string, maxHeight: number): void {
  if (!object(combatEvent) || combatEvent.kind !== "ai-detail") return;
  const observation = combatEvent.observation;
  if (!object(observation)) return;
  validateRecordedWeather(observation.environment, rules, maxHeight);
  if (object(observation.initial)) validateRecordedWeather(observation.initial.state, rules, maxHeight);
}

export function validateIncidentWeatherRules(incident: unknown, rules: string, maxHeight = ROUND_HEIGHT): void {
  if (!object(incident)) return;
  if (object(incident.context)) validateRecordedWeather(incident.context.game, rules, maxHeight);
  if (object(incident.lastProgress)) validateCombatObservationWeather(incident.lastProgress.event, rules, maxHeight);
  if (Array.isArray(incident.recent)) {
    for (const row of incident.recent) {
      if (object(row)) validateCombatObservationWeather(row.event, rules, maxHeight);
    }
  }
}

/** Journal events and their diagnostic copies may survive independently. */
export function validateEventWeatherRules(
  event: unknown,
  rules: string,
  context?: unknown,
  maxHeight = ROUND_HEIGHT,
): void {
  validateRecordedWeather(context, rules, maxHeight);
  if (!object(event)) return;
  if (event.kind === "boundary") {
    if (event.status === "initial-scenario") validateScenarioWeatherRules(event.detail, rules);
    if (event.status === "session-start" && object(event.detail)) validateSessionWeatherRules(event.detail.metadata, rules);
  }
  if (event.kind === "session-start") validateSessionWeatherRules(event.metadata, rules);
  if (event.kind === "incident") validateIncidentWeatherRules(event.incident, rules, maxHeight);
  if (event.kind === "combat") validateCombatObservationWeather(event.event, rules, maxHeight);
  if (event.kind === "advisor" && object(event.detail)) {
    validateRecordedWeather(event.detail.state, rules, recordedHeightBound(event.detail.height, maxHeight));
  }
  if (event.kind === "projectile-launched" && object(event.projectile)) {
    requireValue(gustElapsedAllowed(event.projectile.gustElapsed, "capped"), "INVALID_LAUNCHED_PROJECTILE");
  }
  if (object(event.snapshot)) {
    validateRecordedWeather(event.snapshot.state, rules, recordedHeightBound(event.snapshot.height, maxHeight));
    validateSnapshotGust(event.snapshot);
  }
}

/** The flight time depends only on the snapshot's own weather, so a retained copy needs no terrain to be checked. */
function validateSnapshotGust({ state: captured, projectiles }: Record<string, unknown>): void {
  if (!Array.isArray(projectiles)) return;
  const rule = gustElapsedRule(object(captured) ? captured.weather : undefined);
  requireValue(projectiles.every(p => !object(p) || gustElapsedAllowed(p.gustElapsed, rule)), "INVALID_CAPTURE_PROJECTILES");
}

/** A height recorded beside the weather can only tighten the bound; a missing or malformed one keeps it. */
function recordedHeightBound(height: unknown, maxHeight: number): number {
  return integer(height) && height > 0 ? Math.min(maxHeight, height) : maxHeight;
}

function finite(v: unknown): v is number { return typeof v === "number" && Number.isFinite(v); }
function integer(v: unknown): v is number { return finite(v) && Number.isSafeInteger(v) && v >= 0; }
function point(v: unknown): boolean { return object(v) && finite(v.x) && finite(v.y); }
/**
 * How a captured projectile may carry gustElapsed: capped at GUST_DURATION for apex-gust captures
 * and launches, uncapped flight time under a gust-v4 gust, absent in calm gust-v4.
 */
type GustElapsedRule = "capped" | "uncapped" | "absent";
function gustElapsedRule(weather: unknown): GustElapsedRule {
  if (!object(weather) || weather.model !== "gust-v4") return "capped";
  return weather.gustSpeed === 0 ? "absent" : "uncapped";
}
function gustElapsedAllowed(value: unknown, rule: GustElapsedRule): boolean {
  if (value === undefined) return true;
  if (rule === "absent" || !finite(value) || value < 0) return false;
  return rule === "uncapped" || value <= GUST_DURATION;
}
/** Validates one captured projectile. */
function projectile(p: unknown, gustRule: GustElapsedRule = "capped"): boolean {
  if (!object(p) || !integer(p.shotId) || !integer(p.munitionId) || !point(p) || !finite(p.vx) || !finite(p.vy) ||
    Math.abs(p.vx) > 100000 || Math.abs(p.vy) > 100000 || !ALL_WEAPON_IDS.includes(p.weaponId as typeof ALL_WEAPON_IDS[number])) return false;
  return ["lastVy", "initialAngle", "initialPower", "bounceCount"].every(k => p[k] === undefined || finite(p[k])) &&
    ["isSubmunition", "hasLeftOwnerHitbox"].every(k => p[k] === undefined || typeof p[k] === "boolean") &&
    ["ownerId", "ownerColor"].every(k => p[k] === undefined || typeof p[k] === "string") &&
    (p.gustAscent === undefined || (finite(p.gustAscent) && p.gustAscent >= 0)) &&
    gustElapsedAllowed(p.gustElapsed, gustRule) &&
    Object.keys(p).every(k => PROJECTILE_KEYS.has(k));
}
function command(v: unknown): boolean {
  return object(v) && ALL_WEAPON_IDS.includes(v.weaponId as typeof ALL_WEAPON_IDS[number]) &&
    finite(v.angle) && v.angle >= 0 && v.angle <= 180 && finite(v.power) && v.power >= 0 && v.power <= 100;
}
function finiteTree(v: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.length <= 1_000_000 && v.every(x => finiteTree(x, depth + 1));
  if (object(v)) return Object.values(v).every(x => finiteTree(x, depth + 1));
  return v === null || v === undefined || typeof v === "boolean" || typeof v === "string";
}
function state(v: unknown): asserts v is StoredState {
  requireValue(object(v) && object(v.state) && isPlayers(v.state.players) && finite(v.state.gravity) && finite(v.state.windForce) &&
    integer(v.state.currentPlayerIndex) && v.state.currentPlayerIndex < v.state.players.length && integer(v.state.turn) &&
    (v.state.roundNumber === undefined || integer(v.state.roundNumber)) &&
    integer(v.width) && v.width > 0 && v.width <= 16384 && integer(v.height) && v.height > 0 && v.height <= 16384 &&
    typeof v.terrainId === "string" && typeof v.localMatch === "boolean" && typeof v.freeWeapons === "boolean" &&
    integer(v.initialPlayerCount) && v.initialPlayerCount >= 2 && v.initialPlayerCount <= 4 &&
    (v.state.weather === undefined || (v.localMatch && v.state.windForce === 0 && isLocalWeather(v.state.weather, v.height))) &&
    integer(v.step) && typeof v.inProgress === "boolean" && Array.isArray(v.projectiles) && object(v.motion), "INVALID_CAPTURE_STATE");
  const tankIds = new Set(v.state.players.map(p => p.tank.id));
  const playerIds = new Set(v.state.players.map(p => p.id));
  requireValue(v.state.players.length >= 2 && v.state.players.length <= 4 && tankIds.size === v.state.players.length && playerIds.size === v.state.players.length, "INVALID_CAPTURE_ROSTER");
  const gustRule = gustElapsedRule(v.state.weather);
  requireValue(v.projectiles.length <= 256 && v.projectiles.every(p => projectile(p, gustRule)), "INVALID_CAPTURE_PROJECTILES");
  for (const key of ["velocities", "fallenDistances", "isVoidFall", "fallAttributions"]) {
    const rows = v.motion[key as keyof typeof v.motion];
    requireValue(Array.isArray(rows) && rows.length <= 4 && new Set(rows.map(row => Array.isArray(row) ? row[0] : null)).size === rows.length,
      "INVALID_MOTION_MAP");
    for (const row of rows) {
      requireValue(Array.isArray(row) && row.length === 2 && typeof row[0] === "string" &&
        (key === "fallAttributions" ? playerIds : tankIds).has(row[0]), "INVALID_MOTION_ID");
      const entry: unknown = row[1];
      if (key === "isVoidFall") requireValue(typeof entry === "boolean", "INVALID_VOID_FALL");
      else if (key === "fallAttributions") requireValue(object(entry) && integer(entry.shotId) && integer(entry.munitionId) &&
        typeof entry.shooterId === "string" && playerIds.has(entry.shooterId) &&
        ALL_WEAPON_IDS.includes(entry.weaponId as typeof ALL_WEAPON_IDS[number]) &&
        ["direct", "indirect"].includes(String(entry.classification)), "INVALID_FALL_ATTRIBUTION");
      else requireValue(finite(entry) && entry >= 0, "INVALID_MOTION_VALUE");
    }
  }
}

/** Validate all dependencies before any TerrainManager is constructed. */
export function validateArchive(value: unknown): ShotArchive {
  requireValue(object(value) && value.format === "tankwars-shot-archive" && value.schemaVersion === 1, "UNSUPPORTED_ARCHIVE_SCHEMA");
  requireValue(typeof value.rules === "string" && SUPPORTED_ARCHIVE_RULES_IDS.has(value.rules), "INCOMPATIBLE_PHYSICS_RULES");
  requireValue(typeof value.gameVersion === "string" && typeof value.build === "string" && typeof value.sessionId === "string" &&
    integer(value.firstSequence) && integer(value.lastSequence) && integer(value.evicted) && typeof value.complete === "boolean" &&
    (value.error === null || typeof value.error === "string") && Array.isArray(value.records) && Array.isArray(value.terrains) &&
    finiteTree(value), "INVALID_ARCHIVE_MANIFEST");
  const terrains = new Map<string, { width: number; height: number }>();
  // Tracked in the loop: spreading an untrusted terrain list into Math.max can overflow the call stack.
  let tallestTerrain = 0;
  for (const t of value.terrains) {
    requireValue(object(t) && typeof t.id === "string" && integer(t.width) && t.width > 0 && t.width <= 16384 &&
      integer(t.height) && t.height > 0 && t.height <= 16384 && Array.isArray(t.heights) && t.heights.length === t.width &&
      t.heights.every(y => finite(y) && y >= 0 && y <= Number(t.height) - 1) && Array.isArray(t.materials) && t.materials.length === t.width &&
      t.materials.every(m => ["DIRT", "SOFT", "ROCK"].includes(String(m))), "INVALID_TERRAIN_DATA");
    requireValue(t.id === fingerprint({ width: t.width, height: t.height, heights: t.heights, materials: t.materials }), "TERRAIN_INTEGRITY_FAILED");
    requireValue(!terrains.has(t.id), "DUPLICATE_TERRAIN_ID"); terrains.set(t.id, { width: t.width, height: t.height });
    tallestTerrain = Math.max(tallestTerrain, t.height);
  }
  // Every accepted terrain is at least 1 px tall, so 0 means the archive carries none.
  const archiveMaxHeight = tallestTerrain > 0 ? tallestTerrain : 16384;
  let previous = 0;
  const starts = new Set<string>();
  for (const record of value.records) {
    requireValue(object(record) && integer(record.sequence) && record.sequence > previous && record.sequence <= value.lastSequence &&
      finite(record.atMs) && record.atMs >= 0 && integer(record.round) && integer(record.turn) &&
      (record.blockId === null || typeof record.blockId === "string") && (record.decisionId === null || typeof record.decisionId === "string") &&
      (record.shotKey === null || typeof record.shotKey === "string") && object(record.input), "INVALID_ARCHIVE_RECORD");
    requireValue(record.integrity === fingerprint({ ...record, integrity: undefined }), "RECORD_INTEGRITY_FAILED");
    previous = record.sequence;
    const input = record.input;
    requireValue(EVENT_KINDS.has(String(input.kind)), "UNKNOWN_ARCHIVE_EVENT");
    if (input.kind === "projectile-launched") {
      const p = input.projectile;
      requireValue(projectile(p) && object(p) && p.munitionId === 0 && typeof p.ownerId === "string" && integer(input.step), "INVALID_LAUNCHED_PROJECTILE");
    }
    if (input.kind === "boundary") requireValue(typeof input.status === "string", "INVALID_BOUNDARY_EVENT");
    if (input.kind === "advisor") requireValue(integer(input.requestId) && typeof input.status === "string", "INVALID_ADVISOR_EVENT");
    if (["pre-shot", "settled", "current", "interrupted"].includes(String(input.kind))) {
      requireValue(input.requestId === undefined || integer(input.requestId), "INVALID_CAPTURE_REQUEST_ID");
      state(input.snapshot);
      requireWeatherRules(input.snapshot.state.weather, value.rules);
      const terrain = terrains.get(input.snapshot.terrainId);
      requireValue(terrain && terrain.width === input.snapshot.width && terrain.height === input.snapshot.height, "MISSING_TERRAIN_REFERENCE");
      if (input.kind === "pre-shot") {
        const shot = input.shot;
        requireValue(object(shot) && integer(shot.shotId) && typeof shot.playerId === "string" &&
          input.snapshot.state.players.some(p => p.id === shot.playerId) && command(shot.command) && point(shot.origin) &&
          typeof shot.isFirstShotOfRound === "boolean" && typeof record.shotKey === "string" && !starts.has(record.shotKey), "INVALID_SHOT_IDENTITY");
        starts.add(record.shotKey);
      }
    } else {
      validateEventWeatherRules(input, value.rules, undefined, archiveMaxHeight);
    }
    if (input.kind === "impact") requireValue(object(input.hit) && integer(input.hit.shotId) && integer(input.hit.munitionId) &&
      point(input.hit) && ALL_WEAPON_IDS.includes(input.hit.weaponId as typeof ALL_WEAPON_IDS[number]) && integer(input.step) && ["DIRT", "SOFT", "ROCK"].includes(String(input.material)), "INVALID_IMPACT");
    if (input.kind === "combat") {
      requireValue(object(input.event) && typeof input.event.kind === "string", "INVALID_COMBAT_EVENT");
      if (input.event.kind === "physical") {
        const o = input.event.observation;
        requireValue(object(o) && ["cluster", "grenade"].includes(String(o.kind)) && integer(o.shotId) && integer(o.munitionId) &&
          Array.isArray(o.draws) && o.draws.length <= 4 && o.draws.every(d => finite(d) && d >= 0 && d < 1) && object(o.parameters), "INVALID_PHYSICAL_TAPE");
      }
    }
  }
  requireValue(value.firstSequence === (value.records[0]?.sequence ?? 0), "INVALID_SEQUENCE_RANGE");
  if (value.integrity !== undefined) requireValue(typeof value.integrity === "string" &&
    sealArchive(value as unknown as ShotArchive).integrity === value.integrity, "ARCHIVE_INTEGRITY_FAILED");
  // JSON round-trip removes optional undefined fields; callers receive independent data.
  return JSON.parse(canonical(value)) as ShotArchive;
}
