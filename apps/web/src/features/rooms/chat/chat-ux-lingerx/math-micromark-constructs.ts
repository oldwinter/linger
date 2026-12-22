import { markdownLineEnding, markdownSpace } from "micromark-util-character";
import type {
  Code,
  Construct,
  Effects,
  Event,
  Extension,
  State,
  Token,
  TokenizeContext,
  Tokenizer,
} from "micromark-util-types";

import type { MarkdownAuthorKind } from "./math-markdown-parse-plugins";

export interface SourceRange {
  readonly end: number;
  readonly kind?: "code" | "inlineCode";
  readonly start: number;
}

export interface ProtectedCodeRangesRef {
  authorKind?: MarkdownAuthorKind;
  confirmListItemWidth?: (
    lineSource: string,
    baseColumn: number,
    authorKind: MarkdownAuthorKind,
  ) => number | null;
  current: readonly SourceRange[];
  listItemWidths: ReadonlyMap<number, number>;
  readonly rejectedFenceOffsets: Set<number>;
  source: string;
}

type ContainerFrame =
  | { readonly kind: "blockquote" }
  | { readonly indent: number; readonly kind: "list" };

interface LineCursor {
  col: number;
  idx: number;
  virtualSpaces: number;
}

interface MatchedContainerLine {
  readonly cursor: LineCursor;
  readonly isBlank: boolean;
  readonly matched: boolean;
}

interface FenceLineEntry {
  readonly blockBreakAfter: number;
  readonly blockBreakBefore: number;
  readonly dollarCount: number;
  readonly hasMeta: boolean;
  readonly lastNonCodeBlankOffset: number;
  readonly lastNonCodeBlockBreakOffset: number;
  readonly lineEnd: number;
  readonly lineIndex: number;
  readonly nonCodeBlankAfter: number;
  readonly nonCodeBlankBefore: number;
  readonly nonSpaceAfter: number;
  readonly nonSpaceBefore: number;
  readonly startOffset: number;
}

interface ContainerMatchPlan {
  readonly matchedOpenToClose: Map<number, number>;
  readonly rejectedOpenOffsets: Set<number>;
}

interface SegmentCollectionState {
  readonly blockBreakCount: number;
  readonly extraFrames: readonly ContainerFrame[];
  readonly extraFramesKey: string;
  readonly lastNonCodeBlankOffset: number;
  readonly lastNonCodeBlockBreakOffset: number;
  readonly nonCodeBlankCount: number;
  readonly nonSpaceCount: number;
  readonly pendingStartOffset: number | null;
  readonly prevLineWasBlank: boolean;
  readonly prevLineWasNonCodeNonBlank: boolean;
}

interface SegmentCollectionCheckpoint {
  after: SegmentCollectionState;
  readonly before: SegmentCollectionState;
}

interface SegmentCollectionResume {
  readonly allFences: readonly FenceLineEntry[];
  readonly checkpoints: ReadonlyMap<number, SegmentCollectionCheckpoint>;
  readonly consultedFallbackOffsets: ReadonlySet<number>;
  readonly dynamics: SegmentDynamics;
  readonly fences: FenceLineEntry[];
  readonly plan: ContainerMatchPlan;
  readonly fromLineIndex: number;
  readonly pendingFence: FenceLineEntry | null;
  readonly state: SegmentCollectionState;
}

interface SegmentDynamics {
  readonly dpBlanks: Int32Array;
  readonly dpCount: Int32Array;
  readonly dpTake: Uint8Array;
  readonly dpTainted: Int32Array;
  readonly nextCloseIdx: Int32Array;
  readonly pairHasBlank: Uint8Array;
  readonly pairValid: Uint8Array;
  readonly taintKindForOpener: Uint8Array;
  readonly taintKindFromPrev: Uint8Array;
}

interface SegmentPlanCacheEntry {
  checkpoints: Map<number, SegmentCollectionCheckpoint>;
  consultedFallbackOffsets: Set<number>;
  dirtyFromLineIndex: number | null;
  dynamics: SegmentDynamics;
  fences: FenceLineEntry[];
  indexedConsultedOffsets: Set<number>;
  plan: ContainerMatchPlan;
}

interface SegmentCollectionResult {
  readonly checkpoints: Map<number, SegmentCollectionCheckpoint>;
  readonly consultedFallbackOffsets: Set<number>;
  readonly dynamics: SegmentDynamics;
  readonly fences: FenceLineEntry[];
  readonly plan: ContainerMatchPlan;
}

function segmentCollectionStatesEqual(
  a: SegmentCollectionState,
  b: SegmentCollectionState,
): boolean {
  return (
    a.blockBreakCount === b.blockBreakCount &&
    a.extraFramesKey === b.extraFramesKey &&
    a.lastNonCodeBlankOffset === b.lastNonCodeBlankOffset &&
    a.lastNonCodeBlockBreakOffset === b.lastNonCodeBlockBreakOffset &&
    a.nonCodeBlankCount === b.nonCodeBlankCount &&
    a.nonSpaceCount === b.nonSpaceCount &&
    a.pendingStartOffset === b.pendingStartOffset &&
    a.prevLineWasBlank === b.prevLineWasBlank &&
    a.prevLineWasNonCodeNonBlank === b.prevLineWasNonCodeNonBlank
  );
}

function fenceEntriesEqual(
  a: FenceLineEntry | null,
  b: FenceLineEntry | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.blockBreakAfter === b.blockBreakAfter &&
    a.blockBreakBefore === b.blockBreakBefore &&
    a.dollarCount === b.dollarCount &&
    a.hasMeta === b.hasMeta &&
    a.lastNonCodeBlankOffset === b.lastNonCodeBlankOffset &&
    a.lastNonCodeBlockBreakOffset === b.lastNonCodeBlockBreakOffset &&
    a.lineEnd === b.lineEnd &&
    a.lineIndex === b.lineIndex &&
    a.nonCodeBlankAfter === b.nonCodeBlankAfter &&
    a.nonCodeBlankBefore === b.nonCodeBlankBefore &&
    a.nonSpaceAfter === b.nonSpaceAfter &&
    a.nonSpaceBefore === b.nonSpaceBefore &&
    a.startOffset === b.startOffset
  );
}

const LIST_PREFIX_RE = /^([-*+]|\d{1,9}[.)])[ \t]+/u;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/u;
const THEMATIC_BREAK_RE =
  /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/u;
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/u;

function advanceVisualCols(text: string, startCol: number): number {
  let col = startCol;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\t") {
      col += 4 - (col % 4);
    } else {
      col += 1;
    }
  }
  return col;
}

function consumeWhitespaceCols(
  line: string,
  cursor: LineCursor,
  maxCols?: number,
): number {
  let consumed = 0;
  while (
    cursor.virtualSpaces > 0 &&
    (maxCols === undefined || consumed < maxCols)
  ) {
    cursor.virtualSpaces -= 1;
    cursor.col += 1;
    consumed += 1;
  }
  while (
    cursor.idx < line.length &&
    (maxCols === undefined || consumed < maxCols)
  ) {
    const ch = line[cursor.idx];
    if (ch === " ") {
      cursor.idx += 1;
      cursor.col += 1;
      consumed += 1;
      continue;
    }
    if (ch === "\t") {
      const width = 4 - (cursor.col % 4);
      if (maxCols === undefined || consumed + width <= maxCols) {
        cursor.idx += 1;
        cursor.col += width;
        consumed += width;
        continue;
      }
      const take = maxCols - consumed;
      cursor.idx += 1;
      cursor.col += take;
      cursor.virtualSpaces = width - take;
      consumed += take;
      break;
    }
    break;
  }
  return consumed;
}

function consumeBlockquoteMarker(line: string, cursor: LineCursor): boolean {
  const savedCol = cursor.col;
  const savedIdx = cursor.idx;
  const savedVirtual = cursor.virtualSpaces;
  const spaces = consumeWhitespaceCols(line, cursor, 3);
  if (spaces <= 3 && cursor.virtualSpaces === 0 && line[cursor.idx] === ">") {
    cursor.idx += 1;
    cursor.col += 1;
    if (line[cursor.idx] === " ") {
      cursor.idx += 1;
      cursor.col += 1;
    } else if (line[cursor.idx] === "\t") {
      const width = 4 - (cursor.col % 4);
      cursor.idx += 1;
      cursor.col += 1;
      cursor.virtualSpaces = width - 1;
    }
    return true;
  }
  cursor.col = savedCol;
  cursor.idx = savedIdx;
  cursor.virtualSpaces = savedVirtual;
  return false;
}

function isRemainingBlank(line: string, cursor: LineCursor): boolean {
  for (let i = cursor.idx; i < line.length; i += 1) {
    if (line[i] !== " " && line[i] !== "\t") {
      return false;
    }
  }
  return true;
}

/**
 * Extracts the ordered sequence of active enclosing blockquote and list-item
 * frames from the portion of the opening line preceding `openStartOffset`.
 *
 * `initialSize` is the visual column width of micromark's `linePrefix` token
 * (the 0..3 optional line-level extra spaces immediately before `$$`), which
 * is subtracted from trailing container spaces so optional line-level indent
 * is never conflated with an enclosing list item's required container width.
 */
interface BlockquoteSpaceRecord {
  readonly qIndex: number;
  readonly spaces: number;
}

interface OpeningContainerPrefix {
  readonly blockquoteSpaces: readonly BlockquoteSpaceRecord[];
  readonly frames: readonly ContainerFrame[];
}

function parseOpeningContainerPrefix(
  source: string,
  openStartOffset: number,
  initialSize: number,
  listItemWidths?: ReadonlyMap<number, number>,
): OpeningContainerPrefix {
  let lineStart = openStartOffset;
  while (
    lineStart > 0 &&
    source[lineStart - 1] !== "\n" &&
    source[lineStart - 1] !== "\r"
  ) {
    lineStart -= 1;
  }
  const prefix = source.slice(lineStart, openStartOffset);
  const cursor: LineCursor = { col: 0, idx: 0, virtualSpaces: 0 };
  const frames: ContainerFrame[] = [];
  const blockquoteSpaces: BlockquoteSpaceRecord[] = [];

  while (cursor.idx < prefix.length || cursor.virtualSpaces > 0) {
    const frameStartCol = cursor.col;
    const spaces = consumeWhitespaceCols(prefix, cursor);
    if (cursor.idx >= prefix.length && cursor.virtualSpaces === 0) {
      // Any trailing columns beyond micromark's optional `linePrefix` belong
      // strictly to an active enclosing list-item continuation container.
      const activeListCols = spaces - initialSize;
      if (activeListCols > 0) {
        frames.push({ indent: activeListCols, kind: "list" });
      }
      break;
    }
    if (prefix[cursor.idx] === ">") {
      if (spaces >= 4) {
        // Up to 3 of these spaces may be optional blockquote indentation rather
        // than active list width; requiring `spaces - 3` lets `consumeBlockquoteMarker`
        // accept continuation lines with 0..3 optional spaces before `>`.
        frames.push({ indent: spaces - 3, kind: "list" });
      }
      cursor.idx += 1;
      cursor.col += 1;
      if (prefix[cursor.idx] === " ") {
        cursor.idx += 1;
        cursor.col += 1;
      } else if (prefix[cursor.idx] === "\t") {
        const width = 4 - (cursor.col % 4);
        cursor.idx += 1;
        cursor.col += 1;
        cursor.virtualSpaces = width - 1;
      }
      blockquoteSpaces.push({ qIndex: frames.length, spaces });
      frames.push({ kind: "blockquote" });
      continue;
    }
    const listMatch = LIST_PREFIX_RE.exec(prefix.slice(cursor.idx));
    if (listMatch) {
      const matched = listMatch[0];
      const markerAndPadding = listItemWidths?.get(lineStart + cursor.idx);
      if (listItemWidths !== undefined && markerAndPadding === undefined) {
        break;
      }
      if (spaces >= 4) {
        frames.push({ indent: spaces, kind: "list" });
        const nestedStartCol = cursor.col;
        cursor.col = advanceVisualCols(matched, cursor.col);
        cursor.idx += matched.length;
        frames.push({ indent: cursor.col - nestedStartCol, kind: "list" });
        continue;
      }
      cursor.col = advanceVisualCols(matched, cursor.col);
      cursor.idx += matched.length;
      frames.push({
        indent:
          markerAndPadding !== undefined
            ? spaces + markerAndPadding
            : cursor.col - frameStartCol,
        kind: "list",
      });
      continue;
    }
    break;
  }

  return { blockquoteSpaces, frames };
}

