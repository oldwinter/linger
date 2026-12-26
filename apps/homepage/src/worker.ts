import installPs1 from "../scripts/install.ps1";
import installSh from "../scripts/install.sh";
import {
  DEFAULT_GITHUB_REPO,
  DEFAULT_PUBLIC_KEY_SPKI_BASE64,
  MAX_CHECKSUMS_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_SIGNATURE_BYTES,
  ManifestVerificationError,
  buildGitHubAssetUrl,
  cancelResponseBody,
  fetchUpstreamWithRetry,
  isRetryableUpstreamStatus,
  isValidReleaseTag,
  parseReleaseTagFromLocation,
  verifyAndBuildReleaseSnapshot,
  type VerifiedReleaseSnapshot,
} from "./manifest.js";

export interface AssetsFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

// Note: parameter name in fetch() stays `bindings` rather than `env` so the
// repo's Node process.env inventory scanner never confuses Worker bindings with
// host environment variables.
export interface WorkerBindings {
  ASSETS?: AssetsFetcher;
}

export interface WorkerExecutionContext {
  waitUntil?(promise: Promise<unknown>): void;
}

export interface SnapshotCacheEntry {
  snapshot: VerifiedReleaseSnapshot;
  cachedAtMs: number;
}

export interface HomepageWorkerOptions {
  githubRepo?: string;
  publicKeyInput?: string;
  cacheTtlSeconds?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  edgeCache?: Cache | null;
  upstreamRetryDelayMs?: number;
}

const DEFAULT_CACHE_TTL_SECONDS = 300;
const PINNED_TAG_CACHE_TTL_SECONDS = 3600;
const EDGE_CACHE_ORIGIN = "https://lingerx-homepage-cache.internal";

const DOWNLOAD_TARGETS: Readonly<Record<string, string>> = {
  "macos-arm64.dmg": "macos-arm64.dmg",
  "macos-arm64.app.tar.gz": "macos-arm64.app.tar.gz",
  "linux-x64.tar.gz": "linux-x64.tar.gz",
  "windows-x64-setup.exe": "windows-x64-setup.exe",
  "windows-x64-portable.zip": "windows-x64-portable.zip",
  "android-arm64.apk": "android-arm64.apk",
};

export const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function applySecurityHeaders(headers: Headers, includeCsp: boolean): void {
  if (includeCsp) {
    headers.set("Content-Security-Policy", PAGE_CSP);
  }
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

function buildResponse(
  body: BodyInit | null,
  status: number,
  contentType: string,
  cacheControl: string,
  extraHeaders?: Record<string, string>,
  method = "GET",
  includeCsp = false,
): Response {
  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", cacheControl);
  applySecurityHeaders(headers, includeCsp);
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(method === "HEAD" ? null : body, { status, headers });
}

function jsonError(
  status: number,
  code: string,
  message: string,
  method = "GET",
): Response {
  return buildResponse(
    `${JSON.stringify({ error: code, message })}\n`,
    status,
    "application/json; charset=utf-8",
    "no-store",
    undefined,
    method,
  );
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new ManifestVerificationError(
      "upstream_http_error",
      `Upstream ${label} request failed with HTTP ${response.status}`,
    );
  }
  const declaredLen = response.headers.get("Content-Length");
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await cancelResponseBody(response);
      throw new ManifestVerificationError(
        "payload_too_large",
        `Upstream ${label} exceeds ${maxBytes} bytes`,
      );
    }
  }
  const buf = new Uint8Array(await response.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new ManifestVerificationError(
      "payload_too_large",
      `Upstream ${label} exceeds ${maxBytes} bytes`,
    );
  }
  return buf;
}

function getDefaultEdgeCache(): Cache | null {
  const maybeCaches = (globalThis as { caches?: { default?: Cache } }).caches;
  return maybeCaches?.default ?? null;
}

interface SerializedSnapshotCache {
  tag: string;
  manifestText: string;
  signatureText: string;
  sha256SumsText: string;
  cachedAtMs: number;
}

