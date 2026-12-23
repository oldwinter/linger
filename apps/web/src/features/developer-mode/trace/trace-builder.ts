import { redactCommandCredentials } from "@linger/service-kit/command-redaction";

import {
  latestRuntimeUsageEvent,
  runtimeStoppedEvent,
} from "@/features/rooms/runtime-status/runtime-presentation-events";
import {
  asObject,
  extractCompactionInfo,
  indexToolCalls,
  nativeOutput,
  nativePayload,
  nativeToolResultFailed,
  pairDurationMs,
  stringValue,
} from "@/features/rooms/task-sidebar/adapters/native-activity-records";
import type {
  TeamHubMessageActivityLog,
  TeamHubMessageActivityRecord,
  TeamHubRuntimePresentationEventRecord,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";

import type {
  RunTraceStatus,
  RunTraceView,
  TraceExportOptions,
  TraceRedactedField,
  TraceSpan,
  TraceSpanKind,
  TraceSpanStatus,
} from "./trace-types";

export const MAX_SPAN_PAYLOAD_BYTES = 64 * 1024;
const MAX_STRING_LEAF_BYTES = 32 * 1024;
const MAX_JSON_PARSE_CHARS = 512 * 1024;
const MAX_JSON_PARSE_DEPTH = 4;
const MAX_EMBEDDED_JSON_FRAGMENTS = 64;
const MAX_EMBEDDED_JSON_ATTEMPTS = 128;
const MAX_EMBEDDED_JSON_BUDGET_CHARS = 1024 * 1024;
const MAX_ID_COLLECTION_JSON_CHARS = 2 * 1024 * 1024;
const MAX_ID_COLLECTION_FRAGMENTS = 256;
const MAX_SNAPSHOT_DETAIL_BYTES = 8 * 1024;

const UTF8_ENCODER = new TextEncoder();

const SECRET_KEY_RE =
  /(?:token|secret|password|passwd|passphrase|cookie|credential|api[_-]?key|apikey|authorization|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|jwt)/i;

const NUMERIC_TOKEN_METRIC_KEYS = new Set([
  "input",
  "output",
  "cacheread",
  "cachewrite",
  "reasoning",
  "inputtokens",
  "outputtokens",
  "totaltokens",
  "pretokens",
  "posttokens",
  "cachedinputtokens",
  "reasoningoutputtokens",
]);

const TOKEN_EXEMPTION_KEYS = new Set([
  "tokens",
  "inputtokens",
  "outputtokens",
  "totaltokens",
  "pretokens",
  "posttokens",
  "cachedinputtokens",
  "reasoningoutputtokens",
]);

const IDENTIFIER_KEY_NAMES = new Set([
  "id",
  "runid",
  "localrunid",
  "roomid",
  "sourceroomid",
  "targetroomid",
  "room",
  "messageid",
  "clientid",
  "installid",
  "computerid",
  "deviceid",
  "daemonid",
  "tenantid",
  "threadid",
  "sessionid",
  "conversationid",
  "turnid",
  "toolcallid",
  "callid",
  "tooluseid",
  "outputid",
  "activityid",
  "operationid",
  "invocationid",
  "traceid",
  "spanid",
  "parentid",
  "actorid",
  "agentid",
  "agentactorid",
  "accountid",
  "userid",
  "ownerid",
  "authorid",
  "memberid",
  "taskid",
  "workitemid",
  "workspaceid",
  "documentid",
  "artifactid",
  "segmentid",
  "eventid",
  "requestid",
  "correlationid",
  "contextkey",
  "serverurl",
  "updatefeedurl",
  "defaultupdatefeedurl",
  "paths",
  "userdata",
  "configfile",
  "logsdir",
  "updatesdir",
  "localhome",
  "cwd",
  "workdir",
  "workspacepath",
]);

const IDENTIFIER_KEY_SUFFIX_RE =
  /(?:(?:^|[_-])(?:id|ids|uuid|uuids|guid|guids)|[a-z](?:Id|Ids|Uuid|Uuids|Guid|Guids))$/u;

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;

const SAFE_ANONYMOUS_METADATA_KEYS = new Set([
  "sequence",
  "granularity",
  "cumulativeKvHitRatio",
  "ordinal",
  "nativeType",
  "mcpServer",
  "missingResult",
  "preTokens",
  "postTokens",
  "outputKind",
  "surface",
  "continues",
  "code",
  "runtimeType",
  "activityKind",
  "status",
  "source",
  "blockCount",
  "totalChars",
  "truncated",
  "reason",
  "agentName",
  "instructionsStatus",
  "spanCount",
]);

const LOCAL_MODEL_HINT_RE =
  /(?:^|[:/_-])(?:ollama|omlx|mlx|llama\.cpp|lmstudio|gguf|q4_k|q8_0|local)(?:$|[:/_-])/i;

interface SpanUnclippedPayloads {
  readonly inputPreview?: unknown;
  readonly outputPreview?: unknown;
  readonly rawPayload?: unknown;
}

interface UnclippedTraceExportSource {
  readonly rawInput: BuildRunTraceInput;
  readonly spanPayloads: ReadonlyMap<string, SpanUnclippedPayloads>;
}

const UNCLIPPED_TRACE_SOURCES = new WeakMap<
  RunTraceView,
  UnclippedTraceExportSource
>();

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function truncateUtf8String(
  text: string,
  maxBytes: number,
): { readonly value: string; readonly truncated: boolean } {
  if (utf8ByteLength(text) <= maxBytes) {
    return { value: text, truncated: false };
  }
  const suffix = "\n...[TRUNCATED]";
  const suffixBytes = utf8ByteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  let bytes = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > budget) break;
    bytes += chBytes;
    endIndex += ch.length;
  }
  return {
    value: `${text.slice(0, endIndex)}${suffix}`,
    truncated: true,
  };
}

function clipStructuredUtf8Payload(
  value: unknown,
  maxBytes = MAX_SPAN_PAYLOAD_BYTES,
): { readonly value: unknown; readonly truncated: boolean } {
  if (value === undefined) return { value: undefined, truncated: false };
  const budget = { remaining: maxBytes, truncated: false };

  const walk = (item: unknown, depth: number): unknown => {
    if (depth > 16) {
      budget.truncated = true;
      return "[TRUNCATED_DEPTH]";
    }
    if (
      item === null ||
      typeof item === "boolean" ||
      typeof item === "number"
    ) {
      budget.remaining -= utf8ByteLength(String(item)) + 2;
      return item;
    }
    if (typeof item === "string") {
      const limit = Math.min(
        MAX_STRING_LEAF_BYTES,
        Math.max(32, budget.remaining),
      );
      const clipped = truncateUtf8String(item, limit);
      if (clipped.truncated) budget.truncated = true;
      budget.remaining -= utf8ByteLength(clipped.value) + 2;
      return clipped.value;
    }
    if (Array.isArray(item)) {
      const out: unknown[] = [];
      for (const el of item) {
        if (budget.remaining <= 64) {
          budget.truncated = true;
          out.push("...[TRUNCATED_ITEMS]");
          break;
        }
        out.push(walk(el, depth + 1));
      }
      return out;
    }
    if (typeof item === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
        if (budget.remaining <= 64) {
          budget.truncated = true;
          out._truncated = true;
          break;
        }
        budget.remaining -= utf8ByteLength(k) + 4;
        out[k] = walk(v, depth + 1);
      }
      return out;
    }
    return "[UNSERIALIZABLE_PAYLOAD]";
  };

  return {
    value: walk(value, 0),
    truncated: budget.truncated,
  };
}

function isIdentifierKey(key: string): boolean {
  const collapsed = key.toLowerCase().replaceAll(/[-_]/g, "");
  if (IDENTIFIER_KEY_NAMES.has(collapsed)) return true;
  return IDENTIFIER_KEY_SUFFIX_RE.test(key);
}

function isNumericTokenCountObject(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(([k, v]) => {
    const collapsed = k.toLowerCase().replaceAll(/[-_]/g, "");
    return (
      NUMERIC_TOKEN_METRIC_KEYS.has(collapsed) &&
      typeof v === "number" &&
      Number.isFinite(v)
    );
  });
}

function isSafeSecretExemption(collapsedKey: string, item: unknown): boolean {
  if (collapsedKey === "credentialsredacted" || collapsedKey === "redacted") {
    return typeof item === "boolean";
  }
  if (collapsedKey === "redactedfields") {
    return Array.isArray(item);
  }
  if (TOKEN_EXEMPTION_KEYS.has(collapsedKey)) {
    return (
      (typeof item === "number" && Number.isFinite(item)) ||
      isNumericTokenCountObject(item)
    );
  }
  return false;
}

interface EmbeddedJsonCandidate {
  readonly start: number;
  readonly end: number;
  readonly childStart: number;
}

interface EmbeddedJsonScanFrame {
  readonly kind: "{" | "[";
  readonly pos: number;
  readonly candidateStart: number;
  firstNonWs: string;
  hasColon: boolean;
  valid: boolean;
}

/**
 * Single-pass O(n) append-only post-order flat-index stack scanner for balanced
 * JSON objects inside arbitrary text (P1-3, P1-4). Zero per-frame child
 * copying, zero sorting, and preserves inner candidate fallback when an outer
 * brace slice fails JSON.parse.
 */
