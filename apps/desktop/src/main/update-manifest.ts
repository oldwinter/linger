import { createHash, createPublicKey, verify } from "node:crypto";

import { z } from "zod";

import {
  DEFAULT_FEED_URL,
  RELEASE_TAG_PREFIX,
  VERSION_PATTERN,
  isAllowedUpdateFeedUrl,
  isRestrictedNetworkHost,
  isValidVersion,
  type AllowedUpdateFeedOptions,
} from "./update-feed-policy.js";

// The update feed has the layout of GitHub Releases: the newest stable
// release's manifest.json plus manifest.json.sig (an Ed25519 signature over
// the exact manifest bytes) at <feed>/latest/download/, and each package in
// the release of the version the signed manifest names, at
// <feed>/download/desktop-v<version>/. A prerelease never becomes the latest
// release, so it is never offered.
export {
  DEFAULT_FEED_URL,
  RELEASE_TAG_PREFIX,
  isAllowedUpdateFeedUrl,
  isRestrictedNetworkHost,
  isValidVersion,
  type AllowedUpdateFeedOptions,
};
export const MANIFEST_FILE = "manifest.json";
export const SIGNATURE_FILE = "manifest.json.sig";
export const APP_MANIFEST_FILE = "app-manifest.json";
export const APP_SIGNATURE_FILE = "app-manifest.json.sig";
export const CHANGELOG_FILE = "changelog.json";
export const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;

