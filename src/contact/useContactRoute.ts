import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getOnlineApiBase } from '../utils/onlineApi';
import {
  contactPath,
  isContactPathname,
  isFrenchEntryPath,
  menuPathForLanguage,
  normalizeBasePath,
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

function subscribeToContactPath(onChange: () => void) {
  window.addEventListener('popstate', onChange);
  window.addEventListener(CONTACT_PATH_CHANGED, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(CONTACT_PATH_CHANGED, onChange);
  };
}

function writeContactPath(path: string, mode: 'pushState' | 'replaceState') {
  const { search, hash } = window.location;
  const nextSearch = stripExplicitLanguageQuery(search);
  try {
    window.history[mode](window.history.state, '', `${path}${nextSearch}${hash}`);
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
  const contactAvailable = !hotseatOnly && Boolean(getOnlineApiBase());
  const allowed = isMenu && contactAvailable;
  const requested = useSyncExternalStore(subscribeToContactPath, isContactPath);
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
    if (!allowed && requested) {
      const base = getBasePath();
      const target = menuOriginRef.current ?? menuPathForLanguage(activeLang, base);
      if (writeContactPath(target, 'replaceState')) menuOriginRef.current = null;
      return;
    }
    if (allowed && requested) {
      const { pathname, search, hash } = window.location;
      const nextSearch = stripExplicitLanguageQuery(search);
      if (nextSearch === search) return;
      try {
        window.history.replaceState(window.history.state, '', `${pathname}${nextSearch}${hash}`);
      } catch {
        console.error('[TankWars] Contact language query cleanup failed');
      }
    }
  }, [allowed, requested, activeLang]);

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
    const success = writeContactPath(target, 'pushState');
    if (success) menuOriginRef.current = nextOrigin;
    setNavigationFailed(!success);
  };

  return {
    contactAvailable,
    showContact: allowed && requested,
    navigationFailed,
    openContact: allowed ? () => navigate(true) : undefined,
    closeContact: () => navigate(false),
  };
}
