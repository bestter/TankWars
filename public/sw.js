const CACHE_NAME = "tankwars-v9";
const CACHE_PREFIX = "tankwars-";
const DOC_REFRESH_TIMEOUT_MS = 4000;
const APP_PATH_EN = "/index.html";
const APP_PATH_FR = "/fr/index.html";
const DOCS_CSS_PATH = "/docs.css";
const MANIFEST_PATH = "/manifest.json";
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
  DOCS_CSS_PATH,
];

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
    const responsePath = new URL(response.url, self.location.origin).pathname;
    return expectedCheck(responsePath);
  } catch {
    return false;
  }
}

function offlineDocUnavailableResponse(docPath) {
  const isFr = docPath.startsWith("/fr/");
  const lang = isFr ? "fr" : "en";
  const title = isFr
    ? "Page hors ligne indisponible | Bestter's TankWars"
    : "Offline page unavailable | Bestter's TankWars";
  const heading = isFr
    ? "Page non disponible hors ligne"
    : "Page unavailable offline";
  const body = isFr
    ? "Vous êtes hors ligne et cette page ou traduction n’a pas encore été visitée avec une connexion active."
    : "You are offline and this page or translation has not been visited while online yet.";
  const playEn = isFr ? "Jouer (EN)" : "Play (EN)";
  const playFr = isFr ? "Jouer (FR)" : "Play (FR)";
  const html = `<!doctype html>
<html lang="${lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="color-scheme" content="dark" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${title}</title>
    <link rel="stylesheet" href="/docs.css" />
  </head>
  <body>
    <div class="doc-shell">
      <main id="main-content" class="doc-main">
        <h1>${heading}</h1>
        <p>${body}</p>
        <div class="doc-cta-row">
          <a class="doc-cta" href="/?lng=en" hreflang="en">${playEn}</a>
          <a class="doc-cta" href="/fr/" hreflang="fr">${playFr}</a>
        </div>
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
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none';",
    },
  });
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

async function cacheDocKey(cache, docKey) {
  try {
    const fetchOptions = { cache: "no-cache" };
    if (
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
    ) {
      fetchOptions.signal = AbortSignal.timeout(DOC_REFRESH_TIMEOUT_MS);
    }
    const response = await fetch(
      new URL(docKey, self.location.origin).href,
      fetchOptions
    );
    if (
      canCacheDocumentResponse(
        response,
        false,
        (responsePath) => normalizeDocPath(responsePath) === docKey
      )
    ) {
      await cache.put(docKey, response);
    }
  } catch (err) {
    if (typeof console !== "undefined") {
      console.warn("[sw] Active document precache skipped", err);
    }
  }
}

function parseCacheVersion(cacheName) {
  const match = /^tankwars-v(\d+)$/.exec(cacheName);
  return match ? Number(match[1]) : -1;
}

function sortOldCacheKeysNewestFirst(keys) {
  return keys.toSorted((a, b) => parseCacheVersion(b) - parseCacheVersion(a));
}

async function matchPreservedDoc(docKey, cacheName) {
  try {
    const cached = await caches.match(docKey, { cacheName });
    if (
      canCacheDocumentResponse(
        cached,
        false,
        (responsePath) => normalizeDocPath(responsePath) === docKey
      )
    ) {
      return cached;
    }
  } catch (err) {
    if (typeof console !== "undefined") {
      console.warn("[sw] Previous document lookup failed", err);
    }
  }
  return null;
}

async function collectPreservedDocumentationEntries(oldKeys) {
  const preserved = new Map();
  const candidateCaches = sortOldCacheKeysNewestFirst(
    oldKeys.filter((key) => key.startsWith(CACHE_PREFIX))
  );
  if (candidateCaches.length === 0) return preserved;

  const entries = await Promise.all(
    [...DOC_PATHS].map(async (docKey) => {
      const candidates = await Promise.all(
        candidateCaches.map((cacheName) => matchPreservedDoc(docKey, cacheName))
      );
      const newestValid = candidates.find((response) => response !== null);
      return newestValid ? [docKey, newestValid] : null;
    })
  );
  for (const entry of entries) {
    if (entry) preserved.set(entry[0], entry[1]);
  }
  return preserved;
}

async function collectActiveDocumentationKeys() {
  const docKeys = new Set();
  if (typeof self.clients?.matchAll !== "function") return docKeys;
  const windowClients = await self.clients.matchAll({ type: "window" });
  for (const client of windowClients) {
    if (!client?.url || hasInvitationToken(client.url)) continue;
    let clientUrl;
    try {
      clientUrl = new URL(client.url, self.location.origin);
    } catch {
      continue;
    }
    if (clientUrl.origin !== self.location.origin) continue;
    const docKey = normalizeDocPath(clientUrl.pathname);
    if (docKey) docKeys.add(docKey);
  }
  return docKeys;
}

async function seedPreservedDocumentationEntries(cache, preservedDocs) {
  await Promise.all(
    [...preservedDocs.entries()].map(async ([docKey, response]) => {
      try {
        await cache.put(docKey, response);
      } catch (err) {
        if (typeof console !== "undefined") {
          console.warn("[sw] Preserved document migration skipped", err);
        }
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
        await precacheAppEntry(cache, "/", APP_PATH_EN);
        await precacheAppEntry(cache, "/fr/", APP_PATH_FR);
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const oldKeys = keys.filter(
        (key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME
      );
      const [preservedDocs, cache] = await Promise.all([
        collectPreservedDocumentationEntries(oldKeys),
        caches.open(CACHE_NAME),
      ]);
      await seedPreservedDocumentationEntries(cache, preservedDocs);
      await Promise.all([
        ...oldKeys.map((key) => caches.delete(key)),
        self.clients.claim(),
      ]);
      const activeDocKeys = await collectActiveDocumentationKeys();
      const docKeys = new Set([...preservedDocs.keys(), ...activeDocKeys]);
      await Promise.all([...docKeys].map((docKey) => cacheDocKey(cache, docKey)));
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
              console.warn("[sw] Cached manifest lookup failed", err);
              return response;
            }
          }
          if (
            response.status === 200 &&
            isJsonResponse(response) &&
            !requestHasToken &&
            !hasInvitationToken(response.url) &&
            !response.redirected
          ) {
            const copy = response.clone();
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(MANIFEST_PATH, copy))
              .catch((err) => {
                if (typeof console !== "undefined") {
                  console.warn("[sw] Cache update failed", err);
                }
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
                if (typeof console !== "undefined") {
                  console.warn("[sw] Cache update failed", err);
                }
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheWrite);
            }
          }
          return response;
        })
        .catch(async (err) => {
          const fallback = await caches.match(appCacheKey, { cacheName: CACHE_NAME });
          if (fallback) return fallback;
          throw err;
        })
    );
    return;
  }

  if (docCacheKey) {
    const requestHasToken = hasInvitationToken(requestUrl);
    e.respondWith(
      fetch(e.request)
        .then(async (response) => {
          const canCache = canCacheDocumentResponse(
            response,
            requestHasToken,
            (responsePath) => normalizeDocPath(responsePath) === docCacheKey
          );
          if (canCache) {
            const copy = response.clone();
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(docCacheKey, copy))
              .catch((err) => {
                if (typeof console !== "undefined") {
                  console.warn("[sw] Document cache update failed", err);
                }
              });
            if (typeof e.waitUntil === "function") {
              e.waitUntil(cacheWrite);
            }
          }
          return response;
        })
        .catch(async () => {
          const fallback = await caches.match(docCacheKey, { cacheName: CACHE_NAME });
          if (fallback) return fallback;
          return offlineDocUnavailableResponse(docCacheKey);
        })
    );
    return;
  }

  if (isNavigate) {
    // Contact, routes inconnues (404) et fichiers navigables : jamais mis en cache ni repliés vers le jeu.
    e.respondWith(fetch(e.request));
    return;
  }

  // Stratégie Cache-First pour les autres ressources locales
  const assetCacheKey =
    isCacheableStaticAsset(requestUrl.pathname) && !requestUrl.search
      ? requestUrl.pathname
      : null;
  e.respondWith(
    caches
      .match(assetCacheKey ?? e.request, { cacheName: CACHE_NAME })
      .then((cachedResponse) => {
        if (cachedResponse) {
          return cachedResponse;
        }
        return fetch(e.request).then((response) => {
          if (
            assetCacheKey &&
            response?.status === 200 &&
            !isHtmlResponse(response) &&
            !response.redirected &&
            !hasInvitationToken(requestUrl) &&
            !hasInvitationToken(response.url)
          ) {
            const copy = response.clone();
            const cacheWrite = caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(assetCacheKey, copy))
              .catch((err) => {
                if (typeof console !== "undefined") {
                  console.warn("[sw] Asset cache update failed", err);
                }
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
