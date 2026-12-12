import type { AppLanguage } from './siteRoutes';

export const LANGUAGE_CHOICE_KEY = 'tankwars-language-choice';

function logStorageFailure(action: string, error: unknown): void {
  console.error(`[TankWars] Language choice ${action} failed`, error instanceof DOMException ? error.name : 'Unexpected error');
}

/**
 * Mémorise le choix fait avec le sélecteur, pour cet onglet (`sessionStorage`) et pour l’entrée
 * d’historique courante (`history.state`, sans changer l’adresse ni créer d’entrée). L’entrée
 * reste le repli lorsque le stockage refuse l’écriture : sans elle, le menu retirerait `/fr/`
 * de l’adresse et la langue du navigateur reprendrait le dessus au rechargement.
 */
export function rememberLanguageChoice(lang: AppLanguage): void {
  let storage: Storage | undefined;
  try {
    storage = window.sessionStorage;
    storage.setItem(LANGUAGE_CHOICE_KEY, lang);
  } catch (error) {
    logStorageFailure('save', error);
    // Lu en premier au rechargement, un choix antérieur encore lisible annulerait celui-ci
    // (quota atteint). Un stockage inaccessible n’a, lui, aucun choix à retirer.
    try {
      storage?.removeItem(LANGUAGE_CHOICE_KEY);
    } catch (removeError) {
      logStorageFailure('reset', removeError);
    }
  }
  rememberHistoryLanguageChoice(lang);
}

export function rememberHistoryLanguageChoice(lang: AppLanguage): void {
  const state: unknown = window.history.state;
  const nextState = withHistoryLanguageChoice(state, lang);
  if (nextState === state) return;
  try {
    window.history.replaceState(nextState, '');
  } catch (error) {
    logStorageFailure('history save', error);
  }
}

function isRestoredDocument(): boolean {
  const [entry] = window.performance.getEntriesByType?.('navigation') ?? [];
  const type: unknown = entry && 'type' in entry ? entry.type : undefined;
  return type === 'reload' || type === 'back_forward';
}

/**
 * Le chemin ne change pas en combat ni au lobby : au rechargement, le choix explicite
 * doit donc passer avant l’URL. Une nouvelle navigation l’efface pour que le lien suivi gagne.
 */
export function restoreLanguageChoice(): AppLanguage | undefined {
  try {
    if (!isRestoredDocument()) {
      window.sessionStorage.removeItem(LANGUAGE_CHOICE_KEY);
      return undefined;
    }
    const value = window.sessionStorage.getItem(LANGUAGE_CHOICE_KEY);
    return value === 'en' || value === 'fr' ? value : undefined;
  } catch (error) {
    logStorageFailure('restore', error);
    return undefined;
  }
}

/** Champ de `history.state` qui garde le choix explicite d’une entrée d’historique. */
export const HISTORY_LANGUAGE_CHOICE_FIELD = 'tankwarsLanguage';

function isStateRecord(state: unknown): state is Record<string, unknown> {
  return typeof state === 'object' && state !== null && !Array.isArray(state);
}

/** Lit le choix gardé par cette entrée d’historique (il survit au rechargement et à Précédent/Suivant). */
export function readHistoryLanguageChoice(state: unknown): AppLanguage | undefined {
  if (!isStateRecord(state)) return undefined;
  const value = state[HISTORY_LANGUAGE_CHOICE_FIELD];
  return value === 'en' || value === 'fr' ? value : undefined;
}

/**
 * Retourne l’état d’historique avec le choix explicite, en conservant ses autres champs.
 * Un état qui n’est pas un objet simple appartient à un autre code : il est rendu tel quel.
 */
export function withHistoryLanguageChoice(state: unknown, lang: AppLanguage): unknown {
  if (state === null || state === undefined) return { [HISTORY_LANGUAGE_CHOICE_FIELD]: lang };
  if (!isStateRecord(state)) return state;
  if (state[HISTORY_LANGUAGE_CHOICE_FIELD] === lang) return state;
  return { ...state, [HISTORY_LANGUAGE_CHOICE_FIELD]: lang };
}
