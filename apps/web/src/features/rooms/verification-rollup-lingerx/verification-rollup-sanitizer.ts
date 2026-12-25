import {
  sanitizeSideChatText,
  truncateCodePoints,
} from "../side-chat/clarity-lingerx/side-chat-title-model";

const MAX_LINEAR_SCAN_CHARS = 65_536;
const MAX_DEFAULT_CODE_POINTS = 220;
const MAX_IDENTIFIER_LEN = 64;
const DEFAULT_REDACTED_PLACEHOLDER = "[redacted]";

export const GLUED_SECRET_PREFIXES: readonly {
  readonly prefix: string;
  readonly minTailLength: number;
}[] = [
  { minTailLength: 4, prefix: "github_pat_" },
  { minTailLength: 4, prefix: "pk_live_" },
  { minTailLength: 4, prefix: "pk_test_" },
  { minTailLength: 4, prefix: "rk_live_" },
  { minTailLength: 4, prefix: "rk_test_" },
  { minTailLength: 4, prefix: "glpat-" },
  { minTailLength: 4, prefix: "whsec_" },
  { minTailLength: 4, prefix: "xoxb-" },
  { minTailLength: 4, prefix: "xoxp-" },
  { minTailLength: 4, prefix: "xoxa-" },
  { minTailLength: 4, prefix: "xoxr-" },
  { minTailLength: 4, prefix: "xoxs-" },
  { minTailLength: 4, prefix: "ghp_" },
  { minTailLength: 4, prefix: "gho_" },
  { minTailLength: 4, prefix: "ghu_" },
  { minTailLength: 4, prefix: "ghs_" },
  { minTailLength: 4, prefix: "ghr_" },
  { minTailLength: 4, prefix: "npm_" },
  { minTailLength: 4, prefix: "sk-" },
  { minTailLength: 12, prefix: "AIza" },
  { minTailLength: 12, prefix: "AKIA" },
  { minTailLength: 12, prefix: "ASIA" },
];

const EXACT_SENSITIVE_KEY_NAMES = new Set([
  "x-auth-token",
  "proxy-authorization",
  "client_secret",
  "clientsecret",
  "refresh_token",
  "refreshtoken",
  "session_token",
  "sessiontoken",
  "authorization",
  "access_token",
  "accesstoken",
  "private_key",
  "privatekey",
  "oauth_token",
  "oauthtoken",
  "auth_token",
  "authtoken",
  "db_password",
  "dbpassword",
  "x-api-key",
  "set-cookie",
  "credential",
  "credentials",
  "password",
  "api_key",
  "apikey",
  "passwd",
  "secret",
  "cookie",
  "token",
]);

const SENSITIVE_KEY_TERMINAL_WORDS = new Set([
  "secret",
  "secrets",
  "password",
  "passwd",
  "pwd",
  "token",
  "apikey",
  "credential",
  "credentials",
  "cookie",
]);

const SENSITIVE_KEY_COMPOUND_PREFIXES = new Set([
  "api",
  "private",
  "access",
  "secret",
  "signing",
  "auth",
  "encryption",
  "master",
  "session",
  "client",
  "webhook",
  "jwt",
  "oauth",
]);

export const SENSITIVE_URL_PARAM_NAMES = new Set([
  "api_key",
  "apikey",
  "token",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "id_token",
  "idtoken",
  "session_token",
  "sessiontoken",
  "auth",
  "auth_token",
  "authtoken",
  "key",
  "secret",
  "client_secret",
  "clientsecret",
  "password",
  "passwd",
  "pwd",
  "sig",
  "signature",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-goog-signature",
  "x-goog-credential",
  "credential",
  "bearer",
  "private_key",
  "privatekey",
  "jwt",
  "oauth_token",
  "oauthtoken",
  "session_key",
  "access_key",
  "aws_secret_access_key",
]);

const AUTH_MULTI_PARAM_SCHEMES = new Set([
  "digest",
  "oauth",
  "aws4-hmac-sha256",
  "hawk",
]);

const AUTH_SINGLE_VALUE_SCHEMES = new Set([
  "bearer",
  "basic",
  "token",
  "apikey",
  "hoba",
  "mutual",
  "negotiate",
  "scram-sha-256",
]);

const UNSAFE_URI_SCHEMES: readonly string[] = [
  "javascript:",
  "vbscript:",
  "data:",
  "file:",
];

const URL_SCHEMES: readonly string[] = [
  "https://",
  "http://",
  "ftp://",
  "ssh://",
  "postgres://",
  "postgresql://",
  "mysql://",
  "redis://",
  "mongodb://",
  "amqp://",
];

