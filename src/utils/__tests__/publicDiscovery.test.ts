/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TERRAIN_MATERIAL } from '../../types/terrain';
import { WEAPON_REGISTRY } from '../../types/weapon';
import {
  allowedAgents, deniedAgents, mayCrawl, officialOrigin, officialPaths, officialRobotsProblems,
  otherAllowedAgents, parseRobots, signalMatches, trainingPreference, workerRobotsProblems,
} from '../../../Scripts/robots-policy';

const expectedSitemapUrls = officialPaths.map((path) => officialOrigin + path);
const repository = 'https://github.com/bestter/TankWars';
const publicPaths = [...officialPaths, '/contact', '/contact/', '/llms.txt', '/sitemap.xml', '/docs.css'];
const robotsText = readFileSync('public/robots.txt', 'utf8');
const robots = parseRobots(robotsText);

describe('Robots Exclusion Protocol', () => {
  it('handles long whitespace runs and preserves colons inside values', () => {
    const spaces = ' '.repeat(100_000);
    const policy = parseRobots(
      ` User-agent${spaces}: * # ok\rAllow: /a${spaces}b:c # ignored\rSitemap: https://example.test:8443/map`,
    );
    expect(policy.groups[0].rules).toEqual([{ allow: true, path: `/a${spaces}b:c` }]);
    expect(policy.sitemaps).toEqual(['https://example.test:8443/map']);
    expect(signalMatches(`search = yes, ai-input = yes, ai-train = no${spaces}x`)).toBe(false);
  });

  it.each(['Bot2', 'Googlebot/2.1', ''])('isolates and reports an invalid User-agent "%s" after a rule', (agent) => {
    const policy = parseRobots(`User-agent: *\nDisallow: /\nUser-agent: ${agent}\nAllow: /api\nContent-Signal: ai-input=yes`);
    expect(policy.groups[0]).toEqual({ agents: ['*'], rules: [{ allow: false, path: '/' }], signals: [] });
    expect(mayCrawl(policy, 'Example', '/api')).toBe(false);
    for (const problems of [officialRobotsProblems, workerRobotsProblems]) {
      expect(problems(policy)).toContain(`User-agent invalide "${agent}"`);
    }
  });

  it.each(['Allow: *', 'Disallow: *', 'Allow: fr/'])('reports a nonempty rule without a leading slash (%s)', (rule) => {
    const policy = parseRobots('User-agent: *\nDisallow: /\n' + rule);
    expect(workerRobotsProblems(policy)).toContain('refus intégral manquant ou contredit pour *');
    const official = parseRobots(robotsText + '\n' + rule);
    expect(officialRobotsProblems(official)).toContain('règles divergentes pour GPTBot (attendu Disallow: /)');
  });

  it('requires a complete Worker refusal for the wildcard and each merged named group', () => {
    const source = 'User-agent: *\nDisallow: /\nUser-agent: Bot\nDisallow: /\nUser-agent: BOT\n';
    expect(workerRobotsProblems(parseRobots(source))).toEqual([]);
    expect(workerRobotsProblems(parseRobots(source + 'Allow: *\nUser-agent: Bot\nDisallow: /')))
      .toEqual(['refus intégral manquant ou contredit pour bot']);
    expect(workerRobotsProblems(parseRobots('User-agent: Bot\nDisallow: /')))
      .toEqual(['refus intégral manquant ou contredit pour *']);
    expect(workerRobotsProblems(parseRobots('User-agent: *\nDisallow: /\nUser-agent: Bot')))
      .toEqual(['refus intégral manquant ou contredit pour bot']);
  });

  it('keeps consecutive agents together across blank lines, comments and extension fields', () => {
    const policy = parseRobots(`
      User-agent: First

      # Harmless comment
      Sitemap: https://example.test/sitemap.xml
      Content-Signal: ai-train=no
      User-agent: Second
      Disallow: /off # trailing comment
      User-agent: Third
      Allow: /
    `);
    expect(policy.groups.map(({ agents }) => agents)).toEqual([['first', 'second'], ['third']]);
    expect(mayCrawl(policy, 'FIRST', '/off')).toBe(false);
    expect(mayCrawl(policy, 'second', '/off')).toBe(false);
    expect(mayCrawl(policy, 'third', '/off')).toBe(true);
  });

  it('combines matching groups by agent without inheriting the wildcard and applies the most specific rule', () => {
    const policy = parseRobots(`
      User-agent: *
      Disallow: /
      User-agent: Example
      Disallow: /docs
      Allow: /docs/public
      User-agent: EXAMPLE
      Disallow: /docs/public
      Disallow: /docs/public/draft
    `);
    expect(mayCrawl(policy, 'example', '/docs')).toBe(false);
    expect(mayCrawl(policy, 'example', '/docs/public')).toBe(true);
    expect(mayCrawl(policy, 'example', '/docs/public/draft')).toBe(false);
    expect(mayCrawl(policy, 'example', '/elsewhere')).toBe(true);
    expect(mayCrawl(policy, 'unlisted', '/elsewhere')).toBe(false);
    expect(mayCrawl(policy, 'unlisted', '/robots.txt')).toBe(true);
  });

  it('allows access without an applicable rule and treats an empty rule as a group boundary', () => {
    const policy = parseRobots(`
      User-agent: *
      Disallow: /
      User-agent: First
      Disallow:
      User-agent: Second
      Allow: # empty
      User-agent: Third
      Disallow: /
    `);
    expect(mayCrawl(policy, 'First', '/')).toBe(true);
    expect(mayCrawl(policy, 'Second', '/')).toBe(true);
    expect(mayCrawl(policy, 'Third', '/')).toBe(false);
    expect(mayCrawl(parseRobots(''), 'Unknown', '/')).toBe(true);
  });

  it('restricts the mirror example to the exact path and its subtree', () => {
    const policy = parseRobots('User-agent: *\nDisallow: /TankWars$\nDisallow: /TankWars/');
    expect(mayCrawl(policy, 'Bot', '/TankWars')).toBe(false);
    expect(mayCrawl(policy, 'Bot', '/TankWars/fr/')).toBe(false);
    expect(mayCrawl(policy, 'Bot', '/TankWarsOther')).toBe(true);
    expect(mayCrawl(policy, 'Bot', '/tankwars')).toBe(true);
  });

  it.each([
    ['*', '/any', false],
    ['/a*b*.php$', '/ab.php', false],
    ['/a*b*.php$', '/a/b.php/again.php', false],
    ['/a*b*.php$', '/ab.php?x', true],
    ['/a**b*', '/ab?x', false],
    ['/ab*bc$', '/abc', true],
    ['/f.+*', '/foo', true],
    ['/caf%C3%A9', '/café', false],
    ['/café', '/caf%c3%a9', false],
    ['/foo/bar', '/foo/%62%61%72', false],
    ['/foo/bar', '/foo%2fbar', true],
    ['/foo%2Fbar', '/foo%2fbar', false],
    ['/file%2A%24$', '/file*$', false],
    ['/file%2A%24$', '/fileother$', true],
  ] as const)('matches %s against %s using normalized octets', (pattern, path, allowed) => {
    const policy = parseRobots('User-agent: *\nDisallow: ' + pattern);
    expect(mayCrawl(policy, 'Bot', path)).toBe(allowed);
  });

  it('compares normalized pattern lengths and prefers Allow for equivalent rules', () => {
    const policy = parseRobots('User-agent: *\nAllow: /café\nDisallow: /caf%C3%A9\nDisallow: /*.htm\nAllow: /page');
    expect(mayCrawl(policy, 'Bot', '/caf%C3%A9')).toBe(true);
    expect(mayCrawl(policy, 'Bot', '/page.htm')).toBe(false);
    expect(mayCrawl(parseRobots('User-agent: *\nAllow: /%61\nDisallow: /abc'), 'Bot', '/abc')).toBe(false);
  });

  it('leaves the training preference unspecified when the named token is missing, even with a wildcard refusal', () => {
    expect(trainingPreference(parseRobots('User-agent: *\nDisallow: /'))).toBe('unspecified');
    expect(trainingPreference(parseRobots('User-agent: *\nDisallow: /\nUser-agent: __usage_ai-training\nAllow: /'))).toBe('allowed');
    expect(trainingPreference(robots)).toBe('denied');
  });
});

