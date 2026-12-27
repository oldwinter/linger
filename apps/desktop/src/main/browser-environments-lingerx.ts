// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
// Clean-room LingerX Electron partition manager for multi-environment isolated
// preview containers and zero-permission single-domain manual cookie import.
//
// Dual-layer isolation boundary:
// - Go-managed Chromium (native_browser.go) launches per-env Chromium processes
//   with --use-mock-keychain (macOS) / --password-store=basic (Linux) and
//   Flight Mode network fencing.
// - Electron PreviewViews isolate storage via dedicated persistent partitions
//   (`persist:linger-preview-env-<id>`), minimal permissions, and
//   `checkDesktopSessionUrl` request guards. The Electron main process MUST NOT
//   set global --use-mock-keychain (which would break the existing safeStorage
//   credential vault), never probes safeStorage passively, never reads system
//   browsers, never executes /usr/bin/security, and requests no extra TCC.

import type { CookiesSetDetails, Session } from "electron";

// Previews in the built-in default environment keep their legacy partition name
// so existing user sign-ins survive upgrade with zero migration.
export const DEFAULT_BROWSER_ENV_ID = "default";
export const PREVIEW_PARTITION = "persist:linger-preview";
export const PREVIEW_ENV_PARTITION_PREFIX = "persist:linger-preview-env-";

export const BROWSER_ENV_COLORS = [
  "blue",
  "green",
  "orange",
  "red",
  "purple",
  "pink",
  "teal",
  "yellow",
] as const;

export type BrowserEnvColor = (typeof BROWSER_ENV_COLORS)[number];

const BROWSER_ENV_COLOR_SET: ReadonlySet<string> = new Set(BROWSER_ENV_COLORS);
export const FORBIDDEN_BROWSER_ENV_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
]);
const RESERVED_BROWSER_ENV_NAMES: ReadonlySet<string> = new Set([
  "default",
  "default environment",
  "\u9ed8\u8ba4",
  "\u9ed8\u8ba4\u73af\u5883",
]);
const BROWSER_ENV_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const RFC1123_DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// Permissions a previewed site gets without asking: none that reach the
// camera, microphone, location or notifications.
const PREVIEW_PERMISSIONS = new Set(["clipboard-sanitized-write"]);

const MAX_MANUAL_COOKIE_BYTES = 64 * 1024;
const MAX_MANUAL_COOKIES = 200;
const MAX_REJECTED_DOMAINS = 10;
const MAX_REJECTED_DOMAINS_CHARS = 256;

export function isReservedBrowserEnvName(value: string): boolean {
  return RESERVED_BROWSER_ENV_NAMES.has(value.trim().toLowerCase());
}

export function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

export interface ParsedManualCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite?: "strict" | "lax" | "no_restriction";
  readonly expirationDate?: number;
}