const BENIGN_SSH_USERNAMES = new Set([
  "git",
  "hg",
  "svn",
  "ubuntu",
  "root",
  "admin",
  "ec2-user",
  "deploy",
  "ci",
  "runner",
  "user",
]);

function isAsciiUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAsciiLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isAsciiLetter(code: number): boolean {
  return isAsciiUpper(code) || isAsciiLower(code);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiAlphaNum(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code);
}

function isIdentChar(code: number): boolean {
  return isAsciiAlphaNum(code) || code === 0x5f || code === 0x2d; // _ -
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x00a0 ||
    code === 0x3000
  );
}

function isSecretValueChar(code: number): boolean {
  return (
    isAsciiAlphaNum(code) ||
    code === 0x2d || // -
    code === 0x5f || // _
    code === 0x2e || // .
    code === 0x2b || // +
    code === 0x2f || // /
    code === 0x3d || // =
    code === 0x7e // ~
  );
}

function isUriStopChar(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 0x29 || // )
    code === 0x5d || // ]
    code === 0x7d || // }
    code === 0x22 || // "
    code === 0x27 || // '
    code === 0x60 || // `
    code === 0x3c || // <
    code === 0x3e // >
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isControlOrBidi(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200b ||
    code === 0x200c ||
    code === 0x200e ||
    code === 0x200f ||
    code === 0x2060 ||
    code === 0xfeff ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/**
 * Strips lone UTF-16 surrogates and control/bidi characters in a single linear
 * pass while preserving every valid non-BMP surrogate pair intact.
 */
function cleanUtf16Linear(raw: string, maxChars: number): string {
  const limit = Math.min(raw.length, maxChars);
  let out = "";
  for (let i = 0; i < limit; ) {
    const code = raw.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < limit && isLowSurrogate(raw.charCodeAt(i + 1))) {
        out += raw.slice(i, i + 2);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code) || isControlOrBidi(code)) {
      i += 1;
      continue;
    }
    out += raw[i]!;
    i += 1;
  }
  return out;
}

function trimTrailingSentencePunct(
  text: string,
  start: number,
  end: number,
): number {
  let cursor = end;
  while (cursor > start) {
    const c = text.charCodeAt(cursor - 1);
    if (c === 0x2e || c === 0x2c || c === 0x3b || c === 0x3a) {
      cursor -= 1;
    } else {
      break;
    }
  }
  return cursor;
}

function matchesAtCaseInsensitive(
  lower: string,
  index: number,
  needle: string,
): boolean {
  if (index + needle.length > lower.length) return false;
  return lower.startsWith(needle, index);
}

function matchesAtExact(text: string, index: number, needle: string): boolean {
  if (index + needle.length > text.length) return false;
  return text.startsWith(needle, index);
}

/**
 * Splits snake_case, SCREAMING_SNAKE, kebab-case, and camelCase identifiers
 * into lowercase word segments in O(len) time (bounded to 64 chars).
 */
export function isSensitiveKeyIdentifier(ident: string): boolean {
  if (!ident || ident.length > MAX_IDENTIFIER_LEN) return false;
  const lower = ident.toLowerCase();
  if (EXACT_SENSITIVE_KEY_NAMES.has(lower)) return true;

  const words: string[] = [];
  let segStart = 0;
  for (let i = 0; i < ident.length; i += 1) {
    const code = ident.charCodeAt(i);
    if (code === 0x5f || code === 0x2d) {
      if (i > segStart) words.push(ident.slice(segStart, i).toLowerCase());
      segStart = i + 1;
      continue;
    }
    if (
      i > segStart &&
      isAsciiUpper(code) &&
      isAsciiLower(ident.charCodeAt(i - 1))
    ) {
      words.push(ident.slice(segStart, i).toLowerCase());
      segStart = i;
    }
  }
  if (segStart < ident.length) {
    words.push(ident.slice(segStart).toLowerCase());
  }
  if (words.length === 0) return false;

  const last = words[words.length - 1]!;
  if (SENSITIVE_KEY_TERMINAL_WORDS.has(last)) return true;

  if (last === "key" && words.length >= 2) {
    const prev = words[words.length - 2]!;
    if (SENSITIVE_KEY_COMPOUND_PREFIXES.has(prev)) return true;
    // Catches multi-word env vars like AWS_SECRET_ACCESS_KEY.
    if (words.includes("secret") || words.includes("private")) return true;
  }

  return false;
}

/**
 * Distinguishes real Base64 Basic auth credentials (`dXNlcjpwYXNz`,
 * `YWxhZGRpbjpvcGVuc2VzYW1l`, `Zm9vOmJhcg==`) from ordinary English prose
 * (`Basic check`, `Basic verification`, `Basic Configuration`).
 */
