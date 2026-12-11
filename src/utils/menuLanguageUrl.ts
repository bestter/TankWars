import { readHistoryLanguageChoice, withHistoryLanguageChoice } from './languageChoice';
import {
  type AppLanguage,
  isMenuEntryPath,
  menuPathForLanguage,
  readExplicitLanguageQuery,
  stripExplicitLanguageQuery,
} from './siteRoutes';

/**
 * Aligne l’entrée d’historique du menu visible sur la langue active : chemin `/` ou `/fr/`,
 * sans `?lng=`. Le choix porté par `?lng=` est déplacé dans `history.state` pour que le
 * rechargement de l’URL nettoyée garde la même langue; une visite indépendante de `/`
 * crée une nouvelle entrée, sans ce champ, et suit donc la préférence du navigateur.
 */
export function alignMenuLanguageEntry(currentLang: AppLanguage, base: string): void {
  const { pathname, search, hash } = window.location;
  // A popstate may already point at Contact before React switches screens.
  if (!isMenuEntryPath(pathname, base)) return;
  const targetPath = menuPathForLanguage(currentLang, base);
  const nextSearch = stripExplicitLanguageQuery(search);
  const state: unknown = window.history.state;
  const keepsChoice = readExplicitLanguageQuery(search) !== undefined || readHistoryLanguageChoice(state) !== undefined;
  const nextState = keepsChoice ? withHistoryLanguageChoice(state, currentLang) : state;
  if (pathname === targetPath && search === nextSearch && nextState === state) return;
  try {
    window.history.replaceState(nextState, '', `${targetPath}${nextSearch}${hash}`);
  } catch (error) {
    // Le message du navigateur peut contenir l’URL complète, y compris une invitation.
    const reason = error instanceof DOMException && (error.name === 'SecurityError' || error.name === 'DataCloneError')
      ? error.name : 'Unexpected error';
    console.error('[TankWars] Menu language history update failed', reason);
  }
}