function matchContainerFrames(
  line: string,
  frames: readonly ContainerFrame[],
): MatchedContainerLine {
  const cursor: LineCursor = { col: 0, idx: 0, virtualSpaces: 0 };
  for (const frame of frames) {
    if (frame.kind === "blockquote") {
      if (!consumeBlockquoteMarker(line, cursor)) {
        return { cursor, isBlank: false, matched: false };
      }
      continue;
    }
    if (isRemainingBlank(line, cursor)) {
      continue;
    }
    const consumed = consumeWhitespaceCols(line, cursor, frame.indent);
    if (consumed < frame.indent) {
      return { cursor, isBlank: false, matched: false };
    }
  }
  return {
    cursor,
    isBlank: isRemainingBlank(line, cursor),
    matched: true,
  };
}

function upperBoundRangeStart(
  ranges: readonly SourceRange[],
  value: number,
): number {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid]!.start <= value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function intersectsSortedRanges(
  start: number,
  end: number,
  ranges: readonly SourceRange[],
): boolean {
  if (start >= end || ranges.length === 0) return false;
  const idx = upperBoundRangeStart(ranges, start) - 1;
  if (idx >= 0 && start < ranges[idx]!.end) return true;
  const next = idx + 1;
  return next < ranges.length && ranges[next]!.start < end;
}

function lastIntersectedSortedRangeEnd(
  start: number,
  end: number,
  ranges: readonly SourceRange[],
): number {
  if (ranges.length === 0) return -1;
  const idx = upperBoundRangeStart(ranges, end - 1) - 1;
  if (idx < 0) return -1;
  const candidate = ranges[idx]!;
  return candidate.end > start ? candidate.end : -1;
}

function rangeIntersectsBlockCode(
  start: number,
  end: number,
  ranges: readonly SourceRange[],
): boolean {
  // Callers pass the pre-filtered sorted block-code ranges.
  return intersectsSortedRanges(start, end, ranges);
}

function isLineInsideBlockCode(
  lineStart: number,
  contentOffset: number,
  lineEnd: number,
  isBlank: boolean,
  ranges: readonly SourceRange[],
): boolean {
  if (isBlank) {
    return rangeIntersectsBlockCode(lineStart, lineStart + 1, ranges);
  }
  return rangeIntersectsBlockCode(
    contentOffset,
    Math.max(contentOffset + 1, lineEnd),
    ranges,
  );
}

function isNonCodeBlockBreakLine(
  rest: string,
  fenceIndent: number,
  prevLineWasBlank: boolean,
  prevLineWasNonCodeNonBlank: boolean,
): boolean {
  if (fenceIndent > 3 || rest.length === 0) {
    return false;
  }
  if (rest[0] === ">" || ATX_HEADING_RE.test(rest)) {
    return true;
  }
  if (THEMATIC_BREAK_RE.test(rest)) {
    return true;
  }
  if (prevLineWasNonCodeNonBlank && SETEXT_UNDERLINE_RE.test(rest)) {
    return true;
  }
  if (prevLineWasBlank && LIST_PREFIX_RE.test(rest)) {
    return true;
  }
  return false;
}

function serializeContainerFrames(frames: readonly ContainerFrame[]): string {
  return frames
    .map((frame) => (frame.kind === "blockquote" ? "q" : `l${frame.indent}`))
    .join(",");
}

function findLineBounds(
  source: string,
  offset: number,
): { readonly lineEnd: number; readonly lineStart: number } {
  let lineStart = offset;
  while (
    lineStart > 0 &&
    source[lineStart - 1] !== "\n" &&
    source[lineStart - 1] !== "\r"
  ) {
    lineStart -= 1;
  }
  let lineEnd = offset;
  while (
    lineEnd < source.length &&
    source[lineEnd] !== "\n" &&
    source[lineEnd] !== "\r"
  ) {
    lineEnd += 1;
  }
  return { lineEnd, lineStart };
}

/**
 * Matches a list-item opening line (e.g. `> - $$`, `- - > $$`, `> - Item`,
 * `>   - Sub`) that establishes the same ordered `frames` sequence as
 * continuation lines, allowing one or more `list` frames to match via a
 * `LIST_PREFIX_RE` marker instead of pure leading spaces.
 */
function matchListOpenerLine(
  line: string,
  frames: readonly ContainerFrame[],
  lineStartOffset = 0,
  listItemWidthAt?: (offset: number) => number | undefined,
): MatchedContainerLine {
  const cursor: LineCursor = { col: 0, idx: 0, virtualSpaces: 0 };
  let sawListMarker = false;

  for (const frame of frames) {
    if (frame.kind === "blockquote") {
      if (!consumeBlockquoteMarker(line, cursor)) {
        return { cursor, isBlank: false, matched: false };
      }
      continue;
    }
    const baseCol = cursor.col;
    const consumedSpaces = consumeWhitespaceCols(line, cursor, frame.indent);
    if (consumedSpaces === frame.indent) {
      continue;
    }
    // Consume spaces + list markers up to `frame.indent` visual columns.
    while (cursor.col - baseCol < frame.indent) {
      const remaining = frame.indent - (cursor.col - baseCol);
      consumeWhitespaceCols(line, cursor, remaining);
      if (cursor.col - baseCol >= frame.indent) {
        break;
      }
      const listMatch = LIST_PREFIX_RE.exec(line.slice(cursor.idx));
      if (!listMatch) {
        return { cursor, isBlank: false, matched: false };
      }
      if (
        listItemWidthAt !== undefined &&
        listItemWidthAt(lineStartOffset + cursor.idx) === undefined
      ) {
        return { cursor, isBlank: false, matched: false };
      }
      const matchedStr = listMatch[0];
      const nextCol = advanceVisualCols(matchedStr, cursor.col);
      if (nextCol - baseCol > frame.indent) {
        return { cursor, isBlank: false, matched: false };
      }
      cursor.col = nextCol;
      cursor.idx += matchedStr.length;
      sawListMarker = true;
    }
    if (cursor.col - baseCol !== frame.indent) {
      return { cursor, isBlank: false, matched: false };
    }
  }

  if (!sawListMarker) {
    return { cursor, isBlank: false, matched: false };
  }
  return {
    cursor,
    isBlank: isRemainingBlank(line, cursor),
    matched: true,
  };
}

interface SourceLineRange {
  readonly end: number;
  readonly start: number;
}

interface ContainerSegment {
  endLineIndex: number;
  readonly startLineIndex: number;
  readonly startsWithListOpener: boolean;
}

interface FramesSegments {
  readonly segmentIndexByLineStart: ReadonlyMap<number, number>;
  readonly segments: readonly ContainerSegment[];
}

interface LiveListItemState {
  collect: () => readonly number[];
  recordConfirmedWidth: (offset: number, width: number) => void;
  readonly widths: Map<number, number>;
}

interface MathPlanContext {
  readonly authorKind: MarkdownAuthorKind;
  readonly blockRanges: readonly SourceRange[];
  readonly confirmListItemWidth?: (
    lineSource: string,
    baseColumn: number,
    authorKind: MarkdownAuthorKind,
  ) => number | null;
  readonly listItemWidths: ReadonlyMap<number, number>;
  readonly liveListItemState: LiveListItemState;
  confirmedMathLines: Set<number>;
  forwardActiveFrames: ContainerFrame[];
  forwardFramesByLineStart: Map<number, readonly ContainerFrame[]>;
  forwardScanLineCount: number;
  readonly lines: readonly SourceLineRange[];
  mergedPlans: Set<ContainerMatchPlan>;
  mergedRejectedOffsets: Set<number>;
  mergedRejectedSet: Set<number> | null;
  readonly planEntriesByFallbackOffset: Map<number, Set<SegmentPlanCacheEntry>>;
  readonly plansBySegment: Map<string, SegmentPlanCacheEntry>;
  readonly ranges: readonly SourceRange[];
  readonly segmentsByFrames: Map<string, FramesSegments>;
  readonly source: string;
}

function buildSourceLines(source: string): readonly SourceLineRange[] {
  if (source.length === 0) return [{ end: 0, start: 0 }];
  const lines: SourceLineRange[] = [];
  let start = 0;
  while (start < source.length) {
    let lineEnd = start;
    while (
      lineEnd < source.length &&
      source[lineEnd] !== "\n" &&
      source[lineEnd] !== "\r"
    ) {
      lineEnd += 1;
    }
    lines.push({ end: lineEnd, start });
    if (lineEnd >= source.length) break;
    start =
      source[lineEnd] === "\r" && source[lineEnd + 1] === "\n"
        ? lineEnd + 2
        : lineEnd + 1;
  }
  return lines;
}

function createMathPlanContext(
  source: string,
  ranges: readonly SourceRange[],
  listItemWidths: ReadonlyMap<number, number>,
  liveListItemState: LiveListItemState,
  authorKind: MarkdownAuthorKind,
  confirmListItemWidth?: (
    lineSource: string,
    baseColumn: number,
    authorKind: MarkdownAuthorKind,
  ) => number | null,
): MathPlanContext {
  return {
    authorKind,
    blockRanges: ranges.filter((range) => range.kind === "code"),
    confirmListItemWidth,
    listItemWidths,
    liveListItemState,
    confirmedMathLines: new Set<number>(),
    forwardActiveFrames: [],
    forwardFramesByLineStart: new Map<number, readonly ContainerFrame[]>(),
    forwardScanLineCount: 0,
    lines: buildSourceLines(source),
    mergedPlans: new Set<ContainerMatchPlan>(),
    mergedRejectedOffsets: new Set<number>(),
    mergedRejectedSet: null,
    planEntriesByFallbackOffset: new Map<number, Set<SegmentPlanCacheEntry>>(),
    plansBySegment: new Map(),
    ranges,
    segmentsByFrames: new Map<string, FramesSegments>(),
    source,
  };
}

function indexPlanEntry(
  context: MathPlanContext,
  entry: SegmentPlanCacheEntry,
): void {
  for (const offset of entry.consultedFallbackOffsets) {
    if (entry.indexedConsultedOffsets.has(offset)) continue;
    entry.indexedConsultedOffsets.add(offset);
    let entries = context.planEntriesByFallbackOffset.get(offset);
    if (entries === undefined) {
      entries = new Set<SegmentPlanCacheEntry>();
      context.planEntriesByFallbackOffset.set(offset, entries);
    }
    entries.add(entry);
  }
  for (const offset of [...entry.indexedConsultedOffsets]) {
    if (entry.consultedFallbackOffsets.has(offset)) continue;
    entry.indexedConsultedOffsets.delete(offset);
    const entries = context.planEntriesByFallbackOffset.get(offset);
    if (entries !== undefined) {
      entries.delete(entry);
      if (entries.size === 0) {
        context.planEntriesByFallbackOffset.delete(offset);
      }
    }
  }
}

function findLineIndexForOffset(
  lines: readonly SourceLineRange[],
  offset: number,
): number {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return Math.max(0, lo - 1);
}

function snapshotCursor(cursor: LineCursor): LineCursor {
  return {
    col: cursor.col,
    idx: cursor.idx,
    virtualSpaces: cursor.virtualSpaces,
  };
}

function restoreCursor(cursor: LineCursor, saved: LineCursor): void {
  cursor.col = saved.col;
  cursor.idx = saved.idx;
  cursor.virtualSpaces = saved.virtualSpaces;
}

