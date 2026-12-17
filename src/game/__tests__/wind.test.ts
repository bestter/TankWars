import { describe, it, expect, vi, beforeEach } from 'vitest';
import { airSpeedAtY, GUST_V4_BANDS, gustV4Band, isLocalWeather, LEGACY_MAX_GUST_SPEED, MAX_BASE_WIND_SPEED, rollCycleWeather, rollLocalWeather, formatWindDisplay, rollRoundWind, WIND_ACCEL_MIN, WIND_ACCEL_MAX } from '../wind';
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
  /** RNG that returns the given draws in order and records how many were consumed. */
  const sequence = (...draws: number[]) => {
    let index = 0;
    return vi.fn(() => {
      if (index >= draws.length) throw new Error('Unexpected extra draw');
      return draws[index++];
    });
  };
  const ALMOST_ONE = 1 - Number.EPSILON;

  it.each([
    { draws: [0, 0.5], base: 0, gust: 0 },
    { draws: [0, 0.499, 0, 0, 0], base: 0, gust: -5 },
    { draws: [0, 0.499, ALMOST_ONE, ALMOST_ONE, 0.5], base: 0, gust: 300 },
    { draws: [0.1, 0.5, 0.5, 0.5], base: 43.8, gust: 0 },
  ])('draws gust-v4 weather in order: $draws', ({ draws, base, gust }) => {
    const rng = sequence(...draws);
    const weather = rollLocalWeather(400, rng);
    expect(weather).toEqual({ model: 'gust-v4', baseSpeed: base, gustSpeed: gust, referenceY: 400 });
    expect(rng).toHaveBeenCalledTimes(draws.length);
  });

  it.each([
    { bandDraw: 0, min: 5, max: 74 },
    { bandDraw: 0.2125 - 1e-9, min: 5, max: 74 },
    { bandDraw: 0.2125, min: 75, max: 149 },
    { bandDraw: 0.425 - 1e-9, min: 75, max: 149 },
    { bandDraw: 0.425, min: 150, max: 224 },
    { bandDraw: 0.6375 - 1e-9, min: 150, max: 224 },
    { bandDraw: 0.6375, min: 225, max: 274 },
    { bandDraw: 0.85 - 1e-9, min: 225, max: 274 },
    { bandDraw: 0.85, min: 275, max: 300 },
    { bandDraw: ALMOST_ONE, min: 275, max: 300 },
  ])('maps band draw $bandDraw to the inclusive [$min, $max] px/s integers', ({ bandDraw, min, max }) => {
    for (const baseSpeed of [0, 145, -145]) {
      const roll = (speedDraw: number, signDraw: number) => {
        const rng = sequence(0, bandDraw, speedDraw, signDraw);
        const weather = rollCycleWeather({ baseSpeed, referenceY: 400 }, rng);
        expect(rng).toHaveBeenCalledTimes(4);
        expect(isLocalWeather(weather, 480)).toBe(true);
        return weather.gustSpeed;
      };
      expect(roll(0, 0.499)).toBe(-min);
      expect(roll(0, 0.5)).toBe(min);
      expect(roll(ALMOST_ONE, 0.5)).toBe(max);
      expect(roll(ALMOST_ONE, 0)).toBe(-max);
      const values = max - min + 1;
      // Each integer gets an equal share of [0, 1): the k-th value starts at k / values.
      expect(roll(1 / values, 0.5)).toBe(min + 1);
      expect(roll(1 / values - 1e-9, 0.5)).toBe(min);
      expect(roll((values - 1) / values, 0.5)).toBe(max);
    }
  });

  it('gives the five bands 21.25 % × 4 and 15 % of fresh draws', () => {
    expect(GUST_V4_BANDS.map(({ min, max, level, threshold }) => ({ min, max, level, threshold }))).toEqual([
      { min: 5, max: 74, level: 1, threshold: 0.2125 },
      { min: 75, max: 149, level: 2, threshold: 0.425 },
      { min: 150, max: 224, level: 3, threshold: 0.6375 },
      { min: 225, max: 274, level: 4, threshold: 0.85 },
      { min: 275, max: 300, level: 5, threshold: 1 },
    ]);
  });

  it.each([
    [5, 1], [74, 1], [75, 2], [149, 2], [150, 3], [224, 3], [225, 4], [274, 4], [275, 5], [300, 5],
  ])('places a gust of ±%s px/s in band level %s', (speed, level) => {
    expect(gustV4Band(speed)?.level).toBe(level);
    expect(gustV4Band(-speed)?.level).toBe(level);
  });

  it.each([0, -0, 4, 301, 74.5, Number.NaN, Number.POSITIVE_INFINITY])('has no band for %s', (speed) => {
    expect(gustV4Band(speed)).toBeNull();
  });

  it.each([5, -5, 274, -274, 22])('may repeat the exact signed previous gust of %s px/s', (previous) => {
    const rng = sequence(0, 0.499);
    const weather = rollCycleWeather({ baseSpeed: 0, gustSpeed: previous, referenceY: 400 }, rng);
    expect(weather).toEqual({ model: 'gust-v4', baseSpeed: 0, gustSpeed: previous, referenceY: 400 });
    expect(rng).toHaveBeenCalledTimes(2);

    const fresh = sequence(0, 0.5, 0, 0, 0.5);
    expect(rollCycleWeather({ baseSpeed: 0, gustSpeed: previous, referenceY: 400 }, fresh).gustSpeed).toBe(5);
    expect(fresh).toHaveBeenCalledTimes(5);
  });

  it.each([275, -275, 300, -300])('never draws a repeat after an extreme gust of %s px/s', (previous) => {
    // presence, band, speed and sign: the 0.4 band draw would have been a repeat if one were drawn.
    const rng = sequence(0, 0.4, 0, 0.5);
    expect(rollCycleWeather({ baseSpeed: 0, gustSpeed: previous, referenceY: 400 }, rng).gustSpeed).toBe(75);
    expect(rng).toHaveBeenCalledTimes(4);
  });

  it('allows two identical extremes in a row only through an independent fresh draw', () => {
    const rng = sequence(0, ALMOST_ONE, ALMOST_ONE, 0.5);
    expect(rollCycleWeather({ baseSpeed: 0, gustSpeed: 300, referenceY: 400 }, rng).gustSpeed).toBe(300);
    expect(rng).toHaveBeenCalledTimes(4);
  });

  it('skips the repeat draw after a calm cycle, including negative zero', () => {
    for (const previous of [0, -0]) {
      const rng = sequence(0, 0, 0, 0);
      expect(rollCycleWeather({ baseSpeed: 10, gustSpeed: previous, referenceY: 400 }, rng).gustSpeed).toBe(-5);
      expect(rng).toHaveBeenCalledTimes(4);
    }
  });

  it('clears the gust on a miss and copies exact repeats into new objects', () => {
    const previous = Object.freeze({ model: 'gust-v4' as const, baseSpeed: 10, gustSpeed: -22, referenceY: 400 });
    const miss = sequence(0.5);
    expect(rollCycleWeather(previous, miss)).toEqual({ ...previous, gustSpeed: 0 });
    expect(miss).toHaveBeenCalledOnce();

    const rng = vi.fn(() => 0.499);
    const firstRepeat = rollCycleWeather(previous, rng);
    expect(firstRepeat).toEqual(previous);
    expect(firstRepeat).not.toBe(previous);
    const secondRepeat = rollCycleWeather(firstRepeat, rng);
    expect(secondRepeat).toEqual(previous);
    expect(secondRepeat).not.toBe(firstRepeat);
    expect(rng).toHaveBeenCalledTimes(4);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 22.5, -0.5, 4, -4, 301, -301])(
    'rejects a previous gust of %s before drawing', (gustSpeed) => {
      const rng = vi.fn(() => 0.5);
      expect(() => rollCycleWeather({ baseSpeed: 10, gustSpeed, referenceY: 400 }, rng)).toThrow(RangeError);
      expect(rng).not.toHaveBeenCalled();
    });

  it('rejects a numeric string as a previous gust before drawing', () => {
    const rng = vi.fn(() => 0);

    // @ts-expect-error The runtime guard also checks calls that bypass TypeScript.
    expect(() => rollCycleWeather({ baseSpeed: 10, gustSpeed: '-20', referenceY: 400 }, rng)).toThrow(RangeError);
    expect(rng).not.toHaveBeenCalled();
  });

  it.each([
    { phase: 'presence', draws: [Number.NaN] },
    { phase: 'repeat', draws: [0, 1] },
    { phase: 'band', draws: [0, 0.5, -0.1] },
    { phase: 'speed', draws: [0, 0.5, 0.5, Number.POSITIVE_INFINITY] },
    { phase: 'sign', draws: [0, 0.5, 0.5, 0.5, 1] },
  ])('rejects an invalid draw during gust $phase without retrying', ({ draws }) => {
    const rng = sequence(...draws);
    expect(() => rollCycleWeather({ baseSpeed: 50, gustSpeed: -20, referenceY: 400 }, rng)).toThrow(RangeError);
    expect(rng).toHaveBeenCalledTimes(draws.length);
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

  it.each(['quadratic-v1', 'apex-gust-v1', 'apex-gust-v2', 'apex-gust-v3'] as const)(
    'rejects historical model %s before drawing even if the gust fits gust-v4', (model) => {
      const rng = vi.fn(() => 0);

      // @ts-expect-error Historical models must also be rejected at runtime.
      expect(() => rollCycleWeather({ model, baseSpeed: 10, gustSpeed: 20, referenceY: 400 }, rng)).toThrow(RangeError);
      expect(rng).not.toHaveBeenCalled();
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
  ])('keeps the historical apex-gust-v3 bounds [$min, $max] for base wind $baseSpeed', ({ baseSpeed, min, max }) => {
    for (const gustSpeed of [-max, -min, 0, min, max]) {
      expect(isLocalWeather({ model: 'apex-gust-v3', baseSpeed, gustSpeed, referenceY: 400 }, 480)).toBe(true);
    }
    for (const gustSpeed of [-max - 0.01, max + 0.01, min - 0.01]) {
      expect(isLocalWeather({ model: 'apex-gust-v3', baseSpeed, gustSpeed, referenceY: 400 }, 480)).toBe(false);
    }
  });

  it.each([
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: -75, referenceY: 400 },
    { model: 'quadratic-v1', baseSpeed: 145, gustSpeed: 290, referenceY: 480 },
    { model: 'quadratic-v1', baseSpeed: -145, gustSpeed: 0, referenceY: 0 },
    { model: 'apex-gust-v2', baseSpeed: -145, gustSpeed: 725, referenceY: 400 },
    { model: 'apex-gust-v2', baseSpeed: 145, gustSpeed: -72.5, referenceY: 400 },
    { model: 'apex-gust-v2', baseSpeed: 0.5, gustSpeed: -5, referenceY: 400 },
    { model: 'apex-gust-v3', baseSpeed: 10, gustSpeed: -22.375, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: 0, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: 5, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: -5, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: 300, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: -300, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 145, gustSpeed: -300, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: -0.5, gustSpeed: 274, referenceY: 400 },
  ])('accepts valid local weather %j', (candidate) => {
    expect(isLocalWeather(candidate, 480)).toBe(true);
  });

  it('freezes GUST_V4_BANDS and every band entry', () => {
    expect(Object.isFrozen(GUST_V4_BANDS)).toBe(true);
    for (const band of GUST_V4_BANDS) expect(Object.isFrozen(band)).toBe(true);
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
    { model: 'apex-gust-v3', baseSpeed: -145, gustSpeed: 300, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: 4, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: -4, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: 301, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: -301, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: 75.5, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: 0.5, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: Number.NaN, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: Number.NEGATIVE_INFINITY, referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 0, gustSpeed: '75', referenceY: 400 },
    { model: 'gust-v4', baseSpeed: 146, gustSpeed: 75, referenceY: 400 },
  ])('rejects invalid local weather %j', (candidate) => {
    expect(isLocalWeather(candidate, 480)).toBe(false);
  });
});
