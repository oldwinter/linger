import type {
  TeamHubWorkItem,
  TeamHubWorkItemPriority,
} from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { workItemsMessages as m } from "./work-items.messages";

const workItemStateMessages: Record<
  TeamHubWorkItem["state"],
  Message<string>
> = {
  in_progress: m.stateInProgress,
  open: m.stateOpen,
  resolved: m.stateResolved,
  waiting: m.stateWaiting,
};

const workItemPriorityMessages: Record<
  TeamHubWorkItemPriority,
  Message<string>
> = {
  high: m.priorityHigh,
  low: m.priorityLow,
  medium: m.priorityMedium,
  urgent: m.priorityUrgent,
};

const workItemResolutionMessages: Record<
  NonNullable<TeamHubWorkItem["resolution"]>,
  Message<string>
> = {
  completed: m.resolutionCompleted,
  duplicate: m.resolutionDuplicate,
  failed: m.resolutionFailed,
  not_planned: m.resolutionNotPlanned,
};

export const workItemStateLabels: Record<TeamHubWorkItem["state"], string> = {
  in_progress: "In progress",
  open: "Open",
  resolved: "Resolved",
  waiting: "Waiting",
};

/** The state chip's label, with the resolution that closed a resolved Item. */
export function workItemStateLabel(
  item: Pick<TeamHubWorkItem, "resolution" | "state">,
  t: Translate = translate,
) {
  const stateMessage = Object.hasOwn(workItemStateMessages, item.state)
    ? workItemStateMessages[item.state]
    : undefined;
  const state = stateMessage ? t(stateMessage) : String(item.state ?? "");
  if (!item.resolution) return state;
  const resolutionMessage = Object.hasOwn(
    workItemResolutionMessages,
    item.resolution,
  )
    ? workItemResolutionMessages[item.resolution]
    : undefined;
  const resolution = resolutionMessage
    ? t(resolutionMessage)
    : String(item.resolution);
  return `${state} · ${resolution}`;
}

/** Every priority TeamHub accepts, in the order the app offers them. */
export const workItemPriorities: readonly TeamHubWorkItemPriority[] = [
  "low",
  "medium",
  "high",
  "urgent",
];

/** The priority as the board's chip renders it. */
export function workItemPriorityLabel(
  priority: TeamHubWorkItemPriority,
  t: Translate = translate,
) {
  const message = Object.hasOwn(workItemPriorityMessages, priority)
    ? workItemPriorityMessages[priority]
    : undefined;
  return message ? t(message) : String(priority ?? "");
}

/** Semantic priority badge classes shared between board cards and peek. */
export function workItemPriorityBadgeClassName(
  priority: TeamHubWorkItemPriority,
): string {
  switch (priority) {
    case "urgent":
      return "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)";
    case "high":
      return "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)";
    case "medium":
    case "low":
    default:
      return "border-app-border-strong bg-transparent text-app-muted";
  }
}