// LingerX release update key. The private half lives in GitHub Actions secrets.
export const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAWLMTyNYGKXGTauGyWI58wfECwYhrEOjtce9CHEbKh/0=
-----END PUBLIC KEY-----`;

const VERSION = VERSION_PATTERN;
const SHA256 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const TOOL_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const CLI_CONTRACT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RUNTIME_PACKAGE = /^@simplexai\/localmodels-python-[a-z0-9]+-[a-z0-9]+$/;
const SAFE_ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_HASH_ID = /^(?:sha256:)?[A-Za-z0-9._-]{1,128}$/;
const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const SAFE_RECORD_KEY = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !FORBIDDEN_OBJECT_KEYS.has(value), {
    message: "Forbidden manifest key",
  });
const SAFE_PACKAGE_FILE = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/)
  .refine((value) => value !== "." && value !== "..", {
    message: "Package file must be a bare filename",
  });
const SAFE_NATIVE_DEPS_HASH = z
  .string()
  .regex(SAFE_HASH_ID, "Native deps hash contains unsafe characters")
  .refine((value) => !value.includes(".."), {
    message: "Native deps hash must not contain traversal segments",
  });
const ED25519_SIG_BASE64_RE = /^[A-Za-z0-9+/]{85}[AQgw](?:==)?$/;
const HTTPS_URL = z
  .string()
  .url()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (
          parsed.protocol === "https:" && !parsed.username && !parsed.password
        );
      } catch {
        return false;
      }
    },
    {
      message: "URL must use https without embedded credentials",
    },
  );
// Safe feed-relative bundle path (e.g. `bundles/web/web-abc123.tar.zst`) so a
// single Ed25519-signed manifest stays verifiable across any HTTPS CDN, mirror,
// or local/LAN test feed host without re-signing.
const RELATIVE_BUNDLE_PATH = z
  .string()
  .regex(
    /^bundles\/[A-Za-z0-9._/-]+$/,
    "Relative bundle path must stay under bundles/",
  )
  .refine(
    (value) =>
      !value.includes("..") && !value.includes("//") && !value.endsWith("/"),
    { message: "Relative bundle path must be normalized and traversal-free" },
  );
const RELATIVE_RELEASE_DOWNLOAD_PATH = z
  .string()
  .regex(
    /^download\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/,
    "Relative release download path must be download/<tag>/<file>",
  )
  .refine(
    (value) =>
      !value.includes("..") && !value.includes("//") && !value.endsWith("/"),
    {
      message:
        "Relative release download path must be normalized and traversal-free",
    },
  );
const ARTIFACT_URL = z.union([HTTPS_URL, RELATIVE_BUNDLE_PATH]);

export function isSafeReleaseDownloadPath(candidate: string): boolean {
  return RELATIVE_RELEASE_DOWNLOAD_PATH.safeParse(candidate).success;
}

const updatePackage = z.object({
  // A bare file name; when `url` is omitted, the package comes from the
  // manifest's own `v<version>` release. When `url` is present, it is a safe
  // feed-relative `download/<tag>/<file>` path (e.g. `packs-v<version>`).
  file: SAFE_PACKAGE_FILE,
  url: RELATIVE_RELEASE_DOWNLOAD_PATH.optional(),
  sha256: z.string().regex(SHA256),
  size: z.number().int().positive(),
});
export type UpdatePackage = z.infer<typeof updatePackage>;

const updateManifestComponentTarget = z.object({
  url: z.string().min(1).max(512),
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(SHA256),
  format: z.string().optional(),
});

const updateManifestComponent = z.object({
  id: z.string().min(1).max(128),
  targets: z.record(SAFE_RECORD_KEY, updateManifestComponentTarget).optional(),
});

const updateManifest = z.object({
  schema: z.literal(2),
  version: z.string().regex(VERSION),
  // Keyed by `${platform}-${arch}` (e.g. darwin-arm64) or
  // `${platform}-${arch}-archive` (e.g. win32-x64-archive).
  packages: z.record(SAFE_RECORD_KEY, updatePackage),
  // Optional Wave 2B/Plan A modular components catalog; `core` may advertise
  // cross-tag `.tar.zst` archives hosted under `packs-v<version>` while
  // `packages` stays on `v<version>` for legacy v0.5.0-v0.8.0 auto-updaters.
  components: z.array(updateManifestComponent).optional(),
  // Optional compatibility metadata for zero-interrupt shell restart gating.
  // When `requiresCleanRestart` is true or protocol/backend floor is unmet,
  // Updater fails closed and waits for active tasks instead of detaching.
  requiresCleanRestart: z.boolean().optional(),
  minCompatibleBridgeProtocol: z.number().int().nonnegative().optional(),
  minCompatibleBackendVersion: z.string().regex(VERSION).optional(),
});
export type UpdateManifest = z.infer<typeof updateManifest>;

// ---------------------------------------------------------------------------
// Schema 3: V2 Dual-Track App Bundle + Shell Update Manifest
// ---------------------------------------------------------------------------

export const UPDATE_CHANNELS = ["stable", "beta", "canary"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

export const DESKTOP_RELEASE_CHANNELS = ["stable", "daily", "latest"] as const;
export type DesktopReleaseChannel = (typeof DESKTOP_RELEASE_CHANNELS)[number];

export const CONFIGURED_UPDATE_CHANNELS = [
  "stable",
  "daily",
  "latest",
  "beta",
  "canary",
] as const;
export type ConfiguredUpdateChannel =
  (typeof CONFIGURED_UPDATE_CHANNELS)[number];

export function resolveDesktopReleaseChannel(
  channel: string | undefined,
): DesktopReleaseChannel {
  switch (channel) {
    case "daily":
    case "beta":
      return "daily";
    case "latest":
    case "canary":
      return "latest";
    default:
      return "stable";
  }
}

export function resolveBundleUpdateChannel(
  channel: string | undefined,
): UpdateChannel {
  switch (channel) {
    case "beta":
    case "daily":
      return "beta";
    case "canary":
    case "latest":
      return "canary";
    default:
      return "stable";
  }
}

export const PLATFORM_TARGETS = [
  "darwin-arm64",
  "win32-x64",
  "linux-x64",
] as const;
export type PlatformTarget = (typeof PLATFORM_TARGETS)[number];

export const BUNDLE_IDS = ["web", "backend", "node-native-deps"] as const;
export type BundleId = (typeof BUNDLE_IDS)[number];

export const LOCALMODELS_BUNDLE_IDS = [
  "localmodels",
  "localmodels-python",
] as const;
export type LocalmodelsBundleId = (typeof LOCALMODELS_BUNDLE_IDS)[number];

export const ALL_BUNDLE_IDS = [
  ...BUNDLE_IDS,
  ...LOCALMODELS_BUNDLE_IDS,
] as const;
export type AllBundleId = (typeof ALL_BUNDLE_IDS)[number];

const deltaPatchRef = z.object({
  fromSha256: z.string().regex(SHA256),
  fromArtifactId: z.string().regex(SAFE_ARTIFACT_ID),
  algorithm: z.literal("zstd-patch"),
  url: ARTIFACT_URL,
  mirrors: z.array(ARTIFACT_URL).optional(),
  sha256: z.string().regex(SHA256),
  size: z.number().int().positive(),
});
export type DeltaPatchRef = z.infer<typeof deltaPatchRef>;

const artifactRef = z.object({
  artifactId: z.string().regex(SAFE_ARTIFACT_ID),
  format: z.enum(["tar.zst", "tar.gz", "exe"]),
  url: ARTIFACT_URL,
  mirrors: z.array(ARTIFACT_URL).optional(),
  sha256: z.string().regex(SHA256),
  size: z.number().int().positive(),
  signed: z.enum(["developer-id", "authenticode", "none"]).optional(),
  deltas: z.array(deltaPatchRef).optional(),
});
export type ArtifactRef = z.infer<typeof artifactRef>;

const noarchBundleEntry = z.object({
  arch: z.literal("noarch"),
  originAppVersion: z.string().regex(VERSION),
  inputHash: z.string().regex(SHA256),
  nativeDepsHash: SAFE_NATIVE_DEPS_HASH.optional(),
  artifact: artifactRef,
});
export type NoarchBundleEntry = z.infer<typeof noarchBundleEntry>;

const platformBundleEntry = z.object({
  arch: z.literal("per-target"),
  originAppVersion: z.string().regex(VERSION),
  inputHash: z.string().regex(SHA256),
  nativeDepsHash: SAFE_NATIVE_DEPS_HASH.optional(),
  targets: z.record(SAFE_RECORD_KEY, artifactRef),
});
export type PlatformBundleEntry = z.infer<typeof platformBundleEntry>;

const localmodelsArtifactRef = artifactRef.extend({
  url: HTTPS_URL,
  mirrors: z.array(HTTPS_URL).optional(),
  version: z.string().regex(TOOL_VERSION),
  sourceCommit: z.string().regex(HEX40),
  manifestSha256: z.string().regex(SHA256),
  cliContract: z.string().regex(CLI_CONTRACT).optional(),
  runtimeVersions: z.record(z.string().min(1), z.string().min(1)).optional(),
  runtimeBaselines: z.record(z.string().min(1), z.string().min(1)).optional(),
});
export type LocalmodelsArtifactRef = z.infer<typeof localmodelsArtifactRef>;

const localmodelsPythonArtifactRef = artifactRef.extend({
  url: HTTPS_URL,
  mirrors: z.array(HTTPS_URL).optional(),
  package: z.string().regex(RUNTIME_PACKAGE),
  version: z.string().regex(TOOL_VERSION),
  manifestSha256: z.string().regex(SHA256),
  python: z
    .string()
    .min(1)
    .refine(
      (value) =>
        !value.includes("\\\\") &&
        !value.includes("\\0") &&
        !value.startsWith("/") &&
        !/^[A-Za-z]:/.test(value) &&
        value
          .split("/")
          .every((part) => part !== "" && part !== "." && part !== ".."),
      { message: "Python executable path must be a safe relative path" },
    ),
});
export type LocalmodelsPythonArtifactRef = z.infer<
  typeof localmodelsPythonArtifactRef
>;

const localmodelsBundleEntry = z.object({
  arch: z.literal("per-target"),
  originAppVersion: z.string().regex(VERSION),
  inputHash: z.string().regex(SHA256),
  version: z.string().regex(TOOL_VERSION),
  cliContract: z.string().regex(CLI_CONTRACT).optional(),
  targets: z.record(z.string(), localmodelsArtifactRef),
});
export type LocalmodelsBundleEntry = z.infer<typeof localmodelsBundleEntry>;

const localmodelsPythonBundleEntry = z.object({
  arch: z.literal("per-target"),
  originAppVersion: z.string().regex(VERSION),
  inputHash: z.string().regex(SHA256),
  targets: z.record(z.string(), localmodelsPythonArtifactRef),
});
export type LocalmodelsPythonBundleEntry = z.infer<
  typeof localmodelsPythonBundleEntry
>;

const compatIndexEntry = z.object({
  maxShellVersion: z.string().regex(VERSION),
  appVersion: z.string().regex(VERSION),
  manifestUrl: HTTPS_URL,
  signatureUrl: HTTPS_URL,
});
export type CompatIndexEntry = z.infer<typeof compatIndexEntry>;

const shellPackageV3 = z.object({
  file: SAFE_PACKAGE_FILE,
  url: HTTPS_URL,
  mirrors: z.array(HTTPS_URL).optional(),
  sha256: z.string().regex(SHA256),
  size: z.number().int().positive(),
});
export type ShellPackageV3 = z.infer<typeof shellPackageV3>;

const appManifestV3 = z.object({
  schema: z.literal(3),
  channel: z.enum(UPDATE_CHANNELS),
  releaseId: z.string().min(1).max(128),
  appVersion: z.string().regex(VERSION),
  publishedAt: z.string().min(1),
  releaseNotesUrl: HTTPS_URL.optional(),
  rollout: z.object({
    percent: z.number().int().min(0).max(100),
    urgent: z.boolean().optional(),
  }),
  compat: z.object({
    minShellVersion: z.string().regex(VERSION),
    maxShellVersion: z.string().regex(VERSION).optional(),
    minNativeDepsHash: SAFE_NATIVE_DEPS_HASH,
    runnerGatewayProtocol: z.number().int().positive(),
    dbSchemaEpoch: z.number().int().nonnegative(),
    rollbackSafe: z.boolean(),
  }),
  compatIndex: z.array(compatIndexEntry).optional(),
  shell: z
    .object({
      version: z.string().regex(VERSION),
      packages: z.record(SAFE_RECORD_KEY, shellPackageV3),
      requiresCleanRestart: z.boolean().optional(),
      minCompatibleBridgeProtocol: z.number().int().nonnegative().optional(),
      minCompatibleBackendVersion: z.string().regex(VERSION).optional(),
    })
    .optional(),
  bundles: z.object({
    web: noarchBundleEntry,
    backend: platformBundleEntry,
    "node-native-deps": platformBundleEntry,
    localmodels: localmodelsBundleEntry.optional(),
    "localmodels-python": localmodelsPythonBundleEntry.optional(),
  }),
});
export type AppManifestV3 = z.infer<typeof appManifestV3>;

export type VerifiedManifest =
  | { readonly kind: "v2"; readonly manifest: UpdateManifest }
  | { readonly kind: "v3"; readonly manifest: AppManifestV3 };

export type ShellCompatibility =
  | { readonly status: "compatible" }
  | {
      readonly status: "compat-fallback";
      readonly minShellVersion: string;
      readonly fallback: CompatIndexEntry;
    }
  | {
      readonly status: "shell-upgrade-required";
      readonly minShellVersion: string;
    };

export class ManifestError extends Error {}

export interface FeedUrls {
  readonly manifest: URL;
  readonly signature: URL;
}

const releases = (feed: string): string =>
  feed.endsWith("/") ? feed : `${feed}/`;

export function feedUrls(feed: string): FeedUrls {
  const latest = new URL("latest/download/", releases(feed));
  return {
    manifest: new URL(MANIFEST_FILE, latest),
    signature: new URL(SIGNATURE_FILE, latest),
  };
}

/**
 * Resolves Desktop Shell (Schema 2) manifest URLs for a release channel:
 * - `latest`: `<feed>/latest/download/manifest.json` (every published `v*`)
 * - `daily` / `stable` on GitHub Releases: `<feed>/download/desktop-channel-<ch>/manifest.json`
 * - `daily` / `stable` on custom CDN feeds: `<feed>/channels/<ch>/manifest.json`
 */
export function desktopFeedUrls(
  feed: string,
  channel: DesktopReleaseChannel,
): FeedUrls {
  if (channel === "latest") {
    return feedUrls(feed);
  }
  const base = releases(feed);
  const parsed = new URL(base);
  const isGithubReleases =
    parsed.hostname === "github.com" && /\/releases\/?$/.test(parsed.pathname);
  const channelDir = isGithubReleases
    ? new URL(`download/desktop-channel-${channel}/`, base)
    : new URL(`channels/${channel}/`, base);
  return {
    manifest: new URL(MANIFEST_FILE, channelDir),
    signature: new URL(SIGNATURE_FILE, channelDir),
  };
}

/**
 * Validates an optional HTTPS mirror prefix used to proxy GitHub release
 * downloads. Rejects credentials, non-HTTPS protocols, and private/loopback
 * hosts.
 */
export function isValidUpdateMirrorUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return false;
    }
    return !isRestrictedNetworkHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Rewrites a `github.com` release URL through an optional HTTPS mirror prefix
 * (`https://mirror.example.com/https://github.com/...`). Non-GitHub URLs and
 * invalid mirrors are returned unchanged; Ed25519 signature and SHA-256 checks
 * always remain enforced regardless of mirror.
 */
