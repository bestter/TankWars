import en from '../locales/en.json' with { type: 'json' };
import fr from '../locales/fr.json' with { type: 'json' };
import {
  DOC_SLUGS,
  EXPLICIT_LANGUAGE_QUERY_PARAM,
  docPathForLanguage,
  explicitMenuPathForLanguage,
  menuPathForLanguage,
  normalizeBasePath,
  officialDocUrl,
  officialHomeUrl,
  type AppLanguage,
  type DocSlug,
} from '../utils/siteRoutes.ts';
import {
  GAME_VERSION,
  buildFaqStructuredData,
  buildGuideStructuredData,
  buildWeaponsStructuredData,
  getFaqContent,
  getGuideContent,
  getWeaponsContent,
} from './content.ts';
import {
  buildHomeStructuredData, GAME_NAME, getHomeContent,
  HOME_SCHEMA_ID, REPO_URL, type ShareCard, shareCardTags,
} from './homeMetadata.ts';

const DOCS_CSP_META =
  "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self'; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com https://static.cloudflareinsights.com; font-src 'self' data:; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none';";

interface BuildRenderOptions {
  readonly base: string;
  readonly isMirror: boolean;
  readonly hotseatOnly?: boolean;
  /**
   * True only when this build's client will open its own contact form (see
   * `isContactFormAvailable`). Otherwise doc pages link to the official form,
   * because the local `/contact/` route would send readers back to the menu.
   */
  readonly localContactForm?: boolean;
  readonly registerSw?: boolean;
}

function htmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function jsonLdScript(schema: Record<string, unknown>, id?: string): string {
  // A JSON data block, not inline JavaScript. Prevent a literal closing tag in its data.
  // Keep the double backslash: '\u003c' alone is just '<' and would escape nothing.
  return `<script type="application/ld+json"${id ? ` id="${htmlText(id)}"` : ''}>${JSON.stringify(schema).replace(/</g, '\\u003c')}</script>`;
}

function replaceHtmlSlot(
  html: string,
  slot: 'page-metadata' | 'page-content',
  render: (source: string) => string,
): string {
  const pattern = new RegExp(`<!-- ${slot}:start -->([\\s\\S]*?)<!-- ${slot}:end -->`, 'g');
  if ([...html.matchAll(pattern)].length !== 1) {
    throw new Error(`Expected one ${slot} slot in index.html`);
  }
  return html.replace(pattern, (_match: string, source: string) => render(source.trimEnd()));
}

function renderAlternateLinks(enUrl: string, frUrl: string): string[] {
  return [
    `<link rel="alternate" hreflang="en" href="${htmlText(enUrl)}" />`,
    `<link rel="alternate" hreflang="fr" href="${htmlText(frUrl)}" />`,
    `<link rel="alternate" hreflang="x-default" href="${htmlText(enUrl)}" />`,
  ];
}

function renderShareCards(params: ShareCard): string[] {
  return shareCardTags(params).map(([attr, key, value]) =>
    `<meta ${attr}="${key}" content="${htmlText(value)}" />`);
}

function renderHomeMetadata(lang: AppLanguage, isMirror: boolean): string {
  const content = getHomeContent(lang);
  const canonical = officialHomeUrl(lang);
  const description = isMirror ? content.seoMirrorDescription : content.seoDescription;
  const tags: string[] = [
    `<title>${htmlText(content.seoTitle)}</title>`,
    `<meta name="description" content="${htmlText(description)}" />`,
  ];

  if (isMirror) {
    tags.push(`<meta name="robots" content="noindex, follow" />`);
    tags.push(`<link rel="canonical" href="${htmlText(canonical)}" />`);
  } else {
    tags.push(`<link rel="canonical" href="${htmlText(canonical)}" />`);
    tags.push(...renderAlternateLinks(officialHomeUrl('en'), officialHomeUrl('fr')));
  }

  tags.push(
    ...renderShareCards({
      url: canonical,
      title: content.seoTitle,
      description,
      lang,
    }),
  );

  if (!isMirror) {
    tags.push(jsonLdScript(buildHomeStructuredData(lang, GAME_VERSION), HOME_SCHEMA_ID));
  }

  return tags.map((tag) => `\n    ${tag}`).join('');
}

