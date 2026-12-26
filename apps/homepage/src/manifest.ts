// Release manifest verification, SHA256SUMS integrity checking, and flat
// `/latest.json` construction for LingerX one-line installers and homepage.
//
// Uses Web Crypto API (`Ed25519` + `SHA-256`) so the exact same module runs
// unmodified in Cloudflare Workers and Node.js 26+ Vitest tests.

export const DEFAULT_GITHUB_REPO = "oldwinter/linger";

// Matches DefaultPublicKeyPEM in apps/web-installer/internal/manifest/manifest.go
// and UPDATE_PUBLIC_KEY in apps/desktop/src/main/update-manifest.ts.
export const DEFAULT_PUBLIC_KEY_SPKI_BASE64 =
  "MCowBQYDK2VwAyEAWLMTyNYGKXGTauGyWI58wfECwYhrEOjtce9CHEbKh/0=";

export const DEFAULT_PUBLIC_KEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  DEFAULT_PUBLIC_KEY_SPKI_BASE64,
  "-----END PUBLIC KEY-----",
].join("\n");

export const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
export const MAX_SIGNATURE_BYTES = 64 * 1024;
export const MAX_CHECKSUMS_BYTES = 256 * 1024;

export const DEFAULT_UPSTREAM_MAX_RETRIES = 1;
export const DEFAULT_UPSTREAM_RETRY_DELAY_MS = 250;

// Strict release tag pattern preventing path traversal or query injection.
export const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const ED25519_SIG_BASE64_RE = /^[A-Za-z0-9+/]{85}[AQgw](?:==)?$/;

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ManifestPackageV2 {
  file: string;
  sha256: string;
  size: number;
}

export interface ManifestV2 {
  schema: 2;
  version: string;
  packages: Record<string, ManifestPackageV2>;
}

export interface LatestReleasePayload {
  version: string;
  tag: string;
  release_url: string;
  public_key_sha256: string;
  macos_aarch64_file: string;
  macos_aarch64_url: string;
  macos_aarch64_sha256: string;
  macos_aarch64_size: number;
  linux_x86_64_file: string;
  linux_x86_64_url: string;
  linux_x86_64_sha256: string;
  linux_x86_64_size: number;
  windows_x86_64_file: string;
  windows_x86_64_url: string;
  windows_x86_64_sha256: string;
  windows_x86_64_size: number;
  direct_macos_dmg_file?: string;
  direct_macos_dmg_url?: string;
  direct_macos_dmg_sha256?: string;
  direct_macos_dmg_size?: number;
  direct_windows_setup_file?: string;
  direct_windows_setup_url?: string;
  direct_windows_setup_sha256?: string;
  direct_windows_setup_size?: number;
  direct_android_apk_file?: string;
  direct_android_apk_url?: string;
  direct_android_apk_sha256?: string;
  direct_android_apk_size?: number;
}

export interface VerifiedReleaseSnapshot {
  tag: string;
  version: string;
  publicKeySha256: string;
  manifestBytes: Uint8Array;
  manifestText: string;
  signatureText: string;
  sha256SumsText: string;
  latest: LatestReleasePayload;
  latestJson: string;
}

export class ManifestVerificationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ManifestVerificationError";
    this.code = code;
  }
}

export interface UpstreamRetryOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function isRetryableUpstreamStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore body cancel errors on synthetic or already-closed responses.
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Retry transient upstream transport failures and HTTP 429/5xx responses at
// most once; non-retryable 4xx responses and downstream Ed25519 signature
// failures are never retried or bypassed.
export async function fetchUpstreamWithRetry(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init?: RequestInit,
  options: UpstreamRetryOptions = {},
): Promise<Response> {
  const maxRetries = Math.max(
    0,
    options.maxRetries ?? DEFAULT_UPSTREAM_MAX_RETRIES,
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? DEFAULT_UPSTREAM_RETRY_DELAY_MS,
  );
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchImpl(input, init);
      if (
        !isRetryableUpstreamStatus(response.status) ||
        attempt === maxRetries
      ) {
        return response;
      }
      await cancelResponseBody(response);
    } catch (error) {
      if (attempt === maxRetries) {
        throw error;
      }
    }
    if (retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
  }

  throw new ManifestVerificationError(
    "upstream_http_error",
    "Upstream request failed without a response",
  );
}

