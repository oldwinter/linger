import { TaskTerminalButton } from "../herdr-core/task-terminal-button";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { collectTeamHubCursorPages } from "@/features/teamhub/teamhub-cursor-pages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { cn } from "@/lib/cn";
import { dayKey } from "@/lib/date-format";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { useMeetings } from "@/features/memory/memory-queries";
import { roomMembersQueryOptions } from "@/features/rooms/room-queries";

import {
  assigneesMissingFromRoom,
  assigneesMissingFromRoomText,
} from "./assignee-not-in-room";
import { loadNoteFromThatDay } from "./note-from-that-day";
import {
  AgentTaskCloseGuardBanner,
  WorkItemSupplementalSections,
} from "./work-item-close-guard";
import { WorkItemSpecialistBadge } from "./work-item-delegated-specialist";
import { updateFailureMessage } from "./work-item-failure";
import {
  tenantWorkItemTargetQueryOptions,
  useWorkItemTransition,
} from "./work-item-queries";
import { dashboardWorkItemPath } from "./work-item-routes";
import {
  workItemActivityText,
  workItemStoryPath,
  workRoomPath,
} from "./work-item-story";
import { isManagedTaskRunning } from "./work-item-transitions";
import { workItemsMessages as m } from "./work-items.messages";
import {
  workOpenedDuringMeeting,
  workOpenedDuringMeetingText,
} from "./work-opened-during-meeting";

/**
 * The read-only story of one Work Item: what was written, then what happened.
 * The Dashboard stays the board; this page does not change the Work Item.
 */
