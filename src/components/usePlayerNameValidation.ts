import { useRef, useState } from "react";
import { getPlayerNameIssue } from "../game/playerNames";
import {
  getDuplicateNameGroups,
  getEmptyNamePlayerIds,
  getNameConflictIds,
  getTooLongNamePlayerIds,
  normalizePlayerName,
  type NamedPlayerConfig,
} from "./playerNameUi";

interface ValidateNamesOptions {
  /**
   * Shows every empty or too long name, not only the preferred field's or those already shown.
   * Defaults to true only without a preferred field. A blocked submit turns it on, so that it
   * always leaves an error to focus; a revalidation after a seat change turns it off.
   */
  readonly revealAllInvalid?: boolean;
}

interface PlayerNameValidation {
  beginNameEdit: (player: NamedPlayerConfig) => void;
  focusName: (playerId: string) => void;
  pendingPlayerId: () => string | undefined;
  /** The preferred field takes its duplicate group's error; returns whether every name is valid. */
  validateNames: (
    preferredPlayerId?: string,
    overrideConfigs?: readonly NamedPlayerConfig[],
    options?: ValidateNamesOptions,
  ) => boolean;
  visibleErrorIds: ReadonlySet<string>;
  emptyNameErrorIds: ReadonlySet<string>;
  /** Names longer than the limit after trim(): their own message, distinct from the empty one. */
  tooLongNameErrorIds: ReadonlySet<string>;
  conflictSourceIds: ReadonlySet<string>;
}

interface PlayerNameValidationOptions {
  /**
   * Refuses a name longer than the limit once trimmed, instead of shortening it (#491). The online
   * lobby keeps its fields whole and turns this on; the local menu still cuts its input to 16 units.
   */
  readonly refuseTooLongNames?: boolean;
}

export function usePlayerNameValidation(
  configs: readonly NamedPlayerConfig[],
  { refuseTooLongNames = false }: PlayerNameValidationOptions = {},
): PlayerNameValidation {
  const pendingPlayerIdRef = useRef<string | null>(null);
  const [errorIds, setErrorIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const configById = new Map<string, NamedPlayerConfig>();
  for (const config of configs) {
    configById.set(config.id, config);
  }

  const beginNameEdit = (player: NamedPlayerConfig): void => {
    const previousNormalizedName = normalizePlayerName(player.name);
    pendingPlayerIdRef.current = player.id;
    setErrorIds((prev) => {
      const next = new Set<string>();
      for (const errorId of prev) {
        const errorPlayer = configById.get(errorId);
        if (
          errorPlayer &&
          normalizePlayerName(errorPlayer.name) !== previousNormalizedName
        ) {
          next.add(errorId);
        }
      }
      next.delete(player.id);
      return next;
    });
  };

  const focusName = (playerId: string): void => {
    pendingPlayerIdRef.current = playerId;
  };

  const pendingPlayerId = (): string | undefined =>
    pendingPlayerIdRef.current ?? undefined;

  const validateNames = (
    preferredPlayerId?: string,
    overrideConfigs?: readonly NamedPlayerConfig[],
    { revealAllInvalid = preferredPlayerId === undefined }: ValidateNamesOptions = {},
  ): boolean => {
    const activeConfigs = overrideConfigs ?? configs;
    const duplicateGroups = getDuplicateNameGroups(activeConfigs);
    const emptyIds = getEmptyNamePlayerIds(activeConfigs);
    const tooLongIds = refuseTooLongNames ? getTooLongNamePlayerIds(activeConfigs) : [];

    setErrorIds((prev) => {
      const next = new Set<string>();
      for (const group of duplicateGroups) {
        const preferredPlayer = group.find(
          (cfg) => cfg.id === preferredPlayerId,
        );
        const existingError = group.find((cfg) => prev.has(cfg.id));
        const errorPlayer =
          preferredPlayer ?? existingError ?? group[group.length - 1];
        if (errorPlayer) next.add(errorPlayer.id);
      }
      // An empty or too long name shows its error on submit, on the field left, or while it persists.
      for (const id of [...emptyIds, ...tooLongIds]) {
        if (revealAllInvalid || preferredPlayerId === id || prev.has(id)) {
          next.add(id);
        }
      }
      return next;
    });
    pendingPlayerIdRef.current = null;
    return duplicateGroups.length === 0 && emptyIds.length === 0 && tooLongIds.length === 0;
  };

  const visibleErrorIds = new Set<string>();
  const emptyNameErrorIds = new Set<string>();
  const tooLongNameErrorIds = new Set<string>();
  const conflictSourceIds = new Set<string>();
  for (const playerId of errorIds) {
    const player = configById.get(playerId);
    if (!player) continue;
    const issue = getPlayerNameIssue(player.name);
    if (issue === "EMPTY" || (issue === "TOO_LONG" && refuseTooLongNames)) {
      visibleErrorIds.add(playerId);
      (issue === "EMPTY" ? emptyNameErrorIds : tooLongNameErrorIds).add(playerId);
      continue;
    }
    const conflictIds = getNameConflictIds(configs, playerId);
    if (conflictIds.length === 0) continue;
    visibleErrorIds.add(playerId);
    for (const conflictId of conflictIds) {
      conflictSourceIds.add(conflictId);
    }
  }

  return {
    beginNameEdit,
    focusName,
    pendingPlayerId,
    validateNames,
    visibleErrorIds,
    emptyNameErrorIds,
    tooLongNameErrorIds,
    conflictSourceIds,
  };
}
