export type AppLanguage = 'en' | 'fr';
export type DocSlug = 'guide' | 'weapons' | 'faq';

const OFFICIAL_ORIGIN = 'https://tankwars-game.com';
const OFFICIAL_ROOT = `${OFFICIAL_ORIGIN}/`;
export const DOC_SLUGS: readonly DocSlug[] = ['guide', 'weapons', 'faq'];
export const EXPLICIT_LANGUAGE_QUERY_PARAM = 'lng';

export function normalizeBasePath(rawBase = '/'): string {
  const trimmed = rawBase.trim();
  if (!trimmed || trimmed === '/') return '/';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

export function resolveAppLanguage(lang: string | undefined): AppLanguage {
  return lang?.toLowerCase().startsWith('fr') ? 'fr' : 'en';
}

function getRelativePathname(pathname: string, rawBase = '/'): string | null {
  if (!pathname.startsWith('/') || pathname.includes('//')) return null;
  const base = normalizeBasePath(rawBase);
  if (base === '/') {
    return pathname.slice(1);
  }
  const baseNoSlash = base.slice(0, -1);
  if (pathname === baseNoSlash) return '';
  if (pathname.startsWith(base)) {
    return pathname.slice(base.length);
  }
  return null;
}

export function isFrenchEntryPath(pathname: string, rawBase = '/'): boolean {
  const relative = getRelativePathname(pathname, rawBase);
  return relative === 'fr' || relative === 'fr/' || relative === 'fr/index.html';
}

export function isMenuEntryPath(pathname: string, rawBase = '/'): boolean {
  const relative = getRelativePathname(pathname, rawBase);
  return relative === '' || relative === 'index.html' || isFrenchEntryPath(pathname, rawBase);
}

export function menuPathForLanguage(lang: AppLanguage, rawBase = '/'): string {
  const base = normalizeBasePath(rawBase);
  return lang === 'fr' ? `${base}fr/` : base;
}

export function explicitMenuPathForLanguage(lang: AppLanguage, rawBase = '/'): string {
  const path = menuPathForLanguage(lang, rawBase);
  return lang === 'en' ? `${path}?${EXPLICIT_LANGUAGE_QUERY_PARAM}=en` : path;
}

export function readExplicitLanguageQuery(search: string): AppLanguage | undefined {
  if (!search) return undefined;
  const values = new URLSearchParams(search).getAll(EXPLICIT_LANGUAGE_QUERY_PARAM);
  if (values.length !== 1) return undefined;
  const raw = values[0]?.trim().toLowerCase();
  return raw === 'en' || raw === 'fr' ? raw : undefined;
}

export function stripExplicitLanguageQuery(search: string): string {
  if (!search || !readExplicitLanguageQuery(search)) return search;
  const params = new URLSearchParams(search);
  params.delete(EXPLICIT_LANGUAGE_QUERY_PARAM);
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

export function docPathForLanguage(slug: DocSlug, lang: AppLanguage, rawBase = '/'): string {
  const base = normalizeBasePath(rawBase);
  return lang === 'fr' ? `${base}fr/${slug}/` : `${base}${slug}/`;
}

export function matchDocRoute(
  pathname: string,
  rawBase = '/',
): { slug: DocSlug; lang: AppLanguage } | null {
  const relative = getRelativePathname(pathname, rawBase);
  if (relative === null) return null;
  let clean = relative;
  if (clean.endsWith('/index.html')) {
    clean = clean.slice(0, -'/index.html'.length);
  } else if (clean === 'index.html') {
    clean = '';
  }
  clean = clean.replace(/\/+$/, '');
  const isFr = clean.startsWith('fr/');
  const lang: AppLanguage = isFr ? 'fr' : 'en';
  const slugCandidate = isFr ? clean.slice(3) : clean;
  if (!(DOC_SLUGS as readonly string[]).includes(slugCandidate)) {
    return null;
  }
  return { slug: slugCandidate as DocSlug, lang };
}

export function contactPath(rawBase = '/'): string {
  return `${normalizeBasePath(rawBase)}contact`;
}

export function isContactPathname(pathname: string, rawBase = '/'): boolean {
  const relative = getRelativePathname(pathname, rawBase);
  return relative === 'contact' || relative === 'contact/' || relative === 'contact/index.html';
}

export function officialHomeUrl(lang: AppLanguage): string {
  return lang === 'fr' ? `${OFFICIAL_ROOT}fr/` : OFFICIAL_ROOT;
}

export function officialDocUrl(slug: DocSlug, lang: AppLanguage): string {
  return lang === 'fr' ? `${OFFICIAL_ROOT}fr/${slug}/` : `${OFFICIAL_ROOT}${slug}/`;
}
