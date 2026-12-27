import type {
  CommandOption,
  OutputBudgetOptions,
} from "./command-definition.js";
import { echo, invalidFlag } from "./input-issues.js";

export type { OutputBudgetOptions };

export const GLOBAL_OUTPUT_OPTIONS: Readonly<Record<string, CommandOption>> = {
  "--fields": {
    description: "Comma-separated field paths to include in JSON output.",
  },
  "--compact": {
    description: "Strip null/empty noise and emit compact single-line JSON.",
    boolean: true,
  },
  "--max-tokens": {
    description:
      "Bound JSON output to an estimated token budget (integer >= 64).",
  },
};

export interface BudgetTruncationMeta {
  readonly truncated: true;
  readonly max_tokens: number;
  readonly estimated_tokens: number;
  readonly omitted_items: number;
  readonly narrowing_hint: string;
}

export const MIN_MAX_TOKENS = 64;
export const BUDGET_NARROWING_HINT =
  "Use --fields, --compact, or pagination/filters to stay within budget.";
export const COMPACT_BUDGET_NARROWING_HINT = "Use --fields.";

const FAST_PATH_BYTE_MARGIN = 16;
const CAMEL_PROTECTED_KEY_RE =
  /^[a-z][a-zA-Z0-9]*(?:Id|Ids|Cursor|At|Version)$/u;

const MAX_FIELD_PATHS = 64;
const MAX_FIELD_DEPTH = 8;
const FIELD_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;
const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const COMPACT_PRESERVED_KEYS = new Set(["id", "status", "error", "_budget"]);

const FREE_TEXT_KEYS = new Set([
  "excerpt",
  "summary",
  "description",
  "content",
  "body",
  "text",
  "message",
  "payload",
  "error_summary",
  "errorSummary",
  "details",
  "notes",
  "markdown",
  "html",
  "snippet",
  "preview",
  "reason",
  "prompt",
  "output",
  "stdout",
  "stderr",
  "raw",
  "diff",
  "patch",
  "traceback",
  "stack",
]);

const PROTECTED_STRING_KEYS = new Set([
  "id",
  "ids",
  "seq",
  "type",
  "kind",
  "status",
  "state",
  "code",
  "occurred_at",
  "created_at",
  "updated_at",
  "expires_at",
  "next_cursor",
  "cursor",
  "next_page_token",
  "nextPageToken",
  "has_more",
  "hasMore",
  "version",
  "revision",
]);

const CORE_ENVELOPE_KEYS = new Set([
  "id",
  "seq",
  "type",
  "occurred_at",
  "occurredAt",
]);
const CORE_SCOPE_KEYS = new Set(["room_id", "roomId"]);
const PRIMARY_METADATA_KEYS = new Set([
  "status",
  "error",
  "next_cursor",
  "nextCursor",
  "cursor",
  "has_more",
  "hasMore",
  "next_page_token",
  "nextPageToken",
]);

const SOFT_TRUNCATE_PREFIX_CHARS = 9;
const SOFT_TRUNCATE_MIN_LENGTH = SOFT_TRUNCATE_PREFIX_CHARS + 4;

const PRIMARY_LIST_KEYS = [
  "items",
  "matches",
  "goals",
  "messages",
  "rooms",
  "documents",
  "results",
  "data",
  "agents",
  "routines",
  "runs",
  "webhooks",
  "deliveries",
  "tasks",
  "work_items",
  "meetings",
  "tracking_items",
  "models",
  "widgets",
  "annotations",
  "pins",
  "side_chats",
  "connections",
  "tools",
  "backends",
  "suggestions",
  "askers",
  "bindings",
  "threads",
  "servers",
  "checks",
  "files",
  "templates",
  "avatars",
] as const;

