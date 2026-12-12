// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveConfig, type Plugin } from 'vite';
import { DOC_SLUGS, type AppLanguage } from '../utils/siteRoutes';

// Les six pages documentaires générées par le vrai plugin de `vite.config.ts`.
const DOC_FILES = DOC_SLUGS.flatMap((slug) => [
  { file: `${slug}/index.html`, lang: 'en' as AppLanguage },
  { file: `fr/${slug}/index.html`, lang: 'fr' as AppLanguage },
]);
const OFFICIAL_ORIGIN = 'https://tankwars-game.com';
const ENV_KEYS = ['NODE_ENV', 'VITE_API_BASE', 'VITE_HOTSEAT_ONLY'] as const;
// Un dossier vide isole les tests des `.env*` locaux du développeur.
const emptyEnvDir = mkdtempSync(join(tmpdir(), 'tankwars-env-'));
const shellHtml = readFileSync(resolve(import.meta.dirname, '../../index.html'), 'utf8');

afterAll(() => {
  rmSync(emptyEnvDir, { recursive: true, force: true });
});

interface BuildScenario {
  readonly command: 'build' | 'serve';
  readonly mode?: string;
  readonly base?: string;
  readonly apiBase?: string;
  readonly hotseatOnly?: string;
}

function isPlugin(value: unknown): value is Plugin {
  return typeof value === 'object' && value !== null && 'name' in value;
}

/** Résout la configuration comme `vite build`/`vite`, puis exécute la génération des documents. */
async function renderDocsWith(scenario: BuildScenario): Promise<Map<string, string>> {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const setEnv = (key: (typeof ENV_KEYS)[number], value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv('NODE_ENV', scenario.command === 'build' ? 'production' : 'development');
  setEnv('VITE_API_BASE', scenario.apiBase);
  setEnv('VITE_HOTSEAT_ONLY', scenario.hotseatOnly);
  try {
    const config = await resolveConfig(
      { mode: scenario.mode, base: scenario.base, envDir: emptyEnvDir, logLevel: 'silent' },
      scenario.command,
    );
    const plugin = config.plugins.find(
      (candidate) => isPlugin(candidate) && candidate.name === 'tankwars-client-document-entries',
    );
    const hook = plugin?.generateBundle;
    if (!hook || typeof hook !== 'object') throw new Error('Document plugin generateBundle hook not found');
    const emitted = new Map<string, string>();
    const bundle = { 'index.html': { type: 'asset', fileName: 'index.html', source: shellHtml } };
    const context = {
      emitFile: ({ fileName, source }: { fileName: string; source: string }) => {
        emitted.set(fileName, source);
        return fileName;
      },
      error: (message: string) => {
        throw new Error(message);
      },
    };
    // Le crochet n’utilise que `emitFile`, `error` et l’entrée `index.html`.
    await Reflect.apply(hook.handler, context, [{}, bundle, false]);
    return emitted;
  } finally {
    for (const key of ENV_KEYS) setEnv(key, saved.get(key));
  }
}

function contactLinks(html: string): { lang: string | undefined; hrefs: string[] } {
  const lang = /<html lang="([^"]+)"/.exec(html)?.[1];
  const hrefs = [...html.matchAll(/<a href="([^"]*contact\/[^"]*)"/g)].map((match) => match[1].replaceAll('&amp;', '&'));
  return { lang, hrefs };
}

async function expectContactTargets(scenario: BuildScenario, expected: (lang: AppLanguage) => string) {
  const emitted = await renderDocsWith(scenario);
  for (const { file, lang } of DOC_FILES) {
    const html = emitted.get(file);
    expect(html, file).toBeDefined();
    const links = contactLinks(html!);
    expect(links.lang, file).toBe(lang);
    expect(links.hrefs, file).toEqual([expected(lang)]);
  }
}

const officialContact = (lang: AppLanguage) => `${OFFICIAL_ORIGIN}/contact/?lng=${lang}`;
const localContact = (base: string) => (lang: AppLanguage) => `${base}contact/?lng=${lang}`;

describe('Contact links of the generated documentation pages', () => {
  it('links the six pages to the official form in a production build without API (release zip)', async () => {
    await expectContactTargets({ command: 'build' }, officialContact);
  });

  it.each([
    { label: 'an empty API', apiBase: '' },
    { label: 'a whitespace-only API', apiBase: '   ' },
    { label: 'a bare slash API', apiBase: '/' },
  ])('treats $label like a missing API, as the client does', async ({ apiBase }) => {
    await expectContactTargets({ command: 'build', apiBase, hotseatOnly: 'false' }, officialContact);
  });

  it('keeps the local form when the production build has an API', async () => {
    await expectContactTargets(
      { command: 'build', apiBase: ' https://api.example.test/ ', hotseatOnly: 'false' },
      localContact('/'),
    );
  });

  it('keeps the base path of the local form under a custom base', async () => {
    await expectContactTargets(
      { command: 'build', base: '/sub/', apiBase: 'https://api.example.test' },
      localContact('/sub/'),
    );
  });

  it.each([
    { label: 'without API', apiBase: undefined },
    { label: 'even with an API', apiBase: 'https://api.example.test' },
  ])('uses the official form in local-only builds $label', async ({ apiBase }) => {
    await expectContactTargets({ command: 'build', apiBase, hotseatOnly: 'true' }, officialContact);
  });

  it('uses the official form on the GitHub Pages mirror', async () => {
    await expectContactTargets(
      { command: 'build', mode: 'github-pages', base: '/TankWars/', apiBase: '', hotseatOnly: 'true' },
      officialContact,
    );
  });

  it('keeps the local form in the dev server, which uses the local Worker', async () => {
    await expectContactTargets({ command: 'serve' }, localContact('/'));
  });
});
