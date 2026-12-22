import {
  AlertCircleIcon,
  Clock01Icon,
  Plug01Icon,
  Pulse01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import {
  type ReactNode,
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { isListenerRoutine } from "@/features/routines/routines-model";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import { ActorAvatar } from "../../members/actor-avatar";
import {
  DrawerRoomAvatar,
  roomDisplayName,
} from "../action-center-room-avatar";
import type { LiveCenterModel } from "../live-center-model";
import {
  resolveTrackingItemSourceLink,
  roomChatHref,
} from "../live-center-rows";
import type { LiveCenterActions } from "../use-live-center-actions";
import type { NeedsYouInboxController } from "../use-needs-you-inbox";
import type { TenantFailedRoomRun } from "../../use-room-activity";
import { hasUnsentActivityPopoverDraft } from "./activity-popover-drafts";
import { ActivityPopoverHeader } from "./activity-popover-header";
import { ActivityPopoverShell } from "./activity-popover-shell";
import {
  type ActivityPopoverTarget,
  activityPopoverTargetKey,
  resolveTrackingRoomTarget,
} from "./activity-popover-types";
import { activityPopoverMessages as pm } from "./activity-popover.messages";
import { AttentionPopoverView } from "./views/attention-view";
import { DecisionPopoverView } from "./views/decision-view";
import {
  RoutinePopoverView,
  SuggestionPopoverView,
} from "./views/routine-view";
import {
  ActiveRoomPopoverView,
  RunningTaskPopoverView,
} from "./views/run-view";
import { TrackingPopoverView } from "./views/tracking-view";
import { WorkItemPopoverView } from "./views/work-item-view";

export interface ActivityPopoverHostProps {
  readonly actions: LiveCenterActions;
  readonly activeRoomId?: string;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly currentActorId?: string;
  readonly inbox: NeedsYouInboxController;
  readonly mode: "sidebar" | "overlay";
  readonly model: LiveCenterModel;
  readonly nowMs: number;
  readonly onClose: (options?: { restoreFocus?: boolean }) => void;
  readonly onExplicitJump: () => void;
  readonly onJumpToRoom: (
    roomId: string,
    messageId?: string,
    threadRootId?: string,
  ) => void;
  readonly onOpenFailedRunLogs: (
    failedRun: TenantFailedRoomRun,
    targetHref?: string,
  ) => void;
  readonly onSelectTarget: (target: ActivityPopoverTarget) => void;
  readonly roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly routines: readonly TeamHubRoutine[];
  readonly selectableTargets: readonly ActivityPopoverTarget[];
  readonly sinceByRoomId: Readonly<Record<string, number>>;
  readonly target: ActivityPopoverTarget;
  readonly tenantId: string;
  readonly workItems: readonly TeamHubWorkItem[];
  readonly workingNow: number;
}

interface ResolvedHeaderMeta {
  readonly avatar: ReactNode;
  readonly onOpenInChat?: () => void;
  readonly openInChatLabel?: string;
  readonly subtitle?: string;
  readonly title: string;
}

function IconAvatar({
  icon,
}: {
  readonly icon: Parameters<typeof Icon>[0]["icon"];
}) {
  return (
    <span className="flex size-6 items-center justify-center rounded-lg border border-border/80 bg-app-surface-soft text-foreground">
      <Icon icon={icon} size={14} />
    </span>
  );
}

/**
 * Lazy-loaded root for the Orca-inspired Activity Center Interactive Popover.
 * Dispatches any Live Center item type into its specialized in-place view while
 * keeping the outer shell mounted across target switches for zero flicker.
 */
export function ActivityPopoverHost({
  actions,
  activeRoomId,
  anchorRef,
  currentActorId,
  inbox,
  mode,
  model,
  nowMs,
  onClose,
  onExplicitJump,
  onJumpToRoom,
  onOpenFailedRunLogs,
  onSelectTarget,
  roomsById,
  routines,
  selectableTargets,
  sinceByRoomId,
  target,
  tenantId,
  workItems,
  workingNow,
}: ActivityPopoverHostProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const skipFocusRestoreRef = useRef(false);
  const targetKey = activityPopoverTargetKey(target);

  // Mint a unique token per target transition so late async completions from a
  // previously viewed item A (even across A -> B -> A) can never close or
  // hijack the currently active item B.
  const targetToken = useMemo(() => Symbol(targetKey), [targetKey]);
  const activeTokenRef = useRef<symbol>(targetToken);
  useLayoutEffect(() => {
    activeTokenRef.current = targetToken;
  }, [targetToken]);

  const closeIfCurrent = (expectedToken: symbol) => {
    if (activeTokenRef.current !== expectedToken) return;
    onClose();
  };

  const selectIfCurrent = (
    expectedToken: symbol,
    next: ActivityPopoverTarget,
  ) => {
    if (activeTokenRef.current !== expectedToken) return;
    onSelectTarget(next);
  };

  const currentIndex = selectableTargets.findIndex(
    (candidate) => activityPopoverTargetKey(candidate) === targetKey,
  );

  // Pick a guaranteed Human-accessible Room for popover voice dictation even on
  // room-less Work Items, Note-only drafts, or Suggestions.
  const fallbackDictationRoomId = useMemo(() => {
    if (activeRoomId) {
      const activeRoom = roomsById.get(activeRoomId);
      if (
        activeRoom &&
        !activeRoom.archived_at &&
        activeRoom.kind !== "thread"
      ) {
        return activeRoom.id;
      }
    }
    for (const room of roomsById.values()) {
      if (!room.archived_at && room.kind === "direct") return room.id;
    }
    for (const room of roomsById.values()) {
      if (!room.archived_at && room.kind !== "thread") return room.id;
    }
    return activeRoomId;
  }, [activeRoomId, roomsById]);

  const handleStep = (delta: -1 | 1) => {
    if (currentIndex < 0) return;
    const next = selectableTargets[currentIndex + delta];
    if (next) {
      onSelectTarget(next);
    }
  };

  const handleCloseWithDraftToast = () => {
    if (hasUnsentActivityPopoverDraft(targetKey)) {
      showToast({ message: t(pm.draftSavedToast), tone: "neutral" });
    }
    onClose();
  };

  const jumpFromPopover = (
    roomId: string,
    messageId?: string,
    threadRootId?: string,
  ) => {
    skipFocusRestoreRef.current = true;
    onClose({ restoreFocus: false });
    onJumpToRoom(roomId, messageId, threadRootId);
  };

  const allDecisions = [
    ...model.unattachedDecisions,
    ...model.snoozedDecisions,
    ...model.allWorkItems.flatMap((entry) => entry.decisions),
  ];

  // Resolve view + header metadata for each target kind
  let headerMeta: ResolvedHeaderMeta = {
    avatar: <IconAvatar icon={Pulse01Icon} />,
    title: t(pm.assistantFallback),
  };
  let content: ReactNode = (
    <div className="flex flex-1 items-center justify-center px-6 py-10 text-xs text-muted-foreground">
      {t(pm.itemNotFound)}
    </div>
  );

  switch (target.kind) {
    case "work_item": {
      const entry = model.allWorkItems.find(
        (candidate) => candidate.id === target.workItemId,
      );
      const rawItem =
        entry?.item ??
        target.fallbackItem ??
        workItems.find((item) => item.id === target.workItemId);
      const primaryAgent = entry?.agentActor ?? rawItem?.assignees?.[0]?.actor;
      const jumpRoomId = rawItem
        ? (rawItem.origin_room_id ?? rawItem.work_room_id)
        : undefined;
      const jumpMessageId =
        entry?.decisions[0]?.room_id === jumpRoomId
          ? entry?.decisions[0]?.message_id
          : jumpRoomId && jumpRoomId === rawItem?.origin_room_id
            ? rawItem.origin_message_id
            : undefined;
      const room = jumpRoomId ? roomsById.get(jumpRoomId) : undefined;
      const roomLabel = room
        ? roomDisplayName(room)
        : rawItem?.origin_room_name;

      const headerTitle =
        primaryAgent?.display_name ?? roomLabel ?? t(pm.assistantFallback);
      headerMeta = {
        avatar: primaryAgent ? (
          <ActorAvatar
            actorId={primaryAgent.id}
            kind={primaryAgent.kind === "agent" ? "agent" : "human"}
            name={primaryAgent.display_name}
            showTitle={false}
            size="sm"
          />
        ) : room ? (
          <DrawerRoomAvatar room={room} />
        ) : (
          <IconAvatar icon={Pulse01Icon} />
        ),
        onOpenInChat: jumpRoomId
          ? () => jumpFromPopover(jumpRoomId, jumpMessageId)
          : undefined,
        openInChatLabel: t(pm.openInChat),
        subtitle:
          roomLabel && roomLabel !== headerTitle ? roomLabel : undefined,
        title: headerTitle,
      };

      content = (
        <WorkItemPopoverView
          activeRoomId={activeRoomId}
          currentActorId={currentActorId}
          decisions={entry?.decisions ?? []}
          dictationRoomId={fallbackDictationRoomId}
          fallbackItem={rawItem}
          itemKey={targetKey}
          key={targetKey}
          nowMs={nowMs}
          onDecisionSubmitted={actions.handleDecisionSubmitted}
          onJumpToRoom={jumpFromPopover}
          onOpenWorkItem={(nextWorkItemId) =>
            onSelectTarget({ kind: "work_item", workItemId: nextWorkItemId })
          }
          roomsById={roomsById}
          snoozedUntil={entry?.snoozedUntil}
          tenantId={tenantId}
          workItemId={target.workItemId}
        />
      );
      break;
    }

    case "decision": {
      const decision = allDecisions.find(
        (candidate) => candidate.decision_id === target.decisionId,
      );
      if (decision) {
        const requester = decision.card?.requester;
        const room = roomsById.get(decision.room_id);
        headerMeta = {
          avatar: requester ? (
            <ActorAvatar
              actorId={requester.id}
              kind={requester.kind === "agent" ? "agent" : "human"}
              name={requester.display_name}
              showTitle={false}
              size="sm"
            />
          ) : room ? (
            <DrawerRoomAvatar room={room} />
          ) : (
            <IconAvatar icon={AlertCircleIcon} />
          ),
          onOpenInChat: decision.room_id
            ? () => jumpFromPopover(decision.room_id, decision.message_id)
            : undefined,
          openInChatLabel: t(pm.openInChat),
          subtitle:
            decision.room_name && decision.room_name !== requester?.display_name
              ? decision.room_name
              : undefined,
          title:
            requester?.display_name ??
            decision.room_name ??
            t(pm.assistantFallback),
        };
        content = (
          <DecisionPopoverView
            activeRoomId={activeRoomId}
            currentActorId={currentActorId}
            decision={decision}
            dictationRoomId={fallbackDictationRoomId}
            itemKey={targetKey}
            key={targetKey}
            nowMs={nowMs}
            onDecisionSubmitted={actions.handleDecisionSubmitted}
            onSnooze={
              inbox.isAvailable
                ? actions.handleSnooze("decision", decision.decision_id)
                : undefined
            }
            onUnsnooze={
              inbox.isAvailable && decision.snoozed
                ? actions.handleUnsnooze("decision", decision.decision_id)
                : undefined
            }
            pending={
              inbox.pendingKeys.has(
                `snooze:decision:${decision.decision_id}`,
              ) ||
              inbox.pendingKeys.has(`unsnooze:decision:${decision.decision_id}`)
            }
            roomsById={roomsById}
            tenantId={tenantId}
          />
        );
      }
      break;
    }

    case "running_task": {
      const task =
        model.runningTasks.find(
          (candidate) => candidate.task_id === target.task.task_id,
        ) ?? target.task;
      const originRoom = roomsById.get(task.origin_room_id);
      headerMeta = {
        avatar: task.assignee_agent_id ? (
          <ActorAvatar
            actorId={task.assignee_agent_id}
            kind="agent"
            name={task.assignee_name || t(pm.assistantFallback)}
            showTitle={false}
            size="sm"
          />
        ) : (
          <IconAvatar icon={Pulse01Icon} />
        ),
        onOpenInChat: task.origin_room_id
          ? () => jumpFromPopover(task.origin_room_id)
          : undefined,
        openInChatLabel: t(pm.openInChat),
        subtitle: originRoom
          ? roomDisplayName(originRoom)
          : t(pm.runningTaskSubtitle),
        title: task.assignee_name || t(pm.assistantFallback),
      };
      content = (
        <RunningTaskPopoverView
          activeRoomId={activeRoomId}
          currentActorId={currentActorId}
          dictationRoomId={fallbackDictationRoomId}
          itemKey={targetKey}
          key={targetKey}
          now={workingNow}
          onJumpToRoom={jumpFromPopover}
          onStopTask={() => actions.handleStopBackgroundTask(task)}
          roomsById={roomsById}
          stopping={actions.stoppingTaskIds.has(task.task_id)}
          task={task}
          tenantId={tenantId}
        />
      );
      break;
    }

    case "active_room": {
      const targetRoomId = target.threadId ?? target.roomId;
      const entry = model.activeRoomRuns.find(
        (candidate) => candidate.room.id === target.roomId,
      );
      const room =
        (target.threadId
          ? entry?.threads.find((thread) => thread.id === target.threadId)
          : entry?.room) ?? roomsById.get(targetRoomId);
      const isRoomActuallyRunning = Boolean(
        target.threadId
          ? entry?.threads.some((thread) => thread.id === target.threadId)
          : entry?.roomRunning,
      );
      if (room) {
        headerMeta = {
          avatar: <DrawerRoomAvatar room={room} />,
          onOpenInChat: () => jumpFromPopover(room.id),
          openInChatLabel: t(pm.openInChat),
          subtitle: isRoomActuallyRunning
            ? t(pm.runningChatSubtitle)
            : t(pm.conversationSubtitle),
          title: roomDisplayName(room),
        };
        content = (
          <ActiveRoomPopoverView
            activeRoomId={activeRoomId}
            currentActorId={currentActorId}
            dictationRoomId={fallbackDictationRoomId}
            isRunning={isRoomActuallyRunning}
            itemKey={targetKey}
            key={targetKey}
            now={workingNow}
            onStopRoom={
              isRoomActuallyRunning
                ? (id) => void actions.handleStopRoomRuns(id)
                : undefined
            }
            room={room}
            sinceMs={isRoomActuallyRunning ? sinceByRoomId[room.id] : undefined}
            stopping={actions.stoppingRoomIds.has(room.id)}
            tenantId={tenantId}
          />
        );
      }
      break;
    }

    case "attention_room": {
      const entry = model.attentionEntries.find(
        (candidate) => candidate.room.id === target.roomId,
      );
      const child = target.threadId
        ? entry?.threads.find(
            (candidate) => candidate.room.id === target.threadId,
          )
        : undefined;
      // When targeting a child thread, strictly resolve that thread Room and
      // NEVER fall back to the parent Room if the child disappears.
      const resolvedRoom = target.threadId
        ? (child?.room ?? roomsById.get(target.threadId))
        : (entry?.room ?? roomsById.get(target.roomId));
      const failed = target.threadId
        ? Boolean(child?.failed)
        : Boolean(entry?.failed);
      const failedRun = target.threadId ? child?.failedRun : entry?.failedRun;
      const mentions = target.threadId
        ? (child?.mentions ?? 0)
        : (entry?.mentions ?? 0);

      if (resolvedRoom) {
        const roomHref = roomChatHref(tenantId, resolvedRoom);
        headerMeta = {
          avatar: <DrawerRoomAvatar room={resolvedRoom} />,
          onOpenInChat: () => jumpFromPopover(resolvedRoom.id),
          openInChatLabel: t(pm.openInChat),
          subtitle:
            !failed && mentions > 0 ? t(pm.unreadMentionsTitle) : undefined,
          title: roomDisplayName(resolvedRoom),
        };
        content = (
          <AttentionPopoverView
            activeRoomId={activeRoomId}
            currentActorId={currentActorId}
            dictationRoomId={fallbackDictationRoomId}
            dismissing={
              actions.dismissingAllFailed ||
              Boolean(
                failedRun?.run_id &&
                actions.dismissingRunIds.has(failedRun.run_id),
              )
            }
            failed={failed}
            failedRun={failedRun}
            itemKey={targetKey}
            key={targetKey}
            markingRead={actions.markingReadRoomIds.has(resolvedRoom.id)}
            mentions={mentions}
            nowMs={nowMs}
            onDismissFailedRun={(runId) => {
              const capturedToken = targetToken;
              void actions.handleDismissFailedRun(runId);
              closeIfCurrent(capturedToken);
            }}
            onMarkRead={(room) => actions.handleMarkRoomRead(room)}
            onOpenFailedRunLogs={(run, href) => {
              skipFocusRestoreRef.current = true;
              onClose({ restoreFocus: false });
              onOpenFailedRunLogs(run, href);
            }}
            room={resolvedRoom}
            roomHref={roomHref}
            tenantId={tenantId}
          />
        );
      } else if (target.threadId) {
        const parentRoom = entry?.room ?? roomsById.get(target.roomId);
        headerMeta = {
          avatar: <IconAvatar icon={AlertCircleIcon} />,
          subtitle: parentRoom ? roomDisplayName(parentRoom) : undefined,
          title: t(pm.unreadMentionsTitle),
        };
        content = (
          <AttentionPopoverView
            activeRoomId={activeRoomId}
            currentActorId={currentActorId}
            failed={false}
            itemKey={targetKey}
            key={targetKey}
            mentions={0}
            nowMs={nowMs}
            tenantId={tenantId}
            unavailableMessage={t(pm.attentionThreadUnavailable)}
          />
        );
      }
      break;
    }

    case "routine": {
      const routine =
        routines.find((candidate) => candidate.id === target.routineId) ??
        target.routine;
      const room = roomsById.get(routine?.room_id ?? target.roomId);
      if (routine) {
        const listener = isListenerRoutine(routine);
        headerMeta = {
          avatar: <IconAvatar icon={listener ? Plug01Icon : Clock01Icon} />,
          onOpenInChat: routine.room_id
            ? () => jumpFromPopover(routine.room_id)
            : undefined,
          openInChatLabel: t(pm.openInChat),
          subtitle: room ? roomDisplayName(room) : undefined,
          title: listener
            ? t(pm.automationKindListener)
            : t(pm.automationKindSchedule),
        };
        content = (
          <RoutinePopoverView
            dictationRoomId={fallbackDictationRoomId}
            itemKey={targetKey}
            key={targetKey}
            nowMs={nowMs}
            room={room}
            routine={routine}
            tenantId={tenantId}
          />
        );
      }
      break;
    }

    case "suggestion": {
      headerMeta = {
        avatar: target.agentActorId ? (
          <ActorAvatar
            actorId={target.agentActorId}
            kind="agent"
            name={target.agentName || t(pm.assistantFallback)}
            showTitle={false}
            size="sm"
          />
        ) : (
          <IconAvatar icon={SparklesIcon} />
        ),
        subtitle: t(pm.suggestionBadge),
        title: target.agentName || t(pm.assistantFallback),
      };
      content = (
        <SuggestionPopoverView
          dictationRoomId={fallbackDictationRoomId}
          itemKey={targetKey}
          key={targetKey}
          onClose={() => closeIfCurrent(targetToken)}
          onPromoted={(workItemId) =>
            selectIfCurrent(targetToken, {
              kind: "work_item",
              workItemId,
            })
          }
          suggestion={target}
          tenantId={tenantId}
        />
      );
      break;
    }

    case "tracking": {
      // Check the unfiltered inbox payload for authoritative existence so
      // searching or filtering Live Center never falsely marks a still-open
      // follow-up item as gone.
      const rawInboxItems = Array.isArray(inbox.data.due_tracking_items)
        ? inbox.data.due_tracking_items
        : undefined;
      const rawInboxItem = rawInboxItems?.find(
        (candidate) => candidate.id === target.trackingItemId,
      );
      const filteredItem = [
        ...model.dueTrackingItems,
        ...model.snoozedTrackingItems,
      ].find((candidate) => candidate.id === target.trackingItemId);
      const item = rawInboxItem ?? filteredItem ?? target.item;
      const presentInInbox =
        inbox.isAvailable && !inbox.isLoading && !inbox.error && rawInboxItems
          ? Boolean(rawInboxItem)
          : undefined;
      if (item) {
        const roomTarget = resolveTrackingRoomTarget(
          item.source_ref,
          roomsById,
          tenantId,
        );
        const resolvedRoomTarget =
          roomTarget?.kind === "resolved" ? roomTarget : null;
        const unresolvedThreadTarget =
          roomTarget?.kind === "unresolved_thread" ? roomTarget : null;
        const invalidSourceTarget =
          roomTarget?.kind === "invalid_target" ? roomTarget : null;
        const targetRoom = resolvedRoomTarget
          ? roomsById.get(resolvedRoomTarget.roomId)
          : unresolvedThreadTarget
            ? roomsById.get(unresolvedThreadTarget.parentRoomId)
            : undefined;
        const sourceLink = invalidSourceTarget
          ? null
          : resolveTrackingItemSourceLink(item.source_ref, tenantId, roomsById);
        const openInChatAction = resolvedRoomTarget
          ? () =>
              jumpFromPopover(
                resolvedRoomTarget.roomId,
                resolvedRoomTarget.messageId,
                resolvedRoomTarget.threadRootId,
              )
          : unresolvedThreadTarget
            ? () =>
                jumpFromPopover(
                  unresolvedThreadTarget.parentRoomId,
                  unresolvedThreadTarget.messageId,
                  unresolvedThreadTarget.threadRootId,
                )
            : undefined;
        headerMeta = {
          avatar: targetRoom ? (
            <DrawerRoomAvatar room={targetRoom} />
          ) : (
            <IconAvatar icon={AlertCircleIcon} />
          ),
          onOpenInChat: openInChatAction,
          openInChatLabel: t(pm.openInChat),
          subtitle: targetRoom
            ? roomDisplayName(targetRoom)
            : sourceLink?.label && sourceLink.external
              ? sourceLink.label
              : undefined,
          title: t(pm.trackingHeading),
        };
        content = (
          <TrackingPopoverView
            activeRoomId={activeRoomId}
            currentActorId={currentActorId}
            dictationRoomId={fallbackDictationRoomId}
            item={item}
            itemKey={targetKey}
            key={targetKey}
            nowMs={nowMs}
            onClose={() => closeIfCurrent(targetToken)}
            onNavigate={() => {
              skipFocusRestoreRef.current = true;
              onClose({ restoreFocus: false });
              onExplicitJump();
            }}
            onSnooze={
              inbox.isAvailable && !item.snoozed
                ? actions.handleSnooze("tracking_item", item.id)
                : undefined
            }
            onUnsnooze={
              inbox.isAvailable && item.snoozed
                ? actions.handleUnsnooze("tracking_item", item.id)
                : undefined
            }
            pending={
              inbox.pendingKeys.has(`snooze:tracking_item:${item.id}`) ||
              inbox.pendingKeys.has(`unsnooze:tracking_item:${item.id}`)
            }
            presentInInbox={presentInInbox}
            roomsById={roomsById}
            tenantId={tenantId}
          />
        );
      }
      break;
    }
  }

  return (
    <ActivityPopoverShell
      anchorRef={anchorRef}
      onClose={handleCloseWithDraftToast}
      onOpenInChat={headerMeta.onOpenInChat}
      onStep={selectableTargets.length > 1 ? handleStep : undefined}
      panelMode={mode}
      skipFocusRestoreRef={skipFocusRestoreRef}
      targetKey={targetKey}
      titleId={titleId}
    >
      <ActivityPopoverHeader
        avatar={headerMeta.avatar}
        index={currentIndex}
        onClose={handleCloseWithDraftToast}
        onOpenInChat={headerMeta.onOpenInChat}
        onStep={selectableTargets.length > 1 ? handleStep : undefined}
        openInChatLabel={headerMeta.openInChatLabel}
        subtitle={headerMeta.subtitle}
        title={headerMeta.title}
        titleId={titleId}
        total={selectableTargets.length}
      />
      {content}
    </ActivityPopoverShell>
  );
}

export default ActivityPopoverHost;