const PAGINATION_META_KEYS = new Set([
  "next_cursor",
  "cursor",
  "has_more",
  "total",
  "total_count",
  "total_matches",
  "count",
  "limit",
  "offset",
  "page",
  "next_page_token",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasOutputBudgetOptions(
  options: OutputBudgetOptions | undefined,
): boolean {
  return Boolean(
    options &&
    ((options.fields && options.fields.length > 0) ||
      options.compact === true ||
      options.maxTokens !== undefined),
  );
}

function isHexCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isSurrogateEscapeAt(json: string, idx: number, end: number): boolean {
  if (idx + 5 >= end) return false;
  if (json.charCodeAt(idx + 1) !== 117) return false; // 'u'
  const d = json.charCodeAt(idx + 2);
  if (d !== 100 && d !== 68) return false; // 'd' | 'D'
  const second = json.charCodeAt(idx + 3);
  const validSecond =
    second === 56 ||
    second === 57 ||
    (second >= 65 && second <= 70) ||
    (second >= 97 && second <= 102);
  if (!validSecond) return false;
  return (
    isHexCode(json.charCodeAt(idx + 4)) && isHexCode(json.charCodeAt(idx + 5))
  );
}

function sanitizeMalformedSurrogateValuesInJson(json: string): string {
  // V8 JSON.stringify emits \ud800..\udfff only for unpaired UTF-16 surrogates.
  // Scan JSON strings in one O(N) linear pass (zero regex backtracking) and
  // normalize lone surrogates ONLY in string values, leaving object keys as
  // valid ASCII \ud800 escapes so distinct keys like "\ud800" and "\ufffd"
  // never collide into duplicate JSON object keys.
  if (!json.includes("\\ud") && !json.includes("\\uD")) return json;

  const len = json.length;
  let out: string[] | null = null;
  let lastCopied = 0;
  let i = 0;

  while (i < len) {
    if (json.charCodeAt(i) !== 34) {
      i += 1;
      continue;
    }

    const strStart = i;
    let j = i + 1;
    let hasLoneSurrogate = false;
    while (j < len) {
      const code = json.charCodeAt(j);
      if (code === 92) {
        if (!hasLoneSurrogate && isSurrogateEscapeAt(json, j, len)) {
          hasLoneSurrogate = true;
        }
        j += 2;
        continue;
      }
      if (code === 34) break;
      j += 1;
    }
    const strEnd = j;
    i = strEnd + 1;

    if (!hasLoneSurrogate) continue;

    // Skip optional whitespace after the closing quote to check if this string
    // is an object key (followed by ':').
    let nextIdx = i;
    while (nextIdx < len) {
      const ws = json.charCodeAt(nextIdx);
      if (ws === 32 || ws === 9 || ws === 10 || ws === 13) {
        nextIdx += 1;
      } else {
        break;
      }
    }
    if (nextIdx < len && json.charCodeAt(nextIdx) === 58) {
      continue;
    }

    out ??= [];
    let sliceStart = lastCopied;
    let k = strStart + 1;
    while (k < strEnd) {
      if (json.charCodeAt(k) === 92) {
        if (isSurrogateEscapeAt(json, k, strEnd)) {
          out.push(json.slice(sliceStart, k), "\uFFFD");
          k += 6;
          sliceStart = k;
          continue;
        }
        k += 2;
        continue;
      }
      k += 1;
    }
    lastCopied = sliceStart;
  }

  if (out === null) return json;
  out.push(json.slice(lastCopied));
  return out.join("");
}

function normalizeStringWellFormed(text: string): string {
  return text.isWellFormed() ? text : text.toWellFormed();
}

function isObjectOrFunction(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

function unboxJsonPrimitive(value: object): unknown {
  if (value instanceof Number) return Number(value);
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return Boolean(value);
  if (value instanceof BigInt) return value.valueOf();
  return value;
}

type ResolvedJsonValue =
  | { readonly done: true; readonly value: unknown; readonly omit?: boolean }
  | {
      readonly done: false;
      readonly source: object;
      readonly trackedAncestors: readonly object[];
    };

function resolveJsonPrimitiveOrContainer(
  raw: unknown,
  key: string,
  ancestors: ReadonlySet<object>,
): ResolvedJsonValue {
  let curr: unknown = raw;
  const rawObj: object | null = isObjectOrFunction(raw) ? raw : null;

  // Follow ECMA-262 SerializeJSONProperty order:
  // 1. Invoke toJSON(key) at most once on any non-null object or function.
  if (rawObj !== null) {
    try {
      const toJson = (rawObj as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") {
        curr = (toJson as (this: object, k: string) => unknown).call(
          rawObj,
          key,
        );
      }
    } catch {
      return { done: true, value: "[Unserializable]" };
    }
  }

  // 2. Unbox boxed primitives (including those returned by toJSON()).
  if (curr !== null && typeof curr === "object") {
    try {
      curr = unboxJsonPrimitive(curr);
    } catch {
      return { done: true, value: "[Unserializable]" };
    }
  }

  // 3. Emit/omit primitives immediately (supports key-aware toJSON returning a
  //    primitive on nested keys without false cycle detection).
  if (typeof curr === "bigint") {
    return { done: true, value: curr.toString() };
  }
  if (
    curr === undefined ||
    typeof curr === "function" ||
    typeof curr === "symbol"
  ) {
    return { done: true, value: null, omit: true };
  }
  if (typeof curr === "string") {
    return { done: true, value: normalizeStringWellFormed(curr) };
  }
  if (curr === null || typeof curr !== "object") {
    return { done: true, value: curr };
  }

  // 4. Track both raw input object/function and resolved container as active
  //    ancestors so toJSON() returning a fresh wrapper object referencing an
  //    ancestor terminates immediately instead of spinning.
  if ((rawObj !== null && ancestors.has(rawObj)) || ancestors.has(curr)) {
    return { done: true, value: "[Circular]" };
  }

  const trackedAncestors: object[] =
    rawObj !== null && rawObj !== curr ? [rawObj, curr] : [curr];
  return { done: false, source: curr, trackedAncestors };
}

const PRE_SCAN_MAX_DEPTH = 512;

function needsIterativeJsonStringify(value: unknown): boolean {
  if (typeof value === "bigint") return true;
  if (!isObjectOrFunction(value)) return false;

  const hasCustomToJson = (obj: object): boolean => {
    const toJson = (obj as { toJSON?: unknown }).toJSON;
    return typeof toJson === "function" && toJson !== Date.prototype.toJSON;
  };

  try {
    if (hasCustomToJson(value)) return true;
    if (typeof value === "function") return false;

    const ancestors = new Set<object>([value]);
    const safeVisited = new Set<object>();
    type ScanFrame =
      | {
          readonly kind: "array";
          readonly source: readonly unknown[];
          index: number;
        }
      | {
          readonly kind: "object";
          readonly source: Record<string, unknown>;
          readonly keys: readonly string[];
          index: number;
        };

    const stack: ScanFrame[] = [
      Array.isArray(value)
        ? { kind: "array", source: value, index: 0 }
        : {
            kind: "object",
            source: value as Record<string, unknown>,
            keys: Object.keys(value),
            index: 0,
          },
    ];

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      let child: unknown;
      if (frame.kind === "array") {
        if (frame.index >= frame.source.length) {
          ancestors.delete(frame.source);
          safeVisited.add(frame.source);
          stack.pop();
          continue;
        }
        child = frame.source[frame.index];
        frame.index += 1;
      } else {
        if (frame.index >= frame.keys.length) {
          ancestors.delete(frame.source);
          safeVisited.add(frame.source);
          stack.pop();
          continue;
        }
        const key = frame.keys[frame.index]!;
        frame.index += 1;
        child = frame.source[key];
      }

      if (typeof child === "bigint") return true;
      if (!isObjectOrFunction(child)) continue;
      if (hasCustomToJson(child)) return true;
      if (typeof child === "function") continue;
      if (ancestors.has(child)) return true;
      if (safeVisited.has(child)) continue;
      if (stack.length >= PRE_SCAN_MAX_DEPTH) return true;

      ancestors.add(child);
      if (Array.isArray(child)) {
        stack.push({ kind: "array", source: child, index: 0 });
      } else {
        stack.push({
          kind: "object",
          source: child as Record<string, unknown>,
          keys: Object.keys(child),
          index: 0,
        });
      }
    }
    return false;
  } catch {
    return true;
  }
}

function serializeResolvedPrimitive(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  return "null";
}

function stringifyJsonIterative(value: unknown): string {
  const ancestors = new Set<object>();
  const rootResolved = resolveJsonPrimitiveOrContainer(value, "", ancestors);
  if (rootResolved.done) {
    return serializeResolvedPrimitive(rootResolved.value);
  }

  type StringifyFrame =
    | {
        readonly kind: "array";
        readonly source: readonly unknown[];
        readonly trackedAncestors: readonly object[];
        index: number;
      }
    | {
        readonly kind: "object";
        readonly source: Record<string, unknown>;
        readonly keys: readonly string[];
        readonly trackedAncestors: readonly object[];
        index: number;
        emitted: boolean;
      };

  const parts: string[] = [];
  const stack: StringifyFrame[] = [];
  const pushContainer = (
    obj: object,
    trackedAncestors: readonly object[],
  ): void => {
    for (const anc of trackedAncestors) ancestors.add(anc);
    if (Array.isArray(obj)) {
      parts.push("[");
      stack.push({ kind: "array", source: obj, trackedAncestors, index: 0 });
    } else {
      parts.push("{");
      stack.push({
        kind: "object",
        source: obj as Record<string, unknown>,
        keys: Object.keys(obj),
        trackedAncestors,
        index: 0,
        emitted: false,
      });
    }
  };

  pushContainer(rootResolved.source, rootResolved.trackedAncestors);

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.source.length) {
        parts.push("]");
        for (const anc of frame.trackedAncestors) ancestors.delete(anc);
        stack.pop();
        continue;
      }
      const idx = frame.index;
      frame.index += 1;
      if (idx > 0) parts.push(",");
      const resolved = resolveJsonPrimitiveOrContainer(
        frame.source[idx],
        String(idx),
        ancestors,
      );
      if (resolved.done) {
        parts.push(serializeResolvedPrimitive(resolved.value));
      } else {
        pushContainer(resolved.source, resolved.trackedAncestors);
      }
    } else {
      if (frame.index >= frame.keys.length) {
        parts.push("}");
        for (const anc of frame.trackedAncestors) ancestors.delete(anc);
        stack.pop();
        continue;
      }
      const key = frame.keys[frame.index]!;
      frame.index += 1;
      let propValue: unknown;
      try {
        propValue = frame.source[key];
      } catch {
        if (frame.emitted) parts.push(",");
        frame.emitted = true;
        parts.push(JSON.stringify(key), ':"[Unserializable]"');
        continue;
      }
      const resolved = resolveJsonPrimitiveOrContainer(
        propValue,
        key,
        ancestors,
      );
      if (resolved.done) {
        if (resolved.omit) continue;
        if (frame.emitted) parts.push(",");
        frame.emitted = true;
        parts.push(
          JSON.stringify(key),
          ":",
          serializeResolvedPrimitive(resolved.value),
        );
      } else {
        if (frame.emitted) parts.push(",");
        frame.emitted = true;
        parts.push(JSON.stringify(key), ":");
        pushContainer(resolved.source, resolved.trackedAncestors);
      }
    }
  }

  return parts.join("");
}

