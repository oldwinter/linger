export type CodeSpan = readonly [number, number];

export interface SpanCursor {
  index: number;
}

export const TAG_NAME_AT_RE =
  /([a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?)(?=$|[\s/>])/iuy;

const AUTOLINK_AT_RE =
  /<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/iuy;
const NESTED_TAG_AT_RE =
  /<[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)?(?:[\s/>]|$)/iuy;
const BLANK_LINE_AT_RE = /\r?\n[ \t]*\r?\n/uy;
const FORBIDDEN_UNCLOSED_NAME_AT_RE =
  /\/?(?:[a-z][a-z0-9_-]*:)?([a-z][a-z0-9_-]*)(?=$|[\r\n \t/])/iuy;
const STARTS_WITH_ATTR_AT_RE = /[ \t/]+[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;
const ATTR_PREFIX_AT_RE =
  /[ \t/]+(?:[a-z_:][a-z0-9_.:-]*[ \t/]+)*[a-z_:][a-z0-9_.:-]*[ \t]*=/iuy;

export const isAsciiWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

const testAt = (re: RegExp, input: string, index: number): boolean => {
  re.lastIndex = index;
  return re.test(input);
};

const isBlankAt = (input: string, i: number): boolean =>
  (input[i] === "\n" || input[i] === "\r") &&
  testAt(BLANK_LINE_AT_RE, input, i);

export function scanTagEnd(
  input: string,
  start: number,
  mode: "decl" | "raw-tag" | "tag",
  markdownMode = false,
  limit = input.length,
): { readonly end: number; readonly closed: boolean } {
  let quote: '"' | "'" | null = null;
  let expectQuote = mode === "decl";
  for (let i = start; i < limit; i += 1) {
    const ch = input[i]!;
    if (markdownMode && mode !== "decl" && isBlankAt(input, i))
      return { end: i, closed: false };
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && (mode === "decl" || expectQuote)) {
      quote = ch;
      expectQuote = false;
      continue;
    }
    if (ch === ">") return { end: i, closed: true };
    if (mode === "decl") continue;
    if (ch === "=") expectQuote = true;
    else if (!isAsciiWhitespace(ch)) expectQuote = false;
    if (
      ch === "<" &&
      (testAt(AUTOLINK_AT_RE, input, i) ||
        (mode === "tag" && testAt(NESTED_TAG_AT_RE, input, i)))
    ) {
      return { end: i, closed: false };
    }
  }
  return { end: limit, closed: false };
}

export function codeSpanEndAt(
  spans: readonly CodeSpan[],
  cursor: SpanCursor,
  pos: number,
): number {
  while (cursor.index < spans.length && spans[cursor.index]![1] <= pos) {
    cursor.index += 1;
  }
  if (cursor.index < spans.length) {
    const span = spans[cursor.index]!;
    if (pos > span[0] && pos < span[1]) return span[1];
  }
  return -1;
}

interface TickRun {
  readonly start: number;
  readonly end: number;
  readonly len: number;
  readonly canOpen: boolean;
}

function flushParagraphCodeSpans(
  runs: readonly TickRun[],
  runsByLen: ReadonlyMap<number, readonly number[]>,
  paraStart: number,
  out: CodeSpan[],
): void {
  const cursorByLen = new Map<number, number>();
  let minStart = paraStart;
  for (let r = 0; r < runs.length; r += 1) {
    const run = runs[r]!;
    if (!run.canOpen || run.start < minStart) continue;
    const list = runsByLen.get(run.len)!;
    let c = cursorByLen.get(run.len) ?? 0;
    while (c < list.length && list[c]! <= r) c += 1;
    if (c < list.length) {
      const closeRun = runs[list[c]!]!;
      out.push([run.start, closeRun.end]);
      minStart = closeRun.end;
      cursorByLen.set(run.len, c + 1);
    } else cursorByLen.set(run.len, list.length);
  }
}

export function findInlineCodeSpans(input: string): readonly CodeSpan[] {
  if (!input.includes("`")) return [];
  const spans: CodeSpan[] = [];
  const runs: TickRun[] = [];
  const runsByLen = new Map<number, number[]>();
  let paraStart = 0;
  let protectedUntil = 0;
  let nextCommentClose = -2;
  let nextGt = -2;

  for (let i = 0; i < input.length; ) {
    const ch = input[i]!;
    if (isBlankAt(input, i)) {
      if (runs.length > 0) {
        flushParagraphCodeSpans(runs, runsByLen, paraStart, spans);
        runs.length = 0;
        runsByLen.clear();
      }
      BLANK_LINE_AT_RE.lastIndex = i;
      const m = BLANK_LINE_AT_RE.exec(input);
      i += m ? m[0].length : 1;
      paraStart = i;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < input.length && input[j] === "`") j += 1;
      const len = j - i;
      const idx = runs.length;
      runs.push({ start: i, end: j, len, canOpen: i >= protectedUntil });
      const list = runsByLen.get(len);
      if (list) list.push(idx);
      else runsByLen.set(len, [idx]);
      i = j;
      continue;
    }
    if (i >= protectedUntil && ch === "<") {
      if (input.startsWith("<!--", i)) {
        if (
          nextCommentClose === -2 ||
          (nextCommentClose !== -1 && nextCommentClose < i + 4)
        ) {
          nextCommentClose = input.indexOf("-->", i + 4);
        }
        if (nextCommentClose !== -1) protectedUntil = nextCommentClose + 3;
      } else {
        if (nextGt === -2 || (nextGt !== -1 && nextGt < i)) {
          nextGt = input.indexOf(">", i);
        }
        if (nextGt !== -1) {
          TAG_NAME_AT_RE.lastIndex = i + 1;
          const m = TAG_NAME_AT_RE.exec(input);
          const scan = m
            ? scanTagEnd(input, i + 1 + m[1]!.length, "tag", true)
            : null;
          if (scan?.closed) protectedUntil = scan.end + 1;
        }
      }
    }
    i += 1;
  }

  if (runs.length > 0) {
    flushParagraphCodeSpans(runs, runsByLen, paraStart, spans);
  }
  return spans;
}

