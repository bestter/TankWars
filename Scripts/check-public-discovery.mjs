import fs from 'node:fs';
import { resolve } from 'node:path';
import timers from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  allowedAgents, contentSignal, deniedAgents, officialOrigin, officialPaths, officialRobotsProblems,
  otherAllowedAgents, parseRobots, signalMatches, signalTokens, workerRobotsProblems,
} from './robots-policy.ts';

const mirror = 'https://bestter.github.io/TankWars';
const sitemapNamespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const xhtmlNamespace = 'http://www.w3.org/1999/xhtml';
const schemaContext = 'https://schema.org';
const gameId = officialOrigin + '/#game';
const repositoryUrl = 'https://github.com/bestter/TankWars';
const officialUrls = new Set(officialPaths.map((path) => officialOrigin + path));
const redirects = new Set([301, 302, 303, 307, 308]);
const retryable = new Set([429, 500, 502, 503, 504]);
const retryDelayMs = 250;
const contactUrls = new Set(['/contact', '/contact/'].map((path) => officialOrigin + path));
const timeoutMs = 6_000;
const bodyLimit = 1024 * 1024;
const robotsLimit = 500 * 1024;
const robotMetaNames = new Set([
  'robots', 'yandex', 'baiduspider', '360spider', 'slurp',
  ...allowedAgents, ...otherAllowedAgents, ...deniedAgents,
].map((agent) => agent.toLowerCase()));
const robotsParameters = new Set(['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after']);
// "none" means "noindex, nofollow": it only contradicts an expected follow.
const robotsConflicts = {
  follow: new Set(['index', 'all', 'indexifembedded', 'nofollow', 'none']),
  nofollow: new Set(['index', 'all', 'indexifembedded', 'follow']),
};
// Consume only complete values. A missing value may be followed by another rule or agent.
// Capture a colon after the value: in "max-snippet: 008: noindex", "008:" may be a prefix.
const valueRobotsParameter = /(?<=^|[\s:])(?:max-snippet\s*:\s*(?<snippet>[+-]?\d+)|max-video-preview\s*:\s*[+-]?\d+|max-image-preview\s*:\s*(?:none|standard|large))(?:(?<colon>\s*:)|(?=$|\s))/g;
// Only a zero snippet length matters to a verdict. Uppercase markers keep it in its scope
// without colliding with a directive, since robotsParts returns lowercase text.
const zeroSnippet = 'ZERO-SNIPPET';
const zeroSnippetOrPrefix = 'ZERO-SNIPPET-OR-PREFIX';
// Missing a prefix, even a malformed one, can make later rules look global.
const robotsAgentPrefix = /^([^\s,:]+)\s*:/;
const standaloneRobotsRules = new Set([
  'all', 'none', 'index', 'noindex', 'follow', 'nofollow', 'nosnippet', 'noimageindex',
  'indexifembedded', 'notranslate', 'noarchive', 'nocache', 'nopagereadaloud',
]);

function requireCheck(condition, message) {
  if (!condition) throw new Error(message);
}

