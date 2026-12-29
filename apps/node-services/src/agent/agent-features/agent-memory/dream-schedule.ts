import { exactPreservedLineKey, nextFenceState } from "./anti-resurrection.js";

/** Default local wall-clock time (`HH:MM`) for nightly Dream pruning (Orca-aligned). */
export const DREAM_DEFAULT_AT = "03:00";
export const DREAM_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/u;

/** Target compact index budget for MEMORY.md (Orca targets ~60 lines, hard-caps 200). */
export const DREAM_TARGET_INDEX_BYTES = 24_000;
export const DREAM_TARGET_INDEX_LINES = 60;

/** Over-budget thresholds that trigger an immediate off-schedule Dream pass. */
export const DREAM_BLOAT_BYTES_THRESHOLD = 32_000;
export const DREAM_BLOAT_LINES_THRESHOLD = 200;

/** Minimum size before a daily scheduled Dream calls the LLM on an already-tidy memory. */
export const DREAM_MIN_REVIEW_BYTES = 2_048;
export const DREAM_MIN_REVIEW_LINES = 12;

/** Minimum spacing between off-schedule over-budget Dream passes for one Agent. */
export const DREAM_BLOAT_COOLDOWN_MS = 6 * 60 * 60_000;

/** Consecutive Dream failures allowed within one daily slot before circuit-breaking until the next slot. */
export const DREAM_MAX_CONSECUTIVE_FAILURES = 5;

const HEADING = /^## +(.*\S)\s*$/u;
const DOC_TITLE = /^# +\S/u;

export interface AgentMemoryDreamConfig {
  /** Default true: nightly scheduled Dream pruning + over-budget threshold convergence. */
  readonly enabled?: boolean;
  /** Local wall-clock time `HH:MM` when the daily Dream slot opens (default `"03:00"`). */
  readonly at?: string;
  readonly targetIndexBytes?: number;
  readonly targetIndexLines?: number;
  readonly bloatBytesThreshold?: number;
  readonly bloatLinesThreshold?: number;
  readonly minReviewBytes?: number;
  readonly minReviewLines?: number;
  readonly bloatCooldownMs?: number;
  readonly maxConsecutiveFailures?: number;
}

export interface ResolvedDreamConfig {
  readonly enabled: boolean;
  readonly at: string;
  readonly targetIndexBytes: number;
  readonly targetIndexLines: number;
  readonly bloatBytesThreshold: number;
  readonly bloatLinesThreshold: number;
  readonly minReviewBytes: number;
  readonly minReviewLines: number;
  readonly bloatCooldownMs: number;
  readonly maxConsecutiveFailures: number;
}

export type DreamTriggerReason = "daily_schedule" | "over_budget" | "manual";

export interface MemoryMetrics {
  readonly bytes: number;
  readonly totalLines: number;
  readonly durableLines: number;
  readonly duplicateDurableLines: number;
  readonly isBloated: boolean;
}

export interface DreamDueDecision {
  readonly due: boolean;
  readonly reason?: Exclude<DreamTriggerReason, "manual">;
  readonly slot: number;
}

export interface DreamRunSummary {
  readonly at: number;
  readonly slot: number;
  readonly reason: DreamTriggerReason;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly beforeLines: number;
  readonly afterLines: number;
  readonly dedupedCount: number;
  readonly salvagedCount: number;
  readonly mergedOrRetiredCount: number;
  readonly demotedCount: number;
  readonly outboundJournalCount: number;
  readonly newlyRetiredCount: number;
  readonly outboundRetiredCount: number;
  readonly skippedProtectedOpsCount?: number;
}

interface AgentDreamState {
  lastCheckedSlot: number;
  lastDreamedRevision?: number;
  lastModelReviewRevision?: number;
  lastModelReviewAt?: number;
  lastBloatAttemptAt?: number;
  consecutiveFailures: number;
  disabledSlot?: number;
  lastSummary?: DreamRunSummary;
}

