import { VGA_PALETTE } from '../types/game';
import type { Player } from '../types/player';

export const TANK_COLOR_POOL = [
  VGA_PALETTE.BLUE,
  VGA_PALETTE.RED,
  VGA_PALETTE.ELECTRIC_CYAN,
  VGA_PALETTE.FLASH_GREEN,
  VGA_PALETTE.NEON_PINK,
  VGA_PALETTE.CYBER_YELLOW,
  VGA_PALETTE.FLUO_ORANGE,
  VGA_PALETTE.VOLT_PURPLE,
] as const;

export type TankColor = (typeof TANK_COLOR_POOL)[number];

export function isTankColor(value: unknown): value is TankColor {
  return TANK_COLOR_POOL.some((color) => color === value);
}

function collectExplicitColors(colors: readonly unknown[]): Set<TankColor> | undefined {
  const reserved = new Set<TankColor>();
  for (const color of colors) {
    if (color === undefined) continue;
    if (!isTankColor(color) || reserved.has(color)) return undefined;
    reserved.add(color);
  }
  return reserved;
}

export function hasUniqueTankColors(colors: readonly unknown[]): boolean {
  return collectExplicitColors(colors) !== undefined;
}

/** A saved or replayed online roster must keep each player, name and color in the same seat. */
export function hasSameTankSeats(reference: readonly Player[], players: readonly Player[]): boolean {
  return players.length === reference.length && players.every((player, slot) =>
    player.id === reference[slot].id && player.name === reference[slot].name &&
    player.tank.color === reference[slot].tank.color);
}

/** Explicit choices take priority over any earlier seats that need a default. */
export function resolveTankColors(colors: readonly unknown[]): TankColor[] | undefined {
  if (colors.length > TANK_COLOR_POOL.length) return undefined;
  const reserved = collectExplicitColors(colors);
  if (!reserved) return undefined;

  const available = TANK_COLOR_POOL.filter((color) => !reserved.has(color));
  let next = 0;
  return Array.from(colors, (color) => isTankColor(color) ? color : available[next++]);
}
