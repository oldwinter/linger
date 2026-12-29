import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@linger/service-kit";
import {
  decodeExecutionContextKey,
  type ExecutionContextRef,
} from "../../executor/context-ref.js";
import type { Ghost } from "../../executor/ghost.js";
import type {
  RuntimeHistoryJsonValue,
  RuntimeHistoryOptions,
  RuntimeHistoryRecord,
  RuntimeHistoryInspection,
} from "../../executor/history.js";
import type { AgentId } from "../../executor/types.js";
import type { LocalRuntimeSettings } from "../../runtime-settings.js";
import type { TeamHubRuntimeStateClient } from "../../executor/teamhub-runtime-state-client.js";
import type { AgentLogger } from "../../observability/agent-log.js";
import {
  isSupportedLocalRuntimeType,
  LOCAL_RUNTIME_TRAITS,
  type LocalRuntimeType,
} from "../../runner-gateway/local-computer-management.js";
import {
  clearInitialRuntimeDiagnosticsPending,
  isInitialRuntimeDiagnosticsPending,
  ModelCallError,
  schemaProblem,
  type ModelCall,
} from "../../../runtime-model-call.js";
import { sanitizeStructuredOutput } from "../../../structured-output-sanitize.js";
import {
  ExhaustedCheckpoints,
  checkpointResetReason,
} from "./exhausted-checkpoint.js";
import type { MemoryClient } from "./client.js";
import {
  memoryDreamInstructions,
  memoryInstructions,
  memoryOutputSchema,
} from "./prompts.js";
import { InvalidMemoryOutputError, memorySectionHeadings } from "./sections.js";
import {
  InitialDiagnosticsDeferrals,
  MemoryTidyGate,
  memoryTargetKey,
  outputText,
  type MemoryTidyResult,
  type MemoryTidyStatus,
} from "./tidy-gate.js";
export type { MemoryTidyResult, MemoryTidyStatus };
import {
  nextFenceState,
  type MemoryTurnGuard,
  type SilentDeleteReconcileResult,
} from "./guardrail.js";
import {
  abortStaleConsolidateCheckpoint,
  buildCommitSidecarsWithStats,
  buildConsolidateBaseShell,
  buildConsolidateCommitExtras,
  buildDreamShell,
  parseConsolidatePromptMetadata,
  runStage0Salvage,
  runStage0SalvageWithStats,
  salvageConservativeConsolidate,
  salvageDreamProtectedOps,
  verifyConsolidateCandidate,
  verifyDreamCandidate,
  withConsolidateMemoryLimit,
} from "./coordinator-tidyup.js";
import {
  AgentMemoryDreamScheduler,
  dreamSlotAt,
  inspectMemoryMetrics,
  type AgentMemoryDreamConfig,
  type DreamRunSummary,
  type DreamTriggerReason,
} from "./dream-schedule.js";
export type { AgentMemoryDreamConfig, DreamRunSummary, DreamTriggerReason };
import {
  ProtectedRuleViolationError,
  purifyExtractedMemory,
  type ApplyMemoryLineOpsResult,
  type BlockedResurrection,
} from "./tidyup.js";
import { sha256Hex } from "@linger/service-kit/node";

// A failed maintenance step waits before retrying: 1, 2, 4 ... 60 minutes.
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const STAGE_TIMEOUT_MS = { extract: 5 * 60_000, consolidate: 10 * 60_000 };
// Passes whose stage call fails past its own attempts with an invalid or
// timed-out output, allowed per stage before maintenance stops for the Agent.
const MAX_STAGE_ATTEMPTS = 3;
// Extraction shares the model with the conversation it reads, so it waits
// for this many succeeded Meta Runs instead of following every one.
const RUNS_PER_EXTRACTION = 10;
// Consolidation sends the whole memory to the model. As in Codex, it waits until the
// Agent has had no succeeded Run for this long. Every consolidation needs a
// later Run to become due again, so this also spaces consolidations apart.
const IDLE_BEFORE_CONSOLIDATION_MS = 6 * 60 * 60_000;
// Waiting candidates past this size, or in every session slot, are
// consolidated before more are extracted, so an Agent that is never idle
// stays within the document limits.
const MAX_WAITING_CANDIDATE_BYTES = 64_000;
const MAX_SESSIONS = 30;
// Memory sources are the conversation and its tool traffic. Usage, lifecycle,
// reasoning and provider events add no fact (Codex repeats every item as a
// provider event), and a compaction summary restates earlier records.
const SOURCE_CATEGORIES: ReadonlySet<RuntimeHistoryRecord["category"]> =
  new Set(["message", "tool_call", "tool_result"]);
// A longer string, typically a file or page a tool returned, keeps its head.
const MAX_SOURCE_TEXT = 4_000;
// A stage's input, instructions included, takes half of the Agent model's
// context window. Runtimes that report no window (such as Codex) or a large
// window keep the three-bytes-per-token estimate and fixed ceilings; runtimes
// reporting a constrained window (<= 128K tokens, such as 65K local models)
// use a conservative 1.5 UTF-8 bytes-per-token estimate so dense non-ASCII
// and JSON transcripts fit below the window on the first attempt.
const WINDOW_INPUT_SHARE = 0.5;
const BYTES_PER_TOKEN = 3;
const CONSTRAINED_BYTES_PER_TOKEN = 1.5;
const CONSTRAINED_CONTEXT_WINDOW = 131_072;
// Small local-model windows (<= 64K tokens, e.g. 4K-65K Spark/Qwen local models)
// enable tight extract target caps and purification; 128K+ cloud models keep
// full extraction quality without forced 6 KB hard clipping.
const SMALL_LOCAL_EXTRACT_WINDOW = 65_536;
const SMALL_LOCAL_EXTRACT_INPUT_BYTES = 49_152;
const MAX_INPUT_BYTES = 400_000;
const MAX_EXTRACTION_RECORD_BYTES = 250_000;
const MAX_MEMORY_BYTES = 200_000;
const MIN_ADAPTIVE_INPUT_BYTES = 4_096;
const MAX_SHRINK_STEPS_PER_PASS = 4;

export interface MemoryBudget {
  /** One stage's input, instructions included. */
  readonly input: number;
  /** The Memory a consolidation may produce: at most half of its input, so
   * candidates always have room beside it. */
  readonly memory: number;
}

export function memoryBudget(
  contextWindow: number | undefined,
  adaptiveInputBytes?: number,
): MemoryBudget {
  const bytesPerToken =
    contextWindow !== undefined && contextWindow <= CONSTRAINED_CONTEXT_WINDOW
      ? CONSTRAINED_BYTES_PER_TOKEN
      : BYTES_PER_TOKEN;
  const windowInput =
    contextWindow === undefined
      ? MAX_INPUT_BYTES
      : Math.min(
          MAX_INPUT_BYTES,
          Math.floor(contextWindow * WINDOW_INPUT_SHARE * bytesPerToken),
        );
  const input =
    adaptiveInputBytes === undefined
      ? windowInput
      : Math.max(
          MIN_ADAPTIVE_INPUT_BYTES,
          Math.min(windowInput, adaptiveInputBytes),
        );
  return {
    input,
    memory: Math.min(MAX_MEMORY_BYTES, Math.floor(windowInput / 2)),
  };
}

/**
 * Preserves existing persisted memory when an Agent already holds more memory
 * than a tighter window budget allows (for example after switching to a
 * smaller local model), preventing forced deletion or repeated validation
 * errors while bounding growth headroom tightly until Dream pruning converges
 * MEMORY.md back under the compact index budget.
 */
function consolidationMemoryLimit(
  budgetMemory: number,
  existingMemory: string,
): number {
  const existingBytes = bytes(existingMemory);
  if (existingBytes <= budgetMemory) return budgetMemory;
  const headroom = Math.min(
    4_096,
    Math.max(1_024, Math.floor(budgetMemory / 8)),
  );
  return Math.min(MAX_MEMORY_BYTES, existingBytes + headroom);
}

function bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * `resume` only finishes a pending stage, `extract` also reads new history,
 * `consolidate` then merges every waiting candidate once, and `dream` runs a
 * zero-tool Stage-0 + ops-only pruning pass against MEMORY.md.
 */
type PassMode = "resume" | "extract" | "consolidate" | "dream";
type WakeTrigger = "compact" | "manual" | "daily_schedule" | "over_budget";
/** Counts characters, not UTF-16 code units: one astral character is one. */
function characterCount(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** A long source string keeps its head, cut between characters, and the
 * omitted count is characters so the note agrees with its own wording. */
export function clipSourceText(
  value: string,
  maxText = MAX_SOURCE_TEXT,
): string {
  if (value.length <= maxText) return value;
  let end = maxText;
  const last = value.charCodeAt(end - 1);
  // Never keep half of a surrogate pair.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  const kept = value.slice(0, end);
  const omitted = characterCount(value) - characterCount(kept);
  return `${kept}… [${omitted} characters omitted]`;
}

function clip(
  value: RuntimeHistoryJsonValue,
  maxText = MAX_SOURCE_TEXT,
): RuntimeHistoryJsonValue {
  if (typeof value === "string") return clipSourceText(value, maxText);
  if (Array.isArray(value)) return value.map((item) => clip(item, maxText));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, clip(item, maxText)]),
    );
  return value;
}

function clipStringToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (bytes(value) <= maxBytes) return value;
  const suffix = "… [omitted]";
  const suffixBytes = bytes(suffix);
  if (maxBytes <= suffixBytes) return "";
  const budget = maxBytes - suffixBytes;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(value.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  return `${value.slice(0, end)}${suffix}`;
}

/**
 * Fits a string so its JSON-encoded representation (`JSON.stringify(value)`)
 * uses at most `maxJsonBytes`.
 */
function clipJsonStringToBytes(value: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 2) return "";
  if (bytes(JSON.stringify(value)) <= maxJsonBytes) return value;
  let bound = Math.max(0, maxJsonBytes - 2);
  let candidate = clipStringToBytes(value, bound);
  while (
    candidate.length > 0 &&
    bytes(JSON.stringify(candidate)) > maxJsonBytes
  ) {
    bound = Math.floor(bound * 0.75);
    candidate = clipStringToBytes(value, bound);
  }
  return candidate;
}

/**
 * Progressively clips a single history record's text fields until its
 * serialized JSON fits within maxBytes, or returns undefined if even the
 * record skeleton exceeds maxBytes.
 */
function fitRecordToBytes(
  record: RuntimeHistoryRecord,
  maxBytes: number,
): RuntimeHistoryRecord | undefined {
  if (maxBytes <= 0) return undefined;
  if (bytes(JSON.stringify(record)) <= maxBytes) return record;
  for (const limit of [2_000, 1_000, 500, 250, 128, 64, 0]) {
    const candidate: RuntimeHistoryRecord = {
      ...record,
      nativeRecord: clip(
        record.nativeRecord,
        limit,
      ) as RuntimeHistoryRecord["nativeRecord"],
    };
    if (bytes(JSON.stringify(candidate)) <= maxBytes) return candidate;
  }
  return undefined;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function snapBeforeSurrogate(value: string, index: number): number {
  if (index <= 0 || index >= value.length) return index;
  return isHighSurrogate(value.charCodeAt(index - 1)) &&
    isLowSurrogate(value.charCodeAt(index))
    ? index - 1
    : index;
}

interface RawMemorySliceMeta {
  /** Inclusive UTF-16 start offset in the source session's `raw_memory`. */
  readonly start: number;
  /** Exclusive UTF-16 end offset in the source session's `raw_memory`. */
  readonly end: number;
  /** SHA-256 of `waiting.slice(start, end)` to verify source alignment on commit. */
  readonly slice_sha256: string;
  /** Opening fence line used to re-open a synthetically closed fenced slice. */
  readonly reopen_fence?: string;
  /** Fence marker (` ``` ` / `~~~`) used to detect the original closing fence line. */
  readonly fence_marker?: string;
  /** True when `end` split inside a line (neither side of `end` is `\n` or `\r`). */
  readonly mid_line_split?: boolean;
  /** Active `## <heading>` at `end` (outside code fences) so sliced remainders retain section context. */
  readonly active_section?: string;
}

const SLICE_SECTION_HEADING = /^## +(.*\S)\s*$/u;

function trailingActiveSectionHeading(text: string): string | undefined {
  let fence: string | undefined;
  let section: string | undefined;
  for (const line of text.split("\n")) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (!state.isFenceLine && fence === undefined) {
      const match = SLICE_SECTION_HEADING.exec(line);
      if (match?.[1]) section = match[1].trim();
    }
  }
  return section;
}

