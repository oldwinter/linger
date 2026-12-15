import { DISCORD_MAX_TEXT_CHARS } from "./protocol.js";

const URL_MATCH_RE = /https?:\/\/[^\s<>]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?'"`]+$/;
const SENTENCE_BREAK_RE = /[.!?\u3002\uff01\uff1f]\s/g;
const DISCORD_PAIRING_RE =
  /^(?:[!/]pair\s+)?([A-Za-z0-9][A-Za-z0-9\s_-]{4,14}[A-Za-z0-9])$/i;
const CLEAN_PAIRING_RE = /^[A-Z0-9]{6}$/;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,})([^`\n]*)$/;
const FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,})[ \t]*$/;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface Span {
  readonly start: number;
  readonly end: number;
}

interface FenceState {
  readonly ticks: string;
  readonly header: string;
  readonly openLineStart: number;
}

function scanUrlSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(URL_MATCH_RE)) {
    const start = match.index;
    const raw = match[0];
    let endOffset = raw.length;
    let depth = 0;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        if (depth === 0) {
          endOffset = i;
          break;
        }
        depth -= 1;
      }
    }
    let clean = raw.slice(0, endOffset).replace(TRAILING_PUNCT_RE, "");
    while (clean.endsWith("(")) {
      clean = clean.slice(0, -1);
    }
    const minLen = clean.startsWith("https://") ? 8 : 7;
    if (clean.length > minLen) {
      spans.push({ start, end: start + clean.length });
    }
  }
  return spans;
}

export function graphemeSafeCut(text: string, maxChars: number): number {
  let cut = 0;
  for (const { index, segment } of segmenter.segment(text)) {
    const end = index + segment.length;
    if (end > maxChars) break;
    cut = end;
  }
  if (cut > 0) return cut;
  if (maxChars > 1) {
    const unit = text.charCodeAt(maxChars - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      return maxChars - 1;
    }
  }
  return maxChars;
}

function findPreferredBreak(
  window: string,
  insideFence: boolean,
  minFenceNewlinePos = 0,
): number {
  const half = Math.floor(window.length / 2);
  if (insideFence) {
    const newline = window.lastIndexOf("\n");
    return newline > minFenceNewlinePos ? newline : -1;
  }
  const para = window.lastIndexOf("\n\n");
  if (para >= half) return para;
  const line = window.lastIndexOf("\n");
  if (line >= half) return line;
  let sentence = -1;
  for (const m of window.matchAll(SENTENCE_BREAK_RE)) {
    sentence = m.index;
  }
  if (sentence >= half) return sentence + 1;
  const space = window.lastIndexOf(" ");
  if (space >= half) return space;
  return -1;
}

function fenceBodyStart(text: string, fence: FenceState): number {
  const openNl = text.indexOf("\n", fence.openLineStart);
  return openNl === -1 ? text.length : openNl + 1;
}

function firstNonNewlineAfter(text: string, start: number): number {
  let pos = start;
  while (pos < text.length && text[pos] === "\n") {
    pos += 1;
  }
  return pos;
}

/** Computes active fenced code block state right at `cutIndex` inside `text`. */
function activeFenceAt(text: string, cutIndex: number): FenceState | undefined {
  let open: FenceState | undefined;
  let pos = 0;
  const limit = Math.min(cutIndex, text.length);
  while (pos < limit) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl > limit ? limit : nl;
    const line = text.slice(pos, lineEnd);
    if (open) {
      const close = FENCE_CLOSE_RE.exec(line)?.[1];
      if (close && close.length >= open.ticks.length) {
        open = undefined;
      }
    } else {
      const opened = FENCE_OPEN_RE.exec(line);
      if (opened?.[1]) {
        const ticks = opened[1];
        const info = (opened[2] ?? "").trim().slice(0, 24);
        open = {
          ticks,
          header: `${ticks}${info}`,
          openLineStart: pos,
        };
      }
    }
    if (nl === -1 || nl >= limit) break;
    pos = nl + 1;
  }
  return open;
}

/** Finds the end index (exclusive) of the matching closing fence after `open`, or -1 if unclosed. */
function findFenceEnd(text: string, open: FenceState): number {
  const firstNl = text.indexOf("\n", open.openLineStart);
  if (firstNl === -1) return -1;
  let pos = firstNl + 1;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(pos, lineEnd);
    const close = FENCE_CLOSE_RE.exec(line)?.[1];
    if (close && close.length >= open.ticks.length) {
      return lineEnd;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return -1;
}

/**
 * Splits Markdown or plain text into Discord-safe chunks (<= 2000 UTF-16 code units):
 * - Never breaks grapheme clusters or surrogate pairs
 * - Never splits URLs that fit within one chunk
 * - Keeps fenced ``` code blocks intact when possible, and cleanly closes/reopens
 *   oversized code fences across chunks so Markdown stays valid in every message.
 */
export function splitDiscordText(
  text: string,
  maxChars = DISCORD_MAX_TEXT_CHARS,
): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  let rest = text.replace(/\r\n?/g, "\n").trim();

  while (rest.length > limit) {
    const urls = scanUrlSpans(rest);
    const fenceAtLimit = activeFenceAt(rest, limit);

    // If a complete fenced block fits inside `limit` and starts after index 0,
    // or if the opening fence leaves no room for any body line + closing fence,
    // cut right before its opening fence so no orphaned fence header is emitted.
    if (fenceAtLimit && fenceAtLimit.openLineStart > 0) {
      const fenceEnd = findFenceEnd(rest, fenceAtLimit);
      const blockLen =
        fenceEnd !== -1 ? fenceEnd - fenceAtLimit.openLineStart : Infinity;
      const closeReserveAtLimit = fenceAtLimit.ticks.length + 1;
      const bodyStartAtLimit = fenceBodyStart(rest, fenceAtLimit);
      if (
        blockLen <= limit ||
        bodyStartAtLimit >= limit - closeReserveAtLimit
      ) {
        const before = rest.slice(0, fenceAtLimit.openLineStart).trimEnd();
        if (before) {
          chunks.push(before);
          rest = rest.slice(fenceAtLimit.openLineStart).trimStart();
          continue;
        }
      }
    }

    const closingReserve = fenceAtLimit ? fenceAtLimit.ticks.length + 1 : 0;
    const fenceBodyPos = fenceAtLimit ? fenceBodyStart(rest, fenceAtLimit) : 0;
    const fenceContentStart = fenceAtLimit
      ? firstNonNewlineAfter(rest, fenceBodyPos)
      : 0;
    const effectiveLimit =
      closingReserve > 0 && limit - closingReserve > fenceBodyPos
        ? limit - closingReserve
        : limit;

    const window = rest.slice(0, effectiveLimit);
    let cut = findPreferredBreak(
      window,
      Boolean(fenceAtLimit),
      fenceAtLimit ? fenceContentStart : 0,
    );
    if (cut <= 0) {
      cut = graphemeSafeCut(rest, effectiveLimit);
    }

    // Never slice inside a URL that fits intact in a single chunk, while also
    // refusing to back up into an empty opening code-fence header.
    const splitUrl = urls.find((span) => span.start < cut && span.end > cut);
    if (splitUrl) {
      const urlLen = splitUrl.end - splitUrl.start;
      if (splitUrl.start > 0 && urlLen <= limit) {
        if (
          !fenceAtLimit ||
          splitUrl.start <= fenceAtLimit.openLineStart ||
          splitUrl.start > fenceContentStart
        ) {
          cut = splitUrl.start;
        } else if (fenceAtLimit.openLineStart > 0) {
          cut = fenceAtLimit.openLineStart;
        }
      }
    }

    // Recompute fence state at the final chosen `cut`.
    const openAtCut = activeFenceAt(rest, cut);
    if (openAtCut) {
      const openBodyStart = fenceBodyStart(rest, openAtCut);
      const openContentStart = firstNonNewlineAfter(rest, openBodyStart);
      const closeSuffix = `\n${openAtCut.ticks}`;
      const reopenPrefix = `${openAtCut.header}\n`;
      const maxBodyLen = limit - closeSuffix.length;

      if (
        openAtCut.openLineStart > 0 &&
        (cut <= openBodyStart || maxBodyLen <= openBodyStart)
      ) {
        const before = rest.slice(0, openAtCut.openLineStart).trimEnd();
        if (before) {
          chunks.push(before);
          rest = rest.slice(openAtCut.openLineStart).trimStart();
          continue;
        }
      }

      if (
        maxBodyLen > openBodyStart &&
        limit > closeSuffix.length + reopenPrefix.length
      ) {
        const minFenceCut =
          openContentStart < maxBodyLen ? openContentStart : openBodyStart;
        if (cut <= minFenceCut || cut > maxBodyLen) {
          const adjusted = findPreferredBreak(
            rest.slice(0, maxBodyLen),
            true,
            minFenceCut,
          );
          cut =
            adjusted > minFenceCut
              ? adjusted
              : graphemeSafeCut(rest, maxBodyLen);
        }
        if (cut > openBodyStart) {
          const headRaw = rest.slice(0, cut).replace(/\n+$/, "");
          const tailRaw = rest.slice(cut).replace(/^\n+/, "");
          const bodyContent = headRaw.slice(openBodyStart);
          if (
            bodyContent.length > 0 &&
            headRaw.length + closeSuffix.length <= limit
          ) {
            chunks.push(`${headRaw}${closeSuffix}`);
            if (!tailRaw) {
              rest = "";
              continue;
            }
            const firstTailNl = tailRaw.indexOf("\n");
            const firstTailLine =
              firstTailNl === -1 ? tailRaw : tailRaw.slice(0, firstTailNl);
            const closingMatch = FENCE_CLOSE_RE.exec(firstTailLine)?.[1];
            if (closingMatch && closingMatch.length >= openAtCut.ticks.length) {
              rest =
                firstTailNl === -1
                  ? ""
                  : tailRaw.slice(firstTailNl + 1).trimStart();
            } else {
              rest = `${reopenPrefix}${tailRaw}`.trim();
            }
            continue;
          }
        }
      }
    }

    const chunk = rest.slice(0, cut).trim();
    if (chunk) {
      chunks.push(chunk);
      rest = rest.slice(cut).trim();
    } else {
      const forcedCut = graphemeSafeCut(rest, limit);
      const forced = rest.slice(0, forcedCut).trim();
      if (forced) chunks.push(forced);
      rest = rest.slice(forcedCut).trim();
    }
  }

  if (rest) {
    chunks.push(rest);
  }
  return chunks;
}

/**
 * Extracts a normalized 6-character pairing code from a private Discord DM.
 * Accepts `ABC234`, `ABC-234`, `ABC 234`, `/pair ABC234`, or `!pair ABC234`.
 */
export function extractDiscordPairingCode(
  rawText: string | undefined,
): string | undefined {
  if (!rawText) return undefined;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > 96) return undefined;
  const match = DISCORD_PAIRING_RE.exec(trimmed);
  if (!match?.[1]) return undefined;
  const normalized = match[1].replace(/[\s_-]+/g, "").toUpperCase();
  return CLEAN_PAIRING_RE.test(normalized) ? normalized : undefined;
}