function matchContainerFramesPartial(
  line: string,
  frames: readonly ContainerFrame[],
): { cursor: LineCursor; matchedFrameCount: number } {
  const cursor: LineCursor = { col: 0, idx: 0, virtualSpaces: 0 };
  let matchedFrameCount = 0;
  for (const frame of frames) {
    const saved = snapshotCursor(cursor);
    if (frame.kind === "blockquote") {
      if (!consumeBlockquoteMarker(line, cursor)) {
        restoreCursor(cursor, saved);
        break;
      }
    } else {
      if (isRemainingBlank(line, cursor)) {
        matchedFrameCount += 1;
        continue;
      }
      const consumed = consumeWhitespaceCols(line, cursor, frame.indent);
      if (consumed < frame.indent) {
        restoreCursor(cursor, saved);
        break;
      }
    }
    matchedFrameCount += 1;
  }
  return { cursor, matchedFrameCount };
}

function openChildContainers(
  line: string,
  cursor: LineCursor,
  extraFrames: ContainerFrame[],
  lineStart: number,
  protectedRanges: readonly SourceRange[],
  listItemWidthAt: (offset: number) => number | undefined,
): void {
  while (!isRemainingBlank(line, cursor)) {
    const saved = snapshotCursor(cursor);
    const quoteCursor = snapshotCursor(cursor);
    if (consumeBlockquoteMarker(line, quoteCursor)) {
      const markerIndex = line.indexOf(">", saved.idx);
      if (
        markerIndex >= 0 &&
        isOffsetInRanges(lineStart + markerIndex, protectedRanges)
      ) {
        break;
      }
      restoreCursor(cursor, quoteCursor);
      extraFrames.push({ kind: "blockquote" });
      continue;
    }
    const listCursor = snapshotCursor(cursor);
    const spaces = consumeWhitespaceCols(line, listCursor);
    if (spaces > 3 || listCursor.idx >= line.length) break;
    if (isOffsetInRanges(lineStart + listCursor.idx, protectedRanges)) break;
    const markerAndPadding = listItemWidthAt(lineStart + listCursor.idx);
    if (markerAndPadding === undefined) break;
    const markerMatch = /^([-*+]|\d{1,9}[.)])/.exec(line.slice(listCursor.idx));
    if (!markerMatch) break;
    const markerText = markerMatch[0];
    listCursor.idx += markerText.length;
    listCursor.col = advanceVisualCols(markerText, listCursor.col);
    consumeWhitespaceCols(line, listCursor);
    const indent = spaces + markerAndPadding;
    if (indent <= 0) break;
    restoreCursor(cursor, listCursor);
    extraFrames.push({ indent, kind: "list" });
  }
}

function buildSegmentsForFrames(
  context: MathPlanContext,
  frames: readonly ContainerFrame[],
): FramesSegments {
  const framesKey = serializeContainerFrames(frames);
  const cached = context.segmentsByFrames.get(framesKey);
  if (cached) return cached;

  const segments: ContainerSegment[] = [];
  const segmentIndexByLineStart = new Map<number, number>();

  if (frames.length === 0) {
    segments.push({
      endLineIndex: context.lines.length - 1,
      startLineIndex: 0,
      startsWithListOpener: false,
    });
    context.lines.forEach((line) => {
      segmentIndexByLineStart.set(line.start, 0);
    });
  } else {
    let currentIndex = -1;
    context.lines.forEach((sourceLine, lineIndex) => {
      const line = context.source.slice(sourceLine.start, sourceLine.end);
      if (matchContainerFrames(line, frames).matched) {
        if (
          currentIndex === -1 ||
          segments[currentIndex]!.endLineIndex !== lineIndex - 1
        ) {
          segments.push({
            endLineIndex: lineIndex,
            startLineIndex: lineIndex,
            startsWithListOpener: false,
          });
          currentIndex = segments.length - 1;
        } else {
          segments[currentIndex]!.endLineIndex = lineIndex;
        }
        segmentIndexByLineStart.set(sourceLine.start, currentIndex);
        return;
      }
      if (matchListOpenerLine(line, frames).matched) {
        segments.push({
          endLineIndex: lineIndex,
          startLineIndex: lineIndex,
          startsWithListOpener: true,
        });
        currentIndex = segments.length - 1;
        segmentIndexByLineStart.set(sourceLine.start, currentIndex);
        return;
      }
      currentIndex = -1;
    });
  }

  const built: FramesSegments = { segmentIndexByLineStart, segments };
  context.segmentsByFrames.set(framesKey, built);
  return built;
}

/**
 * Computes the exact O(N) 2-state 1-D Interval DP matching of standalone
 * `$$` fence lines within one contiguous container segment.
 *
 * The DP state `prevSkippedUnmatched` records whether the immediately
 * preceding fence was skipped as an unmatched opener whose invalid pair
 * taints this fence. A fence used as the closer of a valid pair is never an
 * unmatched opener, so it never taints the following fence: after a taken
 * pair `(i, j)` the next fence `j + 1` is entered with state `0`. Taint
 * therefore applies only when the preceding fence was left unmatched.
 *
 * Maximizes lexicographically:
 *   1. Total valid non-overlapping matched `$$...$$` pairs
 *   2. Fewest pairs starting at a soft-tainted closer (a `$$` flush after a
 *      protected code block that invalidated its preceding pair)
 *   3. Fewest pairs crossing a non-code blank line (earliest left-to-right tie-break)
 *
 * Hard-tainted closers (same-paragraph `$$\nsee \`$?\`\n$$` or empty `$$\n$$`
 * with zero blank lines, zero block breaks, and zero block code) are excluded
 * as openers only when effectively tainted in the chosen path, and are then
 * added to `rejectedOpenOffsets` so neither flow math nor inline
 * `currencySafeMathText` can pair them with later blocks.
 */
