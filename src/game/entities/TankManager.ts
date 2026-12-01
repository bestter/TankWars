import { TANK_HITBOX_WIDTH, TANK_HITBOX_HEIGHT, insideTankHitbox, BOTTOM_SUPPORT_MARGIN, THERMONUCLEAR_INSTANT_KILL_RADIUS } from "../combatConstants";
import { ADVISOR_TOKEN_MAX_STOCK } from "../shop/shopTransaction";
import { secureRandom } from "../../utils/random";
/**
 * TankWars - TankManager
 *
 * Gestionnaire central des tanks et de leur état de combat.
 * Gère le spawn, la physique de chute après explosions, les dégâts et le rendu rétro.
 */

import { FALL_DISTANCE_MAX_PX, type Player } from "../../types/player";
import type { TerrainManager } from "../engine/Terrain";
import { VGA_PALETTE } from "../../types/game";
import { BULLDOZER_MAX_CLIMB_SLOPE, WEAPON_REGISTRY, type WeaponId } from "../../types/weapon";
import {
  normalizeDamageToMilli,
} from "../economy/fixedPoint";
import type {
  CombatDamageEvent,
  CombatDestructionEvent,
  DestructionCause,
  HitClassification,
} from "../economy/shotRewards";
import { displayedShieldCapacity, hasReinforcedShield, standardShieldCapacity } from "../round/shield";
import { drawTankSprite } from "../rendering/tankSprite";
import { selectSpawnPositions } from "../round/spawnPlacement";

/** Falling damage constants: pixels of downward travel per 1 HP of damage. */
const FALL_DAMAGE_LEVEL_HEIGHT_NORMAL = 2; // normal/slope fall
const FALL_DAMAGE_LEVEL_HEIGHT_VOID = 1; // void fall (accelerated damage)

/** Falling gravity constants. */
const TANK_GRAVITY_NORMAL = 850; // px/s² — original/slope gravity
const TANK_GRAVITY_VOID = 1200; // px/s² — accelerated gravity for void fall

/** Falling terminal velocity constants. */
const TERMINAL_V_NORMAL = 16.0; // original terminal velocity
const TERMINAL_V_VOID = 24.0; // accelerated terminal velocity for void fall

/** Vertical gap threshold (in pixels) to distinguish falling in the void from sliding down a slope. */
const VOID_FALL_THRESHOLD = 12;

interface FallAttribution {
  shotId: number;
  munitionId: number;
  shooterId: string;
  weaponId: WeaponId;
  classification: HitClassification;
}

/** Exact nonvisual state for isolated single-shot diagnostics, never a network contract. */
export interface TankPhysicsState {
  velocities: Array<[string, number]>;
  fallenDistances: Array<[string, number]>;
  isVoidFall: Array<[string, boolean]>;
  fallAttributions: Array<[string, FallAttribution]>;
}

/** Readonly snapshot of active chassis recoil for diagnostic/test inspection. */
export interface TankRecoilState {
  readonly dx: number;
  readonly dy: number;
  readonly remaining: number;
}

export interface ExplosionDamageOptions {
  explosionX: number;
  explosionY: number;
  radius: number;
  maxDamage: number;
  shooterId?: string;
  weaponId: WeaponId;
  isDirectHit: boolean;
  terrain?: TerrainManager;
  shotId?: number;
  munitionId?: number;
  canCarveRock?: boolean;
  directHitTankIds?: ReadonlySet<string>;
  reportWithProjectileImpact?: boolean;
}

/** Offsets et dimensions pour le rendu des jauges (bouclier et vie) et du nom au-dessus du tank */
export const TANK_GAUGE_SINGLE_Y_OFFSET = 24; // Barre unique (bouclier ou vie) : y - 24
export const TANK_GAUGE_DOUBLE_SHIELD_Y_OFFSET = 28; // Barre de bouclier (mode double) : y - 28
export const TANK_GAUGE_DOUBLE_HEALTH_Y_OFFSET = 23; // Barre de vie (mode double) : y - 23
export const TANK_NAME_SINGLE_GAUGE_Y_OFFSET = 34; // Nom du joueur (jauge unique) : y - 34
export const TANK_NAME_DOUBLE_GAUGE_Y_OFFSET = 36; // Nom du joueur (jauge double) : y - 36
export const TANK_GAUGE_BAR_WIDTH = 16;
export const TANK_GAUGE_BAR_HEIGHT = 3;
export const TANK_GAUGE_BORDER_WIDTH = 0.5;

export class TankManager {
  /** Older diagnostic archives replay the shield rules captured with the shot. */
  private readonly legacyShieldRules: boolean;

  public constructor(legacyShieldRules = false) {
    this.legacyShieldRules = legacyShieldRules;
  }

  public capturePhysicsState(): TankPhysicsState {
    return structuredClone({ velocities: [...this.velocities], fallenDistances: [...this.fallenDistances],
      isVoidFall: [...this.isVoidFall], fallAttributions: [...this.fallAttributions] });
  }

  public restorePhysicsState(state: TankPhysicsState): void {
    this.velocities = new Map(state.velocities);
    this.fallenDistances = new Map(state.fallenDistances);
    this.isVoidFall = new Map(state.isVoidFall);
    this.fallAttributions = new Map(structuredClone(state.fallAttributions));
  }
  private players: Player[] = [];
  private playersMap: Map<string, Player> = new Map();

  /** Internal velocities for gradual falling (key = tank.id). Enables sliding + floor sounds. */
  private velocities: Map<string, number> = new Map();

  /** Accumulated downward distance per tank while falling. Used to apply "1 damage per level". */
  private fallenDistances: Map<string, number> = new Map();

