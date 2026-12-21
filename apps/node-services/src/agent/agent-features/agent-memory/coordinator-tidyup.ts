import { isRecord } from "@linger/service-kit";
import { sha256Hex } from "@linger/service-kit/node";
import {
  nextFenceState,
  normalizeMemoryLine,
  reconcileSilentMemoryDeletions,
  type ExplicitForgetOptions,
  type MemoryTurnGuard,
  type ScopedForgottenLine,
  type SilentDeleteReconcileResult,
} from "./guardrail.js";
import {
  applyMemoryEdits,
  extractExplicitForgetsFromEdits,
  InvalidMemoryOutputError,
  memorySectionHeadings,
} from "./sections.js";
import {
  activeRetiredEntries,
  applyMemoryLineOps,
  buildBoundedAnnotatedMemory,
  filterResurrectedMemoryLines,
  isEphemeralStatusLine,
  makeRetiredMemoryEntry,
  salvageEphemeralStatusLines,
  type ApplyMemoryLineOpsResult,
  type BlockedResurrection,
  type RetiredMemoryEntry,
} from "./tidyup.js";
import { inspectMemoryMetrics } from "./dream-schedule.js";

/**
 * Normalizes a consolidation input so `max_memory_bytes` sits at the end with
 * the current enforced limit, covering both legacy checkpoints persisted
 * without the field and resumed checkpoints after a budget change.
 */
export function withConsolidateMemoryLimit(
  prompt: string,
  memoryLimit: number,
): string {
  try {
    const parsed: unknown = JSON.parse(prompt);
    if (isRecord(parsed)) {
      const { max_memory_bytes: _previous, ...rest } = parsed;
      return JSON.stringify({ ...rest, max_memory_bytes: memoryLimit });
    }
  } catch {
    // Non-JSON legacy checkpoint: leave untouched.
  }
  return prompt;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

const MEMORY_SECTION_HEADING = /^## +(.*\S)\s*$/u;
const MEMORY_OMITTED_MARKER =
  "[earlier memory sections omitted to fit context budget]\n\n";

interface PreviousMemory {
  readonly summary: string;
  readonly memory: string;
}

function clipMemoryToJsonBytes(
  memory: string,
  maxJsonBytes: number,
  clipJsonStringToBytes: (value: string, limit: number) => string,
): string {
  if (maxJsonBytes <= 2) return "";
  if (utf8Bytes(JSON.stringify(memory)) <= maxJsonBytes) return memory;
  const sections: string[][] = [];
  let fence: string | undefined;
  for (const line of memory.split("\n")) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    const isHeading =
      !state.fence && !state.isFenceLine && MEMORY_SECTION_HEADING.test(line);
    if (isHeading) sections.push([line]);
    else if (sections.length > 0) sections.at(-1)!.push(line);
  }
  if (sections.length > 1) {
    const kept: string[] = [];
    for (let i = sections.length - 1; i >= 0; i -= 1) {
      const candidate =
        MEMORY_OMITTED_MARKER + [sections[i]!.join("\n"), ...kept].join("\n");
      if (utf8Bytes(JSON.stringify(candidate)) > maxJsonBytes) break;
      kept.unshift(sections[i]!.join("\n"));
    }
    if (kept.length > 0) {
      return MEMORY_OMITTED_MARKER + kept.join("\n");
    }
  }
  return clipJsonStringToBytes(memory, maxJsonBytes);
}

function fitPreviousMemory(
  previous: PreviousMemory,
  maxBytes: number,
  clipJsonStringToBytes: (value: string, limit: number) => string,
): PreviousMemory {
  if (utf8Bytes(JSON.stringify(previous)) <= maxBytes) return previous;
  const emptyShell = utf8Bytes(JSON.stringify({ summary: "", memory: "" }));
  if (maxBytes <= emptyShell) return { summary: "", memory: "" };
  const contentBudget = maxBytes - emptyShell;
  const summaryBudget = Math.min(
    utf8Bytes(JSON.stringify(previous.summary)),
    Math.max(2, Math.floor(contentBudget / 4) + 2),
  );
  const summary = clipJsonStringToBytes(previous.summary, summaryBudget);
  const usedBySummary = utf8Bytes(JSON.stringify(summary)) - 2;
  const memoryJsonBudget = Math.max(2, contentBudget - usedBySummary + 2);
  const memory = clipMemoryToJsonBytes(
    previous.memory,
    memoryJsonBudget,
    clipJsonStringToBytes,
  );
  return { summary, memory };
}