export interface ManualCookieParseResult {
  readonly ok: boolean;
  readonly domain: string;
  readonly format: "json" | "netscape" | "header" | "";
  readonly cookies: readonly ParsedManualCookie[];
  readonly rejectedDomains: readonly string[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export function isValidBrowserEnvColor(
  value: unknown,
): value is BrowserEnvColor {
  if (typeof value !== "string") return false;
  const lower = value.trim().toLowerCase();
  if (FORBIDDEN_BROWSER_ENV_KEYS.has(lower)) return false;
  return BROWSER_ENV_COLOR_SET.has(lower);
}

export function normalizeBrowserEnvId(
  value: unknown,
  allowDefault = true,
): string | undefined {
  if (value === undefined || value === null || value === "") {
    return allowDefault ? DEFAULT_BROWSER_ENV_ID : undefined;
  }
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower) return allowDefault ? DEFAULT_BROWSER_ENV_ID : undefined;
  if (FORBIDDEN_BROWSER_ENV_KEYS.has(lower)) return undefined;
  if (lower === DEFAULT_BROWSER_ENV_ID) {
    return allowDefault ? DEFAULT_BROWSER_ENV_ID : undefined;
  }
  return BROWSER_ENV_ID_RE.test(lower) ? lower : undefined;
}

export function previewPartitionForEnv(rawEnvId?: unknown): string {
  const envId = normalizeBrowserEnvId(rawEnvId, true);
  if (!envId) {
    throw new Error("Invalid browser environment ID");
  }
  if (envId === DEFAULT_BROWSER_ENV_ID) {
    return PREVIEW_PARTITION;
  }
  return `${PREVIEW_ENV_PARTITION_PREFIX}${envId}`;
}

/**
 * Applies LingerX's minimal permissions and Flight Mode network guard onto an
 * isolated preview Electron Session instance provided by the thin Electron
 * host adapter (`preview-views.ts`).
 */
export function configurePreviewSessionSecurity(
  target: Session,
  isAllowedUrl: (url: string) => boolean,
): Session {
  target.setPermissionRequestHandler((_contents, permission, done) =>
    done(PREVIEW_PERMISSIONS.has(permission)),
  );
  target.setPermissionCheckHandler((_contents, permission) =>
    PREVIEW_PERMISSIONS.has(permission),
  );
  target.setDevicePermissionHandler?.(() => false);
  target.setUSBProtectedClassesHandler?.(() => []);
  target.setDisplayMediaRequestHandler?.((_request, callback) => callback({}));
  target.webRequest?.onBeforeRequest?.((details, callback) => {
    if (!isAllowedUrl(details.url)) {
      callback({ cancel: true });
      return;
    }
    callback({});
  });
  return target;
}

export function hostMatchesManagedDomain(
  host: string,
  domain: string,
): boolean {
  const h = host.trim().toLowerCase().replace(/^\./, "");
  const d = domain.trim().toLowerCase().replace(/^\./, "");
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

function isValidRFC1123Domain(host: string): boolean {
  if (!RFC1123_DOMAIN_RE.test(host)) return false;
  const labels = host.split(".");
  return !/^\d+$/.test(labels[labels.length - 1] ?? "");
}

/**
 * Validates and normalizes a single website domain (RFC 1123 host syntax,
 * stripping at most one leading dot so malformed values like `..github.com`
 * are rejected consistently with the Go daemon). Authoritative public-suffix
 * (eTLD+1) validation is enforced by the Go daemon before Electron partition
 * sync runs.
 */
export function normalizeManageableDomain(raw: string): string | undefined {
  const cleaned = raw.trim().toLowerCase().replace(/^\./, "");
  if (!isValidRFC1123Domain(cleaned)) return undefined;
  return cleaned;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeSameSite(
  raw: unknown,
): "strict" | "lax" | "no_restriction" | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "strict") return "strict";
  if (lower === "lax") return "lax";
  if (lower === "none" || lower === "no_restriction") return "no_restriction";
  return undefined;
}

function looksLikeNetscape(raw: string): boolean {
  if (
    raw.includes("# Netscape HTTP Cookie File") ||
    raw.includes("#HttpOnly_")
  ) {
    return true;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (line.split("\t").length >= 7) return true;
  }
  return false;
}

function sanitizeRejectedDomainLabel(rawHost: string | undefined): string {
  const trimmed = (rawHost ?? "").trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.includes("*") ||
    trimmed.includes("://") ||
    /[/ \t\r\n]/.test(trimmed)
  ) {
    return "(invalid)";
  }
  const stripped = trimmed.replace(/^\./, "");
  return isValidRFC1123Domain(stripped) ? stripped : "(invalid)";
}

function boundedRejectedDomains(rejectedSet: ReadonlySet<string>): string[] {
  const sorted = [...rejectedSet].sort();
  const out: string[] = [];
  let totalChars = 0;
  for (const label of sorted) {
    if (out.length >= MAX_REJECTED_DOMAINS) break;
    const extra = label.length + (out.length > 0 ? 2 : 0);
    if (out.length > 0 && totalChars + extra > MAX_REJECTED_DOMAINS_CHARS) {
      break;
    }
    out.push(label);
    totalChars += extra;
  }
  return out;
}

