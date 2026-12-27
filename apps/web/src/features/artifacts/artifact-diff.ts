import type { ArtifactRendererKind } from "@/features/rooms/files/artifact-renderer-policy";

export type ArtifactDiffLineKind = "context" | "delete" | "insert";

const DIFFABLE_ARTIFACT_KINDS = new Set<ArtifactRendererKind>([
  "markdown",
  "text",
  "html",
  "mermaid",
  "csv",
]);

/** Returns true when an artifact's content supports line-level Before / After diffing. */
export function isDiffableArtifactKind(
  kind: ArtifactRendererKind | undefined,
): boolean {
  return kind !== undefined && DIFFABLE_ARTIFACT_KINDS.has(kind);
}

export interface ArtifactDiffLine {
  readonly kind: ArtifactDiffLineKind;
  readonly text: string;
  readonly beforeLine: number | null;
  readonly afterLine: number | null;
}

export interface ArtifactDiffRow {
  readonly before: ArtifactDiffLine | null;
  readonly after: ArtifactDiffLine | null;
}

export interface ArtifactDiffHunk {
  readonly index: number;
  readonly beforeStart: number;
  readonly beforeCount: number;
  readonly afterStart: number;
  readonly afterCount: number;
  readonly lines: readonly ArtifactDiffLine[];
}

export interface ArtifactDiffResult {
  readonly hunks: readonly ArtifactDiffHunk[];
  readonly lines: readonly ArtifactDiffLine[];
  readonly addedLines: number;
  readonly removedLines: number;
  readonly changedHunks: number;
  readonly truncated: boolean;
  readonly hasChanges: boolean;
}

export interface ArtifactDiffOptions {
  readonly contextLines?: number;
  readonly maxLinesPerSide?: number;
  readonly maxDpCells?: number;
}

const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_LINES_PER_SIDE = 2_000;
const DEFAULT_MAX_DP_CELLS = 1_600_000;
const FALLBACK_SUMMARY_LIMIT = 400;

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
}

