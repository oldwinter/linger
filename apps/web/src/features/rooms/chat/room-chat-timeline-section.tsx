import {
  Component,
  type ComponentProps,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

import { isRunWorking } from "@/features/teamhub/run-status";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import type { TenantRunningTask } from "../use-room-activity";
import { useT, useTranslation } from "@/i18n/use-translation";

import { useInterfaceMode } from "../interface-mode/workspace-context";
import { noopOpenPanelTab, useRoomOutletContext } from "../room-connectivity";
import { chatMessages } from "./chat.messages";
import { composerMessages } from "./composer.messages";

import { EarlierConversationBar } from "./earlier-conversation-bar";
import {
  conversationBeganAt,
  earlierConversationEnd,
} from "./earlier-conversation";
import { formatMessageTime, timelineMessages } from "./message-grouping";
import { JumpToLatestButton } from "./jump-to-latest-button";
import {
  MessageSkillOpenProvider,
  type MessageSkillReference,
} from "./message-markdown";
import { MessageTimeline } from "./message-timeline";
import { MessageTimelineEmptyState } from "./message-timeline-placeholders";
import { roomAgreedMessage } from "./room-agreed";
import { RoomAgreedLine } from "./room-agreed-line";
import { RoomUnreadJump, shouldShowRoomUnreadJump } from "./room-unread-jump";
import { findUnreadDividerIndex } from "./unread-divider";
import type { RoomChatData } from "./use-room-chat-data";
import type { RoomChatConversationState } from "./use-room-chat-conversation-state";
import type { RoomChatTimelineActions } from "./use-room-chat-timeline-actions";
import { useRoomVoiceCallSummaries } from "./voice-mode/voice-call-summary-store";
import { useTenantMeetingCompanionRecaps } from "@/features/voice-companion/meeting-companion-recap-store";
import { ReplyTelemetryPersistedBaselineSync } from "./reply-telemetry-lingerx/reply-telemetry-persisted-sync";
import { withDirectRoomWireBody } from "./direct-room-message";
import type { MessageComposition } from "./message-composer";
import type {
  ReadingFollowIntent,
  ScrollToMessageResult,
} from "./use-room-timeline-scroll";
import { TruncationContinueRoomBridge } from "./truncation-continue-lingerx/truncation-continue-bridge";

const LazyVoiceCallSummaryCard = lazy(async () => ({
  default: (await import("./voice-mode/voice-call-summary-card"))
    .VoiceCallSummaryCard,
}));

const LazyMeetingCompanionRecapCard = lazy(async () => ({
  default: (
    await import("@/features/voice-companion/meeting-companion-recap-card")
  ).MeetingCompanionRecapCard,
}));

const LazyDirectRoomWorkItemInspector = lazy(async () => ({
  default: (await import("./direct-room-work-item-inspector"))
    .DirectRoomWorkItemInspector,
}));

const LazyTaskConversationDialog = lazy(async () => ({
  default: (await import("../task-sidebar/adapters/task-conversation-dialog"))
    .TaskConversationDialog,
}));

const LazyDirectRoomWorkItemsEmptyState = lazy(async () => ({
  default: (await import("./direct-room-work-items-empty-state"))
    .DirectRoomWorkItemsEmptyState,
}));

const RoomActionReceiptCollector = lazy(async () => ({
  default: (await import("./action-receipt/room-action-receipt-collector"))
    .RoomActionReceiptCollector,
}));

const ReplyTelemetryCollector = lazy(async () => ({
  default: (await import("./reply-telemetry-lingerx/reply-telemetry-collector"))
    .ReplyTelemetryCollector,
}));

const LazySkillReferenceModal = lazy(
  () => import("@/features/skills/skill-reference-modal"),
);

const LazyChatHistoryRail = lazy(async () => ({
  default: (await import("./history-rail-lingerx/chat-history-rail"))
    .ChatHistoryRail,
}));

const HISTORY_RAIL_THRESHOLD = 3;

/** Isolates lazy chunk load failures so chat timeline never crashes offline. */
class HistoryRailErrorBoundary extends Component<
  { readonly children: ReactNode; readonly onFail?: () => void },
  { readonly failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  override componentDidCatch() {
    this.props.onFail?.();
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function ResilientHistoryRail({
  children,
  roomId,
}: {
  readonly children: ReactNode;
  readonly roomId: string;
}) {
  const [retryEpoch, setRetryEpoch] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!failed) return;
    const onOnline = () => {
      setFailed(false);
      setRetryEpoch((n) => n + 1);
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [failed]);

  return (
    <HistoryRailErrorBoundary
      key={`${roomId}:${retryEpoch}`}
      onFail={() => setFailed(true)}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </HistoryRailErrorBoundary>
  );
}

function hasEnoughHistoryRailPrompts(
  messages: readonly TeamHubMessage[],
): boolean {
  let count = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (
      message &&
      !message.card_context_message_id &&
      message.message_kind !== "agent_runtime" &&
      message.message_kind !== "room_notice" &&
      !message.card &&
      message.author?.kind === "human"
    ) {
      count += 1;
      if (count >= HISTORY_RAIL_THRESHOLD) return true;
    }
  }
  return false;
}

interface RoomChatTimelineSectionProps {
  canStart: boolean;
  actions: RoomChatTimelineActions;
  data: RoomChatData;
  showHelperIntro: boolean;
  state: RoomChatConversationState;
}

/** The scrolling Room timeline, including a linked Message outside it. */
export function RoomChatTimelineSection({
  canStart,
  actions,
  data,
  showHelperIntro,
  state,
}: RoomChatTimelineSectionProps) {
  const translation = useTranslation();
  const { t } = translation;
  const interfaceMode = useInterfaceMode();
  const {
    onForkToSideChat,
    onSaveHelperSnippet,
    openPanelTab,
    parentGroupRoomName,
  } = useRoomOutletContext();
  const {
    actorItems,
    client,
    linkedInTimeline,
    linkedMessage,
    linkedMessageId,
    members,
    messages,
    navigate,
    navigation,
    room,
    setCreateIssueMessage,
    setForwardMessage,
    tenantId,
  } = data;
  const {
    agentComputerByActorId,
    agentStreaming,
    backgroundTasks,
    conversation,
    currentActorId,
    delivery,
    directRoomWorkItems,
    dock,
    documentMetadata,
    documentTitles,
    interactions,
    loadingDocumentIds,
    linkedPresentedMessage,
    memberMentionOptions,
    memoryRevisions,
    mentionOptions,
    onboarding,
    presentedMessages,
    readBoundary,
    settledLiveReplyMessageIds,
    timeline,
    voiceLiveDraft,
    voiceLiveReplies,
  } = state;
  const isChannelRoom = Boolean(room.channel);
  const [asOf, setAsOf] = useState<string>();
  const [railSpotlight, setRailSpotlight] = useState<{
    readonly linkedKey: string;
    readonly messageId: string;
    readonly nonce: number;
    readonly roomId: string;
  } | null>(null);
  const currentLinkedKey = `${linkedMessageId ?? ""}:${navigation.linkedJumpNonce ?? ""}`;
  const activeRailSpotlight =
    railSpotlight &&
    railSpotlight.roomId === room.id &&
    railSpotlight.linkedKey === currentLinkedKey
      ? railSpotlight
      : null;
  const [workItemInspection, setWorkItemInspection] = useState<{
    item: TeamHubWorkItem;
    roomId: string;
  } | null>(null);
  const inspectedWorkItem =
    workItemInspection?.roomId === room.id ? workItemInspection.item : null;
  const inspectWorkItem = (item: TeamHubWorkItem) =>
    setWorkItemInspection({ item, roomId: room.id });
  const [skillInspection, setSkillInspection] = useState<{
    readonly roomId: string;
    readonly skill: MessageSkillReference;
  } | null>(null);
  const inspectedSkill =
    skillInspection?.roomId === room.id ? skillInspection.skill : null;
  const onOpenSkill = useCallback(
    (skill: MessageSkillReference) =>
      setSkillInspection({ roomId: room.id, skill }),
    [room.id],
  );
  const [taskInspection, setTaskInspection] = useState<{
    roomId: string;
    task: TenantRunningTask;
  } | null>(null);
  const inspectedTask =
    taskInspection?.roomId === room.id ? taskInspection.task : null;
  const onInspectTask = useCallback(
    (task: TenantRunningTask) => setTaskInspection({ roomId: room.id, task }),
    [room.id],
  );
  const onNavigateWebSearch = useCallback(
    () =>
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/apps?category=web-search`,
      ),
    [navigate, tenantId],
  );
  const earlierEnd = earlierConversationEnd(presentedMessages, asOf);
  const visibleMessages = useMemo(
    () =>
      asOf === undefined
        ? presentedMessages
        : presentedMessages.filter((message) => message.created_at <= asOf),
    [asOf, presentedMessages],
  );
  const beganAt =
    asOf === undefined
      ? undefined
      : conversationBeganAt(presentedMessages, asOf);
  // Sending belongs to the live room, so a message on its way brings it back.
  useEffect(() => {
    if (conversation.pendingMessages.length > 0) setAsOf(undefined);
  }, [conversation.pendingMessages.length]);
  // Explicit source jumps must reveal the full timeline rather than hiding
  // newer messages behind an earlier-conversation rewind window.
  useEffect(() => {
    if (linkedMessageId) setAsOf(undefined);
  }, [linkedMessageId, navigation.linkedJumpNonce]);
  const unreadDivider = useMemo(
    () =>
      readBoundary
        ? findUnreadDividerIndex(
            timelineMessages(visibleMessages),
            readBoundary.readThroughRoomSeq,
          )
        : ({ kind: "none" } as const),
    [readBoundary, visibleMessages],
  );
  const unreadDividerIndex =
    unreadDivider.kind === "none"
      ? undefined
      : unreadDivider.kind === "beyond-page"
        ? 0
        : unreadDivider.index;
  const terminalNotice =
    room.participation === "left"
      ? t(chatMessages.leftRoom)
      : actions.directPeerState.deleted && !room.direct_peer_archived
        ? t(composerMessages.agentDeleted)
        : undefined;
  const directAgentPeer =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : undefined;
  const hasVisibleConversation = Boolean(
    visibleMessages.length ||
    conversation.pendingMessages.length ||
    voiceLiveDraft ||
    voiceLiveReplies.length ||
    terminalNotice,
  );
  const showDirectEmptyWorkItems = Boolean(
    directAgentPeer &&
    !hasVisibleConversation &&
    (directRoomWorkItems.active.length > 0 ||
      directRoomWorkItems.recentlyCompleted.length > 0),
  );
  const mentionableActorIds = useMemo(
    () => new Set(mentionOptions.map((actor) => actor.id)),
    [mentionOptions],
  );
  const memberActorIds = useMemo(
    () => new Set(members.items.map((member) => member.actor.id)),
    [members.items],
  );
  const selectedContextMessageIds = useMemo(
    () =>
      new Set(
        interactions.selectedContextMessages.map((message) => message.id),
      ),
    [interactions.selectedContextMessages],
  );
  const onOpenAgentActivity = useCallback(
    (actorId: string, runStatusId?: string, runId?: string) => {
      const actor = actorItems.find((candidate) => candidate.id === actorId);
      if (actor) {
        if (runStatusId) navigation.openLiveActivity(actor, runStatusId, runId);
        else navigation.openAgentActivity(actor);
      }
    },
    [actorItems, navigation],
  );
  const handleOpenSkillAgentDrawer = useCallback(
    (targetActorId?: string) => {
      const targetAgent =
        (targetActorId
          ? actorItems.find(
              (candidate) =>
                candidate.id === targetActorId && candidate.kind === "agent",
            )
          : undefined) ??
        directAgentPeer ??
        (() => {
          const roomAgents = members.items
            .map((member) => member.actor)
            .filter((actor) => actor.kind === "agent");
          return roomAgents.length === 1 ? roomAgents[0] : undefined;
        })();
      if (targetAgent && openPanelTab !== noopOpenPanelTab) {
        navigation.openAgentInfo(targetAgent, "skills");
        return;
      }
      const query = inspectedSkill?.skillId
        ? `?tab=library&skill=${encodeURIComponent(inspectedSkill.skillId)}`
        : "";
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/settings/skills${query}`,
      );
    },
    [
      actorItems,
      directAgentPeer,
      inspectedSkill?.skillId,
      members.items,
      navigate,
      navigation,
      openPanelTab,
      tenantId,
    ],
  );
  const onEarlierConversation = useMemo(
    () =>
      asOf === undefined && earlierEnd !== undefined
        ? () => setAsOf(earlierEnd)
        : undefined,
    [asOf, earlierEnd],
  );
  const {
    isAutoFollowingBottom,
    isProgrammaticNavActive,
    recordTimelineScroll,
    scrollToLatest,
    scrollToMessageId,
    scrollToPosition,
  } = timeline;
  const showUnreadJump = shouldShowRoomUnreadJump({
    awayFromLatest: timeline.awayFromLatest,
    dividerVisible: timeline.unreadDividerVisible,
    hasUnreadDivider: unreadDividerIndex !== undefined,
    initialScrollReady: timeline.initialScrollReady,
  });
  const { loadOlderNearTop } = actions;
  const onJumpToLatest = useCallback(() => {
    setAsOf(undefined);
    scrollToLatest();
  }, [scrollToLatest]);
  const onJumpToHistoryPrompt = useCallback(
    (messageId: string): ScrollToMessageResult => {
      setAsOf(undefined);
      const result = scrollToMessageId(messageId);
      if (result.jumped && result.moved) {
        setRailSpotlight((current) => ({
          linkedKey: currentLinkedKey,
          messageId,
          nonce: (current?.nonce ?? 0) + 1,
          roomId: room.id,
        }));
      }
      return result;
    },
    [currentLinkedKey, room.id, scrollToMessageId],
  );
  const onReturnFromHistoryPrompt = useCallback(
    (anchor: {
      readonly anchorMessageId: string | null;
      readonly anchorOffset: number | null;
      readonly followIntent: ReadingFollowIntent;
      readonly originScrollTop: number;
      readonly wasAtBottom: boolean;
    }) => {
      scrollToPosition(anchor);
    },
    [scrollToPosition],
  );
  const showHistoryRail = useMemo(
    () => hasEnoughHistoryRailPrompts(visibleMessages),
    [visibleMessages],
  );
  const { composerRef, holdReply } = interactions;
  const { cancelMessage, sendMessage: deliverMessage } = delivery;
  // Route one-click Continue directly through delivery.sendMessage so it
  // awaits server commit with its deterministic Idempotency-Key and NEVER
  // clears or mutates the user's composer draft, attachments, or reply quote.
  const sendContinueMessage = useCallback(
    async (value: MessageComposition) => {
      setAsOf(undefined);
      const outcome = await deliverMessage({
        ...withDirectRoomWireBody(value, room.direct_peer),
        contextMessages: value.contextMessages ?? [],
      });
      if (!outcome.ok) throw outcome.error;
      scrollToLatest();
    },
    [deliverMessage, room.direct_peer, scrollToLatest],
  );
  const onQuickFollowUp = useCallback(
    (prompt: string) => {
      composerRef.current?.restoreDraft({
        body: prompt,
        mentions: [],
      });
      composerRef.current?.focus();
    },
    [composerRef],
  );
  const onSelectStarterPrompt = useCallback(
    (prompt: string) => {
      composerRef.current?.restoreDraft({
        body: prompt,
        mentions: [],
      });
    },
    [composerRef],
  );
  const emptyStateMembers = useMemo(
    () =>
      members.items
        .map((member) => member.actor)
        .filter((actor) => actor.id !== currentActorId),
    [currentActorId, members.items],
  );
  const isGroupEmptyState =
    room.kind === "room" &&
    !room.channel &&
    !room.parent_room_id &&
    !showHelperIntro;
  const emptyStateGroupName = isGroupEmptyState
    ? (parentGroupRoomName ?? room.name)
    : undefined;
  const emptyStateGroupAgents = useMemo(
    () =>
      isGroupEmptyState
        ? memberMentionOptions.filter((actor) => actor.kind === "agent")
        : [],
    [isGroupEmptyState, memberMentionOptions],
  );
  const onInsertEmptyStateMention = useCallback(
    (actor: TeamHubActorRef) => {
      composerRef.current?.insertMention(actor);
    },
    [composerRef],
  );
  const onInsertEmptyStateEveryoneMention = useCallback(() => {
    composerRef.current?.insertEveryoneMention();
  }, [composerRef]);
  const onRestoreToDraft = useCallback(
    async (clientId: string) => {
      const pending = conversation.pendingMessages.find(
        (item) => item.clientId === clientId,
      );
      if (!pending || !composerRef.current) return;
      composerRef.current.restoreDraft({
        body: pending.body,
        mentions: pending.mentions,
        mentionTokens: pending.mentionTokens,
      });
      if (pending.contextMessages.length) {
        holdReply(pending.contextMessages[0]!);
      }
      await cancelMessage(clientId);
    },
    [cancelMessage, composerRef, conversation.pendingMessages, holdReply],
  );
  const viewportOnScroll = useCallback(
    (event: Parameters<NonNullable<ComponentProps<"div">["onScroll"]>>[0]) => {
      const userScrolled = recordTimelineScroll(event.currentTarget);
      if (userScrolled && !(linkedMessageId && !linkedInTimeline)) {
        loadOlderNearTop(event.currentTarget);
      }
    },
    [linkedInTimeline, linkedMessageId, loadOlderNearTop, recordTimelineScroll],
  );
  const {
    data: linkedMessageData,
    isError: linkedMessageIsError,
    refetch: refetchLinkedMessage,
  } = linkedMessage;
  const linkedSource = useMemo(() => {
    if (!linkedMessageId || linkedInTimeline) return undefined;
    if (linkedMessageIsError) {
      return {
        kind: "error" as const,
        retry: () => void refetchLinkedMessage(),
      };
    }
    if (linkedMessageData && linkedPresentedMessage) {
      return {
        kind: "ready" as const,
        message: linkedPresentedMessage,
      };
    }
    return { kind: "loading" as const };
  }, [
    linkedInTimeline,
    linkedMessageData,
    linkedMessageId,
    linkedMessageIsError,
    linkedPresentedMessage,
    refetchLinkedMessage,
  ]);
  const allMeetingRecaps = useTenantMeetingCompanionRecaps(tenantId);
  const roomMeetingRecaps =
    interfaceMode?.anotherMeRoomId === room.id ? allMeetingRecaps : [];
  const handleSaveToHelper = useCallback(
    (message: TeamHubMessage) => {
      if (!onSaveHelperSnippet) return;
      const text = message.raw_message?.trim();
      if (!text) return;
      const author =
        actions.actorDisplayNames[message.author.id] ??
        message.author.display_name;
      onSaveHelperSnippet({
        content: text,
        initialTopic: text.slice(0, 36).trim(),
        sourceLabel: author || room.name,
        sourceMessageId: message.id,
        sourceRoomId: message.room_id,
      });
    },
    [actions.actorDisplayNames, onSaveHelperSnippet, room.name],
  );
  const onSaveToHelper = onSaveHelperSnippet ? handleSaveToHelper : undefined;
  const voiceCallSummaries = useRoomVoiceCallSummaries(tenantId, room.id);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {asOf !== undefined ? (
        <EarlierConversationBar
          beganAt={
            beganAt ? formatMessageTime(beganAt, translation) : undefined
          }
          canGoEarlier={earlierEnd !== undefined}
          onEarlier={() => {
            if (earlierEnd) setAsOf(earlierEnd);
          }}
          onNow={() => setAsOf(undefined)}
          rewound
        />
      ) : null}
      <MessageSkillOpenProvider onOpenSkill={onOpenSkill}>
        <RoomTimelineViewport
          agentComputerByActorId={agentComputerByActorId}
          agentRuntimeUpdatedAtByActorId={dock.agentRuntimeUpdatedAtByActorId}
          agentWorking={conversation.streamingRunStatuses.some(isRunWorking)}
          awayFromLatest={asOf !== undefined || timeline.awayFromLatest}
          emptyState={
            showDirectEmptyWorkItems && directAgentPeer ? (
              <Suspense fallback={null}>
                <LazyDirectRoomWorkItemsEmptyState
                  activeItems={directRoomWorkItems.active}
                  onInspect={inspectWorkItem}
                  peer={directAgentPeer}
                  recentlyCompletedItems={directRoomWorkItems.recentlyCompleted}
                />
              </Suspense>
            ) : (
              <MessageTimelineEmptyState
                groupName={emptyStateGroupName}
                helper={
                  showHelperIntro ? actions.directAgentRegistration : undefined
                }
                members={emptyStateMembers}
                mentionAgents={emptyStateGroupAgents}
                onInsertEveryoneMention={
                  isGroupEmptyState && canStart
                    ? onInsertEmptyStateEveryoneMention
                    : undefined
                }
                onInsertMention={
                  isGroupEmptyState && canStart
                    ? onInsertEmptyStateMention
                    : undefined
                }
                onSelectStarterPrompt={
                  canStart ? onSelectStarterPrompt : undefined
                }
              />
            )
          }
          onEarlierConversation={onEarlierConversation}
          onJumpToLatest={onJumpToLatest}
          actorDisplayNames={actions.actorDisplayNames}
          backgroundTasks={backgroundTasks}
          canLoadOlder={messages.hasNextPage}
          currentActorId={currentActorId}
          directAgentPeer={directAgentPeer}
          directPeerId={
            room.kind === "direct" ? room.direct_peer?.id : undefined
          }
          documentTitles={documentTitles}
          documentMetadata={documentMetadata}
          loadingDocumentIds={loadingDocumentIds}
          initialScrollReady={timeline.initialScrollReady}
          loadingOlder={messages.isFetchingNextPage}
          linkedSource={linkedSource}
          memoryRevisions={memoryRevisions}
          messages={visibleMessages}
          messagesArriving={onboarding.messagesHeld}
          settledLiveReplyMessageIds={settledLiveReplyMessageIds}
          voiceLiveDraft={voiceLiveDraft ?? undefined}
          voiceLiveReplies={voiceLiveReplies}
          redeliverRoomRun={dock.redeliverRoomRun}
          resumeRoomRun={dock.resumeRoomRun}
          runStatuses={conversation.streamingRunStatuses}
          runtimePresentationEventsByRunStatusId={
            agentStreaming.runtimePresentationEventsByRunStatusId
          }
          scopeKey={dock.scopeKey}
          terminalNotice={terminalNotice}
          waitingDecisionSince={dock.waitingDecisionSince}
          mentionableActorIds={isChannelRoom ? undefined : mentionableActorIds}
          memberActorIds={memberActorIds}
          onCancel={delivery.cancelMessage}
          onCardDecision={actions.timelineActions.onCardDecision}
          onCloseLinkedSource={navigation.closeLinkedMessage}
          onToggleReaction={
            isChannelRoom ? undefined : conversation.toggleReaction
          }
          onTogglePin={conversation.togglePin}
          pinnedMessageIds={conversation.pinnedMessageIds}
          actorKinds={actions.actorKinds}
          onCreateIssueMessage={setCreateIssueMessage}
          onForkToSideChat={onForkToSideChat}
          onForwardMessage={setForwardMessage}
          onSaveToHelper={onSaveToHelper}
          onMentionAuthor={
            isChannelRoom ? undefined : interactions.mentionAuthor
          }
          onOpenMessageFile={navigation.openMessageFile}
          onOpenArtifact={navigation.previewArtifact}
          onOpenProfile={actions.openActorProfile}
          onOpenAgentActivity={onOpenAgentActivity}
          onOpenAgentMemory={navigation.openAgentMemory}
          onInspectTask={onInspectTask}
          onInspectWorkItem={inspectWorkItem}
          onNavigateWebSearch={onNavigateWebSearch}
          onOpenDirectChat={actions.openDirectChat}
          onOpenUrl={actions.timelineActions.onOpenUrl}
          onOpenThread={isChannelRoom ? undefined : navigation.openThread}
          onReply={isChannelRoom ? undefined : interactions.replyToMessage}
          onQuickFollowUp={isChannelRoom ? undefined : onQuickFollowUp}
          onReplyWithQuote={
            // A structured reply already stages the same Message as context, so
            // the quote action steps aside rather than stacking a second strip.
            isChannelRoom || interactions.selectedContextMessages.length
              ? undefined
              : interactions.stageQuoteReply
          }
          onRestoreToDraft={onRestoreToDraft}
          onRetry={delivery.retryMessage}
          pendingMessages={conversation.pendingMessages}
          presentations={actions.resolvedPresentations}
          selectedContextMessageIds={selectedContextMessageIds}
          tenantId={tenantId}
          workspaceAgentIds={actions.workspaceAgentIds}
          focusedMessageId={
            activeRailSpotlight
              ? activeRailSpotlight.messageId
              : linkedInTimeline
                ? linkedMessageId
                : undefined
          }
          focusedMessageHighlight={
            activeRailSpotlight
              ? undefined
              : linkedInTimeline
                ? navigation.linkedMessageHighlight
                : undefined
          }
          focusedMessageNonce={
            activeRailSpotlight
              ? activeRailSpotlight.nonce
              : navigation.linkedJumpNonce
          }
          linkedSourceHighlight={
            !linkedInTimeline ? navigation.linkedMessageHighlight : undefined
          }
          linkedSourceNonce={navigation.linkedJumpNonce}
          historyRail={
            showHistoryRail ? (
              <ResilientHistoryRail roomId={room.id}>
                <LazyChatHistoryRail
                  awayFromLatest={asOf !== undefined || timeline.awayFromLatest}
                  documentMetadata={documentMetadata}
                  isAutoFollowingBottom={isAutoFollowingBottom}
                  isProgrammaticNavActive={isProgrammaticNavActive}
                  messages={visibleMessages}
                  onJumpToMessage={onJumpToHistoryPrompt}
                  onReturnToPosition={onReturnFromHistoryPrompt}
                  presentations={actions.resolvedPresentations}
                  roomId={room.id}
                  showUnreadJump={showUnreadJump}
                  timelineElement={timeline.timelineElement}
                />
              </ResilientHistoryRail>
            ) : null
          }
          onJumpToUnread={timeline.jumpToUnreadDivider}
          showUnreadJump={showUnreadJump}
          unreadDividerIndex={unreadDividerIndex}
          unreadDividerRef={timeline.unreadDividerRef}
          viewportOnScroll={viewportOnScroll}
          viewportRef={timeline.timelineRef}
          voiceCallSummaries={voiceCallSummaries}
          meetingCompanionRecaps={roomMeetingRecaps}
        />
      </MessageSkillOpenProvider>
      {inspectedSkill ? (
        <Suspense fallback={null}>
          <LazySkillReferenceModal
            onClose={() => setSkillInspection(null)}
            onOpenAgentSkills={handleOpenSkillAgentDrawer}
            skill={inspectedSkill}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {inspectedWorkItem ? (
        <Suspense fallback={null}>
          <LazyDirectRoomWorkItemInspector
            currentActorId={currentActorId}
            item={inspectedWorkItem}
            onClose={() => setWorkItemInspection(null)}
            roomId={room.id}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {inspectedTask ? (
        <Suspense fallback={null}>
          <LazyTaskConversationDialog
            onClose={() => setTaskInspection(null)}
            originRoomId={inspectedTask.origin_room_id || room.id}
            taskId={inspectedTask.task_id}
            tenantId={tenantId}
            title={inspectedTask.title}
          />
        </Suspense>
      ) : null}
      <ReplyTelemetryPersistedBaselineSync
        messages={presentedMessages}
        roomId={room.id}
      />
      <TruncationContinueRoomBridge
        actorDisplayNames={actions.actorDisplayNames}
        directPeerState={actions.directPeerState}
        members={members.items}
        mentionOptions={mentionOptions}
        messages={presentedMessages}
        pendingMessages={conversation.pendingMessages}
        room={room}
        runStatuses={agentStreaming.runStatuses}
        sendMessage={sendContinueMessage}
      />
      {agentStreaming.runStatuses.length > 0 ? (
        <Suspense fallback={null}>
          <RoomActionReceiptCollector
            client={client}
            messages={presentedMessages}
            roomId={room.id}
            runStatuses={agentStreaming.runStatuses}
            runtimePresentationEventsByRunStatusId={
              agentStreaming.runtimePresentationEventsByRunStatusId
            }
            tenantId={tenantId}
          />
          <ReplyTelemetryCollector
            messages={presentedMessages}
            roomId={room.id}
            runStatuses={agentStreaming.runStatuses}
            runtimePresentationEventsByRunStatusId={
              agentStreaming.runtimePresentationEventsByRunStatusId
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}

type RoomTimelineViewportProps = ComponentProps<typeof MessageTimeline> & {
  agentWorking: boolean;
  awayFromLatest: boolean;
  historyRail?: ReactNode;
  initialScrollReady: boolean;
  onJumpToLatest: () => void;
  onJumpToUnread: () => void;
  showUnreadJump: boolean;
  viewportOnScroll: NonNullable<ComponentProps<"div">["onScroll"]>;
  viewportRef: ComponentProps<"div">["ref"];
  voiceCallSummaries: ReturnType<typeof useRoomVoiceCallSummaries>;
  meetingCompanionRecaps: ReturnType<typeof useTenantMeetingCompanionRecaps>;
};

function RoomTimelineViewport({
  agentWorking,
  awayFromLatest,
  historyRail,
  initialScrollReady,
  onJumpToLatest,
  onJumpToUnread,
  showUnreadJump,
  viewportOnScroll,
  viewportRef,
  voiceCallSummaries,
  meetingCompanionRecaps,
  ...timelineProps
}: RoomTimelineViewportProps) {
  const t = useT();
  const agreed = useMemo(() => {
    const memberIds = timelineProps.memberActorIds;
    const actorKinds = timelineProps.actorKinds;
    if (!memberIds || !actorKinds) return;
    const humanIds = [...memberIds].filter((id) => actorKinds[id] === "human");
    return roomAgreedMessage(timelineProps.messages, humanIds);
  }, [
    timelineProps.actorKinds,
    timelineProps.memberActorIds,
    timelineProps.messages,
  ]);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {agreed ? <RoomAgreedLine message={agreed} /> : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          aria-label={t(chatMessages.roomTimeline)}
          data-voice-scroll="main"
          className={`room-timeline workspace-scrollbar flex min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-scroll [overflow-anchor:none] ${
            initialScrollReady ? "" : "invisible"
          }`}
          data-initial-scroll-ready={initialScrollReady}
          onScroll={viewportOnScroll}
          ref={viewportRef}
        >
          <MessageTimeline {...timelineProps} />
          {voiceCallSummaries.length > 0 ? (
            <div
              className="px-4 pb-3 md:px-6"
              data-testid="voice-call-summaries"
            >
              <Suspense fallback={null}>
                {voiceCallSummaries.map((summary) => (
                  <LazyVoiceCallSummaryCard
                    key={summary.callId}
                    onFollowUp={timelineProps.onQuickFollowUp}
                    summary={summary}
                  />
                ))}
              </Suspense>
            </div>
          ) : null}
          {meetingCompanionRecaps.length > 0 ? (
            <div
              className="px-4 pb-3 md:px-6"
              data-testid="meeting-companion-recaps"
            >
              <Suspense fallback={null}>
                {meetingCompanionRecaps.map((recap) => (
                  <LazyMeetingCompanionRecapCard
                    key={recap.recapId}
                    onFollowUp={timelineProps.onQuickFollowUp}
                    recap={recap}
                  />
                ))}
              </Suspense>
            </div>
          ) : null}
        </div>
        {historyRail}
        {showUnreadJump ? (
          <RoomUnreadJump
            aboveLatest={awayFromLatest}
            onJump={onJumpToUnread}
          />
        ) : null}
        {awayFromLatest ? (
          <JumpToLatestButton
            agentWorking={agentWorking}
            onClick={onJumpToLatest}
          />
        ) : null}
      </div>
      <div className="shrink-0 empty:hidden" data-history-rail-return-slot="" />
    </div>
  );
}
