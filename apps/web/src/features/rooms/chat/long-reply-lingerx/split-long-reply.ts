export const HISTORICAL_FOLD_CHARS = 6_000;
export const HISTORICAL_FOLD_LINES = 120;
export const LATEST_FOLD_CHARS = 16_000;
export const LATEST_FOLD_LINES = 260;
export const PREVIEW_TARGET_CHARS = 2_800;
export const PREVIEW_TARGET_LINES = 48;
export const MIN_SAVED_CHARS = 1_200;

export interface LongReplyPreviewSplit {
  readonly folded: boolean;
  readonly previewBody: string;
  readonly totalChars: number;
  readonly totalLines: number;
  readonly hiddenChars: number;
}

interface CutCandidate {
  readonly fenceChar: "`" | "~" | "";
  readonly fenceLen: number;
  readonly idx: number;
}

function safeUtf16SliceIndex(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const prevCodeUnit = text.charCodeAt(index - 1);
  if (prevCodeUnit >= 0xd800 && prevCodeUnit <= 0xdbff) {
    return index - 1;
  }
  return index;
}

function updateFenceState(
  body: string,
  lineStart: number,
  contentEnd: number,
  fenceChar: "`" | "~" | "",
  fenceLen: number,
): { readonly fenceChar: "`" | "~" | ""; readonly fenceLen: number } {
  let indent = 0;
  let pos = lineStart;
  while (pos < contentEnd && body[pos] === " " && indent < 4) {
    indent += 1;
    pos += 1;
  }
  if (indent >= 4 || pos >= contentEnd) {
    return { fenceChar, fenceLen };
  }

  const ch = body[pos];
  if (fenceChar === "") {
    if (ch !== "`" && ch !== "~") {
      return { fenceChar, fenceLen };
    }
    let runEnd = pos;
    while (runEnd < contentEnd && body[runEnd] === ch) {
      runEnd += 1;
    }
    const runLen = runEnd - pos;
    if (runLen < 3) {
      return { fenceChar, fenceLen };
    }
    if (ch === "`") {
      for (let i = runEnd; i < contentEnd; i += 1) {
        if (body[i] === "`") {
          return { fenceChar, fenceLen };
        }
      }
    }
    return { fenceChar: ch, fenceLen: runLen };
  }

  if (ch !== fenceChar) {
    return { fenceChar, fenceLen };
  }
  let runEnd = pos;
  while (runEnd < contentEnd && body[runEnd] === fenceChar) {
    runEnd += 1;
  }
  if (runEnd - pos < fenceLen) {
    return { fenceChar, fenceLen };
  }
  for (let i = runEnd; i < contentEnd; i += 1) {
    const trailing = body[i];
    if (trailing !== " " && trailing !== "\t") {
      return { fenceChar, fenceLen };
    }
  }
  return { fenceChar: "", fenceLen: 0 };
}

function isBlankLine(
  body: string,
  lineStart: number,
  contentEnd: number,
): boolean {
  for (let i = lineStart; i < contentEnd; i += 1) {
    const ch = body[i];
    if (ch !== " " && ch !== "\t") {
      return false;
    }
  }
  return true;
}

/**
 * Single-pass O(n) preview splitter for long Markdown replies.
 * Cuts cleanly at paragraph or safe line boundaries outside fenced code blocks,
 * auto-closes unclosed fences when a single long fence spans the cut point,
 * and never splits UTF-16 surrogate pairs.
 */
