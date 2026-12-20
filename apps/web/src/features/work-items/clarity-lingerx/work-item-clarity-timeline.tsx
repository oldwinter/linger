import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubWorkItemTimelineEntry } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatWorkItemDate } from "../work-item-format";
import { workItemStateLabel } from "../work-item-labels";
import { workItemsMessages as m } from "../work-items.messages";
import {
  classifyTimelineEntries,
  type ClarityTimelineCategory,
  type ClarityTimelineTone,
} from "./work-item-clarity-model";
import { workItemClarityMessages as cm } from "./work-item-clarity.messages";

function toneDotClass(tone: ClarityTimelineTone): string {
  switch (tone) {
    case "info":
      return "bg-app-info";
    case "success":
      return "bg-(--app-status-success-text)";
    case "warning":
      return "bg-app-warning";
    case "ink":
      return "bg-foreground/75";
    case "neutral":
      return "bg-muted-foreground/50";
  }
}

function categoryBadgeLabel(
  category: ClarityTimelineCategory,
  t: Translate,
): string {
  switch (category) {
    case "transition":
      return t(cm.timelineCategoryTransition);
    case "comment":
      return t(cm.timelineCategoryComment);
    case "assignment":
      return t(cm.timelineCategoryAssignment);
    case "recovery":
    case "automation":
    case "meta":
      return t(cm.timelineCategoryActivity);
  }
}

function activityActionLabel(
  activity: Extract<
    TeamHubWorkItemTimelineEntry,
    { type: "activity" }
  >["activity"],
  t: Translate,
): string {
  switch (activity.kind) {
    case "created":
      return t(m.timelineCreated);
    case "metadata_updated":
      return t(m.timelineUpdated);
    case "state_transitioned":
      return activity.to_state
        ? t(m.timelineMovedTo, {
            state: workItemStateLabel({ state: activity.to_state }, t),
          })
        : t(m.timelineChangedState);
    case "archived":
      return t(m.timelineArchived);
    case "unarchived":
      return t(m.timelineUnarchived);
    case "assignment_added":
      return t(m.timelineAssigneeAdded);
    case "assignment_removed":
      return t(m.timelineAssigneeRemoved);
    case "access_grant_added":
      return t(m.timelineAccessGranted);
    case "access_grant_removed":
      return t(m.timelineAccessRevoked);
    case "comment_edited":
      return t(m.timelineCommentEdited);
    case "comment_deleted":
      return t(m.timelineCommentDeleted);
    case "work_room_created":
      return t(m.timelineWorkRoomCreated);
    case "execution_control_requested":
      return t(m.timelineExecutionChangeRequested);
    case "task_recovery_decision":
      return t(m.timelineRecoveryDecision);
    case "mandate_recorded":
      return t(m.timelineMandateRecorded);
    default:
      return String(activity.kind ?? "");
  }
}

function entryDescription(
  entry: TeamHubWorkItemTimelineEntry,
  t: Translate,
): string {
  if (entry.type === "comment") {
    const authorName = entry.comment?.author?.display_name ?? "";
    return t(m.timelineCommented, { name: authorName });
  }
  const { activity } = entry;
  const actorName = activity?.actor?.display_name ?? "";
  return t(m.timelineActorAction, {
    action: activityActionLabel(activity, t),
    name: actorName,
  });
}

/**
 * Calm Orca-style vertical-rail timeline (`border-l border-border/80`) with
 * semantic node dots, actor avatars, tabular monospace timestamps, and
 * Simple vs Expert density.
 */
export function WorkItemClarityTimeline({
  entries,
  locale,
}: {
  readonly entries: readonly TeamHubWorkItemTimelineEntry[];
  readonly locale: string;
}) {
  const t = useT();
  const isSimple = Boolean(useInterfaceMode()?.simple);
  const classified = classifyTimelineEntries(entries);

  if (classified.length === 0) {
    return null;
  }

  return (
    <ol
      className="relative ml-1.5 space-y-3 border-l border-border/80 pl-4"
      data-testid="work-item-clarity-timeline"
    >
      {classified.map((item) => {
        const actor =
          item.entry.type === "comment"
            ? item.entry.comment?.author
            : item.entry.activity?.actor;

        return (
          <li
            className="relative text-xs"
            data-timeline-category={item.category}
            key={item.key}
          >
            <span
              aria-hidden="true"
              className={cn(
                "absolute -left-[20.5px] top-1.5 size-2 rounded-full ring-2 ring-background",
                toneDotClass(item.tone),
              )}
            />

            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {actor && typeof actor.id === "string" ? (
                <ActorAvatar
                  actorId={actor.id}
                  kind={actor.kind}
                  name={actor.display_name}
                  size="micro"
                />
              ) : null}

              <span className="min-w-0 flex-1 leading-5 text-app-body [overflow-wrap:anywhere]">
                {entryDescription(item.entry, t)}
              </span>

              {!isSimple ? (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {categoryBadgeLabel(item.category, t)}
                </span>
              ) : null}

              <time
                className="shrink-0 font-mono text-[11px] tabular-nums text-app-subtle"
                dateTime={item.occurredAt}
              >
                {formatWorkItemDate(item.occurredAt, locale)}
              </time>
            </div>

            {!isSimple && item.commentExcerpt ? (
              <p className="mt-1 line-clamp-2 pl-6 text-[11px] leading-4 text-app-muted [overflow-wrap:anywhere]">
                {item.commentExcerpt}
              </p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
