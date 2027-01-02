import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";
import { isPlainRecord, safeString } from "@/lib/payload-records";

export interface SteerPlanStep {
  content: string;
  status: "canceled" | "completed" | "in_progress" | "pending";
}

const stepLabel: Record<SteerPlanStep["status"], string> = {
  canceled: "Canceled",
  completed: "Done",
  in_progress: "Doing this now",
  pending: "Still ahead",
};

const validStepStatuses = new Set<SteerPlanStep["status"]>([
  "canceled",
  "completed",
  "in_progress",
  "pending",
]);

function normalizePlanStepStatus(value: unknown): SteerPlanStep["status"] {
  return typeof value === "string" &&
    validStepStatuses.has(value as SteerPlanStep["status"])
    ? (value as SteerPlanStep["status"])
    : "pending";
}

export function steerRunPath(tenantId: string, roomId: string) {
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/steer`;
}

/** The plan the run last published. Later plan events replace earlier ones. */
export function latestPlan(
  records: readonly TeamHubRuntimePresentationEventRecord[],
): SteerPlanStep[] {
  let steps: SteerPlanStep[] = [];
  if (!Array.isArray(records)) return steps;
  for (const record of records) {
    if (!record || !isPlainRecord(record.event)) continue;
    if (record.event.type !== "plan.updated") continue;
    const rawSteps: readonly unknown[] = Array.isArray(record.event.steps)
      ? record.event.steps
      : [];
    steps = rawSteps
      .filter((step): step is Record<string, unknown> => isPlainRecord(step))
      .map((step) => ({
        content: safeString(step.content),
        status: normalizePlanStepStatus(step.status),
      }));
  }
  return steps;
}

export function planStepLabel(status: SteerPlanStep["status"]) {
  return typeof status === "string" && Object.hasOwn(stepLabel, status)
    ? stepLabel[status]
    : stepLabel.pending;
}

export function stopResultCopy(
  status: "already_terminal" | "cancel_requested" | "canceled",
) {
  if (status === "already_terminal") return "This run had already finished.";
  return "Stop requested. The agent will not take the next step.";
}
