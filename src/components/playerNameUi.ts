import type { TFunction } from "i18next";
import type { AiProfile } from "../types/player";
import { findFreePlayerName, truncatePlayerName } from "../game/playerNames";
import { AI_PROFILE_UI } from "./playerControllerUi";

// La règle pure des noms vit dans src/game/playerNames.ts (#491) pour que le
// Worker l’applique sans importer src/components/.
export {
  getDuplicateNameGroups,
  getEmptyNamePlayerIds,
  getNameConflictIds,
  getTooLongNamePlayerIds,
  getUniqueAiName,
  normalizePlayerName,
  type NamedPlayerConfig,
} from "../game/playerNames";

/** Suggestion d’un humain selon la langue et le numéro de siège affiché (`Joueur-1`, `Joueur 2`…). */
export function getDefaultHumanName(t: TFunction, seatNumber: number): string {
  return truncatePlayerName(seatNumber === 1
    ? t("default_player_name_1")
    : t("default_player_name_n", { num: seatNumber }));
}

/** Suggestion libre pour un siège humain, en sautant les noms déjà réservés. */
export function getFreeHumanName(
  t: TFunction,
  seatNumber: number,
  takenNames: Iterable<string>,
): string {
  return findFreePlayerName(getDefaultHumanName(t, seatNumber), takenNames);
}

export function getAiBaseName(t: TFunction, profile: AiProfile): string {
  return truncatePlayerName(t(AI_PROFILE_UI[profile].nameKey));
}
