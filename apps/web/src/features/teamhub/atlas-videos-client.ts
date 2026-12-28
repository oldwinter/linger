import { observeBrowser } from "./network-observation";

export interface AtlasVideosBridgeConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly airGapped?: boolean;
}

export interface AtlasVideoVersionCacheStatus {
  readonly status: "ready" | "upcoming";
  readonly videoCached: boolean;
  readonly videoSizeBytes: number;
  readonly posterCached: boolean;
  readonly posterSizeBytes: number;
  readonly videoKey?: string;
  readonly posterKey?: string;
  readonly videoSha256?: string;
  readonly posterSha256?: string;
  readonly expectedVideoSizeBytes?: number;
  readonly expectedPosterSizeBytes?: number;
}

export interface AtlasVideosStatusResponse {
  readonly ok: boolean;
  readonly airGapped: boolean;
  readonly baseUrlConfigured: boolean;
  readonly baseUrlHost: string;
  readonly cacheDirBytes: number;
  readonly versions: Readonly<Record<string, AtlasVideoVersionCacheStatus>>;
}

export interface AtlasVideosClearCacheResult {
  readonly ok: boolean;
  readonly removedFiles: number;
  readonly freedBytes: number;
  readonly cacheDirBytes: number;
  readonly versions: AtlasVideosStatusResponse["versions"];
}

export type AtlasVideoPreflightCacheState = "hit" | "miss" | "unknown";

export interface AtlasVideoPreflightExpectedMedia {
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly videoKey?: string;
  readonly posterKey?: string;
  readonly strict?: boolean;
}

export type AtlasVideoPreflightResult =
  | { readonly ok: true; readonly cacheState: AtlasVideoPreflightCacheState }
  | {
      readonly ok: false;
      readonly code:
        | "air_gapped_uncached"
        | "atlas_video_daemon_mismatch"
        | "atlas_video_unconfigured"
        | "atlas_video_integrity_mismatch"
        | "atlas_video_too_large"
        | "atlas_video_unavailable"
        | "atlas_video_upstream_failed";
      readonly message: string;
    };

/**
 * Strips ONLY RFC 9110 HTTP OWS (ASCII SP 0x20 and HTAB 0x09) from the start
 * and end of an HTTP header field value. Never uses JS `.trim()`, which would
 * silently swallow non-OWS bytes such as NBSP (0xA0).
 */
function stripHttpOws(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/gu, "");
}

function parsePreflightCacheState(
  headerValue: string | null,
): AtlasVideoPreflightCacheState {
  if (!headerValue) return "unknown";
  const normalized = stripHttpOws(headerValue).toLowerCase();
  if (normalized === "hit" || normalized === "miss") {
    return normalized;
  }
  return "unknown";
}

interface DesktopAtlasVideosBridge {
  getBridge?: () => Promise<AtlasVideosBridgeConfig | null>;
}

let fetchOverride: typeof fetch | null = null;

const supersededBridgeMap = new WeakMap<
  AtlasVideosBridgeConfig,
  AtlasVideosBridgeConfig
>();
const inFlightBridgeControllers = new WeakMap<
  AtlasVideosBridgeConfig,
  Set<AbortController>
>();

function activeFetch(): typeof fetch {
  return fetchOverride ?? fetch;
}

/** Test hook to stub Atlas Videos loopback requests cleanly without patching globals. */
export function setAtlasVideosFetchForTest(impl: typeof fetch | null): void {
  fetchOverride = impl;
}

/**
 * Resolves the latest active daemon bridge for a previously discovered handle,
 * following any in-place promotions recorded after a local-daemon restart.
 */
export function resolveCurrentAtlasVideosBridge(
  bridge: AtlasVideosBridgeConfig,
): AtlasVideosBridgeConfig {
  let current = bridge;
  const visited = new Set<AtlasVideosBridgeConfig>();
  while (!visited.has(current)) {
    visited.add(current);
    const next = supersededBridgeMap.get(current);
    if (!next) break;
    current = next;
  }
  return current;
}

