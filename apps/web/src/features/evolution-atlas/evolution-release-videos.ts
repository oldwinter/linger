import { formatVersionMinorKey } from "./evolution-manifest";
import rawManifest from "./evolution-release-videos.manifest.json";

export type AtlasReleaseVideoStatus = "ready" | "upcoming";

export type AtlasReleaseVideoAvailability =
  | "ready"
  | "upcoming"
  | "daemon_update_required";

export interface AtlasDaemonVersionStatusLike {
  readonly status: AtlasReleaseVideoStatus;
  readonly videoCached?: boolean;
  readonly videoSizeBytes?: number;
  readonly posterCached?: boolean;
  readonly posterSizeBytes?: number;
  readonly videoKey?: string;
  readonly posterKey?: string;
  readonly videoSha256?: string;
  readonly posterSha256?: string;
  readonly expectedVideoSizeBytes?: number;
  readonly expectedPosterSizeBytes?: number;
}

export interface AtlasReleaseVideoEntry {
  readonly version: string;
  readonly baselineVersion: string;
  readonly accentHex: string;
  readonly surfaceHex: string;
  readonly durationSec: number;
  readonly videoKey: string;
  readonly posterKey: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly posterSha256: string;
  readonly posterSizeBytes: number;
  readonly status: AtlasReleaseVideoStatus;
}

export interface AtlasReleaseVideosManifest {
  readonly schemaVersion: number;
  readonly defaultBaseUrl: string;
  readonly releases: readonly AtlasReleaseVideoEntry[];
}

export const ATLAS_RELEASE_VIDEOS_MANIFEST =
  rawManifest as AtlasReleaseVideosManifest;

export const ATLAS_RELEASE_VIDEOS: readonly AtlasReleaseVideoEntry[] =
  ATLAS_RELEASE_VIDEOS_MANIFEST.releases;

export const READY_ATLAS_RELEASE_VIDEOS: readonly AtlasReleaseVideoEntry[] =
  ATLAS_RELEASE_VIDEOS.filter((entry) => entry.status === "ready");

export const ATLAS_RELEASE_VIDEO_BY_VERSION: Readonly<
  Record<string, AtlasReleaseVideoEntry>
> = Object.fromEntries(
  ATLAS_RELEASE_VIDEOS.map((entry) => [entry.version, entry]),
);

/**
 * Returns true for releases whose media keys were switched in-place to a
 * revision path (for example `v0.15.0/showtime-c/...`) so mixed-version clients
 * strictly verify the running local-daemon actually serves the updated cut.
 */
export function requiresStrictDaemonMediaVerification(
  entry: Pick<AtlasReleaseVideoEntry, "version" | "videoKey" | "posterKey">,
): boolean {
  return (
    entry.videoKey !== `${entry.version}/lingerx-${entry.version}-atlas.mp4` ||
    entry.posterKey !== `${entry.version}/poster.webp`
  );
}

/**
 * Detects whether a running local-daemon's status entry disagrees with Web's
 * manifest on trusted media identity fields or (for replaced/remastered cuts)
 * warm-cached file byte size.
 */
