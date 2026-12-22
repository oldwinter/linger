import { isRecord } from "@linger/service-kit";

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const INDENTED_CODE_LINE = /^(?: {4,}|\t)/u;

export const PROTOCOL_TOOL_TAG_NAMES = [
  "arg_value",
  "arg_key",
  "tool_call",
  "tool_response",
  "function_call",
  "tool_use",
  "tool_calls_section_begin",
  "tool_calls_section_end",
  "call_begin",
  "call_end",
] as const;

export type ProtocolToolTagName = (typeof PROTOCOL_TOOL_TAG_NAMES)[number];

const XML_PROTOCOL_TAG_NAMES: ReadonlySet<string> = new Set([
  "arg_value",
  "arg_key",
  "tool_call",
  "tool_response",
  "function_call",
  "tool_use",
]);

const PIPE_PROTOCOL_TAGS: readonly {
  readonly literal: string;
  readonly kind: "open" | "close";
  readonly name: ProtocolToolTagName;
  readonly pairKey: string;
}[] = [
  {
    literal: "<|/tool_call|>",
    kind: "close",
    name: "tool_call",
    pairKey: "pipe:tool_call",
  },
  {
    literal: "<|tool_calls_section_end|>",
    kind: "close",
    name: "tool_calls_section_end",
    pairKey: "pipe:tool_calls_section",
  },
  {
    literal: "<|call_end|>",
    kind: "close",
    name: "call_end",
    pairKey: "pipe:call",
  },
  {
    literal: "<|tool_call|>",
    kind: "open",
    name: "tool_call",
    pairKey: "pipe:tool_call",
  },
  {
    literal: "<|tool_calls_section_begin|>",
    kind: "open",
    name: "tool_calls_section_begin",
    pairKey: "pipe:tool_calls_section",
  },
  {
    literal: "<|call_begin|>",
    kind: "open",
    name: "call_begin",
    pairKey: "pipe:call",
  },
];

const NULLABLE_PLACEHOLDER_VALUES = new Set([
  "",
  "n/a",
  "na",
  "none",
  "null",
  "nil",
  "unknown",
  "undefined",
  "not applicable",
  "unspecified",
  "-",
  "--",
]);

interface ParsedProtocolTag {
  readonly kind: "open" | "close";
  readonly name: ProtocolToolTagName;
  readonly pairKey: string;
}

interface ProtocolToken extends ParsedProtocolTag {
  readonly absStart: number;
  readonly absEnd: number;
}

interface TailValidity {
  readonly valid: boolean;
  readonly tokenCount: number;
  readonly hasPayload: boolean;
}

const INVALID_TAIL: TailValidity = Object.freeze({
  valid: false,
  tokenCount: 0,
  hasPayload: false,
});

export interface ToolCallLeakSanitizeResult {
  readonly text: string;
  readonly stripped: boolean;
  readonly removedBytes: number;
  readonly matchedTag?: ProtocolToolTagName;
}

export interface SanitizeFieldContext {
  readonly fieldPath: string;
  readonly key: string | undefined;
  readonly parent: Readonly<Record<string, unknown>> | undefined;
}

export interface SanitizeStructuredOutputOptions {
  readonly shouldSanitize?: (context: SanitizeFieldContext) => boolean;
}

export interface StructuredOutputSanitizeResult<T> {
  readonly value: T;
  readonly strippedCount: number;
  readonly removedBytes: number;
  readonly affectedFields: readonly string[];
  readonly matchedTags: readonly ProtocolToolTagName[];
  readonly matchedTagCounts: Readonly<Record<string, number>>;
}

