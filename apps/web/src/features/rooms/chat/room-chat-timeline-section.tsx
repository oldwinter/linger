import {
  type ComponentProps,
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { isRunWorking } from "@/features/teamhub/run-status";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import type { TenantRunningTask } from "../use-room-activity";
import { useT, useTranslation } from "@/i18n/use-translation";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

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
import { notifyRoomComposePresence } from "../use-room-presence";
import {
  MessageSkillOpenProvider,
  type MessageSkillReference,
} from "./message-markdown";
import { MessageTimeline } from "./message-timeline";
import { createLocalModelMetricsResolver } from "./local-model-message-metrics";
import { MessageTimelineEmptyState } from "./message-timeline-placeholders";
import { roomAgreedMessage } from "./room-agreed";
import { RoomAgreedLine } from "./room-agreed-line";
import { directPeerCanCompose } from "./room-composer-dock";
import { RoomUnreadJump, shouldShowRoomUnreadJump } from "./room-unread-jump";
import { findUnreadDividerIndex } from "./unread-divider";
import type { RoomChatData } from "./use-room-chat-data";
import type { RoomChatConversationState } from "./use-room-chat-conversation-state";
import type { RoomChatTimelineActions } from "./use-room-chat-timeline-actions";
import { useRoomVoiceCallSummaries } from "./voice-mode/voice-call-summary-store";
import { useTenantMeetingCompanionRecaps } from "@/features/voice-companion/meeting-companion-recap-store";
import { ReplyTelemetryPersistedBaselineSync } from "./reply-telemetry-lingerx/reply-telemetry-persisted-sync";
import { useRoomLiveTruncatedMessageIds } from "./reply-telemetry-lingerx/reply-telemetry-store";
import { withDirectRoomWireBody } from "./direct-room-message";
import type { MessageComposition } from "./message-composer";
import { readRoomComposerDraft, writeRoomComposerDraft } from "../room-drafts";
import type { ChatHistoryRailProps } from "./history-rail-lingerx/chat-history-rail";

const LazyTruncationContinueRoomBridge = lazy(async () => ({
  default: (
    await import("./truncation-continue-lingerx/truncation-continue-bridge")
  ).TruncationContinueRoomBridge,
}));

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

type HistoryRailComponent = ComponentType<ChatHistoryRailProps>;
type HistoryRailLoader = () => Promise<{
  readonly ChatHistoryRail: HistoryRailComponent;
}>;
const loadDefaultHistoryRail: HistoryRailLoader = () =>
  import("./history-rail-lingerx/chat-history-rail");

/** Loads ChatHistoryRail lazily without poisoning retries or reloading on vite:preloadError. */
export function DeferredChatHistoryRail({
  loader = loadDefaultHistoryRail,
  ...props
}: ChatHistoryRailProps & { readonly loader?: HistoryRailLoader }) {
  const [Rail, setRail] = useState<HistoryRailComponent | null>(null);

  useEffect(() => {
    if (Rail) return;
    let active = true;
    const load = () => {
      void withLocalPreloadRetry(loader)
        .then((mod) => {
          if (active) setRail(() => mod.ChatHistoryRail);
        })
        .catch(() => undefined);
    };
    load();
    window.addEventListener("online", load);
    return () => {
      active = false;
      window.removeEventListener("online", load);
    };
  }, [Rail, loader]);

  return Rail ? <Rail {...props} /> : null;
}

const HISTORY_RAIL_THRESHOLD = 8;
const MOBILE_HISTORY_RAIL_QUERY = "(max-width: 767px)";

function readIsNarrowMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(MOBILE_HISTORY_RAIL_QUERY).matches;
  }
  return window.innerWidth < 768;
}

function subscribeNarrowMobileViewport(onStoreChange: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return () => undefined;
  }
  const media = window.matchMedia(MOBILE_HISTORY_RAIL_QUERY);
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onStoreChange);
    return () => media.removeEventListener("change", onStoreChange);
  }
  return () => undefined;
}

function useIsNarrowMobileViewport(): boolean {
  return useSyncExternalStore(
    subscribeNarrowMobileViewport,
    readIsNarrowMobileViewport,
    () => false,
  );
}

function findLatestAgentMessageId(
  messages: readonly TeamHubMessage[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (
      message &&
      message.author?.kind === "agent" &&
      !message.card &&
      !message.card_context_message_id &&
      message.message_kind !== "agent_runtime" &&
      message.message_kind !== "room_notice"
    ) {
      return message.id;
    }
  }
  return null;
}