export interface ConsolidatePromptMetadata {
  readonly baseMemorySha256?: string;
  readonly evidenceTexts: readonly string[];
  readonly rawMemoryTexts: readonly string[];
}

export interface VerifiedConsolidateOutput {
  readonly markdown: string;
  readonly guarded: SilentDeleteReconcileResult;
  readonly ops: ApplyMemoryLineOpsResult;
  readonly blocked: readonly BlockedResurrection[];
  readonly forgottenLines: readonly string[];
}

export interface TidyupMemoryDocument {
  readonly revision: number;
  readonly summary: string;
  readonly memory: string;
  readonly retired_entries?: RetiredMemoryEntry[];
  readonly pending?: unknown;
}

export interface TidyupMemoryCommitter<TDoc extends TidyupMemoryDocument> {
  commit(agentId: string, document: TDoc, signal?: AbortSignal): Promise<TDoc>;
}

export interface TidyupLogger {
  log(
    level: "info" | "warn" | "error",
    event: string,
    fields?: Record<string, unknown>,
  ): void;
}

export interface Stage0RunOutcome<TDoc extends TidyupMemoryDocument> {
  readonly document: TDoc;
  readonly salvagedCount: number;
  readonly dedupedCount: number;
  readonly bytesSaved: number;
}

export async function runStage0Salvage<
  TDoc extends TidyupMemoryDocument,
>(options: {
  readonly agentId: string;
  readonly document: TDoc;
  readonly memory: TidyupMemoryCommitter<TDoc>;
  readonly nowMs: number;
  readonly signal: AbortSignal;
  readonly logger: TidyupLogger;
  readonly memoryTurnGuard?: MemoryTurnGuard;
}): Promise<TDoc> {
  const result = await runStage0SalvageWithStats(options);
  return result.document;
}

export async function runStage0SalvageWithStats<
  TDoc extends TidyupMemoryDocument,
>(options: {
  readonly agentId: string;
  readonly document: TDoc;
  readonly memory: TidyupMemoryCommitter<TDoc>;
  readonly nowMs: number;
  readonly signal: AbortSignal;
  readonly logger: TidyupLogger;
  readonly memoryTurnGuard?: MemoryTurnGuard;
}): Promise<Stage0RunOutcome<TDoc>> {
  const { agentId, document, memory, nowMs, signal, logger, memoryTurnGuard } =
    options;
  const salvageResult = salvageEphemeralStatusLines(document.memory, { nowMs });
  if (salvageResult.salvaged.length === 0 && salvageResult.dedupedCount === 0) {
    return {
      document,
      salvagedCount: 0,
      dedupedCount: 0,
      bytesSaved: 0,
    };
  }
  const beforeBytes = utf8Bytes(document.memory);
  const afterBytes = utf8Bytes(salvageResult.cleanedMemory);
  const bytesSaved = Math.max(0, beforeBytes - afterBytes);
  const occurredIso = new Date(nowMs).toISOString();
  const mergedRetired =
    salvageResult.salvaged.length > 0
      ? mergeRetiredEntries(
          document.retired_entries,
          salvageResult.salvaged.map((item) =>
            makeRetiredMemoryEntry(item.normalizedLine, "salvaged", nowMs),
          ),
          nowMs,
        )
      : undefined;
  const updated = await memory.commit(
    agentId,
    {
      ...document,
      memory: salvageResult.cleanedMemory,
      ...(salvageResult.salvaged.length > 0
        ? {
            salvaged_journals: salvageResult.salvaged.map((item) => ({
              month_key: item.monthKey,
              entry_line: item.journalLine,
              occurred_at: occurredIso,
            })),
          }
        : {}),
      ...(mergedRetired ? { retired_entries: mergedRetired } : {}),
      revision_source: "salvage",
    },
    signal,
  );
  memoryTurnGuard?.captureBaseline(agentId, updated.memory);
  if (updated.retired_entries ?? mergedRetired) {
    memoryTurnGuard?.captureRetiredEntries(
      agentId,
      updated.retired_entries ?? mergedRetired!,
    );
  }
  logger.log("info", "agent_memory.stage0_salvaged", {
    agentId,
    salvagedCount: salvageResult.salvaged.length,
    dedupedCount: salvageResult.dedupedCount,
    bytesSaved,
  });
  return {
    document: updated,
    salvagedCount: salvageResult.salvaged.length,
    dedupedCount: salvageResult.dedupedCount,
    bytesSaved,
  };
}

