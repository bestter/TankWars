import type { GameState } from "../../../types/game";
import type { Player } from "../../../types/player";
import { TERRAIN_MATERIAL } from "../../../types/terrain";
import type { WeaponId } from "../../../types/weapon";
import type { TerrainManager } from "../../engine/Terrain";
import type { CombatDamageEvent } from "../../economy/shotRewards";
import { finalizeAdvancedAim, type AimCommand } from "./aimCorruption";
import type { AimVariant } from "./aimSearch";
import { localMaterialPoints, type TacticalPoint } from "./materialCandidates";
import { resolvePhysicalShot, FORECAST_SHOT_ID, type PhysicalResolution } from "./physicalShotForecast";

export const LOCAL_MATERIAL_MAX_PROPOSALS = 12;
export type MaterialSolver = (point: TacticalPoint, weapon: WeaponId, variant: AimVariant) => {
  command: AimCommand; complete: boolean;
};
export interface LocalMaterialChoice {
  readonly weaponId: WeaponId;
  readonly point: TacticalPoint;
  readonly variant: AimVariant;
  readonly rawCommand: AimCommand;
  readonly command: AimCommand;
  readonly certified: boolean;
  readonly reason: "useful" | "surviving" | "ordinary";
}
export interface MaterialProposalObservation {
  weaponId: WeaponId; point: TacticalPoint; aimedPoint: { x: number; y: number }; variant: AimVariant;
  rawCommand: AimCommand; command: AimCommand; reason: string; forecast: PhysicalResolution | null;
}

export function hasAppliedPhysicalDamage(event: CombatDamageEvent, shooterId: string, victimIds: ReadonlySet<string>): boolean {
  return event.shotId === FORECAST_SHOT_ID && event.shooterId === shooterId &&
    event.victimId !== shooterId && victimIds.has(event.victimId) &&
    event.shieldLostMilli + event.healthDamageMilli > 0;
}

export function hasPhysicalEffect(forecast: PhysicalResolution, shooter: Player, victimIds: ReadonlySet<string>): boolean {
  return forecast.complete && (forecast.damage.some((event) =>
    hasAppliedPhysicalDamage(event, shooter.id, victimIds)) || forecast.destruction.some((event) =>
    event.shotId === FORECAST_SHOT_ID && event.shooterId === shooter.id &&
    event.victimId !== shooter.id && victimIds.has(event.victimId)));
}

