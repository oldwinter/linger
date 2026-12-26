/**
 * Pure single-pass O(n) structural follow-up chip extractor for completed
 * Agent replies in Expert and Detailed modes.
 *
 * Strictly extracts chips from objective Markdown structure only (never by
 * matching natural-language prose keywords):
 * 1. Priority 1: unchecked task list items (`- [ ] `, `* [ ] `, `+ [ ] `).
 * 2. Priority 2 (only when Priority 1 is empty): a trailing contiguous
 *    numbered list block (`1. ` / `1) `) with at least 2 valid items in the
 *    second half / tail of the reply.
 *
 * Skips fenced code blocks, drops any candidate containing sensitive
 * credentials (preferring zero chips over leaking secrets), runs in bounded
 * O(n) time without backtracking regexes, and truncates safely by Unicode
 * code point without splitting UTF-16 surrogate pairs.
 */

export interface FollowupChip {
  readonly id: string;
  readonly kind: "task" | "ordered";
  readonly label: string;
  readonly prompt: string;
}

const MAX_FULL_SCAN_CHARS = 24_000;
const TAIL_SCAN_CHARS = 16_000;
const MAX_CANDIDATE_LINE_CHARS = 2_048;
const MAX_CHIPS = 3;
const MAX_LABEL_CODE_POINTS = 48;
const MAX_PROMPT_CODE_POINTS = 240;
const MIN_MEANINGFUL_CODE_POINTS = 2;
const MAX_ORDERED_TRAILING_NON_SPACE = 200;

const SECRET_PREFIXES_CASE_SENSITIVE: readonly string[] = [
  "sk-",
  "sk_live_",
  "sk_test_",
  "pk_live_",
  "pk_test_",
  "rk_live_",
  "rk_test_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxs-",
  "glpat-",
  "npm_",
  "pypi-",
  "hf_",
  "sbp_",
  "dop_v1_",
  "whsec_",
  "AIza",
  "AKIA",
  "ASIA",
];

const SENSITIVE_KEY_PREFIXES_LOWER: readonly string[] = [
  "bearer:",
  "bearer=",
  "authorization=",
  "authorization:",
  "cookie=",
  "cookie:",
  "set-cookie=",
  "set-cookie:",
  "decision_id=",
  "decision_id:",
  "payload_digest=",
  "payload_digest:",
  "action_digest=",
  "action_digest:",
  "sha256:",
  "sha256=",
  "sha512:",
  "sha512=",
  "sha1:",
  "sha1=",
  "access_token=",
  "access_token:",
  "refresh_token=",
  "refresh_token:",
  "api_key=",
  "api_key:",
  "apikey=",
  "apikey:",
  "x-api-key=",
  "x-api-key:",
  "x-auth-token=",
  "x-auth-token:",
  "private_key=",
  "private_key:",
  "client_secret=",
  "client_secret:",
  "secret=",
  "secret:",
  "password=",
  "password:",
  "passwd=",
  "passwd:",
  "token=",
  "token:",
  "credential=",
  "credential:",
  "credentials=",
  "credentials:",
];

const STANDALONE_SENSITIVE_KEYS_LOWER = new Set([
  "decision_id",
  "payload_digest",
  "action_digest",
  "api_key",
  "apikey",
  "x-api-key",
  "x-auth-token",
  "private_key",
  "client_secret",
  "access_token",
  "refresh_token",
  "authorization",
  "password",
  "passwd",
  "secret",
  "token",
  "cookie",
  "set-cookie",
]);

const SENSITIVE_KEY_NAMES_LOWER = new Set([
  ...STANDALONE_SENSITIVE_KEYS_LOWER,
  "bearer",
  "pwd",
  "api-key",
  "private-key",
  "client-secret",
  "access-token",
  "refresh-token",
  "auth_token",
  "auth-token",
  "credential",
  "credentials",
  "signing_key",
  "signing-key",
  "webhook_signing",
  "webhook-signing",
  "jwt",
  "sha256",
  "sha512",
  "sha1",
  "x-hub-signature",
  "x-hub-signature-256",
  "signature",
]);

const SENSITIVE_KEY_SUFFIXES_LOWER: readonly string[] = [
  "_api_key",
  "_apikey",
  "_token",
  "_secret",
  "_password",
  "_passwd",
  "_private_key",
  "_credential",
  "_credentials",
  "_jwt",
  "_signing",
  "_signature",
  "_key_id",
  "_key",
  "-api-key",
  "-apikey",
  "-auth-token",
  "-token",
  "-secret",
  "-password",
  "-passwd",
  "-private-key",
  "-credential",
  "-credentials",
  "-jwt",
  "-signing",
  "-signature",
  "-signature-256",
  "-key",
];

const QUERY_SENSITIVE_KEYS_LOWER = new Set([
  ...SENSITIVE_KEY_NAMES_LOWER,
  "auth",
  "key",
  "sig",
  "session",
]);