/**
 * Promotes a superseded daemon bridge handle to a freshly discovered bridge
 * (new loopback port, token, or air-gap state) and aborts in-flight requests
 * still targeting the old daemon so parent status refreshes and subsequent
 * episode opens seamlessly use the restarted daemon.
 */
export function promoteAtlasVideosBridge(
  previous: AtlasVideosBridgeConfig,
  next: AtlasVideosBridgeConfig,
): AtlasVideosBridgeConfig {
  const canonicalPrev = resolveCurrentAtlasVideosBridge(previous);
  const canonicalNext = resolveCurrentAtlasVideosBridge(next);
  if (
    canonicalPrev === canonicalNext ||
    (canonicalNext.baseUrl === canonicalPrev.baseUrl &&
      canonicalNext.token === canonicalPrev.token &&
      canonicalNext.airGapped === canonicalPrev.airGapped)
  ) {
    return canonicalPrev;
  }

  supersededBridgeMap.set(previous, canonicalNext);
  supersededBridgeMap.set(canonicalPrev, canonicalNext);
  for (const stale of new Set([previous, canonicalPrev])) {
    const controllers = inFlightBridgeControllers.get(stale);
    if (controllers) {
      for (const controller of controllers) {
        controller.abort(
          new DOMException("Atlas Videos bridge superseded", "AbortError"),
        );
      }
      controllers.clear();
    }
  }
  return canonicalNext;
}

function trackInFlightBridgeController(
  bridge: AtlasVideosBridgeConfig,
  controller: AbortController,
): () => void {
  let set = inFlightBridgeControllers.get(bridge);
  if (!set) {
    set = new Set<AbortController>();
    inFlightBridgeControllers.set(bridge, set);
  }
  set.add(controller);
  return () => {
    set.delete(controller);
  };
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/u, "");
}

function safeUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    const origin =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "http://127.0.0.1";
    return new URL(raw, origin);
  }
}

export function hasAtlasVideosDaemonBridge(): boolean {
  if (typeof window === "undefined") return false;
  const api = (
    window as {
      lingerDesktop?: { atlasVideos?: DesktopAtlasVideosBridge };
    }
  ).lingerDesktop?.atlasVideos;
  return typeof api?.getBridge === "function";
}

