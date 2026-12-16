import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { isTankColor, TANK_COLOR_POOL } from '../game/tankColors';
import { VGA_PALETTE } from '../types/game';
import type { AiProfile } from '../types/player';
import { ColorPicker } from './ColorPicker';
import { TankPreview } from './TankPreview';
import { HOST_NAME_ID } from './lobbyNames';
import type { LobbySlotConfig } from './onlineLobbyTypes';
import { AI_PROFILE_IDS, isAiProfile } from './playerControllerUi';

const AI_OPTION_KEYS = {
  'v1-random': 'slot_ai_simple',
  'v2-heuristic': 'slot_ai_ok',
  'v3-sniper': 'slot_ai_sniper',
  'v4-smart': 'slot_ai_expert',
} as const satisfies Record<AiProfile, string>;

export interface OnlineLobbyCreateProps {
  numPlayers: 2 | 3 | 4;
  slotConfigs: LobbySlotConfig[];
  canCreate: boolean;
  freeAdvisor: boolean;
  freeWeapons: boolean;
  onFreeWeaponsChange: (enabled: boolean) => void;
  onFreeAdvisorChange: (enabled: boolean) => void;
  isCreating: boolean;
  onChangeNumPlayers: (n: 2 | 3 | 4) => void;
  onUpdateSlot: (idx: number, patch: Pick<LobbySlotConfig, 'color'>) => void;
  onCreateRoom: () => void;
  onExitToLocalMenu?: () => void;
  /** The host's seat: the first human one, or -1 when every seat is an AI. */
  hostSlot?: number;
  hostName?: string;
  onHostNameChange?: (name: string) => void;
  onAiNameChange?: (idx: number, name: string) => void;
  onControllerChange?: (idx: number, controller: 'human' | AiProfile) => void;
  /** Error message by name field: `host` for the host, the seat id for an AI. */
  nameErrors?: Readonly<Record<string, string>>;
  nameConflictSourceIds?: ReadonlySet<string>;
  registerField?: (id: string, el: HTMLInputElement | HTMLSelectElement | null) => void;
  onNameFocus?: (id: string) => void;
  onNameBlur?: (id: string) => void;
}

interface SeatNameFieldProps {
  id: string;
  label: string;
  value: string;
  error?: string;
  isConflictSource: boolean;
  disabled: boolean;
  autoComplete?: string;
  registerField?: OnlineLobbyCreateProps['registerField'];
  onChange: (value: string) => void;
  onFocus?: (id: string) => void;
  onBlur?: (id: string) => void;
}

/**
 * A seat's name: visible label, error linked only while shown. No `maxLength`: a browser would
 * silently cut a paste, so the whole input is kept and validation checks the limit after trim().
 */
function SeatNameField({
  id, label, value, error, isConflictSource, disabled, autoComplete = 'off', registerField, onChange, onFocus, onBlur,
}: SeatNameFieldProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const errorId = useId();
  return (
    <div className="lobby-seat-name">
      <label htmlFor={inputId} className="lobby-name-label">{label}</label>
      <input
        ref={(el) => registerField?.(id, el)}
        id={inputId}
        type="text"
        className={`retro-input lobby-name-input${error ? ' retro-input-error' : ''}${isConflictSource ? ' retro-input-conflict-source' : ''}`}
        value={value}
        autoComplete={autoComplete}
        spellCheck={false}
        disabled={disabled}
        aria-invalid={error !== undefined}
        aria-describedby={error ? errorId : undefined}
        title={isConflictSource ? t('player_name_conflict_source') : undefined}
        onChange={(event) => onChange(event.currentTarget.value)}
        onFocus={() => onFocus?.(id)}
        onBlur={() => onBlur?.(id)}
      />
      {error && <span id={errorId} className="retro-player-name-error">{error}</span>}
    </div>
  );
}

