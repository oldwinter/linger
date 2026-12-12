import { randomUUID } from "node:crypto";
import { encodeExecutionContextRef } from "../../executor/context-ref.js";
import {
  defineFeature,
  type BoundFeatureContext,
  type FeatureContext,
  type FeatureDeclaration,
} from "../contracts.js";
import type { FeatureTimers, TrackBackground } from "../host-ports.js";
import type { AgentLogger } from "../../observability/agent-log.js";
import type { Message } from "../../executor/types.js";
import type {
  TaskProgressClient,
  TaskProgressSnapshot,
  TaskProgressTask,
} from "./client.js";
import {
  renderTaskProgressReminder,
  type TaskProgressWakeReason,
} from "./prompt.js";
import type { TaskProgressWakeRegistrar } from "./wake-hub.js";

export const TASK_PROGRESS_FEATURE_ID = "task-progress";

const WATCHDOG_TIMER = `${TASK_PROGRESS_FEATURE_ID}.check`;
/** Zero-progress duration before the safety watchdog wakes Coordinator Meta. */
export const STALL_WATCHDOG_MS = 60 * 60_000;
/** Repeated alerts for the exact same unchanged stall double up to this cap. */
export const MAX_STALL_BACKOFF_MS = 4 * 60 * 60_000;
/** How soon a busy Meta or failed read retries. */
const RETRY_MS = 60_000;

export interface TaskProgressFeatureDeps {
  readonly client: TaskProgressClient;
  readonly timers: FeatureTimers;
  readonly trackBackground: TrackBackground;
  readonly logger: AgentLogger;
  /** Event-driven TeamHub `task.progress` wake hub; optional in unit tests. */
  readonly wakes?: TaskProgressWakeRegistrar;
  readonly now?: () => number;
}

interface StallAlertState {
  readonly at: number;
  readonly fingerprint: string;
  readonly waitMs: number;
}

interface ApprovalAlertState {
  readonly at: number;
  readonly fingerprint: string;
}

