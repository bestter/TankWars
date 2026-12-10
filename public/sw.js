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

function isHtmlResponse(response) {
  return /^text\/html(?:\s*;|\s*$)/i.test(response.headers?.get?.("content-type") ?? "");
}

function isJsonResponse(response) {
  return /^application\/(?:manifest\+)?json(?:\s*;|\s*$)/i.test(
    response.headers?.get?.("content-type") ?? ""
  );
}

function isCacheableStaticAsset(pathname) {
  return pathname.startsWith("/assets/");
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
    return true;
  }
  try {
    const url = new URL(response.url, self.location.origin);
    if (url.origin !== self.location.origin) return false;
    return expectedPath ? url.pathname === expectedPath && !url.search : true;
  } catch {
    return false;
  }
}

function isDocsStylesheet(response) {
  return isValidCachedAssetResponse(response, DOCS_CSS_PATH) &&
    /^text\/css(?:\s*;|\s*$)/i.test(response.headers?.get?.("content-type") ?? "");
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

function offlineUnavailableResponse(isFr, heading, body, links = "") {
  const lang = isFr ? "fr" : "en";
  const html = `<!doctype html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="color-scheme" content="dark" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${heading} | Bestter's TankWars</title>
    <link rel="stylesheet" href="/docs.css" />
  </head>
  <body>
    <div class="doc-shell">
      <main id="main-content" class="doc-main">
        <h1>${heading}</h1>
        <p>${body}</p>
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

async function findCachedPlayableApp(appCacheKey) {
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
    return cached.every(Boolean) ? page : null;
  } catch (err) {
    logWarn("[sw] Cached game lookup failed", err);
    return null;
  }
}

async function precacheAppEntry(cache, sourcePath, cacheKey) {
  const request = new Request(new URL(sourcePath, self.location.origin), {
    cache: "reload",
    redirect: "error",
  });
  const page = await fetch(request);
  if (page.status !== 200 || !isHtmlResponse(page)) {
    throw new Error(`[sw] App document precache failed for ${sourcePath}`);
  }
  await cache.put(cacheKey, page);
}

async function withRefreshTimeout(refresh) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return refresh(AbortSignal.timeout(DOC_REFRESH_TIMEOUT_MS));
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
      const response = await fetch(new URL(docKey, self.location.origin).href, { cache: "no-cache", signal });
      const validated = await validatedDocumentation(response, docKey);
      if (validated) await cache.put(docKey, validated);
    });
  } catch (err) {
    logWarn("[sw] Active document precache skipped", err);
  }
}

async function cacheStartupAsset(cache, assetPath) {
  try {
    const existing = await caches.match(assetPath, { cacheName: CACHE_NAME });
    if (isValidCachedAssetResponse(existing, assetPath)) return;
    await withRefreshTimeout(async (signal) => {
      const response = await fetch(new URL(assetPath, self.location.origin).href, { signal });
      if (isValidCachedAssetResponse(response, assetPath)) {
        await cache.put(assetPath, response);
      }
    });
  } catch (err) {
    logWarn("[sw] Startup asset precache skipped", err);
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
        for (const assetPath of extractStartupAssets(html)) {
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

async function collectActiveClientKeys() {
  const docKeys = new Set();
  const appKeys = new Set();
  if (typeof self.clients?.matchAll !== "function") {
    return { docKeys, appKeys };
  }
  const windowClients = await self.clients.matchAll({ type: "window" });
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
    if (appKey) {
      appKeys.add(appKey);
      continue;
    }
    if (isContactPath(clientUrl.pathname)) {
      // La coquille Contact partage les ressources de démarrage du jeu déjà précaché.
      appKeys.add(APP_PATH_EN);
      continue;
    }
    if (hasInvitationToken(client.url)) continue;
    const docKey = normalizeDocPath(clientUrl.pathname);
    if (docKey) docKeys.add(docKey);
  }
  return { docKeys, appKeys };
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

self.addEventListener("install", (e) => {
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
        await precacheAppEntry(cache, "/", APP_PATH_EN);
        await precacheAppEntry(cache, "/fr/", APP_PATH_FR);
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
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
      const { docKeys: activeDocKeys, appKeys: activeAppKeys } =
        await collectActiveClientKeys();
      const docKeys = new Set([...preservedDocs.keys(), ...activeDocKeys]);
      await Promise.all([
        ...[...docKeys].map((docKey) => cacheDocKey(cache, docKey)),
        cacheActiveAppStartupAssets(cache, activeAppKeys),
      ]);
    })()
  );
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
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(appCacheKey, copy))
              .catch((err) => {
                logWarn("[sw] Cache update failed", err);
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheWrite);
            }
          }
          return response;
        })
        .catch(async () => {
          const fallback = await findCachedPlayableApp(appCacheKey);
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
  const isBundle = isCacheableStaticAsset(pathname);
  if (isNavigate || search || (!isBundle && !ASSETS.includes(pathname))) {
    e.respondWith(fetch(e.request));
    return;
  }

  // Cache-First pour les ressources précachées et les fichiers de /assets/ sans paramètres.
  e.respondWith(
    caches
      .match(isBundle ? pathname : e.request, { cacheName: CACHE_NAME })
      .then((cachedResponse) => {
        if (cachedResponse) {
          return cachedResponse;
        }
        return fetch(e.request).then((response) => {
          if (isBundle && isValidCachedAssetResponse(response, pathname)) {
            const copy = response.clone();
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(pathname, copy))
              .catch((err) => {
                logWarn("[sw] Asset cache update failed", err);
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheWrite);
            }
          }
          return response;
        });
      })
  );
});
