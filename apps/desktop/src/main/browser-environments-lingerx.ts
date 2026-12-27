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
import { parse as parseDomain } from "tldts";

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
  readonly hostOnly: boolean;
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

function isRegistrableOrSubdomain(host: string): boolean {
  if (!isValidRFC1123Domain(host)) return false;
  const parsed = parseDomain(host, {
    allowIcannDomains: true,
    allowPrivateDomains: true,
    detectIp: true,
    extractHostname: false,
    mixedInputs: false,
    validateHostname: true,
  });
  return !parsed.isIp && parsed.domain !== null && parsed.domain.length > 0;
}

/**
 * Validates and normalizes a single website domain (RFC 1123 host syntax plus
 * Mozilla Public Suffix List eTLD+1 validation covering both ICANN and private
 * suffixes, stripping at most one leading dot so malformed values like
 * `..github.com` and public suffixes like `co.uk` or `github.io` are rejected
 * fail-closed with exact Go daemon parity).
 */
export function normalizeManageableDomain(raw: string): string | undefined {
  if (hasControlChars(raw)) return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/^\./, "");
  if (!isRegistrableOrSubdomain(cleaned)) return undefined;
  return cleaned;
}

function hasHostCookiePrefix(name: string): boolean {
  return name.toLowerCase().startsWith("__host-");
}

function hasSecureCookiePrefix(name: string): boolean {
  return name.toLowerCase().startsWith("__secure-");
}

function hasSecureRequiredCookiePrefix(name: string): boolean {
  return hasHostCookiePrefix(name) || hasSecureCookiePrefix(name);
}

function isValidCookiePrefixSemantics(
  name: string,
  cookieDomain: string,
  rawPath: string,
  secure: boolean,
  hostOnly: boolean,
): boolean {
  if (hasSecureCookiePrefix(name)) {
    return secure;
  }
  if (hasHostCookiePrefix(name)) {
    if (!secure || !hostOnly) return false;
    if (cookieDomain.trim().startsWith(".")) return false;
    return rawPath === "/";
  }
  return true;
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
  if (rawHost !== undefined && hasControlChars(rawHost)) {
    return "(invalid)";
  }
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
  if (rawHost !== undefined && hasControlChars(rawHost)) {
    return { ok: false, host: "(invalid)" };
  }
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
  if (!isRegistrableOrSubdomain(stripped)) {
    return { ok: false, host: stripped };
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
  for (const v of [entry.secure, entry.httpOnly, entry.hostOnly]) {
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
  readonly hostOnly?: unknown;
  readonly path?: unknown;
  readonly secure?: unknown;
  readonly httpOnly?: unknown;
  readonly sameSite?: unknown;
  readonly expirationDate?: unknown;
  readonly expires?: unknown;
  readonly extraDomains?: readonly string[];
  readonly domainExplicitEmpty?: boolean;
  readonly fromSetCookie?: boolean;
  readonly hasPathAttr?: boolean;
}

const SET_COOKIE_VALUELESS_ATTRS: ReadonlySet<string> = new Set([
  "secure",
  "httponly",
  "partitioned",
]);

const SET_COOKIE_ATTR_NAMES: ReadonlySet<string> = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "samesite",
  "priority",
  "secure",
  "httponly",
  "partitioned",
]);

function trimAsciiSpaces(text: string): string {
  return text.replace(/^ +| +$/g, "");
}

function isSetCookieAttrSegment(segment: string): boolean {
  const part = segment.trim();
  if (!part) return false;
  const eqIdx = part.indexOf("=");
  if (eqIdx < 0) {
    return SET_COOKIE_VALUELESS_ATTRS.has(part.toLowerCase());
  }
  const attrName = part.slice(0, eqIdx).trim().toLowerCase();
  return SET_COOKIE_ATTR_NAMES.has(attrName);
}

function parseSetCookieBoolAttr(hasEq: boolean, rawVal: string): boolean {
  if (!hasEq) return true;
  const v = rawVal.trim().toLowerCase();
  if (!v || v === "true") return true;
  if (v === "false") return false;
  return true;
}

function parseSetCookieDate(raw: string): number | undefined {
  const val = raw.trim();
  if (!val) return undefined;
  const ms = Date.parse(val);
  if (!Number.isFinite(ms)) return undefined;
  const secs = Math.floor(ms / 1000);
  return secs > 0 ? secs : 0;
}