function validateCookieHostForDomain(
  rawHost: string | undefined,
  targetDomain: string,
): { readonly ok: boolean; readonly host: string } {
  const trimmed = (rawHost ?? "").trim().toLowerCase();
  if (!trimmed) return { ok: true, host: targetDomain };
  if (
    trimmed.includes("*") ||
    trimmed.includes("://") ||
    /[/ \t\r\n]/.test(trimmed)
  ) {
    return { ok: false, host: "(invalid)" };
  }
  const stripped = trimmed.replace(/^\./, "");
  if (!isValidRFC1123Domain(stripped)) {
    return { ok: false, host: "(invalid)" };
  }
  if (!hostMatchesManagedDomain(stripped, targetDomain)) {
    return { ok: false, host: stripped };
  }
  return { ok: true, host: trimmed };
}

function isValidJsonCookieEntryTypes(entry: RawCookieLike): boolean {
  const optionalStrings = [
    entry.name,
    entry.value,
    entry.domain,
    entry.path,
    entry.sameSite,
  ];
  for (const v of optionalStrings) {
    if (v !== undefined && v !== null && typeof v !== "string") return false;
  }
  for (const v of [entry.secure, entry.httpOnly]) {
    if (v !== undefined && v !== null && typeof v !== "boolean") return false;
  }
  for (const v of [entry.expirationDate, entry.expires]) {
    if (v !== undefined && v !== null && typeof v !== "number") return false;
  }
  return true;
}

interface RawCookieLike {
  readonly name?: unknown;
  readonly value?: unknown;
  readonly domain?: unknown;
  readonly path?: unknown;
  readonly secure?: unknown;
  readonly httpOnly?: unknown;
  readonly sameSite?: unknown;
  readonly expirationDate?: unknown;
  readonly expires?: unknown;
}

/**
 * Parses Cookie-Editor JSON, Netscape cookies.txt, or HTTP Cookie header
 * (`name=value;`) text and strictly enforces single-domain matching against
 * targetDomain so cross-domain or wildcard cookies are never written.
 */
