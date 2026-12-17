import { sha256Hex } from "@linger/service-kit/node";
import {
  memoryLineFingerprint,
  nextFenceState,
  normalizeMemoryLine,
} from "./anti-resurrection.js";
import { InvalidMemoryOutputError } from "./sections.js";

export {
  ANTI_RESURRECTION_WINDOW_MS,
  GROUNDING_EVIDENCE_THRESHOLD,
  RETIRED_SIMILARITY_THRESHOLD,
  activeRetiredEntries,
  canonicalSimilarityText,
  evidenceGroundingScore,
  filterResurrectedMemoryLines,
  makeRetiredMemoryEntry,
  memoryLineFingerprint,
  memoryLineSimilarity,
  type AntiResurrectionResult,
  type BlockedResurrection,
  type RetiredMemoryEntry,
} from "./anti-resurrection.js";

/** Maximum status lines salvaged deterministically in one Stage-0 pass. */
export const MAX_SALVAGED_LINES_PER_PASS = 1_000;

/** Maximum share of durable lines removable via merge + retire in one pass. */
export const MAX_OPS_MERGE_RETIRE_RATIO = 0.25;

const HEADING = /^## +(.*\S)\s*$/u;
const DOC_TITLE = /^# +\S/u;
const ISO_DATE_PREFIX = /^\s*[-*]\s+(\d{4}-\d{2}-\d{2})\b/u;
const ANY_ISO_DATE = /\b(\d{4}-\d{2})-\d{2}\b/u;
const LINE_REF_PATTERN = /^L([1-9]\d*)#([a-f0-9]{4})$/u;
const MONTH_KEY_PATTERN = /^\d{4}-\d{2}$/u;

