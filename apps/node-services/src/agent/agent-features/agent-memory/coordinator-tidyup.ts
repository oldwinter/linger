import { isRecord } from "@linger/service-kit";
import { sha256Hex } from "@linger/service-kit/node";
import {
  applyExplicitForget,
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
  MAX_RETIRED_ENTRIES_PER_COMMIT,
  MAX_SALVAGED_JOURNALS_PER_COMMIT,
  MAX_SALVAGED_LINES_PER_PASS,
  salvageEphemeralStatusLines,
  verifyProtectedRulesPreserved,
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
      const {
        max_memory_bytes: _previous,
        _slice_meta: _internalSliceMeta,
        ...rest
      } = parsed;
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

export interface ConsolidatePromptExtraction {
  readonly key: string;
  readonly rawMemory: string;
}

export interface ConsolidatePromptMetadata {
  readonly baseMemorySha256?: string;
  readonly evidenceTexts: readonly string[];
  readonly rawMemoryTexts: readonly string[];
  readonly extractions: readonly ConsolidatePromptExtraction[];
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
  readonly outboundJournalCount: number;
  readonly newlyRetiredCount: number;
  readonly outboundRetiredCount: number;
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
  const salvageResult = salvageEphemeralStatusLines(document.memory, {
    nowMs,
    maxLines: Math.min(
      MAX_SALVAGED_LINES_PER_PASS,
      MAX_RETIRED_ENTRIES_PER_COMMIT,
    ),
  });
  if (salvageResult.salvaged.length === 0 && salvageResult.dedupedCount === 0) {
    return {
      document,
      salvagedCount: 0,
      dedupedCount: 0,
      outboundJournalCount: 0,
      newlyRetiredCount: 0,
      outboundRetiredCount: 0,
      bytesSaved: 0,
    };
  }
  if (
    !verifyProtectedRulesPreserved(document.memory, salvageResult.cleanedMemory)
  ) {
    return {
      document,
      salvagedCount: 0,
      dedupedCount: 0,
      outboundJournalCount: 0,
      newlyRetiredCount: 0,
      outboundRetiredCount: 0,
      bytesSaved: 0,
    };
  }
  const beforeBytes = utf8Bytes(document.memory);
  const afterBytes = utf8Bytes(salvageResult.cleanedMemory);
  const bytesSaved = Math.max(0, beforeBytes - afterBytes);
  const occurredIso = new Date(nowMs).toISOString();
  const newlyRetired = salvageResult.salvaged.map((item) =>
    makeRetiredMemoryEntry(item.rawLine, "salvaged", nowMs),
  );
  const newlyRetiredCount = new Set(
    newlyRetired.map((entry) => entry.fingerprint),
  ).size;
  const mergedRetired =
    newlyRetired.length > 0
      ? mergeRetiredEntries(document.retired_entries, newlyRetired, nowMs)
      : undefined;
  // A dedupe-only commit still spreads the existing ledger into the request.
  const outboundRetiredCount =
    (mergedRetired ?? document.retired_entries)?.length ?? 0;
  const outboundJournals = deduplicateOutboundJournals(
    salvageResult.salvaged.map((item) => ({
      monthKey: item.monthKey,
      entryLine: item.journalLine,
    })),
    occurredIso,
  );
  const updated = await memory.commit(
    agentId,
    {
      ...document,
      memory: salvageResult.cleanedMemory,
      ...(outboundJournals.length > 0
        ? { salvaged_journals: outboundJournals }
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
    outboundJournalCount: outboundJournals.length,
    newlyRetiredCount,
    outboundRetiredCount,
    bytesSaved,
  });
  return {
    document: updated,
    salvagedCount: salvageResult.salvaged.length,
    dedupedCount: salvageResult.dedupedCount,
    outboundJournalCount: outboundJournals.length,
    newlyRetiredCount,
    outboundRetiredCount,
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
  /** Minimum bytes reserved for the first waiting extraction before filling previous/annotated. */
  readonly minExtractionReserveBytes?: number;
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
    minExtractionReserveBytes = 0,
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
  const roomBeyondShell = Math.max(0, available - shellWithoutPrev);
  // Prioritize reserving serialization room for the first real extraction on
  // tight windows (e.g. 4096-token budget with multiple sections) before
  // allocating remaining room to `previous` and `annotated_memory`.
  const extractionReserve = Math.min(
    roomBeyondShell,
    Math.max(
      minExtractionReserveBytes,
      Math.min(512, Math.floor(roomBeyondShell / 2)),
    ),
  );
  const previousBudget = Math.max(
    emptyPrevBytes,
    emptyPrevBytes +
      Math.floor((Math.max(0, roomBeyondShell - extractionReserve) * 2) / 3),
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
      Math.min(
        Math.floor((inputBudget * 3) / 4),
        inputBudget - extractionReserve,
      ) -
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
    antiResurrection: {
      retiredEntries,
      freshEvidenceTexts: promptMeta?.evidenceTexts ?? [],
    },
  });
  const edited = applyMemoryEdits(appliedOps.markdown, candidate.edits);
  const explicitForgets = extractExplicitForgetsFromEdits(candidate.edits);
  // Derive retired lines strictly from durable lines actually removed by
  // explicit `forget` edits (including whole-section `content: "*"` forgets,
  // while never charging unmatched named targets against the 500-entry cap).
  const forgottenLines = applyExplicitForget(
    appliedOps.markdown,
    explicitForgets,
  ).removedEntries.map((entry) => entry.line);
  if (
    appliedOps.retiredLines.length + forgottenLines.length >
    MAX_RETIRED_ENTRIES_PER_COMMIT
  ) {
    throw new InvalidMemoryOutputError(
      `Consolidation produced ${appliedOps.retiredLines.length + forgottenLines.length} retired/forgotten entries, exceeding the per-pass retired ledger limit (${MAX_RETIRED_ENTRIES_PER_COMMIT})`,
    );
  }
  const combinedForgets = combineExplicitForgetOptions(
    explicitForgets,
    appliedOps.authorizedRemovedSectionLines,
  );
  let guarded = reconcileSilentMemoryDeletions(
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
  let finalMarkdown = antiRes.markdown;
  if (antiRes.blocked.length > 0) {
    // If anti-resurrection stripped a bullet-equivalent rewrite (e.g. `- foo`
    // replacing baseline `* foo`), restore the exact baseline line so no
    // non-forgotten baseline entry can ever be lost.
    const postBlockedGuard = reconcileSilentMemoryDeletions(
      previous,
      finalMarkdown,
      combinedForgets,
    );
    if (postBlockedGuard.restored) {
      finalMarkdown = postBlockedGuard.markdown;
      guarded = {
        markdown: finalMarkdown,
        restored: true,
        restoredEntries: [
          ...guarded.restoredEntries,
          ...postBlockedGuard.restoredEntries,
        ],
        restoredHeadings: [
          ...new Set([
            ...guarded.restoredHeadings,
            ...postBlockedGuard.restoredHeadings,
          ]),
        ],
      };
    }
  }
  const actualBytes = utf8Bytes(finalMarkdown);
  if (actualBytes > memoryLimit) {
    throw new InvalidMemoryOutputError(
      `Memory exceeds its limit (${actualBytes} > ${memoryLimit} UTF-8 bytes; over by ${actualBytes - memoryLimit} bytes) — shorten newly added text or use ops (demote/merge) to stay within max_memory_bytes (${memoryLimit})`,
    );
  }
  return {
    markdown: finalMarkdown,
    guarded,
    ops: appliedOps,
    blocked: [...appliedOps.blockedMergeResurrections, ...antiRes.blocked],
    forgottenLines,
  };
}

export interface ConservativeConsolidateResult {
  readonly markdown: string;
  readonly summary: string;
  readonly strategy: "safe_edits_only" | "append_extractions";
  readonly guarded: SilentDeleteReconcileResult;
  readonly restoredCount: number;
  readonly droppedOpsCount: number;
  readonly droppedDestructiveEditsCount: number;
  readonly addedLinesCount: number;
  readonly blocked: readonly BlockedResurrection[];
  /**
   * Unconsumed durable items from each session's sent extraction slice when
   * `memoryLimit` prevented appending the entire batch.
   */
  readonly unconsumedBySession?: ReadonlyMap<string, string>;
  readonly hasUnconsumedCandidates: boolean;
}

interface AtomicMarkdownBlock {
  readonly kind: "fence" | "line";
  /** Text formatted for appending into MEMORY.md (complete closed fence or line). */
  readonly text: string;
  /** Exact raw text from source (preserving original leading indentation). */
  readonly rawText: string;
  /** Section heading scoped to this block (empty string if unheaded). */
  readonly section: string;
  readonly dedupKey: string;
}

function normalizeFenceBlockKey(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

/**
 * Unified comparison key for non-fenced lines across Strategy 1, Strategy 2,
 * and coverage verification: preserves 4-space/tab indented code lines verbatim
 * and normalizes optional leading list bullets (`- ` / `* `) on regular lines
 * so `Use Go modules.` and `- Use Go modules.` match identically within a section.
 */
function canonicalBlockLineKey(line: string): string {
  const isIndentedCode = /^(?: {4,}|\t)/u.test(line);
  if (isIndentedCode) {
    return `code:${line.replace(/\r$/u, "")}`;
  }
  const normalized = normalizeMemoryLine(line).replace(/^[-*]\s+/u, "");
  return normalized ? `line:${normalized}` : "";
}

/**
 * Reconstructs per-session unconsumed raw text while strictly preserving each
 * block's original `## <section>` heading context (so headed items never
 * degrade into unheaded global matching on a subsequent consolidation pass).
 */
function formatUnconsumedBlocksWithSections(
  blocks: readonly { readonly section: string; readonly rawText: string }[],
): string {
  if (blocks.length === 0) return "";
  const unheaded: string[] = [];
  const headed: { readonly section: string; readonly rawText: string }[] = [];
  for (const block of blocks) {
    if (block.section === "") unheaded.push(block.rawText);
    else headed.push(block);
  }
  const out: string[] = [...unheaded];
  let currentSection = "";
  for (const block of headed) {
    if (block.section !== currentSection) {
      out.push(`## ${block.section}`);
      currentSection = block.section;
    }
    out.push(block.rawText);
  }
  return out.join("\n");
}

function parseAtomicMarkdownBlocks(
  content: string,
  options: {
    readonly dropEphemeral?: boolean;
    readonly bulletize?: boolean;
    readonly defaultSection?: string;
  } = {},
): AtomicMarkdownBlock[] {
  const blocks: AtomicMarkdownBlock[] = [];
  const lines = content.split("\n");
  let fence: string | undefined;
  let fencedLines: string[] = [];
  let section = options.defaultSection ?? "";
  for (const line of lines) {
    const state = nextFenceState(line, fence);
    if (fence !== undefined || state.isFenceLine) {
      fencedLines.push(line);
      fence = state.fence;
      if (fence === undefined) {
        const rawText = fencedLines.join("\n");
        const trimmed = rawText.trim();
        if (trimmed) {
          blocks.push({
            kind: "fence",
            text: rawText.replace(/^(?:\r?\n)+|(?:\r?\n)+$/gu, ""),
            rawText,
            section,
            dedupKey: `fence:${normalizeFenceBlockKey(trimmed)}`,
          });
        }
        fencedLines = [];
      }
      continue;
    }
    const headingMatch = MEMORY_SECTION_HEADING.exec(line);
    if (headingMatch?.[1]) {
      section = headingMatch[1].trim();
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || /^# +\S/u.test(line)) {
      continue;
    }
    if (options.dropEphemeral && isEphemeralStatusLine(line)) continue;
    const isIndentedCode = /^(?: {4,}|\t)/u.test(line);
    const text =
      !isIndentedCode && options.bulletize && !/^[-*]\s+/u.test(trimmed)
        ? `- ${trimmed}`
        : isIndentedCode
          ? line
          : trimmed;
    const dedupKey = canonicalBlockLineKey(line);
    if (!dedupKey) continue;
    blocks.push({
      kind: "line",
      text,
      rawText: line,
      section,
      dedupKey,
    });
  }
  if (fencedLines.length > 0 && fence !== undefined) {
    // Close any trailing unclosed fence cleanly so fallback never throws
    // an unclosed-fence error or corrupts downstream Markdown sections.
    const closedLines = [...fencedLines, fence];
    const closedText = closedLines.join("\n");
    const trimmed = closedText.trim();
    if (trimmed) {
      blocks.push({
        kind: "fence",
        text: closedText.replace(/^(?:\r?\n)+|(?:\r?\n)+$/gu, ""),
        rawText: fencedLines.join("\n"),
        section,
        dedupKey: `fence:${normalizeFenceBlockKey(trimmed)}`,
      });
    }
  }
  return blocks;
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

/**
 * Appends new items to existing sections by inserting verbatim at the end of
 * each section's original lines (NEVER trimming existing section bodies or
 * leading indentation, and NEVER altering existing fenced code blocks), and
 * appends brand-new `## <heading>` sections at the end of the document.
 */
function appendItemsToMarkdownSections(
  previous: string,
  additionsByHeading: ReadonlyMap<string, readonly string[]>,
): string {
  if (additionsByHeading.size === 0) return previous;
  const rawLines = previous ? previous.split("\n") : [];
  interface SectionSpan {
    readonly heading: string;
    readonly start: number;
    end: number;
  }
  const spans: SectionSpan[] = [];
  let fence: string | undefined;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (!state.isFenceLine && fence === undefined) {
      const match = MEMORY_SECTION_HEADING.exec(line);
      if (match?.[1]) {
        if (spans.length > 0) spans[spans.length - 1]!.end = i;
        spans.push({
          heading: match[1].trim(),
          start: i,
          end: rawLines.length,
        });
      }
    }
  }

  // Insert additions into existing sections from bottom to top so line indices stay valid.
  const firstSpanByHeading = new Map<string, SectionSpan>();
  for (const span of spans) {
    if (!firstSpanByHeading.has(span.heading)) {
      firstSpanByHeading.set(span.heading, span);
    }
  }
  const existingInserts: { readonly at: number; readonly lines: string[] }[] =
    [];
  const newSections: {
    readonly heading: string;
    readonly items: readonly string[];
  }[] = [];
  for (const [heading, items] of additionsByHeading.entries()) {
    if (items.length === 0) continue;
    const span = firstSpanByHeading.get(heading);
    if (!span) {
      newSections.push({ heading, items });
      continue;
    }
    let insertAt = span.end;
    while (insertAt > span.start + 1 && rawLines[insertAt - 1]!.trim() === "") {
      insertAt -= 1;
    }
    const insertedLines = items.flatMap((item) => item.split("\n"));
    const needsBlankAfterHeading =
      insertAt === span.start + 1 &&
      (insertAt >= span.end || rawLines[insertAt]!.trim() !== "");
    existingInserts.push({
      at: insertAt,
      lines: needsBlankAfterHeading ? ["", ...insertedLines] : insertedLines,
    });
  }

  const nextLines = [...rawLines];
  existingInserts
    .sort((a, b) => b.at - a.at)
    .forEach(({ at, lines }) => {
      nextLines.splice(at, 0, ...lines);
    });

  for (const { heading, items } of newSections) {
    const bodyLines = items.flatMap((item) => item.split("\n"));
    const sectionBlock = [`## ${heading}`, "", ...bodyLines, ""];
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== "") {
      nextLines.push("", ...sectionBlock);
    } else {
      nextLines.push(...sectionBlock);
    }
  }

  return nextLines.join("\n");
}

function collectBlockKeysBySection(markdown: string): Map<string, Set<string>> {
  const bySection = new Map<string, Set<string>>();
  for (const block of parseAtomicMarkdownBlocks(markdown)) {
    let bucket = bySection.get(block.section);
    if (!bucket) {
      bucket = new Set<string>();
      bySection.set(block.section, bucket);
    }
    bucket.add(block.dedupKey);
  }
  return bySection;
}

function collectAllBlockKeys(markdown: string): Set<string> {
  const seen = new Set<string>();
  for (const block of parseAtomicMarkdownBlocks(markdown)) {
    seen.add(block.dedupKey);
  }
  return seen;
}

function countAddedSectionScopedBlocks(
  beforeBySection: ReadonlyMap<string, ReadonlySet<string>>,
  afterBySection: ReadonlyMap<string, ReadonlySet<string>>,
): number {
  let added = 0;
  for (const [section, afterSet] of afterBySection.entries()) {
    const beforeSet = beforeBySection.get(section);
    for (const key of afterSet) {
      if (!beforeSet?.has(key)) added += 1;
    }
  }
  return added;
}

/**
 * Computes per-session unconsumed raw text for any durable extraction blocks
 * that cannot be proven to have landed in `afterMarkdown` (checked per section
 * when the extraction names a heading, or globally when unheaded).
 */
function computeUnconsumedExtractionsAfterPersisted(
  promptExtractions: readonly ConsolidatePromptExtraction[],
  afterMarkdown: string,
  blockedLines: readonly BlockedResurrection[],
): {
  readonly unconsumedBySession: Map<string, string>;
  readonly hasUnconsumedCandidates: boolean;
} {
  const afterBySection = collectBlockKeysBySection(afterMarkdown);
  const afterAllKeys = collectAllBlockKeys(afterMarkdown);
  const blockedKeys = new Set(
    blockedLines
      .map((b) => canonicalBlockLineKey(b.line))
      .filter((key) => key.length > 0),
  );
  const missingBySession = new Map<
    string,
    { readonly section: string; readonly rawText: string }[]
  >();

  for (const ext of promptExtractions) {
    let sessionMissing = missingBySession.get(ext.key);
    if (!sessionMissing) {
      sessionMissing = [];
      missingBySession.set(ext.key, sessionMissing);
    }
    const blocks = parseAtomicMarkdownBlocks(ext.rawMemory, {
      dropEphemeral: true,
      bulletize: true,
    });
    for (const block of blocks) {
      if (blockedKeys.has(block.dedupKey)) continue;
      const covered = block.section
        ? afterBySection.get(block.section)?.has(block.dedupKey) === true
        : afterAllKeys.has(block.dedupKey);
      if (!covered) {
        sessionMissing.push({ section: block.section, rawText: block.rawText });
      }
    }
  }

  const unconsumedBySession = new Map<string, string>();
  let hasUnconsumedCandidates = false;
  for (const [sessionKey, missing] of missingBySession.entries()) {
    const formatted = formatUnconsumedBlocksWithSections(missing);
    unconsumedBySession.set(sessionKey, formatted);
    if (formatted.length > 0) hasUnconsumedCandidates = true;
  }

  return { unconsumedBySession, hasUnconsumedCandidates };
}

/**
 * Probes what durable lines `candidateEdits` would have silently deleted from
 * `previous` (via `delete` or lossy `replace` edits), so the conservative
 * fallback can emit accurate `SilentDeleteReconcileResult` diagnostics.
 */
function detectAttemptedSilentDeletions(
  previous: string,
  candidateEdits: unknown,
  finalMarkdown: string,
): SilentDeleteReconcileResult {
  if (!previous.trim() || !Array.isArray(candidateEdits)) {
    return {
      markdown: finalMarkdown,
      restored: false,
      restoredEntries: [],
      restoredHeadings: [],
    };
  }
  const existingHeadings = new Set(memorySectionHeadings(previous));
  const probeEditsByHeading = new Map<
    string,
    { op: "delete" | "replace" | "add"; heading: string; content: string }
  >();
  for (const rawEdit of candidateEdits) {
    if (!isRecord(rawEdit)) continue;
    const op = rawEdit.op;
    if (op !== "delete" && op !== "replace" && op !== "add") continue;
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
    if (op === "delete") {
      if (existingHeadings.has(heading)) {
        probeEditsByHeading.set(heading, {
          op: "delete",
          heading,
          content: "",
        });
      }
      continue;
    }
    const sanitized = demoteNestedHeadingsOutsideFences(rawEdit.content);
    if (sanitized.hasUnclosedFence) continue;
    if (op === "replace" && existingHeadings.has(heading)) {
      const existing = probeEditsByHeading.get(heading);
      if (existing?.op !== "delete") {
        probeEditsByHeading.set(heading, {
          op: "replace",
          heading,
          content: sanitized.content,
        });
      }
    } else if (op === "add" && !existingHeadings.has(heading)) {
      if (!probeEditsByHeading.has(heading)) {
        probeEditsByHeading.set(heading, {
          op: "add",
          heading,
          content: sanitized.content,
        });
      }
    }
  }
  if (probeEditsByHeading.size === 0) {
    return {
      markdown: finalMarkdown,
      restored: false,
      restoredEntries: [],
      restoredHeadings: [],
    };
  }
  try {
    const probeCandidate = applyMemoryEdits(previous, [
      ...probeEditsByHeading.values(),
    ]);
    const reconciled = reconcileSilentMemoryDeletions(
      previous,
      probeCandidate,
      {},
    );
    return {
      markdown: finalMarkdown,
      restored: reconciled.restored,
      restoredEntries: reconciled.restoredEntries,
      restoredHeadings: reconciled.restoredHeadings,
    };
  } catch {
    return {
      markdown: finalMarkdown,
      restored: false,
      restoredEntries: [],
      restoredHeadings: [],
    };
  }
}

/**
 * Conservative no-loss fallback when consolidation exhausts retries due to
 * invalid ops-diff or malformed edits from a small model:
 * - Never executes `ops`, `delete`, or `forget` edits.
 * - Never overwrites or modifies any existing section body or fenced code block
 *   in `previous`: only appends deduplicated new content.
 * - Preserves accurate `guarded` silent-delete restoration diagnostics so
 *   `agent_memory.silent_delete_restored` is logged whenever the failed
 *   candidate attempted to drop durable lines.
 * - Tracks unconsumed candidates per session when `memoryLimit` fills up and
 *   returns `undefined` on zero progress so waiting candidates are never
 *   silently cleared.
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

  const promptExtractions: readonly ConsolidatePromptExtraction[] = promptMeta
    ?.extractions.length
    ? promptMeta.extractions
    : (promptMeta?.rawMemoryTexts ?? []).map((rawMemory, idx) => ({
        key: `session_${idx}`,
        rawMemory,
      }));
  const beforeBySection = collectBlockKeysBySection(previous);

  // Strategy 1: append-only per-section deduplicated delta from non-destructive
  // edits. Existing section lines, indentation, and fenced code blocks stay
  // byte-for-byte intact, and any uncovered session candidates are returned as
  // unconsumed so they are never silently cleared.
  if (Array.isArray(candidate?.edits) && candidate.edits.length > 0) {
    const seenBySection = new Map<string, Set<string>>();
    for (const [sec, keys] of beforeBySection.entries()) {
      seenBySection.set(sec, new Set(keys));
    }
    const additionsByHeading = new Map<string, string[]>();
    let skippedMalformedEdit = false;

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
        skippedMalformedEdit = true;
        continue;
      }
      const heading = rawEdit.heading
        .trim()
        .replace(/^#+\s*/u, "")
        .trim();
      if (!heading || heading.includes("\n")) {
        skippedMalformedEdit = true;
        continue;
      }
      const sanitized = demoteNestedHeadingsOutsideFences(rawEdit.content);
      if (sanitized.hasUnclosedFence) {
        skippedMalformedEdit = true;
        continue;
      }
      let sectionSeen = seenBySection.get(heading);
      if (!sectionSeen) {
        sectionSeen = new Set<string>();
        seenBySection.set(heading, sectionSeen);
      }
      const blocks = parseAtomicMarkdownBlocks(sanitized.content, {
        defaultSection: heading,
      });
      const bucket = additionsByHeading.get(heading) ?? [];
      for (const block of blocks) {
        if (sectionSeen.has(block.dedupKey)) continue;
        sectionSeen.add(block.dedupKey);
        bucket.push(block.text);
      }
      if (bucket.length > 0) {
        additionsByHeading.set(heading, bucket);
      }
    }

    if (!skippedMalformedEdit && additionsByHeading.size > 0) {
      try {
        const edited = appendItemsToMarkdownSections(
          previous,
          additionsByHeading,
        );
        // Zero authorized forgets -> 100% of existing durable lines survive.
        const guardedBase = reconcileSilentMemoryDeletions(
          previous,
          edited,
          {},
        );
        const antiRes = filterResurrectedMemoryLines(
          previous,
          guardedBase.markdown,
          retiredEntries,
          promptMeta?.evidenceTexts ?? [],
          { nowMs },
        );
        const afterBySection = collectBlockKeysBySection(antiRes.markdown);
        const addedLinesCount = countAddedSectionScopedBlocks(
          beforeBySection,
          afterBySection,
        );
        if (addedLinesCount > 0 && utf8Bytes(antiRes.markdown) <= memoryLimit) {
          const attempted = detectAttemptedSilentDeletions(
            previous,
            candidate.edits,
            antiRes.markdown,
          );
          const guarded: SilentDeleteReconcileResult = attempted.restored
            ? attempted
            : { ...guardedBase, markdown: antiRes.markdown };
          const coverage = computeUnconsumedExtractionsAfterPersisted(
            promptExtractions,
            antiRes.markdown,
            antiRes.blocked,
          );
          return {
            markdown: antiRes.markdown,
            summary: candidateSummary,
            strategy: "safe_edits_only",
            guarded,
            restoredCount: guarded.restoredEntries.length,
            droppedOpsCount,
            droppedDestructiveEditsCount,
            addedLinesCount,
            blocked: antiRes.blocked,
            unconsumedBySession: coverage.unconsumedBySession,
            hasUnconsumedCandidates: coverage.hasUnconsumedCandidates,
          };
        }
      } catch {
        // Fall through to Strategy 2 if append-only edits fail validation.
      }
    }
  }

  // Strategy 2: keep previous memory intact and append non-duplicate durable
  // extraction items per session (preserving section headings when present, or
  // appending into `## Recent Notes` verbatim), keeping unconsumed raw text
  // per session when `memoryLimit` fills up.
  const recentHeading = "Recent Notes";
  const seenBySection = new Map<string, Set<string>>();
  for (const [sec, keys] of beforeBySection.entries()) {
    seenBySection.set(sec, new Set(keys));
  }
  const existingAllKeys = collectAllBlockKeys(previous);
  interface SessionAppendItem {
    readonly sessionKey: string;
    readonly heading: string;
    readonly sourceSection: string;
    readonly text: string;
    readonly rawText: string;
  }
  const sessionItems: SessionAppendItem[] = [];
  for (const ext of promptExtractions) {
    for (const block of parseAtomicMarkdownBlocks(ext.rawMemory, {
      dropEphemeral: true,
      bulletize: true,
    })) {
      const targetHeading = block.section || recentHeading;
      let targetSeen = seenBySection.get(targetHeading);
      if (!targetSeen) {
        targetSeen = new Set<string>();
        seenBySection.set(targetHeading, targetSeen);
      }
      // Deduplicate strictly within the target section when the extraction
      // names a section; for unheaded bullets also skip exact existing lines.
      if (
        targetSeen.has(block.dedupKey) ||
        (!block.section && existingAllKeys.has(block.dedupKey))
      ) {
        continue;
      }
      targetSeen.add(block.dedupKey);
      sessionItems.push({
        sessionKey: ext.key,
        heading: targetHeading,
        sourceSection: block.section,
        text: block.text,
        rawText: block.rawText,
      });
    }
  }
  if (sessionItems.length === 0) {
    // Zero-progress fallback must never silently clear waiting candidates.
    return undefined;
  }

  const keptByHeading = new Map<string, string[]>();
  const unconsumedLists = new Map<
    string,
    { readonly section: string; readonly rawText: string }[]
  >();
  for (const ext of promptExtractions) {
    if (!unconsumedLists.has(ext.key)) {
      unconsumedLists.set(ext.key, []);
    }
  }
  let bestMarkdown = previous;
  let bestBlocked: readonly BlockedResurrection[] = [];
  let budgetExhausted = false;

  for (const item of sessionItems) {
    if (budgetExhausted) {
      unconsumedLists
        .get(item.sessionKey)!
        .push({ section: item.sourceSection, rawText: item.rawText });
      continue;
    }
    const trialByHeading = new Map<string, string[]>();
    for (const [h, arr] of keptByHeading.entries()) {
      trialByHeading.set(h, [...arr]);
    }
    const list = trialByHeading.get(item.heading) ?? [];
    list.push(item.text);
    trialByHeading.set(item.heading, list);
    try {
      const edited = appendItemsToMarkdownSections(previous, trialByHeading);
      const guardedBase = reconcileSilentMemoryDeletions(previous, edited, {});
      const antiRes = filterResurrectedMemoryLines(
        previous,
        guardedBase.markdown,
        retiredEntries,
        promptMeta?.evidenceTexts ?? [],
        { nowMs },
      );
      if (utf8Bytes(antiRes.markdown) > memoryLimit) {
        budgetExhausted = true;
        unconsumedLists
          .get(item.sessionKey)!
          .push({ section: item.sourceSection, rawText: item.rawText });
        continue;
      }
      keptByHeading.set(item.heading, list);
      bestMarkdown = antiRes.markdown;
      bestBlocked = antiRes.blocked;
    } catch {
      unconsumedLists
        .get(item.sessionKey)!
        .push({ section: item.sourceSection, rawText: item.rawText });
    }
  }

  const afterBySection = collectBlockKeysBySection(bestMarkdown);
  const addedLinesCount = countAddedSectionScopedBlocks(
    beforeBySection,
    afterBySection,
  );
  if (addedLinesCount === 0) {
    // Reject zero-progress batch so waiting candidates remain intact.
    return undefined;
  }

  const unconsumedBySession = new Map<string, string>();
  let hasUnconsumedCandidates = false;
  for (const [sessionKey, items] of unconsumedLists.entries()) {
    const joined = formatUnconsumedBlocksWithSections(items);
    unconsumedBySession.set(sessionKey, joined);
    if (joined.length > 0) hasUnconsumedCandidates = true;
  }
  const guarded = detectAttemptedSilentDeletions(
    previous,
    candidate?.edits,
    bestMarkdown,
  );
  return {
    markdown: bestMarkdown,
    summary: candidateSummary,
    strategy: "append_extractions",
    guarded,
    restoredCount: guarded.restoredEntries.length,
    droppedOpsCount,
    droppedDestructiveEditsCount,
    addedLinesCount,
    blocked: bestBlocked,
    unconsumedBySession,
    hasUnconsumedCandidates,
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
  const bounded = buildBoundedAnnotatedMemory(
    document.memory,
    annotatedBudget,
    { markProtected: true },
  );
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
  readonly blocked: readonly BlockedResurrection[];
}

