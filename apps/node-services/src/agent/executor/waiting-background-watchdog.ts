import { redactCommandText } from "@linger/service-kit/command-redaction";

import {
  sanitizeRuntimeFailureDetail,
  type RunActivityContentBlock,
  type RunActivityKind,
  type RunEvent,
  type RuntimeDirectives,
} from "./provider.js";
import { isGoalModeDirectives } from "../prompt/accepted-notification.js";

/** Default idle timeout (15 minutes) for silent `waiting_background` runs. */
export const DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS = 15 * 60 * 1_000;
/** Elevated idle timeout (30 minutes) for Antigravity `/goal` runs, matching Local Daemon's `antigravityBackgroundLimit`. */
export const GOAL_WAITING_BACKGROUND_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;
/** Minimum allowed value for `AGENT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS` (30s). */
export const MIN_WAITING_BACKGROUND_IDLE_TIMEOUT_MS = 30_000;
/** Maximum allowed value for `AGENT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS` (24h). */
export const MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
/** Safety wall-clock ceiling (24h) while paused for human approval so orphaned waits cannot leak forever. */
export const DEFAULT_HUMAN_APPROVAL_WALL_CLOCK_CAP_MS = 24 * 60 * 60 * 1_000;

/**
 * Resolves the effective `waiting_background` idle timeout for a Run.
 * Only Antigravity Goal runs (`executingRuntimeType === "antigravity"` with
 * `"goal"` directives) elevate the default 15-minute watchdog to 30 minutes
 * while preserving any explicit higher env override. Non-Antigravity and
 * non-goal runs keep `baseTimeoutMs` unchanged.
 */
