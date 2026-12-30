// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, renderHook, act } from "@testing-library/react";
import { useOnlineLobby } from "../useOnlineLobby";
import { useGameSession } from "../useGameSession";
import { makeGustV4Weather, makePlayer, makeOnlineTank, makeRoundMap } from "../../game/__tests__/helpers";
import { TERRAIN_MATERIAL, type TerrainMaterial } from "../../types/terrain";
import type { Player } from "../../types/player";
import { VGA_PALETTE } from "../../types/game";
import { ONLINE_PROTOCOL_VERSION } from "../../game/online/protocol";
import type { ServerGameMessage } from "../../types/room";
import { TerrainManager } from "../../game/engine/Terrain";
import * as spawnPlacement from "../../game/round/spawnPlacement";
import * as wind from "../../game/wind";
import { resetRNG } from "../../utils/random";

// Mock react-i18next
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
  initReactI18next: {
    type: "3rdParty",
    init: () => {},
  },
}));

function stubCanvas2d(): CanvasRenderingContext2D {
  return new Proxy(
    {},
    {
      get: () => () => undefined,
    },
  ) as CanvasRenderingContext2D;
}

const CANVAS_WIDTH = 800;
const CANVAS_HEIGHT = 480;

describe("Online GAME_START with materials integration", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: () => stubCanvas2d(),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    cleanup();
    resetRNG();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([false, true])("lobby transfers the authoritative GAME_START settings and materials (%s)", async freeWeapons => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, numPlayers: 2, freeWeapons: false, freeAdvisor: true }),
    }));
    const onStartGame = vi.fn();
    const heights = Array.from({ length: CANVAS_WIDTH }, (_, i) => 300 + (i % 20));
    const materials: TerrainMaterial[] = Array.from({ length: CANVAS_WIDTH }, (_, i) => {
      if (i < 150) return TERRAIN_MATERIAL.ROCK;
      if (i < 300) return TERRAIN_MATERIAL.SOFT;
      return TERRAIN_MATERIAL.DIRT;
    });

    const mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1,
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: { data: string }) => void) | null,
      onerror: null as (() => void) | null,
      onclose: null as (() => void) | null,
    };

    class MockWebSocket {
      send = mockWs.send;
      close = mockWs.close;
      readyState = mockWs.readyState;
      get onopen() {
        return mockWs.onopen;
      }
      set onopen(cb: (() => void) | null) {
        mockWs.onopen = cb;
      }
      get onmessage() {
        return mockWs.onmessage;
      }
      set onmessage(cb: ((ev: { data: string }) => void) | null) {
        mockWs.onmessage = cb;
      }
      get onerror() {
        return mockWs.onerror;
      }
      set onerror(cb: (() => void) | null) {
        mockWs.onerror = cb;
      }
      get onclose() {
        return mockWs.onclose;
      }
      set onclose(cb: (() => void) | null) {
        mockWs.onclose = cb;
      }
    }

    global.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    const { result } = renderHook(() =>
      useOnlineLobby({
        initialRoomId: "room-abc",
        initialSlot: 0,
        initialToken: "TOKEN-1",
        onStartGame,
      }),
    );

    await act(async () => {
      result.current.setMyName("Player 1");
    });

    await act(async () => {
      await result.current.handleJoin();
    });

    act(() => {
      // Simulate GAME_START message broadcast from server
      const gameStartMsg: ServerGameMessage = {
        type: "GAME_START",
        freeAdvisor: freeWeapons,
        freeWeapons,
        players: [
          makePlayer({ id: "player-1", name: "Player 1", isHuman: true, tank: makeOnlineTank(0, 120, heights[120], { color: VGA_PALETTE.VOLT_PURPLE }) }),
          makePlayer({ id: "player-2", name: "Player 2", isHuman: true, tank: makeOnlineTank(1, 600, heights[600], { color: VGA_PALETTE.FLUO_ORANGE }) }),
        ],
        protocolVersion: ONLINE_PROTOCOL_VERSION,
        map: {
          ...makeRoundMap(),
          heights,
          materials,
          wind: 0,
          weather: makeGustV4Weather({ baseSpeed: 35, gustSpeed: -80, referenceY: Math.max(...heights) }),
        },
        currentPlayerIndex: 0,
      };

      if (mockWs.onmessage) {
        mockWs.onmessage({ data: JSON.stringify(gameStartMsg) });
      }
    });

    expect(onStartGame).toHaveBeenCalledTimes(1);
    const [startedPlayers, meta] = onStartGame.mock.calls[0];
    expect(startedPlayers.length).toBe(2);
    expect(startedPlayers.map((p: Player) => p.tank.color)).toEqual([VGA_PALETTE.VOLT_PURPLE, VGA_PALETTE.FLUO_ORANGE]);
    expect(meta.gameMode).toBe("online");
    expect(meta.freeAdvisor).toBe(freeWeapons);
    expect(meta.freeWeapons).toBe(freeWeapons);
    expect(meta.roomId).toBe("room-abc");
    expect(meta.initialMap.heights).toEqual(heights);
    expect(meta.initialMap.materials).toEqual(materials);
    expect(meta.initialMap.wind).toBe(0);
    expect(meta.initialMap.weather).toEqual(
      makeGustV4Weather({ baseSpeed: 35, gustSpeed: -80, referenceY: Math.max(...heights) }),
    );
    expect(meta.initialCurrentPlayerIndex).toBe(0);
  });

  it("useGameSession loads authoritative heights, materials and gust-v4 weather into client game engine", () => {
    const generate = vi.spyOn(TerrainManager.prototype, "generate");
    const rollLocal = vi.spyOn(wind, "rollLocalWeather");
    const rollCycle = vi.spyOn(wind, "rollCycleWeather");
    const fixedHeight = 320;
    const weather = makeGustV4Weather({ baseSpeed: 40, gustSpeed: 95, referenceY: fixedHeight });
    const heights = Array.from({ length: CANVAS_WIDTH }, () => fixedHeight);
    const materials: TerrainMaterial[] = Array.from({ length: CANVAS_WIDTH }, (_, i) => {
      if (i >= 100 && i <= 200) return TERRAIN_MATERIAL.ROCK;
      if (i >= 300 && i <= 450) return TERRAIN_MATERIAL.SOFT;
      return TERRAIN_MATERIAL.DIRT;
    });

    const players: Player[] = [
      makePlayer({
        id: "player-1",
        name: "Joueur-1",
        isHuman: true,
        tank: makeOnlineTank(0, 150, fixedHeight),
      }),
      makePlayer({
        id: "player-2",
        name: "Joueur-2",
        isHuman: true,
        tank: makeOnlineTank(1, 600, fixedHeight),
      }),
    ];

    let sessionApi: ReturnType<typeof useGameSession> | null = null;

    function Harness() {
      const session = useGameSession({
        initialPlayers: players,
        gameMode: "online",
        roomId: "room-abc",
        localPlayerId: "player-1",
        initialMap: { ...makeRoundMap(1, fixedHeight, weather), heights, materials },
        initialCurrentPlayerIndex: 0,
      });
      sessionApi = session;
      return <canvas ref={session.canvasRef} width={CANVAS_WIDTH} height={CANVAS_HEIGHT} />;
    }

    render(<Harness />);

    expect(generate).not.toHaveBeenCalled();
    expect(rollLocal).not.toHaveBeenCalled();
    expect(rollCycle).not.toHaveBeenCalled();

    expect(sessionApi).not.toBeNull();
    const state = sessionApi!.state;
    expect(state.gamePhase).toBe("COMBAT");
    expect(state.weather).toEqual(weather);
    expect(state.uiPlayers.length).toBe(2);

    // Tanks should be vertically anchored to the authoritative heightmap
    for (const p of state.uiPlayers) {
      expect(p.tank.position.y).toBe(fixedHeight);
    }
  });

  it("refuses an online start without a map and leaves combat stopped", () => {
    const fixedHeight = 280;
    const players: Player[] = [
      makePlayer({
        id: "player-1",
        name: "Joueur-1",
        isHuman: true,
        tank: makeOnlineTank(0, 150, fixedHeight),
      }),
      makePlayer({
        id: "player-2",
        name: "Joueur-2",
        isHuman: true,
        tank: makeOnlineTank(1, 600, fixedHeight),
      }),
    ];

    let sessionApi: ReturnType<typeof useGameSession> | null = null;

    function Harness() {
      const session = useGameSession({
        initialPlayers: players,
        gameMode: "online",
        roomId: "room-abc",
        localPlayerId: "player-1",
        initialMap: undefined,
        initialCurrentPlayerIndex: 0,
      });
      sessionApi = session;
      return <canvas ref={session.canvasRef} width={CANVAS_WIDTH} height={CANVAS_HEIGHT} />;
    }

    render(<Harness />);

    expect(sessionApi).not.toBeNull();
    expect(sessionApi!.state.roundPreparationError).toBe("EXHAUSTED");
    expect(sessionApi!.state.uiPlayers).toEqual([]);
  });

  it("replays identical authoritative coordinates on two clients without recalculating spawns", () => {
    const generate = vi.spyOn(TerrainManager.prototype, "generate");
    const rollLocal = vi.spyOn(wind, "rollLocalWeather");
    const rollCycle = vi.spyOn(wind, "rollCycleWeather");
    const selectSpawns = vi.spyOn(spawnPlacement, "selectSpawnPositions");
    const heights = Array.from({ length: CANVAS_WIDTH }, (_, i) => 260 + (i % 40));
    const materials: TerrainMaterial[] = Array.from({ length: CANVAS_WIDTH }, (_, i) => {
      if (i >= 100 && i <= 220) return TERRAIN_MATERIAL.ROCK;
      if (i >= 300 && i <= 500) return TERRAIN_MATERIAL.SOFT;
      return TERRAIN_MATERIAL.DIRT;
    });
    const x1 = 150.25;
    const x2 = 600.75;
    const authoritativeWeather = makeGustV4Weather({ baseSpeed: -25, gustSpeed: 120, referenceY: Math.max(...heights) });
    const authoritativeMap = { ...makeRoundMap(1, Math.max(...heights), authoritativeWeather), heights, materials };
    const players: Player[] = [
      makePlayer({
        id: "player-1",
        name: "Joueur-1",
        isHuman: true,
        tank: makeOnlineTank(0, x1, heights[Math.floor(x1)]),
      }),
      makePlayer({
        id: "player-2",
        name: "Joueur-2",
        isHuman: true,
        tank: makeOnlineTank(1, x2, heights[Math.floor(x2)]),
      }),
    ];

    function mountClient(localPlayerId: string) {
      let api: ReturnType<typeof useGameSession> | null = null;
      const clientPlayers = structuredClone(players);
      const clientMap = structuredClone(authoritativeMap);
      function Harness() {
        const session = useGameSession({
          initialPlayers: clientPlayers,
          gameMode: "online",
          roomId: "room-sync",
          localPlayerId,
          initialMap: clientMap,
          initialCurrentPlayerIndex: 0,
        });
        api = session;
        return <canvas ref={session.canvasRef} width={CANVAS_WIDTH} height={CANVAS_HEIGHT} />;
      }
      render(<Harness />);
      return api!;
    }

    const client1 = mountClient("player-1");
    const client2 = mountClient("player-2");

    expect(generate).not.toHaveBeenCalled();
    expect(rollLocal).not.toHaveBeenCalled();
    expect(rollCycle).not.toHaveBeenCalled();
    expect(selectSpawns).not.toHaveBeenCalled();

    const expectedPositions = [
      { x: x1, y: heights[Math.floor(x1)] },
      { x: x2, y: heights[Math.floor(x2)] },
    ];
    expect(client1.state.uiPlayers.map((p) => p.tank.position)).toEqual(expectedPositions);
    expect(client2.state.uiPlayers.map((p) => p.tank.position)).toEqual(expectedPositions);
  });
});