export async function getAtlasVideosDaemonBridge(): Promise<AtlasVideosBridgeConfig | null> {
  if (typeof window === "undefined") return null;
  const api = (
    window as {
      lingerDesktop?: { atlasVideos?: DesktopAtlasVideosBridge };
    }
  ).lingerDesktop?.atlasVideos;
  if (typeof api?.getBridge !== "function") return null;
  try {
    const cfg = await api.getBridge();
    if (
      cfg &&
      typeof cfg.baseUrl === "string" &&
      cfg.baseUrl.trim() &&
      typeof cfg.token === "string" &&
      cfg.token.trim()
    ) {
      return {
        baseUrl: normalizeBase(cfg.baseUrl.trim()),
        token: cfg.token.trim(),
        ...(typeof cfg.airGapped === "boolean"
          ? { airGapped: cfg.airGapped }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readOptionalPositiveSafeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

function parseVersionsMap(
  raw: unknown,
): Record<string, AtlasVideoVersionCacheStatus> {
  const out: Record<string, AtlasVideoVersionCacheStatus> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [version, value] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (
      version === "__proto__" ||
      version === "constructor" ||
      version === "prototype"
    ) {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    const videoKey = readOptionalNonEmptyString(rec.video_key ?? rec.videoKey);
    const posterKey = readOptionalNonEmptyString(
      rec.poster_key ?? rec.posterKey,
    );
    const videoSha256 = readOptionalNonEmptyString(
      rec.video_sha256 ?? rec.videoSha256 ?? rec.sha256,
    )?.toLowerCase();
    const posterSha256 = readOptionalNonEmptyString(
      rec.poster_sha256 ?? rec.posterSha256,
    )?.toLowerCase();
    const expectedVideoSizeBytes = readOptionalPositiveSafeInt(
      rec.expected_video_size_bytes ??
        rec.expectedVideoSizeBytes ??
        rec.video_bytes ??
        rec.size_bytes ??
        rec.sizeBytes,
    );
    const expectedPosterSizeBytes = readOptionalPositiveSafeInt(
      rec.expected_poster_size_bytes ??
        rec.expectedPosterSizeBytes ??
        rec.poster_bytes ??
        rec.poster_expected_size_bytes,
    );
    out[version] = {
      status: rec.status === "ready" ? "ready" : "upcoming",
      videoCached: Boolean(rec.video_cached ?? rec.videoCached),
      videoSizeBytes:
        typeof rec.video_size_bytes === "number" &&
        Number.isFinite(rec.video_size_bytes)
          ? rec.video_size_bytes
          : 0,
      posterCached: Boolean(rec.poster_cached ?? rec.posterCached),
      posterSizeBytes:
        typeof rec.poster_size_bytes === "number" &&
        Number.isFinite(rec.poster_size_bytes)
          ? rec.poster_size_bytes
          : 0,
      ...(videoKey ? { videoKey } : {}),
      ...(posterKey ? { posterKey } : {}),
      ...(videoSha256 ? { videoSha256 } : {}),
      ...(posterSha256 ? { posterSha256 } : {}),
      ...(expectedVideoSizeBytes !== undefined
        ? { expectedVideoSizeBytes }
        : {}),
      ...(expectedPosterSizeBytes !== undefined
        ? { expectedPosterSizeBytes }
        : {}),
    };
  }
  return out;
}

export const ATLAS_STATUS_TIMEOUT_MS = 3_000;
export const ATLAS_CLEAR_CACHE_TIMEOUT_MS = 5_000;
export const ATLAS_PREFLIGHT_TIMEOUT_MS = 65_000;

interface BoundedAbortSignal {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
}

/**
 * Enforces both caller cancellation and an upper-bound timeout so passing an
 * AbortSignal never disables built-in request timeouts, while cleaning up the
 * timer and listener immediately once settled.
 */
function createBoundedAbortSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): BoundedAbortSignal {
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
      return {
        controller,
        signal: controller.signal,
        didTimeout: () => false,
        cleanup: () => {},
      };
    }
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timerId = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Request timed out", "TimeoutError"));
  }, timeoutMs);

  const cleanup = () => {
    globalThis.clearTimeout(timerId);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  };

  return {
    controller,
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup,
  };
}

function isBridgeSuperseded(
  bridge: AtlasVideosBridgeConfig,
  activeBridge: AtlasVideosBridgeConfig,
): boolean {
  return resolveCurrentAtlasVideosBridge(bridge) !== activeBridge;
}

/**
 * Queries ONLY local disk cache & Air-Gapped status from `local-daemon`.
 * Never initiates any outbound internet request (0 B egress).
 */
export async function fetchAtlasVideosStatus(
  bridge: AtlasVideosBridgeConfig,
  signal?: AbortSignal,
  timeoutMs: number = ATLAS_STATUS_TIMEOUT_MS,
): Promise<AtlasVideosStatusResponse | null> {
  const activeBridge = resolveCurrentAtlasVideosBridge(bridge);
  const url = `${normalizeBase(activeBridge.baseUrl)}/v0/atlas-videos/status`;
  const bounded = createBoundedAbortSignal(signal, timeoutMs);
  const untrack = trackInFlightBridgeController(
    activeBridge,
    bounded.controller,
  );
  try {
    const response = await activeFetch()(url, {
      method: "GET",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${activeBridge.token}`,
      },
      signal: bounded.signal,
    });
    if (bounded.signal.aborted || isBridgeSuperseded(bridge, activeBridge)) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) return null;
    const raw = (await response.json()) as unknown;
    if (bounded.signal.aborted || isBridgeSuperseded(bridge, activeBridge)) {
      return null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const payload = raw as Record<string, unknown>;
    if (payload.ok !== true) return null;
    if (
      !payload.versions ||
      typeof payload.versions !== "object" ||
      Array.isArray(payload.versions)
    ) {
      return null;
    }
    const versions = parseVersionsMap(payload.versions);
    if (Object.keys(versions).length === 0) return null;
    return {
      ok: true,
      airGapped: Boolean(
        payload.air_gapped ?? payload.airGapped ?? activeBridge.airGapped,
      ),
      baseUrlConfigured: Boolean(
        payload.base_url_configured ?? payload.baseUrlConfigured,
      ),
      baseUrlHost:
        typeof payload.base_url_host === "string"
          ? payload.base_url_host
          : typeof payload.baseUrlHost === "string"
            ? payload.baseUrlHost
            : "",
      cacheDirBytes:
        typeof payload.cache_dir_bytes === "number" &&
        Number.isFinite(payload.cache_dir_bytes)
          ? payload.cache_dir_bytes
          : 0,
      versions,
    };
  } catch {
    return null;
  } finally {
    untrack();
    bounded.cleanup();
  }
}

export async function clearAtlasVideosCache(
  bridge: AtlasVideosBridgeConfig,
  version?: string,
  signal?: AbortSignal,
  timeoutMs: number = ATLAS_CLEAR_CACHE_TIMEOUT_MS,
): Promise<AtlasVideosClearCacheResult | null> {
  const activeBridge = resolveCurrentAtlasVideosBridge(bridge);
  const query = version ? `?version=${encodeURIComponent(version)}` : "";
  const url = `${normalizeBase(activeBridge.baseUrl)}/v0/atlas-videos/cache${query}`;
  const bounded = createBoundedAbortSignal(signal, timeoutMs);
  const untrack = trackInFlightBridgeController(
    activeBridge,
    bounded.controller,
  );
  try {
    const response = await activeFetch()(url, {
      method: "DELETE",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${activeBridge.token}`,
      },
      signal: bounded.signal,
    });
    if (bounded.signal.aborted || isBridgeSuperseded(bridge, activeBridge)) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) return null;
    const raw = (await response.json()) as unknown;
    if (bounded.signal.aborted || isBridgeSuperseded(bridge, activeBridge)) {
      return null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const payload = raw as Record<string, unknown>;
    if (payload.ok !== true) return null;
    return {
      ok: true,
      removedFiles:
        typeof payload.removed_files === "number" ? payload.removed_files : 0,
      freedBytes:
        typeof payload.freed_bytes === "number" ? payload.freed_bytes : 0,
      cacheDirBytes:
        typeof payload.cache_dir_bytes === "number"
          ? payload.cache_dir_bytes
          : 0,
      versions: parseVersionsMap(payload.versions),
    };
  } catch {
    return null;
  } finally {
    untrack();
    bounded.cleanup();
  }
}