function looksLikeBase64Credential(token: string): boolean {
  if (token.length < 8) return false;
  let hasDigit = false;
  let hasBase64Punct = false;
  let hasMidUpper = false;
  let hasLower = false;
  for (let i = 0; i < token.length; i += 1) {
    const c = token.charCodeAt(i);
    if (isAsciiDigit(c)) {
      hasDigit = true;
    } else if (c === 0x2b || c === 0x2f || c === 0x3d) {
      hasBase64Punct = true;
    } else if (isAsciiUpper(c)) {
      if (i > 0) hasMidUpper = true;
    } else if (isAsciiLower(c)) {
      hasLower = true;
    } else if (c !== 0x2d && c !== 0x5f) {
      return false;
    }
  }
  return (
    hasBase64Punct ||
    (hasDigit && (hasLower || hasMidUpper)) ||
    (hasMidUpper && hasLower)
  );
}

/**
 * Checks whether a single line following an unclosed `-----BEGIN ...-----`
 * header is contiguous PEM header metadata or Base64 key body.
 */
function isUnclosedPemContinuationLine(
  trimmed: string,
  alreadySawBody: boolean,
): { readonly match: boolean; readonly isHeader: boolean } {
  if (!trimmed) return { isHeader: false, match: false };
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("proc-type:") ||
    lower.startsWith("dek-info:") ||
    lower.startsWith("version:") ||
    lower.startsWith("comment:")
  ) {
    return { isHeader: true, match: true };
  }
  let b64Chars = 0;
  let hasEqual = false;
  let hasDigit = false;
  let hasMidUpper = false;
  let hasPlusOrSlash = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const c = trimmed.charCodeAt(i);
    if (isAsciiDigit(c)) {
      hasDigit = true;
      b64Chars += 1;
    } else if (isAsciiUpper(c)) {
      if (i > 0) hasMidUpper = true;
      b64Chars += 1;
    } else if (isAsciiLower(c) || c === 0x2d || c === 0x5f) {
      b64Chars += 1;
    } else if (c === 0x2b || c === 0x2f) {
      hasPlusOrSlash = true;
      b64Chars += 1;
    } else if (c === 0x3d) {
      hasEqual = true;
      b64Chars += 1;
    } else {
      return { isHeader: false, match: false };
    }
  }
  const match =
    b64Chars >= 16 ||
    (hasEqual && b64Chars >= 4) ||
    (alreadySawBody &&
      b64Chars >= 4 &&
      (hasDigit || hasMidUpper || hasPlusOrSlash));
  return { isHeader: false, match };
}

/**
 * Checks whether `value` contains or begins with a known secret token prefix
 * or a 3-part JWT (`eyJ... . ... . ...`) in linear O(n) time.
 */
export function containsSecretPrefixOrJwt(value: string): boolean {
  if (!value) return false;
  const len = value.length;
  for (let i = 0; i < len; i += 1) {
    const prev = i > 0 ? value.charCodeAt(i - 1) : 0;
    if (i > 0 && isAsciiAlphaNum(prev)) continue;
    if (matchesAtExact(value, i, "eyJ")) {
      let end = i + 3;
      let dots = 0;
      while (end < len && isSecretValueChar(value.charCodeAt(end))) {
        if (value.charCodeAt(end) === 0x2e) dots += 1;
        end += 1;
      }
      if (dots >= 2 && end - i >= 16) return true;
    }
    for (const spec of GLUED_SECRET_PREFIXES) {
      if (!matchesAtExact(value, i, spec.prefix)) continue;
      let end = i + spec.prefix.length;
      while (end < len && isSecretValueChar(value.charCodeAt(end))) {
        end += 1;
      }
      if (end - (i + spec.prefix.length) >= spec.minTailLength) return true;
    }
  }
  return false;
}

/**
 * Matches a URI scheme at `start` even when obfuscated with embedded ASCII
 * tabs/CR/LF (`java\tscript:`, `da\r\nta:`, `vb\tscript:`), returning the
 * index immediately after `:` or `-1` on mismatch.
 */
function matchObfuscatedScheme(
  lower: string,
  start: number,
  schemeWithColon: string,
): number {
  const len = lower.length;
  let textIdx = start;
  let schemeIdx = 0;
  let skippedControls = 0;
  while (schemeIdx < schemeWithColon.length && textIdx < len) {
    const c = lower.charCodeAt(textIdx);
    if (c === 0x09 || c === 0x0a || c === 0x0d) {
      // Do not consume leading whitespace before the first scheme char.
      if (schemeIdx === 0) return -1;
      skippedControls += 1;
      if (skippedControls > 16) return -1;
      textIdx += 1;
      continue;
    }
    if (c !== schemeWithColon.charCodeAt(schemeIdx)) return -1;
    textIdx += 1;
    schemeIdx += 1;
  }
  return schemeIdx === schemeWithColon.length ? textIdx : -1;
}

