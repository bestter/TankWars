import type { FireCommand } from "../types/game";
import type { Player } from "../types/player";
import type { RewardComponent } from "./economy/shotRewards";
import type { REINFORCED_SHIELD } from "./shop/shopTransaction";
import type { WeaponId } from "../types/weapon";

export type Aim = Pick<FireCommand, "angle" | "power">;
export interface AIObservation {
  initial?: { state: import("../types/game").GameState; memory: unknown; opponentNuclearStocks: "archived-only-never-known" };
  playerId: string | null; tankId: string; profile: Player["aiProfile"] | null;
  shooter: Player | null;
  target: { playerId: string; tankId: string; position: { x: number; y: number } } | null;
  point: { x: number; y: number } | null;
  nominal: FireCommand | null; evaluated: FireCommand | null; final: FireCommand;
  raw?: FireCommand | null;
  environment: { windForce: number; weather?: import("./wind").LocalWeather; gravity: number } | null;
  steps: Array<{ kind: "offset" | "reaction" | "gaffe" | "direction-error" | "power-error" | "finalize";
    before: Aim | null; after: Aim | null; parameters: Record<string, unknown> }>;
  reason: string | null; diagnostics: unknown;
}
export type AIObserver = (observation: AIObservation) => void;
export interface CreditObservation {
  source: "shot" | "zeus"; causalId: number; playerId: string;
  amount: number; before: number; after: number; components: readonly RewardComponent[];
}
export type PurchaseObservation = {
  playerId: string; profile: Player["aiProfile"]; quantity: 1; price: number;
  moneyBefore: number; moneyAfter: number;
} & (
  | { weaponId: WeaponId; stockBefore: number; stockAfter: number; equipmentId?: never }
  | { equipmentId: typeof REINFORCED_SHIELD; weaponId?: never }
);
export interface PhysicalObservation {
  kind: "cluster" | "grenade"; shotId: number; munitionId: number;
  draws: number[]; parameters: Record<string, unknown>;
}
