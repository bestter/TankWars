import { CLUSTER_SUBMUNITION_COUNT, insideTankHitbox } from "../combatConstants";
import { BALLISTICS_BASE_SPEED, GUST_DURATION, advanceProjectile, gustV4Pushes, projectileOutOfBounds, type BallisticMotion } from "./projectileMotion";
import { applyBulldozerHit } from "./bulldozerImpact";
import { secureRandom, createSeededRNG } from '../../utils/random';
import type { PhysicalObservation } from "../observation";
import type { LocalWeather } from "../wind";
/**
 * TankWars - PhysicsEngine
 *
 * Gestionnaire dédié aux projectiles et à la physique de tir.
 * Séparé du GameEngine pour plus de clarté et de maintenabilité.
 *
 * Règles respectées :
 * - TypeScript strict, zéro `any`
 * - Utilise WEAPON_REGISTRY pour les caractéristiques des armes
 * - Utilise TerrainManager pour les collisions et destructions
 * - Ballistic motion: gravity, horizontal wind acceleration, light air drag
 */

import {
  DRILLER_SHAFT_DEPTH,
  WEAPON_REGISTRY,
  type WeaponId,
} from "../../types/weapon";
import type { TerrainManager } from "./Terrain";
import { VGA_PALETTE } from "../../types/game";
import {
  TERRAIN_MATERIAL,
  ROCK_EXPLOSION_DAMAGE_MULTIPLIER,
  GRENADE_MAX_BOUNCES,
  GRENADE_SURFACE_OFFSET,
  GRENADE_MIN_BOUNCE_SPEED_SQUARED,
  GRENADE_MIN_BOUNCE_VERTICAL_SPEED,
  GRENADE_LIFTOFF_THRESHOLD_VY,
  GRENADE_LIFTOFF_RANDOM_SPAN,
  GRENADE_MAX_BOUNCE_HORIZONTAL_SPEED,
  grenadeBounceParams,
} from "../../types/terrain";
import type { TankManager } from "../entities/TankManager";

export interface Projectile extends BallisticMotion {
  shotId: number;
  munitionId: number;
  weaponId: WeaponId;
  /** Who fired this (player id) for kill/damage attribution at round end */
  ownerId?: string;
  /** Owner tank primary color for harmonized projectile visuals (inherits from firer) */
  ownerColor?: string;
  /** For cluster: mark sub-munitions so they don't re-split; also track apex */
  isSubmunition?: boolean;
  lastVy?: number;
  /** Original cannon power/angle (affects sub-munition spread for cluster) */
  initialAngle?: number;
  initialPower?: number;
  /** Number of terrain bounces so far (only used by GRENADE physicsType) */
  bounceCount?: number;
  /** Flag showing if projectile has exited its owner tank's hitbox to avoid self-sabotage */
  hasLeftOwnerHitbox?: boolean;
}

export interface ProjectileHitEvent {
  shotId: number;
  munitionId: number;
  x: number;
  y: number;
  weaponId: WeaponId;
  directTargetId?: string;
}

export interface ProjectileRemovedEvent {
  shotId: number;
  munitionId: number;
  weaponId: WeaponId;
  reason: "out-of-bounds" | "cleared";
}

interface NuclearProjectileVisual {
  readonly radius: number;
  readonly haloRadius: number;
  readonly innerRimRadius: number;
  readonly coreRadius: number;
  readonly secondaryBandRadius: number | null;
  readonly pulsePeriodMs: number;
  readonly lowRgb: readonly [number, number, number];
  readonly highRgb: readonly [number, number, number];
  readonly rimColor: string;
  readonly coreColor: string;
  readonly haloColor: string;
  readonly outlineWidth: number;
  readonly innerRimWidth: number;
  readonly glintSize: number;
}

