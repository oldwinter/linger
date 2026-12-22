export interface MarkdownBlankBlock {
  readonly kind: "blank";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly rawLines: readonly string[];
}

export interface MarkdownHeadingBlock {
  readonly kind: "heading";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
  readonly prefix: string;
  readonly rawLines: readonly string[];
}

export interface MarkdownFencedCodeBlock {
  readonly kind: "fenced-code";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly fence: string;
  readonly language: string;
  readonly code: string;
  readonly closed: boolean;
  readonly rawLines: readonly string[];
}

export interface MarkdownCalloutBlock {
  readonly kind: "callout";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly calloutType: string;
  readonly title: string;
  readonly bodyLines: readonly string[];
  readonly rawLines: readonly string[];
}

export interface MarkdownBlockquoteBlock {
  readonly kind: "blockquote";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  readonly rawLines: readonly string[];
}

export interface MarkdownListItem {
  readonly lineIndex: number;
  readonly indent: string;
  readonly marker: string;
  readonly ordered: boolean;
  readonly taskChecked?: boolean;
  readonly text: string;
  readonly rawLine: string;
}

export interface MarkdownListBlock {
  readonly kind: "list";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly items: readonly MarkdownListItem[];
  readonly rawLines: readonly string[];
}

export interface MarkdownTableBlock {
  readonly kind: "table";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly headers: readonly string[];
  readonly alignments: readonly ("left" | "center" | "right" | "none")[];
  readonly rows: readonly (readonly string[])[];
  readonly rawLines: readonly string[];
}

export interface MarkdownThematicBreakBlock {
  readonly kind: "thematic-break";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly rawLines: readonly string[];
}

export interface MarkdownParagraphBlock {
  readonly kind: "paragraph";
  readonly id: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  readonly rawLines: readonly string[];
}

export type MarkdownBlock =
  | MarkdownBlankBlock
  | MarkdownHeadingBlock
  | MarkdownFencedCodeBlock
  | MarkdownCalloutBlock
  | MarkdownBlockquoteBlock
  | MarkdownListBlock
  | MarkdownTableBlock
  | MarkdownThematicBreakBlock
  | MarkdownParagraphBlock;

export type InlineToken =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bold"; readonly children: readonly InlineToken[] }
  | { readonly kind: "italic"; readonly children: readonly InlineToken[] }
  | { readonly kind: "strike"; readonly children: readonly InlineToken[] }
  | { readonly kind: "code"; readonly code: string }
  | {
      readonly kind: "link";
      readonly label: string;
      readonly href: string;
    }
  | {
      readonly kind: "image";
      readonly alt: string;
      readonly src: string;
    }
  | {
      readonly kind: "wikilink";
      readonly target: string;
      readonly alias?: string;
    }
  | { readonly kind: "linebreak" };

export type InlineFormatKind = "bold" | "italic" | "code" | "strike" | "link";

