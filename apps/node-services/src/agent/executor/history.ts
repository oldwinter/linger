import { isRecord } from "@linger/service-kit";

export type RuntimeHistoryJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly RuntimeHistoryJsonValue[]
  | { readonly [key: string]: RuntimeHistoryJsonValue };

export type RuntimeHistoryRecordCategory =
  | "message"
  | "tool_call"
  | "tool_result"
  | "lifecycle"
  | "reasoning"
  | "usage"
  | "provider_event"
  | "compaction";

export type RuntimeHistoryRedactionReason =
  | "secret"
  | "encrypted_content"
  | "reasoning_content"
  | "physical_path"
  | "omitted_too_large";

export interface RuntimeHistoryRedactedField {
  readonly path: string;
  readonly reason: RuntimeHistoryRedactionReason;
  readonly byteCount?: number;
}

export interface RuntimeHistoryRecord {
  readonly ordinal: number;
  readonly timestamp?: string;
  readonly turnId?: string;
  readonly category: RuntimeHistoryRecordCategory;
  readonly nativeType: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly role?: string;
  readonly phase?: string;
  readonly nativeRecord: { readonly [key: string]: RuntimeHistoryJsonValue };
  readonly redactedFields: readonly RuntimeHistoryRedactedField[];
}

export interface RuntimeHistoryInstructionBlock {
  readonly recordOrdinal: number;
  readonly recordType: string;
  readonly field: string;
  readonly contentOrdinal?: number;
  readonly timestamp?: string;
  readonly text: string;
}

export type RuntimeHistorySource =
  | "codex_rollout"
  | "claude_transcript"
  | "pi_session"
  | "antigravity_transcript";

export type RuntimeHistoryInstructions =
  | {
      readonly status: "available";
      readonly source: RuntimeHistorySource;
      readonly blocks: readonly RuntimeHistoryInstructionBlock[];
    }
  | {
      readonly status: "unavailable";
      readonly source: RuntimeHistorySource;
      readonly reason: string;
      readonly blocks: readonly [];
    };

export interface RuntimeHistorySnapshot {
  readonly id: string;
  readonly threadId: string;
  readonly capturedAt: string;
  readonly recordCount: number;
  readonly tailState: "clean" | "incomplete" | "corrupt";
}

export type RuntimeHistoryPage =
  | {
      readonly status: "available";
      readonly providerKind: string;
      readonly source: RuntimeHistorySource;
      readonly snapshot: RuntimeHistorySnapshot;
      readonly instructions: RuntimeHistoryInstructions;
      readonly records: readonly RuntimeHistoryRecord[];
      readonly previousCursor?: string;
    }
  | {
      readonly status: "unsupported" | "unavailable";
      readonly providerKind: string;
      readonly reason: string;
      readonly instructions: RuntimeHistoryInstructions;
      readonly records: readonly [];
    };