export function buildConsolidateBaseShell<TExtraction>(options: {
  readonly document: Pick<
    TidyupMemoryDocument,
    "revision" | "summary" | "memory"
  >;
  readonly memorySections: readonly string[];
  readonly memoryLimit: number;
  readonly consolidateOverhead: number;
  readonly inputBudget: number;
  readonly clipJsonStringToBytes: (value: string, limit: number) => string;
}): {
  readonly shell: {
    readonly previous: PreviousMemory;
    readonly annotated_memory?: string;
    readonly memory_sections: readonly string[];
    readonly base_revision: number;
    readonly base_memory_sha256: string;
    readonly extractions: TExtraction[];
    readonly max_memory_bytes: number;
  };
  readonly size: number;
} {
  const {
    document,
    memorySections,
    memoryLimit,
    consolidateOverhead,
    inputBudget,
    clipJsonStringToBytes,
  } = options;
  const baseRevision = document.revision;
  const baseMemorySha256 = sha256Hex(document.memory);
  const available = Math.max(0, inputBudget - consolidateOverhead);
  const shellWithoutPrev = utf8Bytes(
    JSON.stringify({
      previous: { summary: "", memory: "" },
      memory_sections: memorySections,
      base_revision: baseRevision,
      base_memory_sha256: baseMemorySha256,
      extractions: [],
      max_memory_bytes: memoryLimit,
    }),
  );
  const emptyPrevBytes = utf8Bytes(JSON.stringify({ summary: "", memory: "" }));
  const previousBudget = Math.max(
    emptyPrevBytes,
    Math.floor(
      (Math.max(0, available - shellWithoutPrev + emptyPrevBytes) * 2) / 3,
    ),
  );
  const previousMemory = fitPreviousMemory(
    { summary: document.summary, memory: document.memory },
    previousBudget,
    clipJsonStringToBytes,
  );
  let annotatedMemory: string | undefined;
  if (document.memory.trim().length > 0) {
    const baseWithoutAnnotated = utf8Bytes(
      JSON.stringify({
        previous: previousMemory,
        memory_sections: memorySections,
        base_revision: baseRevision,
        base_memory_sha256: baseMemorySha256,
        extractions: [],
        max_memory_bytes: memoryLimit,
      }),
    );
    const annotatedBudget =
      Math.floor((inputBudget * 3) / 4) -
      consolidateOverhead -
      baseWithoutAnnotated -
      32;
    if (annotatedBudget > 256) {
      const bounded = buildBoundedAnnotatedMemory(
        document.memory,
        annotatedBudget,
      );
      if (bounded.text) {
        annotatedMemory = bounded.text;
      }
    }
  }
  const shell = {
    previous: previousMemory,
    ...(annotatedMemory !== undefined
      ? { annotated_memory: annotatedMemory }
      : {}),
    memory_sections: memorySections,
    base_revision: baseRevision,
    base_memory_sha256: baseMemorySha256,
    extractions: [] as TExtraction[],
    max_memory_bytes: memoryLimit,
  };
  return {
    shell,
    size: consolidateOverhead + utf8Bytes(JSON.stringify(shell)),
  };
}

export async function abortStaleConsolidateCheckpoint<
  TDoc extends TidyupMemoryDocument,
>(options: {
  readonly agentId: string;
  readonly document: TDoc;
  readonly promptMeta: ConsolidatePromptMetadata | undefined;
  readonly memory: TidyupMemoryCommitter<TDoc>;
  readonly signal: AbortSignal;
  readonly logger: TidyupLogger;
}): Promise<TDoc | undefined> {
  const { agentId, document, promptMeta, memory, signal, logger } = options;
  if (
    promptMeta?.baseMemorySha256 === undefined ||
    promptMeta.baseMemorySha256 === sha256Hex(document.memory)
  ) {
    return undefined;
  }
  const { pending: _dropped, ...rest } = document;
  logger.log("info", "agent_memory.consolidate_stale_revision_aborted", {
    agentId,
    expectedSha256: promptMeta.baseMemorySha256,
    currentRevision: document.revision,
  });
  return memory.commit(agentId, rest as TDoc, signal);
}