export function applyUpdateMirrorUrl(
  targetUrl: URL,
  mirrorUrl: string | undefined,
): URL {
  const trimmed = mirrorUrl?.trim();
  if (!trimmed || !isValidUpdateMirrorUrl(trimmed)) return targetUrl;
  if (targetUrl.hostname.toLowerCase() !== "github.com") return targetUrl;
  const prefix = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  return new URL(`${prefix}${targetUrl.toString()}`);
}

function resolveChannelFeedBase(
  feed: string,
  channel: UpdateChannel,
): {
  readonly base: string;
  readonly isGithubReleases: boolean;
  readonly channelDir: URL;
} {
  const base = releases(feed);
  const url = new URL(base);
  const isGithubReleases =
    url.hostname === "github.com" && /\/releases\/?$/.test(url.pathname);
  const channelDir = isGithubReleases
    ? channel === "stable"
      ? new URL("latest/download/", base)
      : new URL(`download/channel-${channel}/`, base)
    : new URL(`channels/${channel}/`, base);
  return { base, isGithubReleases, channelDir };
}

/**
 * Resolves channel-scoped V2 App Bundle feed URLs.
 * Supports both CDN layouts (`https://cdn.example.com/linger` -> `channels/<ch>/app-manifest.json`)
 * and GitHub Releases (`https://github.com/org/repo/releases`: `stable` uses
 * native `latest/download/app-manifest.json`, while `beta`/`canary` use
 * `download/channel-<ch>/app-manifest.json`).
 */
