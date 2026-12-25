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
  gustV4Acceleration,
  hypot2,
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

    describe('gust-v4 whole-flight push', () => {
      const flat = (gustSpeed: number, baseSpeed = 0) =>
        ({ model: 'gust-v4' as const, baseSpeed, gustSpeed, referenceY: 365 });

      it.each([
        { gustSpeed: 5, t: 0, expected: 110 },
        { gustSpeed: 300, t: 0, expected: 160 },
        { gustSpeed: 5, t: 60, expected: 0 },
        { gustSpeed: 300, t: 60, expected: 190 },
        { gustSpeed: -152.5, t: 0.5, expected: 115 * Math.exp(-0.5 / 0.23) + 0.25 * (40 + 150 * (1 - Math.exp(-0.5 / 0.7))) },
      ])('accelerates a $gustSpeed px/s gust by $expected px/s² after $t s', ({ gustSpeed, t, expected }) => {
        expect(gustV4Acceleration(gustSpeed, t)).toBeCloseTo(expected, 10);
      });

      it.each([-5, 5, -300, 300])('pushes a grazing shot from the very first step (gust %s px/s)', (gustSpeed) => {
        const motion = launchFromBarrel(400, 365, 1, 40);
        const calm = { ...motion };
        advanceProjectile(motion, BALLISTICS_DT, 260, flat(gustSpeed));
        advanceProjectile(calm, BALLISTICS_DT, 260, flat(0));
        const expected = Math.sign(gustSpeed) * gustV4Acceleration(gustSpeed, 0) * BALLISTICS_DT;
        expect(motion.vx - calm.vx).toBeCloseTo(expected, 12);
        expect(motion.x - calm.x).toBeCloseTo(expected * BALLISTICS_DT, 12);
        expect(motion.vy).toBe(calm.vy);
        expect(motion.gustElapsed).toBe(BALLISTICS_DT);
        expect(motion.gustAscent).toBeUndefined();
        expect(calm.gustElapsed).toBeUndefined();
      });

      it.each([-300, -150, 75, 225])('adds the documented push after gravity and drag on every step, past 0.5 s (gust %s px/s)', (gustSpeed) => {
        const motion = launchFromBarrel(200, 365, 65, 80);
        let flightTime = 0;
        for (let step = 0; step < 240; step++) {
          const { x, vx, vy } = motion;
          const drag = QUADRATIC_DRAG * Math.hypot(vx, vy);
          const expectedVx = vx - drag * vx * BALLISTICS_DT +
            Math.sign(gustSpeed) * gustV4Acceleration(gustSpeed, flightTime) * BALLISTICS_DT;
          advanceProjectile(motion, BALLISTICS_DT, 260, flat(gustSpeed));
          expect(motion.vx).toBeCloseTo(expectedVx, 9);
          expect(motion.x).toBeCloseTo(x + motion.vx * BALLISTICS_DT, 9);
          flightTime += BALLISTICS_DT;
          expect(motion.gustElapsed).toBe(flightTime);
        }
        expect(motion.gustElapsed).toBeGreaterThan(1.9);
      });

      it('drags against the base wind only, then adds the gust push', () => {
        const motion = { x: 0, y: 200, vx: 30, vy: -40 };
        advanceProjectile(motion, BALLISTICS_DT, 260, flat(-75, 100));
        const ux = 30 - 100;
        const drag = QUADRATIC_DRAG * Math.hypot(ux, -40);
        expect(motion.vx).toBeCloseTo(30 - drag * ux * BALLISTICS_DT - gustV4Acceleration(75, 0) * BALLISTICS_DT, 12);
        expect(motion.vy).toBeCloseTo(-40 + (260 - drag * -40) * BALLISTICS_DT, 12);
      });

      it('leaves calm gust-v4 air identical to the historical calm apex models', () => {
        const v4 = launchFromBarrel(400, 365, 70, 60);
        const v3 = { ...v4 };
        for (let step = 0; step < 300; step++) {
          advanceProjectile(v4, BALLISTICS_DT, 260, flat(0, -60));
          advanceProjectile(v3, BALLISTICS_DT, 260, { ...flat(0, -60), model: 'apex-gust-v3' });
        }
        expect(v4).toEqual(v3);
        expect(v4.gustElapsed).toBeUndefined();
      });

      it('restarts the flight time on each new shot', () => {
        const motion = createEmptyBallisticMotion();
        resetMotionFromAngle(motion, 170, 365, 61, 62, false);
        for (let step = 0; step < 90; step++) advanceProjectile(motion, BALLISTICS_DT, 260, flat(150));
        expect(motion.gustElapsed).toBeCloseTo(0.75, 10);
        resetMotionFromAngle(motion, 170, 365, 61, 62, false);
        expect(motion.gustElapsed).toBeUndefined();
        advanceProjectile(motion, BALLISTICS_DT, 260, flat(150));
        expect(motion.gustElapsed).toBe(BALLISTICS_DT);
      });

      it('returns 0 acceleration outside the valid gust-v4 domain', () => {
        expect(gustV4Acceleration(0, 0)).toBe(0);
        expect(gustV4Acceleration(4, 0)).toBe(0);
        expect(gustV4Acceleration(-4, 0.5)).toBe(0);
        expect(gustV4Acceleration(150, -0.01)).toBe(0);
        expect(gustV4Acceleration(-300, -1)).toBe(0);
      });

      it.each([
        { gustSpeed: Number.NaN, flightTime: 0 },
        { gustSpeed: Number.POSITIVE_INFINITY, flightTime: 0 },
        { gustSpeed: Number.NEGATIVE_INFINITY, flightTime: 0.5 },
        { gustSpeed: 150, flightTime: Number.NaN },
        { gustSpeed: -300, flightTime: Number.POSITIVE_INFINITY },
      ])('returns 0 acceleration for a non-finite input (gust $gustSpeed px/s after $flightTime s)', ({ gustSpeed, flightTime }) => {
        expect(gustV4Acceleration(gustSpeed, flightTime)).toBe(0);
      });

      it.each([3, -4, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
        'keeps an out-of-domain gust speed (%s) on the calm trajectory without starting its flight time',
        (gustSpeed) => {
          const motion = launchFromBarrel(200, 365, 65, 80);
          const calm = { ...motion };
          for (let step = 0; step < 240; step++) {
            advanceProjectile(motion, BALLISTICS_DT, 260, flat(gustSpeed));
            advanceProjectile(calm, BALLISTICS_DT, 260, flat(0));
          }
          expect(Number.isFinite(motion.x) && Number.isFinite(motion.vx)).toBe(true);
          expect({ x: motion.x, y: motion.y, vx: motion.vx, vy: motion.vy })
            .toEqual({ x: calm.x, y: calm.y, vx: calm.vx, vy: calm.vy });
          expect(motion.gustElapsed).toBeUndefined();
        },
      );

      it.each([-2.5 * BALLISTICS_DT, Number.NaN, Number.POSITIVE_INFINITY])(
        'never starts pushing in mid-flight from an invalid flight time (%s s)',
        (gustElapsed) => {
          const motion = { ...launchFromBarrel(200, 365, 65, 80), gustElapsed };
          const calm = launchFromBarrel(200, 365, 65, 80);
          for (let step = 0; step < 10; step++) {
            advanceProjectile(motion, BALLISTICS_DT, 260, flat(300));
            advanceProjectile(calm, BALLISTICS_DT, 260, flat(0));
          }
          expect(motion).toEqual({ ...calm, gustElapsed });
        },
      );

      it('keeps counting the flight time once a 5 px/s push underflows to 0', () => {
        expect(gustV4Acceleration(5, 200)).toBe(0);
        const motion = { ...launchFromBarrel(200, 365, 65, 80), gustElapsed: 200 };
        advanceProjectile(motion, BALLISTICS_DT, 260, flat(5));
        expect(motion.gustElapsed).toBe(200 + BALLISTICS_DT);
      });

      /** MISSILE fired right from the barrel on flat ground at Y = 365, measured at the first step with Y ≥ 365. */
      function landingX(angle: number, power: number, gustSpeed: number): number {
        const motion = launchFromBarrel(100, 365, angle, power);
        for (let step = 0; step < 10_000; step++) {
          advanceProjectile(motion, BALLISTICS_DT, 260, flat(gustSpeed));
          if (motion.y >= 365) return motion.x;
        }
        throw new Error('The reference shot never landed');
      }

      it.each([
        { angle: 10, power: 45, offsets: { 5: [-9, 9], 150: [-12, 12], 225: [-16, 16], 300: [-22, 21] } },
        { angle: 65, power: 80, offsets: { 5: [-57, 54], 150: [-199, 187], 225: [-390, 353], 300: [-664, 580] } },
      ])('matches the reference headwind/tailwind offsets at $angle° and $power %', ({ angle, power, offsets }) => {
        const calm = landingX(angle, power, 0);
        for (const [speed, [headwind, tailwind]] of Object.entries(offsets)) {
          expect(Math.round(landingX(angle, power, -Number(speed)) - calm)).toBe(headwind);
          expect(Math.round(landingX(angle, power, Number(speed)) - calm)).toBe(tailwind);
        }
      });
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

  describe('hypot2', () => {
    it('matches Math.hypot on zeros, infinities, NaN, subnormals and extreme exponents', () => {
      const values = [
        0, -0, 1, -1, 3, 4,
        Number.MIN_VALUE, 1e-323, 2.2250738585072014e-308, 1e-200, 1e-154,
        1e-16, 1e154, 1e200, 1e307, Number.MAX_VALUE,
        Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN,
      ];
      for (const a of values) {
        for (const b of values) {
          expect(Object.is(hypot2(a, b), Math.hypot(a, b))).toBe(true);
        }
      }
    });

    it('matches Math.hypot bit for bit across deterministic velocity samples', () => {
      let state = 0x12345678;
      const next = (): number => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      for (let i = 0; i < 10_000; i++) {
        const a = (next() - 0.5) * 1600;
        const b = (next() - 0.5) * 1600;
        expect(Object.is(hypot2(a, b), Math.hypot(a, b))).toBe(true);
      }
    });
  });
});
