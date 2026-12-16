import { DISCORD_MAX_TEXT_CHARS } from "./protocol.js";

const URL_MATCH_RE = /https?:\/\/[^\s<>]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?'"`]+$/;
const SENTENCE_BREAK_RE = /[.!?\u3002\uff01\uff1f]\s/g;
const DISCORD_PAIRING_RE =
  /^(?:[!/]pair\s+)?([A-Za-z0-9][A-Za-z0-9\s_-]{4,14}[A-Za-z0-9])$/i;
const CLEAN_PAIRING_RE = /^[A-Z0-9]{6}$/;
const FENCE_OPEN_RE = /^[ \t]{0,3}(?:(`{3,})([^`\n]*)|(~{3,})([^\n]*))$/;
const FENCE_CLOSE_BACKTICK_RE = /^[ \t]{0,3}(`{3,})[ \t]*$/;
const FENCE_CLOSE_TILDE_RE = /^[ \t]{0,3}(~{3,})[ \t]*$/;
const FENCE_LIKE_LINE_RE = /^[ \t]{0,3}(?:`{3,}|~{3,})/;
const SAFE_FENCE_BODY_INDENT = "    ";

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

function firstNonWhitespaceAfter(text: string, start: number): number {
  let pos = start;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === undefined || ch.trim().length > 0) break;
    pos += 1;
  }
  return pos;
}

function matchesClosingFence(line: string, openTicks: string): boolean {
  const close = openTicks.startsWith("~")
    ? FENCE_CLOSE_TILDE_RE.exec(line)?.[1]
    : FENCE_CLOSE_BACKTICK_RE.exec(line)?.[1];
  return Boolean(close && close.length >= openTicks.length);
}

function firstLineOf(text: string): string {
  const nl = text.indexOf("\n");
  return nl === -1 ? text : text.slice(0, nl);
}

/**
 * Inspects the remainder of an open fenced block right after `cut`.
 * Skips trailing whitespace-only content inside the fence; if that reaches a
 * matching closing fence (at a real line start) or EOF, swallows it so no
 * empty or whitespace-only reopened fence chunk is ever emitted.
 */
function resolveFenceTailAfterCut(
  tailRaw: string,
  openTicks: string,
  startsAtLineStart: boolean,
): { readonly closed: boolean; readonly remaining: string } {
  let pos = 0;
  let atLineStart = startsAtLineStart;
  while (pos < tailRaw.length) {
    const nl = tailRaw.indexOf("\n", pos);
    const lineEnd = nl === -1 ? tailRaw.length : nl;
    const line = tailRaw.slice(pos, lineEnd);
    if (atLineStart && matchesClosingFence(line, openTicks)) {
      return {
        closed: true,
        remaining: nl === -1 ? "" : tailRaw.slice(nl + 1).trimStart(),
      };
    }
    if (line.trim().length > 0) {
      return {
        closed: false,
        remaining: tailRaw.slice(pos),
      };
    }
    if (nl === -1) {
      return { closed: true, remaining: "" };
    }
    pos = nl + 1;
    atLineStart = true;
  }
  return { closed: true, remaining: "" };
}

/**
 * Computes active fenced code block state right at `cutIndex` inside `text`.
 * Always evaluates CommonMark opening/closing fence syntax against each
 * COMPLETE original line (never a truncated line prefix) and only closes a
 * fence once the full closing-fence line ends at or before `cutIndex`.
 */
