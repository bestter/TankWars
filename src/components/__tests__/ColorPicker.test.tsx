// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ColorPicker } from '../ColorPicker';
import { VGA_PALETTE, type Color } from '../../types/game';
import { createInstance } from 'i18next';
import en from '../../locales/en.json';
import fr from '../../locales/fr.json';
import { getTankColorName, TANK_COLOR_POOL } from '../accessibleColor';

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { color?: string }) => key + (params?.color ? '_' + params.color : ''),
  }),
}));

describe('ColorPicker', () => {
  const mockColorPool = [
    '#ff0000' as Color,
    '#00ff00' as Color,
    '#0000ff' as Color,
  ];

  const mockOnColorSelect = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  it('renders all colors in the color pool', () => {
    render(
      <ColorPicker
        selectedColor={mockColorPool[0]}
        onColorSelect={mockOnColorSelect}
        unavailableColors={new Set()}
        colorPool={mockColorPool}
      />
    );

    const group = screen.getByRole('group', { name: 'color_picker_group_label' });
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(3);
    expect(group.contains(buttons[0])).toBe(true);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('false');
    expect(buttons[2].getAttribute('aria-pressed')).toBe('false');

    // Check titles
    expect(buttons[0].title).toBe('color_select_title_#ff0000');
    expect(buttons[1].title).toBe('color_select_title_#00ff00');
    expect(buttons[2].title).toBe('color_select_title_#0000ff');
  });

  it('highlights the selected color', () => {
    render(
      <ColorPicker
        selectedColor={mockColorPool[1]}
        onColorSelect={mockOnColorSelect}
        unavailableColors={new Set()}
        colorPool={mockColorPool}
      />
    );

    const buttons = screen.getAllByRole('button');
    expect(buttons[1].className).toContain('selected');
    expect(buttons[0].className).not.toContain('selected');
    expect(buttons[2].className).not.toContain('selected');
  });

  it('marks unavailable colors as disabled and shows unavailable mark', () => {
    const unavailableSet = new Set<Color>([mockColorPool[2]]);
    render(
      <ColorPicker
        selectedColor={mockColorPool[0]}
        onColorSelect={mockOnColorSelect}
        unavailableColors={unavailableSet}
        colorPool={mockColorPool}
      />
    );

    const buttons = screen.getAllByRole('button');

    // Third button should be disabled
    expect(buttons[2].hasAttribute('disabled')).toBe(true);
    expect(buttons[2].className).toContain('unavailable');
    expect(buttons[2].title).toBe('color_unavailable_title_#0000ff');

    // Should have an X mark hidden from assistive technologies
    expect(buttons[2].textContent).toBe('✕');
    expect(buttons[2].querySelector('span')?.getAttribute('aria-hidden')).toBe('true');

    // Others should be enabled
    expect(buttons[0].hasAttribute('disabled')).toBe(false);
    expect(buttons[1].hasAttribute('disabled')).toBe(false);
  });

  it.each([
    ['fr', fr, ['Bleu', 'Rouge', 'Cyan électrique', 'Vert vif', 'Rose néon', 'Jaune cyber', 'Orange fluo', 'Violet volt']],
    ['en', en, ['Blue', 'Red', 'Electric cyan', 'Flash green', 'Neon pink', 'Cyber yellow', 'Neon orange', 'Volt purple']],
  ] as const)('provides the palette names in %s', async (lng, translation, names) => {
    const i18n = createInstance();
    await i18n.init({ lng, resources: { [lng]: { translation } } });
    expect(TANK_COLOR_POOL.map((color) => getTankColorName(color, i18n.t))).toEqual(names);
  });

  it('includes the name of a palette color in both the accessible name and the tooltip', () => {
    render(<ColorPicker selectedColor={VGA_PALETTE.RED} onColorSelect={mockOnColorSelect}
      unavailableColors={new Set([VGA_PALETTE.BLUE])} colorPool={TANK_COLOR_POOL} />);
    expect(screen.getByRole('button', { name: 'color_select_label_tank_color_red' }).title)
      .toBe('color_select_title_tank_color_red');
    expect(screen.getByRole('button', { name: 'color_unavailable_label_tank_color_blue' }).title)
      .toBe('color_unavailable_title_tank_color_blue');
  });

  it('calls onColorSelect when an available color is clicked', () => {
    render(
      <ColorPicker
        selectedColor={mockColorPool[0]}
        onColorSelect={mockOnColorSelect}
        unavailableColors={new Set()}
        colorPool={mockColorPool}
      />
    );

    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[1]); // Click green

    expect(mockOnColorSelect).toHaveBeenCalledTimes(1);
    expect(mockOnColorSelect).toHaveBeenCalledWith(mockColorPool[1]);
  });

  it('does not call onColorSelect when an unavailable color is clicked', () => {
    const unavailableSet = new Set<Color>([mockColorPool[2]]);
    render(
      <ColorPicker
        selectedColor={mockColorPool[0]}
        onColorSelect={mockOnColorSelect}
        unavailableColors={unavailableSet}
        colorPool={mockColorPool}
      />
    );

    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[2]); // Try to click blue (unavailable)

    expect(mockOnColorSelect).not.toHaveBeenCalled();
  });

  it('keeps selected color enabled even if present in unavailableColors', () => {
    const unavailableSet = new Set<Color>([mockColorPool[0], mockColorPool[2]]);
    render(
      <ColorPicker
        selectedColor={mockColorPool[0]}
        onColorSelect={mockOnColorSelect}
        unavailableColors={unavailableSet}
        colorPool={mockColorPool}
      />
    );

    const buttons = screen.getAllByRole('button');

    // Le bouton 0 (sélectionné) doit être actif et marqué selected, même si présent dans unavailableSet
    expect(buttons[0].hasAttribute('disabled')).toBe(false);
    expect(buttons[0].className).toContain('selected');
    expect(buttons[0].className).not.toContain('unavailable');
    expect(buttons[0].textContent).not.toContain('✕');

    // Le bouton 2 (autre joueur) doit être désactivé
    expect(buttons[2].hasAttribute('disabled')).toBe(true);
    expect(buttons[2].className).toContain('unavailable');
    expect(buttons[2].textContent).toBe('✕');
  });

  it.each(['{Enter}', '[Space]'])('supports custom group label and keyboard selection with %s', async (key) => {
    const user = userEvent.setup();
    render(
      <ColorPicker
        selectedColor={mockColorPool[0]}
        onColorSelect={mockOnColorSelect}
        unavailableColors={new Set()}
        colorPool={mockColorPool}
        groupLabel="Player 1 color"
      />
    );

    const group = screen.getByRole('group', { name: 'Player 1 color' });
    expect(group).toBeDefined();

    const buttons = screen.getAllByRole('button');
    buttons[1].focus();
    await user.keyboard(key);
    expect(mockOnColorSelect).toHaveBeenCalledTimes(1);
    expect(mockOnColorSelect).toHaveBeenCalledWith(mockColorPool[1]);
  });
});
