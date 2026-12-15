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
    const onControllerChange = vi.fn();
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
        onControllerChange={onControllerChange}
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
    expect(onControllerChange).toHaveBeenCalledWith(1, 'human');

    // Change slot 0 from human to AI sniper; unknown values are ignored.
    fireEvent.change(selects[0], { target: { value: 'ai:v3-sniper' } });
    expect(onControllerChange).toHaveBeenCalledWith(0, 'v3-sniper');
    expect(mockOnUpdateSlot).not.toHaveBeenCalledWith(0, expect.objectContaining({ type: expect.anything() }));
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

  describe('seat names (#491)', () => {
    const renderNames = (overrides: Partial<Parameters<typeof OnlineLobbyCreate>[0]> = {}) => {
      const props = {
        numPlayers: 3 as const, freeAdvisor: true, freeWeapons: false,
        onFreeWeaponsChange: vi.fn(), onFreeAdvisorChange: vi.fn(),
        slotConfigs: [
          { id: 's0', type: 'ai' as const, aiProfile: 'v4-smart' as const, color: VGA_PALETTE.BLUE, name: 'Robo' },
          { id: 's1', type: 'human' as const, color: VGA_PALETTE.RED },
          { id: 's2', type: 'human' as const, color: VGA_PALETTE.ELECTRIC_CYAN },
        ],
        canCreate: true, isCreating: false,
        onChangeNumPlayers: vi.fn(), onUpdateSlot: vi.fn(), onCreateRoom: vi.fn(), onExitToLocalMenu: vi.fn(),
        hostSlot: 1, hostName: 'Alice', onHostNameChange: vi.fn(), onAiNameChange: vi.fn(),
        onNameFocus: vi.fn(), onNameBlur: vi.fn(),
        ...overrides,
      };
      render(<OnlineLobbyCreate {...props} />);
      return props;
    };

    it('lets the host name themselves on the first human seat and name each AI', () => {
      const props = renderNames();
      const host = screen.getByRole('textbox', { name: 'host_name_label' }) as HTMLInputElement;
      const ai = screen.getByRole('textbox', { name: 'lobby_ai_name_label_1' }) as HTMLInputElement;
      expect(host.value).toBe('Alice');
      // No maxlength: a browser would silently cut a pasted name before validation.
      expect(host.hasAttribute('maxlength')).toBe(false);
      expect(ai.hasAttribute('maxlength')).toBe(false);
      expect(host.getAttribute('autocomplete')).toBe('nickname');
      expect(host.getAttribute('aria-invalid')).toBe('false');
      expect(ai.value).toBe('Robo');
      expect(screen.getAllByRole('textbox')).toHaveLength(2);
      // Only the other human seat shows the link hint: the host names no guest.
      expect(screen.getAllByText('link_instructions')).toHaveLength(1);

      fireEvent.change(host, { target: { value: 'Alicia' } });
      expect(props.onHostNameChange).toHaveBeenCalledWith('Alicia');
      fireEvent.change(host, { target: { value: '  ABCDEFGHIJKLMNOPQ' } });
      expect(props.onHostNameChange).toHaveBeenLastCalledWith('  ABCDEFGHIJKLMNOPQ');
      fireEvent.focus(ai);
      fireEvent.change(ai, { target: { value: 'Robot' } });
      fireEvent.blur(ai);
      expect(props.onNameFocus).toHaveBeenCalledWith('s0');
      expect(props.onAiNameChange).toHaveBeenCalledWith(0, 'Robot');
      expect(props.onNameBlur).toHaveBeenCalledWith('s0');
    });

    it('links a visible error to its field only while it is shown', () => {
      renderNames({ nameErrors: { host: 'player_name_duplicate_error' }, nameConflictSourceIds: new Set(['s0']) });
      const host = screen.getByRole('textbox', { name: 'host_name_label' });
      expect(host.getAttribute('aria-invalid')).toBe('true');
      const errorId = host.getAttribute('aria-describedby')!;
      expect(document.getElementById(errorId)?.textContent).toBe('player_name_duplicate_error');
      const ai = screen.getByRole('textbox', { name: 'lobby_ai_name_label_1' });
      expect(ai.hasAttribute('aria-describedby')).toBe(false);
      expect(ai.className).toContain('retro-input-conflict-source');
    });

    it('explains that one seat must stay human, without disabling the create button', () => {
      renderNames({
        hostSlot: -1,
        slotConfigs: [
          { id: 's0', type: 'ai', aiProfile: 'v4-smart', color: VGA_PALETTE.BLUE, name: 'Robo' },
          { id: 's1', type: 'ai', aiProfile: 'v1-random', color: VGA_PALETTE.RED, name: 'Simple' },
        ],
      });
      expect(screen.queryByRole('textbox', { name: 'host_name_label' })).toBeNull();
      const first = screen.getAllByRole('combobox')[0];
      expect(first.getAttribute('aria-invalid')).toBe('true');
      expect(document.getElementById(first.getAttribute('aria-describedby')!)?.textContent).toBe('lobby_requires_human');
      expect(screen.getByRole('button', { name: 'create_room_btn' }).hasAttribute('disabled')).toBe(false);
    });
  });
});
