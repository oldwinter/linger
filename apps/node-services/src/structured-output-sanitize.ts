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

function createProtocolTagStickyRegex(index: number): RegExp {
  const re = new RegExp(ANY_PROTOCOL_TAG_SOURCE, "iyu");
  re.lastIndex = index;
  return re;
}

const TAIL_JSON_PUNCT_ONLY = /^[\s{}[\]"':,\\]*$/u;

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

/** Reports whether `column` on `line` lies inside an inline Markdown backtick span. */
function isInsideInlineBackticks(line: string, column: number): boolean {
  let openTickLen = 0;
  let i = 0;
  while (i < column) {
    if (line[i] === "\\") {
      i += 2;
      continue;
    }
    if (line[i] === "`") {
      let run = 0;
      while (i + run < line.length && line[i + run] === "`") run += 1;
      if (openTickLen === 0) {
        openTickLen = run;
      } else if (run === openTickLen) {
        openTickLen = 0;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return openTickLen > 0;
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
 * (or up to the index returned in `endIndex` when `allowTrailingTag` is true).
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
    // Expects text[i] === '"'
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
        if (i >= len) return true; // truncated escape right at EOF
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
            if (i >= len) return true; // truncated \uXXXX right at EOF
            if (!isHexDigit(text.charCodeAt(i))) return false;
            i += 1;
          }
          continue;
        }
        return false;
      }
      i += 1;
    }
    return true; // truncated string right at EOF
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
      if (i >= len) return true; // truncated literal right at EOF
      if (text[i] !== expected[k]) return false;
      i += 1;
    }
    return true;
  };

  while (stack.length > 0) {
    while (i < len && isJsonWhitespace(text.charCodeAt(i))) i += 1;
    if (i >= len) return len; // valid truncated JSON prefix at EOF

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
      // top.state === "value"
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
      // top.state === "val_or_end" || top.state === "val"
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

function matchProtocolTagAt(
  text: string,
  index: number,
): { readonly tag: ParsedProtocolTag; readonly end: number } | undefined {
  const match = createProtocolTagStickyRegex(index).exec(text);
  if (!match) return undefined;
  return {
    tag: parseProtocolTagMatch(match),
    end: index + match[0].length,
  };
}

/**
 * Checks whether `tail` starting at a mismatched/stray closing protocol tag
 * consists exclusively of leaked protocol tags and broken/strict JSON payload
 * through EOF, with zero normal prose resuming.
 */
function isMismatchedClosingTail(tail: string): boolean {
  let pos = 0;
  const len = tail.length;
  // Consume one or more stray closing tags and interstitial JSON punctuation.
  while (pos < len) {
    const atTag = matchProtocolTagAt(tail, pos);
    if (atTag && atTag.tag.kind === "close") {
      pos = atTag.end;
      continue;
    }
    const ch = tail[pos]!;
    if (/[\s{}[\]"':,\\]/u.test(ch)) {
      pos += 1;
      continue;
    }
    break;
  }
  if (pos === len) return true;
  if (tail[pos] !== "<") {
    return false;
  }
  return isProtocolFragmentTailAfterCorruption(tail, pos);
}

/**
 * After a proven mismatched closing protocol tag, allows subsequent leaked
 * protocol fragments (e.g. `<tool_call>{...` or `<tool_call>{...}</tool_call>`)
 * ONLY when every non-tag segment is strictly JSON or JSON punctuation through EOF.
 */
function isProtocolFragmentTailAfterCorruption(
  tail: string,
  startPos: number,
): boolean {
  let pos = startPos;
  const len = tail.length;
  while (pos < len) {
    while (pos < len && isJsonWhitespace(tail.charCodeAt(pos))) pos += 1;
    if (pos === len) return true;
    const atTag = matchProtocolTagAt(tail, pos);
    if (!atTag) {
      return TAIL_JSON_PUNCT_ONLY.test(tail.slice(pos));
    }
    pos = atTag.end;
    if (atTag.tag.kind === "close") {
      continue;
    }
    while (pos < len && isJsonWhitespace(tail.charCodeAt(pos))) pos += 1;
    if (pos === len) return true;
    if (tail[pos] === "<") continue;
    const nextPos = scanStrictJsonPrefix(tail, pos, true);
    if (nextPos === undefined) return false;
    pos = nextPos;
  }
  return true;
}

/**
 * Checks whether `tail` starting at an opening protocol tag is a high-confidence
 * UNCLOSED protocol leak right at the end of the string:
 * - Must NEVER be closed by a matching closing tag (paired examples like
 *   `<tool_call>{"x":1}</tool_call>` are always preserved).
 * - Everything after the opening tag through EOF must be empty/whitespace or
 *   strictly a JSON object/array (or truncated JSON prefix) with zero trailing
 *   natural language prose or subsequent Markdown lines.
 */
function isUnclosedOpeningTail(
  tail: string,
  openingTag: ParsedProtocolTag,
  openingEnd: number,
): boolean {
  const afterOpen = tail.slice(openingEnd);
  // Preserve any paired tag example (e.g. `<tool_call>{"x":1}</tool_call>`).
  for (const match of afterOpen.matchAll(createProtocolTagGlobalRegex())) {
    const parsed = parseProtocolTagMatch(match);
    if (parsed.kind === "close" && parsed.pairKey === openingTag.pairKey) {
      return false;
    }
  }
  let pos = openingEnd;
  const len = tail.length;
  while (pos < len) {
    while (pos < len && isJsonWhitespace(tail.charCodeAt(pos))) pos += 1;
    if (pos === len) return true;
    if (tail[pos] === "<") {
      const nextTag = matchProtocolTagAt(tail, pos);
      if (!nextTag || nextTag.tag.kind !== "open") return false;
      // Ensure chained opening tags are also unclosed.
      for (const m of tail
        .slice(nextTag.end)
        .matchAll(createProtocolTagGlobalRegex())) {
        const parsed = parseProtocolTagMatch(m);
        if (parsed.kind === "close" && parsed.pairKey === nextTag.tag.pairKey) {
          return false;
        }
      }
      pos = nextTag.end;
      continue;
    }
    const nextPos = scanStrictJsonPrefix(tail, pos, true);
    if (nextPos === undefined) return false;
    pos = nextPos;
  }
  return true;
}

function countChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ch) count += 1;
  }
  return count;
}