  /** Map to track if a tank is falling in the void (versus sliding down a slope). */
  private isVoidFall: Map<string, boolean> = new Map();

  /** Provenance du tir actif utilisée pour attribuer les chutes et morts différées. */
  private fallAttributions: Map<string, FallAttribution> = new Map();

  /** Transient per-tank recoil state for micro visual kick on fire (Step 4 arcade polish).
   *  Keyed by tank.id. Decayed in physics update; applied only to sprite draw pos.
   */
  private recoilState: Map<
    string,
    { dx: number; dy: number; remaining: number }
  > = new Map();

  /** Debug hook: called when a player dies so GameEngine can accumulate causes for the final summary */
  public onPlayerDied?: (
    playerId: string,
    cause: "explosion" | "burial" | "zeus",
    details: string,
    killerId?: string,
    reportedWithProjectileImpact?: boolean,
  ) => void;

  public onDamageApplied?: (event: CombatDamageEvent) => void;
  public onBulldozerDisplacement?: (playerId: string, distance: number) => void;
  public onTankDestroyed?: (event: CombatDestructionEvent) => void;

  /** Called (throttled by caller) while a tank has downward velocity after losing ground support (for scrape/slide SFX). */
  public onTankSliding?: (playerId: string) => void;

  /** Called when a (live) tank first contacts the absolute lowest pit floor during a fall (for heavy thud SFX). */
  public onTankTouchedFloor?: (playerId: string) => void;

  /** Remplace et prépare la liste des joueurs pour le combat */
  public setPlayers(players: Player[]): void {
    this.players = players;
    this.playersMap = new Map(players.map((p) => [p.id, p]));
    this.invalidateAliveCache();
    this.velocities.clear();
    this.fallenDistances.clear();
    this.isVoidFall.clear();
    this.recoilState.clear();
    this.clearShotAttribution();
    for (const p of players) {
      this.velocities.set(p.tank.id, 0);
      this.fallenDistances.set(p.tank.id, 0);
    }
  }

  /** Clears fall velocities and fallen distance tracking (used on full match reset). */
  public clearVelocities(): void {
    this.velocities.clear();
    this.fallenDistances.clear();
    this.isVoidFall.clear();
    this.recoilState.clear();
    this.clearShotAttribution();
  }

  public getPlayers(): ReadonlyArray<Player> {
    return this.players;
  }

  public getPlayerById(id: string): Player | undefined {
    return this.playersMap.get(id);
  }

  public getAdvisorTokens(playerId: string): number {
    const raw = this.playersMap.get(playerId)?.advisorTokens;
    return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
      ? Math.min(ADVISOR_TOKEN_MAX_STOCK, raw)
      : 0;
  }

  public debitAdvisorToken(playerId: string): boolean {
    const player = this.playersMap.get(playerId);
    if (!player) return false;
    const current = this.getAdvisorTokens(playerId);
    if (current < 1) return false;
    player.advisorTokens = current - 1;
    return true;
  }

  public refundAdvisorToken(playerId: string): void {
    const player = this.playersMap.get(playerId);
    if (!player) return;
    const current = this.getAdvisorTokens(playerId);
    player.advisorTokens = Math.min(ADVISOR_TOKEN_MAX_STOCK, current + 1);
  }

  private alivePlayersCache: Player[] | null = null;

  public getAlivePlayers(): Player[] {
    if (this.alivePlayersCache === null) {
      this.alivePlayersCache = [];
      for (const p of this.players) {
        if (!p.tank.isDead) {
          this.alivePlayersCache.push(p);
        }
      }
    }
    return this.alivePlayersCache;
  }

  public invalidateAliveCache(): void {
    this.alivePlayersCache = null;
  }

  /** Returns the winner if only one player is still alive, otherwise null */
  public getWinner(): Player | null {
    const alive = this.getAlivePlayers();
    return alive.length === 1 ? alive[0] : null;
  }

  /**
   * True while any alive tank has positive downward velocity from applyGravity.
   * Used by TurnManager to block shooting and delay turn advancement until all tanks have landed.
   */
  public anyTankIsFalling(): boolean {
    for (const player of this.players) {
      const tank = player.tank;
      if (tank.isDead) continue;
      const vy = this.velocities.get(tank.id) ?? 0;
      if (vy > 0.05) {
        return true;
      }
    }
    return false;
  }

  /**
   * Place les tanks avec positions X aléatoires biaisées vers les creux (distance minimale garantie).
   * Local : humains 25 % moins souvent sur le sable. IA : 25 % moins souvent sur la roche (tous modes).
   * Ajuste précisément la position Y pour qu'ils reposent sur le sol.
   * Placement initial au bouclier standard. Les transitions de manche passent par resetPlayersForSpawn.
   * Tous les joueurs sont réinitialisés (health=100, isDead=false) et repositionnés.
   */
  public spawnTanks(
    players: Player[],
    terrain: TerrainManager,
    options?: { localMode?: boolean },
  ): void {
    const xs = selectSpawnPositions(players, terrain, options?.localMode ?? true, secureRandom);
    if (xs === null) throw new Error("ROUND_PREPARATION_FAILED");
    this.setPlayers(players);

    players.forEach((player, index) => {
      const tank = player.tank;

      const x = xs[index];

      // Ancrage vertical exact sur le terrain
      const groundY = terrain.getHeightAt(x);

      tank.position = { x, y: groundY };

      // Réinitialisation complète de l'état de combat pour le début de manche
      tank.health = tank.maxHealth;
      tank.maxShield = standardShieldCapacity(tank);
      tank.shield = tank.maxShield;
      tank.isDead = false;
      this.invalidateAliveCache();

      // Angle de départ par défaut (sensé pour le côté du terrain)
      tank.angle = x < terrain.width / 2 ? 45 : 135;

      // Defaults for the new round (power + MISSILE as the always-available unlimited default)
      tank.power = 50;
      tank.currentWeapon = "MISSILE";

      // Clear per-round AI revenge data and hit reaction
      tank.lastHitBy = undefined;
      tank.lastDirectAttackerId = undefined;
      tank.hitReaction = undefined;
    });

    // Initialize velocities and fall tracking for new spawns
    this.velocities.clear();
    this.fallenDistances.clear();
    this.isVoidFall.clear();
    this.recoilState.clear();
    this.clearShotAttribution();
    for (const p of players) {
      this.velocities.set(p.tank.id, 0);
      this.fallenDistances.set(p.tank.id, 0);
    }
  }

