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
type Robots = { groups: Group[]; invalidAgents: string[]; sitemaps: string[]; ungroupedSignals: string[] };

export function parseRobots(text: string): Robots {
  const robots: Robots = { groups: [], invalidAgents: [], sitemaps: [], ungroupedSignals: [] };
  let group: Group | undefined;
  let hasRule = false;
  for (const line of text.split(/\r\n|\n|\r/)) {
    const entry = line.split('#', 1)[0];
    const colon = entry.indexOf(':');
    if (colon < 0) continue;
    const field = entry.slice(0, colon).trim().toLowerCase();
    const value = entry.slice(colon + 1).trim();
    switch (field) {
      case 'user-agent':
        // Even an invalid token after a rule closes the preceding group.
        if (!group || hasRule) {
          group = { agents: [], rules: [], signals: [] };
          robots.groups.push(group);
          hasRule = false;
        }
        if (/^(?:[a-z_-]+|\*)$/i.test(value)) group.agents.push(value.toLowerCase());
        else robots.invalidAgents.push(value);
        break;
      case 'allow':
      case 'disallow':
        if (!group) break;
        hasRule = true;
        if (value) group.rules.push({ allow: field === 'allow', path: value });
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

// RFC 9309 sections 2.2.2–3. Keep reserved escapes such as %2F distinct from separators.
// Only an unescaped * or a final $ in the rule can act as an operator.
function normalizePath(value: string, pattern: boolean): string {
  return value.replace(/%[\da-f]{2}|[%*$]|[^\x21-\x7e]+/gi, (part, offset: number) => {
    if (part === '*') return pattern ? '*' : '%2A';
    if (part === '$') return pattern && offset === value.length - 1 ? '$' : '%24';
    if (part.startsWith('%') && part.length === 3) {
      const char = String.fromCharCode(parseInt(part.slice(1), 16));
      return /^[a-z\d._~-]$/i.test(char) ? char : part.toUpperCase();
    }
    return encodeURIComponent(part);
  });
}

// Match literal pieces in order without turning a published pattern into a regex.
function matchesPath(path: string, pattern: string): boolean {
  const exact = pattern.endsWith('$');
  const [prefix, ...parts] = (exact ? pattern.slice(0, -1) : pattern).split('*');
  if (!parts.length) return exact ? path === prefix : path.startsWith(prefix);
  if (!path.startsWith(prefix)) return false;
  const suffix = exact ? parts.pop() : undefined;
  let start = prefix.length;
  for (const part of parts) {
    const index = path.indexOf(part, start);
    if (index < 0) return false;
    start = index + part.length;
  }
  return !suffix || (start <= path.length - suffix.length && path.endsWith(suffix));
}

export function mayCrawl(robots: Robots, agent: string, path: string): boolean {
  const target = normalizePath(path, false);
  if (target === '/robots.txt') return true;
  const named = namedGroups(robots, agent);
  const groups = named.length ? named : namedGroups(robots, '*');
  let longest = -1;
  let allowed = true;
  for (const { rules } of groups) {
    for (const rule of rules) {
      const pattern = normalizePath(rule.path, true);
      // Normalized patterns are ASCII, so each character is one octet.
      if (pattern.length < longest || (pattern.length === longest && !rule.allow)) continue;
      if (matchesPath(target, pattern)) {
        longest = pattern.length;
        allowed = rule.allow;
      }
    }
  }
  return allowed;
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
  return value.toLowerCase().split(',').map((token) => token.split('=').map((part) => part.trim()).join('='));
}

export function signalMatches(value: string): boolean {
  return signalTokens(value).sort().join(',') === signalTokens(contentSignal).sort().join(',');
}

function invalidAgentProblems(robots: Robots): string[] {
  return robots.invalidAgents.map((agent) => `User-agent invalide ${JSON.stringify(agent)}`);
}

export function officialRobotsProblems(robots: Robots): string[] {
  const issues = invalidAgentProblems(robots);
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
    if (!groupAgents.length) continue;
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
  const issues = invalidAgentProblems(robots);
  // Merge once per group. Scanning the whole file for each published name is quadratic.
  const policies = new Map<string, 'missing' | 'denied' | 'conflict'>([['*', 'missing']]);
  for (const group of robots.groups) {
    const denied = hasRootPolicy([group], false);
    for (const agent of group.agents) {
      if (!policies.has(agent)) policies.set(agent, 'missing');
      if (group.rules.length && policies.get(agent) !== 'conflict') {
        policies.set(agent, denied ? 'denied' : 'conflict');
      }
    }
  }
  for (const [agent, policy] of policies) {
    if (policy !== 'denied') issues.push(`refus intégral manquant ou contredit pour ${agent}`);
  }
  return issues;
}
