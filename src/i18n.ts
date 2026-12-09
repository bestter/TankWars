// src/i18n.ts
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import en from './locales/en.json';
import fr from './locales/fr.json';
import { isFrenchEntryPath } from './utils/siteRoutes';

export const defaultNS = 'translation';
export const resources = {
  en: { translation: en },
  fr: { translation: fr },
} as const;

export function detectRouteLanguage(pathname: string, base = '/'): 'fr' | undefined {
  return isFrenchEntryPath(pathname, base) ? 'fr' : undefined;
}

function createAppLanguageDetector(base = import.meta.env.BASE_URL): LanguageDetector {
  const detector = new LanguageDetector();
  detector.addDetector({
    name: 'routeFrPath',
    lookup() {
      if (typeof window === 'undefined') return undefined;
      return detectRouteLanguage(window.location.pathname, base);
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
    detection: {
      order: ['routeFrPath', 'navigator', 'localStorage', 'htmlTag'],
      caches: ['localStorage'],
    },
  });

export default i18n;