interface RawMemorySplit {
  readonly head: string;
  readonly remaining: string;
  readonly sliceMeta: RawMemorySliceMeta;
}

function stripLeadingNewlines(value: string): string {
  return value.replace(/^(?:\r?\n)+/u, "");
}

function trimTrailingNewlinesEndOffset(value: string, limit: number): number {
  let end = limit;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code === 0x0a || code === 0x0d) {
      end -= 1;
      continue;
    }
    break;
  }
  return end;
}

function isMidLineCut(value: string, end: number): boolean {
  if (end <= 0 || end >= value.length) return false;
  const before = value.charCodeAt(end - 1);
  const after = value.charCodeAt(end);
  return before !== 0x0a && before !== 0x0d && after !== 0x0a && after !== 0x0d;
}

/**
 * Inspects fence state across `text` and returns the opening fence line +
 * marker and UTF-16 offset of any still-open fence at the end of `text`.
 */
function trailingOpenFence(text: string):
  | {
      readonly fence: string;
      readonly openLine: string;
      readonly openLineStart: number;
    }
  | undefined {
  let fence: string | undefined;
  let openLine = "";
  let openLineStart = 0;
  let offset = 0;
  for (const line of text.split("\n")) {
    const state = nextFenceState(line, fence);
    if (fence === undefined && state.isFenceLine && state.fence !== undefined) {
      openLine = line;
      openLineStart = offset;
    }
    fence = state.fence;
    offset += line.length + 1;
  }
  return fence !== undefined ? { fence, openLine, openLineStart } : undefined;
}

/**
 * Finds the exclusive UTF-16 offset immediately after the matching closing
 * fence line in `value` for an opening fence that ends at `openLineEnd`.
 */
function findClosingFenceEndOffset(
  value: string,
  openLineEnd: number,
  fenceMarker: string,
): number | undefined {
  let pos = openLineEnd;
  if (pos < value.length && value[pos] === "\n") pos += 1;
  else return undefined;
  while (pos <= value.length) {
    const nextNl = value.indexOf("\n", pos);
    const lineEnd = nextNl >= 0 ? nextNl : value.length;
    const line = value.slice(pos, lineEnd);
    if (nextFenceState(line, fenceMarker).fence === undefined) {
      return lineEnd;
    }
    if (nextNl < 0) break;
    pos = nextNl + 1;
  }
  return undefined;
}

/**
 * Rebuilds the unsent tail after a synthetically closed fenced slice: if the
 * next line in source is the original closing fence, drops ONLY that closing
 * fence line and preserves everything after it; otherwise re-opens the fence
 * with `reopenFence`.
 */
function buildReopenedFenceTail(
  rawTail: string,
  reopenFence: string,
  fenceMarker: string,
): string {
  const afterLeadingNl = stripLeadingNewlines(rawTail);
  if (!afterLeadingNl) return "";
  const firstNl = afterLeadingNl.indexOf("\n");
  const firstLine =
    firstNl >= 0 ? afterLeadingNl.slice(0, firstNl) : afterLeadingNl;
  if (nextFenceState(firstLine, fenceMarker).fence === undefined) {
    return firstNl >= 0
      ? stripLeadingNewlines(afterLeadingNl.slice(firstNl + 1))
      : "";
  }
  return `${reopenFence}\n${afterLeadingNl}`;
}

/**
 * Splits `value` into a head prefix whose JSON representation fits within
 * `maxJsonBytes`, the unconsumed tail for the next consolidation, and exact
 * source slice metadata `[start, end)` so commit never has to reverse-engineer
 * cut points from synthetic fence strings.
 */
function splitRawMemoryToJsonBytes(
  value: string,
  maxJsonBytes: number,
): RawMemorySplit {
  if (bytes(JSON.stringify(value)) <= maxJsonBytes) {
    return {
      head: value,
      remaining: "",
      sliceMeta: {
        start: 0,
        end: value.length,
        slice_sha256: sha256Hex(value),
      },
    };
  }
  const unfittableResult = (): RawMemorySplit => ({
    head: "",
    remaining: value,
    sliceMeta: { start: 0, end: 0, slice_sha256: sha256Hex("") },
  });
  if (maxJsonBytes <= 2) {
    return unfittableResult();
  }
  const findMaxEndForBudget = (limit: number): number => {
    let low = 0;
    let high = value.length;
    while (low < high) {
      let mid = Math.ceil((low + high) / 2);
      let step = 1;
      if (
        mid > 0 &&
        mid < value.length &&
        isHighSurrogate(value.charCodeAt(mid - 1)) &&
        isLowSurrogate(value.charCodeAt(mid))
      ) {
        if (mid - 1 > low) {
          mid -= 1;
        } else {
          mid += 1;
          step = 2;
        }
      }
      if (bytes(JSON.stringify(value.slice(0, mid))) <= limit) {
        low = mid;
      } else {
        high = snapBeforeSurrogate(value, mid - step);
      }
    }
    return low;
  };

  const snapEndToCleanBoundary = (maxEnd: number): number => {
    const minBoundary = Math.max(1, Math.floor(maxEnd / 2));
    let end = maxEnd;
    if (!value.startsWith("\n\n", maxEnd)) {
      const paraIdx = maxEnd >= 2 ? value.lastIndexOf("\n\n", maxEnd - 2) : -1;
      if (paraIdx >= minBoundary) {
        end = paraIdx;
      } else if (!value.startsWith("\n", maxEnd)) {
        const lineIdx = value.lastIndexOf("\n", maxEnd - 1);
        if (lineIdx >= minBoundary) {
          end =
            lineIdx > 1 && value.charCodeAt(lineIdx - 1) === 0x0d
              ? lineIdx - 1
              : lineIdx;
        }
      }
    }
    if (
      end === maxEnd &&
      end > 1 &&
      value.charCodeAt(end - 1) === 0x0d &&
      value.charCodeAt(end) === 0x0a
    ) {
      end -= 1;
    }
    return end;
  };

  const maxEnd = findMaxEndForBudget(maxJsonBytes);
  if (maxEnd <= 0) {
    return unfittableResult();
  }
  const end = snapEndToCleanBoundary(maxEnd);
  const head = value.slice(0, end);
  const open = trailingOpenFence(head);
  if (!open) {
    const midLine = isMidLineCut(value, end);
    const activeSection = trailingActiveSectionHeading(head);
    return {
      head,
      remaining: midLine
        ? value.slice(end)
        : stripLeadingNewlines(value.slice(end)),
      sliceMeta: {
        start: 0,
        end,
        slice_sha256: sha256Hex(head),
        ...(midLine ? { mid_line_split: true } : {}),
        ...(activeSection ? { active_section: activeSection } : {}),
      },
    };
  }

  // Case 1: there is real non-whitespace content before the opening fence ->
  // end cleanly right before the fence so the entire fenced code block stays intact.
  const beforeFenceEnd = trimTrailingNewlinesEndOffset(
    value,
    open.openLineStart,
  );
  const beforeFence = value.slice(0, beforeFenceEnd);
  if (beforeFence.trim().length > 0) {
    const activeSection = trailingActiveSectionHeading(beforeFence);
    return {
      head: beforeFence,
      remaining: value.slice(open.openLineStart),
      sliceMeta: {
        start: 0,
        end: beforeFenceEnd,
        slice_sha256: sha256Hex(beforeFence),
        ...(activeSection ? { active_section: activeSection } : {}),
      },
    };
  }

  // Case 2: the oversized fenced block starts at offset 0 (or after leading
  // blank lines only, e.g. `\n~~~sh\n...`). Inspect the FULL opening fence line
  // in `value` (even if `end` cut mid-header), shorten oversized fence info
  // lines for display when needed, and record exact source offsets `[openLineStart, fenceEnd)`.
  const fullOpenLineNl = value.indexOf("\n", open.openLineStart);
  const openLineEnd = fullOpenLineNl >= 0 ? fullOpenLineNl : value.length;
  const fullOpenLine = value.slice(open.openLineStart, openLineEnd);
  const closeSuffix = `\n${open.fence}`;
  let displayOpenLine = fullOpenLine;
  const trimmedOpenLine = fullOpenLine.trimEnd();
  if (
    trimmedOpenLine !== displayOpenLine &&
    bytes(JSON.stringify(`${displayOpenLine}${closeSuffix}`)) + 16 >
      maxJsonBytes
  ) {
    displayOpenLine = trimmedOpenLine;
  }
  if (
    bytes(JSON.stringify(`${displayOpenLine}${closeSuffix}`)) + 16 >
    maxJsonBytes
  ) {
    displayOpenLine = open.fence;
  }
  if (
    bytes(JSON.stringify(`${displayOpenLine}${closeSuffix}`)) > maxJsonBytes
  ) {
    return unfittableResult();
  }

  // If shortening an oversized fence info line lets the entire remainder fit,
  // send the whole fenced block (and any trailing content) with exact offsets.
  const fullShortened = `${displayOpenLine}${value.slice(openLineEnd)}`;
  if (bytes(JSON.stringify(fullShortened)) <= maxJsonBytes) {
    const stillOpen = trailingOpenFence(fullShortened);
    if (!stillOpen) {
      return {
        head: fullShortened,
        remaining: "",
        sliceMeta: {
          start: open.openLineStart,
          end: value.length,
          slice_sha256: sha256Hex(value.slice(open.openLineStart)),
        },
      };
    }
    const closedFull = `${fullShortened}${closeSuffix}`;
    if (bytes(JSON.stringify(closedFull)) <= maxJsonBytes) {
      return {
        head: closedFull,
        remaining: "",
        sliceMeta: {
          start: open.openLineStart,
          end: value.length,
          slice_sha256: sha256Hex(value.slice(open.openLineStart)),
        },
      };
    }
  }

  // If the entire fenced block itself (up to its original closing fence) fits
  // with the shortened display header, send the whole block without a synthetic close.
  const closingFenceEnd = findClosingFenceEndOffset(
    value,
    openLineEnd,
    open.fence,
  );
  if (closingFenceEnd !== undefined) {
    const wholeBlock = `${displayOpenLine}${value.slice(openLineEnd, closingFenceEnd)}`;
    if (bytes(JSON.stringify(wholeBlock)) <= maxJsonBytes) {
      return {
        head: wholeBlock,
        remaining: stripLeadingNewlines(value.slice(closingFenceEnd)),
        sliceMeta: {
          start: open.openLineStart,
          end: closingFenceEnd,
          slice_sha256: sha256Hex(
            value.slice(open.openLineStart, closingFenceEnd),
          ),
        },
      };
    }
  }

  // Binary search the maximum slice inside the fence body that fits alongside
  // `displayOpenLine` and the synthetic `closeSuffix`.
  const fenceSearchUpper = closingFenceEnd ?? value.length;
  let low = openLineEnd;
  let high = fenceSearchUpper;
  while (low < high) {
    let mid = Math.ceil((low + high) / 2);
    let step = 1;
    if (
      mid > openLineEnd &&
      mid < fenceSearchUpper &&
      isHighSurrogate(value.charCodeAt(mid - 1)) &&
      isLowSurrogate(value.charCodeAt(mid))
    ) {
      if (mid - 1 > low) {
        mid -= 1;
      } else {
        mid += 1;
        step = 2;
      }
    }
    const candidate = `${displayOpenLine}${value.slice(openLineEnd, mid)}${closeSuffix}`;
    if (bytes(JSON.stringify(candidate)) <= maxJsonBytes) {
      low = mid;
    } else {
      high = Math.max(openLineEnd, snapBeforeSurrogate(value, mid - step));
    }
  }
  const maxFenceEnd = low;
  if (maxFenceEnd <= openLineEnd) {
    return unfittableResult();
  }
  let fenceEnd = maxFenceEnd;
  if (maxFenceEnd < value.length && !value.startsWith("\n", maxFenceEnd)) {
    const lineIdx = value.lastIndexOf("\n", maxFenceEnd - 1);
    if (lineIdx > openLineEnd) {
      fenceEnd =
        lineIdx > 1 && value.charCodeAt(lineIdx - 1) === 0x0d
          ? lineIdx - 1
          : lineIdx;
    }
  }
  const bodySlice = value.slice(openLineEnd, fenceEnd);
  if (fenceEnd <= openLineEnd || !bodySlice.trim()) {
    return unfittableResult();
  }
  const closedHead = `${displayOpenLine}${bodySlice}${closeSuffix}`;
  if (bytes(JSON.stringify(closedHead)) > maxJsonBytes) {
    return unfittableResult();
  }
  const remaining = buildReopenedFenceTail(
    value.slice(fenceEnd),
    displayOpenLine,
    open.fence,
  );
  return {
    head: closedHead,
    remaining,
    sliceMeta: {
      start: open.openLineStart,
      end: fenceEnd,
      slice_sha256: sha256Hex(value.slice(open.openLineStart, fenceEnd)),
      reopen_fence: displayOpenLine,
      fence_marker: open.fence,
    },
  };
}