export function splitLongReplyPreview(
  body: string,
  options?: { readonly isRecentMessage?: boolean },
): LongReplyPreviewSplit {
  const totalChars = body.length;
  if (totalChars === 0) {
    return {
      folded: false,
      previewBody: body,
      totalChars: 0,
      totalLines: 0,
      hiddenChars: 0,
    };
  }

  const charLimit = options?.isRecentMessage
    ? LATEST_FOLD_CHARS
    : HISTORICAL_FOLD_CHARS;
  const lineLimit = options?.isRecentMessage
    ? LATEST_FOLD_LINES
    : HISTORICAL_FOLD_LINES;

  let totalLines = 0;
  let fenceChar: "`" | "~" | "" = "";
  let fenceLen = 0;
  let lastParagraphCut = 0;
  let lastSafeNewlineOutsideFence = 0;
  let lastLineCut: CutCandidate | null = null;
  let fallbackTargetCut: CutCandidate | null = null;
  let reachedTarget = false;

  let lineStart = 0;
  while (lineStart <= totalChars) {
    const newlineIdx = body.indexOf("\n", lineStart);
    const lineEnd = newlineIdx === -1 ? totalChars : newlineIdx;
    const contentEnd =
      lineEnd > lineStart && body[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    totalLines += 1;

    if (!reachedTarget) {
      if (
        fenceChar === "" &&
        lineStart > 0 &&
        lineStart <= PREVIEW_TARGET_CHARS &&
        totalLines <= PREVIEW_TARGET_LINES &&
        isBlankLine(body, lineStart, contentEnd)
      ) {
        lastParagraphCut = lineStart;
      }

      const nextFence = updateFenceState(
        body,
        lineStart,
        contentEnd,
        fenceChar,
        fenceLen,
      );
      fenceChar = nextFence.fenceChar;
      fenceLen = nextFence.fenceLen;

      if (
        lineEnd <= PREVIEW_TARGET_CHARS &&
        totalLines <= PREVIEW_TARGET_LINES
      ) {
        lastLineCut = { fenceChar, fenceLen, idx: lineEnd };
        if (fenceChar === "") {
          lastSafeNewlineOutsideFence = lineEnd;
        }
      } else {
        reachedTarget = true;
        fallbackTargetCut = {
          fenceChar,
          fenceLen,
          idx: Math.min(PREVIEW_TARGET_CHARS, lineEnd),
        };
      }
    }

    if (newlineIdx === -1) break;
    lineStart = newlineIdx + 1;
    if (lineStart === totalChars) {
      totalLines += 1;
      break;
    }
  }

  if (totalChars < charLimit && totalLines < lineLimit) {
    return {
      folded: false,
      previewBody: body,
      totalChars,
      totalLines,
      hiddenChars: 0,
    };
  }

  let cutIdx: number;
  let closeFence = "";
  if (lastParagraphCut >= 400) {
    cutIdx = lastParagraphCut;
  } else if (lastSafeNewlineOutsideFence >= 400) {
    cutIdx = lastSafeNewlineOutsideFence;
  } else if (lastLineCut && lastLineCut.idx >= 200) {
    cutIdx = lastLineCut.idx;
    closeFence = lastLineCut.fenceChar
      ? lastLineCut.fenceChar.repeat(lastLineCut.fenceLen)
      : "";
  } else if (fallbackTargetCut) {
    cutIdx = fallbackTargetCut.idx;
    closeFence = fallbackTargetCut.fenceChar
      ? fallbackTargetCut.fenceChar.repeat(fallbackTargetCut.fenceLen)
      : "";
  } else {
    cutIdx = Math.min(PREVIEW_TARGET_CHARS, totalChars);
  }

  const safeCutIdx = safeUtf16SliceIndex(body, cutIdx);
  const hiddenChars = Math.max(0, totalChars - safeCutIdx);
  if (hiddenChars < MIN_SAVED_CHARS) {
    return {
      folded: false,
      previewBody: body,
      totalChars,
      totalLines,
      hiddenChars: 0,
    };
  }

  const rawPreview = body.slice(0, safeCutIdx).trimEnd();
  const previewBody = closeFence ? `${rawPreview}\n${closeFence}` : rawPreview;

  return {
    folded: true,
    previewBody,
    totalChars,
    totalLines,
    hiddenChars,
  };
}
