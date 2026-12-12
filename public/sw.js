const CACHE_NAME = "tankwars-v9";
const DOC_REFRESH_TIMEOUT_MS = 4000;
const APP_PATH_EN = "/index.html";
const APP_PATH_FR = "/fr/index.html";
const DOCS_CSS_PATH = "/docs.css";
const MANIFEST_PATH = "/manifest.json";
const OFFICIAL_ORIGIN = "https://tankwars-game.com";
const DOC_PATHS = new Set([
  "/guide/",
  "/fr/guide/",
  "/weapons/",
  "/fr/weapons/",
  "/faq/",
  "/fr/faq/",
]);
// Un manifeste encore frais dans le cache HTTP peut appartenir à l'ancienne version.
const RELOAD_FETCH_OPTIONS = { cache: "reload" };
const ASSETS = [
  "/favicon.svg",
  "/favicon-32.png",
  "/apple-touch-icon.png",
  "/icon-512.png",
];
const CLIENT_STATE_PATH = "/__sw_client_assets__";
const PENDING_DOCUMENTS_PATH = "/__sw_pending_documents__";
const CLAIM_CHECKPOINT_PATH = "/__sw_claim_checkpoint__";
const CLIENT_STATE_VERSION = 2;
const JAVASCRIPT_MIME_ESSENCES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);
const HTTP_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const clientEntryAssets = new Map();
const clientUsedAssets = new Map();
// URL blob du document, ou inventaire du cache à sa prise en charge si l'ancien
// client ne fournit pas d'URL. null indique un inventaire encore à prendre; [] un
// document sans URL dont l'entrée servie et les modules demandés sont déjà suivis.
const documentLifetimes = new Map();
const pendingDocumentUrls = new Map();
const freshClientEntries = new Set();
const pendingNavigationClients = new Map();
const parsedAssetDependencies = new Map();
let clientStateLoaded = false;
let clientStateSavePending = false;
let clientStatePersistedNonEmpty = false;
let clientStateSaveChain = Promise.resolve();
let installChangedRelease = false;
let pruneWaitingForDocument = true;
let unattributedClaimAssets = null;
let activating = false;
let clearClaimCheckpointAfterSave = false;

function hasPendingClaimSnapshot() {
  return [...documentLifetimes.values()].includes(null);
}

function retainPendingNavigationClient(clientId) {
  if (!clientId) return;
  pendingNavigationClients.set(
    clientId,
    (pendingNavigationClients.get(clientId) ?? 0) + 1
  );
}

function releasePendingNavigationClient(clientId) {
  if (!clientId) return;
  const remaining = (pendingNavigationClients.get(clientId) ?? 0) - 1;
  if (remaining > 0) {
    pendingNavigationClients.set(clientId, remaining);
  } else {
    pendingNavigationClients.delete(clientId);
  }
}

function trackClientEntry(clientId, assets) {
  if (!clientId || !Array.isArray(assets) || assets.length === 0) return false;
  const previous = clientEntryAssets.get(clientId);
  const next = [...assets];
  freshClientEntries.add(clientId);
  if (previous && sameAssetList(previous, next)) {
    return false;
  }
  if (previous) {
    clientUsedAssets.delete(clientId);
  }
  clientEntryAssets.set(clientId, next);
  return true;
}

function trackClientAsset(clientId, pathname) {
  if (!clientId || !isCacheableStaticAsset(pathname)) return false;
  let used = clientUsedAssets.get(clientId);
  if (!used) {
    used = new Set();
    clientUsedAssets.set(clientId, used);
  }
  if (used.has(pathname)) return false;
  used.add(pathname);
  return true;
}

function isDocumentUrl(value) {
  return typeof value === "string" && value.startsWith(`blob:${self.location.origin}/`);
}

function isAppWindow(client) {
  if (!client?.url) return false;
  try {
    const url = new URL(client.url, self.location.origin);
    return url.origin === self.location.origin && (Boolean(canonicalAppCacheKey(url.pathname)) || isContactPath(url.pathname));
  } catch {
    return false;
  }
}

// Le HTML à la prise en charge peut déjà appartenir à une autre publication.
// Même un module mis en cache par un autre onglet peut alors servir à Précédent.
// Une entrée servie et observée suffit, comme pour un document marqué : ses imports
// se retrouvent depuis ses modules en cache, sans adopter ceux des autres onglets.
async function rememberAssetForLegacyWindows(pathname, requestingClientId) {
  if (!clientStateLoaded && !(await syncClientState())) return;
  const legacyIds = [];
  for (const [id, inventory] of documentLifetimes) {
    if (id === requestingClientId || isDocumentUrl(inventory) || clientEntryAssets.has(id)) continue;
    legacyIds.push(id);
  }
  if ((!unattributedClaimAssets && legacyIds.length === 0) || typeof self.clients?.matchAll !== "function") return;
  let visible;
  let changed = false;
  try {
    const windows = await self.clients.matchAll({ type: "window" });
    visible = new Set(windows.map(client => client.id));
    // Après la perte des identifiants, Précédent peut faire réapparaître une fenêtre inconnue.
    if (unattributedClaimAssets) {
      for (const client of windows) {
        if (client.id && isAppWindow(client) && !clientEntryAssets.has(client.id) && !documentLifetimes.has(client.id)) {
          documentLifetimes.set(client.id, []);
          legacyIds.push(client.id);
          changed = true;
        }
      }
    }
  } catch (err) {
    logWarn("[sw] Could not identify visible legacy windows; retaining asset", err);
  }
  for (const id of legacyIds) {
    if ((!visible || visible.has(id)) && trackClientAsset(id, pathname)) changed = true;
  }
  if (changed) await syncClientState({ save: true });
}

async function canReadDocumentUrl(url) {
  try {
    return (await fetch(url)).ok;
  } catch {
    // Le navigateur révoque cette URL lorsqu'il détruit le document.
    return false;
  }
}

async function loadPersistedClientState() {
  const stored = await caches.match(CLIENT_STATE_PATH, { cacheName: CACHE_NAME });
  if (!stored) return;
  clientStatePersistedNonEmpty = true;
  const parsed = JSON.parse(await stored.clone().text());
  if (!parsed || typeof parsed !== "object") return;
  if (parsed.version === CLIENT_STATE_VERSION && parsed.documents && typeof parsed.documents === "object") {
    for (const [id, lifetime] of Object.entries(parsed.documents)) {
      if (!id || documentLifetimes.get(id)) continue;
      if (lifetime === null || isDocumentUrl(lifetime)) documentLifetimes.set(id, lifetime);
      if (Array.isArray(lifetime)) {
        const valid = lifetime.every(path => typeof path === "string" && isCacheableStaticAsset(path));
        documentLifetimes.set(id, valid ? lifetime : null);
      }
    }
  }
  // Les anciennes entrées pouvaient être déduites du cache plutôt qu'observées.
  const entries = parsed.version === CLIENT_STATE_VERSION ? parsed.entries : null;
  if (entries && typeof entries === "object") {
    for (const [id, list] of Object.entries(entries)) {
      if (
        !id ||
        freshClientEntries.has(id) ||
        clientEntryAssets.has(id) ||
        !Array.isArray(list)
      ) {
        continue;
      }
      const validList = list.filter(
        (item) => typeof item === "string" && isCacheableStaticAsset(item)
      );
      if (validList.length > 0) {
        clientEntryAssets.set(id, validList);
      }
    }
  }
  const used = parsed.used;
  if (used && typeof used === "object") {
    for (const [id, list] of Object.entries(used)) {
      if (!id || freshClientEntries.has(id) || !Array.isArray(list)) {
        continue;
      }
      for (const item of list) {
        if (typeof item === "string" && isCacheableStaticAsset(item)) {
          trackClientAsset(id, item);
        }
      }
    }
  }
}

function pendingDocumentKey(id) {
  return `${PENDING_DOCUMENTS_PATH}/${encodeURIComponent(id)}`;
}

// Un onglet suspendu ne peut pas renvoyer son URL. Après deux échecs du registre,
// en lecture comme en écriture, conserver seulement son marqueur, sans recopier
// l'inventaire. Une entrée par document : l'ajout ne relit ni n'écrase les autres.
async function checkpointDocument(id) {
  const url = documentLifetimes.get(id);
  if (!isDocumentUrl(url)) return;
  pendingDocumentUrls.set(id, url);
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(pendingDocumentKey(id), new Response(url));
  } catch (err) {
    logWarn("[sw] Pending document marker could not be saved", err);
  }
}

