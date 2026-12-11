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
    reportHistoryFailure('[TankWars] Menu language history update failed', error);
  }
}

function reportHistoryFailure(message: string, error: unknown): void {
  // Le message du navigateur peut contenir l’URL complète, y compris une invitation.
  const reason = error instanceof DOMException && (error.name === 'SecurityError' || error.name === 'DataCloneError')
    ? error.name : 'Unexpected error';
  console.error(message, reason);
}

/**
 * Hors du menu (lobby, combat, Contact), seule l’entrée créée par une ancre native reçoit le
 * choix de l’entrée précédente; l’adresse reste exactement celle que le navigateur affiche.
 */
function keepFragmentLanguageChoice(currentLang: AppLanguage, fragmentSource: unknown): void {
  if (readHistoryLanguageChoice(fragmentSource) === undefined) return;
  const state: unknown = window.history.state;
  const nextState = withHistoryLanguageChoice(state ?? fragmentSource, currentLang);
  if (nextState === state) return;
  try {
    window.history.replaceState(nextState, '');
  } catch (error) {
    reportHistoryFailure('[TankWars] Fragment language history update failed', error);
  }
}

/**
 * Une ancre native (lien d’évitement) crée une entrée sans état, sur tous les écrans. Seul un
 * changement de fragment de la même adresse hérite du choix, que le navigateur émette popstate
 * ou hashchange en premier. Le chemin `/` ou `/fr/` n’est aligné que sur le menu visible.
 */
export function syncLanguageHistory(currentLang: AppLanguage, base: string, menuVisible: boolean): () => void {
  let previous: { path: string; hash: string; state: unknown } | undefined;
  const align = () => {
    const location = window.location;
    const source = previous && previous.path === location.pathname + location.search && previous.hash !== location.hash
      ? previous.state : undefined;
    if (menuVisible) alignMenuLanguageEntry(currentLang, base, source);
    else keepFragmentLanguageChoice(currentLang, source);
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