function countUnescapedQuotes(text: string): number {
  let count = 0;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') count += 1;
  }
  return count;
}

/**
 * Trims stray unmatched JSON closer tokens (`"}`, `}]}` etc.) emitted right
 * before a leaked closing XML tag without disturbing balanced JSON or Markdown.
 */
function trimUnmatchedJsonCloserBeforeLeak(prefix: string): string {
  let trimmed = prefix.replace(/[ \t]+$/u, "");
  const lineStart = trimmed.lastIndexOf("\n") + 1;
  let line = trimmed.slice(lineStart);
  let stripped = false;
  while (line.length > 0) {
    const last = line[line.length - 1]!;
    if (last === "}" && countChar(line, "}") > countChar(line, "{")) {
      line = line.slice(0, -1);
      stripped = true;
      continue;
    }
    if (last === "]" && countChar(line, "]") > countChar(line, "[")) {
      line = line.slice(0, -1);
      stripped = true;
      continue;
    }
    if (last === '"') {
      const escapedByBackslash =
        line.length >= 2 &&
        line[line.length - 2] === "\\" &&
        (line.length < 3 || line[line.length - 3] !== "\\");
      if (escapedByBackslash) {
        line = line.slice(0, -2);
        stripped = true;
        continue;
      }
      if (countUnescapedQuotes(line) % 2 === 1) {
        line = line.slice(0, -1);
        stripped = true;
        continue;
      }
    }
    break;
  }
  trimmed = `${trimmed.slice(0, lineStart)}${line}`;
  return stripped ? trimmed.replace(/[ \t]+$/u, "") : trimmed;
}

/**
 * Strips high-confidence small-model raw XML/sentinel tool-call protocol
 * fragments leaked at the very tail of a free-text string (e.g.
 * `"}]}</arg_value></tool_call><tool_call>{"`), while preserving:
 * - paired/balanced tags (`<tool_call>{"x":1}</tool_call>`)
 * - natural-language continuations or subsequent lines
 * - fenced code blocks, 4-space/tab indented code blocks, and inline backticks
 * - balanced JSON and standard HTML/Markdown tags.
 */
export function sanitizeToolCallLeakText(
  text: string,
): ToolCallLeakSanitizeResult {
  if (!text.includes("<")) {
    return { text, stripped: false, removedBytes: 0 };
  }

  const lines = text.split("\n");
  let fence: string | undefined;
  let lineOffset = 0;
  const openTagStack: string[] = [];

  for (const line of lines) {
    const state = advanceFenceState(line, fence);
    fence = state.fence;
    const isCodeLine =
      state.isFenceLine || fence !== undefined || INDENTED_CODE_LINE.test(line);

    if (!isCodeLine && line.includes("<")) {
      for (const match of line.matchAll(createProtocolTagGlobalRegex())) {
        const col = match.index;
        if (isInsideInlineBackticks(line, col)) continue;
        const parsed = parseProtocolTagMatch(match);
        const absIndex = lineOffset + col;
        const tail = text.slice(absIndex);

        if (parsed.kind === "close") {
          const stackIndex = openTagStack.lastIndexOf(parsed.pairKey);
          if (stackIndex >= 0) {
            // Legitimately closes an earlier paired opening tag; never strip.
            openTagStack.splice(stackIndex, 1);
            continue;
          }
          if (!isMismatchedClosingTail(tail)) continue;
        } else {
          if (!isUnclosedOpeningTail(tail, parsed, match[0].length)) {
            openTagStack.push(parsed.pairKey);
            continue;
          }
        }

        const cleaned = trimUnmatchedJsonCloserBeforeLeak(
          text.slice(0, absIndex),
        ).replace(/\n+$/u, "");
        const removedBytes = Math.max(
          0,
          Buffer.byteLength(text, "utf8") - Buffer.byteLength(cleaned, "utf8"),
        );
        return {
          text: cleaned,
          stripped: cleaned !== text,
          removedBytes,
          matchedTag: parsed.name,
        };
      }
    }
    lineOffset += line.length + 1;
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