async function readPendingDocumentMarkers() {
  const markers = [];
  // Les builds précédents de v9 gardaient tous les marqueurs dans une seule entrée.
  const legacy = await caches.match(PENDING_DOCUMENTS_PATH, { cacheName: CACHE_NAME });
  if (legacy) {
    const parsed = await legacy.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) markers.push(...Object.entries(parsed));
  }
  const cache = await caches.open(CACHE_NAME);
  const prefix = `${PENDING_DOCUMENTS_PATH}/`;
  const pending = [];
  for (const request of await cache.keys()) {
    const { pathname } = new URL(typeof request === "string" ? request : request.url, self.location.origin);
    if (!pathname.startsWith(prefix)) continue;
    try {
      pending.push([decodeURIComponent(pathname.slice(prefix.length)), pathname]);
    } catch {
      // Clé illisible : ce n'est pas un marqueur écrit par ce service worker.
    }
  }
  const read = await Promise.all(pending.map(async ([id, pathname]) => {
    const stored = await caches.match(pathname, { cacheName: CACHE_NAME });
    return stored ? [id, await stored.text()] : null;
  }));
  return [...markers, ...read.filter(Boolean)];
}

async function recoverPendingDocuments() {
  for (const [id, url] of await readPendingDocumentMarkers()) {
    if (!id || !isDocumentUrl(url)) continue;
    pendingDocumentUrls.set(id, url);
    // Une sauvegarde a pu réussir juste avant un arrêt ou un refus de suppression.
    if (!isDocumentUrl(documentLifetimes.get(id))) documentLifetimes.set(id, url);
  }
  clientStateSavePending ||= pendingDocumentUrls.size > 0;
}

async function writeClientStateSnapshot() {
  if (clientEntryAssets.size === 0 && clientUsedAssets.size === 0 && documentLifetimes.size === 0) {
    if (!clientStatePersistedNonEmpty) return;
    const cache = await caches.open(CACHE_NAME);
    await cache.delete(CLIENT_STATE_PATH);
    clientStatePersistedNonEmpty = false;
    return;
  }
  const entries = {};
  for (const [id, assets] of clientEntryAssets.entries()) {
    if (id && assets.length > 0) entries[id] = assets;
  }
  const used = {};
  for (const [id, assets] of clientUsedAssets.entries()) {
    if (id && assets.size > 0) used[id] = [...assets];
  }
  const cache = await caches.open(CACHE_NAME);
  const documents = documentLifetimes.size ? Object.fromEntries(documentLifetimes) : undefined;
  await cache.put(
    CLIENT_STATE_PATH,
    new Response(JSON.stringify({ version: CLIENT_STATE_VERSION, entries, used, documents }), {
      headers: { "Content-Type": "application/json; charset=utf-8" },
    })
  );
  clientStatePersistedNonEmpty = true;
  if (pendingDocumentUrls.size) {
    // Le registre fait de nouveau autorité. Un refus de suppression ne doit
    // pas bloquer les mises à jour. La suppression sera reprise au redémarrage.
    const keys = [PENDING_DOCUMENTS_PATH, ...[...pendingDocumentUrls.keys()].map(pendingDocumentKey)];
    pendingDocumentUrls.clear();
    const results = await Promise.allSettled(keys.map(key => cache.delete(key)));
    const failure = results.find(result => result.status === "rejected");
    if (failure) logWarn("[sw] Pending document cleanup deferred", failure.reason);
  }
}

function syncClientState({ save = false, finishClaim = false, backupDocumentId } = {}) {
  const task = async () => {
    clientStateSavePending ||= save;
    clearClaimCheckpointAfterSave ||= finishClaim;
    if (!clientStateLoaded) {
      try {
        await loadPersistedClientState();
        await recoverPendingDocuments();
        if (!activating) await recoverClaimCheckpoint();
        clientStateLoaded = true;
      } catch (err) {
        logWarn("[sw] Client tracking deferred: persisted state could not be read", err);
        // Sans lecture, le marqueur serait perdu au prochain arrêt du service worker.
        if (backupDocumentId) await checkpointDocument(backupDocumentId);
        return false;
      }
    }
    if (clientStateSavePending) {
      try {
        await writeClientStateSnapshot();
      } catch (err) {
        logWarn("[sw] Client tracking deferred: persisted state could not be saved", err);
        if (backupDocumentId) await checkpointDocument(backupDocumentId);
        return false;
      }
      clientStateSavePending = false;
    }
    if (clearClaimCheckpointAfterSave) {
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.delete?.(CLAIM_CHECKPOINT_PATH);
        clearClaimCheckpointAfterSave = false;
      } catch (err) {
        logWarn("[sw] Claim checkpoint cleanup deferred", err);
        return false;
      }
    }
    return true;
  };
  const run = clientStateSaveChain.then(task, task);
  clientStateSaveChain = run.catch(() => undefined);
  return run;
}

function sameAssetList(a, b) {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((item) => setB.has(item));
}

function extractReferencedAssets(sourceText) {
  const referenced = new Set();
  const pattern = /(?:["'`])(?:\.\/|\/?assets\/)([\w.-]+\.(?:js|css))(?=["'`])/g;
  for (const match of sourceText.matchAll(pattern)) {
    referenced.add(`/assets/${match[1]}`);
  }
  return [...referenced];
}

function logWarn(message, err) {
  if (typeof console !== "undefined") {
    console.warn(message, err);
  }
}

async function findCachedManifest(request) {
  const options = { cacheName: CACHE_NAME };
  const exact = await caches.match(request, options);
  if (exact?.ok) return exact;

  const canonical = await caches.match(MANIFEST_PATH, options);
  return canonical?.ok ? canonical : undefined;
}

function normalizeDocPath(pathname) {
  let clean = pathname;
  if (clean.endsWith("/index.html")) {
    clean = clean.slice(0, -"index.html".length);
  } else if (!clean.endsWith("/")) {
    clean = `${clean}/`;
  }
  return DOC_PATHS.has(clean) ? clean : null;
}

function canonicalAppCacheKey(pathname) {
  if (pathname === "/" || pathname === APP_PATH_EN) {
    return APP_PATH_EN;
  }
  if (pathname === "/fr" || pathname === "/fr/" || pathname === APP_PATH_FR) {
    return APP_PATH_FR;
  }
  return null;
}

function isContactPath(pathname) {
  return (
    pathname === "/contact" ||
    pathname === "/contact/" ||
    pathname === "/contact/index.html"
  );
}

function isStrictAppFetchPath(pathname, appCacheKey) {
  if (appCacheKey === APP_PATH_EN) {
    return pathname === "/" || pathname === APP_PATH_EN;
  }
  if (appCacheKey === APP_PATH_FR) {
    return pathname === "/fr" || pathname === "/fr/" || pathname === APP_PATH_FR;
  }
  return false;
}

function hasInvitationToken(urlLike) {
  if (!urlLike) return false;
  try {
    const parsed =
      urlLike instanceof URL ? urlLike : new URL(urlLike, self.location.origin);
    for (const key of parsed.searchParams.keys()) {
      if (key.toLowerCase() === "token") return true;
    }
    return false;
  } catch {
    return true;
  }
}

function splitHeaderValues(headerValue) {
  const values = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < headerValue.length; i += 1) {
    const ch = headerValue[i];
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      values.push(headerValue.slice(start, i));
      start = i + 1;
    }
  }
  values.push(headerValue.slice(start));
  return values;
}

function parseSingleMimeEssence(rawSegment) {
  const trimmed = rawSegment.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0) return null;
  const type = trimmed.slice(0, slashIndex);
  if (!HTTP_TOKEN_PATTERN.test(type)) return null;
  const afterSlash = trimmed.slice(slashIndex + 1);
  const semiIndex = afterSlash.indexOf(";");
  const rawSubtype = semiIndex === -1 ? afterSlash : afterSlash.slice(0, semiIndex);
  const subtype = rawSubtype.replace(/[\t\n\r ]+$/g, "");
  if (!subtype || !HTTP_TOKEN_PATTERN.test(subtype)) return null;
  return `${type.toLowerCase()}/${subtype.toLowerCase()}`;
}

function extractMimeEssence(contentTypeHeader) {
  if (typeof contentTypeHeader !== "string" || contentTypeHeader.length === 0) {
    return null;
  }
  let essence = null;
  for (const segment of splitHeaderValues(contentTypeHeader)) {
    const parsed = parseSingleMimeEssence(segment);
    if (!parsed || parsed === "*/*" || parsed.endsWith("/*")) {
      continue;
    }
    essence = parsed;
  }
  return essence;
}

function isHtmlResponse(response) {
  return extractMimeEssence(response?.headers?.get?.("content-type") ?? "") === "text/html";
}

