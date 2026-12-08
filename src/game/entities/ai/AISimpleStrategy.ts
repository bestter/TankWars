import { DecisionRandom } from "./decisionRandom";
import type { GameState } from "../../../types/game";
import type { WeaponId } from "../../../types/weapon";
import type { TerrainManager } from "../../engine/Terrain";
import type { AIDecisionRuntime, AIEngine } from "./AIEngine";
import type { AIObserver } from "../../observation";
import { DecisionObservation, observedFallback, captureDecisionInitial } from "./decisionObservation";
import {
  finalizeSimpleAim,
  interpolateAimCommands,
  sampleSimpleGaffe,
  sampleSimpleSecondaryDelta,
} from "./aimCorruption";
import {
  type AimMemory,
  recordAimAttempt,
  resetAimMemoryForRound,
} from "./aimMemory";
import { normalizeAimRound } from "./fallibleAim";
import { consumeHitReaction, getHitReactionIntensity } from "./hitReaction";

type SimpleMemory = AimMemory;

export interface SimpleErrorChances {
  gaffe: number;
  direction: number;
  power: number;
}

export type SimpleWeaponSource =
  | "nuke-roll"
  | "thermonuclear-roll"
  | "currentWeapon-or-missile";

function isNuclearWeapon(weaponId: WeaponId | undefined): boolean {
  return weaponId === "NUKE" || weaponId === "THERMONUCLEAR";
}

function selectSimpleWeapon(
  inventory: Partial<Record<WeaponId, number>>,
  currentWeapon: WeaponId | undefined,
  random: () => number,
): { weaponId: WeaponId; weaponSource: SimpleWeaponSource } {
  if ((inventory.NUKE ?? 0) > 0 && random() < 0.2) {
    return { weaponId: "NUKE", weaponSource: "nuke-roll" };
  }
  if ((inventory.THERMONUCLEAR ?? 0) > 0 && random() < 0.1) {
    return { weaponId: "THERMONUCLEAR", weaponSource: "thermonuclear-roll" };
  }
  const weaponId =
    currentWeapon && !isNuclearWeapon(currentWeapon)
      ? currentWeapon
      : "MISSILE";
  return { weaponId, weaponSource: "currentWeapon-or-missile" };
}

const SIMPLE_ERROR_CHANCES: Record<number, SimpleErrorChances> = {
  1: { gaffe: 0.5, direction: 0.4, power: 0.5 },
  2: { gaffe: 0.4, direction: 0.35, power: 0.45 },
  3: { gaffe: 0.3, direction: 0.3, power: 0.4 },
  4: { gaffe: 0.25, direction: 0.25, power: 0.35 },
  5: { gaffe: 0.22, direction: 0.22, power: 0.3 },
  11: { gaffe: 0.2, direction: 0.2, power: 0.25 },
};

export function getSimpleErrorChances(
  roundNumber: number | undefined,
): SimpleErrorChances {
  const round = Math.floor(normalizeAimRound(roundNumber));
  if (round <= 4) return SIMPLE_ERROR_CHANCES[round];
  return round <= 10 ? SIMPLE_ERROR_CHANCES[5] : SIMPLE_ERROR_CHANCES[11];
}

export class AISimpleStrategy implements AIEngine {
  public onDecisionObserved?: AIObserver;
  public onTargetSelected?: (playerId: string, targetId: string) => void;
  private readonly isActive: () => boolean;
  private readonly memories: Map<string, SimpleMemory>;
  private readonly random: DecisionRandom;

  constructor(
    isActive: () => boolean = () => true,
    runtime?: AIDecisionRuntime,
  ) {
    this.isActive = isActive;
    this.random = new DecisionRandom(runtime?.random);
    this.memories = runtime?.memories ?? new Map();
  }

  private getMem(playerId: string): SimpleMemory {
    const existing = this.memories.get(playerId);
    if (existing) return existing;

    const memory: SimpleMemory = { currentTargetAttempts: 0 };
    this.memories.set(playerId, memory);
    return memory;
  }