export function isValidReleaseTag(tag: string): boolean {
  return (
    RELEASE_TAG_RE.test(tag) &&
    !tag.includes("..") &&
    !tag.includes("/") &&
    !tag.includes("\\")
  );
}

export function parseReleaseTagFromLocation(
  locationHeader: string | null,
  repo = DEFAULT_GITHUB_REPO,
): string {
  if (!locationHeader) {
    throw new ManifestVerificationError(
      "missing_location",
      "Upstream releases/latest response did not include a Location header",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(locationHeader, "https://github.com");
  } catch {
    throw new ManifestVerificationError(
      "invalid_location",
      "Upstream Location header is not a valid URL",
    );
  }
  const expectedPrefix = `/${repo}/releases/tag/`;
  if (
    parsed.hostname.toLowerCase() !== "github.com" ||
    !parsed.pathname.startsWith(expectedPrefix)
  ) {
    throw new ManifestVerificationError(
      "unexpected_location",
      `Upstream Location path did not match ${expectedPrefix}`,
    );
  }
  const tag = parsed.pathname.slice(expectedPrefix.length).replace(/\/+$/, "");
  if (!isValidReleaseTag(tag)) {
    throw new ManifestVerificationError(
      "invalid_tag",
      `Resolved release tag is invalid: ${tag}`,
    );
  }
  return tag;
}

export function decodeBase64(input: string): Uint8Array {
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function extractSpkiBase64FromPem(keyInput: string): string {
  const trimmed = keyInput.trim();
  if (!trimmed.includes("BEGIN PUBLIC KEY")) {
    return trimmed.replace(/\s+/g, "");
  }
  return trimmed
    .replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
}

export function decodeEd25519SpkiKey(keyInput: string): Uint8Array {
  const b64 = extractSpkiBase64FromPem(keyInput);
  let der: Uint8Array;
  try {
    der = decodeBase64(b64);
  } catch {
    throw new ManifestVerificationError(
      "invalid_public_key",
      "Failed to base64-decode Ed25519 SPKI public key",
    );
  }
  if (der.length !== 44) {
    throw new ManifestVerificationError(
      "invalid_public_key",
      `Expected 44-byte Ed25519 SPKI key, got ${der.length} bytes`,
    );
  }
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i += 1) {
    if (der[i] !== ED25519_SPKI_PREFIX[i]) {
      throw new ManifestVerificationError(
        "invalid_public_key",
        "SPKI prefix does not match Ed25519 OID",
      );
    }
  }
  return der;
}

export function decodeCanonicalEd25519Signature(signature: string): Uint8Array {
  const trimmed = signature.trim();
  if (!ED25519_SIG_BASE64_RE.test(trimmed)) {
    throw new ManifestVerificationError(
      "invalid_signature",
      "Signature is not canonical Ed25519 base64",
    );
  }
  const padded = trimmed.endsWith("==") ? trimmed : `${trimmed}==`;
  let decoded: Uint8Array;
  try {
    decoded = decodeBase64(padded);
  } catch {
    throw new ManifestVerificationError(
      "invalid_signature",
      "Failed to base64-decode Ed25519 signature",
    );
  }
  if (decoded.length !== 64) {
    throw new ManifestVerificationError(
      "invalid_signature",
      "Ed25519 signature must be 64 bytes",
    );
  }
  const canonical = encodeBase64(decoded);
  if (trimmed !== canonical && trimmed !== canonical.replace(/=+$/, "")) {
    throw new ManifestVerificationError(
      "invalid_signature",
      "Signature encoding is not canonical",
    );
  }
  return decoded;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function computePublicKeyFingerprint(
  keyInput = DEFAULT_PUBLIC_KEY_SPKI_BASE64,
): Promise<string> {
  const spkiDer = decodeEd25519SpkiKey(keyInput);
  // Matches PublicKeyFingerprint in apps/web-installer/internal/manifest/manifest.go
  // which hashes the raw 32-byte Ed25519 public key.
  return sha256Hex(spkiDer.subarray(ED25519_SPKI_PREFIX.length));
}

export async function verifyEd25519Signature(
  rawManifestBytes: Uint8Array,
  signatureText: string,
  publicKeyInput = DEFAULT_PUBLIC_KEY_SPKI_BASE64,
): Promise<string> {
  if (
    rawManifestBytes.byteLength === 0 ||
    rawManifestBytes.byteLength > MAX_MANIFEST_BYTES
  ) {
    throw new ManifestVerificationError(
      "manifest_size",
      "Manifest payload is empty or exceeds size limit",
    );
  }
  if (signatureText.length > MAX_SIGNATURE_BYTES) {
    throw new ManifestVerificationError(
      "signature_size",
      "Signature payload exceeds size limit",
    );
  }
  const spkiDer = decodeEd25519SpkiKey(publicKeyInput);
  const sigBytes = decodeCanonicalEd25519Signature(signatureText);

  const keyCopy = new Uint8Array(spkiDer.byteLength);
  keyCopy.set(spkiDer);
  const sigCopy = new Uint8Array(sigBytes.byteLength);
  sigCopy.set(sigBytes);
  const payloadCopy = new Uint8Array(rawManifestBytes.byteLength);
  payloadCopy.set(rawManifestBytes);

  const cryptoKey = await crypto.subtle.importKey(
    "spki",
    keyCopy,
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "Ed25519",
    cryptoKey,
    sigCopy,
    payloadCopy,
  );
  if (!valid) {
    throw new ManifestVerificationError(
      "invalid_signature",
      "Ed25519 signature verification failed",
    );
  }
  return sha256Hex(spkiDer.subarray(ED25519_SPKI_PREFIX.length));
}

function assertNoForbiddenKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenKeys(item);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new ManifestVerificationError(
          "forbidden_key",
          `Manifest contains forbidden key ${key}`,
        );
      }
      assertNoForbiddenKeys((value as Record<string, unknown>)[key]);
    }
  }
}