  public beginShotAttribution(
    shotId: number,
    shooterId: string,
    weaponId: WeaponId,
    munitionId = 0,
  ): void {
    this.fallAttributions.clear();
    for (const player of this.players) {
      if (player.tank.isDead) continue;
      this.fallAttributions.set(player.id, {
        shotId,
        munitionId,
        shooterId,
        weaponId,
        classification: "indirect",
      });
    }
  }

  public markDirectlyAffected(playerId: string, munitionId?: number): void {
    const attribution = this.fallAttributions.get(playerId);
    if (!attribution) return;
    attribution.classification = "direct";
    if (munitionId !== undefined) attribution.munitionId = munitionId;
  }

  public reassignShotAttribution(previousShotId: number, shotId: number): void {
    for (const attribution of this.fallAttributions.values()) {
      if (attribution.shotId === previousShotId) attribution.shotId = shotId;
    }
  }

  public clearShotAttribution(): void {
    this.fallAttributions.clear();
  }

  private emitFallDamage(playerId: string, healthDamage: number): void {
    const attribution = this.fallAttributions.get(playerId);
    if (!attribution || healthDamage <= 0) return;
    this.onDamageApplied?.({
      ...attribution,
      victimId: playerId,
      source: "fall",
      shieldAbsorbedMilli: 0,
      shieldLostMilli: 0,
      healthDamageMilli: normalizeDamageToMilli(healthDamage),
    });
  }

  private emitAttributedDestruction(playerId: string, cause: DestructionCause): void {
    const attribution = this.fallAttributions.get(playerId);
    if (!attribution) return;
    this.onTankDestroyed?.({
      shotId: attribution.shotId,
      shooterId: attribution.shooterId,
      victimId: playerId,
      weaponId: attribution.weaponId,
      cause,
    });
  }

  /**
   * Tire un X dans [minX, maxX] à minDist des positions déjà posées.
   * Préfère le Y canvas max (creux). Applique le skip matériau 25 %.
   */
  public updateTankPositions(terrain: TerrainManager): void {
    // Post-impact kick only: give initial downward velocity so applyGravity (called every frame
    // from GameEngine) produces visible animated drops + sliding sounds. No more instant snaps
    // for normal craters (enables "tank is sliding" audio/animation).
    for (const player of this.players) {
      const tank = player.tank;
      if (tank.isDead) continue;

      const pos = tank.position;
      const groundY = terrain.getHeightAt(pos.x);
      const pitFloorY = terrain.height - BOTTOM_SUPPORT_MARGIN;
      const id = tank.id;

      if (groundY >= pitFloorY) {
        // Pit: give strong kick so fall anim + floor-touch sound can play over frames
        if ((this.velocities.get(id) ?? 0) <= 0) {
          this.fallenDistances.set(id, 0);
        }
        const cur = this.velocities.get(id) ?? 0;
        this.velocities.set(id, Math.max(cur, 5.5));
        this.isVoidFall.set(id, true);
      } else if (pos.y + 0.5 < groundY) {
        // Normal crater under tank: give kick so it falls gradually (was instant before)
        if ((this.velocities.get(id) ?? 0) <= 0) {
          this.fallenDistances.set(id, 0);
        }
        const cur = this.velocities.get(id) ?? 0;
        this.velocities.set(id, Math.max(cur + 2.5, 3.5));

        // Determine if falling in the void based on height gap
        const gap = groundY - pos.y;
        this.isVoidFall.set(id, gap >= VOID_FALL_THRESHOLD);
      } else {
        // Resting or very close: snap exactly + zero vel (prevents float)
        if (Math.abs(pos.y - groundY) < 3) {
          pos.y = groundY;
          this.velocities.set(id, 0);
        }
        this.isVoidFall.set(id, false);
      }
    }
  }