function normalizeForJsonIterative(value: unknown): unknown {
  const ancestors = new Set<object>();
  const rootResolved = resolveJsonPrimitiveOrContainer(value, "", ancestors);
  if (rootResolved.done) {
    return rootResolved.value;
  }

  type NormFrame =
    | {
        readonly kind: "array";
        readonly source: readonly unknown[];
        readonly target: unknown[];
        readonly trackedAncestors: readonly object[];
        index: number;
      }
    | {
        readonly kind: "object";
        readonly source: Record<string, unknown>;
        readonly keys: readonly string[];
        readonly target: Record<string, unknown>;
        readonly trackedAncestors: readonly object[];
        index: number;
      };

  const rootObject = rootResolved.source;
  for (const anc of rootResolved.trackedAncestors) ancestors.add(anc);
  const rootOut: unknown[] | Record<string, unknown> = Array.isArray(rootObject)
    ? []
    : {};
  const stack: NormFrame[] = [
    Array.isArray(rootObject)
      ? {
          kind: "array",
          source: rootObject,
          target: rootOut as unknown[],
          trackedAncestors: rootResolved.trackedAncestors,
          index: 0,
        }
      : {
          kind: "object",
          source: rootObject as Record<string, unknown>,
          keys: Object.keys(rootObject),
          target: rootOut as Record<string, unknown>,
          trackedAncestors: rootResolved.trackedAncestors,
          index: 0,
        },
  ];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.source.length) {
        for (const anc of frame.trackedAncestors) ancestors.delete(anc);
        stack.pop();
        continue;
      }
      const idx = frame.index;
      frame.index += 1;
      const resolved = resolveJsonPrimitiveOrContainer(
        frame.source[idx],
        String(idx),
        ancestors,
      );
      if (resolved.done) {
        frame.target[idx] = resolved.value;
      } else {
        const childOut: unknown[] | Record<string, unknown> = Array.isArray(
          resolved.source,
        )
          ? []
          : {};
        frame.target[idx] = childOut;
        for (const anc of resolved.trackedAncestors) ancestors.add(anc);
        stack.push(
          Array.isArray(resolved.source)
            ? {
                kind: "array",
                source: resolved.source,
                target: childOut as unknown[],
                trackedAncestors: resolved.trackedAncestors,
                index: 0,
              }
            : {
                kind: "object",
                source: resolved.source as Record<string, unknown>,
                keys: Object.keys(resolved.source),
                target: childOut as Record<string, unknown>,
                trackedAncestors: resolved.trackedAncestors,
                index: 0,
              },
        );
      }
    } else {
      if (frame.index >= frame.keys.length) {
        for (const anc of frame.trackedAncestors) ancestors.delete(anc);
        stack.pop();
        continue;
      }
      const key = frame.keys[frame.index]!;
      frame.index += 1;
      let propValue: unknown;
      try {
        propValue = frame.source[key];
      } catch {
        safeSetProperty(frame.target, key, "[Unserializable]");
        continue;
      }
      const resolved = resolveJsonPrimitiveOrContainer(
        propValue,
        key,
        ancestors,
      );
      if (resolved.done) {
        if (!resolved.omit) {
          safeSetProperty(frame.target, key, resolved.value);
        }
      } else {
        const childOut: unknown[] | Record<string, unknown> = Array.isArray(
          resolved.source,
        )
          ? []
          : {};
        safeSetProperty(frame.target, key, childOut);
        for (const anc of resolved.trackedAncestors) ancestors.add(anc);
        stack.push(
          Array.isArray(resolved.source)
            ? {
                kind: "array",
                source: resolved.source,
                target: childOut as unknown[],
                trackedAncestors: resolved.trackedAncestors,
                index: 0,
              }
            : {
                kind: "object",
                source: resolved.source as Record<string, unknown>,
                keys: Object.keys(resolved.source),
                target: childOut as Record<string, unknown>,
                trackedAncestors: resolved.trackedAncestors,
                index: 0,
              },
        );
      }
    }
  }
  return rootOut;
}

function serializeJsonInput(value: unknown): {
  readonly serialized: string;
  readonly normalized: boolean;
  readonly usedIterative: boolean;
} {
  if (typeof value === "bigint") {
    return {
      serialized: JSON.stringify(value.toString()),
      normalized: true,
      usedIterative: false,
    };
  }
  if (value === undefined || typeof value === "symbol") {
    return { serialized: "null", normalized: true, usedIterative: false };
  }
  if (needsIterativeJsonStringify(value)) {
    return {
      serialized: stringifyJsonIterative(value),
      normalized: true,
      usedIterative: true,
    };
  }
  try {
    const raw = JSON.stringify(value);
    if (raw === undefined) {
      return { serialized: "null", normalized: true, usedIterative: false };
    }
    const sanitized = sanitizeMalformedSurrogateValuesInJson(raw);
    return {
      serialized: sanitized,
      normalized: sanitized !== raw,
      usedIterative: false,
    };
  } catch {
    return {
      serialized: stringifyJsonIterative(value),
      normalized: true,
      usedIterative: true,
    };
  }
}

function parseJsonOrNormalize(serialized: string, original: unknown): unknown {
  try {
    return JSON.parse(serialized);
  } catch {
    return normalizeForJsonIterative(original);
  }
}

