import { useRef, useState } from "react";
import { getPlayerNameIssue, type PlayerNameIssue } from "../game/playerNames";
import {
  getDuplicateNameGroups,
  getNameConflictIds,
  normalizePlayerName,
  type NamedPlayerConfig,
} from "./playerNameUi";

interface ValidateNamesOptions {
  /**
   * Shows every invalid name, not only the preferred field's or those already shown.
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
   * The lobby checks the full input before reserving it. The local menu handles length on input.
   */
  readonly validateOnlineNames?: boolean;
}

function nameFieldIssue(name: string, online: boolean): PlayerNameIssue | null {
  if (online) return getPlayerNameIssue(name);
  return name.trim() === "" ? "EMPTY" : null;
}

/** Apply the same field rules to the submitted roster and to the fields showing an error. */
function nameFieldErrors(configs: readonly NamedPlayerConfig[], online: boolean) {
  const emptyNameErrorIds = new Set<string>();
  const tooLongNameErrorIds = new Set<string>();
  const invalidIds = new Set<string>();
  for (const { id, name } of configs) {
    const issue = nameFieldIssue(name, online);
    if (!issue) continue;
    invalidIds.add(id);
    if (issue === "EMPTY") emptyNameErrorIds.add(id);
    if (issue === "TOO_LONG") tooLongNameErrorIds.add(id);
  }
  return { invalidIds, emptyNameErrorIds, tooLongNameErrorIds };
}

export function usePlayerNameValidation(
  configs: readonly NamedPlayerConfig[],
  { validateOnlineNames = false }: PlayerNameValidationOptions = {},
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
          errorPlayer && errorId !== player.id &&
          (normalizePlayerName(errorPlayer.name) !== previousNormalizedName ||
            (validateOnlineNames && getPlayerNameIssue(errorPlayer.name) !== null))
        ) {
          next.add(errorId);
        }
      }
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
    const { invalidIds } = nameFieldErrors(activeConfigs, validateOnlineNames);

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
      // Show errors on submit, on the field left, or while they persist.
      for (const id of invalidIds) {
        if (revealAllInvalid || preferredPlayerId === id || prev.has(id)) {
          next.add(id);
        }
      }
      return next;
    });
    pendingPlayerIdRef.current = null;
    return duplicateGroups.length === 0 && invalidIds.size === 0;
  };

  const fields = configs.filter(({ id }) => errorIds.has(id));
  const { invalidIds: visibleErrorIds, emptyNameErrorIds, tooLongNameErrorIds } =
    nameFieldErrors(fields, validateOnlineNames);
  const conflictSourceIds = new Set<string>();
  for (const { id: playerId } of fields) {
    if (visibleErrorIds.has(playerId)) continue;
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
