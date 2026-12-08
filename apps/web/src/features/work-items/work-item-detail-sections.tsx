import {
  Cancel01Icon,
  Copy01Icon,
  Note01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubWorkItem,
  TeamHubWorkItemTimelineEntry,
} from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";

import { WorkItemAssigneePicker } from "./work-item-assignee-picker";
import { WorkItemCopyStatus } from "./work-item-copy-status";
import { currentDashboardActorId } from "./work-item-dashboard-filters";
import { updateFailureMessage } from "./work-item-failure";
import { formatWorkItemDate } from "./work-item-format";
import { workItemStateLabel } from "./work-item-labels";
import { workItemsMessages as m } from "./work-items.messages";
import {
  tenantWorkItemTimelineQueryOptions,
  useAssignWorkItem,
  useUnassignWorkItem,
} from "./work-item-queries";
import { useWorkItemCopy, type WorkItemCopyState } from "./use-work-item-copy";

const DEFAULT_TIMELINE_LIMIT = 8;

/**
 * Shared assignee management section used by both WorkItemPeek and
 * WorkItemDetailDrawer so every detail surface supports full assignment.
 */
export function WorkItemAssigneesSection({
  currentActorId: providedActorId,
  item,
  tenantId,
}: {
  currentActorId?: string;
  item: TeamHubWorkItem;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const identity = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: !providedActorId,
  });
  const currentActorId =
    providedActorId ??
    (identity.data
      ? currentDashboardActorId(identity.data, tenantId)
      : undefined);
  const assign = useAssignWorkItem(tenantId, item.id);
  const unassign = useUnassignWorkItem(tenantId, item.id);

  const assignees = Array.isArray(item.assignees) ? item.assignees : [];
  const assignedToMe =
    currentActorId !== undefined &&
    assignees.some(({ actor }) => actor.id === currentActorId);
  const assignmentPending = assign.isPending || unassign.isPending;
  const assignmentError = assign.error ?? unassign.error;

  function unassignActor(actorId: string) {
    if (assignmentPending) return;
    assign.reset();
    unassign.mutate(actorId);
  }

  function toggleAssignment() {
    if (!currentActorId || assignmentPending) return;
    if (assignedToMe) {
      unassignActor(currentActorId);
    } else {
      unassign.reset();
      assign.mutate({ actorId: currentActorId });
    }
  }

  return (
    <section aria-label={t(m.assignees)} className="space-y-2">
      <h3 className="text-xs font-medium text-app-muted">{t(m.assignees)}</h3>
      {assignees.length ? (
        <ul className="space-y-1.5">
          {assignees.map(({ actor }) => (
            <li className="flex items-center gap-2 text-sm" key={actor.id}>
              <ActorAvatar
                actorId={actor.id}
                kind={actor.kind}
                name={actor.display_name}
                size="micro"
              />
              <span className="min-w-0 flex-1 truncate text-app-ink">
                {actor.display_name}
              </span>
              <Button
                aria-busy={
                  (unassign.isPending && unassign.variables === actor.id) ||
                  undefined
                }
                aria-label={t(m.unassignNamed, {
                  name: actor.display_name,
                })}
                disabled={assignmentPending}
                onClick={() => unassignActor(actor.id)}
                size="compactIcon"
                title={t(m.unassignNamed, { name: actor.display_name })}
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-app-muted">{t(m.unassigned)}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {currentActorId ? (
          <Button
            aria-busy={assignmentPending || undefined}
            disabled={assignmentPending}
            onClick={toggleAssignment}
            size="compact"
            tone="secondary"
          >
            {assignedToMe ? t(m.unassignMe) : t(m.assignToMe)}
          </Button>
        ) : null}
        <WorkItemAssigneePicker
          assignedActorIds={assignees.map(({ actor }) => actor.id)}
          disabled={assignmentPending}
          tenantId={tenantId}
          workItemId={item.id}
        />
      </div>
      {assignmentError ? (
        <p
          className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {updateFailureMessage(assignmentError)}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Shared chronological activity timeline used by both WorkItemPeek and
 * WorkItemDetailDrawer.
 */
export function WorkItemTimelineSection({
  limit = DEFAULT_TIMELINE_LIMIT,
  tenantId,
  workItemId,
}: {
  limit?: number;
  tenantId: string;
  workItemId: string;
}) {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const timeline = useQuery(
    tenantWorkItemTimelineQueryOptions(client, tenantId, workItemId),
  );
  const [allTimeline, setAllTimeline] = useState(false);
  const timelineEntries = Array.isArray(timeline.data) ? timeline.data : [];
  const shownTimeline = allTimeline
    ? timelineEntries
    : timelineEntries.slice(-limit);

  return (
    <section aria-label={t(m.timeline)} className="space-y-2">
      <h3 className="text-xs font-medium text-app-muted">{t(m.timeline)}</h3>
      {timeline.isPending ? (
        <p className="text-xs text-app-muted">{t(m.loadingTimeline)}</p>
      ) : null}
      {timeline.isError ? (
        <p className="text-xs text-(--app-status-danger-text)" role="alert">
          {t(m.timelineCouldNotBeLoaded)}
        </p>
      ) : null}
      {timeline.isSuccess && !shownTimeline.length ? (
        <p className="text-sm text-app-muted">{t(m.noActivityYet)}</p>
      ) : null}
      <ol className="space-y-2">
        {shownTimeline.map((entry) => (
          <li
            className="flex items-baseline gap-2 text-xs text-app-muted"
            key={timelineEntryKey(entry)}
          >
            <time
              className="shrink-0 tabular-nums"
              dateTime={timelineEntryTime(entry)}
            >
              {formatWorkItemDate(timelineEntryTime(entry), locale)}
            </time>
            <span className="min-w-0 text-app-body [overflow-wrap:anywhere]">
              {timelineEntryLabel(entry, t)}
            </span>
          </li>
        ))}
      </ol>
      {timelineEntries.length > limit ? (
        <WorkItemExpandListToggle
          expanded={allTimeline}
          noun="event"
          onToggle={setAllTimeline}
          total={timelineEntries.length}
        />
      ) : null}
    </section>
  );
}

/** Copies the board link for a Work Item with inline status feedback. */
export function WorkItemCopyLinkButton({
  tenantId,
  workItem,
}: {
  tenantId: string;
  workItem: TeamHubWorkItem;
}) {
  const t = useT();
  const { copiedLabel, copyLink, state } = useWorkItemCopy(tenantId, workItem);
  return (
    <WorkItemCopyButton
      copiedLabel={copiedLabel}
      icon={Copy01Icon}
      label={t(m.copyLink)}
      onCopy={copyLink}
      state={state}
    />
  );
}

/** Copies the Work Item as Markdown with inline status feedback. */
export function WorkItemCopyMarkdownButton({
  tenantId,
  workItem,
}: {
  tenantId: string;
  workItem: TeamHubWorkItem;
}) {
  const t = useT();
  const { copiedLabel, copyMarkdown, state } = useWorkItemCopy(
    tenantId,
    workItem,
  );
  return (
    <WorkItemCopyButton
      copiedLabel={copiedLabel}
      icon={Note01Icon}
      label={t(m.copyAsMarkdown)}
      onCopy={copyMarkdown}
      state={state}
    />
  );
}

/** One header copy control: its own icon, its own feedback line. */
export function WorkItemCopyButton({
  copiedLabel,
  disabled = false,
  icon,
  label,
  onCopy,
  state,
}: {
  copiedLabel?: string;
  disabled?: boolean;
  icon: IconSvgElement;
  label: string;
  onCopy: () => void;
  state: WorkItemCopyState;
}) {
  return (
    <span className="relative inline-flex">
      <button
        aria-label={label}
        className="app-dialog-close disabled:opacity-50"
        disabled={disabled}
        onClick={onCopy}
        type="button"
      >
        <Icon
          icon={
            state === "copied"
              ? Tick02Icon
              : state === "failed"
                ? Cancel01Icon
                : icon
          }
          size={16}
        />
      </button>
      <WorkItemCopyStatus copiedLabel={copiedLabel} state={state} />
    </span>
  );
}

/**
 * Expands or collapses one detail list in place while preserving scroll anchor.
 */
export function WorkItemExpandListToggle({
  expanded,
  noun,
  onToggle,
  total,
}: {
  expanded: boolean;
  noun: "comment" | "event";
  onToggle: (expanded: boolean) => void;
  total: number;
}) {
  const t = useT();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const pending = useRef<{ top: number; to: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    const request = pending.current;
    if (!request || request.to !== expanded) return;
    pending.current = undefined;
    const button = buttonRef.current;
    if (!button) return;
    const shift = button.getBoundingClientRect().top - request.top;
    if (!shift) return;
    const scroller = button.closest<HTMLElement>(
      ".app-dialog-body, .workspace-scrollbar",
    );
    if (scroller) scroller.scrollTop += shift;
  }, [expanded]);
  return (
    <button
      className={buttonClassName({ size: "compact", tone: "ghost" })}
      onClick={() => {
        const button = buttonRef.current;
        if (button) {
          pending.current = {
            to: !expanded,
            top: button.getBoundingClientRect().top,
          };
        }
        onToggle(!expanded);
      }}
      ref={buttonRef}
      type="button"
    >
      {expanded
        ? t(m.showFewer)
        : t(noun === "comment" ? m.showAllComments : m.showAllEvents, {
            count: total,
          })}
    </button>
  );
}

function timelineEntryKey(entry: TeamHubWorkItemTimelineEntry) {
  return entry.type === "comment"
    ? `comment:${entry.comment.id}`
    : `activity:${entry.activity.id}`;
}

function timelineEntryTime(entry: TeamHubWorkItemTimelineEntry) {
  return entry.type === "comment"
    ? entry.comment.created_at
    : entry.activity.occurred_at;
}

function timelineEntryLabel(entry: TeamHubWorkItemTimelineEntry, t: Translate) {
  if (entry.type === "comment") {
    return t(m.timelineCommented, { name: entry.comment.author.display_name });
  }
  const { activity } = entry;
  return t(m.timelineActorAction, {
    action: activityAction(activity, t),
    name: activity.actor.display_name,
  });
}

function activityAction(
  activity: Extract<
    TeamHubWorkItemTimelineEntry,
    { type: "activity" }
  >["activity"],
  t: Translate,
) {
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
