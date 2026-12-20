import type { InfiniteData } from "@tanstack/react-query";

import type { TeamHubMessagePage } from "@/features/teamhub/teamhub-types";

export const SIDE_CHAT_FORKED_CARD_TITLE = "Forked from main chat";
const MAX_TITLE_CODE_POINTS = 24;
const MAX_TITLE_SCAN_CHARS = 1024;

// Built-in placeholder titles (English and Simplified Chinese via Unicode
// escapes so repository source stays strictly English-only).
const PLACEHOLDER_TITLES = new Set([
  "side chat",
  "new thread",
  "\u65c1\u804a",
  "\u65b0\u65c1\u804a",
  "\u65b0\u8bdd\u9898",
]);

const SECRET_PREFIXES: readonly string[] = [
  "sk-",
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
  "whsec_",
  "AIza",
  "AKIA",
];

const SENSITIVE_KEY_NAMES = new Set([
  "api_key",
  "apikey",
  "token",
  "access_token",
  "refresh_token",
  "password",
  "secret",
  "x-api-key",
  "x-auth-token",
  "private_key",
  "client_secret",
  "authorization",
  "cookie",
  "set-cookie",
  "bearer",
  "credential",
  "oauth_token",
  "signature",
  "sha256",
  "sha512",
  "sha1",
]);

const AUTH_SCHEMES = new Set([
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

function isIgnorableControl(code: number): boolean {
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

function isSpaceChar(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x00a0 ||
    code === 0x3000
  );
}

function isWrapperPunct(code: number): boolean {
  return (
    code === 0x22 ||
    code === 0x27 ||
    code === 0x60 ||
    code === 0x28 ||
    code === 0x29 ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x2c ||
    code === 0x3b ||
    code === 0x2e
  );
}

function stripOuterPunct(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && isWrapperPunct(token.charCodeAt(start))) start += 1;
  while (end > start && isWrapperPunct(token.charCodeAt(end - 1))) end -= 1;
  return token.slice(start, end);
}

function isSafeValidUtf16(raw: string, maxChars: number): string {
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
    if (isLowSurrogate(code) || isIgnorableControl(code)) {
      i += 1;
      continue;
    }
    out += raw[i]!;
    i += 1;
  }
  return out;
}

/**
 * Code-point-safe truncation that iterates Unicode scalar values via `for..of`
 * so UTF-16 surrogate pairs are never split and lone surrogates are stripped.
 */
export function truncateCodePoints(
  text: string,
  maxCodePoints: number,
): string {
  if (!text || maxCodePoints <= 0) return "";
  let out = "";
  let count = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (count >= maxCodePoints) return `${out.trimEnd()}\u2026`;
    out += ch;
    count += 1;
  }
  return out;
}

/**
 * Single-pass O(n) detector for URLs carrying `scheme://user:pass@host`
 * credentials in their authority component.
 */
function hasEmbeddedUrlCredentials(token: string): boolean {
  const sep = token.indexOf("://");
  if (sep <= 0) return false;
  const authStart = sep + 3;
  let authEnd = token.length;
  for (let i = authStart; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code === 0x2f || code === 0x3f || code === 0x23) {
      authEnd = i;
      break;
    }
  }
  if (authEnd <= authStart) return false;
  let atIndex = -1;
  for (let i = authStart; i < authEnd; i += 1) {
    if (token.charCodeAt(i) === 0x40) atIndex = i;
  }
  if (atIndex <= authStart) return false;
  for (let i = authStart; i < atIndex; i += 1) {
    if (token.charCodeAt(i) === 0x3a) return true;
  }
  return false;
}

function collapseOrdinaryUrl(token: string): string | null {
  const lower = token.toLowerCase();
  let start = -1;
  if (lower.startsWith("https://")) start = 8;
  else if (lower.startsWith("http://")) start = 7;
  if (start < 0) return null;
  let end = start;
  while (end < token.length) {
    const code = token.charCodeAt(end);
    if (
      code === 0x2f ||
      code === 0x3f ||
      code === 0x23 ||
      code === 0x3a ||
      (code !== 0x2e && isWrapperPunct(code))
    ) {
      break;
    }
    end += 1;
  }
  while (end > start && token.charCodeAt(end - 1) === 0x2e) {
    end -= 1;
  }
  const host = token.slice(start, end);
  return host.length > 0 && host.includes(".") ? host : "";
}

function looksLikeSecretToken(core: string): boolean {
  if (core.startsWith("eyJ") && core.length >= 16) return true;
  const lower = core.toLowerCase();
  if (
    lower.startsWith("sha256:") ||
    lower.startsWith("sha512:") ||
    lower.startsWith("sha1:") ||
    lower.startsWith("-----begin")
  ) {
    return true;
  }
  for (const prefix of SECRET_PREFIXES) {
    if (core.startsWith(prefix) && core.length > prefix.length + 2) return true;
  }
  return false;
}

