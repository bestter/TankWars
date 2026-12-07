import { secureRandom } from "../../../utils/random";
import type { GameState } from "../../../types/game";
import type { Player } from "../../../types/player";
import { type WeaponId } from "../../../types/weapon";
import type { TerrainManager } from "../../engine/Terrain";
import type { AIEngine } from "./AIEngine";
import type { AIObserver } from "../../observation";
import { DecisionObservation, observedFallback, captureDecisionInitial } from "./decisionObservation";
import {
  ADVANCED_GAFFES,
  applySignedCorruption,
  finalizeAdvancedAim,
} from "./aimCorruption";
import {
  type AimMemory,
  recordAimAttempt,
  resetAimMemoryForRound,
} from "./aimMemory";
import { maybeGaffe, signedImpactOffset } from "./fallibleAim";
import { solveHeuristicAim } from "./heuristicShot";
import { consumeHitReaction, getHitReactionIntensity } from "./hitReaction";
import { shouldPickBulldozer } from "./bulldozerTactics";
import {
  chooseLocalMaterialShot,
  LOCAL_MATERIAL_MAX_PROPOSALS,
  type MaterialProposalObservation,
} from "./localMaterialPlanner";

export type HeuristicWeaponSource =
  | "grenade-relief"
  | "cluster-grouping"
  | "nuke-roll"
  | "thermonuclear-roll"
  | "bulldozer"
  | "missile-default";

export class AIHeuristicStrategy implements AIEngine {
  public onDecisionObserved?: AIObserver;
  public onTargetSelected?: (playerId: string, targetId: string) => void;
  private memories = new Map<string, AimMemory>();

  private getMem(playerId: string): AimMemory {
    const existing = this.memories.get(playerId);
    if (existing) return existing;

    const memory: AimMemory = {
      currentTargetAttempts: 0,
    };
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
    if (!isCurrent()) throw new Error("AI_CANCELLED");
    const playerById = new Map<string, Player>();
    let self: Player | undefined;
    for (const player of gameState.players) {
      playerById.set(player.id, player);
      if (player.tank.id === tankId) self = player;
    }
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

    let target: Player | undefined;
    const revengeId = self.tank.lastHitBy;
    if (revengeId) {
      const revengeTarget = playerById.get(revengeId);
      if (
        revengeTarget &&
        revengeTarget.id !== self.id &&
        !revengeTarget.tank.isDead
      ) {
        target = revengeTarget;
      }
    }

    if (!target && memory.currentTargetId) {
      const currentTarget = playerById.get(memory.currentTargetId);
      if (
        currentTarget &&
        currentTarget.id !== self.id &&
        !currentTarget.tank.isDead
      ) {
        target = currentTarget;
      }
    }

    if (!target) {
      const aiEnemies = enemies.filter((enemy) => !enemy.isHuman);
      const candidates = aiEnemies.length > 0 ? aiEnemies : enemies;
      target = candidates.toSorted((left, right) => {
        const healthDifference = left.tank.health - right.tank.health;
        if (healthDifference !== 0) return healthDifference;
        return Number(left.isHuman) - Number(right.isHuman);
      })[0];
    }
    if (!target) {
      return observedFallback(this.onDecisionObserved, self, tankId, "no-target", initial);
    }

    const targetReason = target.id === revengeId ? "revenge" : target.id === memory.currentTargetId ? "memory" : "weakest-ai-before-human";
    const nextAttempts = memory.currentTargetId === target.id ? memory.currentTargetAttempts + 1 : 1;
    const { weaponId: ordinaryWeapon, weaponSource } = this.chooseWeapon(
      self,
      target,
      terrainManager,
      gameState,
    );
    const offset = signedImpactOffset(
      nextAttempts,
      "v2-heuristic",
      gameState.roundNumber,
    );
    const proposals: MaterialProposalObservation[] | undefined = this.onDecisionObserved ? [] : undefined;
    const choice = chooseLocalMaterialShot("v2-heuristic", self, target, gameState, terrainManager,
      ordinaryWeapon, (point, weapon, variant) => solveHeuristicAim(
        self, point.x, point.y, gameState.weather ?? gameState.windForce, gameState.gravity, terrainManager, weapon, variant,
      ), offset, proposals ? proposal => proposals.push(proposal) : undefined);
    if (!isCurrent()) throw new Error("AI_CANCELLED");
    this.onTargetSelected?.(self.id, target.id);
    recordAimAttempt(memory, target.id);
    const observation = this.onDecisionObserved ? new DecisionObservation(this.onDecisionObserved, self, target, gameState, initial) : undefined;
    const weaponId = choice.weaponId;
    self.tank.currentWeapon = weaponId;
    onWeaponSelected?.(weaponId);

    const aimedPoint = { x: choice.point.x + offset, y: choice.point.y };
    const gaffe = ADVANCED_GAFFES["v2-heuristic"];
    let perturbed = false;
    let command = choice.rawCommand;
    observation?.proposed({ ...command, weaponId });
    observation?.evaluated({ ...choice.command, weaponId }, choice.point);
    observation?.step("offset", null, null, { offset, aimedPoint });
    const reactionIntensity = getHitReactionIntensity(
      self.aiProfile ?? "v2-heuristic",
      self.tank.hitReaction,
    );
    let before = command;
    if (reactionIntensity > 0) {
      command = applySignedCorruption(
        command,
        reactionIntensity * gaffe.angleAmplitude,
        reactionIntensity * gaffe.powerAmplitude,
      );
      perturbed = true;
    }
    observation?.step("reaction", before, command, { intensity: reactionIntensity });
    before = command;
    const gaffeOccurred = maybeGaffe(gaffe.chance);
    if (gaffeOccurred) {
      command = applySignedCorruption(
        command,
        gaffe.angleAmplitude,
        gaffe.powerAmplitude,
      );
      perturbed = true;
    }
    observation?.step("gaffe", before, command, { chance: gaffe.chance, occurred: gaffeOccurred });

    consumeHitReaction(self.tank.hitReaction);
    const finalized = perturbed ? finalizeAdvancedAim(command) : choice.command;
    const certified = choice.reason !== "ordinary";
    observation?.step("finalize", command, finalized);
    observation?.finish({ ...finalized, weaponId }, choice.reason, {
      certified,
      variant: choice.variant,
      point: choice.point,
      aimedPoint,
      offset,
      rawCommand: choice.rawCommand,
      predictedCommand: choice.command,
      proposals,
      ordinaryWeapon,
      weaponSource,
      searchLimit: LOCAL_MATERIAL_MAX_PROPOSALS,
      unexamined: "not-evaluated",
      targetReason,
    });
    return { ...finalized, weaponId };
  }