  /**
   * Applies gravity-based falling simulation for tanks that have lost ground (post-crater or pit).
   * Must be called every fixed-timestep frame from GameEngine.update (after projectile step).
   * Produces onTankSliding / onTankTouchedFloor callbacks (consumed by audio in GameEngine).
   * Gravity/terminal increased slightly for faster falling animation while keeping retro feel.
   */
  public applyGravity(dt: number, terrain: TerrainManager): void {
    const pitFloorY = terrain.height - BOTTOM_SUPPORT_MARGIN;

    for (const player of this.players) {
      const tank = player.tank;
      if (tank.isDead) {
        this.velocities.delete(tank.id);
        this.fallenDistances.delete(tank.id);
        this.isVoidFall.delete(tank.id);
        continue;
      }

      const id = tank.id;
      let vy = this.velocities.get(id) ?? 0;

      const pos = tank.position;
      const groundY = terrain.getHeightAt(pos.x);
      const inPit = groundY >= pitFloorY || pos.y > pitFloorY;

      if (pos.y < groundY || inPit) {
        // Falling (normal crater or pit)
        // Initialize void fall flag if not already set
        if (!this.isVoidFall.has(id)) {
          const gap = groundY - pos.y;
          this.isVoidFall.set(id, gap >= VOID_FALL_THRESHOLD || inPit);
        }
        const isVoid = this.isVoidFall.get(id) ?? false;

        const gravity = isVoid ? TANK_GRAVITY_VOID : TANK_GRAVITY_NORMAL;
        const terminalV = isVoid ? TERMINAL_V_VOID : TERMINAL_V_NORMAL;
        const damageLevelHeight = isVoid
          ? FALL_DAMAGE_LEVEL_HEIGHT_VOID
          : FALL_DAMAGE_LEVEL_HEIGHT_NORMAL;

        vy = Math.min(vy + gravity * dt, terminalV);
        const prevY = pos.y;
        pos.y += vy * dt;
        this.velocities.set(id, vy);

        // Instant death on touching lava (the exposed floor when no ground left)
        const lavaY = terrain.lavaTop;
        if (pos.y >= lavaY && !tank.isDead) {
          tank.isDead = true;
          if (!this.legacyShieldRules) tank.shield = 0;
          this.invalidateAliveCache();
          const details = `touched lava (y=${pos.y.toFixed(1)} >= lavaTop=${lavaY})`;
          this.onPlayerDied?.(player.id, "burial", details);
          this.emitAttributedDestruction(player.id, "lava");
          this.velocities.delete(id);
          this.fallenDistances.delete(id);
          this.isVoidFall.delete(id);
          continue; // stop processing this tank for the frame
        }

        // === Fall damage: 1 point per damageLevelHeight pixels of downward travel ===
        const deltaFall = pos.y - prevY;
        if (deltaFall > 0) {
          tank.hitReaction = tank.hitReaction ?? {
            wasDirectHit: false,
            fallDistance: 0,
          };
          tank.hitReaction.fallDistance = Math.min(
            FALL_DISTANCE_MAX_PX,
            tank.hitReaction.fallDistance + deltaFall,
          );

          let fallen = (this.fallenDistances.get(id) ?? 0) + deltaFall;
          this.fallenDistances.set(id, fallen);

          const levelsCrossed = Math.floor(fallen / damageLevelHeight);
          if (levelsCrossed > 0) {
            const dmg = levelsCrossed * (!this.legacyShieldRules && hasReinforcedShield(tank) ? 0.5 : 1);
            const healthBefore = tank.health;
            tank.health = Math.max(0, tank.health - dmg);
            const healthDamage = healthBefore - tank.health;
            this.emitFallDamage(player.id, healthDamage);

            // keep remainder so we don't lose fractional progress
            fallen -= levelsCrossed * damageLevelHeight;
            this.fallenDistances.set(id, fallen);

            if (healthBefore > 0 && tank.health <= 0) {
              tank.isDead = true;
              if (!this.legacyShieldRules) tank.shield = 0;
              this.invalidateAliveCache();
              const totalFallen = (
                fallen +
                levelsCrossed * damageLevelHeight
              ).toFixed(0);
              const details = `fall damage (${dmg} pts after ~${totalFallen}px)`;
              this.onPlayerDied?.(player.id, "burial", details);
              this.emitAttributedDestruction(player.id, "health-zero");
            }
          }
        }

        // Sliding / falling scrape sound trigger (throttled by GameEngine)
        if (vy > 0.7) {
          this.onTankSliding?.(player.id);
        }

        // Touch lowest floor (pit bottom) — one-shot per crossing
        const lowest = terrain.height - 6;
        if (prevY < lowest && pos.y >= lowest) {
          this.onTankTouchedFloor?.(player.id);
        }

        // Safety clamp
        if (pos.y > terrain.height + 80) {
          pos.y = terrain.height + 80;
        }
      } else {
        // Landed on normal terrain
        if (pos.y > groundY) {
          pos.y = groundY;
        }
        // Damp velocity on land
        if (Math.abs(vy) > 0.3) {
          vy *= 0.15;
        } else {
          vy = 0;
        }
        this.velocities.set(id, vy);
        this.fallenDistances.set(id, 0);
        this.isVoidFall.set(id, false);
      }
    }
  }

  /**
   * Tanks die when they fall through the bottom of the map, sink after losing all ground support,
   * or touch the lava floor (exposed when terrain is completely destroyed at the bottom).
   * Lava touch = instant death regardless of health.
   */
  public checkTankBurial(terrain: TerrainManager): void {
    const pitFloorY = terrain.height - BOTTOM_SUPPORT_MARGIN;
    const lavaY = terrain.lavaTop;

    for (const player of this.players) {
      const tank = player.tank;
      if (tank.isDead) continue;

      const { x, y } = tank.position;
      const outOfBoundsX = x < 0 || x > terrain.width;
      const groundY = terrain.getHeightAt(x);
      const unsupported = groundY >= pitFloorY;
      const fallenThrough = y > terrain.height + 8;
      const touchedLava = y >= lavaY;

      if (outOfBoundsX || unsupported || fallenThrough || touchedLava) {
        tank.isDead = true;
        if (!this.legacyShieldRules) tank.shield = 0;
        this.invalidateAliveCache();
        let details: string;
        if (outOfBoundsX) {
          details = `pushed off map boundary (x=${x.toFixed(1)})`;
        } else if (touchedLava) {
          details = `touched lava (y=${y.toFixed(1)} >= lavaTop=${lavaY})`;
        } else if (unsupported) {
          details = `no ground support (surfaceY=${groundY.toFixed(1)} >= pitFloor=${pitFloorY.toFixed(1)})`;
        } else {
          details = `y=${y.toFixed(1)} > height=${terrain.height} (fallen off screen)`;
        }
        this.onPlayerDied?.(player.id, "burial", details);
        const cause: DestructionCause = outOfBoundsX
          ? "out-of-bounds"
          : touchedLava
            ? "lava"
            : "buried";
        this.emitAttributedDestruction(player.id, cause);
      }
    }
  }

