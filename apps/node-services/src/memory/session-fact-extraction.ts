// Session fact extraction after Hindsight's concise retain (engine/retain/
// fact_extraction.py, MIT, Copyright (c) 2025 Vectorize AI, Inc.): the Raw
// conversation in windows of up to 3,000 characters, one system prompt and one
// "Extract facts from the following chunk" message per window, the same output
// fields and the same post-processing. Unlike Hindsight, one call carries a
// batch of windows. It runs beside, never inside, Wiki generation.
import { createHash } from "node:crypto";
import path from "node:path";
import { isRecord } from "@linger/service-kit";
import {
  ModelCallError,
  type ModelOwner,
  type ModelChain,
} from "../runtime-model-call.js";
import {
  normalizeNullableStringField,
  sanitizeStructuredOutput,
  sanitizeToolCallLeakText,
} from "../structured-output-sanitize.js";
import { readSafeTextFile } from "./fs-utils.js";
import { runMemoryModelChain, type MemoryModelChainRunner } from "./llm.js";
import { localIsoString, localTimeZone } from "./date.js";
import { promptRoot } from "./paths.js";
import { memoryLogger } from "./run-telemetry.js";
import type { SourceChunk } from "./search/chunks.js";

/** Hindsight's DEFAULT_RETAIN_CHUNK_SIZE in characters. */
export const FACT_WINDOW_CHARS = 3_000;
/** Contract limit for one entity name. */
const MAX_ENTITY_CHARS = 80;

export interface ExtractedFact {
  what: string;
  when: string;
  where: string;
  who: string;
  why: string;
  fact_kind: "event" | "conversation";
  occurred_start?: string;
  occurred_end?: string;
  fact_type: "world" | "assistant";
  entities: string[];
}

export interface FactWindow {
  chunks: SourceChunk[];
  text: string;
  sha256: string;
}

const text = { type: "string" };
// Cross-provider compatible nullable string schema (no complex regex `pattern`
// or `format`, which fail on Gemini / fine-tuned / strict JSON schema modes);
// exact real-calendar ISO-8601 date and time ranges are enforced locally.
const nullableIsoDateOrTimestamp = { type: ["string", "null"] };
const ISO_DATE_OR_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))?)?$/u;

/**
 * Validates that `value` is a real calendar ISO-8601 date (`YYYY-MM-DD`) or
 * timestamp (`YYYY-MM-DDTHH:MM[:SS[.fraction]][Z|±HH:MM]`) with in-range
 * month, day, hour (00-23), minute (00-59), second (00-59), and offset
 * (00:00-23:59), rejecting rolled dates (`2026-04-31`, `2026-02-29`) and
 * out-of-range times (`2026-06-01T99:99:99+99:99`).
 */
export function isValidIsoDateOrTimestamp(value: string): boolean {
  const match = ISO_DATE_OR_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dayKey = `${match[1]}-${match[2]}-${match[3]}`;
  // Avoid Date.UTC(year, ...), which maps years 0..99 to 1900..1999.
  const utcDate = new Date(0);
  utcDate.setUTCFullYear(year, month - 1, day);
  if (
    !Number.isFinite(utcDate.getTime()) ||
    utcDate.toISOString().slice(0, 10) !== dayKey
  ) {
    return false;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  return true;
}
// Hindsight's FactExtractionResponseNoCausal; strict JSON schema mode needs
// every field present, so the event dates are nullable instead of optional.
const RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["facts"],
  properties: {
    facts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "what",
          "when",
          "where",
          "who",
          "why",
          "fact_kind",
          "occurred_start",
          "occurred_end",
          "fact_type",
          "entities",
        ],
        properties: {
          what: text,
          when: text,
          where: text,
          who: text,
          why: text,
          fact_kind: { type: "string", enum: ["event", "conversation"] },
          occurred_start: nullableIsoDateOrTimestamp,
          occurred_end: nullableIsoDateOrTimestamp,
          fact_type: { type: "string", enum: ["world", "assistant"] },
          entities: { type: "array", items: text },
        },
      },
    },
  },
};

let systemPrompt: Promise<string> | undefined;
const loadSystemPrompt = () =>
  (systemPrompt ??= readSafeTextFile(
    path.join(promptRoot, "facts", "fact-extraction.md"),
    { rootDir: promptRoot },
  ).then((content) => content.replace(/^<!--[\s\S]*?-->\n/u, "")));