function parseMs(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function taskNeedsApproval(task: TaskProgressTask): boolean {
  return task.status === "waiting_for_approval" || task.pending_approvals > 0;
}

function lastProgressMs(task: TaskProgressTask): number {
  return Math.max(
    parseMs(task.status_since),
    parseMs(task.last_report_at),
    parseMs(task.latest_step?.at),
  );
}

function approvalFingerprint(tasks: readonly TaskProgressTask[]): string {
  return JSON.stringify(
    tasks.map((task) => [task.task_id, task.status, task.pending_approvals]),
  );
}

function stallFingerprint(tasks: readonly TaskProgressTask[]): string {
  return JSON.stringify(
    tasks.map((task) => [task.task_id, task.status, lastProgressMs(task)]),
  );
}

function reminderMessage(
  snapshot: TaskProgressSnapshot,
  now: number,
  reason: TaskProgressWakeReason,
): Message {
  const rawMessage = renderTaskProgressReminder(snapshot, now, reason);
  // No source Inbox: renders as a quiet background_check status unless Meta speaks.
  return {
    messageId: `task-progress-${randomUUID()}`,
    rawMessage,
    segments: [{ type: "text", content: rawMessage }],
    visibilityKind: "background_check",
  };
}

/**
 * Event-driven coordinator wake feature with a 60-minute long-stall safety
 * watchdog. Completed, failed, canceled, and escalated Tasks already wake Meta
 * immediately via TeamHub `task_meta_callbacks`. Approval/decision transitions
 * arrive immediately via TeamHub's `task.progress` wake stream (zero polling).
 * Routine running Tasks making progress NEVER wake Meta; only an unannounced
 * approval need or >= 60m with zero progress triggers a Coordinator Meta wake.
 */
export function createTaskProgressFeature(
  deps: TaskProgressFeatureDeps,
): FeatureDeclaration {
  if (
    typeof deps?.client?.read !== "function" ||
    typeof deps.timers?.set !== "function" ||
    typeof deps.trackBackground !== "function" ||
    !deps.logger
  )
    throw new Error(
      "task-progress feature requires client, timers, trackBackground and logger",
    );
  const now = deps.now ?? Date.now;
  return defineFeature({
    id: TASK_PROGRESS_FEATURE_ID,
    match: { contextKinds: ["meta"] },
    context: {
      ports: { onContextBound: {}, onRunTerminal: {}, onTimer: {} },
      create: (boundContext) => {
        const contextKey = encodeExecutionContextRef(boundContext.ref);
        let dueAt: number | undefined;
        let checking = false;
        let pendingPushCheck = false;
        let approvalAlert: ApprovalAlertState | undefined;
        let stallAlert: StallAlertState | undefined;

        const arm = (context: BoundFeatureContext, at: number) => {
          dueAt = at;
          deps.timers.set(context, WATCHDOG_TIMER, at);
        };

        const nextWatchdogAt = (
          tasks: readonly TaskProgressTask[],
          at: number,
          spokeAt: number,
        ): number => {
          let earliest = at + STALL_WATCHDOG_MS;
          for (const task of tasks) {
            if (taskNeedsApproval(task)) continue;
            const progressAt = lastProgressMs(task);
            if (progressAt > 0) {
              const stallAt = progressAt + STALL_WATCHDOG_MS;
              if (stallAt > at && stallAt < earliest) {
                earliest = stallAt;
              }
            }
          }
          if (spokeAt > 0) {
            const quietStallAt = spokeAt + STALL_WATCHDOG_MS;
            if (quietStallAt > at && quietStallAt < earliest) {
              earliest = quietStallAt;
            }
          }
          if (stallAlert) {
            const nextStallAlertAt = stallAlert.at + stallAlert.waitMs;
            if (nextStallAlertAt > at && nextStallAlertAt < earliest) {
              earliest = nextStallAlertAt;
            }
          }
          return Math.max(at + RETRY_MS, earliest);
        };

        const check = async (context: FeatureContext) => {
          if (context.ref.kind !== "meta") return;
          const { agentId, roomId } = context.ref;
          let snapshot: TaskProgressSnapshot;
          try {
            snapshot = await deps.client.read(roomId, agentId, context.signal);
          } catch (error) {
            if (context.signal.aborted) return;
            deps.logger.log("warn", "task_progress.read_failed", {
              agent_id: agentId,
              room_id: roomId,
              error,
            });
            return arm(context, now() + RETRY_MS);
          }
          const at = now();
          if (snapshot.live_foreground) {
            return arm(context, at + STALL_WATCHDOG_MS);
          }
          if (snapshot.tasks.length === 0) {
            approvalAlert = undefined;
            stallAlert = undefined;
            return;
          }

          const spokeAt = parseMs(snapshot.agent_last_spoke_at);
          const approvalTasks = snapshot.tasks.filter(taskNeedsApproval);
          if (approvalTasks.length === 0) {
            approvalAlert = undefined;
          }

          // 1. Actionable approval / decision needed transition (immediate).
          let wakeReason: TaskProgressWakeReason | undefined;
          let wakeTasks: readonly TaskProgressTask[] = [];
          let nextStallWaitMs = STALL_WATCHDOG_MS;
          let nextApprovalPrint: string | undefined;
          let nextStallPrint: string | undefined;

          if (approvalTasks.length > 0) {
            const print = approvalFingerprint(approvalTasks);
            const latestApprovalSince = Math.max(
              ...approvalTasks.map((t) => parseMs(t.status_since)),
            );
            const alreadySpokeAfterApproval =
              latestApprovalSince > 0 && spokeAt >= latestApprovalSince;
            const alreadyRemindedSame =
              approvalAlert !== undefined &&
              approvalAlert.fingerprint === print;
            if (!alreadySpokeAfterApproval && !alreadyRemindedSame) {
              wakeReason = "approval_needed";
              wakeTasks = approvalTasks;
              nextApprovalPrint = print;
            }
          }

          // 2. Long-stall safety watchdog (>= 60m with zero progress).
          if (!wakeReason) {
            const stalledTasks = snapshot.tasks.filter((task) => {
              if (taskNeedsApproval(task)) return false;
              const progressAt = lastProgressMs(task);
              return progressAt > 0 && at - progressAt >= STALL_WATCHDOG_MS;
            });
            if (stalledTasks.length > 0) {
              const print = stallFingerprint(stalledTasks);
              const unchangedSinceAlert =
                stallAlert !== undefined &&
                spokeAt <= stallAlert.at &&
                stallAlert.fingerprint === print;
              nextStallWaitMs = unchangedSinceAlert
                ? Math.min(stallAlert!.waitMs * 2, MAX_STALL_BACKOFF_MS)
                : STALL_WATCHDOG_MS;
              const stallDueAt =
                Math.max(spokeAt, stallAlert?.at ?? 0) + nextStallWaitMs;
              const spokeRecently =
                spokeAt > 0 && at - spokeAt < STALL_WATCHDOG_MS;
              if (!spokeRecently && at >= stallDueAt) {
                wakeReason = "stalled";
                wakeTasks = stalledTasks;
                nextStallPrint = print;
              }
            } else {
              stallAlert = undefined;
            }
          }

          if (!wakeReason) {
            // Healthy running tasks: zero Meta LLM wake! Re-arm safety watchdog.
            return arm(context, nextWatchdogAt(snapshot.tasks, at, spokeAt));
          }

          if (context.activeRunId() !== undefined) {
            return arm(context, at + RETRY_MS);
          }
          const wakeSnapshot: TaskProgressSnapshot = {
            ...snapshot,
            tasks: [...wakeTasks],
          };
          const submission = await context.followUp(
            reminderMessage(wakeSnapshot, at, wakeReason),
            { canSubmit: () => context.activeRunId() === undefined },
          );
          if (submission.status === "skipped") {
            if (!context.signal.aborted) arm(context, now() + RETRY_MS);
            return;
          }
          if (wakeReason === "approval_needed" && nextApprovalPrint) {
            approvalAlert = { at, fingerprint: nextApprovalPrint };
          } else if (wakeReason === "stalled" && nextStallPrint) {
            stallAlert = {
              at,
              fingerprint: nextStallPrint,
              waitMs: nextStallWaitMs,
            };
          }
          deps.logger.log("info", "task_progress.reminded", {
            agent_id: agentId,
            room_id: roomId,
            reason: wakeReason,
            tasks: wakeTasks.length,
            ...(wakeReason === "stalled" ? { wait_ms: nextStallWaitMs } : {}),
          });
          arm(context, nextWatchdogAt(snapshot.tasks, at, spokeAt));
        };

        const runCheck = (context: FeatureContext) => {
          if (checking) {
            pendingPushCheck = true;
            return;
          }
          dueAt = undefined;
          checking = true;
          deps.trackBackground(
            check(context).finally(() => {
              checking = false;
              if (pendingPushCheck && !context.signal.aborted) {
                pendingPushCheck = false;
                runCheck(context);
              }
            }),
            context.ref,
            "task_progress.check_failed",
          );
        };

        return {
          onContextBound: (bound) => {
            arm(bound, now() + STALL_WATCHDOG_MS);
            if (!deps.wakes) return;
            const unregister = deps.wakes.register(contextKey, () => {
              if (bound.signal.aborted) return;
              // Fire the check on the next tick via the timer port so it
              // receives the full submission-capable FeatureContext.
              arm(bound, now());
            });
            return {
              stop: async () => {
                unregister();
              },
            };
          },
          onRunTerminal: (bound) => {
            if (dueAt === undefined) arm(bound, now() + STALL_WATCHDOG_MS);
          },
          onTimer: (context, name) => {
            if (name !== WATCHDOG_TIMER) return;
            runCheck(context);
          },
        };
      },
    },
  });
}