function safeJsonStringify(value: unknown): string {
  return serializeJsonInput(value).serialized;
}

function isProtectedKey(key: string): boolean {
  return (
    PROTECTED_STRING_KEYS.has(key) ||
    key.endsWith("_id") ||
    key.endsWith("_ids") ||
    key.endsWith("_at") ||
    key.endsWith("_cursor") ||
    key.endsWith("_version") ||
    CAMEL_PROTECTED_KEY_RE.test(key)
  );
}

function getPass4DropTier(key: string): number {
  if (CORE_ENVELOPE_KEYS.has(key)) return 4;
  if (CORE_SCOPE_KEYS.has(key)) return 3;
  if (PRIMARY_METADATA_KEYS.has(key)) return 2;
  if (isProtectedKey(key)) return 1;
  return 0;
}

export function estimateTokens(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

export function estimateJsonTokens(value: unknown): number {
  return estimateTokens(safeJsonStringify(value));
}

export function parseFieldsFlag(raw: string): readonly (readonly string[])[] {
  const trimmedRaw = raw.trim();
  if (!raw || raw.includes("\0") || trimmedRaw === "") {
    throw invalidFlag(
      "--fields",
      "invalid_value",
      "must be a comma-separated list of field paths (for example actor.kind,policy.mode).",
    );
  }
  if (trimmedRaw.startsWith("-")) {
    throw invalidFlag(
      "--fields",
      "invalid_value",
      `must not start with "-"; got ${echo(raw)}.`,
    );
  }
  const parts = raw.split(",");
  if (parts.length > MAX_FIELD_PATHS) {
    throw invalidFlag(
      "--fields",
      "out_of_range",
      `must specify at most ${MAX_FIELD_PATHS} field paths; got ${parts.length}.`,
    );
  }
  const seen = new Set<string>();
  const paths: (readonly string[])[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw invalidFlag(
        "--fields",
        "invalid_value",
        `contains an empty field path in ${echo(raw)}.`,
      );
    }
    const segments = trimmed.split(".");
    if (segments.length > MAX_FIELD_DEPTH) {
      throw invalidFlag(
        "--fields",
        "out_of_range",
        `field path ${echo(trimmed)} exceeds maximum depth of ${MAX_FIELD_DEPTH}.`,
      );
    }
    for (const seg of segments) {
      if (FORBIDDEN_FIELD_KEYS.has(seg)) {
        throw invalidFlag(
          "--fields",
          "invalid_value",
          `field segment ${echo(seg)} is forbidden.`,
        );
      }
      if (!FIELD_SEGMENT_RE.test(seg)) {
        throw invalidFlag(
          "--fields",
          "invalid_value",
          `invalid field segment ${echo(seg)} in ${echo(trimmed)}.`,
        );
      }
    }
    const normalized = segments.join(".");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      paths.push(segments);
    }
  }
  return paths;
}

export function parseMaxTokensFlag(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw invalidFlag(
      "--max-tokens",
      "out_of_range",
      `must be an integer >= ${MIN_MAX_TOKENS}; got ${echo(raw)}.`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_MAX_TOKENS) {
    throw invalidFlag(
      "--max-tokens",
      "out_of_range",
      `must be an integer >= ${MIN_MAX_TOKENS}; got ${echo(raw)}.`,
    );
  }
  return value;
}

function safeSetProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (FORBIDDEN_FIELD_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function assignNestedPath(
  target: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
): void {
  let cursor = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    if (FORBIDDEN_FIELD_KEYS.has(seg)) return;
    const existing = Object.hasOwn(cursor, seg) ? cursor[seg] : undefined;
    if (isPlainObject(existing)) {
      cursor = existing;
    } else {
      const next: Record<string, unknown> = {};
      safeSetProperty(cursor, seg, next);
      cursor = next;
    }
  }
  const leaf = segments.at(-1)!;
  safeSetProperty(cursor, leaf, value);
}

function extractPathFromObject(
  source: Record<string, unknown>,
  segments: readonly string[],
): { found: boolean; value: unknown } {
  let current: unknown = source;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (FORBIDDEN_FIELD_KEYS.has(seg))
      return { found: false, value: undefined };
    if (Array.isArray(current)) {
      const rest = segments.slice(i);
      const mapped: unknown[] = [];
      let anyFound = false;
      for (const item of current) {
        if (!isPlainObject(item)) continue;
        const sub = extractPathFromObject(item, rest);
        if (sub.found) {
          anyFound = true;
          mapped.push(sub.value);
        }
      }
      return anyFound
        ? { found: true, value: mapped }
        : { found: false, value: undefined };
    }
    if (!isPlainObject(current) || !Object.hasOwn(current, seg)) {
      return { found: false, value: undefined };
    }
    current = current[seg];
  }
  return { found: true, value: current };
}

function projectSingleObject(
  source: Record<string, unknown>,
  paths: readonly (readonly string[])[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const segments of paths) {
    const extracted = extractPathFromObject(source, segments);
    if (extracted.found) {
      assignNestedPath(out, segments, extracted.value);
    }
  }
  return out;
}

function findPrimaryListKey(root: Record<string, unknown>): string | undefined {
  for (const key of PRIMARY_LIST_KEYS) {
    if (Object.hasOwn(root, key) && Array.isArray(root[key])) {
      return key;
    }
  }
  const arrayKeys = Object.keys(root).filter((key) => {
    const val = root[key];
    if (!Array.isArray(val)) return false;
    return val.length > 0
      ? val.some((el) => isPlainObject(el))
      : Object.keys(root).some((k) => PAGINATION_META_KEYS.has(k));
  });
  return arrayKeys.length === 1 ? arrayKeys[0] : undefined;
}

export function projectFields(
  value: unknown,
  paths: readonly (readonly string[])[],
): unknown {
  if (!paths.length) return value;
  if (Array.isArray(value)) {
    return value.map((item) =>
      isPlainObject(item) ? projectSingleObject(item, paths) : item,
    );
  }
  if (!isPlainObject(value)) return value;

  const matchesTopLevel = paths.some(
    (segments) => segments.length > 0 && Object.hasOwn(value, segments[0]!),
  );
  if (matchesTopLevel) {
    return projectSingleObject(value, paths);
  }

  const primaryListKey = findPrimaryListKey(value);
  if (primaryListKey !== undefined) {
    const list = value[primaryListKey] as readonly unknown[];
    const out: Record<string, unknown> = {};
    safeSetProperty(
      out,
      primaryListKey,
      list.map((item) =>
        isPlainObject(item) ? projectSingleObject(item, paths) : item,
      ),
    );
    for (const key of Object.keys(value)) {
      if (key !== primaryListKey && PAGINATION_META_KEYS.has(key)) {
        safeSetProperty(out, key, value[key]);
      }
    }
    return out;
  }

  return {};
}