export function parseManualCookiesForDomain(
  rawTargetDomain: string,
  rawText: string,
): ManualCookieParseResult {
  const domain = normalizeManageableDomain(rawTargetDomain);
  if (!domain) {
    return {
      ok: false,
      domain: rawTargetDomain.trim(),
      format: "",
      cookies: [],
      rejectedDomains: [],
      errorCode: "INVALID_DOMAIN",
      errorMessage:
        "Enter a valid single website domain (for example, github.com).",
    };
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_MANUAL_COOKIE_BYTES) {
    return {
      ok: false,
      domain,
      format: "",
      cookies: [],
      rejectedDomains: [],
      errorCode: "PAYLOAD_TOO_LARGE",
      errorMessage: "Pasted cookie text is too large (maximum 64 KB).",
    };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      domain,
      format: "",
      cookies: [],
      rejectedDomains: [],
      errorCode: "EMPTY_COOKIE_TEXT",
      errorMessage:
        "Paste cookie text in Cookie-Editor JSON, Netscape cookies.txt, or name=value; format.",
    };
  }

  let format: "json" | "netscape" | "header";
  const rawItems: RawCookieLike[] = [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    format = "json";
    try {
      const parsed: unknown = JSON.parse(trimmed);
      let list: unknown[];
      if (Array.isArray(parsed)) {
        list = parsed;
      } else if (
        parsed &&
        typeof parsed === "object" &&
        "cookies" in parsed &&
        Array.isArray(parsed.cookies)
      ) {
        list = parsed.cookies;
      } else {
        return {
          ok: false,
          domain,
          format,
          cookies: [],
          rejectedDomains: [],
          errorCode: "INVALID_COOKIE_FORMAT",
          errorMessage: "JSON object must contain a cookies array.",
        };
      }
      for (const entry of list) {
        if (
          !entry ||
          typeof entry !== "object" ||
          Array.isArray(entry) ||
          !isValidJsonCookieEntryTypes(entry)
        ) {
          return {
            ok: false,
            domain,
            format,
            cookies: [],
            rejectedDomains: [],
            errorCode: "INVALID_COOKIE_FORMAT",
            errorMessage: "Malformed Cookie-Editor JSON.",
          };
        }
        rawItems.push(entry);
      }
    } catch {
      return {
        ok: false,
        domain,
        format,
        cookies: [],
        rejectedDomains: [],
        errorCode: "INVALID_COOKIE_FORMAT",
        errorMessage: "Malformed Cookie-Editor JSON.",
      };
    }
  } else if (looksLikeNetscape(trimmed)) {
    format = "netscape";
    for (const rawLine of trimmed.split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      const t = line.trim();
      if (!t) continue;
      let httpOnly = false;
      let dataLine = line;
      if (t.startsWith("#HttpOnly_")) {
        httpOnly = true;
        dataLine = t.slice("#HttpOnly_".length);
      } else if (t.startsWith("#")) {
        continue;
      }
      const parts = dataLine.split("\t");
      if (parts.length < 7) continue;
      const exp = Number.parseFloat(parts[4]?.trim() ?? "0");
      rawItems.push({
        domain: parts[0]?.trim() ?? "",
        path: parts[2]?.trim() ?? "/",
        secure: (parts[3]?.trim() ?? "").toUpperCase() === "TRUE",
        httpOnly,
        expirationDate: Number.isFinite(exp) ? exp : 0,
        name: parts[5]?.trim() ?? "",
        value: parts.slice(6).join("\t"),
      });
    }
  } else {
    format = "header";
    const header = trimmed.toLowerCase().startsWith("cookie:")
      ? trimmed.slice(7).trim()
      : trimmed;
    const skipAttrs = new Set([
      "path",
      "domain",
      "expires",
      "max-age",
      "samesite",
      "secure",
      "httponly",
      "priority",
      "partitioned",
    ]);
    for (const segment of header.split(";")) {
      const part = segment.trim();
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = part.slice(0, eqIdx).trim();
      if (skipAttrs.has(name.toLowerCase())) continue;
      const value = part.slice(eqIdx + 1).trim();
      rawItems.push({
        name,
        value,
        domain,
        path: "/",
        secure: true,
      });
    }
  }

  if (rawItems.length === 0) {
    return {
      ok: false,
      domain,
      format,
      cookies: [],
      rejectedDomains: [],
      errorCode: "NO_COOKIES_FOUND",
      errorMessage: "No valid cookies were found in the pasted text.",
    };
  }
  if (rawItems.length > MAX_MANUAL_COOKIES) {
    return {
      ok: false,
      domain,
      format,
      cookies: [],
      rejectedDomains: [],
      errorCode: "TOO_MANY_COOKIES",
      errorMessage: `Too many cookies in one paste (maximum ${MAX_MANUAL_COOKIES}).`,
    };
  }

  const valid: ParsedManualCookie[] = [];
  const rejectedSet = new Set<string>();
  for (const item of rawItems) {
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const value = typeof item.value === "string" ? item.value : "";
    if (
      !name ||
      /[;= \t\r\n]/.test(name) ||
      hasControlChars(name) ||
      hasControlChars(value)
    ) {
      continue;
    }
    const rawDomain = typeof item.domain === "string" ? item.domain : undefined;
    const hostCheck = validateCookieHostForDomain(rawDomain, domain);
    if (!hostCheck.ok) {
      rejectedSet.add(sanitizeRejectedDomainLabel(rawDomain));
      continue;
    }
    const rawPath = typeof item.path === "string" ? item.path.trim() : "/";
    const cookiePath =
      rawPath.startsWith("/") && !hasControlChars(rawPath) ? rawPath : "/";
    let rawExp =
      typeof item.expirationDate === "number" ? item.expirationDate : 0;
    if (
      rawExp === 0 &&
      typeof item.expires === "number" &&
      item.expires !== 0
    ) {
      rawExp = item.expires;
    }
    const expirationDate =
      Number.isFinite(rawExp) && rawExp > 0 ? rawExp : undefined;
    const sameSite = normalizeSameSite(item.sameSite);
    valid.push({
      name,
      value,
      domain: hostCheck.host,
      path: cookiePath,
      secure: Boolean(item.secure),
      httpOnly: Boolean(item.httpOnly),
      ...(sameSite ? { sameSite } : {}),
      ...(expirationDate !== undefined ? { expirationDate } : {}),
    });
  }

  const rejectedDomains = boundedRejectedDomains(rejectedSet);
  if (rejectedDomains.length > 0) {
    return {
      ok: false,
      domain,
      format,
      cookies: [],
      rejectedDomains,
      errorCode: "COOKIE_DOMAIN_MISMATCH",
      errorMessage: `Blocked: pasted cookies contain domains outside ${domain} (${rejectedDomains.join(", ")}).`,
    };
  }
  if (valid.length === 0) {
    return {
      ok: false,
      domain,
      format,
      cookies: [],
      rejectedDomains: [],
      errorCode: "NO_VALID_COOKIES",
      errorMessage: "No valid cookies matched the target domain.",
    };
  }
  return {
    ok: true,
    domain,
    format,
    cookies: valid,
    rejectedDomains: [],
  };
}