const ATX_HEADING_RE = /^([ ]{0,3})(#{1,6})([ \t]+)(.*?)(?:[ \t]+#+[ \t]*)?$/u;
const FENCE_OPEN_RE = /^([ ]{0,3})(`{3,}|~{3,})([^\r\n]*)$/u;
const CALLOUT_HEADER_RE =
  /^([ ]{0,3}>[ \t]*)\[!([A-Za-z0-9_-]+)\]([+-])?(?:[ \t]+(.*))?$/u;
const BLOCKQUOTE_LINE_RE = /^[ ]{0,3}>(?:[ \t]?(.*))?$/u;
const THEMATIC_BREAK_RE =
  /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const TASK_LIST_RE = /^([ \t]*)([-*+])[ \t]+\[([ xX])\](?:[ \t]+(.*))?$/u;
const UNORDERED_LIST_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/u;
const ORDERED_LIST_RE = /^([ \t]*)(\d+[.)])[ \t]+(.*)$/u;
const TABLE_SEPARATOR_RE =
  /^[ ]{0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/u;
const SINGLE_COL_TABLE_SEPARATOR_RE =
  /^[ ]{0,3}\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/u;

function detectLineEnding(source: string): "\n" | "\r\n" {
  const crlf = source.indexOf("\r\n");
  if (crlf === -1) return "\n";
  const lf = source.indexOf("\n");
  return lf === crlf + 1 ? "\r\n" : "\n";
}

/**
 * Converts a raw Markdown document into the exact LF-only, BOM-free string
 * that an HTML `<textarea>` holds so `selectionStart`/`selectionEnd` map 1:1
 * with zero CRLF offset drift.
 */
export function toTextareaSourceValue(rawMarkdown: string): string {
  const withoutBom = rawMarkdown.startsWith("\uFEFF")
    ? rawMarkdown.slice(1)
    : rawMarkdown;
  return withoutBom.replace(/\r\n/gu, "\n");
}

/**
 * Converts edited HTML `<textarea>` text back into raw Markdown while
 * preserving the original document's UTF-8 BOM (`\uFEFF`) and CRLF/LF line
 * ending style.
 */
export function fromTextareaSourceValue(
  textareaValue: string,
  originalRawMarkdown: string,
): string {
  const hasBom = originalRawMarkdown.startsWith("\uFEFF");
  const originalWithoutBom = hasBom
    ? originalRawMarkdown.slice(1)
    : originalRawMarkdown;
  const lineEnding = detectLineEnding(originalWithoutBom);
  const lfNormalized = textareaValue.replace(/\r\n/gu, "\n");
  const withOriginalEol =
    lineEnding === "\r\n" ? lfNormalized.replace(/\n/gu, "\r\n") : lfNormalized;
  return hasBom ? `\uFEFF${withOriginalEol}` : withOriginalEol;
}

function isTableSeparatorLine(line: string): boolean {
  return (
    TABLE_SEPARATOR_RE.test(line) || SINGLE_COL_TABLE_SEPARATOR_RE.test(line)
  );
}

/**
 * Finds the index immediately past a matching closing backtick run of exact
 * length `tickLen` starting at `startIndex`, or `-1` if the backtick run is
 * unpaired on this line.
 */
function findMatchingBacktickSpanEnd(
  source: string,
  startIndex: number,
  tickLen: number,
): number {
  let i = startIndex + tickLen;
  while (i < source.length) {
    if (source[i] === "`") {
      let runEnd = i;
      while (runEnd < source.length && source[runEnd] === "`") {
        runEnd += 1;
      }
      if (runEnd - i === tickLen) {
        return runEnd;
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return -1;
}

const MAX_TABLE_DP_SEGMENTS = 128;
const MAX_TABLE_DP_BACKTICK_SEGMENTS = 64;

function isWordLikeChar(ch: string): boolean {
  return ch.length > 0 && /[\p{L}\p{N}_]/u.test(ch);
}

function isWhitespaceChar(ch: string): boolean {
  return ch.length > 0 && /\s/u.test(ch);
}

function isOpeningPunctChar(ch: string): boolean {
  return (
    ch.length > 0 && /[([{"'<\u2018\u201c\uff08\u300a\u300c\u3010]/u.test(ch)
  );
}

function isClosingPunctChar(ch: string): boolean {
  return (
    ch.length > 0 &&
    /[.,;:!?)\]}"'>\u2019\u201d\uff09\u300b\u300d\u3011\u3001\u3002\uff0c\uff1b\uff1a\uff01\uff1f]/u.test(
      ch,
    )
  );
}

function scoreCrossPipeCodeSpan(
  cell: string,
  openStart: number,
  openEnd: number,
  closeStart: number,
  closeEnd: number,
  pipeOffsets: readonly number[],
): number {
  let penalty = 0;
  const charBeforeOpen = openStart > 0 ? cell[openStart - 1]! : "";
  const charAfterOpen = openEnd < closeStart ? cell[openEnd]! : "";
  const charBeforeClose = closeStart > openEnd ? cell[closeStart - 1]! : "";
  const charAfterClose = closeEnd < cell.length ? cell[closeEnd]! : "";

  // Natural code-span opener: not attached to a preceding word, and followed by
  // code content rather than whitespace or closing punctuation before space.
  if (isWordLikeChar(charBeforeOpen)) {
    penalty += 3;
  }
  if (charAfterOpen === "" || isWhitespaceChar(charAfterOpen)) {
    penalty += 2;
  } else if (
    isClosingPunctChar(charAfterOpen) &&
    (openEnd + 1 >= closeStart || isWhitespaceChar(cell[openEnd + 1]!))
  ) {
    penalty += 2;
  }

  // Natural code-span closer: preceded by code content (not space or opening
  // bracket) and not immediately followed by word characters.
  if (isWordLikeChar(charAfterClose)) {
    penalty += 3;
  }
  if (
    charBeforeClose === "" ||
    isWhitespaceChar(charBeforeClose) ||
    isOpeningPunctChar(charBeforeClose)
  ) {
    penalty += 2;
  }
  // `|` directly before a backtick followed by a word (e.g. `` `Alpha|`B ``)
  // resembles a column pipe before an opening code span rather than a closer.
  if (charBeforeClose === "|" && isWordLikeChar(charAfterClose)) {
    penalty += 2;
  }

  // Soft tie-breaker: a column separator pipe typically has padding whitespace
  // on both sides (` | `), whereas code-span pipes usually do not.
  for (const pipePos of pipeOffsets) {
    if (pipePos >= openEnd && pipePos < closeStart) {
      const beforePipe = pipePos > 0 ? cell[pipePos - 1]! : "";
      const afterPipe = pipePos + 1 < cell.length ? cell[pipePos + 1]! : "";
      if (isWhitespaceChar(beforePipe) && isWhitespaceChar(afterPipe)) {
        penalty += 1;
      }
    }
  }

  return penalty;
}

interface CandidateCellEvaluation {
  readonly valid: boolean;
  readonly unclosedCount: number;
  readonly boundaryPenalty: number;
}

/**
 * Evaluates a candidate merged cell `segments[start..end].join("|")` using
 * CommonMark exact-length backtick code-span matching. A multi-segment merge
 * (`end > start`) is valid only when every internal `|` lies inside a matched
 * code span and does not gratuitously steal from an already-balanced cell
 * without reducing unclosed backticks.
 */
function evaluateCandidateTableCell(
  segments: readonly string[],
  singleUnclosed: readonly number[],
  start: number,
  end: number,
): CandidateCellEvaluation {
  let cell = segments[start]!;
  const pipeOffsets: number[] = [];
  for (let idx = start + 1; idx <= end; idx += 1) {
    pipeOffsets.push(cell.length);
    cell += `|${segments[idx]!}`;
  }

  let coveredPipeCount = 0;
  let nextPipeIdx = 0;
  let unclosedCount = 0;
  let boundaryPenalty = 0;

  let i = 0;
  while (i < cell.length) {
    if (cell[i] === "`") {
      let runEnd = i;
      while (runEnd < cell.length && cell[runEnd] === "`") {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const spanEnd = findMatchingBacktickSpanEnd(cell, i, tickLen);
      if (spanEnd !== -1) {
        const closeStart = spanEnd - tickLen;
        let crossesPipe = false;
        while (
          nextPipeIdx < pipeOffsets.length &&
          pipeOffsets[nextPipeIdx]! < runEnd
        ) {
          nextPipeIdx += 1;
        }
        while (
          nextPipeIdx < pipeOffsets.length &&
          pipeOffsets[nextPipeIdx]! < closeStart
        ) {
          coveredPipeCount += 1;
          crossesPipe = true;
          nextPipeIdx += 1;
        }
        if (crossesPipe) {
          boundaryPenalty += scoreCrossPipeCodeSpan(
            cell,
            i,
            runEnd,
            closeStart,
            spanEnd,
            pipeOffsets,
          );
        }
        i = spanEnd;
        continue;
      }
      unclosedCount += 1;
      i = runEnd;
      continue;
    }
    i += 1;
  }

  if (end > start) {
    if (coveredPipeCount !== pipeOffsets.length) {
      return { valid: false, unclosedCount, boundaryPenalty };
    }
    let sumSingleUnclosed = 0;
    for (let idx = start; idx <= end; idx += 1) {
      sumSingleUnclosed += singleUnclosed[idx]!;
    }
    if (
      singleUnclosed[end]! === 0 &&
      unclosedCount >= sumSingleUnclosed &&
      boundaryPenalty > 0
    ) {
      return { valid: false, unclosedCount, boundaryPenalty };
    }
  }

  return { valid: true, unclosedCount, boundaryPenalty };
}

function containsExactBacktickRun(segment: string, tickLen: number): boolean {
  let i = 0;
  while (i < segment.length) {
    if (segment[i] === "`") {
      let runEnd = i;
      while (runEnd < segment.length && segment[runEnd] === "`") {
        runEnd += 1;
      }
      if (runEnd - i === tickLen) return true;
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return false;
}

/**
 * Strict O(n) linear fallback used only for pathologically wide table rows
 * exceeding the DP segment budget (`> 128` raw segments or `> 64` backtick
 * segments).
 */
function splitTableSegmentsLinearFallback(
  rawSegments: readonly string[],
  expectedColumns: number | undefined,
): string[] {
  const k = rawSegments.length;
  const minCols =
    expectedColumns !== undefined
      ? Math.min(k, Math.max(1, expectedColumns))
      : 1;
  const merged: string[] = [];
  let idx = 0;
  while (idx < k) {
    const remainingAfter = k - idx - 1;
    let combined = rawSegments[idx]!;
    if (
      combined.includes("`") &&
      merged.length + 1 + remainingAfter > minCols
    ) {
      let openTickLen = 0;
      let scan = 0;
      while (scan < combined.length) {
        if (combined[scan] === "`") {
          let runEnd = scan;
          while (runEnd < combined.length && combined[runEnd] === "`") {
            runEnd += 1;
          }
          const len = runEnd - scan;
          const matchEnd = findMatchingBacktickSpanEnd(combined, scan, len);
          if (matchEnd !== -1) {
            scan = matchEnd;
            continue;
          }
          openTickLen = len;
          break;
        }
        scan += 1;
      }
      if (openTickLen > 0) {
        let matchedEnd = -1;
        for (
          let end = idx + 1;
          end < k && merged.length + 1 + (k - end - 1) >= minCols;
          end += 1
        ) {
          if (containsExactBacktickRun(rawSegments[end]!, openTickLen)) {
            matchedEnd = end;
            break;
          }
        }
        if (matchedEnd !== -1) {
          combined = rawSegments.slice(idx, matchedEnd + 1).join("|");
          idx = matchedEnd;
        }
      }
    }
    merged.push(combined);
    idx += 1;
  }
  return merged.map((segment) => segment.trim());
}

function unescapeTableCellPipes(rawCell: string): string {
  return rawCell.replace(/\\\|/gu, "|");
}

/**
 * Splits a Markdown table row into trimmed RAW cell slices while keeping
 * escaped pipes `\|` intact (including inside inline code spans such as
 * `` `B\|eta` ``) so untouched sibling cells can be re-emitted byte-for-byte.
 * Uses whole-line global optimal DP over unescaped `|` segments to minimize:
 * 1. Total unclosed/orphaned backticks across the entire row,
 * 2. Distance to `expectedColumns` (or merge count when unknown), and
 * 3. Code-span open/close boundary fit penalty for odd-backtick tie-breaks.
 */
export function splitMarkdownTableRowRaw(
  line: string,
  expectedColumns?: number,
): string[] {
  const trimmed = line.trim();
  const withoutOuterStart = trimmed.startsWith("|")
    ? trimmed.slice(1)
    : trimmed;
  const withoutOuterEnd =
    withoutOuterStart.endsWith("|") && !withoutOuterStart.endsWith("\\|")
      ? withoutOuterStart.slice(0, -1)
      : withoutOuterStart;

  // Step 1: Split strictly on unescaped `|` first while preserving `\|` verbatim.
  const rawSegments: string[] = [];
  let current = "";
  for (let i = 0; i < withoutOuterEnd.length; i += 1) {
    const ch = withoutOuterEnd[i]!;
    if (ch === "\\" && withoutOuterEnd[i + 1] === "|") {
      current += "\\|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      rawSegments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  rawSegments.push(current);

  const k = rawSegments.length;
  const minCols =
    expectedColumns !== undefined
      ? Math.min(k, Math.max(1, expectedColumns))
      : 1;
  if (k <= 1 || (expectedColumns !== undefined && k <= minCols)) {
    return rawSegments.map((segment) => segment.trim());
  }

  let backtickSegmentCount = 0;
  const hasBacktick: boolean[] = new Array<boolean>(k);
  for (let i = 0; i < k; i += 1) {
    const present = rawSegments[i]!.includes("`");
    hasBacktick[i] = present;
    if (present) backtickSegmentCount += 1;
  }
  if (backtickSegmentCount < 2) {
    return rawSegments.map((segment) => segment.trim());
  }
  if (
    k > MAX_TABLE_DP_SEGMENTS ||
    backtickSegmentCount > MAX_TABLE_DP_BACKTICK_SEGMENTS
  ) {
    return splitTableSegmentsLinearFallback(rawSegments, expectedColumns);
  }

  // Precompute single-segment unclosed backtick counts.
  const singleUnclosed = new Array<number>(k);
  for (let i = 0; i < k; i += 1) {
    singleUnclosed[i] = hasBacktick[i]
      ? evaluateCandidateTableCell(rawSegments, singleUnclosed, i, i)
          .unclosedCount
      : 0;
  }

  // Precompute valid edges starting at each segment index.
  interface Edge {
    readonly end: number;
    readonly unclosed: number;
    readonly boundaryPenalty: number;
  }
  const edgesFrom: Edge[][] = Array.from({ length: k }, () => []);
  for (let start = 0; start < k; start += 1) {
    edgesFrom[start]!.push({
      end: start,
      unclosed: singleUnclosed[start]!,
      boundaryPenalty: 0,
    });
    if (!hasBacktick[start]) continue;
    for (let end = start + 1; end < k; end += 1) {
      if (!hasBacktick[end]) continue;
      if (k - (end - start) < minCols) break;
      const evalResult = evaluateCandidateTableCell(
        rawSegments,
        singleUnclosed,
        start,
        end,
      );
      if (evalResult.valid) {
        edgesFrom[start]!.push({
          end,
          unclosed: evalResult.unclosedCount,
          boundaryPenalty: evalResult.boundaryPenalty,
        });
      }
    }
  }

  // Step 2: Whole-line global optimal DP partition.
  if (expectedColumns === undefined) {
    interface State1D {
      readonly unclosed: number;
      readonly merges: number;
      readonly boundaryPenalty: number;
      readonly prevStart: number;
    }
    const dp: (State1D | null)[] = new Array<State1D | null>(k + 1).fill(null);
    dp[0] = { unclosed: 0, merges: 0, boundaryPenalty: 0, prevStart: -1 };
    for (let start = 0; start < k; start += 1) {
      const base = dp[start];
      if (!base) continue;
      for (const edge of edgesFrom[start]!) {
        const nextPos = edge.end + 1;
        const candUnclosed = base.unclosed + edge.unclosed;
        const candMerges = base.merges + (edge.end - start);
        const candPenalty = base.boundaryPenalty + edge.boundaryPenalty;
        const existing = dp[nextPos];
        if (
          !existing ||
          candUnclosed < existing.unclosed ||
          (candUnclosed === existing.unclosed &&
            (candMerges < existing.merges ||
              (candMerges === existing.merges &&
                candPenalty < existing.boundaryPenalty)))
        ) {
          dp[nextPos] = {
            unclosed: candUnclosed,
            merges: candMerges,
            boundaryPenalty: candPenalty,
            prevStart: start,
          };
        }
      }
    }
    const cells: string[] = [];
    let pos = k;
    while (pos > 0) {
      const prevStart = dp[pos]!.prevStart;
      cells.push(rawSegments.slice(prevStart, pos).join("|").trim());
      pos = prevStart;
    }
    cells.reverse();
    return cells;
  }

  // Known `expectedColumns`: 2D DP indexed by (pos, cellCount) so every
  // candidate column count >= minCols is solved to exact global optimality.
  interface State2D {
    readonly unclosed: number;
    readonly boundaryPenalty: number;
    readonly prevStart: number;
  }
  const dp: (State2D | null)[][] = Array.from({ length: k + 1 }, () =>
    new Array<State2D | null>(k + 1).fill(null),
  );
  dp[0]![0] = { unclosed: 0, boundaryPenalty: 0, prevStart: -1 };

  for (let start = 0; start < k; start += 1) {
    const row = dp[start]!;
    for (let cols = 0; cols <= start; cols += 1) {
      const base = row[cols];
      if (!base) continue;
      for (const edge of edgesFrom[start]!) {
        const nextPos = edge.end + 1;
        const nextCols = cols + 1;
        // Prune unreachable states that can no longer satisfy `minCols`.
        if (nextCols + (k - nextPos) < minCols) continue;
        const candUnclosed = base.unclosed + edge.unclosed;
        const candPenalty = base.boundaryPenalty + edge.boundaryPenalty;
        const existing = dp[nextPos]![nextCols];
        if (
          !existing ||
          candUnclosed < existing.unclosed ||
          (candUnclosed === existing.unclosed &&
            candPenalty < existing.boundaryPenalty)
        ) {
          dp[nextPos]![nextCols] = {
            unclosed: candUnclosed,
            boundaryPenalty: candPenalty,
            prevStart: start,
          };
        }
      }
    }
  }

  let bestCols = -1;
  let bestState: State2D | null = null;
  for (let cols = minCols; cols <= k; cols += 1) {
    const state = dp[k]![cols];
    if (!state) continue;
    if (!bestState) {
      bestCols = cols;
      bestState = state;
      continue;
    }
    const candColDiff = Math.abs(cols - expectedColumns);
    const bestColDiff = Math.abs(bestCols - expectedColumns);
    const candMerges = k - cols;
    const bestMerges = k - bestCols;
    if (
      state.unclosed < bestState.unclosed ||
      (state.unclosed === bestState.unclosed &&
        (candColDiff < bestColDiff ||
          (candColDiff === bestColDiff &&
            (candMerges < bestMerges ||
              (candMerges === bestMerges &&
                state.boundaryPenalty < bestState.boundaryPenalty)))))
    ) {
      bestCols = cols;
      bestState = state;
    }
  }

  if (bestCols === -1) {
    return rawSegments.map((segment) => segment.trim());
  }

  const cells: string[] = [];
  let pos = k;
  let cols = bestCols;
  while (pos > 0) {
    const prevStart = dp[pos]![cols]!.prevStart;
    cells.push(rawSegments.slice(prevStart, pos).join("|").trim());
    pos = prevStart;
    cols -= 1;
  }
  cells.reverse();
  return cells;
}

/**
 * Splits a Markdown table row into display-unescaped cells while respecting
 * escaped pipes `\|` and paired inline code spans `` `a|b` ``.
 */
export function splitMarkdownTableRow(
  line: string,
  expectedColumns?: number,
): string[] {
  return splitMarkdownTableRowRaw(line, expectedColumns).map(
    unescapeTableCellPipes,
  );
}

function parseTableAlignments(
  separatorLine: string,
): ("left" | "center" | "right" | "none")[] {
  return splitMarkdownTableRow(separatorLine).map((cell) => {
    const trimmed = cell.trim();
    const left = trimmed.startsWith(":");
    const right = trimmed.endsWith(":");
    if (left && right) return "center";
    if (left) return "left";
    if (right) return "right";
    return "none";
  });
}

function parseListLine(
  line: string,
  lineIndex: number,
): MarkdownListItem | null {
  const taskMatch = TASK_LIST_RE.exec(line);
  if (taskMatch) {
    return {
      lineIndex,
      indent: taskMatch[1]!,
      marker: taskMatch[2]!,
      ordered: false,
      taskChecked: taskMatch[3]!.toLowerCase() === "x",
      text: taskMatch[4] ?? "",
      rawLine: line,
    };
  }
  const ulMatch = UNORDERED_LIST_RE.exec(line);
  if (ulMatch) {
    return {
      lineIndex,
      indent: ulMatch[1]!,
      marker: ulMatch[2]!,
      ordered: false,
      text: ulMatch[3] ?? "",
      rawLine: line,
    };
  }
  const olMatch = ORDERED_LIST_RE.exec(line);
  if (olMatch) {
    return {
      lineIndex,
      indent: olMatch[1]!,
      marker: olMatch[2]!,
      ordered: true,
      text: olMatch[3] ?? "",
      rawLine: line,
    };
  }
  return null;
}

function startsSpecialBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (line.trim() === "") return true;
  if (ATX_HEADING_RE.test(line)) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (THEMATIC_BREAK_RE.test(line)) return true;
  if (BLOCKQUOTE_LINE_RE.test(line)) return true;
  if (parseListLine(line, index) !== null) return true;
  if (
    line.includes("|") &&
    index + 1 < lines.length &&
    isTableSeparatorLine(lines[index + 1]!)
  ) {
    return true;
  }
  return false;
}

/**
 * Parses a Markdown body into line-indexed blocks whose exact raw line ranges
 * allow surgical edits without rewriting untouched blocks or Obsidian syntax.
 */
export function parseMarkdownBlocks(body: string): readonly MarkdownBlock[] {
  if (body.length === 0) return [];
  const lines = body.split(/\r?\n/u);
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Blank lines
    if (line.trim() === "") {
      const start = i;
      while (i < lines.length && lines[i]!.trim() === "") {
        i += 1;
      }
      blocks.push({
        kind: "blank",
        id: `blank-${start}`,
        startLine: start,
        endLine: i,
        rawLines: lines.slice(start, i),
      });
      continue;
    }

    // Fenced code blocks (``` or ~~~)
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const start = i;
      const fence = fenceMatch[2]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const language = fenceMatch[3]!.trim();
      i += 1;
      const closePattern = new RegExp(
        `^[ ]{0,3}${fenceChar === "`" ? "`" : "~"}{${fenceLen},}[ \\t]*$`,
        "u",
      );
      while (i < lines.length && !closePattern.test(lines[i]!)) {
        i += 1;
      }
      const hasClosingFence = i < lines.length;
      if (hasClosingFence) i += 1;
      const rawLines = lines.slice(start, i);
      const innerLines = hasClosingFence
        ? rawLines.slice(1, -1)
        : rawLines.slice(1);
      blocks.push({
        kind: "fenced-code",
        id: `code-${start}`,
        startLine: start,
        endLine: i,
        fence,
        language,
        code: innerLines.join("\n"),
        closed: hasClosingFence,
        rawLines,
      });
      continue;
    }

    // ATX Heading (# .. ######)
    const headingMatch = ATX_HEADING_RE.exec(line);
    if (headingMatch) {
      const start = i;
      const level = headingMatch[2]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const prefix = `${headingMatch[1]!}${headingMatch[2]!}${headingMatch[3]!}`;
      i += 1;
      blocks.push({
        kind: "heading",
        id: `heading-${start}`,
        startLine: start,
        endLine: i,
        level,
        text: headingMatch[4]!.trim(),
        prefix,
        rawLines: [line],
      });
      continue;
    }

    // Thematic break (---, ***, ___)
    if (THEMATIC_BREAK_RE.test(line)) {
      const start = i;
      i += 1;
      blocks.push({
        kind: "thematic-break",
        id: `hr-${start}`,
        startLine: start,
        endLine: i,
        rawLines: [line],
      });
      continue;
    }

    // Obsidian Callout (`> [!note] Optional title`) or standard Blockquote
    if (BLOCKQUOTE_LINE_RE.test(line)) {
      const start = i;
      const calloutMatch = CALLOUT_HEADER_RE.exec(line);
      while (i < lines.length && BLOCKQUOTE_LINE_RE.test(lines[i]!)) {
        i += 1;
      }
      const rawLines = lines.slice(start, i);
      if (calloutMatch) {
        const calloutType = calloutMatch[2]!.toLowerCase();
        const title = (calloutMatch[4] ?? "").trim();
        const bodyLines = rawLines.slice(1).map((raw) => {
          const m = BLOCKQUOTE_LINE_RE.exec(raw);
          return m?.[1] ?? "";
        });
        blocks.push({
          kind: "callout",
          id: `callout-${start}`,
          startLine: start,
          endLine: i,
          calloutType,
          title,
          bodyLines,
          rawLines,
        });
      } else {
        const stripped = rawLines.map((raw) => {
          const m = BLOCKQUOTE_LINE_RE.exec(raw);
          return m?.[1] ?? "";
        });
        blocks.push({
          kind: "blockquote",
          id: `quote-${start}`,
          startLine: start,
          endLine: i,
          text: stripped.join("\n"),
          rawLines,
        });
      }
      continue;
    }

    // GFM Table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1]!)
    ) {
      const start = i;
      const alignments = parseTableAlignments(lines[i + 1]!);
      const expectedColumns = alignments.length;
      const headers = splitMarkdownTableRow(line, expectedColumns);
      i += 2;
      const rows: string[][] = [];
      while (
        i < lines.length &&
        lines[i]!.trim() !== "" &&
        lines[i]!.includes("|") &&
        !FENCE_OPEN_RE.test(lines[i]!)
      ) {
        rows.push(splitMarkdownTableRow(lines[i]!, expectedColumns));
        i += 1;
      }
      blocks.push({
        kind: "table",
        id: `table-${start}`,
        startLine: start,
        endLine: i,
        headers,
        alignments,
        rows,
        rawLines: lines.slice(start, i),
      });
      continue;
    }

    // List (unordered, ordered, task list)
    const firstListItem = parseListLine(line, i);
    if (firstListItem !== null) {
      const start = i;
      const items: MarkdownListItem[] = [firstListItem];
      i += 1;
      while (i < lines.length) {
        const parsed = parseListLine(lines[i]!, i);
        if (parsed === null) break;
        items.push(parsed);
        i += 1;
      }
      blocks.push({
        kind: "list",
        id: `list-${start}`,
        startLine: start,
        endLine: i,
        items,
        rawLines: lines.slice(start, i),
      });
      continue;
    }

    // Paragraph
    const start = i;
    i += 1;
    while (i < lines.length && !startsSpecialBlock(lines, i)) {
      i += 1;
    }
    const rawLines = lines.slice(start, i);
    blocks.push({
      kind: "paragraph",
      id: `para-${start}`,
      startLine: start,
      endLine: i,
      text: rawLines.join("\n"),
      rawLines,
    });
  }

  return blocks;
}

/**
 * Surgically replaces lines `[startLine, endLine)` inside the Markdown body
 * while preserving every other line and the document's line-ending style.
 */
export function replaceBodyLineRange(
  body: string,
  startLine: number,
  endLine: number,
  replacementLines: readonly string[],
  preferredLineEnding?: "\n" | "\r\n",
): string {
  const eol = preferredLineEnding ?? detectLineEnding(body);
  const lines = body.length === 0 ? [] : body.split(/\r?\n/u);
  const safeStart = Math.max(0, Math.min(startLine, lines.length));
  const safeEnd = Math.max(safeStart, Math.min(endLine, lines.length));
  const nextLines = [
    ...lines.slice(0, safeStart),
    ...replacementLines,
    ...lines.slice(safeEnd),
  ];
  return nextLines.join(eol);
}

/**
 * Surgically toggles a task checkbox (`[ ]` <-> `[x]`) on a specific body line
 * without touching indentation, bullet marker, trailing text, or any other line.
 */
export function toggleTaskCheckboxAtLine(
  body: string,
  lineIndex: number,
  preferredLineEnding?: "\n" | "\r\n",
): string {
  const eol = preferredLineEnding ?? detectLineEnding(body);
  const lines = body.split(/\r?\n/u);
  const target = lines[lineIndex];
  if (target === undefined) return body;
  const match = /^([ \t]*[-*+][ \t]+\[)([ xX])(\](?:[ \t]+.*)?)$/u.exec(target);
  if (!match) return body;
  const nextMark = match[2]!.toLowerCase() === "x" ? " " : "x";
  lines[lineIndex] = `${match[1]!}${nextMark}${match[3]!}`;
  return lines.join(eol);
}

/**
 * Surgically replaces a single list item's text while keeping its exact
 * indentation, bullet/number marker, and task checkbox prefix intact.
 */
export function updateListItemTextAtLine(
  body: string,
  lineIndex: number,
  nextText: string,
  preferredLineEnding?: "\n" | "\r\n",
): string {
  const eol = preferredLineEnding ?? detectLineEnding(body);
  const lines = body.split(/\r?\n/u);
  const target = lines[lineIndex];
  if (target === undefined) return body;
  const cleaned = nextText.replace(/\r?\n/gu, " ");

  const taskMatch = /^([ \t]*[-*+][ \t]+\[[ xX]\])(?:[ \t]+.*)?$/u.exec(target);
  if (taskMatch) {
    lines[lineIndex] = cleaned
      ? `${taskMatch[1]!} ${cleaned}`
      : `${taskMatch[1]!} `;
    return lines.join(eol);
  }
  const ulMatch = /^([ \t]*[-*+][ \t]+).*$/u.exec(target);
  if (ulMatch) {
    lines[lineIndex] = `${ulMatch[1]!}${cleaned}`;
    return lines.join(eol);
  }
  const olMatch = /^([ \t]*\d+[.)][ \t]+).*$/u.exec(target);
  if (olMatch) {
    lines[lineIndex] = `${olMatch[1]!}${cleaned}`;
    return lines.join(eol);
  }
  return body;
}

/**
 * Escapes raw pipe characters when saving an edited table cell (including
 * inside inline code spans per GFM §4.10) without double-escaping existing `\|`.
 */
function escapeTableCell(value: string, trim: boolean): string {
  const singleLine = value.replace(/\r?\n/gu, " ");
  const cleaned = trim ? singleLine.trim() : singleLine;
  let result = "";
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === "\\" && cleaned[i + 1] === "|") {
      result += "\\|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      result += "\\|";
      continue;
    }
    result += ch;
  }
  return result;
}

/**
 * Rebuilds a specific table row line from its session-anchored initial RAW cell
 * array, rewriting ONLY `colIndex` via `escapeTableCell` while preserving every
 * untouched sibling cell (including escaped pipes inside inline code spans such
 * as `` `B\|eta` ``) verbatim.
 */
export function replaceTableRowCells(
  body: string,
  targetLineIndex: number,
  initialRawCells: readonly string[],
  colIndex: number,
  nextValue: string,
  hasLeadingPipe: boolean,
  hasTrailingPipe: boolean,
  options?: {
    readonly trim?: boolean;
    readonly lineEnding?: "\n" | "\r\n";
  },
): string {
  const trim = options?.trim ?? true;
  const eol = options?.lineEnding ?? detectLineEnding(body);
  const lines = body.split(/\r?\n/u);
  if (lines[targetLineIndex] === undefined) return body;

  const cells = [...initialRawCells];
  while (cells.length <= colIndex) {
    cells.push("");
  }

  const joined = cells
    .map((cell, idx) =>
      idx === colIndex ? escapeTableCell(nextValue, trim) : cell,
    )
    .join(" | ");
  lines[targetLineIndex] =
    `${hasLeadingPipe ? "| " : ""}${joined}${hasTrailingPipe ? " |" : ""}`;
  return lines.join(eol);
}

/**
 * Surgically updates a single GFM table cell (header row = -1, body rows >= 0)
 * without reformatting the alignment separator row, untouched rows, or
 * untouched sibling cells.
 */
export function updateMarkdownTableCell(
  body: string,
  block: MarkdownTableBlock,
  rowIndex: number,
  colIndex: number,
  nextValue: string,
  options?: {
    readonly trim?: boolean;
    readonly lineEnding?: "\n" | "\r\n";
  },
): string {
  const targetLineIndex =
    rowIndex < 0 ? block.startLine : block.startLine + 2 + rowIndex;
  const lines = body.split(/\r?\n/u);
  const existingLine = lines[targetLineIndex];
  if (existingLine === undefined) return body;

  const expectedColumns = block.alignments.length || block.headers.length;
  const cells = splitMarkdownTableRowRaw(existingLine, expectedColumns);
  const totalCols = Math.max(block.headers.length, cells.length, colIndex + 1);
  while (cells.length < totalCols) {
    cells.push("");
  }

  const hasLeadingPipe = existingLine.trimStart().startsWith("|");
  const trimmedEnd = existingLine.trimEnd();
  const hasTrailingPipe =
    trimmedEnd.endsWith("|") && !trimmedEnd.endsWith("\\|");
  return replaceTableRowCells(
    body,
    targetLineIndex,
    cells,
    colIndex,
    nextValue,
    hasLeadingPipe,
    hasTrailingPipe,
    options,
  );
}

/**
 * Updates a heading block's text while keeping its exact `#` prefix.
 */
export function updateHeadingBlockText(
  body: string,
  block: MarkdownHeadingBlock,
  nextText: string,
  options?: {
    readonly trim?: boolean;
    readonly lineEnding?: "\n" | "\r\n";
  },
): string {
  const singleLine = nextText.replace(/\r?\n/gu, " ");
  const cleaned = options?.trim === false ? singleLine : singleLine.trim();
  return replaceBodyLineRange(
    body,
    block.startLine,
    block.endLine,
    [`${block.prefix}${cleaned}`],
    options?.lineEnding,
  );
}

/**
 * Updates a blockquote block's lines while keeping `> ` prefixes clean.
 */
export function updateBlockquoteBlockText(
  body: string,
  block: MarkdownBlockquoteBlock,
  nextText: string,
  preferredLineEnding?: "\n" | "\r\n",
): string {
  const nextLines = nextText
    .split(/\r?\n/u)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"));
  return replaceBodyLineRange(
    body,
    block.startLine,
    block.endLine,
    nextLines,
    preferredLineEnding,
  );
}

/**
 * Updates a fenced code block's interior code while keeping fence markers,
 * language info string, and indentation untouched. Unclosed fences replace
 * only `[openLine, ...codeLines]` without duplicating the last line.
 */
export function updateFencedCodeBlock(
  body: string,
  block: MarkdownFencedCodeBlock,
  nextCode: string,
  preferredLineEnding?: "\n" | "\r\n",
): string {
  const openLine = block.rawLines[0] ?? `${block.fence}${block.language}`;
  const codeLines = nextCode.length === 0 ? [] : nextCode.split(/\r?\n/u);
  if (block.closed) {
    const closeLine = block.rawLines[block.rawLines.length - 1] ?? block.fence;
    return replaceBodyLineRange(
      body,
      block.startLine,
      block.endLine,
      [openLine, ...codeLines, closeLine],
      preferredLineEnding,
    );
  }
  return replaceBodyLineRange(
    body,
    block.startLine,
    block.endLine,
    [openLine, ...codeLines],
    preferredLineEnding,
  );
}

/**
 * Applies or toggles inline Markdown formatting (`**`, `*`, `` ` ``, `~~`, link)
 * around a selection range and returns the updated text plus new selection bounds.
 */
export function applyInlineMarkdownFormat(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  kind: InlineFormatKind,
  linkUrl?: string,
): {
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
} {
  const start = Math.max(0, Math.min(selectionStart, text.length));
  const end = Math.max(start, Math.min(selectionEnd, text.length));
  const selected = text.slice(start, end);

  if (kind === "link") {
    const trimmedUrl = (linkUrl ?? "https://").trim();
    if (linkUrl !== undefined && !isAllowedInsertLinkUrl(trimmedUrl)) {
      return { text, selectionStart: start, selectionEnd: end };
    }
    const safeUrl = trimmedUrl || "https://";
    const label = selected || "link";
    const inserted = `[${label}](${safeUrl})`;
    const nextText = `${text.slice(0, start)}${inserted}${text.slice(end)}`;
    return {
      text: nextText,
      selectionStart: start + 1,
      selectionEnd: start + 1 + label.length,
    };
  }

  const marker =
    kind === "bold"
      ? "**"
      : kind === "italic"
        ? "*"
        : kind === "code"
          ? "`"
          : "~~";
  const mLen = marker.length;

  // Toggle off if markers wrap right outside selection.
  if (
    start >= mLen &&
    text.slice(start - mLen, start) === marker &&
    text.slice(end, end + mLen) === marker
  ) {
    return {
      text: `${text.slice(0, start - mLen)}${selected}${text.slice(end + mLen)}`,
      selectionStart: start - mLen,
      selectionEnd: end - mLen,
    };
  }

  // Toggle off if selection itself starts and ends with markers.
  if (
    selected.length >= mLen * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    const unwrapped = selected.slice(mLen, -mLen);
    return {
      text: `${text.slice(0, start)}${unwrapped}${text.slice(end)}`,
      selectionStart: start,
      selectionEnd: start + unwrapped.length,
    };
  }

  const wrapped = `${marker}${selected}${marker}`;
  return {
    text: `${text.slice(0, start)}${wrapped}${text.slice(end)}`,
    selectionStart: start + mLen,
    selectionEnd: start + mLen + selected.length,
  };
}

const ALLOWED_LINK_SCHEMES = new Set(["https", "http", "mailto"]);

/**
 * Strict protocol allowlist for Markdown links: allows `https:`, `http:`,
 * `mailto:`, `#fragment` anchors, and safe relative paths; rejects
 * `javascript:`, `data:`, `vbscript:`, `file:`, protocol-relative `//`,
 * backslashes, and control-character obfuscation.
 */
export function isSafeLinkHref(href: string): boolean {
  // eslint-disable-next-line no-control-regex -- strip control chars before protocol check
  const compact = href.replace(/[\u0000-\u0020]+/gu, "");
  if (!compact) return false;
  if (
    compact.startsWith("//") ||
    compact.startsWith("\\") ||
    compact.startsWith("/\\")
  ) {
    return false;
  }
  const schemeMatch = /^([a-z][a-z\d+.-]*):/iu.exec(compact);
  if (schemeMatch) {
    return ALLOWED_LINK_SCHEMES.has(schemeMatch[1]!.toLowerCase());
  }
  return true;
}

/**
 * Validates a user-entered link URL before writing it into Markdown.
 */
export function isAllowedInsertLinkUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/u.test(trimmed)) return false;
  if (!isSafeLinkHref(trimmed)) return false;
  // eslint-disable-next-line no-control-regex -- check compact form for bare schemes
  const compact = trimmed.replace(/[\u0000-\u0020]+/gu, "");
  const schemeMatch = /^([a-z][a-z\d+.-]*):(.*)$/iu.exec(compact);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    const rest = schemeMatch[2]!;
    if (scheme === "http" || scheme === "https") {
      if (!rest.startsWith("//") || rest.slice(2).length === 0) return false;
    } else if (scheme === "mailto") {
      if (rest.length === 0) return false;
    }
  }
  return true;
}