export function channelFeedUrls(
  feed: string,
  channel: UpdateChannel,
): FeedUrls {
  const { channelDir } = resolveChannelFeedBase(feed, channel);
  return {
    manifest: new URL(APP_MANIFEST_FILE, channelDir),
    signature: new URL(APP_SIGNATURE_FILE, channelDir),
  };
}

/**
 * Resolves ordered candidate URLs for the structured bilingual `changelog.json`
 * feed: channel-scoped feed first, then the latest desktop release / feed root.
 */
export function changelogFeedUrls(
  feed: string,
  channel: UpdateChannel,
): readonly URL[] {
  const { base, isGithubReleases, channelDir } = resolveChannelFeedBase(
    feed,
    channel,
  );
  const primary = new URL(CHANGELOG_FILE, channelDir);
  const fallback = isGithubReleases
    ? new URL(`latest/download/${CHANGELOG_FILE}`, base)
    : new URL(CHANGELOG_FILE, base);
  return primary.toString() === fallback.toString()
    ? [primary]
    : [primary, fallback];
}

export function packageUrl(feed: string, version: string, file: string): URL {
  return new URL(
    `download/${RELEASE_TAG_PREFIX}${version}/${file}`,
    releases(feed),
  );
}

/**
 * Resolves a Schema 2 `UpdatePackage` download URL against `feed`.
 * Uses `pkg.url` (e.g. `download/packs-v0.9.0/...`) when explicitly provided
 * and validated, otherwise defaults to `download/v<version>/<pkg.file>`.
 */