function hasEnoughHistoryRailPrompts(
  messages: readonly TeamHubMessage[],
): boolean {
  let count = 0;
  for (const message of messages) {
    if (
      message &&
      !message.card_context_message_id &&
      !message.card &&
      message.message_kind !== "agent_runtime" &&
      message.message_kind !== "room_notice" &&
      message.author?.kind === "human" &&
      ++count >= HISTORY_RAIL_THRESHOLD
    ) {
      return true;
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

/**
 * Whether interacting with a pending question card in this Room may send a
 * best-effort compose-intent presence hint.
 */
export function canNotifyRoomCardComposeIntent(input: {
  readonly participation?: string;
  readonly channel?: string | null;
  readonly direct: boolean;
  readonly directPeerDeleted: boolean;
  readonly directPeerOffline?: boolean;
  readonly directPeerBlockedPlugin?: boolean;
  readonly runStatuses: readonly TeamHubRunStatus[];
}): boolean {
  return (
    input.participation !== "left" &&
    !input.channel &&
    !(
      input.direct &&
      (input.directPeerDeleted ||
        input.directPeerOffline ||
        input.directPeerBlockedPlugin)
    ) &&
    !input.runStatuses.some(isRunWorking)
  );
}

/** The scrolling Room timeline, including a linked Message outside it. */
export function RoomChatTimelineSection({
  canStart: startersAvailable,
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
    agentDirectory,
    localComputers,
    agentStreaming,
    backgroundTasks,
    conversation,
    currentActorId,
    delivery,
    draftScope,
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
  const liveTruncatedMessageIdsKey = useRoomLiveTruncatedMessageIds(room.id);
  const hasTruncatedReply = useMemo(
    () =>
      liveTruncatedMessageIdsKey.length > 0 ||
      presentedMessages.some(
        (message) => message.reply_telemetry?.truncated_reason === "max_tokens",
      ),
    [liveTruncatedMessageIdsKey, presentedMessages],
  );
  const isChannelRoom = Boolean(room.channel);
  // Match the composer and its dock, even before the lazy composer mounts.
  const canCompose =
    !isChannelRoom &&
    !room.archived_at &&
    !room.direct_peer_archived &&
    room.participation !== "left" &&
    directPeerCanCompose(actions.directPeerState);
  const canStart = canCompose && startersAvailable;
  const [asOf, setAsOf] = useState<string>();
  const [latestJumpNonce, setLatestJumpNonce] = useState(0);
  const [railSpotlight, setRailSpotlight] = useState<{
    readonly id: string;
    readonly key: string;
    readonly n: number;
  } | null>(null);
  const spotlightKey = `${room.id}:${linkedMessageId ?? ""}:${navigation.linkedJumpNonce ?? ""}`;
  const activeRailSpotlight =
    railSpotlight?.key === spotlightKey ? railSpotlight : null;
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
  const peer = actions.directAgentRegistration;
  const placement = peer?.runtime.placement;
  const authorizationComputer =
    room.kind === "direct" &&
    !isChannelRoom &&
    room.participation !== "left" &&
    !actions.directPeerState.deleted &&
    currentActorId &&
    peer?.created_by.id === currentActorId &&
    room.direct_peer?.id === peer.actor.id &&
    placement?.type === "local"
      ? localComputers.find(
          (computer) =>
            computer.computer_id === placement.computer_id &&
            computer.status === "online",
        )
      : undefined;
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
  const canNotifyCardComposeIntent = canNotifyRoomCardComposeIntent({
    channel: room.channel,
    direct: room.kind === "direct",
    directPeerBlockedPlugin: Boolean(actions.directPeerState.blockedPlugin),
    directPeerDeleted: actions.directPeerState.deleted,
    directPeerOffline:
      actions.directPeerState.runtimeIssue?.connection_status === "offline",
    participation: room.participation,
    runStatuses: agentStreaming.runStatuses,
  });
  const onCardComposeIntent = useCallback(() => {
    if (!canNotifyCardComposeIntent || document.visibilityState === "hidden") {
      return;
    }
    notifyRoomComposePresence(client, room.id);
  }, [canNotifyCardComposeIntent, client, room.id]);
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
  const { recordTimelineScroll, scrollToLatest } = timeline;
  const showUnreadJump = shouldShowRoomUnreadJump({
    awayFromLatest: timeline.awayFromLatest,
    dividerVisible: timeline.unreadDividerVisible,
    hasUnreadDivider: unreadDividerIndex !== undefined,
    initialScrollReady: timeline.initialScrollReady,
  });
  const { loadOlderNearTop } = actions;
  const onJumpToLatest = useCallback(() => {
    setAsOf(undefined);
    setLatestJumpNonce((n) => n + 1);
    scrollToLatest();
  }, [scrollToLatest]);
  const onRailSpotlightMessage = useCallback(
    (id: string) => {
      setAsOf(undefined);
      setRailSpotlight((cur) => ({
        id,
        key: spotlightKey,
        n: (cur?.n ?? 0) + 1,
      }));
    },
    [spotlightKey],
  );
  const isNarrowMobileViewport = useIsNarrowMobileViewport();
  const suppressMobileHistoryRail =
    Boolean(interfaceMode?.simple) && isNarrowMobileViewport;
  const showHistoryRail = useMemo(
    () =>
      !suppressMobileHistoryRail &&
      hasEnoughHistoryRailPrompts(visibleMessages),
    [suppressMobileHistoryRail, visibleMessages],
  );
  const latestAgentMessageId = useMemo(
    () => findLatestAgentMessageId(visibleMessages),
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
      await cancelMessage(clientId, () => {
        if (!composerRef.current) return false;
        const currentDraft = readRoomComposerDraft(draftScope);
        writeRoomComposerDraft(draftScope, {
          ...currentDraft,
          targetComputerId: pending.targetComputerId,
        });
        composerRef.current.restoreDraft({
          body: pending.body,
          mentions: pending.mentions,
          mentionTokens: pending.mentionTokens,
        });
        if (pending.contextMessages.length) {
          holdReply(pending.contextMessages[0]!);
        }
        return true;
      });
    },
    [
      cancelMessage,
      composerRef,
      conversation.pendingMessages,
      draftScope,
      holdReply,
    ],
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
        initialTopic: sliceUnicodeCodePoints(text, 36).trim(),
        sourceLabel: author || room.name,
        sourceMessageId: message.id,
        sourceRoomId: message.room_id,
      });
    },
    [actions.actorDisplayNames, onSaveHelperSnippet, room.name],
  );
  const onSaveToHelper = onSaveHelperSnippet ? handleSaveToHelper : undefined;
  const resolveLocalModelMetricsTarget = useMemo(
    () =>
      createLocalModelMetricsResolver({
        agents: agentDirectory.data?.items,
        computers: localComputers,
        currentActorId,
      }),
    [agentDirectory.data?.items, localComputers, currentActorId],
  );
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
          authorizationComputer={authorizationComputer}
          resolveLocalModelMetricsTarget={resolveLocalModelMetricsTarget}
          roomCreatedAt={room.created_at}
          roomId={room.id}
          roomWorking={conversation.streamingRunStatuses.some(isRunWorking)}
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
          mentionableActorIds={canCompose ? mentionableActorIds : undefined}
          memberActorIds={memberActorIds}
          onCancel={delivery.cancelMessage}
          onCardComposeIntent={
            canNotifyCardComposeIntent ? onCardComposeIntent : undefined
          }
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
          onMentionAuthor={canCompose ? interactions.mentionAuthor : undefined}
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
          onReply={canCompose ? interactions.replyToMessage : undefined}
          onQuoteBlock={
            canCompose && !room.side_chat_of_room_id
              ? interactions.stageBlockQuote
              : undefined
          }
          onQuickFollowUp={canCompose ? onQuickFollowUp : undefined}
          onReplyWithQuote={
            // A structured reply already stages the same Message as context, so
            // the quote action steps aside rather than stacking a second strip.
            !canCompose || interactions.selectedContextMessages.length
              ? undefined
              : interactions.stageQuoteReply
          }
          onRestoreToDraft={canCompose ? onRestoreToDraft : undefined}
          onRetry={delivery.retryMessage}
          pendingMessages={conversation.pendingMessages}
          presentations={actions.resolvedPresentations}
          selectedContextMessageIds={selectedContextMessageIds}
          tenantId={tenantId}
          workspaceAgentIds={actions.workspaceAgentIds}
          focusedMessageId={
            activeRailSpotlight
              ? activeRailSpotlight.id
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
              ? activeRailSpotlight.n
              : navigation.linkedJumpNonce
          }
          linkedSourceHighlight={
            !linkedInTimeline ? navigation.linkedMessageHighlight : undefined
          }
          linkedSourceNonce={navigation.linkedJumpNonce ?? null}
          historyRail={
            showHistoryRail ? (
              <DeferredChatHistoryRail
                awayFromLatest={asOf !== undefined || timeline.awayFromLatest}
                documentMetadata={documentMetadata}
                latestJumpNonce={latestJumpNonce}
                messages={visibleMessages}
                onSpotlightMessage={onRailSpotlightMessage}
                presentations={actions.resolvedPresentations}
                roomId={room.id}
                showUnreadJump={showUnreadJump}
                timeline={timeline}
              />
            ) : null
          }
          latestAgentMessageId={latestAgentMessageId}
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
      {hasTruncatedReply ? (
        <Suspense fallback={null}>
          <LazyTruncationContinueRoomBridge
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
        </Suspense>
      ) : null}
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
  latestAgentMessageId: string | null;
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
  latestAgentMessageId,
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
      <div className="shrink-0 empty:hidden" data-history-rail-top-slot="" />
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          aria-label={t(chatMessages.roomTimeline)}
          data-latest-agent-message-id={latestAgentMessageId ?? ""}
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
