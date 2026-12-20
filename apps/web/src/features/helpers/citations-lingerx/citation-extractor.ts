import { resolveChatExternalUrl } from "@/features/rooms/chat/chat-external-link";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

export const MAX_CITATIONS = 12;

const MAX_EXCERPT_LENGTH = 120;
const MAX_FALLBACK_TITLE_LENGTH = 56;
const VAULT_MARKER_PATTERN = /\[vault:lvlt_[^\]]*\]/giu;
// Exclude whitespace, quotes, angle brackets, and CJK / fullwidth punctuation
// so bare URLs embedded in CJK prose terminate before sentence punctuation.
const BARE_URL_PATTERN =
  /https?:\/\/[^\s<>"'`\u2018-\u201f\u3000-\u303f\uff00-\uffef]+/giu;
const TRAILING_URL_PUNCTUATION_CHARS = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "]",
  "\u2019",
  "\u201d",
  "\u3001",
  "\u3002",
  "\u300b",
  "\u3011",
  "\uff01",
  "\uff09",
  "\uff0c",
  "\uff1a",
  "\uff1b",
  "\uff1f",
  '"',
  "'",
  "`",
]);

export type ReferenceCitationKind =
  | "document"
  | "web"
  | "file"
  | "memory"
  | "note";

export interface ReferenceCitation {
  readonly id: string;
  readonly title: string;
  readonly kind: ReferenceCitationKind;
  readonly documentId?: string;
  readonly url?: string;
  readonly host?: string;
  readonly excerpt?: string;
}

export interface ExtractCitationsOptions {
  readonly page?: URL;
}

interface ParsedWebCandidate {
  readonly rawUrl: string;
  readonly label: string | null;
  readonly start: number;
  readonly end: number;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

function defaultPageUrl(): URL {
  if (typeof window !== "undefined" && window.location?.href) {
    try {
      return new URL(window.location.href);
    } catch {
      // Fall through to synthetic origin.
    }
  }
  return new URL("https://app.linger.local/");
}

/**
 * Replaces fenced code blocks (` ``` ` / `~~~`), inline code spans, and
 * `[vault:lvlt_...]` markers with same-length whitespace (preserving newlines)
 * so URL scanning never picks up code examples or LocalVaultCitationsCard links
 * while preserving UTF-16 code-unit offsets for sentence extraction.
 */
function maskNonCitationSpans(raw: string): string {
  // Use UTF-16 code units (`split("")`) so indices match `raw.slice(...)` and
  // `RegExp#matchAll` offsets even when non-BMP emojis appear earlier in text.
  const chars = raw.split("");
  const length = chars.length;

  const maskRange = (start: number, end: number) => {
    for (let i = start; i < end && i < length; i += 1) {
      if (chars[i] !== "\n") {
        chars[i] = " ";
      }
    }
  };

  // 1. Mask fenced code blocks (line-by-line state machine).
  let index = 0;
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  while (index < length) {
    const lineStart = index;
    while (index < length && chars[index] !== "\n") {
      index += 1;
    }
    const lineEnd = index;
    if (index < length && chars[index] === "\n") {
      index += 1;
    }

    const line = raw.slice(lineStart, lineEnd);
    const trimmedStart = line.replace(/^ {0,3}/, "");

    if (openFenceChar === null) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const markerChar = marker[0] as "`" | "~";
        const rest = trimmedStart.slice(marker.length);
        // CommonMark: backtick info strings cannot contain backticks.
        if (markerChar === "~" || !rest.includes("`")) {
          openFenceChar = markerChar;
          openFenceLen = marker.length;
          maskRange(lineStart, lineEnd);
        }
      }
    } else {
      maskRange(lineStart, lineEnd);
      const closePattern =
        openFenceChar === "`"
          ? new RegExp(`^\`{${openFenceLen},}[ \\t]*$`)
          : new RegExp(`^~{${openFenceLen},}[ \\t]*$`);
      if (closePattern.test(trimmedStart)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
    }
  }

