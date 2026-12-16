// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { StrictMode } from 'react';
import { persistParticipation, readOnlineEntry, readParticipation, type OnlineParticipation } from '../../utils/onlineParticipation';
import { makeOnlineTank, makePlayer, makeRoundMap } from '../../game/__tests__/helpers';
import { ONLINE_PROTOCOL_VERSION } from '../../game/online/protocol';
import { useOnlineLobby } from '../useOnlineLobby';
import type { CreateRoomResponse } from '../../types/room';
import { VGA_PALETTE } from '../../types/game';

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('useOnlineLobby', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true, takenNames: [] }),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('initializes in create mode with 2 slots by default', () => {
    const onStartGame = vi.fn();
    const onExitToLocalMenu = vi.fn();

    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame,
        onExitToLocalMenu,
      })
    );

    expect(result.current.view).toBe('create');
    expect(result.current.numPlayers).toBe(2);
    expect(result.current.slotConfigs.length).toBe(2);
    expect(result.current.slotConfigs[0].type).toBe('human');
    expect(result.current.slotConfigs[1].type).toBe('ai');
    expect(result.current.canCreate).toBe(true);
    expect(result.current.freeWeapons).toBe(false);
  });

  it('restores an engaged host and reads the current settings from the room roster', async () => {
    const session: OnlineParticipation = { version: 1, room: 'synthetic-room', slot: 0,
      token: 'synthetic-token', name: 'Host', engaged: true, mode: 'host', slots: [
        { slot: 0, type: 'human', name: 'Host', url: 'http://localhost/?room=synthetic-room&slot=0&token=synthetic-token' },
        { slot: 1, type: 'human', url: 'http://localhost/?room=synthetic-room&slot=1&token=synthetic-guest' },
      ] };
    const socket = { close: vi.fn(), send: vi.fn(), readyState: 0,
      onopen: null, onmessage: null as ((ev: { data: string }) => void) | null, onclose: null, onerror: null };
    const construct = vi.fn(function () { return socket; });
    vi.stubGlobal('WebSocket', construct);
    const fetchSpy = vi.spyOn(global, 'fetch');
    const { result, unmount } = renderHook(() => useOnlineLobby({ initialRoomId: session.room,
      initialSlot: session.slot, initialToken: session.token, initialParticipation: session,
      onStartGame: vi.fn() }), { wrapper: StrictMode });
    await act(async () => {});
    expect(construct).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.current.slotsInfo).toEqual(session.slots);
    expect(result.current.myName).toBe('Host');
    expect(result.current.view).toBe('waiting');
    expect(result.current.roomSettings).toBeUndefined();

    act(() => {
      socket.onmessage?.({ data: JSON.stringify({
        type: 'ROSTER_UPDATE',
        numPlayers: 2,
        freeWeapons: true,
        freeAdvisor: true,
        roster: [{ slot: 0, type: 'human', name: 'Host' }],
      }) });
    });
    expect(result.current.roomSettings).toEqual({ numPlayers: 2, freeWeapons: true, freeAdvisor: true });
    unmount();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.onclose).toBeNull();
    vi.unstubAllGlobals();
  });

  it('keeps roomSettings loading in waiting view when restored without initialToken', async () => {
    const session: OnlineParticipation = { version: 1, room: 'synthetic-room', slot: 0,
      token: 'synthetic-token', name: 'Host', engaged: true, mode: 'host', slots: [
        { slot: 0, type: 'human', url: 'http://localhost/?room=synthetic-room&slot=0&token=synthetic-token' },
        { slot: 1, type: 'human', url: 'http://localhost/?room=synthetic-room&slot=1&token=synthetic-guest' },
      ] };
    const socket = { close: vi.fn(), send: vi.fn(), readyState: 0,
      onopen: null, onmessage: null as ((ev: { data: string }) => void) | null, onclose: null, onerror: null };
    vi.stubGlobal('WebSocket', vi.fn(function () { return socket; }));
    const { result } = renderHook(() => useOnlineLobby({
      initialRoomId: session.room,
      initialSlot: session.slot,
      initialParticipation: session,
      onStartGame: vi.fn(),
    }));
    await act(async () => {});
    expect(result.current.view).toBe('waiting');
    expect(result.current.roomSettings).toBeUndefined();

    act(() => {
      socket.onmessage?.({ data: JSON.stringify({
        type: 'ROSTER_UPDATE',
        numPlayers: 2,
        freeWeapons: false,
        freeAdvisor: true,
        roster: [{ slot: 0, type: 'human', name: 'Host' }],
      }) });
    });
    expect(result.current.roomSettings).toEqual({ numPlayers: 2, freeWeapons: false, freeAdvisor: true });
    vi.unstubAllGlobals();
  });

  it('keeps a pending invitation lookup alive on premature join and cancels it on unmount', async () => {
    vi.useFakeTimers();
    const lookup = vi.fn().mockReturnValue(new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', lookup);
    const connect = vi.fn();
    vi.stubGlobal('WebSocket', connect);

    const { result, unmount } = renderHook(() => useOnlineLobby({
      initialRoomId: 'room-test',
      initialSlot: 1,
      initialToken: 'guest-token',
      onStartGame: vi.fn(),
    }), { wrapper: StrictMode });
    await act(async () => {});
    expect(lookup).toHaveBeenCalledOnce();
    const signal = lookup.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    expect(connect).not.toHaveBeenCalled();

    act(() => result.current.setMyName('Guest'));
    await act(async () => result.current.handleJoin());

    expect(signal.aborted).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(result.current.view).toBe('joining');
    unmount();
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains loaded invitation settings across the joining to waiting transition before ROSTER_UPDATE arrives', async () => {
    vi.useFakeTimers();
    const invitedSettings = {
      ok: true, numPlayers: 4 as const, freeWeapons: true, freeAdvisor: true, color: VGA_PALETTE.VOLT_PURPLE,
      takenNames: ['Host', 'Simple'],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => invitedSettings,
    }));
    const socket = { close: vi.fn(), send: vi.fn(), readyState: 0,
      onopen: null, onmessage: null as ((ev: { data: string }) => void) | null, onclose: null, onerror: null };
    vi.stubGlobal('WebSocket', vi.fn(function () { return socket; }));

    const { result } = renderHook(() => useOnlineLobby({
      initialRoomId: 'room-test',
      initialSlot: 1,
      initialToken: 'guest-token',
      onStartGame: vi.fn(),
    }));
    await act(async () => {});
    expect(result.current.view).toBe('joining');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(result.current.roomSettings).toMatchObject({ numPlayers: 4, freeWeapons: true, freeAdvisor: true });
    expect(result.current.invitationColor).toBe(VGA_PALETTE.VOLT_PURPLE);

    act(() => result.current.setMyName('Guest'));
    await act(async () => result.current.handleJoin());

    expect(result.current.view).toBe('waiting');
    expect(result.current.roomSettings).toMatchObject({ numPlayers: 4, freeWeapons: true, freeAdvisor: true });
    expect(result.current.invitationColor).toBe(VGA_PALETTE.VOLT_PURPLE);

    act(() => {
      socket.onmessage?.({ data: JSON.stringify({
        type: 'ROSTER_UPDATE',
        roster: [{ slot: 1, type: 'human', name: 'Guest' }],
        numPlayers: 3,
        freeWeapons: false,
        freeAdvisor: false,
      }) });
    });
    expect(result.current.roomSettings).toEqual({ numPlayers: 3, freeWeapons: false, freeAdvisor: false });
  });

  it('marks invitation settings unavailable immediately when token is missing', async () => {
    const lookup = vi.fn();
    vi.stubGlobal('fetch', lookup);
    const { result } = renderHook(() => useOnlineLobby({
      initialRoomId: 'room-test',
      initialSlot: 1,
      onStartGame: vi.fn(),
    }));
    await act(async () => {});
    expect(result.current.view).toBe('joining');
    expect(result.current.roomSettings).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('updates slot configs when changing number of players', () => {
    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
      })
    );

    const { BLUE, RED, ELECTRIC_CYAN, FLASH_GREEN, NEON_PINK } = VGA_PALETTE;
    const colors = () => result.current.slotConfigs.map((slot) => slot.color);
    expect(colors()).toEqual([BLUE, RED]);
    act(() => result.current.updateSlot(0, { color: NEON_PINK }));
    act(() => result.current.updateSlot(0, { color: undefined as unknown as typeof NEON_PINK }));
    act(() => result.current.updateSlot(1, { color: NEON_PINK }));
    act(() => result.current.changeNumPlayers(4));
    expect(result.current.numPlayers).toBe(4);
    expect(colors()).toEqual([NEON_PINK, RED, BLUE, ELECTRIC_CYAN]);
    act(() => result.current.updateSlot(3, { color: FLASH_GREEN }));
    act(() => result.current.changeNumPlayers(3));
    expect(colors()).toEqual([NEON_PINK, RED, BLUE]);
    act(() => result.current.changeNumPlayers(2));
    expect(colors()).toEqual([NEON_PINK, RED]);
    act(() => result.current.changeNumPlayers(4));
    expect(colors()).toEqual([NEON_PINK, RED, BLUE, ELECTRIC_CYAN]);
    act(() => result.current.changeNumPlayers(2));
    // A color change batched in the same event survives the new seat count.
    act(() => {
      result.current.updateSlot(1, { color: FLASH_GREEN });
      result.current.changeNumPlayers(3);
    });
    expect(colors()).toEqual([NEON_PINK, FLASH_GREEN, BLUE]);
  });

  it('updates slot type and profile with changeSlotController', () => {
    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
      })
    );

    act(() => {
      result.current.changeSlotController(1, 'human');
    });

    expect(result.current.slotConfigs[1].type).toBe('human');
    expect(result.current.slotConfigs[1].aiProfile).toBeUndefined();
    expect(result.current.slotConfigs[1].name).toBeUndefined();

    act(() => {
      result.current.changeSlotController(1, 'v3-sniper');
    });

    expect(result.current.slotConfigs[1].type).toBe('ai');
    expect(result.current.slotConfigs[1].aiProfile).toBe('v3-sniper');
    expect(result.current.slotConfigs[1].name).toBe('ai_name_sniper');
    expect(result.current.slotConfigs[1].color).toBe(VGA_PALETTE.RED);
  });

  it('retains the configuration after HTTP 400 and creates the room on retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const mockResponse: CreateRoomResponse = {
      ok: true,
      roomId: 'room-xyz',
      numPlayers: 2,
      freeWeapons: true,
      freeAdvisor: true,
      slots: [
        { slot: 0, type: 'human', color: VGA_PALETTE.VOLT_PURPLE, name: 'Host',
          url: 'http://localhost/?room=room-xyz&slot=0&token=TOK0' },
        { slot: 1, type: 'human', color: VGA_PALETTE.RED, url: 'http://localhost/?room=room-xyz&slot=1&token=TOK1' },
      ],
    };

    global.fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 400 }).mockResolvedValue({
      ok: true,
      json: async () => mockResponse,
    });

    // Mock WebSocket to prevent actual network attempt
    const mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    const wsConstructor = vi.fn().mockImplementation(function () {
      return mockWs;
    }) as unknown as typeof WebSocket;
    global.WebSocket = wsConstructor;

    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
      })
    );

    act(() => {
      result.current.setFreeAdvisorPreference(false);
      result.current.setFreeWeapons(true);
      result.current.updateSlot(0, { color: VGA_PALETTE.VOLT_PURPLE });
      result.current.changeSlotController(1, 'human');
      result.current.setHostName(' Host ');
    });

    await act(async () => {
      await result.current.handleCreateRoom();
    });

    expect(result.current.error).toBe('room_error_invalid_configuration');
    expect(result.current.view).toBe('create');
    expect(result.current.slotConfigs.map(({ color }) => color)).toEqual([VGA_PALETTE.VOLT_PURPLE, VGA_PALETTE.RED]);
    expect(wsConstructor).not.toHaveBeenCalled();
    await act(async () => result.current.handleCreateRoom());
    expect(result.current.error).toBeNull();
    expect(vi.mocked(fetch).mock.calls[1]?.[1]?.body).toBe(vi.mocked(fetch).mock.calls[0]?.[1]?.body);
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.body).toContain('"color":"#B300FF"');
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.body).toContain('"freeWeapons":true');
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.body).toContain('"freeAdvisor":true');
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body)).slots).toEqual([
      { type: 'human', color: VGA_PALETTE.VOLT_PURPLE, name: 'Host' },
      { type: 'human', color: VGA_PALETTE.RED },
    ]);
    expect(result.current.roomSettings).toEqual({ numPlayers: 2, freeWeapons: true, freeAdvisor: true });
    expect(result.current.view).toBe('waiting');
    expect(result.current.roomId).toBe('room-xyz');
    expect(result.current.slotsInfo.length).toBe(2);
    expect(readParticipation()).toMatchObject({ mode: 'host', engaged: true, room: 'room-xyz', slots: mockResponse.slots });
  });

  it('does not reconnect if websocket is closed with superseded code 4001 or replaced reason', async () => {
    vi.useFakeTimers();
    const mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: { data: string }) => void) | null,
      onerror: null as (() => void) | null,
      onclose: null as ((ev: unknown) => void) | null,
    };
    const wsConstructor = vi.fn().mockImplementation(function () {
      return mockWs;
    }) as unknown as typeof WebSocket;
    global.WebSocket = wsConstructor;

    const { result } = renderHook(() =>
      useOnlineLobby({
        initialRoomId: 'room-123',
        initialSlot: 0,
        initialToken: 'TOK0',
        onStartGame: vi.fn(),
      })
    );

    await act(async () => {
      result.current.setMyName('Player 1');
    });

    await act(async () => {
      await result.current.handleJoin();
    });

    expect(wsConstructor).toHaveBeenCalledTimes(1);

    // Simulate WebSocket closing because it was replaced by another connection
    act(() => {
      if (mockWs.onclose) {
        mockWs.onclose({ code: 4001, reason: 'replaced by new connection for same slot' });
      }
    });

    // Fast-forward timers
    act(() => {
      vi.advanceTimersByTime(5000);
    });

    // Should NOT have attempted any reconnect
    expect(wsConstructor).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('handles create room failure with missing error text', async () => {
    // Suppress console.error
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: vi.fn().mockRejectedValue(new Error('Network error reading text')),
    });

    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
      })
    );

    await act(async () => {
      await result.current.handleCreateRoom();
    });

    expect(result.current.error).toBe('room_error_generic');
    expect(consoleSpy).toHaveBeenCalledWith('[OnlineLobby] Create room failed with status', 500);

    consoleSpy.mockRestore();
  });

  it('cleans up WebSocket and timers on unmount', async () => {
    const mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: { data: string }) => void) | null,
      onerror: null as (() => void) | null,
      onclose: null as ((ev: unknown) => void) | null,
    };
    const wsConstructor = vi.fn().mockImplementation(function () {
      return mockWs;
    }) as unknown as typeof WebSocket;
    global.WebSocket = wsConstructor;

    const { result, unmount } = renderHook(() =>
      useOnlineLobby({
        initialRoomId: 'room-cleanup-123',
        initialSlot: 0,
        initialToken: 'TOK_CLEANUP',
        onStartGame: vi.fn(),
      })
    );

    await act(async () => {
      // 16 characters at most: a longer name is refused, no longer silently shortened (#491).
      result.current.setMyName('Leaving Player');
    });

    await act(async () => {
      await result.current.handleJoin();
    });

    expect(wsConstructor).toHaveBeenCalledTimes(1);

    // Unmount the hook
    unmount();

    // WebSocket close must have been called on unmount
    expect(mockWs.close).toHaveBeenCalled();
  });

  it('announces copy success without prompt, deduplicates repeated messages, cancels prior timer, and clears on unmount', async () => {
    vi.useFakeTimers();
    const promptSpy = vi.fn();
    vi.stubGlobal('prompt', promptSpy);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { result, unmount } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
      })
    );

    await act(async () => {
      await result.current.copyLink('https://tankwars.pages.dev/?room=R1&slot=1&token=T1', 1);
    });

    expect(writeText).toHaveBeenCalledWith('https://tankwars.pages.dev/?room=R1&slot=1&token=T1');
    expect(promptSpy).not.toHaveBeenCalled();
    expect(result.current.copyFeedback[1]).toEqual({ status: 'copied', appendAnnouncementSpace: false });

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(result.current.copyFeedback[1]).toBeDefined();

    // Repeat click before expiry cancels prior timer and appends \u00A0 for VoiceOver
    await act(async () => {
      await result.current.copyLink('https://tankwars.pages.dev/?room=R1&slot=1&token=T1', 1);
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'copied', appendAnnouncementSpace: true });

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.copyFeedback[1]).toBeDefined();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.copyFeedback[1]).toBeUndefined();

    // Unmount with an active timer cleans up cleanly
    await act(async () => {
      await result.current.copyLink('https://tankwars.pages.dev/?room=R1&slot=1&token=T1', 1);
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('keeps copy failure feedback until dismissed, overwritten by success, or leaving the room', async () => {
    vi.useFakeTimers();
    const promptSpy = vi.fn();
    vi.stubGlobal('prompt', promptSpy);
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const onExitToLocalMenu = vi.fn();

    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
        onExitToLocalMenu,
      })
    );

    await act(async () => {
      await result.current.copyLink('https://tankwars.pages.dev/?room=R1&slot=1&token=T1', 1);
    });

    expect(promptSpy).not.toHaveBeenCalled();
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: false });

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: false });

    // Explicit dismiss clears failure immediately
    act(() => {
      result.current.dismissCopyFeedback(1);
    });
    expect(result.current.copyFeedback[1]).toBeUndefined();

    // Retry failing then succeeding replaces failure and auto-clears after 2000ms
    await act(async () => {
      await result.current.copyLink('https://tankwars.pages.dev/?room=R1&slot=1&token=T1', 1);
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: true });

    writeText.mockResolvedValueOnce(undefined);
    await act(async () => {
      await result.current.copyLink('https://tankwars.pages.dev/?room=R1&slot=1&token=T1', 1);
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'copied', appendAnnouncementSpace: false });

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.copyFeedback[1]).toBeUndefined();

    // Leaving room clears failure state and timers
    await act(async () => {
      await result.current.copyLink('https://tankwars.pages.dev/?room=R1&slot=1&token=T1', 1);
    });
    expect(result.current.copyFeedback[1]?.status).toBe('failed');
    act(() => {
      result.current.leaveRoom();
    });
    expect(result.current.copyFeedback).toEqual({});
    expect(onExitToLocalMenu).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('prevents stale overlapping copy attempts and timers from clearing or overwriting newer failure state', async () => {
    vi.useFakeTimers();
    const createDeferred = () => {
      let resolve!: () => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const deferredQueue: ReturnType<typeof createDeferred>[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(() => {
          const d = createDeferred();
          deferredQueue.push(d);
          return d.promise;
        }),
      },
    });

    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
        onExitToLocalMenu: vi.fn(),
      })
    );

    const url = 'https://tankwars.pages.dev/?room=R1&slot=1&token=T1';

    // Order A: attempt 1 resolves (success) after attempt 2 started, then attempt 2 rejects (failure)
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.copyLink(url, 1);
      p2 = result.current.copyLink(url, 1);
    });
    expect(deferredQueue).toHaveLength(2);

    await act(async () => {
      deferredQueue[0].resolve();
      await p1;
    });
    // Attempt 1 is stale: must not set 'copied' or schedule a timer
    expect(result.current.copyFeedback[1]).toBeUndefined();

    await act(async () => {
      deferredQueue[1].reject(new Error('denied'));
      await p2;
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: false });

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: false });

    // Reverse order: attempt 4 rejects first (current), then stale attempt 3 resolves
    let p3!: Promise<void>;
    let p4!: Promise<void>;
    act(() => {
      p3 = result.current.copyLink(url, 1);
      p4 = result.current.copyLink(url, 1);
    });
    expect(deferredQueue).toHaveLength(4);

    await act(async () => {
      deferredQueue[3].reject(new Error('denied'));
      await p4;
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: true });

    await act(async () => {
      deferredQueue[2].resolve();
      await p3;
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: true });

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'failed', appendAnnouncementSpace: true });

    // Invalidate in-flight attempt via dismissCopyFeedback
    let p5!: Promise<void>;
    act(() => {
      p5 = result.current.copyLink(url, 1);
      result.current.dismissCopyFeedback(1);
    });
    expect(result.current.copyFeedback[1]).toBeUndefined();
    await act(async () => {
      deferredQueue[4].resolve();
      await p5;
    });
    expect(result.current.copyFeedback[1]).toBeUndefined();

    // Invalidate in-flight attempt via leaveRoom
    let p6!: Promise<void>;
    act(() => {
      p6 = result.current.copyLink(url, 1);
      result.current.leaveRoom();
    });
    await act(async () => {
      deferredQueue[5].reject(new Error('denied'));
      await p6;
    });
    expect(result.current.copyFeedback).toEqual({});

    vi.useRealTimers();
  });

  it('tracks copy announcements per slot so A -> B -> A always changes slot A status text', async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });

    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
      })
    );

    const urlA = 'https://tankwars.pages.dev/?room=R1&slot=0&token=T0';
    const urlB = 'https://tankwars.pages.dev/?room=R1&slot=1&token=T1';

    await act(async () => {
      await result.current.copyLink(urlA, 0);
    });
    expect(result.current.copyFeedback[0]).toEqual({ status: 'copied', appendAnnouncementSpace: false });

    await act(async () => {
      await result.current.copyLink(urlB, 1);
    });
    expect(result.current.copyFeedback[1]).toEqual({ status: 'copied', appendAnnouncementSpace: false });

    // Returning to A before 2000ms must produce a distinct announcement for slot 0
    await act(async () => {
      await result.current.copyLink(urlA, 0);
    });
    expect(result.current.copyFeedback[0]).toEqual({ status: 'copied', appendAnnouncementSpace: true });

    // Repeating A again alternates back cleanly even after expiry
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(result.current.copyFeedback[0]).toBeUndefined();

    await act(async () => {
      await result.current.copyLink(urlA, 0);
    });
    expect(result.current.copyFeedback[0]).toEqual({ status: 'copied', appendAnnouncementSpace: false });

    vi.useRealTimers();
  });

  it('ignores malformed ROSTER_UPDATE messages without throwing', async () => {
    const mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      onopen: null as null | (() => void),
      onmessage: null as null | ((ev: { data: string }) => void),
      onerror: null,
      onclose: null,
    };
    vi.stubGlobal('WebSocket', vi.fn(function () { return mockWs; }));

    const session: OnlineParticipation = {
      version: 1,
      room: 'room-1',
      slot: 0,
      token: 'tok-0',
      name: 'Host',
      engaged: true,
      mode: 'host',
      slots: [
        { slot: 0, type: 'human', url: 'http://localhost/?room=room-1&slot=0&token=tok-0' },
        { slot: 1, type: 'ai', aiProfile: 'v1-random', url: null },
      ],
    };

    const { result } = renderHook(() =>
      useOnlineLobby({
        initialRoomId: session.room,
        initialSlot: session.slot,
        initialToken: session.token,
        initialParticipation: session,
        onStartGame: vi.fn(),
      })
    );
    await act(async () => {});

    expect(() => {
      act(() => {
        const settings = { type: 'ROSTER_UPDATE', numPlayers: 2, freeWeapons: false, freeAdvisor: true };
        const invalidRosters = [
          'not-an-array',
          [{ slot: 99, type: 'evil', name: 'x' }],
          [{ slot: 0, type: 'human', name: 'A' }, { slot: 0, type: 'human', name: 'B' }],
          [{ slot: 2, type: 'human', name: 'Out' }],
          [{ slot: 0, type: 'human', name: 'X'.repeat(33) }],
          [{ slot: 0, type: 'human', name: 'A', color: '#000000' }],
          [{ slot: 0, type: 'human', name: 'A', color: null }],
          [{ slot: 0, type: 'human', name: 'A', color: '#5555FF' }, { slot: 1, type: 'ai', name: 'B', color: '#5555FF' }],
          // Names stay valid, trimmed and unique (#491).
          [{ slot: 0, type: 'human', name: 'X'.repeat(17) }],
          [{ slot: 0, type: 'human', name: ' Host' }],
          [{ slot: 0, type: 'human', name: 'Host' }, { slot: 1, type: 'ai', name: 'host' }],
        ];
        for (const roster of invalidRosters) {
          mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster }) });
        }
        const roster = [{ slot: 0, type: 'human', name: 'Host' }];
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, freeWeapons: null }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, freeWeapons: true, freeAdvisor: false }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, slotColors: ['#5555FF', '#5555FF'] }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, slotColors: ['#5555FF', null] }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, slotNames: ['Other', null] }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, slotNames: ['Host', 'host'] }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, slotNames: ['Host'] }) });
        mockWs.onmessage?.({ data: JSON.stringify({
          ...settings, slotColors: ['#FF5555', '#5555FF'],
          roster: [{ ...roster[0], color: '#5555FF' }],
        }) });
      });
    }).not.toThrow();
    expect(result.current.roster).toEqual([]);
    expect(result.current.roomSettings).toBeUndefined();
    vi.unstubAllGlobals();
  });

  describe('names in the lobby (#491)', () => {
    type Socket = {
      send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; readyState: number;
      onopen: (() => void) | null; onmessage: ((ev: { data: string }) => void) | null;
      onerror: (() => void) | null; onclose: ((ev: { code: number; reason: string }) => void) | null;
    };
    function stubSocket() {
      const created: Socket[] = [];
      const urls: string[] = [];
      vi.stubGlobal('WebSocket', vi.fn(function (url: string) {
        const socket: Socket = { send: vi.fn(), close: vi.fn(), readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null };
        created.push(socket);
        urls.push(url);
        return socket;
      }));
      return { created, urls };
    }
    function stubPreview(body: Record<string, unknown>) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true, json: async () => ({ ok: true, numPlayers: 3, freeWeapons: false, freeAdvisor: true, ...body }),
      }));
    }
    const guestProps = { initialRoomId: 'room-names', initialSlot: 1, initialToken: 'guest-token', onStartGame: vi.fn() };
    const legacyHost: OnlineParticipation = {
      version: 1, room: 'room-names', slot: 0, token: 'host-token', name: 'Alice', engaged: true, mode: 'host',
      slots: [
        { slot: 0, type: 'human', url: 'https://example.test/?room=room-names&slot=0&token=host-token' },
        { slot: 1, type: 'human', url: 'https://example.test/?room=room-names&slot=1&token=guest-token' },
      ],
    };
    const restore = (initialParticipation: OnlineParticipation) => renderHook(() => useOnlineLobby({
      initialParticipation, initialRoomId: initialParticipation.room, initialToken: initialParticipation.token,
      initialSlot: initialParticipation.slot, onStartGame: guestProps.onStartGame,
    }), { wrapper: StrictMode });
    const rosterMessage = (first: string, second: string) => ({
      type: 'ROSTER_UPDATE', numPlayers: 2, freeWeapons: false, freeAdvisor: true, slotNames: [first, second],
      roster: [{ slot: 0, type: 'human', name: first }, { slot: 1, type: 'human', name: second }],
    });

    it.each(['host', 'guest'] as const)('reclaims a disconnected v8 %s seat once, then uses its reservation', async mode => {
      stubPreview({ numPlayers: 2, takenNames: [] });
      const { created, urls } = stubSocket();
      const seat = mode === 'host' ? legacyHost : { ...legacyHost, mode, slot: 1, slots: [], name: 'Bob' };
      const first = restore(seat);
      await act(async () => {});
      expect(new URL(urls[0]).searchParams.get('name')).toBe(seat.name);
      act(() => created[0].onmessage?.({ data: JSON.stringify(rosterMessage('Alice', 'Bob')) }));
      first.unmount();
      const restored = readOnlineEntry(true).participation;
      expect(restored).toMatchObject({ mode, name: seat.name, engaged: true, slots: seat.slots });
      restore(restored!);
      await act(async () => {});
      expect(urls.map(url => new URL(url).searchParams.get('name'))).toEqual([seat.name, null]);
      expect(fetch).toHaveBeenCalledOnce();
    });

    it('uses the migrated reservation over a legacy draft, including on the first roster', async () => {
      stubPreview({ numPlayers: 2, reservedName: 'Alice-1', takenNames: ['Alice-1'] });
      const { created, urls } = stubSocket();
      const { result } = restore(legacyHost);
      await act(async () => {});
      expect(new URL(urls[0]).searchParams.has('name')).toBe(false);
      expect(readParticipation()).toMatchObject({ name: 'Alice-1', slots: legacyHost.slots });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      act(() => created[0].onmessage?.({ data: JSON.stringify(rosterMessage('Alice', 'Bob')) }));
      expect(result.current.roster).toEqual([]);
      expect(result.current.error).toBe('round_new_game_required');
    });

    it('falls back to a valid legacy claim after the five-second preview timeout', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise<Response>(() => {})));
      const { urls } = stubSocket();
      restore(legacyHost);
      await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
      expect(urls).toHaveLength(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(urls.map(url => new URL(url).searchParams.get('name'))).toEqual(['Alice']);
    });

    it.each([true, false])('keeps every host invitation across a 4409 and a reload (readable refusal: %s)', async readable => {
      stubPreview({ numPlayers: 2, takenNames: ['Alice'] });
      const { created, urls } = stubSocket();
      const first = restore(legacyHost);
      await act(async () => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      act(() => {
        if (readable) created[0].onmessage?.({ data: JSON.stringify({
          type: 'JOIN_NAME_REJECTED', reason: 'DUPLICATE', name: 'Alice', takenNames: ['Alice'],
        }) });
        created[0].onclose?.({ code: 4409, reason: 'name-rejected' });
      });
      first.unmount();
      const saved = readOnlineEntry(true).participation;
      expect(saved).toEqual(expect.objectContaining({ ...legacyHost, engaged: false, name: readable ? 'Alice-1' : 'Alice' }));
      const { result } = restore(saved!);
      await act(async () => {});
      expect(result.current.view).toBe('joining');
      expect(urls).toHaveLength(1);
      act(() => result.current.setMyName('Alice-2'));
      await act(async () => result.current.handleJoin());
      expect(readParticipation()).toMatchObject({ engaged: false, slots: legacyHost.slots });
      act(() => created[1].onmessage?.({ data: JSON.stringify(rosterMessage('Alice-2', 'Alice')) }));
      expect(readParticipation()).toMatchObject({ ...legacyHost, name: 'Alice-2' });
    });

    it('rejects a seat swap or removal across rosters, a reload and GAME_START', async () => {
      const { created } = stubSocket();
      const host = { ...legacyHost, slots: [{ ...legacyHost.slots[0], name: 'Alice' }, legacyHost.slots[1]] };
      const first = restore(host);
      await act(async () => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const send = (message: unknown) => act(() => created.at(-1)?.onmessage?.({ data: JSON.stringify(message) }));
      const valid = rosterMessage('Alice', 'Bob');
      send(valid);
      send(rosterMessage('Bob', 'Alice'));
      expect(first.result.current.roster).toEqual(valid.roster);
      send({ ...valid, roster: valid.roster.slice(0, 1), slotNames: undefined });
      expect(first.result.current.roster).toHaveLength(1);
      send({ ...valid, roster: [], slotNames: ['Alice', null] });
      expect(first.result.current.slotNames).toEqual(valid.slotNames);
      first.unmount();
      const saved = readParticipation();
      expect(saved).toMatchObject({ ...host, slotNames: valid.slotNames });
      const { result } = restore(saved!);
      await act(async () => {});
      send(rosterMessage('Alice', 'Other'));
      expect(result.current.roster).toEqual([]);
      const start = (second: string) => ({
        type: 'GAME_START', protocolVersion: ONLINE_PROTOCOL_VERSION, currentPlayerIndex: 0,
        freeWeapons: false, freeAdvisor: true, map: makeRoundMap(), players: [
          makePlayer({ name: 'Alice', tank: makeOnlineTank(0, 120) }),
          makePlayer({ name: second, id: 'player-2', tank: makeOnlineTank(1, 620) }),
        ],
      });
      send(start('Other'));
      expect(guestProps.onStartGame).not.toHaveBeenCalled();
      expect(readParticipation()).toEqual(saved);
      send(start('Bob'));
      expect(guestProps.onStartGame).toHaveBeenCalledOnce();
    });

    it('suggests a name for the seat and replaces an intact suggestion that the preview shows as taken', async () => {
      stubPreview({ takenNames: ['Host', 'default_player_n'] });
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      expect(result.current.myName).toBe('default_player_n');
      await act(async () => {});
      expect(result.current.myName).toBe('default_player-1');
      // A draft typed during loading or afterwards is never replaced.
      act(() => result.current.setMyName('Host'));
      expect(result.current.myName).toBe('Host');
    });

    it('checks the name against the reserved names before opening the WebSocket', async () => {
      stubPreview({ takenNames: ['Host', 'Simple'] });
      const { created } = stubSocket();
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      await act(async () => {});
      act(() => result.current.setMyName(' host '));
      act(() => result.current.validateMyName());
      expect(result.current.joinNameError).toEqual({ kind: 'TAKEN', name: 'host' });
      await act(async () => result.current.handleJoin());
      expect(created).toHaveLength(0);
      act(() => result.current.setMyName('   '));
      expect(result.current.joinNameError).toBeNull();
      await act(async () => result.current.handleJoin());
      expect(result.current.joinNameError).toEqual({ kind: 'EMPTY' });
      expect(created).toHaveLength(0);
      expect(result.current.view).toBe('joining');
    });

    it('keeps the guest name whole, refuses it once too long and never saves or sends a shortened one', async () => {
      stubPreview({ takenNames: ['Host'] });
      const { created, urls } = stubSocket();
      const invitation: OnlineParticipation = {
        version: 1, room: 'room-names', slot: 1, token: 'guest-token', name: '', engaged: false, mode: 'guest', slots: [],
      };
      const { result } = renderHook(() => useOnlineLobby({ ...guestProps, initialParticipation: invitation }));
      await act(async () => {});

      act(() => result.current.setMyName('ABCDEFGHIJKLMNOPQ'));
      expect(result.current.myName).toBe('ABCDEFGHIJKLMNOPQ');
      // The saved lobby accepts at most 16 characters: the draft is cleared, not shortened.
      expect(readParticipation()).toMatchObject({ name: '', engaged: false });
      act(() => result.current.validateMyName());
      expect(result.current.joinNameError).toEqual({ kind: 'TOO_LONG' });
      act(() => result.current.setMyName(''));
      await act(async () => result.current.handleJoin());
      expect(result.current.joinNameError).toEqual({ kind: 'EMPTY' });
      act(() => result.current.setMyName('ABCDEFGHIJKLMNOPQ'));
      await act(async () => result.current.handleJoin());
      expect(result.current.joinNameError).toEqual({ kind: 'TOO_LONG' });
      expect(created).toHaveLength(0);
      expect(result.current.view).toBe('joining');

      // 16 letters after two spaces: the limit applies after trim().
      act(() => result.current.setMyName('  ABCDEFGHIJKLMNOP'));
      expect(result.current.joinNameError).toBeNull();
      expect(readParticipation()).toMatchObject({ name: 'ABCDEFGHIJKLMNOP', engaged: false });
      await act(async () => result.current.handleJoin());
      expect(created).toHaveLength(1);
      expect(new URL(urls[0], 'http://localhost').searchParams.get('name')).toBe('ABCDEFGHIJKLMNOP');
    });

    it('shows a reserved name read-only and confirms it without retyping', async () => {
      stubPreview({ reservedName: 'Bob', takenNames: ['Host', 'Bob'] });
      const { created, urls } = stubSocket();
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      await act(async () => {});
      expect(result.current.reservedName).toBe('Bob');
      expect(result.current.myName).toBe('Bob');
      act(() => result.current.setMyName('Other'));
      expect(result.current.myName).toBe('Bob');
      await act(async () => result.current.handleJoin());
      expect(created).toHaveLength(1);
      expect(new URL(urls[0]).searchParams.has('name')).toBe(false);
      expect(readParticipation()).toMatchObject({ name: 'Bob', engaged: false, slotNames: [null, 'Bob', null] });
    });

    it('leaves the cached participation untouched when the invitation disagrees with a saved reservation', async () => {
      stubPreview({ reservedName: 'Other', takenNames: ['Host', 'Other'] });
      const { created } = stubSocket();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const initialParticipation: OnlineParticipation = {
        version: 1, room: 'room-names', slot: 1, token: 'guest-token', name: 'Pilot',
        engaged: false, mode: 'guest', slots: [], slotNames: ['Host', 'Pilot', null],
      };
      expect(persistParticipation(initialParticipation)).toBe(true);
      const store = vi.spyOn(Storage.prototype, 'setItem');
      const { result } = renderHook(() => useOnlineLobby({ ...guestProps, initialParticipation }));
      await act(async () => {});
      await act(async () => result.current.handleJoin());

      expect(result.current.error).toBe('round_new_game_required');
      expect(result.current.view).toBe('joining');
      expect(result.current.slotNames).toEqual(initialParticipation.slotNames);
      expect(store).not.toHaveBeenCalled();
      expect(readParticipation()).toEqual(initialParticipation);
      expect(created).toHaveLength(0);
    });

    it('restores an engaged v8 seat without encoding its cached half emoji', async () => {
      const { created, urls } = stubSocket();
      const session: OnlineParticipation = {
        version: 1, room: 'room-names', slot: 1, token: 'guest-token',
        name: 'abcdefghijklmno😀'.slice(0, 16), engaged: true, mode: 'guest', slots: [],
      };
      const { result } = renderHook(() => useOnlineLobby({ ...guestProps, initialParticipation: session }));
      await act(async () => {});
      expect(new URL(urls[0]).searchParams.has('name')).toBe(false);
      act(() => created[0].onmessage?.({ data: JSON.stringify({
        type: 'ROSTER_UPDATE', numPlayers: 3, freeWeapons: false, freeAdvisor: true,
        roster: [{ slot: 1, type: 'human', name: 'abcdefghijklmno' }],
        slotNames: [null, 'abcdefghijklmno', null],
      }) }));
      expect(result.current.view).toBe('waiting');
      expect(readParticipation()).toMatchObject({ name: 'abcdefghijklmno', engaged: true });
    });

    it('sends a free seat name intact until the Worker confirms the reservation', async () => {
      stubPreview({ takenNames: [] });
      const { created, urls } = stubSocket();
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      await act(async () => {});
      const name = 'A + B&😀';
      act(() => result.current.setMyName(name));
      await act(async () => result.current.handleJoin());
      vi.useFakeTimers();
      const reconnect = (index: number) => act(() => {
        created[index].onclose?.({ code: 1006, reason: '' });
        vi.advanceTimersByTime(2000);
      });
      reconnect(0);
      act(() => created[1].onmessage?.({ data: JSON.stringify({
        type: 'ROSTER_UPDATE', numPlayers: 3, freeWeapons: false, freeAdvisor: true,
        roster: [{ slot: 1, type: 'human', name }], slotNames: [null, name, null],
      }) }));
      reconnect(1);
      expect(urls.map(url => new URL(url).searchParams.get('name'))).toEqual([name, name, null]);
    });

    it('engages the participation only once the room accepts the name', async () => {
      stubPreview({ takenNames: ['Host'] });
      const { created } = stubSocket();
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      await act(async () => {});
      act(() => result.current.setMyName('Bob'));
      await act(async () => result.current.handleJoin());
      expect(readParticipation()).toMatchObject({ name: 'Bob', engaged: false, slot: 1 });
      // Another guest's presence does not engage this one.
      act(() => created[0].onmessage?.({ data: JSON.stringify({
        type: 'ROSTER_UPDATE', numPlayers: 3, freeWeapons: false, freeAdvisor: true,
        roster: [{ slot: 0, type: 'human', name: 'Host' }], slotNames: ['Host', null, null],
      }) }));
      expect(readParticipation()).toMatchObject({ engaged: false });
      act(() => created[0].onmessage?.({ data: JSON.stringify({
        type: 'ROSTER_UPDATE', numPlayers: 3, freeWeapons: false, freeAdvisor: true,
        roster: [{ slot: 0, type: 'human', name: 'Host' }, { slot: 1, type: 'human', name: 'Bob' }],
        slotNames: ['Host', 'Bob', null],
      }) }));
      expect(readParticipation()).toMatchObject({ name: 'Bob', engaged: true });
      expect(result.current.slotNames).toEqual(['Host', 'Bob', null]);
      // IDENTIFY is no longer sent: the name travels only with the join claim.
      vi.useFakeTimers();
      act(() => created[0].onopen?.());
      act(() => { vi.advanceTimersByTime(100); });
      expect(created[0].send.mock.calls.some(([raw]) => String(raw).includes('IDENTIFY'))).toBe(false);
    });

    it('returns to the join form on a refusal, keeps the invitation and proposes a free derived name', async () => {
      vi.useFakeTimers();
      stubPreview({ takenNames: ['Host'] });
      const { created } = stubSocket();
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => result.current.setMyName('Alice'));
      await act(async () => result.current.handleJoin());
      expect(result.current.view).toBe('waiting');

      act(() => {
        created[0].onmessage?.({ data: JSON.stringify({
          type: 'JOIN_NAME_REJECTED', reason: 'DUPLICATE', name: 'Alice', takenNames: ['Host', 'Alice', 'Alice-1'],
        }) });
        created[0].onclose?.({ code: 4409, reason: 'name-rejected' });
      });
      expect(result.current.view).toBe('joining');
      expect(result.current.joinNameError).toEqual({ kind: 'REJECTED', reason: 'DUPLICATE', name: 'Alice' });
      expect(result.current.myName).toBe('Alice-2');
      expect(readParticipation()).toMatchObject({ room: 'room-names', slot: 1, token: 'guest-token', name: 'Alice-2', engaged: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(created).toHaveLength(1);

      // An empty or invalid refused name falls back to the seat suggestion.
      act(() => result.current.setMyName('default_player_n'));
      await act(async () => result.current.handleJoin());
      expect(created).toHaveLength(2);
      act(() => created[1].onmessage?.({ data: JSON.stringify({
        type: 'JOIN_NAME_REJECTED', reason: 'EMPTY', name: '', takenNames: ['Host', 'Alice', 'Alice-1', 'default_player_n'],
      }) }));
      expect(result.current.myName).toBe('default_player-1');
    });

    it('creates the room with the host on the first human seat when an AI plays first', async () => {
      const { created, urls } = stubSocket();
      const response: CreateRoomResponse = {
        ok: true, roomId: 'room-ai-first', numPlayers: 2, freeWeapons: false, freeAdvisor: true,
        slots: [
          { slot: 0, type: 'ai', aiProfile: 'v4-smart', color: VGA_PALETTE.BLUE, url: null, name: 'Robo' },
          { slot: 1, type: 'human', color: VGA_PALETTE.RED, name: 'Alice', url: 'http://localhost/?room=room-ai-first&slot=1&token=TOK1' },
        ],
      };
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => response });
      vi.stubGlobal('fetch', fetchMock);
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      act(() => result.current.changeSlotController(0, 'v4-smart'));
      act(() => result.current.changeSlotController(1, 'human'));
      expect(result.current.hostSlotForCreate).toBe(1);
      expect(result.current.hostName).toBe('default_player_n');
      act(() => result.current.setAiName(0, 'Robo'));
      act(() => result.current.setHostName('Alice'));
      await act(async () => result.current.handleCreateRoom());
      expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).slots).toEqual([
        { type: 'ai', aiProfile: 'v4-smart', color: VGA_PALETTE.BLUE, name: 'Robo' },
        { type: 'human', color: VGA_PALETTE.RED, name: 'Alice' },
      ]);
      expect(readParticipation()).toMatchObject({ mode: 'host', slot: 1, name: 'Alice', token: 'TOK1', engaged: true });
      expect(created).toHaveLength(1);
      expect(urls[0]).toContain('slot=1');
      expect(new URL(urls[0]).searchParams.has('name')).toBe(false);
    });

    it('blocks creation without a human seat or with a duplicate name, keeping the form', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      act(() => result.current.setAiName(1, 'DEFAULT_PLAYER_N'));
      await act(async () => result.current.handleCreateRoom());
      expect(fetchMock).not.toHaveBeenCalled();
      expect(Object.values(result.current.createNameErrors)).toEqual(['player_name_duplicate_error']);
      act(() => result.current.changeSlotController(0, 'v3-sniper'));
      expect(result.current.hostSlotForCreate).toBe(-1);
      await act(async () => result.current.handleCreateRoom());
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.current.view).toBe('create');
    });

    it('refuses a seat name too long once trimmed with the length message, without creating the room', async () => {
      vi.useFakeTimers();
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      const aiId = result.current.slotConfigs[1].id;
      act(() => result.current.onCreateNameFocus(aiId));
      act(() => result.current.setAiName(1, 'ABCDEFGHIJKLMNOPQ'));
      expect(result.current.slotConfigs[1].name).toBe('ABCDEFGHIJKLMNOPQ');
      act(() => result.current.onCreateNameBlur(aiId));
      act(() => { vi.advanceTimersByTime(500); });
      expect(result.current.announcement).toBe('lobby_ai_name_label : player_name_too_long_error');
      expect(result.current.createNameErrors).toEqual({ [aiId]: 'player_name_too_long_error' });

      act(() => result.current.setHostName(''));
      await act(async () => result.current.handleCreateRoom());
      expect(fetchMock).not.toHaveBeenCalled();
      // Each field keeps its own kind of error.
      expect(result.current.createNameErrors).toEqual({
        host: 'player_name_empty_error',
        [aiId]: 'player_name_too_long_error',
      });
      expect(result.current.slotConfigs[1].name).toBe('ABCDEFGHIJKLMNOPQ');
      expect(result.current.view).toBe('create');
    });

    it('announces a name error when the host leaves the field and clears it once edited', () => {
      vi.useFakeTimers();
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      const aiId = result.current.slotConfigs[1].id;
      act(() => result.current.onCreateNameFocus(aiId));
      act(() => result.current.setAiName(1, 'default_player_n'));
      act(() => result.current.onCreateNameBlur(aiId));
      expect(result.current.announcement).toBe('');
      act(() => { vi.advanceTimersByTime(500); });
      expect(result.current.announcement).toBe('lobby_ai_name_label : player_name_duplicate_error');
      expect(result.current.createNameErrors[aiId]).toBe('player_name_duplicate_error');
      act(() => result.current.setAiName(1, 'Robo'));
      expect(result.current.announcement).toBe('');
    });

    it('drops an error left on the draft while the invitation loads once the seat turns out reserved', async () => {
      vi.useFakeTimers();
      let resolvePreview: (value: unknown) => void = () => {};
      vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { resolvePreview = resolve; })));
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.roomSettings).toBeUndefined();

      act(() => result.current.setMyName(''));
      act(() => result.current.validateMyName());
      expect(result.current.joinNameError).toEqual({ kind: 'EMPTY' });
      await act(async () => {
        resolvePreview({ ok: true, json: async () => ({
          ok: true, numPlayers: 3, freeWeapons: false, freeAdvisor: true, reservedName: 'Bob', takenNames: ['Host', 'Bob'],
        }) });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.reservedName).toBe('Bob');
      expect(result.current.myName).toBe('Bob');
      // The read-only reserved name is valid: neither the field nor the live region keeps the old error.
      expect(result.current.joinNameError).toBeNull();
      act(() => { vi.advanceTimersByTime(500); });
      expect(result.current.announcement).toBe('');
    });

    it('keeps a name error on its own field when a guest seat becomes human', () => {
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      act(() => result.current.changeNumPlayers(3));
      const aiId = result.current.slotConfigs[1].id;
      act(() => result.current.onCreateNameFocus(aiId));
      act(() => result.current.setAiName(1, 'DEFAULT_PLAYER_N'));
      act(() => result.current.onCreateNameBlur(aiId));
      expect(result.current.createNameErrors).toEqual({ [aiId]: 'player_name_duplicate_error' });

      // Seat 3 becomes a guest seat, without a name field: the host's untouched field keeps no error.
      act(() => result.current.changeSlotController(2, 'human'));
      expect(result.current.hostSlotForCreate).toBe(0);
      expect(result.current.createNameErrors).toEqual({ [aiId]: 'player_name_duplicate_error' });

      // An empty host name being edited is not revealed by a change on another seat.
      act(() => result.current.changeSlotController(2, 'v1-random'));
      act(() => result.current.setHostName(''));
      act(() => result.current.changeSlotController(2, 'human'));
      expect(result.current.createNameErrors).toEqual({});
    });

    it('shows every empty or too long name on a blocked creation, even with a field still pending', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      const aiId = result.current.slotConfigs[1].id;
      // An assistive technology can activate the button without the AI field ever losing focus.
      act(() => result.current.setAiName(1, ''));
      act(() => result.current.onCreateNameFocus('host'));
      await act(async () => result.current.handleCreateRoom());
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.current.createNameErrors).toEqual({ [aiId]: 'player_name_empty_error' });
    });

    it('announces a missing human seat and moves a duplicate error when seats are removed', () => {
      vi.useFakeTimers();
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      act(() => result.current.changeNumPlayers(4));
      const [, first, second, third] = result.current.slotConfigs.map((slot) => slot.id);
      act(() => result.current.setAiName(1, 'Dup'));
      act(() => result.current.setAiName(2, 'Dup'));
      act(() => result.current.onCreateNameFocus(third));
      act(() => result.current.setAiName(3, 'Dup'));
      act(() => result.current.onCreateNameBlur(third));
      expect(Object.keys(result.current.createNameErrors)).toEqual([third]);

      // Seats 2 and 3 still share a name once seat 4 is gone: the error moves to one of them.
      act(() => result.current.changeNumPlayers(3));
      expect(result.current.createNameErrors).toEqual({ [second]: 'player_name_duplicate_error' });
      expect(result.current.createNameErrors[first]).toBeUndefined();

      // Removing the only human seat says so, as changing its controller does.
      act(() => result.current.changeSlotController(2, 'human'));
      act(() => result.current.changeSlotController(0, 'v3-sniper'));
      expect(result.current.hostSlotForCreate).toBe(2);
      act(() => { vi.advanceTimersByTime(500); });
      expect(result.current.announcement).toBe('');
      act(() => result.current.changeNumPlayers(2));
      expect(result.current.hostSlotForCreate).toBe(-1);
      act(() => { vi.advanceTimersByTime(500); });
      expect(result.current.announcement).toBe('lobby_requires_human');
    });

    it('returns to the join form with an error when the room closes with 4409 without a valid refusal', async () => {
      vi.useFakeTimers();
      stubPreview({ takenNames: ['Host'] });
      const { created } = stubSocket();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { result } = renderHook(() => useOnlineLobby(guestProps));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => result.current.setMyName('Alice'));
      await act(async () => result.current.handleJoin());
      expect(result.current.view).toBe('waiting');

      act(() => {
        // An unreadable refusal (here, a reserved list with a duplicate) is ignored by the guard.
        created[0].onmessage?.({ data: JSON.stringify({
          type: 'JOIN_NAME_REJECTED', reason: 'DUPLICATE', name: 'Alice', takenNames: ['Alice', 'alice'],
        }) });
        created[0].onclose?.({ code: 4409, reason: 'name-rejected' });
      });
      expect(result.current.view).toBe('joining');
      expect(result.current.error).toBe('room_error_generic');
      expect(result.current.myName).toBe('Alice');
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('4409'));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(created).toHaveLength(1);
    });

    it('clears a pending name announcement when leaving the room', async () => {
      vi.useFakeTimers();
      stubPreview({ takenNames: ['Host'] });
      const onExitToLocalMenu = vi.fn();
      const { result } = renderHook(() => useOnlineLobby({ ...guestProps, onExitToLocalMenu }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => result.current.setMyName(''));
      act(() => result.current.validateMyName());
      act(() => result.current.leaveRoom());
      expect(onExitToLocalMenu).toHaveBeenCalledOnce();
      act(() => { vi.advanceTimersByTime(500); });
      expect(result.current.announcement).toBe('');
    });

    it('names AI seats like the local menu and replaces only the changed seat\'s name', () => {
      const { result } = renderHook(() => useOnlineLobby({ onStartGame: vi.fn() }));
      expect(result.current.slotConfigs[1].name).toBe('ai_name_simple');
      act(() => result.current.changeNumPlayers(4));
      expect(result.current.slotConfigs.map((slot) => slot.name)).toEqual([undefined, 'ai_name_simple', 'ai_name_simple-1', 'ai_name_simple-2']);
      act(() => result.current.setAiName(1, 'Custom'));
      act(() => result.current.changeSlotController(3, 'v3-sniper'));
      expect(result.current.slotConfigs.map((slot) => slot.name)).toEqual([undefined, 'Custom', 'ai_name_simple-1', 'ai_name_sniper']);
      act(() => result.current.changeSlotController(1, 'v1-random'));
      // One other Simple AI, even renamed: the suffix starts at 1 and skips the taken "-1".
      expect(result.current.slotConfigs.map((slot) => slot.name)).toEqual([undefined, 'ai_name_simple-2', 'ai_name_simple-1', 'ai_name_sniper']);
    });
  });
});
