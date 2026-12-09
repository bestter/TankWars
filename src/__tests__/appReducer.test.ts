import { describe, it, expect } from "vitest";
import { appReducer, createInitialAppState } from "../appReducer";
import type { AppState, AppAction, OnlineMeta } from "../appReducer";
import type { Player } from "../types/player";
import type { PersistedOnlineSession } from "../utils/onlineSession";
import { VGA_PALETTE } from "../types/game";

describe("appReducer", () => {
  describe("createInitialAppState", () => {
    it("should return MENU phase and nulls when passed null", () => {
      const state = createInitialAppState(null);
      expect(state).toEqual({
        phase: "MENU",
        players: null,
        onlineMeta: null,
        forceShowOnlineLobby: false,
        onlineMatchStarted: false,
        resumeCanvas: null,
        freeWeapons: false,
        freeAdvisor: false,
      });
    });

    it.each([
      { freeAdvisor: undefined, freeWeapons: undefined },
      { freeAdvisor: false, freeWeapons: false },
      { freeAdvisor: true, freeWeapons: true },
    ])("restores the saved room and its options (%o)", ({ freeAdvisor, freeWeapons }) => {
      const mockPlayer: Player = {
        id: "p1",
        name: "Test Player",
        isHuman: true,
        money: 0,
        inventory: {},
        tank: {
          id: "t1",
          position: { x: 0, y: 0 },
          angle: 45,
          power: 50,
          health: 100,
          maxHealth: 100,
          shield: 0,
          maxShield: 100,
          isDead: false,
          color: VGA_PALETTE.RED,
          currentWeapon: "MISSILE",
        }
      };

      const mockMeta: OnlineMeta = {
        roomId: "room-123",
        localPlayerId: "p1",
        slot: 1,
      };

      const mockSession: PersistedOnlineSession = {
        meta: mockMeta as unknown as PersistedOnlineSession["meta"],
        players: [mockPlayer],
        canvas: {} as unknown as PersistedOnlineSession["canvas"],
      };

      if (freeAdvisor !== undefined) mockSession.meta.freeAdvisor = freeAdvisor;
      if (freeWeapons !== undefined) mockSession.meta.freeWeapons = freeWeapons;
      const state = createInitialAppState(mockSession);

      expect(state).toEqual({
        phase: "COMBAT",
        players: [mockPlayer],
        onlineMeta: mockSession.meta,
        forceShowOnlineLobby: false,
        onlineMatchStarted: true,
        resumeCanvas: mockSession.canvas,
        freeWeapons: freeWeapons ?? false,
        freeAdvisor: freeAdvisor ?? true,
      });
    });
  });

  describe("appReducer", () => {
    const initialState: AppState = {
      phase: "MENU",
      players: null,
      onlineMeta: null,
      forceShowOnlineLobby: false,
      onlineMatchStarted: false,
      resumeCanvas: null,
      freeWeapons: false,
      freeAdvisor: false,
    };

    const mockPlayer: Player = {
      id: "p1",
      name: "Test Player",
      isHuman: true,
      money: 0,
      inventory: {},
      tank: {
        id: "t1",
        position: { x: 0, y: 0 },
        angle: 45,
        power: 50,
        health: 100,
        maxHealth: 100,
        shield: 0,
        maxShield: 100,
        isDead: false,
        color: VGA_PALETTE.RED,
        currentWeapon: "MISSILE",
      }
    };

    it("should handle START_LOCAL_GAME", () => {
      const action: AppAction = {
        type: "START_LOCAL_GAME",
        players: [mockPlayer],
        freeWeapons: true,
      };
      const newState = appReducer(initialState, action);

      expect(newState.phase).toBe("COMBAT");
      expect(newState.players).toEqual([mockPlayer]);
      expect(newState.onlineMeta).toBeNull();
      expect(newState.freeWeapons).toBe(true);
      expect(newState.freeAdvisor).toBe(true);
    });

    it("should handle START_LOCAL_GAME with freeAdvisor only", () => {
      const newState = appReducer(initialState, {
        type: "START_LOCAL_GAME",
        players: [mockPlayer],
        freeWeapons: false,
        freeAdvisor: true,
      });
      expect(newState.freeWeapons).toBe(false);
      expect(newState.freeAdvisor).toBe(true);
    });

    it("should handle START_LOCAL_GAME defaulting freeWeapons and freeAdvisor to false", () => {
      const action: AppAction = {
        type: "START_LOCAL_GAME",
        players: [mockPlayer],
      };
      const newState = appReducer(initialState, action);

      expect(newState.phase).toBe("COMBAT");
      expect(newState.players).toEqual([mockPlayer]);
      expect(newState.onlineMeta).toBeNull();
      expect(newState.freeWeapons).toBe(false);
      expect(newState.freeAdvisor).toBe(false);
    });

    it("should handle START_ONLINE_GAME with the room's options", () => {
      const mockMeta: OnlineMeta = {
        roomId: "room-123",
        localPlayerId: "p1",
        freeWeapons: true,
        freeAdvisor: true,
      };
      const action: AppAction = {
        type: "START_ONLINE_GAME",
        players: [mockPlayer],
        meta: mockMeta,
      };

      const newState = appReducer(initialState, action);

      expect(newState.phase).toBe("COMBAT");
      expect(newState.players).toEqual([mockPlayer]);
      expect(newState.onlineMeta).toEqual(mockMeta);
      expect(newState.freeWeapons).toBe(true);
      expect(newState.freeAdvisor).toBe(true);
      expect(newState.onlineMatchStarted).toBe(true);
      expect(newState.forceShowOnlineLobby).toBe(false);
      expect(newState.resumeCanvas).toBeNull();
    });

    it("forces freeAdvisor when START_ONLINE_GAME enables freeWeapons", () => {
      const action: AppAction = {
        type: "START_ONLINE_GAME",
        players: [mockPlayer],
        meta: {
          roomId: "room-123",
          localPlayerId: "p1",
          freeWeapons: true,
          freeAdvisor: false,
        },
      };

      const newState = appReducer(initialState, action);

      expect(newState.freeWeapons).toBe(true);
      expect(newState.freeAdvisor).toBe(true);
    });

    it("should handle RETURN_TO_MENU", () => {
      const combatState: AppState = {
        phase: "COMBAT",
        players: [mockPlayer],
        onlineMeta: { roomId: "room-123", localPlayerId: "p1" },
        forceShowOnlineLobby: true,
        onlineMatchStarted: true,
        resumeCanvas: null,
        freeWeapons: true,
        freeAdvisor: true,
      };

      const action: AppAction = { type: "RETURN_TO_MENU" };
      const newState = appReducer(combatState, action);

      expect(newState).toEqual({
        ...combatState,
        phase: "MENU",
        players: null,
        onlineMeta: null,
        resumeCanvas: null,
        onlineMatchStarted: false,
        forceShowOnlineLobby: false,
        freeWeapons: false,
        freeAdvisor: false,
      });
    });

    it("should handle SHOW_ONLINE_LOBBY", () => {
      const action: AppAction = { type: "SHOW_ONLINE_LOBBY" };
      const newState = appReducer(initialState, action);

      expect(newState.forceShowOnlineLobby).toBe(true);
    });

    it("should handle HIDE_ONLINE_LOBBY", () => {
      const stateWithLobbyOpen = {
        ...initialState,
        forceShowOnlineLobby: true,
      };
      const action: AppAction = { type: "HIDE_ONLINE_LOBBY" };
      const newState = appReducer(stateWithLobbyOpen, action);

      expect(newState.forceShowOnlineLobby).toBe(false);
    });

    it("should return current state for unknown action", () => {
      const action = { type: "UNKNOWN_ACTION" } as unknown as AppAction;
      const newState = appReducer(initialState, action);

      expect(newState).toBe(initialState);
    });
  });
});