  async executeTurn(
    tankId: string,
    gameState: GameState,
    terrainManager: TerrainManager,
    isCurrent: () => boolean = () => true,
    onWeaponSelected?: (weaponId: WeaponId) => void,
  ): Promise<{ angle: number; power: number; weaponId?: WeaponId }> {
    if (!this.isActive() || !isCurrent()) throw new Error("AI_CANCELLED");
    const self = gameState.players.find((player) => player.tank.id === tankId);
    const initial = this.onDecisionObserved ? captureDecisionInitial(gameState, self ? this.memories.get(self.id) : null) : undefined;
    if (!self || self.tank.isDead) {
      return observedFallback(this.onDecisionObserved, self, tankId, "shooter-unavailable", initial);
    }

    const memory = this.getMem(self.id);
    resetAimMemoryForRound(memory, gameState.roundNumber);
    const enemies = gameState.players.filter(
      (player) => player.id !== self.id && !player.tank.isDead,
    );
    if (enemies.length === 0) {
      return observedFallback(this.onDecisionObserved, self, tankId, "no-target", initial);
    }

    let target = memory.currentTargetId
      ? enemies.find((enemy) => enemy.id === memory.currentTargetId)
      : undefined;
    if (!target) {
      const aiEnemies = enemies.filter((enemy) => !enemy.isHuman);
      const candidates = aiEnemies.length > 0 ? aiEnemies : enemies;
      target = candidates.toSorted(
        (left, right) => left.tank.health - right.tank.health,
      )[0];
    }
    if (!target) {
      return observedFallback(this.onDecisionObserved, self, tankId, "no-target", initial);
    }

    const targetReason = target.id === memory.currentTargetId ? "memory" : "weakest-ai-before-human";
    this.onTargetSelected?.(self.id, target.id);
    const observation = this.onDecisionObserved ? new DecisionObservation(this.onDecisionObserved, self, target, gameState, initial) : undefined;
    const attempts = recordAimAttempt(memory, target.id);
    const { weaponId, weaponSource } = selectSimpleWeapon(
      self.inventory,
      self.tank.currentWeapon,
      this.random.next,
    );
    self.tank.currentWeapon = weaponId;
    onWeaponSelected?.(weaponId);
    const chances = getSimpleErrorChances(gameState.roundNumber);
    const reactionIntensity = getHitReactionIntensity(
      "v1-random",
      self.tank.hitReaction,
    );

    if (this.random.gaffe(chances.gaffe)) {
      consumeHitReaction(self.tank.hitReaction);
      const sampled = sampleSimpleGaffe(this.random.next);
      const final = { ...finalizeSimpleAim(sampled), weaponId };
      observation?.step("gaffe", null, sampled, { chance: chances.gaffe, occurred: true, shortCircuit: true });
      observation?.step("finalize", sampled, final);
      observation?.finish(final, "early-gaffe", { targetReason, chances, weaponSource, unexamined: "early-gaffe" });
      return final;
    }
    observation?.step("gaffe", null, null, { chance: chances.gaffe, occurred: false, shortCircuit: true });

    const aimX =
      target.tank.position.x +
      this.random.offset(attempts, "v1-random", gameState.roundNumber);
    const { computeHeuristicShot } = await import("./heuristicShot");
    if (!this.isActive() || !isCurrent()) throw new Error("AI_CANCELLED");
    let command = computeHeuristicShot(
      self,
      aimX,
      target.tank.position.y - 6,
      gameState.weather ?? gameState.windForce,
      gameState.gravity,
      terrainManager,
    );
    observation?.step("offset", null, null, { offset: aimX - target.tank.position.x, aimedPoint: { x: aimX, y: target.tank.position.y - 6 } });
    observation?.proposed({ ...command, weaponId });
    observation?.evaluated({ ...command, weaponId }, { x: target.tank.position.x, y: target.tank.position.y - 6 });

    let before = command;
    if (this.random.gaffe(chances.direction)) {
      command = { ...command, angle: command.angle + sampleSimpleSecondaryDelta(this.random.next) };
      observation?.step("direction-error", before, command, { chance: chances.direction, occurred: true });
    } else {
      observation?.step("direction-error", before, command, { chance: chances.direction, occurred: false });
    }
    before = command;
    if (this.random.gaffe(chances.power)) {
      command = { ...command, power: command.power + sampleSimpleSecondaryDelta(this.random.next) };
      observation?.step("power-error", before, command, { chance: chances.power, occurred: true });
    } else {
      observation?.step("power-error", before, command, { chance: chances.power, occurred: false });
    }
    before = command;
    if (reactionIntensity > 0) {
      command = interpolateAimCommands(
        command,
        sampleSimpleGaffe(this.random.next),
        reactionIntensity,
      );
    }
    observation?.step("reaction", before, command, { intensity: reactionIntensity });

    consumeHitReaction(self.tank.hitReaction);
    const final = { ...finalizeSimpleAim(command), weaponId };
    observation?.step("finalize", command, final);
    observation?.finish(final, "local-simple", { targetReason, chances, weaponSource, unexamined: "not-evaluated" });
    return final;
  }

  getResolutionFallback(): { angle: number; power: number } | null {
    return {
      angle: Math.round(40 + this.random.next() * 100),
      power: Math.round(55 + this.random.next() * 30),
    };
  }
}