export function parseAndValidateManifestV2(
  manifestText: string,
  expectedTag?: string,
): ManifestV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText);
  } catch {
    throw new ManifestVerificationError(
      "invalid_json",
      "Manifest is not valid JSON",
    );
  }
  assertNoForbiddenKeys(parsed);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ManifestVerificationError(
      "invalid_manifest",
      "Manifest root must be a JSON object",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== 2) {
    throw new ManifestVerificationError(
      "unsupported_schema",
      `Expected manifest schema 2, got ${String(obj.schema)}`,
    );
  }
  if (typeof obj.version !== "string" || !SEMVER_RE.test(obj.version)) {
    throw new ManifestVerificationError(
      "invalid_version",
      `Invalid manifest version: ${String(obj.version)}`,
    );
  }
  if (expectedTag && expectedTag !== `v${obj.version}`) {
    throw new ManifestVerificationError(
      "version_mismatch",
      `Manifest version v${obj.version} does not match expected tag ${expectedTag}`,
    );
  }
  if (
    obj.packages === null ||
    typeof obj.packages !== "object" ||
    Array.isArray(obj.packages)
  ) {
    throw new ManifestVerificationError(
      "invalid_manifest",
      "Manifest packages must be an object",
    );
  }
  const rawPackages = obj.packages as Record<string, unknown>;
  const packages: Record<string, ManifestPackageV2> = Object.create(null);
  for (const [key, entry] of Object.entries(rawPackages)) {
    if (!key || key.length > 128 || FORBIDDEN_KEYS.has(key)) {
      throw new ManifestVerificationError(
        "invalid_manifest",
        `Invalid package key: ${key}`,
      );
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ManifestVerificationError(
        "invalid_manifest",
        `Package ${key} must be an object`,
      );
    }
    const pkg = entry as Record<string, unknown>;
    if (
      typeof pkg.file !== "string" ||
      !SAFE_FILENAME_RE.test(pkg.file) ||
      pkg.file === "." ||
      pkg.file === ".."
    ) {
      throw new ManifestVerificationError(
        "invalid_manifest",
        `Unsafe package filename for ${key}`,
      );
    }
    if (typeof pkg.sha256 !== "string" || !SHA256_RE.test(pkg.sha256)) {
      throw new ManifestVerificationError(
        "invalid_manifest",
        `Invalid sha256 for ${key}`,
      );
    }
    if (
      typeof pkg.size !== "number" ||
      !Number.isSafeInteger(pkg.size) ||
      pkg.size <= 0
    ) {
      throw new ManifestVerificationError(
        "invalid_manifest",
        `Invalid size for ${key}`,
      );
    }
    packages[key] = {
      file: pkg.file,
      sha256: pkg.sha256,
      size: pkg.size,
    };
  }
  return {
    schema: 2,
    version: obj.version,
    packages,
  };
}

