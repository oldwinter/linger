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
  "has_more",
  "version",
  "revision",
]);

const CORE_ENVELOPE_KEYS = new Set(["id", "seq", "type", "occurred_at"]);
const PRIMARY_METADATA_KEYS = new Set([
  "room_id",
  "status",
  "error",
  "next_cursor",
  "cursor",
  "has_more",
  "next_page_token",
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

function safeJsonStringify(value: unknown): string {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? "null" : serialized;
}

function safeJsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
}

function isProtectedKey(key: string): boolean {
  return (
    PROTECTED_STRING_KEYS.has(key) ||
    key.endsWith("_id") ||
    key.endsWith("_ids") ||
    key.endsWith("_at") ||
    key.endsWith("_cursor") ||
    key.endsWith("_version")
  );
}

function getPass4DropTier(key: string): number {
  if (CORE_ENVELOPE_KEYS.has(key)) return 3;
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

function compactArray(items: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const item of items) {
    if (item === null || item === undefined || item === "") continue;
    if (Array.isArray(item)) {
      out.push(compactArray(item));
      continue;
    }
    if (isPlainObject(item)) {
      const compacted = compactObject(item);
      if (Object.keys(compacted).length > 0) {
        out.push(compacted);
      }
      continue;
    }
    out.push(item);
  }
  return out;
}

function compactObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (COMPACT_PRESERVED_KEYS.has(key)) {
      if (Array.isArray(val)) {
        safeSetProperty(out, key, compactArray(val));
      } else if (isPlainObject(val)) {
        safeSetProperty(out, key, compactObject(val));
      } else {
        safeSetProperty(out, key, val);
      }
      continue;
    }
    if (val === null || val === "") continue;
    if (Array.isArray(val)) {
      safeSetProperty(out, key, compactArray(val));
      continue;
    }
    if (isPlainObject(val)) {
      const nested = compactObject(val);
      if (Object.keys(nested).length > 0) {
        safeSetProperty(out, key, nested);
      }
      continue;
    }
    safeSetProperty(out, key, val);
  }
  return out;
}

export function compactJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return compactArray(value);
  if (isPlainObject(value)) return compactObject(value);
  return value;
}

function truncateCharsToPrefix(
  chars: readonly string[],
  prefixLen: number,
): string {
  if (prefixLen < 0) return "";
  if (prefixLen === 0) return "...";
  return chars.slice(0, prefixLen).join("") + "...";
}

function collectMutableArrays(root: Record<string, unknown>): unknown[][] {
  const arrays: unknown[][] = [];
  const queue: unknown[] = [];
  for (const [key, val] of Object.entries(root)) {
    if (key === "_budget") continue;
    queue.push(val);
  }
  while (queue.length > 0) {
    const curr = queue.shift();
    if (Array.isArray(curr)) {
      arrays.push(curr);
      for (const item of curr) {
        if (isPlainObject(item) || Array.isArray(item)) queue.push(item);
      }
    } else if (isPlainObject(curr)) {
      for (const [key, val] of Object.entries(curr)) {
        if (key === "_budget") continue;
        if (isPlainObject(val) || Array.isArray(val)) queue.push(val);
      }
    }
  }
  arrays.sort((a, b) => safeJsonByteLength(b) - safeJsonByteLength(a));
  return arrays;
}

type StringRef =
  | {
      readonly kind: "object";
      readonly container: Record<string, unknown>;
      readonly key: string;
      readonly tier: 0 | 1;
      readonly originalChars: readonly string[];
      readonly byteLength: number;
      truncatedPrefix?: number;
    }
  | {
      readonly kind: "array";
      readonly container: unknown[];
      readonly index: number;
      readonly tier: 0 | 1;
      readonly originalChars: readonly string[];
      readonly byteLength: number;
      truncatedPrefix?: number;
    };