const NUCLEAR_PROJECTILE_VISUALS: Record<"NUKE" | "THERMONUCLEAR", NuclearProjectileVisual> = {
  NUKE: {
    // 18 px body diameter (2x CLUSTER parent 9 px), scarlet red
    radius: 9,
    haloRadius: 11,
    innerRimRadius: 7.2,
    coreRadius: 3.8,
    secondaryBandRadius: null,
    pulsePeriodMs: 480,
    lowRgb: [184, 16, 36],
    highRgb: [242, 36, 59],
    rimColor: "#ff8a8a",
    coreColor: "#ff6b6b",
    haloColor: "#f2243b",
    outlineWidth: 1.5,
    innerRimWidth: 1,
    glintSize: 2,
  },
  THERMONUCLEAR: {
    // 36 px body diameter (4x CLUSTER parent 9 px), forest green
    radius: 18,
    haloRadius: 20.5,
    innerRimRadius: 15.8,
    coreRadius: 6.2,
    secondaryBandRadius: 11.2,
    pulsePeriodMs: 680,
    lowRgb: [23, 89, 38],
    highRgb: [43, 138, 62],
    rimColor: "#7ce08a",
    coreColor: "#4cb85f",
    haloColor: "#2b8a3e",
    outlineWidth: 2,
    innerRimWidth: 1.5,
    glintSize: 3,
  },
};

function rgbChannelToHex(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, "0");
}

function interpolateHexColor(
  low: readonly [number, number, number],
  high: readonly [number, number, number],
  t: number,
): string {
  const r = low[0] + (high[0] - low[0]) * t;
  const g = low[1] + (high[1] - low[1]) * t;
  const b = low[2] + (high[2] - low[2]) * t;
  return `#${rgbChannelToHex(r)}${rgbChannelToHex(g)}${rgbChannelToHex(b)}`;
}