/**
 * Validates and applies an ops-only Dream model response:
 * - `edits` must be empty (ops-only mode prevents section rewrites and silent deletes)
 * - applies validated `L<n>#<hash>` merge/retire/demote ops with optimistic concurrency
 * - enforces 14-day anti-resurrection on `merge.merged_text` rewrites atomically
 * - enforces monotonic non-growth (`afterBytes <= beforeBytes`)
 */
export function verifyDreamCandidate(options: {
  readonly previous: string;
  readonly candidate: Record<string, unknown>;
  readonly expectedMemorySha256: string;
  readonly retiredEntries?: readonly RetiredMemoryEntry[];
  readonly nowMs: number;
}): VerifiedDreamOutput {
  const { previous, candidate, expectedMemorySha256, retiredEntries, nowMs } =
    options;
  if (!Array.isArray(candidate.edits) || candidate.edits.length > 0) {
    throw new InvalidMemoryOutputError(
      "Dream pruning pass is ops-only; edits must be empty",
    );
  }
  const appliedOps = applyMemoryLineOps(previous, candidate.ops, {
    expectedMemorySha256,
    nowMs,
    protectPermanentRules: true,
    antiResurrection: {
      retiredEntries,
      freshEvidenceTexts: [],
    },
  });
  if (
    !verifyProtectedRulesPreserved(
      previous,
      appliedOps.markdown,
      appliedOps.authorizedProtectedDrops,
    )
  ) {
    throw new InvalidMemoryOutputError(
      "Dream pruning pass failed protected permanent rule preservation check",
    );
  }
  if (utf8Bytes(appliedOps.markdown) > utf8Bytes(previous)) {
    throw new InvalidMemoryOutputError(
      "Dream pruning pass must not increase MEMORY.md size",
    );
  }
  return {
    markdown: appliedOps.markdown,
    ops: appliedOps,
    blocked: appliedOps.blockedMergeResurrections,
  };
}

