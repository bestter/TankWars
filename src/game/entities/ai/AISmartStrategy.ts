import { writeDecisionConsole } from "../../../utils/decisionConsole";
import { summarizeExpertDecision } from "./expertDecisionLog";
import { DecisionRandom } from "./decisionRandom";
import type { GameState } from "../../../types/game";
import { type WeaponId } from "../../../types/weapon";
import type { TerrainManager } from "../../engine/Terrain";
import type { AIDecisionRuntime, AIEngine } from "./AIEngine";
import type { AIObserver } from "../../observation";
import { DecisionObservation, observedFallback, captureDecisionInitial } from "./decisionObservation";
import {
  ADVANCED_GAFFES,
  finalizeAdvancedAim,
} from "./aimCorruption";
import {
  type AimMemory,
  recordAimAttempt,
  resetAimMemoryForRound,
} from "./aimMemory";
import { createExpertForecastCache, chooseExpertFallback } from "./expertShotEvaluator";
import { chooseExpertPlan, ordinaryExpertTarget, type ExpertDecisionTrace } from "./expertPlanner";
import { createExpertDecisionAim } from "./expertDecisionAim";
import { consumeHitReaction, getHitReactionIntensity } from "./hitReaction";
import { chooseExpertTacticalWeapon } from "./expertTacticalWeapon";
import { adjustWeaponForMaterial } from "./terrainMaterialTactics";

type SmartMemory = AimMemory;

export class AISmartStrategy implements AIEngine {
  public onDecisionObserved?: AIObserver;
  public onTargetSelected?: (playerId: string, targetId: string) => void;
  private readonly memories: Map<string, SmartMemory>;
  private readonly random: DecisionRandom;

  constructor(
    runtime?: AIDecisionRuntime,
  ) {
    this.random = new DecisionRandom(runtime?.random);
    this.memories = runtime?.memories ?? new Map();
  }

  private getMem(playerId: string): SmartMemory {
    const existing = this.memories.get(playerId);
    if (existing) return existing;

    const memory: SmartMemory = { currentTargetAttempts: 0 };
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
      return observedFallback(this.onDecisionObserved, self, tankId, "shooter-unavailable", initial);
    }

    const memory = this.getMem(self.id);
    resetAimMemoryForRound(memory, gameState.roundNumber);

    let decisionTrace: ExpertDecisionTrace | undefined;
    const cache = createExpertForecastCache(import.meta.env?.DEV || Boolean(this.onDecisionObserved));
    const aim = createExpertDecisionAim(memory, gameState.roundNumber, this.random.next);
    const plan = chooseExpertPlan(self, gameState, terrainManager, aim, undefined,
      import.meta.env?.DEV || this.onDecisionObserved ? (trace) => { decisionTrace = trace; } : undefined, cache, undefined, undefined, this.random.next);
    const target = plan
      ? gameState.players.find((player) => player.id === plan.primaryTargetId)
      : ordinaryExpertTarget(self, gameState.players, memory);
    if (!target) {
      if (import.meta.env?.DEV) {
        writeDecisionConsole("[AI EXPERT] Décision", {
          shooterId: self.id, round: gameState.roundNumber, turn: gameState.turn,
          ...decisionTrace, finalReason: "aucun adversaire vivant",
        });
      }
      return observedFallback(this.onDecisionObserved, self, tankId, "no-target", initial);
    }

    const targetSelection = { source: plan ? "main-plan" : "fallback",
      reason: plan ? "ranked-plan" : memory.currentTargetId === target.id ? "living-memory-target" : "ordinary-target-order",
      previousTargetId: memory.currentTargetId ?? null, targetId: target.id };
    this.onTargetSelected?.(self.id, target.id);
    const observation = this.onDecisionObserved ? new DecisionObservation(this.onDecisionObserved, self, target, gameState, initial) : undefined;
    const fallback = plan ? undefined : chooseExpertFallback(
      gameState, terrainManager, self, target, adjustWeaponForMaterial(
        chooseExpertTacticalWeapon(self, target, terrainManager, gameState),
        terrainManager.getMaterialAt(target.tank.position.x),
        (id) => (self.inventory[id] ?? 0) > 0,
      ), cache, aim.forTarget(target.id),
    );
    const choice = plan ?? fallback;
    if (!choice) {
      console.error("[AI EXPERT] Aucun choix de tir", { shooterId: self.id,
        round: gameState.roundNumber, turn: gameState.turn });
      const final = { angle: 45, power: 50, weaponId: "MISSILE" as const };
      observation?.finish(final, "no-shot-choice", decisionTrace);
      return final;
    }
    const { weaponId, point } = choice;
    const policy = choice.policy;
    const attempts = recordAimAttempt(memory, target.id);
    self.tank.currentWeapon = weaponId;

    let command = choice.rawCommand;
    observation?.proposed({ ...command, weaponId });
    observation?.evaluated({ ...choice.command, weaponId }, point);
    observation?.step("offset", null, null, { offset: choice.offset, aimedPoint: choice.requestedPoint });

