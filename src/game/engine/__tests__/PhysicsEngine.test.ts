import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PhysicsEngine } from '../PhysicsEngine';
import { TerrainManager } from '../Terrain';
import { TERRAIN_MATERIAL } from '../../../types/terrain';
import { VGA_PALETTE } from '../../../types/game';
import { createRecordingCanvasContext } from './recordingCanvasContext';

describe('PhysicsEngine', () => {
  let engine: PhysicsEngine;

  beforeEach(() => {
    engine = new PhysicsEngine();
  });

  it('traces real positions and highlights only the active gust', () => {
    const { ctx } = createRecordingCanvasContext();
    const colors: Array<typeof ctx.strokeStyle> = [];
    const moveTo = vi.spyOn(ctx, 'moveTo');
    const lineTo = vi.spyOn(ctx, 'lineTo');
    const stroke = vi.spyOn(ctx, 'stroke').mockImplementation(() => { colors.push(ctx.strokeStyle); });
    engine.launchProjectile(400, 160, 90, 40, 'MISSILE');
    const projectile = engine.getProjectiles()[0];
    engine.draw(ctx, 0, true);
    Object.assign(projectile, { x: 400, y: 150 });
    engine.draw(ctx, 20, true);
    Object.assign(projectile, { x: 402, y: 149, gustElapsed: 0.25 });
    engine.draw(ctx, 40, true);
    expect(moveTo).toHaveBeenLastCalledWith(400, 160);
    expect(lineTo).toHaveBeenLastCalledWith(402, 149);
    Object.assign(projectile, { x: 404, y: 150, gustElapsed: 0.5 });
    engine.draw(ctx, 60, true);
    expect(colors).toEqual([VGA_PALETTE.CYAN, VGA_PALETTE.YELLOW, VGA_PALETTE.CYAN]);

    engine.clear(false);
    engine.launchProjectile(100, 100, 45, 50, 'MISSILE');
    engine.draw(ctx, 80, true);
    expect(stroke).toHaveBeenCalledTimes(3);
  });

  describe('active projectile queries', () => {
    it('starts empty and reports a launch', () => {
      expect(engine.hasActiveProjectiles()).toBe(false);
      expect(engine.count).toBe(0);

      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      expect(engine.hasActiveProjectiles()).toBe(true);
      expect(engine.count).toBe(1);
    });

    it('clears without notifying settlement when asked', () => {
      const spy = vi.fn();
      engine.onAllProjectilesSettled = spy;
      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      engine.clear(false);
      expect(engine.hasActiveProjectiles()).toBe(false);
      expect(engine.count).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    });

    it('clears and notifies settlement when projectiles were in flight', () => {
      const spy = vi.fn();
      engine.onAllProjectilesSettled = spy;
      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      engine.clear();
      expect(engine.hasActiveProjectiles()).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Projectile updates and out of bounds', () => {
    it('should maintain state when some but not all projectiles are removed via out of bounds', () => {
      const terrainManager = { width: 800, height: 600, checkCollision: () => false };

      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');

      engine.getProjectiles()[0].x = 10000;

      engine.updateProjectiles(0.1, 9.8, 0, terrainManager as unknown as TerrainManager);

      expect(engine.hasActiveProjectiles()).toBe(true);
      expect(engine.count).toBe(1);
    });

    it('returns false and triggers settlement when the last projectile leaves bounds', () => {
      let settlementCalled = false;
      engine.onAllProjectilesSettled = () => {
        settlementCalled = true;
      };

      const terrainManager = { width: 800, height: 600, checkCollision: () => false };
      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      engine.getProjectiles()[0].x = 10000;
      engine.updateProjectiles(0.1, 9.8, 0, terrainManager as unknown as TerrainManager);

      expect(engine.hasActiveProjectiles()).toBe(false);
      expect(engine.count).toBe(0);
      expect(settlementCalled).toBe(true);
    });

    it('should accurately report status when a projectile impacts terrain', () => {
      const terrainManager = {
        width: 800,
        height: 600,
        checkCollision: () => true,
        destroyTerrain: () => {},
        destroyTerrainShaft: () => {},
        getMaterialAt: () => TERRAIN_MATERIAL.DIRT,
      };

      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      engine.updateProjectiles(0.1, 9.8, 0, terrainManager as unknown as TerrainManager);

      expect(engine.hasActiveProjectiles()).toBe(false);
      expect(engine.count).toBe(0);
    });

    it('should allow a projectile at maximum power (100) to travel across the screen width (800px)', () => {
      const terrainManager = { width: 1200, height: 1000, checkCollision: () => false };

      engine.launchProjectile(0, 300, 45, 100, 'MISSILE');

      const dt = 1 / 120;
      let steps = 0;

      while (engine.hasActiveProjectiles() && steps < 1000) {
        engine.updateProjectiles(dt, 260, 0, terrainManager as unknown as TerrainManager);
        steps++;

        const projectiles = engine.getProjectiles();
        if (projectiles.length > 0 && projectiles[0].vy > 0 && projectiles[0].y >= 300) {
          break;
        }
      }

      const projectiles = engine.getProjectiles();
      expect(projectiles.length).toBeGreaterThan(0);
      expect(projectiles[0].x).toBeGreaterThan(800);
    });
  });

  describe('checkSettlement', () => {
    it('does nothing when previousCount is 0 and current is 0', () => {
      const spy = vi.fn();
      engine.onAllProjectilesSettled = spy;
      engine.checkSettlement();
      expect(spy).not.toHaveBeenCalled();
    });

    it('does nothing when projectiles are added', () => {
      const spy = vi.fn();
      engine.onAllProjectilesSettled = spy;

      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      engine.checkSettlement();

      expect(spy).not.toHaveBeenCalled();
    });

    it('calls onAllProjectilesSettled only once when the last projectile is cleared', () => {
      const spy = vi.fn();
      engine.onAllProjectilesSettled = spy;

      engine.launchProjectile(0, 0, 45, 100, 'MISSILE');
      engine.clear();
      engine.checkSettlement();

      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Explosion damage on rock terrain', () => {
    it('inflicts 50% more blast damage on rock with unchanged blast radius', () => {
      const terrain = new TerrainManager(400, 300);
      terrain.loadHeights(Array.from({ length: 400 }, () => 150));
      terrain.setMaterialRange(80, 160, 'ROCK');

      const tankManager = {
        checkTankCollision: vi.fn().mockReturnValue(false),
        applyExplosionDamage: vi.fn(),
        updateTankPositions: vi.fn(),
        checkTankBurial: vi.fn(),
        getPlayerById: vi.fn().mockReturnValue(undefined),
      };

      // Launch a MISSILE (base damage 35, radius 28) that impacts at x=120, y=150 (on rock)
      engine.launchProjectile(120, 140, 90, 10, 'MISSILE');
      engine.updateProjectiles(
        1.0,
        260,
        0,
        terrain,
        tankManager as unknown as import('../../entities/TankManager').TankManager,
      );

      // Verify rock was not carved
      expect(terrain.getHeightAt(120)).toBe(150);

      // Verify splash damage was 50% stronger (35 * 1.5 = 53) with unchanged blast radius (28)
      expect(tankManager.applyExplosionDamage).toHaveBeenCalledTimes(1);
      expect(tankManager.applyExplosionDamage).toHaveBeenCalledWith(
        expect.objectContaining({
          explosionX: 120,
          explosionY: expect.any(Number),
          radius: 28,
          maxDamage: 53,
          shooterId: undefined,
          weaponId: 'MISSILE',
          isDirectHit: false,
          terrain: expect.anything(),
          shotId: expect.any(Number),
          munitionId: 0,
        }),
      );
    });
  });
});

