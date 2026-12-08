import type { GameState } from "../../../types/game";
import type { Player } from "../../../types/player";
import { type WeaponId } from "../../../types/weapon";
import type { TerrainManager } from "../../engine/Terrain";
import type { AIDecisionRuntime, AIEngine } from "./AIEngine";
import type { AIObserver } from "../../observation";
import { DecisionObservation, observedFallback, captureDecisionInitial } from "./decisionObservation";
import { DecisionRandom } from "./decisionRandom";
import {
  ADVANCED_GAFFES,
  finalizeAdvancedAim,
} from "./aimCorruption";
import {
  type AimMemory,
  recordAimAttempt,
  resetAimMemoryForRound,
} from "./aimMemory";
import type { SniperPhysicalChoice } from "./sniperPhysicalSelection";
import { chooseSniperTransitionShot } from "./sniperTransitionSelection";
import { consumeHitReaction, getHitReactionIntensity } from "./hitReaction";

type SniperMemory = AimMemory;
type TargetRule = "mémoire" | "ia la plus faible" | "humain le plus faible" | "alternative sans nouvelle transition" |
  "repli vers un autre tank" | "élimination menace existante unique";

function logSniperDecision(build: () => object): void {
  if (!import.meta.env?.DEV) return;
  console.info("[AI SNIPER] Décision", JSON.stringify(build()));
}

function sniperDecisionPayload(
  self: Player,
  target: Player,
  targetRule: TargetRule,
  gameState: GameState,
  terrain: TerrainManager,
  attempts: number,
  offsetDirection: number,
  offset: number,
  choice: SniperPhysicalChoice,
  reactionIntensity: number,
  gaffeOccurred: boolean,
  finalCommand: { angle: number; power: number },
): object {
  return {
    choice: {
      weaponId: choice.weaponId,
      reason: choice.reason,
      certified: choice.certified,
      kind: choice.point.kind,
      variant: choice.variant,
      point: { x: choice.point.x, y: choice.point.y },
      aimedPoint: { x: choice.point.x + offset, y: choice.point.y },
      rawCommand: choice.rawCommand,
      predictedCommand: choice.command,
      reactionIntensity,
      gaffeOccurred,
      finalCommand,
    },
    selectionReason: choice.trace.selectionReason,
    runnerUp: choice.trace.runnerUp,
    shooterId: self.id,
    targetId: target.id,
    targetRule,
    round: gameState.roundNumber,
    turn: gameState.turn,
    windForce: gameState.windForce,
    weather: gameState.weather,
    gravity: gameState.gravity,
    attempts,
    offsetDirection,
    offset,
    material: terrain.getMaterialAt(target.tank.position.x),
    bulletStock: self.inventory.BULLET ?? 0,
    drillerStock: self.inventory.DRILLER ?? 0,
    admissible: choice.trace.admissible,
    refusals: choice.trace.refusals,
    searches: choice.trace.searches,
    solverCalls: choice.trace.solverCalls,
    ballisticCacheHits: choice.trace.ballisticCacheHits,
    forecasts: choice.trace.forecasts,
    cacheHits: choice.trace.cacheHits,
  };
}

export class AISniperStrategy implements AIEngine {
  public onDecisionObserved?: AIObserver;
  public onTargetSelected?: (playerId: string, targetId: string) => void;
  private readonly memories: Map<string, SniperMemory>;
  private readonly random: DecisionRandom;
  private readonly transitionArgs: [detector?: undefined, random?: () => number];

  constructor(
    runtime?: AIDecisionRuntime,
  ) {
    this.random = new DecisionRandom(runtime?.random);
    this.transitionArgs = runtime ? [undefined, this.random.next] : [];
    this.memories = runtime?.memories ?? new Map();
  }

  private getMem(playerId: string): SniperMemory {
    const existing = this.memories.get(playerId);
    if (existing) return existing;

    const memory: SniperMemory = { currentTargetAttempts: 0 };
    this.memories.set(playerId, memory);
    return memory;
  }