function findUnquotedGtInLine(
  input: string,
  start: number,
  lineEnd: number,
): { readonly gtPos: number; readonly sawQuote: boolean } {
  let quote: '"' | "'" | null = null;
  let sawQuote = false;
  for (let i = start; i < lineEnd; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      sawQuote = true;
    } else if (ch === ">") return { gtPos: i, sawQuote };
  }
  return { gtPos: -1, sawQuote };
}

export function stripUnclosedForbiddenTags(
  input: string,
  markdownMode: boolean,
  spans: readonly CodeSpan[],
  forbiddenTags: ReadonlySet<string>,
): string {
  let nextLt = input.indexOf("<");
  if (nextLt === -1) return input;
  const lastGt = input.lastIndexOf(">");
  let lastNonWs = input.length - 1;
  while (lastNonWs >= 0 && isAsciiWhitespace(input[lastNonWs]!)) lastNonWs -= 1;

  const spanCursor: SpanCursor = { index: 0 };
  let out = "";
  let copied = 0;
  let lineStart = 0;
  let nextGt = -2;

  while (lineStart < input.length && nextLt !== -1) {
    const nlIdx = input.indexOf("\n", lineStart);
    const nextLineStart = nlIdx === -1 ? input.length : nlIdx + 1;
    const lineEnd =
      nlIdx === -1
        ? input.length
        : nlIdx > lineStart && input[nlIdx - 1] === "\r"
          ? nlIdx - 1
          : nlIdx;
    if (nextLt < lineStart) nextLt = input.indexOf("<", lineStart);
    if (nextLt === -1 || nextLt >= lineEnd) {
      lineStart = nextLineStart;
      continue;
    }
    if (nextGt === -2 || (nextGt !== -1 && nextGt < lineStart))
      nextGt = input.indexOf(">", lineStart);
    const lineHasGt = nextGt !== -1 && nextGt < lineEnd;
    let knownUnquotedGt = -1;

    for (let pos = nextLt; pos < lineEnd; ) {
      if (nextLt !== -1 && nextLt < pos) nextLt = input.indexOf("<", pos);
      if (nextLt === -1 || nextLt >= lineEnd) break;
      const lt = nextLt;
      const spanEnd = codeSpanEndAt(spans, spanCursor, lt);
      if (spanEnd !== -1) {
        pos = spanEnd < lineEnd ? spanEnd : lineEnd;
        continue;
      }
      FORBIDDEN_UNCLOSED_NAME_AT_RE.lastIndex = lt + 1;
      const nameMatch = FORBIDDEN_UNCLOSED_NAME_AT_RE.exec(input);
      if (!nameMatch || !forbiddenTags.has(nameMatch[1]!.toLowerCase())) {
        pos = lt + 1;
        continue;
      }
      const afterName = lt + 1 + nameMatch[0].length;
      let p = lt - 1;
      while (p >= lineStart && (input[p] === " " || input[p] === "\t")) p -= 1;
      const prev = p >= 0 ? input[p] : undefined;
      const operandPrev = prev !== undefined && /[A-Za-z0-9_)\]]/u.test(prev);
      const tagCtx =
        prev === undefined || prev === "\n" || prev === "\r" || prev === ">";
      let nextNonWs = afterName;
      while (
        nextNonWs < lineEnd &&
        (input[nextNonWs] === " " || input[nextNonWs] === "\t")
      )
        nextNonWs += 1;
      const emptyTail = nextNonWs === lineEnd;
      const startsWithAttr =
        !emptyTail && testAt(STARTS_WITH_ATTR_AT_RE, input, afterName);
      const nonOperandAttrPrefix =
        !startsWithAttr &&
        !emptyTail &&
        !operandPrev &&
        testAt(ATTR_PREFIX_AT_RE, input, afterName);
      const standaloneEof =
        tagCtx &&
        emptyTail &&
        (lineEnd > lastNonWs || (!markdownMode && lastGt < lineEnd));
      if (!startsWithAttr && !nonOperandAttrPrefix && !standaloneEof) {
        pos = lt + 1;
        continue;
      }
      if (lineHasGt) {
        if (knownUnquotedGt >= afterName) {
          pos = lt + 1;
          continue;
        }
        const gtScan = findUnquotedGtInLine(input, afterName, lineEnd);
        if (gtScan.gtPos !== -1) {
          if (!gtScan.sawQuote) knownUnquotedGt = gtScan.gtPos;
          pos = lt + 1;
          continue;
        }
      }
      out += input.slice(copied, lt);
      copied = lineEnd;
      break;
    }
    lineStart = nextLineStart;
  }
  return copied === 0 ? input : out + input.slice(copied);
}