function computeSegmentMatchPlan(
  context: MathPlanContext,
  frames: readonly ContainerFrame[],
  segment: ContainerSegment,
  resume?: SegmentCollectionResume,
): SegmentCollectionResult {
  const source = context.source;
  const protectedRanges = context.ranges;
  const blockRanges = context.blockRanges;
  const consultedFallbackOffsets: Set<number> = resume
    ? (resume.consultedFallbackOffsets as Set<number>)
    : new Set<number>();
  const listItemWidthAt = (offset: number): number | undefined => {
    const live = context.liveListItemState.widths.get(offset);
    if (live !== undefined) return live;
    consultedFallbackOffsets.add(offset);
    return context.listItemWidths.get(offset);
  };

  const fences: FenceLineEntry[] = resume ? resume.fences : [];
  const oldFenceCount = fences.length;
  let writeIndex = 0;
  const staleFenceOffsets: number[] = [];
  let sequenceChanged = false;
  if (resume !== undefined) {
    let lo = 0;
    let hi = fences.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (fences[mid]!.lineIndex < resume.fromLineIndex) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    writeIndex = lo;
  }
  const checkpoints: Map<number, SegmentCollectionCheckpoint> = resume
    ? (resume.checkpoints as Map<number, SegmentCollectionCheckpoint>)
    : new Map<number, SegmentCollectionCheckpoint>();
  const previousFinalAfter = resume?.checkpoints.get(
    segment.endLineIndex,
  )?.after;
  let nonSpaceCount = resume?.state.nonSpaceCount ?? 0;
  let nonCodeBlankCount = resume?.state.nonCodeBlankCount ?? 0;
  let blockBreakCount = resume?.state.blockBreakCount ?? 0;
  let prevLineWasBlank = resume?.state.prevLineWasBlank ?? false;
  let prevLineWasNonCodeNonBlank =
    resume?.state.prevLineWasNonCodeNonBlank ?? false;
  let lastNonCodeBlankOffset = resume?.state.lastNonCodeBlankOffset ?? -1;
  let lastNonCodeBlockBreakOffset =
    resume?.state.lastNonCodeBlockBreakOffset ?? -1;
  let extraFrames: ContainerFrame[] = resume
    ? [...resume.state.extraFrames]
    : [];
  let pendingParentFence: FenceLineEntry | null = resume?.pendingFence ?? null;
  let closedDisplayOnPreviousLine = false;
  let suffixStartNewIndex = -1;
  let oldSuffixStartIndex = -1;
  let resynced = false;

  const snapshotState = (): SegmentCollectionState => ({
    blockBreakCount,
    extraFrames: [...extraFrames],
    extraFramesKey: serializeContainerFrames(extraFrames),
    lastNonCodeBlankOffset,
    lastNonCodeBlockBreakOffset,
    nonCodeBlankCount,
    nonSpaceCount,
    pendingStartOffset: pendingParentFence?.startOffset ?? null,
    prevLineWasBlank,
    prevLineWasNonCodeNonBlank,
  });

  for (
    let lineIndex = resume?.fromLineIndex ?? segment.startLineIndex;
    lineIndex <= segment.endLineIndex;
    lineIndex += 1
  ) {
    const beforeState = snapshotState();
    const previousAfter = resume?.checkpoints.get(lineIndex)?.after;
    let previousFenceAtThisLine: FenceLineEntry | null = null;
    if (resume !== undefined) {
      let lo = writeIndex;
      let hi = oldFenceCount;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (fences[mid]!.lineIndex < lineIndex) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const found = fences[lo];
      previousFenceAtThisLine =
        found !== undefined && found.lineIndex === lineIndex ? found : null;
      if (previousFenceAtThisLine !== null) {
        staleFenceOffsets.push(previousFenceAtThisLine.startOffset);
      }
    }
    const checkpoint: SegmentCollectionCheckpoint = {
      after: beforeState,
      before: beforeState,
    };
    checkpoints.set(lineIndex, checkpoint);
    let producedFence: FenceLineEntry | null = null;
    const sourceLine = context.lines[lineIndex]!;
    const line = source.slice(sourceLine.start, sourceLine.end);

    let parentCursor: LineCursor;
    let parentBlank: boolean;
    let effectiveCursorBase: LineCursor;
    let effectiveExtra: ContainerFrame[];

    if (lineIndex === segment.startLineIndex && segment.startsWithListOpener) {
      const openerMatch = matchListOpenerLine(
        line,
        frames,
        sourceLine.start,
        listItemWidthAt,
      );
      if (!openerMatch.matched) break;
      parentCursor = snapshotCursor(openerMatch.cursor);
      parentBlank = openerMatch.isBlank;
      effectiveExtra = [];
      effectiveCursorBase = snapshotCursor(openerMatch.cursor);
    } else {
      const parentMatch = matchContainerFrames(line, frames);
      if (!parentMatch.matched) break;
      parentCursor = snapshotCursor(parentMatch.cursor);
      parentBlank = parentMatch.isBlank;
      const partial = matchContainerFramesPartial(line, [
        ...frames,
        ...extraFrames,
      ]);
      if (partial.matchedFrameCount < frames.length) break;
      effectiveExtra = extraFrames.slice(
        0,
        partial.matchedFrameCount - frames.length,
      );
      effectiveCursorBase = snapshotCursor(partial.cursor);
    }

    const parentFenceCursor = snapshotCursor(parentCursor);
    const parentFenceIndent = parentBlank
      ? 0
      : consumeWhitespaceCols(line, parentFenceCursor);
    const parentContentStart = parentFenceCursor.idx;
    const parentContentOffset = sourceLine.start + parentContentStart;
    const insideBlockCode = isLineInsideBlockCode(
      sourceLine.start,
      parentContentOffset,
      sourceLine.end,
      parentBlank,
      blockRanges,
    );

    // Round-23/24: a display block that just closed on the previous line
    // puts the parser back in fresh block context, so a candidate list
    // marker starting this line at the same container indentation is
    // confirmed by parsing ONLY this single line in parent-relative
    // context (original visual column, so tabs expand correctly) and
    // cached live BEFORE this line's child discovery.
    if (closedDisplayOnPreviousLine) {
      closedDisplayOnPreviousLine = false;
      if (
        !parentBlank &&
        !insideBlockCode &&
        parentFenceIndent <= 3 &&
        context.confirmListItemWidth !== undefined &&
        /^([-*+]|\d{1,9}[.)])(?:[ \t]|$)/u.test(line.slice(parentContentStart))
      ) {
        const markerOffset = sourceLine.start + parentContentStart;
        if (!context.liveListItemState.widths.has(markerOffset)) {
          const width = context.confirmListItemWidth(
            line.slice(parentContentStart),
            parentFenceCursor.col,
            context.authorKind,
          );
          if (width !== null) {
            context.liveListItemState.recordConfirmedWidth(markerOffset, width);
          }
        }
      }
    }

    // Round-13 P1-1: release a pending parent opener at a hard Markdown
    // block boundary (heading, thematic break, setext underline, or a
    // list/quote after a blank line) before opening child containers on
    // that line. Such a boundary invalidates any later pair for the
    // pending opener in the DP (hasBlockBreak), so following lines such
    // as a real `- $$` list item must not be suppressed as math content.
    if (
      pendingParentFence !== null &&
      !insideBlockCode &&
      !parentBlank &&
      isNonCodeBlockBreakLine(
        line.slice(parentContentStart),
        parentFenceIndent,
        prevLineWasBlank,
        prevLineWasNonCodeNonBlank,
      )
    ) {
      pendingParentFence = null;
    }

    // While a parent-container `$$` opener is pending its matching closer,
    // arithmetic lines such as `- y` are math content, not a new child list
    // container that could steal the parent closing fence (0..3 indent).
    // A real child container opened before any parent opener (Round-11
    // P1-2, `- $$` first) is unaffected because pending is still null then.
    if (
      pendingParentFence === null &&
      !isRemainingBlank(line, effectiveCursorBase)
    ) {
      openChildContainers(
        line,
        effectiveCursorBase,
        effectiveExtra,
        sourceLine.start,
        protectedRanges,
        listItemWidthAt,
      );
    }
    extraFrames = effectiveExtra;

    const effectiveFenceCursor = snapshotCursor(effectiveCursorBase);
    const effectiveBlank = isRemainingBlank(line, effectiveFenceCursor);
    const effectiveFenceIndent = effectiveBlank
      ? 0
      : consumeWhitespaceCols(line, effectiveFenceCursor);
    const effectiveContentStart = effectiveFenceCursor.idx;
    const effectiveContentOffset = sourceLine.start + effectiveContentStart;
    const insideEffectiveBlockCode = isLineInsideBlockCode(
      sourceLine.start,
      effectiveContentOffset,
      sourceLine.end,
      effectiveBlank,
      blockRanges,
    );

    const nonSpaceBefore = nonSpaceCount;
    const nonCodeBlankBefore = nonCodeBlankCount;
    const blockBreakBefore = blockBreakCount;

    let isFenceLine = false;
    if (
      effectiveExtra.length === 0 &&
      !insideEffectiveBlockCode &&
      !effectiveBlank &&
      effectiveFenceIndent <= 3 &&
      line[effectiveContentStart] === "$"
    ) {
      let dollarCount = 0;
      while (
        effectiveContentStart + dollarCount < line.length &&
        line[effectiveContentStart + dollarCount] === "$"
      ) {
        dollarCount += 1;
      }
      if (dollarCount >= 2) {
        let restIdx = effectiveContentStart + dollarCount;
        while (
          restIdx < line.length &&
          (line[restIdx] === " " || line[restIdx] === "\t")
        ) {
          restIdx += 1;
        }
        const rest = line.slice(restIdx);
        const hasMeta = rest.length > 0;
        const validMeta =
          !hasMeta || (!rest.includes("$") && !rest.includes("`"));
        const fenceRangeProtected = hasMeta
          ? rangeIntersectsRanges(
              effectiveContentOffset,
              sourceLine.end,
              protectedRanges,
            )
          : isOffsetInRanges(effectiveContentOffset, protectedRanges);
        if (validMeta && !fenceRangeProtected) {
          isFenceLine = true;
          const fenceEntry: FenceLineEntry = {
            blockBreakAfter: blockBreakBefore,
            blockBreakBefore,
            dollarCount,
            hasMeta,
            lastNonCodeBlankOffset,
            lastNonCodeBlockBreakOffset,
            lineEnd: sourceLine.end,
            lineIndex,
            nonCodeBlankAfter: nonCodeBlankBefore,
            nonCodeBlankBefore,
            nonSpaceAfter: nonSpaceBefore + 1,
            nonSpaceBefore,
            startOffset: effectiveContentOffset,
          };
          fences[writeIndex] = fenceEntry;
          writeIndex += 1;
          producedFence = fenceEntry;
          if (pendingParentFence === null) {
            pendingParentFence = fenceEntry;
          } else if (
            !fenceEntry.hasMeta &&
            fenceEntry.dollarCount >= pendingParentFence.dollarCount
          ) {
            const pending: FenceLineEntry = pendingParentFence;
            const pairHasNonSpace: boolean =
              fenceEntry.nonSpaceBefore - pending.nonSpaceAfter > 0;
            const pairHasBlank: boolean =
              fenceEntry.nonCodeBlankBefore - pending.nonCodeBlankAfter > 0;
            const pairHasBlockBreak: boolean =
              fenceEntry.blockBreakBefore - pending.blockBreakAfter > 0;
            const pairIntersectsProtected: boolean = rangeIntersectsRanges(
              pending.startOffset,
              fenceEntry.lineEnd,
              protectedRanges,
            );
            if (
              pairHasNonSpace &&
              !pairIntersectsProtected &&
              !pairHasBlockBreak
            ) {
              pendingParentFence = null;
              closedDisplayOnPreviousLine = true;
            } else {
              // Round-13 P1-1: a hard-rejected candidate pair (the exact
              // DP hard-taint conditions) clears pending instead of
              // storing the rejected closer as a pending opener.
              let hardRejected = false;
              if (pairIntersectsProtected) {
                const crossedBlockCode: boolean = rangeIntersectsBlockCode(
                  pending.startOffset,
                  fenceEntry.startOffset,
                  blockRanges,
                );
                hardRejected =
                  !pairHasBlockBreak && !pairHasBlank && !crossedBlockCode;
              } else if (
                !pairHasNonSpace &&
                !pairHasBlockBreak &&
                !pairHasBlank
              ) {
                hardRejected = true;
              }
              pendingParentFence = hardRejected ? null : fenceEntry;
            }
          } else {
            pendingParentFence = fenceEntry;
          }
        }
      }
    }

    if (
      !isFenceLine &&
      effectiveExtra.length === 0 &&
      !insideEffectiveBlockCode &&
      !effectiveBlank &&
      effectiveFenceIndent <= 3 &&
      line[effectiveContentStart] === "$"
    ) {
      let singleDollarCount = 0;
      while (line[effectiveContentStart + singleDollarCount] === "$") {
        singleDollarCount += 1;
      }
      if (singleDollarCount === 2) {
        const afterOpen = effectiveContentStart + 2;
        let singleCloseIndex = -1;
        for (let scan = afterOpen; scan + 1 < line.length; scan += 1) {
          if (line[scan] === "$" && line[scan + 1] === "$") {
            singleCloseIndex = scan;
            break;
          }
        }
        if (
          singleCloseIndex > afterOpen &&
          line.slice(afterOpen, singleCloseIndex).trim().length > 0 &&
          /^[ \t]*$/.test(line.slice(singleCloseIndex + 2)) &&
          !rangeIntersectsRanges(
            effectiveContentOffset,
            sourceLine.end,
            protectedRanges,
          )
        ) {
          closedDisplayOnPreviousLine = true;
        }
      }
    }

    if (!parentBlank) {
      nonSpaceCount += 1;
    }

    if (!insideBlockCode) {
      if (parentBlank) {
        nonCodeBlankCount += 1;
        lastNonCodeBlankOffset = sourceLine.start;
        prevLineWasBlank = true;
        prevLineWasNonCodeNonBlank = false;
      } else {
        if (!isFenceLine) {
          const rest = line.slice(parentContentStart);
          if (
            isNonCodeBlockBreakLine(
              rest,
              parentFenceIndent,
              prevLineWasBlank,
              prevLineWasNonCodeNonBlank,
            )
          ) {
            blockBreakCount += 1;
            lastNonCodeBlockBreakOffset = sourceLine.start;
          }
        }
        prevLineWasBlank = false;
        prevLineWasNonCodeNonBlank = true;
      }
    } else {
      prevLineWasBlank = false;
      prevLineWasNonCodeNonBlank = false;
    }

    checkpoint.after = snapshotState();
    if (resume !== undefined) {
      const fenceUnchanged = fenceEntriesEqual(
        producedFence,
        previousFenceAtThisLine,
      );
      if (!fenceUnchanged) sequenceChanged = true;
      if (
        previousAfter !== undefined &&
        segmentCollectionStatesEqual(checkpoint.after, previousAfter) &&
        fenceUnchanged
      ) {
        resynced = true;
        let lo = writeIndex;
        let hi = oldFenceCount;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (fences[mid]!.lineIndex <= lineIndex) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        if (lo < oldFenceCount) {
          oldSuffixStartIndex = lo;
          suffixStartNewIndex = writeIndex;
          fences.copyWithin(writeIndex, lo, oldFenceCount);
          fences.length = writeIndex + (oldFenceCount - lo);
        } else {
          fences.length = writeIndex;
        }
        break;
      }
    }
  }

  if (resume !== undefined && !resynced) {
    for (
      let fenceIndex = writeIndex;
      fenceIndex < oldFenceCount;
      fenceIndex += 1
    ) {
      staleFenceOffsets.push(fences[fenceIndex]!.startOffset);
    }
    fences.length = writeIndex;
  }

  if (resume !== undefined) {
    const sequenceUnchanged =
      !sequenceChanged && fences.length === oldFenceCount;
    const finalStateUnchanged =
      resynced ||
      (previousFinalAfter !== undefined &&
        segmentCollectionStatesEqual(snapshotState(), previousFinalAfter));
    if (sequenceUnchanged && finalStateUnchanged) {
      return {
        checkpoints,
        consultedFallbackOffsets,
        dynamics: resume.dynamics,
        fences,
        plan: resume.plan,
      };
    }
  }

  const n = fences.length;
  const nextCloseIdx = new Int32Array(n).fill(-1);
  const pairValid = new Uint8Array(n);
  const pairHasBlank = new Uint8Array(n);
  const taintKindForOpener = new Uint8Array(n);
  const taintKindFromPrev = new Uint8Array(n);

  if (n > 0) {
    const eligibleDollarCounts = [
      ...new Set(
        fences
          .filter((fence) => !fence.hasMeta)
          .map((fence) => fence.dollarCount),
      ),
    ].sort((a, b) => a - b);
    if (eligibleDollarCounts.length > 0) {
      const eligiblePosByDollar = new Map<number, number>();
      eligibleDollarCounts.forEach((dollarCount, pos) => {
        eligiblePosByDollar.set(dollarCount, pos);
      });
      let segSize = 1;
      while (segSize < eligibleDollarCounts.length) segSize *= 2;
      const segTree = new Int32Array(segSize * 2).fill(n);
      const segUpdate = (position: number, value: number): void => {
        let node = position + segSize;
        segTree[node] = value;
        for (node >>= 1; node >= 1; node >>= 1) {
          segTree[node] = Math.min(segTree[node * 2]!, segTree[node * 2 + 1]!);
          if (node === 1) break;
        }
      };
      const segQuerySuffix = (from: number): number => {
        let left = from + segSize;
        let right = segSize + eligibleDollarCounts.length;
        let result = n;
        while (left < right) {
          if (left % 2 === 1) {
            result = Math.min(result, segTree[left]!);
            left += 1;
          }
          if (right % 2 === 1) {
            right -= 1;
            result = Math.min(result, segTree[right]!);
          }
          left >>= 1;
          right >>= 1;
        }
        return result;
      };
      for (let i = n - 1; i >= 0; i -= 1) {
        const open = fences[i]!;
        let lo = 0;
        let hi = eligibleDollarCounts.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (eligibleDollarCounts[mid]! < open.dollarCount) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        if (lo < eligibleDollarCounts.length) {
          const candidate = segQuerySuffix(lo);
          if (candidate < n) nextCloseIdx[i] = candidate;
        }
        if (!open.hasMeta) {
          const pos = eligiblePosByDollar.get(open.dollarCount);
          if (pos !== undefined) segUpdate(pos, i);
        }
      }
    }
  }

  const classifyEnd =
    resume !== undefined && suffixStartNewIndex >= 0 && oldSuffixStartIndex >= 0
      ? suffixStartNewIndex
      : n;
  if (
    resume !== undefined &&
    suffixStartNewIndex >= 0 &&
    oldSuffixStartIndex >= 0
  ) {
    const dyn = resume.dynamics;
    pairValid.set(
      dyn.pairValid.subarray(oldSuffixStartIndex),
      suffixStartNewIndex,
    );
    pairHasBlank.set(
      dyn.pairHasBlank.subarray(oldSuffixStartIndex),
      suffixStartNewIndex,
    );
    taintKindForOpener.set(
      dyn.taintKindForOpener.subarray(oldSuffixStartIndex),
      suffixStartNewIndex,
    );
    taintKindFromPrev.set(
      dyn.taintKindFromPrev.subarray(oldSuffixStartIndex),
      suffixStartNewIndex,
    );
  }
  for (let i = 0; i < classifyEnd; i += 1) {
    const closeIdx = nextCloseIdx[i]!;
    if (closeIdx === -1) continue;
    const open = fences[i]!;
    const close = fences[closeIdx]!;
    const hasNonSpace = close.nonSpaceBefore - open.nonSpaceAfter > 0;
    const hasBlank = close.nonCodeBlankBefore - open.nonCodeBlankAfter > 0;
    const hasBlockBreak = close.blockBreakBefore - open.blockBreakAfter > 0;
    const intersectsCode = rangeIntersectsRanges(
      open.startOffset,
      close.lineEnd,
      protectedRanges,
    );

    if (hasNonSpace && !intersectsCode && !hasBlockBreak) {
      pairValid[i] = 1;
      pairHasBlank[i] = hasBlank ? 1 : 0;
      continue;
    }

    if (intersectsCode) {
      const crossedBlockCode = rangeIntersectsBlockCode(
        open.startOffset,
        close.startOffset,
        blockRanges,
      );
      if (!hasBlockBreak && !hasBlank && !crossedBlockCode) {
        taintKindForOpener[i] = 1;
      } else {
        const lastCodeEnd = lastIntersectedSortedRangeEnd(
          open.startOffset,
          close.lineEnd,
          protectedRanges,
        );
        const separatedAfterCode =
          close.lastNonCodeBlankOffset >= lastCodeEnd ||
          close.lastNonCodeBlockBreakOffset >= lastCodeEnd;
        if (!separatedAfterCode) {
          taintKindForOpener[i] = 2;
        }
      }
    } else if (!hasNonSpace && !hasBlockBreak && !hasBlank) {
      taintKindForOpener[i] = 1;
    }

    if (taintKindForOpener[i] !== 0 && closeIdx === i + 1) {
      taintKindFromPrev[closeIdx] = taintKindForOpener[i]!;
    }
  }

  const dpStride = 2;
  const dpCount = new Int32Array((n + 1) * dpStride);
  const dpTainted = new Int32Array((n + 1) * dpStride);
  const dpBlanks = new Int32Array((n + 1) * dpStride);
  const dpTake = new Uint8Array(n * dpStride);

  const dpStartIndex =
    resume !== undefined && suffixStartNewIndex >= 0 && oldSuffixStartIndex >= 0
      ? suffixStartNewIndex
      : n;
  if (
    resume !== undefined &&
    suffixStartNewIndex >= 0 &&
    oldSuffixStartIndex >= 0
  ) {
    const dyn = resume.dynamics;
    dpCount.set(
      dyn.dpCount.subarray(oldSuffixStartIndex * dpStride),
      suffixStartNewIndex * dpStride,
    );
    dpTainted.set(
      dyn.dpTainted.subarray(oldSuffixStartIndex * dpStride),
      suffixStartNewIndex * dpStride,
    );
    dpBlanks.set(
      dyn.dpBlanks.subarray(oldSuffixStartIndex * dpStride),
      suffixStartNewIndex * dpStride,
    );
    dpTake.set(
      dyn.dpTake.subarray(oldSuffixStartIndex * dpStride),
      suffixStartNewIndex * dpStride,
    );
  }

  for (let i = Math.min(dpStartIndex, n) - 1; i >= 0; i -= 1) {
    for (let flag = 0; flag <= 1; flag += 1) {
      const effectiveKind = flag === 1 ? taintKindFromPrev[i]! : 0;
      const skipNextFlag =
        effectiveKind === 0 &&
        taintKindForOpener[i] !== 0 &&
        nextCloseIdx[i] === i + 1
          ? 1
          : 0;
      let bestCount = dpCount[(i + 1) * dpStride + skipNextFlag]!;
      let bestTainted = dpTainted[(i + 1) * dpStride + skipNextFlag]!;
      let bestBlanks = dpBlanks[(i + 1) * dpStride + skipNextFlag]!;
      let bestTake = false;

      if (pairValid[i] === 1 && effectiveKind !== 1) {
        const j = nextCloseIdx[i]!;
        const candCount = dpCount[(j + 1) * dpStride]! + 1;
        const candTainted =
          dpTainted[(j + 1) * dpStride]! + (effectiveKind === 2 ? 1 : 0);
        const candBlanks = dpBlanks[(j + 1) * dpStride]! + pairHasBlank[i]!;
        const takeBetterOrEqual =
          candCount > bestCount ||
          (candCount === bestCount &&
            (candTainted < bestTainted ||
              (candTainted === bestTainted &&
                (candBlanks < bestBlanks || candBlanks === bestBlanks))));
        if (takeBetterOrEqual) {
          bestCount = candCount;
          bestTainted = candTainted;
          bestBlanks = candBlanks;
          bestTake = true;
        }
      }

      dpCount[i * dpStride + flag] = bestCount;
      dpTainted[i * dpStride + flag] = bestTainted;
      dpBlanks[i * dpStride + flag] = bestBlanks;
      dpTake[i * dpStride + flag] = bestTake ? 1 : 0;
    }
  }

  const matchedOpenToClose =
    resume?.plan.matchedOpenToClose ?? new Map<number, number>();
  const rejectedOpenOffsets =
    resume?.plan.rejectedOpenOffsets ?? new Set<number>();
  if (resume !== undefined) {
    for (const staleOffset of staleFenceOffsets) {
      matchedOpenToClose.delete(staleOffset);
      rejectedOpenOffsets.delete(staleOffset);
    }
  }
  let idx = 0;
  let incomingFlag = 0;
  while (idx < n) {
    if (dpTake[idx * dpStride + incomingFlag] === 1) {
      const j = nextCloseIdx[idx]!;
      const openStartOffset = fences[idx]!.startOffset;
      const closeStartOffset = fences[j]!.startOffset;
      if (matchedOpenToClose.get(openStartOffset) !== closeStartOffset) {
        matchedOpenToClose.set(openStartOffset, closeStartOffset);
      }
      idx = j + 1;
      incomingFlag = 0;
    } else {
      const effectiveKind = incomingFlag === 1 ? taintKindFromPrev[idx]! : 0;
      if (effectiveKind !== 0) {
        rejectedOpenOffsets.add(fences[idx]!.startOffset);
      }
      incomingFlag =
        effectiveKind === 0 &&
        taintKindForOpener[idx] !== 0 &&
        nextCloseIdx[idx] === idx + 1
          ? 1
          : 0;
      idx += 1;
    }
  }

  return {
    checkpoints,
    consultedFallbackOffsets,
    dynamics: {
      dpBlanks,
      dpCount,
      dpTake,
      dpTainted,
      nextCloseIdx,
      pairHasBlank,
      pairValid,
      taintKindForOpener,
      taintKindFromPrev,
    },
    fences,
    plan: { matchedOpenToClose, rejectedOpenOffsets },
  };
}