const AUTH_SCHEME_KEYWORDS_LOWER = new Set([
  "bearer",
  "basic",
  "token",
  "digest",
  "oauth",
  "apikey",
  "aws4-hmac-sha256",
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isBidiOrZeroWidth(code: number): boolean {
  return (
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

function isSpaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isWrapperPunctuation(code: number): boolean {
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
    code === 0x2c /* , */ ||
    code === 0x3b /* ; */ ||
    code === 0x2e /* . */ ||
    code === 0x3c /* < */ ||
    code === 0x3e /* > */
  );
}

function isSchemeChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b /* + */ ||
    code === 0x2d /* - */ ||
    code === 0x2e /* . */
  );
}

function isUrlBoundary(code: number): boolean {
  return (
    isSpaceCode(code) ||
    code === 0x2f /* / */ ||
    code === 0x3f /* ? */ ||
    code === 0x23 /* # */ ||
    code === 0x29 /* ) */ ||
    code === 0x5d /* ] */ ||
    code === 0x22 /* " */ ||
    code === 0x27 /* ' */ ||
    code === 0x60 /* ` */ ||
    code === 0x3c /* < */ ||
    code === 0x3e /* > */
  );
}

/**
 * Single-pass O(n) detector for URLs containing embedded `user:pass@host`
 * credentials anywhere in a line (bare, quoted, backticked, or inside
 * Markdown link targets), while leaving normal query-string emails untouched.
 */
function hasEmbeddedUrlCredentialsInText(text: string): boolean {
  let cursor = 0;
  const len = text.length;
  while (cursor < len) {
    const schemeSep = text.indexOf("://", cursor);
    if (schemeSep === -1) return false;
    const authorityStart = schemeSep + 3;
    let authorityEnd = authorityStart;
    while (
      authorityEnd < len &&
      !isUrlBoundary(text.charCodeAt(authorityEnd))
    ) {
      authorityEnd += 1;
    }
    if (
      schemeSep > 0 &&
      isSchemeChar(text.charCodeAt(schemeSep - 1)) &&
      authorityEnd > authorityStart
    ) {
      let atIndex = -1;
      for (let i = authorityStart; i < authorityEnd; i += 1) {
        if (text.charCodeAt(i) === 0x40 /* @ */) {
          atIndex = i;
        }
      }
      if (atIndex > authorityStart) {
        for (let i = authorityStart; i < atIndex; i += 1) {
          if (text.charCodeAt(i) === 0x3a /* : */) {
            return true;
          }
        }
        // Also catch colon-less PAT / token userinfo (e.g. https://ghp_xxx@github.com/...),
        // while keeping harmless usernames like ssh://git@github.com/org/repo intact.
        const userinfo = text.slice(authorityStart, atIndex);
        if (
          looksLikeSecretPrefix(userinfo) ||
          hasSensitiveKeyPrefix(userinfo.toLowerCase())
        ) {
          return true;
        }
      }
    }
    cursor = authorityEnd > authorityStart ? authorityEnd : authorityStart;
  }
  return false;
}

function stripOuterPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && isWrapperPunctuation(token.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isWrapperPunctuation(token.charCodeAt(end - 1))) {
    end -= 1;
  }
  return token.slice(start, end);
}

function looksLikeJwt(core: string): boolean {
  return core.length >= 12 && core.startsWith("eyJ");
}

function looksLikeSecretPrefix(core: string): boolean {
  if (looksLikeJwt(core)) return true;
  for (const prefix of SECRET_PREFIXES_CASE_SENSITIVE) {
    if (core.startsWith(prefix) && core.length > prefix.length + 2) {
      return true;
    }
  }
  return false;
}

function hasSensitiveKeyPrefix(lower: string): boolean {
  for (const prefix of SENSITIVE_KEY_PREFIXES_LOWER) {
    if (lower.startsWith(prefix)) return true;
  }
  return false;
}

function isKeyIdentifier(lower: string): boolean {
  if (lower.length < 2) return false;
  let hasLetter = false;
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    if (code >= 0x61 && code <= 0x7a) {
      hasLetter = true;
      continue;
    }
    if (
      (code >= 0x30 && code <= 0x39) ||
      code === 0x5f /* _ */ ||
      code === 0x2d /* - */
    ) {
      continue;
    }
    return false;
  }
  return hasLetter;
}

