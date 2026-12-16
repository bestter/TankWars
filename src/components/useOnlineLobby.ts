import {
  isSlotNameList, knownSlotNames, parseCreatedParticipation, persistParticipation, reconcileSlotNames,
  type OnlineEntryMessage, type OnlineParticipation,
} from '../utils/onlineParticipation';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { LobbyInvitationSettings, LobbyRoomSettings, ServerGameMessage, ServerRosterUpdate } from '../types/room';
import type { Player } from '../types/player';
import { getOnlineApiBase, getOnlineWsBase } from '../utils/onlineApi';
import {
  isRoomSettings,
  isStrictOnlineMessage,
  JOIN_NAME_REJECTED_CLOSE_CODE,
  ONLINE_PROTOCOL_VERSION,
  type JoinNameRejectedMessage,
} from '../game/online/protocol';
import { hasUniqueTankColors, isTankColor, TANK_COLOR_POOL } from '../game/tankColors';
import {
  getNameConflictIds,
  getPlayerNameIssue,
  hasUniquePlayerNames,
  isReservedPlayerName,
} from '../game/playerNames';
import type { AiProfile } from '../types/player';
import { DEFAULT_AI_PROFILE } from './playerControllerUi';
import { getDefaultHumanName, getFreeHumanName } from './playerNameUi';
import { usePlayerNameValidation } from './usePlayerNameValidation';
import {
  guestSeatNumber,
  guestTakenNames,
  HOST_NAME_ID,
  hostSeatIndex,
  isNameTaken,
  joinNameErrorMessage,
  lobbyAiName,
  namedLobbySeats,
  playerNameIssueMessage,
  readReservedNameList,
  resolveGuestName,
  suggestionAfterRejection,
} from './lobbyNames';
import type { CopySlotFeedback, CopySlotStatus, JoinedInfo, JoinNameError, LobbySlotConfig, LobbyView, OnlineLobbyProps, SlotUI } from './onlineLobbyTypes';

const INVITATION_TIMEOUT_MS = 5_000;
/** Lets the screen reader finish announcing the newly focused field first. */
const ANNOUNCEMENT_DELAY_MS = 500;

function isLobbyRoomSettings(value: unknown): value is LobbyRoomSettings {
  return isRoomSettings(value) && 'numPlayers' in value
    && (value.numPlayers === 2 || value.numPlayers === 3 || value.numPlayers === 4);
}

function readRoomSettingsResponse(value: unknown): LobbyRoomSettings | null {
  if (!isLobbyRoomSettings(value) || !('ok' in value) || value.ok !== true) return null;
  return { numPlayers: value.numPlayers, freeWeapons: value.freeWeapons, freeAdvisor: value.freeAdvisor };
}

async function fetchInvitationSettings(
  roomId: string,
  slot: number,
  token: string,
  signal: AbortSignal,
): Promise<LobbyInvitationSettings> {
  const url = `${getOnlineApiBase()}/api/rooms/${encodeURIComponent(roomId)}/join`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slot, token }),
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload: unknown = await response.json();
  const settings = readRoomSettingsResponse(payload);
  if (!settings || !payload || typeof payload !== 'object') throw new Error('Invalid room settings');
  const takenNames = readReservedNameList('takenNames' in payload ? payload.takenNames : undefined);
  if (!takenNames) throw new Error('Invalid reserved names');
  const invitation: LobbyInvitationSettings = { ...settings, takenNames };
  if ('reservedName' in payload && payload.reservedName !== undefined) {
    const reservedName = payload.reservedName;
    if (!isReservedPlayerName(reservedName) || !takenNames.includes(reservedName) || slot >= settings.numPlayers) {
      throw new Error('Invalid reserved name');
    }
    invitation.reservedName = reservedName;
  }
  if ('color' in payload && payload.color !== undefined) {
    if (!isTankColor(payload.color)) throw new Error('Invalid invitation color');
    invitation.color = payload.color;
  }
  return invitation;
}

function createInvitationSettingsSource(roomId?: string, slot?: number, token?: string) {
  let snapshot: LobbyInvitationSettings | null | undefined =
    roomId && slot !== undefined && !token ? null : undefined;
  return {
    getSnapshot: () => snapshot,
    subscribe(onChange: () => void) {
      if (!roomId || slot === undefined || !token || snapshot !== undefined) return () => {};
      const controller = new AbortController();
      const { signal } = controller;
      const publish = (value: LobbyInvitationSettings | null) => {
        if (signal.aborted) return;
        snapshot = value;
        onChange();
      };
      // Publish even if the request or response body ignores cancellation.
      const timeout = setTimeout(() => {
        console.error('[OnlineLobby] Invitation settings timed out');
        publish(null);
        controller.abort();
      }, INVITATION_TIMEOUT_MS);

      // A development Strict Mode probe unsubscribes before this request starts.
      queueMicrotask(() => {
        if (signal.aborted) return;
        void fetchInvitationSettings(roomId, slot, token, signal)
          .then(publish)
          .catch((error: unknown) => {
            if (signal.aborted) return;
            const reason = error instanceof Error ? error.message : String(error);
            console.error('[OnlineLobby] Could not load invitation settings:', reason);
            publish(null);
          })
          .finally(() => clearTimeout(timeout));
      });

      return () => {
        clearTimeout(timeout);
        controller.abort();
      };
    },
  };
}

function subscribeToNoSettings() {
  return () => {};
}

function useLobbyInvitation(
  participation?: OnlineParticipation,
  roomId?: string,
  slot?: number,
  token?: string,
) {
  const isJoinMode = !!roomId && slot !== undefined;
  const [view, setView] = useState<LobbyView>(participation?.engaged ? 'waiting' : isJoinMode ? 'joining' : 'create');
  const saved = participation && knownSlotNames(participation)[participation.slot];
  // In v8 disconnecting before game start freed the seat, even for an engaged host.
  const checkReservation = participation?.engaged && !saved;
  const source = useMemo(() => createInvitationSettingsSource(roomId, slot, token), [roomId, slot, token]);
  const invitationSettings = useSyncExternalStore(
    view === 'joining' || checkReservation ? source.subscribe : subscribeToNoSettings,
    source.getSnapshot,
  );
  const reservedName = saved ?? invitationSettings?.reservedName;
  return { view, setView, isJoinMode, checkReservation, invitationSettings, reservedName };
}