function collectMutableStrings(root: Record<string, unknown>): StringRef[] {
  const refs: StringRef[] = [];
  const visit = (node: unknown, parentKey?: string): void => {
    if (Array.isArray(node)) {
      const arrayProtected =
        parentKey !== undefined && isProtectedKey(parentKey);
      const arrayTier: 0 | 1 =
        parentKey !== undefined && FREE_TEXT_KEYS.has(parentKey) ? 0 : 1;
      for (let i = 0; i < node.length; i += 1) {
        const val = node[i];
        if (typeof val === "string") {
          if (!arrayProtected && val.length > 0) {
            refs.push({
              kind: "array",
              container: node,
              index: i,
              tier: arrayTier,
              originalChars: Array.from(val),
              byteLength: Buffer.byteLength(val, "utf8"),
            });
          }
        } else if (isPlainObject(val) || Array.isArray(val)) {
          visit(val, parentKey);
        }
      }
    } else if (isPlainObject(node)) {
      for (const [key, val] of Object.entries(node)) {
        if (key === "_budget") continue;
        if (typeof val === "string") {
          if (!isProtectedKey(key) && val.length > 0) {
            refs.push({
              kind: "object",
              container: node,
              key,
              tier: FREE_TEXT_KEYS.has(key) ? 0 : 1,
              originalChars: Array.from(val),
              byteLength: Buffer.byteLength(val, "utf8"),
            });
          }
        } else if (isPlainObject(val) || Array.isArray(val)) {
          visit(val, key);
        }
      }
    }
  };
  visit(root);
  refs.sort((a, b) => a.tier - b.tier || b.byteLength - a.byteLength);
  return refs;
}

function writeStringRef(ref: StringRef, value: string): void {
  if (ref.kind === "array") {
    ref.container[ref.index] = value;
  } else {
    ref.container[ref.key] = value;
  }
}

function truncateStringRefs(
  root: Record<string, unknown>,
  refs: readonly StringRef[],
  maxTokens: number,
  omittedItems: number,
  initialState: { serialized: string; estimatedTokens: number },
  minPrefix: number,
): { serialized: string; estimatedTokens: number } {
  let state = initialState;
  for (const ref of refs) {
    if (state.estimatedTokens <= maxTokens) break;
    if (minPrefix >= 0) {
      if (ref.originalChars.length < SOFT_TRUNCATE_MIN_LENGTH) continue;
    } else if (ref.truncatedPrefix === -1) {
      continue;
    }

    const hi =
      ref.truncatedPrefix !== undefined
        ? ref.truncatedPrefix - 1
        : ref.originalChars.length - 1;
    if (hi < minPrefix) continue;

    writeStringRef(ref, truncateCharsToPrefix(ref.originalChars, minPrefix));
    const floorProbe = serializeWithBudgetMeta(root, maxTokens, omittedItems);
    if (floorProbe.estimatedTokens > maxTokens) {
      ref.truncatedPrefix = minPrefix;
      state = floorProbe;
      continue;
    }

    let lo = minPrefix + 1;
    let upper = hi;
    let best = minPrefix;
    while (lo <= upper) {
      const mid = Math.floor((lo + upper) / 2);
      writeStringRef(ref, truncateCharsToPrefix(ref.originalChars, mid));
      const probe = serializeWithBudgetMeta(root, maxTokens, omittedItems);
      if (probe.estimatedTokens <= maxTokens) {
        best = mid;
        lo = mid + 1;
      } else {
        upper = mid - 1;
      }
    }
    writeStringRef(ref, truncateCharsToPrefix(ref.originalChars, best));
    ref.truncatedPrefix = best;
    state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
    break;
  }
  return state;
}

function serializeWithBudgetMeta(
  root: Record<string, unknown>,
  maxTokens: number,
  omittedItems: number,
): { serialized: string; estimatedTokens: number } {
  let est = 0;
  let serialized = "";
  for (let pass = 0; pass < 4; pass += 1) {
    const meta: BudgetTruncationMeta = {
      truncated: true,
      max_tokens: maxTokens,
      estimated_tokens: est,
      omitted_items: omittedItems,
      narrowing_hint: BUDGET_NARROWING_HINT,
    };
    safeSetProperty(root, "_budget", meta);
    serialized = JSON.stringify(root);
    const nextEst = estimateTokens(serialized);
    if (nextEst === est) break;
    est = nextEst;
  }
  return { serialized, estimatedTokens: est };
}

