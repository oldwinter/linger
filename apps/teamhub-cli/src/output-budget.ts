import type { CommandOption } from "./command-definition.js";
import { echo, invalidFlag } from "./input-issues.js";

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

export interface OutputBudgetOptions {
  readonly fields?: readonly (readonly string[])[];
  readonly compact?: boolean;
  readonly maxTokens?: number;
}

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

export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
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

function truncateStringSafe(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 3) return chars.slice(0, maxChars).join("");
  return chars.slice(0, maxChars - 3).join("") + "...";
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
  arrays.sort(
    (a, b) =>
      Buffer.byteLength(JSON.stringify(b), "utf8") -
      Buffer.byteLength(JSON.stringify(a), "utf8"),
  );
  return arrays;
}

interface StringRef {
  readonly container: Record<string, unknown> | unknown[];
  readonly key: string | number;
  readonly byteLength: number;
}

function collectMutableStrings(root: Record<string, unknown>): StringRef[] {
  const refs: StringRef[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const val = node[i];
        if (typeof val === "string") {
          refs.push({
            container: node,
            key: i,
            byteLength: Buffer.byteLength(val, "utf8"),
          });
        } else if (isPlainObject(val) || Array.isArray(val)) {
          visit(val);
        }
      }
    } else if (isPlainObject(node)) {
      for (const [key, val] of Object.entries(node)) {
        if (key === "_budget") continue;
        if (typeof val === "string") {
          refs.push({
            container: node,
            key,
            byteLength: Buffer.byteLength(val, "utf8"),
          });
        } else if (isPlainObject(val) || Array.isArray(val)) {
          visit(val);
        }
      }
    }
  };
  visit(root);
  refs.sort((a, b) => b.byteLength - a.byteLength);
  return refs;
}

function readStringRef(ref: StringRef): string {
  return (ref.container as Record<string | number, string>)[ref.key]!;
}

function writeStringRef(ref: StringRef, value: string): void {
  (ref.container as Record<string | number, string>)[ref.key] = value;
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
  const initial = JSON.stringify(value);
  if (estimateTokens(initial) <= maxTokens) {
    return { value, serialized: initial };
  }

  let root: Record<string, unknown>;
  if (Array.isArray(value)) {
    root = { items: structuredClone(value) };
  } else if (isPlainObject(value)) {
    root = structuredClone(value);
  } else {
    root = { value: structuredClone(value) };
  }

  let omittedItems = 0;
  let state = serializeWithBudgetMeta(root, maxTokens, omittedItems);

  // Pass 1: Deterministically trim array tails while keeping head items.
  if (state.estimatedTokens > maxTokens) {
    const arrays = collectMutableArrays(root);
    for (const arr of arrays) {
      if (state.estimatedTokens <= maxTokens) break;
      if (arr.length <= 1) continue;
      const original = arr.slice();
      // Binary search largest head length in [1, original.length] that fits.
      let lo = 1;
      let hi = original.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        arr.length = 0;
        arr.push(...original.slice(0, mid));
        const candidateOmitted = omittedItems + (original.length - mid);
        const probe = serializeWithBudgetMeta(
          root,
          maxTokens,
          candidateOmitted,
        );
        if (probe.estimatedTokens <= maxTokens) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      const keep = best > 0 ? best : 1;
      arr.length = 0;
      arr.push(...original.slice(0, keep));
      omittedItems += original.length - keep;
      state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
    }
  }

  // Pass 2: Deterministically truncate oversized string fields (longest first).
  if (state.estimatedTokens > maxTokens) {
    const minChars = 12;
    for (
      let round = 0;
      round < 24 && state.estimatedTokens > maxTokens;
      round += 1
    ) {
      const stringRefs = collectMutableStrings(root).filter(
        (ref) => Array.from(readStringRef(ref)).length > minChars,
      );
      if (stringRefs.length === 0) break;
      const target = stringRefs[0]!;
      const original = readStringRef(target);
      const originalChars = Array.from(original);

      let lo = minChars;
      let hi = originalChars.length - 1;
      let best = minChars;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        writeStringRef(target, truncateStringSafe(original, mid));
        const probe = serializeWithBudgetMeta(root, maxTokens, omittedItems);
        if (probe.estimatedTokens <= maxTokens) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      writeStringRef(target, truncateStringSafe(original, best));
      state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
    }
  }

  // Pass 3: If still over budget, trim remaining 1-element arrays to 0.
  if (state.estimatedTokens > maxTokens) {
    const arrays = collectMutableArrays(root);
    for (const arr of arrays) {
      if (state.estimatedTokens <= maxTokens) break;
      if (arr.length === 0) continue;
      omittedItems += arr.length;
      arr.length = 0;
      state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
    }
  }

  // Pass 4: Last-resort shed largest non-preserved top-level fields so JSON
  // stays within budget whenever the budget can fit `_budget` itself.
  if (state.estimatedTokens > maxTokens) {
    const priorityKeep = new Set([
      "_budget",
      "id",
      "status",
      "next_cursor",
      "has_more",
    ]);
    const droppableKeys = Object.keys(root)
      .filter((key) => !priorityKeep.has(key))
      .sort(
        (a, b) =>
          Buffer.byteLength(JSON.stringify(root[b]), "utf8") -
          Buffer.byteLength(JSON.stringify(root[a]), "utf8"),
      );
    for (const key of droppableKeys) {
      if (state.estimatedTokens <= maxTokens) break;
      delete root[key];
      state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
    }
    if (state.estimatedTokens > maxTokens) {
      for (const key of Object.keys(root)) {
        if (key === "_budget") continue;
        if (state.estimatedTokens <= maxTokens) break;
        delete root[key];
        state = serializeWithBudgetMeta(root, maxTokens, omittedItems);
      }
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
  return JSON.stringify(current);
}