/**
 * Writes validated single-domain cookies into the provided Electron preview
 * Session without touching any other partition.
 */
export async function importManualCookiesToSession(
  ses: Session,
  targetDomain: string,
  rawText: string,
): Promise<number> {
  const parsed = parseManualCookiesForDomain(targetDomain, rawText);
  if (!parsed.ok) {
    throw new Error(parsed.errorMessage ?? "Invalid cookies");
  }
  if (!ses.cookies?.set) return 0;
  let written = 0;
  for (const cookie of parsed.cookies) {
    const cleanHost = cookie.domain.replace(/^\./, "");
    const scheme = cookie.secure ? "https" : "http";
    const details: CookiesSetDetails = {
      url: `${scheme}://${cleanHost}${cookie.path}`,
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
      ...(cookie.expirationDate !== undefined
        ? { expirationDate: cookie.expirationDate }
        : {}),
    };
    await ses.cookies.set(details);
    written += 1;
  }
  return written;
}

/**
 * Clears cookies and origin storage for one website domain inside the provided
 * Electron preview Session without affecting other sites or environments.
 *
 * Electron's `clearStorageData({ origin })` clears one explicit origin at a
 * time (no wildcard suffix deletion), so this clears apex + `www`, every
 * subdomain discovered from stored cookies, and any extra active preview/popup
 * origins matching `domain` supplied by the caller. Full environment reset
 * (`clearAllInPreviewSession`) wipes any opaque cookie-less subdomain storage.
 */
export async function clearSiteInPreviewSession(
  ses: Session,
  rawDomain: string,
  extraOrigins?: readonly string[],
): Promise<void> {
  const domain = normalizeManageableDomain(rawDomain);
  if (!domain) return;
  const origins = new Set<string>([
    `https://${domain}`,
    `https://www.${domain}`,
    `http://${domain}`,
    `http://www.${domain}`,
  ]);
  if (extraOrigins) {
    for (const rawOrigin of extraOrigins) {
      try {
        const parsed = new URL(rawOrigin);
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          hostMatchesManagedDomain(parsed.hostname, domain)
        ) {
          origins.add(parsed.origin);
        }
      } catch {
        // Ignore malformed origin hints.
      }
    }
  }
  if (ses.cookies?.get && ses.cookies?.remove) {
    const allCookies = await ses.cookies.get({});
    for (const cookie of allCookies) {
      const host = (cookie.domain ?? "").replace(/^\./, "").toLowerCase();
      if (!hostMatchesManagedDomain(host, domain)) continue;
      origins.add(`https://${host}`);
      origins.add(`http://${host}`);
      const scheme = cookie.secure ? "https" : "http";
      const cookiePath = cookie.path?.startsWith("/") ? cookie.path : "/";
      await ses.cookies.remove(`${scheme}://${host}${cookiePath}`, cookie.name);
    }
  }
  if (ses.clearStorageData) {
    for (const origin of origins) {
      await ses.clearStorageData({ origin });
    }
  }
}

/**
 * Wipes all storage and HTTP cache on the provided Electron preview Session.
 */
export async function clearAllInPreviewSession(ses: Session): Promise<void> {
  if (ses.clearStorageData) {
    await ses.clearStorageData();
  }
  if (ses.clearCache) {
    await ses.clearCache();
  }
}
