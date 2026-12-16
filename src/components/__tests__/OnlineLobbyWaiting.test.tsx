// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { OnlineLobbyWaiting, type OnlineLobbyWaitingProps } from '../OnlineLobbyWaiting';
import type { JoinedInfo, SlotUI } from '../onlineLobbyTypes';
import { VGA_PALETTE } from '../../types/game';

const translateCopyStatus = vi.hoisted(() => vi.fn((key: string) => key));

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'link_copied' || key === 'link_copy_failed') return translateCopyStatus(key);
      if (options) {
        if (options.num !== undefined) return `${key}_${options.num}`;
        if (options.profile !== undefined) return `${key}_${options.profile}`;
        if (options.joined !== undefined && options.total !== undefined) return `${key}_${options.joined}_${options.total}`;
      }
      return key;
    },
  }),
}));

describe('OnlineLobbyWaiting component', () => {
  const defaultSlotsInfo: SlotUI[] = [
    { slot: 0, type: 'human', url: 'https://tankwars.pages.dev/?room=TEST1&slot=0' },
    { slot: 1, type: 'human', url: 'https://tankwars.pages.dev/?room=TEST1&slot=1' },
    { slot: 2, type: 'ai', aiProfile: 'v4-smart', url: null },
  ];

  const defaultRoster: JoinedInfo[] = [
    { slot: 0, name: 'Alice', type: 'human' },
  ];

  let mockSetMyName: Mock<(name: string) => void>;
  let mockOnJoin: Mock<() => void>;
  let mockOnCopyLink: Mock<(url: string | null, slot: number) => void>;
  let mockOnDismissCopyFeedback: Mock<(slot: number) => void>;
  let mockOnLeaveRoom: Mock<() => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    translateCopyStatus.mockImplementation((key) => key);

    mockSetMyName = vi.fn();
    mockOnJoin = vi.fn();
    mockOnCopyLink = vi.fn();
    mockOnDismissCopyFeedback = vi.fn();
    mockOnLeaveRoom = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders room code when roomId is provided and connecting text when null', () => {
    const { rerender } = render(
      <OnlineLobbyWaiting
        view="waiting"
        roomId="ROOM-1234"
        numPlayers={3}
        myName="Alice"
        setMyName={mockSetMyName}
        slotsInfo={defaultSlotsInfo}
        roster={defaultRoster}
        isJoining={false}
        copyFeedback={{}}
        serverGameLive={false}
        connected={true}
        onJoin={mockOnJoin}
        onCopyLink={mockOnCopyLink}
        onDismissCopyFeedback={mockOnDismissCopyFeedback}
        onLeaveRoom={mockOnLeaveRoom}
      />
    );

    expect(screen.getByText('room_code_label: ROOM-1234')).toBeDefined();

    rerender(
      <OnlineLobbyWaiting
        view="waiting"
        roomId={null}
        numPlayers={3}
        myName="Alice"
        setMyName={mockSetMyName}
        slotsInfo={defaultSlotsInfo}
        roster={defaultRoster}
        isJoining={false}
        copyFeedback={{}}
        serverGameLive={false}
        connected={true}
        onJoin={mockOnJoin}
        onCopyLink={mockOnCopyLink}
        onDismissCopyFeedback={mockOnDismissCopyFeedback}
        onLeaveRoom={mockOnLeaveRoom}
      />
    );

    expect(screen.getByText('connecting')).toBeDefined();
  });

  it('renders joining view and handles name input & join button interactions', () => {
    const props: OnlineLobbyWaitingProps = {
      view: 'joining', roomId: 'ROOM-JOIN', numPlayers: 2, initialSlot: 1,
      roomSettings: { numPlayers: 2, freeWeapons: false, freeAdvisor: true },
      myName: 'Bob', setMyName: mockSetMyName, slotsInfo: [], roster: [],
      isJoining: false, copyFeedback: {}, serverGameLive: false, connected: false,
      onJoin: mockOnJoin, onCopyLink: mockOnCopyLink,
      onDismissCopyFeedback: mockOnDismissCopyFeedback, onLeaveRoom: mockOnLeaveRoom,
    };
    const { rerender } = render(<OnlineLobbyWaiting {...props} myName="" />);

    expect(screen.getByText('you_are_player_2')).toBeDefined();

    const input = screen.getByLabelText('join_name_label') as HTMLInputElement;
    // No maxlength: a browser would silently cut a pasted name before validation.
    expect(input.hasAttribute('maxlength')).toBe(false);
    expect(input.getAttribute('autocomplete')).toBe('nickname');
    expect(input.getAttribute('enterkeyhint')).toBe('done');

    // Type a name
    fireEvent.change(input, { target: { value: 'Bob Player' } });
    expect(mockSetMyName).toHaveBeenCalledWith('Bob Player');
    // A name longer than 16 characters reaches validation whole.
    fireEvent.change(input, { target: { value: '  ABCDEFGHIJKLMNOPQ' } });
    expect(mockSetMyName).toHaveBeenLastCalledWith('  ABCDEFGHIJKLMNOPQ');

    // An empty name is validated on submit (#491): the button stays available once settings are known.
    const joinBtn = screen.getByRole('button', { name: 'join_room_btn' });
    expect(joinBtn.hasAttribute('disabled')).toBe(false);
    expect(joinBtn.getAttribute('type')).toBe('submit');
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(input.hasAttribute('aria-describedby')).toBe(false);

    // A valid name alone cannot submit while the invitation is loading.
    rerender(<OnlineLobbyWaiting {...props} roomSettings={undefined} />);

    expect(joinBtn.hasAttribute('disabled')).toBe(true);
    fireEvent.submit(input.closest('form')!);
    expect(mockOnJoin).not.toHaveBeenCalled();

    rerender(<OnlineLobbyWaiting {...props} />);
    const activeJoinBtn = screen.getByRole('button', { name: 'join_room_btn' });
    expect(activeJoinBtn.hasAttribute('disabled')).toBe(false);

    fireEvent.submit(input.closest('form')!);
    expect(mockOnJoin).toHaveBeenCalledTimes(1);

    fireEvent.click(activeJoinBtn);
    expect(mockOnJoin).toHaveBeenCalledTimes(2);

    // When isJoining is true
    rerender(<OnlineLobbyWaiting {...props} isJoining />);

    expect(screen.getByRole('button', { name: 'joining' }).hasAttribute('disabled')).toBe(true);
  });

  it('renders waiting view with disambiguated slot links, external status regions, failure URL fallback, and localized AI indicators', () => {
    const { rerender } = render(
      <OnlineLobbyWaiting
        view="waiting"
        roomId="ROOM-WAIT"
        numPlayers={3}
        myName="Alice"
        setMyName={mockSetMyName}
        slotsInfo={defaultSlotsInfo}
        roster={defaultRoster}
        isJoining={false}
        copyFeedback={{ 1: { status: 'copied', appendAnnouncementSpace: false } }}
        serverGameLive={false}
        connected={true}
        onJoin={mockOnJoin}
        onCopyLink={mockOnCopyLink}
        onDismissCopyFeedback={mockOnDismissCopyFeedback}
        onLeaveRoom={mockOnLeaveRoom}
      />
    );

    expect(screen.getByRole('heading', { level: 2, name: 'room_created' })).toBeDefined();

    // Disambiguated Copy buttons and Open links per slot
    const copyBtn0 = screen.getByRole('button', { name: 'copy_link — slot_label_1' });
    const copyBtn1 = screen.getByRole('button', { name: 'copy_link — slot_label_2' });
    expect(copyBtn0).not.toBe(copyBtn1);
    expect(copyBtn1.hasAttribute('data-copied')).toBe(true);

    const openLink0 = screen.getByRole('link', { name: 'open_link — slot_label_1' });
    const openLink1 = screen.getByRole('link', { name: 'open_link — slot_label_2' });
    expect(openLink0).not.toBe(openLink1);

    // Status live region lives outside the button
    const statuses = screen.getAllByRole('status');
    expect(statuses.some((el) => el.textContent === 'link_copied' && !copyBtn1.contains(el))).toBe(true);

    // Click copy link for Slot 0
    fireEvent.click(copyBtn0);
    expect(mockOnCopyLink).toHaveBeenCalledWith(defaultSlotsInfo[0].url, 0);

    // Localized role and AI slot indicator (no hardcoded French)
    expect(screen.getByText(/slot_label_2 — controller_human/)).toBeDefined();
    expect(screen.getByText(/slot_label_3 — slot_ai_expert/)).toBeDefined();
    expect(screen.getByText('lobby_ai_no_link')).toBeDefined();

    // Copy failure shows external status and non-blocking selectable fallback URL
    rerender(
      <OnlineLobbyWaiting
        view="waiting"
        roomId="ROOM-WAIT"
        numPlayers={3}
        myName="Alice"
        setMyName={mockSetMyName}
        slotsInfo={defaultSlotsInfo}
        roster={defaultRoster}
        isJoining={false}
        copyFeedback={{ 1: { status: 'failed', appendAnnouncementSpace: false } }}
        serverGameLive={false}
        connected={true}
        onJoin={mockOnJoin}
        onCopyLink={mockOnCopyLink}
        onDismissCopyFeedback={mockOnDismissCopyFeedback}
        onLeaveRoom={mockOnLeaveRoom}
      />
    );
    expect(screen.getByRole('button', { name: 'copy_link — slot_label_2' }).hasAttribute('data-failed')).toBe(true);
    expect(screen.getAllByRole('status').some((el) => el.textContent === 'link_copy_failed')).toBe(true);
    const fallbackInput = screen.getByRole('textbox', { name: 'invite_url_label_2' }) as HTMLInputElement;
    expect(fallbackInput.readOnly).toBe(true);
    expect(fallbackInput.value).toBe(defaultSlotsInfo[1].url);

    const closeFallbackBtn = screen.getByRole('button', { name: 'copy_fallback_close — slot_label_2' });
    fireEvent.click(closeFallbackBtn);
    expect(mockOnDismissCopyFeedback).toHaveBeenCalledWith(1);
    expect(document.activeElement).toBe(copyBtn1);
  });

  it.each(['fallback field', 'fallback close button', 'another invitation'] as const)(
    'preserves a usable focus target after a successful retry from %s',
    (focusedControl) => {
      const props = {
        view: 'waiting', roomId: 'ROOM-WAIT', numPlayers: 3,
        myName: 'Alice', setMyName: mockSetMyName,
        slotsInfo: defaultSlotsInfo, roster: defaultRoster,
        isJoining: false, serverGameLive: false, connected: true,
        onJoin: mockOnJoin, onCopyLink: mockOnCopyLink,
        onDismissCopyFeedback: mockOnDismissCopyFeedback, onLeaveRoom: mockOnLeaveRoom,
      } satisfies Omit<OnlineLobbyWaitingProps, 'copyFeedback'>;
      const renderLobby = (copyFeedback: OnlineLobbyWaitingProps['copyFeedback']) => (
        <StrictMode>
          <OnlineLobbyWaiting {...props} copyFeedback={copyFeedback} />
        </StrictMode>
      );
      const { rerender } = render(renderLobby({ 1: { status: 'failed', appendAnnouncementSpace: false } }));
      const field = screen.getByRole('textbox', { name: 'invite_url_label_2' });
      const close = screen.getByRole('button', { name: 'copy_fallback_close — slot_label_2' });
      const otherCopy = screen.getByRole('button', { name: 'copy_link — slot_label_1' });
      const retry = screen.getByRole('button', { name: 'copy_link — slot_label_2' });
      const controls = { 'fallback field': field, 'fallback close button': close, 'another invitation': otherCopy };
      fireEvent.click(retry);
      controls[focusedControl].focus();

      rerender(renderLobby({ 1: { status: 'copied', appendAnnouncementSpace: false } }));

      expect(screen.queryByRole('textbox', { name: 'invite_url_label_2' })).toBeNull();
      expect(document.activeElement).toBe(focusedControl === 'another invitation' ? otherCopy : retry);
    },
  );

  it('retranslates a persistent copy failure in the existing status region', () => {
    const props = {
      view: 'waiting', roomId: 'ROOM-WAIT', numPlayers: 3,
      myName: 'Alice', setMyName: mockSetMyName,
      slotsInfo: defaultSlotsInfo, roster: defaultRoster,
      isJoining: false, serverGameLive: false, connected: true,
      onJoin: mockOnJoin, onCopyLink: mockOnCopyLink,
      onDismissCopyFeedback: mockOnDismissCopyFeedback, onLeaveRoom: mockOnLeaveRoom,
      copyFeedback: { 1: { status: 'failed', appendAnnouncementSpace: true } },
    } satisfies OnlineLobbyWaitingProps;
    translateCopyStatus.mockReturnValue('Copie impossible');
    const { rerender } = render(<OnlineLobbyWaiting {...props} />);
    const [, status] = screen.getAllByRole('status', { name: '' });
    const field = screen.getByRole('textbox', { name: 'invite_url_label_2' });
    field.focus();
    expect(status.textContent).toBe('Copie impossible\u00A0');

    translateCopyStatus.mockReturnValue('Could not copy');
    rerender(<OnlineLobbyWaiting {...props} />);

    expect(screen.getAllByRole('status', { name: '' })[1]).toBe(status);
    expect(status.textContent).toBe('Could not copy\u00A0');
    expect(document.activeElement).toBe(field);
  });

  it('keeps the guest preview until the live roster provides the assigned color', () => {
    const props: OnlineLobbyWaitingProps = {
      view: 'joining', roomId: 'ROOM-1234', numPlayers: 3,
      invitationColor: VGA_PALETTE.VOLT_PURPLE, initialSlot: 1,
      myName: 'Guest', setMyName: mockSetMyName, slotsInfo: [], roster: [],
      isJoining: false, copyFeedback: {}, serverGameLive: false, connected: false,
      onJoin: mockOnJoin, onCopyLink: mockOnCopyLink, onDismissCopyFeedback: mockOnDismissCopyFeedback,
      onLeaveRoom: mockOnLeaveRoom,
    };
    const { rerender } = render(<OnlineLobbyWaiting {...props} />);
    expect(screen.getByText('tank_color_volt_purple').querySelector('canvas')).toBeTruthy();
    rerender(<OnlineLobbyWaiting {...props} view="waiting" />);
    expect(screen.getByText('tank_color_volt_purple').querySelector('canvas')).toBeTruthy();
    rerender(<OnlineLobbyWaiting {...props} view="waiting" connected
      roster={[{ slot: 1, name: 'Guest', type: 'human', color: VGA_PALETTE.FLUO_ORANGE }]} />);
    expect(screen.queryByText('tank_color_volt_purple')).toBeNull();
    expect(within(screen.getByRole('listitem')).getByText('tank_color_neon_orange')).toBeTruthy();
  });

  it('uses live colors by seat in both the restored invitations and the out-of-order roster', () => {
    render(<OnlineLobbyWaiting view="waiting" roomId="ROOM-1234" numPlayers={3}
      myName="Alice" setMyName={mockSetMyName} isJoining={false} connected serverGameLive={false}
      slotsInfo={[
        { ...defaultSlotsInfo[0], color: VGA_PALETTE.BLUE },
        { ...defaultSlotsInfo[1], color: VGA_PALETTE.RED },
        { ...defaultSlotsInfo[2], color: VGA_PALETTE.ELECTRIC_CYAN },
      ]}
      slotColors={[VGA_PALETTE.CYBER_YELLOW, VGA_PALETTE.FLUO_ORANGE, VGA_PALETTE.NEON_PINK]}
      roster={[
        { slot: 2, name: 'AI', type: 'ai', color: VGA_PALETTE.NEON_PINK },
        { slot: 0, name: 'Alice', type: 'human', color: VGA_PALETTE.CYBER_YELLOW },
      ]}
      copyFeedback={{}} onJoin={mockOnJoin} onCopyLink={mockOnCopyLink}
      onDismissCopyFeedback={mockOnDismissCopyFeedback} onLeaveRoom={mockOnLeaveRoom}
    />);
    const [invitations, roster] = screen.getAllByRole('list');
    expect(within(invitations).getAllByRole('listitem').map((row) => row.querySelector('.lobby-tank-color')?.textContent))
      .toEqual(['tank_color_cyber_yellow', 'tank_color_neon_orange', 'tank_color_neon_pink']);
    expect(within(roster).getAllByRole('listitem').map((row) => row.querySelector('.lobby-tank-color')?.textContent))
      .toEqual(['tank_color_neon_pink', 'tank_color_cyber_yellow']);
    expect(screen.queryByText('tank_color_blue')).toBeNull();
  });

  it('renders live roster with connected count and server live message', () => {
    const fullRoster: JoinedInfo[] = [
      { slot: 0, name: 'Alice', type: 'human' },
      { slot: 1, name: 'Bob', type: 'human' },
      { slot: 2, name: 'CPU Smart', type: 'ai' },
    ];

    render(
      <OnlineLobbyWaiting
        view="waiting"
        roomId="ROOM-FULL"
        numPlayers={3}
        myName="Alice"
        setMyName={mockSetMyName}
        slotsInfo={defaultSlotsInfo}
        roster={fullRoster}
        isJoining={false}
        copyFeedback={{}}
        serverGameLive={true}
        connected={true}
        onJoin={mockOnJoin}
        onCopyLink={mockOnCopyLink}
        onDismissCopyFeedback={mockOnDismissCopyFeedback}
        onLeaveRoom={mockOnLeaveRoom}
      />
    );

    expect(screen.getByText(/players_connected_3_3/i)).toBeDefined();
    const liveRoster = screen.getByRole('heading', { name: /players_connected_3_3/ }).nextElementSibling as HTMLElement;
    expect(within(liveRoster).getAllByRole('listitem').map((row) => row.textContent?.trim()))
      .toEqual(['slot_label_1 : Alice', 'slot_label_2 : Bob', 'slot_label_3 : CPU Smart (slot_status_ai)']);

    // Server game live indicator
    expect(screen.getByText('all_ready_auto_start')).toBeDefined();
  });

  it('handles leave room button and displays connected indicator', () => {
    render(
      <OnlineLobbyWaiting
        view="waiting"
        roomId="ROOM-LEAVE"
        numPlayers={2}
        myName="Alice"
        setMyName={mockSetMyName}
        slotsInfo={defaultSlotsInfo}
        roster={defaultRoster}
        isJoining={false}
        copyFeedback={{}}
        serverGameLive={false}
        connected={true}
        onJoin={mockOnJoin}
        onCopyLink={mockOnCopyLink}
        onDismissCopyFeedback={mockOnDismissCopyFeedback}
        onLeaveRoom={mockOnLeaveRoom}
      />
    );

    const leaveBtn = screen.getByRole('button', { name: 'leave_room' });
    fireEvent.click(leaveBtn);
    expect(mockOnLeaveRoom).toHaveBeenCalledTimes(1);

    expect(screen.getByText('lobby_connected')).toBeDefined();
    expect(document.querySelector('[aria-hidden="true"]')?.textContent).toContain('●');
  });

  it('falls back to lobby_slot_ai instead of resolving inherited Object.prototype keys for unknown AI profiles', () => {
    const unexpectedProfileSlots: SlotUI[] = [
      { slot: 0, type: 'human', url: 'https://tankwars.pages.dev/?room=TEST1&slot=0' },
      { slot: 1, type: 'ai', aiProfile: 'constructor', url: null },
      { slot: 2, type: 'ai', aiProfile: 'toString', url: null },
    ];

    render(
      <OnlineLobbyWaiting
        view="waiting"
        roomId="ROOM-PROTO"
        numPlayers={3}
        myName="Alice"
        setMyName={mockSetMyName}
        slotsInfo={unexpectedProfileSlots}
        roster={defaultRoster}
        isJoining={false}
        copyFeedback={{}}
        serverGameLive={false}
        connected={true}
        onJoin={mockOnJoin}
        onCopyLink={mockOnCopyLink}
        onDismissCopyFeedback={mockOnDismissCopyFeedback}
        onLeaveRoom={mockOnLeaveRoom}
      />
    );

    expect(screen.getByText(/slot_label_2 — lobby_slot_ai_constructor/)).toBeDefined();
    expect(screen.getByText(/slot_label_3 — lobby_slot_ai_toString/)).toBeDefined();
  });

  describe('names (#491)', () => {
    const joining: OnlineLobbyWaitingProps = {
      view: 'joining', roomId: 'ROOM-NAMES', numPlayers: 3, initialSlot: 1,
      roomSettings: { numPlayers: 3, freeWeapons: false, freeAdvisor: true },
      myName: 'Bob', setMyName: vi.fn(), slotsInfo: [], roster: [],
      isJoining: false, copyFeedback: {}, serverGameLive: false, connected: false,
      onJoin: vi.fn(), onCopyLink: vi.fn(), onDismissCopyFeedback: vi.fn(), onLeaveRoom: vi.fn(),
    };

    it('shows a reserved name read-only and lets the guest confirm it', () => {
      const onJoin = vi.fn();
      render(<OnlineLobbyWaiting {...joining} myName="Bob" reservedName="Bob" onJoin={onJoin} />);
      const input = screen.getByLabelText('join_name_label') as HTMLInputElement;
      expect(input.readOnly).toBe(true);
      expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe('join_name_reserved_hint');
      fireEvent.click(screen.getByRole('button', { name: 'join_room_btn' }));
      expect(onJoin).toHaveBeenCalledOnce();
    });

    it.each([
      [{ kind: 'EMPTY' } as const, 'player_name_empty_error'],
      [{ kind: 'TOO_LONG' } as const, 'player_name_too_long_error'],
      [{ kind: 'TAKEN', name: 'Alice' } as const, 'join_name_taken_error'],
      [{ kind: 'REJECTED', reason: 'DUPLICATE', name: 'Alice' } as const, 'join_name_rejected_duplicate'],
      [{ kind: 'REJECTED', reason: 'TOO_LONG', name: 'X'.repeat(17) } as const, 'join_name_rejected_invalid'],
      [{ kind: 'REJECTED', reason: 'EMPTY', name: '' } as const, 'join_name_rejected_empty'],
    ])('ties the %j error to the name field', (error, message) => {
      const onBlur = vi.fn();
      render(<OnlineLobbyWaiting {...joining} joinNameError={error} onMyNameBlur={onBlur} />);
      const input = screen.getByLabelText('join_name_label');
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(message);
      fireEvent.blur(input);
      expect(onBlur).toHaveBeenCalledOnce();
    });

    it('lists reserved names per seat, marks the real host seat and separates AI profile from tank name', () => {
      const slotsInfo: SlotUI[] = [
        { slot: 0, type: 'ai', aiProfile: 'v4-smart', url: null },
        { slot: 1, type: 'human', url: 'https://tankwars.pages.dev/?room=R&slot=1' },
        { slot: 2, type: 'human', url: 'https://tankwars.pages.dev/?room=R&slot=2' },
      ];
      render(
        <OnlineLobbyWaiting
          {...joining}
          view="waiting"
          slotsInfo={slotsInfo}
          slotNames={['Robo', 'Alice', 'Bob']}
          roster={[
            { slot: 1, type: 'human', name: 'Alice' },
            { slot: 0, type: 'ai', name: 'Robo', aiProfile: 'v4-smart' },
          ]}
        />,
      );
      const invitations = within(screen.getByRole('heading', { name: 'room_created' }).parentElement!).getAllByRole('listitem')
        .map((row) => row.querySelector('.lobby-wait-slot-label')?.textContent);
      // Bob reserved seat 3 then left: his name stays shown, his presence does not.
      expect(invitations).toEqual([
        'slot_label_1 — slot_ai_expert : Robo',
        'slot_label_2 — your_slot : Alice',
        'slot_label_3 — controller_human : Bob',
      ]);
      const live = screen.getByRole('heading', { name: /players_connected_2_3/ }).nextElementSibling as HTMLElement;
      expect(within(live).getAllByRole('listitem').map((row) => row.textContent?.trim()))
        .toEqual(['slot_label_2 : Alice', 'slot_label_1 : Robo (slot_ai_expert)']);
    });

    it('preserves the spaces distinguishing two names in invitations and the live roster', () => {
      const names = ['Bob Lee', 'Bob   Lee'];
      const { container } = render(
        <>
          <style>{readFileSync(resolve(__dirname, '../../App.css'), 'utf8')}</style>
          <OnlineLobbyWaiting
            {...joining} view="waiting" slotsInfo={defaultSlotsInfo} slotNames={[...names, null]}
            roster={names.map((name, slot) => ({ slot, type: 'human', name }))}
          />
        </>,
      );
      for (const selector of ['.lobby-wait-slot-label bdi', '.lobby-roster bdi']) {
        const labels = Array.from(container.querySelectorAll(selector));
        expect(labels.map((label) => label.textContent)).toEqual(names);
        for (const label of labels) expect(getComputedStyle(label).whiteSpace).toBe('pre-wrap');
      }
    });

    it('shows the names reserved at creation before the first roster update', () => {
      const slotsInfo: SlotUI[] = [
        { slot: 0, type: 'ai', aiProfile: 'v4-smart', url: null, name: 'Robo' },
        { slot: 1, type: 'human', url: 'https://tankwars.pages.dev/?room=R&slot=1', name: 'Alice' },
        { slot: 2, type: 'human', url: 'https://tankwars.pages.dev/?room=R&slot=2' },
      ];
      const { rerender } = render(<OnlineLobbyWaiting {...joining} view="waiting" slotsInfo={slotsInfo} />);
      const labels = () => within(screen.getByRole('heading', { name: 'room_created' }).parentElement!)
        .getAllByRole('listitem').map((row) => row.querySelector('.lobby-wait-slot-label')?.textContent);
      expect(labels()).toEqual([
        'slot_label_1 — slot_ai_expert : Robo',
        'slot_label_2 — your_slot : Alice',
        'slot_label_3 — controller_human',
      ]);
      // The room's names, once received, take over.
      rerender(<OnlineLobbyWaiting {...joining} view="waiting" slotsInfo={slotsInfo} slotNames={['Robo', 'Alice', 'Bob']} />);
      expect(labels()?.[2]).toBe('slot_label_3 — controller_human : Bob');
    });
  });
});