/** Consecutive chunks grouped up to the Hindsight chunk size; never split. */
export function factWindows(chunks: readonly SourceChunk[]): FactWindow[] {
  const windows: SourceChunk[][] = [];
  for (const chunk of chunks) {
    const current = windows.at(-1);
    const length = current?.reduce((n, c) => n + c.content.length + 2, 0) ?? 0;
    if (current && length + chunk.content.length <= FACT_WINDOW_CHARS)
      current.push(chunk);
    else windows.push([chunk]);
  }
  return windows.map((group) => {
    const content = group.map((chunk) => chunk.content).join("\n\n");
    return {
      chunks: group,
      text: content,
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  });
}

/** Hindsight's _build_user_message for one window. */
export function factUserMessage(
  window: Pick<FactWindow, "text">,
  index: number,
  total: number,
  eventDate: Date | undefined,
  context: string,
  messageHeader?: string,
): string {
  const date =
    eventDate && Number.isFinite(eventDate.getTime())
      ? `${eventDate.toLocaleDateString("en-US", {
          weekday: "long",
          month: "long",
          day: "2-digit",
          year: "numeric",
          // Room messages are stamped in UTC; a message sent just after
          // midnight belongs to the Human's own day.
          timeZone: localTimeZone(),
        })} (${localIsoString(eventDate)})`
      : "Unknown";
  return `Extract facts from the following chunk.

Chunk: ${index + 1}/${total}
Event Date: ${date}
Context: ${context || "none"}

Content:
${messageHeader ? messageHeader + "\n\n" : ""}${window.text}`;
}

/** The calendar day a model's date starts with. Rejects nonexistent calendar
 * days (`2026-04-00`, `2026-04-31`) and invalid clock/offset fields
 * (`2026-06-01T99:99:99+99:99`). */
const isoDay = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !isValidIsoDateOrTimestamp(value))
    return undefined;
  return value.slice(0, 10);
};

/**
 * Hindsight's post-processing: only events keep dates, a point event ends
 * where it starts, entities are plain strings, and a fact needs its statement.
 */
export function normalizeExtractedFacts(output: unknown): ExtractedFact[] {
  const facts = (output as { facts?: unknown } | null)?.facts;
  if (!Array.isArray(facts)) return [];
  return facts.flatMap((value) => {
    if (!isRecord(value)) return [];
    const fact = value;
    const rawWhat =
      typeof fact.what === "string"
        ? sanitizeToolCallLeakText(fact.what).text.trim()
        : "";
    if (!rawWhat) return [];
    const field = (key: string) => {
      if (typeof fact[key] !== "string") return "N/A";
      const cleaned = sanitizeToolCallLeakText(fact[key]).text.trim();
      return cleaned || "N/A";
    };
    const kind = fact.fact_kind === "event" ? "event" : "conversation";
    const start =
      kind === "event"
        ? isoDay(normalizeNullableStringField(fact.occurred_start))
        : undefined;
    const end = start
      ? isoDay(normalizeNullableStringField(fact.occurred_end))
      : undefined;
    return [
      {
        what: rawWhat,
        when: field("when"),
        where: field("where"),
        who: field("who"),
        why: field("why"),
        fact_kind: kind,
        ...(start
          ? {
              occurred_start: start,
              occurred_end: end && end >= start ? end : start,
            }
          : {}),
        fact_type: fact.fact_type === "assistant" ? "assistant" : "world",
        entities: Array.isArray(fact.entities)
          ? fact.entities
              .filter((entity): entity is string => typeof entity === "string")
              .map((entity) => sanitizeToolCallLeakText(entity).text.trim())
              // The wire contract bounds entity names; longer ones are paths or prose.
              .filter((entity) => entity && entity.length <= MAX_ENTITY_CHARS)
              .slice(0, 10)
          : [],
      },
    ];
  });
}

/** A window with what its user message names besides its text. */
export interface FactBatchWindow {
  readonly window: FactWindow;
  readonly index: number;
  readonly total: number;
  readonly eventDate: Date | undefined;
  readonly context: string;
  /** Missing Room message or attachment header for the model only, outside the hashed window. */
  readonly messageHeader?: string;
}

/** Windows one extraction call carries. The Runtime's fixed cost per call is
 * far above one 3,000-character window, so windows share a call. */
export const FACT_BATCH_WINDOWS = 16;

/** Static batch response schema; window_sha256 membership is checked locally
 * so the schema prefix stays cacheable across batches. */
export const FACT_BATCH_RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["windows"],
  properties: {
    windows: {
      type: "array",
      maxItems: FACT_BATCH_WINDOWS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["window_sha256", "facts"],
        properties: {
          window_sha256: { type: "string", minLength: 1 },
          facts: RESPONSE_SCHEMA.properties.facts,
        },
      },
    },
  },
};

const FACT_DISPLAY_FIELD_PATTERN =
  /^windows\[\d+\]\.facts\[\d+\]\.(?:what|when|where|who|why|entities\[\d+\])$/u;

