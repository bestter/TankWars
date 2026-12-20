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
const valueRobotsParameter = /(?<=^|[\s:])(?:(?:max-snippet|max-video-preview)\s*:\s*[+-]?\d+|max-image-preview\s*:\s*(?:none|standard|large))(?:(\s*:)|(?=$|\s))/g;
// Missing a prefix, even a malformed one, can make later rules look global.
const robotsAgentPrefix = /^([^\s,:]+)\s*:/;
const standaloneRobotsRules = new Set([
  'all', 'none', 'index', 'noindex', 'follow', 'nofollow', 'nosnippet', 'noimageindex',
  'indexifembedded', 'notranslate', 'noarchive', 'nocache', 'nopagereadaloud',
]);

function requireCheck(condition, message) {
  if (!condition) throw new Error(message);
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
    const cleaned = rules.replace(valueRobotsParameter, (match, colon) => colon ? ' *: ' : ' ').replace(/\s*:\s*/g, ': ');
    let invalidPrefix = false;
    for (const token of cleaned.split(/\s+/)) {
      if (!token) continue;
      if (token.endsWith(':')) {
        const label = token.slice(0, -1);
        if (inlineAgents && !robotsParameters.has(label)) {
          // An empty HTTP prefix also maps to '*' and ends the previous crawler's scope.
          agent = robotsAgent(label);
          ambiguous = agent === '*';
          if (ambiguous) result.ambiguous = true;
          invalidPrefix = !label;
        } else if (!agent) invalidPrefix = true;
        continue;
      }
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

function pageRobots(root) {
  const result = robotsRules();
  for (const meta of root.querySelectorAll('meta[name][content]')) {
    const name = meta.getAttribute('name').trim().toLowerCase();
    // Preserve punctuation in names like archive.org_bot, but keep controls out of diagnostics.
    if (/[\s\p{Cc}\p{Cf}]/u.test(name)) continue;
    if (!robotMetaNames.has(name) && !/(?:bot|^googleother)(?:-.+)?$/.test(name)) continue;
    for (const part of robotsParts(meta.content)) {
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

function requirePageRobots(document, headers, follow) {
  // Google also reads body tags. Reject conflicts anywhere but require a complete head.
  requireRobots(pageRobots(document), follow, 'robots HTML');
  requireRobots(pageRobots(document.head), follow, 'robots HTML dans <head>');
  requireRobots(robotsHeaders(headers), follow, 'X-Robots-Tag', { optional: follow === 'follow' });
}

// RFC 8288: commas and semicolons inside a target or quoted parameter are data.
function splitLinkParts(value, separator) {
  const parts = [];
  let start = 0;
  let closing;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (closing === '"' && char === '\\') i++;
    else if (closing) {
      if (char === closing) closing = undefined;
    } else if (char === '<') closing = '>';
    else if (char === '"') closing = '"';
    else if (char === separator) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

function requireCanonical(document, headers, url, responseUrl = url) {
  const links = [...document.head.querySelectorAll('link[rel~="canonical" i]')];
  requireCheck(links.length === 1 && links[0].getAttribute('href') === url, `canonique absente ou divergente (attendu ${url})`);
  for (const attribute of ['hreflang', 'lang', 'media', 'type']) {
    requireCheck(!links[0].hasAttribute(attribute), 'canonique HTML ignorée à cause de l’attribut ' + attribute);
  }

  const header = headers.get('link');
  if (!header) return;
  for (const link of splitLinkParts(header, ',')) {
    const [target, ...parameters] = splitLinkParts(link, ';');
    let rel;
    let anchor;
    for (const parameter of parameters) {
      const match = parameter.match(/^(rel|anchor)\s*=\s*(?:"(.*)"|(\S+))$/i);
      if (!match) continue;
      const value = match[2]?.replace(/\\(.)/g, '$1') ?? match[3];
      if (match[1].toLowerCase() === 'rel') rel ??= value;
      else anchor ??= value;
    }
    if (!rel?.toLowerCase().split(/\s+/).includes('canonical')) continue;
    if (anchor !== undefined && URL.parse(anchor, responseUrl)?.href !== responseUrl) continue;
    const href = target.match(/^<([^>]*)>$/)?.[1];
    requireCheck(href !== undefined && URL.parse(href, responseUrl)?.href === url,
      `canonique HTTP divergente (attendu ${url})`);
  }
}

function requireIndexable(document, headers, now) {
  const excludes = (rule) => rule === 'noindex' || rule === 'none';
  function verify({ global, uncertain, targeted, expiresAt, ambiguousExpiry }, source) {
    // The eight public pages must not exclude even a crawler already denied by robots.txt.
    const excluded = global.some(excludes) || targeted.some(({ rule }) => excludes(rule));
    requireCheck(!excluded, `noindex ou none présent dans ${source}`);
    requireCheck(expiresAt > now, `unavailable_after échu pour Googlebot dans ${source}`);
    // A rule of uncertain scope may be global, even after a denied crawler.
    const doubtful = [...uncertain.values()].some((rules) => [...rules].some(excludes));
    requireCheck(!doubtful, `indexabilité invérifiable (noindex ou none présent dans ${source} avec une portée incertaine)`);
    requireCheck(ambiguousExpiry > now, `indexabilité invérifiable pour Googlebot (portée incertaine de la directive unavailable_after échue dans ${source})`);
  }
  verify(pageRobots(document), 'le HTML');
  verify(robotsHeaders(headers), 'X-Robots-Tag');
}

// Fetch joins repeated fields with ", ", so the comparison covers every received value.
function signalHeaderProblem(headers, required) {
  const value = headers.get('content-signal');
  if (value === null) return required ? `en-tête HTTP Content-Signal absent (attendu ${contentSignal})` : undefined;
  if (signalMatches(value)) return undefined;
  return `en-tête HTTP Content-Signal divergent (attendu ${contentSignal}, observé ${JSON.stringify(value)})`;
}

function requireSignal(headers) {
  const problem = signalHeaderProblem(headers, true);
  requireCheck(!problem, problem);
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

function requireSitemap(document) {
  const root = document.documentElement;
  requireCheck(root?.localName === 'urlset' && root.namespaceURI === sitemapNamespace, 'XML sitemap urlset invalide');
  const urls = [...root.children].map((entry) => {
    requireCheck(entry.localName === 'url' && entry.namespaceURI === sitemapNamespace, 'entrée sitemap invalide');
    const locations = [...entry.children].filter((element) => element.localName === 'loc' && element.namespaceURI === sitemapNamespace);
    requireCheck(locations.length === 1 && locations[0].children.length === 0, 'entrée sitemap sans loc texte unique');
    return locations[0].textContent.trim();
  });
  const observed = new Set(urls);
  const missing = [...officialUrls].filter((url) => !observed.has(url));
  const extras = urls.filter((url) => !officialUrls.has(url)).length;
  const duplicates = urls.length - observed.size;
  requireCheck(!missing.length && !extras && !duplicates,
    `sitemap divergent (URL manquantes : ${missing.join(', ') || 'aucune'}, inattendues : ${extras}, doublons : ${duplicates})`);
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
  requireCheck(/contact/i.test(document.title) && /tankwars/i.test(document.title), 'titre de la page Contact absent');
}

function requireRules(text, problems) {
  const failures = problems(parseRobots(text));
  requireCheck(!failures.length, failures.join(' / '));
}

function checks(worker, versions, now, documents) {
  const html = (text) => documents.parseFromString(text, 'text/html');
  const plain = new Set(['text/plain']);
  const htmlType = new Set(['text/html']);
  const xml = new Set(['application/xml', 'text/xml']);
  const robots = '/robots.txt';
  const officialRobots = officialOrigin + robots;
  const signalHeader = 'en-tête Content-Signal absent ou conforme';
  const page = (url, expectation, verify, options = {}) =>
    ({ url, expectation, types: htmlType, verify, ...options });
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
    requireCanonical(document, headers, canonical, mirror + path);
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
      url: officialOrigin + '/sitemap.xml', expectation: `200 XML, huit URL officielles uniques, ${signalHeader}`,
      types: xml, verify: withSignalHeader((text) => requireSitemap(documents.parseFromString(text, 'application/xml'))),
    },
    {
      url: officialOrigin + '/llms.txt', expectation: `200 texte, titre TankWars et huit liens, ${signalHeader}`,
      types: plain, verify: withSignalHeader(requireLlms),
    },
    ...officialPaths.map((path) => {
      const lang = path.startsWith('/fr/') ? 'fr' : 'en';
      const url = officialOrigin + path;
      return page(url, `200 HTML ${lang}, canonique officielle, indexable, Content-Signal`, (text, headers) => {
        const document = html(text);
        const observed = document.documentElement.lang;
        requireCheck(observed === lang, `langue attendue ${lang}, observée ${JSON.stringify(observed)}`);
        requireCanonical(document, headers, url);
        requireIndexable(document, headers, now);
        requireSignal(headers);
      });
    }),
    page(officialOrigin + '/', '200 HTML habituel ou Markdown avec ai-train=no', (text, headers) => {
      if (mediaType(headers) === 'text/html') {
        const document = html(text);
        requireCheck(document.documentElement.lang === 'en', 'langue du retour HTML différente de en');
        requireCanonical(document, headers, officialOrigin + '/');
        requireIndexable(document, headers, now);
        requireSignal(headers);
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
  try {
    requireCheck(Number.isFinite(now), 'Horodatage invalide.');
    timestamp = new Date(now).toISOString();
    origin = workerOrigin(worker);
    versions = protocolVersions();
    const { JSDOM } = await import('jsdom');
    window = new JSDOM().window;
  } catch (error) {
    log(`ERREUR – ${errorMessage(error)}`);
    return 1;
  }
  try {
    // DOMParser builds inert documents without requesting page assets. Each
    // run owns the window that holds the queried documents' listeners.
    const specs = checks(origin, versions, now, new window.DOMParser());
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
