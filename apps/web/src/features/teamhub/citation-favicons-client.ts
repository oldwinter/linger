export interface CitationFaviconBridgeConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly airGapped?: boolean;
}

export type CitationFaviconFetchResult =
  | { readonly kind: "ok"; readonly objectUrl: string }
  | { readonly kind: "airgap_uncached" }
  | { readonly kind: "miss" }
  | { readonly kind: "unavailable" };

interface DesktopAtlasVideosBridge {
  getBridge?: () => Promise<CitationFaviconBridgeConfig | null>;
}

const ALLOWED_RASTER_MIME_TYPES = new Set([
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/png",
  "image/webp",
  "image/jpeg",
  "image/gif",
]);

const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const MAX_MEMORY_CACHE_ENTRIES = 128;
const BRIDGE_CACHE_TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;

const FORBIDDEN_HOST_CHAR_PATTERN = /[\s/\\?#@:[\]%;,"'<>]/u;
const IPV4_LITERAL_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const ALT_NUMERIC_HOST_PATTERN =
  /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/iu;

let fetchOverride: typeof fetch | null = null;
let bridgeOverride: (() => Promise<CitationFaviconBridgeConfig | null>) | null =
  null;

let cachedBridge: {
  readonly value: CitationFaviconBridgeConfig | null;
  readonly expiresAt: number;
} | null = null;

type CachedFaviconEntry =
  | { readonly kind: "ok"; readonly objectUrl: string }
  | { readonly kind: "miss" };

const memoryCache = new Map<string, CachedFaviconEntry>();
const inFlight = new Map<string, Promise<CitationFaviconFetchResult>>();

function activeFetch(): typeof fetch {
  return fetchOverride ?? fetch;
}

/** Test hook to stub loopback favicon proxy fetch without patching globals. */
export function setCitationFaviconFetchForTest(
  impl: typeof fetch | null,
): void {
  fetchOverride = impl;
}

/** Test hook to stub daemon bridge discovery cleanly. */
export function setCitationFaviconBridgeForTest(
  impl: (() => Promise<CitationFaviconBridgeConfig | null>) | null,
): void {
  bridgeOverride = impl;
  cachedBridge = null;
}

/** Clears cached object URLs, in-flight requests, and cached bridge state. */
export function clearCitationFaviconClientCacheForTest(): void {
  for (const entry of memoryCache.values()) {
    if (entry.kind === "ok" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(entry.objectUrl);
      } catch {
        // Ignore revoke errors in test environments.
      }
    }
  }
  memoryCache.clear();
  inFlight.clear();
  cachedBridge = null;
  fetchOverride = null;
  bridgeOverride = null;
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/u, "");
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

/**
 * Validates and canonicalizes a public DNS hostname for domain-only favicon
 * requests. Rejects IPv4/IPv6 literals, non-canonical numeric hosts,
 * localhost, .local, .internal, .home.arpa, ports, userinfo, paths, and
 * control characters so only clean public domain names leave the client.
 */
export function normalizePublicFaviconHost(
  raw: string | undefined,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_HOST_LENGTH) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) return null;
  }
  if (FORBIDDEN_HOST_CHAR_PATTERN.test(trimmed)) return null;
  if (trimmed.startsWith(".") || trimmed.includes("..")) return null;

  const host = trimmed.toLowerCase().replace(/\.$/u, "");
  if (!host || host.length > MAX_HOST_LENGTH || !host.includes(".")) {
    return null;
  }
  if (IPV4_LITERAL_PATTERN.test(host) || ALT_NUMERIC_HOST_PATTERN.test(host)) {
    return null;
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".localdomain") ||
    host === "metadata.google.internal"
  ) {
    return null;
  }

  const labels = host.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > MAX_LABEL_LENGTH) return null;
    const first = label.charCodeAt(0);
    const last = label.charCodeAt(label.length - 1);
    if (!isAsciiAlphaNum(first) || !isAsciiAlphaNum(last)) return null;
    for (let i = 0; i < label.length; i += 1) {
      const c = label.charCodeAt(i);
      if (!isAsciiAlphaNum(c) && c !== 45 /* '-' */) return null;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (/^\d+$/u.test(tld)) return null;
  return host;
}

function setMemoryCacheEntry(host: string, entry: CachedFaviconEntry): void {
  if (memoryCache.has(host)) {
    const prev = memoryCache.get(host);
    if (
      prev?.kind === "ok" &&
      (entry.kind !== "ok" || prev.objectUrl !== entry.objectUrl) &&
      typeof URL.revokeObjectURL === "function"
    ) {
      try {
        URL.revokeObjectURL(prev.objectUrl);
      } catch {
        // Ignore revoke errors.
      }
    }
    memoryCache.delete(host);
  }
  memoryCache.set(host, entry);

  while (memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = memoryCache.get(oldestKey);
    memoryCache.delete(oldestKey);
    if (oldest?.kind === "ok" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(oldest.objectUrl);
      } catch {
        // Ignore revoke errors.
      }
    }
  }
}

