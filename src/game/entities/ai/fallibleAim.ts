/**
 * Courbes de visée faillible partagées par les quatre profils IA.
 *
 * Les bandes et résidus sont des offsets horizontaux de la cible visée, avant
 * le solveur balistique. Ils ne garantissent pas le point d'impact physique.
 */

import type { AiProfile } from "../../../types/player";
import { secureRandom } from "../../../utils/random";

export type FallibleProfile = AiProfile;

interface OffsetBand {
  readonly min: number;
  readonly max: number;
}

interface AimAnchors {
  readonly firstBand: OffsetBand;
  readonly residual: number;
}

export interface AimParameters {
  firstBand: OffsetBand;
  residual: number;
}

type AimAnchorTable = {
  readonly m1: AimAnchors;
  readonly m5: AimAnchors;
  readonly m12: AimAnchors;
};

/** Tentative inclusive à laquelle le profil atteint son résidu. */
export const SHOTS_TO_HIT: Record<FallibleProfile, number> = {
  "v1-random": 7,
  "v2-heuristic": 5,
  "v3-sniper": 2,
  "v4-smart": 2,
};

/** Empêche une visée directe intentionnelle au premier tir, pas un splash. */
export const FIRST_SHOT_FLOOR_PX = 36;

const EXPERT_ANCHORS: AimAnchorTable = {
  m1: { firstBand: { min: 45, max: 57 }, residual: 12 },
  m5: { firstBand: { min: 38, max: 45 }, residual: 6 },
  m12: { firstBand: { min: 36, max: 38 }, residual: 0 },
};

const AIM_ANCHORS: Readonly<Record<FallibleProfile, AimAnchorTable>> = {
  "v1-random": {
    m1: { firstBand: { min: 74, max: 84 }, residual: 48 },
    m5: { firstBand: { min: 69, max: 74 }, residual: 30 },
    m12: { firstBand: { min: 59, max: 69 }, residual: 21 },
  },
  "v2-heuristic": {
    m1: { firstBand: { min: 62, max: 72 }, residual: 36 },
    m5: { firstBand: { min: 57, max: 62 }, residual: 18 },
    m12: { firstBand: { min: 47, max: 57 }, residual: 9 },
  },
  "v3-sniper": EXPERT_ANCHORS,
  "v4-smart": EXPERT_ANCHORS,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function lerp(start: number, end: number, progress: number): number {
  return start + (end - start) * progress;
}

function interpolateAnchors(
  start: AimAnchors,
  end: AimAnchors,
  progress: number,
): AimParameters {
  return {
    firstBand: {
      min: lerp(start.firstBand.min, end.firstBand.min, progress),
      max: lerp(start.firstBand.max, end.firstBand.max, progress),
    },
    residual: lerp(start.residual, end.residual, progress),
  };
}

/** undefined, NaN et les manches <= 1 utilisent l'ancrage M1. */
export function normalizeAimRound(roundNumber: number | undefined): number {
  if (
    roundNumber === undefined ||
    !Number.isFinite(roundNumber) ||
    roundNumber <= 1
  ) {
    return 1;
  }
  return roundNumber;
}

/** Bandes et résidu interpolés pour une manche donnée. */
export function getAimParameters(
  profile: FallibleProfile,
  roundNumber: number | undefined,
): AimParameters {
  const round = normalizeAimRound(roundNumber);
  const anchors = AIM_ANCHORS[profile];

  if (round < 5) {
    return interpolateAnchors(anchors.m1, anchors.m5, (round - 1) / 4);
  }
  if (round < 12) {
    return interpolateAnchors(anchors.m5, anchors.m12, (round - 5) / 7);
  }
  return {
    firstBand: { ...anchors.m12.firstBand },
    residual: anchors.m12.residual,
  };
}

/**
 * Calcul pur de l'offset horizontal absolu à partir d'une amplitude réservée.
 * Le seuil explicite permet de tester la courbe sans modifier les seuils partagés.
 */
export function calculateImpactOffsetMagnitude(
  attempts: number,
  profile: FallibleProfile,
  roundNumber: number | undefined,
  amplitude: number,
  threshold: number = SHOTS_TO_HIT[profile],
): number {
  const parameters = getAimParameters(profile, roundNumber);

  if (attempts >= threshold) {
    return parameters.residual;
  }

  const normalizedAttempt = Math.max(1, attempts);
  const progression = clamp01(
    (normalizedAttempt - 1) / Math.max(threshold - 1, 1),
  );
  const firstOffset = lerp(
    parameters.firstBand.min,
    parameters.firstBand.max,
    amplitude,
  );
  const magnitude = lerp(firstOffset, parameters.residual, progression);

  return normalizedAttempt <= 1
    ? Math.max(magnitude, FIRST_SHOT_FLOOR_PX)
    : magnitude;
}

/**
 * Offset horizontal absolu du tir courant. La magnitude ne consomme aucun RNG
 * dès que la tentative a atteint le seuil du profil.
 */
export function impactOffsetMagnitude(
  attempts: number,
  profile: FallibleProfile,
  roundNumber: number | undefined,
  random = secureRandom,
): number {
  const amplitude = attempts >= SHOTS_TO_HIT[profile] ? 0 : random();
  return calculateImpactOffsetMagnitude(attempts, profile, roundNumber, amplitude);
}

/**
 * Offset horizontal signé. Sans signe explicite, le côté est tiré séparément
 * de la magnitude. Un décalage nul vaut toujours +0.
 */
export function signedImpactOffset(
  attempts: number,
  profile: FallibleProfile,
  roundNumber: number | undefined,
  sign?: number,
  random = secureRandom,
): number {
  const magnitude = impactOffsetMagnitude(attempts, profile, roundNumber, random);
  const direction =
    sign === undefined
      ? random() < 0.5
        ? -1
        : 1
      : Math.sign(sign) || 1;
  return magnitude === 0 ? 0 : direction * magnitude;
}

export function maybeGaffe(chance: number, random = secureRandom): boolean {
  return random() < chance;
}
