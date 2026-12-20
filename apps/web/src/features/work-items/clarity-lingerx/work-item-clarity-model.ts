import type {
  TeamHubWorkItem,
  TeamHubWorkItemActiveAutomation,
  TeamHubWorkItemTimelineEntry,
} from "@/features/teamhub/teamhub-types";

import {
  dashboardDisplayColumnFor,
  isManagedTaskRunning,
  workItemTransitionForColumn,
  type DashboardColumnId,
  type WorkItemTransitionSpec,
} from "../work-item-transitions";

const MAX_TEXT_SCAN_CODE_UNITS = 4096;

export type LifecycleStageId = "todo" | "in-progress" | "waiting" | "done";

export type LifecycleLockReason = "archived" | "managed_task_running" | null;

export interface LifecycleStageModel {
  readonly completed: boolean;
  readonly current: boolean;
  readonly id: LifecycleStageId;
  readonly targetColumn: DashboardColumnId;
  readonly transition: WorkItemTransitionSpec | null;
}

export interface WorkItemLifecycleModel {
  readonly closedResolution?: NonNullable<TeamHubWorkItem["resolution"]>;
  readonly currentStage: LifecycleStageId;
  readonly isClosedNonCompleted: boolean;
  readonly lockReason: LifecycleLockReason;
  readonly recommendedNext: LifecycleStageModel | null;
  readonly stages: readonly LifecycleStageModel[];
}

export type WaitingBasisReasonKind =
  | "explicit"
  | "approval"
  | "budget"
  | "generic";

export interface WaitingBasisWatcher {
  readonly enabled: boolean;
  readonly id: string;
  readonly name: string;
}

export interface WorkItemWaitingBasisModel {
  readonly activeAutomations: readonly WaitingBasisWatcher[];
  readonly enabledWatcherCount: number;
  readonly isApprovalBlocked: boolean;
  readonly isBudgetExhausted: boolean;
  readonly isWaitingState: boolean;
  readonly reasonKind: WaitingBasisReasonKind;
  readonly shouldShow: boolean;
  readonly snoozedUntil?: string;
  readonly waitReason: string;
  readonly wakeSource: string;
}

export type ClarityTimelineCategory =
  | "transition"
  | "comment"
  | "assignment"
  | "recovery"
  | "automation"
  | "meta";

export type ClarityTimelineTone =
  | "info"
  | "success"
  | "warning"
  | "ink"
  | "neutral";

export interface ClassifiedTimelineEntry {
  readonly category: ClarityTimelineCategory;
  readonly commentExcerpt?: string;
  readonly entry: TeamHubWorkItemTimelineEntry;
  readonly isSimplePriority: boolean;
  readonly key: string;
  readonly occurredAt: string;
  readonly tone: ClarityTimelineTone;
}

const STAGE_ORDER: readonly LifecycleStageId[] = [
  "todo",
  "in-progress",
  "waiting",
  "done",
];

function isAsciiOrCjkWhitespace(cp: number): boolean {
  return (
    cp === 0x20 ||
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0x0d ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f);
}

function isLoneSurrogate(cp: number): boolean {
  return cp >= 0xd800 && cp <= 0xdfff;
}

/**
 * Single-pass linear-time text cleaner and code-point truncator.
 * - Caps prefix scanning at 4096 UTF-16 code units (O(1) bounded, zero regexes,
 *   immune to ReDoS on adversarial inputs).
 * - Strips control characters and lone UTF-16 surrogates, collapses whitespace,
 *   and never splits non-BMP emoji surrogate pairs.
 */
