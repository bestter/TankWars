// src/i18n.ts
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import en from './locales/en.json';
import fr from './locales/fr.json';
import {
  isFrenchEntryPath,
  readExplicitLanguageQuery,
  type AppLanguage,
} from './utils/siteRoutes';
import { restoreLanguageChoice } from './utils/languageChoice';

export const defaultNS = 'translation';
export const resources = {
  en: { translation: en },
  fr: { translation: fr },
} as const;

export const APP_I18N_DETECTION = {
  order: ['restoredChoice', 'routeFrPath', 'explicitLanguageQuery', 'navigator', 'localStorage', 'htmlTag'],
  caches: ['localStorage'],
};

export function detectRouteLanguage(
  pathname: string,
  base = '/',
  search = '',
): AppLanguage | undefined {
  if (isFrenchEntryPath(pathname, base)) {
    return 'fr';
  }
  return readExplicitLanguageQuery(search);
}

export function createAppLanguageDetector(base = import.meta.env.BASE_URL): LanguageDetector {
  const detector = new LanguageDetector();
  detector.addDetector({
    name: 'restoredChoice',
    lookup() {
      if (typeof window === 'undefined') return undefined;
      return restoreLanguageChoice();
    },
  });
  detector.addDetector({
    name: 'routeFrPath',
    lookup() {
      if (typeof window === 'undefined') return undefined;
      return isFrenchEntryPath(window.location.pathname, base) ? 'fr' : undefined;
    },
  });
  detector.addDetector({
    name: 'explicitLanguageQuery',
    lookup() {
      if (typeof window === 'undefined') return undefined;
      return readExplicitLanguageQuery(window.location.search);
    },
  });
  return detector;
}

i18n
  .use(createAppLanguageDetector())
  .use(initReactI18next)
  .init({
    resources,
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false, // React protège déjà contre les attaques XSS
    },
    detection: APP_I18N_DETECTION,
  });

export default i18n;
