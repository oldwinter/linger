const STRICT_HTTPS_AUTHORITY_PREFIX = /^https:\/\/[^/\\?#]+/iu;
const STRICT_HTTPS_AUTHORITY_AT = /^https:\/\/[^/?#]*@/iu;

export interface NormalizedSecretFinding {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly rule: string;
  readonly severity: string;
  readonly masked_location: string;
}

export interface NormalizedPageRedaction {
  readonly kind: string;
  readonly count: number;
  readonly description: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Returns true if the input contains ASCII C0 (0x00-0x1F) or DEL/C1
 * (0x7F-0x9F) control characters that WHATWG URL parsers silently strip or
 * that can corrupt headers and rendered text.
 */
export function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a hosted Companion Public Garden `public_url` before rendering it
 * into an anchor `href`, code element, or clipboard payload.
 *
 * Accepts strictly explicit double-slash `https://` URLs with a non-empty host,
 * no control characters, no backslashes, and no credentials or `@` in the
 * authority section. Rejects WHATWG non-double-slash / triple-slash forms such
 * as `https:evil.example`, `https:/evil.example`, `https:///evil.example`, and
 * `https:///@evil.example`, as well as non-string values.
 */
export function sanitizeCompanionPublicUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  if (hasControlCharacters(rawUrl)) return null;
  if (rawUrl.includes("\\")) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (!STRICT_HTTPS_AUTHORITY_PREFIX.test(trimmed)) return null;
  if (STRICT_HTTPS_AUTHORITY_AT.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.origin === "null") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Returns true when the server supplied a non-empty or non-string URL value
 * that failed sanitization, so callers can display an explicit blocked notice
 * while staying silent for legitimately omitted (`undefined`/`null`/`""`) URLs.
 */
export function isRejectedUrlInput(
  rawUrl: unknown,
  sanitized: string | null,
): boolean {
  if (sanitized !== null) return false;
  if (rawUrl === undefined || rawUrl === null) return false;
  if (typeof rawUrl === "string") {
    return rawUrl.trim().length > 0 || hasControlCharacters(rawUrl);
  }
  return true;
}

function coerceDisplayString(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return fallback;
}

function readSafeNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

/**
 * Defensively normalizes HTTP 422 secret-scan `findings` arrays from Wiki or
 * Companion endpoints so null entries, non-object elements, or non-string
 * fields (numbers, nested objects, null) never crash React during render.
 */
export function normalizeSecretFindings(
  raw: unknown,
): readonly NormalizedSecretFinding[] {
  if (!Array.isArray(raw)) return [];
  const normalized: NormalizedSecretFinding[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const file = typeof entry.file === "string" ? entry.file : "";
    const rule = coerceDisplayString(entry.rule, "").trim() || "unknown_rule";
    const severity = coerceDisplayString(entry.severity, "").trim() || "high";
    const maskedLocation =
      coerceDisplayString(entry.masked_location, "").trim() ||
      file ||
      "redacted";
    normalized.push({
      column: readSafeNonNegativeInt(entry.column),
      file,
      line: readSafeNonNegativeInt(entry.line),
      masked_location: maskedLocation,
      rule,
      severity,
    });
  }
  return normalized;
}

/**
 * Defensively normalizes HTTP 200 Public Garden preview `redactions` arrays so
 * null items or non-string `kind`/`description` values never throw `TypeError`
 * or leak raw objects as React children.
 */
export function normalizePageRedactions(
  raw: unknown,
): readonly NormalizedPageRedaction[] {
  if (!Array.isArray(raw)) return [];
  const normalized: NormalizedPageRedaction[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const kind = coerceDisplayString(entry.kind, "").trim();
    const description = coerceDisplayString(entry.description, "").trim();
    if (!kind && !description) continue;
    normalized.push({
      count: readSafeNonNegativeInt(entry.count),
      description,
      kind,
    });
  }
  return normalized;
}