type JsonContainerFrame =
  | {
      type: "obj";
      state: "key_or_end" | "key" | "colon" | "value" | "comma_or_end";
      start: number;
    }
  | {
      type: "arr";
      state: "val_or_end" | "val" | "comma_or_end";
      start: number;
    };

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isHorizontalSpace(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function isJsonCloserOrSeparatorPunct(code: number): boolean {
  // } ] " : , \
  return (
    code === 0x7d ||
    code === 0x5d ||
    code === 0x22 ||
    code === 0x3a ||
    code === 0x2c ||
    code === 0x5c
  );
}

function trimTrailingHorizontalSpace(text: string): string {
  let end = text.length;
  while (end > 0 && isHorizontalSpace(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

function trimTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x0a) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiTagIdentChar(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    code === 0x5f
  );
}

function isWordBoundaryChar(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch);
}

function isValidQuoteOpenerPrev(prev: string | undefined): boolean {
  if (prev === undefined) return true;
  return (
    prev === " " ||
    prev === "\t" ||
    prev === "(" ||
    prev === "[" ||
    prev === "{" ||
    prev === ":" ||
    prev === "=" ||
    prev === "," ||
    prev === ";" ||
    prev === "/" ||
    prev === "-"
  );
}

function isValidQuoteCloserNext(next: string | undefined): boolean {
  if (next === undefined) return true;
  if (isWordBoundaryChar(next) || next === "<") return false;
  return (
    next === " " ||
    next === "\t" ||
    next === "\r" ||
    next === "." ||
    next === "," ||
    next === ";" ||
    next === ":" ||
    next === "!" ||
    next === "?" ||
    next === ")" ||
    next === "]" ||
    next === "}" ||
    next === "/" ||
    next === "-" ||
    next === "\u2014"
  );
}

function isHexDigit(code: number): boolean {
  return (
    isAsciiDigit(code) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/**
 * Validates whether `text` (from `startIndex`) begins with a JSON object or
 * array and parses strictly as valid JSON or a truncated JSON prefix up to EOF
 * (or up to a trailing `<` tag start when `allowTrailingTag` is true).
 * Any unescaped newline inside a string, malformed token, or trailing natural
 * language prose returns `undefined`.
 */
function scanStrictJsonPrefix(
  text: string,
  startIndex: number,
  allowTrailingTag: boolean,
  effectiveEnd = text.length,
): number | undefined {
  let i = startIndex;
  const len = text.length;
  while (i < len && isJsonWhitespace(text.charCodeAt(i))) i += 1;
  if (i >= len) return len;

  const first = text[i]!;
  if (first !== "{" && first !== "[") return undefined;

  const stack: JsonContainerFrame[] = [
    first === "{"
      ? { type: "obj", state: "key_or_end", start: i }
      : { type: "arr", state: "val_or_end", start: i },
  ];
  i += 1;

  const parseString = (): boolean => {
    i += 1;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code < 0x20) {
        // Allow trailing newlines/CR only when nothing non-whitespace follows
        // before EOF (e.g. truncated `</arg_value></tool_call>{"\n`).
        if ((code === 0x0a || code === 0x0d) && i >= effectiveEnd) {
          i = len;
          return true;
        }
        return false;
      }
      if (code === 0x22) {
        i += 1;
        return true;
      }
      if (code === 0x5c) {
        i += 1;
        if (i >= len) return true;
        const esc = text[i]!;
        if (
          esc === '"' ||
          esc === "\\" ||
          esc === "/" ||
          esc === "b" ||
          esc === "f" ||
          esc === "n" ||
          esc === "r" ||
          esc === "t"
        ) {
          i += 1;
          continue;
        }
        if (esc === "u") {
          i += 1;
          for (let h = 0; h < 4; h += 1) {
            if (i >= len) return true;
            if (!isHexDigit(text.charCodeAt(i))) return false;
            i += 1;
          }
          continue;
        }
        return false;
      }
      i += 1;
    }
    return true;
  };

  const parseNumber = (): boolean => {
    if (text[i] === "-") {
      i += 1;
      if (i >= len) return true;
    }
    if (text[i] === "0") {
      i += 1;
    } else if (
      i < len &&
      text.charCodeAt(i) >= 0x31 &&
      text.charCodeAt(i) <= 0x39
    ) {
      while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
    } else {
      return false;
    }
    if (i < len && text[i] === ".") {
      i += 1;
      if (i >= len) return true;
      if (!isAsciiDigit(text.charCodeAt(i))) return false;
      while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
    }
    if (i < len && (text[i] === "e" || text[i] === "E")) {
      i += 1;
      if (i >= len) return true;
      if (text[i] === "+" || text[i] === "-") {
        i += 1;
        if (i >= len) return true;
      }
      if (!isAsciiDigit(text.charCodeAt(i))) return false;
      while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
    }
    return true;
  };

  const parseLiteral = (expected: "true" | "false" | "null"): boolean => {
    for (let k = 0; k < expected.length; k += 1) {
      if (i >= len) return true;
      if (text[i] !== expected[k]) return false;
      i += 1;
    }
    return true;
  };

  while (stack.length > 0) {
    while (i < len && isJsonWhitespace(text.charCodeAt(i))) i += 1;
    if (i >= len) return len;

    const top = stack[stack.length - 1]!;
    const ch = text[i]!;

    if (top.type === "obj") {
      if (top.state === "key_or_end") {
        if (ch === "}") {
          stack.pop();
          i += 1;
          continue;
        }
        if (ch === '"') {
          if (!parseString()) return undefined;
          top.state = "colon";
          continue;
        }
        return undefined;
      }
      if (top.state === "key") {
        if (ch === '"') {
          if (!parseString()) return undefined;
          top.state = "colon";
          continue;
        }
        return undefined;
      }
      if (top.state === "colon") {
        if (ch === ":") {
          top.state = "value";
          i += 1;
          continue;
        }
        return undefined;
      }
      if (top.state === "comma_or_end") {
        if (ch === ",") {
          top.state = "key";
          i += 1;
          continue;
        }
        if (ch === "}") {
          stack.pop();
          i += 1;
          continue;
        }
        return undefined;
      }
      top.state = "comma_or_end";
    } else {
      if (top.state === "val_or_end" && ch === "]") {
        stack.pop();
        i += 1;
        continue;
      }
      if (top.state === "comma_or_end") {
        if (ch === ",") {
          top.state = "val";
          i += 1;
          continue;
        }
        if (ch === "]") {
          stack.pop();
          i += 1;
          continue;
        }
        return undefined;
      }
      top.state = "comma_or_end";
    }

    if (ch === "{") {
      stack.push({ type: "obj", state: "key_or_end", start: i });
      i += 1;
    } else if (ch === "[") {
      stack.push({ type: "arr", state: "val_or_end", start: i });
      i += 1;
    } else if (ch === '"') {
      if (!parseString()) return undefined;
    } else if (ch === "-" || isAsciiDigit(ch.charCodeAt(0))) {
      if (!parseNumber()) return undefined;
    } else if (ch === "t") {
      if (!parseLiteral("true")) return undefined;
    } else if (ch === "f") {
      if (!parseLiteral("false")) return undefined;
    } else if (ch === "n") {
      if (!parseLiteral("null")) return undefined;
    } else {
      return undefined;
    }
  }

  while (i < len && isJsonWhitespace(text.charCodeAt(i))) i += 1;
  if (i === len) return len;
  if (allowTrailingTag && text[i] === "<") return i;
  return undefined;
}

function advanceFenceState(
  line: string,
  currentFence: string | undefined,
): { readonly fence: string | undefined; readonly isFenceLine: boolean } {
  if (currentFence !== undefined) {
    const closeMarker = FENCE_CLOSE.exec(line)?.[1];
    if (
      closeMarker &&
      closeMarker[0] === currentFence[0] &&
      closeMarker.length >= currentFence.length
    ) {
      return { fence: undefined, isFenceLine: true };
    }
    return { fence: currentFence, isFenceLine: false };
  }
  const openMatch = FENCE_OPEN.exec(line);
  if (!openMatch) return { fence: undefined, isFenceLine: false };
  const marker = openMatch[1]!;
  const info = openMatch[2] ?? "";
  if (marker[0] === "`" && info.includes("`")) {
    return { fence: undefined, isFenceLine: false };
  }
  return { fence: marker, isFenceLine: true };
}

function pushMaximalRange(
  ranges: [number, number][],
  start: number,
  end: number,
): void {
  let mergedEnd = end;
  while (ranges.length > 0 && ranges[ranges.length - 1]![0] >= start) {
    const popped = ranges.pop()!;
    if (popped[1] > mergedEnd) mergedEnd = popped[1];
  }
  if (ranges.length > 0 && ranges[ranges.length - 1]![1] >= start) {
    if (mergedEnd > ranges[ranges.length - 1]![1]) {
      ranges[ranges.length - 1]![1] = mergedEnd;
    }
    return;
  }
  ranges.push([start, mergedEnd]);
}

/**
 * Single-pass O(n) scanner for complete valid JSON objects/arrays (`{...}` /
 * `[...]`, including multi-line JSON). Returns maximal disjoint ranges so
 * filling the protection mask writes each offset at most once.
 */
function markCompleteJsonRanges(
  text: string,
  codeLineMask: Uint8Array,
  protectedMask: Uint8Array,
): void {
  if (!text.includes("{") && !text.includes("[")) return;
  const len = text.length;
  const ranges: [number, number][] = [];

  const scanFrom = (start: number): number => {
    let i = start;
    const first = text[i]!;
    const stack: JsonContainerFrame[] = [
      first === "{"
        ? { type: "obj", state: "key_or_end", start: i }
        : { type: "arr", state: "val_or_end", start: i },
    ];
    i += 1;

    const parseString = (): boolean => {
      i += 1;
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code < 0x20) return false;
        if (code === 0x22) {
          i += 1;
          return true;
        }
        if (code === 0x5c) {
          i += 1;
          if (i >= len) return false;
          const esc = text[i]!;
          if (
            esc === '"' ||
            esc === "\\" ||
            esc === "/" ||
            esc === "b" ||
            esc === "f" ||
            esc === "n" ||
            esc === "r" ||
            esc === "t"
          ) {
            i += 1;
            continue;
          }
          if (esc === "u") {
            i += 1;
            for (let h = 0; h < 4; h += 1) {
              if (i >= len || !isHexDigit(text.charCodeAt(i))) return false;
              i += 1;
            }
            continue;
          }
          return false;
        }
        i += 1;
      }
      return false;
    };

    const parseNumber = (): boolean => {
      if (text[i] === "-") {
        i += 1;
        if (i >= len) return false;
      }
      if (text[i] === "0") {
        i += 1;
      } else if (
        i < len &&
        text.charCodeAt(i) >= 0x31 &&
        text.charCodeAt(i) <= 0x39
      ) {
        while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
      } else {
        return false;
      }
      if (i < len && text[i] === ".") {
        i += 1;
        if (i >= len || !isAsciiDigit(text.charCodeAt(i))) return false;
        while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
      }
      if (i < len && (text[i] === "e" || text[i] === "E")) {
        i += 1;
        if (i < len && (text[i] === "+" || text[i] === "-")) i += 1;
        if (i >= len || !isAsciiDigit(text.charCodeAt(i))) return false;
        while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
      }
      return true;
    };

    const parseLiteral = (expected: "true" | "false" | "null"): boolean => {
      for (let k = 0; k < expected.length; k += 1) {
        if (i >= len || text[i] !== expected[k]) return false;
        i += 1;
      }
      return true;
    };

    while (stack.length > 0) {
      while (i < len && isJsonWhitespace(text.charCodeAt(i))) i += 1;
      if (i >= len) return len;
      if (codeLineMask[i] === 1) return i;

      const top = stack[stack.length - 1]!;
      const ch = text[i]!;

      if (top.type === "obj") {
        if (top.state === "key_or_end") {
          if (ch === "}") {
            const frame = stack.pop()!;
            i += 1;
            pushMaximalRange(ranges, frame.start, i);
            continue;
          }
          if (ch === '"') {
            if (!parseString()) return i > start ? i : start + 1;
            top.state = "colon";
            continue;
          }
          return i > start ? i : start + 1;
        }
        if (top.state === "key") {
          if (ch === '"') {
            if (!parseString()) return i > start ? i : start + 1;
            top.state = "colon";
            continue;
          }
          return i > start ? i : start + 1;
        }
        if (top.state === "colon") {
          if (ch === ":") {
            top.state = "value";
            i += 1;
            continue;
          }
          return i > start ? i : start + 1;
        }
        if (top.state === "comma_or_end") {
          if (ch === ",") {
            top.state = "key";
            i += 1;
            continue;
          }
          if (ch === "}") {
            const frame = stack.pop()!;
            i += 1;
            pushMaximalRange(ranges, frame.start, i);
            continue;
          }
          return i > start ? i : start + 1;
        }
        top.state = "comma_or_end";
      } else {
        if (top.state === "val_or_end" && ch === "]") {
          const frame = stack.pop()!;
          i += 1;
          pushMaximalRange(ranges, frame.start, i);
          continue;
        }
        if (top.state === "comma_or_end") {
          if (ch === ",") {
            top.state = "val";
            i += 1;
            continue;
          }
          if (ch === "]") {
            const frame = stack.pop()!;
            i += 1;
            pushMaximalRange(ranges, frame.start, i);
            continue;
          }
          return i > start ? i : start + 1;
        }
        top.state = "comma_or_end";
      }

      if (ch === "{") {
        stack.push({ type: "obj", state: "key_or_end", start: i });
        i += 1;
      } else if (ch === "[") {
        stack.push({ type: "arr", state: "val_or_end", start: i });
        i += 1;
      } else if (ch === '"') {
        if (!parseString()) return i > start ? i : start + 1;
      } else if (ch === "-" || isAsciiDigit(ch.charCodeAt(0))) {
        if (!parseNumber()) return i > start ? i : start + 1;
      } else if (ch === "t") {
        if (!parseLiteral("true")) return i > start ? i : start + 1;
      } else if (ch === "f") {
        if (!parseLiteral("false")) return i > start ? i : start + 1;
      } else if (ch === "n") {
        if (!parseLiteral("null")) return i > start ? i : start + 1;
      } else {
        return i > start ? i : start + 1;
      }
    }

    return i;
  };

  let idx = 0;
  while (idx < len) {
    if (codeLineMask[idx] === 1) {
      idx += 1;
      continue;
    }
    const ch = text[idx]!;
    if (ch === "{" || ch === "[") {
      const nextIdx = scanFrom(idx);
      idx = nextIdx > idx ? nextIdx : idx + 1;
      continue;
    }
    idx += 1;
  }

  for (const [s, e] of ranges) {
    protectedMask.fill(1, s, e);
  }
}

