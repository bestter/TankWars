// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { OnlineLobbyCreate } from '../OnlineLobbyCreate';
import { VGA_PALETTE } from '../../types/game';
import type { LobbySlotConfig } from '../onlineLobbyTypes';

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && options.num !== undefined) {
        return `${key}_${options.num}`;
      }
      if (options && typeof options.color === 'string') return `${key}_${options.color}`;
      return key;
    },
  }),
}));

describe('OnlineLobbyCreate component', () => {
  const defaultSlotConfigs: LobbySlotConfig[] = [
    { id: 's0', type: 'human', color: VGA_PALETTE.BLUE },
    { id: 's1', type: 'ai', aiProfile: 'v1-random', color: VGA_PALETTE.RED },
  ];

  let mockOnChangeNumPlayers: Mock<(n: 2 | 3 | 4) => void>;
  let mockOnUpdateSlot: Mock<(idx: number, patch: Partial<LobbySlotConfig>) => void>;
  let mockOnCreateRoom: Mock<() => void>;
  let mockOnExitToLocalMenu: Mock<() => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    mockOnChangeNumPlayers = vi.fn();
    mockOnUpdateSlot = vi.fn();
    mockOnCreateRoom = vi.fn();
    mockOnExitToLocalMenu = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders player count buttons and applies active class to selected count', () => {
    render(
      <OnlineLobbyCreate
        numPlayers={2}
        freeAdvisor={true}
        freeWeapons={false}
        onFreeWeaponsChange={vi.fn()}
        onFreeAdvisorChange={vi.fn()}
        slotConfigs={defaultSlotConfigs}
        canCreate={true}
        isCreating={false}
        onChangeNumPlayers={mockOnChangeNumPlayers}
        onUpdateSlot={mockOnUpdateSlot}
        onCreateRoom={mockOnCreateRoom}
        onExitToLocalMenu={mockOnExitToLocalMenu}
      />
    );

    expect(screen.getByRole('checkbox', { name: 'menu_free_advisor', description: 'lobby_free_advisor_desc' })).toBeTruthy();
    const group = screen.getByRole('group', { name: 'num_players_label' });
    const btn2 = screen.getByRole('button', { name: '2' });
    const btn3 = screen.getByRole('button', { name: '3' });
    const btn4 = screen.getByRole('button', { name: '4' });

    expect(group.contains(btn2)).toBe(true);
    expect(btn2.className).toContain('active');
    expect(btn2.getAttribute('aria-pressed')).toBe('true');
    expect(btn3.className).not.toContain('active');
    expect(btn3.getAttribute('aria-pressed')).toBe('false');
    expect(btn4.className).not.toContain('active');
    expect(btn4.getAttribute('aria-pressed')).toBe('false');
    expect(
      screen.getByRole('heading', { level: 2, name: /battle_configuration/ }),
    ).toBeDefined();

    fireEvent.click(btn3);
    expect(mockOnChangeNumPlayers).toHaveBeenCalledWith(3);

    fireEvent.click(btn4);
    expect(mockOnChangeNumPlayers).toHaveBeenCalledWith(4);
  });

  it('renders slot rows and updates controller type on select change', () => {
    render(
      <OnlineLobbyCreate
        numPlayers={2}
        freeAdvisor={true}
        freeWeapons={false}
        onFreeWeaponsChange={vi.fn()}
        onFreeAdvisorChange={vi.fn()}
        slotConfigs={defaultSlotConfigs}
        canCreate={true}
        isCreating={false}
        onChangeNumPlayers={mockOnChangeNumPlayers}
        onUpdateSlot={mockOnUpdateSlot}
        onCreateRoom={mockOnCreateRoom}
        onExitToLocalMenu={mockOnExitToLocalMenu}
      />
    );

    expect(screen.getByText('slot_label_1')).toBeDefined();
    expect(screen.getByText('slot_label_2')).toBeDefined();
    const colorPicker = within(screen.getByRole('group', { name: 'lobby_slot_color_group_2' }));
    const selected = colorPicker.getByRole('button', { name: 'color_select_label_tank_color_red', pressed: true });
    expect(selected.textContent).toBe('✓');
    const unavailable = colorPicker.getByRole('button', { name: 'color_unavailable_label_tank_color_blue' });
    expect(unavailable).toHaveProperty('disabled', true);
    expect(unavailable.textContent).toBe('✕');
    fireEvent.click(colorPicker.getByRole('button', { name: 'color_select_label_tank_color_electric_cyan' }));
    expect(mockOnUpdateSlot).toHaveBeenCalledWith(1, { color: VGA_PALETTE.ELECTRIC_CYAN });

    const selects = screen.getAllByRole('combobox');
    expect(selects.length).toBe(2);

    // Change slot 1 from AI to human
    fireEvent.change(selects[1], { target: { value: 'human' } });
    expect(mockOnUpdateSlot).toHaveBeenCalledWith(1, { type: 'human', aiProfile: undefined });

    // Change slot 0 from human to AI sniper
    fireEvent.change(selects[0], { target: { value: 'ai:v3-sniper' } });
    expect(mockOnUpdateSlot).toHaveBeenCalledWith(0, { type: 'ai', aiProfile: 'v3-sniper' });
  });

  it('displays link instructions for human slot with index > 0', () => {
    const slotsWithTwoHumans: LobbySlotConfig[] = [
      { id: 's0', type: 'human', color: VGA_PALETTE.BLUE },
      { id: 's1', type: 'human', color: VGA_PALETTE.RED },
    ];

    render(
      <OnlineLobbyCreate
        numPlayers={2}
        freeAdvisor={true}
        freeWeapons={false}
        onFreeWeaponsChange={vi.fn()}
        onFreeAdvisorChange={vi.fn()}
        slotConfigs={slotsWithTwoHumans}
        canCreate={true}
        isCreating={false}
        onChangeNumPlayers={mockOnChangeNumPlayers}
        onUpdateSlot={mockOnUpdateSlot}
        onCreateRoom={mockOnCreateRoom}
        onExitToLocalMenu={mockOnExitToLocalMenu}
      />
    );

    expect(screen.getByText('link_instructions')).toBeDefined();
  });

  it('handles create room button states and triggers onCreateRoom callback', () => {
    const { rerender } = render(
      <OnlineLobbyCreate
        numPlayers={2}
        freeAdvisor={true}
        freeWeapons={false}
        onFreeWeaponsChange={vi.fn()}
        onFreeAdvisorChange={vi.fn()}
        slotConfigs={defaultSlotConfigs}
        canCreate={true}
        isCreating={false}
        onChangeNumPlayers={mockOnChangeNumPlayers}
        onUpdateSlot={mockOnUpdateSlot}
        onCreateRoom={mockOnCreateRoom}
        onExitToLocalMenu={mockOnExitToLocalMenu}
      />
    );

    const createBtn = screen.getByRole('button', { name: 'create_room_btn' });
    expect(createBtn.hasAttribute('disabled')).toBe(false);

    fireEvent.click(createBtn);
    expect(mockOnCreateRoom).toHaveBeenCalledTimes(1);

    // When isCreating is true
    rerender(
      <OnlineLobbyCreate
        numPlayers={2}
        freeAdvisor={true}
        freeWeapons={false}
        onFreeWeaponsChange={vi.fn()}
        onFreeAdvisorChange={vi.fn()}
        slotConfigs={defaultSlotConfigs}
        canCreate={true}
        isCreating={true}
        onChangeNumPlayers={mockOnChangeNumPlayers}
        onUpdateSlot={mockOnUpdateSlot}
        onCreateRoom={mockOnCreateRoom}
        onExitToLocalMenu={mockOnExitToLocalMenu}
      />
    );

    const creatingBtn = screen.getByRole('button', { name: 'creating_room' });
    expect(creatingBtn.hasAttribute('disabled')).toBe(true);
    const swatches = screen.getAllByRole('button', { name: /^color_select_label_/ });
    for (const swatch of swatches) {
      expect(swatch).toHaveProperty('disabled', true);
      fireEvent.click(swatch);
    }
    expect(mockOnUpdateSlot).not.toHaveBeenCalled();

    // When canCreate is false
    rerender(
      <OnlineLobbyCreate
        numPlayers={2}
        freeAdvisor={true}
        freeWeapons={false}
        onFreeWeaponsChange={vi.fn()}
        onFreeAdvisorChange={vi.fn()}
        slotConfigs={defaultSlotConfigs}
        canCreate={false}
        isCreating={false}
        onChangeNumPlayers={mockOnChangeNumPlayers}
        onUpdateSlot={mockOnUpdateSlot}
        onCreateRoom={mockOnCreateRoom}
        onExitToLocalMenu={mockOnExitToLocalMenu}
      />
    );

    const disabledBtn = screen.getByRole('button', { name: 'create_room_btn' });
    expect(disabledBtn.hasAttribute('disabled')).toBe(true);
  });

  it('triggers onExitToLocalMenu callback when clicking back to local menu button', () => {
    render(
      <OnlineLobbyCreate
        numPlayers={2}
        freeAdvisor={true}
        freeWeapons={false}
        onFreeWeaponsChange={vi.fn()}
        onFreeAdvisorChange={vi.fn()}
        slotConfigs={defaultSlotConfigs}
        canCreate={true}
        isCreating={false}
        onChangeNumPlayers={mockOnChangeNumPlayers}
        onUpdateSlot={mockOnUpdateSlot}
        onCreateRoom={mockOnCreateRoom}
        onExitToLocalMenu={mockOnExitToLocalMenu}
      />
    );

    const backBtn = screen.getByRole('button', { name: 'online_back_to_local' });
    fireEvent.click(backBtn);
    expect(mockOnExitToLocalMenu).toHaveBeenCalledTimes(1);
  });
});