export function resolveWaitingBackgroundIdleTimeoutMs(
  baseTimeoutMs: number,
  directives: RuntimeDirectives | undefined,
  executingRuntimeType: string | undefined,
): number {
  if (isGoalModeDirectives(directives, executingRuntimeType)) {
    return Math.max(baseTimeoutMs, GOAL_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
  }
  return baseTimeoutMs;
}

const COMMAND_SUMMARY_MAX_CHARS = 80;
const MAX_REPORTED_ACTIVITIES = 3;

const NON_BACKGROUND_TOOL_KINDS: ReadonlySet<RunActivityKind> = new Set([
  "interaction",
  "message",
  "recovery",
  "response",
  "review",
]);

export interface OpenBackgroundActivitySummary {
  readonly activityId: string;
  readonly kind: RunActivityKind;
  readonly title: string;
  readonly isCommand: boolean;
  readonly summary?: string;
}

export interface WaitingBackgroundTimeoutSnapshot {
  readonly idleTimeoutMs: number;
  readonly idleDurationMs: number;
  readonly waitingSinceUnixMs: number;
  readonly openActivities: readonly OpenBackgroundActivitySummary[];
  /** Redacted single-line diagnostic summary for `RuntimeExecutionFailure.detail`. */
  readonly detail: string;
  /** Readable single-line notice attached to stalled activity events. */
  readonly activityNoticeText: string;
}

export interface WaitingBackgroundWatchdogOptions {
  readonly idleTimeoutMs: number;
  readonly humanApprovalWallClockCapMs?: number;
  readonly onTimeout: (snapshot: WaitingBackgroundTimeoutSnapshot) => void;
  readonly now?: () => number;
  readonly setTimer?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * Parses `AGENT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS` from process environment.
 * Absent or blank uses the 15-minute default; explicit values must be base-10
 * integers within `[30_000, 86_400_000]`.
 */
export function parseWaitingBackgroundIdleTimeoutMs(
  value: string | undefined,
): number {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    return DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS;
  }
  if (!/^\d+$/u.test(trimmed)) {
    throw new TypeError(
      `AGENT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS must be an integer between ${MIN_WAITING_BACKGROUND_IDLE_TIMEOUT_MS} and ${MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS}`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_WAITING_BACKGROUND_IDLE_TIMEOUT_MS ||
    parsed > MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS
  ) {
    throw new TypeError(
      `AGENT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS must be an integer between ${MIN_WAITING_BACKGROUND_IDLE_TIMEOUT_MS} and ${MAX_WAITING_BACKGROUND_IDLE_TIMEOUT_MS}`,
    );
  }
  return parsed;
}

interface TrackedOpenActivity {
  readonly activityId: string;
  readonly kind: RunActivityKind;
  readonly title: string;
  readonly isCommand: boolean;
  summary?: string;
}

/**
 * Tracks a Run while it is in `waiting_background` and fires once if no
 * substantive progress event arrives for `idleTimeoutMs`.
 *
 * Any substantive progress event (`activity.started`, `activity.updated`,
 * `activity.finished`, `tool.called`, `tool.returned`, non-empty `message.delta`,
 * `model.responded`, `plan.updated`, `file.*`) resets the idle deadline while
 * waiting, and leaving `waiting_background` cancels the timer completely so
 * active long-running commands are never killed prematurely.
 */
export class WaitingBackgroundWatchdog {
  readonly #idleTimeoutMs: number;
  readonly #humanApprovalWallClockCapMs: number;
  readonly #onTimeout: (snapshot: WaitingBackgroundTimeoutSnapshot) => void;
  readonly #now: () => number;
  readonly #setTimer: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (timer: ReturnType<typeof setTimeout>) => void;

  readonly #openActivities = new Map<string, TrackedOpenActivity>();
  readonly #humanApprovalTokens = new Set<string>();
  #waiting = false;
  #waitingSinceMs = 0;
  #lastProgressMs = 0;
  #activeStartedAtMs = 0;
  #remainingActiveMs: number | null = null;
  #pausedSinceMs: number | null = null;
  #accumulatedPausedMs = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #timerGeneration = 0;
  #wallCapTimer: ReturnType<typeof setTimeout> | null = null;
  #wallCapTimerGeneration = 0;
  #disposed = false;
  #triggered: WaitingBackgroundTimeoutSnapshot | null = null;

  constructor(options: WaitingBackgroundWatchdogOptions) {
    if (!Number.isFinite(options.idleTimeoutMs) || options.idleTimeoutMs <= 0) {
      throw new TypeError(
        "WaitingBackgroundWatchdog idleTimeoutMs must be a positive finite number",
      );
    }
    const wallClockCapMs =
      options.humanApprovalWallClockCapMs ??
      DEFAULT_HUMAN_APPROVAL_WALL_CLOCK_CAP_MS;
    if (!Number.isFinite(wallClockCapMs) || wallClockCapMs <= 0) {
      throw new TypeError(
        "WaitingBackgroundWatchdog humanApprovalWallClockCapMs must be a positive finite number",
      );
    }
    this.#idleTimeoutMs = Math.floor(options.idleTimeoutMs);
    this.#humanApprovalWallClockCapMs = Math.floor(wallClockCapMs);
    this.#onTimeout = options.onTimeout;
    this.#now = options.now ?? (() => Date.now());
    this.#setTimer =
      options.setTimer ??
      ((callback, delayMs) => setTimeout(callback, delayMs));
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  get waiting(): boolean {
    return this.#waiting;
  }

  get pausedForHumanApproval(): boolean {
    return this.#humanApprovalTokens.size > 0;
  }

  triggeredSnapshot(): WaitingBackgroundTimeoutSnapshot | null {
    return this.#triggered;
  }

  pauseForHumanApproval(token: string): void {
    if (this.#disposed || this.#triggered !== null) {
      return;
    }
    const normalized = token.trim();
    if (!normalized || this.#humanApprovalTokens.has(normalized)) {
      return;
    }
    const wasPaused = this.#humanApprovalTokens.size > 0;
    this.#humanApprovalTokens.add(normalized);
    if (wasPaused) {
      if (
        this.#waiting &&
        this.#totalPausedMs(this.#now()) >= this.#humanApprovalWallClockCapMs
      ) {
        const generation = ++this.#wallCapTimerGeneration;
        this.#fire(generation, true);
      }
      return;
    }
    const nowMs = this.#now();
    this.#pausedSinceMs = nowMs;
    if (this.#waiting) {
      const baseRemaining = this.#remainingActiveMs ?? this.#idleTimeoutMs;
      const elapsedActive = Math.max(0, nowMs - this.#activeStartedAtMs);
      this.#remainingActiveMs = Math.max(0, baseRemaining - elapsedActive);
      this.#clearActiveTimer();
      this.#armWallCapTimer(nowMs);
    }
  }

  resumeFromHumanApproval(token: string): void {
    const normalized = token.trim();
    if (!normalized || !this.#humanApprovalTokens.delete(normalized)) {
      return;
    }
    if (this.#humanApprovalTokens.size > 0) {
      return;
    }
    const nowMs = this.#now();
    if (this.#pausedSinceMs !== null) {
      this.#accumulatedPausedMs += Math.max(0, nowMs - this.#pausedSinceMs);
      this.#pausedSinceMs = null;
    }
    this.#clearWallCapTimer();
    if (this.#disposed || this.#triggered !== null || !this.#waiting) {
      return;
    }
    if (this.#accumulatedPausedMs >= this.#humanApprovalWallClockCapMs) {
      const generation = ++this.#wallCapTimerGeneration;
      this.#fire(generation, true);
      return;
    }
    const remainingMs = this.#remainingActiveMs ?? this.#idleTimeoutMs;
    this.#remainingActiveMs = remainingMs;
    this.#activeStartedAtMs = nowMs;
    this.#armTimer(remainingMs);
  }

  observe(event: RunEvent): void {
    if (this.#disposed || this.#triggered !== null) {
      return;
    }

    if (event.type === "activity.started") {
      this.#trackActivityStarted(event);
      if (isHumanBlockingActivity(event)) {
        this.pauseForHumanApproval(
          humanActivityApprovalToken(event.activityId),
        );
        return;
      }
      if (this.#waiting) {
        this.#resetIdleDeadline();
      }
      return;
    }

    if (event.type === "activity.updated") {
      const existing = this.#openActivities.get(event.activityId);
      if (existing) {
        const redacted = redactShortSummary(event.detail);
        if (redacted) {
          existing.summary ??= redacted;
        }
      }
      if (this.#waiting) {
        this.#resetIdleDeadline();
      }
      return;
    }

    if (event.type === "activity.finished") {
      this.#openActivities.delete(event.activityId);
      const approvalToken = humanActivityApprovalToken(event.activityId);
      if (this.#humanApprovalTokens.has(approvalToken)) {
        this.resumeFromHumanApproval(approvalToken);
        return;
      }
      if (this.#waiting) {
        this.#resetIdleDeadline();
      }
      return;
    }

    if (event.type === "status.changed") {
      if (event.status === "waiting_background") {
        // Re-emitting waiting_background is not progress; only arm on entry.
        if (!this.#waiting) {
          const nowMs = this.#now();
          this.#waiting = true;
          this.#waitingSinceMs = nowMs;
          this.#lastProgressMs = nowMs;
          this.#activeStartedAtMs = nowMs;
          this.#remainingActiveMs = this.#idleTimeoutMs;
          if (this.#humanApprovalTokens.size > 0) {
            this.#pausedSinceMs ??= nowMs;
            this.#armWallCapTimer(nowMs);
          } else {
            this.#armTimer(this.#idleTimeoutMs);
          }
        }
        return;
      }
      // Leaving waiting_background (working / thinking / queued) disarms the
      // watchdog, unless a held approval pause has already hit the 24h cap
      // before its due timer callback dispatched.
      if (
        this.#waiting &&
        this.#humanApprovalTokens.size > 0 &&
        this.#totalPausedMs(this.#now()) >= this.#humanApprovalWallClockCapMs
      ) {
        const generation = ++this.#wallCapTimerGeneration;
        this.#fire(generation, true);
        return;
      }
      this.#exitWaiting();
      return;
    }

    if (event.type === "run.completed" || event.type === "run.failed") {
      this.#exitWaiting();
      return;
    }

    if (!this.#waiting) {
      return;
    }

    if (isSubstantiveProgressEvent(event)) {
      this.#resetIdleDeadline();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#waiting = false;
    this.#remainingActiveMs = null;
    this.#pausedSinceMs = null;
    this.#accumulatedPausedMs = 0;
    this.#humanApprovalTokens.clear();
    this.#clearActiveTimer();
    this.#clearWallCapTimer();
  }

  #trackActivityStarted(
    event: Extract<RunEvent, { readonly type: "activity.started" }>,
  ): void {
    if (NON_BACKGROUND_TOOL_KINDS.has(event.kind)) {
      return;
    }
    if (event.kind === "tool" && event.activityId.startsWith("phase-")) {
      return;
    }
    const isCommand = event.kind === "command" || event.title === "run_command";
    const summary = extractActivitySummary(event.title, event.content);
    const safeTitle = redactShortSummary(event.title) ?? event.title;
    this.#openActivities.set(event.activityId, {
      activityId: event.activityId,
      kind: event.kind,
      title: safeTitle,
      isCommand,
      ...(summary ? { summary } : {}),
    });
  }

  #exitWaiting(): void {
    this.#waiting = false;
    this.#remainingActiveMs = null;
    this.#clearActiveTimer();
    this.#clearWallCapTimer();
  }

  #resetIdleDeadline(): void {
    if (this.#humanApprovalTokens.size > 0) {
      return;
    }
    const nowMs = this.#now();
    this.#lastProgressMs = nowMs;
    this.#activeStartedAtMs = nowMs;
    this.#remainingActiveMs = this.#idleTimeoutMs;
    this.#armTimer(this.#idleTimeoutMs);
  }

  #armTimer(delayMs: number): void {
    this.#clearActiveTimer();
    const effectiveDelayMs = Math.max(0, Math.floor(delayMs));
    const generation = ++this.#timerGeneration;
    let settled = false;
    const timer = this.#setTimer(() => {
      if (
        this.#disposed ||
        this.#triggered !== null ||
        generation !== this.#timerGeneration ||
        !this.#waiting ||
        this.#humanApprovalTokens.size > 0
      ) {
        return;
      }
      settled = true;
      if (this.#timer === timer) {
        this.#timer = null;
      }
      this.#fire(generation, false);
    }, effectiveDelayMs);
    if (!settled && generation === this.#timerGeneration) {
      this.#timer = timer;
    }
  }

  #totalPausedMs(nowMs: number): number {
    const currentPausedMs =
      this.#pausedSinceMs !== null
        ? Math.max(0, nowMs - this.#pausedSinceMs)
        : 0;
    return this.#accumulatedPausedMs + currentPausedMs;
  }

  #armWallCapTimer(nowMs: number): void {
    this.#clearWallCapTimer();
    const remainingWallMs = Math.max(
      0,
      this.#humanApprovalWallClockCapMs - this.#totalPausedMs(nowMs),
    );
    const generation = ++this.#wallCapTimerGeneration;
    if (remainingWallMs <= 0) {
      this.#fire(generation, true);
      return;
    }
    let settled = false;
    const timer = this.#setTimer(() => {
      if (
        this.#disposed ||
        this.#triggered !== null ||
        generation !== this.#wallCapTimerGeneration ||
        !this.#waiting ||
        this.#humanApprovalTokens.size === 0
      ) {
        return;
      }
      settled = true;
      if (this.#wallCapTimer === timer) {
        this.#wallCapTimer = null;
      }
      this.#fire(generation, true);
    }, remainingWallMs);
    if (!settled && generation === this.#wallCapTimerGeneration) {
      this.#wallCapTimer = timer;
    }
  }

  #clearActiveTimer(): void {
    this.#timerGeneration += 1;
    if (this.#timer !== null) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
  }

  #clearWallCapTimer(): void {
    this.#wallCapTimerGeneration += 1;
    if (this.#wallCapTimer !== null) {
      this.#clearTimer(this.#wallCapTimer);
      this.#wallCapTimer = null;
    }
  }

  #fire(generation: number, wallClockCapHit: boolean): void {
    if (
      this.#disposed ||
      this.#triggered !== null ||
      !this.#waiting ||
      (wallClockCapHit
        ? generation !== this.#wallCapTimerGeneration
        : generation !== this.#timerGeneration)
    ) {
      return;
    }
    const nowMs = this.#now();
    const idleDurationMs = wallClockCapHit
      ? Math.max(this.#humanApprovalWallClockCapMs, this.#totalPausedMs(nowMs))
      : Math.max(this.#idleTimeoutMs, nowMs - this.#lastProgressMs);
    this.#waiting = false;
    this.#remainingActiveMs = null;
    this.#clearActiveTimer();
    this.#clearWallCapTimer();
    const orderedActivities = [...this.#openActivities.values()].sort(
      (left, right) => Number(right.isCommand) - Number(left.isCommand),
    );
    const openActivities: OpenBackgroundActivitySummary[] =
      orderedActivities.map((activity) => ({
        activityId: activity.activityId,
        kind: activity.kind,
        title: activity.title,
        isCommand: activity.isCommand,
        ...(activity.summary ? { summary: activity.summary } : {}),
      }));
    const snapshot = buildTimeoutSnapshot({
      idleTimeoutMs: wallClockCapHit
        ? this.#humanApprovalWallClockCapMs
        : this.#idleTimeoutMs,
      idleDurationMs,
      waitingSinceUnixMs: this.#waitingSinceMs,
      openActivities,
    });
    this.#triggered = snapshot;
    this.#onTimeout(snapshot);
  }
}

function humanActivityApprovalToken(activityId: string): string {
  return `activity:${activityId}`;
}

function isHumanBlockingActivity(
  event: Extract<RunEvent, { readonly type: "activity.started" }>,
): boolean {
  if (event.kind === "interaction") {
    return true;
  }
  if (event.kind === "review") {
    return event.title !== "stop_review";
  }
  return false;
}

function isSubstantiveProgressEvent(event: RunEvent): boolean {
  switch (event.type) {
    case "tool.called":
    case "tool.returned":
    case "model.responded":
    case "plan.updated":
    case "file.created":
    case "file.updated":
    case "file.deleted":
      return true;
    case "message.delta":
      return event.delta.length > 0;
    default:
      return false;
  }
}

function extractActivitySummary(
  title: string,
  content?: readonly RunActivityContentBlock[],
): string | undefined {
  if (content) {
    for (const block of content) {
      if (block.format === "code") {
        const firstLine = block.content.split(/\r?\n/u, 1)[0]?.trim();
        const summary = redactShortSummary(firstLine);
        if (summary) return summary;
      }
      if (block.format === "json") {
        const cmd = extractCommandFromJsonBlock(block.content);
        const summary = redactShortSummary(cmd);
        if (summary) return summary;
      }
    }
  }
  if (title.trim() && title !== "run_command") {
    return redactShortSummary(title);
  }
  return undefined;
}

function extractCommandFromJsonBlock(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return undefined;
    const candidate =
      parsed.command ?? parsed.cmd ?? parsed.CommandLine ?? parsed.command_line;
    if (typeof candidate === "string") {
      return candidate.split(/\r?\n/u, 1)[0]?.trim();
    }
    if (Array.isArray(candidate)) {
      const parts = candidate.filter(
        (item): item is string => typeof item === "string",
      );
      if (parts.length > 0) return parts.join(" ");
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function redactShortSummary(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const sanitized = sanitizeRuntimeFailureDetail(redactCommandText(raw));
  if (!sanitized) return undefined;
  if (sanitized.length <= COMMAND_SUMMARY_MAX_CHARS) return sanitized;
  return `${sanitized.slice(0, COMMAND_SUMMARY_MAX_CHARS - 3).trimEnd()}...`;
}

export function formatIdleDurationLabel(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1_000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function buildTimeoutSnapshot(input: {
  readonly idleTimeoutMs: number;
  readonly idleDurationMs: number;
  readonly waitingSinceUnixMs: number;
  readonly openActivities: readonly OpenBackgroundActivitySummary[];
}): WaitingBackgroundTimeoutSnapshot {
  const durationLabel = formatIdleDurationLabel(input.idleDurationMs);
  const hasCommand = input.openActivities.some((item) => item.isCommand);
  const subject = hasCommand ? "Background command" : "Background operation";
  const lead = input.openActivities[0];
  const reported = input.openActivities.slice(0, MAX_REPORTED_ACTIVITIES);

  const activityNoticeText = lead
    ? `${subject} timed out after ${durationLabel} with no progress (${lead.activityId}${lead.summary ? `: ${lead.summary}` : ""}).`
    : `${subject} timed out after ${durationLabel} with no progress while in waiting_background.`;

  const detailParts: string[] = [
    `${subject} timed out after ${durationLabel} with no progress`,
  ];
  if (reported.length > 0) {
    const activitySummary = reported
      .map((item) =>
        item.summary
          ? `${item.activityId} (${item.summary})`
          : `${item.activityId} (${item.title})`,
      )
      .join(", ");
    const extraCount = input.openActivities.length - reported.length;
    detailParts.push(
      `activities=${activitySummary}${extraCount > 0 ? ` +${extraCount} more` : ""}`,
    );
  }
  const detail =
    sanitizeRuntimeFailureDetail(redactCommandText(detailParts.join("; "))) ??
    `${subject} timed out after ${durationLabel} with no progress`;

  return {
    idleTimeoutMs: input.idleTimeoutMs,
    idleDurationMs: input.idleDurationMs,
    waitingSinceUnixMs: input.waitingSinceUnixMs,
    openActivities: input.openActivities,
    detail,
    activityNoticeText,
  };
}
