/**
 * Pure Markdown diff and Change Log extraction helpers for the Wiki Evolution
 * Timeline and Knowledge Garden sanitization preview.
 */

export type DiffLineKind = "context" | "added" | "removed";

export interface InlineDiffSpan {
  kind: "equal" | "added" | "removed";
  text: string;
}

export interface DiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
  inlineSpans?: readonly InlineDiffSpan[];
}

export interface SplitDiffRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

export type CollapsedDiffSegment =
  | { kind: "line"; line: DiffLine }
  | { kind: "collapsed"; count: number; lines: readonly DiffLine[] };

export interface DiffStats {
  added: number;
  removed: number;
  unchanged: number;
}

export interface LineDiffResult {
  lines: DiffLine[];
  stats: DiffStats;
  simplified: boolean;
}

export interface WikiChangeLogEntry {
  date?: string;
  summary: string;
}

const MAX_LCS_CELLS = 240_000;
const MAX_INLINE_TOKENS = 180;

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/gu, "\n");
  const raw = normalized.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") {
    raw.pop();
  }
  return raw;
}

/**
 * Computes a line-by-line diff between `before` and `after`, trimming common
 * prefixes and suffixes first so edits in long Markdown documents stay fast.
 */
export function computeLineDiff(before: string, after: string): LineDiffResult {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const lines: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    lines.push({
      kind: "context",
      oldLine: i + 1,
      newLine: i + 1,
      text: oldLines[i]!,
    });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  let simplified = false;

  if (midOld.length > 0 || midNew.length > 0) {
    if (midOld.length * midNew.length <= MAX_LCS_CELLS) {
      const middle = computeLcsLines(midOld, midNew, prefix + 1, prefix + 1);
      lines.push(...middle);
    } else {
      simplified = true;
      for (let i = 0; i < midOld.length; i += 1) {
        lines.push({
          kind: "removed",
          oldLine: prefix + i + 1,
          newLine: null,
          text: midOld[i]!,
        });
      }
      for (let j = 0; j < midNew.length; j += 1) {
        lines.push({
          kind: "added",
          oldLine: null,
          newLine: prefix + j + 1,
          text: midNew[j]!,
        });
      }
    }
  }

  const oldSuffixStart = oldLines.length - suffix;
  const newSuffixStart = newLines.length - suffix;
  for (let i = 0; i < suffix; i += 1) {
    lines.push({
      kind: "context",
      oldLine: oldSuffixStart + i + 1,
      newLine: newSuffixStart + i + 1,
      text: oldLines[oldSuffixStart + i]!,
    });
  }

  annotateInlineSpans(lines);

  return {
    lines,
    stats: summarizeDiffStats(lines),
    simplified,
  };
}