function advanceForwardLineFrames(
  context: MathPlanContext,
  targetLineIndex: number,
  isLazyLine: (lineIndex: number) => boolean,
): readonly ContainerFrame[] | undefined {
  while (
    context.forwardScanLineCount <= targetLineIndex &&
    context.forwardScanLineCount < context.lines.length
  ) {
    const lineIndex = context.forwardScanLineCount;
    const sourceLine = context.lines[lineIndex]!;
    const line = context.source.slice(sourceLine.start, sourceLine.end);
    if (isLazyLine(lineIndex)) {
      context.forwardFramesByLineStart.set(sourceLine.start, [
        ...context.forwardActiveFrames,
      ]);
      context.forwardScanLineCount += 1;
      continue;
    }
    const partial = matchContainerFramesPartial(
      line,
      context.forwardActiveFrames,
    );
    const effectiveFrames = context.forwardActiveFrames.slice(
      0,
      partial.matchedFrameCount,
    );
    if (!context.confirmedMathLines.has(lineIndex)) {
      const effectiveCursor = snapshotCursor(partial.cursor);
      if (!isRemainingBlank(line, effectiveCursor)) {
        openChildContainers(
          line,
          effectiveCursor,
          effectiveFrames,
          sourceLine.start,
          context.ranges,
          (offset) => context.liveListItemState.widths.get(offset),
        );
      }
    }
    context.forwardActiveFrames = effectiveFrames;
    context.forwardFramesByLineStart.set(sourceLine.start, [
      ...effectiveFrames,
    ]);
    context.forwardScanLineCount += 1;
  }
  const targetLine = context.lines[targetLineIndex];
  return targetLine === undefined
    ? undefined
    : context.forwardFramesByLineStart.get(targetLine.start);
}

function recordConfirmedMathSpan(
  context: MathPlanContext,
  startLineIndex: number,
  endLineIndex: number,
): void {
  // Skip child discovery on content/closer lines only: the opener line's
  // own container markers must still establish the active frames.
  for (
    let lineIndex = startLineIndex + 1;
    lineIndex <= endLineIndex;
    lineIndex += 1
  ) {
    context.confirmedMathLines.add(lineIndex);
  }
}

/**
 * Resolves the exact DP-matched closing `$$` offset for a `multilineMathFlow`
 * opener at `openStartOffset`, returning `null` if the opener is not part of
 * the optimal non-overlapping valid math matching for its container segment.
 * Segment plans are computed once per parse and cached in `context`.
 */