/**
 * Identifies external remote image URLs that must not be auto-fetched in
 * preview mode to preserve local privacy and zero silent outbound requests.
 */
export function isExternalImageUrl(src: string): boolean {
  const trimmed = src.trim();
  return /^https?:\/\//iu.test(trimmed) || trimmed.startsWith("//");
}

function isRelativeMarkdownReference(reference: string): boolean {
  const trimmed = reference.trim();
  return Boolean(
    trimmed &&
    !trimmed.startsWith("/") &&
    !trimmed.startsWith("\\") &&
    !trimmed.startsWith("#") &&
    !/^[a-z][a-z\d+.-]*:/iu.test(trimmed),
  );
}

/**
 * Resolves a Markdown link href safely. Relative references resolve within the
 * preview snapshot root when `assetBaseUrl` is present (matching read-only
 * preview security boundaries); forbidden protocols return undefined.
 */
export function resolveSafeMarkdownLinkHref(
  href: string,
  assetBaseUrl?: string,
): string | undefined {
  const trimmed = href.trim();
  if (!isSafeLinkHref(trimmed)) return undefined;
  if (!isRelativeMarkdownReference(trimmed)) return trimmed;
  if (!assetBaseUrl) return trimmed;
  try {
    const base = new URL(assetBaseUrl);
    const candidate = new URL(trimmed, base);
    const marker = "/v0/document-previews/";
    const markerIndex = base.pathname.indexOf(marker);
    const tokenEnd = base.pathname.indexOf("/", markerIndex + marker.length);
    if (markerIndex < 0 || tokenEnd < 0) return undefined;
    const snapshotRoot = base.pathname.slice(0, tokenEnd + 1);
    if (
      candidate.origin !== base.origin ||
      !candidate.pathname.startsWith(snapshotRoot)
    ) {
      return undefined;
    }
    return candidate.toString();
  } catch {
    return undefined;
  }
}

