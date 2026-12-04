import { QUADRATIC_DRAG } from '../../wind';
import { describe, it, expect } from 'vitest';
import {
  launchFromBarrel,
  createEmptyBallisticMotion,
  createEmptyBarrelLaunchGeometry,
  fillBarrelLaunchGeometry,
  resetMotionFromAngle,
  resetMotionFromBarrel,
  advanceProjectile,
  BALLISTICS_DT,
  projectileOutOfBounds,
  BALLISTICS_BASE_SPEED,
  BARREL_LENGTH,
  BARREL_START_Y_OFFSET
} from '../projectileMotion';

describe('projectileMotion', () => {
  describe('launchFromBarrel', () => {
    it('launches horizontally at 0 degrees', () => {
      const motion = launchFromBarrel(100, 100, 0, 1);

      // cos(0) = 1, sin(0) = 0
      expect(motion.x).toBeCloseTo(100 + BARREL_LENGTH);
      expect(motion.y).toBeCloseTo(100 - BARREL_START_Y_OFFSET);
      expect(motion.vx).toBeCloseTo(BALLISTICS_BASE_SPEED);
      expect(motion.vy).toBeCloseTo(0);
    });

    it('launches vertically at 90 degrees', () => {
      const motion = launchFromBarrel(100, 100, 90, 1);

      // cos(90) = 0, sin(90) = 1
      expect(motion.x).toBeCloseTo(100);
      expect(motion.y).toBeCloseTo(100 - BARREL_START_Y_OFFSET - BARREL_LENGTH);
      expect(motion.vx).toBeCloseTo(0);
      expect(motion.vy).toBeCloseTo(-BALLISTICS_BASE_SPEED);
    });

    it('launches in opposite direction at 180 degrees', () => {
      const motion = launchFromBarrel(100, 100, 180, 1);

      // cos(180) = -1, sin(180) = 0
      expect(motion.x).toBeCloseTo(100 - BARREL_LENGTH);
      expect(motion.y).toBeCloseTo(100 - BARREL_START_Y_OFFSET);
      expect(motion.vx).toBeCloseTo(-BALLISTICS_BASE_SPEED);
      expect(motion.vy).toBeCloseTo(0);
    });

    it('scales speed based on power', () => {
      const motion = launchFromBarrel(100, 100, 0, 2);

      expect(motion.vx).toBeCloseTo(BALLISTICS_BASE_SPEED * 2);
    });
  });

  describe('fillBarrelLaunchGeometry, resetMotionFromBarrel, and resetMotionFromAngle', () => {
    it('matches launchFromBarrel in standard and unit-order modes and clears gust state', () => {
      const motion = createEmptyBallisticMotion();
      expect(Object.keys(motion)).toEqual(['x', 'y', 'vx', 'vy', 'gustAscent', 'gustElapsed']);

      const weather = { model: 'apex-gust-v1' as const, baseSpeed: 20, gustSpeed: -40, referenceY: 365 };
      const geom = createEmptyBarrelLaunchGeometry();
      fillBarrelLaunchGeometry(geom, 170, 365, 61);
      resetMotionFromBarrel(motion, geom, 62, false);
      const fresh = launchFromBarrel(170, 365, 61, 62);
      expect(motion.x).toBe(fresh.x);
      expect(motion.y).toBe(fresh.y);
      expect(motion.vx).toBe(fresh.vx);
      expect(motion.vy).toBe(fresh.vy);

      for (let step = 0; step < 200; step++) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
      }
      expect(motion.gustAscent).toBeDefined();
      expect(motion.gustElapsed).toBeDefined();

      resetMotionFromBarrel(motion, geom, 62, true);
      const unit = launchFromBarrel(170, 365, 61, 1);
      expect(motion.x).toBe(unit.x);
      expect(motion.y).toBe(unit.y);
      expect(motion.vx).toBe(unit.vx * 62);
      expect(motion.vy).toBe(unit.vy * 62);
      expect(motion.gustAscent).toBeUndefined();
      expect(motion.gustElapsed).toBeUndefined();

      for (let step = 0; step < 200; step++) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
      }
      expect(motion.gustAscent).toBeDefined();
      expect(motion.gustElapsed).toBeDefined();

      resetMotionFromAngle(motion, 170, 365, 61, 62, false);
      expect(motion.x).toBe(fresh.x);
      expect(motion.y).toBe(fresh.y);
      expect(motion.vx).toBe(fresh.vx);
      expect(motion.vy).toBe(fresh.vy);
      expect(motion.gustAscent).toBeUndefined();
      expect(motion.gustElapsed).toBeUndefined();

      for (let step = 0; step < 200; step++) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
      }
      resetMotionFromAngle(motion, 170, 365, 61, 62, true);
      expect(motion.x).toBe(unit.x);
      expect(motion.y).toBe(unit.y);
      expect(motion.vx).toBe(unit.vx * 62);
      expect(motion.vy).toBe(unit.vy * 62);
      expect(motion.gustAscent).toBeUndefined();
      expect(motion.gustElapsed).toBeUndefined();
    });
  });

  describe('advanceProjectile', () => {
    it.each([-1, 1])('pushes an arcing shot sideways once around its apex (direction %s)', (direction) => {
      const motion = launchFromBarrel(400, 365, 90, 40);
      const calm = { ...motion };
      const weather = { model: 'apex-gust-v1' as const, baseSpeed: 0, gustSpeed: direction * 290, referenceY: 365 };
      const calmWeather = { ...weather, gustSpeed: 0 };
      while (motion.vy < 0) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
        advanceProjectile(calm, BALLISTICS_DT, 220, calmWeather);
      }
      expect(motion.x).toBeCloseTo(calm.x, 2);
      for (let step = 0; step < 60; step++) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
        advanceProjectile(calm, BALLISTICS_DT, 220, calmWeather);
      }
      expect(motion.gustElapsed).toBe(0.5);
      expect(direction * (motion.vx - calm.vx)).toBeGreaterThan(90);
      expect(direction * (motion.x - calm.x)).toBeGreaterThan(20);
      motion.vy = -100;
      advanceProjectile(motion, BALLISTICS_DT, 220, weather);
      expect(motion.gustElapsed).toBe(0.5);
    });

    it.each([
      { model: 'apex-gust-v1', gustSpeed: 290 },
      { model: 'apex-gust-v3', gustSpeed: 25 },
    ] as const)('does not push a low shot with $model weather', ({ model, gustSpeed }) => {
      const motion = launchFromBarrel(400, 365, 1, 40);
      const calm = { ...motion };
      const weather = { model, baseSpeed: 0, gustSpeed, referenceY: 365 };
      for (let step = 0; step < 90; step++) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
        advanceProjectile(calm, BALLISTICS_DT, 220, { ...weather, gustSpeed: 0 });
      }
      expect(motion.x).toBe(calm.x);
      expect(motion.vx).toBe(calm.vx);
    });

    it('applies an opposite gust at the apex with the original per-unit strength', () => {
      const motion = launchFromBarrel(400, 365, 90, 40);
      const noGust = { ...motion };
      const original = { ...motion };
      const weather = { model: 'apex-gust-v2' as const, baseSpeed: 145, gustSpeed: -290, referenceY: 365 };
      const previousWeather = { ...weather, model: 'apex-gust-v1' as const };
      while (motion.vy < 0) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
        advanceProjectile(noGust, BALLISTICS_DT, 220, { ...weather, gustSpeed: 0 });
        advanceProjectile(original, BALLISTICS_DT, 220, previousWeather);
        if (motion.vy < 0) expect(motion.x).toBe(noGust.x);
      }
      for (let step = 0; step < 60; step++) {
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
        advanceProjectile(noGust, BALLISTICS_DT, 220, { ...weather, gustSpeed: 0 });
        advanceProjectile(original, BALLISTICS_DT, 220, previousWeather);
      }
      expect(motion).toEqual(original);
      expect(motion.x).toBeLessThan(noGust.x);
      expect(motion.gustElapsed).toBe(0.5);
    });

    it.each([-75, 75])('adds the calibrated v3 impulse for a gust of %s px/s', (gustSpeed) => {
      const motion = launchFromBarrel(400, 365, 90, 40);
      const weather = { model: 'apex-gust-v3' as const, baseSpeed: 145, gustSpeed, referenceY: 365 };
      let impulse = 0;
      while (motion.vy < 0) {
        const withoutGust = { ...motion };
        advanceProjectile(withoutGust, BALLISTICS_DT, 220, { ...weather, gustSpeed: 0 });
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
        const change = motion.vx - withoutGust.vx;
        if (motion.vy < 0) expect(change).toBe(0);
        impulse += change;
      }
      for (let step = 0; step < 60; step++) {
        const withoutGust = { ...motion };
        advanceProjectile(withoutGust, BALLISTICS_DT, 220, { ...weather, gustSpeed: 0 });
        advanceProjectile(motion, BALLISTICS_DT, 220, weather);
        impulse += motion.vx - withoutGust.vx;
      }
      expect(motion.gustElapsed).toBe(0.5);
      expect(impulse).toBeCloseTo(100 * gustSpeed / 290, 10);
    });

    it('uses only relative-air quadratic drag, including in still air at low speed', () => {
      const p = { x: 0, y: 200, vx: 3, vy: -4 };
      const dt = 1 / 120;
      advanceProjectile(p, dt, 220, { model: 'quadratic-v1', baseSpeed: 0, gustSpeed: 0, referenceY: 400 });
      expect(p.vx).toBeCloseTo(3 - QUADRATIC_DRAG * 5 * 3 * dt, 12);
      expect(p.vy).toBeCloseTo(-4 + (220 + QUADRATIC_DRAG * 5 * 4) * dt, 12);
      expect(p.x).toBeCloseTo(p.vx * dt, 12);
    });

    it('applies gravity and wind correctly', () => {
      const p = { x: 0, y: 0, vx: 0, vy: 0 };
      const dt = 1;
      const gravity = 2;
      const wind = 3;

      advanceProjectile(p, dt, gravity, wind);

      // p.vy += gravity * dt -> 2
      // p.vx += wind * dt -> 3
      // speed = hypot(3, 2) = sqrt(9 + 4) = sqrt(13) = 3.60555
      // 3.60555 <= 4, so no drag

      expect(p.vx).toBe(3);
      expect(p.vy).toBe(2);
      expect(p.x).toBe(3);
      expect(p.y).toBe(2);
    });

    it('does not apply drag if speed <= 4', () => {
      const p = { x: 0, y: 0, vx: 3, vy: 0 };
      const dt = 1;

      advanceProjectile(p, dt, 0, 0); // no gravity or wind

      // Speed is 3, which is <= 4, so no drag.
      expect(p.vx).toBe(3); // unchanged velocity
      expect(p.vy).toBe(0);
      expect(p.x).toBe(3); // x += vx * dt
      expect(p.y).toBe(0);
    });

    it('applies drag if speed > 4', () => {
      const p = { x: 0, y: 0, vx: 5, vy: 0 };
      const dt = 1;

      advanceProjectile(p, dt, 0, 0); // no gravity or wind

      // Speed is 5, which is > 4, so drag is applied.
      // drag = BALLISTICS_DRAG * speed * dt = 0.28 * 5 * 1 = 1.4
      // vx -= (vx / speed) * drag = (5 / 5) * 1.4 = 1.4
      // vx = 5 - 1.4 = 3.6
      expect(p.vx).toBeCloseTo(3.6);
      expect(p.vy).toBe(0);
      expect(p.x).toBeCloseTo(3.6);
      expect(p.y).toBe(0);
    });

    it('applies drag correctly with both vx and vy when speed > 4', () => {
      const p = { x: 0, y: 0, vx: 3, vy: 4 }; // speed = 5 before drag
      const dt = 1;

      advanceProjectile(p, dt, 0, 0);

      // drag = BALLISTICS_DRAG * 5 * 1 = 1.4
      // vx -= (3 / 5) * 1.4 = 0.6 * 1.4 = 0.84 -> 3 - 0.84 = 2.16
      // vy -= (4 / 5) * 1.4 = 0.8 * 1.4 = 1.12 -> 4 - 1.12 = 2.88
      expect(p.vx).toBeCloseTo(2.16);
      expect(p.vy).toBeCloseTo(2.88);
      expect(p.x).toBeCloseTo(2.16);
      expect(p.y).toBeCloseTo(2.88);
    });
  });

  describe('projectileOutOfBounds', () => {
    it('returns false when inside bounds', () => {
      expect(projectileOutOfBounds({ x: 100, y: 100, vx: 0, vy: 0 }, 800, 600)).toBe(false);
      expect(projectileOutOfBounds({ x: -60, y: 0, vx: 0, vy: 0 }, 800, 600)).toBe(false); // Exactly on the edge -60
      expect(projectileOutOfBounds({ x: 860, y: 600, vx: 0, vy: 0 }, 800, 600)).toBe(false); // Exactly on the edge width+60
    });

    it('returns true when outside left bound', () => {
      expect(projectileOutOfBounds({ x: -61, y: 100, vx: 0, vy: 0 }, 800, 600)).toBe(true);
    });

    it('returns true when outside right bound', () => {
      expect(projectileOutOfBounds({ x: 861, y: 100, vx: 0, vy: 0 }, 800, 600)).toBe(true);
    });

    it('returns true when outside bottom bound', () => {
      expect(projectileOutOfBounds({ x: 100, y: 751, vx: 0, vy: 0 }, 800, 600)).toBe(true);
    });

    it('does not return true when above top bound', () => {
      // Y is positive downwards, so negative Y is above the screen
      expect(projectileOutOfBounds({ x: 100, y: -1000, vx: 0, vy: 0 }, 800, 600)).toBe(false);
    });
  });
});