function resolveMatchedClosingMathFence(
  source: string,
  openStartOffset: number,
  initialSize: number,
  protectedRanges: readonly SourceRange[],
  rejectedFenceOffsets: Set<number>,
  context: MathPlanContext,
  isLazyLine: (lineIndex: number) => boolean,
  openLineIndex: number,
): number | null {
  if (!source) return -1;
  void protectedRanges;
  const changedOffsets = context.liveListItemState.collect();
  if (changedOffsets.length > 0) {
    for (const offset of changedOffsets) {
      const entries = context.planEntriesByFallbackOffset.get(offset);
      if (entries === undefined) continue;
      const changedLineIndex = findLineIndexForOffset(context.lines, offset);
      for (const entry of entries) {
        if (
          entry.dirtyFromLineIndex === null ||
          changedLineIndex < entry.dirtyFromLineIndex
        ) {
          entry.dirtyFromLineIndex = changedLineIndex;
        }
      }
    }
  }
  const parsedPrefix = parseOpeningContainerPrefix(
    source,
    openStartOffset,
    initialSize,
    context.liveListItemState.widths,
  );
  const openBounds = findLineBounds(source, openStartOffset);
  const openLineStart = openBounds.lineStart;
  let frames: readonly ContainerFrame[] = parsedPrefix.frames;

  // Round-15: on continuation lines such as `  > $$` inside `- > $$`,
  // leading spaces before `>` may be the active list width plus 0..3
  // optional blockquote indent. The cached forward pass records the
  // actual active container frames for every line (only real list/quote
  // containers opened by earlier lines), so the canonical frames for
  // this line are a single O(1) map lookup with zero lookback.
  if (parsedPrefix.blockquoteSpaces.some((record) => record.spaces >= 1)) {
    const candidate = advanceForwardLineFrames(
      context,
      openLineIndex,
      isLazyLine,
    );
    if (
      candidate !== undefined &&
      serializeContainerFrames(candidate) !== serializeContainerFrames(frames)
    ) {
      const openLine = source.slice(openLineStart, openBounds.lineEnd);
      if (
        (matchContainerFrames(openLine, candidate).matched ||
          matchListOpenerLine(
            openLine,
            candidate,
            openLineStart,
            (offset) =>
              context.liveListItemState.widths.get(offset) ??
              context.listItemWidths.get(offset),
          ).matched) &&
        buildSegmentsForFrames(context, candidate).segmentIndexByLineStart.has(
          openLineStart,
        )
      ) {
        frames = candidate;
      }
    }
  }

  const built = buildSegmentsForFrames(context, frames);
  const segmentIndex = built.segmentIndexByLineStart.get(openLineStart);
  let segment: ContainerSegment;
  if (segmentIndex !== undefined) {
    segment = built.segments[segmentIndex]!;
  } else {
    const lineIndex = openLineIndex;
    const sourceLine = context.lines[lineIndex]!;
    const lineText = source.slice(sourceLine.start, sourceLine.end);
    segment = {
      endLineIndex: lineIndex,
      startLineIndex: lineIndex,
      startsWithListOpener: !matchContainerFrames(lineText, frames).matched,
    };
  }
  const planKey = `${serializeContainerFrames(frames)}|${segment.startLineIndex}|${segment.endLineIndex}|${segment.startsWithListOpener ? "1" : "0"}`;
  const cachedEntry = context.plansBySegment.get(planKey);
  let entry: SegmentPlanCacheEntry;
  if (cachedEntry !== undefined && cachedEntry.dirtyFromLineIndex === null) {
    entry = cachedEntry;
  } else if (cachedEntry !== undefined) {
    const fromLineIndex = cachedEntry.dirtyFromLineIndex!;
    const checkpoint = cachedEntry.checkpoints.get(fromLineIndex);
    const pendingFence =
      checkpoint === undefined || checkpoint.before.pendingStartOffset === null
        ? null
        : (cachedEntry.fences.find(
            (fence) =>
              fence.lineIndex < fromLineIndex &&
              fence.startOffset === checkpoint.before.pendingStartOffset,
          ) ?? null);
    const result =
      checkpoint === undefined
        ? computeSegmentMatchPlan(context, frames, segment)
        : computeSegmentMatchPlan(context, frames, segment, {
            allFences: cachedEntry.fences,
            checkpoints: cachedEntry.checkpoints,
            consultedFallbackOffsets: cachedEntry.consultedFallbackOffsets,
            dynamics: cachedEntry.dynamics,
            fences: cachedEntry.fences,
            fromLineIndex,
            pendingFence,
            plan: cachedEntry.plan,
            state: checkpoint.before,
          });
    const previousPlan = cachedEntry.plan;
    cachedEntry.checkpoints = result.checkpoints;
    cachedEntry.consultedFallbackOffsets = result.consultedFallbackOffsets;
    cachedEntry.dirtyFromLineIndex = null;
    cachedEntry.dynamics = result.dynamics;
    cachedEntry.fences = result.fences;
    cachedEntry.plan = result.plan;
    entry = cachedEntry;
    indexPlanEntry(context, entry);
    if (context.mergedPlans.delete(previousPlan)) {
      for (const rejectedOffset of previousPlan.rejectedOpenOffsets) {
        if (!entry.plan.rejectedOpenOffsets.has(rejectedOffset)) {
          context.mergedRejectedOffsets.delete(rejectedOffset);
          rejectedFenceOffsets.delete(rejectedOffset);
        }
      }
    }
  } else {
    const result = computeSegmentMatchPlan(context, frames, segment);
    entry = {
      checkpoints: result.checkpoints,
      consultedFallbackOffsets: result.consultedFallbackOffsets,
      dirtyFromLineIndex: null,
      dynamics: result.dynamics,
      fences: result.fences,
      indexedConsultedOffsets: new Set<number>(),
      plan: result.plan,
    };
    context.plansBySegment.set(planKey, entry);
    indexPlanEntry(context, entry);
  }
  const plan = entry.plan;
  if (context.mergedRejectedSet !== rejectedFenceOffsets) {
    context.mergedRejectedSet = rejectedFenceOffsets;
    context.mergedPlans = new Set<ContainerMatchPlan>();
    context.mergedRejectedOffsets = new Set<number>();
  } else if (rejectedFenceOffsets.size < context.mergedRejectedOffsets.size) {
    context.mergedPlans = new Set<ContainerMatchPlan>();
    context.mergedRejectedOffsets = new Set<number>();
  }
  if (!context.mergedPlans.has(plan)) {
    for (const rejectedOffset of plan.rejectedOpenOffsets) {
      rejectedFenceOffsets.add(rejectedOffset);
      context.mergedRejectedOffsets.add(rejectedOffset);
    }
    context.mergedPlans.add(plan);
  }
  return plan.matchedOpenToClose.get(openStartOffset) ?? null;
}

const MATH_TEXT_DATA_TOKEN = "mathTextData" as Token["type"];
const MATH_TEXT_PADDING_TOKEN = "mathTextPadding" as Token["type"];

function isAsciiAlnum(code: Code): boolean {
  if (typeof code !== "number") return false;
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isForbiddenAfterSingleClose(code: Code): boolean {
  return code === 36 || code === 95 || isAsciiAlnum(code);
}

function isPrimeHostCode(code: Code): boolean {
  return (
    isAsciiAlnum(code) ||
    code === 41 || // )
    code === 93 || // ]
    code === 125 || // }
    code === 39 // '
  );
}

function isOpeningQuoteBeforeDollar(
  prevCode: Code,
  prevPrevCode: Code,
): boolean {
  if (prevCode === 34) return true; // `"`
  if (prevCode === 39) return !isPrimeHostCode(prevPrevCode); // `'` not Lagrange prime like `$f'$?`
  return false;
}

function isShellParamStarter(code: Code): boolean {
  if (typeof code !== "number") return false;
  // Shell parameter / variable starters after `$`: `?`, `!`, `#`, `*`, `@`, `$`, `_`, `-`, `{`, `(`, `0-9`, `A-Z`
  return (
    code === 45 ||
    code === 63 ||
    code === 33 ||
    code === 35 ||
    code === 42 ||
    code === 64 ||
    code === 36 ||
    code === 95 ||
    code === 123 ||
    code === 40 ||
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90)
  );
}

export function isOffsetInRanges(
  offset: number,
  ranges: readonly SourceRange[],
): boolean {
  if (ranges.length === 0) return false;
  const idx = upperBoundRangeStart(ranges, offset) - 1;
  return idx >= 0 && offset < ranges[idx]!.end;
}

export function rangeIntersectsRanges(
  start: number,
  end: number,
  ranges: readonly SourceRange[],
): boolean {
  return intersectsSortedRanges(start, end, ranges);
}

function consumeSpaces(
  effects: Effects,
  next: State,
  tokenType: Token["type"],
  maxCount?: number,
): State {
  let count = 0;

  return start;

  function start(code: Code): State | undefined {
    if (markdownSpace(code) && (maxCount === undefined || count < maxCount)) {
      effects.enter(tokenType);
      return more(code);
    }
    return next(code);
  }

  function more(code: Code): State | undefined {
    if (markdownSpace(code) && (maxCount === undefined || count < maxCount)) {
      effects.consume(code);
      count += 1;
      return more;
    }
    effects.exit(tokenType);
    return next(code);
  }
}

/**
 * Creates a partial CommonMark §6.1 inline code-span lookahead probe.
 * - `stopAtLineEnding: false` (text tokenizers): scans across line endings up
 *   to the end of the leaf block (`code === null`).
 * - `stopAtLineEnding: true` (single-line flow tokenizer): stays strictly
 *   within the current line so container stream boundaries are never crossed.
 */
function createCodeSpanProbe(stopAtLineEnding: boolean): Construct {
  return {
    partial: true,
    tokenize(effects, ok, nok) {
      let openTicks = 0;
      let closeTicks = 0;

      return start;

      function start(code: Code): State | undefined {
        if (code !== 96) {
          return nok(code);
        }
        effects.enter("data");
        return openSequence(code);
      }

      function openSequence(code: Code): State | undefined {
        if (code === 96) {
          effects.consume(code);
          openTicks += 1;
          return openSequence;
        }
        effects.exit("data");
        return between(code);
      }

      function between(code: Code): State | undefined {
        if (code === null) {
          return nok(code);
        }
        if (markdownLineEnding(code)) {
          if (stopAtLineEnding) {
            return nok(code);
          }
          effects.enter("lineEnding");
          effects.consume(code);
          effects.exit("lineEnding");
          return between;
        }
        if (code === 96) {
          closeTicks = 0;
          effects.enter("data");
          return closeSequence(code);
        }
        effects.enter("data");
        return scanData(code);
      }

      function scanData(code: Code): State | undefined {
        if (code === null || code === 96 || markdownLineEnding(code)) {
          effects.exit("data");
          return between(code);
        }
        effects.consume(code);
        return scanData;
      }

      function closeSequence(code: Code): State | undefined {
        if (code === 96) {
          effects.consume(code);
          closeTicks += 1;
          return closeSequence;
        }
        effects.exit("data");
        if (closeTicks === openTicks) {
          return ok(code);
        }
        return between(code);
      }
    },
  };
}

const textCodeSpanProbe = createCodeSpanProbe(false);
const sameLineCodeSpanProbe = createCodeSpanProbe(true);

const nonLazyContinuation: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    return start;

    function start(code: Code): State | undefined {
      if (code === null) {
        return nok(code);
      }
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return lineStart;
    }

    function lineStart(code: Code): State | undefined {
      return self.parser.lazy[self.now().line] ? nok(code) : ok(code);
    }
  },
};

/**
 * Matches standalone single-line display math (`$$...$$[ \t]*(eol|eof)`)
 * directly in micromark's flow (block) lexer:
 * - Uses `markdownSpace` so spaces AND micromark-preprocessed tabs (`-1`/`-2`)
 *   are recognized cleanly (e.g. `Intro\n$$x$$\t\n    echo "$HOME" && echo "$?"`).
 * - Can interrupt ordinary paragraphs so subsequent 4-space indented code stays
 *   a native `<pre><code>` block with Copy button, while strictly refusing to
 *   start inside or intersect any pre-extracted CommonMark `code`/`inlineCode`
 *   range (protecting ``> Type ``echo\n> $$ && echo $$\n> ok`` `` and
 *   ``$$ see `$?` $$``).
 */
