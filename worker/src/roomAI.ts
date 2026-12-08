import type { FireCommand, GameState } from "../../src/types/game";
import type { Player } from "../../src/types/player";
import { AIByProfileStrategy } from "../../src/game/entities/ai/AIByProfileStrategy";
import type { AimMemory } from "../../src/game/entities/ai/aimMemory";
import type { TerrainManager } from "../../src/game/engine/Terrain";
import { consumeWeaponForFire } from "../../src/game/shop/shopTransaction";
import { createSeededRNG } from "../../src/utils/random";

export interface RoomAIDecision {
  command: FireCommand;
  rngState: number;
  memory?: AimMemory;
  reaction?: Player["tank"]["hitReaction"];
  fallback: boolean;
}

/** The roster is a detached physical snapshot. Only the caller can commit this proposal. */
export async function planRoomAITurn(state: GameState, terrain: TerrainManager, seed: number,
  previous: AimMemory | undefined, isCurrent: () => boolean): Promise<RoomAIDecision | null> {
  const shooter = state.players[state.currentPlayerIndex];
  const memories = new Map<string, AimMemory>();
  if (previous) memories.set(shooter.id, { ...previous });
  const rng = createSeededRNG(seed);
  const ai = new AIByProfileStrategy(isCurrent, { memories, random: rng.next });
  try {
    const aim = await ai.executeTurn(shooter.tank.id, state, terrain, isCurrent);
    if (!isCurrent()) return null;
    const command = { ...aim, weaponId: aim.weaponId ?? shooter.tank.currentWeapon };
    const stock = consumeWeaponForFire(shooter, command.weaponId);
    if (!stock.ok) throw new Error(stock.reason);
    return { command, rngState: rng.state(), memory: memories.get(shooter.id),
      reaction: shooter.tank.hitReaction, fallback: false };
  } catch (error) {
    if (!isCurrent()) return null;
    console.error("[GameRoom] AI decision failed, firing a fallback missile", { playerId: shooter.id, error });
    const fresh = createSeededRNG(seed);
    const fallback = new AIByProfileStrategy(isCurrent, { memories: new Map(), random: fresh.next });
    const aim = fallback.getResolutionFallback() ?? { angle: 45, power: 50 };
    return { command: { ...aim, weaponId: "MISSILE" }, rngState: fresh.state(), fallback: true };
  }
}