function activeFenceAt(text: string, cutIndex: number): FenceState | undefined {
  let open: FenceState | undefined;
  let pos = 0;
  const limit = Math.min(cutIndex, text.length);
  while (pos < limit) {
    const nl = text.indexOf("\n", pos);
    const fullLineEnd = nl === -1 ? text.length : nl;
    const fullLine = text.slice(pos, fullLineEnd);
    if (open) {
      if (fullLineEnd <= limit && matchesClosingFence(fullLine, open.ticks)) {
        open = undefined;
      }
    } else {
      const opened = FENCE_OPEN_RE.exec(fullLine);
      const ticks = opened?.[1] ?? opened?.[3];
      if (ticks) {
        const rawInfo = opened?.[1] ? (opened[2] ?? "") : (opened?.[4] ?? "");
        const info = rawInfo.trim().slice(0, 24);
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
    if (matchesClosingFence(line, open.ticks)) {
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
    const prevRestLength = rest.length;
    const urls = scanUrlSpans(rest);
    const fenceAtLimit = activeFenceAt(rest, limit);

    // If a complete fenced block fits inside `limit` and starts after index 0,
    // or if the opening fence leaves no room for at least one non-whitespace
    // content grapheme + closing fence, cut right before its opening fence so
    // no orphaned or empty-only fence chunk is ever emitted.
    if (fenceAtLimit && fenceAtLimit.openLineStart > 0) {
      const fenceEnd = findFenceEnd(rest, fenceAtLimit);
      const blockLen =
        fenceEnd !== -1 ? fenceEnd - fenceAtLimit.openLineStart : Infinity;
      const closeReserveAtLimit = fenceAtLimit.ticks.length + 1;
      const reopenLenAtLimit = fenceAtLimit.header.length + 1;
      const maxBodyLenAtLimit = limit - closeReserveAtLimit;
      const bodyStartAtLimit = fenceBodyStart(rest, fenceAtLimit);
      const contentStartAtLimit = firstNonWhitespaceAfter(
        rest,
        bodyStartAtLimit,
      );
      const maxSafeCutAtLimit =
        maxBodyLenAtLimit > 0 ? graphemeSafeCut(rest, maxBodyLenAtLimit) : 0;
      if (
        blockLen <= limit ||
        limit <= closeReserveAtLimit + reopenLenAtLimit ||
        contentStartAtLimit >= maxBodyLenAtLimit ||
        maxSafeCutAtLimit <= contentStartAtLimit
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
      ? firstNonWhitespaceAfter(rest, fenceBodyPos)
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
      const openContentStart = firstNonWhitespaceAfter(rest, openBodyStart);
      const closeSuffix = `\n${openAtCut.ticks}`;
      const reopenPrefix = `${openAtCut.header}\n`;
      const maxBodyLen = limit - closeSuffix.length;
      const maxSafeCut = maxBodyLen > 0 ? graphemeSafeCut(rest, maxBodyLen) : 0;

      if (
        openAtCut.openLineStart > 0 &&
        (cut <= openContentStart ||
          maxBodyLen <= openContentStart ||
          maxSafeCut <= openContentStart ||
          limit <= closeSuffix.length + reopenPrefix.length)
      ) {
        const before = rest.slice(0, openAtCut.openLineStart).trimEnd();
        if (before) {
          chunks.push(before);
          rest = rest.slice(openAtCut.openLineStart).trimStart();
          continue;
        }
      }

      if (
        openAtCut.openLineStart === 0 &&
        openContentStart > openBodyStart &&
        (maxBodyLen <= openContentStart || maxSafeCut <= openContentStart)
      ) {
        // Excess leading blank/whitespace characters inside a chunk-leading
        // fence exceed the remaining budget: collapse leading blank lines and
        // oversized horizontal indentation while preserving >=4 spaces of safe
        // CommonMark indentation so indented ``` or ~~~ body lines are NEVER
        // promoted into columns 0-3 as pseudo-closing fences.
        const leadingTail = resolveFenceTailAfterCut(
          rest.slice(openBodyStart),
          openAtCut.ticks,
          true,
        );
        if (leadingTail.closed) {
          rest = leadingTail.remaining;
          if (rest.length < prevRestLength) {
            continue;
          }
        } else {
          const leadingInlineWs = firstNonWhitespaceAfter(
            leadingTail.remaining,
            0,
          );
          const firstNonWsSlice = leadingTail.remaining.slice(leadingInlineWs);
          const isFenceLikeLine = FENCE_LIKE_LINE_RE.test(
            firstLineOf(firstNonWsSlice),
          );
          const keepSafeIndent =
            leadingInlineWs >= SAFE_FENCE_BODY_INDENT.length &&
            (maxBodyLen - reopenPrefix.length > SAFE_FENCE_BODY_INDENT.length ||
              isFenceLikeLine);
          const trimmedBody =
            leadingInlineWs > 0
              ? keepSafeIndent
                ? `${SAFE_FENCE_BODY_INDENT}${firstNonWsSlice}`
                : isFenceLikeLine
                  ? leadingTail.remaining
                  : firstNonWsSlice
              : leadingTail.remaining;
          const candidate = `${reopenPrefix}${trimmedBody}`.trim();
          if (candidate.length < prevRestLength) {
            rest = candidate;
            continue;
          }
        }
      }

      if (
        maxBodyLen > openContentStart &&
        maxSafeCut > openContentStart &&
        limit > closeSuffix.length + reopenPrefix.length
      ) {
        if (cut <= openContentStart || cut > maxBodyLen) {
          const adjusted = findPreferredBreak(
            rest.slice(0, maxBodyLen),
            true,
            openContentStart,
          );
          cut = adjusted > openContentStart ? adjusted : maxSafeCut;
        }
        if (cut > openContentStart) {
          let effectiveCut = cut;
          let headRaw = rest.slice(0, effectiveCut).replace(/\n+$/, "");
          const lastNlInHead = headRaw.lastIndexOf("\n");
          const lastLineStart = lastNlInHead === -1 ? 0 : lastNlInHead + 1;
          const lastLineText = headRaw.slice(lastLineStart);
          // An intra-line split of a non-closing body line (such as
          // `"~~~" + spaces + "x"`) must NEVER emit a prefix that becomes a
          // valid CommonMark closing fence (`0-3 spaces + >=3 fence chars + ws`).
          if (
            lastLineStart >= openBodyStart &&
            matchesClosingFence(lastLineText, openAtCut.ticks)
          ) {
            if (lastLineStart > openContentStart) {
              effectiveCut = lastLineStart - 1;
              headRaw = rest.slice(0, effectiveCut).replace(/\n+$/, "");
            } else if (
              openAtCut.openLineStart === 0 &&
              maxBodyLen - SAFE_FENCE_BODY_INDENT.length > openContentStart
            ) {
              const safeMaxCut = graphemeSafeCut(
                rest,
                maxBodyLen - SAFE_FENCE_BODY_INDENT.length,
              );
              const indentedCut = Math.min(effectiveCut, safeMaxCut);
              if (indentedCut > openContentStart) {
                effectiveCut = indentedCut;
                headRaw =
                  `${rest.slice(0, lastLineStart)}${SAFE_FENCE_BODY_INDENT}${rest.slice(lastLineStart, effectiveCut)}`.replace(
                    /\n+$/,
                    "",
                  );
              }
            }
          }
          const finalLastNl = headRaw.lastIndexOf("\n");
          const finalLastLineStart = finalLastNl === -1 ? 0 : finalLastNl + 1;
          const headEndsWithPseudoClose =
            finalLastLineStart >= openBodyStart &&
            matchesClosingFence(
              headRaw.slice(finalLastLineStart),
              openAtCut.ticks,
            );
          const afterCut = rest.slice(effectiveCut);
          const strippedLeadingNewlines = afterCut.startsWith("\n");
          const tailRaw = afterCut.replace(/^\n+/, "");
          const bodyContent = headRaw.slice(openBodyStart);
          if (
            !headEndsWithPseudoClose &&
            bodyContent.trim().length > 0 &&
            headRaw.length + closeSuffix.length <= limit
          ) {
            const startsAtLineStart =
              strippedLeadingNewlines ||
              effectiveCut === 0 ||
              rest[effectiveCut - 1] === "\n";
            const tailResolution = tailRaw
              ? resolveFenceTailAfterCut(
                  tailRaw,
                  openAtCut.ticks,
                  startsAtLineStart,
                )
              : { closed: true, remaining: "" };
            const needsContinuationIndent =
              !tailResolution.closed &&
              !startsAtLineStart &&
              FENCE_LIKE_LINE_RE.test(firstLineOf(tailResolution.remaining));
            const reopenedBody = needsContinuationIndent
              ? `${SAFE_FENCE_BODY_INDENT}${tailResolution.remaining}`
              : tailResolution.remaining;
            const candidateRest = tailResolution.closed
              ? tailResolution.remaining
              : `${reopenPrefix}${reopenedBody}`.trim();
            if (candidateRest.length < prevRestLength) {
              chunks.push(`${headRaw}${closeSuffix}`);
              rest = candidateRest;
              continue;
            }
          }
        }
      }

      // Never fall through with an unclosed fence when cutting before the
      // opening fence is possible.
      if (openAtCut.openLineStart > 0) {
        const before = rest.slice(0, openAtCut.openLineStart).trimEnd();
        if (before) {
          chunks.push(before);
          rest = rest.slice(openAtCut.openLineStart).trimStart();
          continue;
        }
      }
    }

    const chunk = rest.slice(0, cut).trim();
    const afterCutRest = rest.slice(cut).trim();
    if (chunk && afterCutRest.length < prevRestLength) {
      chunks.push(chunk);
      rest = afterCutRest;
    } else {
      const forcedCut = Math.max(1, graphemeSafeCut(rest, limit));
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