export function singleLineMathFlow(
  protectedRangesRef: ProtectedCodeRangesRef,
): Construct {
  const tokenize: Tokenizer = function tokenizeSingleLineMathFlow(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    const openStartOffset = self.now().offset;
    let openCount = 0;
    let hasContent = false;
    let sawDoubleDollarMidLine = false;

    const closingFenceOnly: Construct = {
      partial: true,
      tokenize: tokenizeClosingFenceOnly,
    };

    const trailingSpaceAndClose: Construct = {
      partial: true,
      tokenize: tokenizeTrailingSpaceAndClose,
    };

    return start;

    function start(code: Code): State | undefined {
      if (isOffsetInRanges(openStartOffset, protectedRangesRef.current)) {
        return nok(code);
      }
      effects.enter("mathFlow" as Token["type"]);
      effects.enter("mathFlowFence" as Token["type"]);
      effects.enter("mathFlowFenceSequence" as Token["type"]);
      return sequenceOpen(code);
    }

    function sequenceOpen(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        openCount += 1;
        return sequenceOpen;
      }
      if (openCount !== 2) {
        return nok(code);
      }
      effects.exit("mathFlowFenceSequence" as Token["type"]);
      effects.exit("mathFlowFence" as Token["type"]);
      return consumeSpaces(effects, contentLoop, "whitespace")(code);
    }

    function contentLoop(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      if (code === 96) {
        return effects.check(
          sameLineCodeSpanProbe,
          nok,
          consumeUnmatchedBackticks,
        )(code);
      }
      if (markdownSpace(code)) {
        if (hasContent) {
          return effects.attempt(
            trailingSpaceAndClose,
            after,
            afterFailedSpaceClose,
          )(code);
        }
        return consumeSpaces(effects, contentLoop, "whitespace")(code);
      }
      if (code === 36) {
        return effects.attempt(
          closingFenceOnly,
          after,
          afterFailedDollarClose,
        )(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return contentData(code);
    }

    function consumeUnmatchedBackticks(code: Code): State | undefined {
      effects.enter("mathFlowValue" as Token["type"]);
      return consumeUnmatchedBackticksMore(code);
    }

    function consumeUnmatchedBackticksMore(code: Code): State | undefined {
      if (code === 96) {
        effects.consume(code);
        hasContent = true;
        return consumeUnmatchedBackticksMore;
      }
      return contentData(code);
    }

    function contentData(code: Code): State | undefined {
      if (
        code === null ||
        code === 36 ||
        code === 96 ||
        markdownSpace(code) ||
        markdownLineEnding(code)
      ) {
        effects.exit("mathFlowValue" as Token["type"]);
        return contentLoop(code);
      }
      if (code === 92) {
        effects.consume(code);
        hasContent = true;
        return contentEscaped;
      }
      effects.consume(code);
      hasContent = true;
      return contentData;
    }

    function contentEscaped(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      effects.consume(code);
      hasContent = true;
      return contentData;
    }

    function afterFailedSpaceClose(code: Code): State | undefined {
      if (sawDoubleDollarMidLine) {
        return nok(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return consumeInternalSpace(code);
    }

    function consumeInternalSpace(code: Code): State | undefined {
      if (markdownSpace(code)) {
        effects.consume(code);
        return consumeInternalSpace;
      }
      return contentData(code);
    }

    function afterFailedDollarClose(code: Code): State | undefined {
      if (sawDoubleDollarMidLine) {
        return nok(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return consumeNonClosingDollars(code);
    }

    function consumeNonClosingDollars(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        hasContent = true;
        return consumeNonClosingDollars;
      }
      return contentData(code);
    }

    function after(code: Code): State | undefined {
      if (
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        )
      ) {
        return nok(code);
      }
      effects.exit("mathFlow" as Token["type"]);
      return ok(code);
    }

    function tokenizeTrailingSpaceAndClose(
      subEffects: Effects,
      subOk: State,
      subNok: State,
    ): State {
      sawDoubleDollarMidLine = false;
      return spaceStart;

      function spaceStart(code: Code): State | undefined {
        if (!markdownSpace(code)) {
          return subNok(code);
        }
        return consumeSpaces(subEffects, afterSpace, "whitespace")(code);
      }

      function afterSpace(code: Code): State | undefined {
        if (code !== 36) {
          return subNok(code);
        }
        return tokenizeClosingFenceOnly(subEffects, subOk, subNok)(code);
      }
    }

    function tokenizeClosingFenceOnly(
      subEffects: Effects,
      subOk: State,
      subNok: State,
    ): State {
      let closeSize = 0;
      sawDoubleDollarMidLine = false;
      return fenceStart;

      function fenceStart(code: Code): State | undefined {
        if (code !== 36) {
          return subNok(code);
        }
        subEffects.enter("mathFlowFence" as Token["type"]);
        subEffects.enter("mathFlowFenceSequence" as Token["type"]);
        return fenceSeq(code);
      }

      function fenceSeq(code: Code): State | undefined {
        if (code === 36) {
          subEffects.consume(code);
          closeSize += 1;
          return fenceSeq;
        }
        if (closeSize !== 2) {
          return subNok(code);
        }
        if (!hasContent) {
          sawDoubleDollarMidLine = true;
          return subNok(code);
        }
        subEffects.exit("mathFlowFenceSequence" as Token["type"]);
        return consumeSpaces(subEffects, checkEnd, "whitespace")(code);
      }

      function checkEnd(code: Code): State | undefined {
        if (code === null || markdownLineEnding(code)) {
          subEffects.exit("mathFlowFence" as Token["type"]);
          return subOk(code);
        }
        // Unescaped `$$` closed before trailing non-whitespace (e.g. `$$a$$ and $$b$$`
        // or lazy continuation `$$ && echo $$``): abort flow math so inline parsing runs.
        sawDoubleDollarMidLine = true;
        return subNok(code);
      }
    }
  };

  return {
    concrete: true,
    name: "mathFlow",
    tokenize,
  };
}

/**
 * Fenced multiline display math (`$$\n...\n$$`):
 * - Strictly refuses to open inside any pre-extracted CommonMark `code` /
 *   `inlineCode` range (protecting ``> Type ``echo\n> $$\n> ok`` ``).
 * - Strictly requires a matching same-container non-lazy closing `$$` fence
 *   outside protected code ranges (even during `self.interrupt === true`) so
 *   unclosed `$$` never truncates code spans or swallows subsequent fenced code
 *   blocks.
 */
export function multilineMathFlow(
  protectedRangesRef: ProtectedCodeRangesRef,
  liveListItemState: LiveListItemState,
): Construct {
  let cachedSource = "";
  let cachedRanges: readonly SourceRange[] | null = null;
  let planContext: MathPlanContext | null = null;

  const tokenize: Tokenizer = function tokenizeMultilineMathFlow(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    const openStartOffset = self.now().offset;
    const openLineIndex = self.now().line - 1;
    const tail = self.events[self.events.length - 1];
    const initialSize =
      tail && tail[1].type === "linePrefix"
        ? tail[2].sliceSerialize(tail[1], true).length
        : 0;
    let sizeOpen = 0;
    let closedByFence = false;
    let hasNonSpaceContent = false;
    let matchedCloseOffset: number | null = null;

    if (
      protectedRangesRef.source !== cachedSource ||
      protectedRangesRef.current !== cachedRanges
    ) {
      cachedSource = protectedRangesRef.source;
      cachedRanges = protectedRangesRef.current;
      planContext = null;
    }

    return start;

    function start(code: Code): State | undefined {
      if (
        isOffsetInRanges(openStartOffset, protectedRangesRef.current) ||
        protectedRangesRef.rejectedFenceOffsets.has(openStartOffset)
      ) {
        return nok(code);
      }
      effects.enter("mathFlow" as Token["type"]);
      effects.enter("mathFlowFence" as Token["type"]);
      effects.enter("mathFlowFenceSequence" as Token["type"]);
      return sequenceOpen(code);
    }

    function sequenceOpen(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        sizeOpen += 1;
        return sequenceOpen;
      }
      if (sizeOpen < 2) {
        return nok(code);
      }
      effects.exit("mathFlowFenceSequence" as Token["type"]);
      return consumeSpaces(effects, metaBefore, "whitespace")(code);
    }

    function metaBefore(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return metaAfter(code);
      }
      effects.enter("mathFlowFenceMeta" as Token["type"]);
      effects.enter("chunkString", { contentType: "string" });
      return meta(code);
    }

    function meta(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        effects.exit("chunkString");
        effects.exit("mathFlowFenceMeta" as Token["type"]);
        return metaAfter(code);
      }
      if (code === 36 || code === 96) {
        return nok(code);
      }
      effects.consume(code);
      return meta;
    }

    function metaAfter(code: Code): State | undefined {
      if (
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        )
      ) {
        return nok(code);
      }
      if (
        planContext === null ||
        planContext.source !== protectedRangesRef.source ||
        planContext.ranges !== protectedRangesRef.current ||
        planContext.listItemWidths !== protectedRangesRef.listItemWidths
      ) {
        planContext = createMathPlanContext(
          protectedRangesRef.source,
          protectedRangesRef.current,
          protectedRangesRef.listItemWidths,
          liveListItemState,
          protectedRangesRef.authorKind ?? "agent",
          protectedRangesRef.confirmListItemWidth,
        );
        cachedSource = protectedRangesRef.source;
        cachedRanges = protectedRangesRef.current;
      }
      matchedCloseOffset = resolveMatchedClosingMathFence(
        protectedRangesRef.source,
        openStartOffset,
        initialSize,
        protectedRangesRef.current,
        protectedRangesRef.rejectedFenceOffsets,
        planContext,
        (lineIndex) => self.parser.lazy[lineIndex + 1] === true,
        openLineIndex,
      );
      if (matchedCloseOffset === null) {
        return nok(code);
      }
      effects.exit("mathFlowFence" as Token["type"]);
      if (self.interrupt) {
        return ok(code);
      }
      return effects.attempt(
        nonLazyContinuation,
        beforeNonLazyContinuation,
        after,
      )(code);
    }

    function beforeNonLazyContinuation(code: Code): State | undefined {
      return effects.attempt(
        { partial: true, tokenize: tokenizeClosingFence },
        after,
        contentStart,
      )(code);
    }

    function contentStart(code: Code): State | undefined {
      return initialSize > 0
        ? consumeSpaces(
            effects,
            beforeContentChunk,
            "linePrefix",
            initialSize,
          )(code)
        : beforeContentChunk(code);
    }

    function beforeContentChunk(code: Code): State | undefined {
      if (code === null) {
        return after(code);
      }
      if (markdownLineEnding(code)) {
        return effects.attempt(
          nonLazyContinuation,
          beforeNonLazyContinuation,
          after,
        )(code);
      }
      effects.enter("mathFlowValue" as Token["type"]);
      return contentChunk(code);
    }

    function contentChunk(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        effects.exit("mathFlowValue" as Token["type"]);
        return beforeContentChunk(code);
      }
      if (!markdownSpace(code)) {
        hasNonSpaceContent = true;
      }
      effects.consume(code);
      return contentChunk;
    }

    function after(code: Code): State | undefined {
      if (
        !closedByFence ||
        !hasNonSpaceContent ||
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        )
      ) {
        return nok(code);
      }
      if (
        planContext !== null &&
        matchedCloseOffset !== null &&
        matchedCloseOffset >= 0
      ) {
        recordConfirmedMathSpan(
          planContext,
          openLineIndex,
          self.now().line - 1,
        );
      }
      effects.exit("mathFlow" as Token["type"]);
      return ok(code);
    }

    function tokenizeClosingFence(
      subEffects: Effects,
      subOk: State,
      subNok: State,
    ): State {
      let size = 0;
      const maxIndent = self.parser.constructs.disable.null?.includes(
        "codeIndented",
      )
        ? undefined
        : 3;

      return consumeSpaces(
        subEffects,
        beforeSequenceClose,
        "linePrefix",
        maxIndent,
      );

      function beforeSequenceClose(code: Code): State | undefined {
        if (code !== 36) {
          return subNok(code);
        }
        const closeStart = self.now().offset;
        if (
          isOffsetInRanges(closeStart, protectedRangesRef.current) ||
          (matchedCloseOffset !== null &&
            matchedCloseOffset >= 0 &&
            closeStart !== matchedCloseOffset)
        ) {
          return subNok(code);
        }
        subEffects.enter("mathFlowFence" as Token["type"]);
        subEffects.enter("mathFlowFenceSequence" as Token["type"]);
        return sequenceClose(code);
      }

      function sequenceClose(code: Code): State | undefined {
        if (code === 36) {
          size += 1;
          subEffects.consume(code);
          return sequenceClose;
        }
        if (size < sizeOpen) {
          return subNok(code);
        }
        subEffects.exit("mathFlowFenceSequence" as Token["type"]);
        return consumeSpaces(
          subEffects,
          afterSequenceClose,
          "whitespace",
        )(code);
      }

      function afterSequenceClose(code: Code): State | undefined {
        if (code === null || markdownLineEnding(code)) {
          subEffects.exit("mathFlowFence" as Token["type"]);
          closedByFence = true;
          return subOk(code);
        }
        return subNok(code);
      }
    }
  };

  return {
    concrete: true,
    name: "mathFlow",
    tokenize,
  };
}

/**
 * Matches upstream `micromark-extension-math`'s padding-space trim and
 * adjacent data-token merging so `mdast-util-math` receives identical token
 * sequences.
 */