/**
 * Single-pass O(line.length) scanner for paired quotes (`"..."`, `'...'`) and
 * paired brackets (`(...)`, `[...]`, `{...}`) on a non-code line so literal
 * protocol tags enclosed in quotes or brackets are never truncated.
 */
function markLineEnclosedLiterals(
  line: string,
  lineOffset: number,
  protectedMask: Uint8Array,
): void {
  const len = line.length;
  let openTickLen = 0;
  let openQuoteChar: '"' | "'" | "" = "";
  let openQuoteStart = -1;
  let sawLtInQuote = false;
  const parenStack: number[] = [];
  const bracketStack: number[] = [];
  const braceStack: number[] = [];
  const ranges: [number, number][] = [];

  let i = 0;
  while (i < len) {
    if (protectedMask[lineOffset + i] === 1) {
      // Skip already-protected complete JSON values without breaking open quotes/brackets.
      i += 1;
      continue;
    }
    const ch = line[i]!;
    if (openTickLen > 0) {
      if (ch === "`") {
        let run = 0;
        while (i + run < len && line[i + run] === "`") run += 1;
        if (run === openTickLen) openTickLen = 0;
        i += run;
        continue;
      }
      i += 1;
      continue;
    }
    if (openQuoteChar !== "") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "<") {
        sawLtInQuote = true;
        i += 1;
        continue;
      }
      if (ch === openQuoteChar) {
        const nextCh = i + 1 < len ? line[i + 1] : undefined;
        const prevCh = i > 0 ? line[i - 1] : undefined;
        const looksLikeTruncatedJsonOpen =
          sawLtInQuote &&
          openQuoteChar === '"' &&
          (prevCh === "{" || prevCh === "[");
        if (!looksLikeTruncatedJsonOpen && isValidQuoteCloserNext(nextCh)) {
          pushMaximalRange(
            ranges,
            lineOffset + openQuoteStart,
            lineOffset + i + 1,
          );
        }
        openQuoteChar = "";
        openQuoteStart = -1;
        sawLtInQuote = false;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < len && line[i + run] === "`") run += 1;
      openTickLen = run;
      i += run;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const prevCh = i > 0 ? line[i - 1] : undefined;
      const nextCh = i + 1 < len ? line[i + 1] : undefined;
      if (
        isValidQuoteOpenerPrev(prevCh) &&
        nextCh !== undefined &&
        nextCh !== "}" &&
        nextCh !== "]"
      ) {
        openQuoteChar = ch;
        openQuoteStart = i;
        sawLtInQuote = false;
      }
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenStack.push(i);
    } else if (ch === ")") {
      const open = parenStack.pop();
      if (open !== undefined) {
        pushMaximalRange(ranges, lineOffset + open, lineOffset + i + 1);
      }
    } else if (ch === "[") {
      bracketStack.push(i);
    } else if (ch === "]") {
      const open = bracketStack.pop();
      if (open !== undefined) {
        pushMaximalRange(ranges, lineOffset + open, lineOffset + i + 1);
      }
    } else if (ch === "{") {
      braceStack.push(i);
    } else if (ch === "}") {
      const open = braceStack.pop();
      if (open !== undefined) {
        pushMaximalRange(ranges, lineOffset + open, lineOffset + i + 1);
      }
    }
    i += 1;
  }

  for (const [s, e] of ranges) {
    protectedMask.fill(1, s, e);
  }
}