function resolveLobbyRoomSettings(
  view: LobbyView,
  roomSettings: LobbyRoomSettings | undefined,
  invitationSettings: LobbyRoomSettings | null | undefined,
): LobbyRoomSettings | null | undefined {
  if (roomSettings !== undefined) return roomSettings;
  return view === 'joining' ? invitationSettings : invitationSettings ?? undefined;
}

function isServerRosterUpdate(value: unknown): value is ServerRosterUpdate {
  if (!isLobbyRoomSettings(value) || !('type' in value) || value.type !== 'ROSTER_UPDATE'
    || !('roster' in value) || !Array.isArray(value.roster)
    || ('gameStarted' in value && typeof value.gameStarted !== 'boolean')) return false;
  const slotColors = 'slotColors' in value ? value.slotColors : undefined;
  if (slotColors !== undefined && (!Array.isArray(slotColors) || slotColors.length !== value.numPlayers
    || !slotColors.every(isTankColor) || !hasUniqueTankColors(slotColors))) return false;
  const slotNames = 'slotNames' in value ? value.slotNames : undefined;
  if (slotNames !== undefined && (!isSlotNameList(slotNames) || slotNames.length !== value.numPlayers)) return false;
  const seenSlots = new Set<number>();
  const colors: unknown[] = [];
  const names: string[] = [];
  return value.roster.every((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.slot !== 'number' ||
      !Number.isInteger(item.slot) ||
      item.slot < 0 ||
      item.slot >= value.numPlayers ||
      seenSlots.has(item.slot) ||
      (slotColors && item.color !== undefined && item.color !== slotColors[item.slot])
    ) {
      return false;
    }
    seenSlots.add(item.slot);
    colors.push(item.color);
    if (!isReservedPlayerName(item.name) || (slotNames && slotNames[item.slot] !== item.name)) return false;
    names.push(item.name);
    return (
      (item.type === 'human' || item.type === 'ai') &&
      (item.aiProfile === undefined || (item.type === 'ai' && typeof item.aiProfile === 'string'))
    );
  }) && hasUniqueTankColors(colors) && hasUniquePlayerNames(names);
}

/** Messages for the fields revealed on blur or submit, including duplicate seat numbers. */
function namesErrorMessages(
  t: ReturnType<typeof useTranslation>['t'],
  named: ReturnType<typeof namedLobbySeats>,
  configs: readonly LobbySlotConfig[],
  visible: ReadonlySet<string>,
): Record<string, string> {
  const hostSlot = hostSeatIndex(configs);
  const seatNumberById = new Map<string, number>();
  configs.forEach((cfg, index) => {
    seatNumberById.set(index === hostSlot ? HOST_NAME_ID : cfg.id, index + 1);
  });
  const messages: Record<string, string> = {};
  for (const { id, name } of named) {
    if (!visible.has(id)) continue;
    const issue = getPlayerNameIssue(name);
    if (issue !== null) {
      messages[id] = playerNameIssueMessage(t, issue);
      continue;
    }
    const seats = getNameConflictIds(named, id)
      .map((conflictId) => seatNumberById.get(conflictId))
      .filter((seat): seat is number => seat !== undefined);
    if (seats.length > 0) messages[id] = t('player_name_duplicate_error', { players: seats.join(', ') });
  }
  return messages;
}