  // 2. Mask inline code spans on the remaining unmasked text.
  let pos = 0;
  while (pos < length) {
    if (chars[pos] !== "`") {
      pos += 1;
      continue;
    }
    let tickCount = 0;
    while (pos + tickCount < length && chars[pos + tickCount] === "`") {
      tickCount += 1;
    }
    const searchFrom = pos + tickCount;
    let cursor = searchFrom;
    let foundClose = -1;
    while (cursor < length) {
      if (
        chars[cursor] === "\n" &&
        cursor + 1 < length &&
        chars[cursor + 1] === "\n"
      ) {
        break;
      }
      if (chars[cursor] === "`") {
        let closeTicks = 0;
        while (
          cursor + closeTicks < length &&
          chars[cursor + closeTicks] === "`"
        ) {
          closeTicks += 1;
        }
        if (closeTicks === tickCount) {
          foundClose = cursor + closeTicks;
          break;
        }
        cursor += closeTicks;
        continue;
      }
      cursor += 1;
    }
    if (foundClose !== -1) {
      maskRange(pos, foundClose);
      pos = foundClose;
    } else {
      pos += tickCount;
    }
  }

  // 3. Mask `[vault:lvlt_...]` markers so we never collide with LocalVaultCitationsCard.
  const afterInlineCode = chars.join("");
  for (const match of afterInlineCode.matchAll(VAULT_MARKER_PATTERN)) {
    if (match.index !== undefined) {
      maskRange(match.index, match.index + match[0].length);
    }
  }

  return chars.join("");
}

/**
 * Computes the matching closing `)` UTF-16 index for each `(` on the same line
 * in a single O(n) pass so link scanning and Markdown stripping never suffer
 * quadratic or exponential backtracking on unclosed parentheses.
 */
function findMatchingCloseParens(text: string): Int32Array {
  const matches = new Int32Array(text.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 92 /* '\\' */) {
      i += 1;
      continue;
    }
    if (code === 10 /* '\n' */ || code === 13 /* '\r' */) {
      stack.length = 0;
      continue;
    }
    if (code === 40 /* '(' */) {
      stack.push(i);
    } else if (code === 41 /* ')' */ && stack.length > 0) {
      matches[stack.pop()!] = i;
    }
  }
  return matches;
}

/**
 * Linear-time O(n) stripper for Markdown links `[label](url)` and images
 * `![alt](url)` with balanced parentheses in destinations.
 */
function stripMarkdownLinksAndImages(text: string): string {
  if (!text.includes("[") || !text.includes(")")) {
    return text;
  }
  const closeParens = findMatchingCloseParens(text);
  const length = text.length;
  let out = "";
  let i = 0;

  while (i < length) {
    const isImage = text[i] === "!" && text[i + 1] === "[";
    const bracketStart = isImage ? i + 1 : text[i] === "[" ? i : -1;
    if (bracketStart === -1) {
      out += text[i];
      i += 1;
      continue;
    }

    const closeBracket = text.indexOf("]", bracketStart + 1);
    if (
      closeBracket === -1 ||
      text[closeBracket + 1] !== "(" ||
      text.slice(bracketStart + 1, closeBracket).includes("\n")
    ) {
      out += text[i];
      i += 1;
      continue;
    }

    const openParen = closeBracket + 1;
    const closeParen = closeParens[openParen] ?? -1;
    if (closeParen === -1) {
      out += text[i];
      i += 1;
      continue;
    }

    const label = text.slice(bracketStart + 1, closeBracket);
    if (!isImage && label.length === 0) {
      out += text[i];
      i += 1;
      continue;
    }

    out += label;
    i = closeParen + 1;
  }

  return out;
}

