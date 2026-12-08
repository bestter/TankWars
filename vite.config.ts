import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { execFileSync } from 'node:child_process'
import pkg from './package.json' with { type: 'json' }
import en from './src/locales/en.json' with { type: 'json' }

const siteUrl = 'https://tankwars-game.com/'
const repoUrl = 'https://github.com/bestter/TankWars'
const gameId = `${siteUrl}#game`
const gameName = "Bestter's TankWars"

function buildId(): string {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() ? '-dirty' : ''
    return `${sha}${dirty}/${new Date().toISOString()}`
  } catch {
    return `unknown/${new Date().toISOString()}`
  }
}

function htmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function gameStructuredData(): string {
  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': ['VideoGame', 'WebApplication'],
        '@id': gameId,
        url: siteUrl,
        name: gameName,
        alternateName: 'TankWars',
        description: en.seo_description,
        applicationCategory: 'GameApplication',
        operatingSystem: 'Any (Web Browser)',
        browserRequirements: 'JavaScript is required to play.',
        gamePlatform: ['Web browser', 'Desktop', 'Mobile'],
        genre: ['Artillery game', 'Turn-based strategy', 'Retro arcade'],
        playMode: [
          { '@id': 'https://schema.org/SinglePlayer' },
          { '@id': 'https://schema.org/MultiPlayer' },
        ],
        numberOfPlayers: { '@type': 'QuantitativeValue', minValue: 2, maxValue: 4, unitText: 'human or AI player slots' },
        inLanguage: ['en', 'fr'],
        isAccessibleForFree: true,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        softwareVersion: pkg.version,
        license: 'https://opensource.org/licenses/MIT',
        image: `${siteUrl}icon-512.png`,
        author: { '@type': 'Person', name: 'Martin Labelle', url: 'https://github.com/bestter' },
        sameAs: [repoUrl],
      },
      {
        '@type': 'SoftwareSourceCode',
        codeRepository: { '@id': repoUrl },
        targetProduct: { '@id': gameId },
      },
    ],
  }
  // A JSON data block, not inline JavaScript. Prevent a literal closing tag in its data.
  return `<script type="application/ld+json">${JSON.stringify(schema).replaceAll('<', '\\u003c')}</script>`
}

function replaceHtmlSlot(html: string, slot: 'page-metadata' | 'page-content', render: (source: string) => string): string {
  const pattern = new RegExp(`<!-- ${slot}:start -->([\\s\\S]*?)<!-- ${slot}:end -->`, 'g')
  if ([...html.matchAll(pattern)].length !== 1) throw new Error(`Expected one ${slot} slot in index.html`)
  return html.replace(pattern, (_match: string, source: string) => render(source.trimEnd()))
}

function pageMetadata(title: string, description: string, robots: string, canonical?: string): string {
  return [
    `<title>${htmlText(title)}</title>`,
    `<meta name="description" content="${htmlText(description)}" />`,
    `<meta name="robots" content="${htmlText(robots)}" />`,
    ...(canonical ? [`<link rel="canonical" href="${htmlText(canonical)}" />`] : []),
  ].map(tag => `\n    ${tag}`).join('')
}

function staticDocument(heading: string, ...htmlParagraphs: string[]): string {
  return `\n      <main class="static-document">
        <h1>${htmlText(heading)}</h1>${htmlParagraphs.map(p => `\n        <p>${p}</p>`).join('')}
      </main>`
}

function clientDocumentEntries(isMirror: boolean): Plugin {
  return {
    name: 'tankwars-client-document-entries',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const index = bundle['index.html']
        if (index?.type !== 'asset' || typeof index.source !== 'string') this.error('Missing built index.html document')
        // Reuse the built shell so both documents share the same base-prefixed assets and CSP.
        const contact = replaceHtmlSlot(
          replaceHtmlSlot(index.source, 'page-metadata', () => pageMetadata(
            en.contact_seo_title, en.contact_description,
            isMirror ? 'noindex, follow' : 'noindex, nofollow',
            isMirror ? siteUrl : undefined,
          )),
          'page-content',
          () => isMirror
            ? staticDocument('Contact Bestter\'s TankWars',
              `The contact form is on the official site. <a href="${siteUrl}contact/">Open the official contact page</a>.`)
            : staticDocument('Contact Bestter\'s TankWars',
              htmlText(en.contact_description),
              'JavaScript is required to use the contact form.',
              `<a href="${siteUrl}">Back to the game</a>`),
        )
        index.source = replaceHtmlSlot(
          replaceHtmlSlot(index.source, 'page-metadata', source => isMirror
            ? pageMetadata(en.seo_title, en.seo_mirror_description, 'noindex, follow', siteUrl)
            : `${source}\n    ${gameStructuredData()}`),
          'page-content',
          source => isMirror
            ? staticDocument(gameName,
              'Play locally on this mirror, sharing one device with friends or playing against AI.',
              `Visit <a href="${siteUrl}">the official TankWars site</a> to play online by invitation.`,
              `<a href="${repoUrl}#controls">Read the TankWars controls and rules</a>`,
              'JavaScript is required to play.')
            : source,
        )
        this.emitFile({ type: 'asset', fileName: 'contact/index.html', source: contact })
      },
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  define: { 'import.meta.env.VITE_BUILD_ID': JSON.stringify(buildId()) },
  plugins: [react(), clientDocumentEntries(mode === 'github-pages')],
  base: '/',
}))
