// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
// Clean-room LingerX pure single-domain manual cookie parser and validator
// (PSL eTLD+1 checks, RFC 6265bis prefixes, Set-Cookie/Netscape/JSON parity).

import { parse as parseDomain } from "tldts";

const RFC1123_DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

const MAX_MANUAL_COOKIE_BYTES = 64 * 1024;
const MAX_MANUAL_COOKIES = 200;
const MAX_REJECTED_DOMAINS = 10;
const MAX_REJECTED_DOMAINS_CHARS = 256;

// Marks explicit RFC 6265 immediate-expiry cookies (Max-Age<=0 or past
// Expires) distinctly from session cookies (undefined expirationDate).
const EXPIRED_COOKIE_UNIX_TIMESTAMP = 1;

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

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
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

export function hasSecureRequiredCookiePrefix(name: string): boolean {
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
  readonly duplicateDomainAttr?: boolean;
  readonly fromSetCookie?: boolean;
  readonly hasPathAttr?: boolean;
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

const HTTP_MONTH_INDEX = new Map<string, number>([
  ["jan", 0],
  ["feb", 1],
  ["mar", 2],
  ["apr", 3],
  ["may", 4],
  ["jun", 5],
  ["jul", 6],
  ["aug", 7],
  ["sep", 8],
  ["oct", 9],
  ["nov", 10],
  ["dec", 11],
]);

// Exact 4 HTTP-date layouts kept 1:1 identical with Go parseSetCookieDate.
const HTTP_DATE_RFC1123_PATTERN =
  /^(?:(?:mon|tue|wed|thu|fri|sat|sun), +)?([0-9]{1,2}) +(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec) +([0-9]{4}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +(gmt|utc|[+-][0-9]{4})$/;
const HTTP_DATE_HYPHEN4_PATTERN =
  /^(?:(?:mon|tue|wed|thu|fri|sat|sun), +)?([0-9]{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-([0-9]{4}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +(gmt|utc|[+-][0-9]{4})$/;
const HTTP_DATE_RFC850_PATTERN =
  /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday), +([0-9]{2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-([0-9]{2}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +(gmt|utc|[+-][0-9]{4})$/;
const HTTP_DATE_ANSIC_PATTERN =
  /^(?:mon|tue|wed|thu|fri|sat|sun) +(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec) {1,2}([0-9]{1,2}) +([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})? +([0-9]{4})$/;

function isValidCalendarDate(
  year: number,
  monthIdx: number,
  day: number,
): boolean {
  if (monthIdx < 0 || monthIdx > 11 || day < 1) return false;
  if (monthIdx === 1) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return day <= (isLeap ? 29 : 28);
  }
  const maxDay =
    monthIdx === 3 || monthIdx === 5 || monthIdx === 8 || monthIdx === 10
      ? 30
      : 31;
  return day <= maxDay;
}

function parseHttpDateTimezoneOffset(tz: string): number | undefined {
  if (tz === "gmt" || tz === "utc") return 0;
  if (tz.length !== 5 || (tz[0] !== "+" && tz[0] !== "-")) return undefined;
  const tzH = Number(tz.slice(1, 3));
  const tzM = Number(tz.slice(3, 5));
  if (tzH > 23 || tzM > 59) return undefined;
  if (tzH === 0 && tzM === 0) return 0;
  const offset = tzH * 3600 + tzM * 60;
  return tz[0] === "-" ? -offset : offset;
}

/**
 * Parses an HTTP Set-Cookie Expires date using the exact same 4 strict layouts
 * and calendar checks as the Go local-daemon parser, normalizing timestamps at
 * or before nowUnix to EXPIRED_COOKIE_UNIX_TIMESTAMP (1).
 */
export function parseSetCookieDate(
  raw: string,
  nowUnix: number = Math.floor(Date.now() / 1000),
): number | undefined {
  const val = raw.replace(/^[ \t]+|[ \t]+$/g, "");
  if (!val || !/^[\x20-\x7e]+$/.test(val)) return undefined;
  const lower = val.toLowerCase();

  let day: number;
  let monthIdx: number | undefined;
  let year: number;
  let hour: number;
  let minute: number;
  let second: number;
  let tzOffsetSec = 0;

  const m1 = HTTP_DATE_RFC1123_PATTERN.exec(lower);
  const m2 = m1 ? null : HTTP_DATE_HYPHEN4_PATTERN.exec(lower);
  const m3 = m1 || m2 ? null : HTTP_DATE_RFC850_PATTERN.exec(lower);
  const m4 = m1 || m2 || m3 ? null : HTTP_DATE_ANSIC_PATTERN.exec(lower);
  const rfc = m1 ?? m2 ?? m3;
  if (rfc) {
    day = Number(rfc[1]);
    monthIdx = HTTP_MONTH_INDEX.get(rfc[2] ?? "");
    const rawYear = Number(rfc[3]);
    year = m3 ? (rawYear >= 69 ? 1900 + rawYear : 2000 + rawYear) : rawYear;
    hour = Number(rfc[4]);
    minute = Number(rfc[5]);
    second = Number(rfc[6]);
    const parsedTz = parseHttpDateTimezoneOffset(rfc[7] ?? "");
    if (parsedTz === undefined) return undefined;
    tzOffsetSec = parsedTz;
  } else if (m4) {
    monthIdx = HTTP_MONTH_INDEX.get(m4[1] ?? "");
    day = Number(m4[2]);
    hour = Number(m4[3]);
    minute = Number(m4[4]);
    second = Number(m4[5]);
    year = Number(m4[6]);
  } else {
    return undefined;
  }

  if (
    monthIdx === undefined ||
    !isValidCalendarDate(year, monthIdx, day) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return undefined;
  }

  const check = new Date(0);
  check.setUTCFullYear(year, monthIdx, day);
  check.setUTCHours(hour, minute, second, 0);
  const secs = Math.floor(check.getTime() / 1000) - tzOffsetSec;
  if (!Number.isFinite(secs)) return undefined;
  return secs > nowUnix ? secs : EXPIRED_COOKIE_UNIX_TIMESTAMP;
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

  let domainAttrCount = 0;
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
        if (domainAttrCount > 0) {
          if (!cookieDomain) {
            domainExplicitEmpty = true;
          } else {
            extraDomains.push(cookieDomain);
          }
        }
        domainAttrCount += 1;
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
              if (secs > 0) {
                const sum = nowUnix + secs;
                maxAgeExpires = Number.isFinite(sum) ? sum : 0;
              } else {
                maxAgeExpires = EXPIRED_COOKIE_UNIX_TIMESTAMP;
              }
            }
          }
        }
        break;
      case "expires":
        if (hasEq) {
          const parsedExp = parseSetCookieDate(attrVal, nowUnix);
          if (parsedExp !== undefined) {
            expiresVal = parsedExp;
          }
        }
        break;
      default:
        break;
    }
  }

  const hasDomainAttr = domainAttrCount > 0;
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
    duplicateDomainAttr: domainAttrCount > 1,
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
 * duplicate-Domain, or prefix-violating cookies are never written.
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
    if (item.duplicateDomainAttr) {
      if (domainValid) {
        rejectedSet.add("(invalid)");
      }
      domainValid = false;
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