function parseMarkdownLinks(source: string): {
  readonly candidates: ParsedWebCandidate[];
  readonly ranges: Range[];
} {
  const candidates: ParsedWebCandidate[] = [];
  const ranges: Range[] = [];
  if (!source.includes("[") || !source.includes("]") || !source.includes(")")) {
    return { candidates, ranges };
  }
  const closeParens = findMatchingCloseParens(source);
  const length = source.length;
  let i = 0;

  while (i < length) {
    if (source[i] !== "[") {
      i += 1;
      continue;
    }
    const isImage = i > 0 && source[i - 1] === "!";

    // Parse `[label]` allowing balanced nested brackets within a paragraph.
    let bracketDepth = 1;
    let cursor = i + 1;
    let closeBracket = -1;
    while (cursor < length) {
      const ch = source[cursor]!;
      if (ch === "\\" && cursor + 1 < length) {
        cursor += 2;
        continue;
      }
      if (ch === "\n" && source[cursor + 1] === "\n") {
        break;
      }
      if (ch === "[") {
        bracketDepth += 1;
      } else if (ch === "]") {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          closeBracket = cursor;
          break;
        }
      }
      cursor += 1;
    }

    if (closeBracket === -1 || source[closeBracket + 1] !== "(") {
      i += 1;
      continue;
    }

    const openParen = closeBracket + 1;
    const label = source.slice(i + 1, closeBracket);
    let destCursor = openParen + 1;
    while (
      destCursor < length &&
      (source[destCursor] === " " || source[destCursor] === "\t")
    ) {
      destCursor += 1;
    }

    let rawUrl = "";
    let closeParen = -1;

    if (source[destCursor] === "<") {
      const angleEnd = source.indexOf(">", destCursor + 1);
      if (angleEnd !== -1) {
        rawUrl = source.slice(destCursor + 1, angleEnd);
        let tail = angleEnd + 1;
        while (tail < length && source[tail] !== ")" && source[tail] !== "\n") {
          tail += 1;
        }
        if (source[tail] === ")") {
          closeParen = tail;
        }
      }
    } else {
      const matchedClose = closeParens[openParen] ?? -1;
      if (matchedClose !== -1) {
        const inner = source.slice(destCursor, matchedClose);
        let urlEnd = inner.length;
        for (let k = 0; k < inner.length; k += 1) {
          const ch = inner[k]!;
          if (ch === " " || ch === "\t") {
            urlEnd = k;
            break;
          }
        }
        rawUrl = inner.slice(0, urlEnd);
        closeParen = matchedClose;
      }
    }

    if (closeParen !== -1 && rawUrl.trim()) {
      const linkEnd = closeParen + 1;
      if (!isImage) {
        candidates.push({
          rawUrl: rawUrl.trim(),
          label,
          start: i,
          end: linkEnd,
        });
      }
      ranges.push({ start: isImage ? i - 1 : i, end: linkEnd });
      i = linkEnd;
      continue;
    }

    i += 1;
  }

  return { candidates, ranges };
}

function trimBareUrl(raw: string): string {
  let end = raw.length;
  let openCount = 0;
  let closeCount = 0;
  for (let i = 0; i < end; i += 1) {
    const ch = raw[i];
    if (ch === "(") openCount += 1;
    else if (ch === ")") closeCount += 1;
  }

  while (end > 0) {
    const last = raw[end - 1]!;
    if (TRAILING_URL_PUNCTUATION_CHARS.has(last)) {
      end -= 1;
      continue;
    }
    if (last === ")" && closeCount > openCount) {
      closeCount -= 1;
      end -= 1;
      continue;
    }
    break;
  }

  return raw.slice(0, end);
}

function isInsideRanges(pos: number, ranges: readonly Range[]): boolean {
  for (const range of ranges) {
    if (pos >= range.start && pos < range.end) {
      return true;
    }
  }
  return false;
}

function parseWebCandidates(maskedSource: string): ParsedWebCandidate[] {
  const { candidates: mdCandidates, ranges: mdRanges } =
    parseMarkdownLinks(maskedSource);
  const allCandidates: ParsedWebCandidate[] = [...mdCandidates];

  for (const match of maskedSource.matchAll(BARE_URL_PATTERN)) {
    const start = match.index;
    if (start === undefined || isInsideRanges(start, mdRanges)) {
      continue;
    }
    const rawUrl = trimBareUrl(match[0]);
    if (!rawUrl) continue;
    allCandidates.push({
      rawUrl,
      label: null,
      start,
      end: start + rawUrl.length,
    });
  }

  allCandidates.sort((a, b) => a.start - b.start);
  return allCandidates;
}

function normalizeUrlDedupKey(target: URL): string {
  const normalized = new URL(target.href);
  normalized.hash = "";
  if (normalized.pathname.length > 1) {
    normalized.pathname = normalized.pathname.replace(/\/+$/u, "") || "/";
  }
  return normalized.href;
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  let cut = Math.max(1, maxLength - 1);
  // Avoid slicing in the middle of a UTF-16 surrogate pair.
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return `${text.slice(0, cut).trimEnd()}…`;
}

function decodePathSafely(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

export function formatSanitizedUrlDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./i, "");
    const cleanPath = decodePathSafely(parsed.pathname).replace(/\/+$/u, "");
    const combined =
      cleanPath && cleanPath !== "/" ? `${host}${cleanPath}` : host;
    return combined;
  } catch {
    return rawUrl;
  }
}