export interface RuntimeHistoryOptions {
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

/**
 * A History page with no records. `unsupported` means the Runtime cannot
 * inspect History at all; `unavailable` means it can but nothing is readable
 * now. The instruction source follows the Runtime's native History format.
 */
export function unavailableRuntimeHistory(
  providerKind: string,
  reason: string,
  status: "unsupported" | "unavailable" = "unavailable",
): RuntimeHistoryPage {
  return {
    status,
    providerKind,
    reason,
    instructions: {
      status: "unavailable",
      source:
        providerKind === "pi"
          ? "pi_session"
          : providerKind === "claude"
            ? "claude_transcript"
            : providerKind === "antigravity"
              ? "antigravity_transcript"
              : "codex_rollout",
      reason,
      blocks: [],
    },
    records: [],
  };
}

export type RuntimeHistoryInspection = RuntimeHistoryPage;

const MAX_NATIVE_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_REDACTED_FIELDS = 1_024;
const MAX_JSON_DEPTH = 100;

/** Defense-in-depth redaction at the Agent Service process boundary. */
export const redactRuntimeHistoryPage = (
  history: RuntimeHistoryPage,
): RuntimeHistoryPage => {
  const instructions = redactInstructions(history.instructions);
  if (history.status !== "available") {
    return Object.freeze({ ...history, instructions });
  }
  return Object.freeze({
    ...history,
    instructions,
    records: Object.freeze(history.records.map(redactHistoryRecord)),
  });
};

const redactInstructions = (
  instructions: RuntimeHistoryInstructions,
): RuntimeHistoryInstructions => {
  if (instructions.status === "unavailable") return instructions;
  return Object.freeze({
    ...instructions,
    blocks: Object.freeze(
      instructions.blocks.map((block) =>
        Object.freeze({ ...block, text: redactString(block.text) }),
      ),
    ),
  });
};

const redactHistoryRecord = (
  record: RuntimeHistoryRecord,
): RuntimeHistoryRecord => {
  const added: RuntimeHistoryRedactedField[] = [];
  const nativePayload =
    isRecord(record.nativeRecord) && isRecord(record.nativeRecord.payload)
      ? record.nativeRecord.payload
      : undefined;
  const reasoning =
    record.category === "reasoning" ||
    nativePayload?.type === "reasoning" ||
    nativePayload?.type === "agent_reasoning";
  const displayableAgentReasoningText =
    record.nativeType === "event_msg.agent_reasoning" &&
    isRecord(record.nativeRecord) &&
    record.nativeRecord.type === "event_msg" &&
    nativePayload?.type === "agent_reasoning";
  const value = redactHistoryValue(
    record.nativeRecord,
    "",
    reasoning,
    displayableAgentReasoningText,
    0,
    added,
  );
  const sanitizedExisting = record.redactedFields.map((field) => ({
    ...field,
    path: sanitizeRedactedFieldPath(field.path),
  }));
  const redactedFields = deduplicateRedactions([
    ...sanitizedExisting,
    ...added,
  ]);
  const byteCount = Buffer.byteLength(JSON.stringify(value));
  if (
    byteCount > MAX_NATIVE_RECORD_BYTES ||
    redactedFields.length > MAX_REDACTED_FIELDS
  ) {
    return Object.freeze({
      ...record,
      nativeRecord: Object.freeze({
        omitted_too_large: true,
        byte_count: byteCount,
      }),
      redactedFields: Object.freeze([
        {
          path: "",
          reason: "omitted_too_large" as const,
          byteCount,
        },
      ]),
    });
  }
  return Object.freeze({
    ...record,
    nativeRecord: value as RuntimeHistoryRecord["nativeRecord"],
    redactedFields: Object.freeze(redactedFields),
  });
};

const redactHistoryValue = (
  value: RuntimeHistoryJsonValue,
  pointer: string,
  inReasoningPayload: boolean,
  displayableAgentReasoningText: boolean,
  depth: number,
  redactedFields: RuntimeHistoryRedactedField[],
): RuntimeHistoryJsonValue => {
  if (depth > MAX_JSON_DEPTH) {
    redactedFields.push({
      path: manifestPath(pointer),
      reason: "omitted_too_large",
    });
    return "[OMITTED_TOO_LARGE]";
  }
  if (typeof value === "string") {
    const redacted = redactString(value);
    if (redacted !== value) {
      redactedFields.push({
        path: manifestPath(pointer),
        reason: redacted.includes("[REDACTED_PATH]")
          ? "physical_path"
          : "secret",
      });
    }
    return redacted;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return Object.freeze(
      value.map((item, index) =>
        redactHistoryValue(
          item,
          `${pointer}/${index}`,
          inReasoningPayload,
          displayableAgentReasoningText,
          depth + 1,
          redactedFields,
        ),
      ),
    );
  }

  const record = value as { readonly [key: string]: RuntimeHistoryJsonValue };
  const output: Record<string, RuntimeHistoryJsonValue> = {};
  let reasoningContentPresent = false;
  for (const [key, item] of Object.entries(record)) {
    const scrubbedKey = redactPlainString(key);
    const childPointer = `${pointer}/${escapeJsonPointer(scrubbedKey)}`;
    const normalizedKey = normalizeFieldName(key);
    if (normalizedKey === "encrypted_content") {
      redactedFields.push({
        path: manifestPath(childPointer),
        reason: "encrypted_content",
      });
      if (inReasoningPayload) reasoningContentPresent = true;
      continue;
    }
    if (
      normalizedKey === "thinking" &&
      (record.type === "thinking" ||
        record.type === "redacted_thinking" ||
        record.type === "PLANNER_RESPONSE")
    ) {
      redactedFields.push({
        path: manifestPath(childPointer),
        reason: "reasoning_content",
      });
      continue;
    }
    if (
      isSecretFieldValue(key, item) ||
      (scrubbedKey !== key &&
        (scrubbedKey.includes("[REDACTED]") ||
          scrubbedKey.includes("[REDACTED_PRIVATE_KEY]")))
    ) {
      redactedFields.push({
        path: manifestPath(childPointer),
        reason: "secret",
      });
      continue;
    }
    if (
      inReasoningPayload &&
      (normalizedKey === "content" ||
        normalizedKey === "text" ||
        normalizedKey === "raw_content") &&
      !(displayableAgentReasoningText && childPointer === "/payload/text")
    ) {
      reasoningContentPresent = item !== null && item !== "";
      redactedFields.push({
        path: manifestPath(childPointer),
        reason: "reasoning_content",
      });
      continue;
    }
    const outKey =
      scrubbedKey in output
        ? `${scrubbedKey}#${Object.keys(output).length}`
        : scrubbedKey;
    output[outKey] = redactHistoryValue(
      item,
      childPointer,
      inReasoningPayload && normalizedKey !== "summary",
      displayableAgentReasoningText,
      depth + 1,
      redactedFields,
    );
  }
  if (inReasoningPayload && reasoningContentPresent) {
    output.content_present = true;
  }
  return Object.freeze(output);
};

const MAX_EMBEDDED_JSON_BYTES = 512 * 1024;
const MAX_EMBEDDED_JSON_DEPTH = 4;
const MAX_EMBEDDED_JSON_FRAGMENTS = 64;
const MAX_EMBEDDED_JSON_ATTEMPTS = 128;
const MAX_EMBEDDED_JSON_BUDGET_CHARS = 1024 * 1024;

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

// Strictly O(n) append-only post-order flat-index stack scanner with zero
// per-frame child copying and inner-candidate fallback (P1-4).
const findEmbeddedJsonCandidates = (text: string): EmbeddedJsonCandidate[] => {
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
};

const redactEmbeddedJsonValue = (value: unknown, depth: number): unknown => {
  if (depth > 16) return "[TRUNCATED_DEPTH]";
  if (typeof value === "string") return redactString(value, depth);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactEmbeddedJsonValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const scrubbedKey = redactPlainString(key);
    const safeKey =
      scrubbedKey in out
        ? `${scrubbedKey}#${Object.keys(out).length}`
        : scrubbedKey;
    if (scrubbedKey !== key || isSecretFieldValue(key, item)) {
      out[safeKey] = "[REDACTED]";
    } else {
      out[safeKey] = redactEmbeddedJsonValue(item, depth + 1);
    }
  }
  return out;
};

