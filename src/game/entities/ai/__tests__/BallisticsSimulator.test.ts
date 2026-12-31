import { afterEach, describe, it, expect, vi } from "vitest";
import * as projectileMotion from "../../../engine/projectileMotion";
import {
  advanceProjectile,
  BALLISTICS_DRAG,
  BALLISTICS_DT,
  createEmptyBallisticMotion,
  GUST_DURATION,
  launchFromBarrel,
  MIN_GUST_ASCENT,
  resetMotionFromAngle,
} from "../../../engine/projectileMotion";
import { TerrainManager } from "../../../engine/Terrain";
import { PhysicsEngine } from "../../../engine/PhysicsEngine";
import { GRENADE_MAX_BOUNCES, grenadeBounceParams, TERRAIN_MATERIAL, type TerrainMaterial } from "../../../../types/terrain";
import type { BallisticWind } from "../../../wind";
import {
  BALLISTICS_MAX_STEPS,
  EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS,
  searchBallisticSolution,
  simulateShot,
  simulateSmartShot,
  type BallisticAngleResult,
  type BallisticSearchConfig,
} from "../BallisticsSimulator";
import { flatTerrain, makeGameState, makePlayer, makeTank, terrainWithMidObstacle } from "../../../__tests__/helpers";
import { AISimpleStrategy } from "../AISimpleStrategy";
import { finalizeAdvancedAim } from "../aimCorruption";
import { solveExpertAim } from "../expertAim";
import { resolvePhysicalShot } from "../physicalShotForecast";
import * as random from "../../../../utils/random";

function cliffTerrain(mirror = false): TerrainManager {
  const terrain = new TerrainManager(800, 480);
  terrain.loadHeights(Array.from({ length: 800 }, (_, x) => {
    const column = mirror ? 799 - x : x;
    if (column <= 570) return 280;
    return column >= 595 && column <= 604 ? 213 : 410;
  }), Array.from({ length: 800 }, () => TERRAIN_MATERIAL.DIRT));
  return terrain;
}

function referenceExit(ref: projectileMotion.BallisticMotion, wind: BallisticWind, terrain: TerrainManager): boolean {
  if (typeof wind !== "number" && wind.model === "gust-v4") {
    return projectileMotion.projectileOutOfBounds(ref, terrain.width, terrain.height);
  }
  return ref.x < -80 || ref.x > terrain.width + 80 || ref.y > terrain.height + 120;
}

function referenceGrenadeContact(ref: projectileMotion.BallisticMotion, terrain: TerrainManager, count: number): boolean {
  ref.y = terrain.getHeightAt(ref.x) - 1.2;
  const params = grenadeBounceParams(terrain.getMaterialAt(ref.x), () => 0.5);
  const speedSq = ref.vx * ref.vx + ref.vy * ref.vy;
  if (params.explodeOnContact || count >= GRENADE_MAX_BOUNCES || speedSq < 10.24 || Math.abs(ref.vy) < 2) return true;

  ref.vy = -ref.vy * params.restitution;
  if (ref.vy > -1) ref.vy = -1.6;
  ref.vx = Math.max(-12, Math.min(12, ref.vx * params.friction));
  return false;
}

function searchConfig(terrain: TerrainManager): BallisticSearchConfig {
  return {
    sx: 100, sy: 336, tx: 550, ty: 328.5, wind: 0, gravity: 260,
    terrain, isRight: true, aMin: 15, aMax: 85, coarseStep: 5,
    fineStep: 1.5, fineWindow: 4, powerLo: 20, powerHi: 95,
    powerIterations: 10, obstaclePenaltyHigh: 10000,
    obstaclePenaltyLow: 20, earlyExitError: 4,
  };
}