export function hasDaemonMediaIdentityMismatch(
  entry: Pick<
    AtlasReleaseVideoEntry,
    | "version"
    | "videoKey"
    | "posterKey"
    | "sha256"
    | "sizeBytes"
    | "posterSha256"
    | "posterSizeBytes"
  >,
  daemonEntry?: AtlasDaemonVersionStatusLike,
): boolean {
  if (!daemonEntry || daemonEntry.status !== "ready") return false;

  if (daemonEntry.videoKey && daemonEntry.videoKey !== entry.videoKey) {
    return true;
  }
  if (daemonEntry.posterKey && daemonEntry.posterKey !== entry.posterKey) {
    return true;
  }
  if (
    daemonEntry.videoSha256 &&
    entry.sha256 &&
    daemonEntry.videoSha256.toLowerCase() !== entry.sha256.toLowerCase()
  ) {
    return true;
  }
  if (
    daemonEntry.posterSha256 &&
    entry.posterSha256 &&
    daemonEntry.posterSha256.toLowerCase() !== entry.posterSha256.toLowerCase()
  ) {
    return true;
  }
  if (
    typeof daemonEntry.expectedVideoSizeBytes === "number" &&
    daemonEntry.expectedVideoSizeBytes > 0 &&
    entry.sizeBytes > 0 &&
    daemonEntry.expectedVideoSizeBytes !== entry.sizeBytes
  ) {
    return true;
  }
  if (
    typeof daemonEntry.expectedPosterSizeBytes === "number" &&
    daemonEntry.expectedPosterSizeBytes > 0 &&
    entry.posterSizeBytes > 0 &&
    daemonEntry.expectedPosterSizeBytes !== entry.posterSizeBytes
  ) {
    return true;
  }

  if (requiresStrictDaemonMediaVerification(entry)) {
    if (
      daemonEntry.videoCached &&
      entry.sizeBytes > 0 &&
      daemonEntry.videoSizeBytes !== entry.sizeBytes
    ) {
      return true;
    }
    if (
      daemonEntry.posterCached &&
      entry.posterSizeBytes > 0 &&
      daemonEntry.posterSizeBytes !== entry.posterSizeBytes
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Returns true ONLY when a daemon `/status` payload reports `ok: true` and
 * explicitly includes a non-null entry object for `version`. Abnormal payloads
 * (`{ ok: false }`, `{}`, `{ ok: true, versions: {} }`, or catalogs omitting
 * `version`) return false so they can never clear a known identity mismatch.
 */
export function hasHealthyDaemonVersionStatus(
  status:
    | {
        readonly ok: boolean;
        readonly versions?: Readonly<
          Record<string, AtlasDaemonVersionStatusLike>
        >;
      }
    | null
    | undefined,
  version: string,
): boolean {
  if (!status || status.ok !== true || !status.versions) return false;
  const candidate = Object.prototype.hasOwnProperty.call(
    status.versions,
    version,
  )
    ? status.versions[version]
    : undefined;
  return Boolean(candidate && typeof candidate === "object");
}

/**
 * Resolves effective playback availability for a release film.
 * - Pure Web mode (`daemonVersions === undefined`): follows Web's static manifest.
 * - Local-daemon mode (`daemonVersions` populated by `/v0/atlas-videos/status`):
 *   defers to the running daemon's allowlisted catalog and media identity checks
 *   so an older daemon binary (either predating a release, omitting it in an
 *   empty/incomplete catalog, or still carrying a replaced cut's older asset)
 *   degrades honestly to `daemon_update_required` instead of advertising broken
 *   playback or silently playing the wrong cut.
 */
export function resolveAtlasReleaseVideoAvailability(
  entry: Pick<AtlasReleaseVideoEntry, "version" | "status"> &
    Partial<
      Pick<
        AtlasReleaseVideoEntry,
        | "videoKey"
        | "posterKey"
        | "sha256"
        | "sizeBytes"
        | "posterSha256"
        | "posterSizeBytes"
      >
    >,
  daemonVersions?: Readonly<Record<string, AtlasDaemonVersionStatusLike>>,
): AtlasReleaseVideoAvailability {
  if (entry.status !== "ready") return "upcoming";
  if (!daemonVersions) return "ready";
  const fullEntry =
    entry.videoKey && entry.posterKey
      ? {
          version: entry.version,
          videoKey: entry.videoKey,
          posterKey: entry.posterKey,
          sha256: entry.sha256 ?? "",
          sizeBytes: entry.sizeBytes ?? 0,
          posterSha256: entry.posterSha256 ?? "",
          posterSizeBytes: entry.posterSizeBytes ?? 0,
        }
      : ATLAS_RELEASE_VIDEO_BY_VERSION[entry.version];
  const daemonEntry = Object.prototype.hasOwnProperty.call(
    daemonVersions,
    entry.version,
  )
    ? daemonVersions[entry.version]
    : undefined;
  if (daemonEntry && typeof daemonEntry === "object") {
    if (daemonEntry.status !== "ready") return "daemon_update_required";
    if (fullEntry && hasDaemonMediaIdentityMismatch(fullEntry, daemonEntry)) {
      return "daemon_update_required";
    }
    return "ready";
  }
  if (Object.keys(daemonVersions).length > 0) {
    return "daemon_update_required";
  }
  return fullEntry && requiresStrictDaemonMediaVerification(fullEntry)
    ? "daemon_update_required"
    : "ready";
}

export function filterPlayableAtlasReleaseVideos(
  daemonVersions?: Readonly<Record<string, AtlasDaemonVersionStatusLike>>,
): readonly AtlasReleaseVideoEntry[] {
  return READY_ATLAS_RELEASE_VIDEOS.filter(
    (entry) =>
      resolveAtlasReleaseVideoAvailability(entry, daemonVersions) === "ready",
  );
}

/**
 * Finds the nearest playable release adjacent to `currentVersion` in canonical
 * release order (`ATLAS_RELEASE_VIDEOS`), even when `currentVersion` itself is
 * no longer playable (e.g. an older local-daemon catalog marks `v0.13.0` as
 * upcoming while `v0.1.0`..`v0.12.0` remain playable).
 */
export function findAdjacentPlayableAtlasReleaseVideo(
  currentVersion: string,
  delta: -1 | 1,
  daemonVersions?: Readonly<Record<string, AtlasDaemonVersionStatusLike>>,
): AtlasReleaseVideoEntry | null {
  const currentIndex = ATLAS_RELEASE_VIDEOS.findIndex(
    (entry) => entry.version === currentVersion,
  );
  if (currentIndex < 0) return null;
  for (
    let index = currentIndex + delta;
    index >= 0 && index < ATLAS_RELEASE_VIDEOS.length;
    index += delta
  ) {
    const candidate = ATLAS_RELEASE_VIDEOS[index]!;
    if (
      resolveAtlasReleaseVideoAvailability(candidate, daemonVersions) ===
      "ready"
    ) {
      return candidate;
    }
  }
  return null;
}

const MINOR_SERIES_MAP: Readonly<Record<string, AtlasReleaseVideoEntry>> =
  Object.fromEntries(
    ATLAS_RELEASE_VIDEOS.map((entry) => {
      const minorKey = formatVersionMinorKey(entry.version);
      return [minorKey ?? entry.version, entry];
    }),
  );

/**
 * Resolves a release video entry from an exact tag (`v0.9.0`), a patch tag
 * (`v0.3.3`, `v0.7.1`, `0.10.4`), or a minor series (`v0.3`, `0.10`).
 */
export function resolveAtlasReleaseVideo(
  versionOrPrefix: string | undefined,
): AtlasReleaseVideoEntry | null {
  if (!versionOrPrefix) return null;
  const trimmed = versionOrPrefix.trim();
  if (!trimmed) return null;
  const direct = ATLAS_RELEASE_VIDEO_BY_VERSION[trimmed];
  if (direct) return direct;
  const minorKey = formatVersionMinorKey(trimmed);
  if (!minorKey) return null;
  return MINOR_SERIES_MAP[minorKey] ?? null;
}

export function normalizeAtlasVideoBaseUrl(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return "";
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!isLoopback && parsed.protocol !== "https:") {
      return "";
    }
    return parsed.href.replace(/\/+$/u, "");
  } catch {
    return "";
  }
}

/**
 * Resolves the effective public R2 base URL for direct Web fallback playback.
 * Runtime Vite env `VITE_LINGERX_ATLAS_VIDEO_BASE_URL` overrides the manifest's
 * `defaultBaseUrl`. Returns `""` when not yet configured.
 */
export function resolveConfiguredAtlasVideoBaseUrl(override?: string): string {
  if (override !== undefined) {
    return normalizeAtlasVideoBaseUrl(override);
  }
  const rawFromEnv: unknown = import.meta.env.VITE_LINGERX_ATLAS_VIDEO_BASE_URL;
  const fromEnv = normalizeAtlasVideoBaseUrl(
    typeof rawFromEnv === "string" ? rawFromEnv : undefined,
  );
  if (fromEnv) return fromEnv;
  return normalizeAtlasVideoBaseUrl(
    ATLAS_RELEASE_VIDEOS_MANIFEST.defaultBaseUrl,
  );
}

export function formatReleaseDuration(durationSec: number): string {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return "—";
  const rounded = Math.round(durationSec);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatCacheBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}