function isJsonResponse(response) {
  const essence = extractMimeEssence(response?.headers?.get?.("content-type") ?? "");
  return essence === "application/json" || essence === "application/manifest+json";
}

function isCacheableStaticAsset(pathname) {
  return pathname.startsWith("/assets/");
}

function hasValidAssetMimeType(response, pathname) {
  if (!pathname) return true;
  const lowerPath = pathname.toLowerCase();
  if (lowerPath.endsWith(".js") || lowerPath.endsWith(".mjs")) {
    const essence = extractMimeEssence(response?.headers?.get?.("content-type") ?? "");
    return essence !== null && JAVASCRIPT_MIME_ESSENCES.has(essence);
  }
  if (lowerPath.endsWith(".css")) {
    return extractMimeEssence(response?.headers?.get?.("content-type") ?? "") === "text/css";
  }
  return true;
}

function isValidCachedAssetResponse(response, expectedPath) {
  if (
    response?.status !== 200 ||
    response.redirected ||
    isHtmlResponse(response) ||
    hasInvitationToken(response.url)
  ) {
    return false;
  }
  if (!response.url) {
    return hasValidAssetMimeType(response, expectedPath);
  }
  try {
    const url = new URL(response.url, self.location.origin);
    if (url.origin !== self.location.origin) return false;
    if (expectedPath && (url.pathname !== expectedPath || Boolean(url.search))) {
      return false;
    }
    return hasValidAssetMimeType(response, expectedPath || url.pathname);
  } catch {
    return false;
  }
}

function isDocsStylesheet(response) {
  return isValidCachedAssetResponse(response, DOCS_CSS_PATH);
}

async function cachedDocsStylesheet() {
  try {
    const cached = await caches.match(DOCS_CSS_PATH, { cacheName: CACHE_NAME });
    return isDocsStylesheet(cached) ? cached : null;
  } catch (err) {
    logWarn("[sw] Cached stylesheet lookup failed", err);
    return null;
  }
}

async function fetchDocsStylesheet(event) {
  let response;
  try {
    // Son URL reste la même après une publication limitée aux styles.
    response = await fetch(event.request, { cache: "no-cache" });
  } catch (err) {
    const cached = await cachedDocsStylesheet();
    if (cached) return cached;
    throw err;
  }
  if (!isDocsStylesheet(response)) return (await cachedDocsStylesheet()) ?? response;

  const copy = response.clone();
  const cacheWrite = caches.open(CACHE_NAME)
    .then((cache) => cache.put(DOCS_CSS_PATH, copy))
    .catch((err) => logWarn("[sw] Stylesheet cache update failed", err));
  if (typeof event.waitUntil === "function") {
    event.waitUntil(cacheWrite);
  }
  return response;
}

function isExplicitFrenchQuery(searchParams) {
  const values = searchParams.getAll("lng");
  return values.length === 1 && values[0].trim().toLowerCase() === "fr";
}

function canCacheDocumentResponse(response, requestHasToken, expectedCheck) {
  if (response?.status !== 200 || response.redirected || requestHasToken) {
    return false;
  }
  if (hasInvitationToken(response.url) || !isHtmlResponse(response)) {
    return false;
  }
  if (!expectedCheck) {
    return true;
  }
  if (!response.url) {
    return true;
  }
  try {
    const url = new URL(response.url, self.location.origin);
    return url.origin === self.location.origin && expectedCheck(url.pathname);
  } catch {
    return false;
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function offlineUnavailableResponse(isFr, heading, body, links = "") {
  const lang = isFr ? "fr" : "en";
  const safeHeading = escapeHtml(heading);
  const safeBody = escapeHtml(body);
  const html = `<!doctype html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="color-scheme" content="dark" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${safeHeading} | Bestter's TankWars</title>
    <link rel="stylesheet" href="/docs.css" />
  </head>
  <body>
    <div class="doc-shell">
      <main id="main-content" class="doc-main">
        <h1>${safeHeading}</h1>
        <p>${safeBody}</p>
        ${links}
      </main>
    </div>
  </body>
</html>`;
  return new Response(html, {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';",
    },
  });
}

function offlineDocUnavailableResponse(docPath) {
  const isFr = docPath.startsWith("/fr/");
  return offlineUnavailableResponse(
    isFr,
    isFr ? "Page non disponible hors ligne" : "Page unavailable offline",
    isFr
      ? "Vous êtes hors ligne et cette page ou traduction n’a pas encore été visitée avec une connexion active."
      : "You are offline and this page or translation has not been visited while online yet.",
    `<div class="doc-cta-row">
          <a class="doc-cta" href="/?lng=en" hreflang="en">${isFr ? "Jouer (EN)" : "Play (EN)"}</a>
          <a class="doc-cta" href="/fr/" hreflang="fr">${isFr ? "Jouer (FR)" : "Play (FR)"}</a>
        </div>`
  );
}

function offlineGameUnavailableResponse(isFr) {
  return offlineUnavailableResponse(
    isFr,
    isFr ? "Jeu non disponible hors ligne" : "Game unavailable offline",
    isFr
      ? "Les ressources nécessaires au démarrage du jeu ne sont pas en cache. Rétablissez la connexion, puis rechargez cette page."
      : "The resources needed to start the game are not cached. Reconnect to the internet and reload this page."
  );
}

function* nonCommentHtmlSlices(html) {
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf("<!--", cursor);
    if (start === -1) {
      yield html.slice(cursor);
      return;
    }
    if (start > cursor) {
      yield html.slice(cursor, start);
    }
    const end = html.indexOf("-->", start + 4);
    if (end === -1) return;
    cursor = end + 3;
  }
}

