import { useCallback, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { TankColor } from '../game/tankColors';
import { VGA_PALETTE } from '../types/game';
import type { LobbyRoomSettings } from '../types/room';
import { getTankColorName } from './accessibleColor';
import { joinNameErrorMessage } from './lobbyNames';
import type { CopySlotFeedback, JoinedInfo, JoinNameError, LobbyView, SlotUI } from './onlineLobbyTypes';
import { TankPreview } from './TankPreview';

const AI_SLOT_KEYS = {
  'v1-random': 'slot_ai_simple',
  'v2-heuristic': 'slot_ai_ok',
  'v3-sniper': 'slot_ai_sniper',
  'v4-smart': 'slot_ai_expert',
} as const;

export interface OnlineLobbyWaitingProps {
  view: LobbyView;
  roomId: string | null;
  numPlayers: 2 | 3 | 4;
  roomSettings?: LobbyRoomSettings | null;
  invitationColor?: TankColor;
  myName: string;
  setMyName: (name: string) => void;
  /** Name the room already reserved for this seat: shown read-only, confirmed without retyping. */
  reservedName?: string;
  joinNameError?: JoinNameError | null;
  onMyNameBlur?: () => void;
  registerNameInput?: (el: HTMLInputElement | null) => void;
  slotsInfo: SlotUI[];
  roster: JoinedInfo[];
  slotColors?: readonly TankColor[];
  /** Reserved name per seat (null while a guest seat is free). */
  slotNames?: ReadonlyArray<string | null>;
  isJoining: boolean;
  copyFeedback: Record<number, CopySlotFeedback | undefined>;
  serverGameLive: boolean;
  connected: boolean;
  initialSlot?: number;
  onJoin: () => void;
  onCopyLink: (url: string | null, slot: number) => void;
  onDismissCopyFeedback: (slot: number) => void;
  onLeaveRoom: () => void;
}

function InviteActions({
  slot,
  slotLabel,
  url,
  feedback,
  onCopyLink,
  onDismissCopyFeedback,
}: Pick<OnlineLobbyWaitingProps, 'onCopyLink' | 'onDismissCopyFeedback'> & {
  slot: number;
  slotLabel: string;
  url: string;
  feedback: CopySlotFeedback | undefined;
}) {
  const { t } = useTranslation();
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const fallbackRef = useCallback((fallback: HTMLDivElement | null) => {
    if (!fallback) return;
    return () => {
      // Move focus before React removes the focused control from the DOM.
      if (fallback.contains(fallback.ownerDocument.activeElement)) {
        copyButtonRef.current?.focus();
      }
    };
  }, []);
  const message = feedback
    ? t(feedback.status === 'copied' ? 'link_copied' : 'link_copy_failed')
      + (feedback.appendAnnouncementSpace ? '\u00A0' : '')
    : '';

  return (
    <div className="lobby-wait-slot-actions">
      <button
        ref={copyButtonRef}
        type="button"
        className="lobby-action-btn"
        data-copied={feedback?.status === 'copied' ? '' : undefined}
        data-failed={feedback?.status === 'failed' ? '' : undefined}
        onClick={() => onCopyLink(url, slot)}
      >
        {t('copy_link')}{' '}
        <span className="visually-hidden">— {slotLabel}</span>
      </button>
      <span role="status" className="lobby-copy-status" data-status={feedback?.status}>
        {message}
      </span>
      <a href={url} target="_blank" rel="noopener noreferrer" className="lobby-action-link" style={{ color: VGA_PALETTE.ELECTRIC_CYAN }}>
        {t('open_link')}{' '}
        <span className="visually-hidden">— {slotLabel}</span>
      </a>
      {feedback?.status === 'failed' && (
        <div ref={fallbackRef} className="lobby-copy-fallback">
          <input
            type="text"
            readOnly
            value={url}
            aria-label={t('invite_url_label', { num: slot + 1 })}
            className="lobby-copy-fallback-url"
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            className="lobby-action-btn lobby-copy-fallback-close"
            onClick={() => {
              onDismissCopyFeedback(slot);
              copyButtonRef.current?.focus();
            }}
          >
            {t('copy_fallback_close')}{' '}
            <span className="visually-hidden">— {slotLabel}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function RoomSettingsSummary({ settings }: { readonly settings: LobbyRoomSettings | null | undefined }) {
  const { t } = useTranslation();
  return (
    <div style={{ marginBottom: 8, fontSize: 12 }}>
      {settings ? (
        <>
          <div>{t(settings.freeWeapons ? 'lobby_weapons_free' : 'lobby_weapons_standard')}</div>
          <div>{t(settings.freeAdvisor ? 'lobby_advisor_free' : 'lobby_advisor_paid')}</div>
        </>
      ) : t(settings === null ? 'lobby_settings_unavailable' : 'lobby_settings_loading')}
    </div>
  );
}

function LobbyTankColor({ color, preview = false }: { color: TankColor; preview?: boolean }) {
  const { t } = useTranslation();
  return (
    <span className="lobby-tank-color">
      {preview ? <TankPreview color={color} /> : (
        <span className="lobby-tank-color-dot" aria-hidden="true" style={{ backgroundColor: color }} />
      )}
      {getTankColorName(color, t)}
    </span>
  );
}

type LobbyInvitationsProps = Pick<OnlineLobbyWaitingProps,
  'slotsInfo' | 'slotColors' | 'slotNames' | 'roster' | 'copyFeedback' | 'onCopyLink' | 'onDismissCopyFeedback'
>;

function aiProfileLabel(t: ReturnType<typeof useTranslation>['t'], profile: string | undefined): string {
  if (profile && Object.hasOwn(AI_SLOT_KEYS, profile)) {
    return t(AI_SLOT_KEYS[profile as keyof typeof AI_SLOT_KEYS]);
  }
  return t('lobby_slot_ai', { profile: profile ?? '' }).trim();
}

function LobbyInvitations({ slotsInfo, slotColors, slotNames, roster, copyFeedback, onCopyLink, onDismissCopyFeedback }: LobbyInvitationsProps) {
  const { t } = useTranslation();
  const liveColors = new Map(roster.map((entry) => [entry.slot, entry.color]));
  const liveNames = new Map(roster.map((entry) => [entry.slot, entry.name]));
  const colorsInUse = new Set(liveColors.values());
  // The host occupies the first human seat (#491).
  const hostSlot = slotsInfo.find((slot) => slot.type === 'human')?.slot;

  const formatSlotRole = (slot: SlotUI): string => {
    if (slot.type === 'human') {
      return slot.slot === hostSlot ? t('your_slot') : t('controller_human');
    }
    return aiProfileLabel(t, slot.aiProfile);
  };

  return (
    <div style={{ marginBottom: 10 }}>
      <h2 className="lobby-section-heading">{t('room_created')}</h2>
      <ul className="lobby-list" role="list">
        {slotsInfo.map((slot) => {
          const slotLabel = t('slot_label', { num: slot.slot + 1 });
          const restoredColor = colorsInUse.has(slot.color) ? undefined : slot.color;
          const color = slotColors?.[slot.slot] ?? liveColors.get(slot.slot) ?? restoredColor;
          // A confirmed name stays shown even while its guest is disconnected. The names reserved at
          // creation (host and AIs) show before the first roster update, as the colors do.
          const reservedName = slotNames?.[slot.slot] ?? liveNames.get(slot.slot) ?? slot.name;
          return (
            <li key={slot.slot} className="lobby-wait-slot-row">
              <span className="lobby-wait-slot-label" style={{ color: slot.type === 'human' ? VGA_PALETTE.FLASH_GREEN : '#AAAAAA' }}>
                {slotLabel} — {formatSlotRole(slot)}
                {reservedName && <> : <bdi>{reservedName}</bdi></>}
              </span>
              {color && <LobbyTankColor color={color} />}
              {slot.url ? (
                <InviteActions
                  slot={slot.slot}
                  slotLabel={slotLabel}
                  url={slot.url}
                  feedback={copyFeedback[slot.slot]}
                  onCopyLink={onCopyLink}
                  onDismissCopyFeedback={onDismissCopyFeedback}
                />
              ) : <span style={{ color: '#AAAAAA' }}>{t('lobby_ai_no_link')}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

type LobbyGuestPreviewProps = Pick<OnlineLobbyWaitingProps, 'initialSlot' | 'invitationColor' | 'slotColors' | 'roster'>;

function LobbyGuestPreview({ initialSlot, invitationColor, slotColors, roster }: LobbyGuestPreviewProps) {
  const assignedColor = initialSlot === undefined ? undefined : slotColors?.[initialSlot];
  const guest = roster.find((entry) => entry.slot === initialSlot);
  if (guest && (assignedColor ?? guest.color)) return null;

  const color = assignedColor ?? invitationColor;
  return color ? (
    <div className="lobby-invitation-color"><LobbyTankColor color={color} preview /></div>
  ) : null;
}

type LobbyJoinFormProps = Pick<OnlineLobbyWaitingProps,
  'initialSlot' | 'roomSettings' | 'myName' | 'setMyName' | 'isJoining' | 'onJoin'
  | 'reservedName' | 'joinNameError' | 'onMyNameBlur' | 'registerNameInput'
>;

function LobbyJoinForm({
  initialSlot = 0, roomSettings, myName, setMyName, isJoining, onJoin,
  reservedName, joinNameError, onMyNameBlur, registerNameInput,
}: LobbyJoinFormProps) {
  const { t } = useTranslation();
  const joinNameId = useId();
  const errorId = useId();
  const reservedHintId = useId();
  // The name is validated on blur and submit, whole: no `maxLength`, which would silently cut a paste.
  // Only the pending preview or an attempt in progress blocks the button.
  const canJoin = roomSettings !== undefined && !isJoining;
  const errorMessage = joinNameError ? joinNameErrorMessage(t, joinNameError) : undefined;
  const describedBy = [reservedName !== undefined ? reservedHintId : '', errorMessage ? errorId : '']
    .filter(Boolean).join(' ') || undefined;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (canJoin) onJoin();
      }}
      style={{ marginBottom: 12 }}
    >
      <div style={{ marginBottom: 6 }}>{t('you_are_player', { num: initialSlot + 1, slot: initialSlot })}</div>
      <label htmlFor={joinNameId} className="lobby-name-label">
        {t('join_name_label')}
      </label>
      <input
        ref={registerNameInput}
        id={joinNameId}
        name="playerName"
        type="text"
        className={`lobby-name-input${errorMessage ? ' retro-input-error' : ''}`}
        placeholder={t('enter_name_placeholder')}
        autoComplete="nickname"
        enterKeyHint="done"
        spellCheck={false}
        value={myName}
        readOnly={reservedName !== undefined}
        aria-invalid={errorMessage !== undefined}
        aria-describedby={describedBy}
        onChange={(event) => setMyName(event.target.value)}
        onBlur={onMyNameBlur}
      />
      {reservedName !== undefined && (
        <span id={reservedHintId} className="lobby-name-hint">{t('join_name_reserved_hint')}</span>
      )}
      {errorMessage && <span id={errorId} className="retro-player-name-error">{errorMessage}</span>}
      <button
        type="submit"
        className="retro-start-btn"
        style={{ marginTop: 8, width: '100%' }}
        disabled={!canJoin}
        onMouseDown={(event) => {
          // Revealing a name error on blur could move this button before the click completes.
          if (event.button === 0 && event.currentTarget.ownerDocument.activeElement?.id === joinNameId) {
            event.preventDefault();
          }
        }}
      >
        {isJoining ? t('joining') : t('join_room_btn')}
      </button>
    </form>
  );
}

function LobbyRoster({ roster, slotColors, numPlayers }: Pick<OnlineLobbyWaitingProps, 'roster' | 'slotColors' | 'numPlayers'>) {
  const { t } = useTranslation();
  return (
    <>
      <h2 className="lobby-section-heading lobby-waiting-heading">
        {t('waiting_room_title')} — {t('players_connected', { joined: roster.length, total: numPlayers })}
      </h2>
      <div className="lobby-roster">
        {roster.length === 0 ? (
          <span>{t('waiting_for_players')}</span>
        ) : (
          <ul className="lobby-list" role="list">
            {roster.map((entry) => {
              const color = slotColors?.[entry.slot] ?? entry.color;
              // The AI's profile is shown apart from its custom tank name.
              const aiRole = entry.aiProfile === undefined ? t('slot_status_ai') : aiProfileLabel(t, entry.aiProfile);
              return (
                <li key={entry.slot} style={{ color: entry.type === 'ai' ? '#AAAAAA' : '#fff' }}>
                  {t('slot_label', { num: entry.slot + 1 })} : <bdi>{entry.name}</bdi> {entry.type === 'ai' ? `(${aiRole})` : ''}
                  {color && <> <LobbyTankColor color={color} /></>}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}

export function OnlineLobbyWaiting({
  view,
  roomId,
  numPlayers,
  roomSettings,
  invitationColor,
  myName,
  setMyName,
  reservedName,
  joinNameError,
  onMyNameBlur,
  registerNameInput,
  slotsInfo,
  roster,
  slotColors,
  slotNames,
  isJoining,
  copyFeedback,
  serverGameLive,
  connected,
  initialSlot,
  onJoin,
  onCopyLink,
  onDismissCopyFeedback,
  onLeaveRoom,
}: OnlineLobbyWaitingProps) {
  const { t } = useTranslation();

  return (
    <>
      <div className="lobby-room-code" style={{ color: VGA_PALETTE.CYAN, marginBottom: 8, fontSize: 13 }}>
        {roomId ? `${t('room_code_label')}: ${roomId}` : t('connecting')}
      </div>

      <div role="status" aria-label={t('lobby_room_settings')} aria-atomic="true">
        <RoomSettingsSummary settings={roomSettings} />
        {view !== 'create' && slotsInfo.length === 0 && (
          <LobbyGuestPreview initialSlot={initialSlot} invitationColor={invitationColor} slotColors={slotColors} roster={roster} />
        )}
      </div>

      {view === 'joining' && (
        <LobbyJoinForm
          initialSlot={initialSlot}
          roomSettings={roomSettings}
          myName={myName}
          setMyName={setMyName}
          reservedName={reservedName}
          joinNameError={joinNameError}
          onMyNameBlur={onMyNameBlur}
          registerNameInput={registerNameInput}
          isJoining={isJoining}
          onJoin={onJoin}
        />
      )}

      {view === 'waiting' && slotsInfo.length > 0 && (
        <LobbyInvitations
          slotsInfo={slotsInfo}
          slotColors={slotColors}
          slotNames={slotNames}
          roster={roster}
          copyFeedback={copyFeedback}
          onCopyLink={onCopyLink}
          onDismissCopyFeedback={onDismissCopyFeedback}
        />
      )}

      <LobbyRoster roster={roster} slotColors={slotColors} numPlayers={numPlayers} />

      <div style={{ color: '#AAAAAA', fontSize: 12, marginBottom: 12 }}>{t('auto_start_note')}</div>

      {serverGameLive && (
        <div style={{ color: VGA_PALETTE.FLASH_GREEN, fontSize: 12, marginBottom: 8 }}>
          {t('all_ready_auto_start')}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center' }}>
        <button type="button" className="lobby-action-btn" onClick={onLeaveRoom}>
          {t('leave_room')}
        </button>
      </div>

      {connected && (
        <div style={{ marginTop: 8, fontSize: 12, color: VGA_PALETTE.FLASH_GREEN }}>
          <span aria-hidden="true">● </span>
          {t('lobby_connected')}
        </div>
      )}
    </>
  );
}