/**
 * Hand-written single-pass O(n) protocol tag scanner (zero backtracking regex
 * on unclosed attributes). Every character in `line` is visited at most once.
 */
function scanLineProtocolTags(
  line: string,
  lineOffset: number,
  protectedMask: Uint8Array,
  out: ProtocolToken[],
): void {
  const len = line.length;
  let openTickLen = 0;
  let i = 0;

  while (i < len) {
    const ch = line[i]!;
    if (openTickLen > 0) {
      if (ch === "`") {
        let run = 0;
        while (i + run < len && line[i + run] === "`") run += 1;
        if (run === openTickLen) openTickLen = 0;
        i += run;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < len && line[i + run] === "`") run += 1;
      openTickLen = run;
      i += run;
      continue;
    }
    if (ch !== "<") {
      i += 1;
      continue;
    }
    if (protectedMask[lineOffset + i] === 1) {
      i += 1;
      continue;
    }

    // 1. Pipe sentinel protocol tags: <|tool_call|>, <|/tool_call|>, etc.
    if (i + 1 < len && line[i + 1] === "|") {
      let matchedPipe = false;
      for (const candidate of PIPE_PROTOCOL_TAGS) {
        const end = i + candidate.literal.length;
        if (
          end <= len &&
          line.slice(i, end).toLowerCase() === candidate.literal
        ) {
          out.push({
            kind: candidate.kind,
            name: candidate.name,
            pairKey: candidate.pairKey,
            absStart: lineOffset + i,
            absEnd: lineOffset + end,
          });
          i = end;
          matchedPipe = true;
          break;
        }
      }
      if (!matchedPipe) i += 1;
      continue;
    }

    // 2. XML closing tag: </name>
    if (i + 1 < len && line[i + 1] === "/") {
      let p = i + 2;
      const maxNameEnd = Math.min(len, p + 16);
      while (p < maxNameEnd && isAsciiTagIdentChar(line.charCodeAt(p))) p += 1;
      if (p > i + 2 && p < len && line[p] === ">") {
        const nameLower = line.slice(i + 2, p).toLowerCase();
        if (XML_PROTOCOL_TAG_NAMES.has(nameLower)) {
          const name = nameLower as ProtocolToolTagName;
          out.push({
            kind: "close",
            name,
            pairKey: `xml:${name}`,
            absStart: lineOffset + i,
            absEnd: lineOffset + p + 1,
          });
          i = p + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }

    // 3. XML opening tag: <name> or <name attrs...>
    let p = i + 1;
    const maxNameEnd = Math.min(len, p + 16);
    while (p < maxNameEnd && isAsciiTagIdentChar(line.charCodeAt(p))) p += 1;
    if (p > i + 1 && p < len) {
      const nameLower = line.slice(i + 1, p).toLowerCase();
      if (XML_PROTOCOL_TAG_NAMES.has(nameLower)) {
        const afterName = line[p]!;
        if (afterName === ">") {
          const name = nameLower as ProtocolToolTagName;
          out.push({
            kind: "open",
            name,
            pairKey: `xml:${name}`,
            absStart: lineOffset + i,
            absEnd: lineOffset + p + 1,
          });
          i = p + 1;
          continue;
        }
        if (afterName === " " || afterName === "\t" || afterName === "\r") {
          // Scan attributes stopping at `>` OR `<` so unclosed attributes visit
          // each character at most once (strict O(n), never O(n^2)).
          let attrPos = p + 1;
          while (
            attrPos < len &&
            line[attrPos] !== ">" &&
            line[attrPos] !== "<"
          ) {
            attrPos += 1;
          }
          if (attrPos < len && line[attrPos] === ">") {
            const name = nameLower as ProtocolToolTagName;
            out.push({
              kind: "open",
              name,
              pairKey: `xml:${name}`,
              absStart: lineOffset + i,
              absEnd: lineOffset + attrPos + 1,
            });
            i = attrPos + 1;
            continue;
          }
          // Jump directly to `<` or EOL so scanned characters are never revisited.
          i = attrPos;
          continue;
        }
      }
    }

    i += 1;
  }
}

/**
 * Single-pass O(n) tokenization of all protocol tags outside fenced code
 * blocks, 4-space/tab indented code blocks, inline Markdown backticks,
 * complete valid JSON literals, and paired quotes/brackets.
 */
function tokenizeProtocolTags(text: string): ProtocolToken[] {
  const len = text.length;
  const lines = text.split("\n");
  const lineIsCode = new Uint8Array(lines.length);
  const codeLineMask = new Uint8Array(len);
  let fence: string | undefined;
  let lineOffset = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const state = advanceFenceState(line, fence);
    fence = state.fence;
    const isCode =
      state.isFenceLine || fence !== undefined || INDENTED_CODE_LINE.test(line);
    if (isCode) {
      lineIsCode[idx] = 1;
      codeLineMask.fill(1, lineOffset, lineOffset + line.length);
    }
    lineOffset += line.length + 1;
  }

  const protectedMask = new Uint8Array(len);
  markCompleteJsonRanges(text, codeLineMask, protectedMask);

  const tokens: ProtocolToken[] = [];
  lineOffset = 0;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    if (lineIsCode[idx] === 0 && line.includes("<")) {
      markLineEnclosedLiterals(line, lineOffset, protectedMask);
      scanLineProtocolTags(line, lineOffset, protectedMask, tokens);
    }
    lineOffset += line.length + 1;
  }

  return tokens;
}