export function compactJsonValue(value: unknown): unknown {
  if (!Array.isArray(value) && !isPlainObject(value)) return value;

  type CompactFrame =
    | {
        readonly kind: "array";
        readonly source: readonly unknown[];
        readonly out: unknown[];
        index: number;
        readonly attach: (compacted: unknown) => void;
      }
    | {
        readonly kind: "object";
        readonly source: Record<string, unknown>;
        readonly keys: readonly string[];
        readonly out: Record<string, unknown>;
        index: number;
        readonly attach: (compacted: unknown) => void;
      };

  let rootResult: unknown;
  const ancestors = new Set<object>();
  const stack: CompactFrame[] = [];
  const pushNode = (
    node: unknown[] | Record<string, unknown>,
    attach: (compacted: unknown) => void,
  ): void => {
    if (ancestors.has(node)) {
      attach("[Circular]");
      return;
    }
    ancestors.add(node);
    if (Array.isArray(node)) {
      stack.push({ kind: "array", source: node, out: [], index: 0, attach });
    } else {
      stack.push({
        kind: "object",
        source: node,
        keys: Object.keys(node),
        out: {},
        index: 0,
        attach,
      });
    }
  };

  pushNode(value, (compacted) => {
    rootResult = compacted;
  });

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index >= frame.source.length) {
        ancestors.delete(frame.source);
        stack.pop();
        frame.attach(frame.out);
        continue;
      }
      const item = frame.source[frame.index];
      frame.index += 1;
      if (item === null || item === undefined || item === "") continue;
      if (Array.isArray(item)) {
        pushNode(item, (compacted) => {
          frame.out.push(compacted);
        });
        continue;
      }
      if (isPlainObject(item)) {
        pushNode(item, (compacted) => {
          if (
            typeof compacted === "string" ||
            (isPlainObject(compacted) && Object.keys(compacted).length > 0)
          ) {
            frame.out.push(compacted);
          }
        });
        continue;
      }
      frame.out.push(item);
    } else {
      if (frame.index >= frame.keys.length) {
        ancestors.delete(frame.source);
        stack.pop();
        frame.attach(frame.out);
        continue;
      }
      const key = frame.keys[frame.index]!;
      frame.index += 1;
      const val = frame.source[key];
      if (val === undefined) continue;
      const preserved = COMPACT_PRESERVED_KEYS.has(key);
      if (!preserved && (val === null || val === "")) continue;
      if (Array.isArray(val)) {
        pushNode(val, (compacted) => {
          safeSetProperty(frame.out, key, compacted);
        });
        continue;
      }
      if (isPlainObject(val)) {
        pushNode(val, (compacted) => {
          if (
            typeof compacted === "string" ||
            preserved ||
            (isPlainObject(compacted) && Object.keys(compacted).length > 0)
          ) {
            safeSetProperty(frame.out, key, compacted);
          }
        });
        continue;
      }
      safeSetProperty(frame.out, key, val);
    }
  }

  return rootResult;
}

function truncateCharsToPrefix(
  chars: readonly string[],
  prefixLen: number,
): string {
  if (prefixLen < 0) return "";
  if (prefixLen === 0) return "...";
  return chars.slice(0, prefixLen).join("") + "...";
}

function setArrayPrefix(
  arr: unknown[],
  source: readonly unknown[],
  length: number,
): void {
  const prev = arr.length;
  arr.length = length;
  for (let i = prev; i < length; i += 1) {
    arr[i] = source[i];
  }
}

function primitiveJsonByteLength(value: unknown): number {
  if (value === null) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value).length : 4;
  }
  if (typeof value === "string") {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  }
  return 4;
}

interface ArrayNode {
  readonly arr: unknown[];
  readonly parentArray: ArrayNode | null;
  readonly parentIndex: number;
  byteLength: number;
  readonly elemByteLengths: number[];
  detached: boolean;
}

interface MeasuredTree {
  readonly arrays: ArrayNode[];
  readonly containerBytes: WeakMap<object, number>;
  readonly rootEntryBytes: Map<string, number>;
}

function measureJsonTree(
  root: Record<string, unknown>,
  collectArrays: boolean,
): MeasuredTree {
  const arrays: ArrayNode[] = [];
  const containerBytes = new WeakMap<object, number>();
  const rootEntryBytes = new Map<string, number>();

  type MeasureFrame =
    | {
        readonly kind: "object";
        readonly node: Record<string, unknown>;
        readonly isRoot: boolean;
        readonly keys: readonly string[];
        readonly enclosingArray: ArrayNode | null;
        readonly enclosingIndex: number;
        index: number;
        innerBytes: number;
        entryCount: number;
        readonly onComplete: (bytes: number) => void;
      }
    | {
        readonly kind: "array";
        readonly arrayNode: ArrayNode;
        index: number;
        innerBytes: number;
        readonly onComplete: (bytes: number) => void;
      };

  const stack: MeasureFrame[] = [];
  const pushContainer = (
    node: unknown[] | Record<string, unknown>,
    isRoot: boolean,
    enclosingArray: ArrayNode | null,
    enclosingIndex: number,
    onComplete: (bytes: number) => void,
  ): void => {
    if (Array.isArray(node)) {
      const arrayNode: ArrayNode = {
        arr: node,
        parentArray: enclosingArray,
        parentIndex: enclosingIndex,
        byteLength: 2,
        elemByteLengths: collectArrays ? new Array<number>(node.length) : [],
        detached: false,
      };
      if (collectArrays) arrays.push(arrayNode);
      stack.push({
        kind: "array",
        arrayNode,
        index: 0,
        innerBytes: 0,
        onComplete,
      });
    } else {
      stack.push({
        kind: "object",
        node,
        isRoot,
        keys: Object.keys(node),
        enclosingArray,
        enclosingIndex,
        index: 0,
        innerBytes: 0,
        entryCount: 0,
        onComplete,
      });
    }
  };

  pushContainer(root, true, null, -1, (bytes) => {
    containerBytes.set(root, bytes);
  });

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === "array") {
      const { arr, elemByteLengths } = frame.arrayNode;
      if (frame.index >= arr.length) {
        const total = 2 + frame.innerBytes + Math.max(0, arr.length - 1);
        frame.arrayNode.byteLength = total;
        containerBytes.set(arr, total);
        stack.pop();
        frame.onComplete(total);
        continue;
      }
      const idx = frame.index;
      frame.index += 1;
      const item = arr[idx];
      if (Array.isArray(item) || isPlainObject(item)) {
        pushContainer(item, false, frame.arrayNode, idx, (childBytes) => {
          if (collectArrays) elemByteLengths[idx] = childBytes;
          frame.innerBytes += childBytes;
        });
      } else {
        const primBytes = primitiveJsonByteLength(item);
        if (collectArrays) elemByteLengths[idx] = primBytes;
        frame.innerBytes += primBytes;
      }
    } else {
      if (frame.index >= frame.keys.length) {
        const total = 2 + frame.innerBytes + Math.max(0, frame.entryCount - 1);
        containerBytes.set(frame.node, total);
        stack.pop();
        frame.onComplete(total);
        continue;
      }
      const key = frame.keys[frame.index]!;
      frame.index += 1;
      if (frame.isRoot && key === "_budget") continue;
      const val = frame.node[key];
      const keyBytes = Buffer.byteLength(JSON.stringify(key), "utf8");
      if (Array.isArray(val) || isPlainObject(val)) {
        pushContainer(
          val,
          false,
          frame.enclosingArray,
          frame.enclosingIndex,
          (childBytes) => {
            const entry = keyBytes + 1 + childBytes;
            frame.innerBytes += entry;
            frame.entryCount += 1;
            if (frame.isRoot) rootEntryBytes.set(key, entry + 1);
          },
        );
      } else {
        const entry = keyBytes + 1 + primitiveJsonByteLength(val);
        frame.innerBytes += entry;
        frame.entryCount += 1;
        if (frame.isRoot) rootEntryBytes.set(key, entry + 1);
      }
    }
  }

  if (collectArrays) {
    arrays.sort((a, b) => b.byteLength - a.byteLength);
  }
  return { arrays, containerBytes, rootEntryBytes };
}