    const gaffe = ADVANCED_GAFFES["v4-smart"];
    const reactionIntensity = getHitReactionIntensity(
      self.aiProfile ?? "v4-smart",
      self.tank.hitReaction,
    );
    let reactionCommand: typeof command | undefined;
    let before = command;
    if (reactionIntensity > 0) {
      command = this.random.corrupt(
        command,
        reactionIntensity * gaffe.angleAmplitude,
        reactionIntensity * gaffe.powerAmplitude,
      );
      if (import.meta.env?.DEV) reactionCommand = command;
    }
    const gaffeOccurred = this.random.gaffe(gaffe.chance);
    observation?.step("reaction", before, command, { intensity: reactionIntensity });
    before = command;
    if (gaffeOccurred) {
      command = this.random.corrupt(
        command,
        gaffe.angleAmplitude,
        gaffe.powerAmplitude,
      );
    }

    const finalAim = reactionIntensity > 0 || gaffeOccurred
      ? finalizeAdvancedAim(command) : choice.command;
    observation?.step("gaffe", before, command, { chance: gaffe.chance, occurred: gaffeOccurred });
    observation?.step("finalize", command, finalAim);
    const fallbackChoice = import.meta.env?.DEV || observation ? fallback && {
      kind: fallback.kind, targetId: target.id, weaponId, rawCommand: fallback.rawCommand,
      evaluatedCommand: fallback.command, forecast: fallback.forecast,
      selectionReason: fallback.selectionReason, conservationReason: fallback.conservationReason,
    } : undefined;
    observation?.finish({ ...finalAim, weaponId }, plan ? decisionTrace?.selectionReason ?? null : fallback?.selectionReason ?? null,
      { planner: decisionTrace ?? null, fallback: fallback?.selectionReason ?? null, policy, targetSelection, fallbackChoice,
        exploration: cache.diagnostics });
    if (import.meta.env?.DEV) {
      const rejectedUnprofitableShots = cache.diagnostics?.rejectedUnprofitableShots;
      const conservationReason = fallback?.conservationReason;
      writeDecisionConsole("[AI EXPERT] Décision", {
        shooterId: self.id, round: gameState.roundNumber, turn: gameState.turn,
        ...summarizeExpertDecision(decisionTrace), targetSelection,
        selectionReason: plan ? decisionTrace?.selectionReason : fallback?.selectionReason,
        weaponId, rawCommand: choice.rawCommand, evaluatedCommand: choice.command, finalCommand: finalAim,
        fallback: fallback && { kind: fallback.kind, profit: fallback.forecast?.profit, useful: fallback.useful },
      }, {
        shooterId: self.id,
        round: gameState.roundNumber,
        turn: gameState.turn,
        targetSelection, fallbackChoice,
        // Keep the economic explanation ahead of roster and large forecast tables.
        rejectedUnprofitableShots,
        conservationReason,
        fallbackSelectionReason: fallback?.selectionReason,
        currentPlayerIndex: gameState.currentPlayerIndex,
        windForce: gameState.windForce,
        weather: gameState.weather,
        gravity: gameState.gravity,
        isFirstShotOfRound: gameState.localShotContext?.isFirstShotOfRound,
        roster: gameState.players.map((player) => ({
          id: player.id,
          isHuman: player.isHuman,
          profile: player.aiProfile,
          health: player.tank.health,
          shield: player.tank.shield,
          position: { ...player.tank.position },
          isDead: player.tank.isDead,
          inventory: { ...player.inventory },
        })),
        ...decisionTrace,
        selectionReason: plan ? decisionTrace?.selectionReason : fallback?.selectionReason,
        realAim: {
          weaponId,
          choiceKind: choice.kind,
          targetId: target.id,
          tacticalPoint: point,
          policy,
          materialFallback: fallback && { useful: fallback.useful, profit: fallback.forecast?.profit },
          searches: cache.search.size, physicalForecasts: cache.physics.size,
          ownProposals: cache.diagnostics?.ownProposals, adverseProposals: cache.diagnostics?.adverseProposals,
          drillerRockRejections: cache.diagnostics?.drillerRockRejections,
          pointOrigin: "origin" in point ? point.origin : "historical",
          predictedImpactMaterials: decisionTrace?.selected?.predictedImpacts?.map((hit) => ({
            x: hit.x, material: terrainManager.getMaterialAt(hit.x),
          })),
          fallbackImpactMaterials: fallback?.forecast?.hits.map((hit) => ({
            x: hit.x, material: terrainManager.getMaterialAt(hit.x),
          })),
          supportMaterials: gameState.players.map((player) => ({ id: player.id,
            material: terrainManager.getMaterialAt(player.tank.position.x) })),
          attemptsOnTarget: attempts,
          horizontalOffset: choice.offset,
          aimedPoint: choice.requestedPoint,
          predictedCommand: choice.kind === "evaluated" ? choice.command : undefined,
          ordinaryCommand: choice.kind === "ordinary" ? choice.command : undefined,
          ordinarySearchComplete: choice.kind === "ordinary" ? choice.searchComplete : undefined,
          solverCommand: choice.rawCommand,
          reactionIntensity,
          reactionCommand,
          gaffeOccurred,
          gaffeCommand: gaffeOccurred ? command : undefined,
          finalCommand: finalAim,
        },
      });
    }
    consumeHitReaction(self.tank.hitReaction);
    return { ...finalAim, weaponId };
  }

  getResolutionFallback(): { angle: number; power: number } | null {
    return {
      angle: Math.round(45 + this.random.next() * 90),
      power: Math.round(60 + this.random.next() * 20),
    };
  }
}
