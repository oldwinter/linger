import { isRecord } from "@linger/service-kit";

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;

// Explicit LLM tool-call protocol markup leaked by small models inside JSON
// string values (never standard HTML/Markdown tags like <details> or <summary>).
const CLOSING_TOOL_TAG =
  /<\/(?:arg_value|arg_key|tool_call|tool_response|function_call|tool_use)>|<\|\/(?:tool_call|tool_calls_section_end|call_end)\|>|<\|(?:tool_calls_section_end|call_end)\|>/iu;
const OPENING_TOOL_TAG =
  /<(?:tool_call|arg_key|arg_value|tool_response|function_call|tool_use)(?:\s[^>]*)?>|<\|(?:tool_call|tool_calls_section_begin|call_begin)\|>/iu;
const ANY_TOOL_TAG_GLOBAL =
  /<\/(?:arg_value|arg_key|tool_call|tool_response|function_call|tool_use)>|<(?:tool_call|arg_key|arg_value|tool_response|function_call|tool_use)(?:\s[^>]*)?>|<\|\/?(?:tool_call|tool_calls_section_begin|tool_calls_section_end|call_begin|call_end)\|>/giu;

const TAIL_CLOSING_RUN =
  /^(?:<\/(?:arg_value|arg_key|tool_call|tool_response|function_call|tool_use)>|<\|\/(?:tool_call|tool_calls_section_end|call_end)\|>|<\|(?:tool_calls_section_end|call_end)\|>|[\s{}[\]"':,\\])+/iu;
const TAIL_JSON_PUNCT_ONLY = /^[\s{}[\]"':,\\]*$/u;
const OPENING_TAG_PAYLOAD_START =
  /^\s*(?:[{["]|<(?:tool_call|arg_key|arg_value|tool_response|function_call|tool_use)\b|<\/(?:arg_value|arg_key|tool_call|tool_response|function_call|tool_use)>|<\|\/?(?:tool_call|tool_calls_section_begin|tool_calls_section_end|call_begin|call_end)\|>|$)/iu;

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

export interface ToolCallLeakSanitizeResult {
  readonly text: string;
  readonly stripped: boolean;
  readonly removedBytes: number;
  readonly matchedTag?: string;
}

export interface StructuredOutputSanitizeResult<T> {
  readonly value: T;
  readonly strippedCount: number;
  readonly removedBytes: number;
  readonly affectedFields: readonly string[];
  readonly matchedTags: readonly string[];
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

/**
 * Checks whether `tail` (starting at a matched tool-call protocol tag) consists
 * strictly of leaked tool-call markup and partial JSON payload through EOF,
 * without normal prose resuming after the tags.
 */
function isLeakedToolCallTail(tail: string): boolean {
  let rest = tail;
  const closingPrefix = TAIL_CLOSING_RUN.exec(rest);
  if (closingPrefix) {
    rest = rest.slice(closingPrefix[0].length);
    if (rest.length === 0) return true;
  }
  const opening = OPENING_TOOL_TAG.exec(rest);
  if (!opening || opening.index !== 0) {
    return false;
  }
  const afterOpen = rest.slice(opening[0].length);
  if (!OPENING_TAG_PAYLOAD_START.test(afterOpen)) {
    return false;
  }
  // If a closing tool tag appears after an opening tag, ensure no normal prose
  // continues past the final closing tag.
  let lastCloseEnd = -1;
  for (const match of afterOpen.matchAll(ANY_TOOL_TAG_GLOBAL)) {
    if (CLOSING_TOOL_TAG.test(match[0])) {
      lastCloseEnd = match.index + match[0].length;
    } else if (OPENING_TOOL_TAG.test(match[0])) {
      // A subsequent opening tag starts another leaked call fragment.
      lastCloseEnd = -1;
    }
  }
  if (lastCloseEnd >= 0) {
    return TAIL_JSON_PUNCT_ONLY.test(afterOpen.slice(lastCloseEnd));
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
 * Strips small-model raw XML tool-call tag fragments leaked at the tail of a
 * structured JSON string field (e.g. `"} ]}</arg_value></tool_call><tool_call>{"`),
 * while preserving fenced code blocks, inline backticks, balanced JSON, and
 * normal Markdown prose.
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

  for (const line of lines) {
    const state = advanceFenceState(line, fence);
    fence = state.fence;
    if (!state.isFenceLine && fence === undefined && line.includes("<")) {
      for (const match of line.matchAll(ANY_TOOL_TAG_GLOBAL)) {
        const col = match.index;
        if (isInsideInlineBackticks(line, col)) continue;
        const absIndex = lineOffset + col;
        const tail = text.slice(absIndex);
        if (!isLeakedToolCallTail(tail)) continue;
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
          matchedTag: match[0].toLowerCase(),
        };
      }
    }
    lineOffset += line.length + 1;
  }

  return { text, stripped: false, removedBytes: 0 };
}

/**
 * Recursively strips leaked tail tool-call XML fragments across every string
 * leaf of a parsed structured JSON object without mutating the input.
 */
export function sanitizeStructuredOutput<T>(
  value: T,
): StructuredOutputSanitizeResult<T> {
  const affectedFields: string[] = [];
  const matchedTagSet = new Set<string>();
  let strippedCount = 0;
  let removedBytes = 0;

  const visit = (node: unknown, fieldPath: string): unknown => {
    if (typeof node === "string") {
      const res = sanitizeToolCallLeakText(node);
      if (res.stripped) {
        strippedCount += 1;
        removedBytes += res.removedBytes;
        affectedFields.push(fieldPath || "$");
        if (res.matchedTag) matchedTagSet.add(res.matchedTag);
      }
      return res.text;
    }
    if (Array.isArray(node)) {
      let changed = false;
      const next = node.map((item, idx) => {
        const cleaned = visit(
          item,
          fieldPath ? `${fieldPath}[${idx}]` : `[${idx}]`,
        );
        if (cleaned !== item) changed = true;
        return cleaned;
      });
      return changed ? next : node;
    }
    if (isRecord(node)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node)) {
        const cleaned = visit(item, fieldPath ? `${fieldPath}.${key}` : key);
        if (cleaned !== item) changed = true;
        out[key] = cleaned;
      }
      return changed ? out : node;
    }
    return node;
  };

  const cleaned = visit(value, "") as T;
  return {
    value: cleaned,
    strippedCount,
    removedBytes,
    affectedFields,
    matchedTags: [...matchedTagSet],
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
export function normalizeNullableStringField(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (NULLABLE_PLACEHOLDER_VALUES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}