type StringRef =
  | {
      readonly kind: "object";
      readonly container: Record<string, unknown>;
      readonly key: string;
      readonly tier: 0 | 1;
      readonly byteLength: number;
      currentJsonBytes: number;
      originalChars?: readonly string[];
      truncatedPrefix?: number;
    }
  | {
      readonly kind: "array";
      readonly container: unknown[];
      readonly index: number;
      readonly tier: 0 | 1;
      readonly byteLength: number;
      currentJsonBytes: number;
      originalChars?: readonly string[];
      truncatedPrefix?: number;
    };

function readStringRef(ref: StringRef): string {
  const val =
    ref.kind === "array" ? ref.container[ref.index] : ref.container[ref.key];
  return typeof val === "string" ? val : "";
}

function writeStringRef(ref: StringRef, value: string): void {
  if (ref.kind === "array") {
    ref.container[ref.index] = value;
  } else {
    ref.container[ref.key] = value;
  }
}

function getOriginalChars(ref: StringRef): readonly string[] {
  ref.originalChars ??= Array.from(readStringRef(ref));
  return ref.originalChars;
}

function collectMutableStrings(root: Record<string, unknown>): StringRef[] {
  const refs: StringRef[] = [];
  const stack: Array<{ readonly node: unknown; readonly parentKey?: string }> =
    [{ node: root }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const { node, parentKey } = current;
    if (Array.isArray(node)) {
      const arrayProtected =
        parentKey !== undefined && isProtectedKey(parentKey);
      const arrayTier: 0 | 1 =
        parentKey !== undefined && FREE_TEXT_KEYS.has(parentKey) ? 0 : 1;
      for (let i = node.length - 1; i >= 0; i -= 1) {
        const val = node[i];
        if (isPlainObject(val) || Array.isArray(val)) {
          stack.push({ node: val, parentKey });
        }
      }
      if (!arrayProtected) {
        for (let i = 0; i < node.length; i += 1) {
          const val = node[i];
          if (typeof val === "string" && val.length > 0) {
            refs.push({
              kind: "array",
              container: node,
              index: i,
              tier: arrayTier,
              byteLength: Buffer.byteLength(val, "utf8"),
              currentJsonBytes: Buffer.byteLength(JSON.stringify(val), "utf8"),
            });
          }
        }
      }
    } else if (isPlainObject(node)) {
      const keys = Object.keys(node);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        if (key === "_budget") continue;
        const val = node[key];
        if (isPlainObject(val) || Array.isArray(val)) {
          stack.push({ node: val, parentKey: key });
        }
      }
      for (const key of keys) {
        if (key === "_budget") continue;
        const val = node[key];
        if (typeof val === "string" && val.length > 0 && !isProtectedKey(key)) {
          refs.push({
            kind: "object",
            container: node,
            key,
            tier: FREE_TEXT_KEYS.has(key) ? 0 : 1,
            byteLength: Buffer.byteLength(val, "utf8"),
            currentJsonBytes: Buffer.byteLength(JSON.stringify(val), "utf8"),
          });
        }
      }
    }
  }

  refs.sort((a, b) => a.tier - b.tier || b.byteLength - a.byteLength);
  return refs;
}

interface BudgetSerializationState {
  serialized: string;
  estimatedTokens: number;
  byteLength: number;
}

function stringifyRootSafe(
  root: Record<string, unknown>,
  preferIterative: boolean,
): string {
  if (preferIterative) {
    return stringifyJsonIterative(root);
  }
  try {
    return JSON.stringify(root);
  } catch {
    return stringifyJsonIterative(root);
  }
}

function serializeWithBudgetMeta(
  root: Record<string, unknown>,
  maxTokens: number,
  omittedItems: number,
  narrowingHint: string = BUDGET_NARROWING_HINT,
  preferIterative = false,
  initialEst = 0,
): BudgetSerializationState {
  let est = initialEst;
  let serialized = "";
  let byteLength = 0;
  for (let pass = 0; pass < 4; pass += 1) {
    const meta: BudgetTruncationMeta = {
      truncated: true,
      max_tokens: maxTokens,
      estimated_tokens: est,
      omitted_items: omittedItems,
      narrowing_hint: narrowingHint,
    };
    safeSetProperty(root, "_budget", meta);
    serialized = stringifyRootSafe(root, preferIterative);
    byteLength = Buffer.byteLength(serialized, "utf8");
    const nextEst = Math.ceil(byteLength / 4);
    if (nextEst === est) break;
    est = nextEst;
  }
  return { serialized, estimatedTokens: est, byteLength };
}