function buildHunks(
  lines: readonly ArtifactDiffLine[],
  contextLines: number,
): ArtifactDiffHunk[] {
  const changeIndexes: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.kind !== "context") {
      changeIndexes.push(i);
    }
  }
  if (changeIndexes.length === 0) {
    return [];
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndexes) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(lines.length - 1, idx + contextLines);
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous.end + 1) {
      previous.end = Math.max(previous.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  return ranges.map((range, hunkIndex) => {
    const slice = lines.slice(range.start, range.end + 1);
    const firstBefore =
      slice.find((line) => line.beforeLine !== null)?.beforeLine ?? 0;
    const firstAfter =
      slice.find((line) => line.afterLine !== null)?.afterLine ?? 0;
    const beforeCount = slice.filter((line) => line.kind !== "insert").length;
    const afterCount = slice.filter((line) => line.kind !== "delete").length;
    return {
      afterCount,
      afterStart: firstAfter,
      beforeCount,
      beforeStart: firstBefore,
      index: hunkIndex,
      lines: slice,
    };
  });
}

function countChangedHunks(lines: readonly ArtifactDiffLine[]): number {
  let count = 0;
  let inChangeRun = false;
  for (const line of lines) {
    if (line.kind !== "context") {
      if (!inChangeRun) {
        count += 1;
        inChangeRun = true;
      }
    } else {
      inChangeRun = false;
    }
  }
  return count;
}

function computeBoundedFallbackDiff(
  beforeLines: readonly string[],
  afterLines: readonly string[],
  prefixLen: number,
  suffixLen: number,
  contextLines: number,
): ArtifactDiffResult {
  const lines: ArtifactDiffLine[] = [];
  const beforeMidStart = prefixLen;
  const beforeMidEnd = beforeLines.length - suffixLen;
  const afterMidStart = prefixLen;
  const afterMidEnd = afterLines.length - suffixLen;

  const prefixKeepStart = Math.max(0, prefixLen - contextLines);
  for (let i = prefixKeepStart; i < prefixLen; i += 1) {
    lines.push({
      afterLine: i + 1,
      beforeLine: i + 1,
      kind: "context",
      text: beforeLines[i]!,
    });
  }

  const beforeMidCount = Math.max(0, beforeMidEnd - beforeMidStart);
  const afterMidCount = Math.max(0, afterMidEnd - afterMidStart);

  const beforeEmitCount = Math.min(beforeMidCount, FALLBACK_SUMMARY_LIMIT);
  for (let i = 0; i < beforeEmitCount; i += 1) {
    const lineIndex = beforeMidStart + i;
    lines.push({
      afterLine: null,
      beforeLine: lineIndex + 1,
      kind: "delete",
      text: beforeLines[lineIndex]!,
    });
  }

  const afterEmitCount = Math.min(afterMidCount, FALLBACK_SUMMARY_LIMIT);
  for (let i = 0; i < afterEmitCount; i += 1) {
    const lineIndex = afterMidStart + i;
    lines.push({
      afterLine: lineIndex + 1,
      beforeLine: null,
      kind: "insert",
      text: afterLines[lineIndex]!,
    });
  }

  const suffixKeepCount = Math.min(suffixLen, contextLines);
  for (let i = 0; i < suffixKeepCount; i += 1) {
    const bIdx = beforeMidEnd + i;
    const aIdx = afterMidEnd + i;
    lines.push({
      afterLine: aIdx + 1,
      beforeLine: bIdx + 1,
      kind: "context",
      text: beforeLines[bIdx]!,
    });
  }

  const hasChanges = beforeMidCount > 0 || afterMidCount > 0;
  const hunks = buildHunks(lines, contextLines);
  return {
    addedLines: afterMidCount,
    changedHunks: hasChanges ? Math.max(1, hunks.length) : 0,
    hasChanges,
    hunks,
    lines,
    removedLines: beforeMidCount,
    truncated: true,
  };
}

/**
 * Computes a deterministic line-level Before / After diff with strict CPU and
 * memory bounds so very large artifacts degrade gracefully without freezing
 * the UI thread.
 */
export function computeArtifactDiff(
  beforeText: string,
  afterText: string,
  options?: ArtifactDiffOptions,
): ArtifactDiffResult {
  const contextLines = Math.max(
    0,
    options?.contextLines ?? DEFAULT_CONTEXT_LINES,
  );
  const maxLinesPerSide =
    options?.maxLinesPerSide ?? DEFAULT_MAX_LINES_PER_SIDE;
  const maxDpCells = options?.maxDpCells ?? DEFAULT_MAX_DP_CELLS;

  const beforeLines = splitLines(beforeText);
  const afterLines = splitLines(afterText);

  let prefixLen = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (
    prefixLen < minLen &&
    beforeLines[prefixLen] === afterLines[prefixLen]
  ) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    beforeLines[beforeLines.length - 1 - suffixLen] ===
      afterLines[afterLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const beforeMid = beforeLines.slice(
    prefixLen,
    beforeLines.length - suffixLen,
  );
  const afterMid = afterLines.slice(prefixLen, afterLines.length - suffixLen);

  if (beforeMid.length === 0 && afterMid.length === 0) {
    return {
      addedLines: 0,
      changedHunks: 0,
      hasChanges: false,
      hunks: [],
      lines: [],
      removedLines: 0,
      truncated: false,
    };
  }

  if (
    beforeMid.length > maxLinesPerSide ||
    afterMid.length > maxLinesPerSide ||
    beforeMid.length * afterMid.length > maxDpCells
  ) {
    return computeBoundedFallbackDiff(
      beforeLines,
      afterLines,
      prefixLen,
      suffixLen,
      contextLines,
    );
  }

  // LCS dynamic programming over the trimmed differing window.
  const rows = beforeMid.length;
  const cols = afterMid.length;
  const stride = cols + 1;
  const dp = new Uint32Array((rows + 1) * stride);

  for (let i = rows - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    const bLine = beforeMid[i]!;
    for (let j = cols - 1; j >= 0; j -= 1) {
      if (bLine === afterMid[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const lines: ArtifactDiffLine[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    lines.push({
      afterLine: i + 1,
      beforeLine: i + 1,
      kind: "context",
      text: beforeLines[i]!,
    });
  }

  let i = 0;
  let j = 0;
  let addedLines = 0;
  let removedLines = 0;

  while (i < rows && j < cols) {
    if (beforeMid[i] === afterMid[j]) {
      lines.push({
        afterLine: prefixLen + j + 1,
        beforeLine: prefixLen + i + 1,
        kind: "context",
        text: beforeMid[i]!,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      lines.push({
        afterLine: null,
        beforeLine: prefixLen + i + 1,
        kind: "delete",
        text: beforeMid[i]!,
      });
      removedLines += 1;
      i += 1;
    } else {
      lines.push({
        afterLine: prefixLen + j + 1,
        beforeLine: null,
        kind: "insert",
        text: afterMid[j]!,
      });
      addedLines += 1;
      j += 1;
    }
  }

  while (i < rows) {
    lines.push({
      afterLine: null,
      beforeLine: prefixLen + i + 1,
      kind: "delete",
      text: beforeMid[i]!,
    });
    removedLines += 1;
    i += 1;
  }

  while (j < cols) {
    lines.push({
      afterLine: prefixLen + j + 1,
      beforeLine: null,
      kind: "insert",
      text: afterMid[j]!,
    });
    addedLines += 1;
    j += 1;
  }

  const beforeSuffixStart = beforeLines.length - suffixLen;
  const afterSuffixStart = afterLines.length - suffixLen;
  for (let k = 0; k < suffixLen; k += 1) {
    lines.push({
      afterLine: afterSuffixStart + k + 1,
      beforeLine: beforeSuffixStart + k + 1,
      kind: "context",
      text: beforeLines[beforeSuffixStart + k]!,
    });
  }

  const hunks = buildHunks(lines, contextLines);
  const changedHunks = countChangedHunks(lines);

  return {
    addedLines,
    changedHunks,
    hasChanges: addedLines > 0 || removedLines > 0,
    hunks,
    lines,
    removedLines,
    truncated: false,
  };
}

/**
 * Aligns a hunk's unified diff lines into paired side-by-side rows so deleted
 * and inserted runs line up cleanly across the Before and After columns.
 */
export function buildSplitDiffRows(
  hunkLines: readonly ArtifactDiffLine[],
): ArtifactDiffRow[] {
  const rows: ArtifactDiffRow[] = [];
  let index = 0;

  while (index < hunkLines.length) {
    const line = hunkLines[index]!;
    if (line.kind === "context") {
      rows.push({ after: line, before: line });
      index += 1;
      continue;
    }

    const deletes: ArtifactDiffLine[] = [];
    const inserts: ArtifactDiffLine[] = [];
    while (index < hunkLines.length && hunkLines[index]!.kind !== "context") {
      const current = hunkLines[index]!;
      if (current.kind === "delete") {
        deletes.push(current);
      } else {
        inserts.push(current);
      }
      index += 1;
    }

    const pairCount = Math.max(deletes.length, inserts.length);
    for (let pairIndex = 0; pairIndex < pairCount; pairIndex += 1) {
      rows.push({
        after: inserts[pairIndex] ?? null,
        before: deletes[pairIndex] ?? null,
      });
    }
  }

  return rows;
}
