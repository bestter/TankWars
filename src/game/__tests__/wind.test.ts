import { describe, it, expect, vi, beforeEach } from 'vitest';
import { airSpeedAtY, isLocalWeather, LEGACY_MAX_GUST_SPEED, MAX_BASE_WIND_SPEED, rollCycleWeather, rollLocalWeather, formatWindDisplay, rollRoundWind, WIND_ACCEL_MIN, WIND_ACCEL_MAX } from '../wind';
import { secureRandom } from '../../utils/random';

vi.mock('../../utils/random', () => ({
  secureRandom: vi.fn(),
}));

describe('formatWindDisplay', () => {
  it('formats CALM wind correctly (force < 0.5)', () => {
    expect(formatWindDisplay(0)).toEqual({ direction: 'CALM', arrow: '—', strength: 0, label: 'CALM' });
    expect(formatWindDisplay(0.49)).toEqual({ direction: 'CALM', arrow: '—', strength: 0, label: 'CALM' });
    expect(formatWindDisplay(-0.49)).toEqual({ direction: 'CALM', arrow: '—', strength: 0, label: 'CALM' });
  });

  it('formats EAST wind correctly (force >= 0.5)', () => {
    expect(formatWindDisplay(0.5)).toEqual({ direction: 'EAST', arrow: '→', strength: 1, label: 'EAST' });
    expect(formatWindDisplay(10.8)).toEqual({ direction: 'EAST', arrow: '→', strength: 11, label: 'EAST' });
    expect(formatWindDisplay(WIND_ACCEL_MAX)).toEqual({ direction: 'EAST', arrow: '→', strength: WIND_ACCEL_MAX, label: 'EAST' });
  });

  it('formats WEST wind correctly (force <= -0.5)', () => {
    expect(formatWindDisplay(-0.5)).toEqual({ direction: 'WEST', arrow: '←', strength: 1, label: 'WEST' });
    expect(formatWindDisplay(-10.8)).toEqual({ direction: 'WEST', arrow: '←', strength: 11, label: 'WEST' });
    expect(formatWindDisplay(WIND_ACCEL_MIN)).toEqual({ direction: 'WEST', arrow: '←', strength: Math.abs(WIND_ACCEL_MIN), label: 'WEST' });
  });

  it('handles NaN gracefully', () => {
    expect(formatWindDisplay(NaN)).toEqual({ direction: 'WEST', arrow: '←', strength: NaN, label: 'WEST' });
  });

  it('handles Infinity correctly', () => {
    expect(formatWindDisplay(Infinity)).toEqual({ direction: 'EAST', arrow: '→', strength: Infinity, label: 'EAST' });
    expect(formatWindDisplay(-Infinity)).toEqual({ direction: 'WEST', arrow: '←', strength: Infinity, label: 'WEST' });
  });
});

describe('rollRoundWind', () => {
  beforeEach(() => {
    vi.mocked(secureRandom).mockReset();
  });

  it('returns 0 when calm chance is met (random < 0.1)', () => {
    vi.mocked(secureRandom).mockReturnValueOnce(0.05);
    expect(rollRoundWind()).toBe(0);
  });

  it('handles exact boundary for calm chance (random === 0.1)', () => {
    vi.mocked(secureRandom)
      .mockReturnValueOnce(0.1)
      .mockReturnValueOnce(0.6)
      .mockReturnValueOnce(0.5);
    expect(rollRoundWind()).toBe(20.5);
  });

  it('handles exact boundary for sign (random === 0.5)', () => {
    vi.mocked(secureRandom)
      .mockReturnValueOnce(0.2)
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0.5);
    expect(rollRoundWind()).toBe(20.5);
  });

  it('returns positive wind (EAST)', () => {
    vi.mocked(secureRandom)
      .mockReturnValueOnce(0.15)
      .mockReturnValueOnce(0.6)
      .mockReturnValueOnce(0.5);
    expect(rollRoundWind()).toBe(20.5);
  });

  it('returns negative wind (WEST)', () => {
    vi.mocked(secureRandom)
      .mockReturnValueOnce(0.15)
      .mockReturnValueOnce(0.4)
      .mockReturnValueOnce(0.5);
    expect(rollRoundWind()).toBe(-20.5);
  });

  it('returns max positive wind', () => {
    vi.mocked(secureRandom)
      .mockReturnValueOnce(0.15)
      .mockReturnValueOnce(0.6)
      .mockReturnValueOnce(1.0);
    expect(rollRoundWind()).toBe(52);
  });

  it('returns minimum non-zero magnitude', () => {
    vi.mocked(secureRandom)
      .mockReturnValueOnce(0.15)
      .mockReturnValueOnce(0.6)
      .mockReturnValueOnce(0.0);
    expect(rollRoundWind()).toBe(10);
  });

  it('uses secureRandom exactly 3 times when not calm', () => {
    const mathRandomSpy = vi.spyOn(Math, 'random');
    vi.mocked(secureRandom)
      .mockReturnValueOnce(0.15)
      .mockReturnValueOnce(0.6)
      .mockReturnValueOnce(0.5);

    rollRoundWind();

    expect(vi.mocked(secureRandom)).toHaveBeenCalledTimes(3);
    expect(mathRandomSpy).not.toHaveBeenCalled();
    mathRandomSpy.mockRestore();
  });

  it('uses secureRandom exactly 1 time when calm', () => {
    const mathRandomSpy = vi.spyOn(Math, 'random');
    vi.mocked(secureRandom).mockReturnValueOnce(0.05);

    rollRoundWind();

    expect(vi.mocked(secureRandom)).toHaveBeenCalledTimes(1);
    expect(mathRandomSpy).not.toHaveBeenCalled();
    mathRandomSpy.mockRestore();
  });
});

