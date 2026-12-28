import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  PersonalMomentsEdition,
  PersonalPulseDreamCurationStatus,
} from "@/features/personal-pulse/queries";
import type {
  RecoverySnapshotListResponse,
  RecoverySnapshotSummary,
  RecoverySnapshotTrigger,
} from "@/features/teamhub/teamhub-vault-mirror-client";

type DreamingRule = components["schemas"]["PersonalMomentsDreamingRule"];

const VALID_RECOVERY_SNAPSHOT_TRIGGERS: ReadonlySet<RecoverySnapshotTrigger> =
  new Set<RecoverySnapshotTrigger>([
    "manual",
    "pre_soul_edit",
    "pre_memory_edit",
    "pre_profile_edit",
    "pre_style_edit",
    "pre_rules_edit",
    "pre_routines_edit",
    "pre_mcp_edit",
    "pre_look_around_edit",
    "pre_skill_change",
    "pre_agent_import",
    "pre_agent_archive",
    "pre_agent_delete",
    "pre_mirror_apply",
    "pre_rollback",
    "nightly_dreaming",
  ]);

const REDACTED_MARKER = "[redacted]";
const MAX_TOKEN_BUFFER_CODE_POINTS = 512;

const CASE_INSENSITIVE_SECRET_PREFIXES = [
  "sk-",
  "sk_live_",
  "sk_test_",
  "rk_live_",
  "rk_test_",
  "pk_live_",
  "pk_test_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "glpat-",
  "npm_",
  "whsec_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxs-",
  "pypi-",
  "hf_",
  "sbp_",
  "dop_v1_",
] as const;

const SENSITIVE_EXACT_KEYS = new Set([
  "access-token",
  "access_token",
  "api-key",
  "api_key",
  "apikey",
  "auth-token",
  "auth_token",
  "authorization",
  "bearer",
  "client-secret",
  "client_secret",
  "cookie",
  "credential",
  "credentials",
  "id-token",
  "id_token",
  "jwt",
  "passwd",
  "password",
  "private-key",
  "private_key",
  "pwd",
  "refresh-token",
  "refresh_token",
  "secret",
  "set-cookie",
  "sha1",
  "sha256",
  "sha512",
  "signing_key",
  "signing_secret",
  "token",
  "webhook_signing",
  "x-api-key",
  "x-auth-token",
  "x_api_key",
  "x_auth_token",
]);

const SENSITIVE_KEY_SUFFIXES = [
  "-api-key",
  "-apikey",
  "-auth-token",
  "-credential",
  "-credentials",
  "-jwt",
  "-password",
  "-private-key",
  "-secret",
  "-signing",
  "-token",
  "_access_key",
  "_access_key_id",
  "_api_key",
  "_apikey",
  "_credential",
  "_credentials",
  "_jwt",
  "_passwd",
  "_password",
  "_private_key",
  "_secret",
  "_signing",
  "_signing_key",
  "_signing_secret",
  "_token",
] as const;

const URL_SENSITIVE_EXACT_PARAMS = new Set([
  ...SENSITIVE_EXACT_KEYS,
  "auth",
  "key",
  "session",
  "session_id",
  "sig",
  "signature",
]);

const URL_SENSITIVE_PARAM_SUFFIXES = [
  ...SENSITIVE_KEY_SUFFIXES,
  "-key",
  "-sig",
  "-signature",
  "_key",
  "_sig",
  "_signature",
] as const;

const AUTH_SCHEME_KEYWORDS = new Set([
  "apikey",
  "aws4-hmac-sha256",
  "basic",
  "bearer",
  "digest",
  "oauth",
  "token",
]);

const MULTI_PARAM_AUTH_SCHEMES = new Set([
  "aws4-hmac-sha256",
  "digest",
  "oauth",
]);

function isSkippedCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x2060 ||
    cp === 0xfeff ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  );
}

function isWhitespaceCodePoint(ch: string, cp: number): boolean {
  return (
    cp === 0x20 ||
    (cp >= 0x09 && cp <= 0x0d) ||
    (cp > 0x7f && cp !== 0xfeff && ch.trim() === "")
  );
}

function toAsciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out +=
      code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
}

function toAsciiUpperSingle(ch: string): string {
  const cp = ch.codePointAt(0);
  if (cp !== undefined && cp >= 0x61 && cp <= 0x7a) {
    return String.fromCodePoint(cp - 32);
  }
  return ch;
}