  async executeTurn(
    tankId: string,
    gameState: GameState,
    terrainManager: TerrainManager,
  ): Promise<{ angle: number; power: number; weaponId?: WeaponId }> {
    const self = gameState.players.find((player) => player.tank.id === tankId);
    const initial = this.onDecisionObserved ? captureDecisionInitial(gameState, self ? this.memories.get(self.id) : null) : undefined;
    if (!self || self.tank.isDead) {
      logSniperDecision(() => ({
        choice: { weaponId: "MISSILE", certified: false, finalCommand: { angle: 45, power: 50 } },
        finalReason: "tireur absent ou mort",
        shooterId: self?.id,
        round: gameState.roundNumber,
        turn: gameState.turn,
      }));
      return observedFallback(this.onDecisionObserved, self, tankId, "shooter-unavailable", initial);
    }

    const memory = this.getMem(self.id);
    resetAimMemoryForRound(memory, gameState.roundNumber);

    const enemies = gameState.players.filter(
      (player) => player.id !== self.id && !player.tank.isDead,
    );
    if (enemies.length === 0) {
      logSniperDecision(() => ({
        choice: { weaponId: "MISSILE", certified: false, finalCommand: { angle: 45, power: 50 } },
        finalReason: "aucun adversaire vivant",
        shooterId: self.id,
        round: gameState.roundNumber,
        turn: gameState.turn,
        windForce: gameState.windForce,
        weather: gameState.weather,
        gravity: gameState.gravity,
      }));
      return observedFallback(this.onDecisionObserved, self, tankId, "no-target", initial);
    }

    const remembered = memory.currentTargetId
      ? enemies.find((enemy) => enemy.id === memory.currentTargetId)
      : undefined;
    let targetRule: TargetRule;
    let target: Player;
    if (remembered) {
      target = remembered;
      targetRule = "mémoire";
    } else {
      const aiEnemies = enemies.filter((enemy) => !enemy.isHuman);
      const candidates = aiEnemies.length > 0 ? aiEnemies : enemies;
      targetRule = aiEnemies.length > 0 ? "ia la plus faible" : "humain le plus faible";
      target = candidates.toSorted((left, right) => {
        const healthDifference = left.tank.health - right.tank.health;
        if (healthDifference !== 0) return healthDifference;
        return Number(left.isHuman) - Number(right.isHuman);
      })[0];
    }

    const nextAttempts = memory.currentTargetId === target.id ? memory.currentTargetAttempts + 1 : 1;
    const selected = chooseSniperTransitionShot(self, target, gameState, terrainManager, nextAttempts,
      Boolean(this.onDecisionObserved), ...this.transitionArgs);
    if (selected.trace.reason === "single-existing-threat-accepted") targetRule = "élimination menace existante unique";
    else if (selected.target !== target) targetRule = selected.trace.reason === "fallback-target-accepted"
      ? "repli vers un autre tank" : "alternative sans nouvelle transition";
    target = selected.target;
    const { attempts, offsetDirection, offset, choice } = selected;
    recordAimAttempt(memory, target.id);
    this.onTargetSelected?.(self.id, target.id);
    const observation = this.onDecisionObserved ? new DecisionObservation(this.onDecisionObserved, self, target, gameState, initial) : undefined;
    const weaponId = choice.weaponId;
    self.tank.currentWeapon = weaponId;

    const gaffe = ADVANCED_GAFFES["v3-sniper"];
    const gaffeChance = weaponId === "BULLET" ? 0 : gaffe.chance;
    const reactionIntensity = getHitReactionIntensity(
      self.aiProfile ?? "v3-sniper",
      self.tank.hitReaction,
    );
    let perturbed = false;
    let command = choice.rawCommand;
    observation?.proposed({ ...command, weaponId });
    observation?.evaluated({ ...choice.command, weaponId }, choice.point);
    observation?.step("offset", null, null, { offset, offsetDirection, aimedPoint: { x: choice.point.x + offset, y: choice.point.y } });
    let before = command;
    if (reactionIntensity > 0) {
      command = this.random.corrupt(
        command,
        reactionIntensity * gaffe.angleAmplitude,
        reactionIntensity * gaffe.powerAmplitude,
      );
      perturbed = true;
    }
    // Keep the decision draw even when BULLET is exempt from corruption.
    const gaffeOccurred = this.random.gaffe(gaffeChance);
    observation?.step("reaction", before, command, { intensity: reactionIntensity });
    before = command;
    if (gaffeOccurred) {
      command = this.random.corrupt(
        command,
        gaffe.angleAmplitude,
        gaffe.powerAmplitude,
      );
      perturbed = true;
    }

    consumeHitReaction(self.tank.hitReaction);
    observation?.step("gaffe", before, command, { chance: gaffeChance, occurred: gaffeOccurred });
    const fired = perturbed ? finalizeAdvancedAim(command) : choice.command;
    observation?.step("finalize", command, fired);
    observation?.finish({ ...fired, weaponId }, choice.reason, { ...choice.trace, targetRule, certified: choice.certified,
      rawCommand: choice.rawCommand, predictedCommand: choice.command, variant: choice.variant,
      lethalTransition: selected.trace });
    logSniperDecision(() => ({ ...sniperDecisionPayload(
      self, target, targetRule, gameState, terrainManager, attempts, offsetDirection, offset, choice,
      reactionIntensity, gaffeOccurred, fired,
    ), lethalTransition: selected.trace }));
    return { ...fired, weaponId };
  }

  getResolutionFallback(): { angle: number; power: number } | null {
    return {
      angle: Math.round(45 + this.random.next() * 90),
      power: Math.round(55 + this.random.next() * 20),
    };
  }
}