/**
 * Resolves a Markdown image URL strictly matching `ReadOnlyBlockNoteDocument`
 * privacy boundaries: only verified Base64 raster images (`png`, `jpeg`,
 * `gif`, `webp`) and snapshot-scoped relative assets under
 * `/v0/document-previews/<token>/` are allowed. External `http(s)://` URLs
 * always return `undefined` so preview never triggers silent outbound network
 * requests.
 */
export function resolveSafeMarkdownImageUrl(
  src: string,
  assetBaseUrl?: string,
): string | undefined {
  const trimmed = src.trim();
  if (!trimmed) return undefined;
  const dataHeader = /^data:image\/(?:png|jpeg|gif|webp);base64,/iu.exec(
    trimmed,
  );
  if (dataHeader) {
    const payload = trimmed.slice(dataHeader[0].length);
    if (
      payload.length > 0 &&
      payload.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/u.test(payload)
    ) {
      return trimmed;
    }
    return undefined;
  }
  if (
    !assetBaseUrl ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("#") ||
    /^[a-z][a-z\d+.-]*:/iu.test(trimmed)
  ) {
    return undefined;
  }
  try {
    const base = new URL(assetBaseUrl);
    const candidate = new URL(trimmed, base);
    const marker = "/v0/document-previews/";
    const markerIndex = base.pathname.indexOf(marker);
    const tokenEnd = base.pathname.indexOf("/", markerIndex + marker.length);
    if (markerIndex < 0 || tokenEnd < 0) return undefined;
    const snapshotRoot = base.pathname.slice(0, tokenEnd + 1);
    if (
      candidate.origin !== base.origin ||
      !candidate.pathname.startsWith(snapshotRoot)
    ) {
      return undefined;
    }
    return candidate.toString();
  } catch {
    return undefined;
  }
}