export function verifyConsolidateCandidate(options: {
  readonly previous: string;
  readonly candidate: Record<string, unknown>;
  readonly promptMeta: ConsolidatePromptMetadata | undefined;
  readonly retiredEntries: readonly RetiredMemoryEntry[] | undefined;
  readonly memoryLimit: number;
  readonly nowMs: number;
}): VerifiedConsolidateOutput {
  const {
    previous,
    candidate,
    promptMeta,
    retiredEntries,
    memoryLimit,
    nowMs,
  } = options;
  const appliedOps = applyMemoryLineOps(previous, candidate.ops, {
    ...(promptMeta?.baseMemorySha256
      ? { expectedMemorySha256: promptMeta.baseMemorySha256 }
      : {}),
    nowMs,
  });
  const edited = applyMemoryEdits(appliedOps.markdown, candidate.edits);
  const explicitForgets = extractExplicitForgetsFromEdits(candidate.edits);
  const combinedForgets = combineExplicitForgetOptions(
    explicitForgets,
    appliedOps.authorizedRemovedSectionLines,
  );
  const guarded = reconcileSilentMemoryDeletions(
    previous,
    edited,
    combinedForgets,
  );
  const antiRes = filterResurrectedMemoryLines(
    previous,
    guarded.markdown,
    retiredEntries,
    promptMeta?.evidenceTexts ?? [],
    { nowMs },
  );
  const actualBytes = utf8Bytes(antiRes.markdown);
  if (actualBytes > memoryLimit) {
    throw new InvalidMemoryOutputError(
      `Memory exceeds its limit (${actualBytes} > ${memoryLimit} UTF-8 bytes; over by ${actualBytes - memoryLimit} bytes) — shorten newly added text or use ops (demote/merge) to stay within max_memory_bytes (${memoryLimit})`,
    );
  }
  return {
    markdown: antiRes.markdown,
    guarded,
    ops: appliedOps,
    blocked: antiRes.blocked,
    forgottenLines: collectExplicitForgottenTexts(explicitForgets),
  };
}

export interface ConservativeConsolidateResult {
  readonly markdown: string;
  readonly summary: string;
  readonly strategy:
    | "safe_edits_only"
    | "append_extractions"
    | "preserve_existing";
  readonly restoredCount: number;
  readonly droppedOpsCount: number;
  readonly droppedDestructiveEditsCount: number;
  readonly addedLinesCount: number;
  readonly blocked: readonly BlockedResurrection[];
}

function demoteNestedHeadingsOutsideFences(content: string): {
  readonly content: string;
  readonly hasUnclosedFence: boolean;
} {
  let fence: string | undefined;
  const lines: string[] = [];
  for (const line of content.split("\n")) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (
      !state.isFenceLine &&
      fence === undefined &&
      MEMORY_SECTION_HEADING.test(line)
    ) {
      lines.push(`#${line}`);
    } else {
      lines.push(line);
    }
  }
  return {
    content: lines.join("\n"),
    hasUnclosedFence: fence !== undefined,
  };
}

function existingSectionBody(markdown: string, heading: string): string {
  const lines = markdown.split("\n");
  let fence: string | undefined;
  let inTarget = false;
  const collected: string[] = [];
  for (const line of lines) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (!state.isFenceLine && fence === undefined) {
      const match = MEMORY_SECTION_HEADING.exec(line);
      if (match?.[1]) {
        inTarget = match[1].trim() === heading;
        continue;
      }
    }
    if (inTarget) collected.push(line);
  }
  return collected.join("\n").trim();
}

function collectExistingNormalizedLines(markdown: string): Set<string> {
  const seen = new Set<string>();
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (state.isFenceLine || fence !== undefined) continue;
    const trimmed = line.trim();
    if (!trimmed || MEMORY_SECTION_HEADING.test(line) || /^# +\S/u.test(line)) {
      continue;
    }
    seen.add(normalizeMemoryLine(line));
  }
  return seen;
}

function extractAppendableLines(
  previous: string,
  rawMemoryTexts: readonly string[],
): string[] {
  const existing = collectExistingNormalizedLines(previous);
  const additions: string[] = [];
  for (const text of rawMemoryTexts) {
    let fence: string | undefined;
    for (const line of text.split("\n")) {
      const state = nextFenceState(line, fence);
      fence = state.fence;
      if (state.isFenceLine || fence !== undefined) continue;
      const trimmed = line.trim();
      if (
        !trimmed ||
        MEMORY_SECTION_HEADING.test(line) ||
        /^# +\S/u.test(line)
      ) {
        continue;
      }
      if (isEphemeralStatusLine(line)) continue;
      const formatted = /^[-*]\s+/u.test(trimmed) ? trimmed : `- ${trimmed}`;
      const norm = normalizeMemoryLine(formatted);
      const rawNorm = normalizeMemoryLine(trimmed);
      if (existing.has(norm) || existing.has(rawNorm)) continue;
      existing.add(norm);
      existing.add(rawNorm);
      additions.push(formatted);
    }
  }
  return additions;
}

