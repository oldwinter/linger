import { Cancel01Icon, Clock01Icon } from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";

import type { AgentSidebarGroupId } from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { ActionCenterFailureDistribution } from "./action-center-failure-distribution";
import { InboxHerdrTerminalRow } from "./action-center-items";
import { roomDisplayName } from "./action-center-room-avatar";
import { actionCenterMessages as m } from "./action-center.messages";
import { liveCenterDismissMessages as dm } from "./live-center-dismiss.messages";
import {
  deduplicateInProgressRunningTasks,
  type LiveCenterModel,
  type LiveCenterWorkItemEntry,
} from "./live-center-model";
import {
  LiveCenterActiveRoomRow,
  LiveCenterAttentionRoomRow,
  LiveCenterDecisionCard,
  LiveCenterDueTrackingRow,
  LiveCenterRunningTaskRow,
  LiveCenterSectionHeader,
} from "./live-center-rows";
import { AgentTaskStatusIcon, sidebarMessages as tm } from "./live-center-ui";
import {
  collectDismissibleFailedRunIds,
  markReadCursorForRoom,
  type LiveCenterActions,
} from "./use-live-center-actions";
import type { NeedsYouInboxController } from "./use-needs-you-inbox";

export const GROUP_LABEL_MESSAGES: Record<
  AgentSidebarGroupId,
  Message<string>
> = {
  needs_you: tm.groupNeedsYou,
  in_progress: tm.groupInProgress,
  waiting: tm.groupWaiting,
  planned: tm.groupPlanned,
  closed: tm.groupClosed,
};

