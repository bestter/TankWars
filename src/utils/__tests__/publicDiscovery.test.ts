/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TERRAIN_MATERIAL } from '../../types/terrain';
import { WEAPON_REGISTRY } from '../../types/weapon';

const officialHome = 'https://tankwars-game.com/';
const expectedSitemapUrls = [
  officialHome,
  `${officialHome}fr/`,
  `${officialHome}guide/`,
  `${officialHome}fr/guide/`,
  `${officialHome}weapons/`,
  `${officialHome}fr/weapons/`,
  `${officialHome}faq/`,
  `${officialHome}fr/faq/`,
];
const repository = 'https://github.com/bestter/TankWars';
const searchAndAnswerAgents = [
  'OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User',
  'PerplexityBot', 'Perplexity-User', 'DuckAssistBot', 'Googlebot', 'Bingbot', 'Applebot',
];
const excludedAgents = [
  'GPTBot', 'ClaudeBot', 'Google-Extended', 'Applebot-Extended',
  'CCBot', 'Bytespider', 'meta-externalagent',
];
const trainingPreferenceToken = '__usage_ai-training';

const robots = readFileSync('public/robots.txt', 'utf8');
const robotGroups = robots.split(/\r?\n[ \t]*\r?\n/).map((block) => ({
  agents: [...block.matchAll(/^User-agent:[ \t]*(\S+)[ \t]*$/gim)].map(([, agent]) => agent.toLowerCase()),
  rules: [...block.matchAll(/^(Allow|Disallow):[ \t]*(\S+)[ \t]*$/gim)].map(([, directive, prefix]) => ({
    allow: directive.toLowerCase() === 'allow',
    prefix,
  })),
  block,
}));

function mayCrawl(agent: string, target: string): boolean | undefined {
  const specificGroups = robotGroups.filter(({ agents }) => agents.includes(agent.toLowerCase()));
  const groups = specificGroups.length ? specificGroups : robotGroups.filter(({ agents }) => agents.includes('*'));
  const matchingRules = groups
    .flatMap(({ rules }) => rules)
    .filter(({ prefix }) => target.startsWith(prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length || Number(b.allow) - Number(a.allow));
  return matchingRules[0]?.allow;
}

describe('Public exploration and discovery', () => {
  it.each([...searchAndAnswerAgents, 'UnknownCrawler'])('lets %s crawl the home and read the contact noindex', (agent) => {
    expect(mayCrawl(agent, '/')).toBe(true);
    expect(mayCrawl(agent, '/fr/')).toBe(true);
    expect(mayCrawl(agent, '/guide/')).toBe(true);
    expect(mayCrawl(agent, '/contact')).toBe(true);
    expect(mayCrawl(agent, '/contact/')).toBe(true);
  });

  it.each(excludedAgents)('disallows %s across the site', (agent) => {
    expect(mayCrawl(agent, '/')).toBe(false);
    expect(mayCrawl(agent, '/fr/')).toBe(false);
    expect(mayCrawl(agent, '/contact')).toBe(false);
    expect(mayCrawl(agent, '/llms.txt')).toBe(false);
  });

  it('keeps the shared training opt-out in the Google-Extended disallow group', () => {
    const trainingGroup = robotGroups.find(({ agents }) => agents.includes(trainingPreferenceToken));
    expect(trainingGroup?.agents).toContain('google-extended');
    expect(trainingGroup?.rules).toEqual([{ allow: false, prefix: '/' }]);
  });

  it('declares only the intended user-agent entries, Content Signals and sitemap', () => {
    expect(robotGroups.flatMap(({ agents }) => agents).sort()).toEqual(
      ['*', ...searchAndAnswerAgents, ...excludedAgents, trainingPreferenceToken]
        .map((agent) => agent.toLowerCase()).sort(),
    );
    const allowedGroups = robotGroups.filter(({ rules }) =>
      rules.length > 0 && rules.every(({ allow }) => allow),
    );
    expect(allowedGroups).toHaveLength(2);
    for (const group of allowedGroups) {
      expect(group.rules).toEqual([{ allow: true, prefix: '/' }]);
      expect(group.block).toMatch(/^Content-Signal: search=yes, ai-input=yes, ai-train=no$/m);
    }
    expect(robots.match(/^Sitemap: .+$/gm)).toEqual([`Sitemap: ${officialHome}sitemap.xml`]);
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