  /**
   * Check if a projectile point (x, y) is inside any alive tank's visual bounding box.
   * This implements direct "touch or fly into a tank" collisions so the shell explodes
   * immediately (per weapon rules: blast radius, damage, special kill zones, etc.)
   * instead of only triggering on terrain.
   */
  public checkTankCollision(
    x: number,
    y: number,
    ignoreOwnerId?: string,
  ): boolean {
    return this.findTankAt(x, y, ignoreOwnerId) !== null;
  }

  /**
   * Returns the player whose alive tank contains the point (x, y) in its visual bounding box,
   * or null if no alive tank was hit.
   */
  public findTankAt(
    x: number,
    y: number,
    ignoreOwnerId?: string,
  ): Player | null {
    for (const player of this.players) {
      const tank = player.tank;
      if (tank.isDead) continue;
      if (ignoreOwnerId && player.id === ignoreOwnerId) continue;

      if (insideTankHitbox(x, y, tank.position)) {
        return player;
      }
    }
    return null;
  }

  /**
   * Applique un déplacement horizontal (impact ou recul du Bulldozer).
   * Résout le mouvement pas à pas pour éviter de traverser le terrain ou un autre tank.
   * Pentes ≤ BULLDOZER_MAX_CLIMB_SLOPE : le char grimpe ou glisse. Parois plus raides : arrêt.
   * Collision tank-à-tank : arrêt avant chevauchement.
   * Sortie de carte autorisée (élimination via checkTankBurial).
   * @returns Distance effectivement parcourue (px).
   */
  public applyBulldozerDisplacement(
    tankId: string,
    direction: 1 | -1,
    requestedDistance: number,
    terrain: TerrainManager,
  ): number {
    if (requestedDistance <= 0) return 0;
    const player = this.playersMap.get(tankId);
    if (!player || player.tank.isDead) return 0;

    const tank = player.tank;
    const tankWidth = TANK_HITBOX_WIDTH;
    const startX = tank.position.x;
    let currentX = startX;
    let currentY = tank.position.y;
    let remaining = requestedDistance;

    while (remaining > 1e-4) {
      const stepSize = Math.min(1, remaining);
      const nextX = currentX + direction * stepSize;

      // Collision tank-à-tank : stop avant chevauchement
      let blockedByTank = false;
      for (const other of this.players) {
        if (other.id === tankId || other.tank.isDead) continue;
        const otherX = other.tank.position.x;
        if (
          Math.abs(nextX - otherX) < tankWidth &&
          Math.abs(nextX - otherX) < Math.abs(currentX - otherX)
        ) {
          blockedByTank = true;
          break;
        }
      }
      if (blockedByTank) break;

      // Hors carte : on laisse avancer pour que checkTankBurial élimine
      if (nextX < 0 || nextX > terrain.width) {
        currentX = nextX;
        remaining -= stepSize;
        continue;
      }

      const nextGroundY = terrain.getHeightAt(nextX);
      const slope = (currentY - nextGroundY) / stepSize;
      if (slope > BULLDOZER_MAX_CLIMB_SLOPE) break; // mur
      currentX = nextX;
      if (Math.abs(slope) <= BULLDOZER_MAX_CLIMB_SLOPE) {
        currentY = nextGroundY; // pente douce : coller au sol
      }
      remaining -= stepSize;
    }

    tank.position.x = currentX;
    const onMap = currentX >= 0 && currentX <= terrain.width;
    if (onMap) {
      const groundY = terrain.getHeightAt(currentX);
      // Coller au sol sauf au-dessus d'un vide (la gravité gère la chute)
      tank.position.y =
        groundY - currentY <= VOID_FALL_THRESHOLD ? groundY : currentY;
    } else {
      tank.position.y = currentY;
    }

    const distance = Math.abs(currentX - startX);
    this.onBulldozerDisplacement?.(player.id, distance);
    return distance;
  }

  /**
   * Contrat unifié NUKE / THERMONUCLEAR en local et en multijoueur (#302, #303).
   * Qualifie d'abord le coup direct (hitbox 24×15), puis applique une seule fois
   * les dégâts de projectile sur le terrain déjà creusé, avant toute chute.
   * Les chutes viennent ensuite. Un tank déjà mort de l'explosion ne reçoit pas
   * d'impulsion. Un survivant qualifié conserve le diviseur 4 pour ses PV de chute.
   */
  public beginLocalNuclearImpact(options: ExplosionDamageOptions): number {
    const {
      explosionX,
      explosionY,
      shooterId,
      isDirectHit,
      munitionId,
    } = options;
    const directHitTankIds = new Set<string>();

    if (isDirectHit) {
      const tankWidth = TANK_HITBOX_WIDTH;
      const tankHeight = TANK_HITBOX_HEIGHT;
      for (const player of this.players) {
        const tank = player.tank;
        if (tank.isDead) continue;

        const pos = tank.position;
        const isDirectHitOnThisTank =
          explosionX >= pos.x - tankWidth / 2 &&
          explosionX <= pos.x + tankWidth / 2 &&
          explosionY >= pos.y - tankHeight &&
          explosionY <= pos.y;
        if (!isDirectHitOnThisTank) continue;

        directHitTankIds.add(player.id);
        this.markDirectlyAffected(player.id, munitionId);
        if (shooterId && shooterId !== player.id) {
          tank.lastDirectAttackerId = shooterId;
        }
      }
    }

    return this.applyExplosionDamage({
      ...options,
      canCarveRock: true,
      directHitTankIds,
    });
  }