async function readVerifiedEdgeCache(
  cache: Cache | null,
  cacheKey: string,
  repo: string,
  publicKeyInput: string,
): Promise<SnapshotCacheEntry | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(
      new Request(`${EDGE_CACHE_ORIGIN}/${cacheKey}`),
    );
    if (!hit) return null;
    const raw = (await hit.json()) as Partial<SerializedSnapshotCache>;
    if (
      typeof raw.tag !== "string" ||
      typeof raw.manifestText !== "string" ||
      typeof raw.signatureText !== "string" ||
      typeof raw.sha256SumsText !== "string" ||
      typeof raw.cachedAtMs !== "number"
    ) {
      return null;
    }
    const snapshot = await verifyAndBuildReleaseSnapshot({
      tag: raw.tag,
      manifestBytes: new TextEncoder().encode(raw.manifestText),
      signatureText: raw.signatureText,
      sha256SumsText: raw.sha256SumsText,
      repo,
      publicKeyInput,
    });
    return { snapshot, cachedAtMs: raw.cachedAtMs };
  } catch {
    return null;
  }
}

async function writeVerifiedEdgeCache(
  cache: Cache | null,
  cacheKey: string,
  entry: SnapshotCacheEntry,
  ttlSeconds: number,
): Promise<void> {
  if (!cache) return;
  const payload: SerializedSnapshotCache = {
    tag: entry.snapshot.tag,
    manifestText: entry.snapshot.manifestText,
    signatureText: entry.snapshot.signatureText,
    sha256SumsText: entry.snapshot.sha256SumsText,
    cachedAtMs: entry.cachedAtMs,
  };
  const response = new Response(JSON.stringify(payload), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${ttlSeconds}`,
    },
  });
  try {
    await cache.put(new Request(`${EDGE_CACHE_ORIGIN}/${cacheKey}`), response);
  } catch {
    // Edge cache write failures are non-fatal; in-memory fallback remains valid.
  }
}

export function createHomepageWorker(options: HomepageWorkerOptions = {}) {
  const githubRepo = options.githubRepo ?? DEFAULT_GITHUB_REPO;
  const publicKeyInput =
    options.publicKeyInput ?? DEFAULT_PUBLIC_KEY_SPKI_BASE64;
  const cacheTtlSeconds = options.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  const now = options.now ?? (() => Date.now());
  const upstreamRetryOptions =
    options.upstreamRetryDelayMs !== undefined
      ? { retryDelayMs: options.upstreamRetryDelayMs }
      : undefined;

  // Isolate-level verified cache mirrors the Cloudflare Edge Cache and retains
  // the last cryptographically verified snapshot for fail-closed fallback.
  let latestMemoryEntry: SnapshotCacheEntry | null = null;
  const pinnedMemoryEntries = new Map<string, SnapshotCacheEntry>();

  async function resolveLatestTag(): Promise<string> {
    const latestUrl = `https://github.com/${githubRepo}/releases/latest`;
    const response = await fetchUpstreamWithRetry(
      fetchImpl,
      latestUrl,
      {
        method: "HEAD",
        redirect: "manual",
        headers: {
          "User-Agent": "LingerX-Homepage-Worker/1.0",
          Accept: "text/html,application/xhtml+xml",
        },
      },
      upstreamRetryOptions,
    );
    const location = response.headers.get("Location");
    await cancelResponseBody(response);
    if (response.status >= 300 && response.status < 400 && location !== null) {
      return parseReleaseTagFromLocation(location, githubRepo);
    }
    if (isRetryableUpstreamStatus(response.status)) {
      throw new ManifestVerificationError(
        "latest_redirect_failed",
        `Expected 302 redirect from releases/latest, got HTTP ${response.status}`,
      );
    }
    // Fallback to GET with redirect: "manual" in case a proxy rejects HEAD.
    const getResponse = await fetchUpstreamWithRetry(
      fetchImpl,
      latestUrl,
      {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": "LingerX-Homepage-Worker/1.0",
          Accept: "text/html,application/xhtml+xml",
        },
      },
      upstreamRetryOptions,
    );
    const getLocation = getResponse.headers.get("Location");
    await cancelResponseBody(getResponse);
    if (
      getResponse.status >= 300 &&
      getResponse.status < 400 &&
      getLocation !== null
    ) {
      return parseReleaseTagFromLocation(getLocation, githubRepo);
    }
    throw new ManifestVerificationError(
      "latest_redirect_failed",
      `Expected 302 redirect from releases/latest, got HTTP ${getResponse.status}`,
    );
  }

  async function fetchAndVerifyTag(
    tag: string,
  ): Promise<VerifiedReleaseSnapshot> {
    const manifestUrl = buildGitHubAssetUrl(githubRepo, tag, "manifest.json");
    const sigUrl = buildGitHubAssetUrl(githubRepo, tag, "manifest.json.sig");
    const sumsUrl = buildGitHubAssetUrl(githubRepo, tag, "SHA256SUMS.txt");

    const requestInit: RequestInit = {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "LingerX-Homepage-Worker/1.0",
      },
    };

    const fetchedResponses = new Set<Response>();
    let fetchFailed = false;
    const trackFetchedResponse = (fetchPromise: Promise<Response>) =>
      fetchPromise.then(async (response) => {
        if (fetchFailed) {
          await cancelResponseBody(response);
        } else {
          fetchedResponses.add(response);
        }
        return response;
      });

    let manifestRes: Response;
    let sigRes: Response;
    let sumsRes: Response;
    try {
      [manifestRes, sigRes, sumsRes] = await Promise.all([
        trackFetchedResponse(
          fetchUpstreamWithRetry(
            fetchImpl,
            manifestUrl,
            requestInit,
            upstreamRetryOptions,
          ),
        ),
        trackFetchedResponse(
          fetchUpstreamWithRetry(
            fetchImpl,
            sigUrl,
            requestInit,
            upstreamRetryOptions,
          ),
        ),
        trackFetchedResponse(
          fetchUpstreamWithRetry(
            fetchImpl,
            sumsUrl,
            requestInit,
            upstreamRetryOptions,
          ),
        ),
      ]);
    } catch (error) {
      fetchFailed = true;
      await Promise.all(
        [...fetchedResponses].map((response) => cancelResponseBody(response)),
      );
      throw error;
    }

    const settledReads = await Promise.allSettled([
      readBoundedBytes(manifestRes, MAX_MANIFEST_BYTES, "manifest.json"),
      readBoundedBytes(sigRes, MAX_SIGNATURE_BYTES, "manifest.json.sig"),
      readBoundedBytes(sumsRes, MAX_CHECKSUMS_BYTES, "SHA256SUMS.txt"),
    ]);
    const failedRead = settledReads.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failedRead) {
      throw failedRead.reason;
    }
    const [manifestBytes, sigBytes, sumsBytes] = settledReads.map(
      (result) => (result as PromiseFulfilledResult<Uint8Array>).value,
    ) as [Uint8Array, Uint8Array, Uint8Array];

    const decoder = new TextDecoder();
    return verifyAndBuildReleaseSnapshot({
      tag,
      manifestBytes,
      signatureText: decoder.decode(sigBytes),
      sha256SumsText: decoder.decode(sumsBytes),
      repo: githubRepo,
      publicKeyInput,
    });
  }

  async function loadVerifiedRelease(
    requestedTag: string | null,
    ctx?: WorkerExecutionContext,
  ): Promise<{ snapshot: VerifiedReleaseSnapshot; cacheState: string }> {
    const edgeCache =
      options.edgeCache !== undefined
        ? options.edgeCache
        : getDefaultEdgeCache();
    const currentMs = now();

    if (requestedTag !== null) {
      const mem = pinnedMemoryEntries.get(requestedTag);
      if (
        mem &&
        currentMs - mem.cachedAtMs < PINNED_TAG_CACHE_TTL_SECONDS * 1000
      ) {
        return { snapshot: mem.snapshot, cacheState: "hit" };
      }
      const edgeHit = await readVerifiedEdgeCache(
        edgeCache,
        `verified-tag-${requestedTag}`,
        githubRepo,
        publicKeyInput,
      );
      if (
        edgeHit &&
        currentMs - edgeHit.cachedAtMs < PINNED_TAG_CACHE_TTL_SECONDS * 1000
      ) {
        pinnedMemoryEntries.set(requestedTag, edgeHit);
        return { snapshot: edgeHit.snapshot, cacheState: "hit" };
      }
      // Pinned tags never fall back to a different version on verification failure.
      const snapshot = await fetchAndVerifyTag(requestedTag);
      const entry: SnapshotCacheEntry = { snapshot, cachedAtMs: currentMs };
      pinnedMemoryEntries.set(requestedTag, entry);
      const writePromise = writeVerifiedEdgeCache(
        edgeCache,
        `verified-tag-${requestedTag}`,
        entry,
        PINNED_TAG_CACHE_TTL_SECONDS,
      );
      if (ctx?.waitUntil) ctx.waitUntil(writePromise);
      else await writePromise;
      return { snapshot, cacheState: "miss" };
    }

    const freshTtlMs = cacheTtlSeconds * 1000;
    if (
      latestMemoryEntry &&
      currentMs - latestMemoryEntry.cachedAtMs < freshTtlMs
    ) {
      return { snapshot: latestMemoryEntry.snapshot, cacheState: "hit" };
    }

    const edgeFresh = await readVerifiedEdgeCache(
      edgeCache,
      "verified-latest",
      githubRepo,
      publicKeyInput,
    );
    if (edgeFresh && currentMs - edgeFresh.cachedAtMs < freshTtlMs) {
      latestMemoryEntry = edgeFresh;
      return { snapshot: edgeFresh.snapshot, cacheState: "hit" };
    }

    try {
      const tag = await resolveLatestTag();
      const snapshot = await fetchAndVerifyTag(tag);
      const entry: SnapshotCacheEntry = { snapshot, cachedAtMs: currentMs };
      latestMemoryEntry = entry;
      const writeFresh = writeVerifiedEdgeCache(
        edgeCache,
        "verified-latest",
        entry,
        cacheTtlSeconds,
      );
      const writeStale = writeVerifiedEdgeCache(
        edgeCache,
        "verified-latest-stale",
        entry,
        86400,
      );
      const writes = Promise.all([writeFresh, writeStale]);
      if (ctx?.waitUntil) ctx.waitUntil(writes);
      else await writes;
      return { snapshot, cacheState: "miss" };
    } catch (error) {
      // Fail-closed: NEVER return unverified or tampered data. Only fall back
      // to a previously cryptographically verified cached snapshot if one exists.
      if (latestMemoryEntry) {
        return {
          snapshot: latestMemoryEntry.snapshot,
          cacheState: "stale-verified",
        };
      }
      const edgeStale = await readVerifiedEdgeCache(
        edgeCache,
        "verified-latest-stale",
        githubRepo,
        publicKeyInput,
      );
      if (edgeStale) {
        latestMemoryEntry = edgeStale;
        return {
          snapshot: edgeStale.snapshot,
          cacheState: "stale-verified",
        };
      }
      throw error;
    }
  }

  function parseOptionalVersionParam(url: URL): string | null | Response {
    const rawVersion = url.searchParams.get("version");
    if (rawVersion === null) return null;
    if (!isValidReleaseTag(rawVersion)) {
      return jsonError(
        400,
        "invalid_version",
        "Query parameter version must match ^v\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?$",
      );
    }
    return rawVersion;
  }

  async function serveStaticAsset(
    request: Request,
    bindings: WorkerBindings,
    rewritePath?: string,
  ): Promise<Response> {
    if (!bindings.ASSETS) {
      return buildResponse(
        "Static assets binding is not configured.\n",
        503,
        "text/plain; charset=utf-8",
        "no-store",
        undefined,
        request.method,
      );
    }
    const targetUrl = new URL(request.url);
    if (rewritePath !== undefined) {
      targetUrl.pathname = rewritePath;
      targetUrl.search = "";
    }
    const assetReq = new Request(targetUrl.toString(), {
      method: request.method,
      headers: request.headers,
    });
    const upstream = await bindings.ASSETS.fetch(assetReq);
    const headers = new Headers(upstream.headers);
    const contentType = headers.get("Content-Type") ?? "";
    const isHtml =
      contentType.includes("text/html") ||
      rewritePath === "/" ||
      targetUrl.pathname === "/" ||
      targetUrl.pathname.endsWith(".html");
    applySecurityHeaders(headers, isHtml);
    if (isHtml && !headers.has("Cache-Control")) {
      headers.set("Cache-Control", "public, max-age=300");
    }
    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  return {
    async fetch(
      request: Request,
      bindings: WorkerBindings = {},
      ctx?: WorkerExecutionContext,
    ): Promise<Response> {
      const method = request.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return buildResponse(
          "Method Not Allowed\n",
          405,
          "text/plain; charset=utf-8",
          "no-store",
          { Allow: "GET, HEAD" },
          "GET",
        );
      }

      const url = new URL(request.url);
      const pathname = url.pathname;

      // 1. Installer scripts
      if (pathname === "/install.sh" || pathname === "/app/install.sh") {
        return buildResponse(
          installSh,
          200,
          "text/plain; charset=utf-8",
          "public, max-age=300",
          undefined,
          method,
        );
      }
      if (pathname === "/install.ps1" || pathname === "/app/install.ps1") {
        return buildResponse(
          installPs1,
          200,
          "text/plain; charset=utf-8",
          "public, max-age=300",
          undefined,
          method,
        );
      }

      // 2. Verified release metadata endpoints
      if (
        pathname === "/latest.json" ||
        pathname === "/app/latest.json" ||
        pathname === "/manifest.json" ||
        pathname === "/manifest.json.sig" ||
        pathname === "/SHA256SUMS.txt"
      ) {
        const versionOrError = parseOptionalVersionParam(url);
        if (versionOrError instanceof Response) {
          return method === "HEAD"
            ? new Response(null, {
                status: versionOrError.status,
                headers: versionOrError.headers,
              })
            : versionOrError;
        }
        try {
          const { snapshot, cacheState } = await loadVerifiedRelease(
            versionOrError,
            ctx,
          );
          const ttl =
            cacheState === "stale-verified"
              ? 60
              : versionOrError !== null
                ? PINNED_TAG_CACHE_TTL_SECONDS
                : cacheTtlSeconds;
          const extra = {
            "X-LingerX-Cache": cacheState,
            "X-LingerX-Verified": "ed25519",
          };
          if (pathname === "/latest.json" || pathname === "/app/latest.json") {
            return buildResponse(
              snapshot.latestJson,
              200,
              "application/json; charset=utf-8",
              `public, max-age=${ttl}`,
              extra,
              method,
            );
          }
          if (pathname === "/manifest.json") {
            return buildResponse(
              snapshot.manifestText,
              200,
              "application/json; charset=utf-8",
              `public, max-age=${ttl}`,
              extra,
              method,
            );
          }
          if (pathname === "/manifest.json.sig") {
            return buildResponse(
              snapshot.signatureText,
              200,
              "text/plain; charset=utf-8",
              `public, max-age=${ttl}`,
              extra,
              method,
            );
          }
          return buildResponse(
            snapshot.sha256SumsText,
            200,
            "text/plain; charset=utf-8",
            `public, max-age=${ttl}`,
            extra,
            method,
          );
        } catch (error) {
          const code =
            error instanceof ManifestVerificationError
              ? error.code
              : "release_unavailable";
          const message =
            error instanceof Error
              ? error.message
              : "Unable to verify release metadata";
          return jsonError(503, code, message, method);
        }
      }

      // 3. Direct asset download 302 redirects (never proxy large binaries)
      if (pathname.startsWith("/download/")) {
        const rawTarget = pathname.slice("/download/".length);
        const mappedSuffix = DOWNLOAD_TARGETS[rawTarget];
        if (!mappedSuffix) {
          return jsonError(
            404,
            "unknown_target",
            `Unsupported download target: ${rawTarget}`,
            method,
          );
        }
        const versionOrError = parseOptionalVersionParam(url);
        if (versionOrError instanceof Response) {
          return method === "HEAD"
            ? new Response(null, {
                status: versionOrError.status,
                headers: versionOrError.headers,
              })
            : versionOrError;
        }
        try {
          const { snapshot, cacheState } = await loadVerifiedRelease(
            versionOrError,
            ctx,
          );
          const fileName = `LingerX-${snapshot.version}-${mappedSuffix}`;
          const destination = buildGitHubAssetUrl(
            githubRepo,
            snapshot.tag,
            fileName,
          );
          return buildResponse(
            null,
            302,
            "text/plain; charset=utf-8",
            `public, max-age=${cacheState === "stale-verified" ? 60 : cacheTtlSeconds}`,
            {
              Location: destination,
              "X-LingerX-Cache": cacheState,
              "X-LingerX-Verified": "ed25519",
            },
            method,
          );
        } catch (error) {
          const code =
            error instanceof ManifestVerificationError
              ? error.code
              : "release_unavailable";
          const message =
            error instanceof Error
              ? error.message
              : "Unable to verify release metadata";
          return jsonError(503, code, message, method);
        }
      }

      // 4. Static homepage and assets
      if (pathname === "/" || pathname === "/download") {
        return serveStaticAsset(request, bindings, "/");
      }
      return serveStaticAsset(request, bindings);
    },
  };
}

export default createHomepageWorker();
