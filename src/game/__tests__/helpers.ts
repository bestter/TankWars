import type { GameState } from "../../types/game";
import { VGA_PALETTE } from "../../types/game";
import { TANK_COLOR_POOL } from "../tankColors";
import type { Player } from "../../types/player";
import { TerrainManager } from "../engine/Terrain";
import type { RoundMap } from "../round/prepareRound";
import type { GustV4Weather, LocalWeather } from "../wind";

export function makeGustV4Weather(overrides: Partial<GustV4Weather> = {}): GustV4Weather {
  return { model: "gust-v4", baseSpeed: 0, gustSpeed: 0, referenceY: 300, ...overrides };
}

export function makeRoundMap(roundNumber = 1, height = 300, weather?: LocalWeather): RoundMap {
  return { width: 800, height: 480, roundNumber, wind: 0,
    weather: weather ?? makeGustV4Weather({ referenceY: height }),
    heights: new Array<number>(800).fill(height), materials: new Array(800).fill("DIRT") };
}

export function makeTank(
  id: string,
  x: number,
  y: number,
  overrides: Partial<Player["tank"]> = {},
): Player["tank"] {
  return {
    id,
    position: { x, y },
    angle: 45,
    power: 55,
    health: 100,
    maxHealth: 100,
    shield: 0,
    maxShield: 0,
    isDead: false,
    color: VGA_PALETTE.CYAN,
    currentWeapon: "MISSILE",
    ...overrides,
  };
}

export function makeOnlineTank(
  slot: 0 | 1 | 2 | 3,
  x: number,
  y = 300,
  overrides: Partial<Player["tank"]> = {},
): Player["tank"] {
  return makeTank(`tank-${slot + 1}`, x, y, { color: TANK_COLOR_POOL[slot], ...overrides });
}

export function makePlayer(overrides: Partial<Player> = {}): Player {
  const tank = overrides.tank ?? makeTank("tank-1", 120, 300);
  return {
    id: "player-1",
    name: "Player 1",
    isHuman: true,
    money: 1000,
    inventory: { MISSILE: 99, GRENADE: 3 },
    tank,
    ...overrides,
  };
}

export function makeGameState(
  shooter: Player,
  target: Player,
  aiProfile: Player["aiProfile"] = "v1-random",
): GameState {
  const aiPlayer: Player = {
    ...shooter,
    isHuman: false,
    aiProfile,
    tank: { ...shooter.tank, id: shooter.tank.id },
  };
  return {
    phase: "COMBAT",
    players: [aiPlayer, target],
    currentPlayerIndex: 0,
    turn: 1,
    windForce: 0,
    gravity: 260,
  };
}

export function flatTerrain(width: number, height: number, surfaceRatio = 0.7): TerrainManager {
  const terrain = new TerrainManager(width, height);
  const heights = (terrain as unknown as { heights: number[] }).heights;
  const surfaceY = height * surfaceRatio;
  for (let x = 0; x < width; x++) {
    heights[x] = surfaceY;
  }
  return terrain;
}

export function terrainWithMidObstacle(
  width: number,
  height: number,
  obstacleStart: number,
  obstacleEnd: number,
  peakY: number,
): TerrainManager {
  const terrain = flatTerrain(width, height);
  const heights = (terrain as unknown as { heights: number[] }).heights;
  for (let x = obstacleStart; x <= obstacleEnd; x++) {
    heights[x] = peakY;
  }
  return terrain;
}

export function terrainInternals(terrain: TerrainManager): {
  needsFullRedraw: boolean;
  isDirty: boolean;
  dirtyStartX: number;
  dirtyEndX: number;
} {
  return terrain as unknown as {
    needsFullRedraw: boolean;
    isDirty: boolean;
    dirtyStartX: number;
    dirtyEndX: number;
  };
}

