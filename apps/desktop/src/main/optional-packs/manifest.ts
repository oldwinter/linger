import { createHash, createPublicKey, verify } from "node:crypto";
import path from "node:path";

import { orderByRegion, type Region } from "@linger/service-kit";

import type {
  OptionalPackArchiveFormat,
  OptionalPackDownloadPlan,
  OptionalPackId,
} from "../../shared/optional-packs-api.js";
import {
  applyUpdateMirrorUrl,
  DEFAULT_FEED_URL,
  UPDATE_PUBLIC_KEY,
} from "../update-manifest.js";
import {
  CUA_MACOS_TEAM_ID,
  isOptionalPackId,
  OPTIONAL_PACK_DEFINITIONS,
} from "./profile.js";

/**
 * Per-target artifact entry inside `components[].targets`, matching
 * `apps/web-installer/docs/components-manifest-contract.md` (PR #974).
 */
export interface ComponentTargetSpec {
  readonly url: string;
  readonly mirrors?: readonly string[];
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly format?: string;
  readonly extractTo?: string;
}

/**
 * Modular component entry in `components[]`, 100% compatible with Wave 3
 * (`apps/web-installer/internal/manifest/manifest.go`).
 */
export interface ComponentManifestEntry {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly mode: "simple" | "expert";
  readonly required: boolean;
  readonly defaultSelected?: boolean;
  readonly target?: string;
  readonly format?: string;
  readonly url?: string;
  readonly mirrors?: readonly string[];
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly extractTo?: string;
  readonly targets?: Readonly<Record<string, ComponentTargetSpec>>;
}

export interface VerifiedComponentsManifest {
  readonly schema: number;
  readonly version: string;
  readonly channel: string;
  readonly manifestSha256: string;
  readonly ed25519Verified: boolean;
  readonly publicKeyFingerprint?: string;
  readonly components: readonly ComponentManifestEntry[];
}

export interface ResolvedOptionalPackArtifact {
  readonly id: OptionalPackId;
  readonly label: string;
  readonly description: string;
  readonly mode: "simple" | "expert";
  readonly required: boolean;
  readonly defaultSelected: boolean;
  readonly version: string;
  readonly target: string;
  readonly format: OptionalPackArchiveFormat;
  readonly url: string;
  readonly mirrors: readonly string[];
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly extractTo: string;
  readonly ed25519Verified: boolean;
  readonly publicKeyFingerprint?: string;
}

const SAFE_COMPONENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REL_ARTIFACT_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const ED25519_SIG_RE = /^[A-Za-z0-9+/]{85}[AQgw](?:==)?$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_MANIFEST_BYTES = 1024 * 1024;