  /**
   * Applique des dégâts d'explosion avec atténuation linéaire selon la distance.
   * Les dégâts sont d'abord absorbés par le bouclier, puis par la vie.
   * Special cases:
   * - weaponId === 'NUKE' && dist <=10 : direct hit instant kill.
   * - weaponId === 'THERMONUCLEAR' && dist <=75 : full inner kill zone (all tanks destroyed).
   *   Outer splash + the massive crater (blastRadius 160) will cause realistic falls for survivors
   *   (reuses existing applyGravity + fall damage + lava death).
   * @param killerId - Optional shooter id (for round-end kill attribution; splash counts for the explosion's firer)
   * @param weaponId - Optional weapon for special direct-hit / kill-zone rules
   * @returns Number of tanks destroyed directly by this explosion.
   */
  public applyExplosionDamage(options: ExplosionDamageOptions): number {
    const {
      explosionX,
      explosionY,
      radius,
      maxDamage,
      shooterId,
      weaponId,
      isDirectHit,
      terrain,
      shotId,
      munitionId,
      canCarveRock = false,
      directHitTankIds,
      reportWithProjectileImpact,
    } = options;
    let killsThisExplosion = 0;

    for (const player of this.players) {
      const tank = player.tank;
      if (tank.isDead) continue;

      const pos = tank.position;
      const dx = pos.x - explosionX;
      const dy = pos.y - explosionY;
      const distance = Math.sqrt(dx * dx + dy * dy);

      let damage: number;
      let isDirectHitOnThisTank = false;

      if (directHitTankIds !== undefined) {
        isDirectHitOnThisTank = directHitTankIds.has(player.id);
      } else if (isDirectHit) {
        const tankWidth = TANK_HITBOX_WIDTH;
        const tankHeight = TANK_HITBOX_HEIGHT;
        isDirectHitOnThisTank =
          explosionX >= pos.x - tankWidth / 2 &&
          explosionX <= pos.x + tankWidth / 2 &&
          explosionY >= pos.y - tankHeight &&
          explosionY <= pos.y;
        if (isDirectHitOnThisTank) {
          this.markDirectlyAffected(player.id, munitionId);
          if (shooterId && shooterId !== player.id && weaponId !== "BULLDOZER") {
            tank.lastDirectAttackerId = shooterId;
          }
        }
      }

      const healthBefore = tank.health;
      const shieldBefore = tank.shield;

      const blastBlockedByRock =
        !!terrain &&
        !isDirectHitOnThisTank &&
        terrain.isBlastOccludedByRock(explosionX, explosionY, pos.x, pos.y, {
          canCarveRock,
        });
      if (blastBlockedByRock) continue;

      // Calcul des dégâts selon le type de projectile et l'impact direct
      let instantKill = false;
      if (weaponId === "BULLET" && isDirectHitOnThisTank) {
        // Direct hit for BULLET deals 3x base damage directly, bypassing distance check and falloff
        damage = maxDamage * 3;
      } else if (weaponId === "NUKE" && isDirectHitOnThisTank) {
        // La zone instantanée passe tout de même par le calcul d'absorption réelle ci-dessous.
        damage = 0;
        instantKill = true;
      } else {
        // Normal splash damage (linear falloff)
        if (distance > radius) continue;
        damage = maxDamage * Math.max(0, 1 - distance / radius);
      }

      // Thermonuclear inner kill zone (user request): all tanks within this distance are instantly destroyed
      // (the huge crater + outer splash + fall mechanics will handle "others might fall like actually").
      // 75px chosen as ~blastRadius * 0.47 for 160px thermo blast (tuneable; produces 1/4-map scale wipe + pit).
      if (weaponId === "THERMONUCLEAR" && distance <= THERMONUCLEAR_INSTANT_KILL_RADIUS) {
        damage = 0;
        instantKill = true;
      }

      if (damage <= 0 && !instantKill) continue;

      let remainingDamage = instantKill
        ? healthBefore + (isDirectHitOnThisTank ? Math.ceil(shieldBefore / 2) : shieldBefore)
        : damage;
      let shieldAbsorbed = 0;

      if (tank.shield > 0) {
        if (isDirectHitOnThisTank) {
          /**
           * Contrat dégât direct :
           * - Le bouclier absorbe les dégâts à un ratio 2:1 (consomme 2 points de bouclier par point de dégât absorbé).
           * - Le multiplicateur x2 s'applique EXCLUSIVEMENT à l'absorption par le bouclier.
           * - Dès que le bouclier tombe à 0, tout surplus de dégâts restant (`remainingDamage`)
           *   est appliqué à la santé au ratio standard 1:1 sans AUCUNE amplification.
           * - Pour un bouclier impair (ex. 1 ou 39), `Math.ceil(tank.shield / 2)` permet au dernier
           *   point de bouclier d'absorber 1 point de dégât entrant avant de se briser.
           */
          const maxDamageShieldCanAbsorb = Math.ceil(tank.shield / 2);
          const damageAbsorbed = Math.min(
            remainingDamage,
            maxDamageShieldCanAbsorb,
          );
          shieldAbsorbed = damageAbsorbed;
          tank.shield = Math.max(0, tank.shield - damageAbsorbed * 2);
          remainingDamage -= damageAbsorbed;
        } else {
          // Souffle indirect : ratio standard 1:1
          const absorbed = Math.min(remainingDamage, tank.shield);
          shieldAbsorbed = absorbed;
          tank.shield -= absorbed;
          remainingDamage -= absorbed;
        }
      }

      if (remainingDamage > 0) {
        tank.health = Math.max(0, tank.health - remainingDamage);
      }
      // Un contact géométrique conserve son attribution, mais seule une perte
      // réelle à l'impact arme la réaction de visée (#423).
      if (isDirectHitOnThisTank && (shieldBefore > tank.shield || healthBefore > tank.health)) {
        tank.hitReaction = tank.hitReaction ?? {
          wasDirectHit: false,
          fallDistance: 0,
        };
        tank.hitReaction.wasDirectHit = true;
      }
      const healthDamage = healthBefore - tank.health;

      if (
        shooterId &&
        shotId !== undefined &&
        munitionId !== undefined &&
        (shieldAbsorbed > 0 || healthDamage > 0)
      ) {
        this.onDamageApplied?.({
          shotId,
          munitionId,
          shooterId,
          victimId: player.id,
          weaponId,
          source: "projectile",
          classification: isDirectHitOnThisTank ? "direct" : "indirect",
          shieldAbsorbedMilli: normalizeDamageToMilli(shieldAbsorbed),
          shieldLostMilli: normalizeDamageToMilli(shieldBefore - tank.shield),
          healthDamageMilli: normalizeDamageToMilli(healthDamage),
        });
      }

      // Record attacker for AI "revenge" targeting (even non-lethal hits). Cleared on round respawn.
      if (healthBefore > tank.health && shooterId) {
        tank.lastHitBy = shooterId;
      }

      if (healthBefore > 0 && tank.health <= 0) {
        tank.isDead = true;
        if (!this.legacyShieldRules) tank.shield = 0;
        this.invalidateAliveCache();
        const details = `explosion by ${shooterId ?? "unknown"} (damage=${(shieldAbsorbed + healthDamage).toFixed(1)})`;
        this.onPlayerDied?.(player.id, "explosion", details, shooterId, reportWithProjectileImpact);
        killsThisExplosion++;
        if (shooterId) {
          if (shotId !== undefined) {
            this.onTankDestroyed?.({
              shotId,
              shooterId,
              victimId: player.id,
              weaponId,
              cause: "health-zero",
            });
          }
        }
      }
    }

    return killsThisExplosion;
  }

