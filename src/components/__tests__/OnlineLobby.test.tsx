// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OnlineLobby } from '../OnlineLobby';
import { persistParticipation, readParticipation, type OnlineParticipation } from '../../utils/onlineParticipation';

const defaultHumanName = vi.hoisted(() => vi.fn((seat: number): string =>
  seat === 1 ? 'default_player_name_1' : 'default_player_name_n'));

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'default_player_name_1') return defaultHumanName(1);
      if (key === 'default_player_name_n') return defaultHumanName(Number(options?.num));
      if (options && options.num !== undefined) {
        return `${key}_${options.num}`;
      }
      if (options && options.joined !== undefined && options.total !== undefined) {
        return `${key}_${options.joined}_${options.total}`;
      }
      return key;
    },
  }),
}));

describe('OnlineLobby', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });

  it('renders creation view by default with player selector and create button', () => {
    const onStartGame = vi.fn();
    const onExitToLocalMenu = vi.fn();

    render(
      <OnlineLobby
        onStartGame={onStartGame}
        onExitToLocalMenu={onExitToLocalMenu}
      />
    );

    expect(screen.getByText('create_online_game')).toBeDefined();
    expect(screen.getByText('create_room_btn')).toBeDefined();

    // Player count buttons 2, 3, 4
    const btn3 = screen.getByRole('button', { name: '3' });
    fireEvent.click(btn3);

    // Should now have 3 slot selects
    const selects = screen.getAllByRole('combobox');
    expect(selects.length).toBe(3);
  });

  it('calls onExitToLocalMenu when clicking the exit button', () => {
    const onExitToLocalMenu = vi.fn();

    render(
      <OnlineLobby
        onStartGame={() => {}}
        onExitToLocalMenu={onExitToLocalMenu}
      />
    );

    const exitBtn = screen.getByRole('button', { name: 'online_back_to_local' });
    fireEvent.click(exitBtn);

    expect(onExitToLocalMenu).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    defaultHumanName.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the settings for an invitation before claiming its seat', async () => {
    const lookup = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, numPlayers: 4, freeWeapons: true, freeAdvisor: true, color: '#B300FF', takenNames: ['Host'] }),
    });
    const openSocket = vi.fn();
    vi.stubGlobal('fetch', lookup);
    vi.stubGlobal('WebSocket', openSocket);
    render(
      <OnlineLobby
        initialRoomId="room-abc-123"
        initialSlot={1}
        initialToken="TOKEN123"
        onStartGame={() => {}}
        onExitToLocalMenu={() => {}}
      />
    );

    expect(screen.getByText(/room-abc-123/)).toBeDefined();
    expect(screen.getByPlaceholderText('enter_name_placeholder')).toBeDefined();

    const joinBtn = screen.getByRole('button', { name: 'join_room_btn' });
    // The pending preview blocks Join; the seat already carries an editable suggestion.
    expect(joinBtn.hasAttribute('disabled')).toBe(true);

    const nameInput = screen.getByLabelText('join_name_label');
    // The mocked key is longer than 16 characters: the suggestion is bounded like any name.
    expect((nameInput as HTMLInputElement).value).toBe('default_player_n');
    fireEvent.change(nameInput, { target: { value: 'Pilot X' } });
    expect(joinBtn.hasAttribute('disabled')).toBe(true);

    await screen.findByText('lobby_weapons_free');
    expect(joinBtn.hasAttribute('disabled')).toBe(false);
    const color = await screen.findByText('tank_color_volt_purple');
    expect(color.querySelector('canvas')).toBeTruthy();
    expect(screen.queryByRole('group', { name: /lobby_slot_color_group/ })).toBeNull();
    expect(screen.getByRole('status', { name: 'lobby_room_settings' }).textContent).toContain('lobby_advisor_free');
    expect(screen.getByRole('heading', { name: /players_connected_0_4/ })).toBeDefined();
    const [url, request] = lookup.mock.calls[0];
    expect(url).toMatch(/\/api\/rooms\/room-abc-123\/join$/);
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)).toEqual({ slot: 1, token: 'TOKEN123' });
    expect(openSocket).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'with a color', color: '#B300FF' },
    { scenario: 'without a color', color: undefined },
  ])('announces a delayed invitation $scenario and keeps focus on the restored name until Enter', async ({ color }) => {
    const user = userEvent.setup();
    let respond!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { respond = resolve; });
    const lookup = vi.fn().mockReturnValue(pending);
    const connect = vi.fn(function () { return { close: vi.fn(), readyState: 0 }; });
    vi.stubGlobal('fetch', lookup);
    vi.stubGlobal('WebSocket', connect);
    render(<OnlineLobby
      initialParticipation={{
        version: 1, room: 'room-test', slot: 1, token: 'guest-token',
        name: 'Pilot', engaged: false, mode: 'guest', slots: [],
      }}
      onStartGame={vi.fn()}
    />);

    const input = screen.getByDisplayValue('Pilot');
    expect(screen.getByText('you_are_player_2')).toBeDefined();
    const join = screen.getByRole('button', { name: 'join_room_btn' });
    const status = screen.getByRole('status', { name: 'lobby_room_settings' });
    await user.click(input);
    expect(lookup).toHaveBeenCalledOnce();
    expect(status.textContent).toBe('lobby_settings_loading');
    await user.keyboard('{Enter}');
    fireEvent.submit(input.closest('form')!);
    expect(connect).not.toHaveBeenCalled();
    expect(join.hasAttribute('disabled')).toBe(true);
    expect(document.activeElement).toBe(input);

    await act(async () => {
      respond(Response.json({ ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true, color, takenNames: ['Host'] }));
    });
    expect(screen.getByRole('status', { name: 'lobby_room_settings' })).toBe(status);
    expect(status.textContent).toContain('lobby_weapons_standard');
    expect(status.textContent).toContain('lobby_advisor_free');
    if (color) {
      expect(status.textContent).toContain('tank_color_volt_purple');
      expect(screen.getByText('tank_color_volt_purple').querySelector('canvas')).toBeTruthy();
    } else {
      expect(screen.queryByText(/^tank_color_/)).toBeNull();
    }
    expect(document.activeElement).toBe(input);
    expect(join.hasAttribute('disabled')).toBe(false);
    expect(connect).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(connect).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('join_name_label')).toBeNull();
  });

  it('enables Join after five seconds and ignores a late invitation response', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let respond!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { respond = resolve; });
    const lookup = vi.fn<typeof fetch>().mockReturnValue(pending);
    const connect = vi.fn(function () { return { close: vi.fn(), readyState: 0 }; });
    vi.stubGlobal('fetch', lookup);
    vi.stubGlobal('WebSocket', connect);
    const { unmount } = render(
      <OnlineLobby initialRoomId="test-room" initialSlot={1} initialToken="test-token" onStartGame={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText('join_name_label'), { target: { value: 'Pilot' } });
    const join = screen.getByRole('button', { name: 'join_room_btn' });
    await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
    const signal = lookup.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    expect(join.hasAttribute('disabled')).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(signal?.aborted).toBe(true);
    expect(join.hasAttribute('disabled')).toBe(false);
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('test-token');
    await act(async () => {
      respond(Response.json({ ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true, color: '#B300FF', takenNames: [] }));
    });
    expect(screen.getByText('lobby_settings_unavailable')).toBeDefined();
    expect(screen.queryByText(/^tank_color_/)).toBeNull();
    expect(connect).not.toHaveBeenCalled();
    fireEvent.click(join);
    expect(connect).toHaveBeenCalledOnce();
    unmount();
  });

  it.each([400, 403, 404, 503, 'offline'])('keeps Join accessible when the settings lookup fails with %s', async status => {
    const unavailable = vi.spyOn(console, 'error').mockImplementation(() => {});
    const connect = vi.fn(function () { return { close: vi.fn(), readyState: 0 }; });
    vi.stubGlobal('WebSocket', connect);
    vi.stubGlobal('fetch', status === 'offline'
      ? vi.fn().mockRejectedValue(new TypeError('offline'))
      : vi.fn().mockResolvedValue({ ok: false, status }));

    try {
      render(<OnlineLobby initialRoomId="test-room" initialSlot={0} initialToken="test-token" onStartGame={vi.fn()} />);
      fireEvent.change(screen.getByLabelText('join_name_label'), { target: { value: 'Pilot' } });

      await screen.findByText('lobby_settings_unavailable');
      expect(screen.queryByText(/^tank_color_/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'join_room_btn' }));
      expect(connect).toHaveBeenCalledOnce();
      expect(unavailable).toHaveBeenCalledWith('[OnlineLobby] Could not load invitation settings:',
        status === 'offline' ? status : `HTTP ${status}`);
      expect(JSON.stringify(unavailable.mock.calls)).not.toContain('test-token');
    } finally {
      unavailable.mockRestore();
    }
  });

  it('announces lobby errors via role="alert"', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => 'unavailable',
    }) as unknown as typeof fetch;

    try {
      render(<OnlineLobby onStartGame={() => {}} onExitToLocalMenu={() => {}} />);
      const advisor = screen.getByRole('checkbox', { name: 'menu_free_advisor', checked: true });
      const freeWeapons = screen.getByRole('checkbox', { name: 'menu_free_weapons', checked: false });
      fireEvent.click(advisor);
      fireEvent.click(freeWeapons);
      expect(screen.getByRole('checkbox', { name: 'menu_free_advisor', checked: true }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(freeWeapons);
      expect(screen.getByRole('checkbox', { name: 'menu_free_advisor', checked: false }).hasAttribute('disabled')).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'create_room_btn' }));
      const body = vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body;
      expect(body).toContain('"freeAdvisor":false');
      expect(body).toContain('"freeWeapons":false');
      const alert = await screen.findByText('room_error_generic');
      expect(alert.getAttribute('role')).toBe('alert');
    } finally {
      globalThis.fetch = originalFetch;
      consoleSpy.mockRestore();
    }
  });

  it('mutates slot A live status region when alternating A -> B -> A copies before timer expiry', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    vi.stubGlobal('WebSocket', vi.fn().mockImplementation(function () { return mockWs; }));

    try {
      render(
        <OnlineLobby
          initialParticipation={{
            version: 1,
            room: 'ROOM-ABA',
            slot: 0,
            token: 'TOK0',
            name: 'Host',
            engaged: true,
            mode: 'host',
            slots: [
              { slot: 0, type: 'human', name: 'Host', url: 'https://tankwars.pages.dev/?room=ROOM-ABA&slot=0&token=TOK0' },
              { slot: 1, type: 'human', url: 'https://tankwars.pages.dev/?room=ROOM-ABA&slot=1&token=TOK1' },
            ],
          }}
          onStartGame={() => {}}
          onExitToLocalMenu={() => {}}
        />
      );

      const copyBtnA = screen.getByRole('button', { name: 'copy_link — slot_label_1' });
      const copyBtnB = screen.getByRole('button', { name: 'copy_link — slot_label_2' });
      const statusRegions = screen.getAllByRole('status', { name: '' });
      const statusA = statusRegions[0];

      await act(async () => {
        fireEvent.click(copyBtnA);
      });
      expect(statusA.textContent).toBe('link_copied');

      await act(async () => {
        fireEvent.click(copyBtnB);
      });
      expect(statusRegions[1].textContent).toBe('link_copied');

      await act(async () => {
        fireEvent.click(copyBtnA);
      });
      expect(statusA.textContent).toBe('link_copied\u00A0');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the retry button outside the role="alert" element on ROUND_PREPARATION_FAILED', async () => {
    const mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: { data: string }) => void) | null,
      onerror: null as (() => void) | null,
      onclose: null as ((ev: unknown) => void) | null,
    };
    vi.stubGlobal('WebSocket', vi.fn().mockImplementation(function () { return mockWs; }));

    try {
      render(
        <OnlineLobby
          initialParticipation={{
            version: 1,
            room: 'ROOM-ERR',
            slot: 0,
            token: 'TOK0',
            name: 'Host',
            engaged: true,
            mode: 'host',
            slots: [
              { slot: 0, type: 'human', name: 'Host', url: 'https://tankwars.pages.dev/?room=ROOM-ERR&slot=0&token=TOK0' },
              { slot: 1, type: 'human', url: 'https://tankwars.pages.dev/?room=ROOM-ERR&slot=1&token=TOK1' },
            ],
          }}
          onStartGame={() => {}}
          onExitToLocalMenu={() => {}}
        />
      );

      await act(async () => {});

      act(() => {
        mockWs.onmessage?.({
          data: JSON.stringify({
            type: 'ROUND_PREPARATION_FAILED',
            reason: 'EXHAUSTED',
            roundNumber: 1,
          }),
        });
      });

      const alert = screen.getByText('round_preparation_failed');
      const retryBtn = screen.getByRole('button', { name: 'btn_retry' });
      expect(alert.getAttribute('role')).toBe('alert');
      expect(alert.contains(retryBtn)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('announces a name error on blur, moves focus back after a refusal and proposes a free name (#491)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true, takenNames: ['Host'],
    })));
    const socket = { send: vi.fn(), close: vi.fn(), readyState: 1,
      onopen: null as (() => void) | null, onmessage: null as ((ev: { data: string }) => void) | null,
      onerror: null as (() => void) | null, onclose: null as ((ev: { code: number; reason: string }) => void) | null };
    const connect = vi.fn(function () { return socket; });
    vi.stubGlobal('WebSocket', connect);
    const { container } = render(<OnlineLobby
      initialRoomId="room-names" initialSlot={1} initialToken="guest-token" onStartGame={vi.fn()}
    />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const liveRegion = container.querySelector('[aria-live="polite"]')!;

    const input = screen.getByLabelText('join_name_label') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'host' } });
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(liveRegion.textContent).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(liveRegion.textContent).toBe('join_name_label : join_name_taken_error');
    expect(connect).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'Alice' } });
    expect(input.getAttribute('aria-invalid')).toBe('false');
    // A resolved error does not linger in the live region.
    expect(liveRegion.textContent).toBe('');
    fireEvent.submit(input.closest('form')!);
    expect(connect).toHaveBeenCalledOnce();
    act(() => {
      socket.onmessage?.({ data: JSON.stringify({
        type: 'JOIN_NAME_REJECTED', reason: 'DUPLICATE', name: 'Alice', takenNames: ['Host', 'Alice'],
      }) });
      socket.onclose?.({ code: 4409, reason: 'name-rejected' });
    });
    const again = screen.getByLabelText('join_name_label') as HTMLInputElement;
    expect(again.value).toBe('Alice-1');
    expect(document.activeElement).toBe(again);
    expect(document.getElementById(again.getAttribute('aria-describedby')!)?.textContent).toBe('join_name_rejected_duplicate');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(connect).toHaveBeenCalledOnce();
    // Blurring the valid suggestion on pointer down must not move the button before pointer up.
    fireEvent.blur(again);
    expect(screen.getByText('join_name_rejected_duplicate')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'join_room_btn' }));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('join_name_rejected_duplicate')).toBeNull();
  });

  describe('a blocked join reads the name error out (#491)', () => {
    function renderGuestForm() {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
        ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true, takenNames: ['Host'],
      })));
      const connect = vi.fn();
      vi.stubGlobal('WebSocket', connect);
      const { container } = render(<OnlineLobby
        initialRoomId="room-names" initialSlot={1} initialToken="guest-token" onStartGame={vi.fn()}
      />);
      return { connect, liveRegion: () => container.querySelector('[aria-live="polite"]')!.textContent };
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('marks the field invalid before moving focus to it', async () => {
      const { connect, liveRegion } = renderGuestForm();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const input = screen.getByLabelText('join_name_label') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '' } });
      const stateOnFocus: Array<[string | null, string | null]> = [];
      input.addEventListener('focus', () => {
        stateOnFocus.push([input.getAttribute('aria-invalid'), input.getAttribute('aria-describedby')]);
      });
      const join = screen.getByRole('button', { name: 'join_room_btn' });
      join.focus();
      fireEvent.click(join);

      expect(connect).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      const [invalid, describedBy] = stateOnFocus[0] ?? [null, null];
      expect(invalid).toBe('true');
      expect(document.getElementById(describedBy ?? '')?.textContent).toBe('player_name_empty_error');
      // Focus reads the error out: the live region does not repeat it.
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(liveRegion()).toBe('');
    });

    it('announces the error when Enter submits from the field, which already has focus', async () => {
      const { connect, liveRegion } = renderGuestForm();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const input = screen.getByLabelText('join_name_label') as HTMLInputElement;
      input.focus();
      fireEvent.change(input, { target: { value: '   ' } });
      fireEvent.submit(input.closest('form')!);

      expect(connect).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(liveRegion()).toBe('join_name_label : player_name_empty_error');
    });
  });

  it.each([0, 500])('clears the name announcement when its seat is removed after %i ms (#491)', (delay) => {
    vi.useFakeTimers();
    const { container } = render(<OnlineLobby onStartGame={vi.fn()} />);
    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    fireEvent.click(screen.getByRole('button', { name: '3' }));
    const field = screen.getByLabelText('lobby_ai_name_label_3');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    act(() => { vi.advanceTimersByTime(delay); });
    if (delay === 500) expect(liveRegion.textContent).toContain('player_name_empty_error');

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.queryByText('player_name_empty_error')).toBeNull();
    expect(liveRegion.textContent).toBe('');
  });

  it('moves an untouched host suggestion to the first human seat, preserving edits and language changes (#491)', () => {
    defaultHumanName.mockImplementation((seat) => seat === 1 ? 'Joueur-1' : `Joueur ${seat}`);
    const { rerender } = render(<OnlineLobby onStartGame={vi.fn()} />);
    const host = () => screen.getByLabelText('host_name_label') as HTMLInputElement;
    const [first, second] = screen.getAllByRole('combobox');
    expect(host().value).toBe('Joueur-1');
    fireEvent.change(second, { target: { value: 'human' } });
    fireEvent.change(first, { target: { value: 'ai:v1-random' } });
    expect(host().value).toBe('Joueur 2');
    defaultHumanName.mockImplementation((seat) => seat === 1 ? 'Player-1' : `Player ${seat}`);
    rerender(<OnlineLobby onStartGame={vi.fn()} />);
    expect(host().value).toBe('Joueur 2');
    fireEvent.change(host(), { target: { value: 'Alice' } });
    fireEvent.change(second, { target: { value: 'ai:v1-random' } });
    expect(screen.queryByLabelText('host_name_label')).toBeNull();
    fireEvent.change(first, { target: { value: 'human' } });
    expect(host().value).toBe('Alice');
  });

  it('skips names already taken by an AI when suggesting a name for the new host seat (#491)', () => {
    defaultHumanName.mockImplementation((seat) => seat === 1 ? 'Player-1' : `Player ${seat}`);
    render(<OnlineLobby onStartGame={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '3' }));
    fireEvent.change(screen.getByLabelText('lobby_ai_name_label_3'), { target: { value: ' PLAYER 2 ' } });
    const [first, second] = screen.getAllByRole('combobox');
    fireEvent.change(first, { target: { value: 'ai:v1-random' } });
    fireEvent.change(second, { target: { value: 'human' } });
    expect((screen.getByLabelText('host_name_label') as HTMLInputElement).value).toBe('Player 2-1');
    expect(screen.queryByText('player_name_duplicate_error')).toBeNull();
  });

  it('focuses an empty name on a blocked creation even when another field is still pending (#491)', () => {
    const create = vi.fn();
    vi.stubGlobal('fetch', create);
    render(<OnlineLobby onStartGame={() => {}} onExitToLocalMenu={() => {}} />);
    const aiField = screen.getByLabelText('lobby_ai_name_label_2') as HTMLInputElement;
    const hostField = screen.getByLabelText('host_name_label') as HTMLInputElement;
    fireEvent.change(aiField, { target: { value: '' } });
    // An assistive technology may activate the button while the host's field keeps focus.
    fireEvent.focus(hostField);
    fireEvent.click(screen.getByRole('button', { name: 'create_room_btn' }));

    expect(create).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(aiField);
    expect(aiField.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(aiField.getAttribute('aria-describedby')!)?.textContent).toBe('player_name_empty_error');
    expect(hostField.getAttribute('aria-invalid')).toBe('false');
    vi.unstubAllGlobals();
  });

  it.each([true, false])('uses live feedback only when the invalid field keeps focus on Create (%s)', (keepsFocus) => {
    vi.useFakeTimers();
    const create = vi.fn();
    vi.stubGlobal('fetch', create);
    const { container } = render(<OnlineLobby onStartGame={vi.fn()} />);
    const liveRegion = container.querySelector('[aria-live="polite"]')!;
    const field = screen.getByLabelText('lobby_ai_name_label_2');
    const button = screen.getByRole('button', { name: 'create_room_btn' });
    act(() => field.focus());
    fireEvent.change(field, { target: { value: '' } });
    if (!keepsFocus) act(() => button.focus());
    fireEvent.click(button);

    expect(create).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe('player_name_empty_error');
    act(() => { vi.advanceTimersByTime(500); });
    expect(liveRegion.textContent).toBe(keepsFocus ? 'lobby_ai_name_label_2 : player_name_empty_error' : '');
  });

  it('keeps a name field focused until a pointer click on Create completes, and still validates on Tab', async () => {
    const user = userEvent.setup();
    const create = vi.fn();
    vi.stubGlobal('fetch', create);
    render(<OnlineLobby onStartGame={vi.fn()} />);
    const field = screen.getByLabelText('lobby_ai_name_label_2');
    const button = screen.getByRole('button', { name: 'create_room_btn' });
    const blur = vi.fn();
    field.addEventListener('blur', blur);
    await user.clear(field);

    await user.pointer({ target: button, keys: '[MouseLeft>]' });
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute('aria-invalid')).toBe('false');
    expect(blur).not.toHaveBeenCalled();
    await user.pointer({ target: button, keys: '[/MouseLeft]' });
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(create).not.toHaveBeenCalled();

    await user.type(field, 'ABCDEFGHIJKLMNOPQ');
    expect(field.getAttribute('aria-invalid')).toBe('false');
    await user.tab();
    expect(blur).toHaveBeenCalledOnce();
    expect(field.getAttribute('aria-invalid')).toBe('true');
  });

  it.each([
    // The host takes the AI's name: the error stays on the host's field, before the AI's.
    { edited: 'host_name_label', other: 'lobby_ai_name_label_2', name: 'ai_name_simple' },
    { edited: 'lobby_ai_name_label_2', other: 'host_name_label', name: 'default_player_n' },
  ])('focuses $edited, which carries the duplicate error, after typing, leaving and creating (#491)', async ({ edited, other, name }) => {
    const create = vi.fn();
    vi.stubGlobal('fetch', create);
    const user = userEvent.setup();
    render(<OnlineLobby onStartGame={() => {}} onExitToLocalMenu={() => {}} />);
    const field = screen.getByLabelText(edited) as HTMLInputElement;
    const otherField = screen.getByLabelText(other) as HTMLInputElement;

    await user.clear(field);
    await user.type(field, name);
    await user.tab();
    expect(document.activeElement).not.toBe(field);
    await user.click(screen.getByRole('button', { name: 'create_room_btn' }));

    expect(create).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe('player_name_duplicate_error');
    expect(otherField.getAttribute('aria-invalid')).toBe('false');
    expect(otherField.hasAttribute('aria-describedby')).toBe(false);
  });

  describe('pasted names are validated whole, after trim(), never shortened (#491)', () => {
    const SIXTEEN = 'ABCDEFGHIJKLMNOP';
    const SEVENTEEN = `${SIXTEEN}Q`;
    const describedText = (field: HTMLElement): string | null | undefined =>
      document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent;

    beforeEach(() => {
      sessionStorage.clear();
    });

    /** Pastes the text in place of the field's value, as a browser (and user-event) applies `maxlength`. */
    async function pasteInto(user: ReturnType<typeof userEvent.setup>, field: HTMLInputElement, text: string) {
      await user.clear(field);
      await user.paste(text);
    }

    it.each([
      { field: 'host_name_label', seat: 0 },
      { field: 'lobby_ai_name_label_2', seat: 1 },
    ])('creates the room with all 16 letters pasted after two spaces in $field', async ({ field: label, seat }) => {
      const create = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
      vi.stubGlobal('fetch', create);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const user = userEvent.setup();
      render(<OnlineLobby onStartGame={() => {}} onExitToLocalMenu={() => {}} />);
      const field = screen.getByLabelText(label) as HTMLInputElement;

      await pasteInto(user, field, `  ${SIXTEEN}`);
      expect(field.value).toBe(`  ${SIXTEEN}`);
      await user.tab();
      expect(field.getAttribute('aria-invalid')).toBe('false');
      screen.getByRole('button', { name: 'create_room_btn' }).focus();
      await user.keyboard('{Enter}');

      expect(create).toHaveBeenCalledOnce();
      expect(JSON.parse(String(create.mock.calls[0][1].body)).slots[seat].name).toBe(SIXTEEN);
    });

    it.each([
      { field: 'host_name_label', other: 'lobby_ai_name_label_2' },
      { field: 'lobby_ai_name_label_2', other: 'host_name_label' },
    ])('refuses 17 letters pasted in $field with the length message and sends nothing', async ({ field: label, other }) => {
      const create = vi.fn();
      vi.stubGlobal('fetch', create);
      const user = userEvent.setup();
      render(<OnlineLobby onStartGame={() => {}} onExitToLocalMenu={() => {}} />);
      const field = screen.getByLabelText(label) as HTMLInputElement;

      await pasteInto(user, field, SEVENTEEN);
      expect(field.value).toBe(SEVENTEEN);
      await user.tab();
      // Leaving the field shows the length error, distinct from the empty-name one.
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(describedText(field)).toBe('player_name_too_long_error');
      screen.getByRole('button', { name: 'create_room_btn' }).focus();
      await user.keyboard('{Enter}');

      expect(create).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe(SEVENTEEN);
      expect(describedText(field)).toBe('player_name_too_long_error');
      expect(screen.getByLabelText(other).getAttribute('aria-invalid')).toBe('false');
    });

    it.each(['host_name_label', 'lobby_ai_name_label_2'])('rejects a malformed name in %s before creation', async label => {
      const create = vi.fn();
      vi.stubGlobal('fetch', create);
      render(<OnlineLobby onStartGame={vi.fn()} />);
      const field = screen.getByLabelText(label) as HTMLInputElement;
      fireEvent.change(field, { target: { value: 'A\ud83d' } });
      fireEvent.blur(field);
      expect(describedText(field)).toBe('player_name_malformed_error');
      fireEvent.click(screen.getByRole('button', { name: 'create_room_btn' }));
      expect(document.activeElement).toBe(field);
      expect(create).not.toHaveBeenCalled();
    });

    function renderGuest() {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
        ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true, takenNames: ['Host'],
      })));
      const urls: string[] = [];
      vi.stubGlobal('WebSocket', vi.fn(function (url: string) {
        urls.push(url);
        return { send: vi.fn(), close: vi.fn(), readyState: 0 };
      }));
      const invitation: OnlineParticipation = {
        version: 1, room: 'room-paste', slot: 1, token: 'guest-token', name: '', engaged: false, mode: 'guest', slots: [],
      };
      persistParticipation(invitation);
      render(<OnlineLobby
        initialRoomId="room-paste" initialSlot={1} initialToken="guest-token"
        initialParticipation={invitation} onStartGame={vi.fn()}
      />);
      return urls;
    }

    it('refuses a malformed guest name without saving it or opening a socket', async () => {
      const urls = renderGuest();
      await screen.findByText('lobby_weapons_standard');
      const field = screen.getByLabelText('join_name_label') as HTMLInputElement;
      fireEvent.change(field, { target: { value: 'A\ude00' } });
      fireEvent.submit(field.form!);
      expect(describedText(field)).toBe('player_name_malformed_error');
      expect(readParticipation()).toMatchObject({ name: '', engaged: false });
      expect(urls).toHaveLength(0);
    });

    it('joins with all 16 letters pasted after two spaces, submitted with Enter', async () => {
      const user = userEvent.setup();
      const urls = renderGuest();
      await screen.findByText('lobby_weapons_standard');
      const input = screen.getByLabelText('join_name_label') as HTMLInputElement;

      await pasteInto(user, input, `  ${SIXTEEN}`);
      expect(input.value).toBe(`  ${SIXTEEN}`);
      await user.keyboard('{Enter}');

      expect(urls).toHaveLength(1);
      expect(new URL(urls[0]).searchParams.get('name')).toBe(SIXTEEN);
      expect(readParticipation()).toMatchObject({ name: SIXTEEN, engaged: false });
    });

    it('refuses 17 pasted letters with the length message, without connecting or saving a shortened name', async () => {
      const user = userEvent.setup();
      const urls = renderGuest();
      await screen.findByText('lobby_weapons_standard');
      const input = screen.getByLabelText('join_name_label') as HTMLInputElement;

      await pasteInto(user, input, SEVENTEEN);
      expect(input.value).toBe(SEVENTEEN);
      await user.keyboard('{Enter}');

      expect(urls).toHaveLength(0);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(SEVENTEEN);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(describedText(input)).toBe('player_name_too_long_error');
      // The saved lobby never keeps a shortened version of the input.
      expect(readParticipation()).toMatchObject({ name: '', engaged: false });
    });

    it('keeps the guest name field focused until a pointer click on Join completes, and still validates on Tab', async () => {
      const user = userEvent.setup();
      const urls = renderGuest();
      await screen.findByText('lobby_weapons_standard');
      const field = screen.getByLabelText('join_name_label') as HTMLInputElement;
      const button = screen.getByRole('button', { name: 'join_room_btn' });
      const blur = vi.fn();
      field.addEventListener('blur', blur);
      await user.clear(field);

      await user.pointer({ target: button, keys: '[MouseLeft>]' });
      expect(document.activeElement).toBe(field);
      expect(field.getAttribute('aria-invalid')).toBe('false');
      expect(blur).not.toHaveBeenCalled();
      await user.pointer({ target: button, keys: '[/MouseLeft]' });
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(describedText(field)).toBe('player_name_empty_error');
      expect(urls).toHaveLength(0);

      await user.type(field, SEVENTEEN);
      expect(field.getAttribute('aria-invalid')).toBe('false');
      await user.tab();
      expect(blur).toHaveBeenCalledOnce();
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(describedText(field)).toBe('player_name_too_long_error');
    });

    it.each([true, false])('uses live feedback only when the invalid guest field keeps focus on Join (%s)', async (keepsFocus) => {
      const urls = renderGuest();
      await screen.findByText('lobby_weapons_standard');
      vi.useFakeTimers();
      const liveRegion = document.querySelector('[aria-live="polite"]')!;
      const field = screen.getByLabelText('join_name_label') as HTMLInputElement;
      const button = screen.getByRole('button', { name: 'join_room_btn' });
      act(() => field.focus());
      fireEvent.change(field, { target: { value: '' } });
      if (!keepsFocus) {
        fireEvent.blur(field);
        act(() => button.focus());
      }
      fireEvent.click(button);

      expect(urls).toHaveLength(0);
      expect(document.activeElement).toBe(field);
      expect(describedText(field)).toBe('player_name_empty_error');
      act(() => { vi.advanceTimersByTime(500); });
      expect(liveRegion.textContent).toBe(keepsFocus ? 'join_name_label : player_name_empty_error' : '');
    });
  });
});