function hasDocumentCanonical(html, docKey) {
  const expected = `${OFFICIAL_ORIGIN}${docKey}`;
  // Avancer dans le HTML original sans recoller les fragments séparés par un
  // commentaire. Dans un bloc de texte, seul son propre marqueur de fin compte.
  // Semgrep 1.172.0 rejette ce littéral si le marqueur de commentaire HTML vient en premier.
  const tags = /<\/head\s*>|<!--|<(script|style|title|link|body)(?=[\s/>])([^<>]*)>/gi;
  const closingTags = {
    script: /<\/script\s*>/gi,
    style: /<\/style\s*>/gi,
    title: /<\/title\s*>/gi,
  };
  let found = false;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    if (match[0] === "<!--") {
      const end = html.indexOf("-->", tags.lastIndex);
      if (end === -1) return false;
      tags.lastIndex = end + 3;
      continue;
    }
    const [, name, attrs] = match;
    const tag = name?.toLowerCase();
    if (!tag || tag === "body") return found;
    if (tag !== "link") {
      const endTag = closingTags[tag];
      endTag.lastIndex = tags.lastIndex;
      if (!endTag.exec(html)) return false;
      tags.lastIndex = endTag.lastIndex;
      continue;
    }
    // Consommer chaque valeur entre guillemets au complet pour ne pas prendre
    // un exemple de rel ou href dans un autre attribut pour un vrai attribut.
    let rel;
    let href;
    for (const [, key, double, single] of attrs.matchAll(/\s([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const attribute = key.toLowerCase();
      if (attribute === "rel") rel ??= double ?? single;
      if (attribute === "href") href ??= double ?? single;
    }
    if (!rel || !/(?:^|[\t\n\f\r ])canonical(?:$|[\t\n\f\r ])/i.test(rel)) continue;
    if (found || href !== expected) return false;
    found = true;
  }
  return false;
}

async function validatedDocumentation(response, docKey, { preserveOriginal = false } = {}) {
  if (!canCacheDocumentResponse(response, false, (pathname) => normalizeDocPath(pathname) === docKey)) {
    return null;
  }
  // Pour une navigation, réserver la copie avant de rendre le flux au navigateur.
  const candidate = preserveOriginal ? response.clone() : response;
  const html = await candidate.clone().text();
  return hasDocumentCanonical(html, docKey) ? candidate : null;
}

function extractStartupAssets(html) {
  const modules = [];
  const linkAssets = [];
  for (const slice of nonCommentHtmlSlices(html)) {
    for (const match of slice.matchAll(/<script\b([^>]*)>/gi)) {
      const attrs = match[1];
      if (!/(?:^|\s)type\s*=\s*(["'])module\1/i.test(attrs)) continue;
      const src = attrs.match(/(?:^|\s)src\s*=\s*(["'])(\/assets\/[\w.-]+\.js)\1/i);
      if (src) modules.push(src[2]);
    }
    for (const match of slice.matchAll(/<link\b([^>]*)>/gi)) {
      const attrs = match[1];
      const rel = attrs
        .match(/(?:^|\s)rel\s*=\s*(["'])(stylesheet|modulepreload)\1/i)?.[2]
        ?.toLowerCase();
      if (!rel) continue;
      const href = attrs.match(
        rel === "stylesheet"
          ? /(?:^|\s)href\s*=\s*(["'])(\/assets\/[\w.-]+\.css)\1/i
          : /(?:^|\s)href\s*=\s*(["'])(\/assets\/[\w.-]+\.js)\1/i
      );
      if (href) linkAssets.push(href[2]);
    }
  }
  return modules.length === 0 ? [] : [...new Set([...modules, ...linkAssets])];
}

async function findCachedPlayableApp(appCacheKey, resultingClientId = undefined) {
  const options = { cacheName: CACHE_NAME };
  try {
    const page = await caches.match(appCacheKey, options);
    if (!canCacheDocumentResponse(page, false, (pathname) => isStrictAppFetchPath(pathname, appCacheKey))) {
      return null;
    }
    const html = await page.clone().text();
    const assets = extractStartupAssets(html);
    if (assets.length === 0) return null;
    const cached = await Promise.all(
      assets.map((asset) =>
        caches.match(asset, options).then((res) => isValidCachedAssetResponse(res, asset))
      )
    );
    if (!cached.every(Boolean)) return null;
    if (trackClientEntry(resultingClientId, assets) || clientStateSavePending) {
      await syncClientState({ save: true });
    }
    return page;
  } catch (err) {
    logWarn("[sw] Cached game lookup failed", err);
    return null;
  }
}

async function fetchPrecacheAppEntry(sourcePath, cacheKey) {
  const request = new Request(new URL(sourcePath, self.location.origin), {
    cache: "reload",
    redirect: "error",
  });
  const page = await fetch(request);
  if (
    !canCacheDocumentResponse(page, false, (pathname) =>
      isStrictAppFetchPath(pathname, cacheKey)
    )
  ) {
    throw new Error(`[sw] App document precache failed for ${sourcePath}`);
  }
  const assets = extractStartupAssets(await page.clone().text());
  if (assets.length === 0) {
    throw new Error(`[sw] App document precache missing startup module for ${sourcePath}`);
  }
  return { page, assets };
}

async function precacheAppEntries(cache, appWasOpen) {
  const [enEntry, frEntry, existingEn, existingFr] = await Promise.all([
    fetchPrecacheAppEntry("/", APP_PATH_EN),
    fetchPrecacheAppEntry("/fr/", APP_PATH_FR),
    readCachedAppEntry(APP_PATH_EN),
    readCachedAppEntry(APP_PATH_FR),
  ]);
  if (
    enEntry.assets.length === 0 ||
    frEntry.assets.length === 0 ||
    !sameAssetList(enEntry.assets, frEntry.assets)
  ) {
    throw new Error("[sw] App document precache asset mismatch between EN and FR");
  }
  const existingEnAssets = existingEn?.assets ?? [];
  const existingFrAssets = existingFr?.assets ?? [];
  const isReleaseChange =
    enEntry.assets.length > 0 &&
    (existingEnAssets.length > 0 || existingFrAssets.length > 0) &&
    (!sameAssetList(existingEnAssets, enEntry.assets) ||
      !sameAssetList(existingFrAssets, enEntry.assets));
  // Seule une absence confirmée autorise à remplacer les pages sans préparer leurs modules.
  const mayBePlayable = async (entry, assets) =>
    Boolean(entry) && (await readCachedAssetsState(assets)) !== "missing";
  const mayHavePlayablePreviousRelease =
    isReleaseChange &&
    ((await mayBePlayable(existingEn, existingEnAssets)) ||
      (await mayBePlayable(existingFr, existingFrAssets)));

  if (appWasOpen || mayHavePlayablePreviousRelease) {
    // Les deux pages utilisent les mêmes fichiers. Les préparer avant l’activation, même
    // si le joueur est déjà passé au guide. Un échec ne doit pas remplacer un jeu utilisable.
    await Promise.all(
      enEntry.assets.map((assetPath) => cacheStartupAsset(cache, assetPath))
    );
    if (mayHavePlayablePreviousRelease && !(await hasCachedAssets(enEntry.assets))) {
      throw new Error("[sw] App release startup assets precache failed");
    }
  }
  const committed = await commitAppEntryWrites(cache, [
    { key: APP_PATH_EN, response: enEntry.page, previous: existingEn?.response ?? null },
    { key: APP_PATH_FR, response: frEntry.page, previous: existingFr?.response ?? null },
  ]);
  if (!committed) {
    throw new Error("[sw] App document precache commit failed");
  }
  installChangedRelease = isReleaseChange;
}

async function withRefreshTimeout(refresh) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return refresh(AbortSignal.timeout(DOC_REFRESH_TIMEOUT_MS));
  }
  if (typeof AbortController === "undefined" || typeof setTimeout !== "function") {
    return refresh(undefined);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOC_REFRESH_TIMEOUT_MS);
  try {
    // Garder le délai actif pendant la lecture du corps de la réponse.
    return await refresh(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function cacheDocKey(cache, docKey) {
  try {
    await withRefreshTimeout(async (signal) => {
      const response = await fetch(new URL(docKey, self.location.origin).href, { cache: "no-cache", ...(signal ? { signal } : {}) });
      const validated = await validatedDocumentation(response, docKey);
      if (validated) await cache.put(docKey, validated);
    });
  } catch (err) {
    logWarn("[sw] Document precache skipped", err);
  }
}

async function cacheStartupAsset(cache, assetPath) {
  try {
    const existing = await caches.match(assetPath, { cacheName: CACHE_NAME });
    if (isValidCachedAssetResponse(existing, assetPath)) return true;
    return await withRefreshTimeout(async (signal) => {
      const targetUrl = new URL(assetPath, self.location.origin).href;
      const reloadInit = { cache: "reload", ...(signal ? { signal } : {}) };
      const initialInit = existing
        ? reloadInit
        : signal
          ? { signal }
          : undefined;
      let response = await fetch(targetUrl, initialInit);
      if (
        !existing &&
        response?.status === 200 &&
        !response.redirected &&
        !hasValidAssetMimeType(response, assetPath)
      ) {
        response = await fetch(targetUrl, reloadInit);
      }
      if (!isValidCachedAssetResponse(response, assetPath)) return false;
      parsedAssetDependencies.delete(assetPath);
      // À l'installation, l'inventaire sera pris à l'activation. Lors d'une
      // navigation, le préchargement peut réchauffer un import partagé avant le jeu.
      if (clientStateLoaded) await rememberAssetForLegacyWindows(assetPath);
      await cache.put(assetPath, response);
      return true;
    });
  } catch (err) {
    logWarn("[sw] Startup asset precache skipped", err);
    return false;
  }
}

async function readCachedAppEntry(appKey) {
  // Une erreur de lecture empêche de garantir le retour aux deux pages précédentes.
  const page = await caches.match(appKey, { cacheName: CACHE_NAME });
  if (!canCacheDocumentResponse(page, false, (pathname) => isStrictAppFetchPath(pathname, appKey))) {
    return null;
  }
  const html = await page.clone().text();
  return { response: page, assets: extractStartupAssets(html) };
}

async function readCachedAppStartupAssets(appKey) {
  const entry = await readCachedAppEntry(appKey);
  return entry ? entry.assets : null;
}

async function rollbackAppEntryWrite(cache, entry) {
  try {
    if (entry.previous) {
      const restored =
        typeof entry.previous.clone === "function"
          ? entry.previous.clone()
          : entry.previous;
      await cache.put(entry.key, restored);
    } else if (typeof cache.delete === "function") {
      await cache.delete(entry.key);
    }
  } catch (rollbackErr) {
    logWarn("[sw] App entry cache rollback failed", rollbackErr);
  }
}

async function commitAppEntryWrites(cache, entries) {
  const results = await Promise.allSettled(
    entries.map((entry) => cache.put(entry.key, entry.response))
  );
  const failed = results.find((result) => result.status === "rejected");
  if (!failed) {
    return true;
  }
  logWarn("[sw] App entry cache write failed; rolling back", failed.reason);
  await Promise.all(
    entries
      .filter((_, index) => results[index].status === "fulfilled")
      .map((entry) => rollbackAppEntryWrite(cache, entry))
  );
  return false;
}

let appEntrySyncChain = Promise.resolve();

function enqueueAppEntrySync(task) {
  const run = appEntrySyncChain.then(task, task);
  appEntrySyncChain = run.catch(() => undefined);
  return run;
}

// "missing" exige une lecture réussie qui confirme l'absence. Une lecture rejetée
// laisse l'état "unknown" : la ressource peut encore servir la version jouable.
async function readCachedAssetsState(assets) {
  if (assets.length === 0) return "missing";
  const checks = await Promise.all(
    assets.map((asset) =>
      caches.match(asset, { cacheName: CACHE_NAME })
        .then((res) => (isValidCachedAssetResponse(res, asset) ? "present" : "missing"))
        .catch((err) => {
          logWarn("[sw] Cached startup asset lookup failed", err);
          return "unknown";
        })
    )
  );
  if (checks.includes("missing")) return "missing";
  return checks.includes("unknown") ? "unknown" : "present";
}

async function hasCachedAssets(assets) {
  return (await readCachedAssetsState(assets)) === "present";
}

function siblingAppEntry(appCacheKey) {
  return appCacheKey === APP_PATH_EN
    ? { key: APP_PATH_FR, path: "/fr/" }
    : { key: APP_PATH_EN, path: "/" };
}

async function fetchVerifiedAppEntry(sourcePath, cacheKey, expectedAssets) {
  try {
    return await withRefreshTimeout(async (signal) => {
      const targetUrl = new URL(sourcePath, self.location.origin).href;
      const request =
        typeof Request === "function"
          ? new Request(targetUrl, {
              cache: "no-cache",
              redirect: "error",
            })
          : { url: targetUrl };
      const response = await fetch(request, signal ? { signal } : undefined);
      if (!canCacheDocumentResponse(response, false, (pathname) => isStrictAppFetchPath(pathname, cacheKey))) {
        return null;
      }
      const html = await response.clone().text();
      const assets = extractStartupAssets(html);
      if (assets.length === 0 || !sameAssetList(assets, expectedAssets)) {
        return null;
      }
      return response;
    });
  } catch (err) {
    logWarn("[sw] Sibling app entry sync skipped", err);
    return null;
  }
}

// matchAll omet les documents suspendus dans le cache Précédent/Suivant.
async function includeRestorableDocuments(activeIds, windowClients) {
  const control = windowClients.map(client => documentLifetimes.get(client.id)).find(isDocumentUrl);
  let controlReadable;
  for (const [id, url] of documentLifetimes) {
    if (activeIds.has(id) || !isDocumentUrl(url)) continue;
    if (await canReadDocumentUrl(url)) {
      activeIds.add(id);
      continue;
    }
    // Distinguer une URL révoquée d'un hébergeur qui bloque toutes les lectures de blob.
    if (!control || !(controlReadable ??= await canReadDocumentUrl(control))) return false;
  }
  return true;
}

// L'installation laisse un témoin durable avant de céder la place à v9. Si le
// worker s'arrête entre clients.claim() et la sauvegarde des fenêtres, même
// une fenêtre absente de matchAll peut encore avoir besoin du cache existant.
async function recoverClaimCheckpoint() {
  const checkpoint = await caches.match(CLAIM_CHECKPOINT_PATH, { cacheName: CACHE_NAME });
  if (!checkpoint) return;
  const record = await checkpoint.json();
  if (Array.isArray(record) && record.every(path => typeof path === "string" && isCacheableStaticAsset(path))) {
    unattributedClaimAssets = record;
    return;
  }
  const cache = await caches.open(CACHE_NAME);
  // Prendre l'inventaire avant que la navigation de reprise installe une autre version.
  const paths = (await cachedAssetRequests(cache)).map(entry => entry.pathname);
  if (record === null) {
    // Même les identifiants des fenêtres n'ont pu être sauvegardés. Borner le
    // repli aux fichiers déjà disponibles à la reprise, y compris après un autre arrêt.
    await cache.put(CLAIM_CHECKPOINT_PATH, new Response(JSON.stringify(paths)));
    unattributedClaimAssets = paths;
    return;
  }
  if (!Array.isArray(record.clients) || !record.clients.every(id => typeof id === "string" && id)) {
    throw new Error("[sw] Invalid claim checkpoint");
  }
  for (const id of record.clients) {
    const previous = documentLifetimes.get(id);
    if (!isDocumentUrl(previous)) documentLifetimes.set(id, [...new Set([...(previous ?? []), ...paths])]);
  }
  clientStateSavePending = true;
  clearClaimCheckpointAfterSave = true;
}

async function collectKeepAssetSet(
  candidateAssetPaths,
  protectedClientIds = []
) {
  const roots = new Set();
  for (const appKey of [APP_PATH_EN, APP_PATH_FR]) {
    const assets = await readCachedAppStartupAssets(appKey);
    if (assets) {
      for (const asset of assets) roots.add(asset);
    }
  }

  if (typeof self.clients?.matchAll !== "function") {
    return null;
  }

  if (!(await syncClientState())) return null;

  if (hasPendingClaimSnapshot()) {
    const atClaim = [...new Set([...roots, ...candidateAssetPaths])];
    for (const [id, lifetime] of documentLifetimes) {
      if (lifetime === null) documentLifetimes.set(id, atClaim);
    }
    if (!(await syncClientState({ save: true }))) return null;
  }
  const windowClients = await self.clients.matchAll({ type: "window" });
  const activeIds = new Set();
  let hasUntrackedAppClient = false;
  for (const client of windowClients) {
    if (!isAppWindow(client)) continue;
    if (client.id) activeIds.add(client.id);
    else hasUntrackedAppClient = true;
  }
  pruneWaitingForDocument = !(await includeRestorableDocuments(activeIds, windowClients));
  if (pruneWaitingForDocument) return null;
  // Une navigation peut commencer pendant la lecture des URL des documents.
  for (const id of [...protectedClientIds, ...pendingNavigationClients.keys()]) {
    if (id) activeIds.add(id);
  }
  for (const id of activeIds) {
    const entryAssets = clientEntryAssets.get(id);
    for (const asset of clientUsedAssets.get(id) ?? []) roots.add(asset);
    if (entryAssets) {
      for (const asset of entryAssets) roots.add(asset);
    } else {
      hasUntrackedAppClient = true;
    }
  }

  // Une fenêtre historique absente peut toujours revenir avec Précédent.
  // Son inventaire et ses requêtes restent protégés sans bloquer les versions suivantes.
  // Les modules servis à un document conservé, visible ou non, peuvent déjà s'exécuter :
  // leurs imports à la demande ne se déduisent que de leur copie en cache.
  let stateMutated = false;
  const served = new Set(roots);
  const historical = new Set(unattributedClaimAssets);
  for (const [id, lifetime] of documentLifetimes) {
    if (activeIds.has(id)) continue;
    if (Array.isArray(lifetime)) {
      activeIds.add(id);
      for (const path of lifetime) historical.add(path);
      for (const path of [...(clientEntryAssets.get(id) ?? []), ...(clientUsedAssets.get(id) ?? [])]) {
        historical.add(path);
        served.add(path);
      }
    } else {
      documentLifetimes.delete(id);
      stateMutated = true;
    }
  }
  for (const id of [...clientEntryAssets.keys()]) {
    if (!activeIds.has(id)) {
      clientEntryAssets.delete(id);
      freshClientEntries.delete(id);
      stateMutated = true;
    }
  }
  for (const id of [...clientUsedAssets.keys()]) {
    if (!activeIds.has(id)) {
      clientUsedAssets.delete(id);
      stateMutated = true;
    }
  }

  if (stateMutated && !(await syncClientState({ save: true }))) return null;
  // Une page réseau peut déjà exécuter une autre version que les deux HTML en cache.
  if (hasUntrackedAppClient || roots.size === 0) return null;

  // Si chaque ressource /assets/* présente en cache est déjà protégée, éviter la lecture des bundles JS.
  const keep = new Set([...roots, ...historical]);
  if (candidateAssetPaths.every(path => keep.has(path))) return keep;
  const queue = [...keep];
  const visited = new Set();
  while (queue.length > 0) {
    const assetPath = queue.pop();
    if (!assetPath || visited.has(assetPath)) continue;
    visited.add(assetPath);
    if (!assetPath.endsWith(".js")) continue;
    try {
      let refs = parsedAssetDependencies.get(assetPath);
      if (!refs) {
        const cached = await caches.match(assetPath, { cacheName: CACHE_NAME });
        if (!isValidCachedAssetResponse(cached, assetPath)) {
          // Un module servi peut déjà s'exécuter malgré un échec de cache.put.
          // Un import à la demande jamais chargé peut être absent du cache.
          if (served.has(assetPath)) return null;
          continue;
        }
        const text = await cached.text();
        refs = extractReferencedAssets(text);
        parsedAssetDependencies.set(assetPath, refs);
      }
      for (const ref of refs) {
        if (!keep.has(ref)) {
          keep.add(ref);
          queue.push(ref);
        }
      }
    } catch (err) {
      logWarn("[sw] Asset pruning deferred: cached module dependencies could not be read", err);
      return null;
    }
  }
  return keep;
}

async function cachedAssetRequests(cache) {
  const requests = await cache.keys();
  const candidateAssets = [];
  for (const request of requests) {
    let url;
    try {
      url = new URL(
        typeof request === "string" ? request : request.url,
        self.location.origin
      );
    } catch {
      continue;
    }
    if (
      url.origin !== self.location.origin ||
      url.search ||
      !isCacheableStaticAsset(url.pathname)
    ) {
      continue;
    }
    candidateAssets.push({ request, pathname: url.pathname });
  }
  return candidateAssets;
}

async function pruneObsoleteAssets(
  cache,
  protectedClientIds = []
) {
  if (
    typeof cache?.keys !== "function" ||
    typeof cache?.delete !== "function"
  ) {
    return;
  }
  try {
    const candidateAssets = await cachedAssetRequests(cache);
    if (candidateAssets.length === 0 && !hasPendingClaimSnapshot()) return;

    const keep = await collectKeepAssetSet(
      candidateAssets.map((entry) => entry.pathname),
      protectedClientIds
    );
    if (!keep) return;

    await Promise.all(
      candidateAssets.map(async ({ request, pathname }) => {
        if (!keep.has(pathname)) {
          parsedAssetDependencies.delete(pathname);
          await cache.delete(request);
        }
      })
    );
  } catch (err) {
    logWarn("[sw] Obsolete asset pruning skipped", err);
  }
}

async function syncAppNavigation(appCacheKey, responseCopy, resultingClientId) {
  const newHtml = await responseCopy.clone().text();
  const newAssets = extractStartupAssets(newHtml);
  if (newAssets.length === 0) {
    logWarn("[sw] Missing startup assets in app response; preserving cached app entries");
    return;
  }
  const tracked = trackClientEntry(resultingClientId, newAssets);
  const trackingReady = syncClientState({ save: tracked });
  const protectedClients = resultingClientId ? [resultingClientId] : [];
  retainPendingNavigationClient(resultingClientId);

  try {
    return await enqueueAppEntrySync(async () => {
      if (!(await trackingReady)) return;
      const sibling = siblingAppEntry(appCacheKey);
      const [cache, existingPrimary, existingSibling] = await Promise.all([
        caches.open(CACHE_NAME),
        readCachedAppEntry(appCacheKey),
        readCachedAppEntry(sibling.key),
      ]);
      const existingAssets = existingPrimary?.assets ?? [];
      const existingSiblingAssets = existingSibling?.assets ?? [];
      const isReleaseChange =
        (existingAssets.length > 0 || existingSiblingAssets.length > 0) &&
        (!sameAssetList(existingAssets, newAssets) ||
          !sameAssetList(existingSiblingAssets, newAssets));

      if (isReleaseChange) {
        // Préparer les nouvelles ressources de démarrage avant de remplacer les entrées HTML.
        await Promise.all(newAssets.map((assetPath) => cacheStartupAsset(cache, assetPath)));
        if (!(await hasCachedAssets(newAssets))) {
          logWarn("[sw] Incomplete release assets; preserving previous cached app entries");
          return;
        }
      }

      const siblingNeedsSync =
        !existingSibling || !sameAssetList(existingSiblingAssets, newAssets);
      const writes = [
        {
          key: appCacheKey,
          response: responseCopy,
          previous: existingPrimary?.response ?? null,
        },
      ];

      if (siblingNeedsSync && newAssets.length > 0) {
        const siblingResponse = await fetchVerifiedAppEntry(
          sibling.path,
          sibling.key,
          newAssets
        );
        if (!siblingResponse) {
          logWarn("[sw] Sibling app entry unavailable or mismatched; preserving previous cached app entries");
          return;
        }
        writes.push({
          key: sibling.key,
          response: siblingResponse,
          previous: existingSibling?.response ?? null,
        });
      }

      const committed = await commitAppEntryWrites(cache, writes);
      if (committed) {
        await pruneObsoleteAssets(cache, protectedClients);
      }
    });
  } finally {
    releasePendingNavigationClient(resultingClientId);
  }
}

async function syncAppEntriesFromUnstoredHtml(responseCopy, resultingClientId) {
  const newHtml = await responseCopy.text();
  const newAssets = extractStartupAssets(newHtml);
  if (newAssets.length === 0) return;
  const tracked = trackClientEntry(resultingClientId, newAssets);
  const trackingReady = syncClientState({ save: tracked });
  const protectedClients = resultingClientId ? [resultingClientId] : [];
  retainPendingNavigationClient(resultingClientId);

  try {
    return await enqueueAppEntrySync(async () => {
      if (!(await trackingReady)) return;
      const [cache, existingEn, existingFr] = await Promise.all([
        caches.open(CACHE_NAME),
        readCachedAppEntry(APP_PATH_EN),
        readCachedAppEntry(APP_PATH_FR),
      ]);
      const existingEnAssets = existingEn?.assets ?? [];
      const existingFrAssets = existingFr?.assets ?? [];
      const enNeedsSync = !existingEn || !sameAssetList(existingEnAssets, newAssets);
      const frNeedsSync = !existingFr || !sameAssetList(existingFrAssets, newAssets);

      if (!enNeedsSync && !frNeedsSync) {
        await pruneObsoleteAssets(cache, protectedClients);
        return;
      }

      await Promise.all(newAssets.map((assetPath) => cacheStartupAsset(cache, assetPath)));
      if (!(await hasCachedAssets(newAssets))) {
        logWarn("[sw] Incomplete release assets; preserving previous cached app entries");
        return;
      }

      const [enRes, frRes] = await Promise.all([
        enNeedsSync ? fetchVerifiedAppEntry("/", APP_PATH_EN, newAssets) : null,
        frNeedsSync ? fetchVerifiedAppEntry("/fr/", APP_PATH_FR, newAssets) : null,
      ]);
      if ((enNeedsSync && !enRes) || (frNeedsSync && !frRes)) {
        logWarn("[sw] Incomplete EN/FR app entry fetch; preserving previous cached app entries");
        return;
      }

      const writes = [];
      if (enNeedsSync && enRes) {
        writes.push({
          key: APP_PATH_EN,
          response: enRes,
          previous: existingEn?.response ?? null,
        });
      }
      if (frNeedsSync && frRes) {
        writes.push({
          key: APP_PATH_FR,
          response: frRes,
          previous: existingFr?.response ?? null,
        });
      }

      const committed = await commitAppEntryWrites(cache, writes);
      if (committed) {
        await pruneObsoleteAssets(cache, protectedClients);
      }
    });
  } finally {
    releasePendingNavigationClient(resultingClientId);
  }
}

async function cacheActiveAppStartupAssets(cache, appKeys) {
  if (appKeys.size === 0) return;
  const assetPaths = new Set();
  await Promise.all(
    [...appKeys].map(async (appKey) => {
      try {
        const page = await caches.match(appKey, { cacheName: CACHE_NAME });
        if (!canCacheDocumentResponse(page, false, (pathname) => isStrictAppFetchPath(pathname, appKey))) {
          return;
        }
        const html = await page.clone().text();
        const startup = extractStartupAssets(html);
        for (const assetPath of startup) {
          assetPaths.add(assetPath);
        }
      } catch (err) {
        logWarn("[sw] Active app startup lookup skipped", err);
      }
    })
  );
  await Promise.all([...assetPaths].map((assetPath) => cacheStartupAsset(cache, assetPath)));
}

function parseCacheVersion(cacheName) {
  const match = /^tankwars-v(\d+)$/.exec(cacheName);
  return match ? Number(match[1]) : -1;
}

function otherVersionedCacheNames(keys) {
  return keys
    .filter((key) => parseCacheVersion(key) >= 0 && key !== CACHE_NAME)
    .sort((a, b) => parseCacheVersion(b) - parseCacheVersion(a));
}

async function pruneRetainedCache(cacheName) {
  try {
    const retainedCache = await caches.open(cacheName);
    if (
      typeof retainedCache?.keys !== "function" ||
      typeof retainedCache?.delete !== "function"
    ) {
      return;
    }
    const requests = await retainedCache.keys();
    await Promise.all(
      requests.map(async (request) => {
        try {
          const url = new URL(
            typeof request === "string" ? request : request.url,
            self.location.origin
          );
          if (
            url.origin === self.location.origin &&
            !url.search &&
            DOC_PATHS.has(url.pathname)
          ) {
            return;
          }
        } catch {
          // Supprimer toute entrée invalide d'un cache conservé.
        }
        await retainedCache.delete(request);
      })
    );
  } catch (err) {
    logWarn("[sw] Retained cache pruning skipped", err);
  }
}

async function matchPreservedDoc(docKey, cacheName, retainedCaches) {
  try {
    const cached = await caches.match(docKey, { cacheName });
    const response = await validatedDocumentation(cached, docKey);
    if (response) return { cacheName, response };
  } catch (err) {
    retainedCaches?.add(cacheName);
    logWarn("[sw] Previous document lookup failed", err);
  }
  return null;
}

async function findPreservedDoc(docKey, cacheNames, retainedCaches) {
  for (const cacheName of cacheNames) {
    const entry = await matchPreservedDoc(docKey, cacheName, retainedCaches);
    if (entry) return entry;
  }
  return null;
}

async function collectPreservedDocumentationEntries(cacheNames, retainedCaches) {
  if (cacheNames.length === 0) return new Map();
  const entries = await Promise.all(
    [...DOC_PATHS].map(async (docKey) => {
      const newestValid = await findPreservedDoc(docKey, cacheNames, retainedCaches);
      return newestValid ? [docKey, newestValid] : null;
    })
  );
  return new Map(entries.filter(Boolean));
}

async function findCachedDocumentation(docKey) {
  const current = await matchPreservedDoc(docKey, CACHE_NAME);
  if (current) return current.response;
  try {
    const cacheNames = otherVersionedCacheNames(await caches.keys());
    return (await findPreservedDoc(docKey, cacheNames))?.response;
  } catch (err) {
    logWarn("[sw] Other document caches lookup failed", err);
    return null;
  }
}

async function collectActiveAppKeys() {
  const appKeys = new Set();
  if (typeof self.clients?.matchAll !== "function") {
    return appKeys;
  }
  const windowClients = await self.clients.matchAll({ type: "window" });
  const appIds = new Set();
  for (const client of windowClients) {
    if (!client?.url) continue;
    let clientUrl;
    try {
      clientUrl = new URL(client.url, self.location.origin);
    } catch {
      continue;
    }
    if (clientUrl.origin !== self.location.origin) continue;
    const appKey = canonicalAppCacheKey(clientUrl.pathname);
    if (appKey || isContactPath(clientUrl.pathname)) {
      // La coquille Contact partage les ressources de démarrage du jeu déjà précaché.
      appKeys.add(appKey ?? APP_PATH_EN);
      if (client.id) appIds.add(client.id);
      continue;
    }
  }
  // Les pages revendiquées à l'activation peuvent encore exécuter l'ancien client
  // sans URL de document. Protéger ces pages, même absentes de matchAll lors
  // d'un simple redémarrage. Un remplacement du contrôleur invalide son bfcache.
  await syncClientState();
  let changed = false;
  for (const [id, lifetime] of documentLifetimes) {
    if (!isDocumentUrl(lifetime) && !appIds.has(id)) {
      documentLifetimes.delete(id);
      changed = true;
    }
  }
  for (const id of appIds) {
    if (!isDocumentUrl(documentLifetimes.get(id))) {
      documentLifetimes.set(id, null);
      changed = true;
    }
  }
  if (appIds.size) {
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(CLAIM_CHECKPOINT_PATH, new Response(JSON.stringify({ clients: [...appIds] })));
    } catch (err) {
      // Le témoin écrit à l'installation couvre aussi le refus de cette écriture.
      logWarn("[sw] Claim checkpoint update deferred", err);
    }
  }
  await syncClientState({ save: changed, finishClaim: true });
  return appKeys;
}

async function seedPreservedDocumentationEntries(cache, preservedDocs, retainedCaches) {
  await Promise.all(
    [...preservedDocs.entries()].map(async ([docKey, { cacheName, response }]) => {
      // Une réactivation peut réutiliser le cache courant déjà rempli.
      if (await matchPreservedDoc(docKey, CACHE_NAME)) return;
      try {
        await cache.put(docKey, response);
      } catch (err) {
        retainedCaches.add(cacheName);
        logWarn("[sw] Preserved document migration skipped", err);
      }
    })
  );
}

async function hasAppWindowAtInstall() {
  if (typeof self.clients?.matchAll !== "function") return false;
  try {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    return windows.some(isAppWindow);
  } catch (err) {
    logWarn("[sw] Initial game window lookup skipped", err);
    return false;
  }
}

self.addEventListener("install", (e) => {
  // Observer les fenêtres avant les requêtes réseau, sans conserver leur URL ni leur identifiant.
  const appWasOpen = hasAppWindowAtInstall();
  e.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        // Cloudflare Pages redirige /index.html. Une navigation hors ligne
        // exige une réponse non redirigée, même sous la clé /index.html.
        const assetRequests = ASSETS.map(
          (asset) =>
            new Request(new URL(asset, self.location.origin), RELOAD_FETCH_OPTIONS)
        );
        const manifest = new Request(
          new URL(MANIFEST_PATH, self.location.origin),
          RELOAD_FETCH_OPTIONS
        );
        await cache.addAll([...assetRequests, manifest]);
        const stylesheet = await fetch(new Request(new URL(DOCS_CSS_PATH, self.location.origin), {
          cache: "reload",
          redirect: "error",
        }));
        if (!isDocsStylesheet(stylesheet)) throw new Error("[sw] Stylesheet precache failed");
        await cache.put(DOCS_CSS_PATH, stylesheet);
        await precacheAppEntries(cache, await appWasOpen);
        await cache.put(CLAIM_CHECKPOINT_PATH, new Response("null"));
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  activating = true;
  e.waitUntil(
    (async () => {
      const allOtherKeys = otherVersionedCacheNames(await caches.keys());
      const retainedCaches = new Set();
      const [preservedDocs, cache] = await Promise.all([
        collectPreservedDocumentationEntries(allOtherKeys, retainedCaches),
        caches.open(CACHE_NAME),
      ]);
      await seedPreservedDocumentationEntries(cache, preservedDocs, retainedCaches);
      await Promise.all([
        ...allOtherKeys
          .filter((key) => !retainedCaches.has(key))
          .map((key) => caches.delete(key)),
        ...[...retainedCaches].map((key) => pruneRetainedCache(key)),
        self.clients.claim(),
      ]);
      const activeAppKeys = await collectActiveAppKeys();
      // Une page quittée avant la prise de contrôle n'est plus dans matchAll : précacher
      // les six pages (~3,5 Kio gzip chacune), sans bloquer si l'une est indisponible.
      await Promise.all([
        ...[...DOC_PATHS].map((docKey) => cacheDocKey(cache, docKey)),
        enqueueAppEntrySync(async () => {
          await cacheActiveAppStartupAssets(cache, activeAppKeys);
          if (installChangedRelease || hasPendingClaimSnapshot()) {
            installChangedRelease = false;
            await pruneObsoleteAssets(cache);
          }
        }),
      ]);
    })().finally(() => { activating = false; })
  );
});

// Sans URL blob, la fermeture définitive (pagehide non persistant) est le seul signal
// de fin. Perdu (arrêt brutal, éviction du cache Précédent/Suivant), l'entrée reste
// protégée : le repli prudent ne garde alors que la publication de ce document.
async function forgetUnmarkedDocument(id) {
  if (!(await syncClientState())) return;
  const lifetime = documentLifetimes.get(id);
  // Une URL vivante fait foi : sa révocation suffit à libérer le document.
  if (lifetime === undefined || isDocumentUrl(lifetime)) return;
  documentLifetimes.delete(id);
  await syncClientState({ save: true });
}

self.addEventListener("message", (e) => {
  if (e.source?.type !== "window" || !e.source.id || !isAppWindow(e.source)) return;
  if (e.data?.type === "game-document-closed") {
    e.waitUntil(forgetUnmarkedDocument(e.source.id).catch(err => logWarn("[sw] Closed document release deferred", err)));
    return;
  }
  if (e.data?.type !== "game-document" || !(e.data.url === null || isDocumentUrl(e.data.url))) return;
  if (e.data.url === null && Array.isArray(documentLifetimes.get(e.source.id))) return;
  // Une navigation observée donne déjà l'entrée servie; les modules demandés ensuite
  // sont suivis. Sans elle (prise en charge), l'inventaire du cache sera conservé.
  const unmarked = clientEntryAssets.has(e.source.id) ? [] : null;
  documentLifetimes.set(e.source.id, e.data.url ?? unmarked);
  // Réessayer une fois dans la durée de vie du message, même sans autre requête.
  // La file relit l'état courant si une autre synchronisation s'est intercalée.
  const saved = syncClientState({ save: true }).then(ok =>
    ok || syncClientState({ backupDocumentId: e.source.id })
  );
  if (e.data.url === null) {
    e.waitUntil(saved);
    return;
  }
  // Le témoin du seul onglet visible peut arriver après la synchronisation HTML.
  e.waitUntil(enqueueAppEntrySync(async () => {
    if ((await saved) && pruneWaitingForDocument) {
      await pruneObsoleteAssets(await caches.open(CACHE_NAME), [e.source.id]);
    }
  }).catch(err => logWarn("[sw] Document-triggered asset pruning skipped", err)));
});

self.addEventListener("fetch", (e) => {
  if (e.request.method && e.request.method !== "GET") {
    return;
  }

  let requestUrl;
  try {
    requestUrl = new URL(e.request.url);
  } catch {
    return;
  }

  // Ignorer les requêtes cross-origin et les origines opaques pour éviter les violations de CSP
  if (
    requestUrl.origin === "null" ||
    self.location.origin === "null" ||
    requestUrl.origin !== self.location.origin
  ) {
    return;
  }

  // Ne jamais intercepter ni mettre en cache les appels API ou les handshakes WebSocket
  if (
    requestUrl.pathname === "/api" ||
    requestUrl.pathname.startsWith("/api/") ||
    e.request.headers?.get?.("upgrade")?.toLowerCase() === "websocket"
  ) {
    return;
  }

  const isManifestRequest =
    requestUrl.pathname === MANIFEST_PATH ||
    e.request.destination === "manifest";
  const isNavigate = e.request.mode === "navigate";
  const appCacheKey = isNavigate && !isManifestRequest
    ? canonicalAppCacheKey(requestUrl.pathname)
    : null;
  const docCacheKey = isNavigate && !isManifestRequest && !appCacheKey
    ? normalizeDocPath(requestUrl.pathname)
    : null;

  if (isManifestRequest) {
    const fetchRequest = !isNavigate
      ? fetch(e.request, RELOAD_FETCH_OPTIONS)
      : fetch(e.request);
    const requestHasToken = hasInvitationToken(requestUrl);

    e.respondWith(
      fetchRequest
        .then(async (response) => {
          if (response.status >= 500 && response.status < 600) {
            try {
              return (await findCachedManifest(e.request)) ?? response;
            } catch (err) {
              logWarn("[sw] Cached manifest lookup failed", err);
              return response;
            }
          }
          if (
            requestUrl.pathname === MANIFEST_PATH &&
            !requestUrl.search &&
            isJsonResponse(response) &&
            isValidCachedAssetResponse(response, MANIFEST_PATH) &&
            !requestHasToken
          ) {
            const copy = response.clone();
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(MANIFEST_PATH, copy))
              .catch((err) => {
                logWarn("[sw] Cache update failed", err);
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheWrite);
            }
          }
          return response;
        })
        .catch(async (err) => {
          const fallback = await findCachedManifest(e.request);
          if (fallback) return fallback;
          throw err;
        })
    );
    return;
  }

  // Stratégie Network-First isolée par entrée EN/FR et par route documentaire
  if (appCacheKey) {
    const requestHasToken = hasInvitationToken(requestUrl);
    e.respondWith(
      fetch(e.request)
        .then(async (response) => {
          const canCache = canCacheDocumentResponse(
            response,
            requestHasToken,
            (responsePath) => isStrictAppFetchPath(responsePath, appCacheKey)
          );
          if (canCache) {
            const copy = response.clone();
            const cacheWrite = syncAppNavigation(appCacheKey, copy, e.resultingClientId)
              .catch((err) => {
                logWarn("[sw] Cache update failed", err);
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheWrite);
            }
          } else if (
            requestHasToken &&
            response?.status === 200 &&
            !response.redirected &&
            isHtmlResponse(response)
          ) {
            const copy = response.clone();
            const syncTask = syncAppEntriesFromUnstoredHtml(copy, e.resultingClientId)
              .catch((err) => {
                logWarn("[sw] Tokenized navigation sync skipped", err);
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(syncTask);
            }
          }
          return response;
        })
        .catch(async () => {
          const fallback = await findCachedPlayableApp(appCacheKey, e.resultingClientId);
          const isFr = appCacheKey === APP_PATH_FR || isExplicitFrenchQuery(requestUrl.searchParams);
          return fallback ?? offlineGameUnavailableResponse(isFr);
        })
    );
    return;
  }

  if (docCacheKey) {
    const network = fetch(e.request);
    if (!hasInvitationToken(requestUrl)) {
      // Enregistrer la copie avant respondWith. Seul waitUntil attend le corps
      // complet et l’écriture, et seul un échec réseau déclenche le repli.
      const cacheWrite = network
        .then(
          async (response) => {
            const copy = await validatedDocumentation(response, docCacheKey, { preserveOriginal: true });
            if (!copy) return;
            const cache = await caches.open(CACHE_NAME);
            await cache.put(docCacheKey, copy);
          },
          () => undefined // Le rejet réseau est traité par respondWith.
        )
        .catch((err) => logWarn("[sw] Document cache update failed", err));
      e.waitUntil?.(cacheWrite);
    }
    e.respondWith(
      network.catch(async () => {
        const fallback = await findCachedDocumentation(docCacheKey);
        return fallback ?? offlineDocUnavailableResponse(docCacheKey);
      })
    );
    return;
  }

  const { pathname, search } = requestUrl;
  if (!isNavigate && !search && pathname === DOCS_CSS_PATH) {
    e.respondWith(fetchDocsStylesheet(e));
    return;
  }
  if (isNavigate && isContactPath(pathname)) {
    e.respondWith(
      fetch(e.request).then((response) => {
        if (response?.status === 200 && !response.redirected && isHtmlResponse(response)) {
          const copy = response.clone();
          const syncTask = syncAppEntriesFromUnstoredHtml(copy, e.resultingClientId)
            .catch((err) => {
              logWarn("[sw] Contact navigation sync skipped", err);
            });
          if (typeof e.waitUntil === "function") {
            e.waitUntil(syncTask);
          }
        }
        return response;
      })
    );
    return;
  }

  const isBundle = isCacheableStaticAsset(pathname);
  if (isNavigate || search || (!isBundle && !ASSETS.includes(pathname))) {
    e.respondWith(fetch(e.request));
    return;
  }

  if (isBundle && e.clientId) {
    if (trackClientAsset(e.clientId, pathname) || clientStateSavePending) {
      const trackWrite = syncClientState({ save: true });
      if (typeof e.waitUntil === "function") {
        e.waitUntil(trackWrite);
      }
    }
  }

  // Cache-First pour les ressources précachées et les fichiers de /assets/ sans paramètres.
  e.respondWith(
    caches
      .match(isBundle ? pathname : e.request, { cacheName: CACHE_NAME })
      .then((cachedResponse) => {
        const hasValidCached = cachedResponse
          ? isBundle
            ? isValidCachedAssetResponse(cachedResponse, pathname)
            : cachedResponse.status === 200 &&
              !cachedResponse.redirected &&
              !isHtmlResponse(cachedResponse)
          : false;
        if (hasValidCached) {
          if (isBundle && typeof e.waitUntil === "function") {
            e.waitUntil(rememberAssetForLegacyWindows(pathname, e.clientId));
          }
          return cachedResponse;
        }
        const usedReload = Boolean(isBundle && cachedResponse);
        const networkFetch = usedReload
          ? fetch(e.request, RELOAD_FETCH_OPTIONS)
          : fetch(e.request);
        return networkFetch.then(async (firstResponse) => {
          let response = firstResponse;
          if (
            isBundle &&
            !usedReload &&
            response?.status === 200 &&
            !response.redirected &&
            !hasValidAssetMimeType(response, pathname)
          ) {
            try {
              response = await fetch(e.request, RELOAD_FETCH_OPTIONS);
            } catch {
              // Conserver la réponse initiale si la revalidation directe échoue.
            }
          }
          if (isBundle && isValidCachedAssetResponse(response, pathname)) {
            const copy = response.clone();
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then(async (cache) => {
                parsedAssetDependencies.delete(pathname);
                await rememberAssetForLegacyWindows(pathname, e.clientId);
                return cache.put(pathname, copy);
              })
              .catch((err) => {
                logWarn("[sw] Asset cache update failed", err);
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheWrite);
            }
          } else if (isBundle && cachedResponse) {
            const cacheCleanup = caches
              .open(CACHE_NAME)
              .then((cache) => {
                parsedAssetDependencies.delete(pathname);
                return cache.delete?.(pathname);
              })
              .catch((err) => {
                logWarn("[sw] Invalid cached asset cleanup failed", err);
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheCleanup);
            }
          }
          return response;
        });
      })
  );
});