function renderHomeDocsLinks(lang: AppLanguage, base: string): string {
  const guideHref = docPathForLanguage('guide', lang, base);
  const weaponsHref = docPathForLanguage('weapons', lang, base);
  const faqHref = docPathForLanguage('faq', lang, base);
  const otherLang: AppLanguage = lang === 'fr' ? 'en' : 'fr';
  const otherHref = explicitMenuPathForLanguage(otherLang, base);
  const separator = '<span aria-hidden="true">·</span>';

  if (lang === 'fr') {
    return `<nav aria-label="${htmlText(fr.menu_docs_nav_label)}"><a href="${htmlText(guideHref)}">${htmlText(fr.doc_nav_guide)}</a> ${separator} <a href="${htmlText(weaponsHref)}">${htmlText(fr.doc_nav_weapons)}</a> ${separator} <a href="${htmlText(faqHref)}">${htmlText(fr.doc_nav_faq)}</a> ${separator} <a href="${htmlText(otherHref)}" hreflang="en" lang="en">English</a></nav>`;
  }

  return `<nav aria-label="${htmlText(en.menu_docs_nav_label)}"><a href="${htmlText(guideHref)}">${htmlText(en.doc_nav_guide)}</a> ${separator} <a href="${htmlText(weaponsHref)}">${htmlText(en.doc_nav_weapons)}</a> ${separator} <a href="${htmlText(faqHref)}">${htmlText(en.doc_nav_faq)}</a> ${separator} <a href="${htmlText(otherHref)}" hreflang="fr" lang="fr">Français</a></nav>`;
}

function renderHomeMain(lang: AppLanguage, rawBase: string, isMirror: boolean): string {
  const base = normalizeBasePath(rawBase);
  const docsLinks = renderHomeDocsLinks(lang, base);

  if (isMirror) {
    if (lang === 'fr') {
      return `\n      <main class="static-document">
        <h1>${htmlText(GAME_NAME)}</h1>
        <p>Jouez en local sur ce miroir en partageant un appareil entre amis ou contre l’IA.</p>
        <p>Visitez <a href="${htmlText(officialHomeUrl('fr'))}">le site officiel TankWars</a> pour jouer en ligne sur invitation.</p>
        ${docsLinks}
        <p><a href="${REPO_URL}#controls">Lire les commandes et les règles de TankWars</a></p>
        <p>JavaScript est requis pour jouer.</p>
      </main>`;
    }

    return `\n      <main class="static-document">
        <h1>${htmlText(GAME_NAME)}</h1>
        <p>Play locally on this mirror, sharing one device with friends or playing against AI.</p>
        <p>Visit <a href="${htmlText(officialHomeUrl('en'))}">the official TankWars site</a> to play online by invitation.</p>
        ${docsLinks}
        <p><a href="${REPO_URL}#controls">Read the TankWars controls and rules</a></p>
        <p>JavaScript is required to play.</p>
      </main>`;
  }

  if (lang === 'fr') {
    return `\n      <main class="static-document">
        <h1>${htmlText(GAME_NAME)}</h1>
        <p>Un jeu d’artillerie gratuit au tour par tour avec terrain destructible. Aucun compte n’est requis. Jouez en français ou en anglais sur ordinateur ou mobile, ou installez-le comme application Web progressive (PWA). Le jeu est libre sous licence MIT.</p>
        <p>Chaque partie compte deux à quatre emplacements pour des joueurs humains ou IA. Jouez en solo contre l’IA, partagez un appareil entre amis ou rejoignez une salle en ligne sur invitation.</p>
        <p>Les huit armes sont Missile, Grenade, Bombe à fragmentation, Foret, Balle, Bulldozer, Mini-Nuke et Bombe thermonucléaire. Le terrain comprend DIRT, ROCK et SOFT. Seules Mini-Nuke et Bombe thermonucléaire peuvent creuser la roche.</p>
        <p>Le jeu offre quatre profils d’IA (Simple, OK, Sniper et Expert) et un Conseiller de tir.</p>
        ${docsLinks}
        <p><a href="${REPO_URL}#controls">Lire les commandes et les règles de TankWars</a></p>
        <p>JavaScript est requis pour jouer.</p>
      </main>`;
  }

  return `\n      <main class="static-document">
        <h1>${htmlText(GAME_NAME)}</h1>
        <p>A free, turn-based artillery game with destructible terrain. No account is required. Play in English or French on desktop or mobile, or install it as a progressive web app (PWA). The game is open source under the MIT license.</p>
        <p>Each match has two to four slots for human or AI players. Play solo against AI, share one device with friends, or join an online room by invitation.</p>
        <p>The eight weapons are Missile, Grenade, Cluster Bomb, Driller, Bullet, Bulldozer, Baby Nuke, and Thermonuclear Bomb. Terrain includes DIRT, ROCK, and SOFT. Only Baby Nuke and Thermonuclear Bomb can dig through rock.</p>
        <p>The game offers four AI profiles (Simple, OK, Sniper, and Expert) and a Shot Advisor.</p>
        ${docsLinks}
        <p><a href="${REPO_URL}#controls">Read the TankWars controls and rules</a></p>
        <p>JavaScript is required to play.</p>
      </main>`;
}