export function getCachedCitationFavicon(
  host: string | undefined,
): CachedFaviconEntry | null {
  const normalized = normalizePublicFaviconHost(host);
  if (!normalized) return null;
  const hit = memoryCache.get(normalized);
  if (!hit) return null;
  // Refresh LRU recency.
  memoryCache.delete(normalized);
  memoryCache.set(normalized, hit);
  return hit;
}

async function resolveBridge(): Promise<CitationFaviconBridgeConfig | null> {
  if (bridgeOverride) {
    try {
      const cfg = await bridgeOverride();
      return normalizeBridgeConfig(cfg);
    } catch {
      return null;
    }
  }
  const now = Date.now();
  if (cachedBridge && now < cachedBridge.expiresAt) {
    return cachedBridge.value;
  }
  if (typeof window === "undefined") return null;
  const api = (
    window as {
      lingerDesktop?: { atlasVideos?: DesktopAtlasVideosBridge };
    }
  ).lingerDesktop?.atlasVideos;
  if (typeof api?.getBridge !== "function") {
    return null;
  }
  try {
    const cfg = normalizeBridgeConfig(await api.getBridge());
    cachedBridge = {
      value: cfg,
      expiresAt: now + (cfg ? BRIDGE_CACHE_TTL_MS : 5_000),
    };
    return cfg;
  } catch {
    return null;
  }
}

function normalizeBridgeConfig(
  cfg: CitationFaviconBridgeConfig | null | undefined,
): CitationFaviconBridgeConfig | null {
  if (
    !cfg ||
    typeof cfg.baseUrl !== "string" ||
    !cfg.baseUrl.trim() ||
    typeof cfg.token !== "string" ||
    !cfg.token.trim()
  ) {
    return null;
  }
  return {
    baseUrl: normalizeBase(cfg.baseUrl.trim()),
    token: cfg.token.trim(),
    ...(typeof cfg.airGapped === "boolean" ? { airGapped: cfg.airGapped } : {}),
  };
}

function parseAllowedRasterMime(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const baseMime = headerValue.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!baseMime || !ALLOWED_RASTER_MIME_TYPES.has(baseMime)) {
    return null;
  }
  return baseMime;
}

/**
 * Fetches a domain-only raster favicon through the local-daemon authenticated
 * loopback proxy. Returns silent fallback statuses on offline/unreachable/miss
 * without throwing or spamming browser console errors.
 */
export async function fetchCitationFavicon(
  rawHost: string | undefined,
  options?: { readonly shouldFetch?: () => boolean },
): Promise<CitationFaviconFetchResult> {
  const host = normalizePublicFaviconHost(rawHost);
  if (!host) {
    return { kind: "miss" };
  }

  const cached = getCachedCitationFavicon(host);
  if (cached) {
    return cached;
  }

  const existing = inFlight.get(host);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<CitationFaviconFetchResult> => {
    const bridge = await resolveBridge();
    if (!bridge) {
      return { kind: "unavailable" };
    }
    if (options?.shouldFetch && !options.shouldFetch()) {
      return { kind: "unavailable" };
    }

    const url = `${bridge.baseUrl}/v0/citation-favicons?host=${encodeURIComponent(host)}`;
    try {
      const signal =
        typeof AbortSignal !== "undefined" &&
        typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          : undefined;
      const response = await activeFetch()(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${bridge.token}`,
        },
        ...(signal ? { signal } : {}),
      });

      if (response.status === 204) {
        const statusHeader =
          response.headers.get("X-Citation-Favicon-Status")?.toLowerCase() ??
          "";
        if (statusHeader === "airgap_uncached") {
          // Do not permanently negative-cache offline misses so disabling
          // Flight Mode lets the icon load immediately.
          return { kind: "airgap_uncached" };
        }
        const miss: CachedFaviconEntry = { kind: "miss" };
        setMemoryCacheEntry(host, miss);
        return miss;
      }

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          cachedBridge = null;
        }
        return { kind: "unavailable" };
      }

      const mime = parseAllowedRasterMime(response.headers.get("Content-Type"));
      if (!mime) {
        const miss: CachedFaviconEntry = { kind: "miss" };
        setMemoryCacheEntry(host, miss);
        return miss;
      }

      const blob = await response.blob();
      if (!blob || blob.size <= 0) {
        const miss: CachedFaviconEntry = { kind: "miss" };
        setMemoryCacheEntry(host, miss);
        return miss;
      }

      if (typeof URL.createObjectURL !== "function") {
        return { kind: "unavailable" };
      }
      const typedBlob =
        blob.type && ALLOWED_RASTER_MIME_TYPES.has(blob.type.toLowerCase())
          ? blob
          : new Blob([blob], { type: mime });
      const objectUrl = URL.createObjectURL(typedBlob);
      const okEntry: CachedFaviconEntry = { kind: "ok", objectUrl };
      setMemoryCacheEntry(host, okEntry);
      return okEntry;
    } catch {
      cachedBridge = null;
      return { kind: "unavailable" };
    }
  })().finally(() => {
    inFlight.delete(host);
  });

  inFlight.set(host, promise);
  return promise;
}