function isCloserOnlyTail(text: string, fromIndex: number): boolean {
  let sawCloser = false;
  for (let i = fromIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "}" || ch === "]") {
      sawCloser = true;
      continue;
    }
    if (isJsonWhitespace(text.charCodeAt(i))) {
      continue;
    }
    return false;
  }
  return sawCloser;
}

/**
 * Strips stray unmatched JSON closer tokens (`"}`, `\" }`, `}]}`) right before
 * a leaked protocol suffix in strict O(n) time (no backtracking regexes) while
 * respecting cross-line JSON objects, arrays, and double-quoted string literals
 * (preserving valid JSON such as `{"marker":"}"}` and multi-line JSON objects).
 */
function trimUnmatchedJsonCloserBeforeLeak(prefix: string): {
  readonly text: string;
  readonly removedCloser: boolean;
} {
  const trimmedRight = trimTrailingHorizontalSpace(prefix);
  const len = trimmedRight.length;
  if (len === 0) return { text: "", removedCloser: false };

  const stack: ("{" | "[")[] = [];
  const unmatchedCloser = new Uint8Array(len);
  let inString = false;
  let stringStart = -1;
  let escaped = false;

  for (let i = 0; i < len; i += 1) {
    const ch = trimmedRight[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        stringStart = -1;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = i;
      escaped = false;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
      continue;
    }
    if (ch === "}") {
      if (stack.length > 0 && stack[stack.length - 1] === "{") {
        stack.pop();
      } else {
        unmatchedCloser[i] = 1;
      }
      continue;
    }
    if (ch === "]") {
      if (stack.length > 0 && stack[stack.length - 1] === "[") {
        stack.pop();
      } else {
        unmatchedCloser[i] = 1;
      }
    }
  }

  let cutEnd = len;
  let removedCloser = false;

  if (inString && stringStart >= 0) {
    // An unclosed `"` right at the end followed only by closer punctuation (`"}`, `"}]}`)
    // is the leaked outer JSON wrapper closing the model's string argument.
    if (isCloserOnlyTail(trimmedRight, stringStart + 1)) {
      cutEnd = stringStart;
      // Also strip a preceding single backslash in `\"` wrapper artifacts.
      if (
        cutEnd >= 1 &&
        trimmedRight[cutEnd - 1] === "\\" &&
        (cutEnd < 2 || trimmedRight[cutEnd - 2] !== "\\")
      ) {
        cutEnd -= 1;
      }
      removedCloser = true;
    }
  } else {
    while (cutEnd > 0) {
      const ch = trimmedRight[cutEnd - 1]!;
      if (ch === " " || ch === "\t") {
        cutEnd -= 1;
        continue;
      }
      if (unmatchedCloser[cutEnd - 1] === 1) {
        cutEnd -= 1;
        removedCloser = true;
        continue;
      }
      break;
    }
    if (removedCloser) {
      // Strip a single trailing escaped quote `\"` immediately preceding stripped closers.
      if (
        cutEnd >= 2 &&
        trimmedRight[cutEnd - 1] === '"' &&
        trimmedRight[cutEnd - 2] === "\\" &&
        (cutEnd < 3 || trimmedRight[cutEnd - 3] !== "\\")
      ) {
        cutEnd -= 2;
      }
    }
  }

  const next = trimmedRight.slice(0, cutEnd);
  return {
    text: removedCloser ? trimTrailingHorizontalSpace(next) : trimmedRight,
    removedCloser,
  };
}