/**
 * Computes the verbatim unsent portion of `waiting` using exact persisted
 * source-offset metadata `[start, end)` + SHA-256 verification (falling back
 * to strict prefix matching for legacy checkpoints without `_slice_meta`).
 * Never guesses cut points from synthetic fence strings and returns
 * `matched: false` on mismatch so waiting candidates are conservatively kept.
 */
function extractUnsentWaitingSlice(
  waiting: string,
  sent: string,
  sliceMeta: RawMemorySliceMeta | undefined,
): {
  readonly matched: boolean;
  readonly rawTail: string;
  readonly syntheticFenceTail: boolean;
  readonly midLineSplit: boolean;
} {
  if (
    sliceMeta &&
    Number.isInteger(sliceMeta.start) &&
    Number.isInteger(sliceMeta.end) &&
    sliceMeta.start >= 0 &&
    sliceMeta.end >= sliceMeta.start &&
    sliceMeta.end <= waiting.length &&
    sha256Hex(waiting.slice(sliceMeta.start, sliceMeta.end)) ===
      sliceMeta.slice_sha256
  ) {
    const rawTail = waiting.slice(sliceMeta.end);
    if (sliceMeta.reopen_fence && sliceMeta.fence_marker) {
      return {
        matched: true,
        rawTail: buildReopenedFenceTail(
          rawTail,
          sliceMeta.reopen_fence,
          sliceMeta.fence_marker,
        ),
        syntheticFenceTail: true,
        midLineSplit: false,
      };
    }
    return {
      matched: true,
      rawTail,
      syntheticFenceTail: false,
      midLineSplit: sliceMeta.mid_line_split === true,
    };
  }
  // Legacy checkpoint compatibility (no `_slice_meta` recorded):
  if (sent === waiting) {
    return {
      matched: true,
      rawTail: "",
      syntheticFenceTail: false,
      midLineSplit: false,
    };
  }
  if (sent.length < waiting.length && waiting.startsWith(sent)) {
    const rawTail = waiting.slice(sent.length);
    return {
      matched: true,
      rawTail,
      syntheticFenceTail: false,
      midLineSplit: isMidLineCut(waiting, sent.length),
    };
  }
  // Mismatch: conservatively retain `waiting` intact rather than wiping it.
  return {
    matched: false,
    rawTail: waiting,
    syntheticFenceTail: false,
    midLineSplit: false,
  };
}

function isConstrainedExtractBudget(
  contextWindow: number | undefined,
  inputBudget: number,
): boolean {
  if (inputBudget <= SMALL_LOCAL_EXTRACT_INPUT_BYTES) {
    return true;
  }
  if (contextWindow !== undefined) {
    return contextWindow <= SMALL_LOCAL_EXTRACT_WINDOW;
  }
  return false;
}

interface ConsolidateExtraction {
  key: string;
  context_key: string;
  summary: string;
  raw_memory: string;
}

interface FittedExtraction {
  readonly extraction: ConsolidateExtraction;
  readonly clipped: boolean;
  readonly unfittable: boolean;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly remainingBytes: number;
  readonly sliceMeta: RawMemorySliceMeta;
}

function fitExtractionToBytes(
  extraction: ConsolidateExtraction,
  maxBytes: number,
): FittedExtraction {
  const beforeBytes = bytes(JSON.stringify(extraction));
  if (beforeBytes <= maxBytes) {
    return {
      extraction,
      clipped: false,
      unfittable: false,
      beforeBytes,
      afterBytes: beforeBytes,
      remainingBytes: 0,
      sliceMeta: {
        start: 0,
        end: extraction.raw_memory.length,
        slice_sha256: sha256Hex(extraction.raw_memory),
      },
    };
  }
  const emptyShell = bytes(
    JSON.stringify({ ...extraction, summary: "", raw_memory: "" }),
  );
  if (maxBytes <= emptyShell) {
    const fitted: ConsolidateExtraction = {
      ...extraction,
      summary: "",
      raw_memory: "",
    };
    const hasRaw = extraction.raw_memory.length > 0;
    return {
      extraction: fitted,
      clipped: true,
      unfittable: hasRaw,
      beforeBytes,
      afterBytes: emptyShell,
      remainingBytes: hasRaw ? bytes(extraction.raw_memory) : 0,
      sliceMeta: { start: 0, end: 0, slice_sha256: sha256Hex("") },
    };
  }
  const contentBudget = maxBytes - emptyShell;
  const summaryBudget = Math.min(
    bytes(JSON.stringify(extraction.summary)),
    Math.max(2, Math.floor(contentBudget / 3) + 2),
  );
  let summary = clipJsonStringToBytes(extraction.summary, summaryBudget);
  const usedBySummary = bytes(JSON.stringify(summary)) - 2;
  const rawMemoryBudget = Math.max(2, contentBudget - usedBySummary + 2);
  let split = splitRawMemoryToJsonBytes(extraction.raw_memory, rawMemoryBudget);
  // On tight budgets, drop summary before starving raw_memory to empty.
  if (
    extraction.raw_memory.length > 0 &&
    split.head.length === 0 &&
    usedBySummary > 0
  ) {
    summary = "";
    split = splitRawMemoryToJsonBytes(
      extraction.raw_memory,
      Math.max(2, contentBudget + 2),
    );
  }
  const unfittable =
    extraction.raw_memory.length > 0 && split.head.length === 0;
  const fitted: ConsolidateExtraction = {
    ...extraction,
    summary,
    raw_memory: split.head,
  };
  return {
    extraction: fitted,
    clipped: true,
    unfittable,
    beforeBytes,
    afterBytes: bytes(JSON.stringify(fitted)),
    remainingBytes: unfittable
      ? bytes(extraction.raw_memory)
      : bytes(split.remaining),
    sliceMeta: split.sliceMeta,
  };
}

interface AdaptiveInputCap {
  readonly bytes: number;
  readonly window: number | undefined;
}

interface BuiltExtractBatch {
  readonly sourceKey: string;
  readonly threadId: string;
  readonly firstOrdinal: number;
  readonly recordCount: number;
}

/**
 * Narrow host capability the maintenance Coordinator needs: Ghost lookup for
 * Runtime placement and Meta Context history reads. Maintenance itself runs
 * as stateless model calls, never as a Context or Run.
 */
export interface AgentMemoryHost {
  getGhost(
    agentId: AgentId,
  ): Promise<Readonly<Ghost<LocalRuntimeSettings>> | null>;
  inspectDebugContextHistory(
    ref: ExecutionContextRef,
    options: RuntimeHistoryOptions,
  ): Promise<RuntimeHistoryInspection>;
}

