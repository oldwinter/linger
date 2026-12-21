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

// Explicit LLM tool-call protocol markup leaked by small models inside JSON
// string values (never standard HTML/Markdown tags like <details> or <summary>).
const ANY_PROTOCOL_TAG_SOURCE =
  "<\\/(arg_value|arg_key|tool_call|tool_response|function_call|tool_use)>|<(tool_call|arg_key|arg_value|tool_response|function_call|tool_use)(?:\\s[^>]*)?>|<\\|\\/(tool_call)\\|>|<\\|(tool_calls_section_end|call_end)\\|>|<\\|(tool_call|tool_calls_section_begin|call_begin)\\|>";

function createProtocolTagGlobalRegex(): RegExp {
  return new RegExp(ANY_PROTOCOL_TAG_SOURCE, "giu");
}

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

function parseProtocolTagMatch(match: RegExpMatchArray): ParsedProtocolTag {
  if (match[1]) {
    const name = match[1].toLowerCase() as ProtocolToolTagName;
    return { kind: "close", name, pairKey: `xml:${name}` };
  }
  if (match[2]) {
    const name = match[2].toLowerCase() as ProtocolToolTagName;
    return { kind: "open", name, pairKey: `xml:${name}` };
  }
  if (match[3]) {
    return { kind: "close", name: "tool_call", pairKey: "pipe:tool_call" };
  }
  if (match[4]) {
    const name = match[4].toLowerCase() as ProtocolToolTagName;
    return {
      kind: "close",
      name,
      pairKey: name === "call_end" ? "pipe:call" : "pipe:tool_calls_section",
    };
  }
  const name = match[5]!.toLowerCase() as ProtocolToolTagName;
  return {
    kind: "open",
    name,
    pairKey:
      name === "tool_call"
        ? "pipe:tool_call"
        : name === "call_begin"
          ? "pipe:call"
          : "pipe:tool_calls_section",
  };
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

type JsonContainerFrame =
  | {
      type: "obj";
      state: "key_or_end" | "key" | "colon" | "value" | "comma_or_end";
    }
  | { type: "arr"; state: "val_or_end" | "val" | "comma_or_end" };

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isJsonPunctChar(code: number): boolean {
  // { } [ ] " ' : , \
  return (
    code === 0x7b ||
    code === 0x7d ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x3a ||
    code === 0x2c ||
    code === 0x5c
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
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
): number | undefined {
  let i = startIndex;
  const len = text.length;
  while (i < len && isJsonWhitespace(text.charCodeAt(i))) i += 1;
  if (i >= len) return len;

  const first = text[i]!;
  if (first !== "{" && first !== "[") return undefined;

  const stack: JsonContainerFrame[] = [
    first === "{"
      ? { type: "obj", state: "key_or_end" }
      : { type: "arr", state: "val_or_end" },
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
      stack.push({ type: "obj", state: "key_or_end" });
      i += 1;
    } else if (ch === "[") {
      stack.push({ type: "arr", state: "val_or_end" });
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

/**
 * Single-pass O(n) tokenization of all protocol tags outside fenced code
 * blocks, 4-space/tab indented code blocks, and inline Markdown backticks.
 */
function tokenizeProtocolTags(text: string): ProtocolToken[] {
  const tokens: ProtocolToken[] = [];
  const lines = text.split("\n");
  let fence: string | undefined;
  let lineOffset = 0;

  for (const line of lines) {
    const state = advanceFenceState(line, fence);
    fence = state.fence;
    const isCodeLine =
      state.isFenceLine || fence !== undefined || INDENTED_CODE_LINE.test(line);

    if (!isCodeLine && line.includes("<")) {
      // Single forward pointer tracking inline backticks across the line in O(line.length).
      let tickScan = 0;
      let openTickLen = 0;
      for (const match of line.matchAll(createProtocolTagGlobalRegex())) {
        const col = match.index;
        while (tickScan < col) {
          if (line[tickScan] === "\\") {
            tickScan += 2;
            continue;
          }
          if (line[tickScan] === "`") {
            let run = 0;
            while (tickScan + run < line.length && line[tickScan + run] === "`")
              run += 1;
            if (openTickLen === 0) {
              openTickLen = run;
            } else if (run === openTickLen) {
              openTickLen = 0;
            }
            tickScan += run;
            continue;
          }
          tickScan += 1;
        }
        if (openTickLen > 0) continue;
        const parsed = parseProtocolTagMatch(match);
        tokens.push({
          ...parsed,
          absStart: lineOffset + col,
          absEnd: lineOffset + col + match[0].length,
        });
      }
    }
    lineOffset += line.length + 1;
  }

  return tokens;
}

/**
 * Strips stray unmatched JSON closer tokens (`"}`, `\" }`, `}]}`) right before
 * a leaked protocol suffix in O(n) while respecting cross-line JSON objects,
 * arrays, and double-quoted string literals (preserving valid JSON such as
 * `{"marker":"}"}` and multi-line JSON objects).
 */
function trimUnmatchedJsonCloserBeforeLeak(prefix: string): {
  readonly text: string;
  readonly removedCloser: boolean;
} {
  const trimmedRight = prefix.replace(/[ \t]+$/u, "");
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
    const afterQuote = trimmedRight.slice(stringStart + 1);
    if (/^[}\]\s]*$/u.test(afterQuote) && /[}\]]/u.test(afterQuote)) {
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
    text: removedCloser ? next.replace(/[ \t]+$/u, "") : trimmedRight,
    removedCloser,
  };
}