/** Fixed-order OK tactics. SNIPER uses chooseSniperPhysicalShot instead. */
export function chooseLocalMaterialShot(
  profile: "v2-heuristic", self: Player, target: Player, state: GameState,
  terrain: TerrainManager, ordinaryWeapon: WeaponId, solve: MaterialSolver,
  offset = 0,
  observe?: (proposal: MaterialProposalObservation) => void,
): LocalMaterialChoice {
  const material = terrain.getMaterialAt(target.tank.position.x);
  const has = (weapon: WeaponId) => weapon === "MISSILE" || (self.inventory[weapon] ?? 0) > 0;
  const ordinary: WeaponId =
    !has(ordinaryWeapon) || (ordinaryWeapon === "DRILLER" && material === TERRAIN_MATERIAL.ROCK)
      ? "MISSILE"
      : ordinaryWeapon;
  const promote = ordinary === "MISSILE" && material === TERRAIN_MATERIAL.SOFT && has("DRILLER");
  const weapons: WeaponId[] = [ordinary];
  if (has("DRILLER") && material === TERRAIN_MATERIAL.SOFT) {
    if (promote) weapons.unshift("DRILLER");
    else weapons.push("DRILLER");
  }
  weapons.push("MISSILE");
  const cache = new Map<string, PhysicalResolution>();
  let survivingMissile: LocalMaterialChoice | undefined;
  let survivingPaid: LocalMaterialChoice | undefined;
  let ordinaryMissileCandidate: LocalMaterialChoice | undefined;
  let selected: LocalMaterialChoice | undefined;
  const diagnostics = import.meta.env?.DEV ? { proposals: 0, searches: 0, forecasts: 0, rejections: [] as string[] } : undefined;
  let usefulForecast: PhysicalResolution | undefined;
  let survivingMissileForecast: PhysicalResolution | undefined;
  let survivingPaidForecast: PhysicalResolution | undefined;
  let proposals = 0;
  const targetIds = new Set([target.id]);
  outer: for (const weaponId of [...new Set(weapons)].filter(has)) {
    for (const point of localMaterialPoints(self, target, weaponId, terrain)) {
      for (const variant of ["full", "high"] as const) {
        if (proposals >= LOCAL_MATERIAL_MAX_PROPOSALS) break outer;
        proposals++;
        if (diagnostics) { diagnostics.proposals++; diagnostics.searches++; }
        const aimedPoint: TacticalPoint = { ...point, x: point.x + offset };
        const solution = solve(aimedPoint, weaponId, variant);
        const rawCommand = solution.command;
        const command = finalizeAdvancedAim(rawCommand);
        if (weaponId === "MISSILE" && point.kind === "tank" && variant === "full" && !ordinaryMissileCandidate) {
          ordinaryMissileCandidate = {
            weaponId: "MISSILE",
            point,
            variant: "full",
            rawCommand,
            command,
            certified: false,
            reason: "ordinary",
          };
        }
        if (!solution.complete) {
          observe?.({
            weaponId,
            point,
            aimedPoint: { x: aimedPoint.x, y: aimedPoint.y },
            variant,
            rawCommand,
            command,
            reason: "recherche incomplète",
            forecast: null,
          });
          diagnostics?.rejections.push("recherche incomplète");
          continue;
        }
        const key = JSON.stringify([weaponId, command.angle, command.power]);
        let forecast = cache.get(key);
        if (!forecast) {
          if (diagnostics) diagnostics.forecasts++;
          forecast = resolvePhysicalShot(state, terrain, self, weaponId, command);
          cache.set(key, forecast);
        }
        if (!forecast.complete) {
          observe?.({
            weaponId,
            point,
            aimedPoint: { x: aimedPoint.x, y: aimedPoint.y },
            variant,
            rawCommand,
            command,
            reason: "prévision incomplète",
            forecast,
          });
          diagnostics?.rejections.push("prévision incomplète");
          continue;
        }
        const safe = forecast.survivors.includes(self.id);
        const useful = hasPhysicalEffect(forecast, self, targetIds) &&
          (weaponId !== "BULLET" || forecast.hits.some((hit) => hit.directTargetId === target.id));
        const rejectedSoftPromotion = promote && weaponId === "DRILLER" && (!safe || !useful ||
          !forecast.support.some((support) => support.playerId === target.id && support.after > support.before));
        observe?.({
          weaponId,
          point,
          aimedPoint: { x: aimedPoint.x, y: aimedPoint.y },
          variant,
          rawCommand,
          command,
          reason: rejectedSoftPromotion
            ? "promotion SOFT non démontrée"
            : !safe
              ? "tireur détruit"
              : useful
                ? "useful"
                : "surviving",
          forecast,
        });
        if (rejectedSoftPromotion) {
          diagnostics?.rejections.push("promotion SOFT non démontrée");
          continue;
        }
        if (!safe) { diagnostics?.rejections.push("tireur détruit"); continue; }
        const candidate: LocalMaterialChoice = {
          weaponId,
          point,
          variant,
          rawCommand,
          command,
          certified: true,
          reason: useful ? "useful" : "surviving",
        };
        if (useful) {
          selected = candidate;
          if (import.meta.env?.DEV) usefulForecast = forecast;
          break outer;
        }
        if (weaponId === "MISSILE") {
          if (!survivingMissile) {
            survivingMissile = candidate;
            if (import.meta.env?.DEV) survivingMissileForecast = forecast;
          }
        } else if (!survivingPaid) {
          survivingPaid = candidate;
          if (import.meta.env?.DEV) survivingPaidForecast = forecast;
        }
      }
    }
  }
  const surviving = survivingMissile ?? survivingPaid;
  const survivingForecast = survivingMissile ? survivingMissileForecast : survivingPaidForecast;
  const ordinaryFallback: LocalMaterialChoice = ordinaryMissileCandidate ?? {
    weaponId: "MISSILE",
    point: { x: target.tank.position.x, y: target.tank.position.y - 6, kind: "tank" },
    variant: "full",
    rawCommand: { angle: 45, power: 50 },
    command: finalizeAdvancedAim({ angle: 45, power: 50 }),
    certified: false,
    reason: "ordinary",
  };
  const choice = selected ?? surviving ?? ordinaryFallback;
  const chosenForecast = selected ? usefulForecast : surviving ? survivingForecast : undefined;
  if (import.meta.env?.DEV) {
    console.info("[AI matériaux] Décision", { profile, shooterId: self.id, targetId: target.id,
      ordinaryWeapon, material, offset, choice, ...diagnostics,
      support: chosenForecast?.support,
      impacts: chosenForecast?.hits.map((hit) => ({ ...hit, material: terrain.getMaterialAt(hit.x) })),
    });
  }
  return choice;
}
