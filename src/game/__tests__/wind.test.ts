import { describe, it, expect, vi, beforeEach } from 'vitest';
import { airSpeedAtY, isLocalWeather, MAX_BASE_WIND_SPEED, MAX_GUST_SPEED, rollLocalWeather, formatWindDisplay, rollRoundWind, WIND_ACCEL_MIN, WIND_ACCEL_MAX } from '../wind';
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
    { draws: [0, 0.499, 0, 0.49], base: 0, gust: -1 },
    { draws: [0, 0.499, 0.5, 0.5], base: 0, gust: 73.25 },
    { draws: [0.1, 0.49, 0.5, 0.499, 0.5], base: -43.8, gust: -73.25 },
    { draws: [0.1, 0.5, 0.5, 0.5], base: 43.8, gust: 0 },
  ])('draws weather in order: $draws', ({ draws, base, gust }) => {
    let next = 0;
    const weather = rollLocalWeather(400, () => draws[next++]);
    expect(weather).toEqual({ model: 'apex-gust-v1', baseSpeed: base, gustSpeed: gust, referenceY: 400 });
    expect(next).toBe(draws.length);
  });

  it.each([-1, 1])('bounds altitude and adds the gust in direction %s', (sign) => {
    const weather = { model: 'quadratic-v1' as const, baseSpeed: sign * MAX_BASE_WIND_SPEED,
      gustSpeed: sign * MAX_GUST_SPEED, referenceY: 400 };
    expect([450, 400, 200, 0, -10].map(y => airSpeedAtY(weather, y))).toEqual(
      [145, 145, 217.5, 435, 435].map(speed => sign * speed));
  });

  it.each([
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: -75, referenceY: 400 },
    { model: 'quadratic-v1', baseSpeed: 145, gustSpeed: 290, referenceY: 480 },
    { model: 'quadratic-v1', baseSpeed: -145, gustSpeed: 0, referenceY: 0 },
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
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: MAX_GUST_SPEED + 1, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0.5, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 10, gustSpeed: -10, referenceY: 400 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: -1 },
    { model: 'apex-gust-v1', baseSpeed: 0, gustSpeed: 0, referenceY: 481 },
  ])('rejects invalid local weather %j', (candidate) => {
    expect(isLocalWeather(candidate, 480)).toBe(false);
  });
});