  /** Applies the Zeus domain action without projectile, splash, shield absorption or terrain mutation. */
  public applyZeusStrike(zeusId: string, targetId: string): boolean {
    if (zeusId === targetId) return false;
    const target = this.getPlayerById(targetId);
    if (!target || target.tank.isDead || target.tank.health <= 0) return false;
    target.tank.health = 0;
    target.tank.shield = 0;
    target.tank.isDead = true;
    this.invalidateAliveCache();
    this.onPlayerDied?.(target.id, "zeus", `lightning by ${zeusId}`, zeusId);
    return true;
  }

  /**
   * Rendu rétro des tanks (style VGA 16 couleurs).
   * Affiche optionnellement les noms des joueurs (masqués pendant le vol des projectiles).
   */
  public draw(
    ctx: CanvasRenderingContext2D,
    showPlayerNames: boolean = true,
    terrain?: TerrainManager,
  ): void {
    const tankWidth = TANK_HITBOX_WIDTH;
    const tankHeight = TANK_HITBOX_HEIGHT;

    for (const player of this.players) {
      const tank = player.tank;
      if (tank.isDead) continue;

      const { x, y } = tank.position;
      const color = tank.color;

      // Calcul dynamique de l'angle du châssis en fonction de la pente du terrain
      let hullAngle = 0;
      if (terrain) {
        const checkDist = 6;
        const yLeft = terrain.getHeightAt(x - checkDist);
        const yRight = terrain.getHeightAt(x + checkDist);
        const dx = checkDist * 2;
        const dy = yRight - yLeft;
        const rawAngleRad = Math.atan2(dy, dx);
        const maxTiltDeg = 35; // inclinaison max pour garder le rendu propre
        hullAngle = Math.max(
          -maxTiltDeg,
          Math.min(maxTiltDeg, (rawAngleRad * 180) / Math.PI),
        );
      }

      // Apply transient recoil offset (only to chassis sprite for "kick" feel; bars/names stay anchored)
      let spriteX = x;
      let spriteY = y - 8;
      const rec = this.recoilState.get(tank.id);
      if (rec) {
        spriteX += rec.dx;
        spriteY += rec.dy;
      }

      // Dessin vectoriel procédural du tank
      drawTankSprite(
        ctx,
        spriteX,
        spriteY,
        tankWidth,
        tankHeight,
        hullAngle,
        -tank.angle,
        color,
        tank.shield <= 0 ? 0 : hasReinforcedShield(tank) ? 4
          : tank.shield > WEAPON_REGISTRY.MISSILE.damage ? 2 : 1,
      );

      // === Jauge de vie / bouclier miniature ===
      const barWidth = TANK_GAUGE_BAR_WIDTH;
      const barHeight = TANK_GAUGE_BAR_HEIGHT;
      const barX = x - barWidth / 2;

      const showShield = tank.shield > 0;
      const showHealth = tank.shield <= 0 || tank.health < tank.maxHealth;

      let nameY = y - TANK_NAME_SINGLE_GAUGE_Y_OFFSET;

      if (showShield && showHealth) {
        // Deux barres superposées : Bouclier (cyan foncé) au-dessus, Vie (verte/rouge) en-dessous
        const shieldBarY = y - TANK_GAUGE_DOUBLE_SHIELD_Y_OFFSET;
        const healthBarY = y - TANK_GAUGE_DOUBLE_HEALTH_Y_OFFSET;
        nameY = y - TANK_NAME_DOUBLE_GAUGE_Y_OFFSET;

        // 1. Barre de bouclier (en haut)
        const maxS = displayedShieldCapacity(tank);
        const shieldRatio = Math.max(0, Math.min(1, tank.shield / maxS));
        ctx.fillStyle = VGA_PALETTE.DARK_GRAY;
        ctx.fillRect(barX, shieldBarY, barWidth, barHeight);
        ctx.fillStyle = VGA_PALETTE.DARK_CYAN;
        ctx.fillRect(barX, shieldBarY, barWidth * shieldRatio, barHeight);
        ctx.strokeStyle = VGA_PALETTE.WHITE;
        ctx.lineWidth = TANK_GAUGE_BORDER_WIDTH;
        ctx.strokeRect(barX, shieldBarY, barWidth, barHeight);

        // 2. Barre de vie (en bas)
        const healthRatio = Math.max(
          0,
          Math.min(1, tank.health / tank.maxHealth),
        );
        ctx.fillStyle = VGA_PALETTE.DARK_GRAY;
        ctx.fillRect(barX, healthBarY, barWidth, barHeight);
        ctx.fillStyle = healthRatio > 0.4 ? VGA_PALETTE.GREEN : VGA_PALETTE.RED;
        ctx.fillRect(barX, healthBarY, barWidth * healthRatio, barHeight);
        ctx.strokeStyle = VGA_PALETTE.WHITE;
        ctx.lineWidth = TANK_GAUGE_BORDER_WIDTH;
        ctx.strokeRect(barX, healthBarY, barWidth, barHeight);
      } else {
        // Une seule barre à y - TANK_GAUGE_SINGLE_Y_OFFSET
        const barY = y - TANK_GAUGE_SINGLE_Y_OFFSET;
        ctx.fillStyle = VGA_PALETTE.DARK_GRAY;
        ctx.fillRect(barX, barY, barWidth, barHeight);

        if (showShield) {
          // Uniquement le bouclier (vie encore à 100%)
          const maxS = displayedShieldCapacity(tank);
          const shieldRatio = Math.max(0, Math.min(1, tank.shield / maxS));
          ctx.fillStyle = VGA_PALETTE.DARK_CYAN;
          ctx.fillRect(barX, barY, barWidth * shieldRatio, barHeight);
        } else {
          // Uniquement la vie (bouclier détruit)
          const healthRatio = Math.max(
            0,
            Math.min(1, tank.health / tank.maxHealth),
          );
          ctx.fillStyle = healthRatio > 0.4 ? VGA_PALETTE.GREEN : VGA_PALETTE.RED;
          ctx.fillRect(barX, barY, barWidth * healthRatio, barHeight);
        }

        // Bordure
        ctx.strokeStyle = VGA_PALETTE.WHITE;
        ctx.lineWidth = TANK_GAUGE_BORDER_WIDTH;
        ctx.strokeRect(barX, barY, barWidth, barHeight);
      }

      // === Nom du joueur (police rétro 12px monospace, couleur VGA du joueur) ===
      if (showPlayerNames) {
        ctx.font = "12px monospace";
        ctx.fillStyle = color;
        ctx.textAlign = "center";
        ctx.fillText(player.name, x, nameY);
      }
    }
  }