export function resolvePackageUrl(
  feed: string,
  version: string,
  pkg: UpdatePackage,
): URL {
  if (pkg.url) {
    if (!isSafeReleaseDownloadPath(pkg.url)) {
      throw new ManifestError(
        "Package URL must be a safe download/<tag>/<file> path",
      );
    }
    return new URL(pkg.url, releases(feed));
  }
  return packageUrl(feed, version, pkg.file);
}

/**
 * Resolves a Schema 3 artifact URL against `feed`. Absolute `https://` URLs are
 * kept verbatim; relative `bundles/...` paths resolve under the feed root.
 */
export function resolveArtifactUrl(feed: string, candidate: string): URL {
  if (/^https:\/\//i.test(candidate)) {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) {
      throw new ManifestError("Artifact URL must not contain credentials");
    }
    return parsed;
  }
  if (
    candidate.startsWith("/") ||
    candidate.includes("..") ||
    candidate.includes("\\") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)
  ) {
    throw new ManifestError("Artifact URL must be https or feed-relative");
  }
  return new URL(candidate, releases(feed));
}

// The release's page, where a person downloads the package themselves.
export function releasePageUrl(feed: string, version: string): string {
  return new URL(
    `tag/${RELEASE_TAG_PREFIX}${version}`,
    releases(feed),
  ).toString();
}