function matchKeySeparator(
  lower: string,
): { key: string; value: string } | null {
  let sep = -1;
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    if (code === 0x3a || code === 0x3d || code === 0xff1a) {
      sep = i;
      break;
    }
  }
  if (sep <= 0) return null;
  const key = lower.slice(0, sep);
  if (!SENSITIVE_KEY_NAMES.has(key)) return null;
  return { key, value: lower.slice(sep + 1) };
}

function stripLeadingMarkdownLineMarker(line: string): string {
  let i = 0;
  const len = line.length;
  while (i < len && isSpaceChar(line.charCodeAt(i))) i += 1;
  while (i < len && (line[i] === "#" || line[i] === ">")) {
    i += 1;
    while (i < len && isSpaceChar(line.charCodeAt(i))) i += 1;
  }
  if (
    i + 1 < len &&
    (line[i] === "-" || line[i] === "*" || line[i] === "+") &&
    isSpaceChar(line.charCodeAt(i + 1))
  ) {
    i += 2;
    while (i < len && isSpaceChar(line.charCodeAt(i))) i += 1;
    if (
      i + 3 <= len &&
      line[i] === "[" &&
      (line[i + 1] === " " || line[i + 1] === "x" || line[i + 1] === "X") &&
      line[i + 2] === "]"
    ) {
      i += 3;
      while (i < len && isSpaceChar(line.charCodeAt(i))) i += 1;
    }
  } else {
    let digits = i;
    while (
      digits < len &&
      digits - i < 3 &&
      line.charCodeAt(digits) >= 0x30 &&
      line.charCodeAt(digits) <= 0x39
    ) {
      digits += 1;
    }
    if (
      digits > i &&
      digits + 1 < len &&
      (line[digits] === "." || line[digits] === ")") &&
      isSpaceChar(line.charCodeAt(digits + 1))
    ) {
      i = digits + 2;
      while (i < len && isSpaceChar(line.charCodeAt(i))) i += 1;
    }
  }
  return line.slice(i);
}

/**
 * Single-pass O(n) inline Markdown stripper (`[label](url)` -> `label`,
 * removes `*`, `_`, `` ` ``, `~`). Never backtracks on unclosed brackets.
 */