function computeLcsLines(
  oldLines: readonly string[],
  newLines: readonly string[],
  oldStartLine: number,
  newStartLine: number,
): DiffLine[] {
  const rows = oldLines.length;
  const cols = newLines.length;
  const stride = cols + 1;
  const dp = new Int32Array((rows + 1) * stride);

  for (let i = rows - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = cols - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (oldLines[i] === newLines[j]) {
      result.push({
        kind: "context",
        oldLine: oldStartLine + i,
        newLine: newStartLine + j,
        text: oldLines[i]!,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      result.push({
        kind: "removed",
        oldLine: oldStartLine + i,
        newLine: null,
        text: oldLines[i]!,
      });
      i += 1;
    } else {
      result.push({
        kind: "added",
        oldLine: null,
        newLine: newStartLine + j,
        text: newLines[j]!,
      });
      j += 1;
    }
  }
  while (i < rows) {
    result.push({
      kind: "removed",
      oldLine: oldStartLine + i,
      newLine: null,
      text: oldLines[i]!,
    });
    i += 1;
  }
  while (j < cols) {
    result.push({
      kind: "added",
      oldLine: null,
      newLine: newStartLine + j,
      text: newLines[j]!,
    });
    j += 1;
  }
  return result;
}

/**
 * Pairs adjacent removed/added blocks line-by-line to compute inline word-level
 * highlight spans so modified facts stand out immediately.
 */
function annotateInlineSpans(lines: DiffLine[]): void {
  let index = 0;
  while (index < lines.length) {
    if (lines[index]!.kind !== "removed") {
      index += 1;
      continue;
    }
    const removedStart = index;
    while (index < lines.length && lines[index]!.kind === "removed") {
      index += 1;
    }
    const addedStart = index;
    while (index < lines.length && lines[index]!.kind === "added") {
      index += 1;
    }
    const pairCount = Math.min(addedStart - removedStart, index - addedStart);
    for (let offset = 0; offset < pairCount; offset += 1) {
      const removedLine = lines[removedStart + offset]!;
      const addedLine = lines[addedStart + offset]!;
      const { beforeSpans, afterSpans } = computeInlineDiff(
        removedLine.text,
        addedLine.text,
      );
      removedLine.inlineSpans = beforeSpans;
      addedLine.inlineSpans = afterSpans;
    }
  }
}

function tokenizeInline(text: string): string[] {
  return text.match(/\s+|[A-Za-z0-9_]+|./gu) ?? [];
}

/** Computes word/character-level inline diff spans for a modified line pair. */
export function computeInlineDiff(
  before: string,
  after: string,
): { beforeSpans: InlineDiffSpan[]; afterSpans: InlineDiffSpan[] } {
  const oldTokens = tokenizeInline(before);
  const newTokens = tokenizeInline(after);
  if (
    oldTokens.length === 0 ||
    newTokens.length === 0 ||
    oldTokens.length > MAX_INLINE_TOKENS ||
    newTokens.length > MAX_INLINE_TOKENS
  ) {
    return {
      beforeSpans: before ? [{ kind: "removed", text: before }] : [],
      afterSpans: after ? [{ kind: "added", text: after }] : [],
    };
  }

  const rows = oldTokens.length;
  const cols = newTokens.length;
  const stride = cols + 1;
  const dp = new Int32Array((rows + 1) * stride);

  for (let i = rows - 1; i >= 0; i -= 1) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = cols - 1; j >= 0; j -= 1) {
      if (oldTokens[i] === newTokens[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const beforeSpans: InlineDiffSpan[] = [];
  const afterSpans: InlineDiffSpan[] = [];
  const pushSpan = (
    target: InlineDiffSpan[],
    kind: InlineDiffSpan["kind"],
    text: string,
  ) => {
    const last = target[target.length - 1];
    if (last && last.kind === kind) {
      last.text += text;
    } else {
      target.push({ kind, text });
    }
  };

  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (oldTokens[i] === newTokens[j]) {
      pushSpan(beforeSpans, "equal", oldTokens[i]!);
      pushSpan(afterSpans, "equal", newTokens[j]!);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      pushSpan(beforeSpans, "removed", oldTokens[i]!);
      i += 1;
    } else {
      pushSpan(afterSpans, "added", newTokens[j]!);
      j += 1;
    }
  }
  while (i < rows) {
    pushSpan(beforeSpans, "removed", oldTokens[i]!);
    i += 1;
  }
  while (j < cols) {
    pushSpan(afterSpans, "added", newTokens[j]!);
    j += 1;
  }
  return { beforeSpans, afterSpans };
}

export function summarizeDiffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    else if (line.kind === "removed") removed += 1;
    else unchanged += 1;
  }
  return { added, removed, unchanged };
}

/**
 * Aligns unified diff lines into side-by-side rows where adjacent removed and
 * added blocks sit horizontally across from each other.
 */
export function buildSplitDiffRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const current = lines[index]!;
    if (current.kind === "context") {
      rows.push({ left: current, right: current });
      index += 1;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (index < lines.length && lines[index]!.kind === "removed") {
      removed.push(lines[index]!);
      index += 1;
    }
    while (index < lines.length && lines[index]!.kind === "added") {
      added.push(lines[index]!);
      index += 1;
    }
    const count = Math.max(removed.length, added.length);
    for (let offset = 0; offset < count; offset += 1) {
      rows.push({
        left: removed[offset] ?? null,
        right: added[offset] ?? null,
      });
    }
  }
  return rows;
}

/**
 * Collapses long stretches of unchanged lines while preserving `contextRadius`
 * lines around each edit.
 */
export function collapseUnchangedContext(
  lines: readonly DiffLine[],
  contextRadius = 3,
): CollapsedDiffSegment[] {
  const changedIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.kind !== "context") changedIndices.push(i);
  }
  if (changedIndices.length === 0) {
    return lines.map((line) => ({ kind: "line", line }));
  }

  const visible = new Array<boolean>(lines.length).fill(false);
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextRadius);
    const end = Math.min(lines.length - 1, idx + contextRadius);
    for (let pos = start; pos <= end; pos += 1) {
      visible[pos] = true;
    }
  }

  const segments: CollapsedDiffSegment[] = [];
  let index = 0;
  while (index < lines.length) {
    if (visible[index]) {
      segments.push({ kind: "line", line: lines[index]! });
      index += 1;
      continue;
    }
    const hidden: DiffLine[] = [];
    while (index < lines.length && !visible[index]) {
      hidden.push(lines[index]!);
      index += 1;
    }
    // Expanding a 1-2 line gap costs more vertical height than showing it.
    if (hidden.length <= 2) {
      for (const line of hidden) {
        segments.push({ kind: "line", line });
      }
    } else {
      segments.push({ kind: "collapsed", count: hidden.length, lines: hidden });
    }
  }
  return segments;
}

/**
 * Extracts bullet entries under a Wiki page's `## Change Log` (or `## Changelog`)
 * section so the Evolution Timeline can display human-readable refresh notes.
 */
export function extractWikiChangeLogEntries(
  markdown: string,
): WikiChangeLogEntry[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  let inChangeLog = false;
  const entries: WikiChangeLogEntry[] = [];

  for (const raw of lines) {
    const heading = /^##\s+(.+?)\s*$/u.exec(raw);
    if (heading) {
      const normalizedHeading = heading[1]!.toLowerCase().replace(/\s+/gu, " ");
      inChangeLog =
        normalizedHeading === "change log" || normalizedHeading === "changelog";
      continue;
    }
    if (!inChangeLog) continue;
    const bullet = /^\s*[-*]\s+(.+?)\s*$/u.exec(raw);
    if (!bullet) continue;
    const text = bullet[1]!.trim();
    if (!text) continue;
    const dated =
      /^(?:\*\*)?(\d{4}-\d{2}-\d{2})(?:\*\*)?\s*(?:[:\u2014\u2013-]\s*|\s+)(.+)$/u.exec(
        text,
      );
    if (dated) {
      entries.push({ date: dated[1], summary: dated[2]!.trim() });
    } else {
      entries.push({ summary: text });
    }
  }
  return entries;
}
