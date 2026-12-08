import type { Player } from "../../types/player";
import { COMBAT_GRAVITY } from "../combatConstants";
import { PhysicsEngine } from "../engine/PhysicsEngine";
import { BALLISTICS_DT, launchFromBarrel } from "../engine/projectileMotion";
import { TerrainManager } from "../engine/Terrain";
import { TankManager } from "../entities/TankManager";
import type { RoundMap } from "../round/prepareRound";
import type { CombatEvent } from "./combatCatchUp";
import type { ShotMessage } from "./protocol";

export interface RoomPhysicsScene {
  terrain: TerrainManager;
  players: Player[];
}

export interface ResolvedRoomShot extends RoomPhysicsScene {
  directHitVictimIds: string[];
}

export function initialRoomScene(map: RoundMap, initialPlayers: readonly Player[]): RoomPhysicsScene {
  const terrain = new TerrainManager(map.width, map.height);
  terrain.loadHeights(map.heights, map.materials);
  return { terrain, players: structuredClone([...initialPlayers]) };
}

export function cloneRoomScene(scene: RoomPhysicsScene): RoomPhysicsScene {
  return { terrain: scene.terrain.clone(), players: structuredClone(scene.players) };
}

type PhysicsShot = Pick<ShotMessage, "ownerId" | "shotId" | "physicsSeed" | "command">;

/** Resolve an actual, already debited SHOT on copies. Never consume decision randomness or award money here. */
export function resolveRoomShot(scene: RoomPhysicsScene, shot: PhysicsShot, wind: number): ResolvedRoomShot {
  return resolveRoomShotInPlace(cloneRoomScene(scene), shot, wind);
}

function resolveRoomShotInPlace({ terrain, players }: RoomPhysicsScene, shot: PhysicsShot, wind: number): ResolvedRoomShot {
  const tanks = new TankManager();
  tanks.setPlayers(players);
  const shooter = tanks.getPlayerById(shot.ownerId);
  if (!shooter || shooter.tank.isDead) throw new Error("Invalid shooter in the room combat journal");
  const { angle, power, weaponId } = shot.command;
  shooter.tank.angle = angle;
  shooter.tank.power = power;
  const directVictims = new Set<string>();
  tanks.onDamageApplied = event => {
    if (event.classification === "direct" && event.weaponId !== "BULLDOZER" && event.victimId !== shot.ownerId) directVictims.add(event.victimId);
  };
  tanks.beginShotAttribution(shot.shotId, shooter.id, weaponId);
  const physics = new PhysicsEngine(undefined, false);
  physics.setShotSeed(shot.physicsSeed);
  const barrel = launchFromBarrel(shooter.tank.position.x, shooter.tank.position.y, angle);
  physics.launchProjectile(barrel.x, barrel.y, angle, power, weaponId, shooter.id, shooter.tank.color,
    { shotId: shot.shotId, munitionId: 0 });
  // Even four GRENADE arcs plus a full-height tank fall at 16 px/s fit within two simulated minutes.
  // Stop a corrupt simulation without certifying partial effects.
  for (let step = 0; step < 120 / BALLISTICS_DT; step++) {
    physics.updateProjectiles(BALLISTICS_DT, COMBAT_GRAVITY, wind, terrain, tanks);
    tanks.applyGravity(BALLISTICS_DT, terrain);
    tanks.checkTankBurial(terrain);
    if (!physics.hasActiveProjectiles() && !tanks.anyTankIsFalling()) {
      return { terrain, players, directHitVictimIds: [...directVictims] };
    }
  }
  throw new Error("Room shot failed to settle");
}

/** Return an independent result for callers that retain the previous scene. */
export function replayRoomEvent(scene: RoomPhysicsScene, event: CombatEvent, wind: number): RoomPhysicsScene {
  if (event.type === "SHOT") return resolveRoomShot(scene, event, wind);
  if (event.type !== "ZEUS_STRIKE_APPLIED") return scene;
  const next = { terrain: scene.terrain, players: structuredClone(scene.players) };
  replayRoomEventInPlace(next, event, wind);
  return next;
}

/** Replay a committed event on a scene owned exclusively by the reconstruction. */
export function replayRoomEventInPlace(scene: RoomPhysicsScene, event: CombatEvent, wind: number): void {
  if (event.type === "SHOT") {
    resolveRoomShotInPlace(scene, event, wind);
    return;
  }
  if (event.type !== "ZEUS_STRIKE_APPLIED") return;
  const tanks = new TankManager();
  tanks.setPlayers(scene.players);
  tanks.applyZeusStrike(event.zeusId, event.targetId);
}