/** Reconciles derived memory through stateless model calls; never a Run. */
export class AgentMemoryCoordinator {
  readonly #stop = new AbortController();
  readonly #running = new Map<
    string,
    { mode: PassMode; work: Promise<void> }
  >();
  readonly #backoff = new Map<string, { until: number; failures: number }>();
  // Learned per-Agent input byte ceiling after a confirmed invalid_request
  // context-overflow failure. Reset when contextWindow changes and gradually
  // relaxed after clean passes without shrinks.
  readonly #adaptiveInputBytes = new Map<string, AdaptiveInputCap>();
  readonly #exhausted = new ExhaustedCheckpoints();
  // Meta Context input positions an Agent was last fully caught up to. A
  // scan skips the Agent until one of them receives new input.
  readonly #settled = new Map<string, string>();
  // Scheduling state is kept in process only. After a restart the Run count
  // starts from zero, and waiting candidates count from the first scan.
  // Succeeded Meta Runs since the Agent's last extracting pass.
  readonly #runs = new Map<string, number>();
  // When an Agent with unconsolidated work last finished a succeeded Run.
  readonly #lastRunAt = new Map<string, number>();
  readonly #tidyGate = new MemoryTidyGate();
  readonly #dream: AgentMemoryDreamScheduler;
  readonly #dreamEligible = new Set<string>();
  readonly #diagnosticsDeferred = new InitialDiagnosticsDeferrals<
    PassMode,
    WakeTrigger,
    LocalRuntimeType
  >();
  readonly #timer: ReturnType<typeof setInterval>;
  constructor(
    private readonly options: {
      host: AgentMemoryHost;
      runtimeState: TeamHubRuntimeStateClient;
      memory: MemoryClient;
      modelCall: ModelCall;
      logger: Pick<AgentLogger, "log">;
      /**
       * Whether a Local Computer is online and can serve this Runtime's
       * history now. Maintenance never wakes or waits for a Computer.
       */
      canReadHistory?: (
        computerId: string,
        runtimeType: LocalRuntimeType,
      ) => boolean;
      readonly memoryTurnGuard?: MemoryTurnGuard;
      readonly dream?: AgentMemoryDreamConfig;
      now?: () => number;
    },
  ) {
    this.#dream = new AgentMemoryDreamScheduler(options.dream);
    // Run terminals (recordRun) and compaction starts (wake) arrive through
    // the Context feature ports; no self-managed subscription here.
    this.#timer = setInterval(() => {
      void this.reconcile();
    }, 30_000);
    this.#timer.unref();
  }

  /**
   * Records observed MEMORY.md size/bloat metrics (e.g. on runtime projection
   * or maintenance read) so scheduled daily and over-budget Dream pruning know
   * which Agents hold non-trivial or bloated memory without redundant reads.
   */
  observeMemory(agentId: string, markdown: string): void {
    const metrics = this.#dream.observeMemory(agentId, markdown, this.#now());
    const cfg = this.#dream.config;
    if (
      metrics.isBloated ||
      metrics.duplicateDurableLines > 0 ||
      (metrics.durableLines >= cfg.minReviewLines &&
        metrics.bytes >= cfg.minReviewBytes)
    ) {
      this.#dreamEligible.add(agentId);
    } else {
      this.#dreamEligible.delete(agentId);
    }
  }

  /** Returns the most recent Dream pruning summary recorded for an Agent. */
  lastDreamSummary(agentId: string): DreamRunSummary | undefined {
    return this.#dream.lastSummary(agentId);
  }

  async reconcile(): Promise<void> {
    if (this.#stop.signal.aborted) return;
    try {
      const contexts = await this.options.runtimeState.listContexts(
        undefined,
        this.#stop.signal,
      );
      const inputs = new Map<string, string[]>();
      for (const context of contexts) {
        const positions = inputs.get(context.ref.agent_id) ?? [];
        if (context.ref.kind === "meta" && !context.terminal_reason)
          positions.push(
            `${context.context_key}:${context.next_input_sequence}`,
          );
        inputs.set(context.ref.agent_id, positions);
      }
      const now = this.#now();
      this.#diagnosticsDeferred.prune(inputs, now);
      await Promise.all(
        [...inputs].map(([id, positions]) => {
          const signature = positions.sort().join("\n");
          const settledMatch = this.#settled.get(id) === signature;
          const extractDue = this.#extractionDue(id);
          const consolidateDue = this.#consolidationDue(id);
          const dreamDue = this.#dreamEligible.has(id)
            ? this.#dream.evaluateDue(id, now)
            : { due: false, slot: 0 };
          if (settledMatch && !extractDue && !consolidateDue && !dreamDue.due) {
            return Promise.resolve();
          }
          const trigger: WakeTrigger | undefined =
            dreamDue.due && !extractDue && !consolidateDue
              ? dreamDue.reason
              : undefined;
          return this.#wake(id, signature, trigger);
        }),
      );
    } catch (error) {
      this.#log(error);
    }
  }

  /**
   * Counts one succeeded Meta Run: extraction starts once enough add up, and
   * consolidation waits for the Agent to stay idle after it.
   */
  recordRun(agentId: string): Promise<void> {
    this.#runs.set(agentId, (this.#runs.get(agentId) ?? 0) + 1);
    this.#lastRunAt.set(agentId, this.#now());
    return this.#extractionDue(agentId)
      ? this.#wake(agentId)
      : Promise.resolve();
  }

  /** Extracts and consolidates now, without waiting for Runs or idleness. */
  wake(agentId: string): Promise<void> {
    return this.#wake(agentId, undefined, "compact");
  }

  // A new activation may see a different Runtime, thread or edited memory
  // without an input sequence change. Recheck only on the next maintenance pass.
  onActivation(agentId: string): void {
    this.#exhausted.activate(agentId);
  }

  notifyRuntimeReady(
    computerId: string,
    readyRuntimeTypes?: readonly LocalRuntimeType[],
  ): void {
    if (this.#stop.signal.aborted) return;
    const now = this.#now();
    for (const deferred of this.#diagnosticsDeferred.drainReady(
      computerId,
      readyRuntimeTypes,
      now,
    )) {
      const nextTrigger =
        deferred.mode === "dream"
          ? this.#dreamEligible.has(deferred.agentId)
            ? this.#dream.evaluateDue(deferred.agentId, now).reason
            : undefined
          : deferred.trigger;
      if (deferred.mode === "dream" && nextTrigger === undefined) continue;
      void this.#wake(deferred.agentId, deferred.signature, nextTrigger, {
        bypassBackoff: true,
      });
    }
  }

  /** Manually triggers one Ops-Diff memory consolidation or Dream pass for agentId. */
  tidy(agentId: string): MemoryTidyResult {
    return this.#tidyGate.evaluate({
      agentId,
      aborted: this.#stop.signal.aborted,
      running: this.#running.has(agentId.trim()),
      now: this.#now(),
      onStart: (trimmed) => {
        this.#backoff.delete(trimmed);
        this.#diagnosticsDeferred.delete(trimmed);
        this.#settled.delete(trimmed);
        this.#dream.resetManual(trimmed);
        void this.#wake(trimmed, undefined, "manual");
      },
    });
  }

  #extractionDue(agentId: string): boolean {
    return (this.#runs.get(agentId) ?? 0) >= RUNS_PER_EXTRACTION;
  }

  #consolidationDue(agentId: string): boolean {
    const lastRunAt = this.#lastRunAt.get(agentId);
    return (
      lastRunAt !== undefined &&
      this.#now() - lastRunAt >= IDLE_BEFORE_CONSOLIDATION_MS
    );
  }

  #wake(
    agentId: string,
    signature?: string,
    trigger?: WakeTrigger,
    options?: { readonly bypassBackoff?: boolean },
  ): Promise<void> {
    if (this.#stop.signal.aborted) return Promise.resolve();
    const backoff = this.#backoff.get(agentId);
    if (!options?.bypassBackoff && backoff && backoff.until > this.#now())
      return Promise.resolve();
    const runs = this.#runs.get(agentId) ?? 0;
    const lastRunAt = this.#lastRunAt.get(agentId);
    const mode: PassMode =
      trigger === "daily_schedule" || trigger === "over_budget"
        ? "dream"
        : trigger === "compact" ||
            trigger === "manual" ||
            this.#consolidationDue(agentId)
          ? "consolidate"
          : runs >= RUNS_PER_EXTRACTION
            ? "extract"
            : "resume";
    const running = this.#running.get(agentId);
    if (running) {
      if (
        running.mode === "consolidate" ||
        running.mode === mode ||
        mode === "resume" ||
        (running.mode === "dream" && mode === "dream")
      )
        return running.work;
      // Re-enter after cleanup so overlapping upgrades share one follow-up
      // and still respect shutdown, failure backoff and the latest Run count.
      return running.work.then(() => this.#wake(agentId, signature, trigger));
    }
    const bypassExhausted = trigger === "manual" || trigger === "over_budget";
    if (!bypassExhausted && this.#exhausted.canSkip(agentId, signature))
      return Promise.resolve();
    const work = this.#advance(agentId, mode, trigger, signature)
      .then((settled) => {
        this.#backoff.delete(agentId);
        this.#diagnosticsDeferred.delete(agentId);
        if (settled && signature !== undefined)
          this.#settled.set(agentId, signature);
        else this.#settled.delete(agentId);
        if (settled && mode !== "resume" && mode !== "dream") {
          // Runs that finished during this pass count toward the next one.
          const left = (this.#runs.get(agentId) ?? 0) - runs;
          if (left > 0) this.#runs.set(agentId, left);
          else this.#runs.delete(agentId);
        }
        // History left unread by this pass waits for the next Run, so an
        // offline Computer is not retried every scan.
        if (
          mode === "consolidate" &&
          this.#lastRunAt.get(agentId) === lastRunAt
        )
          this.#lastRunAt.delete(agentId);
      })
      .catch((error) => {
        this.#settled.delete(agentId);
        const diagnosticsPending = isInitialRuntimeDiagnosticsPending(error);
        if (diagnosticsPending) {
          this.#diagnosticsDeferred.record({
            agentId,
            computerId: error.computerId,
            runtimeType: error.runtimeType,
            mode,
            signature,
            trigger,
            recordedAtMs: this.#now(),
          });
        } else {
          this.#diagnosticsDeferred.delete(agentId);
          if (mode === "dream") {
            const tripped = this.#dream.recordFailed(agentId, this.#now());
            if (tripped) {
              this.options.logger.log(
                "warn",
                "agent_memory.dream_circuit_broken",
                {
                  agentId,
                  maxConsecutiveFailures:
                    this.#dream.config.maxConsecutiveFailures,
                },
              );
            }
          }
        }
        const failures = (backoff?.failures ?? 0) + 1;
        this.#backoff.set(agentId, {
          failures,
          until:
            this.#now() +
            Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS),
        });
        this.#log(error, agentId);
      })
      .finally(() => this.#running.delete(agentId));
    this.#running.set(agentId, { mode, work });
    return work;
  }

  async close(): Promise<void> {
    clearInterval(this.#timer);
    this.#stop.abort();
    await Promise.all([...this.#running.values()].map(({ work }) => work));
  }

  /**
   * Resolves true only when every Meta Context was read and nothing is left to
   * do. An extracting pass reads every batch its Contexts held when it began;
   * a consolidating pass then merges the waiting candidates once.
   */
  async #advance(
    agentId: string,
    mode: PassMode,
    trigger: WakeTrigger | undefined,
    signature?: string,
  ): Promise<boolean> {
    const manual = trigger === "manual";
    const scheduledDream =
      trigger === "daily_schedule" || trigger === "over_budget";
    const { stopped, epoch } = this.#exhausted.begin(agentId);
    const { host, runtimeState, memory } = this.options;
    const signal = this.#stop.signal;
    const ghost = await host.getGhost(agentId);
    if (!ghost) {
      // Ghost store maps only HTTP 404 to null (teamhub-ghost-store.ts get catch + isNotFound).
      this.#exhausted.forget(agentId);
      this.#dream.forget(agentId);
      this.#dreamEligible.delete(agentId);
      this.#diagnosticsDeferred.delete(agentId);
      this.#runs.delete(agentId);
      this.#lastRunAt.delete(agentId);
      this.#backoff.delete(agentId);
      this.#settled.delete(agentId);
      this.options.logger.log("info", "agent_memory.settled_config_gone", {
        agentId,
        status: 404,
      });
      return true;
    }
    const runtime = ghost.runtime.placement.runtimeType;
    if (!isSupportedLocalRuntimeType(runtime)) return true;
    const computerId = ghost.runtime.placement.computerId;
    // Both stages run on the Agent's own Computer and Runtime.
    const placement = {
      tenantId: ghost.runtime.placement.tenantId,
      ownerActorId: ghost.runtime.placement.ownerActorId,
      agentId,
      computerId,
      runtimeType: runtime,
      ...(ghost.runtime.model ? { model: ghost.runtime.model } : {}),
    };
    const targetKey = memoryTargetKey(
      computerId,
      runtime,
      placement.model ?? "",
    );
    // Looked up once per pass, and only when a stage is built or run. An
    // offline Computer fails the pass as the model call would, so no stage
    // is sized without the window.
    let resolvedWindow: { readonly value: number | undefined } | undefined;
    const budgetOf = async (): Promise<MemoryBudget> => {
      resolvedWindow ??= {
        value: await this.options.modelCall.contextWindow?.(
          { placement, workloadKind: "agent_memory" },
          signal,
        ),
      };
      const adaptive = this.#adaptiveInputBytes.get(agentId);
      if (adaptive && adaptive.window !== resolvedWindow.value) {
        this.#adaptiveInputBytes.delete(agentId);
      }
      return memoryBudget(
        resolvedWindow.value,
        this.#adaptiveInputBytes.get(agentId)?.bytes,
      );
    };
    let document = await memory.read(agentId, signal);
    this.observeMemory(agentId, document.memory);
    // Candidates found waiting after a restart start their idle period now.
    if (
      !this.#lastRunAt.has(agentId) &&
      Object.values(document.sessions).some((session) => session.raw_memory)
    )
      this.#lastRunAt.set(agentId, this.#now());
    // Reading history is not an execution demand: an offline or sleeping
    // Computer is skipped. Pending stages and consolidation need no Computer.
    const supportsHistory =
      LOCAL_RUNTIME_TRAITS[runtime].supportsDetachedHistory;
    const canRead = () =>
      supportsHistory &&
      (this.options.canReadHistory?.(computerId, runtime) ?? true);
    const readable = canRead();
    if (
      !supportsHistory &&
      !document.pending &&
      !Object.values(document.sessions).some((session) => session.raw_memory)
    ) {
      return true;
    }
    let settled = true;
    let completedStages = 0;
    let hadInvalidRequestShrink = false;
    let shrinkSteps = 0;
    let rebuildStage: "extract" | "consolidate" | undefined;
    let builtInPass = false;
    let lastBuiltExtract: BuiltExtractBatch | undefined;
    let maxRecordsInBatch: number | undefined;
    const relaxAdaptiveCap = (): void => {
      if (completedStages === 0 || hadInvalidRequestShrink) return;
      const adaptive = this.#adaptiveInputBytes.get(agentId);
      if (!adaptive) return;
      const baseInput = memoryBudget(adaptive.window).input;
      const nextBytes = adaptive.bytes * 2;
      if (nextBytes >= baseInput) this.#adaptiveInputBytes.delete(agentId);
      else
        this.#adaptiveInputBytes.set(agentId, {
          bytes: nextBytes,
          window: adaptive.window,
        });
    };
    // The newest record of each Context when this pass first read it. Records
    // written while the pass runs wait for the next one, so a busy
    // conversation cannot keep one pass going.
    const limits = new Map<string, number>();
    for (;;) {
      if (!document.pending) {
        if (mode === "dream") {
          const dreamReason: DreamTriggerReason =
            trigger === "over_budget" ? "over_budget" : "daily_schedule";
          return this.#runDreamPass({
            agentId,
            document,
            reason: dreamReason,
            placement,
            budgetOf,
            resolvedWindowOf: () => resolvedWindow?.value,
            signal,
          });
        }
        // A pending stage always resumes; new work waits until it is due.
        if (mode === "resume" && rebuildStage === undefined) {
          relaxAdaptiveCap();
          return settled;
        }
        if (!readable) settled = false;
        const waiting = Object.entries(document.sessions).filter(
          ([, session]) => session.raw_memory,
        );
        const full =
          waiting.length >= MAX_SESSIONS ||
          waiting.reduce(
            (total, [, session]) => total + bytes(session.raw_memory),
            0,
          ) > MAX_WAITING_CANDIDATE_BYTES;
        let extracting = false;
        const shouldExtract =
          readable &&
          (rebuildStage === "extract" || (rebuildStage === undefined && !full));
        for (const context of shouldExtract
          ? await runtimeState.listContexts(agentId, signal)
          : []) {
          if (context.ref.kind !== "meta" || context.terminal_reason) continue;
          // No input yet means no history to read.
          if (context.next_input_sequence === "0") continue;
          if (
            (await runtimeState.getWorkState(context.context_key, signal))
              .has_pending_work
          ) {
            settled = false;
            continue;
          }
          const ref = decodeExecutionContextKey(context.context_key);
          const page = await host.inspectDebugContextHistory(ref, {
            limit: 200,
            signal,
          });
          // Unreadable history waits for the next due pass.
          if (page.status !== "available") continue;
          if (page.snapshot.tailState !== "clean") {
            settled = false;
            continue;
          }
          const sourceKey = sha256Hex(context.context_key);
          const previous = document.sessions[sourceKey]?.summary;
          const cursorState = document.cursors[sourceKey];
          const through =
            cursorState?.thread_id === page.snapshot.threadId
              ? cursorState.through
              : -1;
          const limit =
            limits.get(context.context_key) ??
            page.records.reduce(
              (newest, record) => Math.max(newest, record.ordinal),
              through,
            );
          limits.set(context.context_key, limit);
          let records: RuntimeHistoryRecord[] = [...page.records];
          let cursor = page.previousCursor;
          // Read backwards only as far as the saved watermark. Batches stay bounded;
          // a long session is consumed over several batches rather than silently skipped.
          while (
            cursor &&
            records.every((record) => record.ordinal > through)
          ) {
            const older = await host.inspectDebugContextHistory(ref, {
              cursor,
              limit: 200,
              signal,
            });
            if (
              older.status !== "available" ||
              older.snapshot.id !== page.snapshot.id
            )
              throw new Error("Memory history changed while reading");
            records = [...older.records, ...records];
            cursor = older.previousCursor;
          }
          // Developer and system messages carry the Agent's configuration.
          records = records
            .filter(
              (record) =>
                record.ordinal > through &&
                record.ordinal <= limit &&
                SOURCE_CATEGORIES.has(record.category) &&
                record.role !== "developer" &&
                record.role !== "system",
            )
            .map((record) => ({
              ...record,
              nativeRecord: clip(
                record.nativeRecord,
              ) as RuntimeHistoryRecord["nativeRecord"],
            }))
            .sort((a, b) => a.ordinal - b.ordinal);
          if (
            !records.some(
              (record) =>
                record.category === "message" ||
                record.category === "tool_result",
            )
          )
            continue;
          // The records share the input with the instructions, schema, and the
          // previous summary.
          const currentBudget = await budgetOf();
          const constrainedExtract = isConstrainedExtractBudget(
            resolvedWindow?.value,
            currentBudget.input,
          );
          const extractOverhead =
            bytes(memoryInstructions("extract")) +
            bytes(JSON.stringify(memoryOutputSchema("extract")));
          const available = Math.max(0, currentBudget.input - extractOverhead);
          const previousCap = constrainedExtract
            ? Math.min(4_000, Math.floor(available / 3))
            : Math.floor(available / 3);
          const clippedPrevious =
            previous === undefined
              ? null
              : clipStringToBytes(previous, previousCap);
          const extractTargetHints = constrainedExtract
            ? {
                target_session_summary_bytes: Math.min(
                  1_200,
                  Math.max(512, Math.floor(currentBudget.input / 24)),
                ),
                target_raw_memory_bytes: Math.min(
                  3_500,
                  Math.max(1_024, Math.floor(currentBudget.input / 10)),
                ),
                target_raw_memory_max_bullets: 12,
              }
            : {};
          const wrapperBytes = bytes(
            JSON.stringify({
              source_context: context.context_key,
              previous: clippedPrevious,
              ...extractTargetHints,
              records: [],
            }),
          );
          const room = Math.min(
            MAX_EXTRACTION_RECORD_BYTES,
            Math.max(0, available - wrapperBytes),
          );
          const batch: RuntimeHistoryRecord[] = [];
          let size = 0;
          for (const record of records) {
            if (
              maxRecordsInBatch !== undefined &&
              batch.length >= maxRecordsInBatch
            )
              break;
            const recordBytes =
              bytes(JSON.stringify(record)) + (batch.length ? 1 : 0);
            if (size + recordBytes > room) break;
            batch.push(record);
            size += recordBytes;
          }
          if (!batch.length) {
            const fitted = fitRecordToBytes(records[0]!, room);
            if (fitted) batch.push(fitted);
          }
          if (!batch.length) {
            const skipped = records[0]!;
            this.options.logger.log(
              "warn",
              "agent_memory.record_skipped_oversized",
              {
                agentId,
                source_key: sourceKey,
                ordinal: skipped.ordinal,
                room_bytes: room,
              },
            );
            document = await memory.commit(
              agentId,
              {
                ...document,
                cursors: {
                  ...document.cursors,
                  [sourceKey]: {
                    thread_id: page.snapshot.threadId,
                    through: skipped.ordinal,
                  },
                },
              },
              signal,
            );
            maxRecordsInBatch = undefined;
            extracting = true;
            break;
          }
          const last = batch.at(-1)!.ordinal;
          const prompt = JSON.stringify({
            source_context: context.context_key,
            previous: clippedPrevious,
            ...extractTargetHints,
            records: batch,
          });
          document = await memory.commit(
            agentId,
            {
              ...document,
              pending: {
                stage: "extract",
                prompt,
                source_key: sourceKey,
                thread_id: page.snapshot.threadId,
                through: last,
              },
            },
            signal,
          );
          builtInPass = true;
          lastBuiltExtract = {
            sourceKey,
            threadId: page.snapshot.threadId,
            firstOrdinal: batch[0]!.ordinal,
            recordCount: batch.length,
          };
          rebuildStage = undefined;
          extracting = true;
          break;
        }
        if (!extracting) {
          // Manual `tidy` with no waiting extractions still runs an ops-only
          // Dream pass when MEMORY.md has durable lines to prune.
          if (
            !waiting.length &&
            manual &&
            completedStages === 0 &&
            document.memory.trim().length > 0 &&
            rebuildStage !== "consolidate"
          ) {
            return this.#runDreamPass({
              agentId,
              document,
              reason: "manual",
              placement,
              budgetOf,
              resolvedWindowOf: () => resolvedWindow?.value,
              signal,
            });
          }
          // Every consolidation clears the candidates it took, so this ends.
          if (
            !waiting.length ||
            (rebuildStage !== "consolidate" && !full && mode !== "consolidate")
          ) {
            relaxAdaptiveCap();
            return settled;
          }
          // Stage-0 deterministic status-line salvage (0 LLM tokens): strip
          // ephemeral work-state lines to monthly journals before building the
          // consolidation prompt so the LLM sees a leaner MEMORY.md.
          document = await runStage0Salvage({
            agentId,
            document,
            memory,
            nowMs: this.#now(),
            signal,
            logger: this.options.logger,
            ...(this.options.memoryTurnGuard
              ? { memoryTurnGuard: this.options.memoryTurnGuard }
              : {}),
          });
          const currentBudget = await budgetOf();
          const memoryLimit = consolidationMemoryLimit(
            currentBudget.memory,
            document.memory,
          );
          const memorySections = memorySectionHeadings(document.memory);
          const consolidateOverhead =
            bytes(memoryInstructions("consolidate")) +
            bytes(JSON.stringify(memoryOutputSchema("consolidate")));
          const sortedWaiting = waiting.sort(
            ([, a], [, b]) => a.updated_revision - b.updated_revision,
          );
          const firstWaiting = sortedWaiting[0];
          const firstExtractionFullBytes = firstWaiting
            ? bytes(
                JSON.stringify({
                  key: firstWaiting[0],
                  context_key: firstWaiting[1].context_key,
                  summary: firstWaiting[1].summary,
                  raw_memory: firstWaiting[1].raw_memory,
                }),
              )
            : 0;
          const firstExtractionEmptyBytes = firstWaiting
            ? bytes(
                JSON.stringify({
                  key: firstWaiting[0],
                  context_key: firstWaiting[1].context_key,
                  summary: "",
                  raw_memory: "",
                }),
              )
            : 0;
          const minExtractionReserveBytes = firstWaiting
            ? Math.min(
                firstExtractionFullBytes,
                Math.max(firstExtractionEmptyBytes + 64, 512),
              )
            : 0;
          const { shell: baseConsolidateShell, size: initialSize } =
            buildConsolidateBaseShell<ConsolidateExtraction>({
              document,
              memorySections,
              memoryLimit,
              consolidateOverhead,
              inputBudget: currentBudget.input,
              minExtractionReserveBytes,
              clipJsonStringToBytes,
            });
          let size = initialSize;
          // Sessions least recently extracted go first. Those that do not fit
          // wait for the next consolidation of this pass. If the oldest session
          // is currently unslicable within this window, retain it untouched and
          // continue checking subsequent sessions so it never starves later ones.
          const extractions: ConsolidateExtraction[] = [];
          const sliceMetaByKey: Record<string, RawMemorySliceMeta> = {};
          for (const [key, session] of sortedWaiting) {
            let extraction: ConsolidateExtraction = {
              key,
              context_key: session.context_key,
              summary: session.summary,
              raw_memory: session.raw_memory,
            };
            const extractionBytes =
              bytes(JSON.stringify(extraction)) + (extractions.length ? 1 : 0);
            if (
              extractions.length &&
              size + extractionBytes > currentBudget.input
            )
              break;
            let clipped = false;
            let sliceMeta: RawMemorySliceMeta = {
              start: 0,
              end: session.raw_memory.length,
              slice_sha256: sha256Hex(session.raw_memory),
            };
            if (
              !extractions.length &&
              size + extractionBytes > currentBudget.input
            ) {
              const fitted = fitExtractionToBytes(
                extraction,
                Math.max(0, currentBudget.input - size),
              );
              if (fitted.unfittable) {
                this.options.logger.log(
                  "warn",
                  "agent_memory.consolidate_budget_insufficient",
                  {
                    agentId,
                    session_id: key,
                    input_budget: currentBudget.input,
                    overhead_bytes: consolidateOverhead,
                    shell_bytes: size,
                    raw_memory_bytes: bytes(session.raw_memory),
                  },
                );
                continue;
              }
              extraction = fitted.extraction;
              clipped = fitted.clipped;
              sliceMeta = fitted.sliceMeta;
              if (fitted.clipped) {
                this.options.logger.log(
                  "warn",
                  "agent_memory.extraction_clipped",
                  {
                    agentId,
                    session_id: key,
                    before_bytes: fitted.beforeBytes,
                    after_bytes: fitted.afterBytes,
                    remaining_bytes: fitted.remainingBytes,
                  },
                );
              }
            }
            extractions.push(extraction);
            if (session.raw_memory.length > 0) {
              sliceMetaByKey[key] = sliceMeta;
            }
            size +=
              bytes(JSON.stringify(extraction)) +
              (extractions.length > 1 ? 1 : 0);
            if (clipped) break;
          }
          if (extractions.length === 0) {
            return false;
          }
          const prompt = JSON.stringify({
            ...baseConsolidateShell,
            extractions,
            ...(Object.keys(sliceMetaByKey).length > 0
              ? { _slice_meta: sliceMetaByKey }
              : {}),
          });
          document = await memory.commit(
            agentId,
            { ...document, pending: { stage: "consolidate", prompt } },
            signal,
          );
          builtInPass = true;
          lastBuiltExtract = undefined;
          rebuildStage = undefined;
        }
      }
      // Each pending stage runs to publication. The persisted pending stage is
      // the checkpoint across restarts and the bounded retry counter.
      for (
        let pending = document.pending;
        pending;
        pending = document.pending
      ) {
        const attempt = pending.attempt ?? 0;
        let output: Record<string, unknown>;
        let consolidated: string;
        let guardedResult: SilentDeleteReconcileResult | undefined;
        let opsResult: ApplyMemoryLineOpsResult | undefined;
        let blockedResurrections: readonly BlockedResurrection[];
        let explicitForgetLines: readonly string[];
        let fallbackUnconsumedBySession:
          | ReadonlyMap<string, string>
          | undefined;
        let fallbackHasUnconsumedCandidates = false;
        const { stage } = pending;
        const previous = document.memory;
        const parsedConsolidatePrompt =
          stage === "consolidate"
            ? parseConsolidatePromptMetadata(pending.prompt)
            : undefined;
        if (stage === "consolidate") {
          const abortedDoc = await abortStaleConsolidateCheckpoint({
            agentId,
            document,
            promptMeta: parsedConsolidatePrompt,
            memory,
            signal,
            logger: this.options.logger,
          });
          if (abortedDoc) {
            document = abortedDoc;
            rebuildStage = "consolidate";
            break;
          }
        }
        if (attempt >= MAX_STAGE_ATTEMPTS) {
          const reason = await checkpointResetReason({
            pending,
            targetKey,
            readable,
            manual,
            scheduledDream,
            host,
            signal,
          });
          if (!reason) {
            if (stopped?.revision !== document.revision)
              this.options.logger.log("info", "agent_memory.stage_exhausted", {
                agentId,
                stage,
                attempt,
              });
            this.#exhausted.record(agentId, {
              epoch,
              signature,
              revision: document.revision,
              ...(!readable && stage === "extract"
                ? { historyRestored: canRead }
                : {}),
            });
            return false;
          }
          const { pending: _dropped, ...rest } = document;
          document = await memory.commit(agentId, rest, signal);
          this.options.logger.log("info", "agent_memory.pending_reset", {
            agentId,
            stage,
            reason,
          });
          rebuildStage = stage;
          break;
        }
        const currentBudget = await budgetOf();
        const memoryLimit =
          stage === "consolidate"
            ? consolidationMemoryLimit(currentBudget.memory, previous)
            : currentBudget.memory;
        const instructions = memoryInstructions(stage);
        const outputSchema = memoryOutputSchema(stage);
        const sendInput =
          stage === "consolidate"
            ? withConsolidateMemoryLimit(pending.prompt, memoryLimit)
            : pending.prompt;
        const sendInputBytes = bytes(sendInput);
        // Drop and rebuild an oversized checkpoint persisted before a tighter
        // budget or model switch through the single stage builder.
        const maxPromptBytes = Math.max(
          0,
          currentBudget.input -
            bytes(instructions) -
            bytes(JSON.stringify(outputSchema)),
        );
        if (
          !builtInPass &&
          sendInputBytes > maxPromptBytes &&
          (stage === "consolidate" || readable)
        ) {
          const { pending: _dropped, ...rest } = document;
          this.options.logger.log("info", "agent_memory.batch_shrunk", {
            agentId,
            stage,
            before_bytes: sendInputBytes,
            target_input_bytes: currentBudget.input,
            reason: "budget",
          });
          document = await memory.commit(agentId, rest, signal);
          rebuildStage = stage;
          break;
        }
        const checked = (
          candidate: Record<string, unknown>,
        ): {
          markdown: string;
          guarded?: SilentDeleteReconcileResult;
          ops?: ApplyMemoryLineOpsResult;
          blocked?: readonly BlockedResurrection[];
          forgottenLines?: readonly string[];
        } => {
          if (stage === "extract") {
            outputText(candidate, "session_summary", 32_000);
            outputText(candidate, "raw_memory", 32_000);
            return { markdown: "" };
          }
          outputText(candidate, "summary", 8_000);
          return verifyConsolidateCandidate({
            previous,
            candidate,
            promptMeta: parsedConsolidatePrompt,
            retiredEntries: document.retired_entries,
            memoryLimit,
            nowMs: this.#now(),
          });
        };
        let lastCandidate: Record<string, unknown> | undefined;
        const sanitizedCache = new WeakMap<object, Record<string, unknown>>();
        const sanitizeOnce = (
          raw: Record<string, unknown>,
        ): Record<string, unknown> => {
          const cached = sanitizedCache.get(raw);
          if (cached) return cached;
          const cleaned = this.#sanitizeStageOutput(agentId, stage, raw);
          sanitizedCache.set(raw, cleaned);
          sanitizedCache.set(cleaned, cleaned);
          return cleaned;
        };
        try {
          ({ output } = await this.options.modelCall.call({
            kind: "agent_memory",
            key: `agent-memory:${agentId}:${stage}`,
            placement,
            workloadKind: "agent_memory",
            instructions,
            input: sendInput,
            schemaName: `memory_${stage}`,
            outputSchema,
            timeoutMs: STAGE_TIMEOUT_MS[stage],
            normalize: sanitizeOnce,
            // The call corrects an output these checks reject, so a stage
            // fails only past its kind's attempts.
            validate: (candidate) => {
              const sanitized = sanitizeOnce(candidate);
              lastCandidate = sanitized;
              try {
                checked(sanitized);
                return undefined;
              } catch (error) {
                if (error instanceof InvalidMemoryOutputError)
                  return error.message;
                throw error;
              }
            },
            signal,
          }));
          output = sanitizeOnce(output);
          const verified = checked(output);
          consolidated = verified.markdown;
          guardedResult = verified.guarded;
          opsResult = verified.ops;
          blockedResurrections = verified.blocked ?? [];
          explicitForgetLines = verified.forgottenLines ?? [];
        } catch (error) {
          let fallback: ReturnType<typeof salvageConservativeConsolidate>;
          if (
            stage === "consolidate" &&
            attempt >= MAX_STAGE_ATTEMPTS - 1 &&
            (error instanceof InvalidMemoryOutputError ||
              (error instanceof ModelCallError &&
                error.kind === "invalid_output"))
          ) {
            try {
              fallback = salvageConservativeConsolidate({
                previous,
                previousSummary: document.summary,
                candidate: lastCandidate,
                promptMeta: parsedConsolidatePrompt,
                retiredEntries: document.retired_entries,
                memoryLimit,
                nowMs: this.#now(),
              });
            } catch (fallbackError) {
              this.options.logger.log(
                "warn",
                "agent_memory.consolidate_conservative_fallback_failed",
                {
                  agentId,
                  error:
                    fallbackError instanceof Error
                      ? fallbackError.message
                      : String(fallbackError),
                },
              );
              fallback = undefined;
            }
          }
          if (fallback) {
            this.options.logger.log(
              "warn",
              "agent_memory.consolidate_conservative_fallback",
              {
                agentId,
                strategy: fallback.strategy,
                restoredCount: fallback.restoredCount,
                droppedOpsCount: fallback.droppedOpsCount,
                droppedDestructiveEditsCount:
                  fallback.droppedDestructiveEditsCount,
                addedLinesCount: fallback.addedLinesCount,
              },
            );
            output = { summary: fallback.summary, edits: [], ops: [] };
            consolidated = fallback.markdown;
            guardedResult = fallback.guarded;
            opsResult = undefined;
            blockedResurrections = fallback.blocked;
            explicitForgetLines = [];
            fallbackUnconsumedBySession = fallback.unconsumedBySession;
            fallbackHasUnconsumedCandidates = fallback.hasUnconsumedCandidates;
          } else {
            if (
              error instanceof ModelCallError &&
              error.kind === "invalid_request"
            ) {
              const promptBytes = sendInputBytes;
              const totalSentBytes =
                bytes(instructions) +
                bytes(JSON.stringify(outputSchema)) +
                promptBytes;
              const currentCap = currentBudget.input;
              const nextCap = Math.max(
                MIN_ADAPTIVE_INPUT_BYTES,
                Math.min(
                  currentCap - 1,
                  Math.floor(Math.min(currentCap, totalSentBytes) / 2),
                ),
              );
              const canRebuild = stage === "consolidate" || readable;
              hadInvalidRequestShrink = true;
              if (canRebuild && nextCap < currentCap) {
                this.#adaptiveInputBytes.set(agentId, {
                  bytes: nextCap,
                  window: resolvedWindow?.value,
                });
                const { pending: _dropped, ...rest } = document;
                this.options.logger.log("warn", "agent_memory.batch_shrunk", {
                  agentId,
                  stage,
                  before_bytes: promptBytes,
                  target_input_bytes: nextCap,
                  reason: error.kind,
                });
                document = await memory.commit(agentId, rest, signal);
                builtInPass = false;
                lastBuiltExtract = undefined;
                if (shrinkSteps < MAX_SHRINK_STEPS_PER_PASS) {
                  shrinkSteps += 1;
                  rebuildStage = stage;
                  break;
                }
                throw error;
              }
              if (
                canRebuild &&
                stage === "extract" &&
                lastBuiltExtract &&
                lastBuiltExtract.recordCount > 1 &&
                shrinkSteps < MAX_SHRINK_STEPS_PER_PASS
              ) {
                shrinkSteps += 1;
                maxRecordsInBatch = Math.max(
                  1,
                  Math.floor(lastBuiltExtract.recordCount / 2),
                );
                const { pending: _dropped, ...rest } = document;
                this.options.logger.log("warn", "agent_memory.batch_shrunk", {
                  agentId,
                  stage,
                  before_bytes: promptBytes,
                  target_input_bytes: currentCap,
                  reason: error.kind,
                });
                document = await memory.commit(agentId, rest, signal);
                builtInPass = false;
                lastBuiltExtract = undefined;
                rebuildStage = "extract";
                break;
              }
              if (
                canRebuild &&
                !builtInPass &&
                shrinkSteps < MAX_SHRINK_STEPS_PER_PASS
              ) {
                shrinkSteps += 1;
                this.#adaptiveInputBytes.set(agentId, {
                  bytes: nextCap,
                  window: resolvedWindow?.value,
                });
                const { pending: _dropped, ...rest } = document;
                document = await memory.commit(agentId, rest, signal);
                rebuildStage = stage;
                break;
              }
              if (
                stage === "extract" &&
                lastBuiltExtract &&
                lastBuiltExtract.recordCount === 1
              ) {
                const { pending: _dropped, ...rest } = document;
                this.options.logger.log(
                  "warn",
                  "agent_memory.record_skipped_oversized",
                  {
                    agentId,
                    source_key: lastBuiltExtract.sourceKey,
                    ordinal: lastBuiltExtract.firstOrdinal,
                    prompt_bytes: promptBytes,
                  },
                );
                document = await memory.commit(
                  agentId,
                  {
                    ...rest,
                    cursors: {
                      ...document.cursors,
                      [lastBuiltExtract.sourceKey]: {
                        thread_id: lastBuiltExtract.threadId,
                        through: lastBuiltExtract.firstOrdinal,
                      },
                    },
                  },
                  signal,
                );
                builtInPass = false;
                lastBuiltExtract = undefined;
                maxRecordsInBatch = undefined;
                rebuildStage = "extract";
                break;
              }
            } else if (
              !(error instanceof InvalidMemoryOutputError) &&
              !(
                error instanceof ModelCallError &&
                (error.kind === "invalid_output" ||
                  error.kind === "timed_out" ||
                  error.kind === "output_limited")
              )
            )
              throw error;
            await memory.commit(
              agentId,
              {
                ...document,
                pending: {
                  ...pending,
                  attempt: attempt + 1,
                  target: targetKey,
                },
              },
              signal,
            );
            throw error;
          }
        }
        shrinkSteps = 0;
        builtInPass = false;
        lastBuiltExtract = undefined;
        maxRecordsInBatch = undefined;
        completedStages += 1;
        const { pending: _, ...published } = document;
        if (pending.stage === "extract") {
          const { source_key: key, thread_id, through } = pending;
          if (
            key === undefined ||
            thread_id === undefined ||
            through === undefined
          )
            throw new Error("Memory extraction checkpoint names no source");
          const source = JSON.parse(pending.prompt) as {
            source_context: string;
          };
          const waiting = document.sessions[key]?.raw_memory ?? "";
          const rawSummary = outputText(output, "session_summary", 32_000);
          const rawFound = outputText(output, "raw_memory", 32_000);
          const constrainedExtract = isConstrainedExtractBudget(
            resolvedWindow?.value,
            currentBudget.input,
          );
          const approachesConsolidationBudget =
            bytes(waiting) + bytes(rawFound) >
            Math.floor(currentBudget.input / 2);
          let nextSummary = rawSummary;
          let found = rawFound;
          if (constrainedExtract || approachesConsolidationBudget) {
            const purified = purifyExtractedMemory(rawSummary, rawFound, {
              existingWaiting: waiting,
              ...(constrainedExtract
                ? {
                    maxSessionSummaryBytes: Math.min(
                      3_000,
                      Math.max(1_024, Math.floor(currentBudget.input / 12)),
                    ),
                    maxRawMemoryBytes: Math.min(
                      6_000,
                      Math.max(2_048, Math.floor(currentBudget.input / 6)),
                    ),
                  }
                : {}),
            });
            if (
              purified.dedupedLines > 0 ||
              purified.droppedEphemeralLines > 0 ||
              purified.cappedToBudget
            ) {
              this.options.logger.log("info", "agent_memory.extract_purified", {
                agentId,
                source_key: key,
                raw_before_bytes: purified.rawBeforeBytes,
                raw_after_bytes: purified.rawAfterBytes,
                summary_before_bytes: purified.summaryBeforeBytes,
                summary_after_bytes: purified.summaryAfterBytes,
                deduped_lines: purified.dedupedLines,
                dropped_ephemeral_lines: purified.droppedEphemeralLines,
                capped_to_budget: purified.cappedToBudget,
              });
            }
            if (purified.unrepresentable) {
              // Never silently discard an unrepresentable extraction and
              // advance the cursor; keep rawFound intact for consolidation.
              this.options.logger.log(
                "warn",
                "agent_memory.extract_budget_unrepresentable",
                {
                  agentId,
                  source_key: key,
                  raw_before_bytes: purified.rawBeforeBytes,
                },
              );
            } else {
              nextSummary = purified.sessionSummary;
              found = purified.rawMemory;
            }
          }
          const sessions = { ...document.sessions };
          sessions[key] = {
            context_key: source.source_context,
            thread_id,
            through,
            summary: nextSummary,
            // Candidates wait here until the next consolidation merges them.
            raw_memory:
              waiting && found ? `${waiting}\n\n${found}` : waiting || found,
            updated_revision: document.revision + 1,
          };
          // A session whose candidates still wait is never evicted.
          const oldest = Object.keys(sessions)
            .filter((other) => other === key || !sessions[other]!.raw_memory)
            .sort(
              (a, b) =>
                sessions[a]!.updated_revision - sessions[b]!.updated_revision,
            );
          for (const evicted of oldest.slice(
            0,
            Math.max(0, Object.keys(sessions).length - MAX_SESSIONS),
          ))
            delete sessions[evicted];
          document = await memory.commit(
            agentId,
            {
              ...published,
              sessions,
              cursors: { ...document.cursors, [key]: { thread_id, through } },
            },
            signal,
          );
          continue;
        }
        const { extractions, _slice_meta: sliceMetaByKey } = JSON.parse(
          pending.prompt,
        ) as {
          extractions: readonly { key: string; raw_memory?: string }[];
          _slice_meta?: Record<string, RawMemorySliceMeta>;
        };
        const sessions = { ...document.sessions };
        for (const { key, raw_memory: sent } of extractions) {
          const session = sessions[key];
          if (!session || !session.raw_memory) continue;
          const waiting = session.raw_memory;
          if (typeof sent !== "string" || sent.length === 0) {
            // Never clear waiting candidates when an empty raw_memory slice was sent.
            continue;
          }
          const sliceMeta = sliceMetaByKey?.[key];
          const { matched, rawTail, syntheticFenceTail, midLineSplit } =
            extractUnsentWaitingSlice(waiting, sent, sliceMeta);
          if (!matched) {
            // Conservative guard: never wipe waiting text if sent slice cannot be aligned.
            continue;
          }
          const activeSection = sliceMeta?.active_section;
          const tailNeedsSectionPrefix = (tail: string): boolean => {
            if (!activeSection || midLineSplit) return false;
            const trimmed = stripLeadingNewlines(tail);
            return (
              trimmed.length > 0 &&
              !SLICE_SECTION_HEADING.test(trimmed.split("\n", 1)[0] ?? "")
            );
          };
          const unconsumed = fallbackUnconsumedBySession?.get(key) ?? "";
          let remaining: string;
          if (!unconsumed) {
            const baseTail =
              syntheticFenceTail || midLineSplit
                ? rawTail
                : stripLeadingNewlines(rawTail);
            remaining = tailNeedsSectionPrefix(baseTail)
              ? `## ${activeSection}\n${baseTail}`
              : baseTail;
          } else if (!rawTail) {
            remaining = unconsumed;
          } else if (!syntheticFenceTail && unconsumed === sent) {
            // Nothing from the sent slice was consumed -> keep verbatim original waiting text.
            remaining = waiting;
          } else if (midLineSplit) {
            const lastNlInSent = sent.lastIndexOf("\n");
            const lastLineOfSent =
              lastNlInSent >= 0 ? sent.slice(lastNlInSent + 1) : sent;
            // Rejoin a mid-line split without inserting a phantom newline when
            // the unconsumed tail ends with the exact split line prefix.
            remaining =
              lastLineOfSent.length > 0 && unconsumed.endsWith(lastLineOfSent)
                ? `${unconsumed}${rawTail}`
                : `${unconsumed}\n${rawTail}`;
          } else if (
            tailNeedsSectionPrefix(rawTail) &&
            trailingActiveSectionHeading(unconsumed) !== activeSection
          ) {
            remaining = `${unconsumed}\n## ${activeSection}\n${stripLeadingNewlines(rawTail)}`;
          } else if (
            !syntheticFenceTail &&
            (rawTail.startsWith("\n") || rawTail.startsWith("\r\n"))
          ) {
            // Preserve the exact original newline separator and leading indentation of rawTail.
            remaining = `${unconsumed}${rawTail}`;
          } else {
            remaining = `${unconsumed}\n${rawTail}`;
          }
          sessions[key] = { ...session, raw_memory: remaining };
        }
        if (guardedResult?.restored) {
          this.options.logger.log(
            "warn",
            "agent_memory.silent_delete_restored",
            {
              agentId,
              restoredCount: guardedResult.restoredEntries.length,
              restoredHeadings: guardedResult.restoredHeadings,
            },
          );
        }
        if (blockedResurrections.length > 0) {
          this.options.logger.log(
            "info",
            "agent_memory.anti_resurrection_blocked",
            { agentId, blockedCount: blockedResurrections.length },
          );
        }
        const commitExtras = buildConsolidateCommitExtras({
          existingRetired: document.retired_entries,
          opsResult,
          explicitForgetLines,
          nowMs: this.#now(),
        });
        document = await memory.commit(
          agentId,
          {
            ...published,
            sessions,
            summary: outputText(output, "summary", 8_000),
            memory: consolidated,
            ...commitExtras,
          },
          signal,
        );
        this.observeMemory(agentId, document.memory);
        this.options.memoryTurnGuard?.captureBaseline(agentId, document.memory);
        if (document.retired_entries) {
          this.options.memoryTurnGuard?.captureRetiredEntries(
            agentId,
            document.retired_entries,
          );
        }
        if (fallbackHasUnconsumedCandidates) {
          return false;
        }
      }
    }
  }

  /**
   * Runs one Orca-inspired Dream pruning pass on `document.memory`:
   * 1. Busy guard: scheduled passes skip while any Meta Context has active work.
   * 2. Stage-0 deterministic pre-prune (0 LLM tokens): exact deduplication and
   *    ephemeral work-state salvage to monthly journals.
   * 3. Ops-only Dream LLM pass (`edits: []`, compact line-hash `ops`), with
   *    monotonic non-growth verification and adaptive context-overflow shrink.
   */
  async #runDreamPass(params: {
    readonly agentId: string;
    readonly document: Awaited<ReturnType<MemoryClient["read"]>>;
    readonly reason: DreamTriggerReason;
    readonly placement: {
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly agentId: string;
      readonly computerId: string;
      readonly runtimeType: LocalRuntimeType;
      readonly model?: string;
    };
    readonly budgetOf: () => Promise<MemoryBudget>;
    readonly resolvedWindowOf: () => number | undefined;
    readonly signal: AbortSignal;
  }): Promise<boolean> {
    const { agentId, reason, placement, budgetOf, resolvedWindowOf, signal } =
      params;
    const { runtimeState, memory, logger } = this.options;
    let document = params.document;
    const now = this.#now();
    const slot = dreamSlotAt(now, this.#dream.config.at);

    // Orca busy-guard: scheduled background Dreams never compete with active foreground chats.
    if (reason !== "manual") {
      const contexts = await runtimeState.listContexts(agentId, signal);
      for (const context of contexts) {
        if (context.ref.kind !== "meta" || context.terminal_reason) continue;
        if (
          (await runtimeState.getWorkState(context.context_key, signal))
            .has_pending_work
        ) {
          return false;
        }
      }
    }

    const previousBloatAttemptAt = this.#dream.recordAttempt(
      agentId,
      reason,
      now,
    );
    const beforeMetrics = inspectMemoryMetrics(
      document.memory,
      this.#dream.config,
    );

    // Stage-0 deterministic pre-prune (0 LLM tokens).
    const stage0 = await runStage0SalvageWithStats({
      agentId,
      document,
      memory,
      nowMs: now,
      signal,
      logger,
      ...(this.options.memoryTurnGuard
        ? { memoryTurnGuard: this.options.memoryTurnGuard }
        : {}),
    });
    document = stage0.document;
    this.observeMemory(agentId, document.memory);
    const afterStage0Metrics = inspectMemoryMetrics(
      document.memory,
      this.#dream.config,
    );

    if (
      !this.#dream.shouldInvokeDreamModel({
        agentId,
        reason,
        revision: document.revision,
        metrics: afterStage0Metrics,
        nowMs: this.#now(),
      })
    ) {
      if (stage0.salvagedCount > 0 || stage0.dedupedCount > 0) {
        const summary: DreamRunSummary = {
          at: this.#now(),
          slot,
          reason,
          beforeBytes: beforeMetrics.bytes,
          afterBytes: afterStage0Metrics.bytes,
          beforeLines: beforeMetrics.totalLines,
          afterLines: afterStage0Metrics.totalLines,
          dedupedCount: stage0.dedupedCount,
          salvagedCount: stage0.salvagedCount,
          mergedOrRetiredCount: 0,
          demotedCount: 0,
          outboundJournalCount: stage0.outboundJournalCount,
          newlyRetiredCount: stage0.newlyRetiredCount,
          outboundRetiredCount: stage0.outboundRetiredCount,
        };
        this.#dream.recordSucceeded(
          agentId,
          document.revision,
          summary,
          document.memory,
          { llmInvoked: false },
        );
        logger.log("info", "agent_memory.dream_completed", {
          agentId,
          reason,
          llmInvoked: false,
          beforeBytes: summary.beforeBytes,
          afterBytes: summary.afterBytes,
          beforeLines: summary.beforeLines,
          afterLines: summary.afterLines,
          bytesSaved: Math.max(0, summary.beforeBytes - summary.afterBytes),
          dedupedCount: summary.dedupedCount,
          salvagedCount: summary.salvagedCount,
          mergedOrRetiredCount: 0,
          demotedCount: 0,
          outboundJournalCount: summary.outboundJournalCount,
          newlyRetiredCount: summary.newlyRetiredCount,
          outboundRetiredCount: summary.outboundRetiredCount,
        });
      } else {
        if (
          reason === "daily_schedule" &&
          afterStage0Metrics.durableLines > 0
        ) {
          this.#dream.restoreBloatAttemptAt(agentId, previousBloatAttemptAt);
        }
        this.#dream.recordChecked(agentId, slot, document.revision);
      }
      return true;
    }

    const instructions = memoryDreamInstructions();
    const outputSchema = memoryOutputSchema("consolidate");
    const dreamOverhead =
      bytes(instructions) + bytes(JSON.stringify(outputSchema));

    let shrinkSteps = 0;
    for (;;) {
      const currentBudget = await budgetOf();
      const shell = buildDreamShell({
        document,
        targetBytes: this.#dream.config.targetIndexBytes,
        targetLines: this.#dream.config.targetIndexLines,
        hardLines: this.#dream.config.bloatLinesThreshold,
        dreamOverhead,
        inputBudget: currentBudget.input,
        clipJsonStringToBytes,
      });
      if (!shell) {
        this.#dream.recordChecked(agentId, slot, document.revision);
        return true;
      }
      const sendInput = JSON.stringify(shell);
      const checked = (candidate: Record<string, unknown>) => {
        outputText(candidate, "summary", 8_000);
        return verifyDreamCandidate({
          previous: document.memory,
          candidate,
          expectedMemorySha256: shell.base_memory_sha256,
          retiredEntries: document.retired_entries,
          nowMs: this.#now(),
        });
      };
      let output: Record<string, unknown>;
      let lastProtectedRejection:
        | {
            readonly raw: Record<string, unknown>;
            readonly sanitized: Record<string, unknown>;
            readonly error: ProtectedRuleViolationError;
          }
        | undefined;
      let salvagedDream:
        | ReturnType<typeof salvageDreamProtectedOps>
        | undefined;
      const dreamSanitizedCache = new WeakMap<
        object,
        Record<string, unknown>
      >();
      const dreamRawBySanitized = new WeakMap<
        object,
        Record<string, unknown>
      >();
      const sanitizeDreamOnce = (
        raw: Record<string, unknown>,
      ): Record<string, unknown> => {
        const cached = dreamSanitizedCache.get(raw);
        if (cached) return cached;
        // Every new attempt entering `normalize` invalidates any prior
        // attempt's protected-rule candidate so a later schema/parse failure
        // can never silently commit an earlier attempt.
        lastProtectedRejection = undefined;
        const cleaned = this.#sanitizeStageOutput(agentId, "dream", raw);
        dreamSanitizedCache.set(raw, cleaned);
        dreamSanitizedCache.set(cleaned, cleaned);
        dreamRawBySanitized.set(cleaned, raw);
        return cleaned;
      };
      try {
        ({ output } = await this.options.modelCall.call({
          kind: "agent_memory",
          key: `agent-memory:${agentId}:dream`,
          placement,
          workloadKind: "agent_memory",
          instructions,
          input: sendInput,
          schemaName: "memory_consolidate",
          outputSchema,
          timeoutMs: STAGE_TIMEOUT_MS.consolidate,
          normalize: sanitizeDreamOnce,
          validate: (candidate) => {
            const sanitized = sanitizeDreamOnce(candidate);
            lastProtectedRejection = undefined;
            try {
              checked(sanitized);
              return undefined;
            } catch (error) {
              if (error instanceof ProtectedRuleViolationError) {
                lastProtectedRejection = {
                  raw: dreamRawBySanitized.get(sanitized) ?? candidate,
                  sanitized,
                  error,
                };
                return error.message;
              }
              if (error instanceof InvalidMemoryOutputError) {
                return error.message;
              }
              throw error;
            }
          },
          signal,
        }));
        output = sanitizeDreamOnce(output);
      } catch (error) {
        if (isInitialRuntimeDiagnosticsPending(error)) {
          if (shrinkSteps === 0) {
            this.#dream.restoreBloatAttemptAt(agentId, previousBloatAttemptAt);
            throw error;
          }
          throw clearInitialRuntimeDiagnosticsPending(error);
        }
        if (
          error instanceof ModelCallError &&
          error.kind === "invalid_request" &&
          shrinkSteps < MAX_SHRINK_STEPS_PER_PASS
        ) {
          const totalSentBytes = dreamOverhead + bytes(sendInput);
          const currentCap = currentBudget.input;
          const nextCap = Math.max(
            MIN_ADAPTIVE_INPUT_BYTES,
            Math.min(
              currentCap - 1,
              Math.floor(Math.min(currentCap, totalSentBytes) / 2),
            ),
          );
          if (nextCap < currentCap) {
            this.#adaptiveInputBytes.set(agentId, {
              bytes: nextCap,
              window: resolvedWindowOf(),
            });
            shrinkSteps += 1;
            logger.log("warn", "agent_memory.batch_shrunk", {
              agentId,
              stage: "dream",
              before_bytes: bytes(sendInput),
              target_input_bytes: nextCap,
              reason: error.kind,
            });
            continue;
          }
        }
        const finalAttemptEligibleForProtectedSalvage =
          isEligibleFinalProtectedRejection(
            error,
            lastProtectedRejection,
            outputSchema,
          );
        if (finalAttemptEligibleForProtectedSalvage && lastProtectedRejection) {
          salvagedDream = salvageDreamProtectedOps({
            previous: document.memory,
            candidate: lastProtectedRejection.sanitized,
            expectedMemorySha256: shell.base_memory_sha256,
            retiredEntries: document.retired_entries,
            nowMs: this.#now(),
          });
        }
        if (!salvagedDream || !lastProtectedRejection) {
          throw error;
        }
        output = lastProtectedRejection.sanitized;
        const skippedRefs = [
          ...new Set(
            salvagedDream.ops.skippedProtectedOps.flatMap((item) => item.refs),
          ),
        ];
        const skippedKinds = [
          ...new Set(
            salvagedDream.ops.skippedProtectedOps.flatMap((item) => item.kinds),
          ),
        ];
        logger.log("info", "agent_memory.dream_protected_ops_skipped", {
          agentId,
          reason,
          skippedCount: salvagedDream.ops.skippedProtectedOps.length,
          skippedOpsCount: salvagedDream.ops.skippedProtectedOps.length,
          skippedRefCount: skippedRefs.length,
          skippedKinds,
          skippedRefs,
          survivingOpsCount: salvagedDream.ops.appliedOpsCount,
        });
      }

      const verified = salvagedDream ?? checked(output);
      if (verified.blocked.length > 0) {
        logger.log("info", "agent_memory.anti_resurrection_blocked", {
          agentId,
          blockedCount: verified.blocked.length,
        });
      }
      const skippedProtectedOpsCount = verified.ops.skippedProtectedOps.length;
      const nextSummary = outputText(output, "summary", 8_000);
      const opsChanged =
        verified.ops.mergeAndRetireCount > 0 || verified.ops.demoteCount > 0;
      const summaryChanged =
        nextSummary.trim().length > 0 && nextSummary !== document.summary;

      let dreamOutboundJournalCount = 0;
      let dreamNewlyRetiredCount = 0;
      let dreamOutboundRetiredCount = 0;
      if (opsChanged || summaryChanged) {
        const { pending: _dropped, ...published } = document;
        const sidecars = buildCommitSidecarsWithStats({
          existingRetired: document.retired_entries,
          opsResult: verified.ops,
          explicitForgetLines: [],
          nowMs: this.#now(),
        });
        dreamOutboundJournalCount = sidecars.outboundJournalCount;
        dreamNewlyRetiredCount = sidecars.newlyRetiredCount;
        dreamOutboundRetiredCount = sidecars.outboundRetiredCount;
        document = await memory.commit(
          agentId,
          {
            ...published,
            summary:
              nextSummary.trim().length > 0 ? nextSummary : document.summary,
            memory: verified.markdown,
            ...sidecars.extras,
          },
          signal,
        );
        this.options.memoryTurnGuard?.captureBaseline(agentId, document.memory);
        if (document.retired_entries) {
          this.options.memoryTurnGuard?.captureRetiredEntries(
            agentId,
            document.retired_entries,
          );
        }
      }

      const afterMetrics = inspectMemoryMetrics(
        document.memory,
        this.#dream.config,
      );
      const summary: DreamRunSummary = {
        at: this.#now(),
        slot,
        reason,
        beforeBytes: beforeMetrics.bytes,
        afterBytes: afterMetrics.bytes,
        beforeLines: beforeMetrics.totalLines,
        afterLines: afterMetrics.totalLines,
        dedupedCount: stage0.dedupedCount,
        salvagedCount: stage0.salvagedCount,
        mergedOrRetiredCount: verified.ops.mergeAndRetireCount,
        demotedCount: verified.ops.demoteCount,
        outboundJournalCount:
          stage0.outboundJournalCount + dreamOutboundJournalCount,
        newlyRetiredCount: stage0.newlyRetiredCount + dreamNewlyRetiredCount,
        outboundRetiredCount:
          stage0.outboundRetiredCount + dreamOutboundRetiredCount,
        ...(skippedProtectedOpsCount > 0 ? { skippedProtectedOpsCount } : {}),
      };
      this.#dream.recordSucceeded(
        agentId,
        document.revision,
        summary,
        document.memory,
        { llmInvoked: true },
      );
      this.observeMemory(agentId, document.memory);
      logger.log("info", "agent_memory.dream_completed", {
        agentId,
        reason,
        llmInvoked: true,
        beforeBytes: summary.beforeBytes,
        afterBytes: summary.afterBytes,
        beforeLines: summary.beforeLines,
        afterLines: summary.afterLines,
        bytesSaved: Math.max(0, summary.beforeBytes - summary.afterBytes),
        dedupedCount: summary.dedupedCount,
        salvagedCount: summary.salvagedCount,
        mergedOrRetiredCount: summary.mergedOrRetiredCount,
        demotedCount: summary.demotedCount,
        outboundJournalCount: summary.outboundJournalCount,
        newlyRetiredCount: summary.newlyRetiredCount,
        outboundRetiredCount: summary.outboundRetiredCount,
        skippedProtectedOpsCount,
      });
      return true;
    }
  }

  #sanitizeStageOutput(
    agentId: string,
    stage: "extract" | "consolidate" | "dream",
    raw: Record<string, unknown>,
  ): Record<string, unknown> {
    const sanitized = sanitizeStructuredOutput(raw, {
      shouldSanitize: ({ fieldPath, parent }) => {
        if (stage === "extract") {
          return fieldPath === "session_summary" || fieldPath === "raw_memory";
        }
        if (fieldPath === "summary") return true;
        if (
          stage === "consolidate" &&
          /^edits\[\d+\]\.content$/u.test(fieldPath) &&
          (parent?.op === "add" || parent?.op === "replace")
        ) {
          return true;
        }
        if (
          /^ops\[\d+\]\.merged_text$/u.test(fieldPath) &&
          parent?.op === "merge"
        ) {
          return true;
        }
        return false;
      },
    });
    if (sanitized.strippedCount > 0) {
      this.options.logger.log("warn", "agent_memory.tool_call_leak_sanitized", {
        agentId,
        stage,
        strippedCount: sanitized.strippedCount,
        removedBytes: sanitized.removedBytes,
        affectedFields: sanitized.affectedFields,
        matchedTags: sanitized.matchedTags,
        matchedTagCounts: sanitized.matchedTagCounts,
      });
    }
    return sanitized.value;
  }

  #now(): number {
    return this.options.now?.() ?? Date.now();
  }

  #log(error: unknown, agentId?: string): void {
    if (this.#stop.signal.aborted) return;
    const standby =
      error instanceof ModelCallError && error.kind === "local_model_standby";
    const diagnosticsPending = isInitialRuntimeDiagnosticsPending(error);
    this.options.logger.log(
      standby || diagnosticsPending ? "info" : "warn",
      standby
        ? "agent_memory.reconcile_deferred_standby"
        : diagnosticsPending
          ? "agent_memory.reconcile_deferred_diagnostics_pending"
          : "agent_memory.reconcile_failed",
      { agentId, error },
    );
  }
}

function tryParseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function unfenceCandidateText(text: string): string {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/iu.exec(text);
  return fenced?.[1] ?? text.trim();
}

function extractBalancedJsonRecord(
  text: string,
): Record<string, unknown> | undefined {
  let start = text.indexOf("{");
  while (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    if (closedAt < 0) return undefined;
    const parsed = tryParseJsonRecord(text.slice(start, closedAt + 1));
    if (parsed !== undefined) return parsed;
    start = text.indexOf("{", closedAt + 1);
  }
  return undefined;
}

/**
 * Parses the raw structured candidate object from a final-attempt
 * `ModelCallError.output` using the same extraction rules as `runtime-model-call`
 * so Dream salvage eligibility compares structured candidate identity rather
 * than matching error message prose.
 */
function parseStructuredCandidateRecord(
  raw: string,
): Record<string, unknown> | undefined {
  const direct = tryParseJsonRecord(raw);
  if (direct !== undefined) return direct;
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/giu, "").trim();
  if (/<think\b/iu.test(cleaned)) return undefined;
  if (cleaned !== raw) {
    const afterThink = tryParseJsonRecord(unfenceCandidateText(cleaned));
    if (afterThink !== undefined) return afterThink;
  }
  if (cleaned.startsWith("{")) return undefined;
  for (const match of cleaned.matchAll(
    /```(?:json)?\s*\n([\s\S]*?)\n\s*```/giu,
  )) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    const parsed = tryParseJsonRecord(inner);
    if (parsed !== undefined) return parsed;
  }
  return extractBalancedJsonRecord(cleaned);
}

function isEligibleFinalProtectedRejection(
  error: unknown,
  rejection:
    | {
        readonly raw: Record<string, unknown>;
        readonly sanitized: Record<string, unknown>;
        readonly error: ProtectedRuleViolationError;
      }
    | undefined,
  outputSchema: Readonly<Record<string, unknown>>,
): boolean {
  if (!rejection) return false;
  if (!(rejection.error instanceof ProtectedRuleViolationError)) return false;
  if (schemaProblem(outputSchema, rejection.sanitized) !== undefined) {
    return false;
  }
  if (error instanceof ProtectedRuleViolationError) return true;
  if (!(error instanceof ModelCallError) || error.kind !== "invalid_output") {
    return false;
  }
  if (error.output !== undefined) {
    const finalRaw = parseStructuredCandidateRecord(error.output);
    return finalRaw !== undefined && isDeepStrictEqual(finalRaw, rejection.raw);
  }
  return true;
}