export function applyMaxTokens(
  value: unknown,
  maxTokens: number,
): { value: unknown; serialized: string } {
  if (value === undefined) {
    return { value: null, serialized: "null" };
  }
  const initial = JSON.stringify(value);
  if (initial === undefined) {
    return { value: null, serialized: "null" };
  }
  if (estimateTokens(initial) <= maxTokens) {
    return { value, serialized: initial };
  }

  const cloned: unknown = JSON.parse(initial);
  let root: Record<string, unknown>;
  if (Array.isArray(cloned)) {
    root = { items: cloned };
  } else if (isPlainObject(cloned)) {
    root = cloned;
  } else {
    root = { value: cloned };
  }

  let omittedItems = 0;
  let state = serializeWithBudgetMeta(root, maxTokens, omittedItems);

  // Pass 1: Deterministically trim live array tails while keeping head items.
  // Re-collect live arrays each step so detaching parent elements never mutates
  // or counts descendant arrays that are no longer reachable from root.
  while (state.estimatedTokens > maxTokens) {
    const arr = collectMutableArrays(root).find(
      (candidate) => candidate.length > 1,
    );
    if (!arr) break;
    const original = arr.slice();
    arr.length = 0;
    arr.push(original[0]);
    const minOmitted = omittedItems + (original.length - 1);
    const minProbe = serializeWithBudgetMeta(root, maxTokens, minOmitted);
    if (minProbe.estimatedTokens > maxTokens) {
      omittedItems = minOmitted;
      state = minProbe;
      continue;
    }

    let lo = 2;
    let hi = original.length - 1;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      arr.length = 0;
      arr.push(...original.slice(0, mid));
      const candidateOmitted = omittedItems + (original.length - mid);
      const probe = serializeWithBudgetMeta(root, maxTokens, candidateOmitted);
      if (probe.estimatedTokens <= maxTokens) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    arr.length = 0;
    arr.push(...original.slice(0, best));
    omittedItems += original.length - best;
    state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
  }

  // Pass 2: Deterministically truncate non-protected string fields (free-text
  // fields first, then other non-protected strings), never corrupting protected
  // identifiers, timestamps, cursors, or core schema fields.
  if (state.estimatedTokens > maxTokens) {
    const allRefs = collectMutableStrings(root);
    const freeTextRefs = allRefs.filter((ref) => ref.tier === 0);
    const otherRefs = allRefs.filter((ref) => ref.tier === 1);

    state = truncateStringRefs(
      root,
      freeTextRefs,
      maxTokens,
      omittedItems,
      state,
      SOFT_TRUNCATE_PREFIX_CHARS,
    );
    if (state.estimatedTokens > maxTokens) {
      state = truncateStringRefs(
        root,
        freeTextRefs,
        maxTokens,
        omittedItems,
        state,
        -1,
      );
    }
    if (state.estimatedTokens > maxTokens) {
      state = truncateStringRefs(
        root,
        otherRefs,
        maxTokens,
        omittedItems,
        state,
        SOFT_TRUNCATE_PREFIX_CHARS,
      );
    }
    if (state.estimatedTokens > maxTokens) {
      state = truncateStringRefs(
        root,
        otherRefs,
        maxTokens,
        omittedItems,
        state,
        -1,
      );
    }
  }

  // Pass 3: If still over budget, trim remaining live 1-element arrays to 0.
  const emptiedArrays = new WeakSet<unknown[]>();
  while (state.estimatedTokens > maxTokens) {
    const arr = collectMutableArrays(root).find(
      (candidate) => candidate.length > 0,
    );
    if (!arr) break;
    omittedItems += arr.length;
    arr.length = 0;
    emptiedArrays.add(arr);
    state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
  }

  // Pass 4: Last-resort shed top-level fields in strict priority order so core
  // envelope fields survive whenever possible while keeping JSON within budget.
  if (state.estimatedTokens > maxTokens) {
    const droppableKeys = Object.keys(root)
      .filter((key) => key !== "_budget")
      .sort((a, b) => {
        const tierDiff = getPass4DropTier(a) - getPass4DropTier(b);
        if (tierDiff !== 0) return tierDiff;
        const sizeA =
          Buffer.byteLength(JSON.stringify(a), "utf8") +
          1 +
          safeJsonByteLength(root[a]);
        const sizeB =
          Buffer.byteLength(JSON.stringify(b), "utf8") +
          1 +
          safeJsonByteLength(root[b]);
        return sizeB - sizeA;
      });
    for (const key of droppableKeys) {
      if (state.estimatedTokens <= maxTokens) break;
      const droppedValue = root[key];
      delete root[key];
      if (!(Array.isArray(droppedValue) && emptiedArrays.has(droppedValue))) {
        omittedItems += 1;
      }
      state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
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