function assertNoForbiddenKeys(node: unknown): void {
  if (Array.isArray(node)) {
    for (const child of node) assertNoForbiddenKeys(child);
    return;
  }
  if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Manifest contains forbidden key "${key}"`);
      }
      assertNoForbiddenKeys(value);
    }
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1"
  );
}

export function validateSafeExtractPath(raw?: string): string {
  const trimmed = (raw ?? ".").trim();
  if (!trimmed || trimmed === ".") return ".";
  if (
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new Error(`Unsafe component extractTo path: "${raw}"`);
  }
  const normalized = path.posix.normalize(trimmed);
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === "" || part === "..")
  ) {
    throw new Error(`Unsafe component extractTo path: "${raw}"`);
  }
  return normalized;
}

export function validateArtifactUrl(
  raw: string,
  allowLoopback = false,
): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Component artifact URL must not be empty");
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      throw new Error("Component URL must not embed credentials");
    }
    if (parsed.protocol === "https:") return parsed.href;
    if (
      parsed.protocol === "http:" &&
      allowLoopback &&
      isLoopbackHostname(parsed.hostname)
    ) {
      return parsed.href;
    }
    throw new Error(`Disallowed component artifact URL: "${raw}"`);
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    !REL_ARTIFACT_PATH_RE.test(trimmed)
  ) {
    throw new Error(`Unsafe relative component URL: "${raw}"`);
  }
  return trimmed;
}

export function resolveArtifactUrl(
  feedBase: string,
  candidate: string,
  allowLoopback = false,
): string {
  const validated = validateArtifactUrl(candidate, allowLoopback);
  if (/^https?:\/\//i.test(validated)) return validated;
  const normalizedBase = feedBase.endsWith("/") ? feedBase : `${feedBase}/`;
  const resolved = new URL(validated, normalizedBase);
  return validateArtifactUrl(resolved.href, allowLoopback);
}

export function inferArchiveFormat(
  rawUrl: string,
  declared?: string,
): OptionalPackArchiveFormat {
  const candidate = (
    declared?.trim() ||
    rawUrl.split(/[?#]/, 1)[0] ||
    ""
  ).toLowerCase();
  if (candidate === "tar.zst" || candidate.endsWith(".tar.zst")) {
    return "tar.zst";
  }
  if (
    candidate === "tar.gz" ||
    candidate.endsWith(".tar.gz") ||
    candidate.endsWith(".tgz")
  ) {
    return "tar.gz";
  }
  throw new Error(`Unsupported optional pack archive format: "${candidate}"`);
}

function validatePayloadFields(
  id: string,
  payload: ComponentTargetSpec,
  allowLoopback: boolean,
): void {
  validateArtifactUrl(payload.url, allowLoopback);
  for (const mirror of payload.mirrors ?? []) {
    validateArtifactUrl(mirror, allowLoopback);
  }
  if (!Number.isSafeInteger(payload.sizeBytes) || payload.sizeBytes <= 0) {
    throw new Error(`Component "${id}" requires positive integer sizeBytes`);
  }
  if (!SHA256_RE.test(payload.sha256)) {
    throw new Error(`Component "${id}" has invalid lowercase sha256`);
  }
  if (payload.extractTo !== undefined) {
    validateSafeExtractPath(payload.extractTo);
  }
}

export function validateComponentsContract(
  components: readonly ComponentManifestEntry[],
  options: { allowLoopback?: boolean } = {},
): void {
  const allowLoopback = options.allowLoopback ?? false;
  const seen = new Set<string>();
  for (const comp of components) {
    if (!SAFE_COMPONENT_ID_RE.test(comp.id)) {
      throw new Error(`Invalid component id "${comp.id}"`);
    }
    const dedupKey = `${comp.id}@${comp.target ?? ""}`;
    if (seen.has(dedupKey)) {
      throw new Error(`Duplicate component entry "${dedupKey}"`);
    }
    seen.add(dedupKey);
    if (!comp.label?.trim()) {
      throw new Error(`Component "${comp.id}" requires non-empty label`);
    }
    if (comp.mode !== "simple" && comp.mode !== "expert") {
      throw new Error(
        `Component "${comp.id}" has invalid mode "${String(comp.mode)}"`,
      );
    }
    if (typeof comp.required !== "boolean") {
      throw new Error(`Component "${comp.id}" requires boolean required field`);
    }
    if (comp.extractTo !== undefined) {
      validateSafeExtractPath(comp.extractTo);
    }
    if (comp.targets && Object.keys(comp.targets).length > 0) {
      for (const [targetKey, targetSpec] of Object.entries(comp.targets)) {
        if (!targetKey || targetKey.length > 64) {
          throw new Error(`Invalid target key "${targetKey}" on "${comp.id}"`);
        }
        validatePayloadFields(comp.id, targetSpec, allowLoopback);
      }
      continue;
    }
    validatePayloadFields(
      comp.id,
      {
        url: comp.url ?? "",
        mirrors: comp.mirrors,
        sizeBytes: comp.sizeBytes ?? 0,
        sha256: comp.sha256 ?? "",
        format: comp.format,
        extractTo: comp.extractTo,
      },
      allowLoopback,
    );
  }
}

function decodeCanonicalEd25519Signature(signature: string): Buffer {
  const trimmed = signature.trim();
  if (!ED25519_SIG_RE.test(trimmed)) {
    throw new Error("Optional pack manifest signature format is invalid");
  }
  const padded = trimmed.endsWith("==") ? trimmed : `${trimmed}==`;
  const decoded = Buffer.from(padded, "base64");
  if (decoded.length !== 64) {
    throw new Error("Optional pack manifest signature length is invalid");
  }
  const canonical = decoded.toString("base64");
  if (trimmed !== canonical && trimmed !== canonical.replace(/=+$/, "")) {
    throw new Error("Optional pack manifest signature is non-canonical");
  }
  return decoded;
}

export function publicKeyFingerprint(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem);
  const spki = key.export({ type: "spki", format: "der" });
  const rawPubKey = spki.subarray(spki.length - 32);
  return createHash("sha256").update(rawPubKey).digest("hex");
}

export function verifySignedComponentsManifest(
  rawBytes: Buffer,
  signature: string,
  options: {
    publicKeyPem?: string;
    allowLoopback?: boolean;
  } = {},
): VerifiedComponentsManifest {
  if (rawBytes.length === 0 || rawBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error("Optional pack manifest payload is empty or too large");
  }
  const pem = (options.publicKeyPem ?? UPDATE_PUBLIC_KEY).trim();
  const sigBytes = decodeCanonicalEd25519Signature(signature);
  const ok = verify(null, rawBytes, createPublicKey(pem), sigBytes);
  if (!ok) {
    throw new Error("Ed25519 manifest signature verification failed");
  }
  const parsed: unknown = JSON.parse(rawBytes.toString("utf8"));
  assertNoForbiddenKeys(parsed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Optional pack manifest root must be a JSON object");
  }
  const root = parsed as Record<string, unknown>;
  const schema = typeof root.schema === "number" ? root.schema : 1;
  const version =
    typeof root.appVersion === "string"
      ? root.appVersion
      : typeof root.version === "string"
        ? root.version
        : "0.0.0";
  const channel = typeof root.channel === "string" ? root.channel : "stable";
  const components = Array.isArray(root.components)
    ? (root.components as ComponentManifestEntry[])
    : [];
  validateComponentsContract(components, {
    allowLoopback: options.allowLoopback,
  });
  return {
    schema,
    version,
    channel,
    manifestSha256: createHash("sha256").update(rawBytes).digest("hex"),
    ed25519Verified: true,
    publicKeyFingerprint: publicKeyFingerprint(pem),
    components,
  };
}

export function resolveOptionalPacksFromManifest(
  manifest: VerifiedComponentsManifest,
  target: string,
  options: {
    feedBase?: string;
    allowLoopback?: boolean;
    mirrorUrl?: string;
  } = {},
): Map<OptionalPackId, ResolvedOptionalPackArtifact> {
  const feedBase = options.feedBase ?? `${DEFAULT_FEED_URL}/`;
  const allowLoopback = options.allowLoopback ?? false;
  const mirrorUrl = options.mirrorUrl?.trim() || undefined;
  const resolved = new Map<OptionalPackId, ResolvedOptionalPackArtifact>();
  for (const spec of manifest.components) {
    if (!isOptionalPackId(spec.id)) continue;
    if (spec.target && spec.target !== "noarch" && spec.target !== target) {
      continue;
    }
    const targetPayload = spec.targets
      ? (spec.targets[target] ?? spec.targets.noarch)
      : {
          url: spec.url ?? "",
          mirrors: spec.mirrors,
          sizeBytes: spec.sizeBytes ?? 0,
          sha256: spec.sha256 ?? "",
          format: spec.format,
          extractTo: spec.extractTo,
        };
    if (!targetPayload) continue;
    const canonicalUrl = resolveArtifactUrl(
      feedBase,
      targetPayload.url,
      allowLoopback,
    );
    const resolvedMirrors = (targetPayload.mirrors ?? []).map(
      (mirrorCandidate) =>
        resolveArtifactUrl(feedBase, mirrorCandidate, allowLoopback),
    );
    let url = canonicalUrl;
    const mirrors = [...resolvedMirrors];
    if (mirrorUrl) {
      const mirrored = applyUpdateMirrorUrl(
        new URL(canonicalUrl),
        mirrorUrl,
      ).href;
      if (mirrored !== canonicalUrl) {
        url = mirrored;
        if (!mirrors.includes(canonicalUrl)) {
          mirrors.unshift(canonicalUrl);
        }
      }
    }
    const extractTo = validateSafeExtractPath(
      targetPayload.extractTo ??
        spec.extractTo ??
        OPTIONAL_PACK_DEFINITIONS[spec.id].extractTo,
    );
    const format = inferArchiveFormat(url, targetPayload.format ?? spec.format);
    resolved.set(spec.id, {
      id: spec.id,
      label: spec.label,
      description:
        spec.description ?? OPTIONAL_PACK_DEFINITIONS[spec.id].description,
      mode: spec.mode,
      required: spec.required,
      defaultSelected: spec.defaultSelected ?? spec.required,
      version: manifest.version,
      target,
      format,
      url,
      mirrors,
      sizeBytes: targetPayload.sizeBytes,
      sha256: targetPayload.sha256,
      extractTo,
      ed25519Verified: manifest.ed25519Verified,
      publicKeyFingerprint: manifest.publicKeyFingerprint,
    });
  }
  return resolved;
}

export function hostOfUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return "";
  }
}

export function buildDownloadPlan(
  artifact: ResolvedOptionalPackArtifact,
  options: { region?: Region } = {},
): OptionalPackDownloadPlan {
  const ordered = orderByRegion(options.region ?? "global", [
    artifact.url,
    ...artifact.mirrors,
  ]);
  const primaryUrl = ordered[0] ?? artifact.url;
  const mirrorUrls = ordered.slice(1);
  const mirrorDomains = [...new Set(mirrorUrls.map(hostOfUrl).filter(Boolean))];
  const requiresCodesign =
    artifact.id === "computer-use" && artifact.target.startsWith("darwin-");
  return {
    packId: artifact.id,
    label: artifact.label,
    description: artifact.description,
    mode: artifact.mode,
    required: artifact.required,
    version: artifact.version,
    target: artifact.target,
    primaryDomain: hostOfUrl(primaryUrl),
    primaryUrl,
    mirrorDomains,
    mirrorUrls,
    sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256,
    format: artifact.format,
    extractTo: artifact.extractTo,
    ed25519Verified: artifact.ed25519Verified,
    publicKeyFingerprint: artifact.publicKeyFingerprint,
    requiresCodesignVerification: requiresCodesign,
    ...(requiresCodesign ? { codesignTeamId: CUA_MACOS_TEAM_ID } : {}),
  };
}
