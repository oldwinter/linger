import { sha256Hex } from "@linger/service-kit/node";
import {
  activeRetiredEntries,
  exactPreservedLineKey,
  matchResurrectedMemoryLine,
  memoryLineFingerprint,
  nextFenceState,
  normalizeMemoryLine,
  type BlockedResurrection,
  type RetiredMemoryEntry,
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
  legacyMemoryLineFingerprint,
  makeRetiredMemoryEntry,
  matchResurrectedMemoryLine,
  memoryLineFingerprint,
  memoryLineSimilarity,
  type AntiResurrectionResult,
  type BlockedResurrection,
  type RetiredMemoryEntry,
} from "./anti-resurrection.js";

/** Maximum status lines salvaged deterministically in one Stage-0 pass. */
export const MAX_SALVAGED_LINES_PER_PASS = 1_000;

/** Maximum salvaged_journals entries accepted by TeamHub in a single commit. */
export const MAX_SALVAGED_JOURNALS_PER_COMMIT = 1_000;

/** Maximum retired_entries records accepted by TeamHub in a single commit. */
export const MAX_RETIRED_ENTRIES_PER_COMMIT = 500;

/** Maximum UTF-8 byte length accepted by TeamHub for salvaged_journals[].entry_line. */
export const MAX_SALVAGED_JOURNAL_ENTRY_BYTES = 1_000;

/** Maximum share of durable lines removable via merge + retire in one pass. */
export const MAX_OPS_MERGE_RETIRE_RATIO = 0.25;

/**
 * Thrown by strict `applyMemoryLineOps` when every structural check passed
 * and the ONLY validation failure(s) were protected permanent rule violations.
 */
export class ProtectedRuleViolationError extends InvalidMemoryOutputError {
  readonly violations: readonly ProtectedMemoryOpViolation[];

  constructor(
    message: string,
    violations: readonly ProtectedMemoryOpViolation[],
  ) {
    super(message);
    this.name = "ProtectedRuleViolationError";
    this.violations = violations;
  }
}

