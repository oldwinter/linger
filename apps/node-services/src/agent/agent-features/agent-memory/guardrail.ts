import type { AgentLogger } from "../../observability/agent-log.js";
import {
  exactPreservedLineKey,
  filterResurrectedMemoryLines,
  nextFenceState,
  normalizeMemoryLine,
  type BlockedResurrection,
  type RetiredMemoryEntry,
} from "./anti-resurrection.js";

export { exactPreservedLineKey, nextFenceState, normalizeMemoryLine };

const HEADING = /^## +(.*\S)\s*$/u;

interface ParsedSection {
  readonly heading: string;
  readonly lines: string[];
}

interface ParsedDocument {
  readonly preamble: string[];
  readonly sections: ParsedSection[];
}

/** One durable memory line restored after a silent deletion. */
export interface RestoredMemoryEntry {
  readonly section: string;
  readonly line: string;
}

/** One section-scoped memory line explicitly authorized for deletion. */
export interface ScopedForgottenLine {
  readonly section: string;
  readonly line: string;
}

/** Structured event emitted whenever the anti-silent-delete guardrail restores entries. */
export interface SilentDeleteEvent {
  readonly agentId: string;
  readonly restoredCount: number;
  readonly restoredEntries: readonly RestoredMemoryEntry[];
  readonly restoredHeadings: readonly string[];
}

/** Targets explicitly authorized for deletion via a `forget` or ops operation. */
export interface ExplicitForgetOptions {
  /** Global line targets authorized across any section when section scope is omitted. */
  readonly forgottenLines?: readonly string[] | ReadonlySet<string>;
  /** Section-scoped line targets authorized only within their named section. */
  readonly forgottenSectionLines?:
    | readonly ScopedForgottenLine[]
    | ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Counted section-scoped exact-line authorizations (e.g. from line-hash
   * `ops`): each entry authorizes removing at most one occurrence matching the
   * exact leading indentation and bullet marker in that section.
   */
  readonly authorizedExactSectionLines?: readonly ScopedForgottenLine[];
  readonly forgottenHeadings?: readonly string[] | ReadonlySet<string>;
}

/** Outcome of comparing a baseline memory document against a modified candidate. */
export interface SilentDeleteReconcileResult {
  readonly markdown: string;
  readonly restored: boolean;
  readonly restoredEntries: readonly RestoredMemoryEntry[];
  readonly restoredHeadings: readonly string[];
  readonly blockedResurrections?: readonly BlockedResurrection[];
}

/** Outcome of applying an explicit user or tool `forget` operation. */
export interface ExplicitForgetResult {
  readonly markdown: string;
  readonly removedEntries: readonly RestoredMemoryEntry[];
  readonly removedHeadings: readonly string[];
}

function parseDocument(markdown: string): ParsedDocument {
  const preamble: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    const heading =
      state.fence || state.isFenceLine ? undefined : HEADING.exec(line)?.[1];
    if (heading !== undefined) {
      sections.push({ heading: heading.trim(), lines: [line] });
    } else {
      (sections.at(-1)?.lines ?? preamble).push(line);
    }
  }
  return { preamble, sections };
}