export function buildAtlasVideoDaemonMediaUrl(
  bridge: AtlasVideosBridgeConfig,
  version: string,
  kind: "video" | "poster",
): string {
  const activeBridge = resolveCurrentAtlasVideosBridge(bridge);
  const query = new URLSearchParams({ token: activeBridge.token });
  return `${normalizeBase(activeBridge.baseUrl)}/v0/atlas-videos/media/${encodeURIComponent(version)}/${kind}?${query.toString()}`;
}

export function buildAtlasVideoDirectUrl(
  baseUrl: string,
  objectKey: string,
): string | null {
  const cleanBase = normalizeBase(baseUrl);
  const cleanKey = objectKey.replace(/^\/+/u, "");
  if (!cleanBase || !cleanKey) return null;
  return `${cleanBase}/${cleanKey}`;
}

const STRICT_CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+)$/iu;
const STRICT_NON_NEGATIVE_INT_RE = /^\d+$/u;

function parseStrictPositiveSafeInt(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = stripHttpOws(raw);
  if (!STRICT_NON_NEGATIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Extracts the complete resource length from an HTTP preflight response:
 * - For HTTP 206 Partial Content, parses ONLY the complete-length portion of a
 *   strict RFC 9110 `Content-Range: bytes <start>-<end>/<total>` header with a
 *   single ASCII space and strict RFC 9110 OWS stripping (never falling back
 *   to slice `Content-Length`, and rejecting `*`, NBSP 0xA0, tabs, repeated
 *   spaces, or malformed values).
 * - For HTTP 200 OK, rejects ANY `Content-Range` header (even empty) and
 *   requires a complete positive integer `Content-Length` with strict OWS.
 */
export function parseAtlasVideoPreflightTotalBytes(
  response: Pick<Response, "status" | "headers">,
): number | null {
  const rawContentRange = response.headers.get("content-range");
  if (response.status === 206) {
    if (!rawContentRange) return null;
    const match = STRICT_CONTENT_RANGE_RE.exec(stripHttpOws(rawContentRange));
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(total) ||
      total <= 0 ||
      start < 0 ||
      start > end ||
      end >= total
    ) {
      return null;
    }
    return total;
  }

  if (response.status === 200) {
    if (rawContentRange !== null) {
      return null;
    }
    return parseStrictPositiveSafeInt(response.headers.get("content-length"));
  }

  return null;
}

/**
 * Triggers the on-demand local-daemon fetch (or verifies an existing cache hit)
 * via a tiny 1-byte Range request so structured backend errors such as
 * `air_gapped_uncached`, `atlas_video_unconfigured`, SHA-256 mismatch, or
 * stale-daemon media mismatch render with exact diagnostics before attaching
 * `<video src>`.
 */
export async function preflightAtlasVideoDaemonMedia(
  bridge: AtlasVideosBridgeConfig,
  version: string,
  kind: "video" | "poster",
  signal?: AbortSignal,
  timeoutMs: number = ATLAS_PREFLIGHT_TIMEOUT_MS,
  expected?: AtlasVideoPreflightExpectedMedia,
): Promise<AtlasVideoPreflightResult> {
  const activeBridge = resolveCurrentAtlasVideosBridge(bridge);
  const url = `${normalizeBase(activeBridge.baseUrl)}/v0/atlas-videos/media/${encodeURIComponent(version)}/${kind}`;
  const bounded = createBoundedAbortSignal(signal, timeoutMs);
  const untrack = trackInFlightBridgeController(
    activeBridge,
    bounded.controller,
  );
  const checkCancelled = (): AtlasVideoPreflightResult | null => {
    if (isBridgeSuperseded(bridge, activeBridge)) {
      return {
        ok: false,
        code: "atlas_video_upstream_failed",
        message: "Local media gateway connection changed during preflight.",
      };
    }
    if (signal?.aborted && !bounded.didTimeout()) {
      throw (
        signal.reason ??
        new DOMException("Atlas Videos preflight aborted", "AbortError")
      );
    }
    if (bounded.didTimeout()) {
      return {
        ok: false,
        code: "atlas_video_upstream_failed",
        message: "Request timed out",
      };
    }
    if (bounded.signal.aborted) {
      return {
        ok: false,
        code: "atlas_video_upstream_failed",
        message: "Local media gateway preflight aborted.",
      };
    }
    return null;
  };
  try {
    const response = await activeFetch()(url, {
      method: "GET",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${activeBridge.token}`,
        Range: "bytes=0-0",
      },
      signal: bounded.signal,
    });
    if (
      isBridgeSuperseded(bridge, activeBridge) ||
      bounded.signal.aborted ||
      signal?.aborted
    ) {
      void response.body?.cancel().catch(() => undefined);
      const cancelled = checkCancelled();
      if (cancelled) return cancelled;
    }
    if (response.ok || response.status === 206) {
      void response.body?.cancel().catch(() => undefined);

      const rawHeaderSha = response.headers.get("x-atlas-video-sha256");
      const headerSha = rawHeaderSha
        ? stripHttpOws(rawHeaderSha).toLowerCase()
        : undefined;
      if (
        headerSha &&
        expected?.sha256 &&
        headerSha !== expected.sha256.trim().toLowerCase()
      ) {
        return {
          ok: false,
          code: "atlas_video_daemon_mismatch",
          message:
            "Local media gateway reported a different release media checksum than expected.",
        };
      }

      const rawHeaderKey = response.headers.get("x-atlas-video-key");
      const headerKey = rawHeaderKey ? stripHttpOws(rawHeaderKey) : undefined;
      const expectedKey =
        kind === "poster" ? expected?.posterKey : expected?.videoKey;
      if (headerKey && expectedKey && headerKey !== expectedKey) {
        return {
          ok: false,
          code: "atlas_video_daemon_mismatch",
          message:
            "Local media gateway reported a different release media key than expected.",
        };
      }

      if (
        expected?.strict &&
        typeof expected.sizeBytes === "number" &&
        expected.sizeBytes > 0
      ) {
        const totalBytes = parseAtlasVideoPreflightTotalBytes(response);
        if (totalBytes === null || totalBytes !== expected.sizeBytes) {
          return {
            ok: false,
            code: "atlas_video_daemon_mismatch",
            message:
              totalBytes === null
                ? "Local media gateway did not report a verifiable total media size."
                : `Local media gateway served ${totalBytes} B instead of expected ${expected.sizeBytes} B.`,
          };
        }
      }

      return {
        ok: true,
        cacheState: parsePreflightCacheState(
          response.headers.get("x-atlas-video-cache"),
        ),
      };
    }
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = (await response.json()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
    const cancelledAfterJson = checkCancelled();
    if (cancelledAfterJson) {
      return cancelledAfterJson;
    }
    if (!body) {
      return {
        ok: false,
        code: "atlas_video_upstream_failed",
        message: `HTTP ${response.status}`,
      };
    }
    const rawCode =
      typeof body.code === "string"
        ? body.code
        : typeof body.error_code === "string"
          ? body.error_code
          : "";
    const message =
      typeof body.message === "string"
        ? body.message
        : `HTTP ${response.status}`;
    switch (rawCode) {
      case "air_gapped_uncached":
      case "atlas_video_unconfigured":
      case "atlas_video_integrity_mismatch":
      case "atlas_video_too_large":
      case "atlas_video_unavailable":
        return { ok: false, code: rawCode, message };
      default:
        return { ok: false, code: "atlas_video_upstream_failed", message };
    }
  } catch (error) {
    if (isBridgeSuperseded(bridge, activeBridge)) {
      return {
        ok: false,
        code: "atlas_video_upstream_failed",
        message: "Local media gateway connection changed during preflight.",
      };
    }
    if (signal?.aborted && !bounded.didTimeout()) {
      throw error;
    }
    return {
      ok: false,
      code: "atlas_video_upstream_failed",
      message: bounded.didTimeout()
        ? "Request timed out"
        : error instanceof Error
          ? error.message
          : "Network error",
    };
  } finally {
    untrack();
    bounded.cleanup();
  }
}

/**
 * Records pure-Web direct playback in browser Network Activity ONLY when the
 * user explicitly starts playback without a local-daemon bridge.
 */
export function observeAtlasVideoDirectPlayback(
  mediaUrl: string,
  kind: "video" | "image",
) {
  return observeBrowser(safeUrl(mediaUrl), "atlas_video", kind);
}
