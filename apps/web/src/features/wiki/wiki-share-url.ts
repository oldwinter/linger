import type { components } from "@linger/wire-contracts/teamhub-public/types";

type WikiGardenPublishApprovalItem =
  components["schemas"]["WikiGardenPublishApprovalItem"];
type WikiGardenSnapshotSummary =
  components["schemas"]["WikiGardenSnapshotSummary"];

const SINGLE_LEADING_SLASH_PATTERN = /^\/(?!\/|\\)/u;
const HTTPS_USERINFO_PATTERN = /^https:\/\/[^/?#]*@/iu;
const SYNTHETIC_PARSE_ORIGIN = "https://linger.invalid";

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function parseHttpOrigin(candidate: string | undefined): string | null {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || hasControlCharacters(candidate)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin !== "null" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function readWindowOrigin(): string | undefined {
  if (typeof window === "undefined") return undefined;
  return window.location?.origin;
}

/**
 * Validates a Public Garden snapshot `share_path` before rendering it into an
 * anchor `href` or copyable URL. Accepts only:
 * - a same-origin single-slash relative path without backslashes or control
 *   characters that resolves to the same origin, or
 * - a credential-free `https:` URL without backslashes or control characters.
 */
export function sanitizeWikiSharePath(
  raw: unknown,
  origin?: string,
): string | null {
  if (typeof raw !== "string") return null;
  if (hasControlCharacters(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\\")) return null;

  if (trimmed.startsWith("/")) {
    if (!SINGLE_LEADING_SLASH_PATTERN.test(trimmed)) return null;
    const baseOrigin =
      parseHttpOrigin(origin) ??
      parseHttpOrigin(readWindowOrigin()) ??
      SYNTHETIC_PARSE_ORIGIN;
    try {
      const parsed = new URL(trimmed, baseOrigin);
      if (parsed.origin !== baseOrigin || !parsed.pathname.startsWith("/")) {
        return null;
      }
      const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      return SINGLE_LEADING_SLASH_PATTERN.test(normalized) ? normalized : null;
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      HTTPS_USERINFO_PATTERN.test(trimmed)
    ) {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Builds an absolute copyable Public Garden share URL from a validated
 * `share_path`, returning `null` whenever the path or explicit origin is unsafe.
 */
export function buildAbsoluteShareUrl(
  sharePath: unknown,
  origin?: string,
): string | null {
  const safePath = sanitizeWikiSharePath(sharePath, origin);
  if (!safePath) return null;
  if (safePath.startsWith("https://")) return safePath;

  const hasExplicitOrigin = origin !== undefined;
  const resolvedOrigin = hasExplicitOrigin
    ? parseHttpOrigin(origin)
    : parseHttpOrigin(readWindowOrigin());
  if (!resolvedOrigin) {
    return hasExplicitOrigin ? null : safePath;
  }
  try {
    const resolved = new URL(safePath, resolvedOrigin);
    if (
      resolved.origin !== resolvedOrigin ||
      !resolved.pathname.startsWith("/")
    ) {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Defensively normalizes `garden-publish-approvals` entries so malformed items
 * or missing optional fields (such as `collection`) fail closed instead of
 * throwing during render.
 */
export function normalizeWikiGardenPublishApprovals(
  items: unknown,
): readonly WikiGardenPublishApprovalItem[] {
  if (!Array.isArray(items)) return [];
  const normalized: WikiGardenPublishApprovalItem[] = [];
  const seenKeys = new Set<string>();
  for (const entry of items) {
    if (!isRecord(entry)) continue;
    const pageKey = readString(entry.page_key);
    if (!pageKey.trim() || seenKeys.has(pageKey)) continue;
    seenKeys.add(pageKey);
    normalized.push({
      allowlisted: entry.allowlisted === true,
      collection: readString(entry.collection),
      document_id: readString(entry.document_id),
      eligible: entry.eligible === true,
      frontmatter_publish: entry.frontmatter_publish === true,
      page_key: pageKey,
      publish_approved: entry.publish_approved === true,
      slug: readString(entry.slug),
      title: readString(entry.title),
      updated_at: readString(entry.updated_at),
    });
  }
  return normalized;
}

/**
 * Defensively normalizes `garden-snapshots` list entries so null or malformed
 * elements never crash the snapshots section.
 */
export function normalizeWikiGardenSnapshots(
  items: unknown,
): readonly WikiGardenSnapshotSummary[] {
  if (!Array.isArray(items)) return [];
  const normalized: WikiGardenSnapshotSummary[] = [];
  const seenIds = new Set<string>();
  for (const entry of items) {
    if (!isRecord(entry)) continue;
    const id = readString(entry.id);
    if (!id.trim() || seenIds.has(id)) continue;
    seenIds.add(id);
    normalized.push({
      created_at: readString(entry.created_at),
      description: readString(entry.description),
      guide_enabled: entry.guide_enabled === true,
      id,
      page_count:
        typeof entry.page_count === "number" &&
        Number.isFinite(entry.page_count)
          ? entry.page_count
          : 0,
      revoked: entry.revoked === true,
      share_path:
        typeof entry.share_path === "string" ? entry.share_path : undefined,
      title: readString(entry.title),
      wiki_revision_id: readString(entry.wiki_revision_id),
    });
  }
  return normalized;
}
