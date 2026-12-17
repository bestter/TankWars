import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameEngine } from "../GameEngine";
import { PhysicsEngine } from "../PhysicsEngine";
import type { TerrainManager } from "../Terrain";
import { BALLISTICS_DT } from "../projectileMotion";
import { makePlayer, makeRoundMap, makeTank } from "../../__tests__/helpers";
import { TERRAIN_MATERIAL } from "../../../types/terrain";
import type { GustV4Weather } from "../../wind";
import { insideTankHitbox } from "../../combatConstants";
import type { CombatDamageEvent } from "../../economy/shotRewards";

const GROUND_Y = 365;

function gust(gustSpeed: number, baseSpeed = 0): GustV4Weather {
  return { model: "gust-v4", baseSpeed, gustSpeed, referenceY: GROUND_Y };
}

function openSky(overrides: Partial<TerrainManager> = {}): TerrainManager {
  return {
    width: 800,
    height: 480,
    checkCollision: () => false,
    destroyTerrain: vi.fn(),
    destroyTerrainShaft: vi.fn(),
    getHeightAt: () => 400,
    getMaterialAt: () => TERRAIN_MATERIAL.DIRT,
    isBlastOccludedByRock: () => false,
    ...overrides,
  } as unknown as TerrainManager;
}

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("gust-v4 in the local engine", () => {
  it("brings a 60° / 65 % MISSILE back onto its shooter with a -300 px/s gust, with ordinary damage and no reward", () => {
    const engine = new GameEngine(800, 480, { headless: true, gravity: 260 });
    try {
      const map = { ...makeRoundMap(1, GROUND_Y), weather: gust(-300) };
      engine.setPlayers([
        makePlayer({ id: "shooter", tank: makeTank("t-shooter", 200, GROUND_Y), inventory: { MISSILE: 3 } }),
        makePlayer({ id: "target", tank: makeTank("t-target", 600, GROUND_Y) }),
      ], map);
      expect(engine.getWeather()).toEqual(map.weather);
      const shooter = engine.getTankManager().getPlayers()[0];
      shooter.tank.angle = 60;
      shooter.tank.power = 65;
      shooter.tank.currentWeapon = "MISSILE";
      const healthBefore = shooter.tank.health;
      const explosions = vi.spyOn(engine.getTankManager(), "applyExplosionDamage");
      const damage: CombatDamageEvent[] = [];
      engine.combatObserver = { emit: event => { if (event.kind === "damage") damage.push(event.event); return true; } };
      const impacts: Array<{ x: number; y: number }> = [];
      engine.onProjectileHit = ({ x, y }) => { impacts.push({ x, y }); };

      let leftOwnerHitbox = false;
      const horizontalSpeeds: number[] = [];
      engine.onPhysicsStep = projectiles => {
        for (const p of projectiles) {
          leftOwnerHitbox ||= p.hasLeftOwnerHitbox === true;
          horizontalSpeeds.push(p.vx);
        }
      };
      expect(engine.getTurnManager().tryFire()).toBe(true);
      const update = Reflect.get(engine, "update") as (dt: number) => void;
      for (let step = 0; step < 10_000 && !engine.getPendingShotResult(); step++) update.call(engine, BALLISTICS_DT);

      const result = engine.getPendingShotResult();
      expect(result).not.toBeNull();
      expect(leftOwnerHitbox).toBe(true);
      expect(horizontalSpeeds[0]).toBeGreaterThan(0);
      expect(horizontalSpeeds.at(-1)).toBeLessThan(0);
      // A direct impact inside the shooter's own hitbox, with the ordinary MISSILE splash falloff.
      expect(impacts).toHaveLength(1);
      const [{ x, y }] = impacts;
      expect(insideTankHitbox(x, y, { x: 200, y: GROUND_Y })).toBe(true);
      expect(explosions).toHaveBeenCalledOnce();
      expect(explosions.mock.calls[0][0]).toMatchObject({
        shooterId: "shooter", weaponId: "MISSILE", isDirectHit: true, radius: 28, maxDamage: 35,
      });
      const expectedLoss = 35 * (1 - Math.hypot(200 - x, GROUND_Y - y) / 28);
      const blast = damage.filter(event => event.source === "projectile");
      expect(blast).toEqual([expect.objectContaining({
        shooterId: "shooter", victimId: "shooter", weaponId: "MISSILE", classification: "direct",
      })]);
      expect(blast[0].healthDamageMilli / 1000).toBeCloseTo(expectedLoss, 2);
      // The crater then drops the shooter: ordinary fall damage, still attributed to its own shot.
      expect(damage.every(event => event.victimId === "shooter" && event.shooterId === "shooter")).toBe(true);
      const totalLoss = damage.reduce((sum, event) => sum + event.healthDamageMilli, 0) / 1000;
      expect(healthBefore - shooter.tank.health).toBeCloseTo(totalLoss, 3);
      // Self-damage earns nothing and is not reported as hitting an opponent.
      expect(result?.directHitVictimIds).toEqual([]);
      expect(result?.hasEarnings).toBe(false);
      expect(result?.awards).toEqual([]);
      expect(result?.balances).toEqual([{ playerId: "shooter", money: shooter.money }, { playerId: "target", money: 1000 }]);
    } finally {
      engine.stop();
    }
  });

  it("keeps the flight time through a GRENADE rebound", () => {
    let grounded = false;
    const terrain = openSky({ checkCollision: () => grounded, getHeightAt: () => 300 });
    const physics = new PhysicsEngine(() => 0.5);
    physics.launchProjectile(100, 200, 45, 80, "GRENADE", "owner");
    const grenade = physics.getProjectiles()[0];
    let flightTime = 0;
    for (let step = 0; step < 72; step++) {
      physics.updateProjectiles(BALLISTICS_DT, 260, gust(150), terrain);
      flightTime += BALLISTICS_DT;
    }
    expect(grenade.gustElapsed).toBe(flightTime);
    expect(flightTime).toBeGreaterThan(0.5);
    grounded = true;
    physics.updateProjectiles(BALLISTICS_DT, 260, gust(150), terrain);
    flightTime += BALLISTICS_DT;
    expect(physics.getProjectiles()).toEqual([grenade]);
    expect(grenade.bounceCount).toBe(1);
    expect(grenade.gustElapsed).toBe(flightTime);
    grounded = false;
    physics.updateProjectiles(BALLISTICS_DT, 260, gust(150), terrain);
    expect(grenade.gustElapsed).toBe(flightTime + BALLISTICS_DT);
  });

  it("hands the parent flight time to every CLUSTER bomblet", () => {
    const physics = new PhysicsEngine(() => 0.5);
    physics.launchProjectile(400, 300, 80, 60, "CLUSTER", "owner");
    let flightTime = 0;
    for (let step = 0; step < 1000 && physics.count === 1; step++) {
      physics.updateProjectiles(BALLISTICS_DT, 260, gust(-225), openSky());
      flightTime += BALLISTICS_DT;
    }
    const bomblets = [...physics.getProjectiles()];
    expect(bomblets).toHaveLength(5);
    expect(flightTime).toBeGreaterThan(0.5);
    expect(bomblets.map(p => p.gustElapsed)).toEqual(Array(5).fill(flightTime));
    physics.updateProjectiles(BALLISTICS_DT, 260, gust(-225), openSky());
    expect(bomblets.map(p => p.gustElapsed)).toEqual(Array(5).fill(flightTime + BALLISTICS_DT));
  });

  it("restarts the flight time for every new shot, even from a recycled projectile", () => {
    const physics = new PhysicsEngine(() => 0.5);
    physics.launchProjectile(100, 200, 45, 60, "MISSILE", "owner");
    for (let step = 0; step < 90; step++) physics.updateProjectiles(BALLISTICS_DT, 260, gust(300), openSky());
    expect(physics.getProjectiles()[0].gustElapsed).toBeGreaterThan(0.7);
    physics.clear(false);
    physics.launchProjectile(100, 200, 45, 60, "MISSILE", "owner");
    expect(physics.getProjectiles()[0].gustElapsed).toBeUndefined();
    physics.updateProjectiles(BALLISTICS_DT, 260, gust(300), openSky());
    expect(physics.getProjectiles()[0].gustElapsed).toBe(BALLISTICS_DT);
  });
});