  /**
   * Trigger a short visual recoil kick on the tank chassis (Step 4 arcade polish).
   * Called at fire time from GameEngine. Direction = opposite to barrel.
   * Offset is world-space pixels; applied during draw for the sprite only.
   */
  public triggerRecoil(tankId: string, angle: number): void {
    const rad = (angle * Math.PI) / 180;
    const dist = 2.8; // micro displacement (few pixels) — feels punchy at 120 Hz
    // Opposite to launch vector (cos for x, -sin for y in world). Recoil "pushes tank back".
    const dx = -Math.cos(rad) * dist;
    const dy = Math.sin(rad) * dist;
    this.recoilState.set(tankId, { dx, dy, remaining: 9 }); // ~75 ms at 120 Hz physics steps
  }

  /**
   * Decay active recoil states (called per physics dt in GameEngine.update).
   * Frame-counter based (no heavy time math or allocs per frame).
   */
  public decayRecoil(): void {
    if (this.recoilState.size === 0) return;
    let toRemove: string[] | null = null;
    for (const [id, rec] of this.recoilState) {
      rec.remaining -= 1;
      if (rec.remaining <= 0) {
        if (!toRemove) toRemove = [];
        toRemove.push(id);
      }
    }
    if (toRemove) {
      for (const id of toRemove) {
        this.recoilState.delete(id);
      }
    }
  }

  /** Clear any active recoil (e.g. when entering SUMMARY/SHOP or new round). */
  public clearRecoil(): void {
    this.recoilState.clear();
  }

  /**
   * Diagnostic / inspection of active recoil for a tank (used in tests and visual debug).
   * Returns a shallow copy or undefined if no recoil is active for this tank.
   */
  public getRecoilState(tankId: string): TankRecoilState | undefined {
    const rec = this.recoilState.get(tankId);
    return rec ? { dx: rec.dx, dy: rec.dy, remaining: rec.remaining } : undefined;
  }

  /**
   * Diagnostic / inspection of the total count of active recoil states.
   */
  public getActiveRecoilCount(): number {
    return this.recoilState.size;
  }
}