function drawNuclearProjectile(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  weaponId: "NUKE" | "THERMONUCLEAR",
  nowMs: number,
): void {
  const style = NUCLEAR_PROJECTILE_VISUALS[weaponId];
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;
  const pulse = 0.5 + 0.5 * Math.sin((safeNowMs / style.pulsePeriodMs) * Math.PI * 2);
  const bodyColor = interpolateHexColor(style.lowRgb, style.highRgb, pulse);

  ctx.save();
  try {
    // Subtle pulsing outer warning halo (outside measured body diameter)
    ctx.globalAlpha = 0.2 + 0.24 * pulse;
    ctx.strokeStyle = style.haloColor;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, style.haloRadius, 0, Math.PI * 2);
    ctx.stroke();

    // Solid opaque body centered on simulated position + dark rim for light backgrounds
    ctx.globalAlpha = 1;
    ctx.fillStyle = bodyColor;
    ctx.strokeStyle = VGA_PALETTE.BLACK;
    ctx.lineWidth = style.outlineWidth;
    ctx.beginPath();
    ctx.arc(x, y, style.radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Bright inner rim for readability on dark backgrounds
    ctx.globalAlpha = 0.5 + 0.35 * pulse;
    ctx.strokeStyle = style.rimColor;
    ctx.lineWidth = style.innerRimWidth;
    ctx.beginPath();
    ctx.arc(x, y, style.innerRimRadius, 0, Math.PI * 2);
    ctx.stroke();

    if (style.secondaryBandRadius !== null) {
      ctx.globalAlpha = 0.35 + 0.3 * pulse;
      ctx.strokeStyle = style.coreColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(x, y, style.secondaryBandRadius, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Gentle pulsing inner core
    ctx.globalAlpha = 0.38 + 0.35 * pulse;
    ctx.fillStyle = style.coreColor;
    ctx.beginPath();
    ctx.arc(x, y, style.coreRadius, 0, Math.PI * 2);
    ctx.fill();

    // Retro white center glint
    ctx.globalAlpha = 1;
    ctx.fillStyle = VGA_PALETTE.WHITE;
    const halfGlint = style.glintSize / 2;
    ctx.fillRect(x - halfGlint, y - halfGlint, style.glintSize, style.glintSize);
  } finally {
    ctx.restore();
  }
}

const TRAIL_DURATION_MS = 180;
const TRAIL_SAMPLE_INTERVAL_MS = 16;

/**
 * Projectile trail style: none (numeric wind, quadratic-v1), apex (yellow only inside the
 * apex-gust pulse), gust (gust-v4 with a gust: yellow for the whole flight) or calm (gust-v4 without one: cyan).
 */
export type ProjectileTrailMode = "none" | "apex" | "gust" | "calm";

export function projectileTrailMode(weather: LocalWeather | undefined): ProjectileTrailMode {
  if (!weather || weather.model === "quadratic-v1") return "none";
  if (weather.model === "gust-v4") return gustV4Pushes(weather.gustSpeed) ? "gust" : "calm";
  return "apex";
}

interface TrailPoint {
  x: number;
  y: number;
  time: number;
}

export class PhysicsEngine {
  public onPhysicalObserved?: (event: PhysicalObservation) => void;
  private readonly random: () => number;
  private shotRandom: (() => number) | null = null;

  public setShotSeed(seed: number | undefined): void {
    const rng = seed === undefined ? null : createSeededRNG(seed);
    this.shotRandom = rng ? () => rng.next() : null;
  }

  private physicalRandom = (): number => (this.shotRandom ?? this.random)();
  private readonly logExplosions: boolean;

  constructor(
    random: () => number = secureRandom,
    logExplosions = true,
  ) {
    this.random = random;
    this.logExplosions = logExplosions;
  }
  private projectiles: Projectile[] = [];
  private projectilePool: Projectile[] = [];
  private readonly trails = new WeakMap<Projectile, TrailPoint[]>();
  private nextFallbackShotId = 1;


  private lastImpactMaterial: import("../../types/terrain").TerrainMaterial =
    TERRAIN_MATERIAL.DIRT;

  public getLastImpactMaterial(): import("../../types/terrain").TerrainMaterial {
    return this.lastImpactMaterial;
  }

  /** Callback appelé lorsqu'un projectile touche le terrain ou un tank (direct hit). */
  public onProjectileHit?: (event: ProjectileHitEvent, tankDestructions?: number) => void;

  /** Callback appelé lorsqu'un projectile est retiré sans impact (hors limites ou clear). */
  public onProjectileRemoved?: (event: ProjectileRemovedEvent) => void;

  /**
   * Lance un nouveau projectile.
   * L'angle est en degrés (0 = horizontal droite, positif = vers le haut).
   * L'axe Y est inversé pour correspondre au canvas (Y vers le bas).
   */

  private getProjectile(
    x: number,
    y: number,
    vx: number,
    vy: number,
    weaponId: WeaponId,
    shotId: number,
    munitionId: number,
    ownerId?: string,
    ownerColor?: string,
    isSubmunition?: boolean,
    bounceCount?: number,
  ): Projectile {
    const p = this.projectilePool.pop();
    if (p) {
      p.x = x;
      p.y = y;
      p.vx = vx;
      p.vy = vy;
      p.weaponId = weaponId;
      p.shotId = shotId;
      p.munitionId = munitionId;
      p.ownerId = ownerId;
      p.ownerColor = ownerColor;
      p.isSubmunition = isSubmunition;
      p.initialPower = undefined;
      p.initialAngle = undefined;
      p.lastVy = undefined;
      p.gustAscent = undefined;
      p.gustElapsed = undefined;
      p.bounceCount = bounceCount;
      p.hasLeftOwnerHitbox = false;
      return p;
    }
    return {
      x,
      y,
      vx,
      vy,
      weaponId,
      shotId,
      munitionId,
      ownerId,
      ownerColor,
      isSubmunition,
      bounceCount,
      hasLeftOwnerHitbox: false,
    };
  }

  public launchProjectile(
    startX: number,
    startY: number,
    angle: number,
    power: number,
    weaponId: WeaponId,
    ownerId?: string,
    ownerColor?: string,
    identity?: { shotId: number; munitionId: number },
  ): void {
    const rad = (angle * Math.PI) / 180;

    // Vitesse de base raisonnable pour un canvas ~800px
    const baseSpeed = BALLISTICS_BASE_SPEED;
    const speed = power * baseSpeed;

    const vx = Math.cos(rad) * speed;
    const vy = -Math.sin(rad) * speed; // négatif = vers le haut dans le canvas

    const shotId = identity?.shotId ?? this.nextFallbackShotId++;
    const munitionId = identity?.munitionId ?? 0;
    const p = this.getProjectile(
      startX,
      startY,
      vx,
      vy,
      weaponId,
      shotId,
      munitionId,
      ownerId,
      ownerColor,
    );
    p.initialAngle = angle;
    p.initialPower = power;
    p.isSubmunition = undefined;
    p.lastVy = undefined;
    p.bounceCount = undefined;
    p.hasLeftOwnerHitbox = undefined;
    this.projectiles.push(p);

    this.previousCount = this.projectiles.length;
  }

  /**
   * Met à jour tous les projectiles.
   * Applique gravité, vent, collisions terrain/tanks et limites d'écran.
   */
  public updateProjectiles(
    dt: number,
    gravity: number,
    wind: import("../wind").BallisticWind,
    terrainManager: TerrainManager,
    tankManager?: TankManager,
  ): void {
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];

      const prevVy = p.lastVy ?? p.vy;

      advanceProjectile(p, dt, gravity, wind);
      p.lastVy = p.vy;
      const outOfBounds = projectileOutOfBounds(p, terrainManager.width, terrainManager.height);

      if (outOfBounds) {
        const removedEvent: ProjectileRemovedEvent | null = this.onProjectileRemoved
          ? {
              shotId: p.shotId,
              munitionId: p.munitionId,
              weaponId: p.weaponId,
              reason: "out-of-bounds",
            }
          : null;
        this.freeProjectile(this.projectiles[i]);
        this.projectiles.splice(i, 1);
        if (removedEvent) {
          this.onProjectileRemoved?.(removedEvent);
        }
        continue;
      }

      // Cluster bomb: split into sub-munitions in the air (at apex: transition from rising to falling)
      // Subs are released with spread velocities influenced by cannon power + direction (via initial + current vel)
      // They continue under wind/gravity and will blow on their own impacts (stronger multi-hit effect).
      if (
        p.weaponId === "CLUSTER" &&
        !p.isSubmunition &&
        prevVy < 0 &&
        p.vy >= 0
      ) {
        this.splitCluster(i, p);
        continue;
      }

      // Direct collision with a tank (the shell touches or flies into the tank body).
      // Check tanks BEFORE terrain so a low trajectory that clips a tank explodes on the tank
      // (not buried in ground). The impact uses the projectile's current position and the
      // weapon's own rules (blastRadius, damage, special direct-kill zones like nuke/thermo, etc.).
      let collision = false;
      let directTargetId: string | undefined;
      if (tankManager) {
        let ignoreOwnerId: string | undefined = undefined;
        if (p.ownerId && !p.hasLeftOwnerHitbox) {
          const ownerPlayer = tankManager.getPlayerById(p.ownerId);
          if (ownerPlayer) {
            const oTank = ownerPlayer.tank;
            const insideOwner = insideTankHitbox(p.x, p.y, oTank.position);

            if (insideOwner) {
              ignoreOwnerId = p.ownerId;
            } else {
              p.hasLeftOwnerHitbox = true;
            }
          }
        }
        collision = tankManager.checkTankCollision(p.x, p.y, ignoreOwnerId);
        if (collision) directTargetId = tankManager.findTankAt?.(p.x, p.y, ignoreOwnerId)?.id;
      }

      if (collision) {
        this.handleImpact(i, p, terrainManager, tankManager, true, directTargetId);
        continue;
      }

      // Collision avec le terrain
      if (terrainManager.checkCollision(p.x, p.y)) {
        const weapon = WEAPON_REGISTRY[p.weaponId];
        if (weapon?.physicsType === "grenade") {
          this.bounceGrenade(i, p, terrainManager, tankManager);
          continue;
        } else {
          this.handleImpact(i, p, terrainManager, tankManager, false);
        }
      }
    }

    this.checkSettlement();
  }

  private freeProjectile(p: Projectile): void {
    this.trails.delete(p);
    this.projectilePool.push(p);
  }

  /**
   * Gère l'impact d'un projectile (terrain ou tank direct hit) :
   * - Effet d'arme (poussée Bulldozer, puits DRILLER, ou cratère)
   * - Dégâts d'explosion (sauf BULLDOZER)
   * - Mise à jour des positions des tanks (chute)
   * - Suppression du projectile
   */
  private handleImpact(
    index: number,
    p: Projectile,
    terrainManager: TerrainManager,
    tankManager?: TankManager,
    isDirectHit: boolean = false,
    directTargetId?: string,
  ): void {
    const weapon = WEAPON_REGISTRY[p.weaponId];
    const blastRadius = weapon?.blastRadius ?? 28;
    const baseDamage = weapon?.damage ?? 35;

    // Explosion PAR DESSUS la roche : souffle réfléchi, +50% de dégâts (portée inchangée).
    // Explosion d'un CÔTÉ : la roche sert de mur (occlusion dans applyExplosionDamage).
    const impactMaterial = terrainManager.getMaterialAt(p.x);
    this.lastImpactMaterial = impactMaterial;
    const maxDamage =
      impactMaterial === TERRAIN_MATERIAL.ROCK
        ? Math.round(baseDamage * ROCK_EXPLOSION_DAMAGE_MULTIPLIER)
        : baseDamage;

    if (this.logExplosions && p.weaponId !== "BULLDOZER") {
      console.log(
        `[EXPLOSION] pos=(${p.x.toFixed(1)}, ${p.y.toFixed(1)}) radius=${blastRadius} damage=${maxDamage} material=${impactMaterial} weapon=${p.weaponId} owner=${p.ownerId ?? "unknown"}`,
      );
    }

    const isNuclear = p.weaponId === "NUKE" || p.weaponId === "THERMONUCLEAR";

    // 1. Effet d'arme : poussée Bulldozer, puits DRILLER, ou cratère
    if (p.weaponId === "BULLDOZER") {
      if (isDirectHit && tankManager && directTargetId !== undefined) {
        applyBulldozerHit(directTargetId, p.vx, p.ownerId, p.munitionId, terrainManager, tankManager);
      }
    } else if (p.weaponId === "DRILLER") {
      terrainManager.destroyTerrainShaft(
        p.x,
        p.y,
        p.vx,
        p.vy,
        DRILLER_SHAFT_DEPTH,
        blastRadius,
      );
    } else if (blastRadius > 0) {
      terrainManager.destroyTerrain(
        p.x,
        p.y,
        blastRadius,
        isNuclear ? { canCarveRock: true } : undefined,
      );
    }

    // 2. Dégâts d'explosion et mise à jour des positions (chutes)
    let tankDestructions = 0;
    if (tankManager) {
      if (p.weaponId !== "BULLDOZER") {
        const damage = {
          explosionX: p.x,
          explosionY: p.y,
          radius: blastRadius,
          maxDamage,
          shooterId: p.ownerId,
          weaponId: p.weaponId,
          isDirectHit,
          terrain: terrainManager,
          shotId: p.shotId,
          munitionId: p.munitionId,
          reportWithProjectileImpact: isNuclear,
        };
        const destroyed = isNuclear
          ? tankManager.beginLocalNuclearImpact(damage)
          : tankManager.applyExplosionDamage(damage);
        if (isNuclear) tankDestructions = destroyed;
      }
      tankManager.updateTankPositions(terrainManager);
      tankManager.checkTankBurial(terrainManager);
    }

    // 3. Notifier l'extérieur
    const hit: ProjectileHitEvent = {
      shotId: p.shotId,
      munitionId: p.munitionId,
      x: p.x,
      y: p.y,
      weaponId: p.weaponId,
      directTargetId,
    };
    if (tankDestructions > 0) {
      this.onProjectileHit?.(hit, tankDestructions);
    } else {
      this.onProjectileHit?.(hit);
    }

    // 4. Retirer le projectile
    this.freeProjectile(p);
    this.projectiles.splice(index, 1);
  }

  /**
   * Split a CLUSTER parent (at apex) into sub-munitions released in the air.
   * Sub-munitions get velocities derived from parent's current trajectory + spread
   * influenced by original cannon power and direction. They are affected by wind
   * (and gravity) after release, and each will impact/explode independently (using
   * CLUSTER's blast/damage rules for multiple spread-out hits, making it stronger).
   * Parent is removed without its own explosion.
   */
  private splitCluster(parentIndex: number, p: Projectile): void {
    const numSubs = CLUSTER_SUBMUNITION_COUNT;
    const power = p.initialPower ?? 50;
    const maxSpreadRad = (Math.PI / 7) * (power / 70); // wider spread for higher power shots
    const currentSpeed = Math.hypot(p.vx, p.vy);
    const dir = Math.atan2(p.vy, p.vx);

    for (let k = 0; k < numSubs; k++) {
      const frac = (k - (numSubs - 1) / 2) / (numSubs - 1);
      const spreadDraw = this.physicalRandom();
      const spread = frac * maxSpreadRad * (0.7 + spreadDraw * 0.6);
      const subDir = dir + spread;

      // subs get a fraction of current speed + variation; higher power gives more energetic subs
      const speedDraw = this.physicalRandom();
      const subSpeed = currentSpeed * (0.5 + speedDraw * 0.4) * (0.65 + (power / 100) * 0.6);
      const subVx = Math.cos(subDir) * subSpeed;
      const subVy = Math.sin(subDir) * subSpeed;

      // release near parent pos, offset slightly along original dir (prevents immediate re-collision)
      const offset = 2.5;
      const relX = p.x + Math.cos(dir) * offset;
      const relY = p.y + Math.sin(dir) * offset;

      const sub = this.getProjectile(
        relX,
        relY,
        subVx,
        subVy,
        p.weaponId,
        p.shotId,
        k + 1,
        p.ownerId,
        p.ownerColor,
        true,
      );
      sub.lastVy = undefined;
      sub.gustAscent = p.gustAscent;
      sub.gustElapsed = p.gustElapsed;
      sub.initialAngle = undefined;
      sub.initialPower = undefined;
      sub.bounceCount = undefined;
      sub.hasLeftOwnerHitbox = undefined;
      this.projectiles.push(sub);
      this.onPhysicalObserved?.({ kind: "cluster", shotId: p.shotId, munitionId: k + 1,
        draws: [spreadDraw, speedDraw], parameters: { spread, subSpeed, vx: subVx, vy: subVy, x: relX, y: relY } });
    }

    // remove the parent (it disperses the bomblets in air; no terrain hit from parent itself)
    this.freeProjectile(this.projectiles[parentIndex]);
    this.projectiles.splice(parentIndex, 1);
  }

  /**
   * Handles bouncing behavior for GRENADE (physicsType === 'grenade').
   * DIRT: lossy bounce. ROCK: ~2× bounce height. SOFT: sticks, digs, detonates.
   * After a few bounces (or when energy is low) it detonates via handleImpact.
   * Direct tank hits always explode immediately (handled before reaching here).
   */
  private bounceGrenade(
    index: number,
    p: Projectile,
    terrainManager: TerrainManager,
    tankManager?: TankManager,
  ): void {
    const surfaceY = terrainManager.getHeightAt(p.x);

    // Pop the projectile just above the surface to prevent sticking / re-trigger this frame.
    // Use the current x for surface query (heightmap is per-column).
    p.y = surfaceY - GRENADE_SURFACE_OFFSET;

    const bounceCount = (p.bounceCount ?? 0) + 1;
    p.bounceCount = bounceCount;
    const before = this.onPhysicalObserved ? { vx: p.vx, vy: p.vy } : null;
    const draws: number[] = [];
    const random = this.onPhysicalObserved ? () => { const value = this.physicalRandom(); draws.push(value); return value; } : this.physicalRandom;

    const bounce = grenadeBounceParams(
      terrainManager.getMaterialAt(p.x),
      random,
    );

    // Check if this contact should cause detonation rather than another bounce.
    // Explodes on the Nth bounce or when nearly stopped (prevents infinite micro-hops).
    // SOFT sand: first contact sticks, digs, and detonates.
    const speedSq = p.vx * p.vx + p.vy * p.vy;
    const shouldExplode =
      bounce.explodeOnContact ||
      bounceCount >= GRENADE_MAX_BOUNCES ||
      speedSq < GRENADE_MIN_BOUNCE_SPEED_SQUARED ||
      Math.abs(p.vy) < GRENADE_MIN_BOUNCE_VERTICAL_SPEED;

    if (shouldExplode) {
      this.onPhysicalObserved?.({ kind: "grenade", shotId: p.shotId, munitionId: p.munitionId, draws,
        parameters: { before, bounceCount, ...bounce, exploded: true, x: p.x, y: p.y } });
      // Detonate at (near) the contact point — same path as normal shells for damage/terrain.
      this.handleImpact(index, p, terrainManager, tankManager);
      return;
    }

    // Apply bounce physics (retro artillery feel with lossy bounces).
    // ROCK: restitution × √2 ≈ 2× bounce height vs dirt.
    p.vy = -p.vy * bounce.restitution;

    // Horizontal friction on "ground" contact + tiny randomness (irregular terrain effect).
    p.vx *= bounce.friction + (random() - 0.5) * 0.06;

    // Tiny extra vertical impulse for lively but diminishing hops.
    p.vy += (random() - 0.5) * 0.5;

    // Guarantee a visible (if small) liftoff even on low-angle or final-ish bounces.
    if (p.vy > GRENADE_LIFTOFF_THRESHOLD_VY) {
      p.vy = GRENADE_LIFTOFF_THRESHOLD_VY - random() * GRENADE_LIFTOFF_RANDOM_SPAN;
    }

    // Clamp absurd horizontal speeds after many skids (safety).
    if (Math.abs(p.vx) > GRENADE_MAX_BOUNCE_HORIZONTAL_SPEED) {
      p.vx = Math.sign(p.vx) * GRENADE_MAX_BOUNCE_HORIZONTAL_SPEED;
    }
    this.onPhysicalObserved?.({ kind: "grenade", shotId: p.shotId, munitionId: p.munitionId, draws,
      parameters: { before, after: { vx: p.vx, vy: p.vy }, bounceCount, ...bounce, exploded: false, x: p.x, y: p.y } });
  }

  /**
   * Dessine tous les projectiles actifs.
   * Les obus ordinaires gardent leur style simple; NUKE et THERMONUCLEAR
   * affichent une silhouette d'alerte dédiée (18 px rouge écarlate, 36 px vert forêt).
   */
  private drawTrail(ctx: CanvasRenderingContext2D, p: Projectile, nowMs: number, mode: Exclude<ProjectileTrailMode, "none">): void {
    let points = this.trails.get(p);
    if (!points) {
      points = [];
      this.trails.set(p, points);
    }
    while (points.length && nowMs - points[0].time > TRAIL_DURATION_MS) points.shift();

    const last = points.at(-1);
    if (!last || nowMs - last.time >= TRAIL_SAMPLE_INTERVAL_MS) {
      points.push({ x: p.x, y: p.y, time: nowMs });
    }
    const first = points[0];
    if (points.length === 1 && first.x === p.x && first.y === p.y) return;

    const inGust = mode === "gust" ||
      (mode === "apex" && p.gustElapsed !== undefined && p.gustElapsed < GUST_DURATION);
    ctx.save();
    ctx.strokeStyle = inGust ? VGA_PALETTE.YELLOW : VGA_PALETTE.CYAN;
    ctx.globalAlpha *= inGust ? 0.95 : 0.55;
    ctx.lineWidth = inGust ? 2.5 : 1.5;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    const end = points[points.length - 1];
    if (end.x !== p.x || end.y !== p.y) ctx.lineTo(p.x, p.y);
    ctx.stroke();
    ctx.restore();
  }

  public draw(ctx: CanvasRenderingContext2D, nowMs: number = Date.now(), trailMode: ProjectileTrailMode = "none"): void {
    for (const p of this.projectiles) {
      if (trailMode !== "none") this.drawTrail(ctx, p, nowMs, trailMode);
      if (p.weaponId === "NUKE" || p.weaponId === "THERMONUCLEAR") {
        drawNuclearProjectile(ctx, p.x, p.y, p.weaponId, nowMs);
        continue;
      }

      const weapon = WEAPON_REGISTRY[p.weaponId];
      // Inherit firer's tank color for visual harmonization (Step 4), fallback to weapon color or white
      ctx.fillStyle = p.ownerColor ?? weapon?.color ?? VGA_PALETTE.WHITE;

      let r = 2.5;
      if (p.weaponId === "CLUSTER" && !p.isSubmunition) {
        r = 4.5; // visibly larger "parent" shell for cluster (before it splits in air)
      } else if (p.isSubmunition) {
        r = 1.8; // slightly smaller bomblets
      } else if (p.weaponId === "GRENADE") {
        r = 3.2; // grenades are a bit chunkier to read during bounces
      }

      // Petit obus visible (cercle)
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();

      // Petit point brillant au centre pour plus de lisibilité (keep high-contrast white)
      ctx.fillStyle = VGA_PALETTE.WHITE;
      ctx.fillRect(p.x - 0.5, p.y - 0.5, 1, 1);
    }
  }

  /** Retourne la liste des projectiles actifs (lecture seule) */
  public getProjectiles(): readonly Projectile[] {
    return this.projectiles;
  }

  /**
   * Supprime tous les projectiles en vol.
   * @param notifySettlement When false, avoids firing onAllProjectilesSettled (e.g. startNextRound during SHOP).
   */
  public clear(notifySettlement = true): void {
    const hadProjectiles = this.projectiles.length > 0;
    const removed: ProjectileRemovedEvent[] | null =
      hadProjectiles && this.onProjectileRemoved
        ? this.projectiles.map((p) => ({
            shotId: p.shotId,
            munitionId: p.munitionId,
            weaponId: p.weaponId,
            reason: "cleared",
          }))
        : null;
    for (const p of this.projectiles) {
      this.freeProjectile(p);
    }
    this.projectiles.length = 0;
    this.previousCount = 0;

    if (removed) {
      for (const event of removed) {
        this.onProjectileRemoved?.(event);
      }
    }

    if (hadProjectiles && notifySettlement) {
      this.onAllProjectilesSettled?.();
    }
  }

  /** Nombre de projectiles actuellement en simulation */
  public get count(): number {
    return this.projectiles.length;
  }

  /** Indique s'il y a au moins un projectile en vol (utilisé pour masquer les noms pendant les tirs) */
  public hasActiveProjectiles(): boolean {
    return this.projectiles.length > 0;
  }

  // === Settlement notification (one-shot when last projectile disappears) ===
  public onAllProjectilesSettled?: () => void;

  private previousCount = 0;

  /** Internal method called after each update to detect settlement */
  public checkSettlement(): void {
    const currentCount = this.projectiles.length;

    if (this.previousCount > 0 && currentCount === 0) {
      this.onAllProjectilesSettled?.();
    }

    this.previousCount = currentCount;
  }
}
