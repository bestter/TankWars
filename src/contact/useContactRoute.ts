import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getOnlineApiBase } from '../utils/onlineApi';
import {
  contactPath,
  isContactPathname,
  isFrenchEntryPath,
  menuPathForLanguage,
  normalizeBasePath,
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
  try {
    window.history[mode](window.history.state, '', `${path}${search}${hash}`);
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

  if (!allowed && navigationFailed) {
    setNavigationFailed(false);
  }

  useEffect(() => {
    if (!allowed && requested) {
      const base = getBasePath();
      const target = menuOriginRef.current ?? menuPathForLanguage(activeLang, base);
      writeContactPath(target, 'replaceState');
    }
  }, [allowed, requested, activeLang]);

  useEffect(() => {
    const clearNavigationError = () => setNavigationFailed(false);
    window.addEventListener('popstate', clearNavigationError);
    return () => window.removeEventListener('popstate', clearNavigationError);
  }, []);

  const navigate = (open: boolean) => {
    if (isContactPath() === open) {
      setNavigationFailed(false);
      return;
    }
    const base = getBasePath();
    if (open) {
      const originLang: AppLanguage = isFrenchEntryPath(window.location.pathname, base) ? 'fr' : 'en';
      menuOriginRef.current = menuPathForLanguage(originLang, base);
      setNavigationFailed(!writeContactPath(contactPath(base), 'pushState'));
      return;
    }
    const target = menuOriginRef.current ?? menuPathForLanguage(activeLang, base);
    setNavigationFailed(!writeContactPath(target, 'pushState'));
  };

  return {
    contactAvailable,
    showContact: allowed && requested,
    navigationFailed,
    openContact: allowed ? () => navigate(true) : undefined,
    closeContact: () => navigate(false),
  };
}
