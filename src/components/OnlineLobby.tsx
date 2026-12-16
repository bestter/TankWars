/**
 * TankWars Online Lobby (src/components/OnlineLobby.tsx)
 *
 * Handles:
 * - Host creation flow (select N + per-slot Human/IA, call backend, show all shareable URLs)
 * - Join flow (from ?room=...&slot=...&token=..., enter name, connect)
 * - Live waiting room with roster updates via WebSocket
 * - Auto-start when all human slots are filled (per user spec)
 *
 * Uses native WebSocket (no extra deps). Fully retro VGA styling.
 * All user-facing strings come from i18n (t()).
 */

import { useTranslation } from 'react-i18next';
import { VGA_PALETTE } from '../types/game';
import type { OnlineLobbyProps } from './onlineLobbyTypes';
import { GameLogo } from './GameLogo';
import { OnlineLobbyCreate } from './OnlineLobbyCreate';
import { OnlineLobbyWaiting } from './OnlineLobbyWaiting';
import { useOnlineLobby } from './useOnlineLobby';
import { OnlinePersistenceAlerts } from './OnlinePersistenceAlerts';

export type { OnlineLobbyProps } from './onlineLobbyTypes';

export function OnlineLobby(props: OnlineLobbyProps) {
  const { t } = useTranslation();
  const lobby = useOnlineLobby(props);
  const { view, error, isJoinMode } = lobby;

  return (
    <div className="retro-menu-container">
      <div className="retro-menu-frame retro-lobby-frame">
        <div className="retro-menu-inner">
          <GameLogo compact />
          <p className="retro-subtitle" style={{ marginBottom: 12 }}>{t('create_online_game')}</p>

          {!props.onPersistenceWarning && <OnlinePersistenceAlerts messages={lobby.storageWarning ? [lobby.storageWarning] : []} />}

          {/* One polite live region announces a name error that appears when a field is left. */}
          <div className="visually-hidden" aria-live="polite">{lobby.announcement}</div>

          {error && (
            <div style={{ color: VGA_PALETTE.RED, marginBottom: 10, fontSize: 13 }}>
              <span role="alert">{error}</span>
              {lobby.roundPreparationFailed && (
                <>
                  {' '}
                  <button type="button" className="lobby-secondary-btn" onClick={lobby.retryPreparation}>
                    {t('btn_retry')}
                  </button>
                </>
              )}
            </div>
          )}

          {view === 'create' && !isJoinMode && (
            <OnlineLobbyCreate
              numPlayers={lobby.numPlayers}
              slotConfigs={lobby.slotConfigs}
              freeAdvisor={lobby.freeAdvisor}
              freeWeapons={lobby.freeWeapons}
              onFreeAdvisorChange={lobby.setFreeAdvisorPreference}
              onFreeWeaponsChange={lobby.setFreeWeapons}
              canCreate={lobby.canCreate}
              isCreating={lobby.isCreating}
              onChangeNumPlayers={lobby.changeNumPlayers}
              onUpdateSlot={lobby.updateSlot}
              onCreateRoom={lobby.handleCreateRoom}
              onExitToLocalMenu={lobby.onExitToLocalMenu}
              hostSlot={lobby.hostSlotForCreate}
              hostName={lobby.hostName}
              onHostNameChange={lobby.setHostName}
              onAiNameChange={lobby.setAiName}
              onControllerChange={lobby.changeSlotController}
              nameErrors={lobby.createNameErrors}
              nameConflictSourceIds={lobby.createConflictSourceIds}
              registerField={lobby.registerCreateField}
              onNameFocus={lobby.onCreateNameFocus}
              onNameBlur={lobby.onCreateNameBlur}
            />
          )}

          {(view === 'waiting' || view === 'joining') && (
            <OnlineLobbyWaiting
              view={view}
              roomId={lobby.roomId}
              numPlayers={lobby.roomSettings?.numPlayers ?? lobby.numPlayers}
              roomSettings={lobby.roomSettings}
              invitationColor={lobby.invitationColor}
              myName={lobby.myName}
              setMyName={lobby.setMyName}
              reservedName={lobby.reservedName}
              joinNameError={lobby.joinNameError}
              onMyNameBlur={lobby.validateMyName}
              registerNameInput={lobby.registerJoinNameInput}
              slotsInfo={lobby.slotsInfo}
              roster={lobby.roster}
              slotColors={lobby.slotColors}
              slotNames={lobby.slotNames}
              isJoining={lobby.isJoining}
              copyFeedback={lobby.copyFeedback}
              serverGameLive={lobby.serverGameLive}
              connected={lobby.connected}
              initialSlot={lobby.initialSlot}
              onJoin={lobby.handleJoin}
              onCopyLink={lobby.copyLink}
              onDismissCopyFeedback={lobby.dismissCopyFeedback}
              onLeaveRoom={lobby.leaveRoom}
            />
          )}

          <div className="retro-legal" style={{ marginTop: 16 }}>
            {t('legal_footer')}
          </div>
        </div>
      </div>
    </div>
  );
}