/**
 * Scrubs sensitive query/fragment parameters inside an otherwise valid URL
 * token in O(url.length) time, returning either `null` (no changes needed) or
 * the redacted URL string.
 */
function scrubUrlQueryAndFragment(
  urlToken: string,
  placeholder: string,
): string | null {
  const qIdx = urlToken.indexOf("?");
  const hIdx = urlToken.indexOf("#");
  if (qIdx === -1 && hIdx === -1) return null;

  const firstSuffix =
    qIdx !== -1 && hIdx !== -1
      ? Math.min(qIdx, hIdx)
      : qIdx !== -1
        ? qIdx
        : hIdx;

  const prefix = urlToken.slice(0, firstSuffix);
  let changed = false;

  const scrubSegment = (segment: string): string => {
    const pairs = segment.split("&");
    const outPairs: string[] = [];
    for (const pair of pairs) {
      if (!pair) {
        outPairs.push(pair);
        continue;
      }
      const eq = pair.indexOf("=");
      if (eq === -1) {
        if (containsSecretPrefixOrJwt(pair)) {
          changed = true;
          outPairs.push(placeholder);
        } else {
          outPairs.push(pair);
        }
        continue;
      }
      const rawName = pair.slice(0, eq);
      const rawVal = pair.slice(eq + 1);
      const lowerName = rawName.toLowerCase();
      if (
        SENSITIVE_URL_PARAM_NAMES.has(lowerName) ||
        isSensitiveKeyIdentifier(rawName) ||
        containsSecretPrefixOrJwt(rawVal)
      ) {
        changed = true;
        outPairs.push(`${rawName}=${placeholder}`);
      } else {
        outPairs.push(pair);
      }
    }
    return outPairs.join("&");
  };

  let rebuilt = prefix;
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
    const queryEnd = hIdx !== -1 ? hIdx : urlToken.length;
    rebuilt += `?${scrubSegment(urlToken.slice(qIdx + 1, queryEnd))}`;
    if (hIdx !== -1) {
      rebuilt += `#${scrubSegment(urlToken.slice(hIdx + 1))}`;
    }
  } else if (hIdx !== -1) {
    rebuilt += `#${scrubSegment(urlToken.slice(hIdx + 1))}`;
  }

  return changed ? rebuilt : null;
}

/**
 * Consumes comma/space-separated `key=val` / `key="quoted val"` parameters
 * following multi-parameter Authorization schemes (`Digest`, `OAuth`,
 * `AWS4-HMAC-SHA256`, `Hawk`) on the current line in strictly linear time.
 */
function consumeAuthParamPairs(text: string, start: number): number {
  const len = text.length;
  let cursor = start;
  let consumedAny = false;

  while (cursor < len) {
    const save = cursor;
    while (
      cursor < len &&
      (text.charCodeAt(cursor) === 0x20 ||
        text.charCodeAt(cursor) === 0x09 ||
        text.charCodeAt(cursor) === 0x2c)
    ) {
      cursor += 1;
    }
    if (
      cursor >= len ||
      text.charCodeAt(cursor) === 0x0a ||
      text.charCodeAt(cursor) === 0x0d
    ) {
      return consumedAny ? save : start;
    }
    // Look for `paramName=value` or `paramName="quoted value"`.
    const nameStart = cursor;
    while (
      cursor < len &&
      cursor - nameStart < 48 &&
      isIdentChar(text.charCodeAt(cursor))
    ) {
      cursor += 1;
    }
    if (
      cursor === nameStart ||
      cursor >= len ||
      text.charCodeAt(cursor) !== 0x3d
    ) {
      return consumedAny ? save : start;
    }
    cursor += 1; // skip '='
    if (
      cursor < len &&
      (text.charCodeAt(cursor) === 0x22 || text.charCodeAt(cursor) === 0x27)
    ) {
      const q = text.charCodeAt(cursor);
      cursor += 1;
      while (cursor < len) {
        const c = text.charCodeAt(cursor);
        if (c === 0x5c && cursor + 1 < len) {
          cursor += 2;
          continue;
        }
        if (c === q) {
          cursor += 1;
          break;
        }
        if (c === 0x0a || c === 0x0d) break;
        cursor += 1;
      }
    } else {
      while (
        cursor < len &&
        !isUriStopChar(text.charCodeAt(cursor)) &&
        text.charCodeAt(cursor) !== 0x2c &&
        text.charCodeAt(cursor) !== 0x3b
      ) {
        cursor += 1;
      }
    }
    consumedAny = true;
  }

  return cursor;
}