/**
 * Strips high-confidence small-model raw XML/sentinel tool-call protocol
 * fragments leaked at the very tail of a free-text string (e.g.
 * `"}]}</arg_value></tool_call><tool_call>{"` or `<tool_call>{"x":1}`) in
 * strict linear O(n) time, while preserving:
 * - isolated literal tags in prose (`Required closing token is </tool_call>`,
 *   `Opening token is <tool_call>`)
 * - literal tags inside valid JSON strings (`{"token":"</tool_call>"}`) and
 *   paired quotes/brackets (`"</tool_call>"`, `(</tool_call>)`, `[</tool_call>]`)
 * - paired/balanced tags (`<tool_call>{"x":1}</tool_call>`)
 * - natural-language continuations or subsequent lines
 * - fenced code blocks, 4-space/tab indented code blocks, and inline backticks
 * - balanced single-line and multi-line JSON (including `{"marker":"}"}`).
 */
export function sanitizeToolCallLeakText(
  text: string,
): ToolCallLeakSanitizeResult {
  if (!text.includes("<")) {
    return { text, stripped: false, removedBytes: 0 };
  }

  const tokens = tokenizeProtocolTags(text);
  const m = tokens.length;
  if (m === 0) {
    return { text, stripped: false, removedBytes: 0 };
  }

  // O(m) lookup map from exact token start offset -> token index, plus last close per pairKey.
  const tokenIndexByStart = new Map<number, number>();
  const lastCloseByPairKey = new Map<string, number>();
  for (let i = 0; i < m; i += 1) {
    const tok = tokens[i]!;
    tokenIndexByStart.set(tok.absStart, i);
    if (tok.kind === "close") {
      lastCloseByPairKey.set(tok.pairKey, i);
    }
  }

  // Bottom-up O(n) DP from right to left computing whether a valid protocol tail
  // runs from token `k` cleanly to EOF (both for corrupted closing-tag tails
  // and unclosed opening-tag tails).
  const tailCorrupted: TailValidity[] = new Array<TailValidity>(m).fill(
    INVALID_TAIL,
  );
  const tailUnclosed: TailValidity[] = new Array<TailValidity>(m).fill(
    INVALID_TAIL,
  );
  const len = text.length;
  let effectiveEnd = len;
  while (
    effectiveEnd > 0 &&
    isJsonWhitespace(text.charCodeAt(effectiveEnd - 1))
  ) {
    effectiveEnd -= 1;
  }

  for (let k = m - 1; k >= 0; k -= 1) {
    const tok = tokens[k]!;
    const nextLimit = k + 1 < m ? tokens[k + 1]!.absStart : len;

    if (tok.kind === "close") {
      if (k + 1 === m) {
        let p = tok.absEnd;
        while (p < len && isJsonWhitespace(text.charCodeAt(p))) p += 1;
        if (p === len) {
          tailCorrupted[k] = { valid: true, tokenCount: 1, hasPayload: false };
          continue;
        }
        // Only an explicit JSON object/array (`{...}` / `[...]`) counts as
        // high-confidence payload after a lone closing tag; trailing quotes or
        // closer punctuation alone (`"`, `}`, `]`) do NOT set `hasPayload`.
        if (text[p] === "{" || text[p] === "[") {
          const jsonEnd = scanStrictJsonPrefix(text, p, false, effectiveEnd);
          tailCorrupted[k] =
            jsonEnd === len
              ? { valid: true, tokenCount: 1, hasPayload: true }
              : INVALID_TAIL;
          continue;
        }
        let q = p;
        while (
          q < len &&
          (isJsonWhitespace(text.charCodeAt(q)) ||
            isJsonCloserOrSeparatorPunct(text.charCodeAt(q)))
        ) {
          q += 1;
        }
        tailCorrupted[k] =
          q === len
            ? { valid: true, tokenCount: 1, hasPayload: false }
            : INVALID_TAIL;
        continue;
      }

      // Chained closing tag followed by another protocol token (`tokenCount >= 2`).
      let p = tok.absEnd;
      while (p < nextLimit) {
        const code = text.charCodeAt(p);
        if (isJsonWhitespace(code) || isJsonCloserOrSeparatorPunct(code)) {
          p += 1;
          continue;
        }
        break;
      }
      if (p < nextLimit) {
        tailCorrupted[k] = INVALID_TAIL;
      } else {
        const next = tailCorrupted[k + 1]!;
        tailCorrupted[k] = next.valid
          ? {
              valid: true,
              tokenCount: 1 + next.tokenCount,
              hasPayload: next.hasPayload,
            }
          : INVALID_TAIL;
      }
      continue;
    }

    // tok.kind === "open"
    const hasMatchingCloseLater =
      (lastCloseByPairKey.get(tok.pairKey) ?? -1) > k;
    let p = tok.absEnd;
    while (p < len && isJsonWhitespace(text.charCodeAt(p))) p += 1;

    if (p === len) {
      tailCorrupted[k] = { valid: true, tokenCount: 1, hasPayload: false };
      tailUnclosed[k] = hasMatchingCloseLater
        ? INVALID_TAIL
        : { valid: true, tokenCount: 1, hasPayload: false };
      continue;
    }

    if (k + 1 < m && p === tokens[k + 1]!.absStart) {
      const nextCorr = tailCorrupted[k + 1]!;
      tailCorrupted[k] = nextCorr.valid
        ? {
            valid: true,
            tokenCount: 1 + nextCorr.tokenCount,
            hasPayload: nextCorr.hasPayload,
          }
        : INVALID_TAIL;
      const nextUncl = tailUnclosed[k + 1]!;
      tailUnclosed[k] =
        !hasMatchingCloseLater &&
        tokens[k + 1]!.kind === "open" &&
        nextUncl.valid
          ? {
              valid: true,
              tokenCount: 1 + nextUncl.tokenCount,
              hasPayload: nextUncl.hasPayload,
            }
          : INVALID_TAIL;
      continue;
    }

    // Payload starts at `p`: must be strict JSON or truncated JSON prefix.
    const jsonEnd = scanStrictJsonPrefix(text, p, true, effectiveEnd);
    if (jsonEnd === undefined) {
      tailCorrupted[k] = INVALID_TAIL;
      tailUnclosed[k] = INVALID_TAIL;
      continue;
    }
    if (jsonEnd === len) {
      tailCorrupted[k] = { valid: true, tokenCount: 1, hasPayload: true };
      tailUnclosed[k] = hasMatchingCloseLater
        ? INVALID_TAIL
        : { valid: true, tokenCount: 1, hasPayload: true };
      continue;
    }
    const nextIdx = tokenIndexByStart.get(jsonEnd);
    if (nextIdx === undefined) {
      tailCorrupted[k] = INVALID_TAIL;
      tailUnclosed[k] = INVALID_TAIL;
      continue;
    }
    const nextCorr = tailCorrupted[nextIdx]!;
    tailCorrupted[k] = nextCorr.valid
      ? {
          valid: true,
          tokenCount: 1 + nextCorr.tokenCount,
          hasPayload: true,
        }
      : INVALID_TAIL;
    const nextUncl = tailUnclosed[nextIdx]!;
    tailUnclosed[k] =
      !hasMatchingCloseLater &&
      tokens[nextIdx]!.kind === "open" &&
      nextUncl.valid
        ? {
            valid: true,
            tokenCount: 1 + nextUncl.tokenCount,
            hasPayload: true,
          }
        : INVALID_TAIL;
  }

  // Forward pass maintaining per-pairKey open-tag counts in O(1) per token
  // (replacing O(m) array lastIndexOf/splice) so balanced pairs stay intact.
  const openTagCounts = new Map<string, number>();
  for (let k = 0; k < m; k += 1) {
    const tok = tokens[k]!;
    if (tok.kind === "close") {
      const openCount = openTagCounts.get(tok.pairKey) ?? 0;
      if (openCount > 0) {
        if (openCount === 1) openTagCounts.delete(tok.pairKey);
        else openTagCounts.set(tok.pairKey, openCount - 1);
        continue;
      }
      const validity = tailCorrupted[k]!;
      if (!validity.valid) continue;

      const prefix = text.slice(0, tok.absStart);
      const trimmedPrefix = trimUnmatchedJsonCloserBeforeLeak(prefix);
      // Require high-confidence protocol structure for a stray closing tag:
      // chained protocol tags (>=2), explicit trailing JSON payload, OR stray
      // unmatched JSON closer immediately preceding the tag (so isolated
      // literal prose like `Required closing token is </tool_call>` stays intact).
      const hasProtocolStructure =
        validity.tokenCount >= 2 ||
        validity.hasPayload ||
        trimmedPrefix.removedCloser;
      if (!hasProtocolStructure) continue;

      const cleaned = trimTrailingNewlines(trimmedPrefix.text);
      const removedBytes = Math.max(
        0,
        Buffer.byteLength(text, "utf8") - Buffer.byteLength(cleaned, "utf8"),
      );
      return {
        text: cleaned,
        stripped: cleaned !== text,
        removedBytes,
        matchedTag: tok.name,
      };
    }

    // tok.kind === "open": require an unclosed tag WITH explicit JSON payload
    // (never strip a bare literal opening tag like "Opening token is <tool_call>").
    const validity = tailUnclosed[k]!;
    if (!validity.valid || !validity.hasPayload) {
      openTagCounts.set(tok.pairKey, (openTagCounts.get(tok.pairKey) ?? 0) + 1);
      continue;
    }

    const prefix = text.slice(0, tok.absStart);
    const trimmedPrefix = trimUnmatchedJsonCloserBeforeLeak(prefix);
    const cleaned = trimTrailingNewlines(trimmedPrefix.text);
    const removedBytes = Math.max(
      0,
      Buffer.byteLength(text, "utf8") - Buffer.byteLength(cleaned, "utf8"),
    );
    return {
      text: cleaned,
      stripped: cleaned !== text,
      removedBytes,
      matchedTag: tok.name,
    };
  }

  return { text, stripped: false, removedBytes: 0 };
}

