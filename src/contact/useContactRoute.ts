import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { rememberHistoryLanguageChoice, withHistoryLanguageChoice } from '../utils/languageChoice';
import { getOnlineApiBase } from '../utils/onlineApi';
import { isContactFormAvailable } from '../utils/onlineApiConfig';
import {
  EXPLICIT_LANGUAGE_QUERY_PARAM,
  contactPath,
  isContactPathname,
  isFrenchEntryPath,
  isMenuEntryPath,
  menuPathForLanguage,
  normalizeBasePath,
  readExplicitLanguageQuery,
  stripExplicitLanguageQuery,
  type AppLanguage,
} from '../utils/siteRoutes';

const CONTACT_PATH_CHANGED = 'tankwars-contact-path-changed';

function getBasePath(): string {
  return normalizeBasePath(import.meta.env.BASE_URL);
}

function isContactPath(): boolean {
  return isContactPathname(window.location.pathname, getBasePath());
}

function getContactSearch(): string | null {
  return isContactPath() ? window.location.search : null;
}

function subscribeToContactPath(onChange: () => void) {
  window.addEventListener('popstate', onChange);
  window.addEventListener(CONTACT_PATH_CHANGED, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(CONTACT_PATH_CHANGED, onChange);
  };
}

function writeContactPath(path: string, mode: 'pushState' | 'replaceState', contactLang?: AppLanguage) {
  const url = new URL(window.location.href);
  url.pathname = path;
  const currentState: unknown = window.history.state;
  let state = currentState;
  if (contactLang) {
    if (readExplicitLanguageQuery(url.search) !== contactLang) {
      url.searchParams.set(EXPLICIT_LANGUAGE_QUERY_PARAM, contactLang);
    }
    // Au rechargement, le choix de l’entrée passe avant `lng` : les deux doivent concorder.
    state = withHistoryLanguageChoice(state, contactLang);
  } else {
    // Le menu ne verra plus `lng` : l’entrée qui le remplace garde ce choix pour le rechargement.
    const leavingLang = readExplicitLanguageQuery(url.search);
    if (leavingLang) state = withHistoryLanguageChoice(state, leavingLang);
    url.search = stripExplicitLanguageQuery(url.search);
  }
  if (url.href === window.location.href && state === currentState) return true;
  try {
    window.history[mode](state, '', url);
  } catch {
    console.error('[TankWars] Contact history update failed', mode);
    return false;
  }
  window.dispatchEvent(new Event(CONTACT_PATH_CHANGED));
  return true;
}

export function useContactRoute(
  isMenu: boolean,
  hotseatOnly: boolean,
  activeLang: AppLanguage = 'en',
) {
  const contactAvailable = isContactFormAvailable(hotseatOnly, getOnlineApiBase());
  const allowed = isMenu && contactAvailable;
  const contactSearch = useSyncExternalStore(subscribeToContactPath, getContactSearch);
  const showContact = allowed && contactSearch !== null;
  const wasOnContact = useRef(false);
  const [navigationFailed, setNavigationFailed] = useState(false);
  const menuOriginRef = useRef<string | null>(null);
  const previousLangRef = useRef(activeLang);

  if (!allowed && navigationFailed) {
    setNavigationFailed(false);
  }

  useEffect(() => {
    if (previousLangRef.current !== activeLang) {
      previousLangRef.current = activeLang;
      menuOriginRef.current = null;
    }
  }, [activeLang]);

  useEffect(() => {
    if (contactSearch === null) return;
    if (!allowed) {
      const base = getBasePath();
      const target = menuOriginRef.current ?? menuPathForLanguage(activeLang, base);
      if (writeContactPath(target, 'replaceState')) menuOriginRef.current = null;
      return;
    }
    if (readExplicitLanguageQuery(contactSearch) !== activeLang) {
      writeContactPath(window.location.pathname, 'replaceState', activeLang);
    }
  }, [allowed, contactSearch, activeLang]);

  useEffect(() => {
    if (wasOnContact.current && !showContact && isMenu && isMenuEntryPath(window.location.pathname, getBasePath())) {
      rememberHistoryLanguageChoice(activeLang);
    }
    wasOnContact.current = showContact;
  }, [activeLang, isMenu, showContact]);

  useEffect(() => {
    const handlePopState = () => {
      setNavigationFailed(false);
      if (!isContactPath()) menuOriginRef.current = null;
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigate = (open: boolean) => {
    if (isContactPath() === open) {
      setNavigationFailed(false);
      return;
    }
    const base = getBasePath();
    const nextOrigin = open
      ? menuPathForLanguage(isFrenchEntryPath(window.location.pathname, base) ? 'fr' : 'en', base)
      : null;
    const target = open ? contactPath(base) : menuOriginRef.current ?? menuPathForLanguage(activeLang, base);
    const success = writeContactPath(target, 'pushState', open ? activeLang : undefined);
    if (success) menuOriginRef.current = nextOrigin;
    setNavigationFailed(!success);
  };

  return {
    contactAvailable,
    showContact,
    navigationFailed,
    openContact: allowed ? () => navigate(true) : undefined,
    closeContact: () => navigate(false),
  };
}
