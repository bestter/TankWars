/**
 * TankWars - AIByProfileStrategy (dispatcher)
 *
 * Allows mixed AI profiles in one match (some 'v1-random' IA SIMPLE, some 'v2-heuristic' IA OK).
 * Looks up the specific tank's aiProfile from the GameState snapshot and delegates.
 * This is the single instance wired in GameCanvas (satisfies "register new strategies" guideline).
 *
 * Falls back to simple for unknown/missing profiles (preserves all existing demos + v1 behavior).
 * Advanced strategies (v2–v4) are lazy-loaded on first use to reduce initial bundle cost.
 */

import type { AIDecisionRuntime, AIEngine } from "./AIEngine";
import type { GameState } from "../../../types/game";
import type { TerrainManager } from "../../engine/Terrain";
import type { WeaponId } from "../../../types/weapon";
import type { AIObserver } from "../../observation";
import { AISimpleStrategy } from "./AISimpleStrategy";

type LazyAIEngine = AIEngine;

export class AIByProfileStrategy implements AIEngine {
  public onDecisionObserved?: AIObserver;
  public onTargetSelected?: (playerId: string, targetId: string) => void;
  private readonly simple: AISimpleStrategy;
  private readonly isActive: () => boolean;
  private readonly runtime?: AIDecisionRuntime;
  constructor(isActive: () => boolean = () => true, runtime?: AIDecisionRuntime) {
    this.runtime = runtime;
    this.isActive = isActive;
    this.simple = new AISimpleStrategy(isActive, runtime);
  }
  private heuristic: LazyAIEngine | null = null;
  private sniper: LazyAIEngine | null = null;
  private smart: LazyAIEngine | null = null;

  private async loadHeuristic(): Promise<LazyAIEngine> {
    if (!this.heuristic) {
      const { AIHeuristicStrategy } = await import("./AIHeuristicStrategy");
      this.heuristic = new AIHeuristicStrategy(this.runtime);
    }
    return this.heuristic;
  }

  private async loadSniper(): Promise<LazyAIEngine> {
    if (!this.sniper) {
      const { AISniperStrategy } = await import("./AISniperStrategy");
      this.sniper = new AISniperStrategy(this.runtime);
    }
    return this.sniper;
  }

  private async loadSmart(): Promise<LazyAIEngine> {
    if (!this.smart) {
      const { AISmartStrategy } = await import("./AISmartStrategy");
      this.smart = new AISmartStrategy(this.runtime);
    }
    return this.smart;
  }

  async executeTurn(
    tankId: string,
    gameState: GameState,
    terrainManager: TerrainManager,
    isCurrent: () => boolean = () => true,
    onWeaponSelected?: (weaponId: WeaponId) => void,
  ): Promise<{ angle: number; power: number; weaponId?: WeaponId }> {
    const p = gameState.players.find((pp) => pp.tank.id === tankId);
    const profile = p?.aiProfile ?? "v1-random";

    if (profile === "v2-heuristic") {
      const strategy = await this.loadHeuristic();
      if (!this.isActive() || !isCurrent()) throw new Error("AI_CANCELLED");
      strategy.onTargetSelected = this.onTargetSelected;
      strategy.onDecisionObserved = this.onDecisionObserved;
      return strategy.executeTurn(tankId, gameState, terrainManager, isCurrent, onWeaponSelected);
    }
    if (profile === "v3-sniper") {
      const strategy = await this.loadSniper();
      if (!this.isActive() || !isCurrent()) throw new Error("AI_CANCELLED");
      strategy.onTargetSelected = this.onTargetSelected;
      strategy.onDecisionObserved = this.onDecisionObserved;
      return strategy.executeTurn(tankId, gameState, terrainManager, isCurrent, onWeaponSelected);
    }
    if (profile === "v4-smart") {
      const strategy = await this.loadSmart();
      if (!this.isActive() || !isCurrent()) throw new Error("AI_CANCELLED");
      strategy.onTargetSelected = this.onTargetSelected;
      strategy.onDecisionObserved = this.onDecisionObserved;
      return strategy.executeTurn(tankId, gameState, terrainManager, isCurrent, onWeaponSelected);
    }

    this.simple.onTargetSelected = this.onTargetSelected;
    this.simple.onDecisionObserved = this.onDecisionObserved;
    return this.simple.executeTurn(tankId, gameState, terrainManager, isCurrent, onWeaponSelected);
  }

  getResolutionFallback(): { angle: number; power: number } | null {
    // Conservative: use the simple one (safe for all profiles during timeout)
    return this.simple.getResolutionFallback?.() ?? null;
  }
}