function isOuterWrapperChar(code: number): boolean {
  return (
    code === 0x22 /* " */ ||
    code === 0x27 /* ' */ ||
    code === 0x60 /* ` */ ||
    code === 0x28 /* ( */ ||
    code === 0x29 /* ) */ ||
    code === 0x5b /* [ */ ||
    code === 0x5d /* ] */ ||
    code === 0x7b /* { */ ||
    code === 0x7d /* } */ ||
    code === 0x3c /* < */ ||
    code === 0x3e /* > */ ||
    code === 0x2c /* , */ ||
    code === 0x3b /* ; */ ||
    code === 0x2e /* . */
  );
}

function stripOuterPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && isOuterWrapperChar(token.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isOuterWrapperChar(token.charCodeAt(end - 1))) {
    end -= 1;
  }
  return start === 0 && end === token.length ? token : token.slice(start, end);
}

function isAsciiHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return code - 0x61 + 10;
}

function safePercentDecodeAscii(value: string): string {
  if (!value.includes("%")) return value;
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    if (
      value.charCodeAt(i) === 0x25 /* % */ &&
      i + 2 < value.length &&
      isAsciiHexDigit(value.charCodeAt(i + 1)) &&
      isAsciiHexDigit(value.charCodeAt(i + 2))
    ) {
      const byte =
        (hexValue(value.charCodeAt(i + 1)) << 4) |
        hexValue(value.charCodeAt(i + 2));
      if (byte >= 0x20 && byte <= 0x7e) {
        out += String.fromCharCode(byte);
        i += 2;
        continue;
      }
    }
    out += value[i]!;
  }
  return out;
}

