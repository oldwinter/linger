export type PreviewLoadErrorKind =
  | "network"
  | "dns"
  | "certificate"
  | "timeout"
  | "unknown";

export interface PreviewLoadError {
  code?: number | null;
  description?: string | null;
  kind: PreviewLoadErrorKind;
  url?: string | null;
}

const NET_ERROR_CODE_RE = /^(?:net::)?ERR_[A-Z0-9_]+$/;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Parses an explicit `http:`/`https:` preview URL, rejecting non-strings,
 * control characters, embedded credentials, and non-HTTP(S) schemes.
 */
export function parseSafePreviewUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || hasControlChars(value)) {
    return undefined;
  }
  const input = value.trim();
  if (!input || !/^https?:\/\//i.test(input)) {
    return undefined;
  }
  try {
    const url = new URL(input);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password ||
      hasControlChars(url.href)
    ) {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

export function safePreviewUrl(value: unknown): string | undefined {
  return parseSafePreviewUrl(value)?.href;
}

export function normalizePreviewUrl(value: string): string {
  if (hasControlChars(value)) {
    throw new Error("Not an HTTP(S) URL without credentials.");
  }
  const input = value.trim();
  if (!input || input.startsWith("//")) {
    throw new Error("Not an HTTP(S) URL without credentials.");
  }
  const candidate = /^[a-z][a-z\d+.-]*:/i.test(input)
    ? input
    : `https://${input}`;
  const safe = safePreviewUrl(candidate);
  if (!safe) {
    throw new Error("Not an HTTP(S) URL without credentials.");
  }
  return safe;
}

export function previewHost(value: unknown): string | undefined {
  return parseSafePreviewUrl(value)?.host || undefined;
}

export function formatPreviewErrorCode(
  error: Pick<PreviewLoadError, "description"> | null | undefined,
): string | undefined {
  if (!error || typeof error.description !== "string") {
    return undefined;
  }
  const trimmed = error.description.trim();
  if (NET_ERROR_CODE_RE.test(trimmed)) {
    return trimmed.replace(/^net::/, "");
  }
  return undefined;
}