function parseSetCookieLine(
  line: string,
  targetDomain: string,
  nowUnix: number,
): RawCookieLike | undefined {
  const segments = line.split(";");
  if (segments.length === 0) return undefined;
  const pairRaw = segments[0] ?? "";
  let name = "";
  let value = "";
  const rawEq = pairRaw.indexOf("=");
  if (rawEq > 0) {
    name = trimAsciiSpaces(pairRaw.slice(0, rawEq));
    value = trimAsciiSpaces(pairRaw.slice(rawEq + 1));
  }

  let hasDomainAttr = false;
  let domainExplicitEmpty = false;
  let cookieDomain = "";
  const extraDomains: string[] = [];
  let hasPathAttr = false;
  let cookiePath = "";
  let secure = false;
  let httpOnly = false;
  let sameSite = "";
  let hasMaxAge = false;
  let maxAgeExpires = 0;
  let expiresVal = 0;

  for (const seg of segments.slice(1)) {
    const part = trimAsciiSpaces(seg);
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const hasEq = eqIdx >= 0;
    const attrName = (
      hasEq ? trimAsciiSpaces(part.slice(0, eqIdx)) : part
    ).toLowerCase();
    const attrVal = hasEq ? trimAsciiSpaces(part.slice(eqIdx + 1)) : "";

    switch (attrName) {
      case "domain":
        if (hasDomainAttr) {
          if (!cookieDomain) {
            domainExplicitEmpty = true;
          } else {
            extraDomains.push(cookieDomain);
          }
        }
        hasDomainAttr = true;
        if (!hasEq || !attrVal.trim()) {
          domainExplicitEmpty = true;
          cookieDomain = "";
        } else {
          cookieDomain = attrVal;
        }
        break;
      case "path":
        hasPathAttr = true;
        cookiePath = hasEq ? attrVal : "";
        break;
      case "secure":
        secure = parseSetCookieBoolAttr(hasEq, attrVal);
        break;
      case "httponly":
        httpOnly = parseSetCookieBoolAttr(hasEq, attrVal);
        break;
      case "samesite":
        if (hasEq) sameSite = attrVal;
        break;
      case "max-age":
        if (hasEq) {
          const trimmedAge = attrVal.trim();
          if (/^[+-]?\d+$/.test(trimmedAge)) {
            const secs = Number(trimmedAge);
            if (Number.isFinite(secs)) {
              hasMaxAge = true;
              const sum = nowUnix + secs;
              maxAgeExpires = secs > 0 && Number.isFinite(sum) ? sum : 0;
            }
          }
        }
        break;
      case "expires":
        if (hasEq) {
          const parsedExp = parseSetCookieDate(attrVal);
          if (parsedExp !== undefined) {
            expiresVal = parsedExp;
          }
        }
        break;
      default:
        break;
    }
  }

  if (!name && !hasDomainAttr) return undefined;
  if (!hasDomainAttr) {
    cookieDomain = targetDomain;
  }
  const finalExpires = hasMaxAge ? maxAgeExpires : expiresVal;
  return {
    name,
    value,
    domain: cookieDomain,
    hostOnly: !hasDomainAttr,
    path: cookiePath,
    secure,
    httpOnly,
    sameSite,
    expirationDate: finalExpires,
    extraDomains,
    domainExplicitEmpty,
    fromSetCookie: true,
    hasPathAttr,
  };
}

function parseHeaderCookiesForDomain(
  rawText: string,
  targetDomain: string,
  nowUnix: number,
): RawCookieLike[] {
  const items: RawCookieLike[] = [];
  for (const rawLine of rawText.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    let trimmedLine = trimAsciiSpaces(line);
    if (!trimmedLine) continue;

    let explicitSetCookie = false;
    const lowerLine = trimmedLine.toLowerCase();
    if (lowerLine.startsWith("set-cookie:")) {
      explicitSetCookie = true;
      trimmedLine = trimAsciiSpaces(trimmedLine.slice("set-cookie:".length));
    } else if (lowerLine.startsWith("cookie:")) {
      trimmedLine = trimAsciiSpaces(trimmedLine.slice("cookie:".length));
    }
    if (!trimmedLine) continue;

    const segments = trimmedLine.split(";");
    const hasSetCookieAttrs =
      explicitSetCookie ||
      segments.slice(1).some((seg) => isSetCookieAttrSegment(seg));
    if (hasSetCookieAttrs) {
      const entry = parseSetCookieLine(trimmedLine, targetDomain, nowUnix);
      if (entry) items.push(entry);
      continue;
    }

    for (const segment of segments) {
      const part = trimAsciiSpaces(segment);
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = trimAsciiSpaces(part.slice(0, eqIdx));
      if (SET_COOKIE_ATTR_NAMES.has(name.trim().toLowerCase())) continue;
      const value = trimAsciiSpaces(part.slice(eqIdx + 1));
      items.push({
        name,
        value,
        domain: targetDomain,
        hostOnly: true,
        path: "/",
        secure: true,
        httpOnly: false,
      });
    }
  }
  return items;
}

