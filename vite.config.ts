import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { execFileSync } from 'node:child_process'
import {
  renderContactDocument,
  renderDocPage,
  renderHomeDocument,
  renderNotFoundPage,
} from './src/staticSite/render.ts'
import { DOC_SLUGS, matchDocRoute, normalizeBasePath } from './src/utils/siteRoutes.ts'
import { isContactFormAvailable, resolveOnlineApiBase } from './src/utils/onlineApiConfig.ts'

function buildId(): string {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() ? '-dirty' : ''
    return `${sha}${dirty}/${new Date().toISOString()}`
  } catch {
    return `unknown/${new Date().toISOString()}`
  }
}

function clientDocumentEntries(isMirror: boolean): Plugin {
  let resolvedBase = '/'
  let hotseatOnly = false
  let localContactForm = false
  return {
    name: 'tankwars-client-document-entries',
    configResolved(config) {
      resolvedBase = normalizeBasePath(config.base)
      hotseatOnly = config.env.VITE_HOTSEAT_ONLY === 'true'
      // Same rule as the client: import.meta.env.DEV is !isProduction and VITE_* come from config.env.
      const apiBase = resolveOnlineApiBase(!config.isProduction, config.env.VITE_API_BASE)
      localContactForm = isContactFormAvailable(hotseatOnly, apiBase)
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.url) {
          next()
          return
        }
        let pathname: string
        try {
          pathname = new URL(req.url, 'http://localhost').pathname
        } catch {
          next()
          return
        }
        const match = matchDocRoute(pathname, resolvedBase)
        if (!match) {
          next()
          return
        }
        const html = renderDocPage(match.slug, match.lang, {
          base: resolvedBase,
          isMirror,
          hotseatOnly,
          localContactForm,
          registerSw: false,
        })
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache')
        res.end(req.method === 'HEAD' ? undefined : html)
      })
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const index = bundle['index.html']
        if (index?.type !== 'asset' || typeof index.source !== 'string') this.error('Missing built index.html document')
        // Reuse the built shell so app entries and contact share the same base-prefixed assets and CSP.
        const shellHtml = index.source
        const renderOptions = { base: resolvedBase, isMirror, hotseatOnly, localContactForm }

        index.source = renderHomeDocument(shellHtml, 'en', renderOptions)
        this.emitFile({
          type: 'asset',
          fileName: 'fr/index.html',
          source: renderHomeDocument(shellHtml, 'fr', renderOptions),
        })
        this.emitFile({
          type: 'asset',
          fileName: 'contact/index.html',
          source: renderContactDocument(shellHtml, renderOptions),
        })
        for (const slug of DOC_SLUGS) {
          this.emitFile({
            type: 'asset',
            fileName: `${slug}/index.html`,
            source: renderDocPage(slug, 'en', renderOptions),
          })
          this.emitFile({
            type: 'asset',
            fileName: `fr/${slug}/index.html`,
            source: renderDocPage(slug, 'fr', renderOptions),
          })
        }
        this.emitFile({
          type: 'asset',
          fileName: '404.html',
          source: renderNotFoundPage(renderOptions),
        })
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
