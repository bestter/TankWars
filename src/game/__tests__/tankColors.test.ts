import { describe, expect, it } from 'vitest';
import { hasSameTankSeats, hasUniqueTankColors, isTankColor, resolveTankColors, TANK_COLOR_POOL } from '../tankColors';
import { makeOnlineTank, makePlayer } from './helpers';

const [blue, red, cyan, green] = TANK_COLOR_POOL;

describe('tank colors', () => {
  it('accepts only exact palette entries', () => {
    expect(TANK_COLOR_POOL.every(isTankColor)).toBe(true);
    for (const value of [blue.toLowerCase(), '#000000', '', 123, null, undefined, [blue]]) {
      expect(isTankColor(value)).toBe(false);
    }
  });

  it('allows omitted colors and reserves later choices before filling earlier seats', () => {
    const colors = [undefined, undefined, blue, green];
    expect(hasUniqueTankColors(colors)).toBe(true);
    expect(resolveTankColors(colors)).toEqual([red, cyan, blue, green]);
  });

  it('rejects duplicates and invalid choices instead of assigning defaults', () => {
    for (const value of [blue, null, 123, '#000000']) {
      const colors = [blue, undefined, value];
      expect(hasUniqueTankColors(colors)).toBe(false);
      expect(resolveTankColors(colors)).toBeUndefined();
    }
  });

  it('supports empty and full palettes but cannot assign more seats than colors', () => {
    expect(hasUniqueTankColors([])).toBe(true);
    expect(resolveTankColors([])).toEqual([]);
    expect(resolveTankColors(TANK_COLOR_POOL)).toEqual(TANK_COLOR_POOL);
    expect(resolveTankColors([...TANK_COLOR_POOL, undefined])).toBeUndefined();
  });

  it('fills sparse arrays in seat order without reusing a reserved color', () => {
    const sparse = new Array<unknown>(3);
    expect(resolveTankColors(sparse)).toStrictEqual([blue, red, cyan]);
    sparse[2] = blue;
    expect(resolveTankColors(sparse)).toStrictEqual([red, cyan, blue]);
  });

  it('requires identical player ids and colors in every seat', () => {
    const first = makePlayer({ id: 'p1', tank: makeOnlineTank(0, 120) });
    const second = makePlayer({ id: 'p2', tank: makeOnlineTank(1, 620) });
    expect(hasSameTankSeats([first, second], [structuredClone(first), structuredClone(second)])).toBe(true);
    expect(hasSameTankSeats([first, second], [second, first])).toBe(false);
    expect(hasSameTankSeats([first, second], [first])).toBe(false);
    expect(hasSameTankSeats([first, second], [first, { ...second, id: 'p3' }])).toBe(false);
    expect(hasSameTankSeats([first, second], [first, { ...second, tank: { ...second.tank, color: cyan } }])).toBe(false);
    // A seat keeps its name from GAME_START to the last round (#491).
    expect(hasSameTankSeats([first, second], [first, { ...second, name: 'Renamed' }])).toBe(false);
  });
});
