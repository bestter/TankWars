import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { ParseKeys } from 'i18next';
import { version } from '../../package.json';
import { officialHomeUrl, resolveAppLanguage, type AppLanguage } from '../utils/siteRoutes';
import { buildHomeStructuredData, getHomeContent, HOME_SCHEMA_ID, shareCardTags } from '../staticSite/homeMetadata';

type SEOProps =
  | { page: 'home' }
  | { page: 'contact'; titleKey: ParseKeys; descriptionKey: ParseKeys };

function syncHeadElement(
  selector: string,
  tag: 'meta' | 'link',
  attributes?: Record<string, string>,
) {
  const [existing, ...duplicates] = document.head.querySelectorAll(selector);
  duplicates.forEach(element => element.remove());
  if (!attributes) {
    existing?.remove();
    return;
  }

  const element = existing ?? document.createElement(tag);
  for (const [attribute, value] of Object.entries(attributes)) {
    element.setAttribute(attribute, value);
  }
  if (!existing) document.head.append(element);
}

function syncAlternateHreflangs(includeAlternates: boolean) {
  const entries: ReadonlyArray<readonly [string, string]> = includeAlternates
    ? [
        ['en', officialHomeUrl('en')],
        ['fr', officialHomeUrl('fr')],
        ['x-default', officialHomeUrl('en')],
      ]
    : [];

  for (const [hreflang, href] of entries) {
    syncHeadElement(`link[rel~="alternate" i][hreflang="${hreflang}" i]`, 'link', {
      rel: 'alternate',
      hreflang,
      href,
    });
  }

  const allowed = new Set(entries.map(([lang]) => lang));
  document.head.querySelectorAll('link[rel~="alternate" i][hreflang]').forEach((element) => {
    const lang = element.getAttribute('hreflang')?.toLowerCase() ?? '';
    if (!allowed.has(lang)) {
      element.remove();
    }
  });
}

function syncHomeSchema(lang: AppLanguage, enabled: boolean) {
  const existing = document.head.querySelector<HTMLScriptElement>(`script#${HOME_SCHEMA_ID}`);
  if (!enabled) {
    existing?.remove();
    return;
  }
  const script = existing ?? document.createElement('script');
  script.id = HOME_SCHEMA_ID;
  script.type = 'application/ld+json';
  script.textContent = JSON.stringify(buildHomeStructuredData(lang, version));
  if (!existing) document.head.append(script);
}

export function SEO(props: SEOProps) {
  const { t, i18n } = useTranslation();
  const currentLang = resolveAppLanguage(i18n?.resolvedLanguage ?? i18n?.language);
  const mirror = import.meta.env.MODE === 'github-pages';
  const title = t(props.page === 'contact' ? props.titleKey : 'seo_title');
  const homeDescriptionKey = mirror ? 'seo_mirror_description' : 'seo_description';
  const description = t(props.page === 'contact' ? props.descriptionKey : homeDescriptionKey);
  const canonical = mirror
    ? (props.page === 'home' ? officialHomeUrl(currentLang) : officialHomeUrl('en'))
    : props.page === 'home'
      ? officialHomeUrl(currentLang)
      : undefined;
  const robots = mirror ? 'noindex, follow' : props.page === 'contact' ? 'noindex, nofollow' : undefined;
  const includeAlternates = !mirror && props.page === 'home';
  const home = props.page === 'home';

  useEffect(() => {
    // Réutiliser les balises du document initial pour ne pas ajouter de doublons.
    document.documentElement.lang = currentLang;
    document.title = title;
    syncHeadElement('meta[name="description" i]', 'meta', { name: 'description', content: description });
    syncHeadElement('meta[name="robots" i]', 'meta', robots ? { name: 'robots', content: robots } : undefined);
    syncHeadElement('link[rel~="canonical" i]', 'link', canonical ? { rel: 'canonical', href: canonical } : undefined);
    syncAlternateHreflangs(includeAlternates);
    const tags = shareCardTags({
      url: officialHomeUrl(currentLang),
      title,
      description,
      imageAlt: getHomeContent(currentLang).imageAlt,
    });
    for (const [attr, key, content] of tags) {
      syncHeadElement(`meta[${attr}="${key}" i]`, 'meta', home ? { [attr]: key, content } : undefined);
    }
    syncHomeSchema(currentLang, home && !mirror);
  }, [currentLang, title, description, robots, canonical, includeAlternates, home, mirror]);

  return null;
}
