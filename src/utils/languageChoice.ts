import type { AppLanguage } from './siteRoutes';

export const LANGUAGE_CHOICE_KEY = 'tankwars-language-choice';

function logStorageFailure(action: string, error: unknown): void {
  console.error(`[TankWars] Language choice ${action} failed`, error instanceof DOMException ? error.name : 'Unexpected error');
}

/** Mémorise le choix fait avec le sélecteur, pour cet onglet seulement. */
export function rememberLanguageChoice(lang: AppLanguage): void {
  try {
    window.sessionStorage.setItem(LANGUAGE_CHOICE_KEY, lang);
  } catch (error) {
    logStorageFailure('save', error);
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