export function LiveCenterNeedsYouGroup({
  actions,
  collapsed,
  currentActorId,
  desktopComputerId,
  hideHeader = false,
  inbox,
  locale,
  model,
  onExplicitJump,
  onInspectDecision,
  onOpenFailedRunLogs,
  onOpenRoomTerminals,
  onOpenTerminal,
  onToggleCollapse,
  queryClient,
  renderWorkItemRow,
  roomsById,
  runtime,
  tenantId,
}: {
  actions: LiveCenterActions;
  collapsed: boolean;
  currentActorId?: string;
  desktopComputerId?: string;
  hideHeader?: boolean;
  inbox: NeedsYouInboxController;
  locale: string;
  model: LiveCenterModel;
  onExplicitJump: () => void;
  onInspectDecision: (decisionId: string) => void;
  onOpenFailedRunLogs: (
    failedRun: TenantFailedRoomRun,
    targetHref?: string,
  ) => void;
  onOpenRoomTerminals: (roomId: string) => void;
  onOpenTerminal: (terminal: TeamHubNeedsYouHerdrTerminalItem) => void;
  onToggleCollapse: () => void;
  queryClient?: QueryClient | null;
  renderWorkItemRow: (entry: LiveCenterWorkItemEntry) => ReactNode;
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  runtime: TeamHubRuntime | null;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const count =
    model.unattachedDecisions.length +
    model.groups.needs_you.length +
    model.blockedTerminals.length +
    model.dueTrackingItems.length +
    model.attentionEntries.length;
  if (count === 0) return null;

  const isCollapsed = hideHeader ? false : collapsed;
  const dismissibleFailedRunIds = collectDismissibleFailedRunIds(
    model.attentionEntries,
  );

  return (
    <section
      aria-label={t(tm.groupNeedsYou)}
      className="flex flex-col gap-1.5"
      data-group="needs_you"
      data-testid="live-center-group-needs-you"
    >
      {!hideHeader ? (
        <LiveCenterSectionHeader
          collapsed={collapsed}
          count={count}
          icon={<AgentTaskStatusIcon group="needs_you" />}
          onToggle={onToggleCollapse}
          title={t(tm.groupNeedsYou)}
        />
      ) : null}
      {!isCollapsed ? (
        <div className="flex flex-col gap-1.5" role="list">
          {model.unattachedDecisions.map((decision) => (
            <LiveCenterDecisionCard
              currentActorId={currentActorId}
              decision={decision}
              key={`decision:${decision.decision_id}`}
              locale={locale}
              onDecisionSubmitted={actions.handleDecisionSubmitted}
              onInspect={() => onInspectDecision(decision.decision_id)}
              onNavigate={onExplicitJump}
              onSnooze={
                inbox.isAvailable
                  ? actions.handleSnooze("decision", decision.decision_id)
                  : undefined
              }
              pending={inbox.pendingKeys.has(
                `snooze:decision:${decision.decision_id}`,
              )}
              roomsById={roomsById}
              tenantId={tenantId}
            />
          ))}
          {model.groups.needs_you.map(renderWorkItemRow)}
          {model.blockedTerminals.length > 0 ? (
            <ul className="space-y-1.5">
              {model.blockedTerminals.map((terminal) => {
                const key = `${terminal.computer_id}/${terminal.address}`;
                const isLocalComputer =
                  Boolean(desktopComputerId) &&
                  desktopComputerId === terminal.computer_id;
                const canOpen = Boolean(
                  terminal.computer_online || isLocalComputer,
                );
                return (
                  <InboxHerdrTerminalRow
                    item={terminal}
                    key={key}
                    onNavigate={onExplicitJump}
                    onOpenRoomTerminals={
                      terminal.room_id
                        ? () => onOpenRoomTerminals(terminal.room_id!)
                        : undefined
                    }
                    onOpenTerminal={
                      canOpen ? () => onOpenTerminal(terminal) : undefined
                    }
                    onReply={(text) =>
                      inbox.sendTerminalReply({
                        address: terminal.address,
                        computerId: terminal.computer_id,
                        text,
                        turn: terminal.turn,
                      })
                    }
                    onSnooze={
                      inbox.isAvailable
                        ? actions.handleSnooze("herdr_terminal", key)
                        : undefined
                    }
                    pending={
                      inbox.pendingKeys.has(`terminal:${key}`) ||
                      inbox.pendingKeys.has(`snooze:herdr_terminal:${key}`)
                    }
                    tenantId={tenantId}
                  />
                );
              })}
            </ul>
          ) : null}
          {model.dueTrackingItems.map((item) => (
            <LiveCenterDueTrackingRow
              item={item}
              key={`tracking:${item.id}`}
              locale={locale}
              onNavigate={onExplicitJump}
              onSnooze={
                inbox.isAvailable
                  ? actions.handleSnooze("tracking_item", item.id)
                  : undefined
              }
              pending={inbox.pendingKeys.has(`snooze:tracking_item:${item.id}`)}
              roomsById={roomsById}
              tenantId={tenantId}
            />
          ))}
          {model.attentionEntries.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <ActionCenterFailureDistribution
                attentionEntries={model.attentionEntries}
                queryClient={queryClient ?? undefined}
                runtime={runtime}
                tenantId={tenantId}
              />
              {dismissibleFailedRunIds.length >= 2 && runtime ? (
                <div className="flex items-center justify-end">
                  <button
                    aria-label={t(dm.dismissAllFailedRunsAria, {
                      count: dismissibleFailedRunIds.length,
                    })}
                    className="inline-flex h-6.5 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground disabled:opacity-50"
                    data-testid="dismiss-all-failed-runs-button"
                    data-voice-risk="confirm"
                    disabled={actions.dismissingAllFailed}
                    onClick={() =>
                      void actions.handleDismissFailedRuns(
                        dismissibleFailedRunIds,
                        { batch: true },
                      )
                    }
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={11} />
                    <span>
                      {actions.dismissingAllFailed
                        ? t(dm.dismissingAllFailedRuns)
                        : t(dm.dismissAllFailedRuns, {
                            count: dismissibleFailedRunIds.length,
                          })}
                    </span>
                  </button>
                </div>
              ) : null}
              {model.attentionEntries.map((entry) => (
                <LiveCenterAttentionRoomRow
                  canMarkRead={(room) =>
                    Boolean(
                      runtime && markReadCursorForRoom(room) !== undefined,
                    )
                  }
                  dismissingAllFailed={actions.dismissingAllFailed}
                  dismissingRunIds={actions.dismissingRunIds}
                  entry={entry}
                  key={`attention:${entry.room.id}`}
                  markingReadRoomIds={actions.markingReadRoomIds}
                  onDismissFailedRun={
                    runtime
                      ? (runId) => void actions.handleDismissFailedRun(runId)
                      : undefined
                  }
                  onMarkRead={(room) => void actions.handleMarkRoomRead(room)}
                  onNavigate={onExplicitJump}
                  onOpenFailedRunLogs={onOpenFailedRunLogs}
                  tenantId={tenantId}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function LiveCenterSnoozedExtrasGroup({
  actions,
  currentActorId,
  inbox,
  locale,
  model,
  onExplicitJump,
  onInspectDecision,
  onOpenRoomTerminals,
  roomsById,
  tenantId,
}: {
  actions: LiveCenterActions;
  currentActorId?: string;
  inbox: NeedsYouInboxController;
  locale: string;
  model: LiveCenterModel;
  onExplicitJump: () => void;
  onInspectDecision: (decisionId: string) => void;
  onOpenRoomTerminals: (roomId: string) => void;
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const total =
    model.snoozedDecisions.length +
    model.snoozedTerminals.length +
    model.snoozedTrackingItems.length;
  if (total === 0) return null;

  return (
    <section
      aria-label={t(m.snoozedItemsTitle)}
      className="flex flex-col gap-1.5"
      data-testid="live-center-snoozed-extras"
    >
      <LiveCenterSectionHeader
        count={total}
        icon={
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Clock01Icon}
            size={12}
          />
        }
        title={t(m.snoozedItemsTitle)}
      />
      <div className="flex flex-col gap-1.5" role="list">
        {model.snoozedDecisions.map((decision) => (
          <LiveCenterDecisionCard
            currentActorId={currentActorId}
            decision={decision}
            key={`snoozed-decision:${decision.decision_id}`}
            locale={locale}
            onDecisionSubmitted={actions.handleDecisionSubmitted}
            onInspect={() => onInspectDecision(decision.decision_id)}
            onNavigate={onExplicitJump}
            onUnsnooze={
              inbox.isAvailable
                ? actions.handleUnsnooze("decision", decision.decision_id)
                : undefined
            }
            pending={inbox.pendingKeys.has(
              `unsnooze:decision:${decision.decision_id}`,
            )}
            roomsById={roomsById}
            tenantId={tenantId}
          />
        ))}
        {model.snoozedTerminals.length > 0 ? (
          <ul className="space-y-1.5">
            {model.snoozedTerminals.map((terminal) => {
              const key = `${terminal.computer_id}/${terminal.address}`;
              return (
                <InboxHerdrTerminalRow
                  item={terminal}
                  key={`snoozed-terminal:${key}`}
                  onNavigate={onExplicitJump}
                  onOpenRoomTerminals={
                    terminal.room_id
                      ? () => onOpenRoomTerminals(terminal.room_id!)
                      : undefined
                  }
                  onReply={(text) =>
                    inbox.sendTerminalReply({
                      address: terminal.address,
                      computerId: terminal.computer_id,
                      text,
                      turn: terminal.turn,
                    })
                  }
                  onUnsnooze={
                    inbox.isAvailable
                      ? actions.handleUnsnooze("herdr_terminal", key)
                      : undefined
                  }
                  pending={inbox.pendingKeys.has(
                    `unsnooze:herdr_terminal:${key}`,
                  )}
                  tenantId={tenantId}
                />
              );
            })}
          </ul>
        ) : null}
        {model.snoozedTrackingItems.map((item) => (
          <LiveCenterDueTrackingRow
            item={item}
            key={`snoozed-tracking:${item.id}`}
            locale={locale}
            onNavigate={onExplicitJump}
            onUnsnooze={
              inbox.isAvailable
                ? actions.handleUnsnooze("tracking_item", item.id)
                : undefined
            }
            pending={inbox.pendingKeys.has(`unsnooze:tracking_item:${item.id}`)}
            roomsById={roomsById}
            tenantId={tenantId}
          />
        ))}
      </div>
    </section>
  );
}

export function LiveCenterInProgressGroup({
  canFetch,
  collapsed,
  hideHeader = false,
  model,
  now,
  onExplicitJump,
  onInspectWorkItem,
  onStopBackgroundTask,
  onStopRoomRuns,
  onToggleCollapse,
  renderWorkItemRow,
  roomsById,
  sinceByRoomId,
  stoppingRoomIds,
  stoppingTaskIds,
  tenantId,
}: {
  canFetch: boolean;
  collapsed: boolean;
  hideHeader?: boolean;
  model: LiveCenterModel;
  now: number;
  onExplicitJump: () => void;
  onInspectWorkItem: (workItemId: string) => void;
  onStopBackgroundTask?: (task: TenantRunningTask) => Promise<void>;
  onStopRoomRuns?: (roomId: string) => void;
  onToggleCollapse: () => void;
  renderWorkItemRow: (entry: LiveCenterWorkItemEntry) => ReactNode;
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  sinceByRoomId: Readonly<Record<string, number>>;
  stoppingRoomIds: ReadonlySet<string>;
  stoppingTaskIds: ReadonlySet<string>;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const inProgressWorkItemIds = new Set(
    model.groups.in_progress.map((entry) => entry.id),
  );
  const runningTasks = deduplicateInProgressRunningTasks(
    model.runningTasks,
    inProgressWorkItemIds,
  );
  const activeRunCount = model.activeRoomRuns.reduce(
    (sum, entry) => sum + (entry.roomRunning ? 1 : 0) + entry.threads.length,
    0,
  );
  const count =
    runningTasks.length + activeRunCount + model.groups.in_progress.length;
  if (count === 0) return null;

  const isCollapsed = hideHeader ? false : collapsed;
  const hasRichRunCards =
    runningTasks.length > 0 || model.activeRoomRuns.length > 0;

  return (
    <section
      aria-label={t(tm.groupInProgress)}
      className="flex flex-col gap-0.5"
      data-group="in_progress"
      data-testid="live-center-group-in-progress"
    >
      {!hideHeader ? (
        <LiveCenterSectionHeader
          collapsed={collapsed}
          count={count}
          icon={<AgentTaskStatusIcon group="in_progress" />}
          onToggle={onToggleCollapse}
          title={t(tm.groupInProgress)}
        />
      ) : null}
      {!isCollapsed ? (
        <div
          className={
            hasRichRunCards ? "flex flex-col gap-1.5" : "flex flex-col gap-0.5"
          }
          role="list"
        >
          {runningTasks.map((task) => {
            const originRoom = roomsById.get(task.origin_room_id);
            return (
              <LiveCenterRunningTaskRow
                key={task.task_id}
                now={now}
                onInspectWorkItem={canFetch ? onInspectWorkItem : undefined}
                onNavigate={onExplicitJump}
                onStop={
                  onStopBackgroundTask
                    ? () => onStopBackgroundTask(task)
                    : undefined
                }
                originRoomName={
                  originRoom ? roomDisplayName(originRoom) : undefined
                }
                stopping={stoppingTaskIds.has(task.task_id)}
                task={task}
                tenantId={tenantId}
              />
            );
          })}
          {model.activeRoomRuns.map((entry) => (
            <LiveCenterActiveRoomRow
              entry={entry}
              key={`room-run:${entry.room.id}`}
              now={now}
              onNavigate={onExplicitJump}
              onStopRoom={onStopRoomRuns}
              sinceByRoomId={sinceByRoomId}
              stoppingRoomIds={stoppingRoomIds}
              tenantId={tenantId}
            />
          ))}
          {model.groups.in_progress.map(renderWorkItemRow)}
        </div>
      ) : null}
    </section>
  );
}

export function LiveCenterWorkGroup({
  closedLimit,
  collapsed,
  entries,
  groupId,
  onShowMoreClosed,
  onToggleCollapse,
  renderWorkItemRow,
}: {
  closedLimit: number;
  collapsed: boolean;
  entries: readonly LiveCenterWorkItemEntry[];
  groupId: "waiting" | "planned" | "closed";
  onShowMoreClosed: () => void;
  onToggleCollapse: () => void;
  renderWorkItemRow: (entry: LiveCenterWorkItemEntry) => ReactNode;
}) {
  const { t } = useTranslation();
  if (entries.length === 0) return null;
  const visibleEntries =
    groupId === "closed" ? entries.slice(0, closedLimit) : entries;
  const remainingClosed =
    groupId === "closed" ? Math.max(0, entries.length - closedLimit) : 0;

  return (
    <section
      aria-label={t(GROUP_LABEL_MESSAGES[groupId])}
      className="flex flex-col gap-0.5"
      data-group={groupId}
      data-testid={`live-center-group-${groupId}`}
    >
      <LiveCenterSectionHeader
        collapsed={collapsed}
        count={entries.length}
        icon={<AgentTaskStatusIcon group={groupId} />}
        onToggle={onToggleCollapse}
        title={t(GROUP_LABEL_MESSAGES[groupId])}
      />
      {!collapsed ? (
        <div className="flex flex-col gap-0.5" role="list">
          {visibleEntries.map(renderWorkItemRow)}
          {remainingClosed > 0 ? (
            <button
              className="flex h-7 w-full items-center rounded-md pr-2 pl-7 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onClick={onShowMoreClosed}
              type="button"
            >
              {t(tm.showMoreClosed, { count: remainingClosed })}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