/**
 * Deterministic pre-schema normalizer for `memory.facts` batch output:
 * 1. Strips leaked small-model XML tool-call fragments ONLY from display/free-text
 *    fields (`what`, `when`, `where`, `who`, `why`, `entities[*]`), leaving IDs,
 *    enums, and timestamps (`window_sha256`, `fact_kind`, `fact_type`,
 *    `occurred_start`, `occurred_end`) untouched.
 * 2. Coerces invalid placeholder values (`"N/A"`, `"n/a"`, `"none"`, `"null"`,
 *    `"unknown"`, `""`) ONLY on the expected nullable timestamp fields
 *    `occurred_start` / `occurred_end` to `null`.
 */
export function normalizeFactBatchOutput(
  output: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized = sanitizeStructuredOutput(output, {
    shouldSanitize: ({ fieldPath }) =>
      FACT_DISPLAY_FIELD_PATTERN.test(fieldPath),
  });
  if (sanitized.strippedCount > 0) {
    memoryLogger().log("warn", "memory.tool_call_leak_sanitized", {
      schemaName: "fact_extraction",
      strippedCount: sanitized.strippedCount,
      removedBytes: sanitized.removedBytes,
      affectedFields: sanitized.affectedFields,
      matchedTags: sanitized.matchedTags,
      matchedTagCounts: sanitized.matchedTagCounts,
    });
  }
  const cleaned = sanitized.value;
  if (!Array.isArray(cleaned.windows)) return cleaned;
  let changed = false;
  const windows = cleaned.windows.map((entry) => {
    if (!isRecord(entry) || !Array.isArray(entry.facts)) return entry;
    let factsChanged = false;
    const facts = entry.facts.map((rawFact) => {
      if (!isRecord(rawFact)) return rawFact;
      const nextStart = normalizeNullableStringField(rawFact.occurred_start);
      const nextEnd = normalizeNullableStringField(rawFact.occurred_end);
      const nextWhen = rawFact.when === null ? "N/A" : rawFact.when;
      const nextWhere = rawFact.where === null ? "N/A" : rawFact.where;
      const nextWho = rawFact.who === null ? "N/A" : rawFact.who;
      const nextWhy = rawFact.why === null ? "N/A" : rawFact.why;
      if (
        nextStart === rawFact.occurred_start &&
        nextEnd === rawFact.occurred_end &&
        nextWhen === rawFact.when &&
        nextWhere === rawFact.where &&
        nextWho === rawFact.who &&
        nextWhy === rawFact.why
      ) {
        return rawFact;
      }
      factsChanged = true;
      return {
        ...rawFact,
        when: nextWhen,
        where: nextWhere,
        who: nextWho,
        why: nextWhy,
        occurred_start: nextStart,
        occurred_end: nextEnd,
      };
    });
    if (!factsChanged) return entry;
    changed = true;
    return { ...entry, facts };
  });
  return changed ? { ...cleaned, windows } : cleaned;
}

/**
 * Validates `memory.facts` batch windows and enforces strict real-calendar
 * ISO-8601 validation on `occurred_start` / `occurred_end` locally.
 */
export function validateFactBatchOutput(
  candidate: Record<string, unknown>,
  allowedShas: ReadonlySet<string>,
  maxWindows: number,
): string | undefined {
  const windows = candidate.windows;
  if (!Array.isArray(windows)) return "`windows` must be an array";
  if (windows.length > maxWindows)
    return `\`windows\` returned ${windows.length} entries for ${maxWindows} chunks`;
  for (let w = 0; w < windows.length; w += 1) {
    const entry = windows[w];
    const sha = isRecord(entry) ? entry.window_sha256 : undefined;
    if (typeof sha !== "string" || !allowedShas.has(sha))
      return `unknown window_sha256: ${String(sha)}`;
    if (!Array.isArray(entry.facts))
      return `windows[${w}].facts must be an array`;
    for (let f = 0; f < entry.facts.length; f += 1) {
      const fact = entry.facts[f];
      if (!isRecord(fact)) continue;
      for (const field of ["occurred_start", "occurred_end"] as const) {
        const value = fact[field];
        if (value === null || value === undefined) continue;
        if (typeof value !== "string" || !isValidIsoDateOrTimestamp(value)) {
          const rendered =
            typeof value === "string" ? value : JSON.stringify(value);
          return `windows[${w}].facts[${f}].${field} is not a valid ISO-8601 date or timestamp: ${rendered} — use YYYY-MM-DD, YYYY-MM-DDTHH:MM:SSZ, or null`;
        }
      }
    }
  }
  return undefined;
}

function escapeBatchWindowDelimiter(text: string): string {
  return text.replace(/^([ \t]*)(===[ \t]*window_sha256:)/gmu, "$1\\$2");
}