function normalizeSectionHeading(raw: string): string {
  return raw
    .trim()
    .replace(/^#+\s*/u, "")
    .trim();
}

function isDurableContentLine(line: string, inFence: boolean): boolean {
  if (inFence) return false;
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (HEADING.test(line)) return false;
  // Document title line (`# Agent memory`) is structural, not a fact entry.
  if (/^# +\S/u.test(line)) return false;
  return true;
}

function collectDurableLines(lines: readonly string[]): string[] {
  const durable: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (state.isFenceLine) continue;
    if (isDurableContentLine(line, fence !== undefined)) {
      durable.push(line);
    }
  }
  return durable;
}

/**
 * Bullet-style equivalence key used only for Phase-1B baseline-vs-candidate
 * presence checks: preserves leading indentation and ALL internal spaces, and
 * treats `* ` and `- ` unordered list bullets at the SAME indentation level as
 * equivalent without touching `**bold**` or distinct indentation levels.
 */
function bulletEquivalenceKey(line: string): string {
  const exact = exactPreservedLineKey(line);
  return exact ? exact.replace(/^([ \t]*)\* /u, "$1- ") : "";
}

function toCountedScopedLineMap(
  values: readonly ScopedForgottenLine[] | undefined,
  keyFn: (line: string) => string = exactPreservedLineKey,
): Map<string, Map<string, number>> {
  const scoped = new Map<string, Map<string, number>>();
  if (!values) return scoped;
  for (const entry of values) {
    const section = normalizeSectionHeading(entry.section);
    const line = keyFn(entry.line);
    if (!line) continue;
    let bucket = scoped.get(section);
    if (!bucket) {
      bucket = new Map<string, number>();
      scoped.set(section, bucket);
    }
    bucket.set(line, (bucket.get(line) ?? 0) + 1);
  }
  return scoped;
}

function toNormalizedSet(
  values: readonly string[] | ReadonlySet<string> | undefined,
  keyFn: (line: string) => string = exactPreservedLineKey,
): Set<string> {
  const set = new Set<string>();
  if (!values) return set;
  for (const raw of values) {
    const norm = keyFn(raw);
    if (norm) set.add(norm);
  }
  return set;
}

function toHeadingSet(
  values: readonly string[] | ReadonlySet<string> | undefined,
): Set<string> {
  const set = new Set<string>();
  if (!values) return set;
  for (const raw of values) {
    const norm = normalizeSectionHeading(raw);
    if (norm) set.add(norm);
  }
  return set;
}

function toScopedLineMap(
  values:
    | readonly ScopedForgottenLine[]
    | ReadonlyMap<string, ReadonlySet<string>>
    | undefined,
  keyFn: (line: string) => string = exactPreservedLineKey,
): Map<string, Set<string>> {
  const scoped = new Map<string, Set<string>>();
  if (!values) return scoped;
  const add = (rawSection: string, rawLine: string): void => {
    const section = normalizeSectionHeading(rawSection);
    const line = keyFn(rawLine);
    if (!line) return;
    let bucket = scoped.get(section);
    if (!bucket) {
      bucket = new Set<string>();
      scoped.set(section, bucket);
    }
    bucket.add(line);
  };
  if (Array.isArray(values)) {
    for (const entry of values) {
      add(entry.section, entry.line);
    }
  } else {
    for (const [section, lines] of (
      values as ReadonlyMap<string, ReadonlySet<string>>
    ).entries()) {
      for (const line of lines) add(section, line);
    }
  }
  return scoped;
}

function insertLineIntoLines(lines: string[], entry: string): void {
  let insertAt = lines.length;
  while (insertAt > 0 && lines[insertAt - 1]!.trim() === "") {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, entry);
}

/**
 * Detects durable memory lines present in `baselineMarkdown` that disappeared
 * from `candidateMarkdown` without an explicit `forget` authorization, and
 * automatically restores them into their original sections.
 */
export function reconcileSilentMemoryDeletions(
  baselineMarkdown: string,
  candidateMarkdown: string,
  options?: ExplicitForgetOptions,
): SilentDeleteReconcileResult {
  if (!baselineMarkdown.trim()) {
    return {
      markdown: candidateMarkdown,
      restored: false,
      restoredEntries: [],
      restoredHeadings: [],
    };
  }
  const forgottenLines = toNormalizedSet(
    options?.forgottenLines,
    exactPreservedLineKey,
  );
  const forgottenSectionLines = toScopedLineMap(
    options?.forgottenSectionLines,
    exactPreservedLineKey,
  );
  const authorizedExactSectionLines = toCountedScopedLineMap(
    options?.authorizedExactSectionLines,
    exactPreservedLineKey,
  );
  const forgottenHeadings = toHeadingSet(options?.forgottenHeadings);

  const baseline = parseDocument(baselineMarkdown);
  const candidate = parseDocument(candidateMarkdown);

  // Two-phase per-section candidate matching:
  // Phase 1A matches exact preserved lines (indent + bullet + internal spaces)
  // first so a legitimately deleted `- note` never steals a surviving `* note`.
  const sectionExactCounts = new Map<string, Map<string, number>>();
  const countExactInSection = (
    sectionHeading: string,
    lines: readonly string[],
  ): void => {
    let bucket = sectionExactCounts.get(sectionHeading);
    if (!bucket) {
      bucket = new Map<string, number>();
      sectionExactCounts.set(sectionHeading, bucket);
    }
    for (const line of collectDurableLines(lines)) {
      const key = exactPreservedLineKey(line);
      if (key) bucket.set(key, (bucket.get(key) ?? 0) + 1);
    }
  };
  countExactInSection("", candidate.preamble);
  for (const section of candidate.sections) {
    countExactInSection(section.heading, section.lines.slice(1));
  }

  interface BaselineEntry {
    readonly sectionHeading: string;
    readonly rawLine: string;
    readonly exactKey: string;
    readonly bulletKey: string;
  }
  const afterExactPass: BaselineEntry[] = [];
  const checkExactSameSection = (
    sectionHeading: string,
    rawLine: string,
  ): void => {
    const exactKey = exactPreservedLineKey(rawLine);
    const bucket = sectionExactCounts.get(sectionHeading);
    const remaining = bucket?.get(exactKey) ?? 0;
    if (remaining > 0) {
      bucket!.set(exactKey, remaining - 1);
      return;
    }
    afterExactPass.push({
      sectionHeading,
      rawLine,
      exactKey,
      bulletKey: bulletEquivalenceKey(rawLine),
    });
  };
  for (const line of collectDurableLines(baseline.preamble)) {
    checkExactSameSection("", line);
  }
  for (const section of baseline.sections) {
    for (const line of collectDurableLines(section.lines.slice(1))) {
      checkExactSameSection(section.heading, line);
    }
  }

  // Phase 1B: build per-section bullet-equivalence pools from ONLY the
  // candidate lines left unconsumed after Phase 1A exact matching.
  const sectionBulletCounts = new Map<string, Map<string, number>>();
  for (const [sectionHeading, exactBucket] of sectionExactCounts.entries()) {
    let bulletBucket = sectionBulletCounts.get(sectionHeading);
    if (!bulletBucket) {
      bulletBucket = new Map<string, number>();
      sectionBulletCounts.set(sectionHeading, bulletBucket);
    }
    for (const [exactKey, count] of exactBucket.entries()) {
      if (count <= 0) continue;
      const bKey = bulletEquivalenceKey(exactKey);
      bulletBucket.set(bKey, (bulletBucket.get(bKey) ?? 0) + count);
    }
  }

  const unmatchedBaseline: BaselineEntry[] = [];
  for (const entry of afterExactPass) {
    const bulletBucket = sectionBulletCounts.get(entry.sectionHeading);
    const remaining = bulletBucket?.get(entry.bulletKey) ?? 0;
    if (remaining > 0) {
      bulletBucket!.set(entry.bulletKey, remaining - 1);
      continue;
    }
    unmatchedBaseline.push(entry);
  }

  // Pool any still-unconsumed candidate lines to allow legitimate cross-section moves.
  const crossSectionPool = new Map<string, number>();
  for (const bucket of sectionBulletCounts.values()) {
    for (const [key, count] of bucket.entries()) {
      if (count > 0) {
        crossSectionPool.set(key, (crossSectionPool.get(key) ?? 0) + count);
      }
    }
  }

  const preamble = candidateMarkdown ? [...candidate.preamble] : [];
  const sections: { heading: string; lines: string[] }[] =
    candidate.sections.map((section) => ({
      heading: section.heading,
      lines: [...section.lines],
    }));
  const restoredEntries: RestoredMemoryEntry[] = [];
  const restoredHeadingSet = new Set<string>();

  // Pass 2: for lines missing from their original section, allow cross-section
  // moves or explicit section-scoped/global/heading forgets; restore everything else.
  for (const {
    sectionHeading,
    rawLine,
    bulletKey,
    exactKey,
  } of unmatchedBaseline) {
    const movedRemaining = crossSectionPool.get(bulletKey) ?? 0;
    if (movedRemaining > 0) {
      crossSectionPool.set(bulletKey, movedRemaining - 1);
      continue;
    }
    if (forgottenLines.has(exactKey)) continue;
    if (forgottenSectionLines.get(sectionHeading)?.has(exactKey)) continue;
    const exactBucket = authorizedExactSectionLines.get(sectionHeading);
    const exactRemaining = exactBucket?.get(exactKey) ?? 0;
    if (exactRemaining > 0) {
      exactBucket!.set(exactKey, exactRemaining - 1);
      continue;
    }
    if (sectionHeading && forgottenHeadings.has(sectionHeading)) continue;

    restoredEntries.push({ section: sectionHeading, line: rawLine });
    if (!sectionHeading) {
      insertLineIntoLines(preamble, rawLine);
      continue;
    }
    restoredHeadingSet.add(sectionHeading);
    const existing = sections.find(
      (section) => section.heading === sectionHeading,
    );
    if (existing) {
      insertLineIntoLines(existing.lines, rawLine);
      continue;
    }
    const lastLine = (sections.at(-1)?.lines ?? preamble).at(-1);
    const createdLines = [`## ${sectionHeading}`, "", rawLine, ""];
    sections.push({
      heading: sectionHeading,
      lines:
        lastLine !== undefined && lastLine !== ""
          ? ["", ...createdLines]
          : createdLines,
    });
  }

  if (restoredEntries.length === 0) {
    return {
      markdown: candidateMarkdown,
      restored: false,
      restoredEntries: [],
      restoredHeadings: [],
    };
  }

  return {
    markdown: [
      ...preamble,
      ...sections.flatMap((section) => section.lines),
    ].join("\n"),
    restored: true,
    restoredEntries,
    restoredHeadings: [...restoredHeadingSet],
  };
}

/**
 * Explicitly forgets named durable lines or whole sections from `markdown`.
 * Only entries explicitly targeted by `targets` are removed.
 */
export function applyExplicitForget(
  markdown: string,
  targets: ExplicitForgetOptions,
): ExplicitForgetResult {
  const forgottenLines = toNormalizedSet(targets.forgottenLines);
  const forgottenSectionLines = toScopedLineMap(targets.forgottenSectionLines);
  const forgottenHeadings = toHeadingSet(targets.forgottenHeadings);
  if (
    forgottenLines.size === 0 &&
    forgottenSectionLines.size === 0 &&
    forgottenHeadings.size === 0
  ) {
    return { markdown, removedEntries: [], removedHeadings: [] };
  }
  const parsed = parseDocument(markdown);
  const removedEntries: RestoredMemoryEntry[] = [];
  const removedHeadings: string[] = [];

  const filterLines = (
    sectionHeading: string,
    lines: readonly string[],
  ): string[] => {
    const sectionTargets = forgottenSectionLines.get(sectionHeading);
    const kept: string[] = [];
    let fence: string | undefined;
    for (const line of lines) {
      const state = nextFenceState(line, fence);
      fence = state.fence;
      if (state.isFenceLine) {
        kept.push(line);
        continue;
      }
      const exactKey = exactPreservedLineKey(line);
      if (
        isDurableContentLine(line, fence !== undefined) &&
        (forgottenLines.has(exactKey) || sectionTargets?.has(exactKey) === true)
      ) {
        removedEntries.push({ section: sectionHeading, line });
        continue;
      }
      kept.push(line);
    }
    return kept;
  };

  const preamble = filterLines("", parsed.preamble);
  const sections: { heading: string; lines: string[] }[] = [];
  for (const section of parsed.sections) {
    if (forgottenHeadings.has(section.heading)) {
      removedHeadings.push(section.heading);
      for (const line of collectDurableLines(section.lines.slice(1))) {
        removedEntries.push({ section: section.heading, line });
      }
      continue;
    }
    const header = section.lines[0]!;
    const body = filterLines(section.heading, section.lines.slice(1));
    sections.push({ heading: section.heading, lines: [header, ...body] });
  }

  return {
    markdown: [
      ...preamble,
      ...sections.flatMap((section) => section.lines),
    ].join("\n"),
    removedEntries,
    removedHeadings,
  };
}

/**
 * Turn-level anti-silent-delete guard modeled after Orca's BotMemoryRecord:
 * tracks each Agent's baseline memory before a turn, accepts explicit `forget`
 * approvals during the turn, and automatically restores silently removed lines
 * when the turn converges.
 */
const MAX_TRACKED_MEMORY_AGENTS = 1024;

export class MemoryTurnGuard {
  readonly #baselines = new Map<string, string>();
  readonly #retiredEntries = new Map<string, RetiredMemoryEntry[]>();
  readonly #explicitForgets = new Map<
    string,
    {
      lines: Set<string>;
      sectionLines: Map<string, Set<string>>;
      headings: Set<string>;
    }
  >();

  constructor(
    private readonly options: {
      readonly logger?: Pick<AgentLogger, "log">;
      readonly onSilentDeleteRestored?: (event: SilentDeleteEvent) => void;
    } = {},
  ) {}

  /** Records the authoritative baseline memory for an Agent prior to a turn. */
  captureBaseline(agentId: string, markdown: string): void {
    this.#baselines.delete(agentId);
    if (this.#baselines.size >= MAX_TRACKED_MEMORY_AGENTS) {
      const oldest = this.#baselines.keys().next().value;
      if (oldest !== undefined) {
        this.#baselines.delete(oldest);
        this.#explicitForgets.delete(oldest);
        this.#retiredEntries.delete(oldest);
      }
    }
    this.#baselines.set(agentId, markdown);
  }

  /** Stores active 14-day retired/forgotten entries for an Agent. */
  captureRetiredEntries(
    agentId: string,
    entries: readonly RetiredMemoryEntry[],
  ): void {
    this.#retiredEntries.set(agentId, [...entries]);
  }

  /** Appends newly retired/forgotten entries for an Agent into the 14-day guard. */
  recordRetiredEntries(
    agentId: string,
    entries: readonly RetiredMemoryEntry[],
  ): void {
    if (entries.length === 0) return;
    const byFp = new Map<string, RetiredMemoryEntry>();
    for (const existing of this.#retiredEntries.get(agentId) ?? []) {
      byFp.set(existing.fingerprint, existing);
    }
    for (const entry of entries) {
      byFp.set(entry.fingerprint, entry);
    }
    this.#retiredEntries.set(agentId, [...byFp.values()]);
  }

  /** Removes tracked baseline and explicit-forget state for an Agent. */
  forgetAgent(agentId: string): void {
    this.#baselines.delete(agentId);
    this.#explicitForgets.delete(agentId);
    this.#retiredEntries.delete(agentId);
  }

  /** Clears all tracked baseline and explicit-forget state on service teardown. */
  clear(): void {
    this.#baselines.clear();
    this.#explicitForgets.clear();
    this.#retiredEntries.clear();
  }

  /** Returns the current baseline tracked for an Agent, if captured. */
  getBaseline(agentId: string): string | undefined {
    return this.#baselines.get(agentId);
  }

  /** Authorizes explicit deletion of specific lines or sections during the active turn. */
  recordExplicitForget(agentId: string, targets: ExplicitForgetOptions): void {
    let bucket = this.#explicitForgets.get(agentId);
    if (!bucket) {
      bucket = {
        lines: new Set(),
        sectionLines: new Map(),
        headings: new Set(),
      };
      this.#explicitForgets.set(agentId, bucket);
    }
    for (const line of toNormalizedSet(targets.forgottenLines)) {
      bucket.lines.add(line);
    }
    for (const [section, lines] of toScopedLineMap(
      targets.forgottenSectionLines,
    ).entries()) {
      let sectionSet = bucket.sectionLines.get(section);
      if (!sectionSet) {
        sectionSet = new Set<string>();
        bucket.sectionLines.set(section, sectionSet);
      }
      for (const line of lines) {
        sectionSet.add(line);
      }
    }
    for (const heading of toHeadingSet(targets.forgottenHeadings)) {
      bucket.headings.add(heading);
    }
  }

  /**
   * Reconciles post-turn memory content against the captured baseline. Any
   * durable line removed without an explicit `forget` is automatically restored
   * and recorded as an `agent_memory.silent_delete_restored` event.
   */
  reconcileTurn(
    agentId: string,
    currentMarkdown: string,
    options: {
      readonly freshEvidence?: readonly string[];
      readonly nowMs?: number;
    } = {},
  ): SilentDeleteReconcileResult {
    const baseline = this.#baselines.get(agentId) ?? "";
    const approved = this.#explicitForgets.get(agentId);
    this.#explicitForgets.delete(agentId);

    const forgetOptions: ExplicitForgetOptions = {
      forgottenLines: approved?.lines,
      forgottenSectionLines: approved?.sectionLines,
      forgottenHeadings: approved?.headings,
    };
    let result = reconcileSilentMemoryDeletions(
      baseline,
      currentMarkdown,
      forgetOptions,
    );
    const retired = this.#retiredEntries.get(agentId);
    const antiRes = filterResurrectedMemoryLines(
      baseline,
      result.markdown,
      retired,
      options.freshEvidence ?? [],
      options.nowMs !== undefined ? { nowMs: options.nowMs } : {},
    );
    let finalMarkdown = antiRes.markdown;
    if (antiRes.blocked.length > 0) {
      const postBlockedGuard = reconcileSilentMemoryDeletions(
        baseline,
        finalMarkdown,
        forgetOptions,
      );
      if (postBlockedGuard.restored) {
        finalMarkdown = postBlockedGuard.markdown;
        result = {
          markdown: finalMarkdown,
          restored: true,
          restoredEntries: [
            ...result.restoredEntries,
            ...postBlockedGuard.restoredEntries,
          ],
          restoredHeadings: [
            ...new Set([
              ...result.restoredHeadings,
              ...postBlockedGuard.restoredHeadings,
            ]),
          ],
        };
      }
    }
    this.#baselines.set(agentId, finalMarkdown);

    if (result.restored) {
      const event: SilentDeleteEvent = {
        agentId,
        restoredCount: result.restoredEntries.length,
        restoredEntries: result.restoredEntries,
        restoredHeadings: result.restoredHeadings,
      };
      this.options.logger?.log("warn", "agent_memory.silent_delete_restored", {
        agentId: event.agentId,
        restoredCount: event.restoredCount,
        restoredHeadings: event.restoredHeadings,
      });
      this.options.onSilentDeleteRestored?.(event);
    }
    if (antiRes.blocked.length > 0) {
      this.options.logger?.log(
        "info",
        "agent_memory.anti_resurrection_blocked",
        {
          agentId,
          blockedCount: antiRes.blocked.length,
        },
      );
    }
    return {
      ...result,
      markdown: finalMarkdown,
      ...(antiRes.blocked.length > 0
        ? { blockedResurrections: antiRes.blocked }
        : {}),
    };
  }
}
