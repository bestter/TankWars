import { useEffect } from 'react';
import { Helmet } from 'react-helmet-async';
import { useTranslation } from 'react-i18next';
import type { ParseKeys } from 'i18next';

const OFFICIAL_HOME = 'https://tankwars-game.com/';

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

export function SEO(props: SEOProps) {
  const { t, i18n } = useTranslation();
  const currentLang = (i18n.resolvedLanguage ?? i18n.language)?.toLowerCase().startsWith('fr') ? 'fr' : 'en';
  const mirror = import.meta.env.MODE === 'github-pages';
  const title = t(props.page === 'contact' ? props.titleKey : 'seo_title');
  const homeDescriptionKey = mirror ? 'seo_mirror_description' : 'seo_description';
  const description = t(props.page === 'contact' ? props.descriptionKey : homeDescriptionKey);
  const canonical = mirror || props.page === 'home' ? OFFICIAL_HOME : undefined;
  const robots = mirror ? 'noindex, follow' : props.page === 'contact' ? 'noindex, nofollow' : undefined;

  useEffect(() => {
    // Réutiliser les balises du document initial pour ne pas ajouter de doublons.
    document.title = title;
    syncHeadElement('meta[name="description"]', 'meta', { name: 'description', content: description });
    syncHeadElement('meta[name="robots"]', 'meta', robots ? { name: 'robots', content: robots } : undefined);
    syncHeadElement('link[rel="canonical"]', 'link', canonical ? { rel: 'canonical', href: canonical } : undefined);
  }, [title, description, robots, canonical]);

  return <Helmet><html lang={currentLang} /></Helmet>;
}