function resolveMathText(events: Event[]): Event[] {
  let tailExitIndex = events.length - 4;
  let headEnterIndex = 3;

  if (
    headEnterIndex < tailExitIndex &&
    (events[headEnterIndex]?.[1].type === "lineEnding" ||
      events[headEnterIndex]?.[1].type === "space") &&
    (events[tailExitIndex]?.[1].type === "lineEnding" ||
      events[tailExitIndex]?.[1].type === "space")
  ) {
    let probe = headEnterIndex;
    while (++probe < tailExitIndex) {
      if (events[probe]?.[1].type === MATH_TEXT_DATA_TOKEN) {
        events[tailExitIndex]![1].type = MATH_TEXT_PADDING_TOKEN;
        events[headEnterIndex]![1].type = MATH_TEXT_PADDING_TOKEN;
        headEnterIndex += 2;
        tailExitIndex -= 2;
        break;
      }
    }
  }

  let index = headEnterIndex - 1;
  tailExitIndex += 1;
  let enter: number | undefined;

  while (++index <= tailExitIndex) {
    const tokenType = events[index]?.[1].type;
    if (enter === undefined) {
      if (index !== tailExitIndex && tokenType !== "lineEnding") {
        enter = index;
      }
    } else if (index === tailExitIndex || tokenType === "lineEnding") {
      events[enter]![1].type = MATH_TEXT_DATA_TOKEN;
      if (index !== enter + 2) {
        events[enter]![1].end = events[index - 1]![1].end;
        events.splice(enter + 2, index - enter - 2);
        tailExitIndex -= index - enter - 2;
        index = enter + 2;
      }
      enter = undefined;
    }
  }

  return events;
}

function previousDollar(this: TokenizeContext, code: Code): boolean {
  // Never re-start on the second `$` of a failed `$$` streak unless the
  // preceding `$` was backslash-escaped (`\$`).
  return (
    code !== 36 ||
    this.events[this.events.length - 1]?.[1].type === "characterEscape"
  );
}

/**
 * Currency-safe micromark text construct for `$...$` and `$$...$$`:
 * - Captures `self.previous` before consuming the opening `$` so alphanumeric
 *   prefixes (`foo$bar$`) are rejected reliably.
 * - Uses `markdownSpace` so spaces and tabs (`-1`/`-2`) are treated consistently.
 * - Rejects spans intersecting pre-extracted CommonMark `code`/`inlineCode`
 *   ranges and probes backticks with CommonMark §6.1 `textCodeSpanProbe`.
 */
export function currencySafeMathText(
  protectedRangesRef: ProtectedCodeRangesRef,
): Construct {
  const tokenize: Tokenizer = function tokenizeCurrencySafeMath(
    effects,
    ok,
    nok,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
    const self = this;
    const openStartOffset = self.now().offset;
    const charBeforeOpen: Code = self.previous;
    let sizeOpen = 0;
    let hasNonSpace = false;
    let prevPrevCode: Code = null;
    let prevCode: Code = null;
    let closeSize = 0;
    let closeToken: Token | undefined;

    function recordSinglePrev(code: Code): void {
      prevPrevCode = prevCode;
      prevCode = code;
    }

    return start;

    function start(code: Code): State | undefined {
      if (
        isOffsetInRanges(openStartOffset, protectedRangesRef.current) ||
        protectedRangesRef.rejectedFenceOffsets.has(openStartOffset)
      ) {
        return nok(code);
      }
      effects.enter("mathText" as Token["type"]);
      effects.enter("mathTextSequence" as Token["type"]);
      return sequenceOpen(code);
    }

    function sequenceOpen(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        sizeOpen += 1;
        return sequenceOpen;
      }

      if (sizeOpen > 2) {
        return nok(code);
      }

      if (sizeOpen === 1) {
        if (isAsciiAlnum(charBeforeOpen)) {
          return nok(code);
        }
        if (
          code === null ||
          code === 36 ||
          markdownSpace(code) ||
          markdownLineEnding(code)
        ) {
          return nok(code);
        }
        effects.exit("mathTextSequence" as Token["type"]);
        return singleBetween(code);
      }

      effects.exit("mathTextSequence" as Token["type"]);
      return doubleBetween(code);
    }

    function singleBetween(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      if (code === 96) {
        return effects.check(
          textCodeSpanProbe,
          nok,
          singleUnmatchedBackticks,
        )(code);
      }
      if (code === 36) {
        if (markdownSpace(prevCode) || !hasNonSpace) {
          return nok(code);
        }
        effects.enter("mathTextSequence" as Token["type"]);
        effects.consume(code);
        return afterSingleClose;
      }
      if (code === 32) {
        effects.enter("space");
        effects.consume(code);
        effects.exit("space");
        recordSinglePrev(code);
        return singleBetween;
      }
      effects.enter("mathTextData" as Token["type"]);
      return singleData(code);
    }

    function singleUnmatchedBackticks(code: Code): State | undefined {
      effects.enter("mathTextData" as Token["type"]);
      return singleUnmatchedBackticksMore(code);
    }

    function singleUnmatchedBackticksMore(code: Code): State | undefined {
      if (code === 96) {
        effects.consume(code);
        hasNonSpace = true;
        recordSinglePrev(code);
        return singleUnmatchedBackticksMore;
      }
      return singleData(code);
    }

    function singleData(code: Code): State | undefined {
      if (
        code === null ||
        code === 32 ||
        code === 36 ||
        code === 96 ||
        markdownLineEnding(code)
      ) {
        effects.exit("mathTextData" as Token["type"]);
        return singleBetween(code);
      }
      if (code === 92) {
        effects.consume(code);
        hasNonSpace = true;
        recordSinglePrev(code);
        return singleEscaped;
      }
      effects.consume(code);
      if (!markdownSpace(code)) {
        hasNonSpace = true;
      }
      recordSinglePrev(code);
      return singleData;
    }

    function singleEscaped(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        return nok(code);
      }
      effects.consume(code);
      hasNonSpace = true;
      recordSinglePrev(code);
      return singleData;
    }

    function afterSingleClose(code: Code): State | undefined {
      if (
        isForbiddenAfterSingleClose(code) ||
        (isOpeningQuoteBeforeDollar(prevCode, prevPrevCode) &&
          isShellParamStarter(code))
      ) {
        return nok(code);
      }
      if (
        rangeIntersectsRanges(
          openStartOffset,
          self.now().offset,
          protectedRangesRef.current,
        )
      ) {
        return nok(code);
      }
      effects.exit("mathTextSequence" as Token["type"]);
      effects.exit("mathText" as Token["type"]);
      return ok(code);
    }

    function doubleBetween(code: Code): State | undefined {
      if (code === null) {
        return nok(code);
      }
      if (code === 96) {
        return effects.check(
          textCodeSpanProbe,
          nok,
          doubleUnmatchedBackticks,
        )(code);
      }
      if (code === 36) {
        closeToken = effects.enter("mathTextSequence" as Token["type"]);
        closeSize = 0;
        return doubleSequenceClose(code);
      }
      if (code === 32) {
        effects.enter("space");
        effects.consume(code);
        effects.exit("space");
        return doubleBetween;
      }
      if (markdownLineEnding(code)) {
        effects.enter("lineEnding");
        effects.consume(code);
        effects.exit("lineEnding");
        return doubleBetween;
      }
      effects.enter("mathTextData" as Token["type"]);
      return doubleData(code);
    }

    function doubleUnmatchedBackticks(code: Code): State | undefined {
      effects.enter("mathTextData" as Token["type"]);
      return doubleUnmatchedBackticksMore(code);
    }

    function doubleUnmatchedBackticksMore(code: Code): State | undefined {
      if (code === 96) {
        effects.consume(code);
        hasNonSpace = true;
        return doubleUnmatchedBackticksMore;
      }
      return doubleData(code);
    }

    function doubleData(code: Code): State | undefined {
      if (
        code === null ||
        code === 32 ||
        code === 36 ||
        code === 96 ||
        markdownLineEnding(code)
      ) {
        effects.exit("mathTextData" as Token["type"]);
        return doubleBetween(code);
      }
      if (code === 92) {
        effects.consume(code);
        hasNonSpace = true;
        return doubleEscaped;
      }
      effects.consume(code);
      if (!markdownSpace(code)) {
        hasNonSpace = true;
      }
      return doubleData;
    }

    function doubleEscaped(code: Code): State | undefined {
      if (code === null || markdownLineEnding(code)) {
        effects.exit("mathTextData" as Token["type"]);
        return doubleBetween(code);
      }
      effects.consume(code);
      hasNonSpace = true;
      return doubleData;
    }

    function doubleSequenceClose(code: Code): State | undefined {
      if (code === 36) {
        effects.consume(code);
        closeSize += 1;
        return doubleSequenceClose;
      }
      if (closeSize === 2) {
        if (!hasNonSpace) {
          return nok(code);
        }
        if (
          rangeIntersectsRanges(
            openStartOffset,
            self.now().offset,
            protectedRangesRef.current,
          )
        ) {
          return nok(code);
        }
        effects.exit("mathTextSequence" as Token["type"]);
        effects.exit("mathText" as Token["type"]);
        return ok(code);
      }
      // Different dollar streak length inside `$$...$$`: keep scanning as data.
      if (closeToken) {
        closeToken.type = "mathTextData" as Token["type"];
      }
      hasNonSpace = true;
      return doubleData(code);
    }
  };

  return {
    name: "mathText",
    previous: previousDollar,
    resolve: resolveMathText,
    tokenize,
  };
}

/**
 * Single source of truth for micromark math syntax shared by the static
 * CommonMark sentinel (`math-detection.ts`) and the lazy KaTeX renderer
 * (`remark-safe-math.ts`).
 */
export function safeMathMicromarkExtension(
  protectedRangesRef: ProtectedCodeRangesRef,
): Extension {
  let scannedDocumentEvents: readonly Event[] | null = null;
  let scannedDocumentIndex = 0;
  let livePendingListItemPrefix: {
    offset: number;
    sawWhitespace: boolean;
  } | null = null;
  let pendingChangedOffsets: number[] = [];

  const liveListItemState: LiveListItemState = {
    collect() {
      const events = scannedDocumentEvents;
      if (events === null) return pendingChangedOffsets.splice(0);
      let index = Math.min(scannedDocumentIndex, events.length);
      while (index < events.length) {
        const event = events[index]!;
        index += 1;
        const token = event[1];
        if (event[0] === "enter" && token.type === "listItemPrefix") {
          const startPoint = token.start;
          livePendingListItemPrefix =
            startPoint === undefined
              ? null
              : {
                  offset: startPoint.offset,
                  sawWhitespace: false,
                };
        } else if (
          event[0] === "enter" &&
          token.type === "listItemPrefixWhitespace" &&
          livePendingListItemPrefix !== null
        ) {
          livePendingListItemPrefix.sawWhitespace = true;
        } else if (
          event[0] === "exit" &&
          token.type === "listItemPrefix" &&
          livePendingListItemPrefix !== null
        ) {
          const pending = livePendingListItemPrefix;
          const width =
            event[2].sliceSerialize(token, true).length +
            (pending.sawWhitespace ? 0 : 1);
          const priorLive = liveListItemState.widths.get(pending.offset);
          const priorEffective =
            priorLive ?? protectedRangesRef.listItemWidths.get(pending.offset);
          if (priorLive !== width) {
            liveListItemState.widths.set(pending.offset, width);
            if (width !== priorEffective) {
              pendingChangedOffsets.push(pending.offset);
            }
          }
          livePendingListItemPrefix = null;
        }
      }
      scannedDocumentIndex = index;
      return pendingChangedOffsets.splice(0);
    },
    recordConfirmedWidth(offset, width) {
      const priorLive = liveListItemState.widths.get(offset);
      if (priorLive === width) return;
      const priorEffective =
        priorLive ?? protectedRangesRef.listItemWidths.get(offset);
      liveListItemState.widths.set(offset, width);
      if (width !== priorEffective) {
        pendingChangedOffsets.push(offset);
      }
    },
    widths: new Map<number, number>(),
  };

  const listItemPrefixObserver: Construct = {
    partial: true,
    tokenize(effects, ok, nok) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark tokenizer receives context via `this`
      const self = this;
      if (self.events !== scannedDocumentEvents) {
        scannedDocumentEvents = self.events;
        scannedDocumentIndex = 0;
        livePendingListItemPrefix = null;
        pendingChangedOffsets = [];
        liveListItemState.widths.clear();
      }
      return (code) => nok(code);
    },
  };

  return {
    document: {
      null: [listItemPrefixObserver],
    },
    flow: {
      36: [
        singleLineMathFlow(protectedRangesRef),
        multilineMathFlow(protectedRangesRef, liveListItemState),
      ],
    },
    text: {
      36: currencySafeMathText(protectedRangesRef),
    },
  };
}