// Durable preference/policy terms exempt a line from deterministic status-line
// salvage so long-lived rules are never mistaken for transient work status.
const SALVAGE_EXEMPTION_PATTERN =
  /\b(?:always|never|prefer(?:s|red)?|rule|policy|convention|invariant|guideline|standard|must\s+not|do\s+not|don't|default\s+to)\b/iu;

// Structural ephemeral work-state markers inspired by Orca's Stage-0 salvage
// detector. A line must match at least 2 distinct markers and carry no
// exemption term to be salvaged without LLM intervention.
const EPHEMERAL_MARKER_PATTERNS: readonly RegExp[] = [
  // 1. Pull request numbers or GitHub PR URLs
  /(?:^|[\s([,])(?:PR\s*#\d+|https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+)/iu,
  // 2. 7-40 char hex commit SHAs (require both hex letter and digit, or commit/sha prefix)
  /(?:\b(?:commit|sha|rev|head)\s+[0-9a-f]{7,40}\b|\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b)/iu,
  // 3. Task, dispatch, run, context, workflow, or work-item IDs
  /(?:\b(?:ctx|msg|task|dispatch|term|wf|run|wi)_[A-Za-z0-9_-]{4,}\b|\bwork[- ]?item\s*#\d+\b|\bitem\s*#\d+\b)/iu,
  // 4. Ticket / issue / review item identifiers (e.g. ENG-123, UX-D1)
  /(?:\b[A-Z]{2,6}-\d{1,6}\b|\bUX-[A-Z]\d+\b)/u,
  // 5. Review round or attempt counters
  /(?:\bround\s+\d+\b|\bpass\s+#?\d+\b|\battempt\s+#?\d+\b)/iu,
  // 6. Transient CI, merge, or branch delivery states
  /\b(?:CI\s+(?:green|red|pass(?:ed|ing)?|fail(?:ed|ing)?|running)|merged|draft\s+PR|head\s+at|rebased\s+onto|checks?\s+(?:green|red|passing|failing))\b/iu,
  // 7. Ephemeral pending/waiting/blocked status states
  /\b(?:pending(?:\s+(?:review|merge|CI|approval|checks?))?|waiting\s+(?:on|for)\s+(?:CI|review|merge|approval|reply|checks?)|blocked\s+on\s+(?:PR|CI|review)|in[- ]progress)\b/iu,
  // 8. Dated bulleted log line (`- YYYY-MM-DD ...`)
  ISO_DATE_PREFIX,
];

/** One durable memory line salvaged deterministically to a monthly journal. */
export interface SalvagedStatusLine {
  readonly section: string;
  readonly rawLine: string;
  readonly normalizedLine: string;
  readonly monthKey: string;
  readonly journalLine: string;
  readonly fingerprint: string;
  readonly markerCount: number;
}

/** Result of Stage-0 deterministic status-line salvage on MEMORY.md. */
export interface Stage0SalvageResult {
  readonly cleanedMemory: string;
  readonly salvaged: readonly SalvagedStatusLine[];
}

/** One line in MEMORY.md annotated with its stable `L<n>#<hash>` reference. */
export interface AnnotatedMemoryLine {
  readonly ref: string;
  readonly lineNumber: number;
  readonly hash: string;
  readonly section: string;
  readonly rawLine: string;
  readonly normalizedLine: string;
}

/** Result of tagging durable MEMORY.md lines for line-hash Ops-Diff mode. */
export interface AnnotatedMemoryDocument {
  readonly annotatedMarkdown: string;
  readonly lines: readonly AnnotatedMemoryLine[];
  readonly byRef: ReadonlyMap<string, AnnotatedMemoryLine>;
  readonly totalDurableLines: number;
  readonly memorySha256: string;
}

/** Structured compact tidy-up operation referencing `L<n>#<hash>` line IDs. */
export type MemoryLineOp =
  | {
      readonly op: "merge";
      readonly keep: string;
      readonly drop: readonly string[];
      readonly merged_text?: string;
    }
  | {
      readonly op: "retire";
      readonly target: string;
      readonly reason?: string;
    }
  | {
      readonly op: "demote";
      readonly target: string;
      readonly month_key?: string;
    };

/** Outcome of validating and applying compact line-hash ops to MEMORY.md. */
export interface ApplyMemoryLineOpsResult {
  readonly markdown: string;
  readonly retiredLines: readonly {
    readonly section: string;
    readonly rawLine: string;
    readonly normalizedLine: string;
    readonly fingerprint: string;
    readonly reason: "retired" | "salvaged";
  }[];
  readonly demotedJournals: readonly {
    readonly monthKey: string;
    readonly entryLine: string;
  }[];
  readonly authorizedRemovedSectionLines: readonly {
    readonly section: string;
    readonly line: string;
  }[];
  readonly mergeAndRetireCount: number;
  readonly demoteCount: number;
}

function isDurableLine(line: string, inFence: boolean): boolean {
  if (inFence) return false;
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (HEADING.test(line) || DOC_TITLE.test(line)) return false;
  return true;
}

/** Computes the 4-char line hash used in `L<n>#<hash>` references. */
export function memoryLineShortHash(line: string): string {
  return sha256Hex(normalizeMemoryLine(line)).slice(0, 4);
}

/** Counts distinct ephemeral work-state markers present on one line. */
export function countEphemeralStatusMarkers(line: string): number {
  let count = 0;
  for (const pattern of EPHEMERAL_MARKER_PATTERNS) {
    if (pattern.test(line)) count += 1;
  }
  return count;
}

/** Reports whether a line qualifies for zero-LLM Stage-0 status-line salvage. */
export function isEphemeralStatusLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (HEADING.test(line) || DOC_TITLE.test(line)) return false;
  if (SALVAGE_EXEMPTION_PATTERN.test(trimmed)) return false;
  return countEphemeralStatusMarkers(trimmed) >= 2;
}

function formatUtcMonthKey(nowMs: number): string {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

function formatUtcDate(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function extractMonthKey(line: string, fallbackMonthKey: string): string {
  const match = ANY_ISO_DATE.exec(line);
  if (match?.[1] && MONTH_KEY_PATTERN.test(match[1])) {
    return match[1];
  }
  return fallbackMonthKey;
}

function formatSalvagedJournalLine(line: string, fallbackDate: string): string {
  const collapsed = line.trim().replace(/\s+/gu, " ");
  let formatted: string;
  if (ISO_DATE_PREFIX.test(collapsed)) {
    formatted = collapsed.replace(/^\*\s+/u, "- ");
  } else {
    const strippedBullet = collapsed.replace(/^[-*]\s+/u, "");
    formatted = `- ${fallbackDate} ${strippedBullet}`;
  }
  if (formatted.length > 1000) {
    return `${formatted.slice(0, 997)}...`;
  }
  return formatted;
}

/**
 * Stage-0 deterministic status-line salvage (0 LLM tokens).
 * Scans MEMORY.md outside fenced code blocks and headings, moves ephemeral
 * work-state lines matching >= 2 markers (and no preference exemption terms)
 * into monthly journal entries, and strips them from the returned Markdown.
 */
export function salvageEphemeralStatusLines(
  markdown: string,
  options: { readonly nowMs?: number; readonly maxLines?: number } = {},
): Stage0SalvageResult {
  if (!markdown.trim()) {
    return { cleanedMemory: markdown, salvaged: [] };
  }
  const nowMs = options.nowMs ?? Date.now();
  const maxLines = options.maxLines ?? MAX_SALVAGED_LINES_PER_PASS;
  const fallbackMonth = formatUtcMonthKey(nowMs);
  const fallbackDate = formatUtcDate(nowMs);

  const lines = markdown.split("\n");
  const kept: string[] = [];
  const salvaged: SalvagedStatusLine[] = [];
  let fence: string | undefined;
  let section = "";

  for (const line of lines) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (state.isFenceLine || fence !== undefined) {
      kept.push(line);
      continue;
    }
    const headingMatch = HEADING.exec(line);
    if (headingMatch?.[1]) {
      section = headingMatch[1].trim();
      kept.push(line);
      continue;
    }
    if (
      salvaged.length < maxLines &&
      isDurableLine(line, false) &&
      isEphemeralStatusLine(line)
    ) {
      const normalizedLine = normalizeMemoryLine(line);
      const monthKey = extractMonthKey(normalizedLine, fallbackMonth);
      const journalLine = formatSalvagedJournalLine(
        normalizedLine,
        fallbackDate,
      );
      salvaged.push({
        section,
        rawLine: line,
        normalizedLine,
        monthKey,
        journalLine,
        fingerprint: memoryLineFingerprint(normalizedLine),
        markerCount: countEphemeralStatusMarkers(normalizedLine),
      });
      continue;
    }
    kept.push(line);
  }

  if (salvaged.length === 0) {
    return { cleanedMemory: markdown, salvaged: [] };
  }

  return {
    cleanedMemory: kept.join("\n"),
    salvaged,
  };
}

/**
 * Annotates every durable content line in MEMORY.md with a stable `L<n>#<hash>`
 * tag for compact zero-tool Ops-Diff consolidation.
 */
export function annotateMemoryLines(markdown: string): AnnotatedMemoryDocument {
  const memorySha256 = sha256Hex(markdown);
  if (!markdown) {
    return {
      annotatedMarkdown: "",
      lines: [],
      byRef: new Map(),
      totalDurableLines: 0,
      memorySha256,
    };
  }
  const rawLines = markdown.split("\n");
  const annotatedOutput: string[] = [];
  const annotatedLines: AnnotatedMemoryLine[] = [];
  const byRef = new Map<string, AnnotatedMemoryLine>();
  let fence: string | undefined;
  let section = "";

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const lineNumber = i + 1;
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (state.isFenceLine || fence !== undefined) {
      annotatedOutput.push(line);
      continue;
    }
    const headingMatch = HEADING.exec(line);
    if (headingMatch?.[1]) {
      section = headingMatch[1].trim();
      annotatedOutput.push(line);
      continue;
    }
    if (!isDurableLine(line, false)) {
      annotatedOutput.push(line);
      continue;
    }
    const normalizedLine = normalizeMemoryLine(line);
    const hash = memoryLineShortHash(normalizedLine);
    const ref = `L${lineNumber}#${hash}`;
    const entry: AnnotatedMemoryLine = {
      ref,
      lineNumber,
      hash,
      section,
      rawLine: line,
      normalizedLine,
    };
    annotatedLines.push(entry);
    byRef.set(ref, entry);
    annotatedOutput.push(`[${ref}] ${line}`);
  }

  return {
    annotatedMarkdown: annotatedOutput.join("\n"),
    lines: annotatedLines,
    byRef,
    totalDurableLines: annotatedLines.length,
    memorySha256,
  };
}

function resolveLineRef(
  annotated: AnnotatedMemoryDocument,
  rawRef: unknown,
  label: string,
): AnnotatedMemoryLine {
  if (typeof rawRef !== "string" || !LINE_REF_PATTERN.test(rawRef.trim())) {
    throw new InvalidMemoryOutputError(
      `Invalid memory line ref (${label}): ${String(rawRef)}`,
    );
  }
  const ref = rawRef.trim();
  const entry = annotated.byRef.get(ref);
  if (!entry) {
    throw new InvalidMemoryOutputError(
      `Unknown or stale memory line ref (${label}): ${ref}`,
    );
  }
  return entry;
}

/**
 * Validates and applies compact line-hash Ops-Diff instructions (`merge`,
 * `retire`, `demote`) against `markdown`, enforcing:
 * - exact `L<n>#<hash>` existence and hash integrity
 * - optional optimistic concurrency check against `expectedMemorySha256`
 * - no duplicate/conflicting targets across ops
 * - strict <= 25% cap on `merge + retire` removals per pass (`demote` uncapped)
 */
export function applyMemoryLineOps(
  markdown: string,
  ops: unknown,
  options: {
    readonly expectedMemorySha256?: string;
    readonly nowMs?: number;
    readonly maxMergeRetireRatio?: number;
  } = {},
): ApplyMemoryLineOpsResult {
  if (ops === undefined || ops === null) {
    return {
      markdown,
      retiredLines: [],
      demotedJournals: [],
      authorizedRemovedSectionLines: [],
      mergeAndRetireCount: 0,
      demoteCount: 0,
    };
  }
  if (!Array.isArray(ops)) {
    throw new InvalidMemoryOutputError("ops must be a list");
  }
  if (ops.length === 0) {
    return {
      markdown,
      retiredLines: [],
      demotedJournals: [],
      authorizedRemovedSectionLines: [],
      mergeAndRetireCount: 0,
      demoteCount: 0,
    };
  }
  const annotated = annotateMemoryLines(markdown);
  if (
    options.expectedMemorySha256 !== undefined &&
    annotated.memorySha256 !== options.expectedMemorySha256
  ) {
    throw new InvalidMemoryOutputError(
      "Memory changed concurrently before ops-diff could be applied",
    );
  }

  const nowMs = options.nowMs ?? Date.now();
  const fallbackMonth = formatUtcMonthKey(nowMs);
  const fallbackDate = formatUtcDate(nowMs);
  const maxRatio = options.maxMergeRetireRatio ?? MAX_OPS_MERGE_RETIRE_RATIO;

  const claimedLines = new Set<number>();
  const removals = new Set<number>();
  const replacements = new Map<number, string>();
  const retiredLines: {
    readonly section: string;
    readonly rawLine: string;
    readonly normalizedLine: string;
    readonly fingerprint: string;
    readonly reason: "retired" | "salvaged";
  }[] = [];
  const demotedJournals: {
    readonly monthKey: string;
    readonly entryLine: string;
  }[] = [];
  const authorizedRemovedSectionLines: {
    readonly section: string;
    readonly line: string;
  }[] = [];

  let mergeAndRetireCount = 0;
  let demoteCount = 0;

  const claim = (entry: AnnotatedMemoryLine, label: string): void => {
    if (claimedLines.has(entry.lineNumber)) {
      throw new InvalidMemoryOutputError(
        `Memory line targeted twice (${label}): ${entry.ref}`,
      );
    }
    claimedLines.add(entry.lineNumber);
  };

  for (const rawOp of ops as unknown[]) {
    if (!rawOp || typeof rawOp !== "object") {
      throw new InvalidMemoryOutputError("Invalid memory line op");
    }
    const record = rawOp as Record<string, unknown>;
    const op = record.op;
    if (op === "merge") {
      const keepEntry = resolveLineRef(annotated, record.keep, "merge.keep");
      claim(keepEntry, "merge.keep");
      if (!Array.isArray(record.drop) || record.drop.length === 0) {
        throw new InvalidMemoryOutputError(
          `merge op requires at least one drop line ref: ${keepEntry.ref}`,
        );
      }
      if (record.merged_text !== undefined && record.merged_text !== null) {
        if (typeof record.merged_text !== "string") {
          throw new InvalidMemoryOutputError(
            `merge.merged_text must be a string: ${keepEntry.ref}`,
          );
        }
        const cleaned = record.merged_text.trim();
        if (
          !cleaned ||
          cleaned.includes("\n") ||
          HEADING.test(cleaned) ||
          DOC_TITLE.test(cleaned)
        ) {
          throw new InvalidMemoryOutputError(
            `merge.merged_text must be a single non-heading line: ${keepEntry.ref}`,
          );
        }
        if (normalizeMemoryLine(cleaned) !== keepEntry.normalizedLine) {
          replacements.set(keepEntry.lineNumber, cleaned);
          authorizedRemovedSectionLines.push({
            section: keepEntry.section,
            line: keepEntry.rawLine,
          });
        }
      }
      for (const dropRef of record.drop) {
        const dropEntry = resolveLineRef(annotated, dropRef, "merge.drop");
        claim(dropEntry, "merge.drop");
        removals.add(dropEntry.lineNumber);
        mergeAndRetireCount += 1;
        authorizedRemovedSectionLines.push({
          section: dropEntry.section,
          line: dropEntry.rawLine,
        });
      }
      continue;
    }
    if (op === "retire") {
      const targetEntry = resolveLineRef(
        annotated,
        record.target,
        "retire.target",
      );
      claim(targetEntry, "retire.target");
      removals.add(targetEntry.lineNumber);
      mergeAndRetireCount += 1;
      authorizedRemovedSectionLines.push({
        section: targetEntry.section,
        line: targetEntry.rawLine,
      });
      retiredLines.push({
        section: targetEntry.section,
        rawLine: targetEntry.rawLine,
        normalizedLine: targetEntry.normalizedLine,
        fingerprint: memoryLineFingerprint(targetEntry.normalizedLine),
        reason: "retired",
      });
      continue;
    }
    if (op === "demote") {
      const targetEntry = resolveLineRef(
        annotated,
        record.target,
        "demote.target",
      );
      claim(targetEntry, "demote.target");
      let monthKey = extractMonthKey(targetEntry.normalizedLine, fallbackMonth);
      if (record.month_key !== undefined && record.month_key !== null) {
        if (
          typeof record.month_key !== "string" ||
          !MONTH_KEY_PATTERN.test(record.month_key.trim())
        ) {
          const detail =
            typeof record.month_key === "string"
              ? record.month_key
              : typeof record.month_key;
          throw new InvalidMemoryOutputError(
            `Invalid demote month_key: ${detail}`,
          );
        }
        monthKey = record.month_key.trim();
      }
      removals.add(targetEntry.lineNumber);
      demoteCount += 1;
      authorizedRemovedSectionLines.push({
        section: targetEntry.section,
        line: targetEntry.rawLine,
      });
      demotedJournals.push({
        monthKey,
        entryLine: formatSalvagedJournalLine(
          targetEntry.normalizedLine,
          fallbackDate,
        ),
      });
      retiredLines.push({
        section: targetEntry.section,
        rawLine: targetEntry.rawLine,
        normalizedLine: targetEntry.normalizedLine,
        fingerprint: memoryLineFingerprint(targetEntry.normalizedLine),
        reason: "salvaged",
      });
      continue;
    }
    throw new InvalidMemoryOutputError(`Unknown memory line op: ${String(op)}`);
  }

  // Enforce the <= 25% merge+retire cap per pass (demote is uncapped).
  if (
    mergeAndRetireCount > 0 &&
    (annotated.totalDurableLines === 0 ||
      mergeAndRetireCount / annotated.totalDurableLines > maxRatio + 1e-9)
  ) {
    throw new InvalidMemoryOutputError(
      `Ops-diff merge+retire removed ${mergeAndRetireCount} of ${annotated.totalDurableLines} lines, exceeding the ${Math.round(maxRatio * 100)}% per-pass cap`,
    );
  }

  const rawLines = markdown.split("\n");
  const nextLines: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNumber = i + 1;
    if (removals.has(lineNumber)) continue;
    nextLines.push(replacements.get(lineNumber) ?? rawLines[i]!);
  }

  return {
    markdown: nextLines.join("\n"),
    retiredLines,
    demotedJournals,
    authorizedRemovedSectionLines,
    mergeAndRetireCount,
    demoteCount,
  };
}