export function WorkItemStoryPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const location = useLocation();
  const navigate = useNavigate();
  const params = useParams();
  const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
  const workItemId = requireRoomRouteParam(params.workItemId, "Work Item");
  const terminalWorkspaceEnabled = useCoreModuleEnabled("terminal-workspace");
  const transition = useWorkItemTransition(tenantId, workItemId);
  const [closeGuardBlock, setCloseGuardBlock] = useState<{
    error: TeamHubError;
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
    workItemId: string;
  } | null>(null);
  const [transitionError, setTransitionError] = useState<string | null>(null);
  const transitionPendingRef = useRef(false);
  const itemQuery = useQuery(
    tenantWorkItemTargetQueryOptions(client, tenantId, workItemId),
  );
  const meetings = useMeetings(tenantId);
  const timelineQuery = useQuery({
    queryFn: () =>
      collectTeamHubCursorPages((page) =>
        teamHubData(
          client.api.GET("/v0/work-items/{workItemId}/timeline", {
            params: { path: { workItemId }, query: page },
          }),
        ),
      ),
    queryKey: ["teamhub", tenantId, "work-items", workItemId, "timeline"],
  });
  const item = itemQuery.data;
  const openedAt =
    item && typeof item.created_at === "string" && item.created_at.trim()
      ? new Date(item.created_at)
      : undefined;
  const validOpenedAt =
    openedAt && Number.isFinite(openedAt.getTime()) ? openedAt : undefined;
  const openedDuring =
    item && validOpenedAt
      ? workOpenedDuringMeeting(meetings.data ?? [], validOpenedAt, tenantId)
      : undefined;
  const openedDay = validOpenedAt ? dayKey(validOpenedAt) : undefined;
  const noteQuery = useQuery({
    enabled: Boolean(openedDay),
    queryFn: () => loadNoteFromThatDay(client, tenantId, openedDay ?? ""),
    queryKey: ["teamhub", tenantId, "pocket-note-for-work", openedDay],
  });
  const assignees = Array.isArray(item?.assignees) ? item.assignees : [];
  const timelineItems = Array.isArray(timelineQuery.data?.items)
    ? timelineQuery.data.items
    : [];
  const members = useQuery({
    ...roomMembersQueryOptions(client, tenantId, item?.work_room_id ?? ""),
    enabled: Boolean(item?.work_room_id && assignees.length > 0),
  });
  const memberItems = Array.isArray(members.data?.items)
    ? members.data.items
    : [];
  const missingAssignees =
    item && members.data
      ? assigneesMissingFromRoom(
          assignees.map((assignee) => ({
            id: assignee.actor.id,
            name: assignee.actor.display_name,
          })),
          new Set(memberItems.map((member) => member.actor.id)),
        )
      : [];
  const missingAssigneeText = assigneesMissingFromRoomText(
    missingAssignees.map((actor) => actor.name),
    t,
  );
  const roomId =
    item?.work_room_id ??
    timelineItems.reduce<string | undefined>(
      (found, entry) =>
        found ??
        (entry.type === "activity" ? entry.activity.room_id : undefined),
      undefined,
    );

  const activeCloseGuard =
    closeGuardBlock?.workItemId === workItemId ? closeGuardBlock : null;

  function openRelatedWorkItem(targetId: string) {
    setCloseGuardBlock(null);
    setTransitionError(null);
    void navigate({
      pathname: workItemStoryPath(tenantId, targetId),
      search: location.search,
    });
  }

  async function runTransition(
    nextState: TeamHubWorkItem["state"],
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>,
    forceOpts?: { force: true; forceReason: string },
  ) {
    if (!item || transitionPendingRef.current) return;
    transitionPendingRef.current = true;
    setTransitionError(null);
    if (!forceOpts) setCloseGuardBlock(null);
    try {
      await transition.mutateAsync({
        expectedVersion: item.version,
        force: forceOpts?.force,
        forceReason: forceOpts?.forceReason,
        resolution,
        state: nextState,
      });
      setCloseGuardBlock(null);
    } catch (cause) {
      if (
        nextState === "resolved" &&
        cause instanceof TeamHubError &&
        cause.code === "WORK_ITEM_HAS_OPEN_WORK"
      ) {
        setCloseGuardBlock({ error: cause, resolution, workItemId });
        return;
      }
      setCloseGuardBlock(null);
      setTransitionError(updateFailureMessage(cause, t));
    } finally {
      transitionPendingRef.current = false;
    }
  }

  const canTransition = Boolean(
    item && !item.archived_at && !isManagedTaskRunning(item),
  );

  return (
    <main className="min-h-0 flex-1 overflow-y-auto bg-app-surface px-5 py-7 md:px-10">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
        {itemQuery.isPending ||
        (!itemQuery.isError && timelineQuery.isPending) ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(m.loadingWorkItem)}
          </p>
        ) : itemQuery.isError &&
          !(
            itemQuery.error instanceof TeamHubError &&
            itemQuery.error.status === 404
          ) ? (
          <div className="space-y-3" role="alert">
            <p className="text-sm text-(--app-status-danger-text) [overflow-wrap:anywhere]">
              {itemQuery.error.message || t(m.workItemLoadFailed)}
            </p>
            <Button
              disabled={itemQuery.isFetching}
              onClick={() => {
                void itemQuery.refetch();
                if (timelineQuery.isError) void timelineQuery.refetch();
              }}
              size="compact"
              tone="secondary"
            >
              {itemQuery.isFetching ? t(m.retrying) : t(commonMessages.retry)}
            </Button>
          </div>
        ) : !item ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(m.workItemNotOnDashboard)}
          </p>
        ) : (
          <>
            <header>
              <p className="text-xs tabular-nums text-muted-foreground">
                {t(item.kind === "issue" ? m.issueNumber : m.taskNumber, {
                  number: item.number,
                })}
              </p>
              <h1 className="mt-1 text-xl text-foreground [overflow-wrap:anywhere]">
                {item.title}
              </h1>
              <WorkItemSpecialistBadge className="mt-2" item={item} />
              {terminalWorkspaceEnabled ? (
                <TaskTerminalButton item={item} />
              ) : null}
              {openedDuring ? (
                <p className="mt-3 text-sm text-foreground [overflow-wrap:anywhere]">
                  {workOpenedDuringMeetingText(openedDuring, t)}{" "}
                  <Link
                    className="rounded-sm underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    to={openedDuring.href}
                  >
                    {t(m.openThatMeeting)}
                  </Link>
                </p>
              ) : null}
              <p className="mt-3 whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]">
                {typeof item.description === "string" && item.description.trim()
                  ? item.description
                  : t(m.noDescriptionYet)}
              </p>
              {noteQuery.data ? (
                <blockquote className="mt-4 border-l-2 border-border pl-3">
                  <p className="text-xs text-muted-foreground">
                    {t(m.pocketNoteFromThatDay)}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]">
                    {noteQuery.data}
                  </p>
                </blockquote>
              ) : null}
              {missingAssigneeText ? (
                <p
                  className="mt-3 text-sm text-foreground [overflow-wrap:anywhere]"
                  role="status"
                >
                  {missingAssigneeText}
                </p>
              ) : null}
              {item.mandate ? (
                <p className="mt-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  {t(
                    item.mandate.strength === "create_and_delegate"
                      ? m.mandateStoryCreatedAndHandedOff
                      : m.mandateStoryCreated,
                    { rule: item.mandate.rule_text },
                  )}
                </p>
              ) : null}
              {canTransition ? (
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  {item.state === "resolved" ? (
                    <Button
                      disabled={transition.isPending}
                      onClick={() => void runTransition("in_progress")}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.actionReopen)}
                    </Button>
                  ) : (
                    <>
                      <Button
                        disabled={transition.isPending}
                        onClick={() =>
                          void runTransition("resolved", "completed")
                        }
                        size="compact"
                        tone="primary"
                      >
                        {t(m.actionResolve)}
                      </Button>
                      <Button
                        data-voice-close
                        disabled={transition.isPending}
                        onClick={() =>
                          void runTransition("resolved", "not_planned")
                        }
                        size="compact"
                        tone="secondary"
                      >
                        {t(m.actionCloseAsNotPlanned)}
                      </Button>
                    </>
                  )}
                </div>
              ) : null}
              {activeCloseGuard ? (
                <div className="mt-3">
                  <AgentTaskCloseGuardBanner
                    error={activeCloseGuard.error}
                    isSubmitting={transition.isPending}
                    onDismiss={() => setCloseGuardBlock(null)}
                    onForceClose={(reason) =>
                      void runTransition(
                        "resolved",
                        activeCloseGuard.resolution,
                        {
                          force: true,
                          forceReason: reason,
                        },
                      )
                    }
                    onOpenItem={openRelatedWorkItem}
                  />
                </div>
              ) : null}
              {transitionError ? (
                <p
                  className={cn(
                    "mt-3 text-xs text-(--app-status-danger-text)",
                    "[overflow-wrap:anywhere]",
                  )}
                  role="alert"
                >
                  {transitionError}
                </p>
              ) : null}
            </header>
            <WorkItemSupplementalSections
              item={item}
              onOpenItem={openRelatedWorkItem}
            />
            {timelineQuery.error ? (
              <p
                className="text-sm text-(--app-status-danger-text)"
                role="alert"
              >
                {t(m.storyLoadFailed)}
              </p>
            ) : (
              <section aria-labelledby="work-item-story-heading">
                <h2
                  className="text-sm text-foreground"
                  id="work-item-story-heading"
                >
                  {t(m.whatHappened)}
                </h2>
                {timelineItems.length ? (
                  <ol className="mt-3 flex flex-col gap-3">
                    {timelineItems.map((entry) =>
                      entry.type === "comment" ? (
                        <li
                          className="rounded-2xl border border-border px-4 py-3"
                          key={entry.comment.id}
                        >
                          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {entry.comment.author.display_name}
                          </p>
                          <p className="mt-1 whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]">
                            {typeof entry.comment.body === "string" &&
                            entry.comment.body.trim()
                              ? entry.comment.body
                              : t(m.commentWasRemoved)}
                          </p>
                        </li>
                      ) : (
                        <li
                          className="text-sm text-foreground [overflow-wrap:anywhere]"
                          key={entry.activity.id}
                        >
                          {workItemActivityText(entry.activity, t)}
                        </li>
                      ),
                    )}
                  </ol>
                ) : (
                  <p className="mt-3 text-sm text-muted-foreground">
                    {t(m.nothingRecordedYet)}
                  </p>
                )}
              </section>
            )}
            {roomId ? (
              <Link
                className="self-start rounded-sm text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={workRoomPath(tenantId, roomId)}
              >
                {t(m.openWorkRoom)}
              </Link>
            ) : null}
          </>
        )}
        <Link
          className="self-start rounded-sm text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={{
            pathname: dashboardWorkItemPath(tenantId, workItemId),
            search: location.search,
          }}
        >
          {t(m.backToDashboard)}
        </Link>
      </div>
    </main>
  );
}
