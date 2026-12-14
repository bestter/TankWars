export const officialOrigin = 'https://tankwars-game.com';
export const officialPaths = ['/', '/fr/', '/guide/', '/fr/guide/', '/weapons/', '/fr/weapons/', '/faq/', '/fr/faq/'];
export const allowedAgents = [
  'OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot',
  'Perplexity-User', 'DuckAssistBot', 'Googlebot', 'Bingbot', 'Applebot',
];
export const otherAllowedAgents = [
  'UnknownCrawler', 'MistralAI-Index', 'MistralAI-User', 'Amzn-SearchBot',
  'Amzn-User', 'meta-webindexer', 'DuckDuckBot',
];
export const deniedAgents = [
  'GPTBot', 'ClaudeBot', 'Google-Extended', 'Applebot-Extended', 'CCBot', 'Bytespider',
  'meta-externalagent', 'MistralAI-Training', 'Amazonbot',
];
export const trainingPreferenceToken = '__usage_ai-training';
export const contentSignal = 'search=yes, ai-input=yes, ai-train=no';

type Rule = { allow: boolean; path: string };
type Group = { agents: string[]; rules: Rule[]; signals: string[] };
type Robots = { groups: Group[]; sitemaps: string[]; ungroupedSignals: string[] };

export function parseRobots(text: string): Robots {
  const robots: Robots = { groups: [], sitemaps: [], ungroupedSignals: [] };
  let group: Group | undefined;
  let hasRule = false;
  for (const line of text.split(/\r\n|\n|\r/)) {
    const [field, value] = line.split('#', 1)[0].match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/)?.slice(1) ?? [];
    switch (field?.toLowerCase()) {
      case 'user-agent':
        if (!/^(?:[a-z_-]+|\*)$/i.test(value)) break;
        if (!group || hasRule) {
          group = { agents: [], rules: [], signals: [] };
          robots.groups.push(group);
          hasRule = false;
        }
        group.agents.push(value.toLowerCase());
        break;
      case 'allow':
      case 'disallow':
        if (!group) break;
        hasRule = true;
        if (value.startsWith('/')) group.rules.push({ allow: field.toLowerCase() === 'allow', path: value });
        break;
      case 'sitemap':
        robots.sitemaps.push(value);
        break;
      case 'content-signal':
        (group?.signals ?? robots.ungroupedSignals).push(value);
        break;
    }
  }
  return robots;
}

function namedGroups({ groups }: Robots, agent: string): Group[] {
  return groups.filter(({ agents }) => agents.includes(agent.toLowerCase()));
}

// The project's REP rules use literal prefixes. Unrecognized published rules
// are checked separately, so even exceptions outside the sampled paths fail.
export function mayCrawl(robots: Robots, agent: string, path: string): boolean {
  if (path === '/robots.txt') return true;
  const named = namedGroups(robots, agent);
  const groups = named.length ? named : namedGroups(robots, '*');
  const matching = groups.flatMap(({ rules }) => rules).filter((rule) => path.startsWith(rule.path));
  matching.sort((a, b) => Buffer.byteLength(b.path) - Buffer.byteLength(a.path) || Number(b.allow) - Number(a.allow));
  return matching[0]?.allow ?? true;
}

export function trainingPreference(robots: Robots): 'allowed' | 'denied' | 'unspecified' {
  const explicit = namedGroups(robots, trainingPreferenceToken);
  if (!explicit.some(({ rules }) => rules.some(({ path }) => path === '/'))) return 'unspecified';
  return mayCrawl(robots, trainingPreferenceToken, '/') ? 'allowed' : 'denied';
}

function hasRootPolicy(groups: Group[], allow: boolean): boolean {
  const rules = groups.flatMap((group) => group.rules);
  return rules.length > 0 && rules.every((rule) => rule.path === '/' && rule.allow === allow);
}

export function signalTokens(value: string): string[] {
  return value.toLowerCase().split(',').map((token) => token.trim().replace(/\s*=\s*/g, '='));
}

export function signalMatches(value: string): boolean {
  return signalTokens(value).sort().join(',') === signalTokens(contentSignal).sort().join(',');
}

export function officialRobotsProblems(robots: Robots): string[] {
  const issues: string[] = [];
  const permits = ['*', ...allowedAgents];
  const denies = [...deniedAgents, trainingPreferenceToken];
  const expectedAgents = new Set([...permits, ...denies].map((agent) => agent.toLowerCase()));
  const agents = new Set(robots.groups.flatMap((group) => group.agents));
  for (const agent of agents) {
    if (!expectedAgents.has(agent)) issues.push(`agent inattendu ${agent}`);
  }
  for (const [list, allow] of [[permits, true], [denies, false]] as const) {
    for (const agent of list) {
      const groups = namedGroups(robots, agent);
      if (!groups.length && agent === trainingPreferenceToken) {
        issues.push(`jeton absent ${agent} (préférence non exprimée)`);
      } else if (!groups.length && agent === '*') {
        issues.push('groupe joker absent');
      } else if (!groups.length) {
        issues.push(`agent absent ${agent} (accès par le joker)`);
      } else if (!hasRootPolicy(groups, allow)) {
        issues.push(`règles divergentes pour ${agent} (attendu ${allow ? 'Allow' : 'Disallow'}: /)`);
      }
    }
  }
  const permittedNames = new Set(permits.map((agent) => agent.toLowerCase()));
  for (const { agents: groupAgents, signals } of robots.groups) {
    const allowed = groupAgents.some((agent) => permittedNames.has(agent));
    if ((allowed && !signals.length) || signals.some((signal) => !signalMatches(signal)) ||
        (!allowed && signals.length)) issues.push(`Content-Signal divergent pour ${groupAgents.join(', ')}`);
  }
  if (robots.ungroupedSignals.length) issues.push('Content-Signal hors groupe');
  if (robots.sitemaps.length !== 1 || robots.sitemaps[0] !== `${officialOrigin}/sitemap.xml`) {
    issues.push('Sitemap officiel absent, dupliqué ou divergent');
  }
  return issues;
}

export function workerRobotsProblems(robots: Robots): string[] {
  const agents = new Set(['*', ...robots.groups.flatMap((group) => group.agents)]);
  return [...agents].filter((agent) => !hasRootPolicy(namedGroups(robots, agent), false))
    .map((agent) => `refus intégral manquant ou contredit pour ${agent}`);
}