function decodeCanonicalEd25519Signature(signature: string): Buffer {
  const trimmed = signature.trim();
  if (!ED25519_SIG_BASE64_RE.test(trimmed)) {
    throw new ManifestError("Update signature does not match");
  }
  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.length !== 64) {
    throw new ManifestError("Update signature does not match");
  }
  const canonical = decoded.toString("base64");
  if (trimmed !== canonical && trimmed !== canonical.replace(/=+$/, "")) {
    throw new ManifestError("Update signature does not match");
  }
  return decoded;
}

function assertNoForbiddenJsonKeys(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenJsonKeys(item);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new ManifestError("Update manifest is invalid");
    }
    assertNoForbiddenJsonKeys(obj[key]);
  }
}

function verifySignatureAndParseJson(
  bytes: Buffer,
  signature: string,
  publicKey: string,
): unknown {
  const sigBytes = decodeCanonicalEd25519Signature(signature);
  let valid: boolean;
  try {
    valid = verify(null, bytes, createPublicKey(publicKey), sigBytes);
  } catch {
    valid = false;
  }
  if (!valid) throw new ManifestError("Update signature does not match");
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new ManifestError("Update manifest is not JSON");
  }
  assertNoForbiddenJsonKeys(parsed);
  return parsed;
}

// Returns the manifest only when the signature matches the built-in key.
export function verifyManifest(
  bytes: Buffer,
  signature: string,
  publicKey: string = UPDATE_PUBLIC_KEY,
): UpdateManifest {
  const json = verifySignatureAndParseJson(bytes, signature, publicKey);
  const parsed = updateManifest.safeParse(json);
  if (!parsed.success) throw new ManifestError("Update manifest is invalid");
  return parsed.data;
}

export function verifyAppManifestV3(
  bytes: Buffer,
  signature: string,
  publicKey: string = UPDATE_PUBLIC_KEY,
): AppManifestV3 {
  const json = verifySignatureAndParseJson(bytes, signature, publicKey);
  const parsed = appManifestV3.safeParse(json);
  if (!parsed.success) {
    throw new ManifestError("App bundle manifest is invalid");
  }
  return parsed.data;
}

export function verifyAnyManifest(
  bytes: Buffer,
  signature: string,
  publicKey: string = UPDATE_PUBLIC_KEY,
): VerifiedManifest {
  const json = verifySignatureAndParseJson(bytes, signature, publicKey);
  const schema =
    json && typeof json === "object"
      ? (json as { schema?: unknown }).schema
      : undefined;
  if (schema === 3) {
    const parsed = appManifestV3.safeParse(json);
    if (!parsed.success) {
      throw new ManifestError("App bundle manifest is invalid");
    }
    return { kind: "v3", manifest: parsed.data };
  }
  const parsed = updateManifest.safeParse(json);
  if (!parsed.success) throw new ManifestError("Update manifest is invalid");
  return { kind: "v2", manifest: parsed.data };
}

