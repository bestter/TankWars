import { expect } from 'vitest';

export const shareSelector = 'meta[property^="og:" i], meta[name^="og:" i], meta[name^="twitter:" i], meta[property^="twitter:" i]';

export function expectShareCard(
  head: HTMLHeadElement,
  lang: 'en' | 'fr',
  url: string,
  title: string,
  description: string,
) {
  const image = 'https://tankwars-game.com/og-preview.png';
  const alt = lang === 'fr'
    ? "Quatre tanks sur des collines destructibles sous le logo pixelisé de Bestter's TankWars."
    : "Four tanks on destructible hills beneath the pixel art logo of Bestter's TankWars.";
  const expected = {
    'og:type': 'website',
    'og:site_name': "Bestter's TankWars",
    'og:locale': lang === 'fr' ? 'fr_CA' : 'en_US',
    'og:url': url,
    'og:title': title,
    'og:description': description,
    'og:image': image,
    'og:image:width': '1200',
    'og:image:height': '630',
    'og:image:type': 'image/png',
    'og:image:alt': alt,
    'twitter:card': 'summary_large_image',
    'twitter:title': title,
    'twitter:description': description,
    'twitter:image': image,
    'twitter:image:alt': alt,
  };
  const entries = Object.entries(expected);
  expect(head.querySelectorAll(shareSelector)).toHaveLength(entries.length);
  for (const [key, value] of entries) {
    const attr = key.startsWith('og:') ? 'property' : 'name';
    const tags = head.querySelectorAll<HTMLMetaElement>(`meta[${attr}="${key}" i]`);
    expect([...tags].map(tag => tag.content), key).toEqual([value]);
  }
}
