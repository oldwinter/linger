import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { cn } from "@/lib/cn";

import { taskBudgetMessages as budgetMessages } from "./task-budget.messages";
import { workItemsMessages as m } from "./work-items.messages";

type Execution = NonNullable<TeamHubWorkItem["task_execution"]>;
export type WorkItemExecutionStatus = Execution["status"];

/**
 * Shared execution status pill rendered in both List rows and Kanban cards so
 * running, waiting-for-approval, failed, and canceled Agent runs surface
 * consistently across views.
 */
export function WorkItemExecutionBadge({
  className,
  execution,
  t,
}: {
  className?: string;
  execution: Execution;
  t: Translate;
}) {
  const { status } = execution;
  const paused = execution.reason_code === "budget_exhausted";
  const label = paused
    ? t(budgetMessages.paused)
    : status === "running"
      ? t(m.executionAgentRunning)
      : status === "waiting_for_approval"
        ? t(m.executionWaitingForApproval)
        : status === "failed"
          ? t(m.executionAgentFailed)
          : status === "canceled"
            ? t(m.executionAgentCanceled)
            : t(m.executionAgentIdle);
  const toneClass =
    status === "failed"
      ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
      : paused || status === "waiting_for_approval"
        ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
        : status === "running"
          ? "border-(--app-mention-surface) bg-(--app-mention-surface) text-(--app-mention-text)"
          : "border-app-border bg-muted text-muted-foreground";
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium",
        toneClass,
        className,
      )}
      data-execution-status={status}
    >
      {label}
    </span>
  );
}