export function useOnlineLobby({
  initialParticipation,
  initialRoomId = initialParticipation?.room,
  initialSlot = initialParticipation?.slot,
  initialToken = initialParticipation?.token,
  onPersistenceWarning,
  onStartGame,
  onExitToLocalMenu,
}: OnlineLobbyProps) {
  const { t } = useTranslation();

  const { view, setView, isJoinMode, checkReservation, invitationSettings, reservedName } =
    useLobbyInvitation(initialParticipation, initialRoomId, initialSlot, initialToken);
  const [freeWeapons, setFreeWeapons] = useState(false);
  const [freeAdvisorPreference, setFreeAdvisorPreference] = useState(true);
  const freeAdvisor = freeWeapons || freeAdvisorPreference;
  const [roomSettings, setRoomSettings] = useState<LobbyRoomSettings>();
  const [numPlayers, setNumPlayers] = useState<2 | 3 | 4>(initialParticipation?.mode === 'host' ? initialParticipation.slots.length as 2 | 3 | 4 : 2);

  // Host creation config (per slot). The host types their own name and may rename each AI (#491).
  const [creation, setCreation] = useState(() => {
    const restoredHost = initialParticipation?.mode === 'host' ? initialParticipation.name : undefined;
    const hostName = restoredHost ?? getDefaultHumanName(t, 1);
    const configs: LobbySlotConfig[] = [
      { type: 'human', id: 'slot-0', color: TANK_COLOR_POOL[0] },
      { type: 'ai', aiProfile: DEFAULT_AI_PROFILE, id: 'slot-1', color: TANK_COLOR_POOL[1] },
    ];
    configs[1] = { ...configs[1], name: lobbyAiName(t, DEFAULT_AI_PROFILE, configs, hostName, 1) };
    return { slotConfigs: configs, hostName, hostNameEdited: restoredHost !== undefined };
  });
  const { slotConfigs, hostName } = creation;
  const setSlotConfigs = (update: (slots: LobbySlotConfig[], host: string) => LobbySlotConfig[]) =>
    setCreation((prev) => ({ ...prev, slotConfigs: update(prev.slotConfigs, prev.hostName) }));
  const setHostNameValue = (name: string) =>
    setCreation((prev) => ({ ...prev, hostName: name, hostNameEdited: true }));
  const namedSeats = namedLobbySeats(slotConfigs, hostName);
  // Fields keep the whole input: a name too long once trimmed is refused, never shortened.
  const nameValidation = usePlayerNameValidation(namedSeats, { validateOnlineNames: true });
  // Fields focused after a blocked submit: names by validation id, seat selects by `controller-<seat>`.
  const createFieldsRef = useRef(new Map<string, HTMLInputElement | HTMLSelectElement>());

  const [roomId, setRoomId] = useState<string | null>(initialRoomId ?? null);
  const mySlotRef = useRef<number | null>(initialSlot ?? null);
  const myTokenRef = useRef<string | null>(initialToken ?? null);
  // Guest name: a suggestion for the seat until the guest edits it; a restored draft is never replaced.
  const guestSeat = guestSeatNumber(initialSlot);
  const [guestSuggestion] = useState(() => getDefaultHumanName(t, guestSeat));
  const [guestDraft, setGuestDraft] = useState<string | null>(() => initialParticipation?.name || null);
  const [rejectedTakenNames, setRejectedTakenNames] = useState<readonly string[]>([]);
  const [joinNameError, setJoinNameError] = useState<JoinNameError | null>(null);
  const joinNameInputRef = useRef<HTMLInputElement | null>(null);
  const joinFocusPendingRef = useRef(false);
  // One polite live region announces an error that appears when a field is left.
  const [announcement, setAnnouncement] = useState('');
  const announcementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [slotsInfo, setSlotsInfo] = useState<SlotUI[]>(initialParticipation?.slots ?? []);
  const [roster, setRoster] = useState<JoinedInfo[]>([]);
  const [slotColors, setSlotColors] = useState<ServerRosterUpdate['slotColors']>();
  const [slotNames, setSlotNames] = useState<ServerRosterUpdate['slotNames']>(initialParticipation?.slotNames);
  const [isCreating, setIsCreating] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [roundPreparationFailed, setRoundPreparationFailed] = useState(false);
  const [storageWarning, setStorageWarning] = useState<OnlineEntryMessage | null>(null);
  const participationRef = useRef(initialParticipation);
  const [error, setError] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<Record<number, CopySlotFeedback | undefined>>({});
  const copyTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  const lastCopyAnnouncementBySlotRef = useRef<Map<number, CopySlotFeedback>>(new Map());
  const nextCopyAttemptIdRef = useRef(0);
  const activeCopyAttemptBySlotRef = useRef<Map<number, number>>(new Map());

  const wsRef = useRef<WebSocket | null>(null);
  const mountedRef = useRef(false);
  const onStartGameRef = useRef(onStartGame);
  const gameStartedRef = useRef(false);
  const missedGameStartRef = useRef(false);
  const rosterRef = useRef<JoinedInfo[]>([]);
  const serverNumPlayersRef = useRef(0);
  const serverGameLiveRef = useRef(false);
  const [serverGameLive, setServerGameLive] = useState(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectionRef = useRef<{ rId: string; slot: number; token: string; name?: string } | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    onStartGameRef.current = onStartGame;
  }, [onStartGame]);

  const saveParticipation = useCallback((value: OnlineParticipation) => {
    participationRef.current = value;
    if (persistParticipation(value)) setStorageWarning(null);
    else if (onPersistenceWarning) onPersistenceWarning('online_restore_unavailable');
    else setStorageWarning('online_restore_unavailable');
  }, [onPersistenceWarning]);

  const takenNames = guestTakenNames(invitationSettings?.takenNames, rejectedTakenNames);
  const guestName = resolveGuestName(reservedName, guestDraft, guestSuggestion, takenNames);
  // A name the room reserved for this seat is valid and read-only: an error left on the draft while
  // the invitation loaded no longer applies, neither in the field nor in the live region, which only
  // speaks of the guest's name in the join form.
  const visibleJoinNameError = reservedName === undefined ? joinNameError : null;
  const visibleAnnouncement = view === 'joining' && reservedName !== undefined ? '' : announcement;

  /** A resolved message must not linger in the live region once the field changes or the step ends. */
  const clearAnnouncement = (): void => {
    if (announcementTimerRef.current !== null) clearTimeout(announcementTimerRef.current);
    announcementTimerRef.current = null;
    setAnnouncement('');
  };

  /** The field keeps the whole input: a name too long once trimmed is refused on validation, never shortened. */
  const updateName = (name: string) => {
    if (reservedName !== undefined) return;
    setGuestDraft(name);
    setJoinNameError(null);
    clearAnnouncement();
    const value = participationRef.current;
    // Keep invalid drafts in the field only. A reload offers the seat suggestion again.
    if (value) saveParticipation({ ...value, name: getPlayerNameIssue(name) === null ? name.trim() : '' });
  };

  const checkGuestName = (name: string): JoinNameError | null => {
    const issue = getPlayerNameIssue(name);
    if (issue !== null) return { kind: issue };
    return reservedName === undefined && isNameTaken(name, takenNames) ? { kind: 'TAKEN', name: name.trim() } : null;
  };

  const announce = (message: string): void => {
    clearAnnouncement();
    announcementTimerRef.current = setTimeout(() => {
      announcementTimerRef.current = null;
      setAnnouncement(message);
    }, ANNOUNCEMENT_DELAY_MS);
  };

  const joinNameAnnouncement = (problem: JoinNameError): string =>
    `${t('join_name_label')} : ${joinNameErrorMessage(t, problem)}`;

  const validateGuestName = (): void => {
    // Keep the refusal in place on pointer down. Removing it on blur moves the submit button.
    if (joinNameError?.kind === 'REJECTED') return;
    const problem = checkGuestName(guestName);
    setJoinNameError(problem);
    if (problem) announce(joinNameAnnouncement(problem));
  };

  const checkReservations = useCallback((
    value: OnlineParticipation, count: number, reservations: ServerRosterUpdate['slotNames'],
    present: ReadonlyArray<Pick<JoinedInfo, 'slot' | 'name'>>,
  ) => {
    const next = reconcileSlotNames(value, count, reservations, present);
    if (next === null) {
      console.error('[OnlineLobby] Inconsistent seat reservations');
      setError(t('round_new_game_required'));
    }
    return next;
  }, [t]);

  /** Validate the entire update before changing the UI, cache, retry or game state. */
  const acceptReservations = useCallback((
    count: number, reservations: ServerRosterUpdate['slotNames'], present: JoinedInfo[], accepted: boolean,
  ): boolean => {
    const value = participationRef.current;
    if (!value) return false;
    const next = checkReservations(value, count, reservations, present);
    if (next === null) return false;
    const name = next[value.slot] ?? value.name;
    if (next[value.slot] && connectionRef.current) connectionRef.current.name = undefined;
    const engaged = value.engaged || accepted;
    if (engaged !== value.engaged || next.some((entry, i) => entry !== value.slotNames?.[i])) {
      saveParticipation({ ...value, slotNames: next, name, engaged });
      setSlotNames(next);
    }
    return true;
  }, [checkReservations, saveParticipation]);

  /** Focuses the guest's name field now, or as soon as the join form mounts again. */
  const focusJoinName = useCallback((): void => {
    const input = joinNameInputRef.current;
    if (input?.isConnected) {
      joinFocusPendingRef.current = false;
      input.focus();
      input.select();
    } else {
      joinFocusPendingRef.current = true;
    }
  }, []);

  const registerJoinNameInput = useCallback((el: HTMLInputElement | null): void => {
    joinNameInputRef.current = el;
    if (el && joinFocusPendingRef.current) {
      joinFocusPendingRef.current = false;
      el.focus();
      el.select();
    }
  }, []);

  const handleNameRejected = useCallback((message: JoinNameRejectedMessage): void => {
    connectionRef.current = null;
    const suggestion = suggestionAfterRejection(t, message, guestSeat);
    setRejectedTakenNames(message.takenNames);
    setGuestDraft(suggestion);
    setJoinNameError({ kind: 'REJECTED', reason: message.reason, name: message.name });
    setConnected(false);
    setView('joining');
    const value = participationRef.current;
    if (value) saveParticipation({ ...value, name: knownSlotNames(value)[value.slot] ?? suggestion, engaged: false });
    focusJoinName();
  }, [focusJoinName, guestSeat, saveParticipation, setView, t]);

  /** A 4409 close without a readable refusal: the guest gets the form back, with their draft. */
  const handleUnreadableNameRejection = useCallback((): void => {
    console.error('[OnlineLobby] Join closed with code 4409 without a readable JOIN_NAME_REJECTED message');
    const value = participationRef.current;
    if (value?.engaged) saveParticipation({ ...value, engaged: false });
    setError(t('room_error_generic'));
    setView('joining');
    focusJoinName();
  }, [focusJoinName, saveParticipation, setView, t]);

  const clearReconnectTimer = useCallback((): void => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const expectedHumansToStart = useCallback((): number => {
    if (slotsInfo.length > 0) {
      return slotsInfo.filter((s) => s.type === 'human').length;
    }
    return serverNumPlayersRef.current || numPlayers || 2;
  }, [numPlayers, slotsInfo]);

  const isRosterReadyToStart = useCallback(
    (rosterEntries: JoinedInfo[]): boolean => {
      const humansJoined = rosterEntries.filter((r) => r.type === 'human').length;
      return humansJoined >= expectedHumansToStart();
    },
    [expectedHumansToStart],
  );

  const requestGameStartCatchUp = useCallback((ws: WebSocket): void => {
    if (gameStartedRef.current || ws.readyState !== WebSocket.OPEN) return;
    missedGameStartRef.current = true;
    ws.send(JSON.stringify({
      type: 'REQUEST_GAME_START',
      protocolVersion: ONLINE_PROTOCOL_VERSION,
      roundNumber: 0,
      lastSeenShotId: 0,
      lastAppliedShopEpoch: 0,
    }));
  }, []);

  /** Removes the last seats, or adds AI seats named like the local menu, each with a free color. */
  const withSeatCount = (configs: LobbySlotConfig[], host: string, n: 2 | 3 | 4): LobbySlotConfig[] => {
    if (configs.length >= n) return configs.slice(0, n);
    const used = new Set(configs.map((slot) => slot.color));
    const available = TANK_COLOR_POOL.filter((color) => !used.has(color));
    const next = [...configs];
    for (const color of available.slice(0, n - configs.length)) {
      const index = next.length;
      next.push({ type: 'ai', aiProfile: DEFAULT_AI_PROFILE, id: `slot-${index}`, color });
      next[index] = { ...next[index], name: lobbyAiName(t, DEFAULT_AI_PROFILE, next, host, index) };
    }
    return next;
  };

  // Keep slotConfigs in sync with numPlayers (exact same pattern as local MainMenu — no setState inside effect)
  const changeNumPlayers = (n: 2 | 3 | 4): void => {
    if (n === numPlayers) return;
    // Validate the count change against the visible draft. Commit it against the latest seats so
    // a queued color update survives the same batch.
    const next = withSeatCount(slotConfigs, hostName, n);
    setNumPlayers(n);
    setSlotConfigs((prev, host) => withSeatCount(prev, host, n));
    // Removed seats take their errors along; a duplicate they shared shows on a remaining seat.
    // No field changed, so no untouched error is revealed.
    nameValidation.validateNames(undefined, namedLobbySeats(next, hostName), { revealAllInvalid: false });
    // An error announced on blur may refer to a seat that was just removed.
    if (hostSeatIndex(next) < 0) announce(t('lobby_requires_human'));
    else if (n < numPlayers) clearAnnouncement();
  };

  /** A new AI profile replaces this seat's name, even a custom one, without renumbering the others. */
  const withController = (
    prev: typeof creation,
    idx: number,
    controller: 'human' | AiProfile,
  ): typeof creation => {
    const current = prev.slotConfigs[idx];
    if (!current) return prev;
    const configs = [...prev.slotConfigs];
    const seat = { id: current.id, color: current.color };
    if (controller === 'human') {
      configs[idx] = { ...seat, type: 'human' };
    } else {
      configs[idx] = { ...seat, type: 'ai', aiProfile: controller };
      const name = lobbyAiName(t, controller, configs, prev.hostName, idx);
      configs[idx] = { ...configs[idx], name };
    }
    // Only a move generates a new suggestion. Keep edits even across a period with no human seats.
    const host = hostSeatIndex(configs);
    const suggest = !prev.hostNameEdited && host >= 0 && host !== hostSeatIndex(prev.slotConfigs);
    const name = suggest
      ? getFreeHumanName(t, host + 1, configs.map((seat) => seat.name ?? ''))
      : prev.hostName;
    return { ...prev, slotConfigs: configs, hostName: name };
  };

  const changeSlotController = (idx: number, controller: 'human' | AiProfile): void => {
    const current = slotConfigs[idx];
    if (!current) return;
    // Validate against the visible draft, and apply the controller change to the latest state.
    const next = withController(creation, idx, controller);
    setCreation((prev) => withController(prev, idx, controller));
    // The changed seat's field: the host's when this seat now holds the host, its own for an AI. A
    // guest seat has none, so the other fields keep their errors where they were.
    const host = hostSeatIndex(next.slotConfigs);
    const changedId = idx === host ? HOST_NAME_ID : current.id;
    nameValidation.validateNames(changedId, namedLobbySeats(next.slotConfigs, next.hostName));
    if (host < 0) announce(t('lobby_requires_human'));
    else clearAnnouncement();
  };

  const setHostName = (value: string): void => {
    const host = namedSeats.find((entry) => entry.isHuman);
    if (host) nameValidation.beginNameEdit(host);
    clearAnnouncement();
    setHostNameValue(value);
  };

  const setAiName = (idx: number, value: string): void => {
    const seat = slotConfigs[idx];
    const named = seat && namedSeats.find((entry) => entry.id === seat.id);
    if (!seat || !named) return;
    nameValidation.beginNameEdit(named);
    clearAnnouncement();
    setSlotConfigs((prev) => prev.map((slot, index) =>
      index === idx ? { ...slot, name: value } : slot));
  };

  const hostSlotForCreate = hostSeatIndex(slotConfigs);
  const createNameErrors = namesErrorMessages(t, namedSeats, slotConfigs, nameValidation.visibleErrorIds);

  const announceCreateNameError = (id: string): void => {
    const seat = id === HOST_NAME_ID ? hostSlotForCreate : slotConfigs.findIndex((cfg) => cfg.id === id);
    const messages = namesErrorMessages(t, namedSeats, slotConfigs, new Set([id]));
    const message = messages[id];
    if (message === undefined || seat < 0) return;
    const label = id === HOST_NAME_ID ? t('host_name_label') : t('lobby_ai_name_label', { num: seat + 1 });
    announce(`${label} : ${message}`);
  };

  /** Validates the field the host leaves and announces its error, as the local menu does. */
  const handleCreateNameBlur = (id: string): void => {
    nameValidation.validateNames(id);
    announceCreateNameError(id);
  };

  const canCreate = slotConfigs.every((c) => c.type === 'human' || !!c.aiProfile);

  const handleServerGameStart = useCallback(
    (start: Extract<ServerGameMessage, { type: 'GAME_START' }>, rId: string, slot: number, token: string, ws: WebSocket) => {
      if (gameStartedRef.current) return;
      const names = start.players.map(player => player.name);
      if (!acceptReservations(names.length, names, [], true)) return;
      gameStartedRef.current = true;
      clearReconnectTimer();

      const localPlayerId = start.players[slot].id;

      onStartGameRef.current(start.players as Player[], {
        roomId: rId,
        localPlayerId,
        gameMode: 'online',
        freeAdvisor: start.freeAdvisor,
        freeWeapons: start.freeWeapons,
        initialMap: start.map,
        initialCurrentPlayerIndex: start.currentPlayerIndex,
        slot,
        token,
        ws, // Transmet la WebSocket ouverte pour la réutiliser en combat
      });

      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    },
    [acceptReservations, clearReconnectTimer],
  );

  const connectWebSocketRef = useRef<(rId: string, slot: number, token: string, name?: string) => void>(() => {});

  const scheduleReconnect = useCallback(() => {
    if (gameStartedRef.current || !connectionRef.current) return;
    clearReconnectTimer();
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      const p = connectionRef.current;
      if (!p || gameStartedRef.current) return;
      connectWebSocketRef.current(p.rId, p.slot, p.token, p.name);
    }, 2000);
  }, [clearReconnectTimer]);

  // Core WS connection + protocol handling (MVP)
  const connectWebSocket = useCallback(
    (rId: string, slot: number, token: string, nameForClaim?: string) => {
      connectionRef.current = { rId, slot, token, name: nameForClaim };
      clearReconnectTimer();

      if (wsRef.current) {
        try {
          wsRef.current.onclose = null;
          wsRef.current.onmessage = null;
          wsRef.current.close();
        } catch {
          // ignore close errors
        }
      }

      const params = new URLSearchParams({ protocolVersion: String(ONLINE_PROTOCOL_VERSION), slot: String(slot), token });
      if (nameForClaim !== undefined) params.set('name', nameForClaim);
      const wsUrl = `${getOnlineWsBase()}/api/rooms/${encodeURIComponent(rId)}/ws?${params}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      // Set once this connection reads a refusal: its 4409 close then has nothing more to show.
      let nameRefusalRead = false;

      const cleanup = () => {
        if (wsRef.current === ws) {
          ws.close();
          wsRef.current = null;
        }
      };

      ws.onopen = () => {
        setConnected(true);
        setError(null);
        // Reconnect or late attach: pull GAME_START if the match already went live.
        if (
          missedGameStartRef.current ||
          serverGameLiveRef.current ||
          isRosterReadyToStart(rosterRef.current)
        ) {
          requestGameStartCatchUp(ws);
        }
      };

      ws.onmessage = (ev) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          return;
        }

        if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) return;
        if (isStrictOnlineMessage(parsed) && parsed.type === 'ROUND_PREPARATION_FAILED') {
          setRoundPreparationFailed(parsed.reason === 'EXHAUSTED');
          setError(t(parsed.reason === 'NEW_GAME_REQUIRED' ? 'round_new_game_required' : 'round_preparation_failed'));
          return;
        }
        if (isStrictOnlineMessage(parsed) && parsed.type === 'PROTOCOL_MISMATCH') {
          setError(t('protocol_mismatch_body'));
          connectionRef.current = null;
          return;
        }
        if (isStrictOnlineMessage(parsed) && parsed.type === 'JOIN_NAME_REJECTED') {
          nameRefusalRead = true;
          clearReconnectTimer();
          handleNameRejected(parsed);
          return;
        }
        if (parsed.type === 'ROSTER_UPDATE') {
          if (!isServerRosterUpdate(parsed)) return;
          const accepted = parsed.roster.some((entry) => entry.slot === slot && entry.type === 'human');
          if (!acceptReservations(parsed.numPlayers, parsed.slotNames, parsed.roster, accepted)) return;
          setRoster(parsed.roster);
          setSlotColors(parsed.slotColors);
          rosterRef.current = parsed.roster;
          serverNumPlayersRef.current = parsed.numPlayers;
          setRoomSettings({
            numPlayers: parsed.numPlayers,
            freeWeapons: parsed.freeWeapons,
            freeAdvisor: parsed.freeAdvisor,
          });

          const rosterComplete = isRosterReadyToStart(parsed.roster);

          if (parsed.gameStarted) {
            serverGameLiveRef.current = true;
            setServerGameLive(true);
          }
          if (parsed.gameStarted || rosterComplete) {
            requestGameStartCatchUp(ws);
          }
        }

        if (parsed.type === 'GAME_START') {
          if (!isStrictOnlineMessage(parsed) || parsed.type !== 'GAME_START') {
            console.error('[Lobby] Invalid GAME_START map');
            setError(t('round_new_game_required'));
            return;
          }
          handleServerGameStart(parsed, rId, slot, token, ws);
        }
      };

      ws.onerror = () => {
        setError(t('room_error_generic'));
        setConnected(false);
      };

      ws.onclose = (ev: CloseEvent) => {
        setConnected(false);
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (ev.code === 4402) {
          setError(t('protocol_mismatch_body'));
          connectionRef.current = null;
          return;
        }
        if (ev.code === JOIN_NAME_REJECTED_CLOSE_CODE) {
          connectionRef.current = null;
          // A missing or unreadable refusal must not leave the guest waiting on a closed room.
          if (!nameRefusalRead) handleUnreadableNameRejection();
          return;
        }
        if (ev.code === 4001 || (typeof ev.reason === 'string' && ev.reason.includes('replaced'))) {
          connectionRef.current = null;
          return;
        }
        if (!gameStartedRef.current && connectionRef.current) {
          scheduleReconnect();
        }
      };

      return cleanup;
    },
    [clearReconnectTimer, handleNameRejected, handleServerGameStart, handleUnreadableNameRejection,
      isRosterReadyToStart, acceptReservations, requestGameStartCatchUp, scheduleReconnect, t],
  );

  useEffect(() => {
    connectWebSocketRef.current = connectWebSocket;
  }, [connectWebSocket]);

  // Keep latest callbacks in refs so the catch-up interval does not re-subscribe every render.
  const isRosterReadyToStartRef = useRef(isRosterReadyToStart);
  const requestGameStartCatchUpRef = useRef(requestGameStartCatchUp);
  useEffect(() => {
    isRosterReadyToStartRef.current = isRosterReadyToStart;
    requestGameStartCatchUpRef.current = requestGameStartCatchUp;
  }, [isRosterReadyToStart, requestGameStartCatchUp]);

  // Retry GAME_START catch-up while the match is live but this tab missed the broadcast
  useEffect(() => {
    if (view !== 'waiting' && view !== 'joining') return;
    const retryId = setInterval(() => {
      if (gameStartedRef.current) return;
      const ws = wsRef.current;
      if (ws?.readyState !== WebSocket.OPEN) return;

      const shouldRetry =
        missedGameStartRef.current ||
        serverGameLiveRef.current ||
        isRosterReadyToStartRef.current(rosterRef.current);
      if (!shouldRetry) return;

      requestGameStartCatchUpRef.current(ws);
    }, 2000);
    return () => clearInterval(retryId);
  }, [view]);

  // Cleanup WS and copy feedback timers on unmount
  useEffect(() => {
    const currentWsRef = wsRef;
    const copyTimers = copyTimersRef.current;
    const activeCopyAttempts = activeCopyAttemptBySlotRef.current;
    const lastCopyAnnouncements = lastCopyAnnouncementBySlotRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearReconnectTimer();
      if (announcementTimerRef.current !== null) clearTimeout(announcementTimerRef.current);
      for (const timer of copyTimers.values()) {
        clearTimeout(timer);
      }
      copyTimers.clear();
      activeCopyAttempts.clear();
      lastCopyAnnouncements.clear();
      connectionRef.current = null;
      if (currentWsRef.current && !gameStartedRef.current) {
        currentWsRef.current.onclose = null;
        currentWsRef.current.onmessage = null;
        currentWsRef.current.onopen = null;
        currentWsRef.current.onerror = null;
        currentWsRef.current.close();
        currentWsRef.current = null;
      }
    };
  }, [clearReconnectTimer]);

  const restorePreview = checkReservation ? invitationSettings : null;
  const restoreSeat = useEffectEvent((value: OnlineParticipation) => {
    const confirmed = restorePreview?.reservedName;
    if (confirmed && !acceptReservations(restorePreview.numPlayers, undefined,
      [{ slot: value.slot, name: confirmed, type: 'human' }], true)) return;
    const claim = checkReservation && !confirmed && getPlayerNameIssue(value.name) === null
      ? value.name.trim() : undefined;
    connectWebSocketRef.current(value.room, value.slot, value.token, claim);
  });
  useEffect(() => {
    if (!initialParticipation?.engaged || restorePreview === undefined) return;
    let active = true;
    queueMicrotask(() => {
      if (active) restoreSeat(initialParticipation);
    });
    return () => { active = false; };
  }, [initialParticipation, restorePreview]);

  // --- Create room (host) ---
  /** Validates the host's choices, then creates the room; a blocked attempt moves focus to the problem. */
  const handleCreateRoom = async (): Promise<void> => {
    if (!canCreate || isCreating) return;
    const hostSlot = hostSeatIndex(slotConfigs);
    // Render the errors before moving focus: the focused field must already reference its message.
    // Every invalid name shows its error, so a blocked attempt always has a field to focus; the
    // pending field only decides which seat of a duplicate carries it.
    const namesAreValid = flushSync(() =>
      nameValidation.validateNames(nameValidation.pendingPlayerId(), namedSeats, { revealAllInvalid: true }));
    if (hostSlot < 0 || !namesAreValid) {
      focusFirstInvalidCreateField(hostSlot);
      return;
    }
    await createRoom(hostSlot);
  };

  /**
   * Without a human seat, the first seat's controller; otherwise the first name field, in seat
   * order, that carries an error as the validation placed it. In a duplicate group, that is the
   * field already showing the error, such as the one just left, not always the group's last seat.
   */
  const focusFirstInvalidCreateField = (hostSlot: number): void => {
    const id = hostSlot < 0 ? 'controller-0' : namedSeats.find(({ id }) =>
      createFieldsRef.current.get(id)?.getAttribute('aria-invalid') === 'true')?.id;
    if (id === undefined) return;
    const target = createFieldsRef.current.get(id);
    if (!target) return;
    if (target.ownerDocument.activeElement === target) {
      // Button activation can leave the invalid field focused. There is no new focus announcement.
      if (hostSlot < 0) announce(t('lobby_requires_human'));
      else announceCreateNameError(id);
    } else {
      target.focus();
      // Focus conveys the associated error, including if moving it triggered another blur.
      clearAnnouncement();
    }
    if (target instanceof HTMLInputElement) target.select();
  };

  const registerCreateField = useCallback((id: string, el: HTMLInputElement | HTMLSelectElement | null): void => {
    if (el) createFieldsRef.current.set(id, el);
    else createFieldsRef.current.delete(id);
  }, []);

  const createRoom = async (hostSlot: number) => {
    setIsCreating(true);
    setError(null);
    clearAnnouncement();

    try {
      const payload = {
        numPlayers,
        // The host names their own seat (the first human one) and every AI; guests choose their own.
        slots: slotConfigs.map((cfg, index) => ({
          type: cfg.type,
          ...(cfg.type === 'ai' ? { aiProfile: cfg.aiProfile } : {}),
          color: cfg.color,
          ...(index === hostSlot ? { name: hostName.trim() } : {}),
          ...(cfg.type === 'ai' ? { name: (cfg.name ?? '').trim() } : {}),
        })),
        freeAdvisor,
        freeWeapons,
        // Send the current origin so the server can generate correct shareable links (important for local dev on localhost:5173)
        origin: typeof window !== 'undefined' ? window.location.origin : undefined,
      };

      const res = await fetch(`${getOnlineApiBase()}/api/rooms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        console.error('[OnlineLobby] Create room failed with status', res.status);
        setError(t(res.status === 400 ? 'room_error_invalid_configuration' : 'room_error_generic'));
        return;
      }

      const response: unknown = await res.json();
      if (!mountedRef.current) return;
      const host = parseCreatedParticipation(response);
      const settings = readRoomSettingsResponse(response);
      if (!host || !settings || settings.numPlayers !== host.slots.length || host.slot !== hostSlot) {
        throw new Error('Invalid room response');
      }
      setRoomSettings(settings);
      setRoomId(host.room);
      setSlotsInfo(host.slots);

      // The host takes the first human seat. They can also copy any other link.
      mySlotRef.current = host.slot;
      myTokenRef.current = host.token;
      setHostNameValue(host.name);
      saveParticipation(host);

      // Switch to waiting view immediately (host also "joins" their slot via WS)
      setView('waiting');
      connectWebSocket(host.room, host.slot, host.token);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error('[OnlineLobby] Failed to create room (is the worker running on port 8787?):', errorMessage);
      setError(t('room_error_generic'));
    } finally {
      setIsCreating(false);
    }
  };

  // --- Join flow (from link or manual) ---
  const handleJoin = async () => {
    // Wait for the preview lookup to settle. A failed lookup (null) still allows joining.
    if (view !== 'joining' || invitationSettings === undefined) return;
    if (!roomId || mySlotRef.current === null || !myTokenRef.current || isJoining) return;
    const problem = checkGuestName(guestName);
    if (problem) {
      const input = joinNameInputRef.current;
      const hadFocus = input !== null && input.ownerDocument.activeElement === input;
      // Render the error before moving focus: the focused field must already reference its message.
      flushSync(() => setJoinNameError(problem));
      focusJoinName();
      // Focus reads the field's error out. A field that already had focus (Enter or pointer click
      // kept on the field) is not read again, so the live region says it; moving focus cancels any
      // pending blur announcement.
      if (hadFocus) announce(joinNameAnnouncement(problem));
      else clearAnnouncement();
      return;
    }
    const name = guestName.trim();
    setIsJoining(true);
    setError(null);
    setJoinNameError(null);
    clearAnnouncement();

    try {
      // Engaged only once the room accepts the name (ROSTER_UPDATE or GAME_START).
      const candidate: OnlineParticipation = { ...participationRef.current, version: 1, room: roomId, slot: mySlotRef.current,
        token: myTokenRef.current, name, engaged: false,
        mode: initialParticipation?.mode ?? 'guest', slots: slotsInfo };
      if (invitationSettings?.reservedName) {
        const next = checkReservations(candidate, invitationSettings.numPlayers, undefined,
          [{ slot: candidate.slot, name: invitationSettings.reservedName }]);
        if (next === null) return;
        candidate.slotNames = next;
        setSlotNames(next);
      }
      saveParticipation(candidate);
      connectWebSocket(roomId, mySlotRef.current, myTokenRef.current, reservedName === undefined ? name : undefined);
      setView('waiting');
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error('[OnlineLobby] Failed to initiate join:', errorMessage);
      setError(t('room_error_generic'));
    } finally {
      setIsJoining(false);
    }
  };

  // --- Copy helper ---
  const invalidateSlotCopyAttempt = useCallback((slot: number): number => {
    nextCopyAttemptIdRef.current += 1;
    const attemptId = nextCopyAttemptIdRef.current;
    activeCopyAttemptBySlotRef.current.set(slot, attemptId);
    const previousTimer = copyTimersRef.current.get(slot);
    if (previousTimer !== undefined) {
      clearTimeout(previousTimer);
      copyTimersRef.current.delete(slot);
    }
    return attemptId;
  }, []);

  const dismissCopyFeedback = useCallback((slot: number) => {
    invalidateSlotCopyAttempt(slot);
    setCopyFeedback((prev) => {
      if (!(slot in prev)) return prev;
      const next = { ...prev };
      delete next[slot];
      return next;
    });
  }, [invalidateSlotCopyAttempt]);

  const copyLink = async (url: string | null, slot: number) => {
    if (!url) return;
    const attemptId = invalidateSlotCopyAttempt(slot);

    let status: CopySlotStatus = 'copied';
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(url);
    } catch {
      status = 'failed';
    }

    if (!mountedRef.current || activeCopyAttemptBySlotRef.current.get(slot) !== attemptId) {
      return;
    }

    const previousAnnouncement = lastCopyAnnouncementBySlotRef.current.get(slot);
    const announcement = {
      status,
      appendAnnouncementSpace: previousAnnouncement?.status === status && !previousAnnouncement.appendAnnouncementSpace,
    };
    lastCopyAnnouncementBySlotRef.current.set(slot, announcement);

    setCopyFeedback((prev) => ({
      ...prev,
      [slot]: announcement,
    }));

    if (status === 'copied') {
      const timer = setTimeout(() => {
        if (copyTimersRef.current.get(slot) === timer) {
          copyTimersRef.current.delete(slot);
        }
        if (!mountedRef.current || activeCopyAttemptBySlotRef.current.get(slot) !== attemptId) {
          return;
        }
        setCopyFeedback((prev) => {
          const next = { ...prev };
          delete next[slot];
          return next;
        });
      }, 2000);
      copyTimersRef.current.set(slot, timer);
    }
  };

  const updateSlot = (idx: number, patch: Pick<LobbySlotConfig, 'color'>) => {
    setSlotConfigs((prev) => {
      if (!isTankColor(patch.color) || prev.some((slot, index) => index !== idx && slot.color === patch.color)) return prev;
      return prev.map((slot, index) => index === idx ? { ...slot, color: patch.color } : slot);
    });
  };

  const leaveRoom = () => {
    connectionRef.current = null;
    clearReconnectTimer();
    clearAnnouncement();
    for (const timer of copyTimersRef.current.values()) {
      clearTimeout(timer);
    }
    copyTimersRef.current.clear();
    activeCopyAttemptBySlotRef.current.clear();
    lastCopyAnnouncementBySlotRef.current.clear();
    setCopyFeedback({});
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    onExitToLocalMenu?.();
  };

  return {
    view,
    roundPreparationFailed,
    retryPreparation: () => {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        setError(null);
        setRoundPreparationFailed(false);
        requestGameStartCatchUp(ws);
      }
    },
    numPlayers,
    freeAdvisor,
    freeWeapons,
    setFreeAdvisorPreference,
    setFreeWeapons,
    roomSettings: resolveLobbyRoomSettings(view, roomSettings,
      checkReservation && view === 'waiting' ? undefined : invitationSettings),
    invitationColor: invitationSettings?.color,
    initialSlot,
    slotConfigs,
    hostName,
    setHostName,
    setAiName,
    changeSlotController,
    hostSlotForCreate,
    createNameErrors,
    createConflictSourceIds: nameValidation.conflictSourceIds,
    registerCreateField,
    onCreateNameFocus: nameValidation.focusName,
    onCreateNameBlur: handleCreateNameBlur,
    announcement: visibleAnnouncement,
    roomId,
    myName: guestName,
    reservedName,
    setMyName: updateName,
    validateMyName: validateGuestName,
    joinNameError: visibleJoinNameError,
    registerJoinNameInput,
    slotsInfo,
    roster,
    slotColors,
    slotNames,
    isCreating,
    isJoining,
    error,
    storageWarning,
    copyFeedback,
    serverGameLive,
    connected,
    canCreate,
    isJoinMode,
    changeNumPlayers,
    handleCreateRoom,
    handleJoin,
    copyLink,
    dismissCopyFeedback,
    updateSlot,
    leaveRoom,
    onExitToLocalMenu,
  };
}

export type OnlineLobbyViewModel = ReturnType<typeof useOnlineLobby>;