/**
 * Single-pass O(n) zero-ReDoS scrubber for:
 * - Closed and unclosed multi-line PEM private/public key blocks
 * - Obfuscated & illegal URI schemes (`javascript:`, `java\tscript:`, `data:`, `vbscript:`, `file:`, empty `mailto:`)
 * - URL credentials (`user:pass@host`, colon-less PAT URLs, query/fragment secrets)
 * - Glued JWTs and secret token prefixes (`sk-`, `ghp_`, `glpat-`, `AKIA`, `AIza`, etc.)
 * - Multi-protocol `Authorization:` (`Bearer`/`Basic`/`Token`/`ApiKey`/`OAuth`/`Digest`) & standalone `Basic <base64>`
 * - Env vars (`AWS_SECRET_ACCESS_KEY=...`) & camelCase/snake_case sensitive keys (`accessToken=`, `clientSecret=`, `dbPassword=`, `apiKey=`, `privateKey=`, `refreshToken=`, `sessionToken=`)
 */
export function redactGluedSecretsLinear(
  raw: string,
  placeholder = DEFAULT_REDACTED_PLACEHOLDER,
): string {
  if (!raw) return "";
  const text = cleanUtf16Linear(raw, MAX_LINEAR_SCAN_CHARS);
  if (!text) return "";
  const lower = text.toLowerCase();
  const len = text.length;
  const parts: string[] = [];
  let lastEmit = 0;

  const emitReplacement = (from: number, to: number, replacement: string) => {
    if (from > lastEmit) {
      parts.push(text.slice(lastEmit, from));
    }
    if (
      replacement !== placeholder ||
      parts[parts.length - 1] !== placeholder
    ) {
      parts.push(replacement);
    }
    lastEmit = to;
  };

  let i = 0;
  while (i < len) {
    const prevCode = i > 0 ? text.charCodeAt(i - 1) : 0;
    const atAlphaNumBoundary = i === 0 || !isAsciiAlphaNum(prevCode);
    const atIdentBoundary = i === 0 || !isIdentChar(prevCode);

    // 1. PEM private/public key blocks (closed OR unclosed multi-line).
    if (
      text.charCodeAt(i) === 0x2d &&
      matchesAtCaseInsensitive(lower, i, "-----begin")
    ) {
      const endMarker = lower.indexOf("-----end", i + 10);
      let stop: number;
      if (endMarker !== -1) {
        const closingDashes = text.indexOf("-----", endMarker + 8);
        stop = closingDashes !== -1 ? closingDashes + 5 : len;
      } else {
        // Unclosed PEM: consume the header line and all contiguous PEM/Base64 body lines.
        const firstNl = text.indexOf("\n", i);
        if (firstNl === -1) {
          stop = len;
        } else {
          let cursor = firstNl + 1;
          let sawHeader = false;
          let sawBody = false;
          while (cursor < len) {
            const nextNl = text.indexOf("\n", cursor);
            const lineEnd = nextNl === -1 ? len : nextNl;
            const trimmed = text.slice(cursor, lineEnd).trim();
            if (!trimmed && sawHeader && !sawBody && nextNl !== -1) {
              // Encrypted PEM allows a single blank line between headers and Base64 body.
              const afterBlankEnd = text.indexOf("\n", nextNl + 1);
              const peekTrimmed = text
                .slice(nextNl + 1, afterBlankEnd === -1 ? len : afterBlankEnd)
                .trim();
              if (isUnclosedPemContinuationLine(peekTrimmed, false).match) {
                cursor = nextNl + 1;
                continue;
              }
            }
            const lineCheck = isUnclosedPemContinuationLine(trimmed, sawBody);
            if (!lineCheck.match) {
              break;
            }
            if (lineCheck.isHeader) sawHeader = true;
            else sawBody = true;
            cursor = nextNl === -1 ? len : nextNl + 1;
          }
          stop = cursor;
        }
      }
      emitReplacement(i, stop, placeholder);
      i = stop;
      continue;
    }

    // 2. Illegal URI schemes (including ASCII control/tab-obfuscated `java\tscript:`) and empty `mailto:`.
    if (atAlphaNumBoundary) {
      let matchedUnsafe = false;
      for (const scheme of UNSAFE_URI_SCHEMES) {
        const afterColon = matchObfuscatedScheme(lower, i, scheme);
        if (afterColon !== -1) {
          let end = afterColon;
          const openedWithParen = prevCode === 0x28;
          const closingQuote =
            prevCode === 0x22 || prevCode === 0x27 || prevCode === 0x60
              ? prevCode
              : 0;
          let parenDepth = 0;
          while (end < len) {
            const c = text.charCodeAt(end);
            if (isWhitespaceCode(c)) break;
            if (closingQuote && c === closingQuote) break;
            if (openedWithParen) {
              if (c === 0x28) parenDepth += 1;
              else if (c === 0x29) {
                if (parenDepth === 0) break;
                parenDepth -= 1;
              }
            }
            end += 1;
          }
          emitReplacement(i, end, placeholder);
          i = end;
          matchedUnsafe = true;
          break;
        }
      }
      if (matchedUnsafe) continue;

      const afterMailto = matchObfuscatedScheme(lower, i, "mailto:");
      if (afterMailto !== -1) {
        let end = afterMailto;
        while (end < len && !isUriStopChar(text.charCodeAt(end))) {
          end += 1;
        }
        const address = text.slice(afterMailto, end);
        const queryIdx = address.indexOf("?");
        const target = (
          queryIdx >= 0 ? address.slice(0, queryIdx) : address
        ).trim();
        const atIdx = target.indexOf("@");
        const validMailto =
          atIdx > 0 &&
          atIdx < target.length - 2 &&
          target.indexOf(".", atIdx + 1) > atIdx + 1;
        if (!validMailto) {
          emitReplacement(i, end, placeholder);
          i = end;
          continue;
        }
      }
    }

    // 3. URL authority credentials (`user:pass@host`, colon-less PAT URLs) and query/fragment secrets.
    if (atAlphaNumBoundary) {
      let matchedScheme: string | null = null;
      for (const scheme of URL_SCHEMES) {
        if (matchesAtCaseInsensitive(lower, i, scheme)) {
          matchedScheme = scheme;
          break;
        }
      }
      if (matchedScheme) {
        const authStart = i + matchedScheme.length;
        let urlEnd = authStart;
        let authEnd = -1;
        while (urlEnd < len && !isUriStopChar(text.charCodeAt(urlEnd))) {
          const c = text.charCodeAt(urlEnd);
          if (authEnd === -1 && (c === 0x2f || c === 0x3f || c === 0x23)) {
            authEnd = urlEnd;
          }
          urlEnd += 1;
        }
        if (authEnd === -1) authEnd = urlEnd;
        const atIdx = text.lastIndexOf("@", authEnd - 1);
        if (atIdx > authStart) {
          const userinfo = text.slice(authStart, atIdx);
          const hasColon = userinfo.includes(":");
          const benignSsh =
            matchedScheme === "ssh://" &&
            !hasColon &&
            BENIGN_SSH_USERNAMES.has(userinfo.toLowerCase());
          if (!benignSsh) {
            emitReplacement(i, urlEnd, placeholder);
            i = urlEnd;
            continue;
          }
        }
        // Scrub secret query/fragment params inside otherwise safe URLs.
        const urlToken = text.slice(i, urlEnd);
        const scrubbedUrl = scrubUrlQueryAndFragment(urlToken, placeholder);
        if (scrubbedUrl !== null) {
          emitReplacement(i, urlEnd, scrubbedUrl);
          i = urlEnd;
          continue;
        }
        // Advance past clean URL (e.g. `ssh://git@github.com/...`) so its components are not double-scanned.
        i = urlEnd;
        continue;
      }
    }

    // 4. Glued JWT (`eyJ... . ... . ...`).
    if (atAlphaNumBoundary && matchesAtExact(text, i, "eyJ")) {
      let end = i + 3;
      let dots = 0;
      while (end < len && isSecretValueChar(text.charCodeAt(end))) {
        if (text.charCodeAt(end) === 0x2e) dots += 1;
        end += 1;
      }
      const trimmedEnd = trimTrailingSentencePunct(text, i, end);
      if (dots >= 2 && trimmedEnd - i >= 16) {
        emitReplacement(i, trimmedEnd, placeholder);
        i = trimmedEnd;
        continue;
      }
    }

    // 5. Glued secret prefixes (`sk-...`, `ghp_...`, `glpat-...`, `xoxb-...`, `AIza...`, `AKIA...`, etc.).
    if (atAlphaNumBoundary) {
      let matchedPrefix = false;
      for (const spec of GLUED_SECRET_PREFIXES) {
        if (!matchesAtExact(text, i, spec.prefix)) continue;
        let end = i + spec.prefix.length;
        while (end < len && isSecretValueChar(text.charCodeAt(end))) {
          end += 1;
        }
        const trimmedEnd = trimTrailingSentencePunct(text, i, end);
        if (trimmedEnd - (i + spec.prefix.length) >= spec.minTailLength) {
          emitReplacement(i, trimmedEnd, placeholder);
          i = trimmedEnd;
          matchedPrefix = true;
          break;
        }
      }
      if (matchedPrefix) continue;
    }

    // 6. Standalone `Bearer <token>` and `Basic <base64>`.
    if (atIdentBoundary) {
      if (matchesAtCaseInsensitive(lower, i, "bearer")) {
        let sep = i + 6;
        while (sep < len && text.charCodeAt(sep) === 0x20) sep += 1;
        if (
          sep < len &&
          (text.charCodeAt(sep) === 0x3a || text.charCodeAt(sep) === 0x3d)
        ) {
          sep += 1;
          while (sep < len && text.charCodeAt(sep) === 0x20) sep += 1;
        }
        if (
          sep > i + 6 &&
          sep < len &&
          isSecretValueChar(text.charCodeAt(sep))
        ) {
          let end = sep;
          while (end < len && isSecretValueChar(text.charCodeAt(end))) {
            end += 1;
          }
          const trimmedEnd = trimTrailingSentencePunct(text, sep, end);
          if (trimmedEnd > sep) {
            emitReplacement(i, trimmedEnd, placeholder);
            i = trimmedEnd;
            continue;
          }
        }
      }

      if (matchesAtCaseInsensitive(lower, i, "basic")) {
        let sep = i + 5;
        let explicitSep = false;
        while (sep < len && text.charCodeAt(sep) === 0x20) sep += 1;
        if (
          sep < len &&
          (text.charCodeAt(sep) === 0x3a || text.charCodeAt(sep) === 0x3d)
        ) {
          explicitSep = true;
          sep += 1;
          while (sep < len && text.charCodeAt(sep) === 0x20) sep += 1;
        }
        if (
          sep > i + 5 &&
          sep < len &&
          isSecretValueChar(text.charCodeAt(sep))
        ) {
          let end = sep;
          while (end < len && isSecretValueChar(text.charCodeAt(end))) {
            end += 1;
          }
          const trimmedEnd = trimTrailingSentencePunct(text, sep, end);
          const candidate = text.slice(sep, trimmedEnd);
          if (
            trimmedEnd > sep &&
            (explicitSep || looksLikeBase64Credential(candidate))
          ) {
            emitReplacement(i, trimmedEnd, placeholder);
            i = trimmedEnd;
            continue;
          }
        }
      }
    }

    // 7. Sensitive `key=value` / `key:value` assignments (env vars, camelCase, snake_case, multi-protocol Authorization).
    if (
      atIdentBoundary &&
      (isAsciiLetter(text.charCodeAt(i)) || text.charCodeAt(i) === 0x5f)
    ) {
      let identEnd = i;
      while (
        identEnd < len &&
        identEnd - i < MAX_IDENTIFIER_LEN &&
        isIdentChar(text.charCodeAt(identEnd))
      ) {
        identEnd += 1;
      }
      const ident = text.slice(i, identEnd);
      if (isSensitiveKeyIdentifier(ident)) {
        let cursor = identEnd;
        if (
          (prevCode === 0x22 || prevCode === 0x27) &&
          cursor < len &&
          text.charCodeAt(cursor) === prevCode
        ) {
          cursor += 1;
        }
        while (cursor < len && text.charCodeAt(cursor) === 0x20) cursor += 1;
        if (cursor < len) {
          const sepCode = text.charCodeAt(cursor);
          if (sepCode === 0x3d || sepCode === 0x3a || sepCode === 0xff1a) {
            cursor += 1;
            while (cursor < len && text.charCodeAt(cursor) === 0x20) {
              cursor += 1;
            }
            const lowerIdent = ident.toLowerCase();
            const isAuthHeader =
              lowerIdent === "authorization" ||
              lowerIdent === "proxy-authorization";

            // Check optional nested auth scheme (Bearer / Basic / Token / ApiKey / OAuth / Digest / AWS4-HMAC-SHA256).
            if (isAuthHeader) {
              let schemeEnd = cursor;
              while (
                schemeEnd < len &&
                schemeEnd - cursor < 24 &&
                isIdentChar(text.charCodeAt(schemeEnd))
              ) {
                schemeEnd += 1;
              }
              const schemeWord = lower.slice(cursor, schemeEnd);
              if (
                schemeEnd > cursor &&
                schemeEnd < len &&
                (text.charCodeAt(schemeEnd) === 0x20 ||
                  text.charCodeAt(schemeEnd) === 0x09)
              ) {
                if (AUTH_MULTI_PARAM_SCHEMES.has(schemeWord)) {
                  let afterScheme = schemeEnd;
                  while (
                    afterScheme < len &&
                    (text.charCodeAt(afterScheme) === 0x20 ||
                      text.charCodeAt(afterScheme) === 0x09)
                  ) {
                    afterScheme += 1;
                  }
                  const paramsEnd = consumeAuthParamPairs(text, afterScheme);
                  if (paramsEnd > afterScheme) {
                    emitReplacement(i, paramsEnd, placeholder);
                    i = paramsEnd;
                    continue;
                  }
                  // Fallback for single opaque token after OAuth/Digest/Hawk.
                  let tokEnd = afterScheme;
                  while (
                    tokEnd < len &&
                    !isUriStopChar(text.charCodeAt(tokEnd)) &&
                    text.charCodeAt(tokEnd) !== 0x3b
                  ) {
                    tokEnd += 1;
                  }
                  if (tokEnd > afterScheme) {
                    emitReplacement(i, tokEnd, placeholder);
                    i = tokEnd;
                    continue;
                  }
                } else if (AUTH_SINGLE_VALUE_SCHEMES.has(schemeWord)) {
                  cursor = schemeEnd;
                  while (cursor < len && text.charCodeAt(cursor) === 0x20) {
                    cursor += 1;
                  }
                }
              }
            }

            // Consume quoted or unquoted value.
            const quote =
              cursor < len &&
              (text.charCodeAt(cursor) === 0x22 ||
                text.charCodeAt(cursor) === 0x27)
                ? text.charCodeAt(cursor)
                : 0;
            if (quote) cursor += 1;
            const valueStart = cursor;
            while (cursor < len) {
              const c = text.charCodeAt(cursor);
              if (quote) {
                if (c === quote) {
                  cursor += 1;
                  break;
                }
                if (c === 0x0a || c === 0x0d) break;
                cursor += 1;
              } else {
                if (isUriStopChar(c) || c === 0x2c || c === 0x3b) break;
                cursor += 1;
              }
            }
            if (cursor > valueStart) {
              emitReplacement(i, cursor, placeholder);
              i = cursor;
              continue;
            }
          }
        }
      }
      // Advance past non-matching identifier in one step so sub-segments are not re-tested needlessly,
      // EXCEPT stop before `_` / `-`? No, advancing only by 1 would re-test inside ident; advancing to
      // identEnd preserves strict O(n) while checking glued prefixes only when preceded by non-alnum!
      // Wait: what if `foo_sk-live12345`? `identEnd` would jump over `sk-live12345` because `_` and `-` are ident chars!
      // So do NOT skip to `identEnd` unless no `_`/`-` follows; advancing `i += 1` is still strictly O(n) because
      // `atIdentBoundary` only fires at the first char of each identifier!
    }

    i += 1;
  }

  if (lastEmit === 0) return text;
  if (lastEmit < len) parts.push(text.slice(lastEmit));
  return parts.join("");
}