function findEmbeddedJsonCandidates(text: string): EmbeddedJsonCandidate[] {
  const stack: EmbeddedJsonScanFrame[] = [];
  const candidates: EmbeddedJsonCandidate[] = [];
  let inString = false;
  let escape = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      } else if (ch === "\n" || ch === "\r") {
        inString = false;
        escape = false;
        const topFrame = stack[stack.length - 1];
        if (topFrame) topFrame.valid = false;
      }
      continue;
    }
    if (stack.length > 0 && ch === '"') {
      const topFrame = stack[stack.length - 1]!;
      if (topFrame.firstNonWs === "") topFrame.firstNonWs = '"';
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      const parent = stack[stack.length - 1];
      if (parent && parent.firstNonWs === "") parent.firstNonWs = ch;
      stack.push({
        kind: ch,
        pos: i,
        candidateStart: candidates.length,
        firstNonWs: "",
        hasColon: false,
        valid: true,
      });
      continue;
    }
    if (ch === "}") {
      const frame = stack[stack.length - 1];
      if (frame && frame.kind === "{") {
        stack.pop();
        if (frame.valid && frame.firstNonWs === '"' && frame.hasColon) {
          candidates.push({
            start: frame.pos,
            end: i,
            childStart: frame.candidateStart,
          });
        }
      }
      continue;
    }
    if (ch === "]") {
      const frame = stack[stack.length - 1];
      if (frame && frame.kind === "[") {
        stack.pop();
      }
      continue;
    }
    if (ch === ":") {
      const frame = stack[stack.length - 1];
      if (frame && frame.kind === "{") frame.hasColon = true;
      continue;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      const frame = stack[stack.length - 1];
      if (frame && frame.firstNonWs === "") frame.firstNonWs = ch;
    }
  }
  return candidates;
}

interface EmbeddedJsonTransformOptions {
  readonly maxChars: number;
  readonly maxFragments?: number;
  readonly maxAttempts?: number;
  readonly maxBudgetChars?: number;
  readonly failClosedOnBudget?: boolean;
}

function transformEmbeddedJsonStrings(
  text: string,
  transform: (parsed: unknown, nextJsonDepth: number) => unknown,
  jsonDepth: number,
  options: EmbeddedJsonTransformOptions,
): {
  readonly transformedWholeJson: boolean;
  readonly text: string;
  readonly truncated: boolean;
} {
  const failClosed = options.failClosedOnBudget ?? true;
  if (jsonDepth >= MAX_JSON_PARSE_DEPTH) {
    const trimmedDepth = text.trim();
    if (
      failClosed &&
      (trimmedDepth.startsWith("{") || trimmedDepth.startsWith("["))
    ) {
      return {
        transformedWholeJson: true,
        text: "[TRUNCATED_DEPTH]",
        truncated: true,
      };
    }
    return { transformedWholeJson: false, text, truncated: false };
  }

  let work = text;
  let clippedBySize = false;
  if (work.length > options.maxChars) {
    if (failClosed) {
      work = `${work.slice(0, options.maxChars)}\n...[TRUNCATED]`;
      clippedBySize = true;
    } else {
      work = work.slice(0, options.maxChars);
    }
  }

  const trimmed = work.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return {
          transformedWholeJson: true,
          text: JSON.stringify(transform(parsed, jsonDepth + 1)),
          truncated: clippedBySize,
        };
      }
    } catch {
      // Fall through to linear embedded fragment scan.
    }
  }

  if (!work.includes("{")) {
    return {
      transformedWholeJson: false,
      text: work,
      truncated: clippedBySize,
    };
  }

  const maxFragments = options.maxFragments ?? MAX_EMBEDDED_JSON_FRAGMENTS;
  const maxAttempts = options.maxAttempts ?? MAX_EMBEDDED_JSON_ATTEMPTS;
  const maxBudgetChars =
    options.maxBudgetChars ?? MAX_EMBEDDED_JSON_BUDGET_CHARS;

  const candidates = findEmbeddedJsonCandidates(work);
  if (candidates.length === 0) {
    return {
      transformedWholeJson: false,
      text: work,
      truncated: clippedBySize,
    };
  }

  let out = "";
  let cursor = 0;
  let fragments = 0;
  let attempts = 0;
  let parsedChars = 0;
  let budgetExceeded = false;

  const workStack: number[] = [];
  const pushDirectRange = (lo: number, hi: number): void => {
    for (let k = hi; k >= lo; ) {
      workStack.push(k);
      k = candidates[k]!.childStart - 1;
    }
  };
  pushDirectRange(0, candidates.length - 1);

  while (workStack.length > 0) {
    const idx = workStack.pop()!;
    const cand = candidates[idx]!;
    if (cand.start < cursor) continue;
    const sliceLen = cand.end + 1 - cand.start;
    if (
      fragments >= maxFragments ||
      attempts >= maxAttempts ||
      parsedChars + sliceLen > maxBudgetChars
    ) {
      if (
        fragments < maxFragments &&
        attempts < maxAttempts &&
        sliceLen > maxBudgetChars &&
        cand.childStart < idx
      ) {
        attempts += 1;
        pushDirectRange(cand.childStart, idx - 1);
        continue;
      }
      if (failClosed) {
        // P1-1 & P1-3: NEVER splice unprocessed over-budget tail raw.
        out += work.slice(cursor, cand.start);
        out += "\n...[TRUNCATED]";
        cursor = work.length;
      }
      budgetExceeded = true;
      break;
    }
    attempts += 1;
    parsedChars += sliceLen;
    try {
      const parsed: unknown = JSON.parse(work.slice(cand.start, cand.end + 1));
      if (parsed && typeof parsed === "object") {
        out += work.slice(cursor, cand.start);
        out += JSON.stringify(transform(parsed, jsonDepth + 1));
        cursor = cand.end + 1;
        fragments += 1;
        continue;
      }
    } catch {
      // Malformed outer brace slice; descend into direct children if any.
    }
    if (cand.childStart < idx) {
      pushDirectRange(cand.childStart, idx - 1);
    }
  }

  if (cursor === 0 && !budgetExceeded) {
    return {
      transformedWholeJson: false,
      text: work,
      truncated: clippedBySize,
    };
  }
  if (!budgetExceeded || !failClosed) {
    out += work.slice(cursor);
  }
  return {
    transformedWholeJson: false,
    text: out,
    truncated: clippedBySize || budgetExceeded,
  };
}