/**
 * Recursively strips leaked tail tool-call protocol fragments across selected
 * display/free-text string leaves of a parsed structured JSON object without
 * mutating the input. Pass `options.shouldSanitize` to restrict sanitization
 * to display fields while leaving control, op, ID, ref, deletion-target, and
 * verbatim evidence quote fields untouched.
 */
export function sanitizeStructuredOutput<T>(
  value: T,
  options: SanitizeStructuredOutputOptions = {},
): StructuredOutputSanitizeResult<T> {
  const shouldSanitize = options.shouldSanitize;
  const affectedFields: string[] = [];
  const matchedTagCounts: Record<string, number> = {};
  let strippedCount = 0;
  let removedBytes = 0;

  const visit = (
    node: unknown,
    fieldPath: string,
    key: string | undefined,
    parent: Readonly<Record<string, unknown>> | undefined,
  ): unknown => {
    if (typeof node === "string") {
      if (shouldSanitize && !shouldSanitize({ fieldPath, key, parent })) {
        return node;
      }
      const res = sanitizeToolCallLeakText(node);
      if (res.stripped) {
        strippedCount += 1;
        removedBytes += res.removedBytes;
        affectedFields.push(fieldPath || "$");
        if (res.matchedTag) {
          matchedTagCounts[res.matchedTag] =
            (matchedTagCounts[res.matchedTag] ?? 0) + 1;
        }
      }
      return res.text;
    }
    if (Array.isArray(node)) {
      let changed = false;
      const next = node.map((item, idx) => {
        const cleaned = visit(
          item,
          fieldPath ? `${fieldPath}[${idx}]` : `[${idx}]`,
          key,
          parent,
        );
        if (cleaned !== item) changed = true;
        return cleaned;
      });
      return changed ? next : node;
    }
    if (isRecord(node)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [childKey, item] of Object.entries(node)) {
        const cleaned = visit(
          item,
          fieldPath ? `${fieldPath}.${childKey}` : childKey,
          childKey,
          node,
        );
        if (cleaned !== item) changed = true;
        out[childKey] = cleaned;
      }
      return changed ? out : node;
    }
    return node;
  };

  const cleaned = visit(value, "", undefined, undefined) as T;
  return {
    value: cleaned,
    strippedCount,
    removedBytes,
    affectedFields,
    matchedTags: Object.keys(matchedTagCounts) as ProtocolToolTagName[],
    matchedTagCounts,
  };
}

/**
 * Reports whether `value` is a common placeholder string that models emit in
 * place of JSON `null` (`"N/A"`, `"n/a"`, `"none"`, `"null"`, `"unknown"`, `""`).
 */
export function isNullablePlaceholderString(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return NULLABLE_PLACEHOLDER_VALUES.has(value.trim().toLowerCase());
}

/**
 * Normalizes placeholder strings (`"N/A"`, `"n/a"`, `"none"`, `"null"`,
 * `"unknown"`, empty/whitespace-only) to `null`; trims non-placeholder strings
 * and leaves non-string values untouched.
 */
export function normalizeNullableStringField(
  value: string | null,
): string | null;
export function normalizeNullableStringField(value: unknown): unknown;
export function normalizeNullableStringField(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (NULLABLE_PLACEHOLDER_VALUES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}