/**
 * Deterministic protected-rule salvage for ops-only Dream passes when a model
 * exhausts validation retries solely because one or more ops targeted locked
 * permanent rules:
 * - Rejects structural violations (non-empty `edits`, invalid `summary`,
 *   unknown/stale line refs, malformed op fields, duplicate targets on
 *   surviving ops, `> 25%` merge+retire cap, or concurrent SHA mismatch) by
 *   returning `undefined` so genuine failures still trip backoff/circuit break.
 * - Atomically skips ONLY ops that violate protected permanent rules, enforces
 *   14-day anti-resurrection on `merge.merged_text` rewrites, applies all
 *   remaining valid non-protected ops, and asserts both protected-rule
 *   preservation and monotonic non-growth (`afterBytes <= beforeBytes`).
 */
export function salvageDreamProtectedOps(options: {
  readonly previous: string;
  readonly candidate: Record<string, unknown> | undefined;
  readonly expectedMemorySha256: string;
  readonly retiredEntries?: readonly RetiredMemoryEntry[];
  readonly nowMs: number;
}): VerifiedDreamOutput | undefined {
  const { previous, candidate, expectedMemorySha256, retiredEntries, nowMs } =
    options;
  if (!candidate) return undefined;
  if (!Array.isArray(candidate.edits) || candidate.edits.length > 0) {
    return undefined;
  }
  if (
    typeof candidate.summary !== "string" ||
    utf8Bytes(candidate.summary) > 8_000
  ) {
    return undefined;
  }
  if (!Array.isArray(candidate.ops) || candidate.ops.length === 0) {
    return undefined;
  }
  try {
    const appliedOps = applyMemoryLineOps(previous, candidate.ops, {
      expectedMemorySha256,
      nowMs,
      protectPermanentRules: true,
      onProtectedViolation: "skip",
      antiResurrection: {
        retiredEntries,
        freshEvidenceTexts: [],
      },
    });
    if (appliedOps.skippedProtectedOps.length === 0) {
      return undefined;
    }
    if (
      !verifyProtectedRulesPreserved(
        previous,
        appliedOps.markdown,
        appliedOps.authorizedProtectedDrops,
      )
    ) {
      return undefined;
    }
    if (utf8Bytes(appliedOps.markdown) > utf8Bytes(previous)) {
      return undefined;
    }
    return {
      markdown: appliedOps.markdown,
      ops: appliedOps,
      blocked: appliedOps.blockedMergeResurrections,
    };
  } catch {
    return undefined;
  }
}