/**
 * Strips high-confidence small-model raw XML/sentinel tool-call protocol
 * fragments leaked at the very tail of a free-text string (e.g.
 * `"}]}</arg_value></tool_call><tool_call>{"` or `<tool_call>{"x":1}`) in
 * linear O(n) time, while preserving:
 * - isolated literal tags in prose (`Required closing token is </tool_call>`,
 *   `Opening token is <tool_call>`)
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

  for (let k = m - 1; k >= 0; k -= 1) {
    const tok = tokens[k]!;
    const nextLimit = k + 1 < m ? tokens[k + 1]!.absStart : len;

    if (tok.kind === "close") {
      let p = tok.absEnd;
      let sawNonWsPunct = false;
      while (p < nextLimit) {
        const code = text.charCodeAt(p);
        if (isJsonWhitespace(code)) {
          p += 1;
          continue;
        }
        if (isJsonPunctChar(code)) {
          sawNonWsPunct = true;
          p += 1;
          continue;
        }
        break;
      }
      if (p < nextLimit) {
        tailCorrupted[k] = INVALID_TAIL;
      } else if (k + 1 === m) {
        tailCorrupted[k] = {
          valid: true,
          tokenCount: 1,
          hasPayload: sawNonWsPunct,
        };
      } else {
        const next = tailCorrupted[k + 1]!;
        tailCorrupted[k] = next.valid
          ? {
              valid: true,
              tokenCount: 1 + next.tokenCount,
              hasPayload: sawNonWsPunct || next.hasPayload,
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
    const jsonEnd = scanStrictJsonPrefix(text, p, true);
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

  // Forward pass maintaining the open-tag stack so balanced pairs stay intact.
  const openTagStack: string[] = [];
  for (let k = 0; k < m; k += 1) {
    const tok = tokens[k]!;
    if (tok.kind === "close") {
      const stackIdx = openTagStack.lastIndexOf(tok.pairKey);
      if (stackIdx >= 0) {
        openTagStack.splice(stackIdx, 1);
        continue;
      }
      const validity = tailCorrupted[k]!;
      if (!validity.valid) continue;

      const prefix = text.slice(0, tok.absStart);
      const trimmedPrefix = trimUnmatchedJsonCloserBeforeLeak(prefix);
      // Require high-confidence protocol structure for a stray closing tag:
      // chained protocol tags (>=2), non-empty trailing JSON payload/punct, OR
      // stray unmatched JSON closer immediately preceding the tag (so isolated
      // literal prose like "Required closing token is </tool_call>" stays intact).
      const hasProtocolStructure =
        validity.tokenCount >= 2 ||
        validity.hasPayload ||
        trimmedPrefix.removedCloser;
      if (!hasProtocolStructure) continue;

      const cleaned = trimmedPrefix.text.replace(/\n+$/u, "");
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
      openTagStack.push(tok.pairKey);
      continue;
    }

    const prefix = text.slice(0, tok.absStart);
    const trimmedPrefix = trimUnmatchedJsonCloserBeforeLeak(prefix);
    const cleaned = trimmedPrefix.text.replace(/\n+$/u, "");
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
