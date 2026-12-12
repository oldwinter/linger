import { isRecord } from "@linger/service-kit";
import { sha256Hex } from "@linger/service-kit/node";
import {
  nextFenceState,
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
} from "./sections.js";
import {
  activeRetiredEntries,
  annotateMemoryLines,
  applyMemoryLineOps,
  filterResurrectedMemoryLines,
  makeRetiredMemoryEntry,
  salvageEphemeralStatusLines,
  type ApplyMemoryLineOpsResult,
  type BlockedResurrection,
  type RetiredMemoryEntry,
} from "./tidyup.js";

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
  const { agentId, document, memory, nowMs, signal, logger, memoryTurnGuard } =
    options;
  const salvageResult = salvageEphemeralStatusLines(document.memory, { nowMs });
  if (salvageResult.salvaged.length === 0) return document;
  const beforeBytes = utf8Bytes(document.memory);
  const afterBytes = utf8Bytes(salvageResult.cleanedMemory);
  const occurredIso = new Date(nowMs).toISOString();
  const mergedRetired = mergeRetiredEntries(
    document.retired_entries,
    salvageResult.salvaged.map((item) =>
      makeRetiredMemoryEntry(item.normalizedLine, "salvaged", nowMs),
    ),
    nowMs,
  );
  const updated = await memory.commit(
    agentId,
    {
      ...document,
      memory: salvageResult.cleanedMemory,
      salvaged_journals: salvageResult.salvaged.map((item) => ({
        month_key: item.monthKey,
        entry_line: item.journalLine,
        occurred_at: occurredIso,
      })),
      retired_entries: mergedRetired,
      revision_source: "salvage",
    },
    signal,
  );
  memoryTurnGuard?.captureBaseline(agentId, updated.memory);
  memoryTurnGuard?.captureRetiredEntries(
    agentId,
    updated.retired_entries ?? mergedRetired,
  );
  logger.log("info", "agent_memory.stage0_salvaged", {
    agentId,
    salvagedCount: salvageResult.salvaged.length,
    bytesSaved: Math.max(0, beforeBytes - afterBytes),
  });
  return updated;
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
  if (
    previousMemory.memory === document.memory &&
    document.memory.trim().length > 0
  ) {
    const candidateAnnotated = annotateMemoryLines(
      document.memory,
    ).annotatedMarkdown;
    const withAnnotatedShell = utf8Bytes(
      JSON.stringify({
        previous: previousMemory,
        annotated_memory: candidateAnnotated,
        memory_sections: memorySections,
        base_revision: baseRevision,
        base_memory_sha256: baseMemorySha256,
        extractions: [],
        max_memory_bytes: memoryLimit,
      }),
    );
    if (
      consolidateOverhead + withAnnotatedShell <=
      Math.floor((inputBudget * 3) / 4)
    ) {
      annotatedMemory = candidateAnnotated;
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
  if (utf8Bytes(antiRes.markdown) > memoryLimit) {
    throw new InvalidMemoryOutputError("Memory exceeds its limit");
  }
  return {
    markdown: antiRes.markdown,
    guarded,
    ops: appliedOps,
    blocked: antiRes.blocked,
    forgottenLines: collectExplicitForgottenTexts(explicitForgets),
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
    if (!isRecord(parsed)) return { evidenceTexts: [] };
    const baseMemorySha256 =
      typeof parsed.base_memory_sha256 === "string" &&
      /^[a-f0-9]{64}$/u.test(parsed.base_memory_sha256)
        ? parsed.base_memory_sha256
        : undefined;
    const evidenceTexts: string[] = [];
    if (Array.isArray(parsed.extractions)) {
      for (const item of parsed.extractions) {
        if (!isRecord(item)) continue;
        if (typeof item.raw_memory === "string" && item.raw_memory.trim()) {
          evidenceTexts.push(item.raw_memory);
        }
        if (typeof item.summary === "string" && item.summary.trim()) {
          evidenceTexts.push(item.summary);
        }
      }
    }
    return {
      ...(baseMemorySha256 ? { baseMemorySha256 } : {}),
      evidenceTexts,
    };
  } catch {
    return { evidenceTexts: [] };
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