describe("BallisticsSimulator", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([[0, 0], [-90, -120], [90, 120], [0, 120]])(
    "matches the physics step with base %s and gust %s",
    (baseSpeed, gustSpeed) => {
      const terrain = flatTerrain(800, 480);
      const y = terrain.getHeightAt(170);
      const weather = { model: "apex-gust-v1" as const, baseSpeed, gustSpeed, referenceY: y };
      const p = launchFromBarrel(170, y, 61, 62);
      let steps = 0;
      do {
        advanceProjectile(p, BALLISTICS_DT, 220, weather);
        steps++;
      } while (!terrain.checkCollision(p.x, p.y) && steps < BALLISTICS_MAX_STEPS);
      expect(steps).toBeLessThan(BALLISTICS_MAX_STEPS);
      const expected = { landX: p.x, landY: p.y, steps, complete: true };
      expect(simulateShot(170, y, 61, 62, weather, 220, terrain)).toMatchObject(expected);
      expect(simulateSmartShot(170, y, 61, 62, weather, 220, terrain, "MISSILE")).toMatchObject(expected);
    },
  );

  it("tells apart gust-v4 speeds that share a displayed band, without drawing weather", () => {
    const terrain = flatTerrain(800, 480);
    const y = terrain.getHeightAt(170);
    const rng = vi.spyOn(random, "secureRandom");
    const landing = (gustSpeed: number) => {
      const weather = { model: "gust-v4" as const, baseSpeed: 0, gustSpeed, referenceY: y };
      const shot = simulateShot(170, y, 61, 62, weather, 260, terrain);
      const p = launchFromBarrel(170, y, 61, 62);
      let steps = 0;
      do {
        advanceProjectile(p, BALLISTICS_DT, 260, weather);
        steps++;
      } while (!terrain.checkCollision(p.x, p.y) && steps < BALLISTICS_MAX_STEPS);
      expect(shot).toMatchObject({ landX: p.x, landY: p.y, steps, complete: true });
      expect(simulateSmartShot(170, y, 61, 62, weather, 260, terrain, "MISSILE")).toMatchObject({ landX: p.x, steps });
      return shot.landX;
    };
    const calm = landing(0);
    const low = landing(75);
    const high = landing(149);
    // Both read « 75–149 px/s » on screen, yet the simulator follows the exact speed.
    expect(low).toBeGreaterThan(calm);
    expect(high - low).toBeGreaterThan(20);
    expect(landing(-149)).toBeLessThan(landing(-75));
    expect(rng).not.toHaveBeenCalled();
  });

  it.each([
    { sx: 100, tx: 550, isRight: true, aMin: 15, aMax: 85 },
    { sx: 550, tx: 100, isRight: false, aMin: 95, aMax: 165 },
  ])("retient une trajectoire complète de x=$sx vers x=$tx sans RNG", (direction) => {
    const terrain = flatTerrain(800, 480);
    const rng = vi.spyOn(random, "secureRandom");
    const result = searchBallisticSolution({ ...searchConfig(terrain), ...direction });
    const trajectory = simulateShot(direction.sx, 336, result.angle, result.power,
      0, 260, terrain);

    expect(result.complete).toBe(true);
    expect(trajectory.complete).toBe(true);
    expect(Math.abs(trajectory.landX - direction.tx)).toBeLessThan(10);
    expect(result.angle).toBeGreaterThanOrEqual(direction.aMin);
    expect(result.angle).toBeLessThanOrEqual(direction.aMax);
    expect(result.power).toBeGreaterThanOrEqual(20);
    expect(result.power).toBeLessThanOrEqual(95);
    expect(rng).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "privilégie la puissance complète même si le premier essai est complet=%s",
    (firstComplete) => {
      const terrain = flatTerrain(800, 480);
      // At zero gravity both free trajectories exhaust exactly 420 steps.
      const incomplete = simulateShot(100, 336, 15, firstComplete ? 52.5 : 55,
        0, 0, terrain);
      expect(incomplete.complete).toBe(false);
      let checks = 0;
      vi.spyOn(terrain, "checkCollision").mockImplementation(() =>
        firstComplete ? ++checks === 1 : ++checks > 420);

      const result = searchBallisticSolution({
        ...searchConfig(terrain), gravity: 0, tx: incomplete.landX,
        ty: incomplete.landY, aMin: 15, aMax: 15, fineStep: 0,
        powerLo: 50, powerHi: 60, powerIterations: 2,
      });

      expect(result.complete).toBe(true);
      expect(result.power).toBe(firstComplete ? 55 : 52.5);
      expect(result.err).toBeGreaterThan(0);
      expect(checks).toBe(421);
    },
  );

  it.each([false, true])(
    "privilégie l'angle complet même si le premier angle est complet=%s",
    (firstComplete) => {
      const terrain = flatTerrain(800, 480);
      const incomplete = simulateShot(100, 336, firstComplete ? 20 : 15, 55,
        0, 0, terrain);
      expect(incomplete.complete).toBe(false);
      let checks = 0;
      vi.spyOn(terrain, "checkCollision").mockImplementation(() =>
        firstComplete ? ++checks === 1 : ++checks > 420);

      const result = searchBallisticSolution({
        ...searchConfig(terrain), gravity: 0, tx: incomplete.landX,
        ty: incomplete.landY, aMin: 15, aMax: 20, fineStep: 0,
        powerLo: 50, powerHi: 60, powerIterations: 1,
        earlyExitError: firstComplete ? undefined : 0,
      });

      expect(result.complete).toBe(true);
      expect(result.angle).toBe(firstComplete ? 15 : 20);
      expect(result.err).toBeGreaterThan(0);
      expect(checks).toBe(421);
    },
  );

  it("conserve la meilleure approximation incomplète sans arrêt anticipé", () => {
    const terrain = flatTerrain(800, 480);
    const incomplete = simulateShot(100, 336, 15, 55, 0, 0, terrain);
    const collision = vi.spyOn(terrain, "checkCollision");
    const result = searchBallisticSolution({
      ...searchConfig(terrain), gravity: 0, tx: incomplete.landX,
      ty: incomplete.landY, aMin: 15, aMax: 20, fineStep: 0,
      powerLo: 50, powerHi: 60, powerIterations: 1, earlyExitError: 0,
    });

    expect(result).toEqual({ angle: 15, power: 55, err: 0, complete: false });
    expect(collision).toHaveBeenCalledTimes(840);
  });

  it("ne remplace pas le gagnant complet du balayage grossier par un essai fin incomplet", () => {
    const terrain = flatTerrain(800, 480);
    const incomplete = simulateShot(100, 336, 20, 55, 0, 0, terrain);
    let checks = 0;
    vi.spyOn(terrain, "checkCollision").mockImplementation(() => ++checks === 1);
    const result = searchBallisticSolution({
      ...searchConfig(terrain), gravity: 0, tx: incomplete.landX,
      ty: incomplete.landY, aMin: 15, aMax: 20, coarseStep: 10,
      fineStep: 5, fineWindow: 5, powerLo: 50, powerHi: 60,
      powerIterations: 1, earlyExitError: undefined,
    });

    expect(result.complete).toBe(true);
    expect(result.angle).toBe(15);
    expect(result.err).toBeGreaterThan(0);
    expect(checks).toBe(841);
  });

  it("marque la commande de secours incomplète si aucun essai n'est évalué", () => {
    const result = searchBallisticSolution({
      ...searchConfig(flatTerrain(800, 480)), powerIterations: 0, fineStep: 0,
    });
    expect(result).toEqual({ angle: 55, power: 60, err: 999999, complete: false });
  });

  it("measures flight independently of any later tank stabilization", () => {
    const terrain = flatTerrain(800, 480);
    const resolved = simulateShot(100, 336, 45, 40, 0, 260, terrain);
    const stillFlying = simulateShot(100, 336, 90, 95, 0, 0, terrain);
    const extended = simulateShot(100, 336, 90, 95, 0, 0, terrain, EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
    const boundary = (() => {
      let checks = 0;
      vi.spyOn(terrain, "checkCollision").mockImplementation(() => ++checks === EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
      return simulateShot(100, 336, 45, 50, 0, 0, terrain, EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
    })();

    expect(resolved.complete).toBe(true);
    expect(resolved.steps).toBeGreaterThan(0);
    expect(resolved.steps).toBeLessThan(BALLISTICS_MAX_STEPS);
    expect(stillFlying).toMatchObject({ complete: false, steps: BALLISTICS_MAX_STEPS });
    expect(extended).toMatchObject({ complete: false, steps: EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS });
    expect(boundary).toMatchObject({ complete: true, steps: EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS });
  });

  it("ends a collision about 20 px from the tank without using the extended budget", () => {
    const terrain = flatTerrain(800, 480);
    const heights = [...terrain.getHeightmap()];
    heights.fill(200, 115, 150);
    terrain.loadHeights(heights);
    const flight = simulateShot(100, 336, 0, 40, 0, 260, terrain, EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
    const distance = Math.hypot(flight.landX - 100, flight.landY - 336);

    expect(flight.complete).toBe(true);
    expect(flight.steps).toBeGreaterThan(0);
    expect(flight.steps).toBeLessThan(50);
    expect(distance).toBeGreaterThan(15);
    expect(distance).toBeLessThan(35);
  });

  it("does not let a trajectory still open at 600 replace a resolved shot", () => {
    const terrain = flatTerrain(800, 480);
    const resolved = simulateShot(100, 336, 90, 55, 0, 0, terrain, EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
    expect(resolved).toMatchObject({ complete: false, steps: EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS });
    let checks = 0;
    vi.spyOn(terrain, "checkCollision").mockImplementation(() => ++checks === 1);
    const result = searchBallisticSolution({
      ...searchConfig(terrain), gravity: 0, tx: resolved.landX, ty: resolved.landY,
      aMin: 90, aMax: 90, fineStep: 0, powerLo: 50, powerHi: 60, powerIterations: 2,
      maxSteps: EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS,
    });

    expect(result.complete).toBe(true);
    expect(result.power).toBe(55);
    expect(checks).toBe(EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS + 1);
  });

  it("simulateShot returns early when projectile leaves the map", () => {
    const terrain = new TerrainManager(800, 480);
    terrain.generate();

    const result = simulateShot(100, 300, 45, 10, 0, 260, terrain);
    expect(result.landX).toBeTypeOf("number");
    expect(result.landY).toBeTypeOf("number");

  });

  it("simulateShot handles angle=0 (horizontal right) correctly", () => {
    const terrain = new TerrainManager(800, 480);
    terrain.generate();

    const result = simulateShot(400, 200, 0, 50, 0, 260, terrain);

    expect(result.landX).toBeGreaterThan(400);
  });

  it("simulateShot handles angle=180 (horizontal left) correctly", () => {
    const terrain = new TerrainManager(800, 480);
    terrain.generate();

    const result = simulateShot(400, 200, 180, 50, 0, 260, terrain);

    expect(result.landX).toBeLessThan(400);
  });

  it("simulateShot handles angle=90 (straight up) correctly", () => {
    const terrain = new TerrainManager(800, 480);
    terrain.generate();

    const result = simulateShot(400, 200, 90, 50, 0, 260, terrain);

    expect(Math.abs(result.landX - 400)).toBeLessThan(1.0);
  });

  it("simulateShot handles power=0 (drop straight down) correctly", () => {
    const terrain = new TerrainManager(800, 480);
    terrain.generate();

    const result = simulateShot(400, 200, 45, 0, 0, 260, terrain);

    // With power 0, the projectile drops straight down from the barrel tip.
    // The barrel is short (length 20), so the landing X should be close to launch X.
    expect(Math.abs(result.landX - 400)).toBeLessThan(25.0);
  });


  it("searchBallisticSolution finds a low-error shot on flat terrain", () => {
    const terrain = flatTerrain(800, 480, 0.72);
    const groundY = 480 * 0.72;

    const result = searchBallisticSolution({
      sx: 150,
      sy: groundY - 15,
      tx: 550,
      ty: groundY - 15,
      wind: 0,
      gravity: 260,
      terrain,
      isRight: true,
      aMin: 20,
      aMax: 80,
      coarseStep: 10,
      fineStep: 2,
      fineWindow: 6,
      powerLo: 30,
      powerHi: 90,
      powerIterations: 8,
      earlyExitError: 15,
    });

    expect(result.err).toBeLessThan(20);
    expect(result.angle).toBeGreaterThanOrEqual(20);
    expect(result.angle).toBeLessThanOrEqual(80);
    expect(result.power).toBeGreaterThanOrEqual(30);
    expect(result.power).toBeLessThanOrEqual(90);
  });

  it("searchBallisticSolution handles left-facing shots (isRight: false)", () => {
    const terrain = flatTerrain(800, 480, 0.72);
    const sy = 480 * 0.72 - 15;

    const result = searchBallisticSolution({
      sx: 620,
      sy,
      tx: 180,
      ty: sy - 6,
      wind: 0,
      gravity: 260,
      terrain,
      isRight: false,
      aMin: 98,
      aMax: 158,
      coarseStep: 5,
      fineStep: 1.5,
      fineWindow: 4,
      powerLo: 25,
      powerHi: 90,
      powerIterations: 8,
      earlyExitError: 12,
    });

    expect(result.err).toBeLessThan(20);
    expect(result.angle).toBeGreaterThanOrEqual(98);
    expect(result.angle).toBeLessThanOrEqual(158);
  });

  it("honors earlyExitError threshold on easy flat targets", () => {
    const terrain = flatTerrain(800, 480, 0.72);
    const sy = 480 * 0.72 - 15;

    const result = searchBallisticSolution({
      sx: 120,
      sy,
      tx: 520,
      ty: sy - 6,
      wind: 0,
      gravity: 260,
      terrain,
      isRight: true,
      aMin: 25,
      aMax: 75,
      coarseStep: 8,
      fineStep: 2,
      fineWindow: 6,
      powerLo: 35,
      powerHi: 85,
      powerIterations: 8,
      earlyExitError: 18,
    });

    expect(result.err).toBeLessThanOrEqual(18);
  });

  it("avoids intermediate terrain obstacles between shooter and target", () => {
    const terrain = terrainWithMidObstacle(800, 480, 360, 440, 120);
    const sy = 480 * 0.7 - 15;

    const result = searchBallisticSolution({
      sx: 120,
      sy,
      tx: 680,
      ty: sy - 6,
      wind: 0,
      gravity: 260,
      terrain,
      isRight: true,
      aMin: 20,
      aMax: 85,
      coarseStep: 5,
      fineStep: 1.5,
      fineWindow: 5,
      powerLo: 30,
      powerHi: 95,
      powerIterations: 9,
      obstaclePenaltyHigh: 10000,
      earlyExitError: 25,
    });

    const landing = simulateShot(
      120,
      sy,
      result.angle,
      result.power,
      0,
      260,
      terrain,
    );

    expect(result.err).toBeLessThan(30);
    const hitObstacleCorridor =
      landing.hitTerrainEarly &&
      landing.landX > 160 &&
      landing.landX < 640;
    expect(hitObstacleCorridor).toBe(false);
  });

  it("applies selfHarmPenalty to reject shots landing on the shooter", () => {
    const terrain = flatTerrain(800, 480, 0.72);
    const sx = 200;
    const sy = 480 * 0.72 - 15;

    const result = searchBallisticSolution({
      sx,
      sy,
      tx: 620,
      ty: sy - 6,
      wind: 0,
      gravity: 260,
      terrain,
      isRight: true,
      aMin: 20,
      aMax: 80,
      coarseStep: 5,
      fineStep: 1.5,
      fineWindow: 4,
      powerLo: 20,
      powerHi: 95,
      powerIterations: 9,
      selfHarmPenalty: (landX, landY) =>
        Math.hypot(landX - sx, landY - sy) < 60 ? 50000 : 0,
      earlyExitError: 20,
    });

    const landing = simulateShot(sx, sy, result.angle, result.power, 0, 260, terrain);
    expect(Math.hypot(landing.landX - sx, landing.landY - sy)).toBeGreaterThan(55);
  });

  describe("GRENADE with neutral engine draws", () => {
    const gust = { model: "gust-v4", baseSpeed: 20, gustSpeed: 75, referenceY: 360 } as const;

    function compareShot(
      sx: number,
      angle: number,
      power: number,
      wind: BallisticWind,
      { material = "DIRT", uphill = false, expectedExplosions = [false, false, false, true] }: {
        material?: TerrainMaterial;
        uphill?: boolean;
        expectedExplosions?: readonly boolean[];
      } = {},
    ) {
      const terrain = flatTerrain(800, 480, 0.75);
      terrain.setMaterialRange(0, 799, material);
      if (uphill) {
        terrain.loadHeights(Array.from({ length: 800 }, (_, x) => x < 204 ? 360 : 290), [...terrain.getMaterials()]);
      }
      const engineTerrain = new TerrainManager(800, 480);
      engineTerrain.loadHeights([...terrain.getHeightmap()], [...terrain.getMaterials()]);
      const engine = new PhysicsEngine(() => 0.5, false);
      const launch = launchFromBarrel(sx, 360, angle, power);
      const contacts: { step: number; x: number; y: number; exploded: boolean; vx: number; vy: number }[] = [];
      let step = 0;
      engine.onPhysicalObserved = ({ kind, parameters }) => {
        expect(kind).toBe("grenade");
        const { x, y, vx, vy } = engine.getProjectiles()[0];
        contacts.push({ step, x, y, vx, vy, exploded: parameters.exploded === true });
      };
      engine.launchProjectile(launch.x, launch.y, angle, power, "GRENADE");
      while (engine.hasActiveProjectiles() && step < EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS) {
        step++;
        engine.updateProjectiles(BALLISTICS_DT, 260, wind, engineTerrain);
      }

      // The simulator checks the terrain once per step, before repositioning the grenade.
      const collision = vi.spyOn(terrain, "checkCollision");
      const simulated = simulateSmartShot(sx, 360, angle, power, wind, 260, terrain, "GRENADE", EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
      const observed = collision.mock.results.flatMap((result, i) =>
        result.value === true ? [{ step: i + 1, x: collision.mock.calls[i][0] }] : []);
      expect(contacts.map(c => c.exploded)).toEqual(expectedExplosions);
      expect(observed).toHaveLength(contacts.length);
      contacts.forEach((contact, i) => {
        expect(observed[i].step).toBe(contact.step);
        expect(observed[i].x).toBeCloseTo(contact.x, 10);
      });
      const detonation = contacts[contacts.length - 1];
      expect(simulated.complete).toBe(true);
      expect(simulated.steps).toBe(step);
      expect(simulated.landX).toBeCloseTo(detonation.x, 10);
      expect(simulated.landY).toBeCloseTo(detonation.y, 10);
      expect(simulated.landY).toBeCloseTo(uphill ? 288.8 : 358.8, 10);
      return contacts;
    }

    it.each<[string, BallisticWind]>([
      ["numeric wind", 20],
      ["quadratic-v1", { ...gust, model: "quadratic-v1" }],
      ["apex-gust-v3", { ...gust, model: "apex-gust-v3" }],
      ["gust-v4", gust],
    ])("matches every DIRT contact with %s", (_, wind) => {
      const contacts = compareShot(200, 35, 45, wind);
      expect(contacts[0].vx).toBe(12);
    });

    it("lifts off after hitting a slope on ascent", () => {
      const contacts = compareShot(200, 85, 20, 0, { uphill: true });
      expect(contacts[0]).toMatchObject({ step: 27, vy: -1.6 });
      expect(contacts[1].step).toBe(39);
      expect(contacts[3].step).toBe(81);
    });

    it("caps westward speed on ROCK and keeps slower bounces", () => {
      const contacts = compareShot(600, 145, 25, 0, { material: "ROCK" });
      expect(contacts[0].vx).toBe(-12);
      expect(contacts[1].vx).toBeCloseTo(-8.41, 2);
    });

    it("keeps a slow eastward bounce on DIRT", () => {
      expect(compareShot(200, 85, 20, 0)[0].vx).toBeCloseTo(5.95, 2);
    });

    it("detonates on the first SOFT contact", () => {
      compareShot(200, 35, 45, gust, { material: "SOFT", expectedExplosions: [true] });
    });

    it("detonates on DIRT when total speed is below the bounce threshold", () => {
      // The muzzle starts at x = 203.999, just before the raised terrain at x = 204.
      const [{ step, vx, vy }] = compareShot(183.999, 0, 0, 24, { uphill: true, expectedExplosions: [true] });
      expect(step).toBe(1);
      expect(Math.abs(vy)).toBeGreaterThanOrEqual(2);
      expect(vx * vx + vy * vy).toBeLessThan(10.24);
    });

    it("detonates on DIRT when only vertical speed is below the bounce threshold", () => {
      const [{ step, vx, vy }] = compareShot(185.3, 21, 1, 0, { uphill: true, expectedExplosions: [true] });
      expect(step).toBe(1);
      expect(Math.abs(vy)).toBeLessThan(2);
      expect(vx * vx + vy * vy).toBeGreaterThanOrEqual(10.24);
    });

    it("lands the finalized EXPERT proposal within four pixels without game RNG", () => {
      const self = makePlayer({ tank: makeTank("shooter", 200, 360) });
      const terrain = flatTerrain(800, 480, 0.75);
      const rng = vi.spyOn(random, "secureRandom");
      const solution = solveExpertAim(self, 600, 360, gust, 260, terrain, "GRENADE",
        { variant: "full", penalizeProximity: false, extendOpenFlight: true });
      expect(solution.complete).toBe(true);
      const { angle, power } = finalizeAdvancedAim(solution.command);
      const contacts = compareShot(200, angle, power, gust);
      expect(Math.abs(contacts[3].x - 600)).toBeLessThanOrEqual(4);
      expect(rng).not.toHaveBeenCalled();
    });
  });

  it("simulateSmartShot simulates grenade bounces before settling", () => {
    const terrain = flatTerrain(800, 480, 0.72);
    const sy = 480 * 0.72 - 15;

    const result = simulateSmartShot(400, sy, 75, 45, 0, 260, terrain, "GRENADE");

    expect(result.landX).toBeGreaterThan(0);
    expect(result.landY).toBeGreaterThan(0);
    expect(result.hitTerrainEarly).toBe(false);
  });

  it("simulateSmartShot handles cluster weapon without throwing", () => {
    const terrain = flatTerrain(800, 480, 0.72);
    const sy = 480 * 0.72 - 15;

    const result = simulateSmartShot(150, sy, 55, 65, 0, 260, terrain, "CLUSTER");

    expect(result.landX).toBeTypeOf("number");
    expect(result.landY).toBeLessThan(terrain.height + 120);
  });

  it("isolates consecutive searches while reusing scratch state and hoisting angle trig within a search", () => {
    const terrain = flatTerrain(800, 480, 0.72);
    const sy = 480 * 0.72 - 15;
    const cosSpy = vi.spyOn(Math, "cos");
    const sinSpy = vi.spyOn(Math, "sin");

    const first = searchBallisticSolution({
      ...searchConfig(terrain),
      sy,
      ty: sy - 6,
      aMin: 35,
      aMax: 45,
      coarseStep: 5,
      fineStep: 0,
      powerIterations: 10,
      earlyExitError: undefined,
    });
    // Three angles (35, 40, 45) across 10 power iterations = 3 cos/sin calls instead of 30.
    expect(cosSpy).toHaveBeenCalledTimes(3);
    expect(sinSpy).toHaveBeenCalledTimes(3);
    cosSpy.mockRestore();
    sinSpy.mockRestore();

    const firstSnapshot = { ...first };
    const weather = { model: "apex-gust-v1" as const, baseSpeed: 30, gustSpeed: -40, referenceY: sy };
    const second = searchBallisticSolution({
      ...searchConfig(terrain),
      sx: 550,
      sy,
      tx: 180,
      ty: sy - 6,
      wind: weather,
      isRight: false,
      // A flatter arc reaches the same target within 420 steps with capped bounces.
      aMin: 135,
      aMax: 155,
      coarseStep: 5,
      fineStep: 1.5,
      fineWindow: 3,
      weaponId: "GRENADE",
      earlyExitError: undefined,
    });

    expect(second).not.toBe(first);
    expect(first).toEqual(firstSnapshot);
    expect(first.angle).toBeGreaterThanOrEqual(35);
    expect(first.angle).toBeLessThanOrEqual(45);
    expect(second.complete).toBe(true);
    const checkGrenade = simulateSmartShot(550, sy, second.angle, second.power, weather, 260, terrain, "GRENADE");
    expect(checkGrenade.complete).toBe(true);
    expect(Math.abs(checkGrenade.landX - 180)).toBeLessThan(20);
    const expectedErr =
      Math.abs(checkGrenade.landX - 180) + Math.abs(checkGrenade.landY - (sy - 6)) * 0.35;
    expect(second.err).toBeCloseTo(expectedErr, 10);
  });

  it.each([
    { edge: "east", sx: 550, angle: 51.5, power: 90, gustSpeed: -300 },
    { edge: "west", sx: 250, angle: 128.5, power: 90, gustSpeed: 300 },
    { edge: "bottom in calm air", sx: 5, angle: 100, power: 15, gustSpeed: 0 },
  ])("ends gust-v4 at the real engine's $edge exit, even if the shot could return", ({ edge, sx, angle, power, gustSpeed }) => {
    const terrain = cliffTerrain(edge === "west");
    const sy = terrain.getHeightAt(sx);
    const weather = { model: "gust-v4" as const, baseSpeed: 0, gustSpeed, referenceY: 410 };
    const physics = new PhysicsEngine(() => 0.5, false);
    const removed = vi.fn();
    physics.onProjectileRemoved = removed;
    const launch = launchFromBarrel(sx, sy, angle, power);
    physics.launchProjectile(launch.x, launch.y, angle, power, "MISSILE", "shooter");
    let steps = 0, landX = launch.x, landY = launch.y;
    while (physics.hasActiveProjectiles() && steps < BALLISTICS_MAX_STEPS) {
      // An exit reports the last position before removal, not a terrain impact.
      const projectile = physics.getProjectiles()[0];
      landX = projectile.x;
      landY = projectile.y;
      physics.updateProjectiles(BALLISTICS_DT, 260, weather, terrain);
      steps++;
    }
    expect(removed).toHaveBeenCalledWith(expect.objectContaining({ reason: "out-of-bounds" }));
    if (gustSpeed !== 0) expect(steps).toBe(200);
    const expected = { landX, landY, hitTerrainEarly: false, complete: true, steps };
    expect(simulateShot(sx, sy, angle, power, weather, 260, terrain)).toEqual(expected);
    expect(simulateSmartShot(sx, sy, angle, power, weather, 260, terrain, "MISSILE")).toEqual(expected);
  });

  it("keeps SIMPLE's shot inside the east limit instead of aiming at a fictitious gust-v4 return", async () => {
    const terrain = cliffTerrain();
    const shooter = makePlayer({ id: "simple", tank: makeTank("s", 550, 280), isHuman: false });
    const target = makePlayer({ id: "target", tank: makeTank("t", 669, 410) });
    const state = makeGameState(shooter, target);
    state.roundNumber = 12;
    state.weather = { model: "gust-v4", baseSpeed: 0, gustSpeed: -300, referenceY: 410 };
    const simple = new AISimpleStrategy(() => true, {
      random: () => 0.8,
      memories: new Map([[shooter.id, { currentTargetId: target.id, currentTargetAttempts: 6, lastRoundNumber: 12 }]]),
    });
    const command = await simple.executeTurn(shooter.tank.id, state, terrain);
    expect(command).toEqual({ angle: 51.5, power: 89, weaponId: "MISSILE" });
    const resolved = resolvePhysicalShot(state, terrain, shooter, "MISSILE", command);
    const targetDamage = resolved.damage.filter(event => event.victimId === target.id);
    expect(targetDamage.reduce((total, event) => total + event.healthDamageMilli, 0)).toBe(46_548);
  });

  it.each([
    {
      label: "quadratic-v1 with ceiling shear",
      wind: { model: "quadratic-v1" as const, baseSpeed: 28, gustSpeed: 35, referenceY: 320 },
      angle: 58,
      power: 55,
      sx: 150,
      assertState: (ref: projectileMotion.BallisticMotion, hitTerrainEarly: boolean) => {
        expect(hitTerrainEarly).toBe(true);
        expect(ref.gustElapsed).toBeUndefined();
      },
    },
    {
      label: "apex-gust-v3 with calm gust (gustSpeed=0)",
      wind: { model: "apex-gust-v3" as const, baseSpeed: -22, gustSpeed: 0, referenceY: 320 },
      angle: 128,
      power: 52,
      sx: 620,
      assertState: (ref: projectileMotion.BallisticMotion, hitTerrainEarly: boolean) => {
        expect(hitTerrainEarly).toBe(true);
        expect(ref.gustElapsed).toBeUndefined();
      },
    },
    {
      label: "apex-gust-v3 high arc triggering apex gust pulse",
      wind: { model: "apex-gust-v3" as const, baseSpeed: 28, gustSpeed: 42, referenceY: 320 },
      angle: 72,
      power: 60,
      sx: 140,
      assertState: (ref: projectileMotion.BallisticMotion, hitTerrainEarly: boolean) => {
        expect(hitTerrainEarly).toBe(true);
        expect(ref.gustAscent).toBeGreaterThanOrEqual(MIN_GUST_ASCENT);
        expect(ref.gustElapsed).toBeGreaterThan(0);
      },
    },
    {
      label: "apex-gust-v3 high arc with negative gust",
      wind: { model: "apex-gust-v3" as const, baseSpeed: 20, gustSpeed: -45, referenceY: 320 },
      angle: 70,
      power: 58,
      sx: 220,
      assertState: (ref: projectileMotion.BallisticMotion, hitTerrainEarly: boolean) => {
        expect(hitTerrainEarly).toBe(true);
        expect(ref.gustAscent).toBeGreaterThanOrEqual(MIN_GUST_ASCENT);
        expect(ref.gustElapsed).toBeGreaterThan(0);
      },
    },
    {
      label: "apex-gust-v3 shallow arc below apex ascent threshold",
      wind: { model: "apex-gust-v3" as const, baseSpeed: 15, gustSpeed: 50, referenceY: 320 },
      angle: 14,
      power: 42,
      sx: 140,
      assertState: (ref: projectileMotion.BallisticMotion, hitTerrainEarly: boolean) => {
        expect(hitTerrainEarly).toBe(true);
        expect(ref.gustAscent ?? 0).toBeLessThan(MIN_GUST_ASCENT);
        expect(ref.gustElapsed).toBe(GUST_DURATION);
      },
    },
    {
      label: "gust-v4 exiting east map boundary against the base wind",
      wind: { model: "gust-v4" as const, baseSpeed: -45, gustSpeed: 300, referenceY: 320 },
      angle: 60,
      power: 70,
      sx: 680,
      assertState: (ref: projectileMotion.BallisticMotion, hitTerrainEarly: boolean) => {
        expect(hitTerrainEarly).toBe(false);
        expect(projectileMotion.projectileOutOfBounds(ref, 800, 480)).toBe(true);
        expect(ref.gustElapsed).toBeGreaterThan(GUST_DURATION);
      },
    },
    {
      label: "apex-gust-v3 exiting east map boundary",
      wind: { model: "apex-gust-v3" as const, baseSpeed: 90, gustSpeed: 75, referenceY: 320 },
      angle: 38,
      power: 95,
      sx: 680,
      assertState: (ref: projectileMotion.BallisticMotion, hitTerrainEarly: boolean) => {
        expect(hitTerrainEarly).toBe(false);
        expect(ref.x).toBeGreaterThan(880);
      },
    },
  ])("matches advanceProjectile bit for bit for $label", ({ wind, angle, power, sx, assertState }) => {
    const terrain = flatTerrain(800, 480);
    const sy = terrain.getHeightAt(sx);
    const ref = launchFromBarrel(sx, sy, angle, power);
    let landX = ref.x;
    let landY = ref.y;
    let hitTerrainEarly = false;
    let complete = false;
    let steps = 0;

    for (let step = 0; step < BALLISTICS_MAX_STEPS; step++) {
      steps = step + 1;
      advanceProjectile(ref, BALLISTICS_DT, 220, wind);
      if (terrain.checkCollision(ref.x, ref.y)) {
        landX = ref.x;
        landY = ref.y;
        hitTerrainEarly = true;
        complete = true;
        break;
      }
      if (referenceExit(ref, wind, terrain)) {
        complete = true;
        break;
      }
      landX = ref.x;
      landY = ref.y;
    }

    assertState(ref, hitTerrainEarly);
    const simulated = simulateShot(sx, sy, angle, power, wind, 220, terrain, BALLISTICS_MAX_STEPS);
    expect(simulated).toEqual({ landX, landY, hitTerrainEarly, complete, steps });
  });

  it.each([
    { label: "positive numeric wind", wind: 32, sx: 160, angle: 58, power: 60, isGrenade: false, minBounces: 0 },
    { label: "negative numeric wind", wind: -38, sx: 620, angle: 122, power: 58, isGrenade: false, minBounces: 0 },
    { label: "low-speed numeric wind (speed <= 4 branch)", wind: 0, sx: 400, angle: 85, power: 0, isGrenade: false, minBounces: 0 },
    { label: "numeric wind GRENADE multi-bounce on DIRT", wind: 18, sx: 170, angle: 68, power: 44, isGrenade: true, minBounces: 2 },
  ])("matches legacy Math.sqrt numeric wind physics bit for bit for $label", ({ wind, sx, angle, power, isGrenade, minBounces }) => {
    const terrain = flatTerrain(800, 480);
    const sy = terrain.getHeightAt(sx);
    const ref = createEmptyBallisticMotion();
    resetMotionFromAngle(ref, sx, sy, angle, power, true);
    let landX = ref.x;
    let landY = ref.y;
    let hitTerrainEarly = false;
    let complete = false;
    let bounceCount = 0;
    let sawNoDragStep = false;
    let steps = 0;

    for (let step = 0; step < BALLISTICS_MAX_STEPS; step++) {
      steps = step + 1;
      ref.vy += 220 * BALLISTICS_DT;
      ref.vx += wind * BALLISTICS_DT;
      const speed = Math.sqrt(ref.vx * ref.vx + ref.vy * ref.vy);
      if (speed > 4) {
        const drag = BALLISTICS_DRAG * speed * BALLISTICS_DT;
        ref.vx -= (ref.vx / speed) * drag;
        ref.vy -= (ref.vy / speed) * drag;
      } else {
        sawNoDragStep = true;
      }
      ref.x += ref.vx * BALLISTICS_DT;
      ref.y += ref.vy * BALLISTICS_DT;

      if (terrain.checkCollision(ref.x, ref.y)) {
        if (isGrenade) {
          if (referenceGrenadeContact(ref, terrain, ++bounceCount)) {
            landX = ref.x;
            landY = ref.y;
            complete = true;
            break;
          }
        } else {
          landX = ref.x;
          landY = ref.y;
          hitTerrainEarly = true;
          complete = true;
          break;
        }
      }
      if (ref.x < -80 || ref.x > terrain.width + 80 || ref.y > terrain.height + 120) {
        complete = true;
        break;
      }
      landX = ref.x;
      landY = ref.y;
    }

    if (power === 0) {
      expect(sawNoDragStep).toBe(true);
    }
    expect(bounceCount).toBeGreaterThanOrEqual(minBounces);
    const simulated = isGrenade
      ? simulateSmartShot(sx, sy, angle, power, wind, 220, terrain, "GRENADE", BALLISTICS_MAX_STEPS)
      : simulateShot(sx, sy, angle, power, wind, 220, terrain, BALLISTICS_MAX_STEPS);
    expect(simulated).toEqual({ landX, landY, hitTerrainEarly, complete, steps });
  });

  it.each<[string, BallisticWind, TerrainMaterial, number]>([
    ["DIRT with gust-v4", { model: "gust-v4", baseSpeed: 20, gustSpeed: -225, referenceY: 336 }, TERRAIN_MATERIAL.DIRT, 2],
    ["DIRT with apex-gust-v3", { model: "apex-gust-v3", baseSpeed: 20, gustSpeed: -30, referenceY: 336 }, TERRAIN_MATERIAL.DIRT, 2],
    ["DIRT with quadratic-v1", { model: "quadratic-v1", baseSpeed: -18, gustSpeed: 25, referenceY: 336 }, TERRAIN_MATERIAL.DIRT, 2],
    ["SOFT with quadratic-v1", { model: "quadratic-v1", baseSpeed: -18, gustSpeed: 25, referenceY: 336 }, TERRAIN_MATERIAL.SOFT, 1],
    ["ROCK with calm apex-gust-v3", { model: "apex-gust-v3", baseSpeed: 12, gustSpeed: 0, referenceY: 336 }, TERRAIN_MATERIAL.ROCK, 2],
    ["ROCK with apex-gust-v3", { model: "apex-gust-v3", baseSpeed: 12, gustSpeed: 24, referenceY: 336 }, TERRAIN_MATERIAL.ROCK, 2],
  ])("matches reference GRENADE multi-bounce physics bit for bit on %s", (_label, wind, material, minBounces) => {
    const terrain = flatTerrain(800, 480);
    terrain.setMaterialRange(0, terrain.width - 1, material);
    const sx = 170;
    const sy = terrain.getHeightAt(sx);
    const angle = 62;
    const power = 20;
    const ref = launchFromBarrel(sx, sy, angle, power);
    let landX = ref.x;
    let landY = ref.y;
    let complete = false;
    let bounceCount = 0;
    let steps = 0;

    for (let step = 0; step < BALLISTICS_MAX_STEPS; step++) {
      steps = step + 1;
      advanceProjectile(ref, BALLISTICS_DT, 220, wind);
      if (terrain.checkCollision(ref.x, ref.y)) {
        if (referenceGrenadeContact(ref, terrain, ++bounceCount)) {
          landX = ref.x;
          landY = ref.y;
          complete = true;
          break;
        }
      }
      if (referenceExit(ref, wind, terrain)) {
        complete = true;
        break;
      }
      landX = ref.x;
      landY = ref.y;
    }

    expect(bounceCount).toBeGreaterThanOrEqual(minBounces);
    const simulated = simulateSmartShot(sx, sy, angle, power, wind, 220, terrain, "GRENADE", BALLISTICS_MAX_STEPS);
    expect(simulated).toEqual({ landX, landY, hitTerrainEarly: false, complete, steps });
  });

  it.each([
    { gustSpeed: 50, label: "across and beyond the 600-step gust-v4 lookup table" },
    // Unvalidated speeds under GUST_V4_MIN_SPEED push nothing in the engine, so the table must not either.
    { gustSpeed: 3, label: "for an out-of-domain gust-v4 speed below 5 px/s" },
    { gustSpeed: -4, label: "for an out-of-domain westward gust-v4 speed below 5 px/s" },
    // Non-finite speeds push nothing either: neither side may propagate NaN or Infinity.
    { gustSpeed: Number.NaN, label: "for a NaN gust-v4 speed" },
    { gustSpeed: Number.POSITIVE_INFINITY, label: "for an eastward infinite gust-v4 speed" },
    { gustSpeed: Number.NEGATIVE_INFINITY, label: "for a westward infinite gust-v4 speed" },
  ])("matches advanceProjectile bit-for-bit $label", ({ gustSpeed }) => {
    const terrain = flatTerrain(800, 480, 0.9);
    const weather = { model: "gust-v4" as const, baseSpeed: -20, gustSpeed, referenceY: 432 };
    const sx = 400;
    const sy = 432;
    const angle = 90;
    const power = 99;
    const gravity = 100;
    const maxSteps = 700;

    const ref = projectileMotion.launchFromBarrel(sx, sy, angle, power);
    let landX = ref.x;
    let landY = ref.y;
    let hitTerrainEarly = false;
    let complete = false;
    let steps = 0;
    for (let step = 0; step < maxSteps; step++) {
      steps = step + 1;
      projectileMotion.advanceProjectile(ref, BALLISTICS_DT, gravity, weather);
      if (projectileMotion.projectileOutOfBounds(ref, terrain.width, terrain.height)) {
        complete = true;
        break;
      }
      if (terrain.checkCollision(ref.x, ref.y)) {
        landX = ref.x;
        landY = ref.y;
        hitTerrainEarly = true;
        complete = true;
        break;
      }
      landX = ref.x;
      landY = ref.y;
    }

    expect(steps).toBeGreaterThan(EXPERT_OWN_OPEN_FLIGHT_MAX_STEPS);
    expect(simulateShot(sx, sy, angle, power, weather, gravity, terrain, maxSteps)).toEqual({
      landX, landY, hitTerrainEarly, complete, steps,
    });
  });

  it("executes searchBallisticSolution across all wind regimes without per-step advanceProjectile dispatch", () => {
    const terrain = flatTerrain(800, 480);
    const advanceSpy = vi.spyOn(projectileMotion, "advanceProjectile");
    const hypotSpy = vi.spyOn(Math, "hypot");
    const winds: readonly BallisticWind[] = [
      12,
      { model: "quadratic-v1", baseSpeed: 24, gustSpeed: 30, referenceY: 320 },
      { model: "apex-gust-v3", baseSpeed: -15, gustSpeed: 0, referenceY: 320 },
      { model: "apex-gust-v3", baseSpeed: 24, gustSpeed: 35, referenceY: 320 },
      { model: "gust-v4", baseSpeed: -15, gustSpeed: 0, referenceY: 320 },
      { model: "gust-v4", baseSpeed: 24, gustSpeed: -75, referenceY: 320 },
    ];

    for (const wind of winds) {
      const result = searchBallisticSolution({
        ...searchConfig(terrain),
        wind,
        gravity: 220,
        aMin: 30,
        aMax: 60,
        coarseStep: 10,
        fineStep: 0,
        powerIterations: 5,
      });
      expect(result.complete).toBe(true);
    }

    expect(advanceSpy).not.toHaveBeenCalled();
    expect(hypotSpy).not.toHaveBeenCalled();
  });

  it("reuses per-angle evaluations across overlapping cones with identical results", () => {
    const terrain = flatTerrain(800, 480);
    const wind: BallisticWind = { model: "gust-v4", baseSpeed: 12, gustSpeed: 40, referenceY: 480 };
    const base = {
      ...searchConfig(terrain),
      wind,
      gravity: 220,
      coarseStep: 5,
      fineStep: 1.5,
      fineWindow: 4,
      powerIterations: 10,
      earlyExitError: undefined,
    };
    const cones: ReadonlyArray<{ aMin: number; aMax: number }> = [
      { aMin: 15, aMax: 85 },
      { aMin: 15, aMax: 50 },
      { aMin: 50, aMax: 85 },
    ];

    const uncached = cones.map((cone) => searchBallisticSolution({ ...base, ...cone }));
    const collisionSpy = vi.spyOn(terrain, "checkCollision");
    const angleCache = new Map<number, BallisticAngleResult>();

    const fullCached = searchBallisticSolution({ ...base, ...cones[0], angleCache });
    const callsAfterFull = collisionSpy.mock.calls.length;
    const lowCached = searchBallisticSolution({ ...base, ...cones[1], angleCache });
    const highCached = searchBallisticSolution({ ...base, ...cones[2], angleCache });
    const callsAfterSubCones = collisionSpy.mock.calls.length;

    expect(fullCached).toEqual(uncached[0]);
    expect(lowCached).toEqual(uncached[1]);
    expect(highCached).toEqual(uncached[2]);
    expect(callsAfterFull).toBeGreaterThan(0);

    // Coarse sweeps of [15, 50] and [50, 85] are subsets of [15, 85], so reuse saves work.
    collisionSpy.mockClear();
    const lowUncached = searchBallisticSolution({ ...base, ...cones[1] });
    const highUncached = searchBallisticSolution({ ...base, ...cones[2] });
    const uncachedSubConeCalls = collisionSpy.mock.calls.length;
    expect(lowCached).toEqual(lowUncached);
    expect(highCached).toEqual(highUncached);
    expect(callsAfterSubCones - callsAfterFull).toBeLessThan(uncachedSubConeCalls);

    // Early exit matching solveExpertAim must yield identical results across overlapping cones.
    const earlyExitCfg = { ...base, earlyExitError: 4 };
    const earlyExpected = cones.map((cone) => searchBallisticSolution({ ...earlyExitCfg, ...cone }));
    const earlyCache = new Map<number, BallisticAngleResult>();
    const earlyActual = cones.map((cone) => searchBallisticSolution({ ...earlyExitCfg, ...cone, angleCache: earlyCache }));
    expect(earlyActual).toEqual(earlyExpected);
  });
});