export function truncateWorkItemTextSafe(
  input: string | null | undefined,
  maxCodePoints: number,
): string {
  if (typeof input !== "string" || maxCodePoints <= 0) {
    return "";
  }
  const len = input.length;
  if (len === 0) {
    return "";
  }

  let scanLimit = Math.min(len, MAX_TEXT_SCAN_CODE_UNITS);
  // Avoid cutting right between a high and low surrogate at the scan cap.
  if (scanLimit < len && scanLimit > 0) {
    const lastUnit = input.charCodeAt(scanLimit - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      scanLimit -= 1;
    }
  }

  const out: string[] = [];
  let pendingSpace = false;
  let truncated = false;
  let index = 0;

  while (index < scanLimit) {
    const cp = input.codePointAt(index);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    index += step;

    if (isLoneSurrogate(cp)) {
      continue;
    }

    if (isControlCodePoint(cp) || isAsciiOrCjkWhitespace(cp)) {
      if (out.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      if (out.length >= maxCodePoints) {
        truncated = true;
        break;
      }
      out.push(" ");
      pendingSpace = false;
    }

    if (out.length >= maxCodePoints) {
      truncated = true;
      break;
    }

    out.push(String.fromCodePoint(cp));
  }

  if (!truncated && scanLimit < len && out.length > 0) {
    truncated = true;
  }

  while (out.length > 0 && out[out.length - 1] === " ") {
    out.pop();
  }

  if (out.length === 0) {
    return "";
  }

  return truncated ? `${out.join("")}\u2026` : out.join("");
}

/**
 * Derives the 4-stage lifecycle progress stepper and permitted transitions for
 * a Work Item strictly from `work-item-transitions.ts` rules.
 */
export function deriveWorkItemLifecycle(
  item: TeamHubWorkItem,
): WorkItemLifecycleModel {
  const displayColumn = dashboardDisplayColumnFor(item);
  const isClosedNonCompleted = displayColumn === "closed";
  const currentStage: LifecycleStageId = isClosedNonCompleted
    ? "done"
    : displayColumn;
  const currentIndex = STAGE_ORDER.indexOf(currentStage);

  const lockReason: LifecycleLockReason = item.archived_at
    ? "archived"
    : isManagedTaskRunning(item)
      ? "managed_task_running"
      : null;

  const stages: LifecycleStageModel[] = STAGE_ORDER.map((stageId, index) => ({
    completed: index < currentIndex,
    current: stageId === currentStage,
    id: stageId,
    targetColumn: stageId,
    transition:
      lockReason !== null ? null : workItemTransitionForColumn(item, stageId),
  }));

  const preferredOrder: readonly LifecycleStageId[] =
    currentStage === "todo"
      ? ["in-progress", "done"]
      : currentStage === "in-progress"
        ? ["done"]
        : currentStage === "waiting"
          ? ["in-progress", "done"]
          : item.task_execution
            ? ["in-progress"]
            : ["todo"];

  let recommendedNext: LifecycleStageModel | null = null;
  if (lockReason === null) {
    for (const candidateId of preferredOrder) {
      const candidate = stages.find(
        (stage) => stage.id === candidateId && stage.transition !== null,
      );
      if (candidate) {
        recommendedNext = candidate;
        break;
      }
    }
  }

  return {
    closedResolution: isClosedNonCompleted ? item.resolution : undefined,
    currentStage,
    isClosedNonCompleted,
    lockReason,
    recommendedNext,
    stages,
  };
}

function normalizeActiveAutomations(
  raw: readonly TeamHubWorkItemActiveAutomation[] | undefined,
): WaitingBasisWatcher[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const result: WaitingBasisWatcher[] = [];
  for (const auto of raw) {
    if (!auto || typeof auto.id !== "string" || !auto.id) continue;
    const cleanName = truncateWorkItemTextSafe(auto.name, 64);
    if (!cleanName) continue;
    result.push({
      enabled: Boolean(auto.enabled),
      id: auto.id,
      name: cleanName,
    });
  }
  return result;
}

/**
 * Projects structured Waiting Basis facts from an existing `TeamHubWorkItem`
 * with zero extra network calls. Returns `shouldShow: false` for ordinary
 * non-waiting items so they render zero visual noise.
 */
export function deriveWorkItemWaitingBasis(
  item: TeamHubWorkItem,
  nowMs: number = Date.now(),
): WorkItemWaitingBasisModel {
  const isWaitingState = dashboardDisplayColumnFor(item) === "waiting";
  const isApprovalBlocked =
    item.task_execution?.status === "waiting_for_approval";
  const isBudgetExhausted =
    item.task_execution?.reason_code === "budget_exhausted";

  const waitReason = truncateWorkItemTextSafe(item.wait_reason, 220);
  const wakeSource = truncateWorkItemTextSafe(item.wake_source, 120);

  let snoozedUntil: string | undefined;
  if (typeof item.snoozed_until === "string" && item.snoozed_until.trim()) {
    const parsed = Date.parse(item.snoozed_until);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      snoozedUntil = item.snoozed_until;
    }
  }

  const activeAutomations = normalizeActiveAutomations(item.active_automations);
  const enabledWatcherCount = activeAutomations.filter(
    (auto) => auto.enabled,
  ).length;

  const reasonKind: WaitingBasisReasonKind = waitReason
    ? "explicit"
    : isApprovalBlocked
      ? "approval"
      : isBudgetExhausted
        ? "budget"
        : "generic";

  const shouldShow =
    isWaitingState ||
    isApprovalBlocked ||
    isBudgetExhausted ||
    Boolean(waitReason) ||
    Boolean(wakeSource) ||
    Boolean(snoozedUntil);

  return {
    activeAutomations,
    enabledWatcherCount,
    isApprovalBlocked,
    isBudgetExhausted,
    isWaitingState,
    reasonKind,
    shouldShow,
    snoozedUntil,
    waitReason,
    wakeSource,
  };
}

/**
 * Classifies Work Item timeline entries into semantic visual categories,
 * tones, and Simple-mode priority flags.
 */
export function classifyTimelineEntries(
  entries: readonly TeamHubWorkItemTimelineEntry[],
): ClassifiedTimelineEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }

  return entries.map((entry, index) => {
    if (entry.type === "comment") {
      const commentId = entry.comment?.id ?? `idx-${index}`;
      return {
        category: "comment",
        commentExcerpt: truncateWorkItemTextSafe(entry.comment?.body, 140),
        entry,
        isSimplePriority: true,
        key: `comment:${commentId}`,
        occurredAt: entry.comment?.created_at ?? "",
        tone: "ink",
      };
    }

    const activity = entry.activity;
    const activityId = activity?.id ?? `idx-${index}`;
    const kind = activity?.kind;
    let category: ClarityTimelineCategory = "meta";
    let tone: ClarityTimelineTone = "neutral";
    let isSimplePriority = false;

    if (kind === "state_transitioned") {
      category = "transition";
      isSimplePriority = true;
      if (activity.to_state === "resolved") {
        tone = "success";
      } else if (activity.to_state === "waiting") {
        tone = "warning";
      } else {
        tone = "info";
      }
    } else if (kind === "assignment_added" || kind === "assignment_removed") {
      category = "assignment";
      tone = "neutral";
    } else if (
      kind === "task_recovery_decision" ||
      kind === "execution_control_requested"
    ) {
      category = "recovery";
      tone = "warning";
      isSimplePriority = true;
    } else if (kind === "mandate_recorded" || kind === "work_room_created") {
      category = "automation";
      tone = "info";
    } else if (kind === "created") {
      category = "meta";
      tone = "neutral";
      isSimplePriority = true;
    }

    return {
      category,
      entry,
      isSimplePriority,
      key: `activity:${activityId}`,
      occurredAt: activity?.occurred_at ?? "",
      tone,
    };
  });
}