export function resolveDreamConfig(
  config?: AgentMemoryDreamConfig,
): ResolvedDreamConfig {
  const at =
    config?.at && DREAM_TIME_PATTERN.test(config.at)
      ? config.at
      : DREAM_DEFAULT_AT;
  return {
    enabled: config?.enabled ?? true,
    at,
    targetIndexBytes: config?.targetIndexBytes ?? DREAM_TARGET_INDEX_BYTES,
    targetIndexLines: config?.targetIndexLines ?? DREAM_TARGET_INDEX_LINES,
    bloatBytesThreshold:
      config?.bloatBytesThreshold ?? DREAM_BLOAT_BYTES_THRESHOLD,
    bloatLinesThreshold:
      config?.bloatLinesThreshold ?? DREAM_BLOAT_LINES_THRESHOLD,
    minReviewBytes: config?.minReviewBytes ?? DREAM_MIN_REVIEW_BYTES,
    minReviewLines: config?.minReviewLines ?? DREAM_MIN_REVIEW_LINES,
    bloatCooldownMs: config?.bloatCooldownMs ?? DREAM_BLOAT_COOLDOWN_MS,
    maxConsecutiveFailures:
      config?.maxConsecutiveFailures ?? DREAM_MAX_CONSECUTIVE_FAILURES,
  };
}

export function parseDreamTime(at: string): {
  readonly hour: number;
  readonly minute: number;
} {
  if (!DREAM_TIME_PATTERN.test(at)) {
    return { hour: 3, minute: 0 };
  }
  return {
    hour: Number(at.slice(0, 2)),
    minute: Number(at.slice(3, 5)),
  };
}

/**
 * Latest scheduled daily Dream start timestamp at or before `nowMs` on the
 * host's local clock (modeled after Orca's `tidyUpSlot`). If the host was
 * asleep through `at`, the open slot stays due until caught up or the next
 * day's slot opens.
 */
export function dreamSlotAt(nowMs: number, at = DREAM_DEFAULT_AT): number {
  const { hour, minute } = parseDreamTime(at);
  const day = new Date(nowMs);
  day.setHours(hour, minute, 0, 0);
  if (day.getTime() > nowMs) {
    day.setDate(day.getDate() - 1);
    day.setHours(hour, minute, 0, 0);
  }
  return day.getTime();
}

/** Computes structural size and bloat metrics for a persisted MEMORY.md string. */
export function inspectMemoryMetrics(
  markdown: string,
  thresholds: Pick<
    ResolvedDreamConfig,
    "bloatBytesThreshold" | "bloatLinesThreshold"
  > = {
    bloatBytesThreshold: DREAM_BLOAT_BYTES_THRESHOLD,
    bloatLinesThreshold: DREAM_BLOAT_LINES_THRESHOLD,
  },
): MemoryMetrics {
  const trimmed = markdown.trimEnd();
  if (!trimmed) {
    return {
      bytes: 0,
      totalLines: 0,
      durableLines: 0,
      duplicateDurableLines: 0,
      isBloated: false,
    };
  }
  const bytes = Buffer.byteLength(markdown, "utf8");
  const lines = trimmed.split(/\r?\n/u);
  let fence: string | undefined;
  let section = "";
  let durableLines = 0;
  let duplicateDurableLines = 0;
  const seenBySection = new Map<string, Set<string>>();
  for (const line of lines) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (state.isFenceLine || fence !== undefined) continue;
    const headingMatch = HEADING.exec(line);
    if (headingMatch?.[1]) {
      section = headingMatch[1].trim();
      continue;
    }
    const t = line.trim();
    if (!t || DOC_TITLE.test(line)) continue;
    durableLines += 1;
    const exactKey = exactPreservedLineKey(line);
    let bucket = seenBySection.get(section);
    if (!bucket) {
      bucket = new Set<string>();
      seenBySection.set(section, bucket);
    }
    if (bucket.has(exactKey)) {
      duplicateDurableLines += 1;
    } else {
      bucket.add(exactKey);
    }
  }
  return {
    bytes,
    totalLines: lines.length,
    durableLines,
    duplicateDurableLines,
    isBloated:
      bytes > thresholds.bloatBytesThreshold ||
      lines.length > thresholds.bloatLinesThreshold,
  };
}

