import { useState, useSyncExternalStore, type RefObject } from "react";
import type { GameEngine } from "../../game/engine/GameEngine";
import type { EnduranceSession } from "../../game/endurance/session";
import type { GamePhase } from "../../types/game";
import type { OnlineCanvasSnapshot } from "../../utils/onlineSession";
import { OnlineAdvisorClient } from "./OnlineAdvisorClient";
import { useShotAdvisor } from "./useShotAdvisor";

interface SessionAdvisorOptions {
  gameMode: "local" | "online";
  engineRef: RefObject<GameEngine | null>;
  gamePhaseRef: RefObject<GamePhase>;
  initialPlayerCountRef: RefObject<number>;
  localPlayerId?: string;
  resumeCanvas?: OnlineCanvasSnapshot;
  endurance?: EnduranceSession;
  freeWeapons: boolean;
  freeAdvisor?: boolean;
}

export function useSessionAdvisor(options: SessionAdvisorOptions) {
  const { gameMode, localPlayerId, resumeCanvas, endurance } = options;
  const [client] = useState(() => new OnlineAdvisorClient(localPlayerId ?? "", resumeCanvas?.advisorPreferences));
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const online = gameMode === "online" ? client : undefined;
  const config = endurance?.session.config;
  const isFreeWeapons = config ? (config.freeWeapons ?? false) : options.freeWeapons;
  const roomFreeAdvisor = online ? (state.freeAdvisor ?? options.freeAdvisor ?? true) : (options.freeAdvisor ?? false);
  const isFreeAdvisor = isFreeWeapons || (config ? (config.freeAdvisor ?? false) : roomFreeAdvisor);
  const { refresh, ...advisor } = useShotAdvisor(options.engineRef, options.gamePhaseRef, gameMode,
    options.initialPlayerCountRef, isFreeAdvisor, online);

  return {
    online,
    refresh,
    isFreeWeapons,
    preferences: state.preferences,
    controls: { advisor, isFreeAdvisor, ...(state.wallet && { advisorWallet: state.wallet }) },
  };
}