/**
 * Sanitizes text for the Verification Rollup card and follow-up chips in
 * single-pass O(n) time:
 * - Redacts glued secrets, API keys, JWTs, PEM blocks, multi-protocol auth
 *   headers, env/camelCase keys, URL credentials, and obfuscated URI schemes
 * - Reuses `sanitizeSideChatText` read-only for Markdown & mention cleanup
 * - Truncates safely on Unicode scalar boundaries (never splits surrogate pairs)
 */
export function sanitizeVerificationText(
  raw: unknown,
  options: {
    readonly maxCodePoints?: number;
    readonly firstLineOnly?: boolean;
    readonly redactedPlaceholder?: string;
  } = {},
): string {
  if (typeof raw !== "string" || !raw) return "";
  const placeholder =
    options.redactedPlaceholder ?? DEFAULT_REDACTED_PLACEHOLDER;
  const preScrubbed = redactGluedSecretsLinear(raw, placeholder);
  const cleaned = sanitizeSideChatText(preScrubbed, {
    collapseUrls: false,
    firstLineOnly: options.firstLineOnly ?? false,
    maxScanChars: MAX_LINEAR_SCAN_CHARS,
    redactedPlaceholder: placeholder,
    stripLeadingMentions: true,
  });
  const collapsed = cleaned.replaceAll("\n", " ").trim();
  if (!collapsed) return "";
  return truncateCodePoints(
    collapsed,
    options.maxCodePoints ?? MAX_DEFAULT_CODE_POINTS,
  );
}