function deriveWebTitle(
  label: string | null,
  target: URL,
  host: string,
): string {
  if (label !== null) {
    const cleaned = stripInlineMarkdown(label).trim();
    if (cleaned && !/^https?:\/\//i.test(cleaned)) {
      return truncateText(cleaned, 80);
    }
  }
  const cleanPath = decodePathSafely(target.pathname).replace(/\/+$/u, "");
  const fallback =
    cleanPath && cleanPath !== "/" ? `${host}${cleanPath}` : host;
  return truncateText(fallback, MAX_FALLBACK_TITLE_LENGTH);
}

function stripInlineMarkdown(text: string): string {
  return stripMarkdownLinksAndImages(text)
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/__([^_]+)__/gu, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,;:!?\u3002\uff01\uff1f])/gu, "$1$2")
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,;:!?\u3002\uff01\uff1f])/gu, "$1$2")
    .replace(/^[\s>#*-]+/u, "")
    .replace(/^\d+[.)]\s+/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function replaceBareUrlsForExcerpt(text: string): string {
  return text.replace(BARE_URL_PATTERN, (matched) => {
    const trimmed = trimBareUrl(matched);
    const trailing = matched.slice(trimmed.length);
    try {
      const parsed = new URL(trimmed);
      return `${parsed.hostname.replace(/^www\./i, "")}${trailing}`;
    } catch {
      return matched;
    }
  });
}

function extractSentenceAroundOffset(
  text: string,
  offset: number,
  focusHost?: string,
): string | undefined {
  if (!text || offset < 0 || offset > text.length) return undefined;

  const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const nextNewline = text.indexOf("\n", offset);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  const line = text.slice(lineStart, lineEnd);
  const relOffset = offset - lineStart;

  // Find URL spans on this line so dots inside URLs never break sentences.
  const urlSpans: Range[] = [];
  for (const match of line.matchAll(BARE_URL_PATTERN)) {
    if (match.index !== undefined) {
      const trimmed = trimBareUrl(match[0]);
      urlSpans.push({
        start: match.index,
        end: match.index + trimmed.length,
      });
    }
  }

  let sentenceStart = 0;
  let sentenceEnd = line.length;

  const isBoundaryAt = (idx: number): boolean => {
    if (isInsideRanges(idx, urlSpans)) return false;
    const ch = line[idx];
    if (ch === "\u3002" || ch === "\uff01" || ch === "\uff1f") return true;
    if (ch === "." || ch === "!" || ch === "?") {
      const prev = idx > 0 ? (line[idx - 1] ?? "") : "";
      const next = idx + 1 < line.length ? (line[idx + 1] ?? "") : "";
      // Avoid breaking numbered list prefixes like "1. " or decimal numbers.
      if (ch === "." && /\d/.test(prev) && (next === " " || /\d/.test(next))) {
        return false;
      }
      return next === "" || /\s/.test(next);
    }
    return false;
  };

  for (let i = relOffset - 1; i >= 0; i -= 1) {
    if (isBoundaryAt(i)) {
      sentenceStart = i + 1;
      break;
    }
  }
  for (let i = relOffset; i < line.length; i += 1) {
    if (isBoundaryAt(i)) {
      sentenceEnd = i + 1;
      break;
    }
  }

  const rawSentence = line.slice(sentenceStart, sentenceEnd).trim();
  const cleaned = stripInlineMarkdown(replaceBareUrlsForExcerpt(rawSentence));
  if (!cleaned) return undefined;

  // Skip excerpts that add no context beyond the bare host or URL itself.
  if (
    focusHost &&
    cleaned.replace(/[.,;:!?\u3002\uff01\uff1f\s]+$/u, "").toLowerCase() ===
      focusHost.toLowerCase()
  ) {
    return undefined;
  }

  return truncateText(cleaned, MAX_EXCERPT_LENGTH);
}

function findDocumentExcerpt(
  maskedRaw: string,
  title: string,
): string | undefined {
  if (!maskedRaw || !title) return undefined;
  const lowerRaw = maskedRaw.toLowerCase();
  const lowerTitle = title.toLowerCase();

  let offset = lowerRaw.indexOf(`@${lowerTitle}`);
  if (offset === -1) {
    offset = lowerRaw.indexOf(lowerTitle);
  }
  if (offset === -1) return undefined;

  return extractSentenceAroundOffset(maskedRaw, offset);
}

/**
 * Extracts deduplicated inline Room document citations and validated external
 * web citations from an Agent message, capped at `MAX_CITATIONS`.
 *
 * Excludes standalone document cards, file segments, message attachments,
 * code blocks/spans, and `[vault:lvlt_...]` markers (which are rendered by
 * `LocalVaultCitationsCard`).
 */
const RESOURCE_PAIR_SEGMENTS = new Set([
  "abs",
  "articles",
  "blob",
  "commit",
  "commits",
  "discussions",
  "doc",
  "docs",
  "dp",
  "issue",
  "issues",
  "notes",
  "p",
  "pages",
  "pdf",
  "posts",
  "pull",
  "pulls",
  "releases",
  "rfc",
  "status",
  "tag",
  "tree",
  "v",
  "video",
  "watch",
  "wiki",
]);

function parsedPathSegments(rawUrl: string | undefined): {
  readonly segments: readonly string[];
  readonly search: string;
} {
  if (!rawUrl) return { segments: [], search: "" };
  try {
    const parsed = new URL(rawUrl);
    const decoded = decodePathSafely(parsed.pathname).replace(/\/+$/u, "");
    const segments = decoded
      .split("/")
      .map((part) => part.trim())
      .filter(Boolean);
    return { segments, search: parsed.search };
  } catch {
    return { segments: [], search: "" };
  }
}

function compactSearchSuffix(search: string): string {
  if (!search || search === "?") return "";
  return truncateText(search, 24);
}

/**
 * Reports whether a web citation carries a meaningful human-authored title
 * distinct from its bare host or auto-generated `host/path` fallback.
 */
export function hasDistinctWebTitle(citation: ReferenceCitation): boolean {
  if (citation.kind !== "web") return false;
  const title = citation.title.trim();
  if (!title || /^https?:\/\//i.test(title)) return false;

  const lowerTitle = title.toLowerCase();
  const host = (citation.host ?? "").trim().toLowerCase();
  if (!host) return true;

  if (
    lowerTitle === host ||
    lowerTitle === `www.${host}` ||
    lowerTitle.startsWith(`${host}/`) ||
    lowerTitle.startsWith(`www.${host}/`)
  ) {
    return false;
  }
  return true;
}

function extractDistinctPathLabel(
  citation: ReferenceCitation,
  siblings: readonly ReferenceCitation[],
): string | null {
  const { segments, search } = parsedPathSegments(citation.url);
  const siblingInfos = siblings
    .filter((item) => item.id !== citation.id)
    .map((item) => parsedPathSegments(item.url));

  const samePathCollision = siblingInfos.some(
    (other) =>
      other.segments.length === segments.length &&
      other.segments.every((seg, idx) => seg === segments[idx]),
  );

  if (segments.length === 0) {
    return search ? compactSearchSuffix(search) : null;
  }

  let base: string;
  if (segments.length === 1) {
    base = `/${segments[0]!}`;
  } else {
    const prev = segments[segments.length - 2]!;
    const last = segments[segments.length - 1]!;
    if (RESOURCE_PAIR_SEGMENTS.has(prev.toLowerCase())) {
      base = `/${prev}/${last}`;
    } else {
      const lastCollides = siblingInfos.some(
        (other) =>
          other.segments.length > 0 &&
          other.segments[other.segments.length - 1] === last,
      );
      if (!lastCollides) {
        base = `\u2026/${last}`;
      } else if (segments.length === 2) {
        base = `/${prev}/${last}`;
      } else {
        base = `\u2026/${prev}/${last}`;
      }
    }
  }

  if (samePathCollision && search) {
    return `${base}${compactSearchSuffix(search)}`;
  }
  return base;
}

/**
 * Computes compact, distinctive chip labels for all citations in a message so
 * same-domain links (e.g. multiple GitHub PRs or bare docs URLs) never collapse
 * into identical repeated host pills.
 */
export function deriveCitationChipLabels(
  citations: readonly ReferenceCitation[],
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  const webByHost = new Map<string, ReferenceCitation[]>();

  for (const citation of citations) {
    if (citation.kind !== "web") continue;
    const hostKey = (citation.host ?? "").trim().toLowerCase();
    if (!hostKey) continue;
    const group = webByHost.get(hostKey);
    if (group) group.push(citation);
    else webByHost.set(hostKey, [citation]);
  }

  for (const citation of citations) {
    if (citation.kind !== "web") {
      labels.set(citation.id, citation.title);
      continue;
    }

    const hostKey = (citation.host ?? "").trim().toLowerCase();
    const sameHostSiblings = hostKey ? (webByHost.get(hostKey) ?? []) : [];

    if (hasDistinctWebTitle(citation)) {
      labels.set(citation.id, citation.title);
      continue;
    }

    if (sameHostSiblings.length > 1) {
      const tail = extractDistinctPathLabel(citation, sameHostSiblings);
      if (tail) {
        labels.set(citation.id, tail);
        continue;
      }
    }

    labels.set(citation.id, citation.host ?? citation.title);
  }

  // Second pass: if two citations on the same host share an identical label
  // (for example, two Markdown links both titled "View PR"), append a compact
  // distinguishing path tail.
  for (const sameHostSiblings of webByHost.values()) {
    if (sameHostSiblings.length < 2) continue;
    const byLabel = new Map<string, ReferenceCitation[]>();
    for (const item of sameHostSiblings) {
      const current = labels.get(item.id) ?? item.title;
      const bucket = byLabel.get(current);
      if (bucket) bucket.push(item);
      else byLabel.set(current, [item]);
    }
    for (const [sharedLabel, group] of byLabel) {
      if (group.length < 2) continue;
      for (const item of group) {
        const tail = extractDistinctPathLabel(item, group);
        if (tail && tail !== sharedLabel) {
          labels.set(item.id, `${sharedLabel} \u00b7 ${tail}`);
        }
      }
    }
  }

  return labels;
}

/**
 * Formats the full hover tooltip (`title`) for a citation chip, preserving
 * both the human-readable title and sanitized domain/path.
 */
export function formatCitationChipTooltip(citation: ReferenceCitation): string {
  if (citation.kind !== "web") {
    return citation.title;
  }
  const sanitized = citation.url
    ? formatSanitizedUrlDisplay(citation.url)
    : (citation.host ?? "");
  if (hasDistinctWebTitle(citation) && sanitized) {
    return `${citation.title} \u00b7 ${sanitized}`;
  }
  return sanitized || citation.title;
}

export function extractMessageCitations(
  message: TeamHubMessage,
  options?: ExtractCitationsOptions,
): ReferenceCitation[] {
  const citations: ReferenceCitation[] = [];
  const seen = new Set<string>();
  const rawMessage =
    typeof message.raw_message === "string" ? message.raw_message : "";
  const maskedRaw = rawMessage ? maskNonCitationSpans(rawMessage) : "";

  const segments = Array.isArray(message.segments) ? message.segments : [];
  for (const segment of segments) {
    if (citations.length >= MAX_CITATIONS) break;
    if (!segment || typeof segment !== "object") continue;
    if (segment.type === "document" && segment.presentation !== "card") {
      const id = `doc:${segment.document_id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const title =
        segment.content.trim().replace(/^@/, "") || segment.document_id;
      const excerpt = maskedRaw
        ? findDocumentExcerpt(maskedRaw, title)
        : undefined;
      citations.push({
        id,
        kind: "document",
        documentId: segment.document_id,
        title,
        ...(excerpt ? { excerpt } : {}),
      });
    }
  }

  if (
    citations.length < MAX_CITATIONS &&
    maskedRaw &&
    /https?:\/\//i.test(maskedRaw)
  ) {
    const page = options?.page ?? defaultPageUrl();
    const webCandidates = parseWebCandidates(maskedRaw);
    for (const candidate of webCandidates) {
      if (citations.length >= MAX_CITATIONS) break;
      const target = resolveChatExternalUrl(candidate.rawUrl, page);
      if (!target) continue;

      const dedupKey = `web:${normalizeUrlDedupKey(target)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const host = target.hostname.replace(/^www\./i, "");
      const title = deriveWebTitle(candidate.label, target, host);
      const excerpt = extractSentenceAroundOffset(
        maskedRaw,
        candidate.start,
        host,
      );

      citations.push({
        id: dedupKey,
        kind: "web",
        title,
        url: target.href,
        host,
        ...(excerpt ? { excerpt } : {}),
      });
    }
  }

  return citations;
}
