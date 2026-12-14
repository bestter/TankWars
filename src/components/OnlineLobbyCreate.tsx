import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { isTankColor, TANK_COLOR_POOL } from '../game/tankColors';
import { VGA_PALETTE } from '../types/game';
import { ColorPicker } from './ColorPicker';
import { TankPreview } from './TankPreview';
import type { LobbySlotConfig } from './onlineLobbyTypes';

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
  onUpdateSlot: (idx: number, patch: Partial<LobbySlotConfig>) => void;
  onCreateRoom: () => void;
  onExitToLocalMenu?: () => void;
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
}: OnlineLobbyCreateProps) {
  const { t } = useTranslation();
  const numPlayersLabelId = useId();
  const advisorDescriptionId = useId();
  const advisorDisabled = isCreating || freeWeapons;
  const freeWeaponsDescriptionId = useId();
  const unavailableColors = new Set(slotConfigs.map((slot) => slot.color));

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
            className="lobby-slot-select"
            aria-label={t('controller_type_aria_label', { num: idx + 1 })}
            disabled={isCreating}
            value={cfg.type === 'human' ? 'human' : `ai:${cfg.aiProfile}`}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'human') {
                onUpdateSlot(idx, { type: 'human', aiProfile: undefined });
              } else {
                const prof = v.split(':')[1] as 'v1-random' | 'v2-heuristic' | 'v3-sniper' | 'v4-smart' | undefined;
                onUpdateSlot(idx, { type: 'ai', aiProfile: prof });
              }
            }}
          >
            <option value="human">{t('slot_human')}</option>
            <option value="ai:v1-random">{t('slot_ai_simple')}</option>
            <option value="ai:v2-heuristic">{t('slot_ai_ok')}</option>
            <option value="ai:v3-sniper">{t('slot_ai_sniper')}</option>
            <option value="ai:v4-smart">{t('slot_ai_expert')}</option>
          </select>

          {cfg.type === 'human' && idx > 0 && (
            <span className="lobby-slot-hint" style={{ fontSize: 12, color: '#AAAAAA' }}>
              {t('link_instructions')}
            </span>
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

      <div style={{ marginTop: 14, textAlign: 'center' }}>
        <button
          type="button"
          className="retro-start-btn"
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