const TRACE_JSON_SECRET_FIELD_RE =
  /"([^"\\\r\n]{0,64}(?:proxy[-_]?authorization|authorization|set[-_]?cookie|cookie|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|session[-_]?token|id[-_]?token|bearer[-_]?token|client[-_]?secret|private[-_]?key|access[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|secret|password|passwd|passphrase|credential|credentials|jwt|tokens?|th_(?:svc|agent|run|sess|usr|api|pat)_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+)[^"\\\r\n]{0,64})"\s*:\s*("(?:\\.|[^"\\\r\n])*"?|\[(?:"(?:\\.|[^"\\])*"|[^[\]"])*\]|\[[\s\S]*$|\{[\s\S]*$)/giu;

const TRACE_LINGER_TOKEN_RE =
  /\b(?:th_(?:svc|agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{3,})?/gu;

const TRACE_JWT_RE =
  /\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b/gu;

const TRACE_VENDOR_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/gu;

function redactPlainTraceText(text: string): string {
  let out = text
    // 1. PEM private keys (complete and upstream-truncated).
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/giu,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/giu,
      "[REDACTED_PRIVATE_KEY]",
    )
    // 2. Fallback redaction for malformed/truncated embedded JSON secret strings,
    // arrays, and unclosed objects (P1-2: never leaves truncated cookie or tokens).
    .replace(
      TRACE_JSON_SECRET_FIELD_RE,
      (match, rawKey: string, rawVal: string) => {
        const collapsed = rawKey.toLowerCase().replaceAll(/[-_]/g, "");
        if (
          collapsed === "credentialsredacted" ||
          collapsed === "redacted" ||
          collapsed === "redactedfields"
        ) {
          return match;
        }
        const trimmedVal = rawVal.trim();
        if (
          TOKEN_EXEMPTION_KEYS.has(collapsed) &&
          trimmedVal.startsWith("{") &&
          trimmedVal.endsWith("}")
        ) {
          try {
            const parsed: unknown = JSON.parse(trimmedVal);
            if (isNumericTokenCountObject(parsed)) return match;
          } catch {
            // Fall through to redaction.
          }
        }
        const scrubbedKey = rawKey
          .replace(TRACE_LINGER_TOKEN_RE, "[REDACTED]")
          .replace(TRACE_VENDOR_KEY_RE, "[REDACTED]")
          .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]")
          .replace(TRACE_JWT_RE, "[REDACTED]");
        return `${JSON.stringify(scrubbedKey)}:"[REDACTED]"`;
      },
    )
    // 3. Full authentication & cookie headers FIRST (including legacy half-redacted forms).
    .replace(
      /(^|[\r\n])\s*(proxy-authorization|authorization|set-cookie|cookie)\s*[:=]\s*[^\r\n]+/giu,
      "$1$2: [REDACTED]",
    )
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/giu, "$1: [REDACTED]")
    .replace(
      /\b(proxy-authorization|authorization)\s*[:=]\s*(?:(?:Bearer|Basic|Digest|Token|ApiKey)\s+\S+|\[REDACTED\][^\r\n,;}\]"']*)/giu,
      "$1: [REDACTED]",
    )
    .replace(
      /\b(set-cookie|cookie)\s*=\s*\[REDACTED\][^\r\n]*/giu,
      "$1=[REDACTED]",
    )
    // 4. Standalone Bearer / Basic schemes.
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]")
    // 5. Linger prefixed tokens.
    .replace(TRACE_LINGER_TOKEN_RE, "[REDACTED]")
    // 6. Short and standard JWTs.
    .replace(TRACE_JWT_RE, "[REDACTED]")
    // 7. Vendor API keys.
    .replace(TRACE_VENDOR_KEY_RE, "[REDACTED]")
    // 8. Generic non-header key=value secrets (including quoted/unclosed values).
    .replace(
      /\b([A-Za-z0-9_]*?(?:proxy[_-]?authorization|authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|bearer[_-]?token|client[_-]?secret|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|cookie|set[-_]?cookie|credential|credentials|secret|password|passwd|passphrase|token|jwt))(\s*[:=]\s*)((?:Bearer|Basic)\s+\[REDACTED\]|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|\[REDACTED(?:_[A-Z_]+)?\]|[^\s,;'"}\]]+)/giu,
      (match, key: string, sep: string, val: string) =>
        /^(?:Bearer|Basic)\s+\[REDACTED\]$/iu.test(val)
          ? match
          : `${key}${sep}[REDACTED]`,
    );
  // Trace exports need the complete path here, before any home abbreviation.
  out = redactCommandCredentials(out);
  out = out
    // Quoted paths can include spaces in the user or project name.
    .replace(
      /(["'`])(?:\/(?:Users|home)\/|[A-Za-z]:[\\/]Users[\\/])(?:(?!\1)[^\r\n])*\1/giu,
      "$1[REDACTED_PATH]$1",
    )
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\s"'`<>]*/giu, "[REDACTED_PATH]")
    .replace(
      /(?:\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|\/(?:private\/)?tmp|\/private\/var|\/var\/(?:lib|folders))(?:\/[^\s"'`<>]*)?/gu,
      "[REDACTED_PATH]",
    );
  return out;
}

export function redactTraceText(text: string, jsonDepth = 0): string {
  const jsonPass = transformEmbeddedJsonStrings(
    text,
    (parsed, nextDepth) => redactTracePayload(parsed, 0, nextDepth),
    jsonDepth,
    {
      maxChars: MAX_JSON_PARSE_CHARS,
      failClosedOnBudget: true,
    },
  );
  if (jsonPass.transformedWholeJson) {
    return jsonPass.text;
  }
  return redactPlainTraceText(jsonPass.text);
}

export function redactTracePayload(
  value: unknown,
  depth = 0,
  jsonDepth = 0,
): unknown {
  if (depth > 16) return "[TRUNCATED_DEPTH]";
  if (typeof value === "string") return redactTraceText(value, jsonDepth);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactTracePayload(item, depth + 1, jsonDepth));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const collapsed = key.toLowerCase().replaceAll(/[-_]/g, "");
    const scrubbedKey = redactTraceText(key, jsonDepth);
    const safeKey =
      scrubbedKey in result
        ? `${scrubbedKey}#${Object.keys(result).length}`
        : scrubbedKey;
    if (
      !isSafeSecretExemption(collapsed, item) &&
      (SECRET_KEY_RE.test(key) || scrubbedKey !== key)
    ) {
      result[safeKey] = "[REDACTED]";
    } else {
      result[safeKey] = redactTracePayload(item, depth + 1, jsonDepth);
    }
  }
  return result;
}

function parseMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function mapOutcomeStatus(
  outcome?: "completed" | "succeeded" | "failed" | "canceled" | "declined",
): TraceSpanStatus {
  switch (outcome) {
    case "completed":
    case "succeeded":
      return "ok";
    case "failed":
      return "error";
    case "canceled":
      return "canceled";
    case "declined":
      return "declined";
    default:
      return "running";
  }
}

function inferToolSpanKindFromRecord(
  record: TeamHubMessageActivityRecord,
): TraceSpanKind {
  const payload = nativePayload(record);
  const invocation = asObject(payload?.invocation);
  const server = stringValue(invocation?.server);
  if (server || record.native_type.includes("mcp_tool_call")) {
    return "mcp_call";
  }
  const toolName = (
    stringValue(invocation?.tool) ??
    record.tool_name ??
    ""
  ).toLowerCase();
  if (
    toolName.startsWith("mcp:") ||
    toolName.startsWith("mcp_") ||
    record.native_type.includes("mcp")
  ) {
    return "mcp_call";
  }
  if (
    toolName.includes("retriev") ||
    toolName.includes("knowledge") ||
    toolName.includes("wiki") ||
    toolName.includes("memory")
  ) {
    return "retrieval";
  }
  return "tool_call";
}

function inferLiveActivitySpanKind(kind: string): TraceSpanKind {
  switch (kind) {
    case "mcp":
      return "mcp_call";
    case "retrieval":
    case "search":
      return "retrieval";
    default:
      return "tool_call";
  }
}

function extractToolInput(record: TeamHubMessageActivityRecord): unknown {
  const payload = nativePayload(record);
  const invocation = asObject(payload?.invocation);
  if (invocation) {
    return redactTracePayload({
      ...(invocation.server ? { server: invocation.server } : {}),
      ...(invocation.tool ? { tool: invocation.tool } : {}),
      ...(invocation.arguments !== undefined
        ? { arguments: invocation.arguments }
        : {}),
    });
  }
  if (payload?.input !== undefined) return redactTracePayload(payload.input);
  if (payload?.arguments !== undefined) {
    return redactTracePayload(payload.arguments);
  }
  if (payload?.args !== undefined) return redactTracePayload(payload.args);
  if (payload?.command !== undefined) {
    return redactTracePayload({ command: payload.command });
  }
  return redactTracePayload(payload ?? record.native_record);
}

function mapRedactedFields(
  fields: TeamHubMessageActivityRecord["redacted_fields"] | undefined,
): TraceRedactedField[] {
  if (!fields || fields.length === 0) return [];
  return fields.map((item) => ({
    path: item.path,
    reason: item.reason,
    ...(item.byte_count !== undefined ? { byteCount: item.byte_count } : {}),
  }));
}

function buildModelRequestSpans(
  usageEvent: TeamHubUsageUpdatedEvent | undefined,
  parentId: string,
  unclippedPayloads: Map<string, SpanUnclippedPayloads>,
): TraceSpan[] {
  if (!usageEvent) return [];
  const steps = usageEvent.steps ?? [];
  if (steps.length > 0) {
    return steps.map((step, index) => {
      const startedAtMs = step.started_at_unix_ms;
      const endedAtMs = step.responded_at_unix_ms;
      const durationMs =
        startedAtMs !== undefined && endedAtMs !== undefined
          ? Math.max(0, endedAtMs - startedAtMs)
          : undefined;
      const ttftMs =
        startedAtMs !== undefined && step.first_item_at_unix_ms !== undefined
          ? Math.max(0, step.first_item_at_unix_ms - startedAtMs)
          : undefined;
      const spanId = `model-step:${step.sequence}:${index}`;
      const unclippedRaw = redactTracePayload(step);
      unclippedPayloads.set(spanId, { rawPayload: unclippedRaw });
      const boundedRaw = clipStructuredUtf8Payload(unclippedRaw);
      return {
        id: spanId,
        parentId,
        kind: "model_request",
        name: step.model
          ? `#${step.sequence} (${redactTraceText(step.model)})`
          : `#${step.sequence}`,
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(endedAtMs !== undefined ? { endedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(step.model ? { model: redactTraceText(step.model) } : {}),
        tokens: {
          input: Math.max(0, step.usage.input),
          cacheRead: Math.max(0, step.usage.cache_read),
          cacheWrite: Math.max(0, step.usage.cache_write),
          output: Math.max(0, step.usage.output),
          ...(step.usage.reasoning !== undefined
            ? { reasoning: Math.max(0, step.usage.reasoning) }
            : {}),
        },
        ...(step.kv_hit_ratio !== undefined
          ? { kvHitRatio: step.kv_hit_ratio }
          : {}),
        ...(step.kv_degraded_reason
          ? { kvDegradedReason: step.kv_degraded_reason }
          : {}),
        metadata: {
          sequence: step.sequence,
          granularity: step.granularity,
          ...(step.cumulative_kv_hit_ratio !== undefined
            ? { cumulativeKvHitRatio: step.cumulative_kv_hit_ratio }
            : {}),
        },
        rawPayload: boundedRaw.value,
        ...(boundedRaw.truncated ? { truncated: true } : {}),
        children: [],
      };
    });
  }

  const startedAtMs = usageEvent.started_at_unix_ms;
  const endedAtMs = usageEvent.responded_at_unix_ms;
  const durationMs =
    startedAtMs !== undefined && endedAtMs !== undefined
      ? Math.max(0, endedAtMs - startedAtMs)
      : undefined;
  const ttftMs =
    startedAtMs !== undefined && usageEvent.first_item_at_unix_ms !== undefined
      ? Math.max(0, usageEvent.first_item_at_unix_ms - startedAtMs)
      : undefined;
  const counts = usageEvent.cumulative_usage ?? usageEvent.last_usage;
  const spanId = "model-step:1:0";
  const unclippedRaw = redactTracePayload(usageEvent);
  unclippedPayloads.set(spanId, { rawPayload: unclippedRaw });
  const boundedRaw = clipStructuredUtf8Payload(unclippedRaw);
  return [
    {
      id: spanId,
      parentId,
      kind: "model_request",
      name: usageEvent.model
        ? `#1 (${redactTraceText(usageEvent.model)})`
        : "#1",
      status: "ok",
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(endedAtMs !== undefined ? { endedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(usageEvent.model ? { model: redactTraceText(usageEvent.model) } : {}),
      tokens: {
        input: Math.max(0, counts.input),
        cacheRead: Math.max(0, counts.cache_read),
        cacheWrite: Math.max(0, counts.cache_write),
        output: Math.max(0, counts.output),
        ...(counts.reasoning !== undefined
          ? { reasoning: Math.max(0, counts.reasoning) }
          : {}),
      },
      ...(usageEvent.kv_hit_ratio !== undefined
        ? { kvHitRatio: usageEvent.kv_hit_ratio }
        : {}),
      ...(usageEvent.kv_degraded_reason
        ? { kvDegradedReason: usageEvent.kv_degraded_reason }
        : {}),
      rawPayload: boundedRaw.value,
      ...(boundedRaw.truncated ? { truncated: true } : {}),
      children: [],
    },
  ];
}

export interface BuildRunTraceInput {
  readonly traceId: string;
  readonly roomId: string;
  readonly messageId?: string;
  readonly agentName: string;
  readonly runCreatedAt?: string;
  readonly runUpdatedAt?: string;
  readonly runStatus?: "active" | "completed" | "aborted";
  readonly presentationEvents?: readonly TeamHubRuntimePresentationEventRecord[];
  readonly activityLog?: TeamHubMessageActivityLog;
  readonly activityLoadError?: boolean;
  readonly eventsLoadError?: boolean;
  readonly clientId?: string;
}

export function buildRunTraceView(input: BuildRunTraceInput): RunTraceView {
  const rootId = `turn:${input.traceId}`;
  const events = input.presentationEvents ?? [];
  const usageEvent = latestRuntimeUsageEvent(events);
  const stoppedEvent = runtimeStoppedEvent(events);
  const children: TraceSpan[] = [];
  const unclippedPayloads = new Map<string, SpanUnclippedPayloads>();
  let anyTruncated = Boolean(
    input.activityLog?.truncated || input.activityLog?.instructions?.truncated,
  );

  // P1-5: Parse live presentation activities into ordered FIFO instances so:
  // (1) operation-hashed activity_id correlates 1:1 with server-provided
  //     record.activity_id without double-counting, and
  // (2) repeated tool_call_id / activity_id consumes completions FIFO and
  //     never reuses an earlier completion for a later unfinished invocation.
  interface LiveActivityInstance {
    readonly activityId: string;
    readonly kind: TraceSpanKind;
    readonly rawKind: string;
    readonly name: string;
    readonly startedAtMs?: number;
    readonly unclippedContent?: unknown;
    unclippedDetail?: unknown;
    endedAtMs?: number;
    outcome?: "completed" | "succeeded" | "failed" | "canceled" | "declined";
    consumed: boolean;
  }
  interface OrphanLiveFinish {
    readonly outcome:
      | "completed"
      | "succeeded"
      | "failed"
      | "canceled"
      | "declined";
    readonly endedAtMs?: number;
  }

  const liveInstances: LiveActivityInstance[] = [];
  const liveQueuesById = new Map<string, LiveActivityInstance[]>();
  const orphanFinishesById = new Map<string, OrphanLiveFinish[]>();

  for (const record of events) {
    const ev = record.event;
    const evTimeMs = parseMs(record.created_at);
    if (ev.type === "activity.started") {
      const instance: LiveActivityInstance = {
        activityId: ev.activity_id,
        kind: inferLiveActivitySpanKind(ev.kind),
        rawKind: ev.kind,
        name: redactTraceText(ev.title),
        startedAtMs: evTimeMs,
        unclippedContent: ev.content
          ? redactTracePayload(ev.content)
          : undefined,
        consumed: false,
      };
      liveInstances.push(instance);
      const queue = liveQueuesById.get(ev.activity_id);
      if (queue) {
        queue.push(instance);
      } else {
        liveQueuesById.set(ev.activity_id, [instance]);
      }
    } else if (ev.type === "activity.updated") {
      const queue = liveQueuesById.get(ev.activity_id);
      const active =
        queue?.find((item) => item.outcome === undefined) ?? queue?.at(-1);
      if (active && ev.detail) {
        active.unclippedDetail = redactTraceText(ev.detail);
      }
    } else if (ev.type === "activity.finished") {
      const queue = liveQueuesById.get(ev.activity_id);
      const pending = queue?.find((item) => item.outcome === undefined);
      if (pending) {
        pending.endedAtMs = evTimeMs;
        pending.outcome = ev.outcome;
        if (pending.unclippedDetail === undefined && ev.content) {
          pending.unclippedDetail = redactTracePayload(ev.content);
        }
      } else {
        const orphan: OrphanLiveFinish = {
          outcome: ev.outcome,
          endedAtMs: evTimeMs,
        };
        const list = orphanFinishesById.get(ev.activity_id);
        if (list) {
          list.push(orphan);
        } else {
          orphanFinishesById.set(ev.activity_id, [orphan]);
        }
      }
    }
  }

  const hasContinuingOutput = events.some(
    (record) =>
      record.event.type === "presentation.output_created" &&
      record.event.continues === true,
  );
  const hasOpenLiveActivity = liveInstances.some(
    (inst) => inst.outcome === undefined,
  );
  const latestStatusEvent = [...events]
    .reverse()
    .find((record) => record.event.type === "status.changed");
  const hasActiveStatusEvent =
    latestStatusEvent?.event.type === "status.changed" &&
    latestStatusEvent.event.status !== "stopped";
  const hasActiveRuntimeSignal =
    !stoppedEvent &&
    input.runStatus !== "completed" &&
    input.runStatus !== "aborted" &&
    (input.runStatus === "active" ||
      hasContinuingOutput ||
      hasOpenLiveActivity ||
      hasActiveStatusEvent);

  const activityUnavailable =
    input.activityLog !== undefined && input.activityLog.status !== "available";

  // 1. Model request step spans from usage.updated.
  const modelSpans = buildModelRequestSpans(
    usageEvent,
    rootId,
    unclippedPayloads,
  );
  children.push(...modelSpans);

  // 2. Native runtime records (reasoning, tools, MCP, compaction) with 1:1 FIFO
  // live-activity correlation (P1-5).
  const toolIdOccurrence = new Map<string, number>();
  let nativeToolCount = 0;
  let nativeToolErrorCount = 0;

  const nativeRecords =
    input.activityLog?.status === "available" ? input.activityLog.records : [];
  const indexed = indexToolCalls(nativeRecords);

  const consumeLiveCorrelation = (
    keys: readonly string[],
  ): {
    readonly matchedFinish?: OrphanLiveFinish;
    readonly correlatedActivityId?: string;
  } => {
    for (const key of keys) {
      const queue = liveQueuesById.get(key);
      const nextUnconsumed = queue?.find((item) => !item.consumed);
      if (nextUnconsumed) {
        nextUnconsumed.consumed = true;
        return {
          correlatedActivityId: nextUnconsumed.activityId,
          ...(nextUnconsumed.outcome !== undefined
            ? {
                matchedFinish: {
                  outcome: nextUnconsumed.outcome,
                  endedAtMs: nextUnconsumed.endedAtMs,
                },
              }
            : {}),
        };
      }
    }
    for (const key of keys) {
      const orphans = orphanFinishesById.get(key);
      if (orphans && orphans.length > 0) {
        const nextOrphan = orphans.shift()!;
        return {
          correlatedActivityId: key,
          matchedFinish: nextOrphan,
        };
      }
    }
    return {};
  };

  for (const entry of indexed) {
    const { record, result, position } = entry;
    if (record.category === "tool_call") {
      nativeToolCount += 1;
      const payload = nativePayload(record);
      const nativeRecordObj = asObject(record.native_record);
      const correlationKeys: string[] = [];
      const addKey = (candidate: string | undefined) => {
        if (candidate && !correlationKeys.includes(candidate)) {
          correlationKeys.push(candidate);
        }
      };
      // Prefer server-correlated canonical activity_id exclusively when present
      // so an authoritative activity_id can never steal an unrelated raw-ID live event (P1-2, P1-5).
      if (record.activity_id || result?.activity_id) {
        addKey(record.activity_id);
        addKey(result?.activity_id);
      } else {
        addKey(record.tool_call_id);
        addKey(stringValue(payload?.call_id));
        addKey(stringValue(payload?.id));
        addKey(stringValue(nativeRecordObj?.id));
      }

      const { matchedFinish: matchedLiveFinish, correlatedActivityId } =
        consumeLiveCorrelation(correlationKeys);

      const occKey = record.tool_call_id ?? `pos:${position}`;
      const occ = (toolIdOccurrence.get(occKey) ?? 0) + 1;
      toolIdOccurrence.set(occKey, occ);

      const kind = inferToolSpanKindFromRecord(record);
      const invocation = asObject(payload?.invocation);
      const server = stringValue(invocation?.server);
      const toolName =
        stringValue(invocation?.tool) ?? record.tool_name ?? "tool";
      const displayName = redactTraceText(
        server ? `${server}.${toolName}` : toolName,
      );
      const startedAtMs = parseMs(record.timestamp);
      const endedAtMs =
        parseMs(result?.timestamp) ?? matchedLiveFinish?.endedAtMs;
      const durationMs =
        pairDurationMs(record, result) ??
        (startedAtMs !== undefined && endedAtMs !== undefined
          ? Math.max(0, endedAtMs - startedAtMs)
          : undefined);
      const failed = result
        ? nativeToolResultFailed(result)
        : nativeToolResultFailed(record);

      const spanStatus: TraceSpanStatus = failed
        ? "error"
        : result !== undefined
          ? "ok"
          : matchedLiveFinish !== undefined
            ? mapOutcomeStatus(matchedLiveFinish.outcome)
            : hasActiveRuntimeSignal
              ? "running"
              : "incomplete";
      if (spanStatus === "error") nativeToolErrorCount += 1;

      const redacted = [
        ...mapRedactedFields(record.redacted_fields),
        ...mapRedactedFields(result?.redacted_fields),
      ];
      const spanId = record.tool_call_id
        ? `native-tool:${record.tool_call_id}#${occ}`
        : `native-tool:ord:${record.ordinal}:pos:${position}`;
      const unclippedInput = extractToolInput(record);
      const unclippedOutput = result
        ? redactTracePayload(nativeOutput(result) ?? result.native_record)
        : undefined;
      const unclippedRaw = redactTracePayload(
        result ? { call: record, result } : record,
      );
      unclippedPayloads.set(spanId, {
        ...(unclippedInput !== undefined
          ? { inputPreview: unclippedInput }
          : {}),
        ...(unclippedOutput !== undefined
          ? { outputPreview: unclippedOutput }
          : {}),
        rawPayload: unclippedRaw,
      });

      const boundedInput = clipStructuredUtf8Payload(unclippedInput);
      const boundedOutput =
        unclippedOutput !== undefined
          ? clipStructuredUtf8Payload(unclippedOutput)
          : { value: undefined, truncated: false };
      const boundedRaw = clipStructuredUtf8Payload(unclippedRaw);
      const spanTruncated =
        boundedInput.truncated ||
        boundedOutput.truncated ||
        boundedRaw.truncated;
      if (spanTruncated) anyTruncated = true;

      const effectiveActivityId =
        record.activity_id ?? result?.activity_id ?? correlatedActivityId;

      children.push({
        id: spanId,
        parentId: rootId,
        kind,
        name: displayName,
        status: spanStatus,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(endedAtMs !== undefined ? { endedAtMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(boundedInput.value !== undefined
          ? { inputPreview: boundedInput.value }
          : {}),
        ...(boundedOutput.value !== undefined
          ? { outputPreview: boundedOutput.value }
          : {}),
        metadata: {
          ordinal: record.ordinal,
          nativeType: record.native_type,
          ...(record.tool_call_id ? { toolCallId: record.tool_call_id } : {}),
          ...(effectiveActivityId ? { activityId: effectiveActivityId } : {}),
          ...(server ? { mcpServer: server } : {}),
          ...(result === undefined ? { missingResult: true } : {}),
        },
        ...(redacted.length > 0 ? { redactedFields: redacted } : {}),
        rawPayload: boundedRaw.value,
        ...(spanTruncated ? { truncated: true } : {}),
        children: [],
      });
    } else if (record.category === "reasoning") {
      const startedAtMs = parseMs(record.timestamp);
      const redacted = mapRedactedFields(record.redacted_fields);
      const spanId = `native-reasoning:${record.ordinal}:${position}`;
      const unclippedOutput = redactTracePayload(record.native_record);
      unclippedPayloads.set(spanId, {
        outputPreview: unclippedOutput,
        rawPayload: unclippedOutput,
      });
      const boundedOutput = clipStructuredUtf8Payload(unclippedOutput);
      if (boundedOutput.truncated) anyTruncated = true;
      children.push({
        id: spanId,
        parentId: rootId,
        kind: "reasoning",
        name: `#${record.ordinal}`,
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        outputPreview: boundedOutput.value,
        ...(redacted.length > 0 ? { redactedFields: redacted } : {}),
        rawPayload: boundedOutput.value,
        ...(boundedOutput.truncated ? { truncated: true } : {}),
        children: [],
      });
    } else if (record.category === "compaction") {
      const info = extractCompactionInfo(record);
      const startedAtMs = parseMs(record.timestamp);
      const spanId = `native-compaction:${record.ordinal}:${position}`;
      const unclippedOutput = info.summary
        ? redactTraceText(info.summary)
        : undefined;
      const unclippedRaw = redactTracePayload(record);
      unclippedPayloads.set(spanId, {
        ...(unclippedOutput !== undefined
          ? { outputPreview: unclippedOutput }
          : {}),
        rawPayload: unclippedRaw,
      });
      const boundedOutput =
        unclippedOutput !== undefined
          ? clipStructuredUtf8Payload(unclippedOutput)
          : { value: undefined, truncated: false };
      const boundedRaw = clipStructuredUtf8Payload(unclippedRaw);
      const spanTruncated = boundedOutput.truncated || boundedRaw.truncated;
      if (spanTruncated) anyTruncated = true;
      children.push({
        id: spanId,
        parentId: rootId,
        kind: "compaction",
        name: `#${record.ordinal}`,
        status: "ok",
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        metadata: {
          ...(info.preTokens !== undefined
            ? { preTokens: info.preTokens }
            : {}),
          ...(info.postTokens !== undefined
            ? { postTokens: info.postTokens }
            : {}),
        },
        ...(boundedOutput.value !== undefined
          ? { outputPreview: boundedOutput.value }
          : {}),
        rawPayload: boundedRaw.value,
        ...(spanTruncated ? { truncated: true } : {}),
        children: [],
      });
    }
  }

  // 3. Presentation events for delivery and failures, plus unconsumed live
  // activity spans reconciled 1:1 with native tool records (P1-5).
  for (const record of events) {
    const ev = record.event;
    const evTimeMs = parseMs(record.created_at);
    if (ev.type === "presentation.output_created") {
      const spanId = `delivery:${record.event_ordinal}`;
      const unclippedRaw = redactTracePayload(record);
      unclippedPayloads.set(spanId, { rawPayload: unclippedRaw });
      const boundedRaw = clipStructuredUtf8Payload(unclippedRaw);
      children.push({
        id: spanId,
        parentId: rootId,
        kind: "delivery",
        name: ev.output_kind,
        status: "ok",
        ...(evTimeMs !== undefined ? { startedAtMs: evTimeMs } : {}),
        metadata: {
          outputId: ev.output_id,
          outputKind: ev.output_kind,
          surface: ev.surface,
          ...(ev.continues ? { continues: true } : {}),
        },
        rawPayload: boundedRaw.value,
        ...(boundedRaw.truncated ? { truncated: true } : {}),
        children: [],
      });
    } else if (
      ev.type === "status.changed" &&
      ev.status === "stopped" &&
      ev.outcome === "failed"
    ) {
      const spanId = `error:${record.event_ordinal}`;
      const unclippedOutput = ev.failure?.detail
        ? redactTraceText(ev.failure.detail)
        : undefined;
      const unclippedRaw = redactTracePayload(record);
      unclippedPayloads.set(spanId, {
        ...(unclippedOutput !== undefined
          ? { outputPreview: unclippedOutput }
          : {}),
        rawPayload: unclippedRaw,
      });
      const boundedOutput =
        unclippedOutput !== undefined
          ? clipStructuredUtf8Payload(unclippedOutput)
          : { value: undefined, truncated: false };
      const boundedRaw = clipStructuredUtf8Payload(unclippedRaw);
      children.push({
        id: spanId,
        parentId: rootId,
        kind: "error",
        name: ev.failure?.code ?? "failed",
        status: "error",
        ...(evTimeMs !== undefined ? { startedAtMs: evTimeMs } : {}),
        ...(boundedOutput.value !== undefined
          ? { outputPreview: boundedOutput.value }
          : {}),
        metadata: ev.failure
          ? {
              code: ev.failure.code,
              ...(ev.failure.runtime_type
                ? { runtimeType: ev.failure.runtime_type }
                : {}),
            }
          : undefined,
        rawPayload: boundedRaw.value,
        ...(boundedOutput.truncated || boundedRaw.truncated
          ? { truncated: true }
          : {}),
        children: [],
      });
    }
  }

  let liveToolCount = 0;
  let liveToolErrorCount = 0;
  const liveSpanIdOccurrence = new Map<string, number>();
  for (const act of liveInstances) {
    if (act.consumed) continue;
    const durationMs =
      act.startedAtMs !== undefined && act.endedAtMs !== undefined
        ? Math.max(0, act.endedAtMs - act.startedAtMs)
        : undefined;
    const status = mapOutcomeStatus(act.outcome);
    liveToolCount += 1;
    if (status === "error") liveToolErrorCount += 1;
    const occ = (liveSpanIdOccurrence.get(act.activityId) ?? 0) + 1;
    liveSpanIdOccurrence.set(act.activityId, occ);
    const spanId =
      occ === 1
        ? `live-activity:${act.activityId}`
        : `live-activity:${act.activityId}#${occ}`;
    unclippedPayloads.set(spanId, {
      ...(act.unclippedContent !== undefined
        ? { inputPreview: act.unclippedContent }
        : {}),
      ...(act.unclippedDetail !== undefined
        ? { outputPreview: act.unclippedDetail }
        : {}),
    });
    const boundedInput =
      act.unclippedContent !== undefined
        ? clipStructuredUtf8Payload(act.unclippedContent)
        : { value: undefined, truncated: false };
    const boundedOutput =
      act.unclippedDetail !== undefined
        ? clipStructuredUtf8Payload(act.unclippedDetail)
        : { value: undefined, truncated: false };
    const spanTruncated = boundedInput.truncated || boundedOutput.truncated;
    if (spanTruncated) anyTruncated = true;

    children.push({
      id: spanId,
      parentId: rootId,
      kind: act.kind,
      name: act.name,
      status,
      ...(act.startedAtMs !== undefined
        ? { startedAtMs: act.startedAtMs }
        : {}),
      ...(act.endedAtMs !== undefined ? { endedAtMs: act.endedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(boundedInput.value !== undefined
        ? { inputPreview: boundedInput.value }
        : {}),
      ...(boundedOutput.value !== undefined
        ? { outputPreview: boundedOutput.value }
        : {}),
      metadata: { activityId: act.activityId, activityKind: act.rawKind },
      ...(spanTruncated ? { truncated: true } : {}),
      children: [],
    });
  }

  // Compute turn-scoped timing BEFORE adding session-level prompt_assembly
  // so previous-day session_meta timestamps never skew totalDurationMs.
  const turnStartCandidates = [
    parseMs(input.runCreatedAt),
    usageEvent?.started_at_unix_ms,
    ...events.map((ev) => parseMs(ev.created_at)),
    ...children.map((c) => c.startedAtMs),
  ].filter((v): v is number => v !== undefined);
  const turnEndCandidates = [
    parseMs(input.runUpdatedAt),
    usageEvent?.responded_at_unix_ms,
    ...events.map((ev) => parseMs(ev.created_at)),
    ...children.map((c) => c.endedAtMs ?? c.startedAtMs),
  ].filter((v): v is number => v !== undefined);

  const startedAtMs =
    turnStartCandidates.length > 0
      ? Math.min(...turnStartCandidates)
      : undefined;
  const endedAtMs =
    turnEndCandidates.length > 0 ? Math.max(...turnEndCandidates) : undefined;
  const totalDurationMs =
    startedAtMs !== undefined && endedAtMs !== undefined
      ? Math.max(0, endedAtMs - startedAtMs)
      : undefined;

  // 4. Prompt assembly / sanitized Instructions block span.
  const instructions = input.activityLog?.instructions;
  const instructionsStatus = instructions
    ? instructions.status === "available"
      ? "available"
      : "unavailable"
    : "omitted";
  if (instructions) {
    const blocks = instructions.blocks ?? [];
    const totalChars = blocks.reduce((acc, b) => acc + b.text.length, 0);
    const turnInstructionTs = blocks
      .filter((b) => b.record_type !== "session_meta")
      .map((b) => parseMs(b.timestamp))
      .find(
        (ts): ts is number =>
          ts !== undefined &&
          (startedAtMs === undefined || ts >= startedAtMs - 5_000),
      );
    const spanId = `${rootId}:prompt`;
    const unclippedInput = blocks.map((block) => ({
      record_ordinal: block.record_ordinal,
      record_type: block.record_type,
      field: block.field,
      text: redactTraceText(block.text),
    }));
    const unclippedRaw = redactTracePayload(instructions);
    unclippedPayloads.set(spanId, {
      inputPreview: unclippedInput,
      rawPayload: unclippedRaw,
    });
    const boundedInput = clipStructuredUtf8Payload(unclippedInput);
    const boundedRaw = clipStructuredUtf8Payload(unclippedRaw);
    const spanTruncated =
      Boolean(instructions.truncated) ||
      boundedInput.truncated ||
      boundedRaw.truncated;
    if (spanTruncated) anyTruncated = true;

    children.push({
      id: spanId,
      parentId: rootId,
      kind: "prompt_assembly",
      name: `${blocks.length}`,
      status: instructions.status === "available" ? "ok" : "incomplete",
      ...(turnInstructionTs !== undefined
        ? { startedAtMs: turnInstructionTs }
        : startedAtMs !== undefined
          ? { startedAtMs }
          : {}),
      inputPreview: boundedInput.value,
      metadata: {
        status: instructions.status,
        source: instructions.source,
        blockCount: blocks.length,
        totalChars,
        ...(instructions.truncated ? { truncated: true } : {}),
        ...(instructions.reason ? { reason: instructions.reason } : {}),
      },
      rawPayload: boundedRaw.value,
      ...(spanTruncated ? { truncated: true } : {}),
      children: [],
    });
  }

  // P1-5: Resolve terminal RunTraceStatus STRICTLY from explicit terminal evidence.
  // Never treat presentation.output_created (with or without continues=true) as
  // terminal completion without a stopped event or terminal runStatus.
  const status: RunTraceStatus = (() => {
    if (stoppedEvent?.outcome === "failed") return "failed";
    if (stoppedEvent?.outcome === "canceled") return "canceled";
    if (stoppedEvent?.outcome === "completed") return "completed";
    if (input.runStatus === "completed") return "completed";
    if (input.runStatus === "aborted") return "failed";
    if (hasActiveRuntimeSignal) return "running";
    if (input.activityLoadError || input.eventsLoadError) {
      return children.some((c) => c.status === "error")
        ? "failed"
        : "unavailable";
    }
    if (children.some((c) => c.status === "error")) return "failed";
    if (activityUnavailable && events.length === 0) return "unavailable";
    return "unknown";
  })();

  // Reconcile lingering `running` child spans ONLY when the run has explicit terminal status.
  const reconciledChildren: TraceSpan[] = children.map((child) => {
    if (child.status !== "running") return child;
    if (status === "canceled") return { ...child, status: "canceled" };
    if (status === "failed" || status === "completed") {
      return { ...child, status: "incomplete" };
    }
    return child;
  });

  reconciledChildren.sort((a, b) => {
    const left = a.startedAtMs ?? Number.MAX_SAFE_INTEGER;
    const right = b.startedAtMs ?? Number.MAX_SAFE_INTEGER;
    if (left !== right) return left - right;
    if (a.kind === "prompt_assembly" && b.kind !== "prompt_assembly") return -1;
    if (b.kind === "prompt_assembly" && a.kind !== "prompt_assembly") return 1;
    return a.id.localeCompare(b.id);
  });

  const ttftMs =
    usageEvent?.started_at_unix_ms !== undefined &&
    usageEvent.first_item_at_unix_ms !== undefined
      ? Math.max(
          0,
          usageEvent.first_item_at_unix_ms - usageEvent.started_at_unix_ms,
        )
      : undefined;

  const counts = usageEvent?.cumulative_usage ?? usageEvent?.last_usage;
  const rawModel = usageEvent?.model ?? modelSpans[0]?.model;
  const model = rawModel ? redactTraceText(rawModel) : undefined;
  const runtimeType =
    input.activityLog?.provider_kind &&
    input.activityLog.provider_kind !== "unknown"
      ? input.activityLog.provider_kind
      : stoppedEvent?.failure?.runtime_type;
  const isLocalModel = Boolean(model && LOCAL_MODEL_HINT_RE.test(model));

  // P1-7: Per-call reconciled totals include both native and unmatched live tools.
  const observedToolCount = nativeToolCount + liveToolCount;
  const observedToolErrorCount = nativeToolErrorCount + liveToolErrorCount;

  const totals = {
    input: Math.max(0, counts?.input ?? 0),
    cacheRead: Math.max(0, counts?.cache_read ?? 0),
    cacheWrite: Math.max(0, counts?.cache_write ?? 0),
    output: Math.max(0, counts?.output ?? 0),
    reasoning: Math.max(0, counts?.reasoning ?? 0),
    requestCount: Math.max(usageEvent?.request_count ?? 0, modelSpans.length),
    toolCount: Math.max(usageEvent?.tool_count ?? 0, observedToolCount),
    toolErrorCount: Math.max(
      usageEvent?.tool_error_count ?? 0,
      observedToolErrorCount,
    ),
    ...(isLocalModel ? { estimatedCostUsd: "local_free" as const } : {}),
  };

  const rootStatus: TraceSpanStatus =
    status === "failed"
      ? "error"
      : status === "canceled"
        ? "canceled"
        : status === "running"
          ? "running"
          : status === "completed"
            ? "ok"
            : "unknown";

  const rootSpan: TraceSpan = {
    id: rootId,
    parentId: null,
    kind: "turn",
    name: redactTraceText(input.agentName),
    status: rootStatus,
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(endedAtMs !== undefined ? { endedAtMs } : {}),
    ...(totalDurationMs !== undefined ? { durationMs: totalDurationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(model ? { model } : {}),
    tokens: {
      input: totals.input,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      output: totals.output,
      ...(totals.reasoning > 0 ? { reasoning: totals.reasoning } : {}),
    },
    ...(usageEvent?.cumulative_kv_hit_ratio !== undefined
      ? { kvHitRatio: usageEvent.cumulative_kv_hit_ratio }
      : usageEvent?.kv_hit_ratio !== undefined
        ? { kvHitRatio: usageEvent.kv_hit_ratio }
        : {}),
    metadata: {
      agentName: redactTraceText(input.agentName),
      ...(runtimeType ? { runtimeType } : {}),
      instructionsStatus,
      spanCount: reconciledChildren.length,
      ...(anyTruncated ? { truncated: true } : {}),
    },
    ...(anyTruncated ? { truncated: true } : {}),
    children: reconciledChildren,
  };

  const view: RunTraceView = {
    traceId: input.traceId,
    roomId: input.roomId,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    agentName: redactTraceText(input.agentName),
    ...(runtimeType ? { runtimeType } : {}),
    ...(model ? { model } : {}),
    status,
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(endedAtMs !== undefined ? { endedAtMs } : {}),
    ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    totals,
    instructionsStatus,
    ...(anyTruncated ? { truncated: true } : {}),
    rootSpan,
    ...(input.clientId ? { clientId: input.clientId } : {}),
  };

  UNCLIPPED_TRACE_SOURCES.set(view, {
    rawInput: input,
    spanPayloads: unclippedPayloads,
  });

  return view;
}

export function flattenTraceSpans(root: TraceSpan): TraceSpan[] {
  const result: TraceSpan[] = [];
  const visit = (span: TraceSpan) => {
    result.push(span);
    for (const child of span.children) {
      visit(child);
    }
  };
  visit(root);
  return result;
}

function addIdentifierValue(value: unknown, ids: Set<string>): void {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length >= 4) ids.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      addIdentifierValue(item, ids);
    }
  }
}

function collectIdentifiersRecursive(
  value: unknown,
  ids: Set<string>,
  depth = 0,
  jsonDepth = 0,
): void {
  if (depth > 16 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (jsonDepth < MAX_JSON_PARSE_DEPTH) {
      transformEmbeddedJsonStrings(
        value,
        (parsed, nextDepth) => {
          collectIdentifiersRecursive(parsed, ids, 0, nextDepth);
          return parsed;
        },
        jsonDepth,
        {
          maxChars: MAX_ID_COLLECTION_JSON_CHARS,
          maxFragments: MAX_ID_COLLECTION_FRAGMENTS,
          maxAttempts: MAX_ID_COLLECTION_FRAGMENTS * 2,
          failClosedOnBudget: false,
        },
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectIdentifiersRecursive(item, ids, depth + 1, jsonDepth);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isIdentifierKey(k)) {
        addIdentifierValue(v, ids);
      }
      collectIdentifiersRecursive(v, ids, depth + 1, jsonDepth);
    }
  }
}

function collectKnownIdentifiersFromTrace(
  trace: RunTraceView,
  unclipped?: UnclippedTraceExportSource,
): string[] {
  const ids = new Set<string>();
  addIdentifierValue(trace.traceId, ids);
  addIdentifierValue(trace.roomId, ids);
  addIdentifierValue(trace.messageId, ids);
  addIdentifierValue(trace.clientId, ids);
  if (unclipped) {
    collectIdentifiersRecursive(unclipped.rawInput, ids);
  }
  collectIdentifiersRecursive(trace.rootSpan, ids);
  return [...ids].sort((a, b) => b.length - a.length);
}

function scrubIdentifierStrings(
  text: string,
  knownIds: readonly string[],
  jsonDepth = 0,
): string {
  const jsonPass = transformEmbeddedJsonStrings(
    text,
    (parsed, nextDepth) => stripIdentifiersDeep(parsed, knownIds, 0, nextDepth),
    jsonDepth,
    {
      maxChars: MAX_JSON_PARSE_CHARS,
      failClosedOnBudget: true,
    },
  );
  let out = jsonPass.text;
  if (!jsonPass.transformedWholeJson) {
    for (const id of knownIds) {
      if (id.length >= 4 && out.includes(id)) {
        out = out.replaceAll(id, "[REDACTED_ID]");
      }
    }
    out = out.replace(UUID_RE, "[REDACTED_ID]");
  }
  return out;
}

function stripIdentifiersDeep(
  value: unknown,
  knownIds: readonly string[],
  depth = 0,
  jsonDepth = 0,
): unknown {
  if (depth > 16) return "[TRUNCATED_DEPTH]";
  if (typeof value === "string") {
    return scrubIdentifierStrings(value, knownIds, jsonDepth);
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) =>
      stripIdentifiersDeep(item, knownIds, depth + 1, jsonDepth),
    );
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isIdentifierKey(key)) {
      continue;
    }
    const scrubbedKey = scrubIdentifierStrings(key, knownIds, jsonDepth);
    const safeKey =
      scrubbedKey in out
        ? `${scrubbedKey}#${Object.keys(out).length}`
        : scrubbedKey;
    out[safeKey] = stripIdentifiersDeep(item, knownIds, depth + 1, jsonDepth);
  }
  return out;
}

function filterAnonymousMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  knownIds: readonly string[],
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!SAFE_ANONYMOUS_METADATA_KEYS.has(key)) continue;
    out[key] = stripIdentifiersDeep(value, knownIds);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function prepareExportSpanTree(
  root: TraceSpan,
  options: {
    readonly includeIdentifiers: boolean;
    readonly knownIds: readonly string[];
    readonly unclippedPayloads?: ReadonlyMap<string, SpanUnclippedPayloads>;
  },
): { readonly rootSpan: TraceSpan; readonly anyTruncated: boolean } {
  const idMap = new Map<string, string>();
  let nextNum = 1;
  if (!options.includeIdentifiers) {
    const assignIds = (span: TraceSpan) => {
      idMap.set(span.id, `span-${nextNum}`);
      nextNum += 1;
      for (const child of span.children) {
        assignIds(child);
      }
    };
    assignIds(root);
  }

  let anyTruncated = false;

  const transform = (span: TraceSpan): TraceSpan => {
    const unclipped = options.unclippedPayloads?.get(span.id);
    const rawInputPreview =
      unclipped && unclipped.inputPreview !== undefined
        ? unclipped.inputPreview
        : span.inputPreview;
    const rawOutputPreview =
      unclipped && unclipped.outputPreview !== undefined
        ? unclipped.outputPreview
        : span.outputPreview;
    const rawPayloadSource =
      unclipped && unclipped.rawPayload !== undefined
        ? unclipped.rawPayload
        : span.rawPayload;

    // Step 1 & 2: Scrub identifiers & redact secrets BEFORE UTF-8 truncation (P1-2, P1-3).
    const sanitizedInput =
      rawInputPreview !== undefined
        ? redactTracePayload(
            options.includeIdentifiers
              ? rawInputPreview
              : stripIdentifiersDeep(rawInputPreview, options.knownIds),
          )
        : undefined;
    const sanitizedOutput =
      rawOutputPreview !== undefined
        ? redactTracePayload(
            options.includeIdentifiers
              ? rawOutputPreview
              : stripIdentifiersDeep(rawOutputPreview, options.knownIds),
          )
        : undefined;
    // Omit arbitrary non-allowlisted rawPayload in anonymous mode (P1-2).
    const sanitizedRaw =
      options.includeIdentifiers && rawPayloadSource !== undefined
        ? redactTracePayload(rawPayloadSource)
        : undefined;

    // Step 3: Apply UTF-8 byte truncation AFTER scrubbing & redaction (P1-2).
    const boundedInput =
      sanitizedInput !== undefined
        ? clipStructuredUtf8Payload(sanitizedInput)
        : { value: undefined, truncated: false };
    const boundedOutput =
      sanitizedOutput !== undefined
        ? clipStructuredUtf8Payload(sanitizedOutput)
        : { value: undefined, truncated: false };
    const boundedRaw =
      sanitizedRaw !== undefined
        ? clipStructuredUtf8Payload(sanitizedRaw)
        : { value: undefined, truncated: false };

    const spanTruncated = Boolean(
      span.truncated ||
      boundedInput.truncated ||
      boundedOutput.truncated ||
      boundedRaw.truncated,
    );
    if (spanTruncated) anyTruncated = true;

    const sanitizedMetadata = options.includeIdentifiers
      ? span.metadata !== undefined
        ? (redactTracePayload(span.metadata) as Record<string, unknown>)
        : undefined
      : filterAnonymousMetadata(span.metadata, options.knownIds);

    const sanitizedRedactedFields = span.redactedFields?.map((field) => ({
      path: redactTraceText(
        options.includeIdentifiers
          ? field.path
          : scrubIdentifierStrings(field.path, options.knownIds),
      ),
      reason: redactTraceText(
        options.includeIdentifiers
          ? field.reason
          : scrubIdentifierStrings(field.reason, options.knownIds),
      ),
      ...(field.byteCount !== undefined ? { byteCount: field.byteCount } : {}),
    }));

    const name = redactTraceText(
      options.includeIdentifiers
        ? span.name
        : scrubIdentifierStrings(span.name, options.knownIds),
    );
    const model = span.model
      ? redactTraceText(
          options.includeIdentifiers
            ? span.model
            : scrubIdentifierStrings(span.model, options.knownIds),
        )
      : undefined;

    return {
      id: options.includeIdentifiers
        ? span.id
        : (idMap.get(span.id) ?? "span-0"),
      parentId: options.includeIdentifiers
        ? span.parentId
        : span.parentId
          ? (idMap.get(span.parentId) ?? null)
          : null,
      kind: span.kind,
      name,
      status: span.status,
      ...(span.startedAtMs !== undefined
        ? { startedAtMs: span.startedAtMs }
        : {}),
      ...(span.endedAtMs !== undefined ? { endedAtMs: span.endedAtMs } : {}),
      ...(span.durationMs !== undefined ? { durationMs: span.durationMs } : {}),
      ...(span.ttftMs !== undefined ? { ttftMs: span.ttftMs } : {}),
      ...(model ? { model } : {}),
      ...(span.tokens ? { tokens: span.tokens } : {}),
      ...(span.kvHitRatio !== undefined ? { kvHitRatio: span.kvHitRatio } : {}),
      ...(span.kvDegradedReason
        ? { kvDegradedReason: span.kvDegradedReason }
        : {}),
      ...(boundedInput.value !== undefined
        ? { inputPreview: boundedInput.value }
        : {}),
      ...(boundedOutput.value !== undefined
        ? { outputPreview: boundedOutput.value }
        : {}),
      ...(sanitizedMetadata !== undefined
        ? { metadata: sanitizedMetadata }
        : {}),
      ...(sanitizedRedactedFields && sanitizedRedactedFields.length > 0
        ? { redactedFields: sanitizedRedactedFields }
        : {}),
      ...(boundedRaw.value !== undefined
        ? { rawPayload: boundedRaw.value }
        : {}),
      ...(spanTruncated ? { truncated: true } : {}),
      children: span.children.map(transform),
    };
  };

  return {
    rootSpan: transform(root),
    anyTruncated,
  };
}

/**
 * Exports a strictly redacted JSON document for a trace (P1-2, P1-3).
 * - Default (`includeIdentifiers: false`) recursively collects ALL identifiers
 *   (including nested aliases, dynamic keys, and JSON-encoded strings) BEFORE
 *   any truncation, strips identifier keys and scrubs keys & values, omits
 *   non-allowlisted rawPayload/metadata, renumbers span IDs (`span-1..N`),
 *   redacts all secrets, and ONLY THEN applies UTF-8 byte truncation.
 * - Preserves primitive types such as `safety.credentials_redacted === true`.
 */
export function buildExportableTraceJson(
  trace: RunTraceView,
  options: TraceExportOptions = { includeIdentifiers: false },
) {
  const unclipped = UNCLIPPED_TRACE_SOURCES.get(trace);
  const knownIds = options.includeIdentifiers
    ? []
    : collectKnownIdentifiersFromTrace(trace, unclipped);

  const prepared = prepareExportSpanTree(trace.rootSpan, {
    includeIdentifiers: options.includeIdentifiers,
    knownIds,
    unclippedPayloads: unclipped?.spanPayloads,
  });

  const agent = redactTraceText(
    options.includeIdentifiers
      ? trace.agentName
      : scrubIdentifierStrings(trace.agentName, knownIds),
  );
  const model = trace.model
    ? redactTraceText(
        options.includeIdentifiers
          ? trace.model
          : scrubIdentifierStrings(trace.model, knownIds),
      )
    : undefined;
  const runtimeType = trace.runtimeType
    ? redactTraceText(
        options.includeIdentifiers
          ? trace.runtimeType
          : scrubIdentifierStrings(trace.runtimeType, knownIds),
      )
    : undefined;

  const rawExport = {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    safety: {
      read_only: true,
      replayed_actions: false,
      credentials_redacted: true,
      identifiers_included: options.includeIdentifiers,
    },
    trace: {
      ...(options.includeIdentifiers
        ? {
            trace_id: trace.traceId,
            room_id: trace.roomId,
            ...(trace.messageId ? { message_id: trace.messageId } : {}),
            ...(trace.clientId ? { client_id: trace.clientId } : {}),
          }
        : {}),
      agent,
      ...(runtimeType ? { runtime_type: runtimeType } : {}),
      ...(model ? { model } : {}),
      status: trace.status,
      ...(trace.totalDurationMs !== undefined
        ? { total_duration_ms: trace.totalDurationMs }
        : {}),
      ...(trace.ttftMs !== undefined ? { ttft_ms: trace.ttftMs } : {}),
      instructions_status: trace.instructionsStatus,
      ...(trace.truncated || prepared.anyTruncated ? { truncated: true } : {}),
      totals: trace.totals,
      root_span: prepared.rootSpan,
    },
  };

  return redactTracePayload(rawExport) as typeof rawExport;
}

export interface DebugSnapshotAboutInput {
  readonly appVersion?: string;
  readonly shellVersion?: string;
  readonly electronVersion?: string;
  readonly chromeVersion?: string;
  readonly nodeVersion?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly serverMode?: string;
  readonly daemonRuntime?: string;
  readonly daemonBridge?: string;
  readonly activeOperations?: number;
}

export interface BuildDebugSnapshotInput {
  readonly includeIdentifiers?: boolean;
  readonly clientId?: string;
  readonly developerMode: {
    readonly enabled: boolean;
    readonly isDesktop: boolean;
    readonly cdpEnabled: boolean;
    readonly cdpPort: number;
    readonly cdpRuntime: {
      readonly active: boolean;
      readonly host: string;
      readonly port?: number;
      readonly source: string;
      readonly bindState: string;
    };
  };
  readonly airgapEnabled: boolean;
  readonly about?: DebugSnapshotAboutInput | null;
  readonly recentTraceCount: number;
  readonly failedRuns: ReadonlyArray<{
    readonly run_id: string;
    readonly agent?: { readonly display_name?: string };
    readonly status: string;
    readonly stop_reason?: string;
    readonly failure?: {
      readonly code?: string;
      readonly detail?: string;
      readonly runtime_type?: string;
    };
    readonly updated_at?: string;
  }>;
}

/**
 * Builds a strictly allowlisted and recursively redacted Debug Panel snapshot
 * (P1-2, P1-3). Collects and scrubs all identifiers (including nested IDs and
 * JSON strings inside `failure.detail`) and redacts credentials BEFORE applying
 * UTF-8 byte truncation.
 */
export function buildExportableDebugSnapshot(input: BuildDebugSnapshotInput) {
  const includeIds = Boolean(input.includeIdentifiers);
  const idSet = new Set<string>();
  if (!includeIds) {
    addIdentifierValue(input.clientId, idSet);
    collectIdentifiersRecursive(input.about, idSet);
    collectIdentifiersRecursive(input.failedRuns, idSet);
  }
  const knownIds = [...idSet].sort((a, b) => b.length - a.length);

  const safeAbout = input.about
    ? {
        ...(input.about.appVersion
          ? { app_version: input.about.appVersion }
          : {}),
        ...(input.about.shellVersion
          ? { shell_version: input.about.shellVersion }
          : {}),
        ...(input.about.electronVersion
          ? { electron_version: input.about.electronVersion }
          : {}),
        ...(input.about.chromeVersion
          ? { chrome_version: input.about.chromeVersion }
          : {}),
        ...(input.about.nodeVersion
          ? { node_version: input.about.nodeVersion }
          : {}),
        ...(input.about.platform ? { platform: input.about.platform } : {}),
        ...(input.about.arch ? { arch: input.about.arch } : {}),
        ...(input.about.serverMode
          ? { server_mode: input.about.serverMode }
          : {}),
        ...(input.about.daemonRuntime
          ? { daemon_runtime: input.about.daemonRuntime }
          : {}),
        ...(input.about.daemonBridge
          ? { daemon_bridge: input.about.daemonBridge }
          : {}),
        ...(input.about.activeOperations !== undefined
          ? { active_operations: input.about.activeOperations }
          : {}),
      }
    : null;

  const sanitizeFailureDetail = (detail: string): string => {
    const scrubbed = includeIds
      ? detail
      : scrubIdentifierStrings(detail, knownIds);
    const redacted = redactTraceText(scrubbed);
    return truncateUtf8String(redacted, MAX_SNAPSHOT_DETAIL_BYTES).value;
  };

  const rawSnapshot = {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    safety: {
      read_only: true,
      credentials_redacted: true,
      identifiers_included: includeIds,
    },
    ...(includeIds && input.clientId ? { client_id: input.clientId } : {}),
    developer_mode: {
      enabled: input.developerMode.enabled,
      is_desktop: input.developerMode.isDesktop,
      cdp_enabled: input.developerMode.cdpEnabled,
      cdp_port: input.developerMode.cdpPort,
      cdp_runtime: {
        active: input.developerMode.cdpRuntime.active,
        host: input.developerMode.cdpRuntime.host,
        ...(input.developerMode.cdpRuntime.port !== undefined
          ? { port: input.developerMode.cdpRuntime.port }
          : {}),
        source: input.developerMode.cdpRuntime.source,
        bind_state: input.developerMode.cdpRuntime.bindState,
      },
    },
    airgap_enabled: input.airgapEnabled,
    about: safeAbout,
    recent_trace_count: input.recentTraceCount,
    failed_run_count: input.failedRuns.length,
    recent_failed_runs: input.failedRuns.slice(0, 10).map((run, index) => ({
      ...(includeIds ? { run_id: run.run_id } : { index: index + 1 }),
      ...(run.agent?.display_name ? { agent: run.agent.display_name } : {}),
      status: run.status,
      ...(run.stop_reason ? { stop_reason: run.stop_reason } : {}),
      ...(run.failure
        ? {
            failure: {
              ...(run.failure.code ? { code: run.failure.code } : {}),
              ...(run.failure.detail
                ? { detail: sanitizeFailureDetail(run.failure.detail) }
                : {}),
              ...(run.failure.runtime_type
                ? { runtime_type: run.failure.runtime_type }
                : {}),
            },
          }
        : {}),
      ...(run.updated_at ? { updated_at: run.updated_at } : {}),
    })),
  };

  const sanitized = includeIds
    ? rawSnapshot
    : stripIdentifiersDeep(rawSnapshot, knownIds);
  return redactTracePayload(sanitized) as typeof rawSnapshot;
}