function isAsciiAlphanumeric(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

function isBase64UrlChar(code: number): boolean {
  return (
    isAsciiAlphanumeric(code) ||
    code === 0x2d /* - */ ||
    code === 0x5f /* _ */ ||
    code === 0x2e /* . */ ||
    code === 0x2b /* + */ ||
    code === 0x2f /* / */ ||
    code === 0x3d /* = */
  );
}

function looksLikeJwt(core: string): boolean {
  if (core.length < 16 || !core.startsWith("eyJ")) return false;
  let dots = 0;
  for (let i = 0; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (!isBase64UrlChar(code)) return false;
    if (code === 0x2e /* . */) dots += 1;
  }
  return dots >= 2 || core.length >= 24;
}

function looksLikeAwsAccessKeyId(core: string): boolean {
  if (
    core.length < 12 ||
    (!core.startsWith("AKIA") && !core.startsWith("ASIA"))
  ) {
    return false;
  }
  for (let i = 4; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (!((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a))) {
      return false;
    }
  }
  return true;
}

function looksLikeGoogleApiKey(core: string): boolean {
  if (core.length < 12 || !core.startsWith("AIza")) return false;
  for (let i = 4; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (!isAsciiAlphanumeric(code) && code !== 0x2d && code !== 0x5f) {
      return false;
    }
  }
  return true;
}

function looksLikeSecretValue(raw: string): boolean {
  const core = stripOuterPunctuation(raw);
  if (!core) return false;
  if (looksLikeJwt(core)) return true;
  if (looksLikeAwsAccessKeyId(core)) return true;
  if (looksLikeGoogleApiKey(core)) return true;
  const lower = toAsciiLower(core);
  for (const prefix of CASE_INSENSITIVE_SECRET_PREFIXES) {
    if (lower.startsWith(prefix) && core.length >= prefix.length + 4) {
      return true;
    }
  }
  return false;
}

function isSensitiveKeyName(key: string): boolean {
  if (!key) return false;
  if (SENSITIVE_EXACT_KEYS.has(key)) return true;
  for (const suffix of SENSITIVE_KEY_SUFFIXES) {
    if (key.length > suffix.length && key.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function isUrlSensitiveParamName(key: string): boolean {
  if (!key) return false;
  if (URL_SENSITIVE_EXACT_PARAMS.has(key)) return true;
  for (const suffix of URL_SENSITIVE_PARAM_SUFFIXES) {
    if (key.length > suffix.length && key.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function looksLikeStandaloneBasicToken(core: string): boolean {
  if (core.length < 8) return false;
  let hasUpper = false;
  let hasLower = false;
  let hasDigitOrSymbol = false;
  for (let i = 0; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (!isBase64UrlChar(code) && code !== 0x3a /* : */) return false;
    if (code >= 0x41 && code <= 0x5a) hasUpper = true;
    else if (code >= 0x61 && code <= 0x7a) hasLower = true;
    else hasDigitOrSymbol = true;
  }
  return (hasUpper && hasLower) || hasDigitOrSymbol;
}

function looksLikeStandaloneTokenValue(core: string): boolean {
  if (core.length < 4) return false;
  if (looksLikeSecretValue(core)) return true;
  for (let i = 0; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (
      (code >= 0x30 && code <= 0x39) ||
      code === 0x5f /* _ */ ||
      code === 0x2d /* - */ ||
      code === 0x2e /* . */
    ) {
      return true;
    }
  }
  return false;
}

function looksLikePemBodyToken(core: string): boolean {
  if (core.length < 16) return false;
  for (let i = 0; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (
      !isAsciiAlphanumeric(code) &&
      code !== 0x2b /* + */ &&
      code !== 0x2f /* / */ &&
      code !== 0x3d /* = */
    ) {
      return false;
    }
  }
  return true;
}

function isUrlSchemeChar(code: number): boolean {
  return (
    isAsciiAlphanumeric(code) ||
    code === 0x2b /* + */ ||
    code === 0x2d /* - */ ||
    code === 0x2e /* . */
  );
}

function hasSensitiveUrlParamList(segment: string): boolean {
  if (!segment) return false;
  let start = 0;
  while (start <= segment.length) {
    let end = segment.indexOf("&", start);
    if (end === -1) end = segment.length;
    const part = segment.slice(start, end);
    if (part.length > 0) {
      const eqIdx = part.indexOf("=");
      if (eqIdx > 0) {
        const key = toAsciiLower(safePercentDecodeAscii(part.slice(0, eqIdx)));
        const rawVal = part.slice(eqIdx + 1);
        if (rawVal.length > 0) {
          if (isUrlSensitiveParamName(key)) return true;
          const decodedVal = safePercentDecodeAscii(rawVal);
          if (
            looksLikeSecretValue(rawVal) ||
            looksLikeSecretValue(decodedVal)
          ) {
            return true;
          }
          const lowerDec = toAsciiLower(decodedVal.replaceAll("+", " "));
          if (
            (lowerDec.startsWith("bearer ") && decodedVal.length >= 11) ||
            (lowerDec.startsWith("basic ") && decodedVal.length >= 10)
          ) {
            return true;
          }
        }
      } else {
        const decodedPart = safePercentDecodeAscii(part);
        if (looksLikeSecretValue(part) || looksLikeSecretValue(decodedPart)) {
          return true;
        }
      }
    }
    if (end === segment.length) break;
    start = end + 1;
  }
  return false;
}

function isSensitiveUrlToken(rawToken: string): boolean {
  const schemeSep = rawToken.indexOf("://");
  if (schemeSep <= 0) return false;

  let urlStart = schemeSep;
  while (urlStart > 0 && isUrlSchemeChar(rawToken.charCodeAt(urlStart - 1))) {
    urlStart -= 1;
  }
  if (urlStart === schemeSep) return false;

  let urlEnd = rawToken.length;
  while (
    urlEnd > schemeSep + 3 &&
    isOuterWrapperChar(rawToken.charCodeAt(urlEnd - 1))
  ) {
    urlEnd -= 1;
  }
  const url = rawToken.slice(urlStart, urlEnd);
  const localSchemeSep = schemeSep - urlStart;
  const authorityStart = localSchemeSep + 3;

  let authorityEnd = url.length;
  let queryStart = -1;
  let fragmentStart = -1;
  for (let i = authorityStart; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (
      authorityEnd === url.length &&
      (code === 0x2f || code === 0x3f || code === 0x23)
    ) {
      authorityEnd = i;
    }
    if (code === 0x3f /* ? */ && queryStart === -1 && fragmentStart === -1) {
      queryStart = i;
    } else if (code === 0x23 /* # */ && fragmentStart === -1) {
      fragmentStart = i;
    }
  }

  // Authority userinfo check (`user:pass@host` or colon-less PAT `ghp_...@host`).
  let atIdx = -1;
  for (let i = authorityStart; i < authorityEnd; i += 1) {
    if (url.charCodeAt(i) === 0x40 /* @ */) {
      atIdx = i;
    }
  }
  if (atIdx > authorityStart) {
    const userinfo = url.slice(authorityStart, atIdx);
    if (userinfo.includes(":")) return true;
    const decodedUserinfo = safePercentDecodeAscii(userinfo);
    if (
      looksLikeSecretValue(userinfo) ||
      looksLikeSecretValue(decodedUserinfo)
    ) {
      return true;
    }
  }

  if (queryStart !== -1) {
    const queryEnd = fragmentStart !== -1 ? fragmentStart : url.length;
    if (hasSensitiveUrlParamList(url.slice(queryStart + 1, queryEnd))) {
      return true;
    }
  }
  if (fragmentStart !== -1) {
    if (hasSensitiveUrlParamList(url.slice(fragmentStart + 1))) {
      return true;
    }
  }

  return false;
}

function isCompoundSensitiveKey(key: string): boolean {
  return (
    key === "authorization" ||
    key === "apikey" ||
    key.includes("_") ||
    key.includes("-")
  );
}

type PendingRedactionState =
  | "none"
  | "auth_header"
  | "auth_params_first"
  | "auth_params_more"
  | "expect_value"
  | "standalone_bearer"
  | "standalone_basic"
  | "standalone_token";

/**
 * Single-pass O(n) zero-regex excerpt sanitizer with strict UTF-16
 * surrogate-pair safety. Strips ASCII control, zero-width, Bidi, and lone
 * surrogate characters; collapses whitespace; redacts credentials across
 * env assignments, headers, multi-protocol Authorization schemes, PEM keys,
 * standalone prefixes/JWTs, and URLs without leaking partial secrets at the
 * truncation boundary; and truncates cleanly at `maxCodePoints` code points
 * with a Unicode ellipsis.
 */
export function sanitizeDreamExcerpt(raw: string, maxCodePoints = 96): string {
  if (typeof raw !== "string" || !raw || maxCodePoints <= 0) {
    return "";
  }

  let out = "";
  let outCount = 0;
  let truncated = false;
  let lastEmittedRedacted = false;

  let token = "";
  let tokenCount = 0;
  let tokenOverflowed = false;

  let pendingState: PendingRedactionState = "none";
  let inPemBlock = false;
  let pemHeaderPending = false;
  let pemEndPending = false;
  let heldKeyToken: {
    readonly raw: string;
    readonly count: number;
    readonly key: string;
  } | null = null;

  const emitNormal = (text: string, textCount: number): boolean => {
    if (outCount > 0) {
      if (outCount + 1 >= maxCodePoints) {
        truncated = true;
        return false;
      }
      out += " ";
      outCount += 1;
    }
    if (outCount + textCount <= maxCodePoints) {
      out += text;
      outCount += textCount;
      lastEmittedRedacted = false;
      return true;
    }
    for (const ch of text) {
      if (outCount >= maxCodePoints) {
        truncated = true;
        return false;
      }
      out += ch;
      outCount += 1;
    }
    lastEmittedRedacted = false;
    truncated = true;
    return false;
  };

  const emitRedacted = (): boolean => {
    if (lastEmittedRedacted) {
      return true;
    }
    const needed = (outCount > 0 ? 1 : 0) + REDACTED_MARKER.length;
    if (outCount + needed > maxCodePoints) {
      truncated = true;
      return false;
    }
    if (outCount > 0) {
      out += " ";
      outCount += 1;
    }
    out += REDACTED_MARKER;
    outCount += REDACTED_MARKER.length;
    lastEmittedRedacted = true;
    return true;
  };

  const processCompletedToken = (
    rawToken: string,
    rawCount: number,
    overflowed: boolean,
  ): boolean => {
    const core = stripOuterPunctuation(rawToken);
    const lower = toAsciiLower(core);

    // 1. Resolve any pending 1-token held standalone sensitive key first.
    if (heldKeyToken !== null) {
      const held = heldKeyToken;
      heldKeyToken = null;
      if (core === "=" || core === ":") {
        pendingState =
          held.key === "authorization" ? "auth_header" : "expect_value";
        return emitRedacted();
      }
      if (held.key === "authorization" && AUTH_SCHEME_KEYWORDS.has(lower)) {
        pendingState = MULTI_PARAM_AUTH_SCHEMES.has(lower)
          ? "auth_params_first"
          : "expect_value";
        return emitRedacted();
      }
      if (
        isCompoundSensitiveKey(held.key) &&
        (looksLikeSecretValue(core) || looksLikeStandaloneTokenValue(core))
      ) {
        return emitRedacted();
      }
      if (!emitNormal(held.raw, held.count)) {
        return false;
      }
    }

    // 2. Active PEM private key block handling (header + body + footer).
    if (inPemBlock) {
      if (pemHeaderPending) {
        if (rawToken.endsWith("-----") || core.endsWith("-----")) {
          pemHeaderPending = false;
        }
        return emitRedacted();
      }
      if (pemEndPending) {
        if (rawToken.endsWith("-----") || core.endsWith("-----")) {
          pemEndPending = false;
          inPemBlock = false;
        }
        return emitRedacted();
      }
      if (rawToken.startsWith("-----END") || core.startsWith("-----END")) {
        if (rawToken.endsWith("-----") || core.endsWith("-----")) {
          inPemBlock = false;
        } else {
          pemEndPending = true;
        }
        return emitRedacted();
      }
      if (
        overflowed ||
        looksLikePemBodyToken(core) ||
        lower.startsWith("proc-type:") ||
        lower.startsWith("dek-info:")
      ) {
        return emitRedacted();
      }
      inPemBlock = false;
    }

    // 3. Pending multi-token stateful redaction.
    if (pendingState !== "none") {
      if (pendingState === "auth_header") {
        if (core === ":" || core === "=") {
          return emitRedacted();
        }
        if (AUTH_SCHEME_KEYWORDS.has(lower)) {
          pendingState = MULTI_PARAM_AUTH_SCHEMES.has(lower)
            ? "auth_params_first"
            : "expect_value";
          return emitRedacted();
        }
        pendingState = "none";
        return emitRedacted();
      }

      if (pendingState === "auth_params_first") {
        pendingState =
          core.includes("=") || rawToken.endsWith(",")
            ? "auth_params_more"
            : "none";
        return emitRedacted();
      }

      if (pendingState === "auth_params_more") {
        if (core.includes("=") || overflowed) {
          if (!rawToken.endsWith(",")) {
            // Stay ready for additional space-separated key=value auth params.
            pendingState = "auth_params_more";
          }
          return emitRedacted();
        }
        pendingState = "none";
      } else if (pendingState === "expect_value") {
        if (core === ":" || core === "=") {
          return emitRedacted();
        }
        pendingState = "none";
        return emitRedacted();
      } else if (pendingState === "standalone_bearer") {
        pendingState = "none";
        if (overflowed || core.length >= 4) {
          return emitRedacted();
        }
      } else if (pendingState === "standalone_basic") {
        pendingState = "none";
        if (overflowed || looksLikeStandaloneBasicToken(core)) {
          return emitRedacted();
        }
      } else if (pendingState === "standalone_token") {
        pendingState = "none";
        if (overflowed || looksLikeStandaloneTokenValue(core)) {
          return emitRedacted();
        }
      }
    }

    // 4. PEM header start (`-----BEGIN ... KEY-----`).
    if (rawToken.startsWith("-----BEGIN") || core.startsWith("-----BEGIN")) {
      inPemBlock = true;
      pemHeaderPending = !(
        rawToken.length > 10 &&
        (rawToken.endsWith("-----") || core.endsWith("-----"))
      );
      return emitRedacted();
    }

    // 5. URL tokens (embedded user:pass@, colon-less PAT@, query/fragment).
    const schemeSep = rawToken.indexOf("://");
    if (schemeSep > 0) {
      if (overflowed || isSensitiveUrlToken(rawToken)) {
        return emitRedacted();
      }
      const eqBeforeScheme = rawToken.indexOf("=");
      if (eqBeforeScheme > 0 && eqBeforeScheme < schemeSep) {
        const leftKey = toAsciiLower(
          stripOuterPunctuation(rawToken.slice(0, eqBeforeScheme)),
        );
        if (isSensitiveKeyName(leftKey)) {
          return emitRedacted();
        }
      }
      return emitNormal(rawToken, rawCount);
    }

    // 6. Glued `KEY=value` / `Header:value` or trailing `KEY:` / `KEY=`.
    const eqIdx = core.indexOf("=");
    const colonIdx = core.indexOf(":");
    let sepIdx = -1;
    if (eqIdx > 0 && colonIdx > 0) {
      sepIdx = Math.min(eqIdx, colonIdx);
    } else if (eqIdx > 0) {
      sepIdx = eqIdx;
    } else if (colonIdx > 0) {
      sepIdx = colonIdx;
    }
    if (sepIdx > 0) {
      const key = toAsciiLower(stripOuterPunctuation(core.slice(0, sepIdx)));
      const val = stripOuterPunctuation(core.slice(sepIdx + 1));
      const valLower = toAsciiLower(val);

      if (val.length === 0) {
        if (isSensitiveKeyName(key)) {
          pendingState =
            key === "authorization" ? "auth_header" : "expect_value";
          return emitRedacted();
        }
      } else {
        if (key === "authorization") {
          if (AUTH_SCHEME_KEYWORDS.has(valLower)) {
            pendingState = MULTI_PARAM_AUTH_SCHEMES.has(valLower)
              ? "auth_params_first"
              : "expect_value";
          }
          return emitRedacted();
        }
        if (
          overflowed ||
          isSensitiveKeyName(key) ||
          looksLikeSecretValue(val) ||
          isSensitiveUrlToken(val)
        ) {
          return emitRedacted();
        }
      }
    }

    // 7. Standalone secret prefixes & JWTs.
    if (looksLikeSecretValue(core)) {
      return emitRedacted();
    }

    // 8. Standalone auth scheme keywords (`Bearer <tok>`, `Basic <tok>`, `Token <tok>`).
    if (lower === "bearer") {
      pendingState = "standalone_bearer";
      return emitNormal(rawToken, rawCount);
    }
    if (lower === "basic") {
      pendingState = "standalone_basic";
      return emitNormal(rawToken, rawCount);
    }

    // 9. Standalone sensitive key (hold 1 token to confirm `KEY = val` / `KEY : val`).
    if (isSensitiveKeyName(lower)) {
      if (lower === "token") {
        // Also support `Token tok_123456` without `:`/`=`.
        heldKeyToken = { count: rawCount, key: lower, raw: rawToken };
        return true;
      }
      heldKeyToken = { count: rawCount, key: lower, raw: rawToken };
      return true;
    }

    return emitNormal(rawToken, rawCount);
  };

  const flushCurrentToken = (): boolean => {
    if (tokenCount === 0) return true;
    const current = token;
    const currentCount = tokenCount;
    const currentOverflowed = tokenOverflowed;
    token = "";
    tokenCount = 0;
    tokenOverflowed = false;

    // Special case: held standalone `Token` followed directly by a token-like value.
    if (
      heldKeyToken !== null &&
      heldKeyToken.key === "token" &&
      stripOuterPunctuation(current) !== "=" &&
      stripOuterPunctuation(current) !== ":"
    ) {
      const core = stripOuterPunctuation(current);
      if (currentOverflowed || looksLikeStandaloneTokenValue(core)) {
        const held = heldKeyToken;
        heldKeyToken = null;
        if (!emitNormal(held.raw, held.count)) return false;
        return emitRedacted();
      }
    }

    return processCompletedToken(current, currentCount, currentOverflowed);
  };

  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (isWhitespaceCodePoint(ch, cp)) {
      if (!flushCurrentToken()) {
        break;
      }
      if (truncated) {
        break;
      }
      continue;
    }
    if (isSkippedCodePoint(cp)) {
      continue;
    }

    if (tokenCount < MAX_TOKEN_BUFFER_CODE_POINTS) {
      token += ch;
      tokenCount += 1;
    } else {
      tokenOverflowed = true;
    }
  }

  const flushHeldKeyAtEnd = (): void => {
    if (heldKeyToken !== null) {
      const held = heldKeyToken;
      heldKeyToken = null;
      emitNormal(held.raw, held.count);
    }
  };

  if (!truncated) {
    flushCurrentToken();
  }
  if (!truncated) {
    flushHeldKeyAtEnd();
  }

  return truncated ? `${out}\u2026` : out;
}

/**
 * Single-pass O(n) zero-regex Unicode-safe initials extractor. Preserves
 * non-BMP emoji code points without splitting UTF-16 surrogate pairs and
 * ignores control characters, zero-width characters, and lone surrogates.
 */
export function extractSafeUnicodeInitials(name: string): string {
  if (typeof name !== "string" || !name) {
    return "?";
  }

  let wordCount = 0;
  let inWord = false;
  let firstWordFirst = "";
  let firstWordSecond = "";
  let lastWordFirst = "";

  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (isWhitespaceCodePoint(ch, cp)) {
      inWord = false;
      continue;
    }
    if (isSkippedCodePoint(cp)) {
      continue;
    }

    if (!inWord) {
      wordCount += 1;
      inWord = true;
      if (wordCount === 1) {
        firstWordFirst = ch;
      }
      lastWordFirst = ch;
    } else if (wordCount === 1 && !firstWordSecond) {
      firstWordSecond = ch;
    }
  }

  if (wordCount === 0) {
    return "?";
  }
  if (wordCount > 1) {
    return `${toAsciiUpperSingle(firstWordFirst)}${toAsciiUpperSingle(lastWordFirst)}`;
  }
  return `${toAsciiUpperSingle(firstWordFirst)}${firstWordSecond ? toAsciiUpperSingle(firstWordSecond) : ""}`;
}

/**
 * Strictly validates a URL `?trigger=` query parameter against the generated
 * `RecoverySnapshotTrigger` enum allowlist.
 */
export function parseValidRecoveryTriggerParam(
  raw: string | null | undefined,
): RecoverySnapshotTrigger | "" {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  return VALID_RECOVERY_SNAPSHOT_TRIGGERS.has(
    trimmed as RecoverySnapshotTrigger,
  )
    ? (trimmed as RecoverySnapshotTrigger)
    : "";
}

export interface DreamCurationInput {
  readonly curationStatus?: PersonalPulseDreamCurationStatus | null;
  readonly curationStatusError?: unknown;
  readonly curationStatusPending?: boolean;
  readonly edition?: PersonalMomentsEdition | null;
  readonly editionError?: unknown;
  readonly editionPending?: boolean;
  readonly snapshots?: RecoverySnapshotListResponse | null;
  readonly snapshotsError?: unknown;
  readonly snapshotsPending?: boolean;
  readonly runtimeAvailable?: boolean;
}

interface DreamCurationMetrics {
  readonly activeRuleCount: number;
  readonly autoNightlyEnabled: boolean | null;
  readonly shadowRuleCount: number;
  readonly cluesCount: number;
  readonly generating: boolean;
  readonly lastSynthesizedAt: string | null;
  readonly localMorningHour: number | null;
  readonly nightlySnapshotCount: number;
  readonly latestSnapshotAt: string | null;
  readonly latestSnapshotAssetCount: number | null;
  readonly latestSnapshotNote: string;
  readonly partialSourceUnavailable: boolean;
  readonly editionAvailable: boolean;
  readonly snapshotsAvailable: boolean;
  readonly snapshotsUnavailable: boolean;
}

export type DreamCurationSummary =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable" }
  | ({ readonly kind: "quiet_empty" } & DreamCurationMetrics)
  | ({ readonly kind: "active" } & DreamCurationMetrics);

function validSnapshots(
  response: RecoverySnapshotListResponse | null | undefined,
): RecoverySnapshotSummary[] {
  if (!response || !Array.isArray(response.items)) {
    return [];
  }
  return response.items.filter(
    (item): item is RecoverySnapshotSummary =>
      Boolean(item) && typeof item === "object" && typeof item.id === "string",
  );
}

function validDreamingRules(
  rawRules: readonly DreamingRule[] | null | undefined,
): DreamingRule[] {
  if (!Array.isArray(rawRules)) {
    return [];
  }
  return rawRules.filter(
    (rule): rule is DreamingRule =>
      Boolean(rule) && typeof rule === "object" && typeof rule.id === "string",
  );
}

function nonNegativeIntOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

/**
 * Pure projection from Personal Pulse Dream Curation Status (or legacy Moments
 * Edition) and Nightly Dreaming Recovery Snapshots into a discriminated
 * 4-state UI summary.
 */
export function deriveDreamCurationSummary(
  input: DreamCurationInput,
): DreamCurationSummary {
  if (input.runtimeAvailable === false) {
    return { kind: "unavailable" };
  }

  const statusOk = Boolean(input.curationStatus) && !input.curationStatusError;
  const legacyEditionOk = Boolean(input.edition) && !input.editionError;
  const editionOk = statusOk || legacyEditionOk;
  const snapshotsOk = Boolean(input.snapshots) && !input.snapshotsError;
  const editionFailed = statusOk
    ? false
    : Boolean(input.curationStatusError) || Boolean(input.editionError);
  const snapshotsFailed = Boolean(input.snapshotsError);
  const pulsePending = input.curationStatusPending ?? input.editionPending;

  if (!editionOk && !snapshotsOk) {
    if (editionFailed && snapshotsFailed) {
      return { kind: "unavailable" };
    }
    if (
      pulsePending === false &&
      input.snapshotsPending === false &&
      (editionFailed || snapshotsFailed)
    ) {
      return { kind: "unavailable" };
    }
    return { kind: "loading" };
  }

  let activeRuleCount = 0;
  let shadowRuleCount = 0;
  let cluesCount = 0;
  let autoNightlyEnabled: boolean | null = null;
  let localMorningHour: number | null = null;
  let lastSynthesizedAt: string | null = null;
  let generating = false;

  if (statusOk && input.curationStatus) {
    const rules = validDreamingRules(input.curationStatus.dreaming_rules);
    let derivedActive = 0;
    let derivedShadow = 0;
    for (const rule of rules) {
      if (rule.status === "active") {
        derivedActive += 1;
      } else {
        derivedShadow += 1;
      }
    }
    activeRuleCount =
      nonNegativeIntOrNull(input.curationStatus.active_proactive_rules) ??
      derivedActive;
    shadowRuleCount =
      nonNegativeIntOrNull(input.curationStatus.shadow_proactive_rules) ??
      derivedShadow;
    cluesCount = nonNegativeIntOrNull(input.curationStatus.clues_count) ?? 0;
    autoNightlyEnabled =
      typeof input.curationStatus.auto_nightly_enabled === "boolean"
        ? input.curationStatus.auto_nightly_enabled
        : null;
    const rawHour = nonNegativeIntOrNull(
      input.curationStatus.local_morning_hour,
    );
    localMorningHour = rawHour !== null && rawHour <= 23 ? rawHour : null;
    lastSynthesizedAt =
      typeof input.curationStatus.last_synthesized_at === "string" &&
      input.curationStatus.last_synthesized_at
        ? input.curationStatus.last_synthesized_at
        : null;
    generating = input.curationStatus.generating === true;
  } else if (legacyEditionOk && input.edition) {
    const rules = validDreamingRules(input.edition.dreaming_rules);
    for (const rule of rules) {
      if (rule.status === "active") {
        activeRuleCount += 1;
      } else {
        shadowRuleCount += 1;
      }
    }
    cluesCount = nonNegativeIntOrNull(input.edition.clues_count) ?? 0;
    lastSynthesizedAt =
      typeof input.edition.generated_at === "string" &&
      input.edition.generated_at
        ? input.edition.generated_at
        : null;
    generating = input.edition.generating === true;
  }

  const snapshotItems = snapshotsOk ? validSnapshots(input.snapshots) : [];
  const totalFromServer =
    snapshotsOk &&
    typeof input.snapshots?.total_count === "number" &&
    Number.isFinite(input.snapshots.total_count) &&
    input.snapshots.total_count >= 0
      ? Math.floor(input.snapshots.total_count)
      : snapshotItems.length;
  const nightlySnapshotCount = Math.max(totalFromServer, snapshotItems.length);

  const latestSnapshot = snapshotItems[0];
  const latestSnapshotAt =
    typeof latestSnapshot?.created_at === "string" && latestSnapshot.created_at
      ? latestSnapshot.created_at
      : null;
  const latestSnapshotAssetCount =
    typeof latestSnapshot?.asset_count === "number" &&
    Number.isFinite(latestSnapshot.asset_count)
      ? Math.max(0, Math.floor(latestSnapshot.asset_count))
      : null;
  const latestSnapshotNote =
    typeof latestSnapshot?.note === "string"
      ? sanitizeDreamExcerpt(latestSnapshot.note, 96)
      : "";

  const partialSourceUnavailable =
    (editionOk && snapshotsFailed) || (snapshotsOk && editionFailed);

  const metrics: DreamCurationMetrics = {
    activeRuleCount,
    autoNightlyEnabled,
    cluesCount,
    editionAvailable: editionOk,
    generating,
    lastSynthesizedAt,
    latestSnapshotAssetCount,
    latestSnapshotAt,
    latestSnapshotNote,
    localMorningHour,
    nightlySnapshotCount,
    partialSourceUnavailable,
    shadowRuleCount,
    snapshotsAvailable: snapshotsOk,
    snapshotsUnavailable: snapshotsFailed,
  };

  const hasActivity =
    activeRuleCount > 0 ||
    shadowRuleCount > 0 ||
    cluesCount > 0 ||
    nightlySnapshotCount > 0;

  return {
    kind: hasActivity ? "active" : "quiet_empty",
    ...metrics,
  };
}