export function renderHomeDocument(
  shellHtml: string,
  lang: AppLanguage,
  options: BuildRenderOptions,
): string {
  const htmlLangPattern = /(<html\b[^>]*\slang=")[^"]*(")/i;
  if (!htmlLangPattern.test(shellHtml)) {
    throw new Error('Expected <html lang="..."> in index.html');
  }
  const withLang = shellHtml.replace(htmlLangPattern, `$1${lang}$2`);
  return replaceHtmlSlot(
    replaceHtmlSlot(withLang, 'page-metadata', () => renderHomeMetadata(lang, options.isMirror)),
    'page-content',
    () => renderHomeMain(lang, options.base, options.isMirror),
  );
}

export function renderContactDocument(
  shellHtml: string,
  options: BuildRenderOptions,
): string {
  const base = normalizeBasePath(options.base);
  const robots = options.isMirror ? 'noindex, follow' : 'noindex, nofollow';
  const canonical = options.isMirror ? officialHomeUrl('en') : undefined;
  const metaTags = [
    `<title>${htmlText(en.contact_seo_title)}</title>`,
    `<meta name="description" content="${htmlText(en.contact_description)}" />`,
    `<meta name="robots" content="${htmlText(robots)}" />`,
    ...(canonical ? [`<link rel="canonical" href="${htmlText(canonical)}" />`] : []),
  ]
    .map((tag) => `\n    ${tag}`)
    .join('');

  const content = options.isMirror
    ? `\n      <main class="static-document">
        <h1>${htmlText(`Contact ${GAME_NAME}`)}</h1>
        <p>The contact form is on the official site. <a href="${htmlText(`${officialHomeUrl('en')}contact/`)}">Open the official contact page</a>.</p>
      </main>`
    : `\n      <main class="static-document">
        <h1>${htmlText(`Contact ${GAME_NAME}`)}</h1>
        <p>${htmlText(en.contact_description)}</p>
        <p>JavaScript is required to use the contact form.</p>
        <p><a href="${htmlText(base)}">Back to the game</a></p>
      </main>`;

  return replaceHtmlSlot(
    replaceHtmlSlot(shellHtml, 'page-metadata', () => metaTags),
    'page-content',
    () => content,
  );
}

function renderSharedDocHead(params: {
  readonly base: string;
  readonly title: string;
  readonly description: string;
  readonly robots?: string;
  readonly canonical?: string;
  readonly alternates?: readonly string[];
  readonly shareCards?: readonly string[];
  readonly structuredData?: Record<string, unknown>;
  readonly registerSw?: boolean;
}): string {
  const tags: string[] = [
    `<meta charset="UTF-8" />`,
    `<meta name="color-scheme" content="dark" />`,
    `<meta name="theme-color" content="#000000" />`,
    `<link rel="icon" type="image/svg+xml" href="${htmlText(`${params.base}favicon.svg`)}" />`,
    `<link rel="icon" type="image/png" sizes="32x32" href="${htmlText(`${params.base}favicon-32.png`)}" />`,
    `<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />`,
    `<meta name="referrer" content="strict-origin-when-cross-origin" />`,
    `<meta http-equiv="Content-Security-Policy" content="${htmlText(DOCS_CSP_META)}" />`,
    `<link rel="manifest" href="${htmlText(`${params.base}manifest.json`)}" />`,
    `<meta name="mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />`,
    `<meta name="apple-mobile-web-app-title" content="TankWars" />`,
    `<link rel="apple-touch-icon" href="${htmlText(`${params.base}apple-touch-icon.png`)}" sizes="180x180" />`,
    `<link rel="stylesheet" href="${htmlText(`${params.base}docs.css`)}" />`,
    `<title>${htmlText(params.title)}</title>`,
    `<meta name="description" content="${htmlText(params.description)}" />`,
    ...(params.robots ? [`<meta name="robots" content="${htmlText(params.robots)}" />`] : []),
    ...(params.canonical ? [`<link rel="canonical" href="${htmlText(params.canonical)}" />`] : []),
    ...(params.alternates ?? []),
    ...(params.shareCards ?? []),
    ...(params.structuredData ? [jsonLdScript(params.structuredData)] : []),
    ...(params.registerSw ? [`<script defer src="${htmlText(`${params.base}sw-register.js`)}"></script>`] : []),
  ];

  return tags.map((tag) => `    ${tag}`).join('\n');
}

// Compromis UX/SEO assumé : les liens internes des guides anglais utilisent ?lng=en
// pour préserver la langue choisie même si fr est stocké dans localStorage (consolidé vers / par rel="canonical").
function renderDocBodyHeader(slug: DocSlug, lang: AppLanguage, base: string): string {
  const homeHref = explicitMenuPathForLanguage(lang, base);
  const guideHref = docPathForLanguage('guide', lang, base);
  const weaponsHref = docPathForLanguage('weapons', lang, base);
  const faqHref = docPathForLanguage('faq', lang, base);
  const otherLang: AppLanguage = lang === 'fr' ? 'en' : 'fr';
  const otherHref = docPathForLanguage(slug, otherLang, base);
  const playLabel = lang === 'fr' ? 'Jouer' : 'Play';
  const skipLabel = lang === 'fr' ? fr.skip_to_content : en.skip_to_content;
  const navLabel = lang === 'fr' ? 'Principal' : 'Primary';
  const switchLabel = lang === 'fr' ? 'English' : 'Français';
  const locale = lang === 'fr' ? fr : en;

  const currentAttr = (target: DocSlug) => (target === slug ? ' aria-current="page"' : '');

  return `    <div class="doc-shell">
      <a class="skip-link visually-hidden" href="#main-content">${htmlText(skipLabel)}</a>
      <header class="doc-header">
        <a class="doc-brand" href="${htmlText(homeHref)}">${htmlText(GAME_NAME)}</a>
        <nav class="doc-header-nav" aria-label="${htmlText(navLabel)}">
          <ul class="doc-nav-list">
            <li><a class="doc-nav-link doc-nav-link--play" href="${htmlText(homeHref)}">${htmlText(playLabel)}</a></li>
            <li><a class="doc-nav-link" href="${htmlText(guideHref)}"${currentAttr('guide')}>${htmlText(locale.doc_nav_guide)}</a></li>
            <li><a class="doc-nav-link" href="${htmlText(weaponsHref)}"${currentAttr('weapons')}>${htmlText(locale.doc_nav_weapons)}</a></li>
            <li><a class="doc-nav-link" href="${htmlText(faqHref)}"${currentAttr('faq')}>${htmlText(locale.doc_nav_faq)}</a></li>
          </ul>
          <a class="doc-lang-link" href="${htmlText(otherHref)}" hreflang="${otherLang}" lang="${otherLang}">${htmlText(switchLabel)}</a>
        </nav>
      </header>`;
}

function renderDocBreadcrumb(lang: AppLanguage, pageLabel: string, base: string): string {
  const homeHref = explicitMenuPathForLanguage(lang, base);
  const homeLabel = lang === 'fr' ? 'Accueil' : 'Home';
  const ariaLabel = lang === 'fr' ? 'Fil d’Ariane' : 'Breadcrumb';
  return `<nav class="doc-breadcrumb" aria-label="${htmlText(ariaLabel)}">
          <ol class="doc-breadcrumb-list">
            <li><a href="${htmlText(homeHref)}">${htmlText(homeLabel)}</a></li>
            <li><span aria-current="page">${htmlText(pageLabel)}</span></li>
          </ol>
        </nav>`;
}

function renderDocFooter(lang: AppLanguage, base: string, useLocalContact: boolean): string {
  const homeHref = explicitMenuPathForLanguage(lang, base);
  const contactBase = useLocalContact ? base : officialHomeUrl('en');
  const contactHref = `${contactBase}contact/?${EXPLICIT_LANGUAGE_QUERY_PARAM}=${lang}`;
  const playText = lang === 'fr' ? 'Jouer maintenant' : 'Play now';
  const sourceText = lang === 'fr' ? 'Code source (GitHub)' : 'Source code (GitHub)';
  const contactText = lang === 'fr' ? fr.contact_title : en.contact_title;
  const legal = lang === 'fr' ? fr.legal_footer : en.legal_footer;

  return `      <footer class="doc-footer">
        <span>${htmlText(legal)} <span aria-hidden="true">·</span> v${htmlText(GAME_VERSION)}</span>
        <span>
          <a href="${htmlText(homeHref)}">${htmlText(playText)}</a> <span aria-hidden="true">·</span>
          <a href="${htmlText(REPO_URL)}">${htmlText(sourceText)}</a> <span aria-hidden="true">·</span>
          <a href="${htmlText(contactHref)}">${htmlText(contactText)}</a>
        </span>
      </footer>
    </div>`;
}

function renderDocCtaRow(slug: DocSlug, lang: AppLanguage, base: string): string {
  const playHref = explicitMenuPathForLanguage(lang, base);
  const playLabel = lang === 'fr' ? 'Lancer une partie' : 'Start playing';
  const otherDocs: DocSlug[] = DOC_SLUGS.filter((item) => item !== slug);
  const locale = lang === 'fr' ? fr : en;
  const labels: Record<DocSlug, string> = {
    guide: locale.doc_nav_guide,
    weapons: locale.doc_nav_weapons,
    faq: locale.doc_nav_faq,
  };
  return `<div class="doc-cta-row">
          <a class="doc-cta" href="${htmlText(playHref)}">${htmlText(playLabel)}</a>
          ${otherDocs.map((other) => `<a class="doc-nav-link" href="${htmlText(docPathForLanguage(other, lang, base))}">${htmlText(labels[other])}</a>`).join('\n          ')}
        </div>`;
}

function renderGuideBody(lang: AppLanguage, base: string): string {
  const content = getGuideContent(lang);
  const onlineHref = new URL(explicitMenuPathForLanguage(lang), officialHomeUrl('en')).href;
  const steps = content.steps.map((step) => {
    const link = step.onlinePlayLabel ? ` <a href="${htmlText(onlineHref)}">${htmlText(step.onlinePlayLabel)}</a>` : '';
    return `            <li><strong>${htmlText(step.name)}.</strong> ${htmlText(step.text)}${link}</li>`;
  });
  const pageLabel = lang === 'fr' ? fr.doc_nav_guide : en.doc_nav_guide;
  return `      <main id="main-content" tabindex="-1" class="doc-main">
        ${renderDocBreadcrumb(lang, pageLabel, base)}
        <h1>${htmlText(content.heading)}</h1>
        <p class="doc-lead">${htmlText(content.lead)}</p>
        <section>
          <h2>${htmlText(content.stepsHeading)}</h2>
          <ol class="doc-steps">
${steps.join('\n')}
          </ol>
        </section>
${content.sections.map((section) => `        <section>
          <h2>${htmlText(section.title)}</h2>
${section.paragraphs.map((p) => `          <p>${htmlText(p)}</p>`).join('\n')}${section.bullets ? `\n          <ul>\n${section.bullets.map((b) => `            <li>${htmlText(b)}</li>`).join('\n')}\n          </ul>` : ''}
        </section>`).join('\n')}
        ${renderDocCtaRow('guide', lang, base)}
      </main>`;
}

function renderWeaponsBody(lang: AppLanguage, base: string): string {
  const content = getWeaponsContent(lang);
  const pageLabel = lang === 'fr' ? fr.doc_nav_weapons : en.doc_nav_weapons;
  const captionId = 'weapons-table-caption';
  return `      <main id="main-content" tabindex="-1" class="doc-main">
        ${renderDocBreadcrumb(lang, pageLabel, base)}
        <h1>${htmlText(content.heading)}</h1>
        <p class="doc-lead">${htmlText(content.lead)}</p>
        <p class="doc-callout">${htmlText(content.rulesNote)}</p>
        <div tabindex="0" role="region" aria-labelledby="${captionId}" class="table-wrapper">
          <table class="doc-table">
            <caption id="${captionId}">${htmlText(content.tableCaption)}</caption>
            <thead>
              <tr>
                <th scope="col">${htmlText(content.columns.weapon)}</th>
                <th scope="col">${htmlText(content.columns.damage)}</th>
                <th scope="col">${htmlText(content.columns.radius)}</th>
                <th scope="col">${htmlText(content.columns.shop)}</th>
                <th scope="col">${htmlText(content.columns.effect)}</th>
              </tr>
            </thead>
            <tbody>
${content.weapons.map((weapon) => `              <tr>
                <th scope="row">${htmlText(weapon.name)}</th>
                <td>${htmlText(weapon.damage)}</td>
                <td>${htmlText(weapon.blastRadius)}</td>
                <td>${htmlText(weapon.priceAndAvailability)}</td>
                <td>${htmlText(weapon.effect)}</td>
              </tr>`).join('\n')}
            </tbody>
          </table>
        </div>
        <section>
          <h2>${htmlText(content.equipmentHeading)}</h2>
          <div class="doc-card-grid">
${content.equipment.map((item) => `            <article class="doc-card">
              <h3>${htmlText(item.name)}</h3>
              <p><strong>${htmlText(item.priceAndLimits)}</strong></p>
              <p>${htmlText(item.effect)}</p>
            </article>`).join('\n')}
          </div>
        </section>
        ${renderDocCtaRow('weapons', lang, base)}
      </main>`;
}

function renderFaqBody(lang: AppLanguage, base: string): string {
  const content = getFaqContent(lang);
  const pageLabel = lang === 'fr' ? fr.doc_nav_faq : en.doc_nav_faq;
  const anchorLabelPrefix = lang === 'fr' ? 'Lien direct vers : ' : 'Direct link to: ';
  return `      <main id="main-content" tabindex="-1" class="doc-main">
        ${renderDocBreadcrumb(lang, pageLabel, base)}
        <h1>${htmlText(content.heading)}</h1>
        <p class="doc-lead">${htmlText(content.lead)}</p>
${content.entries.map((entry) => `        <article id="${htmlText(entry.id)}" class="doc-faq-item">
          <div class="doc-faq-header">
            <h2>${htmlText(entry.question)}</h2>
            <a class="doc-faq-anchor" href="#${htmlText(entry.id)}" aria-label="${htmlText(`${anchorLabelPrefix}${entry.question}`)}">#</a>
          </div>
          <p>${htmlText(entry.answer)}</p>
        </article>`).join('\n')}
        ${renderDocCtaRow('faq', lang, base)}
      </main>`;
}

export function renderDocPage(
  slug: DocSlug,
  lang: AppLanguage,
  options: BuildRenderOptions,
): string {
  const base = normalizeBasePath(options.base);
  const canonical = officialDocUrl(slug, lang);
  const metaContent = slug === 'guide'
    ? getGuideContent(lang)
    : slug === 'weapons'
      ? getWeaponsContent(lang)
      : getFaqContent(lang);
  const structuredData = slug === 'guide'
    ? buildGuideStructuredData(lang)
    : slug === 'weapons'
      ? buildWeaponsStructuredData(lang)
      : buildFaqStructuredData(lang);
  const registerSw = options.registerSw ?? (!options.isMirror && base === '/');

  const head = renderSharedDocHead({
    base,
    title: metaContent.title,
    description: metaContent.description,
    robots: options.isMirror ? 'noindex, follow' : undefined,
    canonical,
    alternates: options.isMirror
      ? undefined
      : renderAlternateLinks(officialDocUrl(slug, 'en'), officialDocUrl(slug, 'fr')),
    shareCards: renderShareCards({
      url: canonical,
      title: metaContent.title,
      description: metaContent.description,
      lang,
    }),
    structuredData: options.isMirror ? undefined : structuredData,
    registerSw,
  });

  const bodyMain = slug === 'guide'
    ? renderGuideBody(lang, base)
    : slug === 'weapons'
      ? renderWeaponsBody(lang, base)
      : renderFaqBody(lang, base);

  return `<!doctype html>
<html lang="${lang}">
  <head>
${head}
  </head>
  <body>
${renderDocBodyHeader(slug, lang, base)}
${bodyMain}
${renderDocFooter(lang, base, !options.isMirror && options.localContactForm === true)}
  </body>
</html>
`;
}

export function renderNotFoundPage(options: BuildRenderOptions): string {
  const base = normalizeBasePath(options.base);
  const head = renderSharedDocHead({
    base,
    title: `404 — Page Not Found / Page introuvable | ${GAME_NAME}`,
    description: 'The requested TankWars page could not be found. Page introuvable sur TankWars.',
    robots: 'noindex, follow',
  });

  const homeEn = menuPathForLanguage('en', base);
  const explicitHomeEn = explicitMenuPathForLanguage('en', base);
  const homeFr = menuPathForLanguage('fr', base);
  const guideEn = docPathForLanguage('guide', 'en', base);
  const guideFr = docPathForLanguage('guide', 'fr', base);

  return `<!doctype html>
<html lang="en">
  <head>
${head}
  </head>
  <body>
    <div class="doc-shell">
      <a class="skip-link visually-hidden" href="#main-content">${htmlText(en.skip_to_content)} / <span lang="fr">${htmlText(fr.skip_to_content)}</span></a>
      <header class="doc-header">
        <a class="doc-brand" href="${htmlText(homeEn)}">${htmlText(GAME_NAME)}</a>
        <nav class="doc-header-nav" aria-label="Quick links">
          <ul class="doc-nav-list">
            <li><a class="doc-nav-link doc-nav-link--play" href="${htmlText(explicitHomeEn)}" hreflang="en">Play (EN)</a></li>
            <li><a class="doc-nav-link doc-nav-link--play" href="${htmlText(homeFr)}" hreflang="fr" lang="fr">Jouer (FR)</a></li>
          </ul>
        </nav>
      </header>
      <main id="main-content" tabindex="-1" class="doc-main">
        <h1>404 — Page Not Found / <span lang="fr">Page introuvable</span></h1>
        <div class="doc-bilingual-split">
          <section class="doc-bilingual-panel" lang="en">
            <h2>Page not found</h2>
            <p>The page you requested does not exist or has moved.</p>
            <p><a class="doc-cta" href="${htmlText(explicitHomeEn)}" hreflang="en">Play TankWars (English)</a></p>
            <p><a href="${htmlText(guideEn)}">Read the Player Guide</a></p>
          </section>
          <section class="doc-bilingual-panel" lang="fr">
            <h2>Page introuvable</h2>
            <p>La page demandée n’existe pas ou a été déplacée.</p>
            <p><a class="doc-cta" href="${htmlText(homeFr)}" hreflang="fr">Jouer à TankWars (Français)</a></p>
            <p><a href="${htmlText(guideFr)}">Lire le guide du joueur</a></p>
          </section>
        </div>
      </main>
      <footer class="doc-footer">
        <span>${htmlText(en.legal_footer)}</span>
      </footer>
    </div>
  </body>
</html>
`;
}