export function OnlineLobbyCreate({
  numPlayers,
  slotConfigs,
  canCreate,
  freeAdvisor,
  freeWeapons,
  onFreeAdvisorChange,
  onFreeWeaponsChange,
  isCreating,
  onChangeNumPlayers,
  onUpdateSlot,
  onCreateRoom,
  onExitToLocalMenu,
  hostSlot = slotConfigs.findIndex((cfg) => cfg.type === 'human'),
  hostName = '',
  onHostNameChange,
  onAiNameChange,
  onControllerChange,
  nameErrors = {},
  nameConflictSourceIds,
  registerField,
  onNameFocus,
  onNameBlur,
}: OnlineLobbyCreateProps) {
  const { t } = useTranslation();
  const numPlayersLabelId = useId();
  const advisorDescriptionId = useId();
  const advisorDisabled = isCreating || freeWeapons;
  const freeWeaponsDescriptionId = useId();
  const requiresHumanId = useId();
  const unavailableColors = new Set(slotConfigs.map((slot) => slot.color));
  const needsHuman = hostSlot < 0;

  return (
    <>
      <div id={numPlayersLabelId} style={{ marginBottom: 10, color: '#AAAAAA', fontSize: 12 }}>{t('num_players_label')}</div>
      <div className="retro-num-row" role="group" aria-labelledby={numPlayersLabelId} style={{ marginBottom: 14 }}>
        {[2, 3, 4].map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={n === numPlayers}
            className={`retro-num-btn ${n === numPlayers ? 'active' : ''}`}
            disabled={isCreating}
            onClick={() => onChangeNumPlayers(n as 2 | 3 | 4)}
          >
            {n}
          </button>
        ))}
      </div>

      <h2 className="lobby-section-heading">
        {t('battle_configuration')} — {t('auto_start_note')}
      </h2>

      {import.meta.env.DEV && (
        <div style={{ fontSize: 12, color: '#AAAAAA', marginBottom: 8 }}>
          Dev: Assurez-vous que <code>npm run worker:dev</code> tourne dans un autre terminal (port 8787 par défaut).
        </div>
      )}

      <label className={advisorDisabled ? 'retro-checkbox-label retro-checkbox-label--disabled' : 'retro-checkbox-label'}>
        <input
          name="freeAdvisor"
          type="checkbox"
          checked={freeAdvisor}
          disabled={advisorDisabled}
          aria-describedby={advisorDescriptionId}
          onChange={(event) => onFreeAdvisorChange(event.currentTarget.checked)}
        />
        {t('menu_free_advisor')}
      </label>

      <p id={advisorDescriptionId} style={{ color: "#AAAAAA", fontSize: 11, marginLeft: 22, marginTop: 2 }}>{t('lobby_free_advisor_desc')}</p>

      <label className="retro-checkbox-label">
        <input
          name="freeWeapons"
          type="checkbox"
          checked={freeWeapons}
          disabled={isCreating}
          aria-describedby={freeWeaponsDescriptionId}
          onChange={(event) => onFreeWeaponsChange(event.currentTarget.checked)}
        />
        {t('menu_free_weapons')}
      </label>
      <p id={freeWeaponsDescriptionId} style={{ color: '#AAAAAA', fontSize: 11, marginLeft: 22, marginTop: 2 }}>
        {t('menu_free_weapons_desc')}
      </p>

      {slotConfigs.map((cfg, idx) => (
        <div key={cfg.id} className="lobby-slot-row">
          <span className="lobby-slot-label" style={{ color: VGA_PALETTE.YELLOW, fontSize: 12 }}>
            {t('slot_label', { num: idx + 1 })}
          </span>

          <select
            ref={(el) => registerField?.(`controller-${idx}`, el)}
            className="lobby-slot-select"
            aria-label={t('controller_type_aria_label', { num: idx + 1 })}
            disabled={isCreating}
            aria-invalid={needsHuman && idx === 0}
            aria-describedby={needsHuman && idx === 0 ? requiresHumanId : undefined}
            value={cfg.type === 'human' ? 'human' : `ai:${cfg.aiProfile}`}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'human') {
                onControllerChange?.(idx, 'human');
                return;
              }
              const profile = v.slice('ai:'.length);
              if (isAiProfile(profile)) onControllerChange?.(idx, profile);
            }}
          >
            <option value="human">{t('slot_human')}</option>
            {AI_PROFILE_IDS.map((profile) => (
              <option key={profile} value={`ai:${profile}`}>{t(AI_OPTION_KEYS[profile])}</option>
            ))}
          </select>

          {idx === hostSlot && (
            <SeatNameField
              id={HOST_NAME_ID}
              label={t('host_name_label')}
              value={hostName}
              error={nameErrors[HOST_NAME_ID]}
              isConflictSource={nameConflictSourceIds?.has(HOST_NAME_ID) ?? false}
              disabled={isCreating}
              autoComplete="nickname"
              registerField={registerField}
              onChange={(value) => onHostNameChange?.(value)}
              onFocus={onNameFocus}
              onBlur={onNameBlur}
            />
          )}
          {cfg.type === 'human' && idx !== hostSlot && (
            <span className="lobby-slot-hint" style={{ fontSize: 12, color: '#AAAAAA' }}>
              {t('link_instructions')}
            </span>
          )}
          {cfg.type === 'ai' && (
            <SeatNameField
              id={cfg.id}
              label={t('lobby_ai_name_label', { num: idx + 1 })}
              value={cfg.name ?? ''}
              error={nameErrors[cfg.id]}
              isConflictSource={nameConflictSourceIds?.has(cfg.id) ?? false}
              disabled={isCreating}
              registerField={registerField}
              onChange={(value) => onAiNameChange?.(idx, value)}
              onFocus={onNameFocus}
              onBlur={onNameBlur}
            />
          )}
          <div className="lobby-slot-colors">
            <TankPreview color={cfg.color} />
            <ColorPicker
              selectedColor={cfg.color}
              onColorSelect={(color) => {
                if (isTankColor(color)) onUpdateSlot(idx, { color });
              }}
              unavailableColors={unavailableColors}
              colorPool={TANK_COLOR_POOL}
              groupLabel={t('lobby_slot_color_group', { num: idx + 1 })}
              disabled={isCreating}
            />
          </div>
        </div>
      ))}

      {needsHuman && (
        <p id={requiresHumanId} className="retro-player-name-error lobby-requires-human">
          {t('lobby_requires_human')}
        </p>
      )}

      <div style={{ marginTop: 14, textAlign: 'center' }}>
        <button
          type="button"
          className="retro-start-btn"
          onMouseDown={(event) => {
            // Revealing a name error on blur could move this button before the click completes.
            if (event.button === 0 && event.currentTarget.ownerDocument.activeElement?.matches('.lobby-seat-name input')) {
              event.preventDefault();
            }
          }}
          onClick={onCreateRoom}
          disabled={!canCreate || isCreating}
          style={{ opacity: canCreate && !isCreating ? 1 : 0.6 }}
        >
          {isCreating ? t('creating_room') : t('create_room_btn')}
        </button>
      </div>

      <div style={{ marginTop: 16, textAlign: 'center' }}>
        <button type="button" className="lobby-secondary-btn" onClick={onExitToLocalMenu}>
          {t('online_back_to_local')}
        </button>
      </div>
    </>
  );
}
