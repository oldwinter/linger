import type { AgentLogger } from "../../observability/agent-log.js";

const HEADING = /^## +(.*\S)\s*$/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;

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

/** Structured event emitted whenever the anti-silent-delete guardrail restores entries. */
export interface SilentDeleteEvent {
  readonly agentId: string;
  readonly restoredCount: number;
  readonly restoredEntries: readonly RestoredMemoryEntry[];
  readonly restoredHeadings: readonly string[];
}

/** Targets explicitly authorized for deletion via a `forget` operation. */
export interface ExplicitForgetOptions {
  readonly forgottenLines?: readonly string[] | ReadonlySet<string>;
  readonly forgottenHeadings?: readonly string[] | ReadonlySet<string>;
}

/** Outcome of comparing a baseline memory document against a modified candidate. */
export interface SilentDeleteReconcileResult {
  readonly markdown: string;
  readonly restored: boolean;
  readonly restoredEntries: readonly RestoredMemoryEntry[];
  readonly restoredHeadings: readonly string[];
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
    const marker = FENCE.exec(line)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) {
      fence = fence ? undefined : marker;
    }
    const heading = fence || marker ? undefined : HEADING.exec(line)?.[1];
    if (heading !== undefined) {
      sections.push({ heading: heading.trim(), lines: [line] });
    } else {
      (sections.at(-1)?.lines ?? preamble).push(line);
    }
  }
  return { preamble, sections };
}

/** Normalizes a durable memory line for resilient identity comparison. */
export function normalizeMemoryLine(line: string): string {
  return line.trim().replace(/\s+/gu, " ");
}

function isDurableContentLine(line: string, inFence: boolean): boolean {
  if (inFence) return false;
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (HEADING.test(line)) return false;
  if (FENCE.test(line)) return false;
  // Document title line (`# Agent memory`) is structural, not a fact entry.
  if (/^# +\S/u.test(line)) return false;
  return true;
}

function collectDurableLines(lines: readonly string[]): string[] {
  const durable: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const marker = FENCE.exec(line)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) {
      fence = fence ? undefined : marker;
      continue;
    }
    if (isDurableContentLine(line, fence !== undefined)) {
      durable.push(line);
    }
  }
  return durable;
}

function toNormalizedSet(
  values: readonly string[] | ReadonlySet<string> | undefined,
): Set<string> {
  const set = new Set<string>();
  if (!values) return set;
  for (const raw of values) {
    const norm = normalizeMemoryLine(raw);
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
    const norm = raw
      .trim()
      .replace(/^#+\s*/u, "")
      .trim();
    if (norm) set.add(norm);
  }
  return set;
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
  const forgottenLines = toNormalizedSet(options?.forgottenLines);
  const forgottenHeadings = toHeadingSet(options?.forgottenHeadings);

  const baseline = parseDocument(baselineMarkdown);
  const candidate = parseDocument(candidateMarkdown);

  // Build frequency map of all durable lines remaining anywhere in candidate.
  const remainingCounts = new Map<string, number>();
  const countLines = (lines: readonly string[]): void => {
    for (const line of collectDurableLines(lines)) {
      const key = normalizeMemoryLine(line);
      remainingCounts.set(key, (remainingCounts.get(key) ?? 0) + 1);
    }
  };
  countLines(candidate.preamble);
  for (const section of candidate.sections) {
    countLines(section.lines.slice(1));
  }

  const preamble = candidateMarkdown ? [...candidate.preamble] : [];
  const sections: { heading: string; lines: string[] }[] =
    candidate.sections.map((section) => ({
      heading: section.heading,
      lines: [...section.lines],
    }));
  const restoredEntries: RestoredMemoryEntry[] = [];
  const restoredHeadingSet = new Set<string>();

  const consumeOrRestore = (sectionHeading: string, rawLine: string): void => {
    const key = normalizeMemoryLine(rawLine);
    const remaining = remainingCounts.get(key) ?? 0;
    if (remaining > 0) {
      remainingCounts.set(key, remaining - 1);
      return;
    }
    if (forgottenLines.has(key)) return;
    if (sectionHeading && forgottenHeadings.has(sectionHeading)) return;

    restoredEntries.push({ section: sectionHeading, line: rawLine });
    if (!sectionHeading) {
      insertLineIntoLines(preamble, rawLine);
      return;
    }
    const existing = sections.find(
      (section) => section.heading === sectionHeading,
    );
    if (existing) {
      insertLineIntoLines(existing.lines, rawLine);
      return;
    }
    restoredHeadingSet.add(sectionHeading);
    const lastLine = (sections.at(-1)?.lines ?? preamble).at(-1);
    const createdLines = [`## ${sectionHeading}`, "", rawLine, ""];
    sections.push({
      heading: sectionHeading,
      lines:
        lastLine !== undefined && lastLine !== ""
          ? ["", ...createdLines]
          : createdLines,
    });
  };

  for (const line of collectDurableLines(baseline.preamble)) {
    consumeOrRestore("", line);
  }
  for (const section of baseline.sections) {
    for (const line of collectDurableLines(section.lines.slice(1))) {
      consumeOrRestore(section.heading, line);
    }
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
  const forgottenHeadings = toHeadingSet(targets.forgottenHeadings);
  if (forgottenLines.size === 0 && forgottenHeadings.size === 0) {
    return { markdown, removedEntries: [], removedHeadings: [] };
  }
  const parsed = parseDocument(markdown);
  const removedEntries: RestoredMemoryEntry[] = [];
  const removedHeadings: string[] = [];

  const filterLines = (
    sectionHeading: string,
    lines: readonly string[],
  ): string[] => {
    const kept: string[] = [];
    let fence: string | undefined;
    for (const line of lines) {
      const marker = FENCE.exec(line)?.[1];
      if (marker && (!fence || marker.startsWith(fence))) {
        fence = fence ? undefined : marker;
        kept.push(line);
        continue;
      }
      if (
        isDurableContentLine(line, fence !== undefined) &&
        forgottenLines.has(normalizeMemoryLine(line))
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
  readonly #explicitForgets = new Map<
    string,
    { lines: Set<string>; headings: Set<string> }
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
      }
    }
    this.#baselines.set(agentId, markdown);
  }

  /** Removes tracked baseline and explicit-forget state for an Agent. */
  forgetAgent(agentId: string): void {
    this.#baselines.delete(agentId);
    this.#explicitForgets.delete(agentId);
  }

  /** Returns the current baseline tracked for an Agent, if captured. */
  getBaseline(agentId: string): string | undefined {
    return this.#baselines.get(agentId);
  }

  /** Authorizes explicit deletion of specific lines or sections during the active turn. */
  recordExplicitForget(agentId: string, targets: ExplicitForgetOptions): void {
    let bucket = this.#explicitForgets.get(agentId);
    if (!bucket) {
      bucket = { lines: new Set(), headings: new Set() };
      this.#explicitForgets.set(agentId, bucket);
    }
    for (const line of toNormalizedSet(targets.forgottenLines)) {
      bucket.lines.add(line);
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
  ): SilentDeleteReconcileResult {
    const baseline = this.#baselines.get(agentId) ?? "";
    const approved = this.#explicitForgets.get(agentId);
    this.#explicitForgets.delete(agentId);

    const result = reconcileSilentMemoryDeletions(baseline, currentMarkdown, {
      forgottenLines: approved?.lines,
      forgottenHeadings: approved?.headings,
    });
    this.#baselines.set(agentId, result.markdown);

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
    return result;
  }
}
