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
  it('ignores one initial BOM and trims only SP and HTAB around fields and values', () => {
    const source = '\t User-agent \t: *\t \n\tDisallow\t: \t/ \t# comment';
    expect(workerRobotsProblems(parseRobots('\uFEFF' + source))).toEqual([]);
    expect(workerRobotsProblems(parseRobots('\uFEFF\uFEFF' + source))).not.toEqual([]);
    expect(workerRobotsProblems(parseRobots('User-agent: *\n\uFEFFDisallow: /'))).not.toEqual([]);
    expect(parseRobots('User-agent: Bot\u00a0').invalidAgents).toEqual(['Bot\u00a0']);
    expect(signalMatches('ai-train=no,\tsearch = yes, ai-input=yes')).toBe(true);
    expect(signalMatches('ai-train=no, search=yes, ai-input=yes\u00a0')).toBe(false);
  });

  it.each(['\u00a0', '\u202f', '\v', '\f', '\uFEFF'])('keeps %j distinct from REP whitespace', (suffix) => {
    const policy = parseRobots('User-agent: *\nDisallow: /' + suffix);
    expect(workerRobotsProblems(policy)).toEqual(['refus intégral manquant ou contredit pour *']);
    expect(mayCrawl(policy, 'Bot', '/')).toBe(true);
    expect(mayCrawl(policy, 'Bot', '/' + encodeURIComponent(suffix))).toBe(false);
  });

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

  it('merges redundant Worker refusals without accepting a missing root or an exception', () => {
    const source = 'User-agent: *\nDisallow: /\nDisallow: /api/\nUser-agent: Bot\nDisallow: /private\n';
    const root = 'User-agent: BOT\nDisallow: /\n';
    const missing = ['refus intégral manquant ou contredit pour bot'];
    expect(workerRobotsProblems(parseRobots(source))).toEqual(missing);
    expect(workerRobotsProblems(parseRobots(source + root))).toEqual([]);
    expect(workerRobotsProblems(parseRobots(root + source))).toEqual([]);
    for (const rule of ['Allow: /api/health', 'Disallow: invalid']) {
      expect(workerRobotsProblems(parseRobots(source + rule + '\n' + root))).toEqual(missing);
      expect(workerRobotsProblems(parseRobots(source + root + rule))).toEqual(missing);
    }
    expect(officialRobotsProblems(parseRobots(robotsText + '\nDisallow: /api/')))
      .toContain('règles divergentes pour GPTBot (attendu Disallow: /)');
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

  it('drops only the fragment and uses / for an empty path, including before a query', () => {
    const policy = parseRobots('User-agent: *\nDisallow: /$\nDisallow: /?x$\nDisallow: /a%23b$');
    for (const path of ['', '#section', '/#section', '?x#section', '/?x#section', '/a%23b#section']) {
      expect(mayCrawl(policy, 'Bot', path), path).toBe(false);
    }
    expect(mayCrawl(policy, 'Bot', '/?other#section')).toBe(true);
    expect(mayCrawl(policy, 'Bot', '/a#b')).toBe(true);
    expect(mayCrawl(robots, 'GPTBot', '/robots.txt#section')).toBe(true);
  });

  it('matches raw ASCII outside the URI character set against escaped octets in both directions', () => {
    for (const char of '"<>\\^`{|}') {
      const raw = '/a' + char + 'b';
      const escaped = '/a' + encodeURIComponent(char) + 'b';
      for (const [pattern, target] of [[raw, escaped], [escaped, raw]]) {
        const policy = parseRobots('User-agent: *\nDisallow: ' + pattern);
        expect(mayCrawl(policy, 'Bot', target), pattern).toBe(false);
      }
    }
  });

  it('does not inflate the specificity of literal dollar signs during escaping', () => {
    for (const literal of ['$', '%24']) {
      const policy = parseRobots('User-agent: *\nDisallow: /a' + literal + 'b\nAllow: /a*bc');
      expect(mayCrawl(policy, 'Bot', '/a$bc')).toBe(true);
      expect(mayCrawl(policy, 'Bot', '/a%24b')).toBe(false);
    }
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
    const utf8 = parseRobots('User-agent: *\nDisallow: /éx\nAllow: /*x');
    expect(mayCrawl(utf8, 'Bot', '/%C3%A9x')).toBe(false);
    expect(mayCrawl(parseRobots('User-agent: *\nDisallow: /é\nAllow: /*xy'), 'Bot', '/éxy')).toBe(true);
    const policy = parseRobots('User-agent: *\nAllow: /café\nDisallow: /caf%C3%A9\nDisallow: /*.htm\nAllow: /page');
    expect(mayCrawl(policy, 'Bot', '/caf%C3%A9')).toBe(true);
    expect(mayCrawl(policy, 'Bot', '/page.htm')).toBe(false);
    expect(mayCrawl(parseRobots('User-agent: *\nAllow: /%61\nDisallow: /abc'), 'Bot', '/abc')).toBe(false);
  });

  it('does not split percent-encoded octets across wildcards and handles relative paths or lone surrogates', () => {
    for (const [pattern, path] of [
      ['/a*A', '/a*'],
      ['/a*2', '/a*'],
      ['/a*4', '/a$'],
      ['/a*%', '/a$'],
      ['/a*2', '/a%2F'],
      ['/a*A9', '/aé'],
    ]) {
      expect(mayCrawl(parseRobots('User-agent: *\nDisallow: ' + pattern), 'Bot', path), `${pattern} vs ${path}`).toBe(true);
    }
    expect(mayCrawl(parseRobots('User-agent: *\nDisallow: /'), 'Bot', 'guide/')).toBe(false);
    expect(mayCrawl(parseRobots('User-agent: *\nDisallow: /\uFFFD'), 'Bot', '/\uD800')).toBe(false);
  });

  it('reports lines without a valid field and colon instead of reading them as directives', () => {
    const policy = parseRobots([
      'User-agent: *', 'Disallow: /', 'User-agent Bot', 'Allow /', '\tSitemap  https://example.test/map # note',
      'User agent: Bot', ': orphan', '# User-agent Commented', ' \t ', 'Crawl-delay: 10', 'Host: example.test',
    ].join('\r\n'));
    expect(policy.malformedLines).toEqual([
      { line: 3, reason: 'deux-points absent', text: 'User-agent Bot' },
      { line: 4, reason: 'deux-points absent', text: 'Allow /' },
      { line: 5, reason: 'nom de champ invalide', text: 'Sitemap  https://example.test/map' },
      { line: 6, reason: 'nom de champ invalide', text: 'User agent: Bot' },
      { line: 7, reason: 'nom de champ absent', text: ': orphan' },
    ]);
    // RFC 9309 parsers skip those lines: "bot" keeps the wildcard refusal.
    expect(policy.groups).toEqual([{ agents: ['*'], rules: [{ allow: false, path: '/' }], signals: [] }]);
    expect(policy.sitemaps).toEqual([]);
    expect(mayCrawl(policy, 'Bot', '/')).toBe(false);
    expect(workerRobotsProblems(policy)).toEqual([
      'ligne 3 mal formée (deux-points absent) : "User-agent Bot"',
      'ligne 4 mal formée (deux-points absent) : "Allow /"',
      'ligne 5 mal formée (nom de champ invalide) : "Sitemap  https://example.test/map"',
      'ligne 6 mal formée (nom de champ invalide) : "User agent: Bot"',
      'ligne 7 mal formée (nom de champ absent) : ": orphan"',
    ]);
  });

  it('reports a malformed exception on its own without inventing a policy conflict', () => {
    expect(workerRobotsProblems(parseRobots('User-agent: *\nDisallow: /\nAllow /secret')))
      .toEqual(['ligne 3 mal formée (deux-points absent) : "Allow /secret"']);
    const official = robotsText + '\nDisallow /secret';
    expect(officialRobotsProblems(parseRobots(official)))
      .toEqual([`ligne ${official.split(/\r\n|\n|\r/).length} mal formée (deux-points absent) : "Disallow /secret"`]);
  });

  it.each(['Allow\v', 'Allow\f', '\vAllow', 'Allow\u0000', 'Allow\u00a0', 'Allow!'])(
    'reports a field name outside the ASCII token syntax (%j)', (name) => {
      const line = `${name}: /api`;
      const policy = parseRobots(`User-agent: *\nDisallow: /\n${line}`);
      expect(policy.malformedLines).toEqual([{ line: 3, reason: 'nom de champ invalide', text: line }]);
      expect(mayCrawl(policy, 'Example', '/api')).toBe(false);
      expect(workerRobotsProblems(policy)).toEqual([`ligne 3 mal formée (nom de champ invalide) : ${JSON.stringify(line)}`]);
    },
  );

  it('bounds the malformed line diagnostics', () => {
    const long = 'x'.repeat(150);
    const problems = workerRobotsProblems(parseRobots(['User-agent: *', 'Disallow: /', long, 'a', 'b', 'c', 'd', 'e', 'f'].join('\n')));
    expect(problems).toEqual([
      `ligne 3 mal formée (deux-points absent) : "${'x'.repeat(100)}…"`,
      'ligne 4 mal formée (deux-points absent) : "a"',
      'ligne 5 mal formée (deux-points absent) : "b"',
      'ligne 6 mal formée (deux-points absent) : "c"',
      'ligne 7 mal formée (deux-points absent) : "d"',
      '2 autre(s) ligne(s) mal formée(s)',
    ]);
  });

  it('rejects Content-Signal records in the Worker robots.txt', () => {
    expect(workerRobotsProblems(parseRobots('User-agent: *\nDisallow: /\nContent-Signal: ai-train=yes')))
      .toEqual(['Content-Signal inattendu sur le robots.txt du Worker']);
    expect(workerRobotsProblems(parseRobots('Content-Signal: ai-train=yes\nUser-agent: *\nDisallow: /')))
      .toEqual(['Content-Signal inattendu sur le robots.txt du Worker']);
  });

  it('leaves the training preference unspecified when the named token is missing, even with a wildcard refusal', () => {
    expect(trainingPreference(parseRobots('User-agent: *\nDisallow: /'))).toBe('unspecified');
    expect(trainingPreference(parseRobots('User-agent: *\nDisallow: /\nUser-agent: __usage_ai-training\nAllow: /'))).toBe('allowed');
    expect(trainingPreference(robots)).toBe('denied');
  });

  it('uses matching rules of the named token at / without relaxing the site-wide policy', () => {
    const preference = (rules: string) => trainingPreference(parseRobots('User-agent: __usage_ai-training\n' + rules));
    expect(preference('Disallow: /*')).toBe('denied');
    expect(preference('Disallow: /$')).toBe('denied');
    expect(preference('Disallow: /private')).toBe('unspecified');
    expect(preference('Disallow: /\nAllow: /$')).toBe('allowed');
    expect(officialRobotsProblems(parseRobots(robotsText.replace('Disallow: /', 'Disallow: /$'))))
      .toContain('règles divergentes pour __usage_ai-training (attendu Disallow: /)');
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
    const isValidIsoDate = (value: string): boolean => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(`${value}T00:00:00Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
    };
    const lastmodByUrl = new Map<string, string>();
    for (const block of urlBlocks) {
      const loc = block.match(/<loc>([^<]+)<\/loc>/)?.[1];
      const lastmod = block.match(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/)?.[1];
      expect(loc).toBeTruthy();
      expect(lastmod !== undefined && isValidIsoDate(lastmod), `${loc} has invalid lastmod ${lastmod}`).toBe(true);
      lastmodByUrl.set(loc!, lastmod!);
      const alternates = [...block.matchAll(/<xhtml:link\s+rel="alternate"\s+hreflang="([^"]+)"\s+href="([^"]+)"\s*\/>/g)].map(
        ([, lang, href]) => [lang, href],
      );
      expect(alternates.map(([lang]) => lang)).toEqual(['en', 'fr', 'x-default']);
      expect(alternates[2]?.[1]).toBe(alternates[0]?.[1]);
    }
    for (const slug of ['', 'guide/', 'weapons/', 'faq/']) {
      expect(lastmodByUrl.get(`${officialOrigin}/fr/${slug}`)).toBe(lastmodByUrl.get(`${officialOrigin}/${slug}`));
    }
    expect(sitemap).not.toContain('/contact');
    expect(sitemap).not.toContain('404.html');
  });

  it('summarizes the game in llms.txt, using current names and linking all eight official destinations', () => {
    const content = readFileSync('public/llms.txt', 'utf8');
    expect(content).toMatch(/^# Bestter's TankWars\r?\n\r?\n> A free, MIT-licensed, turn-based artillery game by Martin Labelle\./);
    for (const fact of [
      'English or French', 'desktop or mobile', 'installable PWA', 'JavaScript', 'no account',
      'two to four slots', 'local hotseat', 'play solo against the local AI',
      'invitation-only online room where each seat reserves a unique name for the lifetime of the room without creating an account',
      'Simple, OK, Sniper and Expert', 'Shot Advisor',
      'Only Baby Nuke and Thermonuclear Bomb can carve `ROCK`.',
      'Between rounds', 'reinforced shield for the next round', 'advisor token',
      'Wind and temporary per-cycle gusts affect shots in both local and online play: an active gust pushes projectiles from launch at any height and is announced only by direction and strength band.',
      'Zeus Lightning',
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