export interface ConsolidateCommitExtras {
  readonly retired_entries?: RetiredMemoryEntry[];
  readonly salvaged_journals?: {
    readonly month_key: string;
    readonly entry_line: string;
    readonly occurred_at: string;
  }[];
}

export interface CommitSidecarsWithStats {
  readonly extras: ConsolidateCommitExtras;
  readonly outboundJournalCount: number;
  readonly newlyRetiredCount: number;
  readonly outboundRetiredCount: number;
}

function deduplicateOutboundJournals(
  entries: readonly {
    readonly monthKey: string;
    readonly entryLine: string;
  }[],
  occurredIso: string,
): {
  readonly month_key: string;
  readonly entry_line: string;
  readonly occurred_at: string;
}[] {
  const out: {
    readonly month_key: string;
    readonly entry_line: string;
    readonly occurred_at: string;
  }[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = `${entry.monthKey}\u0000${normalizeMemoryLine(entry.entryLine)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      month_key: entry.monthKey,
      entry_line: entry.entryLine,
      occurred_at: occurredIso,
    });
  }
  return out;
}

export function buildCommitSidecarsWithStats(options: {
  readonly existingRetired: readonly RetiredMemoryEntry[] | undefined;
  readonly opsResult: ApplyMemoryLineOpsResult | undefined;
  readonly explicitForgetLines: readonly string[];
  readonly nowMs: number;
}): CommitSidecarsWithStats {
  const { existingRetired, opsResult, explicitForgetLines, nowMs } = options;
  const newlyRetired: RetiredMemoryEntry[] = [
    ...(opsResult?.retiredLines ?? []).map((item) =>
      makeRetiredMemoryEntry(item.rawLine, item.reason, nowMs),
    ),
    ...explicitForgetLines.map((line) =>
      makeRetiredMemoryEntry(line, "forgotten", nowMs),
    ),
  ];
  if (newlyRetired.length > MAX_RETIRED_ENTRIES_PER_COMMIT) {
    throw new InvalidMemoryOutputError(
      `Commit produced ${newlyRetired.length} newly retired entries, exceeding the per-commit limit (${MAX_RETIRED_ENTRIES_PER_COMMIT})`,
    );
  }
  if (
    opsResult &&
    opsResult.demotedJournals.length > MAX_SALVAGED_JOURNALS_PER_COMMIT
  ) {
    throw new InvalidMemoryOutputError(
      `Commit produced ${opsResult.demotedJournals.length} demoted journals, exceeding the per-commit limit (${MAX_SALVAGED_JOURNALS_PER_COMMIT})`,
    );
  }
  const newlyRetiredCount = new Set(
    newlyRetired.map((entry) => entry.fingerprint),
  ).size;
  const nextRetiredEntries =
    newlyRetired.length > 0
      ? mergeRetiredEntries(existingRetired, newlyRetired, nowMs)
      : undefined;
  // Without a new sidecar, the published document carries its ledger forward.
  const outboundRetiredCount =
    (nextRetiredEntries ?? existingRetired)?.length ?? 0;
  const occurredIso = new Date(nowMs).toISOString();
  const dedupedJournals =
    opsResult && opsResult.demotedJournals.length > 0
      ? deduplicateOutboundJournals(opsResult.demotedJournals, occurredIso)
      : [];
  const demotedJournals =
    dedupedJournals.length > 0 ? dedupedJournals : undefined;
  return {
    extras: {
      ...(nextRetiredEntries ? { retired_entries: nextRetiredEntries } : {}),
      ...(demotedJournals ? { salvaged_journals: demotedJournals } : {}),
    },
    outboundJournalCount: dedupedJournals.length,
    newlyRetiredCount,
    outboundRetiredCount,
  };
}

export function buildConsolidateCommitExtras(options: {
  readonly existingRetired: readonly RetiredMemoryEntry[] | undefined;
  readonly opsResult: ApplyMemoryLineOpsResult | undefined;
  readonly explicitForgetLines: readonly string[];
  readonly nowMs: number;
}): ConsolidateCommitExtras {
  return buildCommitSidecarsWithStats(options).extras;
}

export function parseConsolidatePromptMetadata(
  prompt: string,
): ConsolidatePromptMetadata {
  try {
    const parsed: unknown = JSON.parse(prompt);
    if (!isRecord(parsed)) {
      return { evidenceTexts: [], rawMemoryTexts: [], extractions: [] };
    }
    const baseMemorySha256 =
      typeof parsed.base_memory_sha256 === "string" &&
      /^[a-f0-9]{64}$/u.test(parsed.base_memory_sha256)
        ? parsed.base_memory_sha256
        : undefined;
    const evidenceTexts: string[] = [];
    const rawMemoryTexts: string[] = [];
    const extractions: ConsolidatePromptExtraction[] = [];
    if (Array.isArray(parsed.extractions)) {
      for (let i = 0; i < parsed.extractions.length; i += 1) {
        const item = parsed.extractions[i];
        if (!isRecord(item)) continue;
        const key =
          typeof item.key === "string" && item.key.length > 0
            ? item.key
            : `session_${i}`;
        if (typeof item.raw_memory === "string" && item.raw_memory.trim()) {
          evidenceTexts.push(item.raw_memory);
          rawMemoryTexts.push(item.raw_memory);
          extractions.push({ key, rawMemory: item.raw_memory });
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
      extractions,
    };
  } catch {
    return { evidenceTexts: [], rawMemoryTexts: [], extractions: [] };
  }
}

function combineExplicitForgetOptions(
  fromEdits: ExplicitForgetOptions,
  fromOps: readonly ScopedForgottenLine[],
): ExplicitForgetOptions {
  if (fromOps.length === 0) return fromEdits;
  return {
    ...(fromEdits.forgottenLines
      ? { forgottenLines: fromEdits.forgottenLines }
      : {}),
    ...(fromEdits.forgottenSectionLines
      ? { forgottenSectionLines: fromEdits.forgottenSectionLines }
      : {}),
    ...(fromEdits.forgottenHeadings
      ? { forgottenHeadings: fromEdits.forgottenHeadings }
      : {}),
    authorizedExactSectionLines: [
      ...(fromEdits.authorizedExactSectionLines ?? []),
      ...fromOps,
    ],
  };
}

function mergeRetiredEntries(
  existing: readonly RetiredMemoryEntry[] | undefined,
  additions: readonly RetiredMemoryEntry[],
  nowMs: number,
): RetiredMemoryEntry[] {
  const byFp = new Map<string, RetiredMemoryEntry>();
  // Prioritize newly retired/forgotten/salvaged entries first so a full 500-slot
  // ledger never evicts the current batch's entries and lets them resurrect.
  for (const entry of additions) {
    byFp.set(entry.fingerprint, entry);
  }
  const activeExisting = activeRetiredEntries(existing, nowMs).sort(
    (a, b) => (Date.parse(b.retired_at) || 0) - (Date.parse(a.retired_at) || 0),
  );
  for (const entry of activeExisting) {
    if (!byFp.has(entry.fingerprint)) {
      byFp.set(entry.fingerprint, entry);
    }
  }
  return [...byFp.values()].slice(0, MAX_RETIRED_ENTRIES_PER_COMMIT);
}
