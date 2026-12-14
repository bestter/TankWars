import type { TFunction } from "i18next";
import { isTankColor } from "../game/tankColors";
import { VGA_PALETTE, type Color } from "../types/game";

export { TANK_COLOR_POOL } from "../game/tankColors";

const TANK_COLOR_NAMES = {
  [VGA_PALETTE.BLUE]: "tank_color_blue",
  [VGA_PALETTE.RED]: "tank_color_red",
  [VGA_PALETTE.ELECTRIC_CYAN]: "tank_color_electric_cyan",
  [VGA_PALETTE.FLASH_GREEN]: "tank_color_flash_green",
  [VGA_PALETTE.NEON_PINK]: "tank_color_neon_pink",
  [VGA_PALETTE.CYBER_YELLOW]: "tank_color_cyber_yellow",
  [VGA_PALETTE.FLUO_ORANGE]: "tank_color_neon_orange",
  [VGA_PALETTE.VOLT_PURPLE]: "tank_color_volt_purple",
} as const;

export function getTankColorName(color: Color, t: TFunction): string {
  return isTankColor(color) ? t(TANK_COLOR_NAMES[color]) : color;
}

export const TANK_TEXT_COLOR_OVERRIDES: Readonly<Record<string, string>> = {
  [VGA_PALETTE.BLUE.toLowerCase()]: "#7F7FFF",
  [VGA_PALETTE.VOLT_PURPLE.toLowerCase()]: "#CC66FF",
};

/**
 * Returns a text-safe hex color with WCAG AA >= 4.5:1 contrast on dark (#000000 / #111111)
 * backgrounds while keeping VGA_PALETTE canvas and swatch colors untouched.
 */
export function getAccessibleTankTextColor(color: string): string {
  const key = color.trim().toLowerCase();
  return Object.hasOwn(TANK_TEXT_COLOR_OVERRIDES, key)
    ? TANK_TEXT_COLOR_OVERRIDES[key]
    : color;
}