// Report every independent problem at once, so that fixing one does not reveal the next.
function requireNone(problems) {
  requireCheck(!problems.length, problems.join(' / '));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// Response data may reach the report through a rule, a header or a parser error. Escape
// its control and bidirectional characters like JSON so they cannot alter the output.
function printable(text) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => character.split('')
    .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

function workerOrigin(value) {
  const origin = value?.trim();
  requireCheck(origin, 'Origine du Worker requise (--worker-origin ou WORKER_API_URL).');
  requireCheck(
    /^https:\/\/tankwars-api\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev(?::443)?\/?$/i.test(origin),
    'Origine du Worker invalide. Attendu https://tankwars-api.<compte>.workers.dev sur le port HTTPS 443.',
  );
  return new URL(origin).origin;
}

function protocolVersions() {
  const source = fs.readFileSync(new URL('../src/game/online/protocol.ts', import.meta.url), 'utf8');
  // The protocol module itself uses bundler-only imports. Read its numeric constants,
  // as the deployment health gate does, and fail if their format ever changes.
  const literal = (name) => {
    const matches = [...source.matchAll(new RegExp(`^export const ${name} = ([1-9]\\d*) as const;$`, 'gm'))];
    const value = Number(matches[0]?.[1]);
    requireCheck(matches.length === 1 && Number.isSafeInteger(value), `Constante de protocole illisible (${name}).`);
    return value;
  };
  return {
    protocolVersion: literal('ONLINE_PROTOCOL_VERSION'),
    minimumClientProtocolVersion: literal('MINIMUM_CLIENT_PROTOCOL_VERSION'),
  };
}

class BodyLimitError extends Error {}

function formatByteLimit(limit) {
  if (limit % (1024 * 1024) === 0) return `${limit / (1024 * 1024)} Mio`;
  if (limit % 1024 === 0) return `${limit / 1024} Kio`;
  return `${limit} octets`;
}

async function readBody(stream, limit = bodyLimit) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > limit) {
        const message = `Réponse de plus de ${formatByteLimit(limit)}.`;
        try {
          await reader.cancel();
        } catch (cause) {
          throw new BodyLimitError(`${message} Échec de l’annulation du flux.`, { cause });
        }
        throw new BodyLimitError(message);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function get(fetcher, url, spec, deadline) {
  const accept = spec.accept ?? (spec.types ? [...spec.types].join(', ') : '*/*');
  for (let attempt = 1; ; attempt++) {
    const signal = AbortSignal.timeout(deadline);
    try {
      const response = await fetcher(url, {
        method: 'GET', redirect: 'manual', signal,
        headers: { Accept: accept, 'Cache-Control': 'no-cache' },
      });
      const { status, headers } = response;
      const mime = mediaType(headers);
      if (status === (spec.status ?? 200) && spec.types?.has(mime)) {
        return { status, headers, mime, body: await readBody(response.body, spec.limit) };
      }
      // The status and headers already determine the verdict and retry policy.
      try {
        await response.body?.cancel();
      } catch (error) {
        console.warn('Échec de l’annulation du corps inutilisé', url, status, errorMessage(error));
      }
      if (attempt === 1 && retryable.has(status)) {
        if (status === 429 || status === 503) await timers.setTimeout(retryDelayMs);
        continue;
      }
      return { status, headers, mime };
    } catch (error) {
      if (error instanceof BodyLimitError) throw error;
      if (attempt === 2) {
        if (signal.aborted) throw new Error(`délai de ${deadline} ms dépassé (2 essais)`);
        throw error;
      }
    }
  }
}

function mediaType(headers) {
  return headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
}

function utf8(body, headers, isRobots) {
  const type = headers.get('content-type') ?? '';
  for (const [, charset] of type.matchAll(/;\s*charset\s*=\s*([^;]*)/gi)) {
    requireCheck(/^(?:utf-8|"utf-8")$/i.test(charset.trim()), 'encodage annoncé différent de UTF-8');
  }
  // Leave the initial BOM for parseRobots so it is stripped exactly once.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: isRobots }).decode(body);
}

function redirectDestination(response, from) {
  const location = response.headers.get('location');
  requireCheck(location, 'redirection sans Location');
  return new URL(location, from).href;
}

// Any other word could be a rule. In "nosnippet 1, 2020" the comma still separates two fields.
const monthName = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/;

// An RFC 822 comment can follow the calendar date directly, even in ISO format.
// A colon after the year can mark a crawler prefix, as in "Mon,21-Sep-20:all".
const isoCalendar = /^\d{4}-\d{2}-(?<day>\d{2})(?=$|[t\s,(])(?!\s*:)/;

// Share the calendar grammar with expiryTime. Only a weekday can precede the
// first comma in "Mon, 21 Sep 2020", never a rule such as "noindex".
function calendarDate(text) {
  const weekday = text.match(/^(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:s|nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?),[ \t]*/)?.[0] ?? '';
  const value = text.slice(weekday.length);
  const date = value.match(isoCalendar)
    ?? value.match(/^(?<day>\d{1,2})(?:[ \t]+|-)(?<month>[a-z]+)(?:[ \t]+|-)\d{2,4}(?=$|[\s,(])(?!\s*:)/)
    ?? value.match(/^(?<month>[a-z]+)[ \t]+(?<day>\d{1,2})(?:,[ \t]*|[ \t]+)\d{2,4}(?=$|[\s,(])(?!\s*:)/);
  if (!date) return;
  const { day, month } = date.groups;
  if (month && !monthName.test(month)) return;
  return { calendar: date[0], day: Number(day), length: weekday.length + date[0].length };
}

// Return undefined when a comment is never closed.
function skipSpacesAndComments(text, position, commentEnd) {
  while (position !== undefined && (text[position] === ' ' || text[position] === '\t' || text[position] === '(')) {
    position = text[position] === '(' ? commentEnd(position) : position + 1;
  }
  return position;
}

// A comment can separate RFC calendar fields, even without spaces. Only
// discard it once the whole date matches, so a comma can still start a rule.
function commentedCalendar(text, offset, commentEnd) {
  let position = offset;
  let prefix = '';
  // At most the weekday, day and month precede the year. Only the weekday can precede a whole ISO date.
  for (let i = 0; i < 3; i++) {
    const field = text.slice(position).match(/^(?:[a-z]+|\d{1,2})-?/)?.[0];
    if (!field) return;
    prefix += field;
    let start = position + field.length;
    position = skipSpacesAndComments(text, start, commentEnd);
    if (position === undefined) return;
    // The comma can follow a comment, as in "Mon (note), 21 Sep 2020".
    if (text[position] === ',') {
      prefix += ',';
      start = position + 1;
      position = skipSpacesAndComments(text, start, commentEnd);
      if (position === undefined) return;
    }
    if (position > start) prefix += ' ';
    const rest = text.slice(position);
    const end = (rest.match(isoCalendar) ?? rest.match(/^\d{2,4}(?=$|[\s,(])(?!\s*:)/))?.[0];
    if (!end) continue;
    const normalized = prefix + end;
    const date = calendarDate(normalized);
    if (date?.length === normalized.length) return { ...date, normalized, length: position + end.length - offset };
  }
}

// Only a complete clock time can hide a colon from the crawler prefix parser.
// 24:00 denotes the end of the day, but 24 is never a valid offset hour.
// Like Date.parse, require a two-digit hour after an ISO "T".
const timeToken = /^(?:\d{4}-\d{2}-\d{2}t(?=\d{2}:))?(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)$/;
const meridiemSuffix = /[ap](?:m|\.m\.)$/;
const twelveHourClock = /^(?:0?[1-9]|1[0-2]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?$/;
const offsetSuffix = /([+-])([01]?\d|2[0-3])(?::?([0-5]\d))?$/;
const namedZone = /(?<![a-z])(?:gmt|utc?|[ecmp][ds]t)$/;

function isDateToken(token, previous) {
  if (token.endsWith('z')) return token === 'z' ? timeToken.test(previous) : timeToken.test(token.slice(0, -1));
  // The same offset can stand alone or follow a clock, a named zone or AM/PM.
  const base = token.replace(offsetSuffix, '');
  // Date.parse also accepts a zone attached to fractional seconds in RFC dates.
  const zone = base.match(namedZone);
  if (zone) {
    const clock = base.slice(0, zone.index);
    return !clock || (clock.includes('.') && !clock.includes('t') && timeToken.test(clock));
  }
  // A separate offset follows a clock, AM/PM or a zone without an existing offset or Z.
  if (!base) {
    return previous !== '' && !previous.endsWith('z') && !offsetSuffix.test(previous)
      && (previous.search(meridiemSuffix) === 0 || isDateToken(previous, ''));
  }
  if (timeToken.test(base)) return true;
  const meridiemStart = base.search(meridiemSuffix);
  if (meridiemStart < 0) return false;
  if (meridiemStart === 0) return twelveHourClock.test(previous);
  // Date.parse accepts AM/PM directly after fractional seconds in a 12-hour clock.
  const clock = base.slice(0, meridiemStart);
  return clock.includes('.') && twelveHourClock.test(clock);
}

// Match nested RFC 822 comments once per value. Rescanning the rest of the
// line for every unmatched opening parenthesis would take quadratic time.
function dateCommentEnds(text) {
  const ends = new Map();
  const starts = [];
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\r' || char === '\n') {
      starts.length = 0;
      escaped = false;
    } else if (escaped) escaped = false;
    else if (char === '\\') escaped = true;
    else if (char === '(') starts.push(i);
    else if (char === ')' && starts.length) ends.set(starts.pop(), i + 1);
  }
  return ends;
}

// Treat comments and the optional comma before the time as spaces. Stop at
// the first non-date token so subsequent crawler names and rules stay intact.
export function* dateSeparators(text, position, commentEnd) {
  let pendingComma;
  let previous = '';
  while (position < text.length) {
    while (text[position] === ' ' || text[position] === '\t') position++;
    // Keep the comma and any following comments intact until a complete
    // clock confirms they belong to the date rather than the next field.
    if (!previous && pendingComma === undefined && text[position] === ',') {
      pendingComma = position++;
      continue;
    }
    if (text[position] === '(') {
      const end = commentEnd(position);
      if (end === undefined) return;
      if (pendingComma === undefined) {
        let blockEnd = end;
        if (!previous) {
          let next = end;
          while (text[next] === ' ' || text[next] === '\t' || text[next] === '(') {
            if (text[next] === '(') {
              const closing = commentEnd(next);
              if (closing === undefined) break;
              blockEnd = closing;
              next = closing;
            } else next++;
          }
          while (next < text.length && /\s/.test(text[next])) next++;
          // Keep a trailing colon detached from the date so nextRobotsRule does not turn the date into a crawler prefix.
          if (text[next] === ':') {
            yield [position, blockEnd, ' () '];
            return;
          }
        }
        yield [position, blockEnd];
        // Resume after the entire block already visited by the lookahead.
        position = blockEnd;
        continue;
      }
      position = end;
      continue;
    }
    const token = text.slice(position).match(/^[^\s,(]+/)?.[0];
    if (!token || !isDateToken(token, previous)) return;
    if (pendingComma !== undefined) {
      if (!/^\d{1,2}:/.test(token)) return;
      yield [pendingComma, position];
      pendingComma = undefined;
    }
    previous = token;
    position += token.length;
  }
}

function* robotsParts(value) {
  const text = value.toLowerCase();
  let commentEnds;
  const commentEnd = (position) => (commentEnds ??= dateCommentEnds(text)).get(position);
  let start = 0;
  let dateEnd = 0;
  let prefix = '';
  // Protect commas only inside an unavailable_after date and before its time.
  // In "Bingbot: all, 2020" the comma still separates two fields.
  for (const match of text.matchAll(/,|(?<=^|[\s,:])unavailable_after\s*:\s*/g)) {
    if (match.index < dateEnd) continue;
    if (match[0] === ',') {
      yield prefix + text.slice(start, match.index);
      prefix = '';
      start = match.index + 1;
      continue;
    }
    const offset = match.index + match[0].length;
    const date = calendarDate(text.slice(offset)) ?? commentedCalendar(text, offset, commentEnd);
    if (!date) continue;
    dateEnd = offset + date.length;
    if (date.normalized) {
      prefix += text.slice(start, offset) + date.normalized;
      start = dateEnd;
    }
    // Match the entire ISO timestamp, just as nextRobotsRule does.
    const timeStart = text[dateEnd] === 't' ? dateEnd - date.calendar.length : dateEnd;
    for (const [separator, end, replacement = ' '] of dateSeparators(text, timeStart, commentEnd)) {
      prefix += text.slice(start, separator) + replacement;
      start = end;
      dateEnd = end;
    }
  }
  yield prefix + text.slice(start);
}

// Group uncertain rules by their original cause. A later merged field can make
// the header ambiguous without changing the cause of an earlier conflict.
function robotsRules() {
  return {
    global: [], uncertain: new Map(), targeted: [],
    // Rules that forbid a Google snippet, or might depending on their scope.
    forbiddenSnippets: new Set(), uncertainSnippets: new Set(),
    ambiguous: false, expiresAt: Infinity, ambiguousExpiry: Infinity,
  };
}

function expiryTime(text) {
  if (/[^\S \t]/.test(text)) return NaN;
  // Date.parse rolls dates like February 31 into March. Check the calendar
  // day separately so the time zone offset cannot change it.
  const date = calendarDate(text);
  if (!date || new Date(date.calendar + ' GMT').getUTCDate() !== date.day) return NaN;
  // Only look for a zone after the calendar date so the year in "21-Sep-20" or
  // "21-Sep-2020" stays intact. With an ISO "T", Date.parse needs a full ±HH:MM or ±HHMM.
  const raw = text.slice(date.length);
  if (/[+-]\d+(?::\d+)?$/.test(raw) && !offsetSuffix.test(raw)) return NaN;
  const suffix = raw.replace(/(?<![a-z])([ap])\.m\.(?![a-z])/, '$1m')
    .replace(offsetSuffix, (_, sign, hours, minutes = '00') => sign + hours.padStart(2, '0') + ':' + minutes)
    // A space or a removed comment can separate an ISO clock from its zone.
    .replace(/^(t[\d:.]+)[ \t]+(?=[+-]\d{2}:\d{2}$|z$)/, '$1');
  const value = date.calendar + suffix;
  const hasZone = namedZone.test(suffix) || /(?:z|[+-]\d{2}:?\d{2}|\b[a-z]{2,4}t)$/i.test(suffix);
  if (hasZone || /^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(value);
  // A suffix such as "pm" is not ISO 8601. Leave it to the fallback below.
  const isoTimeSeparator = /^(\d{4}-\d{2}-\d{2})(?:t|[ \t]+)(?=\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$)/;
  if (isoTimeSeparator.test(value)) return Date.parse(value.replace(isoTimeSeparator, '$1T') + 'Z');
  return Date.parse(`${value} GMT`);
}

// Crawlers identify themselves with a product token (RFC 9110, section 10.1.5), such as
// archive.org_bot or Y!J-BRW. Any other prefix has an unknown scope, like "*:", and
// stays out of the report.
function robotsAgent(label) {
  return /^[\w!#$%&'*+.^`|~-]+$/.test(label) ? label : '*';
}

function nextRobotsRule(text) {
  let previous = '';
  for (const match of text.matchAll(/[^\s,]+/g)) {
    const token = match[0];
    if (standaloneRobotsRules.has(token)) return match.index;
    // In "23:30 GMT : all" the colon stands alone. "GMT:all" is a prefix.
    if (!isDateToken(token, previous) && (token.startsWith(':') || robotsAgentPrefix.test(text.slice(match.index)))) {
      return match.index;
    }
    previous = token;
  }
  return -1;
}

function addRobotsRules(result, value, { agent, ambiguous = false, inlineAgents = false } = {}) {
  // Keep multiword dates together, but stop at a new parameter or standalone rule.
  const parts = value.split(/(?<=^|[\s:])unavailable_after\s*:\s*/);
  for (const [index, part] of parts.entries()) {
    let rules = part;
    if (index > 0) {
      const next = nextRobotsRule(part);
      const date = next < 0 ? part : part.slice(0, next);
      const timestamp = expiryTime(date.trimEnd());
      if (!agent || agent === 'googlebot') {
        if (timestamp < result.expiresAt) result.expiresAt = timestamp;
      } else if (ambiguous && timestamp < result.ambiguousExpiry) {
        result.ambiguousExpiry = timestamp;
      }
      if (next < 0) continue;
      rules = part.slice(next);
    }
    // Removing a parameter can leave consecutive prefixes ("googlebot: yandex: all").
    // Read each prefix as a separate token so the last one scopes the next rule.
    // A value that may itself be a prefix leaves the scope unknown, like "*:". Keeping the previous
    // crawler could hide a noindex, and switching to the new one could hide an expired Googlebot date.
    const cleaned = rules.replace(valueRobotsParameter, (...match) => {
      const { snippet, colon } = match.at(-1);
      // In "max-snippet: 0:", the zero is either the length or the name of the next crawler.
      const marker = Number(snippet) === 0 ? ` ${colon ? zeroSnippetOrPrefix : zeroSnippet}` : '';
      return marker + (colon ? ' *: ' : ' ');
    }).replace(/\s*:\s*/g, ': ');
    let emptyPrefix = false;
    let missingValue = false;
    for (const token of cleaned.split(/\s+/)) {
      if (!token) continue;
      if (token.endsWith(':')) {
        const label = token.slice(0, -1);
        if (inlineAgents && !robotsParameters.has(label)) {
          // An empty HTTP prefix also maps to '*' and ends the previous crawler's scope.
          agent = robotsAgent(label);
          ambiguous = agent === '*';
          if (ambiguous) result.ambiguous = true;
          emptyPrefix = !label;
          missingValue = false;
        } else missingValue = true;
        continue;
      }
      const isZeroSnippet = token === zeroSnippet || token === zeroSnippetOrPrefix;
      if (isZeroSnippet || token === 'nosnippet') {
        // As for a deadline, a continuation of the Googlebot list applies to Google even if it is global.
        const appliesToGoogle = !agent || agent === 'googlebot';
        const rule = isZeroSnippet ? 'max-snippet:0' : token;
        if (appliesToGoogle && !missingValue && token !== zeroSnippetOrPrefix) result.forbiddenSnippets.add(rule);
        else if (appliesToGoogle || ambiguous) result.uncertainSnippets.add(rule);
      }
      if (isZeroSnippet) continue;
      // A missing parameter value makes the snippet reading uncertain, but does not
      // turn a named crawler's other permissions or exclusions into global rules.
      const invalidPrefix = emptyPrefix || (missingValue && !agent);
      if (ambiguous || invalidPrefix) {
        const reason = invalidPrefix ? 'après un paramètre ou un préfixe invalide' : 'après un robot nommé ou *:';
        if (!result.uncertain.has(reason)) result.uncertain.set(reason, new Set());
        result.uncertain.get(reason).add(token);
      } else if (agent) result.targeted.push({ agent, rule: token });
      else result.global.push(token);
    }
  }
  return agent;
}

function robotsHeaders(headers) {
  const result = robotsRules();
  let agent;
  for (const part of robotsParts(headers.get('x-robots-tag') ?? '')) {
    let value = part.trim();
    const label = value.match(robotsAgentPrefix);
    const explicitAgent = label && !robotsParameters.has(label[1]);
    if (explicitAgent) {
      agent = robotsAgent(label[1]);
      value = value.slice(label[0].length).trim();
    }
    // Fetch, Cloudflare Pages and intermediaries (RFC 9110, section 5.3) may merge
    // repeated fields. Only an unprefixed continuation could also be a new global
    // field. An explicit agent resolves its own scope.
    // Google documents global rules without a prefix, not a "*:" scope.
    const ambiguous = agent === '*' || (!explicitAgent && Boolean(agent && value));
    if (ambiguous) result.ambiguous = true;
    agent = addRobotsRules(result, value, { agent, ambiguous, inlineAgents: true });
  }
  return result;
}

function pageRobots(metas) {
  const result = robotsRules();
  for (const meta of metas) {
    const name = meta.get('name').trim().toLowerCase();
    // Preserve punctuation in names like archive.org_bot, but keep controls out of diagnostics.
    if (/[\s\p{Cc}\p{Cf}]/u.test(name)) continue;
    if (!robotMetaNames.has(name) && !/(?:bot|^googleother)(?:-.+)?$/.test(name)) continue;
    for (const part of robotsParts(meta.get('content'))) {
      addRobotsRules(result, part.trim(), { agent: name === 'robots' ? undefined : name });
    }
  }
  return result;
}

function requireRobots({ global, uncertain, targeted, ambiguous }, follow, source, { optional = false } = {}) {
  const conflict = robotsConflicts[follow];
  const globalConflict = global.find((rule) => conflict.has(rule));
  if (optional) {
    // Partial HTTP rules on the 404 and mirror must still agree with the HTML.
    requireCheck(!globalConflict, `${source} global ${globalConflict} contredit noindex, ${follow} dans le HTML`);
  } else {
    const prefix = globalConflict ? `Conflit global (${globalConflict}) — ` : '';
    const hint = ambiguous ? ' (portée globale invérifiable après un préfixe)' : '';
    requireCheck(!globalConflict && global.includes('noindex') && global.includes(follow),
      `${prefix}${source} attendu noindex, ${follow}; observé ${global.join(', ') || 'absent'}${hint}`);
  }

  const target = targeted.find(({ rule }) => conflict.has(rule));
  if (target) throw new Error(`${source} pour ${target.agent} — ${target.rule} contredit noindex, ${follow}`);

  // Not every engine keeps the most restrictive rule (Yandex favours allow rules),
  // so a rule that would contradict the exclusion if global prevents certifying it.
  const doubtful = [];
  for (const [reason, rules] of uncertain) {
    const conflicts = [...rules].filter((rule) => conflict.has(rule));
    if (conflicts.length) doubtful.push(`${conflicts.join(', ')} (${reason})`);
  }
  requireCheck(!doubtful.length, `${source} invérifiable : portée globale possible de ${doubtful.join(' et de ')}` +
    `, en contradiction avec noindex, ${follow}`);
}

function requirePageRobots({ metas, headMetas }, headers, follow) {
  // Google also reads body tags. Reject conflicts anywhere but require a complete head.
  requireRobots(pageRobots(metas), follow, 'robots HTML');
  requireRobots(pageRobots(headMetas), follow, 'robots HTML dans <head>');
  requireRobots(robotsHeaders(headers), follow, 'X-Robots-Tag', { optional: follow === 'follow' });
}

// HTTP only allows SP and HTAB as optional whitespace (RFC 9110, section 5.6.3).
function trimHttpWhitespace(value) {
  let start = 0;
  let end = value.length;
  while (value[start] === ' ' || value[start] === '\t') start++;
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
  return value.slice(start, end);
}

// Commas inside a target or quoted parameter are data. Group suspect quoted spans
// for diagnostics too, since a misplaced quote makes the link boundary unreliable.
function splitLinks(value) {
  const links = [];
  let start = 0;
  let closing;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (closing === '"' && char === '\\') i++;
    else if (closing) {
      if (char === closing) closing = undefined;
    } else if (char === '<') closing = '>';
    else if (char === '"') closing = '"';
    else if (char === ',') {
      links.push(trimHttpWhitespace(value.slice(start, i)));
      start = i + 1;
    }
  }
  links.push(trimHttpWhitespace(value.slice(start)));
  return links;
}

// Remember whether a quoted value ends at a closing quote so an incomplete value
// can still inform the other diagnostics. An unquoted one can hold spaces, as in RFC 8288,
// appendix B.3, but ends here before the next "name=" so that a missing ";" does not hide it.
// It also ends before a bare hreflang so its empty value can be reported.
// Capture the whitespace around a name and after a quoted value for diagnostics without losing the declared value.
// Read whole words separated by HTTP whitespace. Trying the rest of the parameter
// at every space would rescan long runs of spaces and tabs quadratically.
const linkParameter = /(?:(?<separator>;)(?<beforeName>\s*))?(?<name>[^\s=;"]+)(?:(?<beforeEquals>\s*)=[ \t]*(?:"(?<quoted>(?:[^"\\]|\\.)*)(?:(?<closingQuote>")(?<afterQuoted>\s*))?|(?<unquoted>[^; \t]+(?:[ \t]+(?![^\s=;"]+\s*=|hreflang(?![^\s;]))[^; \t]+)*))?)?/gi;
const nonHttpWhitespace = /[^\S \t]/;
const badBoundary = 'espacement non HTTP après la cible ou une valeur';
const httpToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function hasMisplacedQuote(parameters, matches) {
  let end = 0;
  for (const match of matches) {
    const { name, quoted, closingQuote, unquoted } = match.groups;
    // A quote can open only at the start of a parameter's value (RFC 8288, appendix B.3).
    if (/["<]/.test(parameters.slice(end, match.index)) || name.includes('<') || /["<]/.test(unquoted ?? '')) return true;
    end = match.index + match[0].length;
    if (quoted === undefined) continue;
    if (!closingQuote) return true;
    // A later opening quote can close a value that has swallowed a link target.
    if (quoted.includes('<') && !/^\s*(?:;|$)/.test(parameters.slice(end))) return true;
  }
  return /["<]/.test(parameters.slice(end));
}

const declaresVariants = ({ relations, hreflangs }) => relations.includes('alternate') && hreflangs.length > 0;
const checkedRelation = (link, variants) => link.relations.includes('canonical') || (variants && declaresVariants(link));

// URL.parse can repair characters, malformed http(s) schemes or raw brackets that are invalid
// in URI references. Validate each RFC 3986 component before normalizing targets and anchors
// (RFC 8288, sections 3.1 and 3.2; RFC 3986, sections 3.2–3.5).
const malformedHttpScheme = /^https?:(?!\/\/[^/])/i;
const uriReferenceParts = /^(?:(?<scheme>[^:/?#]+):)?(?:\/\/(?<authority>[^/?#]*))?(?<path>[^?#]*)(?:\?(?<query>[^#]*))?(?:#(?<fragment>.*))?$/s;
const uriScheme = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const uriUserinfo = /^(?:[A-Za-z0-9!$&'()*+,.:;=_~-]|%[0-9A-Fa-f]{2})*$/;
const uriRegName = /^(?:[A-Za-z0-9!$&'()*+,.;=_~-]|%[0-9A-Fa-f]{2})*$/;
const uriIpFuture = /^v[0-9A-Fa-f]+\.[A-Za-z0-9!$&'()*+,.:;=_~-]+$/i;
const uriPath = /^(?:[A-Za-z0-9!$&'()*+,./:;=@_~-]|%[0-9A-Fa-f]{2})*$/;
const uriQueryOrFragment = /^(?:[A-Za-z0-9!$&'()*+,./:;=?@_~-]|%[0-9A-Fa-f]{2})*$/;

function isValidUriAuthority(authority) {
  const at = authority.indexOf('@');
  if (at !== -1 && (authority.indexOf('@', at + 1) !== -1 || !uriUserinfo.test(authority.slice(0, at)))) return false;
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close === -1) return false;
    const inner = hostPort.slice(1, close);
    const rest = hostPort.slice(close + 1);
    if (rest && !/^:\d*$/.test(rest)) return false;
    return uriIpFuture.test(inner) || (/^[0-9A-Fa-f:.]+$/.test(inner) && URL.canParse(`http://[${inner}]/`));
  }
  const colon = hostPort.indexOf(':');
  if (colon === -1) return uriRegName.test(hostPort);
  return uriRegName.test(hostPort.slice(0, colon)) && /^\d*$/.test(hostPort.slice(colon + 1));
}

// The response supplies http or https to a reference without a scheme, and both require a host
// (RFC 9110, section 4.2). URL.parse refuses "//:443/", but turns the first path segment of "///host/" into a host.
function isValidUriReference(value) {
  if (malformedHttpScheme.test(value)) return false;
  const { scheme, authority, path, query, fragment } = uriReferenceParts.exec(value).groups;
  if (scheme !== undefined && !uriScheme.test(scheme)) return false;
  if (authority !== undefined && !isValidUriAuthority(authority)) return false;
  if (scheme === undefined && authority === '') return false;
  if (!uriPath.test(path)) return false;
  if (scheme === undefined && authority === undefined && /^[^/]*:/.test(path)) return false;
  if (query !== undefined && !uriQueryOrFragment.test(query)) return false;
  if (fragment !== undefined && !uriQueryOrFragment.test(fragment)) return false;
  return true;
}

function linkAnchorContext(value, wellFormed, responseUrl) {
  if (!isValidUriReference(value)) return 'invalid';
  const context = URL.parse(value, responseUrl);
  if (!context) return 'invalid';
  // Keep checking a malformed anchor, such as an unquoted ./, that still names
  // this page. Only a well-formed one can establish a different context.
  if (context.href === responseUrl) return 'current';
  return wellFormed ? 'other' : 'invalid';
}

// Keep the links that describe the response itself. An anchor can name another context.
function parseHttpLinks(headers, responseUrl, { variants = true } = {}) {
  const links = [];
  const boundaryProblems = new Set();
  for (const link of splitLinks(headers.get('link') ?? '')) {
    const [target, href] = link.match(/^(?:<([^<>]*)>|[^\s;]*)/);
    // A second opening bracket can hide another link. Its anchor cannot establish
    // the context of the damaged segment, so diagnose it before filtering anchors.
    if (link.startsWith('<') && href === undefined) {
      boundaryProblems.add(`en-tête HTTP Link invérifiable (cible non fermée dans ${observedJson(link)})`);
      continue;
    }
    const parameters = link.slice(target.length);
    const matches = [...parameters.matchAll(linkParameter)];
    if ((href === undefined && /["<]/.test(target)) || hasMisplacedQuote(parameters, matches)) {
      boundaryProblems.add(`en-tête HTTP Link invérifiable (guillemet manquant ou mal placé dans ${observedJson(link)})`);
    }
    // Only hreflang can be repeated, for a target available in several languages.
    let rel;
    let context;
    const hreflangs = [];
    const lostRelations = [];
    const parameterProblems = [];
    // The algorithm of appendix B.3 stops at the first missing ";" or at whitespace that HTTP does not
    // allow before one. Read on to report what the link declares, but remember why other readers may lose it.
    let boundary = parameters.match(/^\s*/)[0];
    let lost;
    let malformed;
    for (const [index, { groups }] of matches.entries()) {
      const { separator, beforeName, beforeEquals, quoted, afterQuoted, unquoted } = groups;
      const next = matches[index + 1]?.groups;
      const fusedUnquoted = unquoted !== undefined && Boolean(next && !next.separator);
      if (!separator) lost ??= 'point-virgule manquant';
      else if (nonHttpWhitespace.test(boundary)) lost ??= badBoundary;
      boundary = afterQuoted ?? '';
      const value = quoted?.replace(/\\(.)/g, '$1') ?? unquoted;
      const name = groups.name.toLowerCase();
      const spacingProblems = [[beforeName, 'avant le nom'], [beforeEquals, 'avant =']]
        .filter(([whitespace]) => nonHttpWhitespace.test(whitespace ?? ''))
        .map(([, place]) => [name, 'espacement non HTTP ' + place]);
      // RFC 8288 section 3 requires a token for an unquoted value. The permissive
      // reader can swallow a fused parameter, leaving no canonical or variant to check.
      // Misplaced quotes and target delimiters already have their own diagnostic.
      if (name === 'hreflang' || (name === 'rel' && rel === undefined)) {
        parameterProblems.push(...spacingProblems);
        if (unquoted && !/["<]/.test(unquoted) && !httpToken.test(unquoted)) {
          parameterProblems.push([name, 'valeur non citée invalide']);
        }
      }
      // RFC 8288 B.2/B.3 use the first anchor even when it is empty and resolves to this page.
      if (name === 'hreflang') {
        hreflangs.push(value ?? '');
        malformed ??= lost ?? (fusedUnquoted ? 'point-virgule manquant' : undefined);
      } else if (name === 'anchor') {
        if (!lost && context === undefined) {
          const wellFormed = !spacingProblems.length && !fusedUnquoted && (!unquoted || httpToken.test(unquoted));
          context = linkAnchorContext(value ?? '', wellFormed, responseUrl);
          parameterProblems.push(...spacingProblems);
        }
      } else if (name === 'rel' && value !== undefined) {
        if (lost) lostRelations.push(value);
        else rel ??= value;
      } else continue;
      malformed ??= lost;
    }
    if (nonHttpWhitespace.test(boundary)) malformed ??= badBoundary;
    if (context === 'other') continue;
    const relations = (rel ?? lostRelations.join(' ')).toLowerCase().split(/[ \t]+/);
    if (context === 'invalid' && checkedRelation({ relations, hreflangs }, variants)) {
      boundaryProblems.add(`en-tête HTTP Link invérifiable (paramètre anchor invalide dans ${observedJson(link)})`);
      continue;
    }
    links.push({
      relations, hreflangs,
      href: href === undefined || !isValidUriReference(href) ? undefined : URL.parse(href, responseUrl)?.href,
      malformed, parameterProblems, source: link,
    });
  }
  return { links, boundaryProblems };
}

function malformedLinkProblems(httpLinks, { variants = true } = {}) {
  const problems = new Set();
  for (const link of httpLinks) {
    const source = observedJson(link.source);
    // A lost parameter or a misspaced anchor matters when the link declares a canonical or variant.
    const checked = checkedRelation(link, variants);
    if (link.malformed && checked) problems.add(`en-tête HTTP Link mal formé (${link.malformed} dans ${source})`);
    for (const [name, problem] of link.parameterProblems) {
      if ((name === 'hreflang' && !variants) || (name === 'anchor' && !checked)) continue;
      problems.add(`en-tête HTTP Link mal formé (${problem} pour ${name} dans ${source})`);
    }
  }
  return [...problems];
}

function canonicalProblems({ canonicals }, httpLinks, url) {
  const problems = [];
  if (canonicals.length !== 1 || canonicals[0].get('href') !== url) problems.push(`canonique absente ou divergente (attendu ${url})`);
  if (canonicals.length === 1) {
    for (const attribute of ['hreflang', 'lang', 'media', 'type']) {
      if (canonicals[0].has(attribute)) problems.push('canonique HTML ignorée à cause de l’attribut ' + attribute);
    }
  }
  if (httpLinks.some(({ relations, href }) => relations.includes('canonical') && href !== url)) {
    problems.push(`canonique HTTP divergente (attendu ${url})`);
  }
  return problems;
}

// The reference comes from the official paths, never from the response being checked.
function officialAlternates(url) {
  const path = url.slice(officialOrigin.length).replace(/^\/fr\//, '/');
  const english = officialOrigin + path;
  return new Map([['en', english], ['fr', officialOrigin + '/fr' + path], ['x-default', english]]);
}

// Each source has the same reference, so agreeing with it also proves that both pages of a
// pair are reciprocal and that the sitemap agrees with the HTML.
function alternateProblems(source, url, observed, { partial = false } = {}) {
  const expected = officialAlternates(url);
  const seen = new Set();
  const duplicates = new Set();
  const extras = new Set();
  const misdirected = new Set();
  const conditional = new Set();
  for (const { hreflang, href, media } of observed) {
    const language = hreflang.toLowerCase();
    const target = expected.get(language);
    // Google asks not to combine hreflang with media, so such a link cannot stand for a variant.
    if (media) {
      conditional.add(target ? language : JSON.stringify(language));
      continue;
    }
    if (!target) {
      extras.add(JSON.stringify(language));
      continue;
    }
    if (seen.has(language)) duplicates.add(language);
    seen.add(language);
    if (href !== target) misdirected.add(`${language} → ${href ? JSON.stringify(href) : 'sans URL'} au lieu de ${target}`);
  }
  const details = [
    ['manquantes', partial ? [] : [...expected.keys()].filter((language) => !seen.has(language))],
    ['en double', partial ? [] : [...duplicates]],
    ['inattendues', [...extras]],
    ['mal ciblées', [...misdirected]],
    ['avec un attribut media', [...conditional]],
  ].filter(([, variants]) => variants.length).map(([label, variants]) => `${label} : ${variants.join(', ')}`);
  return details.length ? [`variantes ${source} divergentes pour ${url} (${details.join(' ; ')})`] : [];
}

function pageAlternateProblems({ alternates }, httpLinks, url) {
  const http = httpLinks.filter(declaresVariants)
    .flatMap(({ hreflangs, href }) => hreflangs.map((hreflang) => ({ hreflang, href })));
  return [...alternateProblems('HTML', url, alternates), ...alternateProblems('HTTP Link', url, http, { partial: true })];
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
// These keywords denote value, list or set objects, which the probe cannot use as nodes.
const foreignKeyword = (object) => ['@value', '@list', '@set'].find((keyword) => keyword in object);
const isNode = (value) => isObject(value) && !foreignKeyword(value);
const asList = (value) => Array.isArray(value) ? value : [value];
// JSON-LD processors reject the whole document when @type holds anything but strings.
const hasValidType = (node) => !('@type' in node) || asList(node['@type']).every((type) => typeof type === 'string');

const isText = (value) => typeof value === 'string';

// Neither the byte limit nor JSON.parse bounds the depth to what Array.flat or
// recursive calls can handle. Push siblings in reverse to preserve source order.
function pushReversed(pending, items) {
  for (let index = items.length - 1; index >= 0; index--) pending.push(items[index]);
}

function* jsonValues(value, { unwrapSets = false } = {}) {
  const pending = [value];
  while (pending.length) {
    const member = pending.pop();
    if (Array.isArray(member)) pushReversed(pending, member);
    else if (unwrapSets && isObject(member)) {
      // Unfold before deciding if this is a set. Keep invalid nodes for collectNodes to diagnose.
      const { node = member } = unfoldNode(member);
      if ('@set' in node) pending.push(node['@set']);
      else yield node;
    } else yield member;
  }
}

const unwrap = (value) => jsonValues(value, { unwrapSets: true });

const shownJsonLength = 200;

// Node 24 can parse deeper JSON than it can stringify. Keep the diagnostic even then.
function observedJson(value) {
  try {
    const json = JSON.stringify(value);
    if (json.length <= shownJsonLength) return json;
    const code = json.charCodeAt(shownJsonLength - 1);
    const cut = code >= 0xd800 && code <= 0xdbff ? shownJsonLength - 1 : shownJsonLength;
    return json.slice(0, cut) + '…';
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return 'valeur trop profonde pour être affichée';
  }
}

// Only @context can stand beside the reverse properties. Whether text is a reference depends on the context.
// Under the Schema.org context, id is a keyword alias and cannot name a reverse property (JSON-LD 1.1 API, §5.1.2).
const isReverseMap = (value, inheritedContext) => {
  if (!isObject(value) || !hasSupportedLocalContext(value)) return false;
  const aliasesId = isSchemaContext(effectiveContext(value, inheritedContext));
  return Object.entries(value).every(([property, targets]) => property === '@context'
    || (!property.startsWith('@') && !(aliasesId && property === 'id')
      && unwrap(targets).every((target) => target === null || isText(target) || isNode(target))));
};

// Expansion step 13.4 rejects other values for these keywords. Some positions only drop the values found in
// @included, but the grammar (JSON-LD 1.1, section 9.13) allows nothing but nodes there.
const keywordValues = [
  ['@id', 'une chaîne', isText],
  ['@index', 'une chaîne', isText],
  ['@language', 'une chaîne', isText],
  ['@direction', '« ltr » ou « rtl »', (value) => value === 'ltr' || value === 'rtl'],
  ['@value', 'une valeur scalaire ou null, sauf pour @json',
    (value, node) => node['@type'] === '@json' || value === null || typeof value !== 'object'],
  ['@included', 'un nœud ou un tableau de nœuds', (value) => unwrap(value).every(isNode)],
  // Sections 9.2 and 9.4 also allow nothing but nodes in @graph. Processors such as jsonld.js reject text, numbers
  // and null as its value, though expansion only drops them from arrays. The probe accepts well-formed value,
  // list and set objects there, so leave those to graphKeywordProblem.
  ['@graph', 'un nœud ou un tableau de nœuds', (value) => jsonValues(value).every(isObject)],
];

function validateKeywordValues(node, context) {
  const problems = keywordValues.filter(([keyword, , isValid]) => keyword in node && !isValid(node[keyword], node))
    .map(([keyword, expected]) => `${keyword} invalide (attendu ${expected}, observé ${observedJson(node[keyword])})`);
  const reverse = node['@reverse'];
  if (isReverseMap(reverse, context)) return { problems, reverse };
  if ('@reverse' in node) {
    problems.push(`@reverse invalide (attendu un objet de propriétés inverses qui désignent des nœuds, observé ${observedJson(reverse)})`);
  }
  return { problems };
}

// Expansion drops ordinary properties with a null value and unqualified terms
// without a vocabulary. An empty array can still leave a property in the map.
const expandsProperty = (node, key, context) => node[key] !== null && (isSchemaContext(context) || key.includes(':'));

function graphKeywordProblem(node, context) {
  const form = foreignKeyword(node);
  if (!form) return;
  if ('@type' in node && (form !== '@value' || '@id' in node)) return `${form} inattendu`;
  // Expansion steps 15 and 17 reject these combinations even on objects with no @type. Step 13.4.11
  // would drop an @list found here first, but the grammar (JSON-LD 1.1, section 9.7) forbids them
  // and processors such as jsonld.js and PyLD reject the whole document. They only let an empty
  // @reverse through, which the grammar forbids too.
  // Standalone value, set and list objects can be valid and do not represent the nodes we seek.
  const conflict = ['@set', '@list', '@graph', '@id', '@included', '@reverse'].find((keyword) => keyword !== form && keyword in node);
  if (conflict) return `${form} incompatible avec ${conflict}`;
  if (form === '@value') {
    const type = node['@type'];
    if (type !== undefined) {
      const qualifier = ['@language', '@direction'].find((key) => key in node);
      if (qualifier) return `@type incompatible avec ${qualifier}`;
      // A literal has one datatype, either @json or a term expanding to an IRI.
      if (type !== '@json' && (!isText(type) || !type || /[\s\p{Cc}]/u.test(type) || /^(?:@|_:)/.test(type)
        || malformedHttpScheme.test(type)
        || ((!isSchemaContext(context) || type.includes(':')) && (!URL.canParse(type) || !isValidIri(type))))) {
        return '@type invalide pour @value';
      }
    }
    if ('@language' in node && node['@value'] !== null && !isText(node['@value'])) return '@value incompatible avec @language';
  }
  // Without a vocabulary, unqualified terms disappear during expansion.
  const property = Object.keys(node).find((key) => {
    if (key === '@language' || key === '@direction') return form !== '@value';
    return !/^@[a-z]+$/i.test(key) && expandsProperty(node, key, context);
  });
  if (property !== undefined) return `${form} incompatible avec ${property}`;
}

// The expected nodes and the properties that identify them. Texts, quantities and the
// version stay out: the published site can legitimately differ from this checkout.
function expectedNodes(url) {
  const path = url.slice(officialOrigin.length);
  const home = officialOrigin + (path.startsWith('/fr/') ? '/fr/' : '/');
  if (url === home) {
    return [
      { types: ['VideoGame', 'WebApplication'], id: gameId, references: { url } },
      { types: ['SoftwareSourceCode'], references: { codeRepository: repositoryUrl, targetProduct: gameId } },
    ];
  }
  const [type, fragment] = {
    guide: ['HowTo', '#howto'], weapons: ['ItemList', '#weapons'], faq: ['FAQPage', '#faq'],
  }[path.split('/').at(-2)];
  return [
    { types: [type], id: url + fragment, references: { url } },
    { types: ['BreadcrumbList'], trail: [home, url] },
  ];
}

// The probe does not resolve contexts: any other one could give the types another meaning.
const isSchemaContext = (context) => context === schemaContext || context === schemaContext + '/';
const hasSupportedLocalContext = (node) => !('@context' in node) || isSchemaContext(node['@context']);
const effectiveContext = (node, inheritedContext) => '@context' in node ? node['@context'] : inheritedContext;
const unsupportedContext = (node) =>
  `avec un @context local non pris en charge (attendu le contexte hérité ou ${schemaContext}, observé ${observedJson(node['@context'])})`;

// In the supported context, both bare terms and schema: use the Schema.org vocabulary.
// Schema.org recommends recognizing the absolute HTTP and HTTPS forms as well.
function schemaTypes(node, context) {
  const knownContext = isSchemaContext(context);
  const types = new Set();
  for (const type of asList(node['@type'])) {
    if (!isText(type)) continue;
    const absolute = /^https?:\/\/schema\.org\/(.+)$/.exec(type);
    if (absolute) types.add(absolute[1]);
    else if (knownContext) types.add(type.replace(/^schema:/, ''));
  }
  return types;
}

// Keep raw values here. An explicit null item, an omitted item and an array of
// items have different meanings for a breadcrumb, even on its last step.
function schemaProperties(node, property, context) {
  const keys = [`http://schema.org/${property}`, `${schemaContext}/${property}`];
  if (isSchemaContext(context)) keys.push(property, `schema:${property}`);
  return keys.filter((key) => Object.hasOwn(node, key)).map((key) => node[key]);
}

const singleValueKeywords = new Set(['@id', '@index', '@graph', '@reverse', '@list', '@set', '@language', '@direction']);
const hasNonNullValue = (value) => jsonValues(value).some((member) => member !== null);

const collidingIds = 'avec une collision de mots-clés (@id et son alias id dans le même nœud)';

// JSON-LD expansion step 14 folds these properties into the enclosing node. Only
// the context on that node applies, since step 13 skips @context in nested maps.
// The Schema.org context also defines id as an alias of @id: read both as the same keyword,
// which step 13.4.2 allows only once per node, even with equal values.
function unfoldNode(node, inheritedContext) {
  const aliasesId = isSchemaContext(effectiveContext(node, inheritedContext));
  const usesAlias = aliasesId && 'id' in node;
  if (usesAlias && '@id' in node) return { problem: collidingIds };
  if (!usesAlias && !('@nest' in node)) return { node };
  const unfolded = { __proto__: null, ...node };
  let idKey = '@id';
  if (usesAlias) {
    idKey = 'id';
    unfolded['@id'] = node.id;
    delete unfolded.id;
  }
  if (!('@nest' in node)) return { node: unfolded };
  delete unfolded['@nest'];

  const pending = [];
  const merged = new Set();
  const emptyOrdinary = [];
  pushReversed(pending, asList(node['@nest']));
  while (pending.length) {
    const member = pending.pop();
    if (!isObject(member) || '@value' in member) {
      return { problem: `avec un @nest invalide (attendu un objet ou un tableau d’objets sans @value, observé ${observedJson(member)})` };
    }
    for (const [key, value] of Object.entries(member)) {
      if (key === '@context' || key === '@nest') continue;
      const property = aliasesId && key === 'id' ? '@id' : key;
      // Null and empty arrays contribute no values to ordinary properties during expansion,
      // though an empty array can still leave a property key on a value, list, set or graph wrapper.
      const ordinary = !property.startsWith('@');
      if (ordinary && !hasNonNullValue(value)) {
        if (value !== null) emptyOrdinary.push([property, value]);
        continue;
      }
      if (!(property in unfolded) || (ordinary && !merged.has(property) && !hasNonNullValue(unfolded[property]))) {
        unfolded[property] = value;
        if (property === '@id') idKey = key;
        continue;
      }
      if (property === '@id' && key !== idKey) return { problem: collidingIds };
      if (singleValueKeywords.has(property)) return { problem: `avec un @nest invalide (${property} répété dans le même nœud)` };
      // Copy the original array only once, even when many nests contribute to the same property.
      if (!merged.has(property)) {
        unfolded[property] = [...asList(unfolded[property])];
        merged.add(property);
      }
      for (const item of asList(value)) unfolded[property].push(item);
    }
    if ('@nest' in member) pushReversed(pending, asList(member['@nest']));
  }
  if (foreignKeyword(unfolded) || '@graph' in unfolded) {
    for (const [property, value] of emptyOrdinary) {
      if (!(property in unfolded) || unfolded[property] === null) unfolded[property] = value;
    }
  }
  return { node: unfolded };
}

function readSetWrapper(node, inheritedContext) {
  if (!hasSupportedLocalContext(node)) return { problems: [unsupportedContext(node)] };
  const context = effectiveContext(node, inheritedContext);
  const conflict = graphKeywordProblem(node, context);
  if (conflict) return { problems: [`avec un nœud invalide (${conflict})`] };
  const { problems } = validateKeywordValues(node, context);
  // An invalid @index leaves the members readable, just as on an @id reference.
  return { set: node['@set'], context, problems: problems.map((problem) => 'avec un ' + problem) };
}

// References can be URLs or nodes with an identity. Process their local context before reading @id.
function readReference(value, inheritedContext, { allowSet = false } = {}) {
  if (!isObject(value)) return { value, readable: true };
  const unfolded = unfoldNode(value, inheritedContext);
  if (unfolded.problem) return { problems: [unfolded.problem] };
  const { node } = unfolded;
  if (allowSet && '@set' in node) return readSetWrapper(node, inheritedContext);
  if (!hasSupportedLocalContext(node)) return { problems: [unsupportedContext(node)] };
  const context = effectiveContext(node, inheritedContext);
  if (!isNode(node) || !hasValidType(node)) return { readable: true };
  const problems = uncountedNodeProblems(node, context);
  return { value: node['@id'], problems, readable: !('@id' in node) || isText(node['@id']) };
}

// HTML determines the document base URL from the first <base href> in tree order,
// falling back to the served URL when parsing fails or yields data:/javascript:/vbscript:.
function documentBaseUrl(baseHref, url) {
  if (baseHref === undefined) return url;
  const parsed = URL.parse(baseHref, url);
  if (!parsed || parsed.protocol === 'data:' || parsed.protocol === 'javascript:' || parsed.protocol === 'vbscript:') return url;
  return parsed.href;
}

// RFC 3986, section 5.2.4, including non-hierarchical paths from <base href>.
function removeDotSegments(path) {
  const output = [];
  let i = 0;
  const len = path.length;
  while (i < len) {
    if (path.startsWith('../', i)) i += 3;
    else if (path.startsWith('./', i)) i += 2;
    else if (path.startsWith('/./', i)) i += 2;
    else if (i + 2 === len && path.startsWith('/.', i)) { output.push('/'); break; }
    else if (path.startsWith('/../', i)) { i += 3; output.pop(); }
    else if (i + 3 === len && path.startsWith('/..', i)) { output.pop(); output.push('/'); break; }
    else if ((i + 1 === len && path[i] === '.') || (i + 2 === len && path.startsWith('..', i))) break;
    else {
      const next = path.indexOf('/', i + (path[i] === '/' ? 1 : 0));
      if (next === -1) { output.push(path.slice(i)); break; }
      output.push(path.slice(i, next));
      i = next;
    }
  }
  return output.join('');
}

// Compare identifiers as JSON-LD expands them (JSON-LD 1.1 API, section 5.2.2). Absolute IRIs stay
// as written, and relative ones only go through the basic algorithm of RFC 3986, section 5.2.
// URL.parse would also normalize case, ports and encoding, which merges IRIs that RDF keeps distinct.
function resolvedId(node, context, baseUrl) {
  const id = node['@id'];
  if (!isText(id)) return;
  // Blank node labels are shared across the scripts of an HTML document. Like them,
  // expansion keeps any value with a double slash after its first colon.
  if (/^(?:_:|[^:]+:\/\/)/.test(id)) return id;
  // The Schema.org context maps its own prefix to the http form. As for types and properties, the probe
  // reads no other prefix: that context has dozens for other vocabularies, and they vary between releases.
  if (isSchemaContext(context) && id.startsWith('schema:')) return 'http://schema.org/' + id.slice('schema:'.length);
  const reference = uriReferenceParts.exec(id).groups;
  if (reference.scheme !== undefined) return id;
  const base = uriReferenceParts.exec(baseUrl).groups;
  let { authority, path, query } = reference;
  let keepBasePath = false;
  if (authority === undefined) {
    authority = base.authority;
    if (!path) {
      path = base.path;
      query ??= base.query;
      keepBasePath = true;
    } else if (!path.startsWith('/')) {
      const prefix = base.authority !== undefined && !base.path
        ? '/'
        : base.path.slice(0, base.path.lastIndexOf('/') + 1);
      path = prefix + path;
    }
  }
  const component = (prefix, value) => value === undefined ? '' : prefix + value;
  return base.scheme + ':' + component('//', authority) + (keepBasePath ? path : removeDotSegments(path))
    + component('?', query) + component('#', reference.fragment);
}

// URL.canParse alone would also accept a list that holds one URL, or repair "https:docs/",
// "https:///docs/", backslashes, spaces and control characters.
const isWebUrl = (value) => typeof value === 'string' && /^https?:\/\/(?!\/)[^\s\\\p{Cc}]+$/iu.test(value) && URL.canParse(value);

// RFC 3987, section 2.2, adds these characters to the unreserved ones in every component and allows private use
// in the query only. Section 4.1 forbids bidirectional formatting. Replace what is allowed with an unreserved
// ASCII character to reuse the URI checks, since URL.canParse accepts bad escapes, brackets and braces.
const iriCharacter = /(?![\p{NChar}\u200e\u200f\u202a-\u202e])[\u{a0}-\u{d7ff}\u{f900}-\u{ffef}\u{10000}-\u{dffff}\u{e1000}-\u{effff}]/gu;
const isValidIri = (value) => isValidUriReference(value.replace(iriCharacter, '_')
  .replace(/^([^?#]*)(\?[^#]*)/, (_, start, query) => start + query.replace(/\p{Co}/gu, '_')));

// The media type grammar of RFC 9110, sections 5.6.6 and 8.3.1. The lookahead limits quoted values to the
// characters that HTTP allows. Whitespace can follow a parameter only before a semicolon. Try each run of it
// once, so that a long invalid value cannot trigger backtracking.
const jsonLdMediaType = /^(?=[\t -~\x80-\xff]*$)application\/ld\+json(?:[ \t]*;(?:[ \t]*[!#$%&'*+.^_`|~0-9a-z-]+=(?:[!#$%&'*+.^_`|~0-9a-z-]+|"(?:[^"\\]|\\.)*"))?)*(?:(?<=;)[ \t]+)?$/i;

// Order the entries by position, as search engines do, whatever their order in the array.
function breadcrumbProblems({ descriptions, graph }, [home, url], baseUrl) {
  const divergent = `JSON-LD BreadcrumbList : parcours divergent (attendu des ListItem consécutifs dans le contexte ${schemaContext}, avec des URL absolues ou des références @id valides, de ${home} à ${url})`;
  const pending = [];
  for (let index = descriptions.length - 1; index >= 0; index--) {
    const { node, context } = descriptions[index];
    const values = schemaProperties(node, 'itemListElement', context);
    for (let valueIndex = values.length - 1; valueIndex >= 0; valueIndex--) {
      pending.push({ entry: values[valueIndex], inheritedContext: context });
    }
  }
  const inline = [];
  const problems = [];
  let blockedSet = false;
  while (pending.length) {
    const { entry, inheritedContext } = pending.pop();
    if (entry === null) continue;
    if (Array.isArray(entry)) {
      for (let index = entry.length - 1; index >= 0; index--) {
        pending.push({ entry: entry[index], inheritedContext });
      }
      continue;
    }
    // Skipping an unreadable step would hide it between two valid ones.
    if (!isObject(entry)) return [...problems, divergent];
    const { node, problem } = unfoldNode(entry, inheritedContext);
    if (problem) return [...problems, `JSON-LD BreadcrumbList : ListItem ${problem}`];
    if ('@set' in node) {
      const wrapper = readSetWrapper(node, inheritedContext);
      for (const issue of wrapper.problems) problems.push(`JSON-LD BreadcrumbList : itemListElement ${issue}`);
      if ('set' in wrapper) pending.push({ entry: wrapper.set, inheritedContext: wrapper.context });
      else blockedSet = true;
      continue;
    }
    const context = effectiveContext(node, inheritedContext);
    if (!isNode(node) || !hasValidType(node) || !hasSupportedLocalContext(node)) return [...problems, divergent];
    inline.push({ node, context, types: schemaTypes(node, context) });
  }
  // A step can have several descriptions in the list and in its own graph.
  // Keep anonymous steps distinct and leave the counted graph unchanged.
  const steps = [];
  for (const [id, local] of Map.groupBy(inline, ({ node, context }) => resolvedId(node, context, baseUrl) ?? node)) {
    const parts = local.concat(graph.get(id) ?? []);
    if (!parts.some((part) => part.types?.has('ListItem'))) return [...problems, divergent];
    const positions = parts.flatMap((part) => schemaProperties(part.node, 'position', part.context));
    const items = parts.flatMap((part) => schemaProperties(part.node, 'item', part.context)
      .map((value) => ({ value, context: part.context })));
    if (positions.length !== 1 || !Number.isInteger(positions[0]) || items.length > 1) return [...problems, divergent];
    steps.push({ local, position: positions[0], item: items[0] });
  }
  if (steps.length < 2) return blockedSet ? problems : [...problems, divergent];
  const trail = steps.toSorted((a, b) => a.position - b.position);
  for (const [index, { local, item, position }] of trail.entries()) {
    for (const { node, context } of local) {
      for (const problem of uncountedNodeProblems(node, context)) {
        problems.push(`JSON-LD BreadcrumbList : ListItem à la position ${position} ${problem}`);
      }
    }
    if (position !== index + 1) problems.push(divergent);
    // Only the final entry can omit item and stand for the containing page.
    const last = index === trail.length - 1;
    if (last && item === undefined) continue;
    const { value, problems: issues = [], readable } = readReference(item?.value, item?.context);
    for (const problem of issues) problems.push(`JSON-LD BreadcrumbList : item du ListItem à la position ${position} ${problem}`);
    if (issues.length && !readable) continue;
    if (!isWebUrl(value) || (index === 0 && value !== home) || (last && value !== url)) problems.push(divergent);
    else if (!isValidIri(value)) {
      problems.push(`JSON-LD BreadcrumbList : item du ListItem à la position ${position} invalide (attendu un IRI conforme à la RFC 3987, observé ${observedJson(value)})`);
    }
  }
  return problems;
}

// Expansion finds the nodes of a document in these containers and in arrays, at any depth. It drops
// those of an @list found there. Ordinary properties describe their own node, so the page can
// mention other guides or lists in them.
const nodeContainers = ['@graph', '@included', '@set'];

// A root object that expands to only @graph exposes the default graph, even when it is the value of
// a @set, which expansion replaces with that object. Arrays, including those in a @set, keep
// their graph objects separate, and descriptions of a named graph share its node map.
function graphForMembers(found, graph, node, id, root, context) {
  if (root && Object.keys(node).every((key) => key === '@context' || key === '@graph'
    || (!key.startsWith('@') && !expandsProperty(node, key, context)))) return graph;
  if (id === undefined) return new Map();
  if (!found.namedGraphs.has(id)) found.namedGraphs.set(id, new Map());
  return found.namedGraphs.get(id);
}

// An untyped description may complete or contradict a typed one, in either
// order. Keep the declarations distinct for the duplicate-type check.
function collectDescription(nodes, graph, node, context, id, keywordProblem) {
  const descriptions = graph.get(id) ?? [];
  const types = '@type' in node ? schemaTypes(node, context) : undefined;
  if (isNode(node)) {
    descriptions.push({ node, context, types });
    if (id !== undefined) graph.set(id, descriptions);
  } else if (!keywordProblem) {
    // A valid typed literal does not declare a node.
    return;
  }
  if (types) {
    // Retain a malformed declaration for diagnostics without reporting it as missing.
    nodes.push({ node, types, context, descriptions, graph, valid: !keywordProblem });
  }
}

function collectNodes(pending, found) {
  const { label, nodes, problems, contextProblems } = found;
  while (pending.length) {
    // Uncounted nodes (e.g. targets of @reverse) have no graph to contribute to.
    const { member, context: inheritedContext, place, graph, root } = pending.pop();
    if (Array.isArray(member)) {
      for (let index = member.length - 1; index >= 0; index--) {
        pending.push({ member: member[index], context: inheritedContext, place, graph });
      }
      continue;
    }
    if (!isObject(member)) continue;
    const { node, problem } = unfoldNode(member, inheritedContext);
    if (problem) {
      problems.push(`${label} ${problem}`);
      if (graph) found.incomplete = true;
      continue;
    }
    // Expansion processes every explicit context, even on an extra or untyped member.
    if (!hasSupportedLocalContext(node)) {
      // It processes the container context before any member can declare its own.
      const container = nodeContainers.find((keyword) => keyword in node);
      if (container) {
        problems.push(`${label} : @context du conteneur ${container} non pris en charge (attendu ${schemaContext} si présent, observé ${observedJson(node['@context'])})`);
        if (graph) found.incomplete = true;
        continue;
      }
      contextProblems.set(node, `${label} ${place} ${unsupportedContext(node)}`);
    }
    const context = effectiveContext(node, inheritedContext);
    const keywordProblem = graphKeywordProblem(node, context);
    const { problems: valueProblems, reverse } = validateKeywordValues(node, context);
    const validType = hasValidType(node);
    if (keywordProblem) problems.push(`${label} avec un nœud invalide (${keywordProblem})`);
    else if (valueProblems.length) problems.push(...valueProblems.map((problem) => `${label} avec un ${problem}`));
    if (!validType) {
      problems.push(`${label} avec un @type invalide (attendu une chaîne ou un tableau de chaînes, observé ${observedJson(node['@type'])})`);
      if (graph) found.incomplete = true;
    }
    if (keywordProblem && '@set' in node) {
      if (graph) found.incomplete = true;
      continue;
    }
    let subgraph;
    if (graph) {
      const id = resolvedId(node, context, found.baseUrl);
      if (validType) collectDescription(nodes, graph, node, context, id, keywordProblem);
      if ('@graph' in node) subgraph = graphForMembers(found, graph, node, id, root, context);
    }
    queueLinkedNodes(pending, node, context, { reverse, graph, subgraph, root });
  }
}

function queueLinkedNodes(pending, node, context, { reverse, graph, subgraph, root }) {
  // Like the values of ordinary properties, the targets of @reverse do not count. Expansion still rejects
  // the whole document for an invalid one. The only @context that a valid map can hold is text, not a node.
  if (reverse) {
    pending.push({ member: Object.values(reverse), context: effectiveContext(reverse, context), place: 'cible de @reverse' });
  }
  // Process the containers in their usual order before inspecting the reverse targets.
  for (let index = nodeContainers.length - 1; index >= 0; index--) {
    const keyword = nodeContainers[index];
    if (keyword in node) {
      pending.push({
        member: node[keyword], context, place: 'membre de ' + keyword,
        graph: keyword === '@graph' ? subgraph : graph, root: root && keyword === '@set',
      });
    }
  }
}

// The probe reads references and breadcrumb entries without counting them or the nodes in their keywords.
function uncountedNodeProblems(node, context) {
  const found = { label: '(nœud lié)', nodes: [], problems: [], contextProblems: new Map() };
  const pending = [];
  const { problems, reverse } = validateKeywordValues(node, context);
  queueLinkedNodes(pending, node, context, { reverse });
  collectNodes(pending, found);
  return [...problems.map((problem) => 'avec un ' + problem), ...found.contextProblems.values(), ...found.problems];
}

// Converting the page to RDF merges every description of a node within its graph, including those in ordinary
// properties, and fails if their @index values differ (JSON-LD 1.1 API, section 7.2.2). Follow all the values
// that expansion keeps, not only the nodes that the probe counts. The other checks diagnose invalid objects.
function indexProblems(roots, baseUrl) {
  const problems = [];
  const found = { namedGraphs: new Map() };
  const defaultGraph = new Map();
  const pending = [];
  for (let index = roots.length - 1; index >= 0; index--) {
    pending.push({ member: roots[index], graph: defaultGraph, root: true });
  }
  while (pending.length) {
    const { member, context: inheritedContext, graph, root, inProperty } = pending.pop();
    if (Array.isArray(member)) {
      for (let index = member.length - 1; index >= 0; index--) {
        pending.push({ member: member[index], context: inheritedContext, graph, inProperty });
      }
      continue;
    }
    if (!isObject(member)) continue;
    const { node } = unfoldNode(member, inheritedContext);
    if (!node || '@value' in node || !hasSupportedLocalContext(node)) continue;
    const context = effectiveContext(node, inheritedContext);
    const id = resolvedId(node, context, baseUrl);
    const index = node['@index'];
    if (isNode(node) && id !== undefined && isText(index)) {
      const first = graph.get(id);
      if (first === undefined) graph.set(id, index);
      else if (first !== null && first !== index) {
        problems.push(`JSON-LD avec des @index contradictoires pour ${observedJson(id)} dans le même graphe (observé ${observedJson(first)} et ${observedJson(index)})`);
        // One diagnostic per node is enough, however many descriptions follow.
        graph.set(id, null);
      }
    }
    const linked = [];
    for (const [key, value] of Object.entries(node)) {
      if (key === '@graph') linked.push({ member: value, context, graph: graphForMembers(found, graph, node, id, root, context) });
      else if (key === '@included') linked.push({ member: value, context, graph });
      else if (key === '@set') linked.push({ member: value, context, graph, root, inProperty });
      else if (key === '@reverse') {
        if (!isReverseMap(value, context)) continue;
        const reverseContext = effectiveContext(value, context);
        for (const [property, targets] of Object.entries(value)) {
          if (property !== '@context' && expandsProperty(value, property, reverseContext)) {
            linked.push({ member: targets, context: reverseContext, graph, inProperty: true });
          }
        }
      } else if ((key === '@list' && inProperty) || (!key.startsWith('@') && expandsProperty(node, key, context))) {
        linked.push({ member: value, context, graph, inProperty: true });
      }
    }
    pushReversed(pending, linked);
  }
  return problems;
}

// Use the same script-enabled parse for every check, without executing any scripts.
// In particular, noscript text must neither supply metadata nor close the head.
function htmlMetadata(document) {
  const page = { lang: '', title: null, baseHref: undefined, canonicals: [], alternates: [], metas: [], headMetas: [], scripts: [] };
  const pending = [document];
  while (pending.length) {
    const node = pending.pop();
    // Preserve document order and leave the inert content of templates out of the traversal.
    const children = node.childNodes ?? [];
    pushReversed(pending, children);
    if (node.namespaceURI !== xhtmlNamespace) continue;
    const parent = node.parentNode;
    const inHead = parent?.namespaceURI === xhtmlNamespace && parent.tagName === 'head';
    if (node.tagName === 'html') page.lang = node.attrs.find(({ name }) => name === 'lang')?.value ?? '';
    else if (node.tagName === 'title') page.title ??= children.map((child) => child.value).join('');
    else if (node.tagName === 'base' && page.baseHref === undefined) {
      const href = node.attrs.find(({ name }) => name === 'href')?.value;
      if (href !== undefined) page.baseHref = href;
    } else if (node.tagName === 'script') page.scripts.push(node);
    else if (node.tagName === 'meta' || (inHead && node.tagName === 'link')) {
      const attributes = new Map(node.attrs.map(({ name, value }) => [name, value]));
      if (node.tagName === 'meta') {
        if (!attributes.has('name') || !attributes.has('content')) continue;
        page.metas.push(attributes);
        if (inHead) page.headMetas.push(attributes);
        continue;
      }
      const relations = attributes.get('rel')?.toLowerCase().split(/[ \t\n\f\r]+/) ?? [];
      if (relations.includes('canonical')) page.canonicals.push(attributes);
      if (relations.includes('alternate') && attributes.has('hreflang')) {
        page.alternates.push({ hreflang: attributes.get('hreflang'), href: attributes.get('href'), media: attributes.has('media') });
      }
    }
  }
  return page;
}

function schemaReferenceValues(descriptions, property) {
  const values = [];
  const problems = [];
  let blocked = false;
  const pending = [];
  for (const { node, context } of descriptions) {
    pending.push({ members: schemaProperties(node, property, context), context });
    while (pending.length) {
      const { members, context: inherited } = pending.pop();
      for (const member of jsonValues(members)) {
        if (member === null) continue;
        // Unlike unwrap(), validate every wrapper, including empty sets, before
        // letting its members contribute URLs under its own effective context.
        const reference = readReference(member, inherited, { allowSet: true });
        for (const problem of reference.problems ?? []) problems.push(problem);
        if ('set' in reference) pending.push({ members: reference.set, context: reference.context });
        else if (reference.readable) values.push(reference.value);
        else blocked = true;
      }
    }
  }
  return { values, problems, blocked };
}

function matchNodeTypes(nodes, types) {
  // collectDescription shares this array only within one graph and one
  // resolved identity. Every anonymous node has its own array.
  const candidates = nodes.filter((entry) => entry.valid && types.some((type) => entry.types.has(type)));
  const groups = Map.groupBy(candidates, (entry) => entry.descriptions);
  let count = 0;
  let contributors;
  for (const group of groups.values()) {
    // Count complete sets of required types. Equivalent spellings in one
    // declaration count once, but repeating the complete set is a duplicate.
    const copies = Math.min(...types.map((type) => group.filter((entry) => entry.types.has(type)).length));
    if (!copies) continue;
    count += copies;
    contributors = group;
  }
  return { count, contributors };
}

function structuredDataProblems({ scripts, baseHref }, url) {
  const problems = [];
  const contextProblems = new Map();
  const nodes = [];
  const graph = new Map();
  const baseUrl = documentBaseUrl(baseHref, url);
  const roots = [];
  const collected = { label: 'JSON-LD', baseUrl, nodes, problems, contextProblems, incomplete: false, namedGraphs: new Map() };
  for (const script of scripts) {
    const attributes = new Map(script.attrs.map(({ name, value }) => [name, value]));
    const type = attributes.get('type');
    if (type?.split(';')[0].trim().toLowerCase() !== 'application/ld+json') continue;
    // HTML requires a valid MIME type string and inline data. Some readers still use other blocks
    // and some skip them, so do not certify or ignore their content.
    const validType = jsonLdMediaType.test(type);
    if (!validType) {
      problems.push(`JSON-LD avec un attribut type invalide (attendu application/ld+json, avec des paramètres valides s’il y en a, observé ${observedJson(type)})`);
    }
    if (attributes.has('src')) problems.push('JSON-LD avec un attribut src (attendu un bloc en ligne)');
    if (!validType || attributes.has('src')) {
      collected.incomplete = true;
      continue;
    }
    let data;
    try {
      data = JSON.parse(script.childNodes.map((child) => child.value).join(''));
    } catch (error) {
      problems.push(`JSON-LD illisible (${errorMessage(error)})`);
      collected.incomplete = true;
      continue;
    }
    roots.push(data);
    collectNodes([{ member: data, place: 'racine', graph, root: true }], collected);
  }
  for (const problem of indexProblems(roots, baseUrl)) problems.push(problem);
  const expected = expectedNodes(url).map((entry) => ({ ...entry, name: entry.types.join(' et ') }));
  const diagnostics = () => [...new Set([...contextProblems.values(), ...problems])];
  if (!nodes.length) {
    if (!collected.incomplete) problems.push(`JSON-LD absent (attendu ${expected.map(({ name }) => name).join(', ')})`);
    return diagnostics();
  }

  for (const { types, name, id, references = {}, trail } of expected) {
    const { count, contributors } = matchNodeTypes(nodes, types);
    const compare = (property, target, observed) => {
      if (observed === target) return;
      const value = isText(observed) ? JSON.stringify(observed) : 'absent ou illisible';
      problems.push(`JSON-LD ${name} : ${property} divergent (attendu ${target}, observé ${value})`);
    };
    const compareContext = ({ node, context }) => {
      // Prefer the diagnostic naming the expected node over the generic one for this member.
      contextProblems.delete(node);
      if (!isSchemaContext(context)) compare('@context', schemaContext, context);
    };
    if (count !== 1) {
      if (count) problems.push(`JSON-LD avec ${count} nœuds ${name} (attendu un seul)`);
      else if (!nodes.some((entry) => types.every((type) => entry.types.has(type)))) {
        // Bare spellings in other contexts can explain why an expected node is missing.
        // Use them for the context diagnostic without counting them as Schema.org types.
        const unresolved = nodes.filter(({ node, context }) => {
          if (isSchemaContext(context)) return false;
          const rawTypes = new Set(asList(node['@type']));
          return types.every((type) => rawTypes.has(type));
        });
        for (const entry of unresolved) {
          if (entry.valid) compareContext(entry);
        }
        if (!unresolved.length && !collected.incomplete) problems.push(`JSON-LD sans nœud ${name}`);
      }
      continue;
    }
    for (const contributor of contributors) compareContext(contributor);
    const entry = contributors[0];
    const { node, descriptions } = entry;
    if (id) {
      // Any description in this graph can supply the explicit identity, even without @type.
      const identity = descriptions.find((description) => description.node['@id'] === id)?.node ?? node;
      // An invalid keyword (e.g. @index) does not make a readable identity or URL disappear.
      if (!('@id' in identity) || isText(identity['@id'])) compare('@id', id, identity['@id']);
    }
    for (const [property, target] of Object.entries(references)) {
      const { values, problems: issues, blocked } = schemaReferenceValues(descriptions, property);
      for (const problem of issues) problems.push(`JSON-LD ${name} : ${property} ${problem}`);
      if (!blocked || values.length) compare(property, target, values.length === 1 ? values[0] : undefined);
    }
    if (trail) {
      for (const problem of breadcrumbProblems(entry, trail, baseUrl)) problems.push(problem);
    }
  }
  return diagnostics();
}

function searchProblems({ metas }, headers, now) {
  const problems = [];
  const excludes = (rule) => rule === 'noindex' || rule === 'none';
  for (const [rules, source] of [[pageRobots(metas), 'le HTML'], [robotsHeaders(headers), 'X-Robots-Tag']]) {
    const { global, uncertain, targeted, expiresAt, ambiguousExpiry, forbiddenSnippets, uncertainSnippets } = rules;
    // The eight public pages must not exclude even a crawler already denied by robots.txt.
    if (global.some(excludes) || targeted.some(({ rule }) => excludes(rule))) problems.push(`noindex ou none présent dans ${source}`);
    if (expiresAt <= now) problems.push(`unavailable_after échu pour Googlebot dans ${source}`);
    // A rule of uncertain scope may be global, even after a denied crawler.
    if ([...uncertain.values()].some((tokens) => [...tokens].some(excludes))) {
      problems.push(`indexabilité invérifiable (noindex ou none présent dans ${source} avec une portée incertaine)`);
    }
    if (ambiguousExpiry <= now) {
      problems.push(`indexabilité invérifiable pour Googlebot (portée incertaine de la directive unavailable_after échue dans ${source})`);
    }
    // Google combines the global and Googlebot rules, so a permission never lifts a restriction.
    if (forbiddenSnippets.size) problems.push(`extrait interdit pour Google (${[...forbiddenSnippets].join(', ')} dans ${source})`);
    if (uncertainSnippets.size) {
      problems.push(`extrait invérifiable pour Google (${[...uncertainSnippets].join(', ')} présent dans ${source} avec une portée incertaine)`);
    }
  }
  return problems;
}

// Fetch joins repeated fields with ", ", so the comparison covers every received value.
function signalHeaderProblem(headers, required) {
  const value = headers.get('content-signal');
  if (value === null) return required ? `en-tête HTTP Content-Signal absent (attendu ${contentSignal})` : undefined;
  if (signalMatches(value)) return undefined;
  return `en-tête HTTP Content-Signal divergent (attendu ${contentSignal}, observé ${JSON.stringify(value)})`;
}

// The global /* rule of public/_headers also covers the discovery documents, Contact
// and the 404. A missing field expresses no preference, but another value contradicts the policy.
// Report it alongside any body failure so that each layer remains identifiable.
function withSignalHeader(verify) {
  return async (text, headers) => {
    const header = signalHeaderProblem(headers, false);
    let detail;
    try {
      detail = await verify(text, headers);
    } catch (error) {
      if (!header) throw error;
      throw new Error(`${errorMessage(error)} / ${header}`, { cause: error });
    }
    requireCheck(!header, header);
    const missing = headers.has('content-signal') ? undefined : 'en-tête HTTP Content-Signal absent (toléré)';
    return [detail, missing].filter(Boolean).join(' → ') || undefined;
  };
}

const trimXmlWhitespace = (value) => value.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, '');

// Compare whole days: midnight UTC of a valid date is after now only from the next UTC day.
function lastmodProblems(url, elements, now) {
  if (!elements.length) return [`lastmod absent pour ${url}`];
  const problems = elements.length > 1 ? [`lastmod en double pour ${url}`] : [];
  // textContent would also read a date nested in a child element.
  const texts = elements.filter((element) => !element.children.length);
  if (texts.length < elements.length) problems.push(`lastmod avec un élément enfant pour ${url} (attendu une date en texte seul)`);
  for (const value of new Set(texts.map((element) => trimXmlWhitespace(element.textContent)))) {
    const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
    // Date.parse may roll February 31 into March.
    if (Number.isNaN(time) || !new Date(time).toISOString().startsWith(value)) {
      problems.push(`lastmod invalide pour ${url} (attendu une vraie date AAAA-MM-JJ, observé ${observedJson(value)})`);
    } else if (time > now) {
      const today = new Date(now).toISOString().split('T')[0];
      problems.push(`lastmod dans le futur pour ${url} (observé ${value}, contrôle du ${today} UTC)`);
    }
  }
  return problems;
}

function sitemapProblems(document, now) {
  const root = document.documentElement;
  if (root?.localName !== 'urlset' || root.namespaceURI !== sitemapNamespace) return ['XML sitemap urlset invalide'];
  const invalidEntries = [];
  const details = [];
  const urls = [];
  for (const [index, entry] of [...root.children].entries()) {
    if (entry.localName !== 'url' || entry.namespaceURI !== sitemapNamespace) {
      invalidEntries.push('entrée sitemap invalide');
      continue;
    }
    const named = (name, namespace) => [...entry.children]
      .filter((element) => element.localName === name && element.namespaceURI === namespace);
    const locations = named('loc', sitemapNamespace);
    if (locations.length !== 1 || locations[0].children.length) {
      invalidEntries.push('entrée sitemap sans loc texte unique');
      continue;
    }
    const url = trimXmlWhitespace(locations[0].textContent);
    urls.push(url);
    let label = url;
    if (officialUrls.has(url)) {
      const alternates = named('link', xhtmlNamespace)
        .filter((link) => link.hasAttribute('hreflang') && link.getAttribute('rel')?.toLowerCase().split(/[ \t\n\r]+/).includes('alternate'))
        .map((link) => ({ hreflang: link.getAttribute('hreflang'), href: link.getAttribute('href') }));
      details.push(...alternateProblems('du sitemap', url, alternates));
    } else {
      // Preserve the original loc for counting, but never print credentials, invitation parameters or fragments.
      const parsed = isWebUrl(url) ? new URL(url) : null;
      const path = parsed && parsed.origin + parsed.pathname;
      if (path !== url) label = `l’entrée ${index + 1} (${path ? path + ', ' : ''}loc masqué)`;
      details.push(`URL inattendue dans le sitemap : ${label}`);
    }
    details.push(...lastmodProblems(label, named('lastmod', sitemapNamespace), now));
  }
  const observed = new Set(urls);
  const missing = [...officialUrls].filter((url) => !observed.has(url));
  const extras = urls.filter((url) => !officialUrls.has(url)).length;
  const duplicates = urls.length - observed.size;
  const divergence = missing.length || extras || duplicates
    ? [`sitemap divergent (URL manquantes : ${missing.join(', ') || 'aucune'}, inattendues : ${extras}, doublons : ${duplicates})`] : [];
  // Duplicate entries can share the same problem.
  return [...new Set([...invalidEntries, ...divergence, ...details])];
}

// CommonMark decides which nodes are headings and links. Check the original
// line as well for the repository's exact title and "- [label](URL)" format.
function llmsSourceLine(block, lines) {
  let line = lines[block.sourcepos[0][0] - 1].trimEnd();
  // An unrelated continuation line can belong to the same paragraph.
  let tail = block.firstChild;
  while (tail?.next && tail.next.type !== 'softbreak' && tail.next.type !== 'linebreak') tail = tail.next;
  for (; tail !== block.firstChild; tail = tail.prev) {
    if (tail.type === 'text' && !tail.literal.trim()) continue;
    if (tail.type !== 'html_inline' || !tail.literal.startsWith('<!--') || !line.endsWith(tail.literal)) break;
    line = line.slice(0, -tail.literal.length).trimEnd();
  }
  // Only whitespace and comments may follow the link on its line.
  if (block.type === 'paragraph' && tail !== block.firstChild) return '';
  return line;
}

function hasLinkLabel(link) {
  const walker = link.walker();
  for (let event = walker.next(); event; event = walker.next()) {
    const { type, literal } = event.node;
    if ((type === 'text' || type === 'code') && literal.trim()) return true;
  }
  return false;
}

async function requireLlms(text) {
  const { Parser } = await import('commonmark');
  const document = new Parser().parse(text);
  const lines = text.split(/\r\n?|\n/);
  let hasTitle = false;
  const links = new Set();
  for (let block = document.firstChild; block; block = block.next) {
    if (block.type === 'heading' && block.level === 1 && llmsSourceLine(block, lines) === "# Bestter's TankWars") {
      hasTitle = true;
    }
    if (block.type !== 'list') continue;
    for (let item = block.firstChild; item; item = item.next) {
      const paragraph = item.firstChild;
      if (paragraph?.type !== 'paragraph') continue;
      const link = paragraph.firstChild;
      if (link?.type !== 'link' || !officialUrls.has(link.destination)) continue;
      const line = llmsSourceLine(paragraph, lines);
      if (line.startsWith('- [') && line.endsWith(`](${link.destination})`) && hasLinkLabel(link)) {
        links.add(link.destination);
      }
    }
  }
  requireCheck(hasTitle, 'titre du jeu absent dans llms.txt');
  const missing = [...officialUrls].filter((url) => !links.has(url));
  requireCheck(!missing.length, `liens llms.txt manquants : ${missing.join(', ')}`);
}

function requireContact(document) {
  const { title } = document;
  requireCheck(title !== null && /contact/i.test(title) && /tankwars/i.test(title), 'titre de la page Contact absent');
}

function requireRules(text, problems) {
  requireNone(problems(parseRobots(text)));
}

function checks(worker, versions, now, documents, parseHtml) {
  const html = (text) => htmlMetadata(parseHtml(text, { scriptingEnabled: true }));
  const plain = new Set(['text/plain']);
  const htmlType = new Set(['text/html']);
  const xml = new Set(['application/xml', 'text/xml']);
  const robots = '/robots.txt';
  const officialRobots = officialOrigin + robots;
  const signalHeader = 'en-tête Content-Signal absent ou conforme';
  const page = (url, expectation, verify, options = {}) =>
    ({ url, expectation, types: htmlType, verify, ...options });
  // The HTML fallback for Markdown must meet the same contract as the English home page.
  const requireOfficialPage = (text, headers, path) => {
    const document = html(text);
    const url = officialOrigin + path;
    const lang = path.startsWith('/fr/') ? 'fr' : 'en';
    const observed = document.lang;
    const signal = signalHeaderProblem(headers, true);
    const { links, boundaryProblems } = parseHttpLinks(headers, url);
    requireNone([
      ...(observed === lang ? [] : [`langue attendue ${lang}, observée ${JSON.stringify(observed)}`]),
      ...canonicalProblems(document, links, url),
      ...boundaryProblems,
      ...malformedLinkProblems(links),
      ...searchProblems(document, headers, now),
      ...pageAlternateProblems(document, links, url),
      ...structuredDataProblems(document, url),
      ...(signal ? [signal] : []),
    ]);
  };
  const contact = [...contactUrls].map((url) => page(url,
    `200 HTML Contact, noindex, nofollow HTML et HTTP, ${signalHeader}`,
    withSignalHeader((text, headers) => {
      const document = html(text);
      requireContact(document);
      requirePageRobots(document, headers, 'nofollow');
    }), { contact: true }));
  const mirrorPage = (path, canonical) => page(mirror + path, `200 HTML, noindex, follow, canonique ${canonical}`, (text, headers) => {
    const document = html(text);
    if (path === '/contact/') requireContact(document);
    requirePageRobots(document, headers, 'follow');
    // The mirror deliberately omits the language variants and structured data. Keep its first problem only.
    const options = { variants: false };
    const { links, boundaryProblems } = parseHttpLinks(headers, mirror + path, options);
    requireNone([
      ...canonicalProblems(document, links, canonical), ...boundaryProblems, ...malformedLinkProblems(links, options),
    ].slice(0, 1));
  }, { warning: true });
  const redirect = (url) => ({
    url, expectation: `301 → ${officialRobots}`, status: 301, target: officialRobots, warning: true,
  });
  return [
    {
      url: officialRobots, expectation: `200 texte UTF-8, politique REP, Content-Signal et sitemap conformes, ${signalHeader}`,
      types: plain, limit: robotsLimit, verify: withSignalHeader((text) => requireRules(text, officialRobotsProblems)),
    },
    {
      url: officialOrigin + '/sitemap.xml', expectation: `200 XML, huit URL officielles uniques, variantes et dates valides, ${signalHeader}`,
      types: xml, verify: withSignalHeader((text) => requireNone(sitemapProblems(documents.parseFromString(text, 'application/xml'), now))),
    },
    {
      url: officialOrigin + '/llms.txt', expectation: `200 texte, titre TankWars et huit liens, ${signalHeader}`,
      types: plain, verify: withSignalHeader(requireLlms),
    },
    ...officialPaths.map((path) => {
      const lang = path.startsWith('/fr/') ? 'fr' : 'en';
      return page(officialOrigin + path,
        `200 HTML ${lang}, canonique officielle, indexable, extraits permis, variantes, JSON-LD, Content-Signal`,
        (text, headers) => requireOfficialPage(text, headers, path));
    }),
    page(officialOrigin + '/', '200 HTML habituel ou Markdown avec ai-train=no', (text, headers) => {
      if (mediaType(headers) === 'text/html') {
        requireOfficialPage(text, headers, '/');
        return;
      }
      const training = signalTokens(headers.get('content-signal') ?? '').filter((token) => token.startsWith('ai-train='));
      requireCheck(training.length === 1 && training[0] === 'ai-train=no', 'Markdown sans ai-train=no unique');
    }, { accept: 'text/markdown', types: new Set(['text/markdown', ...htmlType]) }),
    ...contact,
    page(officialOrigin + '/_tankwars-publication-check-not-found_', `404 HTML, noindex, follow, ${signalHeader}`,
      withSignalHeader((text, headers) => requirePageRobots(html(text), headers, 'follow')), { status: 404 }),
    {
      url: worker + robots, expectation: '200 texte UTF-8, refus REP intégral, noindex, nofollow HTTP', types: plain,
      limit: robotsLimit,
      verify: (text, headers) => {
        requireRules(text, workerRobotsProblems);
        requireRobots(robotsHeaders(headers), 'nofollow', 'X-Robots-Tag');
      },
    },
    {
      url: worker + '/api/health', expectation: '200 JSON, santé et versions conformes, noindex, nofollow HTTP',
      types: new Set(['application/json']),
      verify: (text, headers) => {
        requireRobots(robotsHeaders(headers), 'nofollow', 'X-Robots-Tag');
        const health = JSON.parse(text);
        requireCheck(health?.ok === true && health.service === 'tankwars-api', 'JSON de santé sans ok: true ou service tankwars-api');
        for (const [field, value] of Object.entries(versions)) {
          requireCheck(health[field] === value, `${field} attendu ${value}, observé ${Number.isFinite(health[field]) ? health[field] : 'absent ou non numérique'}`);
        }
        return `versions ${health.protocolVersion}/${health.minimumClientProtocolVersion}`;
      },
    },
    redirect('http://tankwars-game.com' + robots),
    redirect('https://tankwars.pages.dev' + robots),
    ...officialPaths.map((path) => mirrorPage(path, officialOrigin + path)),
    mirrorPage('/contact/', officialOrigin + '/'),
    { url: 'https://bestter.github.io' + robots, expectation: '404 à la racine REP du miroir', status: 404, warning: true },
  ];
}

async function check(spec, fetcher, deadline) {
  const { url, types, status = 200 } = spec;
  const history = [];
  let current = url;
  const visited = new Set([url]);
  try {
    for (;;) {
      const response = await get(fetcher, current, spec, deadline);
      const { mime } = response;
      history.push(`${response.status}${mime ? ' ' + mime : ''}`);
      if (spec.contact && redirects.has(response.status)) {
        const next = redirectDestination(response, current);
        requireCheck(contactUrls.has(next), 'redirection Contact hors des deux chemins permis');
        requireCheck(!visited.has(next), 'boucle de redirection Contact');
        visited.add(next);
        history.push(next);
        current = next;
        continue;
      }
      requireCheck(response.status === status, redirects.has(response.status) ? 'redirection inattendue' : 'statut divergent');
      if (spec.target) {
        requireCheck(redirectDestination(response, current) === spec.target, 'Location divergente');
        history.push(spec.target);
      }
      if (types) {
        requireCheck(types.has(mime), 'type de contenu divergent');
        const detail = await spec.verify(utf8(response.body, response.headers, url.endsWith('/robots.txt')), response.headers);
        if (detail) history.push(detail);
      }
      return { status: 'OK', observed: history.join(' → ') };
    }
  } catch (error) {
    return { status: spec.warning ? 'AVERTISSEMENT' : 'ERREUR', observed: [...history, errorMessage(error)].join(' · ') };
  }
}

export async function runPublicChecks({ worker, fetcher = fetch, deadline = timeoutMs, log = console.log, now = Date.now() } = {}) {
  let timestamp;
  let origin;
  let versions;
  let window;
  let parseHtml;
  try {
    requireCheck(Number.isFinite(now), 'Horodatage invalide.');
    timestamp = new Date(now).toISOString();
    origin = workerOrigin(worker);
    versions = protocolVersions();
    // jsdom also loads parse5. Let the ES module finish loading before jsdom requires it.
    const htmlParser = await import('parse5');
    parseHtml = htmlParser.parse;
    const { JSDOM } = await import('jsdom');
    window = new JSDOM().window;
  } catch (error) {
    log(`ERREUR – ${errorMessage(error)}`);
    return 1;
  }
  try {
    // Each run owns the window used by DOMParser for the XML sitemap.
    const specs = checks(origin, versions, now, new window.DOMParser(), parseHtml);
    return await runChecks(specs, fetcher, deadline, log, timestamp);
  } finally {
    window.close();
  }
}

async function runChecks(specs, fetcher, deadline, log, timestamp) {
  log(`Vérification publique TankWars – ${timestamp}`);
  const results = new Array(specs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, specs.length) }, async () => {
    for (let i = next++; i < specs.length; i = next++) {
      results[i] = await check(specs[i], fetcher, deadline);
    }
  }));
  let errors = 0;
  let warnings = 0;
  for (const [index, { status, observed }] of results.entries()) {
    const { url, expectation, accept } = specs[index];
    log(`${status} – ${url}${accept ? ' (Accept: ' + accept + ')' : ''} | attendu ${expectation} | observé ${printable(observed)}`);
    if (status === 'ERREUR') errors++;
    if (status === 'AVERTISSEMENT') warnings++;
  }
  log(`Bilan – ${specs.length} contrôles, ${errors} erreur(s), ${warnings} avertissement(s)`);
  return errors ? 1 : 0;
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)) {
  try {
    const { values } = parseArgs({ options: { 'worker-origin': { type: 'string' }, help: { type: 'boolean' } } });
    if (values.help) {
      console.log('node Scripts/check-public-discovery.mjs [--worker-origin https://tankwars-api.<compte>.workers.dev]\n' +
        'La valeur de repli est WORKER_API_URL. Code 1 si un contrôle obligatoire échoue.');
    } else {
      process.exitCode = await runPublicChecks({ worker: values['worker-origin'] ?? process.env.WORKER_API_URL });
    }
  } catch (error) {
    console.error(`ERREUR – ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