function stripInlineMarkdown(line: string): string {
  let out = "";
  let noMoreLinkClosers = false;
  for (let i = 0; i < line.length; ) {
    const ch = line[i]!;
    if (ch === "[" && !noMoreLinkClosers) {
      const mid = line.indexOf("](", i + 1);
      if (mid === -1) {
        noMoreLinkClosers = true;
      } else {
        const end = line.indexOf(")", mid + 2);
        if (end === -1) {
          noMoreLinkClosers = true;
        } else {
          const inner = line.slice(i + 1, mid);
          for (let j = 0; j < inner.length; j += 1) {
            const c = inner[j]!;
            if (c !== "*" && c !== "`" && c !== "~") out += c;
          }
          i = end + 1;
          continue;
        }
      }
    }
    if (ch === "*" || ch === "`" || ch === "~") {
      i += 1;
      continue;
    }
    if (ch === "_" && (line[i + 1] === "_" || line[i - 1] === "_")) {
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Single-pass O(n) line extractor + Markdown/mention stripper + credential
 * redactor. Used for both Side Chat auto-titles and lazy recap previews.
 */
export function sanitizeSideChatText(
  raw: unknown,
  options: {
    readonly maxScanChars?: number;
    readonly firstLineOnly?: boolean;
    readonly stripLeadingMentions?: boolean;
    readonly collapseUrls?: boolean;
    readonly redactedPlaceholder?: string;
  } = {},
): string {
  if (typeof raw !== "string" || !raw) return "";
  const safe = isSafeValidUtf16(
    raw,
    options.maxScanChars ?? MAX_TITLE_SCAN_CHARS,
  );
  if (!safe) return "";

  const rawLines = safe.split("\n");
  const cleanLines: string[] = [];
  let inFence = false;
  let inPem = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const lowerTrimmed = trimmed.toLowerCase();
    if (lowerTrimmed.includes("-----begin")) {
      inPem = true;
      continue;
    }
    if (inPem) {
      if (lowerTrimmed.includes("-----end") || trimmed === "") {
        inPem = false;
      }
      continue;
    }
    if (!trimmed) continue;

    let candidate = trimmed;
    if (options.stripLeadingMentions) {
      let pos = 0;
      while (pos < candidate.length) {
        while (
          pos < candidate.length &&
          isSpaceChar(candidate.charCodeAt(pos))
        ) {
          pos += 1;
        }
        if (candidate[pos] !== "@") break;
        const start = pos;
        while (
          pos < candidate.length &&
          !isSpaceChar(candidate.charCodeAt(pos))
        ) {
          pos += 1;
        }
        if (pos - start <= 1) {
          pos = start;
          break;
        }
      }
      candidate = candidate.slice(pos).trimStart();
    }

    const stripped = stripInlineMarkdown(
      stripLeadingMarkdownLineMarker(candidate),
    );
    const tokens = stripped.split(/\s+/u);
    const kept: string[] = [];
    let substantiveCount = 0;
    let skipNextSecret = false;
    let skipParamPairs = false;
    let atStart = options.stripLeadingMentions === true;
    const placeholder = options.redactedPlaceholder ?? "";

    const emitRedacted = () => {
      if (placeholder && kept[kept.length - 1] !== placeholder) {
        kept.push(placeholder);
      }
    };

    for (const rawTok of tokens) {
      if (!rawTok) continue;
      if (atStart && rawTok.startsWith("@") && rawTok.length > 1) {
        continue;
      }
      atStart = false;

      const core = stripOuterPunct(rawTok);
      if (!core) continue;
      const lower = core.toLowerCase();

      if (skipParamPairs) {
        if (
          core.includes("=") ||
          lower === "cookie:" ||
          lower === "set-cookie:"
        ) {
          skipNextSecret = false;
          emitRedacted();
          continue;
        }
        skipParamPairs = false;
      }

      if (skipNextSecret) {
        emitRedacted();
        if (core === "=" || core === ":" || AUTH_SCHEMES.has(lower)) {
          if (
            lower === "digest" ||
            lower === "oauth" ||
            lower === "aws4-hmac-sha256"
          ) {
            skipParamPairs = true;
          }
          continue;
        }
        skipNextSecret = false;
        continue;
      }

      if (lower === "bearer") {
        skipNextSecret = true;
        emitRedacted();
        continue;
      }

      const kv = matchKeySeparator(lower);
      if (kv !== null) {
        if (kv.key === "cookie" || kv.key === "set-cookie") {
          skipParamPairs = true;
        }
        if (kv.value.length === 0 || AUTH_SCHEMES.has(kv.value)) {
          skipNextSecret = true;
        }
        emitRedacted();
        continue;
      }

      if (SENSITIVE_KEY_NAMES.has(lower)) {
        if (lower === "cookie" || lower === "set-cookie") {
          skipParamPairs = true;
        }
        skipNextSecret = true;
        emitRedacted();
        continue;
      }

      if (hasEmbeddedUrlCredentials(core) || looksLikeSecretToken(core)) {
        emitRedacted();
        continue;
      }

      if (options.collapseUrls) {
        const host = collapseOrdinaryUrl(core);
        if (host !== null) {
          if (host) {
            kept.push(host);
            substantiveCount += 1;
          }
          continue;
        }
      }

      kept.push(rawTok);
      substantiveCount += 1;
    }

    if (substantiveCount === 0) continue;
    const lineOut = kept.join(" ").trim();
    if (!lineOut) continue;
    cleanLines.push(lineOut);
    if (options.firstLineOnly) break;
  }

  return cleanLines.join("\n").trim();
}

export function isPlaceholderSideChatTitle(rawTitle: unknown): boolean {
  if (typeof rawTitle !== "string") return true;
  const trimmed = rawTitle.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_TITLES.has(trimmed.toLowerCase());
}

function extractTitleFromRawText(raw: unknown): string {
  const cleaned = sanitizeSideChatText(raw, {
    collapseUrls: true,
    firstLineOnly: true,
    maxScanChars: MAX_TITLE_SCAN_CHARS,
    stripLeadingMentions: true,
  });
  return cleaned ? truncateCodePoints(cleaned, MAX_TITLE_CODE_POINTS) : "";
}

function findCachedTitleCandidate(
  cachedMessages: InfiniteData<TeamHubMessagePage> | undefined,
): string {
  const pages = cachedMessages?.pages;
  if (!Array.isArray(pages) || pages.length === 0) return "";

  let latestFallback = "";
  for (let p = pages.length - 1; p >= 0; p -= 1) {
    const items = pages[p]?.items;
    if (!Array.isArray(items)) continue;
    for (const msg of items) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.message_kind && msg.message_kind !== "conversation") continue;
      if (msg.card_title === SIDE_CHAT_FORKED_CARD_TITLE) continue;
      const raw = typeof msg.raw_message === "string" ? msg.raw_message : "";
      if (!raw.trim() || raw.trim() === SIDE_CHAT_FORKED_CARD_TITLE) continue;
      const extracted = extractTitleFromRawText(raw);
      if (!extracted) continue;
      if (msg.author?.kind === "human") {
        return extracted;
      }
      latestFallback = extracted;
    }
  }
  return latestFallback;
}

export function resolveSideChatDisplayTitle({
  cachedMessages,
  defaultTitle,
  latestMessageText,
  rawTitle,
}: {
  readonly rawTitle: unknown;
  readonly defaultTitle: string;
  readonly latestMessageText?: unknown;
  readonly cachedMessages?: InfiniteData<TeamHubMessagePage>;
}): { readonly title: string; readonly isAutoDerived: boolean } {
  if (!isPlaceholderSideChatTitle(rawTitle)) {
    const trimmed = (rawTitle as string).trim();
    return { isAutoDerived: false, title: trimmed };
  }

  const fromCache = findCachedTitleCandidate(cachedMessages);
  if (fromCache) {
    return { isAutoDerived: true, title: fromCache };
  }

  const fromLatest = extractTitleFromRawText(latestMessageText);
  if (fromLatest) {
    return { isAutoDerived: true, title: fromLatest };
  }

  return { isAutoDerived: false, title: defaultTitle };
}
