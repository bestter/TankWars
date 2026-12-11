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
export function alignMenuLanguageEntry(currentLang: AppLanguage, base: string, fragmentSource?: unknown): void {
  const { pathname, search, hash } = window.location;
  // A popstate may already point at Contact before React switches screens.
  if (!isMenuEntryPath(pathname, base)) return;
  const targetPath = menuPathForLanguage(currentLang, base);
  const nextSearch = stripExplicitLanguageQuery(search);
  const state: unknown = window.history.state;
  const keepsChoice = readExplicitLanguageQuery(search) !== undefined
    || readHistoryLanguageChoice(state) !== undefined
    || readHistoryLanguageChoice(fragmentSource) !== undefined;
  const nextState = keepsChoice ? withHistoryLanguageChoice(state ?? fragmentSource, currentLang) : state;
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

/** Une ancre native peut créer une entrée sans état. Seul un changement de fragment
 * du même menu hérite du choix, que le navigateur émette popstate ou hashchange en premier. */
export function syncMenuLanguageUrl(currentLang: AppLanguage, base: string): () => void {
  let previous: { path: string; hash: string; state: unknown } | undefined;
  const align = () => {
    const location = window.location;
    const source = previous && previous.path === location.pathname + location.search && previous.hash !== location.hash
      ? previous.state : undefined;
    alignMenuLanguageEntry(currentLang, base, source);
    previous = { path: location.pathname + location.search, hash: location.hash, state: window.history.state };
  };
  align();
  window.addEventListener('popstate', align);
  window.addEventListener('hashchange', align);
  return () => {
    window.removeEventListener('popstate', align);
    window.removeEventListener('hashchange', align);
  };
}