/**
 * Conservative no-loss fallback when consolidation exhausts retries due to
 * invalid ops-diff or malformed edits from a small model:
 * - Never executes `ops`, `delete`, or `forget` edits.
 * - Guarantees 100% of existing durable lines in `previous` survive via
 *   `reconcileSilentMemoryDeletions` with zero authorized forgets.
 * - Prefers applying safe additive/replace edits from the last candidate;
 *   otherwise appends non-duplicate durable extraction lines into
 *   `## Recent Notes` while staying strictly within `memoryLimit`.
 * Returns `undefined` if no safe in-budget consolidation is possible.
 */
export function salvageConservativeConsolidate(options: {
  readonly previous: string;
  readonly previousSummary: string;
  readonly candidate: Record<string, unknown> | undefined;
  readonly promptMeta: ConsolidatePromptMetadata | undefined;
  readonly retiredEntries: readonly RetiredMemoryEntry[] | undefined;
  readonly memoryLimit: number;
  readonly nowMs: number;
}): ConservativeConsolidateResult | undefined {
  const {
    previous,
    previousSummary,
    candidate,
    promptMeta,
    retiredEntries,
    memoryLimit,
    nowMs,
  } = options;
  if (
    promptMeta?.baseMemorySha256 !== undefined &&
    sha256Hex(previous) !== promptMeta.baseMemorySha256
  ) {
    return undefined;
  }

  const candidateSummary =
    typeof candidate?.summary === "string" &&
    candidate.summary.trim().length > 0 &&
    utf8Bytes(candidate.summary) <= 8_000
      ? candidate.summary
      : previousSummary;
  const droppedOpsCount = Array.isArray(candidate?.ops)
    ? candidate.ops.length
    : 0;
  let droppedDestructiveEditsCount = 0;

  // Strategy 1: keep only safe additive/replace edits (ignoring ops, delete, forget).
  if (Array.isArray(candidate?.edits) && candidate.edits.length > 0) {
    const existingHeadings = new Set(memorySectionHeadings(previous));
    const mergedByHeading = new Map<
      string,
      { op: "add" | "replace"; content: string }
    >();
    for (const rawEdit of candidate.edits) {
      if (!isRecord(rawEdit)) continue;
      const op = rawEdit.op;
      if (op === "delete" || op === "forget") {
        droppedDestructiveEditsCount += 1;
        continue;
      }
      if (op !== "add" && op !== "replace") continue;
      if (
        typeof rawEdit.heading !== "string" ||
        typeof rawEdit.content !== "string"
      ) {
        continue;
      }
      const heading = rawEdit.heading
        .trim()
        .replace(/^#+\s*/u, "")
        .trim();
      if (!heading || heading.includes("\n")) continue;
      const sanitized = demoteNestedHeadingsOutsideFences(rawEdit.content);
      if (sanitized.hasUnclosedFence) continue;
      const safeOp: "add" | "replace" = existingHeadings.has(heading)
        ? "replace"
        : "add";
      const prev = mergedByHeading.get(heading);
      let nextContent = sanitized.content;
      if (op === "add" && safeOp === "replace" && !prev) {
        const existingBody = existingSectionBody(previous, heading);
        if (existingBody) {
          nextContent = `${existingBody}\n${sanitized.content.trim()}`;
        }
      }
      mergedByHeading.set(heading, {
        op: safeOp,
        content: prev
          ? `${prev.content.trimEnd()}\n${nextContent.trim()}`
          : nextContent,
      });
    }
    if (mergedByHeading.size > 0) {
      const safeEdits = [...mergedByHeading.entries()].map(
        ([heading, { op, content }]) => ({ op, heading, content }),
      );
      try {
        const edited = applyMemoryEdits(previous, safeEdits);
        // Zero authorized forgets -> 100% of existing durable lines survive.
        const guarded = reconcileSilentMemoryDeletions(previous, edited, {});
        const antiRes = filterResurrectedMemoryLines(
          previous,
          guarded.markdown,
          retiredEntries,
          promptMeta?.evidenceTexts ?? [],
          { nowMs },
        );
        if (utf8Bytes(antiRes.markdown) <= memoryLimit) {
          const beforeCount = collectExistingNormalizedLines(previous).size;
          const afterCount = collectExistingNormalizedLines(
            antiRes.markdown,
          ).size;
          return {
            markdown: antiRes.markdown,
            summary: candidateSummary,
            strategy: "safe_edits_only",
            restoredCount: guarded.restoredEntries.length,
            droppedOpsCount,
            droppedDestructiveEditsCount,
            addedLinesCount: Math.max(0, afterCount - beforeCount),
            blocked: antiRes.blocked,
          };
        }
      } catch {
        // Fall through to Strategy 2 if safe edits still fail validation.
      }
    }
  }

  // Strategy 2: keep previous memory intact and safely append non-duplicate
  // durable extraction lines into `## Recent Notes`.
  const appendable = extractAppendableLines(
    previous,
    promptMeta?.rawMemoryTexts ?? [],
  );
  if (appendable.length === 0) {
    if (utf8Bytes(previous) > memoryLimit) return undefined;
    return {
      markdown: previous,
      summary: candidateSummary,
      strategy: "preserve_existing",
      restoredCount: 0,
      droppedOpsCount,
      droppedDestructiveEditsCount,
      addedLinesCount: 0,
      blocked: [],
    };
  }

  const recentHeading = "Recent Notes";
  const hasRecentSection =
    memorySectionHeadings(previous).includes(recentHeading);
  const existingRecentBody = hasRecentSection
    ? existingSectionBody(previous, recentHeading)
    : "";
  const keptAdditions: string[] = [];
  let bestMarkdown = previous;
  let bestBlocked: readonly BlockedResurrection[] = [];

  for (const line of appendable) {
    const trialAdditions = [...keptAdditions, line];
    const content = existingRecentBody
      ? `${existingRecentBody}\n${trialAdditions.join("\n")}`
      : trialAdditions.join("\n");
    const edit = {
      op: hasRecentSection ? ("replace" as const) : ("add" as const),
      heading: recentHeading,
      content,
    };
    const edited = applyMemoryEdits(previous, [edit]);
    // Reconcile with zero forgets so every existing line in Recent Notes and
    // every other section stays untouched.
    const guarded = reconcileSilentMemoryDeletions(previous, edited, {});
    const antiRes = filterResurrectedMemoryLines(
      previous,
      guarded.markdown,
      retiredEntries,
      promptMeta?.evidenceTexts ?? [],
      { nowMs },
    );
    if (utf8Bytes(antiRes.markdown) > memoryLimit) break;
    keptAdditions.push(line);
    bestMarkdown = antiRes.markdown;
    bestBlocked = antiRes.blocked;
  }

  if (keptAdditions.length === 0) {
    return undefined;
  }

  const beforeCount = collectExistingNormalizedLines(previous).size;
  const afterCount = collectExistingNormalizedLines(bestMarkdown).size;
  return {
    markdown: bestMarkdown,
    summary: candidateSummary,
    strategy: "append_extractions",
    restoredCount: 0,
    droppedOpsCount,
    droppedDestructiveEditsCount,
    addedLinesCount: Math.max(0, afterCount - beforeCount),
    blocked: bestBlocked,
  };
}

export interface DreamShellPayload {
  readonly mode: "dream";
  readonly current_summary: string;
  readonly annotated_memory: string;
  readonly annotated_truncated: boolean;
  readonly current_bytes: number;
  readonly current_lines: number;
  readonly current_durable_lines: number;
  readonly target_bytes: number;
  readonly target_lines: number;
  readonly hard_lines: number;
  readonly base_revision: number;
  readonly base_memory_sha256: string;
  readonly max_memory_bytes: number;
}

/**
 * Builds the compact JSON input for an ops-only Dream pruning pass, sizing
 * `annotated_memory` to fit inside `inputBudget` while always preserving
 * authoritative `[L<n>#<hash>]` refs from the full document.
 */
export function buildDreamShell(options: {
  readonly document: Pick<
    TidyupMemoryDocument,
    "revision" | "summary" | "memory"
  >;
  readonly targetBytes: number;
  readonly targetLines: number;
  readonly hardLines: number;
  readonly dreamOverhead: number;
  readonly inputBudget: number;
  readonly clipJsonStringToBytes: (value: string, limit: number) => string;
}): DreamShellPayload | undefined {
  const {
    document,
    targetBytes,
    targetLines,
    hardLines,
    dreamOverhead,
    inputBudget,
    clipJsonStringToBytes,
  } = options;
  const metrics = inspectMemoryMetrics(document.memory);
  if (metrics.durableLines === 0) return undefined;
  const baseMemorySha256 = sha256Hex(document.memory);
  const available = Math.max(0, inputBudget - dreamOverhead);
  const emptyShell: DreamShellPayload = {
    mode: "dream",
    current_summary: "",
    annotated_memory: "",
    annotated_truncated: false,
    current_bytes: metrics.bytes,
    current_lines: metrics.totalLines,
    current_durable_lines: metrics.durableLines,
    target_bytes: targetBytes,
    target_lines: targetLines,
    hard_lines: hardLines,
    base_revision: document.revision,
    base_memory_sha256: baseMemorySha256,
    max_memory_bytes: metrics.bytes,
  };
  const emptyShellBytes = utf8Bytes(JSON.stringify(emptyShell));
  if (available <= emptyShellBytes + 64) return undefined;
  const contentBudget = available - emptyShellBytes;
  const summaryBudget = Math.min(
    utf8Bytes(JSON.stringify(document.summary)),
    Math.max(2, Math.floor(contentBudget / 5) + 2),
  );
  const currentSummary = clipJsonStringToBytes(document.summary, summaryBudget);
  const usedBySummary = utf8Bytes(JSON.stringify(currentSummary)) - 2;
  const annotatedBudget = Math.max(2, contentBudget - usedBySummary + 2);
  const bounded = buildBoundedAnnotatedMemory(document.memory, annotatedBudget);
  if (!bounded.text) return undefined;
  return {
    ...emptyShell,
    current_summary: currentSummary,
    annotated_memory: bounded.text,
    annotated_truncated: bounded.truncated,
  };
}

export interface VerifiedDreamOutput {
  readonly markdown: string;
  readonly ops: ApplyMemoryLineOpsResult;
}

/**
 * Validates and applies an ops-only Dream model response:
 * - `edits` must be empty (ops-only mode prevents section rewrites and silent deletes)
 * - applies validated `L<n>#<hash>` merge/retire/demote ops with optimistic concurrency
 * - enforces monotonic non-growth (`afterBytes <= beforeBytes`)
 */
export function verifyDreamCandidate(options: {
  readonly previous: string;
  readonly candidate: Record<string, unknown>;
  readonly expectedMemorySha256: string;
  readonly nowMs: number;
}): VerifiedDreamOutput {
  const { previous, candidate, expectedMemorySha256, nowMs } = options;
  if (!Array.isArray(candidate.edits) || candidate.edits.length > 0) {
    throw new InvalidMemoryOutputError(
      "Dream pruning pass is ops-only; edits must be empty",
    );
  }
  const appliedOps = applyMemoryLineOps(previous, candidate.ops, {
    expectedMemorySha256,
    nowMs,
  });
  if (utf8Bytes(appliedOps.markdown) > utf8Bytes(previous)) {
    throw new InvalidMemoryOutputError(
      "Dream pruning pass must not increase MEMORY.md size",
    );
  }
  return {
    markdown: appliedOps.markdown,
    ops: appliedOps,
  };
}

export function buildConsolidateCommitExtras(options: {
  readonly existingRetired: readonly RetiredMemoryEntry[] | undefined;
  readonly opsResult: ApplyMemoryLineOpsResult | undefined;
  readonly explicitForgetLines: readonly string[];
  readonly nowMs: number;
}): {
  readonly retired_entries?: RetiredMemoryEntry[];
  readonly salvaged_journals?: {
    readonly month_key: string;
    readonly entry_line: string;
    readonly occurred_at: string;
  }[];
} {
  const { existingRetired, opsResult, explicitForgetLines, nowMs } = options;
  const newlyRetired: RetiredMemoryEntry[] = [
    ...(opsResult?.retiredLines ?? []).map((item) =>
      makeRetiredMemoryEntry(item.normalizedLine, item.reason, nowMs),
    ),
    ...explicitForgetLines.map((line) =>
      makeRetiredMemoryEntry(line, "forgotten", nowMs),
    ),
  ];
  const nextRetiredEntries =
    newlyRetired.length > 0
      ? mergeRetiredEntries(existingRetired, newlyRetired, nowMs)
      : undefined;
  const demotedJournals =
    opsResult && opsResult.demotedJournals.length > 0
      ? opsResult.demotedJournals.map((entry) => ({
          month_key: entry.monthKey,
          entry_line: entry.entryLine,
          occurred_at: new Date(nowMs).toISOString(),
        }))
      : undefined;
  return {
    ...(nextRetiredEntries ? { retired_entries: nextRetiredEntries } : {}),
    ...(demotedJournals ? { salvaged_journals: demotedJournals } : {}),
  };
}

export function parseConsolidatePromptMetadata(
  prompt: string,
): ConsolidatePromptMetadata {
  try {
    const parsed: unknown = JSON.parse(prompt);
    if (!isRecord(parsed)) return { evidenceTexts: [], rawMemoryTexts: [] };
    const baseMemorySha256 =
      typeof parsed.base_memory_sha256 === "string" &&
      /^[a-f0-9]{64}$/u.test(parsed.base_memory_sha256)
        ? parsed.base_memory_sha256
        : undefined;
    const evidenceTexts: string[] = [];
    const rawMemoryTexts: string[] = [];
    if (Array.isArray(parsed.extractions)) {
      for (const item of parsed.extractions) {
        if (!isRecord(item)) continue;
        if (typeof item.raw_memory === "string" && item.raw_memory.trim()) {
          evidenceTexts.push(item.raw_memory);
          rawMemoryTexts.push(item.raw_memory);
        }
        if (typeof item.summary === "string" && item.summary.trim()) {
          evidenceTexts.push(item.summary);
        }
      }
    }
    return {
      ...(baseMemorySha256 ? { baseMemorySha256 } : {}),
      evidenceTexts,
      rawMemoryTexts,
    };
  } catch {
    return { evidenceTexts: [], rawMemoryTexts: [] };
  }
}

function isScopedLineMap(
  values:
    | readonly ScopedForgottenLine[]
    | ReadonlyMap<string, ReadonlySet<string>>,
): values is ReadonlyMap<string, ReadonlySet<string>> {
  return !Array.isArray(values);
}

function combineExplicitForgetOptions(
  fromEdits: ExplicitForgetOptions,
  fromOps: readonly ScopedForgottenLine[],
): ExplicitForgetOptions {
  if (fromOps.length === 0) return fromEdits;
  const existingScoped: ScopedForgottenLine[] = [];
  if (fromEdits.forgottenSectionLines) {
    if (isScopedLineMap(fromEdits.forgottenSectionLines)) {
      for (const [
        section,
        lines,
      ] of fromEdits.forgottenSectionLines.entries()) {
        for (const line of lines) existingScoped.push({ section, line });
      }
    } else {
      existingScoped.push(...fromEdits.forgottenSectionLines);
    }
  }
  return {
    ...(fromEdits.forgottenLines
      ? { forgottenLines: fromEdits.forgottenLines }
      : {}),
    ...(fromEdits.forgottenHeadings
      ? { forgottenHeadings: fromEdits.forgottenHeadings }
      : {}),
    forgottenSectionLines: [...existingScoped, ...fromOps],
  };
}

function collectExplicitForgottenTexts(
  forgets: ExplicitForgetOptions,
): string[] {
  const out: string[] = [];
  if (forgets.forgottenLines) {
    for (const line of forgets.forgottenLines) out.push(line);
  }
  if (forgets.forgottenSectionLines) {
    if (isScopedLineMap(forgets.forgottenSectionLines)) {
      for (const lines of forgets.forgottenSectionLines.values()) {
        for (const line of lines) out.push(line);
      }
    } else {
      for (const entry of forgets.forgottenSectionLines) out.push(entry.line);
    }
  }
  return out;
}

function mergeRetiredEntries(
  existing: readonly RetiredMemoryEntry[] | undefined,
  additions: readonly RetiredMemoryEntry[],
  nowMs: number,
): RetiredMemoryEntry[] {
  const byFp = new Map<string, RetiredMemoryEntry>();
  for (const entry of activeRetiredEntries(existing, nowMs)) {
    byFp.set(entry.fingerprint, entry);
  }
  for (const entry of additions) {
    byFp.set(entry.fingerprint, entry);
  }
  return [...byFp.values()].slice(0, 500);
}