export function parseSha256Sums(text: string): Map<string, string> {
  if (text.length > MAX_CHECKSUMS_BYTES) {
    throw new ManifestVerificationError(
      "checksums_size",
      "SHA256SUMS.txt exceeds size limit",
    );
  }
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?([^\s/\\]+)$/.exec(line);
    if (!match) {
      throw new ManifestVerificationError(
        "invalid_checksums",
        `Malformed SHA256SUMS.txt line: ${line}`,
      );
    }
    const digest = match[1]!.toLowerCase();
    const file = match[2]!;
    if (!SAFE_FILENAME_RE.test(file) || file === "." || file === "..") {
      throw new ManifestVerificationError(
        "invalid_checksums",
        `Unsafe filename in SHA256SUMS.txt: ${file}`,
      );
    }
    const existing = map.get(file);
    if (existing !== undefined && existing !== digest) {
      throw new ManifestVerificationError(
        "conflicting_checksums",
        `Conflicting checksums for ${file}`,
      );
    }
    map.set(file, digest);
  }
  return map;
}

export function buildGitHubAssetUrl(
  repo: string,
  tag: string,
  file: string,
): string {
  return `https://github.com/${repo}/releases/download/${tag}/${file}`;
}

export function formatFlatLatestJson(payload: LatestReleasePayload): string {
  // Emit a strictly single-level JSON object (primitive scalars only, zero
  // nested objects or arrays) so POSIX `sh` installers can parse fields cleanly
  // with `sed`/`tr` without `jq`, while staying standard RFC 8259 JSON.
  const flat: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    if (value !== null && typeof value === "object") {
      throw new ManifestVerificationError(
        "nested_latest_json",
        `Flat /latest.json key "${key}" must be a primitive scalar`,
      );
    }
    flat[key] = value as string | number | boolean | null;
  }
  return `${JSON.stringify(flat, null, 2)}\n`;
}

