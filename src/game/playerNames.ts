import type { AiProfile } from "../types/player";

/**
 * Règle commune des noms de tank (#491), partagée par le menu local, le lobby
 * en ligne et le Worker. Module pur : aucune dépendance au DOM ni à l’i18n.
 */

/** Limite stricte, comptée en unités UTF-16 comme l’attribut HTML `maxLength`. */
export const PLAYER_NAME_MAX_LENGTH = 16;

export const DEFAULT_AI_PROFILE: AiProfile = "v1-random";

export interface NamedPlayerConfig {
  id: string;
  name: string;
  isHuman: boolean;
  aiProfile?: AiProfile;
}

export type PlayerNameIssue = "EMPTY" | "TOO_LONG" | "MALFORMED";

/** Normalisation déterministe des noms, indépendante de la locale du navigateur ou du serveur. */
export const normalizePlayerName = (name: string): string =>
  name.trim().toLowerCase();

/** Motif de refus d’un nom saisi, évalué après retrait des espaces extérieurs. */
export function getPlayerNameIssue(name: string): PlayerNameIssue | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "EMPTY";
  if (trimmed.length > PLAYER_NAME_MAX_LENGTH) return "TOO_LONG";
  // En mode Unicode, une paire complète forme un point de code, jamais un substitut isolé.
  if (/\p{Surrogate}/u.test(trimmed)) return "MALFORMED";
  return null;
}

/** Un nom réservé ou diffusé est déjà débarrassé de ses espaces extérieurs et respecte la limite. */
export function isReservedPlayerName(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && getPlayerNameIssue(value) === null;
}

export function hasUniquePlayerNames(names: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const name of names) {
    const normalized = normalizePlayerName(name);
    if (seen.has(normalized)) return false;
    seen.add(normalized);
  }
  return true;
}

/** Tronque sans couper une paire de substitution ni laisser d’espace final. */
export function truncatePlayerName(name: string, maxLength = PLAYER_NAME_MAX_LENGTH): string {
  const trimmed = name.trim();
  if (trimmed.length <= maxLength) return trimmed;
  let end = Math.max(0, maxLength);
  const lastCode = trimmed.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return trimmed.slice(0, end).trimEnd();
}

/** `Base`, `Base-1`, `Base-2`… : la base est tronquée pour que le candidat tienne dans la limite. */
export function withNameSuffix(baseName: string, suffix: number): string {
  if (suffix === 0) return truncatePlayerName(baseName);
  const tail = `-${suffix}`;
  return `${truncatePlayerName(baseName, PLAYER_NAME_MAX_LENGTH - tail.length)}${tail}`;
}

/** Premier candidat libre à partir de `firstSuffix`, en sautant les noms déjà pris. */
export function findFreePlayerName(
  baseName: string,
  takenNames: Iterable<string>,
  firstSuffix = 0,
): string {
  const taken = new Set<string>();
  for (const name of takenNames) taken.add(normalizePlayerName(name));
  let suffix = firstSuffix;
  let candidate = withNameSuffix(baseName, suffix);
  while (taken.has(normalizePlayerName(candidate))) {
    suffix += 1;
    candidate = withNameSuffix(baseName, suffix);
  }
  return candidate;
}

export const getNameConflictIds = (
  configs: readonly NamedPlayerConfig[],
  playerId: string,
): string[] => {
  const player = configs.find((cfg) => cfg.id === playerId);
  if (!player) return [];

  const normalizedName = normalizePlayerName(player.name);
  if (normalizedName.length === 0) return [];

  const conflictIds: string[] = [];
  for (const cfg of configs) {
    if (
      cfg.id !== playerId &&
      normalizePlayerName(cfg.name) === normalizedName
    ) {
      conflictIds.push(cfg.id);
    }
  }
  return conflictIds;
};

export const getDuplicateNameGroups = (
  configs: readonly NamedPlayerConfig[],
): NamedPlayerConfig[][] => {
  const groups = new Map<string, NamedPlayerConfig[]>();
  for (const cfg of configs) {
    const normalizedName = normalizePlayerName(cfg.name);
    if (normalizedName.length === 0) continue;
    const group = groups.get(normalizedName) ?? [];
    group.push(cfg);
    groups.set(normalizedName, group);
  }

  const duplicateGroups: NamedPlayerConfig[][] = [];
  for (const group of groups.values()) {
    if (group.length > 1) duplicateGroups.push(group);
  }
  return duplicateGroups;
};

export const getEmptyNamePlayerIds = (
  configs: readonly NamedPlayerConfig[],
): string[] => {
  const emptyIds: string[] = [];
  for (const cfg of configs) {
    if (normalizePlayerName(cfg.name).length === 0) {
      emptyIds.push(cfg.id);
    }
  }
  return emptyIds;
};

/** Names longer than the limit once trimmed: a typed name is refused, never shortened. */
export const getTooLongNamePlayerIds = (
  configs: readonly NamedPlayerConfig[],
): string[] =>
  configs.filter((cfg) => getPlayerNameIssue(cfg.name) === "TOO_LONG").map((cfg) => cfg.id);

/**
 * Compte les autres IA du même profil, même renommées, puis saute les suffixes
 * déjà occupés par n’importe quel siège.
 */
export const getUniqueAiName = (
  baseName: string,
  profile: AiProfile,
  configs: readonly NamedPlayerConfig[],
  index: number,
): string => {
  let matchingProfileCount = 0;
  const usedNames: string[] = [];
  for (let configIndex = 0; configIndex < configs.length; configIndex += 1) {
    if (configIndex === index) continue;
    const cfg = configs[configIndex];
    if (!cfg) continue;
    usedNames.push(cfg.name);
    if (
      !cfg.isHuman &&
      (cfg.aiProfile ?? DEFAULT_AI_PROFILE) === profile
    ) {
      matchingProfileCount += 1;
    }
  }
  return findFreePlayerName(baseName, usedNames, matchingProfileCount);
};