/**
 * Deterministic 0..99 rollout bucketing based on a stable local installId.
 */
export function rolloutBucketFor(installId: string): number {
  const digest = createHash("sha256").update(installId).digest();
  // Use first 4 bytes unsigned integer mod 100 for uniform distribution.
  return digest.readUInt32BE(0) % 100;
}

export function isInRolloutBucket(
  installId: string,
  percent: number,
  urgent = false,
): boolean {
  if (urgent) return true;
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  return rolloutBucketFor(installId) < percent;
}

/**
 * Checks whether `shellVersion` satisfies `manifest.compat.minShellVersion`.
 * When the installed shell is too old, searches `compatIndex` for the highest
 * compatible fallback app version so older shells still receive security fixes.
 */
export function evaluateShellCompatibility(
  manifest: AppManifestV3,
  shellVersion: string,
): ShellCompatibility {
  const { minShellVersion, maxShellVersion } = manifest.compat;
  const meetsMin = compareVersions(shellVersion, minShellVersion) >= 0;
  const meetsMax =
    maxShellVersion === undefined ||
    compareVersions(shellVersion, maxShellVersion) <= 0;
  if (meetsMin && meetsMax) {
    return { status: "compatible" };
  }

  const candidates = (manifest.compatIndex ?? [])
    .filter(
      (entry) => compareVersions(shellVersion, entry.maxShellVersion) <= 0,
    )
    .sort((a, b) => compareVersions(b.appVersion, a.appVersion));

  if (candidates[0]) {
    return {
      status: "compat-fallback",
      minShellVersion,
      fallback: candidates[0],
    };
  }
  return { status: "shell-upgrade-required", minShellVersion };
}

function compareNumericSegments(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }
  return Number(a) - Number(b);
}

// Positive when a is newer than b, by semantic version precedence: x.y.z
// numerically, then a prerelease (0.17.0-rc.1) before its release.
export function compareVersions(a: string, b: string): number {
  const [coreA, preA] = splitVersion(a);
  const [coreB, preB] = splitVersion(b);
  const pa = coreA.split(".");
  const pb = coreB.split(".");
  for (let i = 0; i < 3; i++) {
    const diff = compareNumericSegments(pa[i] ?? "0", pb[i] ?? "0");
    if (diff !== 0) return diff;
  }
  if (preA === undefined || preB === undefined)
    return preA === preB ? 0 : preA === undefined ? 1 : -1;
  const ia = preA.split(".");
  const ib = preB.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    const x = ia[i];
    const y = ib[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return compareNumericSegments(x, y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const splitVersion = (version: string): [string, string | undefined] => {
  const dash = version.indexOf("-");
  return dash < 0
    ? [version, undefined]
    : [version.slice(0, dash), version.slice(dash + 1)];
};

export function packageFor(
  manifest: UpdateManifest,
  platform: string,
  arch: string,
): UpdatePackage | undefined {
  const key = `${platform}-${arch}`;
  return Object.hasOwn(manifest.packages, key)
    ? manifest.packages[key]
    : undefined;
}

export function archivePackageFor(
  manifest: UpdateManifest,
  platform: string,
  arch: string,
): UpdatePackage | undefined {
  const key = `${platform}-${arch}-archive`;
  return Object.hasOwn(manifest.packages, key)
    ? manifest.packages[key]
    : undefined;
}

export function shellPackageFor(
  shell: NonNullable<AppManifestV3["shell"]>,
  platform: string,
  arch: string,
): ShellPackageV3 | undefined {
  return shell.packages[`${platform}-${arch}`];
}

export function shellArchivePackageFor(
  shell: NonNullable<AppManifestV3["shell"]>,
  platform: string,
  arch: string,
): ShellPackageV3 | undefined {
  return shell.packages[`${platform}-${arch}-archive`];
}