export async function verifyAndBuildReleaseSnapshot(params: {
  tag: string;
  manifestBytes: Uint8Array;
  signatureText: string;
  sha256SumsText: string;
  repo?: string;
  publicKeyInput?: string;
}): Promise<VerifiedReleaseSnapshot> {
  const repo = params.repo ?? DEFAULT_GITHUB_REPO;
  if (!isValidReleaseTag(params.tag)) {
    throw new ManifestVerificationError(
      "invalid_tag",
      `Invalid release tag: ${params.tag}`,
    );
  }

  // 1. Mandatory Ed25519 verification over the exact raw manifest bytes.
  const publicKeySha256 = await verifyEd25519Signature(
    params.manifestBytes,
    params.signatureText,
    params.publicKeyInput ?? DEFAULT_PUBLIC_KEY_SPKI_BASE64,
  );

  // 2. Parse and validate the signed manifest schema and version parity.
  const manifestText = new TextDecoder().decode(params.manifestBytes);
  const manifest = parseAndValidateManifestV2(manifestText, params.tag);
  const manifestDigest = await sha256Hex(params.manifestBytes);

  // 3. Parse SHA256SUMS.txt and verify consistency against the signed manifest.
  const sums = parseSha256Sums(params.sha256SumsText);
  const listedManifestDigest = sums.get("manifest.json");
  if (
    listedManifestDigest !== undefined &&
    listedManifestDigest !== manifestDigest
  ) {
    throw new ManifestVerificationError(
      "checksum_mismatch",
      "SHA256SUMS.txt manifest.json digest does not match verified manifest",
    );
  }
  for (const [key, pkg] of Object.entries(manifest.packages)) {
    const listedPkgDigest = sums.get(pkg.file);
    if (listedPkgDigest !== undefined && listedPkgDigest !== pkg.sha256) {
      throw new ManifestVerificationError(
        "checksum_mismatch",
        `SHA256SUMS.txt digest mismatch for ${key} (${pkg.file})`,
      );
    }
  }

  const macosPkg = manifest.packages["darwin-arm64"];
  const linuxPkg = manifest.packages["linux-x64"];
  const winArchivePkg = manifest.packages["win32-x64-archive"];
  const winSetupPkg = manifest.packages["win32-x64"];

  if (!macosPkg || !linuxPkg || !winArchivePkg) {
    throw new ManifestVerificationError(
      "missing_target",
      "Verified manifest is missing one or more required desktop targets",
    );
  }

  const dmgFile = `LingerX-${manifest.version}-macos-arm64.dmg`;
  const apkFile = `LingerX-${manifest.version}-android-arm64.apk`;
  const dmgSha = sums.get(dmgFile);
  const apkSha = sums.get(apkFile);

  const latest: LatestReleasePayload = {
    version: manifest.version,
    tag: params.tag,
    release_url: `https://github.com/${repo}/releases/tag/${params.tag}`,
    public_key_sha256: publicKeySha256,
    macos_aarch64_file: macosPkg.file,
    macos_aarch64_url: buildGitHubAssetUrl(repo, params.tag, macosPkg.file),
    macos_aarch64_sha256: macosPkg.sha256,
    macos_aarch64_size: macosPkg.size,
    linux_x86_64_file: linuxPkg.file,
    linux_x86_64_url: buildGitHubAssetUrl(repo, params.tag, linuxPkg.file),
    linux_x86_64_sha256: linuxPkg.sha256,
    linux_x86_64_size: linuxPkg.size,
    windows_x86_64_file: winArchivePkg.file,
    windows_x86_64_url: buildGitHubAssetUrl(
      repo,
      params.tag,
      winArchivePkg.file,
    ),
    windows_x86_64_sha256: winArchivePkg.sha256,
    windows_x86_64_size: winArchivePkg.size,
  };

  if (dmgSha) {
    latest.direct_macos_dmg_file = dmgFile;
    latest.direct_macos_dmg_url = buildGitHubAssetUrl(
      repo,
      params.tag,
      dmgFile,
    );
    latest.direct_macos_dmg_sha256 = dmgSha;
  }
  if (winSetupPkg) {
    latest.direct_windows_setup_file = winSetupPkg.file;
    latest.direct_windows_setup_url = buildGitHubAssetUrl(
      repo,
      params.tag,
      winSetupPkg.file,
    );
    latest.direct_windows_setup_sha256 = winSetupPkg.sha256;
    latest.direct_windows_setup_size = winSetupPkg.size;
  }
  if (apkSha) {
    latest.direct_android_apk_file = apkFile;
    latest.direct_android_apk_url = buildGitHubAssetUrl(
      repo,
      params.tag,
      apkFile,
    );
    latest.direct_android_apk_sha256 = apkSha;
  }

  return {
    tag: params.tag,
    version: manifest.version,
    publicKeySha256,
    manifestBytes: params.manifestBytes,
    manifestText,
    signatureText: `${params.signatureText.trim()}\n`,
    sha256SumsText: params.sha256SumsText,
    latest,
    latestJson: formatFlatLatestJson(latest),
  };
}
