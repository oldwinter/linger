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
}

export type AtlasVideoPreflightResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | "air_gapped_uncached"
        | "atlas_video_unconfigured"
        | "atlas_video_integrity_mismatch"
        | "atlas_video_too_large"
        | "atlas_video_unavailable"
        | "atlas_video_upstream_failed";
      readonly message: string;
    };

interface DesktopAtlasVideosBridge {
  getBridge?: () => Promise<AtlasVideosBridgeConfig | null>;
}

let fetchOverride: typeof fetch | null = null;

function activeFetch(): typeof fetch {
  return fetchOverride ?? fetch;
}

/** Test hook to stub Atlas Videos loopback requests cleanly without patching globals. */
export function setAtlasVideosFetchForTest(impl: typeof fetch | null): void {
  fetchOverride = impl;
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

function parseVersionsMap(
  raw: unknown,
): Record<string, AtlasVideoVersionCacheStatus> {
  const out: Record<string, AtlasVideoVersionCacheStatus> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [version, value] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (!value || typeof value !== "object") continue;
    const rec = value as Record<string, unknown>;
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
    };
  }
  return out;
}

/**
 * Queries ONLY local disk cache & Air-Gapped status from `local-daemon`.
 * Never initiates any outbound internet request (0 B egress).
 */
export async function fetchAtlasVideosStatus(
  bridge: AtlasVideosBridgeConfig,
  signal?: AbortSignal,
): Promise<AtlasVideosStatusResponse | null> {
  const url = `${normalizeBase(bridge.baseUrl)}/v0/atlas-videos/status`;
  try {
    const response = await activeFetch()(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${bridge.token}`,
      },
      signal: signal ?? AbortSignal.timeout(3_000),
    });
    if (!response.ok) return null;
    const raw = (await response.json()) as Record<string, unknown>;
    return {
      ok: raw.ok !== false,
      airGapped: Boolean(raw.air_gapped ?? raw.airGapped ?? bridge.airGapped),
      baseUrlConfigured: Boolean(
        raw.base_url_configured ?? raw.baseUrlConfigured,
      ),
      baseUrlHost:
        typeof raw.base_url_host === "string"
          ? raw.base_url_host
          : typeof raw.baseUrlHost === "string"
            ? raw.baseUrlHost
            : "",
      cacheDirBytes:
        typeof raw.cache_dir_bytes === "number" &&
        Number.isFinite(raw.cache_dir_bytes)
          ? raw.cache_dir_bytes
          : 0,
      versions: parseVersionsMap(raw.versions),
    };
  } catch {
    return null;
  }
}

export async function clearAtlasVideosCache(
  bridge: AtlasVideosBridgeConfig,
  version?: string,
  signal?: AbortSignal,
): Promise<AtlasVideosClearCacheResult | null> {
  const query = version ? `?version=${encodeURIComponent(version)}` : "";
  const url = `${normalizeBase(bridge.baseUrl)}/v0/atlas-videos/cache${query}`;
  try {
    const response = await activeFetch()(url, {
      method: "DELETE",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${bridge.token}`,
      },
      signal: signal ?? AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    const raw = (await response.json()) as Record<string, unknown>;
    return {
      ok: raw.ok !== false,
      removedFiles:
        typeof raw.removed_files === "number" ? raw.removed_files : 0,
      freedBytes: typeof raw.freed_bytes === "number" ? raw.freed_bytes : 0,
      cacheDirBytes:
        typeof raw.cache_dir_bytes === "number" ? raw.cache_dir_bytes : 0,
    };
  } catch {
    return null;
  }
}

export function buildAtlasVideoDaemonMediaUrl(
  bridge: AtlasVideosBridgeConfig,
  version: string,
  kind: "video" | "poster",
): string {
  const query = new URLSearchParams({ token: bridge.token });
  return `${normalizeBase(bridge.baseUrl)}/v0/atlas-videos/media/${encodeURIComponent(version)}/${kind}?${query.toString()}`;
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

/**
 * Triggers the on-demand local-daemon fetch (or verifies an existing cache hit)
 * via a tiny 1-byte Range request so structured backend errors such as
 * `air_gapped_uncached`, `atlas_video_unconfigured`, or SHA-256 mismatch render
 * with exact diagnostics before attaching `<video src>`.
 */
export async function preflightAtlasVideoDaemonMedia(
  bridge: AtlasVideosBridgeConfig,
  version: string,
  kind: "video" | "poster",
  signal?: AbortSignal,
): Promise<AtlasVideoPreflightResult> {
  const url = `${normalizeBase(bridge.baseUrl)}/v0/atlas-videos/media/${encodeURIComponent(version)}/${kind}`;
  try {
    const response = await activeFetch()(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        Range: "bytes=0-0",
      },
      signal: signal ?? AbortSignal.timeout(65_000),
    });
    if (response.ok || response.status === 206) {
      return { ok: true };
    }
    try {
      const body = (await response.json()) as Record<string, unknown>;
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
    } catch {
      return {
        ok: false,
        code: "atlas_video_upstream_failed",
        message: `HTTP ${response.status}`,
      };
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    return {
      ok: false,
      code: "atlas_video_upstream_failed",
      message: error instanceof Error ? error.message : "Network error",
    };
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
