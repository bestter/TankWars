/**
 * Pure rules shared by the client (`onlineApi.ts`, `useContactRoute.ts`) and the
 * static site generator run by `vite.config.ts` in Node. Keep this module free of
 * `import.meta.env`, DOM and browser APIs so both contexts resolve the same answer.
 */

/** Local wrangler Worker used by the Vite dev server. */
export const DEV_API_BASE = 'http://localhost:8787';

/** Resolves the REST base (no trailing slash); empty when no API is configured. */
export function resolveOnlineApiBase(dev: boolean, configured: unknown): string {
  if (dev) return DEV_API_BASE;
  return typeof configured === 'string' ? configured.trim().replace(/\/$/, '') : '';
}

/** The contact form needs a network build and a reachable Worker API. */
export function isContactFormAvailable(hotseatOnly: boolean, apiBase: string): boolean {
  return !hotseatOnly && apiBase !== '';
}