function truncateStringRefs(
  root: Record<string, unknown>,
  refs: readonly StringRef[],
  maxTokens: number,
  maxBytes: number,
  omittedItems: number,
  narrowingHint: string,
  preferIterative: boolean,
  initialState: BudgetSerializationState,
  minPrefix: number,
): { state: BudgetSerializationState; modified: boolean } {
  let state = initialState;
  let currentTotalBytes = state.byteLength;
  let dirty = false;
  let modified = false;

  for (const ref of refs) {
    if (!dirty && state.estimatedTokens <= maxTokens) break;
    if (minPrefix >= 0) {
      if (ref.byteLength < SOFT_TRUNCATE_MIN_LENGTH) {
        const chars = getOriginalChars(ref);
        if (chars.length < SOFT_TRUNCATE_MIN_LENGTH) continue;
      } else if (getOriginalChars(ref).length < SOFT_TRUNCATE_MIN_LENGTH) {
        continue;
      }
    } else if (ref.truncatedPrefix === -1) {
      continue;
    }

    const originalChars = getOriginalChars(ref);
    const hi =
      ref.truncatedPrefix !== undefined
        ? ref.truncatedPrefix - 1
        : originalChars.length - 1;
    if (hi < minPrefix) continue;

    const floorStr = truncateCharsToPrefix(originalChars, minPrefix);
    const floorJsonBytes = Buffer.byteLength(JSON.stringify(floorStr), "utf8");
    const maxSaved = ref.currentJsonBytes - floorJsonBytes;
    if (maxSaved <= 0) continue;

    // Fast path: if even the floor still exceeds maxBytes with margin, skip
    // full-root JSON.stringify and decrement tracked bytes in O(1).
    if (currentTotalBytes - maxSaved > maxBytes + FAST_PATH_BYTE_MARGIN) {
      writeStringRef(ref, floorStr);
      ref.truncatedPrefix = minPrefix;
      ref.currentJsonBytes = floorJsonBytes;
      currentTotalBytes -= maxSaved;
      dirty = true;
      modified = true;
      continue;
    }

    writeStringRef(ref, floorStr);
    const floorProbe = serializeWithBudgetMeta(
      root,
      maxTokens,
      omittedItems,
      narrowingHint,
      preferIterative,
    );
    dirty = false;
    modified = true;
    if (floorProbe.estimatedTokens > maxTokens) {
      ref.truncatedPrefix = minPrefix;
      ref.currentJsonBytes = floorJsonBytes;
      state = floorProbe;
      currentTotalBytes = floorProbe.byteLength;
      continue;
    }

    let lo = minPrefix + 1;
    let upper = hi;
    let best = minPrefix;
    while (lo <= upper) {
      const mid = Math.floor((lo + upper) / 2);
      writeStringRef(ref, truncateCharsToPrefix(originalChars, mid));
      const probe = serializeWithBudgetMeta(
        root,
        maxTokens,
        omittedItems,
        narrowingHint,
        preferIterative,
      );
      if (probe.estimatedTokens <= maxTokens) {
        best = mid;
        lo = mid + 1;
      } else {
        upper = mid - 1;
      }
    }
    const chosen = truncateCharsToPrefix(originalChars, best);
    writeStringRef(ref, chosen);
    ref.truncatedPrefix = best;
    ref.currentJsonBytes = Buffer.byteLength(JSON.stringify(chosen), "utf8");
    state = serializeWithBudgetMeta(
      root,
      maxTokens,
      omittedItems,
      narrowingHint,
      preferIterative,
    );
    break;
  }

  if (dirty) {
    state = serializeWithBudgetMeta(
      root,
      maxTokens,
      omittedItems,
      narrowingHint,
      preferIterative,
    );
  }
  return { state, modified };
}