describe('Public exploration and discovery', () => {
  it.each([...allowedAgents, ...otherAllowedAgents])('lets %s crawl every public path', (agent) => {
    for (const path of publicPaths) expect(mayCrawl(robots, agent, path), path).toBe(true);
  });

  it.each(deniedAgents)('disallows %s on every public path', (agent) => {
    for (const path of publicPaths) expect(mayCrawl(robots, agent, path), path).toBe(false);
    expect(mayCrawl(robots, agent, '/robots.txt')).toBe(true);
  });

  it('declares only the intended agents, root rules, Content Signals and sitemap', () => {
    expect(officialRobotsProblems(robots)).toEqual([]);
    expect(robots.groups.map(({ agents }) => agents)).toEqual([
      ['*'],
      allowedAgents.map((agent) => agent.toLowerCase()),
      [...deniedAgents.map((agent) => agent.toLowerCase()), '__usage_ai-training'],
    ]);
    for (const { rules, signals } of robots.groups.slice(0, 2)) {
      expect(rules).toEqual([{ allow: true, path: '/' }]);
      expect(signals).toEqual(['search=yes, ai-input=yes, ai-train=no']);
    }
    expect(robots.groups[2]?.rules).toEqual([{ allow: false, path: '/' }]);
  });

  it('ships a 1200 × 630 PNG share card within 300 KiB', () => {
    const png = readFileSync('public/og-preview.png');
    expect(png.length).toBeLessThanOrEqual(307_200);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.readUInt32BE(8)).toBe(13);
    expect(png.toString('ascii', 12, 16)).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
  });

  it('lists all eight official canonical URLs with reciprocal xhtml:link alternates and lastmod dates in sitemap.xml', () => {
    const sitemap = readFileSync('public/sitemap.xml', 'utf8');
    expect(sitemap).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
    expect([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => url)).toEqual(expectedSitemapUrls);
    const urlBlocks = [...sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)].map(([, block]) => block);
    expect(urlBlocks).toHaveLength(8);
    for (const block of urlBlocks) {
      expect(block).toMatch(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
      const alternates = [...block.matchAll(/<xhtml:link\s+rel="alternate"\s+hreflang="([^"]+)"\s+href="([^"]+)"\s*\/>/g)].map(
        ([, lang, href]) => [lang, href],
      );
      expect(alternates.map(([lang]) => lang)).toEqual(['en', 'fr', 'x-default']);
      expect(alternates[2]?.[1]).toBe(alternates[0]?.[1]);
    }
    expect(sitemap).not.toContain('/contact');
    expect(sitemap).not.toContain('404.html');
  });

  it('summarizes the game in llms.txt, using current names and linking all eight official destinations', () => {
    const content = readFileSync('public/llms.txt', 'utf8');
    expect(content).toMatch(/^# Bestter's TankWars\r?\n\r?\n> A free, MIT-licensed, turn-based artillery game by Martin Labelle\./);
    for (const fact of [
      'English or French', 'desktop or mobile', 'installable PWA', 'JavaScript', 'no account',
      'two to four slots', 'local hotseat', 'play solo against the local AI', 'invitation-only online room',
      'Simple, OK, Sniper and Expert', 'Shot Advisor',
      'Only Baby Nuke and Thermonuclear Bomb can carve `ROCK`.',
      'Between rounds', 'reinforced shield for the next round', 'advisor token',
      'Wind affects shots. Local play can also have temporary gusts.', 'Zeus Lightning',
      "Kenneth Morse's 1990 MS-DOS game [*Tank Wars*](https://www.mobygames.com/game/67542/tank-wars/)",
      ...Object.values(WEAPON_REGISTRY).map(({ name }) => name),
      ...Object.values(TERRAIN_MATERIAL).map((material) => `\`${material}\``),
    ]) {
      expect(content).toContain(fact);
    }
    expect([...content.matchAll(/^- \[[^\]]+\]\((https:\/\/[^)]+)\)$/gm)].map(([, url]) => url)).toEqual([
      ...expectedSitemapUrls,
      repository,
      `${repository}#controls`,
      `${repository}/blob/main/LICENSE`,
    ]);
    expect(readFileSync('README.md', 'utf8')).toMatch(/^## Controls\s*$/m);
    expect(readFileSync('LICENSE', 'utf8')).toContain('MIT License');
  });
});

describe('Release artifacts', () => {
  it('publishes the site as one archive so same-named index.html files cannot collide', () => {
    const workflow = readFileSync('.github/workflows/release-and-deploy.yml', 'utf8');
    expect(workflow).toContain('run: zip -r ../tankwars-dist.zip .');
    expect(workflow).toMatch(/files: tankwars-dist\.zip\r?\n\s+fail_on_unmatched_files: true/);
    expect(workflow).not.toContain('dist/**');
  });
});
