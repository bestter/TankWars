import en from '../locales/en.json' with { type: 'json' };
import fr from '../locales/fr.json' with { type: 'json' };
import { officialHomeUrl, type AppLanguage } from '../utils/siteRoutes.ts';

export const REPO_URL = 'https://github.com/bestter/TankWars';
export const GAME_NAME = "Bestter's TankWars";
const PREVIEW_URL = `${officialHomeUrl('en')}og-preview.png`;
const GAME_ID = `${officialHomeUrl('en')}#game`;

export const HOME_SCHEMA_ID = 'tankwars-home-schema';

export interface ShareCard {
  readonly url: string;
  readonly title: string;
  readonly description: string;
  readonly lang: AppLanguage;
}

export function shareCardTags({ url, title, description, lang }: ShareCard):
  ReadonlyArray<readonly [attribute: 'name' | 'property', key: string, content: string]> {
  const imageAlt = lang === 'fr'
    ? 'Quatre tanks sur des collines destructibles sous le logo pixelisé de Bestter’s TankWars.'
    : "Four tanks on destructible hills beneath the pixel art logo of Bestter's TankWars.";
  return [
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', GAME_NAME],
    ['property', 'og:locale', lang === 'fr' ? 'fr_CA' : 'en_US'],
    ['property', 'og:url', url],
    ['property', 'og:title', title],
    ['property', 'og:description', description],
    ['property', 'og:image', PREVIEW_URL],
    ['property', 'og:image:width', '1200'],
    ['property', 'og:image:height', '630'],
    ['property', 'og:image:type', 'image/png'],
    ['property', 'og:image:alt', imageAlt],
    ['name', 'twitter:card', 'summary_large_image'],
    ['name', 'twitter:title', title],
    ['name', 'twitter:description', description],
    ['name', 'twitter:image', PREVIEW_URL],
    ['name', 'twitter:image:alt', imageAlt],
  ];
}

interface HomePageContent {
  readonly seoTitle: string;
  readonly seoDescription: string;
  readonly seoMirrorDescription: string;
}

export function getHomeContent(lang: AppLanguage): HomePageContent {
  const locale = lang === 'fr' ? fr : en;
  return {
    seoTitle: locale.seo_title,
    seoDescription: locale.seo_description,
    seoMirrorDescription: locale.seo_mirror_description,
  };
}

export function buildHomeStructuredData(
  lang: AppLanguage,
  softwareVersion: string,
): Record<string, unknown> {
  const home = getHomeContent(lang);
  const url = officialHomeUrl(lang);
  const french = lang === 'fr';
  const videoGameNode = {
    '@type': ['VideoGame', 'WebApplication'],
    '@id': GAME_ID,
    url,
    name: GAME_NAME,
    alternateName: 'TankWars',
    description: home.seoDescription,
    applicationCategory: 'GameApplication',
    operatingSystem: french ? 'Tout système (navigateur Web)' : 'Any (Web Browser)',
    browserRequirements: french ? 'JavaScript est requis pour jouer.' : 'JavaScript is required to play.',
    gamePlatform: french ? ['Navigateur Web', 'Ordinateur', 'Mobile'] : ['Web browser', 'Desktop', 'Mobile'],
    genre: french
      ? ['Jeu d’artillerie', 'Stratégie au tour par tour', 'Arcade rétro']
      : ['Artillery game', 'Turn-based strategy', 'Retro arcade'],
    playMode: [
      { '@id': 'https://schema.org/SinglePlayer' },
      { '@id': 'https://schema.org/MultiPlayer' },
    ],
    numberOfPlayers: {
      '@type': 'QuantitativeValue',
      minValue: 2,
      maxValue: 4,
      unitText: french ? 'emplacements humains ou IA' : 'human or AI player slots',
    },
    inLanguage: french ? 'fr' : ['en', 'fr'],
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    softwareVersion,
    license: 'https://opensource.org/licenses/MIT',
    image: PREVIEW_URL,
    author: { '@type': 'Person', name: 'Martin Labelle', url: 'https://github.com/bestter' },
    sameAs: [REPO_URL],
  };

  return {
    '@context': 'https://schema.org',
    '@graph': [
      videoGameNode,
      {
        '@type': 'SoftwareSourceCode',
        codeRepository: { '@id': REPO_URL },
        targetProduct: { '@id': GAME_ID },
      },
    ],
  };
}