describe('local round weather', () => {
  it.each([
    { draws: [0, 0.5], base: 0, gust: 0 },
    { draws: [0, 0.499, 0, ...Array<number>(6).fill(0)], base: 0, gust: -5 },
    { draws: [0, 0.499, 0.5, ...Array<number>(6).fill(0.5)], base: 0, gust: 15 },
    { draws: [0.1, 0.5, 0.5, 0.5], base: 43.8, gust: 0 },
  ])('draws weather in order: $draws', ({ draws, base, gust }) => {
    let next = 0;
    const weather = rollLocalWeather(400, () => draws[next++]);
    expect(weather).toEqual({ model: 'apex-gust-v3', baseSpeed: base, gustSpeed: gust, referenceY: 400 });
    expect(next).toBe(draws.length);
  });

  it.each([-1, 1])('bounds altitude and adds the gust in direction %s', (sign) => {
    const weather = { model: 'quadratic-v1' as const, baseSpeed: sign * MAX_BASE_WIND_SPEED,
      gustSpeed: sign * LEGACY_MAX_GUST_SPEED, referenceY: 400 };
    expect([450, 400, 200, 0, -10].map(y => airSpeedAtY(weather, y))).toEqual(
      [145, 145, 217.5, 435, 435].map(speed => sign * speed));
  });

  it.each([
    { baseSpeed: 0, min: 5, max: 25 },
    { baseSpeed: 0.5, min: 5, max: 5 },
    { baseSpeed: 5, min: 5, max: 25 },
    { baseSpeed: 10, min: 5, max: 50 },
    { baseSpeed: 15, min: 5, max: 75 },
    { baseSpeed: 145, min: 5, max: 75 },
    { baseSpeed: -145, min: 5, max: 75 },
  ])('samples the signed gust within [$min, $max] for base wind $baseSpeed', ({ baseSpeed, min, max }) => {
    const roll = (direction: number, sample: number) => {
      const draws = [0, direction, ...Array<number>(6).fill(sample)];
      const rng = vi.fn(() => draws.shift()!);
      const weather = rollCycleWeather({ baseSpeed, referenceY: 400 }, rng);
      expect(rng).toHaveBeenCalledTimes(8);
      expect(isLocalWeather(weather, 480)).toBe(true);
      expect(weather.model).toBe('apex-gust-v3');
      return weather.gustSpeed;
    };
    expect(roll(0.499, 0)).toBe(-min);
    expect(roll(0.5, 0)).toBe(min);
    expect(roll(0.5, 1 - Number.EPSILON)).toBeCloseTo(max, 10);
    expect(roll(0.499, 1 - Number.EPSILON)).toBeCloseTo(-max, 10);
    for (const gustSpeed of [-max, -min, 0, min, max]) {
      expect(isLocalWeather({ model: 'apex-gust-v3', baseSpeed, gustSpeed, referenceY: 400 }, 480)).toBe(true);
    }
  });

  it('rolls a 40 px/s gust at maximum base wind with six midpoint samples', () => {
    const draws = [0, 0.5, ...Array<number>(6).fill(0.5)];
    expect(rollCycleWeather({ baseSpeed: 145, referenceY: 400 }, () => draws.shift()!).gustSpeed).toBe(40);
    expect(draws).toHaveLength(0);
  });

  it('uses the peak of four three-sample means and clears the previous gust on a miss', () => {
    const draws = [0, 0.499, ...[22, 24, 35, 38, 32, 25].map(sample => (sample - 5) / 45)];
    const weather = rollCycleWeather({ baseSpeed: 10, referenceY: 400 }, () => draws.shift()!);
    expect(weather.gustSpeed).toBe(-35);
    const rng = vi.fn(() => 0.5);
    expect(rollCycleWeather(weather, rng)).toEqual({ ...weather, gustSpeed: 0 });
    expect(rng).toHaveBeenCalledOnce();
    expect(weather.gustSpeed).toBe(-35);
  });

  it('draws a fresh gust after a gap, even with nonzero base wind', () => {
    const previous = { baseSpeed: 10, gustSpeed: -35, referenceY: 400 };
    const absent = rollCycleWeather(previous, () => 0.5);
    const rng = vi.fn(() => 0.5).mockReturnValueOnce(0);

    expect(rollCycleWeather(absent, rng).gustSpeed).toBe(27.5);
    expect(rng).toHaveBeenCalledTimes(8);
  });

  it('treats negative zero as no previous gust', () => {
    const rng = vi.fn(() => 0.5).mockReturnValueOnce(0);

    expect(rollCycleWeather({ baseSpeed: 0, gustSpeed: -0, referenceY: 400 }, rng).gustSpeed).toBe(15);
    expect(rng).toHaveBeenCalledTimes(8);
  });

  it('copies the exact signed gust into a new weather object for consecutive repeats', () => {
    const previous = Object.freeze({ model: 'apex-gust-v3' as const, baseSpeed: 10,
      gustSpeed: -22.375, referenceY: 400 });
    const rng = vi.fn(() => 0.499);

    const firstRepeat = rollCycleWeather(previous, rng);
    expect(firstRepeat).toEqual(previous);
    expect(firstRepeat).not.toBe(previous);
    expect(rng).toHaveBeenCalledTimes(2);

    const secondRepeat = rollCycleWeather(firstRepeat, rng);
    expect(secondRepeat).toEqual(previous);
    expect(secondRepeat).not.toBe(firstRepeat);
    expect(rng).toHaveBeenCalledTimes(4);
  });

  it.each([
    { baseSpeed: 0, gustSpeed: 12, expected: -15 },
    { baseSpeed: -50, gustSpeed: 37, expected: -40 },
  ])('draws a fresh gust in the opposite direction at the repeat threshold with base wind $baseSpeed',
    ({ baseSpeed, gustSpeed, expected }) => {
      const rng = vi.fn(() => 0.5).mockReturnValueOnce(0).mockReturnValueOnce(0.5).mockReturnValueOnce(0);

      expect(rollCycleWeather({ baseSpeed, gustSpeed, referenceY: 400 }, rng).gustSpeed).toBe(expected);
      expect(rng).toHaveBeenCalledTimes(9);
    });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -50.01, 4.99])(
    'rejects a previous gust of %s before drawing', (gustSpeed) => {
      const rng = vi.fn(() => 0.5);

      expect(() => rollCycleWeather({ baseSpeed: 10, gustSpeed, referenceY: 400 }, rng)).toThrow(RangeError);
      expect(rng).not.toHaveBeenCalled();
    });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1])(
    'rejects a repeat draw of %s without retrying', (draw) => {
      const rng = vi.fn(() => 0).mockReturnValueOnce(0).mockReturnValueOnce(draw);

      expect(() => rollCycleWeather({ baseSpeed: 10, gustSpeed: -20, referenceY: 400 }, rng)).toThrow(RangeError);
      expect(rng).toHaveBeenCalledTimes(2);
    });

  it.each([
    { baseSpeed: Number.NaN },
    { baseSpeed: Number.POSITIVE_INFINITY },
    { baseSpeed: 146 },
    { referenceY: Number.NaN },
    { referenceY: -1 },
  ])('rejects invalid round weather input %j before drawing', (invalid) => {
    const rng = vi.fn(() => 0.5);
    expect(() => rollCycleWeather({ baseSpeed: 50, referenceY: 400, ...invalid }, rng)).toThrow(RangeError);
    expect(rng).not.toHaveBeenCalled();
  });

  it.each([
    { phase: 'presence', draws: [Number.NaN] },
    { phase: 'direction', draws: [0, Number.POSITIVE_INFINITY] },
    { phase: 'sampling', draws: [0, 0.5, 0.5, -0.1] },
  ])('rejects an invalid draw during gust $phase without retrying', ({ draws }) => {
    let index = 0;
    const rng = vi.fn(() => draws[index++]);
    expect(() => rollCycleWeather({ baseSpeed: 50, referenceY: 400 }, rng)).toThrow(RangeError);
    expect(rng).toHaveBeenCalledTimes(draws.length);
  });

  it('rejects a bad base wind draw before selecting the first gust', () => {
    const rng = vi.fn().mockReturnValueOnce(0.5).mockReturnValueOnce(0.5).mockReturnValueOnce(1);
    expect(() => rollLocalWeather(400, rng)).toThrow(RangeError);
    expect(rng).toHaveBeenCalledTimes(3);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'rejects invalid terrain reference %s in rollLocalWeather before drawing',
    (referenceY) => {
      const rng = vi.fn(() => 0.5);
      expect(() => rollLocalWeather(referenceY, rng)).toThrow(RangeError);
      expect(rng).not.toHaveBeenCalled();
    },
  );

  it('rejects a numeric string as a previous gust before drawing', () => {
    const rng = vi.fn(() => 0);

    // @ts-expect-error The runtime guard also checks calls that bypass TypeScript.
    expect(() => rollCycleWeather({ baseSpeed: 10, gustSpeed: '-20', referenceY: 400 }, rng)).toThrow(RangeError);
    expect(rng).not.toHaveBeenCalled();
  });

  it.each(['quadratic-v1', 'apex-gust-v1', 'apex-gust-v2'] as const)(
    'rejects historical model %s before drawing even if the gust fits v3', (model) => {
      const rng = vi.fn(() => 0);

      // @ts-expect-error Historical models must also be rejected at runtime.
      expect(() => rollCycleWeather({ model, baseSpeed: 10, gustSpeed: 20, referenceY: 400 }, rng)).toThrow(RangeError);
      expect(rng).not.toHaveBeenCalled();
    });

  it.each([
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: -75, referenceY: 400 },
    { model: 'quadratic-v1', baseSpeed: 145, gustSpeed: 290, referenceY: 480 },
    { model: 'quadratic-v1', baseSpeed: -145, gustSpeed: 0, referenceY: 0 },
    { model: 'apex-gust-v2', baseSpeed: -145, gustSpeed: 725, referenceY: 400 },
    { model: 'apex-gust-v2', baseSpeed: 145, gustSpeed: -72.5, referenceY: 400 },
    { model: 'apex-gust-v2', baseSpeed: 0.5, gustSpeed: -5, referenceY: 400 },
  ])('accepts valid local weather %j', (candidate) => {
    expect(isLocalWeather(candidate, 480)).toBe(true);
  });

  it.each([
    null,
    [],
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: 400, extra: true },
    { model: 'unknown', baseSpeed: 0, gustSpeed: 0, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: Number.NaN, gustSpeed: 0, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: Number.POSITIVE_INFINITY, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: Number.NaN },
    { model: 'apex-gust-v1', baseSpeed: MAX_BASE_WIND_SPEED + 0.1, gustSpeed: 0, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: LEGACY_MAX_GUST_SPEED + 1, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0.5, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 10, gustSpeed: -10, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: -1 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: 481 },
    { model: 'apex-gust-v2', baseSpeed: 0, gustSpeed: 26, referenceY: 400 },
    { model: 'apex-gust-v2', baseSpeed: 10, gustSpeed: 4.99, referenceY: 400 },
    { model: 'apex-gust-v2', baseSpeed: 145, gustSpeed: -726, referenceY: 400 },
    { model: 'apex-gust-v2', baseSpeed: 145, gustSpeed: 72.49, referenceY: 400 },
    { model: 'apex-gust-v3', baseSpeed: 0, gustSpeed: 26, referenceY: 400 },
    { model: 'apex-gust-v3', baseSpeed: 0.5, gustSpeed: 5.01, referenceY: 400 },
    { model: 'apex-gust-v3', baseSpeed: 10, gustSpeed: 4.99, referenceY: 400 },
    { model: 'apex-gust-v3', baseSpeed: 10, gustSpeed: -50.01, referenceY: 400 },
    { model: 'apex-gust-v3', baseSpeed: -145, gustSpeed: 75.01, referenceY: 400 },
  ])('rejects invalid local weather %j', (candidate) => {
    expect(isLocalWeather(candidate, 480)).toBe(false);
  });
});
