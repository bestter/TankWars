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
type MalformedLine = {
  line: number; reason: 'deux-points absent' | 'nom de champ absent' | 'espace avant les deux-points'; text: string;
};
type Robots = {
  groups: Group[]; invalidAgents: string[]; malformedLines: MalformedLine[]; sitemaps: string[]; ungroupedSignals: string[];
};

// RFC 9309 §2.2 defines WS as SP / HTAB. Scan from both ends in linear time.
function trimWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (value[start] === ' ' || value[start] === '\t') start++;
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
  return value.slice(start, end);
}

export function parseRobots(text: string): Robots {
  const robots: Robots = { groups: [], invalidAgents: [], malformedLines: [], sitemaps: [], ungroupedSignals: [] };
  let group: Group | undefined;
  let hasRule = false;
  for (const [index, line] of text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).entries()) {
    const entry = trimWhitespace(line.split('#', 1)[0]);
    if (!entry) continue;
    const colon = entry.indexOf(':');
    const name = colon < 0 ? '' : trimWhitespace(entry.slice(0, colon));
    if (!name || /[ \t]/.test(name)) {
      // RFC 9309 §2.2 requires "field:" and §2.3.1.5 keeps only parseable lines, while
      // Google reads "Disallow /" as a rule. Report the line rather than pick one reading.
      let reason: MalformedLine['reason'] = 'espace avant les deux-points';
      if (colon < 0) reason = 'deux-points absent';
      else if (!name) reason = 'nom de champ absent';
      robots.malformedLines.push({ line: index + 1, reason, text: entry });
      continue;
    }
    const field = name.toLowerCase();
    const value = trimWhitespace(entry.slice(colon + 1));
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

const UTF8_ENCODER = new TextEncoder();
const ruleTokensCache = new WeakMap<Rule, string[]>();

function namedGroups({ groups }: Robots, agent: string): Group[] {
  const needle = agent.toLowerCase();
  return groups.filter(({ agents }) => agents.includes(needle));
}

function percentEncodeUtf8(value: string): string {
  let encoded = '';
  for (const byte of UTF8_ENCODER.encode(value)) {
    encoded += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return encoded;
}

// RFC 9309 sections 2.2.2–3. Keep reserved escapes such as %2F distinct from separators.
// Only an unescaped * or a final $ in the rule can act as an operator.
function normalizePath(value: string, pattern: boolean): string {
  return value.replace(/%[\da-f]{2}|[%*$]|[^\x21-\x7e]+|["<>\\^`{|}]/gi, (part, offset: number) => {
    if (part === '*') return pattern ? '*' : '%2A';
    if (part === '$') return pattern && offset === value.length - 1 ? '$' : '%24';
    if (part.startsWith('%') && part.length === 3) {
      const char = String.fromCharCode(parseInt(part.slice(1), 16));
      return /^[a-z\d._~-]$/i.test(char) ? char : part.toUpperCase();
    }
    return percentEncodeUtf8(part);
  });
}

function tokenizeNormalized(normalized: string): string[] {
  return normalized.match(/%[\dA-F]{2}|[\s\S]/g) ?? [];
}

function ruleTokens(rule: Rule): string[] {
  let tokens = ruleTokensCache.get(rule);
  if (!tokens) {
    tokens = tokenizeNormalized(normalizePath(rule.path, true));
    ruleTokensCache.set(rule, tokens);
  }
  return tokens;
}

function indexOfTokens(haystack: string[], needle: string[], from: number): number {
  const limit = haystack.length - needle.length;
  for (let i = from; i <= limit; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

// Match literal octet tokens in order without splitting %HH escapes or turning a pattern into a regex.
function matchesTokens(target: string[], pattern: string[]): boolean {
  const exact = pattern[pattern.length - 1] === '$';
  const body = exact ? pattern.slice(0, -1) : pattern;
  const segments: string[][] = [[]];
  for (const token of body) {
    if (token === '*') segments.push([]);
    else segments[segments.length - 1].push(token);
  }
  const [prefix, ...parts] = segments;
  if (!parts.length) {
    return exact
      ? target.length === prefix.length && indexOfTokens(target, prefix, 0) === 0
      : indexOfTokens(target, prefix, 0) === 0;
  }
  if (indexOfTokens(target, prefix, 0) !== 0) return false;
  const suffix = exact ? parts.pop() : undefined;
  let start = prefix.length;
  for (const part of parts) {
    const index = indexOfTokens(target, part, start);
    if (index < 0) return false;
    start = index + part.length;
  }
  if (!suffix?.length) return true;
  const suffixStart = target.length - suffix.length;
  return start <= suffixStart && indexOfTokens(target, suffix, suffixStart) === suffixStart;
}

function matchingRule(groups: Group[], target: string[]): Rule | undefined {
  let longest = -1;
  let best: Rule | undefined;
  for (const { rules } of groups) {
    for (const rule of rules) {
      const tokens = ruleTokens(rule);
      // RFC 9309 §2.2.2 measures specificity in octets (each %HH token is one octet),
      // unlike google/robotstxt which measures the percent-encoded string length.
      const length = tokens.length;
      if (length < longest || (length === longest && !rule.allow)) continue;
      if (matchesTokens(target, tokens)) {
        longest = length;
        best = rule;
      }
    }
  }
  return best;
}

export function mayCrawl(robots: Robots, agent: string, path: string): boolean {
  const [resource] = path.split('#', 1);
  const target = normalizePath(resource.startsWith('/') ? resource : '/' + resource, false);
  if (target === '/robots.txt') return true;
  const named = namedGroups(robots, agent);
  return matchingRule(named.length ? named : namedGroups(robots, '*'), tokenizeNormalized(target))?.allow ?? true;
}

export function trainingPreference(robots: Robots): 'allowed' | 'denied' | 'unspecified' {
  const rule = matchingRule(namedGroups(robots, trainingPreferenceToken), ['/']);
  if (!rule) return 'unspecified';
  return rule.allow ? 'allowed' : 'denied';
}

function hasRootPolicy(groups: Group[], allow: boolean): boolean {
  const rules = groups.flatMap((group) => group.rules);
  return rules.length > 0 && rules.every((rule) => rule.path === '/' && rule.allow === allow);
}

export function signalTokens(value: string): string[] {
  return value.toLowerCase().split(',').map((token) => token.split('=').map(trimWhitespace).join('='));
}

const expectedSignal = signalTokens(contentSignal).sort().join(',');

export function signalMatches(value: string): boolean {
  return signalTokens(value).sort().join(',') === expectedSignal;
}

const shownMalformedLines = 5;
const shownLineLength = 100;

// Even a line that looks harmless fails: crawlers do not agree on its meaning.
function syntaxProblems({ invalidAgents, malformedLines }: Robots): string[] {
  const issues = malformedLines.slice(0, shownMalformedLines).map(({ line, reason, text }) => {
    const shown = text.length > shownLineLength ? text.slice(0, shownLineLength) + '…' : text;
    return `ligne ${line} mal formée (${reason}) : ${JSON.stringify(shown)}`;
  });
  const hidden = malformedLines.length - shownMalformedLines;
  if (hidden > 0) issues.push(`${hidden} autre(s) ligne(s) mal formée(s)`);
  return [...issues, ...invalidAgents.map((agent) => `User-agent invalide ${JSON.stringify(agent)}`)];
}

export function officialRobotsProblems(robots: Robots): string[] {
  const issues = syntaxProblems(robots);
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
  const issues = syntaxProblems(robots);
  // Merge once per group. Scanning the whole file for each published name is quadratic.
  const policies = new Map<string, 'missing' | 'denied' | 'conflict'>([['*', 'missing']]);
  for (const group of robots.groups) {
    // A narrower Disallow is harmless, but can never replace the root refusal.
    const conflict = group.rules.some((rule) => rule.allow || !rule.path.startsWith('/'));
    const deniesRoot = group.rules.some((rule) => rule.path === '/');
    for (const agent of group.agents) {
      const previous = policies.get(agent) ?? 'missing';
      if (conflict) policies.set(agent, 'conflict');
      else policies.set(agent, deniesRoot && previous !== 'conflict' ? 'denied' : previous);
    }
  }
  for (const [agent, policy] of policies) {
    if (policy !== 'denied') issues.push(`refus intégral manquant ou contredit pour ${agent}`);
  }
  if (robots.ungroupedSignals.length || robots.groups.some((group) => group.signals.length)) {
    issues.push('Content-Signal inattendu sur le robots.txt du Worker');
  }
  return issues;
}
