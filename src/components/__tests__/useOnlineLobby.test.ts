// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { StrictMode } from 'react';
import { readParticipation, type OnlineParticipation } from '../../utils/onlineParticipation';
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
      json: async () => ({ ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true }),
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
        { slot: 0, type: 'human', url: 'http://localhost/?room=synthetic-room&slot=0&token=synthetic-token' },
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
    act(() => result.current.updateSlot(0, { color: undefined }));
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
  });

  it('updates slot type and profile with onUpdateSlot', () => {
    const { result } = renderHook(() =>
      useOnlineLobby({
        onStartGame: vi.fn(),
      })
    );

    act(() => {
      result.current.updateSlot(1, { type: 'human', aiProfile: undefined });
    });

    expect(result.current.slotConfigs[1].type).toBe('human');
    expect(result.current.slotConfigs[1].aiProfile).toBeUndefined();

    act(() => {
      result.current.updateSlot(1, { type: 'ai', aiProfile: 'v3-sniper' });
    });

    expect(result.current.slotConfigs[1].type).toBe('ai');
    expect(result.current.slotConfigs[1].aiProfile).toBe('v3-sniper');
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
        { slot: 0, type: 'human', color: VGA_PALETTE.VOLT_PURPLE, url: 'http://localhost/?room=room-xyz&slot=0&token=TOK0' },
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
      result.current.updateSlot(1, { type: 'human', aiProfile: undefined });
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
      result.current.setMyName('Unmounting Player');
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
        ];
        for (const roster of invalidRosters) {
          mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster }) });
        }
        const roster = [{ slot: 0, type: 'human', name: 'Host' }];
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, freeWeapons: null }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, freeWeapons: true, freeAdvisor: false }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, slotColors: ['#5555FF', '#5555FF'] }) });
        mockWs.onmessage?.({ data: JSON.stringify({ ...settings, roster, slotColors: ['#5555FF', null] }) });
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
});