/** Hindsight's user message for every window of a batch, each under its key. */
export function factBatchMessage(batch: readonly FactBatchWindow[]): string {
  return `Extract facts from each of the following ${batch.length} chunks separately. Return one entry per chunk with its window_sha256 and only the facts stated in that chunk.

${batch
  .map(
    (item) =>
      `=== window_sha256: ${item.window.sha256} ===\n${factUserMessage({ text: escapeBatchWindowDelimiter(item.window.text) }, item.index, item.total, item.eventDate, item.context, item.messageHeader)}`,
  )
  .join("\n\n")}`;
}

async function requestBatchFacts(
  batch: readonly FactBatchWindow[],
  chain: ModelChain,
  step: string,
): Promise<Map<string, ExtractedFact[]>> {
  const allowedShas = new Set(batch.map((item) => item.window.sha256));
  const { output } = await chain.call({
    step,
    retryInvalidOutput: step === "first",
    instructions: await loadSystemPrompt(),
    input: factBatchMessage(batch),
    schemaName: "fact_extraction",
    outputSchema: FACT_BATCH_RESPONSE_SCHEMA,
    normalize: (raw) => normalizeFactBatchOutput(raw),
    // Hindsight's evaluated retain runs at low reasoning effort.
    effort: "low",
    validate: (candidate) =>
      validateFactBatchOutput(candidate, allowedShas, allowedShas.size),
  });
  const facts = new Map<string, ExtractedFact[]>();
  for (const entry of Array.isArray(output.windows) ? output.windows : []) {
    const sha = isRecord(entry) ? entry.window_sha256 : undefined;
    if (typeof sha !== "string" || !allowedShas.has(sha)) continue;
    facts.set(sha, [
      ...(facts.get(sha) ?? []),
      ...normalizeExtractedFacts(entry),
    ]);
  }
  return facts;
}

/**
 * Extract a batch of windows as one Memory chain keyed by its windows, one
 * call per step. Language preservation is enforced by the prompt (as in
 * Hindsight) rather than post-hoc heuristic filtering. Oversized batches and
 * batches with invalid answers split in two. A window the answer leaves out is
 * absent from the result, so the next sync extracts it again.
 */
export async function extractWindowBatch(
  batch: readonly FactBatchWindow[],
  owner: ModelOwner,
  runChain: MemoryModelChainRunner = runMemoryModelChain,
): Promise<Map<string, ExtractedFact[]>> {
  // Split the same distinct windows the model sees. Repeated copies of one
  // oversized window cannot shrink the prompt by splitting.
  const distinct = [
    ...new Map(batch.map((item) => [item.window.sha256, item])).values(),
  ];
  return runChain(
    { kind: "memory", owner, key: factBatchKey(distinct) },
    (chain) => extractInChain(distinct, chain, "first"),
  );
}

/** The batch's distinct windows name it, so a restart asks the same key. */
export function factBatchKey(batch: readonly FactBatchWindow[]): string {
  const shas = [...new Set(batch.map((item) => item.window.sha256))].sort();
  return `memory.facts:${createHash("sha256").update(shas.join("\n")).digest("hex")}`;
}

function isBatchFailure(error: unknown): error is ModelCallError {
  return (
    error instanceof ModelCallError &&
    (error.kind === "invalid_output" ||
      error.runtimeOutcome === "context_too_long")
  );
}

async function extractInChain(
  batch: readonly FactBatchWindow[],
  chain: ModelChain,
  step: string,
  splitInvalidOutput = true,
): Promise<Map<string, ExtractedFact[]>> {
  try {
    return await requestBatchFacts(batch, chain, step);
  } catch (error) {
    if (
      batch.length < 2 ||
      !isBatchFailure(error) ||
      (error.kind === "invalid_output" && !splitInvalidOutput)
    )
      throw error;
    const half = Math.ceil(batch.length / 2);
    const prefix = step === "first" ? "split" : step;
    // A chain runs its calls one at a time, so the halves go in order.
    const halves = new Map<string, ExtractedFact[]>();
    let failure: ModelCallError | undefined;
    for (const [index, part] of [
      batch.slice(0, half),
      batch.slice(half),
    ].entries()) {
      try {
        // Bound repeated invalid answers, but a smaller input can still fit
        // after a context overflow, even if its sibling failed.
        const extracted = await extractInChain(
          part,
          chain,
          `${prefix}-${index}`,
          splitInvalidOutput && failure?.kind !== "invalid_output",
        );
        for (const entry of extracted) halves.set(...entry);
      } catch (cause) {
        if (!isBatchFailure(cause)) throw cause;
        failure = cause;
      }
    }
    // An explicit empty fact list completes a window. Omitted windows do
    // not, so keep the failure visible if neither half completed any work.
    if (!halves.size && failure) throw failure;
    return halves;
  }
}