  private chooseWeapon(
    self: Player,
    target: Player,
    terrain: TerrainManager,
    gameState: GameState,
  ): { weaponId: WeaponId; weaponSource: HeuristicWeaponSource } {
    const has = (id: WeaponId) => (self.inventory[id] ?? 0) > 0;
    let terrainVariance = 0;
    const steps = 6;
    const stepX = (target.tank.position.x - self.tank.position.x) / steps;
    let previousHeight = terrain.getHeightAt(self.tank.position.x);
    for (let step = 1; step <= steps; step += 1) {
      const height = terrain.getHeightAt(self.tank.position.x + stepX * step);
      terrainVariance = Math.max(
        terrainVariance,
        Math.abs(height - previousHeight),
      );
      previousHeight = height;
    }
    if (terrainVariance > 28 && has("GRENADE")) {
      return { weaponId: "GRENADE", weaponSource: "grenade-relief" };
    }

    const nearby = gameState.players.filter(
      (player) =>
        player.id !== self.id &&
        !player.tank.isDead &&
        Math.abs(player.tank.position.x - target.tank.position.x) < 70,
    ).length;
    if (nearby >= 2 && has("CLUSTER")) {
      return { weaponId: "CLUSTER", weaponSource: "cluster-grouping" };
    }

    const targetHealthTotal = target.tank.health + target.tank.shield;
    if (
      Math.abs(target.tank.position.x - self.tank.position.x) > 380 &&
      targetHealthTotal >= 40
    ) {
      if (has("NUKE") && secureRandom() < 0.2) {
        return { weaponId: "NUKE", weaponSource: "nuke-roll" };
      }
      if (has("THERMONUCLEAR") && secureRandom() < 0.1) {
        return { weaponId: "THERMONUCLEAR", weaponSource: "thermonuclear-roll" };
      }
    }

    if (shouldPickBulldozer(self, target, terrain)) {
      return { weaponId: "BULLDOZER", weaponSource: "bulldozer" };
    }
    return { weaponId: "MISSILE", weaponSource: "missile-default" };
  }

  getResolutionFallback(): { angle: number; power: number } | null {
    return {
      angle: Math.round(30 + secureRandom() * 120),
      power: Math.round(48 + secureRandom() * 28),
    };
  }
}