/**
 * Tracks per-Agent daily Dream slots, over-budget cooldowns, and bounded
 * failure circuit-breaking without requiring extra database schema migrations.
 */
export class AgentMemoryDreamScheduler {
  readonly config: ResolvedDreamConfig;
  readonly #agents = new Map<string, AgentDreamState>();
  readonly #knownBloated = new Set<string>();

  constructor(config?: AgentMemoryDreamConfig) {
    this.config = resolveDreamConfig(config);
  }

  /**
   * Observes the current memory metrics of an Agent (for example during
   * runtime projection or after consolidation) so over-budget convergence can
   * wake promptly on the next reconcile tick without waiting for 03:00.
   */
  observeMemory(
    agentId: string,
    markdown: string,
    nowMs?: number,
  ): MemoryMetrics {
    if (nowMs !== undefined && !this.#agents.has(agentId)) {
      this.#agents.set(agentId, {
        lastCheckedSlot: dreamSlotAt(nowMs, this.config.at),
        consecutiveFailures: 0,
      });
    }
    const metrics = inspectMemoryMetrics(markdown, this.config);
    if (metrics.isBloated) {
      this.#knownBloated.add(agentId);
    } else {
      this.#knownBloated.delete(agentId);
    }
    return metrics;
  }

  /**
   * Decides whether an Agent is due for a scheduled Dream pass at `nowMs`.
   * On first observation after startup, healthy agents seed their checked slot
   * to the currently open slot so restarts never trigger an LLM stampede;
   * already-bloated agents become immediately eligible for `over_budget`.
   */
  evaluateDue(agentId: string, nowMs: number): DreamDueDecision {
    const slot = dreamSlotAt(nowMs, this.config.at);
    if (!this.config.enabled) {
      return { due: false, slot };
    }
    let state = this.#agents.get(agentId);
    if (!state) {
      state = {
        lastCheckedSlot: slot,
        consecutiveFailures: 0,
      };
      this.#agents.set(agentId, state);
    }
    if (state.disabledSlot === slot) {
      return { due: false, slot };
    }
    if (slot > state.lastCheckedSlot) {
      return { due: true, reason: "daily_schedule", slot };
    }
    if (this.#knownBloated.has(agentId)) {
      const lastBloat = state.lastBloatAttemptAt;
      if (
        lastBloat === undefined ||
        nowMs - lastBloat >= this.config.bloatCooldownMs
      ) {
        return { due: true, reason: "over_budget", slot };
      }
    }
    return { due: false, slot };
  }

  /**
   * Determines whether a Dream pass that has already run Stage-0 salvage
   * should invoke the ops-only Dream LLM, or settle cleanly at 0 LLM tokens.
   */
  shouldInvokeDreamModel(params: {
    readonly agentId: string;
    readonly reason: DreamTriggerReason;
    readonly revision: number;
    readonly metrics: MemoryMetrics;
    readonly nowMs?: number;
  }): boolean {
    const { agentId, reason, revision, metrics, nowMs } = params;
    if (metrics.durableLines === 0) return false;
    if (reason === "manual") return true;
    const state = this.#agents.get(agentId);
    // Avoid back-to-back double dispatch only when an actual Dream model
    // review already succeeded on this revision shortly before 03:00.
    if (
      reason === "daily_schedule" &&
      state?.lastModelReviewAt !== undefined &&
      state.lastModelReviewRevision === revision &&
      nowMs !== undefined &&
      nowMs - state.lastModelReviewAt < this.config.bloatCooldownMs
    ) {
      return false;
    }
    if (metrics.isBloated) return true;
    if (reason === "over_budget") {
      // Stage-0 already converged the memory below the bloat threshold.
      return false;
    }
    // Daily scheduled Dream: skip tiny or unchanged memories (0 LLM tokens).
    const meetsReviewSize =
      metrics.durableLines >= this.config.minReviewLines &&
      metrics.bytes >= this.config.minReviewBytes;
    if (!meetsReviewSize) return false;
    if (
      state?.lastDreamedRevision !== undefined &&
      state.lastDreamedRevision === revision &&
      metrics.bytes <= this.config.targetIndexBytes &&
      metrics.durableLines <= this.config.targetIndexLines
    ) {
      return false;
    }
    return true;
  }

  recordAttempt(
    agentId: string,
    reason: DreamTriggerReason,
    nowMs: number,
  ): number | undefined {
    const slot = dreamSlotAt(nowMs, this.config.at);
    const state = this.#ensureState(agentId, slot);
    const previous = state.lastBloatAttemptAt;
    if (
      reason === "over_budget" ||
      (reason === "daily_schedule" && this.#knownBloated.has(agentId))
    ) {
      state.lastBloatAttemptAt = nowMs;
    }
    return previous;
  }

  restoreBloatAttemptAt(
    agentId: string,
    previousAttemptAt: number | undefined,
  ): void {
    const state = this.#agents.get(agentId);
    if (!state) return;
    if (previousAttemptAt === undefined) {
      delete state.lastBloatAttemptAt;
    } else {
      state.lastBloatAttemptAt = previousAttemptAt;
    }
  }

  recordChecked(agentId: string, slot: number, revision?: number): void {
    const state = this.#ensureState(agentId, slot);
    state.lastCheckedSlot = Math.max(state.lastCheckedSlot, slot);
    if (revision !== undefined && state.lastDreamedRevision === undefined) {
      state.lastDreamedRevision = revision;
    }
  }

  recordSucceeded(
    agentId: string,
    revision: number,
    summary: DreamRunSummary,
    resultingMemory: string,
    options?: { readonly llmInvoked?: boolean },
  ): void {
    const state = this.#ensureState(agentId, summary.slot);
    const wasBloated = this.#knownBloated.has(agentId);
    state.lastCheckedSlot = Math.max(state.lastCheckedSlot, summary.slot);
    state.lastDreamedRevision = revision;
    if (options?.llmInvoked !== false) {
      state.lastModelReviewRevision = revision;
      state.lastModelReviewAt = summary.at;
    }
    state.consecutiveFailures = 0;
    state.disabledSlot = undefined;
    state.lastSummary = summary;
    this.observeMemory(agentId, resultingMemory);
    if (
      summary.reason === "over_budget" ||
      wasBloated ||
      this.#knownBloated.has(agentId)
    ) {
      state.lastBloatAttemptAt = summary.at;
    }
  }

  /**
   * Records a Dream failure and returns true when the per-slot circuit breaker
   * trips, deferring further scheduled attempts until the next daily slot.
   */
  recordFailed(agentId: string, nowMs: number): boolean {
    const slot = dreamSlotAt(nowMs, this.config.at);
    const state = this.#ensureState(agentId, slot);
    state.consecutiveFailures += 1;
    state.lastBloatAttemptAt = nowMs;
    if (state.consecutiveFailures >= this.config.maxConsecutiveFailures) {
      state.disabledSlot = slot;
      return true;
    }
    return false;
  }

  resetManual(agentId: string): void {
    const state = this.#agents.get(agentId);
    if (!state) return;
    state.consecutiveFailures = 0;
    state.disabledSlot = undefined;
  }

  forget(agentId: string): void {
    this.#agents.delete(agentId);
    this.#knownBloated.delete(agentId);
  }

  lastSummary(agentId: string): DreamRunSummary | undefined {
    return this.#agents.get(agentId)?.lastSummary;
  }

  #ensureState(agentId: string, slot: number): AgentDreamState {
    let state = this.#agents.get(agentId);
    if (!state) {
      state = { lastCheckedSlot: slot, consecutiveFailures: 0 };
      this.#agents.set(agentId, state);
    }
    return state;
  }
}