const JSON_SECRET_FIELD_RE =
  /"([^"\\\r\n]{0,64}(?:proxy[-_]?authorization|authorization|set[-_]?cookie|cookie|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|session[-_]?token|id[-_]?token|bearer[-_]?token|client[-_]?secret|private[-_]?key|access[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|secret|password|passwd|passphrase|credential|credentials|jwt|tokens?|th_(?:svc|agent|run|sess|usr|api|pat)_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+)[^"\\\r\n]{0,64})"\s*:\s*("(?:\\.|[^"\\\r\n])*"?|\[(?:"(?:\\.|[^"\\])*"|[^[\]"])*\]|\[[\s\S]*$|\{[\s\S]*$)/giu;

const LINGER_TOKEN_RE =
  /\b(?:th_(?:svc|agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{3,})?/gu;

const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b/gu;

const VENDOR_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/gu;

const redactPlainString = (value: string): string =>
  value
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/giu,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/giu,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(JSON_SECRET_FIELD_RE, (match, rawKey: string, rawVal: string) => {
      const nk = normalizeFieldName(rawKey);
      if (
        nk === "credentials_redacted" ||
        nk === "redacted" ||
        nk === "redacted_fields"
      ) {
        return match;
      }
      const trimmedVal = rawVal.trim();
      if (
        (nk === "tokens" || nk.endsWith("_tokens")) &&
        trimmedVal.startsWith("{") &&
        trimmedVal.endsWith("}")
      ) {
        try {
          const parsed: unknown = JSON.parse(trimmedVal);
          if (isNumericTokenCountMap(parsed)) return match;
        } catch {
          // Fall through to redaction.
        }
      }
      const scrubbedKey = rawKey
        .replace(LINGER_TOKEN_RE, "[REDACTED]")
        .replace(VENDOR_KEY_RE, "[REDACTED]")
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]")
        .replace(JWT_RE, "[REDACTED]");
      return `${JSON.stringify(scrubbedKey)}:"[REDACTED]"`;
    })
    .replace(
      /\b(proxy-authorization|authorization|set-cookie|cookie)\s*[:=]\s*[^\r\n]+/giu,
      "$1: [REDACTED]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]")
    .replace(LINGER_TOKEN_RE, "[REDACTED]")
    .replace(JWT_RE, "[REDACTED]")
    .replace(VENDOR_KEY_RE, "[REDACTED]")
    .replace(
      /\b([A-Za-z0-9_]*?(?:proxy[_-]?authorization|authorization|set[-_]?cookie|cookie|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|bearer[_-]?token|client[_-]?secret|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|credential|credentials|secret|password|passwd|passphrase|token|jwt))(\s*[:=]\s*)((?:Bearer|Basic)\s+\[REDACTED\]|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|\[REDACTED(?:_[A-Z_]+)?\]|[^\s,;'"}\]]+)/giu,
      (match, key: string, sep: string, val: string) =>
        /^(?:Bearer|Basic)\s+\[REDACTED\]$/iu.test(val)
          ? match
          : `${key}${sep}[REDACTED]`,
    )
    .replace(
      /(?:\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|\/(?:private\/)?tmp|\/private\/var|\/var\/(?:lib|folders))(?:\/[^\s"'`<>]*)?/gu,
      "[REDACTED_PATH]",
    )
    .replace(/[A-Za-z]:\\Users\\[^\s"'`<>]*/gu, "[REDACTED_PATH]");

const redactString = (value: string, jsonDepth = 0): string => {
  if (jsonDepth >= MAX_EMBEDDED_JSON_DEPTH) {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return "[TRUNCATED_DEPTH]";
    }
    return redactPlainString(value);
  }
  const work =
    value.length > MAX_EMBEDDED_JSON_BYTES
      ? `${value.slice(0, MAX_EMBEDDED_JSON_BYTES)}\n...[TRUNCATED]`
      : value;
  const trimmed = work.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(redactEmbeddedJsonValue(parsed, jsonDepth + 1));
      }
    } catch {
      // Not valid JSON; continue with embedded fragment scan.
    }
  }
  if (!work.includes("{")) {
    return redactPlainString(work);
  }
  const candidates = findEmbeddedJsonCandidates(work);
  if (candidates.length === 0) {
    return redactPlainString(work);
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
      fragments >= MAX_EMBEDDED_JSON_FRAGMENTS ||
      attempts >= MAX_EMBEDDED_JSON_ATTEMPTS ||
      parsedChars + sliceLen > MAX_EMBEDDED_JSON_BUDGET_CHARS
    ) {
      if (
        fragments < MAX_EMBEDDED_JSON_FRAGMENTS &&
        attempts < MAX_EMBEDDED_JSON_ATTEMPTS &&
        sliceLen > MAX_EMBEDDED_JSON_BUDGET_CHARS &&
        cand.childStart < idx
      ) {
        attempts += 1;
        pushDirectRange(cand.childStart, idx - 1);
        continue;
      }
      out += work.slice(cursor, cand.start);
      out += "\n...[TRUNCATED]";
      cursor = work.length;
      budgetExceeded = true;
      break;
    }
    attempts += 1;
    parsedChars += sliceLen;
    try {
      const parsed: unknown = JSON.parse(work.slice(cand.start, cand.end + 1));
      if (parsed && typeof parsed === "object") {
        out += work.slice(cursor, cand.start);
        out += JSON.stringify(redactEmbeddedJsonValue(parsed, jsonDepth + 1));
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
  const combined =
    cursor === 0 && !budgetExceeded
      ? work
      : budgetExceeded
        ? out
        : out + work.slice(cursor);
  return redactPlainString(combined);
};

const DYNAMIC_SECRET_SEGMENT_RE =
  /(?:th_(?:svc|agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{1,}|(?:sk-[A-Za-z0-9_-]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16})|\beyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_-]{3,}\b|\b(?:Bearer|Basic)\s+\S+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/iu;

// Scrubs incoming JSON Pointer paths segment by segment so legacy Daemons
// cannot leak dynamic secret keys through redacted_fields[].path (P0-1).
const sanitizeRedactedFieldPath = (rawPath: string): string => {
  if (!rawPath) return "";
  if (!rawPath.startsWith("/")) {
    const sanitized = redactPlainString(rawPath);
    if (
      DYNAMIC_SECRET_SEGMENT_RE.test(rawPath) ||
      (sanitized !== rawPath &&
        (sanitized.includes("[REDACTED]") ||
          sanitized.includes("[REDACTED_PRIVATE_KEY]")))
    ) {
      return "[REDACTED]";
    }
    return manifestPath(sanitized);
  }
  const segments = rawPath.slice(1).split("/");
  const rebuilt = segments
    .map((segment) => {
      const unescaped = segment.replaceAll("~1", "/").replaceAll("~0", "~");
      if (DYNAMIC_SECRET_SEGMENT_RE.test(unescaped)) {
        return "[REDACTED]";
      }
      const sanitized = redactPlainString(unescaped);
      if (
        sanitized !== unescaped &&
        (sanitized.includes("[REDACTED]") ||
          sanitized.includes("[REDACTED_PRIVATE_KEY]"))
      ) {
        return "[REDACTED]";
      }
      return escapeJsonPointer(sanitized);
    })
    .join("/");
  return manifestPath(`/${rebuilt}`);
};

const deduplicateRedactions = (
  values: readonly RuntimeHistoryRedactedField[],
): RuntimeHistoryRedactedField[] => {
  const seen = new Set<string>();
  const result: RuntimeHistoryRedactedField[] = [];
  for (const value of values) {
    const key = `${value.path}\u0000${value.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
};

const NUMERIC_TOKEN_METRIC_KEYS = new Set([
  "input",
  "output",
  "cache_read",
  "cache_write",
  "reasoning",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "pre_tokens",
  "post_tokens",
  "cached_input_tokens",
  "reasoning_output_tokens",
]);

const TOKEN_METRIC_EXEMPTION_KEYS = new Set([
  "tokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "pre_tokens",
  "post_tokens",
  "tokens_before",
  "tokens_after",
  "cached_input_tokens",
  "reasoning_output_tokens",
  "token_count",
  "token_counts",
  "token_usage",
  "last_token_usage",
  "total_token_usage",
]);

const isNumericTokenCountMap = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(
    ([k, v]) =>
      NUMERIC_TOKEN_METRIC_KEYS.has(normalizeFieldName(k)) &&
      typeof v === "number" &&
      Number.isFinite(v),
  );
};

const isSecretFieldValue = (key: string, value: unknown): boolean => {
  const normalized = normalizeFieldName(key);
  if (normalized === "credentials_redacted" || normalized === "redacted") {
    return typeof value !== "boolean";
  }
  if (normalized === "redacted_fields") {
    return !Array.isArray(value);
  }
  if (TOKEN_METRIC_EXEMPTION_KEYS.has(normalized)) {
    if (typeof value === "number" && Number.isFinite(value)) return false;
    if (isNumericTokenCountMap(value)) return false;
    return true;
  }
  return /(?:authorization|cookie|secret|password|passwd|passphrase|private_key|api_key|apikey|access_key|signing_key|encryption_key|master_key|credential|jwt|token)/iu.test(
    normalized,
  );
};

const normalizeFieldName = (key: string): string =>
  key
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/[-\s]+/gu, "_")
    .toLowerCase();

const escapeJsonPointer = (value: string): string =>
  value.replaceAll("~", "~0").replaceAll("/", "~1");

const MAX_MANIFEST_PATH_BYTES = 4_096;

const truncateUtf8Bytes = (value: string, maxBytes: number): string => {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return value.slice(0, end);
};

const manifestPath = (value: string): string =>
  truncateUtf8Bytes(value, MAX_MANIFEST_PATH_BYTES);