/**
 * Pure, XSS-safe, CJK-friendly inline Markdown tokenizer supporting code spans,
 * images, Obsidian `[[wikilink]]`, links, bold, italic, strikethrough, and
 * explicit line breaks.
 */
export function parseInlineTokens(
  input: string,
  depth = 0,
): readonly InlineToken[] {
  if (!input) return [];
  if (depth > 4) return [{ kind: "text", text: input }];

  const tokens: InlineToken[] = [];
  let buffer = "";
  let i = 0;

  const flushText = () => {
    if (buffer.length > 0) {
      tokens.push({ kind: "text", text: buffer });
      buffer = "";
    }
  };

  while (i < input.length) {
    const ch = input[i]!;

    // Escaped punctuation (`\*`, `\[`, etc.)
    if (
      ch === "\\" &&
      i + 1 < input.length &&
      /[\\`*_{}[\]()#+\-.!|~]/u.test(input[i + 1]!)
    ) {
      buffer += input[i + 1]!;
      i += 2;
      continue;
    }

    // Line break
    if (ch === "\n") {
      flushText();
      tokens.push({ kind: "linebreak" });
      i += 1;
      continue;
    }

    // Inline code span (`code` or ``a ` b``)
    if (ch === "`") {
      let tickCount = 1;
      while (input[i + tickCount] === "`") tickCount += 1;
      const closing = input.indexOf("`".repeat(tickCount), i + tickCount);
      if (closing !== -1) {
        flushText();
        const rawCode = input.slice(i + tickCount, closing);
        const trimmedCode =
          rawCode.length >= 2 &&
          rawCode.startsWith(" ") &&
          rawCode.endsWith(" ") &&
          rawCode.trim().length > 0
            ? rawCode.slice(1, -1)
            : rawCode;
        tokens.push({ kind: "code", code: trimmedCode });
        i = closing + tickCount;
        continue;
      }
    }

    // Obsidian wikilink `[[target]]` or `[[target|alias]]`
    if (ch === "[" && input[i + 1] === "[") {
      const closeIdx = input.indexOf("]]", i + 2);
      if (closeIdx !== -1 && !input.slice(i + 2, closeIdx).includes("\n")) {
        const inner = input.slice(i + 2, closeIdx).trim();
        if (inner.length > 0) {
          flushText();
          const pipeIdx = inner.indexOf("|");
          if (pipeIdx >= 0) {
            tokens.push({
              kind: "wikilink",
              target: inner.slice(0, pipeIdx).trim(),
              alias: inner.slice(pipeIdx + 1).trim() || undefined,
            });
          } else {
            tokens.push({ kind: "wikilink", target: inner });
          }
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Image `![alt](src)`
    if (ch === "!" && input[i + 1] === "[") {
      const altEnd = input.indexOf("]", i + 2);
      if (altEnd !== -1 && input[altEnd + 1] === "(") {
        const urlEnd = input.indexOf(")", altEnd + 2);
        if (urlEnd !== -1) {
          flushText();
          tokens.push({
            kind: "image",
            alt: input.slice(i + 2, altEnd),
            src: input.slice(altEnd + 2, urlEnd).trim(),
          });
          i = urlEnd + 1;
          continue;
        }
      }
    }

    // Markdown link `[label](href)`
    if (ch === "[") {
      const labelEnd = input.indexOf("]", i + 1);
      if (labelEnd !== -1 && input[labelEnd + 1] === "(") {
        const hrefEnd = input.indexOf(")", labelEnd + 2);
        if (hrefEnd !== -1) {
          const label = input.slice(i + 1, labelEnd);
          const href = input.slice(labelEnd + 2, hrefEnd).trim();
          if (href.length > 0 && !href.includes("\n")) {
            flushText();
            tokens.push({ kind: "link", label, href });
            i = hrefEnd + 1;
            continue;
          }
        }
      }
    }

    // Bold + Italic `***text***`
    if (input.startsWith("***", i)) {
      const closeIdx = input.indexOf("***", i + 3);
      if (closeIdx > i + 3) {
        flushText();
        tokens.push({
          kind: "bold",
          children: [
            {
              kind: "italic",
              children: parseInlineTokens(
                input.slice(i + 3, closeIdx),
                depth + 1,
              ),
            },
          ],
        });
        i = closeIdx + 3;
        continue;
      }
    }

    // Bold `**text**` (CJK-friendly: works directly adjacent to CJK punctuation)
    if (input.startsWith("**", i)) {
      const closeIdx = input.indexOf("**", i + 2);
      if (closeIdx > i + 2) {
        flushText();
        tokens.push({
          kind: "bold",
          children: parseInlineTokens(input.slice(i + 2, closeIdx), depth + 1),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough `~~text~~` (double tilde only so `1~2` stays literal)
    if (input.startsWith("~~", i)) {
      const closeIdx = input.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        flushText();
        tokens.push({
          kind: "strike",
          children: parseInlineTokens(input.slice(i + 2, closeIdx), depth + 1),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic `*text*`
    if (ch === "*" && input[i + 1] !== "*" && input[i + 1] !== " ") {
      const closeIdx = input.indexOf("*", i + 1);
      if (closeIdx > i + 1 && input[closeIdx - 1] !== " ") {
        flushText();
        tokens.push({
          kind: "italic",
          children: parseInlineTokens(input.slice(i + 1, closeIdx), depth + 1),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    buffer += ch;
    i += 1;
  }

  flushText();
  return tokens;
}