/**
 * Parses Cookie-Editor JSON, Netscape cookies.txt, or HTTP Cookie / Set-Cookie
 * header text and strictly enforces single-domain matching and RFC 6265bis
 * prefix rules against targetDomain so cross-domain, wildcard, public-suffix,
 * or prefix-violating cookies are never written.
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
        const safeEntry = entry as RawCookieLike;
        rawItems.push({
          name: safeEntry.name,
          value: safeEntry.value,
          domain: safeEntry.domain,
          hostOnly: safeEntry.hostOnly,
          path: safeEntry.path,
          secure: safeEntry.secure,
          httpOnly: safeEntry.httpOnly,
          sameSite: safeEntry.sameSite,
          expirationDate: safeEntry.expirationDate,
          expires: safeEntry.expires,
        });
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
      const rawDom = trimAsciiSpaces(parts[0] ?? "");
      const includeSubdomains =
        (parts[1] ?? "").trim().toUpperCase() !== "FALSE";
      const hostOnly = !rawDom.startsWith(".") && !includeSubdomains;
      const exp = Number.parseFloat(parts[4]?.trim() ?? "0");
      rawItems.push({
        domain: rawDom,
        hostOnly,
        path: trimAsciiSpaces(parts[2] ?? ""),
        secure: (parts[3]?.trim() ?? "").toUpperCase() === "TRUE",
        httpOnly,
        expirationDate: Number.isFinite(exp) ? exp : 0,
        name: trimAsciiSpaces(parts[5] ?? ""),
        value: parts.slice(6).join("\t"),
      });
    }
  } else {
    format = "header";
    rawItems.push(
      ...parseHeaderCookiesForDomain(
        rawText,
        domain,
        Math.floor(Date.now() / 1000),
      ),
    );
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
  let prefixViolationCount = 0;

  for (const item of rawItems) {
    // Enforce domain consistency BEFORE name/value/path/prefix validation so
    // malformed cookies carrying foreign domains always fail-closed.
    let domainValid = true;
    let cookieHost = domain;
    const rawDomain = typeof item.domain === "string" ? item.domain : undefined;
    if (item.domainExplicitEmpty) {
      domainValid = false;
      rejectedSet.add("(invalid)");
    } else {
      const hostCheck = validateCookieHostForDomain(rawDomain, domain);
      if (!hostCheck.ok) {
        domainValid = false;
        rejectedSet.add(sanitizeRejectedDomainLabel(rawDomain));
      } else {
        cookieHost = hostCheck.host;
      }
    }
    if (item.extraDomains) {
      for (const extraDom of item.extraDomains) {
        if (!extraDom.trim()) {
          domainValid = false;
          rejectedSet.add("(invalid)");
          continue;
        }
        const extraCheck = validateCookieHostForDomain(extraDom, domain);
        if (!extraCheck.ok) {
          domainValid = false;
          rejectedSet.add(sanitizeRejectedDomainLabel(extraDom));
        }
      }
    }
    if (!domainValid) {
      continue;
    }

    const rawName = typeof item.name === "string" ? item.name : "";
    const value = typeof item.value === "string" ? item.value : "";
    const rawPathRaw = typeof item.path === "string" ? item.path : "";
    if (
      hasControlChars(rawName) ||
      hasControlChars(value) ||
      hasControlChars(rawPathRaw)
    ) {
      continue;
    }
    const name = rawName.trim();
    if (!name || /[;= \t\r\n]/.test(name)) {
      continue;
    }

    const rawPath = rawPathRaw.trim();
    const secure = Boolean(item.secure);
    let hostOnly = !cookieHost.startsWith(".");
    if (typeof item.hostOnly === "boolean") {
      hostOnly = hostOnly && item.hostOnly;
    }

    if (hasHostCookiePrefix(name)) {
      if (item.fromSetCookie && !item.hasPathAttr) {
        prefixViolationCount += 1;
        continue;
      }
      if (
        !isValidCookiePrefixSemantics(
          name,
          cookieHost,
          rawPath,
          secure,
          hostOnly,
        )
      ) {
        prefixViolationCount += 1;
        continue;
      }
    } else if (hasSecureCookiePrefix(name)) {
      if (
        !isValidCookiePrefixSemantics(
          name,
          cookieHost,
          rawPath,
          secure,
          hostOnly,
        )
      ) {
        prefixViolationCount += 1;
        continue;
      }
    }

    const cookiePath = rawPath.startsWith("/") ? rawPath : "/";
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
      domain: cookieHost,
      hostOnly,
      path: cookiePath,
      secure,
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
  if (prefixViolationCount > 0) {
    return {
      ok: false,
      domain,
      format,
      cookies: [],
      rejectedDomains: [],
      errorCode: "INVALID_COOKIE_PREFIX",
      errorMessage:
        "Blocked: pasted cookies violate RFC 6265bis __Host- or __Secure- prefix requirements (__Secure- requires Secure; __Host- requires Secure, Path=/, and host-only without a Domain attribute).",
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
 * Session without touching any other partition. Rolls back cookies applied in
 * the current batch if a later write fails so no partial ghost cookies remain.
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

  const priorByKey = new Map<string, CookiesSetDetails>();
  if (ses.cookies.get) {
    try {
      const existing = await ses.cookies.get({});
      for (const c of existing) {
        const existingHost = (c.domain ?? "").replace(/^\./, "").toLowerCase();
        if (!hostMatchesManagedDomain(existingHost, parsed.domain)) continue;
        const existingPath = c.path?.startsWith("/") ? c.path : "/";
        const existingScheme =
          c.secure || hasSecureRequiredCookiePrefix(c.name) ? "https" : "http";
        const key = `${c.name}\0${existingHost}\0${existingPath}`;
        const isHostOnly = Boolean(c.hostOnly);
        priorByKey.set(key, {
          url: `${existingScheme}://${existingHost}${existingPath}`,
          name: c.name,
          value: c.value,
          ...(isHostOnly || !c.domain ? {} : { domain: c.domain }),
          path: existingPath,
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          ...(c.sameSite && c.sameSite !== "unspecified"
            ? { sameSite: c.sameSite }
            : {}),
          ...(typeof c.expirationDate === "number" &&
          Number.isFinite(c.expirationDate) &&
          c.expirationDate > 0
            ? { expirationDate: c.expirationDate }
            : {}),
        });
      }
    } catch {
      // Best-effort snapshot only; rollback still removes newly written cookies.
    }
  }

  const applied: Array<{
    readonly url: string;
    readonly name: string;
    readonly prior?: CookiesSetDetails;
  }> = [];
  let written = 0;
  try {
    for (const cookie of parsed.cookies) {
      const cleanHost = cookie.domain.replace(/^\./, "");
      const scheme =
        cookie.secure || hasSecureRequiredCookiePrefix(cookie.name)
          ? "https"
          : "http";
      const url = `${scheme}://${cleanHost}${cookie.path}`;
      const details: CookiesSetDetails = {
        url,
        name: cookie.name,
        value: cookie.value,
        ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
        ...(cookie.expirationDate !== undefined
          ? { expirationDate: cookie.expirationDate }
          : {}),
      };
      await ses.cookies.set(details);
      const key = `${cookie.name}\0${cleanHost}\0${cookie.path}`;
      applied.push({ url, name: cookie.name, prior: priorByKey.get(key) });
      written += 1;
    }
  } catch (cause) {
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      const item = applied[i]!;
      try {
        if (item.prior) {
          await ses.cookies.set(item.prior);
        } else if (ses.cookies.remove) {
          await ses.cookies.remove(item.url, item.name);
        }
      } catch {
        // Best-effort rollback; preserve original write error.
      }
    }
    throw cause;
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
