// Isomorphic helpers: no `node:` or sibling relative imports, so both the Web
// app and direct Node type-stripping callers can load this entry.

export const REQUEST_ID_HEADER = "x-request-id";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export interface RequestLogEvent {
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs: number;
}

/** Keeps a caller-supplied request id when it is safe to log and correlate. */
export function acceptRequestId(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** A plain object or class instance; arrays and null are rejected. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface ErrorWithCode extends Error {
  code?: string;
}

/** An Error carrying a string `code`, optionally matching `code`. */
export const isNodeError = (
  error: unknown,
  code?: string,
): error is ErrorWithCode =>
  error instanceof Error &&
  typeof (error as ErrorWithCode).code === "string" &&
  (code === undefined || (error as ErrorWithCode).code === code);

/** Returns `value` when it is an Error, otherwise wraps it so it can be thrown. */
export const asError = (value: unknown): Error =>
  value instanceof Error
    ? value
    : new Error(typeof value === "string" ? value : "Unknown error", {
        cause: value,
      });

/** Human-readable message for an untyped thrown value. */
export const errorMessage = (value: unknown): string =>
  value instanceof Error ? value.message : String(value);

/** Display text for an untyped value: structured values serialize as JSON. */
export const displayText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.href;
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
};

/** Resolves after `ms`; rejects with `signal.reason` when aborted. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** URL text of a fetch() input captured by a test double. */
export function requestUrlText(input: string | URL | Request): string;
export function requestUrlText(input: undefined): undefined;
export function requestUrlText(
  input: string | URL | Request | undefined,
): string | undefined;
export function requestUrlText(
  input: string | URL | Request | undefined,
): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** String body of a fetch() init captured by a test double. */
export const requestBodyText = (body: unknown): string => {
  if (typeof body !== "string") {
    throw new TypeError("Expected a string request body");
  }
  return body;
};

/** Where a download source serves from: a mainland-China mirror, or anywhere else. */
export type Region = "cn" | "global";

// Hosts that mirror public downloads inside mainland China.
const chinaMirrorDomains = ["npmmirror.com", "aliyun.com", "goproxy.cn"];

/** The region of a download source's host; an unparsable URL counts as global. */
export function sourceRegion(source: string | URL): Region {
  let host: string;
  try {
    host = new URL(source).hostname;
  } catch {
    return "global";
  }
  return chinaMirrorDomains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  )
    ? "cn"
    : "global";
}

/**
 * Sources of the same bytes with those in `region` first. Each region keeps
 * its listed order, and no source is dropped.
 */
export function orderByRegion<T extends string | URL>(
  region: Region,
  sources: readonly T[],
): T[] {
  return [
    ...sources.filter((source) => sourceRegion(source) === region),
    ...sources.filter((source) => sourceRegion(source) !== region),
  ];
}

// Win32 reserves these DOS device and console names regardless of extension or
// letter case, including superscript digits (COM¹-COM³, LPT¹-LPT³) and ASCII
// spaces immediately preceding the first dot or end of the segment.
const WINDOWS_RESERVED_NAME =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/iu;

/**
 * Reports whether a single path segment names a Windows reserved device (such
 * as `CON`, `nul.txt`, `COM¹`, or `CONIN$`), ignoring letter case and ASCII
 * spaces before the first dot or end of the segment.
 */
export function isWindowsReservedName(segment: string): boolean {
  return WINDOWS_RESERVED_NAME.test(segment);
}

const STRICT_HTTPS_AUTHORITY_PREFIX = /^https:\/\/[^/?#@\\]+/iu;
const STRICT_HTTPS_AUTHORITY_AT = /^https:\/\/[^/?#]*@/iu;

function hasUrlControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

// Restrict user-facing authorization links to strict double-slash external
// HTTPS DNS names with no control characters, backslashes, or authority credentials.
// URL normalizes alternate IPv4 forms. This is not a server-side network policy.
export function authorizationLink(
  value?: unknown,
  currentHost?: string,
): URL | undefined {
  if (typeof value !== "string") return;
  if (hasUrlControlCharacters(value)) return;
  if (value.includes("\\")) return;
  const trimmed = value.trim();
  if (!trimmed) return;
  if (!STRICT_HTTPS_AUTHORITY_PREFIX.test(trimmed)) return;
  if (STRICT_HTTPS_AUTHORITY_AT.test(trimmed)) return;
  if (!URL.canParse(trimmed)) return;
  const url = new URL(trimmed);
  const host = url.hostname.replace(/\.+$/u, "");
  const normalizedCurrentHost =
    typeof currentHost === "string"
      ? currentHost.replace(/\.+$/u, "").toLowerCase()
      : undefined;
  if (
    url.protocol === "https:" &&
    url.hostname.length > 0 &&
    !url.username &&
    !url.password &&
    url.origin !== "null" &&
    host !== normalizedCurrentHost &&
    /^[a-z0-9.-]+\.[a-z][a-z0-9-]+$/u.test(host) &&
    !/\.(?:local|localhost|internal|localdomain)$/u.test(host)
  )
    return url;
}

export type OmlxDescriptorProviderClassification =
  | { readonly kind: "omlx" }
  | { readonly kind: "non_chat_provider"; readonly provider: string }
  | { readonly kind: "invalid" };

const NON_SPACE_PROVIDER_WHITESPACE_RE = /[^\S ]/u;

function hasDisallowedProviderChars(value: string): boolean {
  if (NON_SPACE_PROVIDER_WHITESPACE_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0xfeff) {
      return true;
    }
  }
  return false;
}

function isLocalMlxChatProvider(normalized: string): boolean {
  if (
    normalized === "omlx" ||
    normalized === "mlx" ||
    normalized === "mlx-lm" ||
    normalized === "mlx_lm" ||
    normalized.startsWith("omlx-") ||
    normalized.startsWith("localmodels-lib-omlx")
  ) {
    return true;
  }
  if (normalized === "localmodels-lib-mlx") {
    return true;
  }
  if (normalized.startsWith("localmodels-lib-mlx-")) {
    return (
      !normalized.startsWith("localmodels-lib-mlx-audio") &&
      !normalized.startsWith("localmodels-lib-mlx-video")
    );
  }
  return false;
}

/**
 * Classifies the `provider` field of a v1 `omlx-runtime.json` descriptor.
 * Reserves the legacy oMLX default strictly for an omitted (`undefined`)
 * `provider` field; accepts `"omlx"` and `"mlx"` local chat variants while
 * rejecting explicit empty or whitespace-only strings, `null`, non-strings,
 * and control characters.
 */
export function classifyOmlxDescriptorProvider(
  rawProvider: unknown,
): OmlxDescriptorProviderClassification {
  if (rawProvider === undefined) {
    return { kind: "omlx" };
  }
  if (
    typeof rawProvider !== "string" ||
    hasDisallowedProviderChars(rawProvider)
  ) {
    return { kind: "invalid" };
  }
  const trimmed = rawProvider.trim();
  if (trimmed.length === 0) {
    return { kind: "invalid" };
  }
  const normalized = trimmed.toLowerCase();
  if (isLocalMlxChatProvider(normalized)) {
    return { kind: "omlx" };
  }
  return { kind: "non_chat_provider", provider: normalized };
}