function isSensitiveKeyName(lower: string): boolean {
  if (!isKeyIdentifier(lower)) return false;
  if (SENSITIVE_KEY_NAMES_LOWER.has(lower)) return true;
  for (const suffix of SENSITIVE_KEY_SUFFIXES_LOWER) {
    if (lower.length > suffix.length && lower.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function isQuerySensitiveKeyName(lower: string): boolean {
  if (QUERY_SENSITIVE_KEYS_LOWER.has(lower)) return true;
  return isSensitiveKeyName(lower);
}

function safeDecodeQueryValue(rawVal: string): string {
  if (!rawVal.includes("%")) return rawVal;
  try {
    return decodeURIComponent(rawVal);
  } catch {
    return rawVal;
  }
}

function isSensitiveValue(rawVal: string): boolean {
  const val = stripOuterPunctuation(rawVal);
  if (!val) return false;
  if (looksLikeSecretPrefix(val)) return true;
  const lower = val.toLowerCase();
  if (lower.startsWith("-----begin")) return true;
  if (hasSensitiveKeyPrefix(lower)) return true;
  const decoded = safeDecodeQueryValue(val);
  if (decoded !== val) {
    const decodedClean = stripOuterPunctuation(decoded);
    if (
      decodedClean &&
      (looksLikeSecretPrefix(decodedClean) ||
        hasSensitiveKeyPrefix(decodedClean.toLowerCase()))
    ) {
      return true;
    }
  }
  return false;
}

function hasSensitiveKeyValueToken(core: string, depth = 0): boolean {
  if (depth > 2 || !core || core.includes("://")) return false;
  let sepIdx = -1;
  for (let i = 0; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (code === 0x3d /* = */ || code === 0x3a /* : */) {
      sepIdx = i;
      break;
    }
  }
  if (sepIdx <= 0 || sepIdx + 1 >= core.length) return false;

  const leftKey = stripOuterPunctuation(core.slice(0, sepIdx)).toLowerCase();
  const rightRaw = core.slice(sepIdx + 1);
  const rightVal = stripOuterPunctuation(rightRaw);

  if (rightVal) {
    if (isSensitiveValue(rightVal)) return true;
    if (isSensitiveKeyName(leftKey)) return true;
    if (hasSensitiveKeyValueToken(rightVal, depth + 1)) return true;
  }

  return false;
}

function scanQuerySegments(queryPart: string): boolean {
  let cursor = 0;
  while (cursor < queryPart.length) {
    let end = queryPart.length;
    for (let i = cursor; i < queryPart.length; i += 1) {
      const code = queryPart.charCodeAt(i);
      if (
        code === 0x26 /* & */ ||
        code === 0x23 /* # */ ||
        code === 0x29 /* ) */ ||
        code === 0x5d /* ] */ ||
        code === 0x22 /* " */ ||
        code === 0x27 /* ' */ ||
        code === 0x60 /* ` */ ||
        code === 0x3c /* < */ ||
        code === 0x3e /* > */
      ) {
        end = i;
        break;
      }
    }
    const rawSegment = queryPart.slice(cursor, end);
    if (rawSegment) {
      const eqIdx = rawSegment.indexOf("=");
      if (eqIdx === -1) {
        if (isSensitiveValue(rawSegment)) return true;
      } else {
        const keyLower = stripOuterPunctuation(
          rawSegment.slice(0, eqIdx),
        ).toLowerCase();
        const val = stripOuterPunctuation(rawSegment.slice(eqIdx + 1));
        if (val) {
          if (isSensitiveValue(val)) return true;
          if (isQuerySensitiveKeyName(keyLower)) return true;
        }
      }
    }
    if (end >= queryPart.length) break;
    const delim = queryPart.charCodeAt(end);
    if (delim === 0x26 /* & */ || delim === 0x23 /* # */) {
      cursor = end + 1;
    } else {
      break;
    }
  }
  return false;
}

function hasSensitiveQueryParam(token: string): boolean {
  const qIndex = token.indexOf("?");
  if (qIndex !== -1 && scanQuerySegments(token.slice(qIndex + 1))) {
    return true;
  }
  const hashIndex = token.indexOf("#");
  if (
    hashIndex !== -1 &&
    (qIndex === -1 || hashIndex < qIndex) &&
    scanQuerySegments(token.slice(hashIndex + 1))
  ) {
    return true;
  }
  return false;
}

function splitTokensLinear(text: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isSpaceCode(code)) {
      if (start !== -1) {
        tokens.push(text.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    tokens.push(text.slice(start));
  }
  return tokens;
}

/**
 * Single-pass O(n) sensitive credential detector. Better to drop a candidate
 * chip than ever place credentials into a follow-up chip or composer draft.
 */
export function containsSensitiveCredential(rawText: string): boolean {
  if (!rawText) return false;
  if (hasEmbeddedUrlCredentialsInText(rawText)) return true;

  const tokens = splitTokensLinear(rawText);
  for (let i = 0; i < tokens.length; i += 1) {
    const rawToken = tokens[i]!;
    const core = stripOuterPunctuation(rawToken);
    if (!core) continue;
    const lower = core.toLowerCase();

    if (lower.startsWith("-----begin")) return true;
    if (looksLikeSecretPrefix(core)) return true;
    if (hasSensitiveKeyPrefix(lower)) return true;
    if (hasSensitiveQueryParam(rawToken)) return true;
    if (hasSensitiveKeyValueToken(core)) return true;

    // Inspect Markdown link URL segment if `[label](url)` is glued into one token.
    const linkOpen = rawToken.indexOf("](");
    if (linkOpen !== -1) {
      const linkTarget = stripOuterPunctuation(rawToken.slice(linkOpen + 2));
      if (linkTarget) {
        const targetLower = linkTarget.toLowerCase();
        if (
          looksLikeSecretPrefix(linkTarget) ||
          hasSensitiveKeyPrefix(targetLower) ||
          hasSensitiveQueryParam(linkTarget) ||
          hasSensitiveKeyValueToken(linkTarget)
        ) {
          return true;
        }
      }
    }

    const nextRaw = tokens[i + 1];
    if (nextRaw !== undefined) {
      const nextCore = stripOuterPunctuation(nextRaw);
      const nextLower = nextCore.toLowerCase();
      if (lower === "bearer" && nextCore.length > 0) {
        return true;
      }
      if (
        lower === "authorization" &&
        (nextRaw === "=" ||
          nextRaw === ":" ||
          AUTH_SCHEME_KEYWORDS_LOWER.has(nextLower) ||
          nextCore.length > 0)
      ) {
        return true;
      }
      if (
        STANDALONE_SENSITIVE_KEYS_LOWER.has(lower) ||
        (lower.includes("_") && isSensitiveKeyName(lower)) ||
        (lower.includes("-") && isSensitiveKeyName(lower))
      ) {
        if (nextRaw === "=" || nextRaw === ":" || nextCore.length > 0) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Single-pass O(n) Unicode code-point truncation that never splits UTF-16
 * surrogate pairs and strips any pre-existing lone surrogates.
 */
export function truncateCodePointsSafe(
  text: string,
  maxCodePoints: number,
): string {
  if (maxCodePoints <= 0 || text.length === 0) return "";
  const parts: string[] = [];
  let count = 0;
  let truncated = false;

  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
        if (count >= maxCodePoints) {
          truncated = true;
          break;
        }
        parts.push(text.slice(i, i + 2));
        count += 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (isLowSurrogate(code)) {
      i += 1;
      continue;
    }
    if (count >= maxCodePoints) {
      truncated = true;
      break;
    }
    parts.push(text[i]!);
    count += 1;
    i += 1;
  }

  if (!truncated) return parts.join("");
  while (parts.length > 0 && parts[parts.length - 1] === " ") {
    parts.pop();
  }
  return `${parts.join("")}\u2026`;
}

/**
 * Strips inline Markdown formatting (`[label](url)`, inline code backticks,
 * emphasis markers), control/Bidi/zero-width characters, and lone surrogates
 * in strict O(n) single-pass time.
 */
function cleanCandidateTextLinear(rawLine: string): string {
  const input =
    rawLine.length > MAX_CANDIDATE_LINE_CHARS
      ? rawLine.slice(0, MAX_CANDIDATE_LINE_CHARS)
      : rawLine;
  const len = input.length;

  // Pass 1: unwrap Markdown links `[label](url)` -> `label`, inline code
  // `` `code` `` -> `code`, and emphasis tokens (`**`, `__`, `~~`, `*`) in O(n).
  const unwrapped: string[] = [];
  let noMoreCloseBracket = false;
  let noMoreCloseParen = false;
  let noMoreBacktick = false;

  for (let i = 0; i < len; ) {
    const ch = input[i]!;

    // Inline code span: skip backtick delimiters and preserve inner literal text.
    if (ch === "`") {
      let openEnd = i;
      while (openEnd < len && input[openEnd] === "`") openEnd += 1;
      const tickCount = openEnd - i;
      if (!noMoreBacktick) {
        let closeStart = -1;
        let scan = openEnd;
        while (scan < len) {
          if (input[scan] === "`") {
            let runEnd = scan;
            while (runEnd < len && input[runEnd] === "`") runEnd += 1;
            if (runEnd - scan === tickCount) {
              closeStart = scan;
              break;
            }
            scan = runEnd;
            continue;
          }
          scan += 1;
        }
        if (closeStart !== -1) {
          unwrapped.push(input.slice(openEnd, closeStart));
          i = closeStart + tickCount;
          continue;
        }
        if (tickCount === 1) {
          noMoreBacktick = true;
        }
      }
      // Unmatched backtick(s): drop delimiter.
      i = openEnd;
      continue;
    }

    // Markdown link `[label](url)` -> keep `label`, drop `(url)`.
    if (ch === "[" && !noMoreCloseBracket && !noMoreCloseParen) {
      let closeBracket = -1;
      let abortedByNested = false;
      for (let j = i + 1; j < len; j += 1) {
        const jc = input[j]!;
        if (jc === "[") {
          abortedByNested = true;
          break;
        }
        if (jc === "]") {
          closeBracket = j;
          break;
        }
      }
      if (closeBracket === -1 && !abortedByNested) {
        noMoreCloseBracket = true;
      }
      if (
        closeBracket > i + 1 &&
        closeBracket + 1 < len &&
        input[closeBracket + 1] === "("
      ) {
        let closeParen = -1;
        let abortedUrl = false;
        for (let k = closeBracket + 2; k < len; k += 1) {
          const kc = input[k]!;
          if (kc === ")") {
            closeParen = k;
            break;
          }
          if (kc === "(" || isSpaceCode(input.charCodeAt(k))) {
            abortedUrl = true;
            break;
          }
        }
        if (closeParen === -1 && !abortedUrl) {
          noMoreCloseParen = true;
        }
        if (closeParen !== -1) {
          unwrapped.push(input.slice(i + 1, closeBracket));
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Double emphasis / strikethrough markers: `**`, `__`, `~~`.
    if (
      (ch === "*" || ch === "_" || ch === "~") &&
      i + 1 < len &&
      input[i + 1] === ch
    ) {
      i += 2;
      continue;
    }

    // Single `*` emphasis marker.
    if (ch === "*") {
      i += 1;
      continue;
    }

    unwrapped.push(ch);
    i += 1;
  }

  // Pass 2: strip control/Bidi/zero-width/lone surrogates and collapse spaces.
  const joined = unwrapped.join("");
  const parts: string[] = [];
  let inSpace = true;

  for (let i = 0; i < joined.length; ) {
    const code = joined.charCodeAt(i);
    if (isSpaceCode(code)) {
      if (!inSpace) {
        parts.push(" ");
        inSpace = true;
      }
      i += 1;
      continue;
    }
    if (isHighSurrogate(code)) {
      if (i + 1 < joined.length && isLowSurrogate(joined.charCodeAt(i + 1))) {
        parts.push(joined.slice(i, i + 2));
        inSpace = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (isLowSurrogate(code)) {
      i += 1;
      continue;
    }
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      isBidiOrZeroWidth(code)
    ) {
      i += 1;
      continue;
    }
    parts.push(joined[i]!);
    inSpace = false;
    i += 1;
  }

  if (parts.length > 0 && parts[parts.length - 1] === " ") {
    parts.pop();
  }
  return parts.join("");
}

function isMeaningfulCodePoint(cp: number): boolean {
  // ASCII alphanumeric
  if (
    (cp >= 0x30 && cp <= 0x39) ||
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a)
  ) {
    return true;
  }
  // Reject ASCII punctuation / spaces
  if (cp <= 0x7f) return false;
  // Reject common CJK / general punctuation blocks
  if (
    (cp >= 0x2000 && cp <= 0x206f) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff00 && cp <= 0xff0f) ||
    (cp >= 0xff1a && cp <= 0xff20) ||
    (cp >= 0xff3b && cp <= 0xff40) ||
    (cp >= 0xff5b && cp <= 0xff65)
  ) {
    return false;
  }
  return true;
}

function hasEnoughMeaningfulChars(text: string): boolean {
  let count = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isMeaningfulCodePoint(cp)) {
      count += 1;
      if (count >= MIN_MEANINGFUL_CODE_POINTS) return true;
    }
  }
  return false;
}

function isBareUrlOnly(cleaned: string): boolean {
  if (!cleaned) return false;
  for (let i = 0; i < cleaned.length; i += 1) {
    if (isSpaceCode(cleaned.charCodeAt(i))) {
      return false;
    }
  }
  const core = stripOuterPunctuation(cleaned);
  if (!core) return false;
  const lower = core.toLowerCase();
  if (lower.startsWith("www.") && core.length > 5) return true;
  const schemeSep = core.indexOf("://");
  if (schemeSep > 0 && schemeSep + 3 < core.length) {
    for (let i = 0; i < schemeSep; i += 1) {
      if (!isSchemeChar(core.charCodeAt(i))) return false;
    }
    return true;
  }
  return false;
}

const ORDERED_STATUS_GLYPH_CODES = new Set([
  0x231b, // hourglass done
  0x23f3, // hourglass not done
  0x2611, // ballot box with check
  0x26a0, // warning sign
  0x26aa, // white circle
  0x2705, // white heavy check mark
  0x2713, // check mark
  0x2714, // heavy check mark
  0x2717, // ballot x
  0x2718, // heavy ballot x
  0x274c, // cross mark
  0x274e, // negative squared cross mark
  0x1f534, // red circle
  0x1f535, // blue circle
  0x1f7e1, // yellow circle
  0x1f7e2, // green circle
]);

/**
 * Pure O(n) structural detector for status-prefixed ordered list entries
 * (e.g., `1. [x] ...`, `1. [DONE] ...`, or leading status glyph markers).
 */
function hasStatusBadgePrefix(rawText: string): boolean {
  let i = 0;
  const len = rawText.length;
  while (i < len && isSpaceCode(rawText.charCodeAt(i))) i += 1;
  if (i >= len) return false;

  // Leading status glyph (optionally preceded by markdown emphasis markers).
  let glyphCursor = i;
  while (
    glyphCursor < len &&
    (rawText[glyphCursor] === "*" || rawText[glyphCursor] === "_")
  ) {
    glyphCursor += 1;
  }
  if (glyphCursor < len) {
    const cp = rawText.codePointAt(glyphCursor);
    if (cp !== undefined && ORDERED_STATUS_GLYPH_CODES.has(cp)) {
      return true;
    }
  }

  // Leading bracketed status/check marker: `[x] `, `[X] `, `[-] `, `[DONE] `, `[PASS] `, etc.
  if (rawText.charCodeAt(i) === 0x5b /* [ */) {
    const closeBracket = rawText.indexOf("]", i + 1);
    if (closeBracket > i + 1 && closeBracket - i <= 16) {
      const next = closeBracket + 1;
      // Do NOT confuse Markdown links `[label](url)` with status tags.
      if (next >= len || rawText.charCodeAt(next) !== 0x28 /* ( */) {
        const inner = rawText.slice(i + 1, closeBracket).trim();
        if (inner === "x" || inner === "X" || inner === "-") {
          return true;
        }
        if (inner.length >= 2 && inner.length <= 12) {
          let allTagChars = true;
          let hasUpper = false;
          for (let k = 0; k < inner.length; k += 1) {
            const c = inner.charCodeAt(k);
            if (c >= 0x41 && c <= 0x5a) {
              hasUpper = true;
            } else if (
              (c >= 0x30 && c <= 0x39) ||
              c === 0x2d /* - */ ||
              c === 0x5f /* _ */ ||
              c === 0x2f /* / */ ||
              c === 0x20
            ) {
              // allowed in uppercase tag
            } else {
              allTagChars = false;
              break;
            }
          }
          if (allTagChars && hasUpper) return true;
        }
      }
    }
  }

  return false;
}

/**
 * Pure O(n) structural detector for key-value / metric summary rows in
 * ordered lists (`**Build**: 16/16`, `Latency: 42ms`, full-width colon, or
 * em-dash separated summaries) without matching natural-language prose keywords.
 */
function hasKeyValueSummaryShape(rawText: string, cleaned: string): boolean {
  // Bold key followed immediately by ASCII/full-width colon or dash separator.
  let i = 0;
  const rawLen = rawText.length;
  while (i < rawLen && isSpaceCode(rawText.charCodeAt(i))) i += 1;
  if (i + 4 < rawLen && rawText[i] === "*" && rawText[i + 1] === "*") {
    const closeBold = rawText.indexOf("**", i + 2);
    if (closeBold > i + 2 && closeBold - i <= 48) {
      let after = closeBold + 2;
      while (after < rawLen && isSpaceCode(rawText.charCodeAt(after))) {
        after += 1;
      }
      if (after < rawLen) {
        const sep = rawText.charCodeAt(after);
        if (
          sep === 0x3a /* : */ ||
          sep === 0xff1a /* full-width colon */ ||
          sep === 0x2014 /* em-dash */ ||
          sep === 0x2013 /* en-dash */
        ) {
          return true;
        }
      }
    }
  }

  // Plain `<short label>: <value>` / full-width colon / dash separator.
  // Ignore URLs (`://`) when scanning for a key-value separator.
  let sepIdx = -1;
  let sepWidth = 1;
  const scanLimit = Math.min(cleaned.length, 48);
  for (let k = 1; k < scanLimit; k += 1) {
    const code = cleaned.charCodeAt(k);
    if (code === 0x3a /* : */) {
      // Skip `://` scheme separator.
      if (
        k + 2 < cleaned.length &&
        cleaned[k + 1] === "/" &&
        cleaned[k + 2] === "/"
      ) {
        break;
      }
      if (k + 1 < cleaned.length && isSpaceCode(cleaned.charCodeAt(k + 1))) {
        sepIdx = k;
        break;
      }
    } else if (code === 0xff1a /* full-width colon */) {
      sepIdx = k;
      break;
    } else if (
      (code === 0x2014 /* em-dash */ || code === 0x2013) /* en-dash */ &&
      k > 1 &&
      isSpaceCode(cleaned.charCodeAt(k - 1)) &&
      k + 1 < cleaned.length &&
      isSpaceCode(cleaned.charCodeAt(k + 1))
    ) {
      sepIdx = k;
      sepWidth = 1;
      break;
    }
  }
  if (sepIdx <= 0) return false;

  const left = cleaned.slice(0, sepIdx).trim();
  const right = cleaned.slice(sepIdx + sepWidth).trim();
  if (!left || !right) return false;

  // Keep left label concise (<= 4 whitespace-separated tokens, <= 32 chars).
  let words = 1;
  for (let k = 0; k < left.length; k += 1) {
    if (isSpaceCode(left.charCodeAt(k))) words += 1;
  }
  if (words > 4 || left.length > 32) return false;

  return true;
}

function isOrderedStatusRecapBlock(rawItems: readonly string[]): boolean {
  let badgeCount = 0;
  let keyValueCount = 0;
  let totalNonEmpty = 0;
  for (const rawItem of rawItems) {
    const cleaned = cleanCandidateTextLinear(rawItem);
    if (!cleaned) continue;
    totalNonEmpty += 1;
    if (hasStatusBadgePrefix(rawItem)) {
      badgeCount += 1;
    }
    if (hasKeyValueSummaryShape(rawItem, cleaned)) {
      keyValueCount += 1;
    }
  }
  if (totalNonEmpty === 0) return false;
  // Status-badged progress list (`1. [DONE] ...` or status glyph prefix).
  if (badgeCount >= 2 || badgeCount * 2 >= totalNonEmpty) return true;
  // Structured key-value recap/summary block (`1. **Build**: ...`, `1. Status: ...`).
  if (keyValueCount === totalNonEmpty && totalNonEmpty >= 2) return true;
  return false;
}

function buildChipFromRaw(
  rawText: string,
  kind: "task" | "ordered",
  index: number,
  seen: Set<string>,
): FollowupChip | null {
  if (containsSensitiveCredential(rawText)) return null;
  if (kind === "ordered" && hasStatusBadgePrefix(rawText)) return null;
  const cleaned = cleanCandidateTextLinear(rawText);
  if (!cleaned) return null;
  if (containsSensitiveCredential(cleaned)) return null;
  if (isBareUrlOnly(cleaned)) return null;
  if (!hasEnoughMeaningfulChars(cleaned)) return null;

  const prompt = truncateCodePointsSafe(cleaned, MAX_PROMPT_CODE_POINTS);
  const dedupeKey = prompt.toLowerCase();
  if (seen.has(dedupeKey)) return null;
  seen.add(dedupeKey);

  const label = truncateCodePointsSafe(prompt, MAX_LABEL_CODE_POINTS);
  return {
    id: `${kind}-${index}`,
    kind,
    label,
    prompt,
  };
}

function parseTaskCandidate(
  text: string,
  start: number,
  end: number,
): string | null {
  if (start + 5 >= end) return null;
  const bullet = text.charCodeAt(start);
  if (
    bullet !== 0x2d /* - */ &&
    bullet !== 0x2a /* * */ &&
    bullet !== 0x2b /* + */
  ) {
    return null;
  }
  let p = start + 1;
  if (
    p >= end ||
    (text.charCodeAt(p) !== 0x20 && text.charCodeAt(p) !== 0x09)
  ) {
    return null;
  }
  while (
    p < end &&
    (text.charCodeAt(p) === 0x20 || text.charCodeAt(p) === 0x09)
  ) {
    p += 1;
  }
  if (
    p + 3 >= end ||
    text.charCodeAt(p) !== 0x5b /* [ */ ||
    (text.charCodeAt(p + 1) !== 0x20 && text.charCodeAt(p + 1) !== 0x09) ||
    text.charCodeAt(p + 2) !== 0x5d /* ] */ ||
    (text.charCodeAt(p + 3) !== 0x20 && text.charCodeAt(p + 3) !== 0x09)
  ) {
    return null;
  }
  p += 4;
  while (
    p < end &&
    (text.charCodeAt(p) === 0x20 || text.charCodeAt(p) === 0x09)
  ) {
    p += 1;
  }
  return p < end ? text.slice(p, end) : null;
}

function parseOrderedCandidate(
  text: string,
  start: number,
  end: number,
): string | null {
  if (start + 3 >= end) return null;
  const first = text.charCodeAt(start);
  if (first < 0x31 /* 1 */ || first > 0x39 /* 9 */) return null;
  let p = start + 1;
  if (p < end) {
    const second = text.charCodeAt(p);
    if (second >= 0x30 /* 0 */ && second <= 0x39 /* 9 */) {
      p += 1;
    }
  }
  if (p + 1 >= end) return null;
  const delim = text.charCodeAt(p);
  if (delim !== 0x2e /* . */ && delim !== 0x29 /* ) */) return null;
  p += 1;
  if (text.charCodeAt(p) !== 0x20 && text.charCodeAt(p) !== 0x09) return null;
  while (
    p < end &&
    (text.charCodeAt(p) === 0x20 || text.charCodeAt(p) === 0x09)
  ) {
    p += 1;
  }
  return p < end ? text.slice(p, end) : null;
}

function countNonSpaceChars(text: string, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    if (!isSpaceCode(text.charCodeAt(i))) {
      count += 1;
    }
  }
  return count;
}

interface OrderedBlock {
  readonly items: string[];
  endOffset: number;
}

/**
 * Extracts up to 3 structured follow-up chips from a completed Agent reply.
 * Returns `[]` for ordinary narrative prose, checked-only lists, code blocks,
 * or credential-bearing candidates.
 */
export function extractFollowupChips(body: string): readonly FollowupChip[] {
  if (typeof body !== "string" || body.length < 6) return [];

  let scanStart = 0;
  if (body.length > MAX_FULL_SCAN_CHARS) {
    scanStart = body.length - TAIL_SCAN_CHARS;
    const nextNewline = body.indexOf("\n", scanStart);
    if (nextNewline === -1) return [];
    scanStart = nextNewline + 1;
  }

  const scanLen = body.length - scanStart;
  if (scanLen < 6) return [];

  const taskChips: FollowupChip[] = [];
  const taskSeen = new Set<string>();

  let currentOrdered: OrderedBlock | null = null;
  let lastOrdered: OrderedBlock | null = null;
  let blankLinesInOrdered = 0;

  let fenceChar = 0;
  let fenceLen = 0;

  // For long inputs (> 24 KB), linearly track code-fence open/close state from
  // offset 0 up to scanStart so the tail scan never starts inside an open fence.
  if (scanStart > 0) {
    let preCursor = 0;
    while (preCursor < scanStart) {
      let preLineEnd = preCursor;
      while (preLineEnd < scanStart) {
        const code = body.charCodeAt(preLineEnd);
        if (code === 0x0a /* \n */ || code === 0x0d /* \r */) break;
        preLineEnd += 1;
      }
      const nextPreCursor =
        preLineEnd < scanStart &&
        body.charCodeAt(preLineEnd) === 0x0d &&
        preLineEnd + 1 < scanStart &&
        body.charCodeAt(preLineEnd + 1) === 0x0a
          ? preLineEnd + 2
          : preLineEnd + 1;

      let p = preCursor;
      let indent = 0;
      while (
        p < preLineEnd &&
        indent < 3 &&
        (body.charCodeAt(p) === 0x20 || body.charCodeAt(p) === 0x09)
      ) {
        p += 1;
        indent += 1;
      }
      const firstCode = p < preLineEnd ? body.charCodeAt(p) : 0;
      if (firstCode === 0x60 /* ` */ || firstCode === 0x7e /* ~ */) {
        let q = p;
        while (q < preLineEnd && body.charCodeAt(q) === firstCode) q += 1;
        const runLen = q - p;
        if (runLen >= 3) {
          if (fenceChar === 0) {
            let validOpen = true;
            if (firstCode === 0x60) {
              for (let k = q; k < preLineEnd; k += 1) {
                if (body.charCodeAt(k) === 0x60) {
                  validOpen = false;
                  break;
                }
              }
            }
            if (validOpen) {
              fenceChar = firstCode;
              fenceLen = runLen;
            }
          } else if (fenceChar === firstCode && runLen >= fenceLen) {
            let tail = q;
            while (
              tail < preLineEnd &&
              (body.charCodeAt(tail) === 0x20 || body.charCodeAt(tail) === 0x09)
            ) {
              tail += 1;
            }
            if (tail === preLineEnd) {
              fenceChar = 0;
              fenceLen = 0;
            }
          }
        }
      }
      preCursor = nextPreCursor;
    }
  }

  let cursor = scanStart;
  while (cursor < body.length) {
    let lineEnd = cursor;
    while (lineEnd < body.length) {
      const code = body.charCodeAt(lineEnd);
      if (code === 0x0a /* \n */ || code === 0x0d /* \r */) break;
      lineEnd += 1;
    }
    const nextCursor =
      lineEnd < body.length &&
      body.charCodeAt(lineEnd) === 0x0d &&
      lineEnd + 1 < body.length &&
      body.charCodeAt(lineEnd + 1) === 0x0a
        ? lineEnd + 2
        : lineEnd + 1;

    // Skip up to 3 leading ASCII spaces/tabs.
    let p = cursor;
    let indent = 0;
    while (
      p < lineEnd &&
      indent < 3 &&
      (body.charCodeAt(p) === 0x20 || body.charCodeAt(p) === 0x09)
    ) {
      p += 1;
      indent += 1;
    }

    const firstCode = p < lineEnd ? body.charCodeAt(p) : 0;

    // Fenced code block open/close (` ``` ` or `~~~`).
    if (firstCode === 0x60 /* ` */ || firstCode === 0x7e /* ~ */) {
      let q = p;
      while (q < lineEnd && body.charCodeAt(q) === firstCode) q += 1;
      const runLen = q - p;
      if (runLen >= 3) {
        if (fenceChar === 0) {
          // CommonMark: backtick info string may not contain backticks.
          let validOpen = true;
          if (firstCode === 0x60) {
            for (let k = q; k < lineEnd; k += 1) {
              if (body.charCodeAt(k) === 0x60) {
                validOpen = false;
                break;
              }
            }
          }
          if (validOpen) {
            fenceChar = firstCode;
            fenceLen = runLen;
            if (currentOrdered) {
              lastOrdered = currentOrdered;
              currentOrdered = null;
            }
            blankLinesInOrdered = 0;
            cursor = nextCursor;
            continue;
          }
        } else if (fenceChar === firstCode && runLen >= fenceLen) {
          let tail = q;
          while (
            tail < lineEnd &&
            (body.charCodeAt(tail) === 0x20 || body.charCodeAt(tail) === 0x09)
          ) {
            tail += 1;
          }
          if (tail === lineEnd) {
            fenceChar = 0;
            fenceLen = 0;
            cursor = nextCursor;
            continue;
          }
        }
      }
    }

    if (fenceChar !== 0) {
      cursor = nextCursor;
      continue;
    }

    // Blank line check
    let nonSpace = p;
    while (
      nonSpace < lineEnd &&
      (body.charCodeAt(nonSpace) === 0x20 || body.charCodeAt(nonSpace) === 0x09)
    ) {
      nonSpace += 1;
    }
    if (nonSpace === lineEnd) {
      if (currentOrdered) {
        blankLinesInOrdered += 1;
        if (blankLinesInOrdered > 1) {
          lastOrdered = currentOrdered;
          currentOrdered = null;
          blankLinesInOrdered = 0;
        }
      }
      cursor = nextCursor;
      continue;
    }

    // Priority 1: Unchecked task list item (`- [ ] `, `* [ ] `, `+ [ ] `)
    const taskRaw = parseTaskCandidate(body, p, lineEnd);
    if (taskRaw !== null) {
      if (currentOrdered) {
        lastOrdered = currentOrdered;
        currentOrdered = null;
        blankLinesInOrdered = 0;
      }
      if (taskChips.length < MAX_CHIPS) {
        const chip = buildChipFromRaw(
          taskRaw,
          "task",
          taskChips.length,
          taskSeen,
        );
        if (chip) taskChips.push(chip);
      }
      cursor = nextCursor;
      continue;
    }

    // Priority 2: Ordered list item (`1. ` / `1) `)
    const orderedRaw = parseOrderedCandidate(body, p, lineEnd);
    if (orderedRaw !== null) {
      blankLinesInOrdered = 0;
      if (!currentOrdered) {
        currentOrdered = {
          items: [orderedRaw],
          endOffset: lineEnd - scanStart,
        };
      } else {
        currentOrdered.items.push(orderedRaw);
        currentOrdered.endOffset = lineEnd - scanStart;
      }
      cursor = nextCursor;
      continue;
    }

    // Any other non-blank line closes an open ordered block.
    if (currentOrdered) {
      lastOrdered = currentOrdered;
      currentOrdered = null;
      blankLinesInOrdered = 0;
    }

    cursor = nextCursor;
  }

  if (currentOrdered) {
    lastOrdered = currentOrdered;
  }

  if (taskChips.length > 0) {
    return taskChips;
  }

  if (!lastOrdered || lastOrdered.items.length < 2) {
    return [];
  }

  // Ordered block must sit in the second half / tail of the reply.
  if (lastOrdered.endOffset < scanLen * 0.5) {
    return [];
  }
  const trailingNonSpace = countNonSpaceChars(
    body,
    scanStart + lastOrdered.endOffset,
    body.length,
  );
  if (trailingNonSpace > MAX_ORDERED_TRAILING_NON_SPACE) {
    return [];
  }

  if (isOrderedStatusRecapBlock(lastOrdered.items)) {
    return [];
  }

  const orderedChips: FollowupChip[] = [];
  const orderedSeen = new Set<string>();
  for (const rawItem of lastOrdered.items) {
    const chip = buildChipFromRaw(
      rawItem,
      "ordered",
      orderedChips.length,
      orderedSeen,
    );
    if (chip) {
      orderedChips.push(chip);
      if (orderedChips.length >= MAX_CHIPS) break;
    }
  }

  return orderedChips.length >= 2 ? orderedChips : [];
}