export function applyMaxTokens(
  value: unknown,
  maxTokens: number,
): { value: unknown; serialized: string } {
  const {
    serialized: initial,
    normalized,
    usedIterative,
  } = serializeJsonInput(value);
  const initialBytes = Buffer.byteLength(initial, "utf8");
  if (Math.ceil(initialBytes / 4) <= maxTokens) {
    return {
      value: normalized ? parseJsonOrNormalize(initial, value) : value,
      serialized: initial,
    };
  }

  const cloned: unknown = parseJsonOrNormalize(initial, value);
  let root: Record<string, unknown>;
  if (Array.isArray(cloned)) {
    root = { items: cloned };
  } else if (isPlainObject(cloned)) {
    root = cloned;
  } else {
    root = { value: cloned };
  }

  const maxBytes = maxTokens * 4;
  let omittedItems = 0;
  let narrowingHint = BUDGET_NARROWING_HINT;
  let state = serializeWithBudgetMeta(
    root,
    maxTokens,
    omittedItems,
    narrowingHint,
    usedIterative,
    Math.ceil((initialBytes + 180) / 4),
  );
  let currentTotalBytes = state.byteLength;

  // Measure the tree once iteratively in O(N). Because parent arrays always
  // have strictly larger serialized byte length than descendant arrays, sorting
  // by byteLength descending is a strict topological order (parents first).
  const initialMeasured = measureJsonTree(root, true);
  const arrayNodes = initialMeasured.arrays;

  // Pass 1: Deterministically trim live array tails while keeping head items.
  let pass1Dirty = false;
  let pass1Modified = false;
  for (const node of arrayNodes) {
    if (!pass1Dirty && state.estimatedTokens <= maxTokens) break;
    if (
      node.parentArray !== null &&
      (node.parentArray.detached ||
        node.parentIndex >= node.parentArray.arr.length)
    ) {
      node.detached = true;
      continue;
    }
    const { arr, elemByteLengths } = node;
    const originalLen = arr.length;
    if (originalLen <= 1) continue;

    const firstElemBytes = elemByteLengths[0] ?? 0;
    const maxSaved = node.byteLength - (2 + firstElemBytes);

    // Fast path: even keeping 1 element still exceeds maxBytes with margin.
    if (currentTotalBytes - maxSaved > maxBytes + FAST_PATH_BYTE_MARGIN) {
      arr.length = 1;
      omittedItems += originalLen - 1;
      currentTotalBytes -= maxSaved;
      pass1Dirty = true;
      pass1Modified = true;
      continue;
    }

    const original = arr.slice();
    arr.length = 1;
    pass1Modified = true;
    const minOmitted = omittedItems + (originalLen - 1);
    const minProbe = serializeWithBudgetMeta(
      root,
      maxTokens,
      minOmitted,
      narrowingHint,
      usedIterative,
    );
    pass1Dirty = false;
    if (minProbe.estimatedTokens > maxTokens) {
      omittedItems = minOmitted;
      state = minProbe;
      currentTotalBytes = minProbe.byteLength;
      continue;
    }

    // Use exact element byte lengths to narrow the binary-search interval to
    // the few candidate lengths around maxBytes before calling JSON.stringify.
    const baseWithoutArr = minProbe.byteLength - (2 + firstElemBytes);
    let prefixElemSum = firstElemBytes;
    let loBound = 1;
    let hiBound = 1;
    for (let k = 2; k < originalLen; k += 1) {
      prefixElemSum += elemByteLengths[k - 1] ?? 0;
      const estimatedTotal = baseWithoutArr + 2 + prefixElemSum + (k - 1);
      if (estimatedTotal <= maxBytes - FAST_PATH_BYTE_MARGIN) {
        loBound = k;
      }
      if (estimatedTotal <= maxBytes + FAST_PATH_BYTE_MARGIN) {
        hiBound = k;
      } else {
        break;
      }
    }

    let lo = Math.max(1, loBound);
    let hi = Math.min(originalLen - 1, hiBound);
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      setArrayPrefix(arr, original, mid);
      const candidateOmitted = omittedItems + (originalLen - mid);
      const probe = serializeWithBudgetMeta(
        root,
        maxTokens,
        candidateOmitted,
        narrowingHint,
        usedIterative,
      );
      if (probe.estimatedTokens <= maxTokens) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    setArrayPrefix(arr, original, best);
    omittedItems += originalLen - best;
    state = serializeWithBudgetMeta(
      root,
      maxTokens,
      omittedItems,
      narrowingHint,
      usedIterative,
    );
    break;
  }
  if (pass1Dirty) {
    state = serializeWithBudgetMeta(
      root,
      maxTokens,
      omittedItems,
      narrowingHint,
      usedIterative,
    );
    currentTotalBytes = state.byteLength;
  }

  // Pass 2: Deterministically truncate non-protected string fields (free-text
  // fields first, then other non-protected strings), never corrupting protected
  // identifiers, timestamps, cursors, versions, or core schema fields.
  let pass2Modified = false;
  if (state.estimatedTokens > maxTokens) {
    const allRefs = collectMutableStrings(root);
    const freeTextRefs = allRefs.filter((ref) => ref.tier === 0);
    const otherRefs = allRefs.filter((ref) => ref.tier === 1);

    for (const [refs, minPrefix] of [
      [freeTextRefs, SOFT_TRUNCATE_PREFIX_CHARS],
      [freeTextRefs, -1],
      [otherRefs, SOFT_TRUNCATE_PREFIX_CHARS],
      [otherRefs, -1],
    ] as const) {
      if (state.estimatedTokens <= maxTokens) break;
      const res = truncateStringRefs(
        root,
        refs,
        maxTokens,
        maxBytes,
        omittedItems,
        narrowingHint,
        usedIterative,
        state,
        minPrefix,
      );
      state = res.state;
      currentTotalBytes = state.byteLength;
      if (res.modified) pass2Modified = true;
    }
  }

  // Pass 3: If still over budget, trim remaining live 1-element arrays to 0.
  let pass3Modified = false;
  if (state.estimatedTokens > maxTokens) {
    const postPass2Bytes =
      pass1Modified || pass2Modified
        ? measureJsonTree(root, false).containerBytes
        : null;
    let pass3Dirty = false;
    for (const node of arrayNodes) {
      if (!pass3Dirty && state.estimatedTokens <= maxTokens) break;
      if (node.detached) continue;
      if (
        node.parentArray !== null &&
        (node.parentArray.detached ||
          node.parentIndex >= node.parentArray.arr.length)
      ) {
        node.detached = true;
        continue;
      }
      if (node.arr.length === 0) continue;

      const currentArrBytes =
        postPass2Bytes?.get(node.arr) ??
        (node.arr.length === 1
          ? 2 + (node.elemByteLengths[0] ?? 0)
          : node.byteLength);
      const savedBytes = Math.max(0, currentArrBytes - 2);
      omittedItems += node.arr.length;
      node.arr.length = 0;
      pass3Modified = true;

      if (currentTotalBytes - savedBytes > maxBytes + FAST_PATH_BYTE_MARGIN) {
        currentTotalBytes -= savedBytes;
        pass3Dirty = true;
        continue;
      }

      state = serializeWithBudgetMeta(
        root,
        maxTokens,
        omittedItems,
        narrowingHint,
        usedIterative,
      );
      currentTotalBytes = state.byteLength;
      pass3Dirty = false;
    }
    if (pass3Dirty) {
      state = serializeWithBudgetMeta(
        root,
        maxTokens,
        omittedItems,
        narrowingHint,
        usedIterative,
      );
      currentTotalBytes = state.byteLength;
    }
  }

  // Pass 4: Last-resort shed top-level fields in strict priority order so core
  // envelope and room_id fields survive whenever possible while keeping JSON
  // strictly within budget.
  if (state.estimatedTokens > maxTokens) {
    const entryBytes =
      pass1Modified || pass2Modified || pass3Modified
        ? measureJsonTree(root, false).rootEntryBytes
        : initialMeasured.rootEntryBytes;
    const droppableKeys = Object.keys(root)
      .filter((key) => key !== "_budget")
      .sort((a, b) => {
        const tierDiff = getPass4DropTier(a) - getPass4DropTier(b);
        if (tierDiff !== 0) return tierDiff;
        return (entryBytes.get(b) ?? 0) - (entryBytes.get(a) ?? 0);
      });

    let pass4Dirty = false;
    for (const key of droppableKeys) {
      if (!pass4Dirty && state.estimatedTokens <= maxTokens) break;

      // Before dropping core scope/envelope keys (room_id, id, seq, type,
      // occurred_at), shorten narrowing_hint so core fields fit tight budgets.
      if (
        getPass4DropTier(key) >= 3 &&
        narrowingHint !== COMPACT_BUDGET_NARROWING_HINT
      ) {
        if (pass4Dirty) {
          state = serializeWithBudgetMeta(
            root,
            maxTokens,
            omittedItems,
            narrowingHint,
            usedIterative,
          );
          pass4Dirty = false;
          if (state.estimatedTokens <= maxTokens) break;
        }
        narrowingHint = COMPACT_BUDGET_NARROWING_HINT;
        state = serializeWithBudgetMeta(
          root,
          maxTokens,
          omittedItems,
          narrowingHint,
          usedIterative,
        );
        currentTotalBytes = state.byteLength;
        if (state.estimatedTokens <= maxTokens) break;
      }

      const saved = entryBytes.get(key) ?? 0;
      delete root[key];
      omittedItems += 1;

      if (currentTotalBytes - saved > maxBytes + FAST_PATH_BYTE_MARGIN) {
        currentTotalBytes -= saved;
        pass4Dirty = true;
        continue;
      }

      state = serializeWithBudgetMeta(
        root,
        maxTokens,
        omittedItems,
        narrowingHint,
        usedIterative,
      );
      currentTotalBytes = state.byteLength;
      pass4Dirty = false;
    }
    if (pass4Dirty) {
      state = serializeWithBudgetMeta(
        root,
        maxTokens,
        omittedItems,
        narrowingHint,
        usedIterative,
      );
    }
  }

  return { value: root, serialized: state.serialized };
}

export function formatJsonWithBudget(
  value: unknown,
  options?: OutputBudgetOptions,
): string {
  let current: unknown = value;
  if (options?.fields && options.fields.length > 0) {
    current = projectFields(current, options.fields);
  }
  if (options?.compact) {
    current = compactJsonValue(current);
  }
  if (options?.maxTokens !== undefined) {
    return applyMaxTokens(current, options.maxTokens).serialized;
  }
  return safeJsonStringify(current);
}