const PROMPT_LINE_REF_PREFIX =
  /^(?:[-*][ \t]+)?\[\s*l[1-9]\d*#[0-9a-f]{4}\s*\]/iu;
const PROMPT_PROTECTED_PREFIX = /^(?:[-*][ \t]+)?\[\s*protected\s*\]/iu;

function hasPromptLineRefPrefix(line: string): boolean {
  return PROMPT_LINE_REF_PREFIX.test(line.trimStart());
}

function hasPromptProtectedPrefix(line: string): boolean {
  return PROMPT_PROTECTED_PREFIX.test(line.trimStart());
}

const HEADING = /^## +(.*\S)\s*$/u;
const DOC_TITLE = /^# +\S/u;
const ISO_DATE_PREFIX = /^\s*[-*]\s+(\d{4}-\d{2}-\d{2})\b/u;
const ANY_ISO_DATE = /\b(\d{4}-\d{2})-\d{2}\b/u;
const LINE_REF_PATTERN = /^L([1-9]\d*)#([a-f0-9]{4})$/u;
const MONTH_KEY_PATTERN = /^\d{4}-\d{2}$/u;

// Durable preference/policy/requirement terms exempt a line from deterministic
// status-line salvage and automated Dream retirement so long-lived rules are
// never mistaken for transient work status.
const SALVAGE_EXEMPTION_PATTERN =
  /\b(?:always|never|prefer(?:s|red)?|rule|policy|convention|invariant|guideline|standard|must(?:\s+not)?|do\s+not|don't|default\s+to|require(?:s|d)?|pinned?|forbidden|prohibited|redline)\b/iu;

const EXPLICIT_PERMANENT_TAG_PATTERN =
  /\[(?:permanent|pinned?|protected|keep|locked|immutable)\]|<!--\s*(?:permanent|pinned?|protected)\s*-->/iu;

const EXPLICIT_PERMANENT_TAG_GLOBAL =
  /\[(?:permanent|pinned?|protected|keep|locked|immutable)\]|<!--\s*(?:permanent|pinned?|protected)\s*-->/giu;

// Case-insensitive toolchain version constraints with strict right-hand version
// boundaries so `1.26.5` never partially matches `1.26.50`.
const TOOLCHAIN_VERSION_PIN_PATTERN =
  /(?:(?:>=|<=|==|~=|\^)\s*v?\d+\.\d+(?:\.\d+)?(?![\d.])|\b[a-z][a-z0-9._-]{1,30}@v?\d+\.\d+(?:\.\d+)?(?![\d.])|\b(?:node(?:\.js)?|go(?:lang)?|pnpm|npm|yarn|bun|python|rust|cargo|java|jdk|postgres(?:ql)?|sqlite|swift|xcode|docker|kubectl|terraform|golangci-lint|typescript|vitest|eslint)\s+v?\d+\.\d+(?:\.\d+)?(?![\d.]))/iu;

const TOOLCHAIN_VERSION_PIN_GLOBAL =
  /(?:(?:>=|<=|==|~=|\^)\s*v?\d+\.\d+(?:\.\d+)?(?![\d.])|\b[a-z][a-z0-9._-]{1,30}@v?\d+\.\d+(?:\.\d+)?(?![\d.])|\b(?:node(?:\.js)?|go(?:lang)?|pnpm|npm|yarn|bun|python|rust|cargo|java|jdk|postgres(?:ql)?|sqlite|swift|xcode|docker|kubectl|terraform|golangci-lint|typescript|vitest|eslint)\s+v?\d+\.\d+(?:\.\d+)?(?![\d.]))/giu;

// Case-sensitive ALL-CAPS environment variable pins (e.g. `GOTOOLCHAIN=go1.26.5`,
// `NODE_ENV=production`). Deliberately excludes lowercase `status=done`/`run=123`
// and URL query/fragment parameters (`?page=2`, `&PAGE=2`, `#PAGE=2`).
const ENV_VAR_PIN_PATTERN =
  /(?<![A-Za-z0-9_?&/#])\b[A-Z][A-Z0-9_]{2,}=[^\s,;)`"'<>|&]+/u;

const ENV_VAR_PIN_GLOBAL =
  /(?<![A-Za-z0-9_?&/#])\b[A-Z][A-Z0-9_]{2,}=[^\s,;)`"'<>|&]+/gu;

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
  // 9. LingerX execution/session runtime IDs and session summary artifact links
  /\b(?:local-run-[a-f0-9]{8,}|room_[a-f0-9]{8,}|agent_[a-f0-9]{8,}|session_summaries\/[a-f0-9]{16,}\.md)\b/iu,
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

/** Result of Stage-0 deterministic status-line salvage and deduplication on MEMORY.md. */
export interface Stage0SalvageResult {
  readonly cleanedMemory: string;
  readonly salvaged: readonly SalvagedStatusLine[];
  readonly dedupedCount: number;
}

/** One line in MEMORY.md annotated with its stable `L<n>#<hash>` reference. */
export interface AnnotatedMemoryLine {
  readonly ref: string;
  readonly lineNumber: number;
  readonly hash: string;
  readonly section: string;
  readonly rawLine: string;
  readonly normalizedLine: string;
  readonly protected: boolean;
}

/** Options controlling how `annotateMemoryLines` renders `annotatedMarkdown`. */
export interface AnnotateMemoryLinesOptions {
  /**
   * When true, prefixes lines classified as protected permanent rules by
   * `isProtectedPermanentMemoryLine` with `[PROTECTED]` in `annotatedMarkdown`
   * without altering `ref`, `hash`, `rawLine`, `normalizedLine`, or `memorySha256`.
   */
  readonly markProtected?: boolean;
}

/** Category of protected-rule violation detected during Dream ops validation. */
export type ProtectedMemoryOpViolationKind =
  | "merge_rewrite"
  | "merge_drop"
  | "retire"
  | "demote";

/** Structured audit record for one op targeting a protected permanent rule. */
export interface ProtectedMemoryOpViolation {
  readonly opIndex: number;
  readonly op: "merge" | "retire" | "demote";
  readonly kind: ProtectedMemoryOpViolationKind;
  readonly ref: string;
  readonly refs: readonly string[];
  readonly kinds: readonly ProtectedMemoryOpViolationKind[];
  readonly message: string;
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
  /** Number of surviving valid ops applied (1 merge with 2 drops counts as 1). */
  readonly appliedOpsCount: number;
  readonly skippedProtectedOps: readonly ProtectedMemoryOpViolation[];
  readonly blockedMergeResurrections: readonly BlockedResurrection[];
  readonly authorizedProtectedDrops: ReadonlyMap<string, number>;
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

/**
 * Reports whether a durable MEMORY.md line carries explicit permanent
 * protection markers (`[permanent]`, `[pinned]`, `<!-- permanent -->`),
 * structural version/env-var toolchain pins (`Node >=26.5.0`, `Go 1.26.5`,
 * `pnpm@10.5.3`, `GOTOOLCHAIN=go1.26.5`), or standing policy/requirement terms
 * that must not be auto-salvaged as ephemeral status or removed/weakened by
 * automated Dream pruning.
 */
export function isProtectedPermanentMemoryLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return (
    EXPLICIT_PERMANENT_TAG_PATTERN.test(trimmed) ||
    TOOLCHAIN_VERSION_PIN_PATTERN.test(trimmed) ||
    ENV_VAR_PIN_PATTERN.test(trimmed) ||
    SALVAGE_EXEMPTION_PATTERN.test(trimmed)
  );
}

/**
 * Exact body key for protected permanent rule comparison: preserves leading
 * indentation, exact Unicode code points (NO NFKC folding), and exact internal
 * spacing (NO whitespace collapsing), permitting ONLY equivalent single
 * unordered list bullets (`* ` vs `- `) at the same indentation level.
 */
function exactProtectedRuleBody(rawLine: string): string {
  const withoutCr = rawLine.replace(/\r$/u, "");
  return withoutCr.replace(/^([ \t]*)\* /u, "$1- ");
}

function extractProtectedStructuralTokenSet(line: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of line.matchAll(EXPLICIT_PERMANENT_TAG_GLOBAL)) {
    tokens.add(`tag:${match[0].trim().replace(/\s+/gu, " ").toLowerCase()}`);
  }
  for (const match of line.matchAll(TOOLCHAIN_VERSION_PIN_GLOBAL)) {
    tokens.add(`ver:${match[0].trim().replace(/\s+/gu, " ").toLowerCase()}`);
  }
  for (const match of line.matchAll(ENV_VAR_PIN_GLOBAL)) {
    tokens.add(`env:${match[0].replace(/\.+$/u, "")}`);
  }
  return tokens;
}

function equalStringSets(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/**
 * Reports whether `targetLine` is an exact protected-rule equivalent of
 * `sourceLine` without NFKC folding, internal whitespace collapsing, polarity
 * inversions (`Never` -> `Always`), or version-pin tampering (`1.26.5` ->
 * `1.26.50`). Only exact text (at most differing by same-indent `* ` vs `- `
 * unordered bullet marker) and exact structural pin token sets qualify.
 */
export function preservesProtectedRuleSemantics(
  sourceLine: string,
  targetLine: string,
): boolean {
  if (!isProtectedPermanentMemoryLine(targetLine)) return false;
  if (
    exactProtectedRuleBody(sourceLine) !== exactProtectedRuleBody(targetLine)
  ) {
    return false;
  }
  return equalStringSets(
    extractProtectedStructuralTokenSet(sourceLine),
    extractProtectedStructuralTokenSet(targetLine),
  );
}

/**
 * Verifies the post-condition that every protected permanent rule line in
 * `beforeMarkdown` survives in the same section of `afterMarkdown` with exact
 * raw text (no NFKC folding, no whitespace collapsing) and exact multiplicity,
 * accounting only for explicitly authorized same-section duplicate merges.
 */
export function verifyProtectedRulesPreserved(
  beforeMarkdown: string,
  afterMarkdown: string,
  authorizedProtectedDrops?: ReadonlyMap<string, number>,
): boolean {
  const countProtectedLines = (markdown: string): Map<string, number> => {
    const counts = new Map<string, number>();
    let fence: string | undefined;
    let section = "";
    for (const line of markdown.split("\n")) {
      const state = nextFenceState(line, fence);
      fence = state.fence;
      if (state.isFenceLine || fence !== undefined) continue;
      const headingMatch = HEADING.exec(line);
      if (headingMatch?.[1]) {
        section = headingMatch[1].trim();
        continue;
      }
      if (!isDurableLine(line, false)) continue;
      if (!isProtectedPermanentMemoryLine(normalizeMemoryLine(line))) continue;
      const key = `${section}\u0000${line.replace(/\r$/u, "")}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };

  const beforeCounts = countProtectedLines(beforeMarkdown);
  if (beforeCounts.size === 0) return true;
  const afterCounts = countProtectedLines(afterMarkdown);
  for (const [key, beforeCount] of beforeCounts.entries()) {
    const authorizedDrops = authorizedProtectedDrops?.get(key) ?? 0;
    const minRequired = Math.max(0, beforeCount - authorizedDrops);
    const afterCount = afterCounts.get(key) ?? 0;
    if (afterCount < minRequired) return false;
  }
  return true;
}

/** Reports whether a line qualifies for zero-LLM Stage-0 status-line salvage. */
export function isEphemeralStatusLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (HEADING.test(line) || DOC_TITLE.test(line)) return false;
  if (isProtectedPermanentMemoryLine(trimmed)) return false;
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
  if (utf8Length(formatted) <= MAX_SALVAGED_JOURNAL_ENTRY_BYTES) {
    return formatted;
  }
  // Embed an 8-hex deterministic hash of the full untruncated entry so two
  // long lines sharing an identical prefix never collide on monthly dedupe.
  const hash8 = sha256Hex(formatted).slice(0, 8);
  const suffix = `... [#${hash8}]`;
  const budget = MAX_SALVAGED_JOURNAL_ENTRY_BYTES - utf8Length(suffix);
  let low = 0;
  let high = formatted.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Length(formatted.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const lastCode = formatted.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  return `${formatted.slice(0, end)}${suffix}`;
}

/**
 * Stage-0 deterministic pre-pruning (0 LLM tokens).
 * Scans MEMORY.md outside fenced code blocks and headings:
 * 1. Leaves protected permanent rule lines 100% untouched (never deduplicated,
 *    rewritten, or salvaged in Stage-0).
 * 2. Deduplicates exact normalized duplicate non-protected durable lines within
 *    the same section (keeping the first).
 * 3. Moves ephemeral work-state lines matching >= 2 structural markers (and no
 *    preference exemption terms) into monthly journal entries.
 */
export function salvageEphemeralStatusLines(
  markdown: string,
  options: { readonly nowMs?: number; readonly maxLines?: number } = {},
): Stage0SalvageResult {
  if (!markdown.trim()) {
    return { cleanedMemory: markdown, salvaged: [], dedupedCount: 0 };
  }
  const nowMs = options.nowMs ?? Date.now();
  const maxLines = options.maxLines ?? MAX_SALVAGED_LINES_PER_PASS;
  const fallbackMonth = formatUtcMonthKey(nowMs);
  const fallbackDate = formatUtcDate(nowMs);

  const lines = markdown.split("\n");
  const kept: string[] = [];
  const salvaged: SalvagedStatusLine[] = [];
  // Deduplicate identical durable lines within the same section only; identical
  // lines under distinct headings can carry different section-scoped meaning.
  const seenInSection = new Map<string, Set<string>>();
  let dedupedCount = 0;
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
    if (isDurableLine(line, false)) {
      if (isProtectedPermanentMemoryLine(line)) {
        kept.push(line);
        continue;
      }
      // Preserve leading indentation, bullet marker, and internal consecutive
      // whitespace when deciding whether two ordinary lines are duplicates.
      const exactKey = exactPreservedLineKey(line);
      let sectionSet = seenInSection.get(section);
      if (!sectionSet) {
        sectionSet = new Set<string>();
        seenInSection.set(section, sectionSet);
      }
      if (sectionSet.has(exactKey)) {
        dedupedCount += 1;
        continue;
      }
      if (salvaged.length < maxLines && isEphemeralStatusLine(line)) {
        sectionSet.add(exactKey);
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
          fingerprint: memoryLineFingerprint(line),
          markerCount: countEphemeralStatusMarkers(normalizedLine),
        });
        continue;
      }
      sectionSet.add(exactKey);
    }
    kept.push(line);
  }

  if (salvaged.length === 0 && dedupedCount === 0) {
    return { cleanedMemory: markdown, salvaged: [], dedupedCount: 0 };
  }

  return {
    cleanedMemory: kept.join("\n"),
    salvaged,
    dedupedCount,
  };
}

/**
 * Annotates every durable content line in MEMORY.md with a stable `L<n>#<hash>`
 * tag for compact zero-tool Ops-Diff consolidation.
 */
export function annotateMemoryLines(
  markdown: string,
  options: AnnotateMemoryLinesOptions = {},
): AnnotatedMemoryDocument {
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
  const markProtected = options.markProtected === true;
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
    const isProtected = isProtectedPermanentMemoryLine(normalizedLine);
    const entry: AnnotatedMemoryLine = {
      ref,
      lineNumber,
      hash,
      section,
      rawLine: line,
      normalizedLine,
      protected: isProtected,
    };
    annotatedLines.push(entry);
    byRef.set(ref, entry);
    annotatedOutput.push(
      markProtected && isProtected
        ? `[${ref}] [PROTECTED] ${line}`
        : `[${ref}] ${line}`,
    );
  }

  return {
    annotatedMarkdown: annotatedOutput.join("\n"),
    lines: annotatedLines,
    byRef,
    totalDurableLines: annotatedLines.length,
    memorySha256,
  };
}

/**
 * Produces an annotated slice of `markdown` that fits within `maxJsonBytes`
 * while preserving exact `[L<n>#<hash>]` line refs from the full document.
 * When `markdown` exceeds the prompt budget (e.g. a 100KB-200KB bloated
 * MEMORY.md), selects the largest sections first so Ops-Diff Dream passes can
 * prune bloat incrementally without ever starving of line references.
 */
export function buildBoundedAnnotatedMemory(
  markdown: string,
  maxJsonBytes: number,
  options: AnnotateMemoryLinesOptions = {},
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly annotated: AnnotatedMemoryDocument;
} {
  const annotated = annotateMemoryLines(markdown, options);
  if (
    !annotated.annotatedMarkdown ||
    maxJsonBytes <= 2 ||
    Buffer.byteLength(JSON.stringify(annotated.annotatedMarkdown), "utf8") <=
      maxJsonBytes
  ) {
    return {
      text: annotated.annotatedMarkdown,
      truncated: false,
      annotated,
    };
  }

  const marker =
    "[selected largest sections shown with authoritative [L<n>#<hash>] refs; emit ops only for shown refs]\n\n";
  const annotatedLines = annotated.annotatedMarkdown.split("\n");
  interface AnnotatedSection {
    readonly index: number;
    readonly headingLine: string;
    readonly bodyLines: string[];
    totalBytes: number;
  }
  const sections: AnnotatedSection[] = [];
  let fence: string | undefined;
  for (const line of annotatedLines) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    const isHeading = !state.isFenceLine && !fence && HEADING.test(line);
    if (isHeading) {
      sections.push({
        index: sections.length,
        headingLine: line,
        bodyLines: [],
        totalBytes: Buffer.byteLength(line, "utf8"),
      });
    } else if (sections.length > 0) {
      const current = sections.at(-1)!;
      current.bodyLines.push(line);
      current.totalBytes += Buffer.byteLength(line, "utf8") + 1;
    } else {
      sections.push({
        index: 0,
        headingLine: "",
        bodyLines: [line],
        totalBytes: Buffer.byteLength(line, "utf8"),
      });
    }
  }

  // Prioritize largest sections first so Dream targets the highest bloat first.
  const bySize = [...sections].sort((a, b) => b.totalBytes - a.totalBytes);
  const chosen: { readonly index: number; readonly text: string }[] = [];
  let currentText = marker;
  for (const sec of bySize) {
    const fullSec = sec.headingLine
      ? `${sec.headingLine}\n${sec.bodyLines.join("\n")}`
      : sec.bodyLines.join("\n");
    const candidate =
      chosen.length === 0
        ? `${currentText}${fullSec}`
        : `${currentText}\n\n${fullSec}`;
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxJsonBytes) {
      chosen.push({ index: sec.index, text: fullSec });
      currentText = candidate;
      continue;
    }
    // If no whole section fit yet, include a line-by-line prefix of the largest section.
    if (chosen.length === 0) {
      const keptLines: string[] = sec.headingLine ? [sec.headingLine] : [];
      for (const bodyLine of sec.bodyLines) {
        const trial = `${marker}${[...keptLines, bodyLine].join("\n")}`;
        if (Buffer.byteLength(JSON.stringify(trial), "utf8") > maxJsonBytes) {
          break;
        }
        keptLines.push(bodyLine);
      }
      if (keptLines.length > (sec.headingLine ? 1 : 0)) {
        chosen.push({ index: sec.index, text: keptLines.join("\n") });
      }
      break;
    }
  }

  if (chosen.length === 0) {
    return { text: "", truncated: true, annotated };
  }
  chosen.sort((a, b) => a.index - b.index);
  return {
    text: `${marker}${chosen.map((c) => c.text).join("\n\n")}`,
    truncated: true,
    annotated,
  };
}

function normalizeLineRefToken(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function resolveLineRef(
  annotated: AnnotatedMemoryDocument,
  rawRef: unknown,
  label: string,
): AnnotatedMemoryLine {
  if (typeof rawRef !== "string") {
    const hint =
      label === "merge.keep"
        ? ' — op="merge" requires keep="L<n>#<hash>" and drop=["L<m>#<hash>", ...] with distinct refs (or use op="retire" with target="L<n>#<hash>")'
        : ` — copy an exact "L<n>#<hash>" ref from annotated_memory for ${label}`;
    throw new InvalidMemoryOutputError(
      `Invalid memory line ref (${label}): ${String(rawRef)}${hint}`,
    );
  }
  const ref = normalizeLineRefToken(rawRef);
  if (!LINE_REF_PATTERN.test(ref)) {
    throw new InvalidMemoryOutputError(
      `Invalid memory line ref (${label}): ${String(rawRef)} — expected "L<n>#<hash>" copied verbatim from annotated_memory`,
    );
  }
  const entry = annotated.byRef.get(ref);
  if (!entry) {
    throw new InvalidMemoryOutputError(
      `Unknown or stale memory line ref (${label}): ${ref} — copy the exact "[L<n>#<hash>]" ref verbatim from annotated_memory, or remove this op`,
    );
  }
  return entry;
}

function overlappingKeepDropRef(
  keep: unknown,
  drop: unknown,
): string | undefined {
  if (typeof keep !== "string" || !Array.isArray(drop)) return undefined;
  const keepToken = normalizeLineRefToken(keep);
  if (!keepToken) return undefined;
  for (const item of drop) {
    if (typeof item === "string" && normalizeLineRefToken(item) === keepToken) {
      return keepToken;
    }
  }
  return undefined;
}

function isNonNullField(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/**
 * Validates and applies compact line-hash Ops-Diff instructions (`merge`,
 * `retire`, `demote`) against `markdown`, enforcing:
 * - exact `L<n>#<hash>` existence and hash integrity
 * - optional optimistic concurrency check against `expectedMemorySha256`
 * - strict per-op field isolation (e.g. rejecting `retire` ops that set
 *   `keep`, `drop` (including `[]`), `merged_text`, or `month_key`)
 * - optional Dream protection rejecting `retire` on protected permanent rules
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
    readonly protectPermanentRules?: boolean;
    /**
     * Controls how protected-rule violations are handled when
     * `protectPermanentRules` is enabled:
     * - `"throw"` (default): aggregates and throws all protected-rule
     *   violations in one `InvalidMemoryOutputError`.
     * - `"skip"`: atomically skips each structurally valid op that violates
     *   protected-rule preservation, records it in `skippedProtectedOps`, and
     *   applies all remaining valid ops (structural errors still throw).
     */
    readonly onProtectedViolation?: "throw" | "skip";
    /**
     * Optional 14-day anti-resurrection guard for `merge.merged_text` rewrites.
     * When a merge rewrites `keep` to a line matching an active retired entry
     * without sufficient fresh evidence, the entire `merge` op is atomically
     * rolled back: `merged_text` is never written, and neither `keep` nor any
     * `drop` is modified, deleted, or authorized for deletion.
     */
    readonly antiResurrection?: {
      readonly retiredEntries: readonly RetiredMemoryEntry[] | undefined;
      readonly freshEvidenceTexts: readonly string[];
      readonly similarityThreshold?: number;
      readonly groundingThreshold?: number;
    };
    /** @deprecated alias for protectPermanentRules */
    readonly protectPermanentOnRetire?: boolean;
  } = {},
): ApplyMemoryLineOpsResult {
  const protectPermanent =
    options.protectPermanentRules ?? options.protectPermanentOnRetire ?? false;
  const onProtectedViolation = options.onProtectedViolation ?? "throw";
  if (ops === undefined || ops === null) {
    return {
      markdown,
      retiredLines: [],
      demotedJournals: [],
      authorizedRemovedSectionLines: [],
      mergeAndRetireCount: 0,
      demoteCount: 0,
      appliedOpsCount: 0,
      skippedProtectedOps: [],
      blockedMergeResurrections: [],
      authorizedProtectedDrops: new Map(),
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
      appliedOpsCount: 0,
      skippedProtectedOps: [],
      blockedMergeResurrections: [],
      authorizedProtectedDrops: new Map(),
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
  const activeRetired = options.antiResurrection
    ? activeRetiredEntries(options.antiResurrection.retiredEntries, nowMs)
    : [];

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
  const skippedProtectedOps: ProtectedMemoryOpViolation[] = [];
  const blockedMergeResurrections: BlockedResurrection[] = [];
  const strictProtectedViolations: ProtectedMemoryOpViolation[] = [];
  const protectedViolationMessages: string[] = [];
  const authorizedProtectedDrops = new Map<string, number>();

  let mergeAndRetireCount = 0;
  let demoteCount = 0;
  let appliedOpsCount = 0;

  const claim = (entry: AnnotatedMemoryLine, label: string): void => {
    if (claimedLines.has(entry.lineNumber)) {
      throw new InvalidMemoryOutputError(
        `Memory line targeted twice (${label}): ${entry.ref} — reference each line ref at most once across all ops`,
      );
    }
    claimedLines.add(entry.lineNumber);
  };

  for (let opIndex = 0; opIndex < ops.length; opIndex += 1) {
    const rawOp = (ops as unknown[])[opIndex];
    if (!rawOp || typeof rawOp !== "object") {
      throw new InvalidMemoryOutputError(
        `ops[${opIndex}]: Invalid memory line op`,
      );
    }
    const record = rawOp as Record<string, unknown>;
    const op = record.op;
    if (op === "merge") {
      if (
        isNonNullField(record.target) ||
        isNonNullField(record.reason) ||
        isNonNullField(record.month_key)
      ) {
        throw new InvalidMemoryOutputError(
          `ops[${opIndex}]: Invalid merge op: "merge" must set target=null, reason=null, and month_key=null (use only keep, drop, and optional merged_text)`,
        );
      }
      const keepEntry = resolveLineRef(annotated, record.keep, "merge.keep");
      if (!Array.isArray(record.drop) || record.drop.length === 0) {
        throw new InvalidMemoryOutputError(
          `ops[${opIndex}]: merge op requires at least one drop line ref distinct from keep: ${keepEntry.ref}`,
        );
      }
      const keepRawWithoutCr = keepEntry.rawLine.replace(/\r$/u, "");
      let replacementMergedText: string | undefined;
      if (record.merged_text !== undefined && record.merged_text !== null) {
        if (typeof record.merged_text !== "string") {
          throw new InvalidMemoryOutputError(
            `ops[${opIndex}]: merge.merged_text must be a string: ${keepEntry.ref}`,
          );
        }
        const rawMerged = record.merged_text.replace(/\r$/u, "");
        const trimmedMerged = rawMerged.trim();
        if (
          !trimmedMerged ||
          rawMerged.includes("\n") ||
          HEADING.test(trimmedMerged) ||
          DOC_TITLE.test(trimmedMerged)
        ) {
          throw new InvalidMemoryOutputError(
            `ops[${opIndex}]: merge.merged_text must be a single non-heading line: ${keepEntry.ref}`,
          );
        }
        if (
          (hasPromptLineRefPrefix(rawMerged) &&
            !hasPromptLineRefPrefix(keepRawWithoutCr)) ||
          (hasPromptProtectedPrefix(rawMerged) &&
            !hasPromptProtectedPrefix(keepRawWithoutCr))
        ) {
          throw new InvalidMemoryOutputError(
            `ops[${opIndex}]: merge.merged_text must not include prompt annotation prefixes ([L<n>#<hash>] or [PROTECTED]): ${keepEntry.ref}`,
          );
        }
        replacementMergedText =
          rawMerged === keepRawWithoutCr
            ? keepRawWithoutCr
            : rawMerged.replace(/[ \t]+$/u, "");
      }
      const dropEntries: AnnotatedMemoryLine[] = [];
      const seenDropInOp = new Set<number>();
      for (const dropRef of record.drop) {
        const dropEntry = resolveLineRef(annotated, dropRef, "merge.drop");
        if (dropEntry.lineNumber === keepEntry.lineNumber) {
          throw new InvalidMemoryOutputError(
            `ops[${opIndex}]: Invalid merge op: ref ${keepEntry.ref} appears in both keep and drop — remove ${keepEntry.ref} from drop so drop lists only redundant lines to remove`,
          );
        }
        if (seenDropInOp.has(dropEntry.lineNumber)) {
          throw new InvalidMemoryOutputError(
            `Memory line targeted twice (merge.drop): ${dropEntry.ref} — reference each line ref at most once across all ops`,
          );
        }
        seenDropInOp.add(dropEntry.lineNumber);
        dropEntries.push(dropEntry);
      }

      const keepRewritten =
        replacementMergedText !== undefined &&
        replacementMergedText !== keepRawWithoutCr;

      const opProtectedDetails: {
        readonly kind: ProtectedMemoryOpViolationKind;
        readonly ref: string;
        readonly message: string;
      }[] = [];
      if (protectPermanent && keepEntry.protected && keepRewritten) {
        opProtectedDetails.push({
          kind: "merge_rewrite",
          ref: keepEntry.ref,
          message: `ops[${opIndex}]: Dream cannot rewrite protected permanent rule (${keepEntry.ref}) in merge.merged_text without preserving its protection markers, version pins, and core rule semantics`,
        });
      }
      for (const dropEntry of dropEntries) {
        if (
          protectPermanent &&
          dropEntry.protected &&
          (!keepEntry.protected ||
            keepRewritten ||
            dropEntry.section !== keepEntry.section ||
            !preservesProtectedRuleSemantics(
              dropEntry.rawLine,
              keepEntry.rawLine,
            ))
        ) {
          opProtectedDetails.push({
            kind: "merge_drop",
            ref: dropEntry.ref,
            message: `ops[${opIndex}]: Dream cannot drop protected permanent rule (${dropEntry.ref}) via merge unless keep is in the same section with exact canonical full-text equality`,
          });
        }
      }

      if (opProtectedDetails.length > 0) {
        if (
          keepRewritten &&
          replacementMergedText !== undefined &&
          activeRetired.length > 0
        ) {
          const exactMergedKey = exactPreservedLineKey(replacementMergedText);
          const reusesSourceLine =
            exactMergedKey === exactPreservedLineKey(keepEntry.rawLine) ||
            dropEntries.some(
              (dropEntry) =>
                exactPreservedLineKey(dropEntry.rawLine) === exactMergedKey,
            );
          if (!reusesSourceLine) {
            const blockedMerge = matchResurrectedMemoryLine(
              replacementMergedText,
              keepEntry.section,
              activeRetired,
              options.antiResurrection?.freshEvidenceTexts ?? [],
              {
                ...(options.antiResurrection?.similarityThreshold !== undefined
                  ? {
                      similarityThreshold:
                        options.antiResurrection.similarityThreshold,
                    }
                  : {}),
                ...(options.antiResurrection?.groundingThreshold !== undefined
                  ? {
                      groundingThreshold:
                        options.antiResurrection.groundingThreshold,
                    }
                  : {}),
              },
            );
            if (blockedMerge) {
              // Atomically roll back the entire merge op: do not write the
              // blocked merged_text and do not delete or authorize deleting keep
              // or any drop source lines.
              claim(keepEntry, "merge.keep");
              for (const dropEntry of dropEntries) {
                claim(dropEntry, "merge.drop");
              }
              blockedMergeResurrections.push(blockedMerge);
              continue;
            }
          }
        }

        claim(keepEntry, "merge.keep");
        for (const dropEntry of dropEntries) {
          claim(dropEntry, "merge.drop");
        }
        const opViolation: ProtectedMemoryOpViolation = {
          opIndex,
          op: "merge",
          kind: opProtectedDetails[0]!.kind,
          ref: opProtectedDetails[0]!.ref,
          refs: [...new Set(opProtectedDetails.map((item) => item.ref))],
          kinds: [...new Set(opProtectedDetails.map((item) => item.kind))],
          message: opProtectedDetails.map((item) => item.message).join("; "),
        };
        if (onProtectedViolation === "skip") {
          skippedProtectedOps.push(opViolation);
          continue;
        }
        strictProtectedViolations.push(opViolation);
        for (const detail of opProtectedDetails) {
          protectedViolationMessages.push(detail.message);
        }
        continue;
      }

      if (
        keepRewritten &&
        replacementMergedText !== undefined &&
        activeRetired.length > 0
      ) {
        const exactMergedKey = exactPreservedLineKey(replacementMergedText);
        const reusesSourceLine =
          exactMergedKey === exactPreservedLineKey(keepEntry.rawLine) ||
          dropEntries.some(
            (dropEntry) =>
              exactPreservedLineKey(dropEntry.rawLine) === exactMergedKey,
          );
        if (!reusesSourceLine) {
          const blockedMerge = matchResurrectedMemoryLine(
            replacementMergedText,
            keepEntry.section,
            activeRetired,
            options.antiResurrection?.freshEvidenceTexts ?? [],
            {
              ...(options.antiResurrection?.similarityThreshold !== undefined
                ? {
                    similarityThreshold:
                      options.antiResurrection.similarityThreshold,
                  }
                : {}),
              ...(options.antiResurrection?.groundingThreshold !== undefined
                ? {
                    groundingThreshold:
                      options.antiResurrection.groundingThreshold,
                  }
                : {}),
            },
          );
          if (blockedMerge) {
            // Atomically roll back the entire merge op: do not write the
            // blocked merged_text and do not delete or authorize deleting keep
            // or any drop source lines.
            claim(keepEntry, "merge.keep");
            for (const dropEntry of dropEntries) {
              claim(dropEntry, "merge.drop");
            }
            blockedMergeResurrections.push(blockedMerge);
            continue;
          }
        }
      }

      claim(keepEntry, "merge.keep");
      if (
        replacementMergedText !== undefined &&
        replacementMergedText !== keepRawWithoutCr
      ) {
        replacements.set(keepEntry.lineNumber, replacementMergedText);
        authorizedRemovedSectionLines.push({
          section: keepEntry.section,
          line: keepEntry.rawLine,
        });
      }
      for (const dropEntry of dropEntries) {
        claim(dropEntry, "merge.drop");
        removals.add(dropEntry.lineNumber);
        mergeAndRetireCount += 1;
        authorizedRemovedSectionLines.push({
          section: dropEntry.section,
          line: dropEntry.rawLine,
        });
        if (protectPermanent && dropEntry.protected) {
          const dropKey = `${dropEntry.section}\u0000${dropEntry.rawLine.replace(/\r$/u, "")}`;
          authorizedProtectedDrops.set(
            dropKey,
            (authorizedProtectedDrops.get(dropKey) ?? 0) + 1,
          );
        }
      }
      appliedOpsCount += 1;
      continue;
    }
    if (op === "retire") {
      const overlap = overlappingKeepDropRef(record.keep, record.drop);
      const hasDisallowedFields =
        isNonNullField(record.keep) ||
        isNonNullField(record.drop) ||
        isNonNullField(record.merged_text) ||
        isNonNullField(record.month_key);
      if (overlap) {
        throw new InvalidMemoryOutputError(
          `ops[${opIndex}]: Invalid retire op (${overlap}): "retire" placed ref ${overlap} in both keep and drop with merge-only fields — set keep=null, drop=null, merged_text=null, month_key=null on "retire" (only target + reason), or use op="merge" with distinct keep and drop refs to deduplicate lines`,
        );
      }
      if (hasDisallowedFields) {
        const refHint =
          typeof record.target === "string"
            ? ` (${normalizeLineRefToken(record.target)})`
            : typeof record.keep === "string"
              ? ` (${normalizeLineRefToken(record.keep)})`
              : "";
        throw new InvalidMemoryOutputError(
          `ops[${opIndex}]: Invalid retire op${refHint}: "retire" must set keep=null, drop=null, merged_text=null, and month_key=null (provide only target + reason)`,
        );
      }
      if (
        isNonNullField(record.reason) &&
        (typeof record.reason !== "string" || !record.reason.trim())
      ) {
        throw new InvalidMemoryOutputError(
          `ops[${opIndex}]: Invalid retire reason — provide a non-empty string or null`,
        );
      }
      const targetEntry = resolveLineRef(
        annotated,
        record.target,
        "retire.target",
      );
      if (protectPermanent && targetEntry.protected) {
        const violation: ProtectedMemoryOpViolation = {
          opIndex,
          op: "retire",
          kind: "retire",
          ref: targetEntry.ref,
          refs: [targetEntry.ref],
          kinds: ["retire"],
          message: `ops[${opIndex}]: Dream cannot retire protected permanent rule/constraint (${targetEntry.ref}) — keep permanent toolchain, environment, security, and standing policy lines intact (use op="merge" only to deduplicate equivalent redundant rules, or omit this op)`,
        };
        claim(targetEntry, "retire.target");
        if (onProtectedViolation === "skip") {
          skippedProtectedOps.push(violation);
          continue;
        }
        strictProtectedViolations.push(violation);
        protectedViolationMessages.push(violation.message);
        continue;
      }
      claim(targetEntry, "retire.target");
      removals.add(targetEntry.lineNumber);
      mergeAndRetireCount += 1;
      appliedOpsCount += 1;
      authorizedRemovedSectionLines.push({
        section: targetEntry.section,
        line: targetEntry.rawLine,
      });
      retiredLines.push({
        section: targetEntry.section,
        rawLine: targetEntry.rawLine,
        normalizedLine: targetEntry.normalizedLine,
        fingerprint: memoryLineFingerprint(targetEntry.rawLine),
        reason: "retired",
      });
      continue;
    }
    if (op === "demote") {
      const hasDisallowedFields =
        isNonNullField(record.keep) ||
        isNonNullField(record.drop) ||
        isNonNullField(record.merged_text) ||
        isNonNullField(record.reason);
      if (hasDisallowedFields) {
        const refHint =
          typeof record.target === "string"
            ? ` (${normalizeLineRefToken(record.target)})`
            : "";
        throw new InvalidMemoryOutputError(
          `ops[${opIndex}]: Invalid demote op${refHint}: "demote" must set keep=null, drop=null, merged_text=null, and reason=null (provide only target and optional month_key)`,
        );
      }
      const targetEntry = resolveLineRef(
        annotated,
        record.target,
        "demote.target",
      );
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
            `ops[${opIndex}]: Invalid demote month_key: ${detail} — use "YYYY-MM" or null`,
          );
        }
        monthKey = record.month_key.trim();
      }
      if (protectPermanent && targetEntry.protected) {
        const violation: ProtectedMemoryOpViolation = {
          opIndex,
          op: "demote",
          kind: "demote",
          ref: targetEntry.ref,
          refs: [targetEntry.ref],
          kinds: ["demote"],
          message: `ops[${opIndex}]: Dream cannot demote protected permanent rule/constraint (${targetEntry.ref}) to a monthly journal — keep permanent toolchain, environment, security, and standing policy lines in MEMORY.md`,
        };
        claim(targetEntry, "demote.target");
        if (onProtectedViolation === "skip") {
          skippedProtectedOps.push(violation);
          continue;
        }
        strictProtectedViolations.push(violation);
        protectedViolationMessages.push(violation.message);
        continue;
      }
      claim(targetEntry, "demote.target");
      removals.add(targetEntry.lineNumber);
      demoteCount += 1;
      appliedOpsCount += 1;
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
        fingerprint: memoryLineFingerprint(targetEntry.rawLine),
        reason: "salvaged",
      });
      continue;
    }
    throw new InvalidMemoryOutputError(
      `ops[${opIndex}]: Unknown memory line op: ${String(op)}`,
    );
  }

  if (protectedViolationMessages.length > 0) {
    const shown = protectedViolationMessages.slice(0, 8);
    const omittedCount = protectedViolationMessages.length - shown.length;
    const summary =
      omittedCount > 0
        ? `${shown.join("; ")}; (+${omittedCount} more protected-rule violations omitted)`
        : shown.join("; ");
    throw new ProtectedRuleViolationError(summary, strictProtectedViolations);
  }

  // Enforce TeamHub per-commit durable sidecar capacity bounds atomically so
  // source lines are never deleted when their journal or retired entries cannot
  // be persisted intact.
  if (demotedJournals.length > MAX_SALVAGED_JOURNALS_PER_COMMIT) {
    throw new InvalidMemoryOutputError(
      `Ops-diff produced ${demotedJournals.length} demoted journal entries, exceeding the per-pass limit (${MAX_SALVAGED_JOURNALS_PER_COMMIT}) — split demotions across multiple passes so no journal entry is lost`,
    );
  }
  if (retiredLines.length > MAX_RETIRED_ENTRIES_PER_COMMIT) {
    throw new InvalidMemoryOutputError(
      `Ops-diff produced ${retiredLines.length} retired/demoted entries, exceeding the per-pass retired ledger limit (${MAX_RETIRED_ENTRIES_PER_COMMIT}) — reduce retire+demote ops to <= ${MAX_RETIRED_ENTRIES_PER_COMMIT} per pass`,
    );
  }

  // Enforce the <= 25% merge+retire cap per pass (demote is uncapped up to the per-commit ledger cap).
  if (
    mergeAndRetireCount > 0 &&
    (annotated.totalDurableLines === 0 ||
      mergeAndRetireCount / annotated.totalDurableLines > maxRatio + 1e-9)
  ) {
    const maxAllowed = Math.floor(
      annotated.totalDurableLines * maxRatio + 1e-9,
    );
    throw new InvalidMemoryOutputError(
      `Ops-diff merge+retire removed ${mergeAndRetireCount} of ${annotated.totalDurableLines} lines, exceeding the ${Math.round(maxRatio * 100)}% per-pass cap (max ${maxAllowed} lines) — reduce merge+retire removals to <= ${maxAllowed} or use op="demote" for historical details`,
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
    appliedOpsCount,
    skippedProtectedOps,
    blockedMergeResurrections,
    authorizedProtectedDrops,
  };
}

export interface PurifyExtractedMemoryOptions {
  readonly existingWaiting?: string;
  readonly maxRawMemoryBytes?: number;
  readonly maxSessionSummaryBytes?: number;
}

export interface PurifyExtractedMemoryResult {
  readonly sessionSummary: string;
  readonly rawMemory: string;
  readonly rawBeforeBytes: number;
  readonly rawAfterBytes: number;
  readonly summaryBeforeBytes: number;
  readonly summaryAfterBytes: number;
  readonly dedupedLines: number;
  readonly droppedEphemeralLines: number;
  readonly cappedToBudget: boolean;
  /** True when non-empty durable rawMemory could not be represented within maxRawMemoryBytes. */
  readonly unrepresentable?: boolean;
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function clipTextToUtf8Budget(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Length(value) <= maxBytes) return value;
  const suffix = "…";
  const suffixBytes = utf8Length(suffix);
  if (maxBytes <= suffixBytes) return "";
  const budget = maxBytes - suffixBytes;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Length(value.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  return `${value.slice(0, end).trimEnd()}${suffix}`;
}

function clipFencedBlockToUtf8Budget(
  blockText: string,
  maxBytes: number,
): string {
  const blockLines = blockText.split("\n");
  const openLine = blockLines[0] ?? "";
  const openState = nextFenceState(openLine, undefined);
  if (!openState.isFenceLine || !openState.fence) {
    return clipTextToUtf8Budget(blockText, maxBytes);
  }
  const fenceMarker = openState.fence;
  const closeLine = fenceMarker;
  const closeSuffix = `\n${closeLine}`;
  const closeSuffixBytes = utf8Length(closeSuffix);
  const markerBytes = utf8Length(fenceMarker);
  if (markerBytes + closeSuffixBytes > maxBytes) {
    return "";
  }

  const innerLines = blockLines.slice(1);
  if (
    innerLines.length > 0 &&
    nextFenceState(innerLines.at(-1)!, fenceMarker).fence === undefined
  ) {
    innerLines.pop();
  }

  const ellipsis = "…";
  const closeBlock = `\n${ellipsis}\n${closeLine}`;
  const closeBlockBytes = utf8Length(closeBlock);

  // If there are no inner lines (e.g. an oversized opening info string), clip
  // the info string cleanly while preserving the opening & closing fence markers.
  if (innerLines.length === 0) {
    const maxOpenBytes = maxBytes - closeSuffixBytes;
    if (utf8Length(openLine) <= maxOpenBytes) {
      return `${openLine}${closeSuffix}`;
    }
    const infoBudget = maxOpenBytes - markerBytes;
    const rawInfo = openLine.slice(fenceMarker.length);
    const clippedInfo =
      infoBudget > 0 ? clipTextToUtf8Budget(rawInfo, infoBudget) : "";
    return `${fenceMarker}${clippedInfo}${closeSuffix}`;
  }

  // Ensure the opening fence line leaves room for either an ellipsis or at
  // least one clipped inner line plus the closing fence.
  let safeOpenLine = openLine;
  const minInnerNeeded = Math.min(
    closeBlockBytes,
    closeSuffixBytes + 1 + utf8Length(ellipsis),
  );
  if (utf8Length(safeOpenLine) + minInnerNeeded > maxBytes) {
    const maxOpenBytes = maxBytes - minInnerNeeded;
    if (maxOpenBytes < markerBytes) {
      // Fall back to empty closed fence if ellipsis + inner line won't fit.
      return `${fenceMarker}${closeSuffix}`;
    }
    const infoBudget = maxOpenBytes - markerBytes;
    const clippedInfo =
      infoBudget > 0
        ? clipTextToUtf8Budget(openLine.slice(fenceMarker.length), infoBudget)
        : "";
    safeOpenLine = `${fenceMarker}${clippedInfo}`;
  }

  const kept: string[] = [];
  let usedBytes = utf8Length(safeOpenLine);
  for (const line of innerLines) {
    const candidateBytes = usedBytes + 1 + utf8Length(line) + closeBlockBytes;
    if (candidateBytes <= maxBytes) {
      kept.push(line);
      usedBytes += 1 + utf8Length(line);
    } else {
      if (kept.length === 0) {
        const remainingForLine = maxBytes - usedBytes - 1 - closeSuffixBytes;
        if (remainingForLine > 0) {
          const clippedLine = clipTextToUtf8Budget(line, remainingForLine);
          if (clippedLine) {
            return `${safeOpenLine}\n${clippedLine}${closeSuffix}`;
          }
        }
      }
      break;
    }
  }
  if (kept.length > 0) {
    return `${safeOpenLine}\n${kept.join("\n")}${closeBlock}`;
  }
  if (utf8Length(safeOpenLine) + closeBlockBytes <= maxBytes) {
    return `${safeOpenLine}${closeBlock}`;
  }
  return `${safeOpenLine}${closeSuffix}`;
}

function compactRawMemoryToBudget(rawMemory: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Length(rawMemory) <= maxBytes) return rawMemory;

  // Group into atomic blocks (fenced blocks stay whole; headings attach to
  // non-empty content lines) so we never split a code fence or orphan a heading.
  const lines = rawMemory.split("\n");
  interface Block {
    readonly index: number;
    readonly text: string;
    readonly bytes: number;
    readonly priority: number;
    readonly isFenced: boolean;
  }
  const blocks: Block[] = [];
  let fence: string | undefined;
  let fencedLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const state = nextFenceState(line, fence);
    if (fence !== undefined || state.isFenceLine) {
      fencedLines.push(line);
      fence = state.fence;
      if (fence === undefined) {
        const text = fencedLines.join("\n");
        blocks.push({
          index: blocks.length,
          text,
          bytes: utf8Length(text),
          priority: 0,
          isFenced: true,
        });
        fencedLines = [];
      }
      continue;
    }
    if (!line.trim()) continue;
    const isRule = isProtectedPermanentMemoryLine(line);
    const isHeading = HEADING.test(line) || DOC_TITLE.test(line);
    blocks.push({
      index: blocks.length,
      text: line,
      bytes: utf8Length(line),
      priority: isRule ? 2 : isHeading ? 1 : 0,
      isFenced: false,
    });
  }
  if (fencedLines.length > 0) {
    const text = fencedLines.join("\n");
    blocks.push({
      index: blocks.length,
      text,
      bytes: utf8Length(text),
      priority: 0,
      isFenced: true,
    });
  }

  const chosen = new Set<number>();
  let usedBytes = 0;
  // Pass 1: retain high-signal rule/preference/policy lines first.
  for (const block of blocks) {
    if (block.priority < 2) continue;
    const extra = chosen.size === 0 ? block.bytes : block.bytes + 1;
    if (usedBytes + extra <= maxBytes) {
      chosen.add(block.index);
      usedBytes += extra;
    }
  }
  // Pass 2: fill remaining budget in document order.
  for (const block of blocks) {
    if (chosen.has(block.index)) continue;
    const extra = chosen.size === 0 ? block.bytes : block.bytes + 1;
    if (usedBytes + extra <= maxBytes) {
      chosen.add(block.index);
      usedBytes += extra;
    }
  }

  if (chosen.size === 0) {
    const first = blocks[0];
    if (!first) return "";
    return first.isFenced
      ? clipFencedBlockToUtf8Budget(first.text, maxBytes)
      : clipTextToUtf8Budget(first.text, maxBytes);
  }
  return blocks
    .filter((block) => chosen.has(block.index))
    .map((block) => block.text)
    .join("\n");
}

/**
 * Purifies `agent_memory:extract` output before persistence:
 * 1. Removes exact duplicate durable lines within `rawMemory` and already
 *    waiting in `existingWaiting` (preserving fenced code blocks intact).
 * 2. Strips pure ephemeral work-state lines (>= 2 structural ephemeral markers
 *    with no durable policy/preference exemption term).
 * 3. When constrained budgets are given, compacts oversized summaries and raw
 *    memories cleanly at line boundaries while prioritizing standing rules.
 */
export function purifyExtractedMemory(
  sessionSummary: string,
  rawMemory: string,
  options: PurifyExtractedMemoryOptions = {},
): PurifyExtractedMemoryResult {
  const summaryBeforeBytes = utf8Length(sessionSummary);
  const rawBeforeBytes = utf8Length(rawMemory);

  const seenLines = new Set<string>();
  if (options.existingWaiting) {
    let fence: string | undefined;
    for (const line of options.existingWaiting.split("\n")) {
      const state = nextFenceState(line, fence);
      fence = state.fence;
      if (state.isFenceLine || fence !== undefined) continue;
      if (isDurableLine(line, false)) {
        seenLines.add(normalizeMemoryLine(line));
      }
    }
  }

  let dedupedLines = 0;
  let droppedEphemeralLines = 0;
  let nextRaw = rawMemory;
  if (rawMemory.trim()) {
    const kept: string[] = [];
    let fence: string | undefined;
    for (const line of rawMemory.split("\n")) {
      const state = nextFenceState(line, fence);
      fence = state.fence;
      if (state.isFenceLine || fence !== undefined) {
        kept.push(line);
        continue;
      }
      if (isDurableLine(line, false)) {
        const normalized = normalizeMemoryLine(line);
        if (seenLines.has(normalized)) {
          dedupedLines += 1;
          continue;
        }
        if (isEphemeralStatusLine(line)) {
          droppedEphemeralLines += 1;
          continue;
        }
        seenLines.add(normalized);
      }
      kept.push(line);
    }
    if (dedupedLines > 0 || droppedEphemeralLines > 0) {
      nextRaw = kept
        .join("\n")
        .replace(/\n{3,}/gu, "\n\n")
        .trim();
      // If only empty headings remained after stripping all bullets under them,
      // drop orphan headings so empty boilerplate does not accumulate.
      const nonEmptyLines = nextRaw
        .split("\n")
        .filter((line) => line.trim().length > 0);
      if (
        nonEmptyLines.length > 0 &&
        nonEmptyLines.every(
          (line) => HEADING.test(line) || DOC_TITLE.test(line),
        )
      ) {
        nextRaw = "";
      }
    }
  }

  let cappedToBudget = false;
  let unrepresentable = false;
  if (
    options.maxRawMemoryBytes !== undefined &&
    utf8Length(nextRaw) > options.maxRawMemoryBytes
  ) {
    const compacted = compactRawMemoryToBudget(
      nextRaw,
      options.maxRawMemoryBytes,
    );
    if (!compacted && nextRaw.trim().length > 0) {
      unrepresentable = true;
    } else {
      nextRaw = compacted;
      cappedToBudget = true;
    }
  }

  let nextSummary = sessionSummary;
  if (
    options.maxSessionSummaryBytes !== undefined &&
    utf8Length(nextSummary) > options.maxSessionSummaryBytes
  ) {
    nextSummary = clipTextToUtf8Budget(
      nextSummary,
      options.maxSessionSummaryBytes,
    );
    cappedToBudget = true;
  }

  return {
    sessionSummary: nextSummary,
    rawMemory: nextRaw,
    rawBeforeBytes,
    rawAfterBytes: utf8Length(nextRaw),
    summaryBeforeBytes,
    summaryAfterBytes: utf8Length(nextSummary),
    dedupedLines,
    droppedEphemeralLines,
    cappedToBudget,
    ...(unrepresentable ? { unrepresentable: true } : {}),
  };
}
