import { useTranslation } from "react-i18next";
import type { Color } from "../types/game";
import { getTankColorName } from "./accessibleColor";

export interface ColorPickerProps {
  /** The currently selected color for this player */
  selectedColor: Color;
  /** Callback when a new color is selected */
  onColorSelect: (color: Color) => void;
  /** Set of unavailable or already used colors (selectedColor is automatically excluded) */
  unavailableColors: ReadonlySet<Color>;
  /** The full pool of colors to choose from */
  colorPool: readonly Color[];
  /** Accessible group label for this player's color picker */
  groupLabel?: string;
  disabled?: boolean;
}

export function ColorPicker({
  selectedColor,
  onColorSelect,
  unavailableColors,
  colorPool,
  groupLabel,
  disabled = false,
}: ColorPickerProps) {
  const { t } = useTranslation();

  return (
    <div
      className="retro-color-picker"
      role="group"
      aria-label={groupLabel ?? t("color_picker_group_label")}
    >
      {colorPool.map((color) => {
        const isSelected = color === selectedColor;
        const isUnavailable = color !== selectedColor && unavailableColors.has(color);
        const colorName = getTankColorName(color, t);
        const btnClass = `retro-color-swatch-btn${isSelected ? " selected" : ""}${isUnavailable ? " unavailable" : ""}`;

        return (
          <button
            key={color}
            type="button"
            disabled={disabled || isUnavailable}
            aria-pressed={isSelected}
            className={btnClass}
            onClick={() => {
              if (!isUnavailable) {
                onColorSelect(color);
              }
            }}
            style={{
              backgroundColor: color,
              boxShadow: isSelected ? `0 0 5px ${color}` : "none",
            }}
            title={
              t(isUnavailable ? "color_unavailable_title" : "color_select_title", { color: colorName })
            }
            aria-label={
              t(isUnavailable ? "color_unavailable_label" : "color_select_label", { color: colorName })
            }
          >
            {(isUnavailable || isSelected) && (
              <span
                className="retro-color-swatch-mark"
                aria-hidden="true"
              >
                {isUnavailable ? '✕' : '✓'}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
