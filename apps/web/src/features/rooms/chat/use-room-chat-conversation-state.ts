import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { localExecutionBlocked } from "@/features/local-computer/local-plugin";
import type {
  TeamHubActorRef,
  TeamHubDocument,
  TeamHubLocalComputer,
  TeamHubMessage,
  TeamHubRoomMember,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { AgentMemoryActivityEvent } from "./activity-group/activity-group-model";

import { useDesktopComputer } from "../../local-computer/desktop-computer";
import { useT } from "@/i18n/use-translation";
import { isPlainRecord, safeString } from "@/lib/payload-records";
import { readRoomComposerDraft } from "../room-drafts";
import {
  anotherMeQueryOptions,
  roomDocumentsQueryKey,
  tenantRoomsQueryOptions,
} from "../room-queries";
import { useAgentComputerDirectory } from "../use-agent-computer-directory";
import { useRoomActivity, type TenantRunningTask } from "../use-room-activity";
import { useDocumentCardMetadata } from "../files/use-document-card-metadata";
import {
  hasAgentStreamingStatusDockEntries,
  type RuntimeTimelineViewCache,
} from "./message-timeline";
import type { MessageSkillOption } from "./message-composer-references";
import type { VoiceLiveLine } from "./voice-mode/live/voice-live-arbiter";
import type { VoiceModePresentation } from "./voice-mode/voice-mode-controls";
import {
  countVoiceLiveDraftEntries,
  resolveRoomLiveReplies,
  type VoiceLiveDraft,
  type VoiceLiveReply,
} from "./voice-mode/voice-live-draft";
import { collectPendingVoiceTurnIds } from "./voice-mode/voice-turn-key";
import { voiceModeStatusLabel } from "./voice-mode/voice-mode-presentation";
import { useOptionalVoiceModeSession } from "./voice-mode/voice-mode-session";
import { createDirectRoomMessagePresenter } from "./direct-room-message";
import { useRoomWorkItems } from "./use-room-work-items";
import { useRoomMentionOptions } from "./use-room-mention-options";
import {
  orderRoomMessages,
  useRoomConversation,
} from "./use-room-conversation";
import { useRoomMessageInteractions } from "./use-room-message-interactions";
import {
  directPeerCanCompose,
  projectDirectPeerState,
} from "./room-composer-dock";
import { useUnansweredFollowUp } from "./use-unanswered-follow-up";
import { useAnotherMeOnboarding } from "./use-another-me-onboarding";
import { useRoomTimelineScroll } from "./use-room-timeline-scroll";
import { leadingYesterdayQuestion } from "./yesterday-question";
import { useRoomReadBoundary } from "./use-room-read-boundary";
import type { RoomChatData } from "./use-room-chat-data";

const EMPTY_LIVE_REPLY_IDS: ReadonlySet<string> = new Set();
const EMPTY_BACKGROUND_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_MEMORY_REVISIONS: readonly AgentMemoryActivityEvent[] = [];
const EMPTY_ROOM_NAMES_BY_ID: Readonly<Record<string, string>> = {};
const EMPTY_ROOM_DOCUMENTS: TeamHubDocument[] = [];
const EMPTY_TENANT_AGENTS: TeamHubTenantAgent[] = [];
const EMPTY_SKILL_MANIFESTS: TeamHubSkillManifest[] = [];
const SKILL_MANIFEST_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
// Matches TeamHub's 60s post-close acceptance window for live-worker reply
// persistence retries so late-arriving spoken replies are still recognized.
const POST_CLOSE_LIVE_REPLY_WINDOW_MS = 60_000;

interface RetainedClosedLiveSession {
  readonly actor: TeamHubActorRef | undefined;
  readonly excludedMessageIdsByLineId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly roomId: string;
  readonly startedAt: string;
  readonly transcript: readonly VoiceLiveLine[];
}

/**
 * Owns the Room conversation: presented messages, composer options, message
 * delivery, the voice live draft and timeline scrolling.
 */
export function useRoomChatConversationState({
  client,
  composerDocuments,
  composition,
  identity,
  linkedInTimeline,
  linkedMessage,
  linkedMessageId,
  members,
  messages,
  messagesQuery,
  navigation,
  recordMessagePresentation,
  room,
  roomDocuments,
  roomId,
  skillManifests,
  tenantId,
}: RoomChatData) {
  const onboarding = useAnotherMeOnboarding({
    accountId: identity.account.id,
    pages: messages.data.pages,
    room,
  });
  const {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  } = usePresentedRoomMessages({
    directPeer: room.direct_peer,
    linkedMessage: linkedMessage.data,
    pages: onboarding.pages,
  });
  const firstMessageId = orderedMessages[0]?.id;
  const memoryOnly =
    room.memory_excluded === true || room.side_chat_kind === "btw";
  const draftScope = useMemo(
    () => ({
      accountId: identity.account.id,
      roomId,
      tenantId,
      memoryOnly,
    }),
    [identity.account.id, memoryOnly, roomId, tenantId],
  );
  const initialDraft = useMemo(
    () => readRoomComposerDraft(draftScope),
    [draftScope],
  );
  const currentActorId = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const desktopComputer = useDesktopComputer();
  const {
    admittableAgentIds,
    agentAvailability,
    agentDirectory,
    memberMentionOptions,
    mentionOptions,
  } = useRoomMentionOptions({
    client,
    currentActorId,
    includeAdmittableAgents:
      room.kind === "room" && !room.channel && room.participation !== "left",
    members,
    tenantId,
    thisComputerId: desktopComputer?.status?.computerId,
  });
  const hasAgentParticipants = useMemo(
    () =>
      room.direct_peer?.kind === "agent" ||
      members.items.some((member) => member.actor.kind === "agent") ||
      mentionOptions.some((actor) => actor.kind === "agent"),
    [members.items, mentionOptions, room.direct_peer?.kind],
  );
  const {
    agentComputerByActorId,
    computers: localComputers,
    directory: computerDirectory,
  } = useAgentComputerDirectory({
    agents: agentDirectory.data?.items,
    availability: agentAvailability.data?.items,
    client,
    currentActorId,
    enabled: hasAgentParticipants,
    tenantId,
  });
  const { metadata: documentMetadata, loadingIds: loadingDocumentIds } =
    useDocumentCardMetadata(
      client,
      tenantId,
      room.participation !== "left"
        ? (roomDocuments.data?.items ?? EMPTY_ROOM_DOCUMENTS)
        : EMPTY_ROOM_DOCUMENTS,
      interactionMessages,
      {
        documentsPending:
          room.participation !== "left" && roomDocuments.isPending,
      },
    );
  const { documentOptions, documentTitles, skillOptions } =
    useRoomComposerOptions(
      composerDocuments,
      agentDirectory.data?.items ?? EMPTY_TENANT_AGENTS,
      members.items,
      skillManifests.data ?? EMPTY_SKILL_MANIFESTS,
      localComputers,
      tenantId,
    );
  const directPeerState = projectDirectPeerState(
    room,
    agentDirectory.data?.items,
    agentAvailability.data?.items,
    localComputers,
  );
  const interactions = useRoomMessageInteractions({
    memoryOnly: draftScope.memoryOnly,
    accountId: identity.account.id,
    canCompose:
      !room.channel &&
      !room.archived_at &&
      !room.direct_peer_archived &&
      room.participation !== "left" &&
      directPeerCanCompose(directPeerState),
    currentActorId,
    mentionOptions,
    roomId,
    tenantId,
  });
  useUnansweredFollowUp({
    clearContext: interactions.clearContext,
    composerRef: interactions.composerRef,
    currentActorId,
    draftScope,
    enabled: room.participation !== "left",
    holdReply: interactions.holdReply,
    mentionOptions,
    messages: orderedMessages,
    selectedContextMessages: interactions.selectedContextMessages,
  });
  const conversation = useRoomConversation({
    onQuoteExpired: (id, body) => {
      interactions.removeContext(id);
      if (body !== undefined)
        interactions.composerRef.current?.replaceBody(body);
    },
    client,
    composition,
    currentActorId,
    directPeerAgentId:
      room.kind === "direct" && room.direct_peer?.kind === "agent"
        ? room.direct_peer.id
        : undefined,
    documentsQueryKey: roomDocumentsQueryKey(tenantId, roomId),
    enabled: room.participation !== "left",
    messages: orderedMessages,
    messagesQueryKey: messagesQuery.queryKey,
    onMessagePresented: recordMessagePresentation,
    openLiveActivity: navigation.openLiveActivity,
    outboxScope: draftScope,
    roomId,
    tenantId,
  });
  const t = useT();
  const { agentStreaming, delivery } = conversation;
  const roomActivity = useRoomActivity(tenantId, room.participation !== "left");
  const backgroundTasks =
    roomActivity.runningTasksByRoom.get(roomId) ?? EMPTY_BACKGROUND_TASKS;
  const cachedRoomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId),
    enabled: false,
  });
  const cachedRoomItems = cachedRoomsQuery.data?.items;
  const roomNamesById = useMemo(() => {
    if (!cachedRoomItems?.length) return EMPTY_ROOM_NAMES_BY_ID;
    return Object.fromEntries(
      cachedRoomItems.map((candidate) => [
        candidate.id,
        candidate.kind === "direct"
          ? (candidate.direct_peer?.display_name ?? candidate.name)
          : candidate.name,
      ]),
    );
  }, [cachedRoomItems]);
  // Only poll direct Room Work Items while the empty state can render;
  // non-empty chats read live background tasks from useRoomActivity instead.
  const directRoomWorkItems = useRoomWorkItems({
    client,
    enabled:
      room.kind === "direct" &&
      room.direct_peer?.kind === "agent" &&
      room.participation !== "left" &&
      !onboarding.messagesHeld &&
      presentedMessages.length === 0 &&
      conversation.pendingMessages.length === 0,
    includeAssigned: true,
    roomId,
    tenantId,
  });
  const directPeerAgent =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : undefined;
  const directAgentMemoryHistory = useQuery({
    queryKey: [
      "teamhub",
      tenantId,
      "agent-memory-history",
      directPeerAgent?.id ?? "",
    ] as const,
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
          {
            params: {
              path: {
                agentId: directPeerAgent!.id,
                tenantId,
              },
              query: { limit: 25 },
            },
          },
        ),
      ),
    enabled: Boolean(
      directPeerAgent &&
      room.participation !== "left" &&
      !onboarding.messagesHeld &&
      presentedMessages.length > 0,
    ),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });
  const memoryRevisions = useMemo<readonly AgentMemoryActivityEvent[]>(() => {
    if (!directPeerAgent) return EMPTY_MEMORY_REVISIONS;
    const rawItems = directAgentMemoryHistory.data?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return EMPTY_MEMORY_REVISIONS;
    }
    const events: AgentMemoryActivityEvent[] = [];
    for (const revision of rawItems) {
      if (!revision || typeof revision !== "object") continue;
      if (revision.source === "human_edit") continue;
      if (
        (revision.added_lines ?? 0) <= 0 &&
        (revision.removed_lines ?? 0) <= 0
      )
        continue;
      events.push({
        agent: directPeerAgent,
        createdAt: revision.created_at,
        id: revision.id,
        revision,
      });
    }
    return events.length > 0 ? events : EMPTY_MEMORY_REVISIONS;
  }, [directAgentMemoryHistory.data?.items, directPeerAgent]);
  const currentActor = identity.actors.find(
    (actor) => actor.tenant_id === tenantId && actor.id === currentActorId,
  );
  const voiceSession = useOptionalVoiceModeSession()?.session;
  const roomVoiceSession =
    voiceSession?.entered &&
    !voiceSession.closing &&
    voiceSession.target.roomId === roomId
      ? voiceSession
      : undefined;
  const roomLiveSession = roomVoiceSession?.live ? roomVoiceSession : undefined;
  const activeRoomLiveSession =
    voiceSession?.live &&
    voiceSession.target.roomId === roomId &&
    (voiceSession.entered || voiceSession.closing)
      ? voiceSession
      : undefined;
  const groupAnotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: Boolean(activeRoomLiveSession && room.kind !== "direct"),
  });
  const groupLiveReplyActor = groupAnotherMeQuery.data?.agent_actor_id
    ? members.items.find(
        (member) =>
          member.actor.kind === "agent" &&
          member.actor.id === groupAnotherMeQuery.data.agent_actor_id,
      )?.actor
    : undefined;
  const liveReplyActor =
    activeRoomLiveSession?.target.recipient ??
    (room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : groupLiveReplyActor);
  const liveTypingAgent =
    roomLiveSession?.live?.thinking && liveReplyActor
      ? {
          display_name: liveReplyActor.display_name,
          id: liveReplyActor.id,
        }
      : undefined;
  // Paced setup or a live voice turn waiting for its first spoken words shows
  // the Agent's thinking dots in the Dock while no Room Run exists.
  const typingAgent = onboarding.typingAgent ?? liveTypingAgent;
  const [dockRuntimeViewCache] = useState<RuntimeTimelineViewCache>(
    () => new Map(),
  );
  const dock = useMemo(
    () => ({
      ...conversation.dock,
      cache: dockRuntimeViewCache,
      ...(typingAgent ? { typingAgent } : {}),
    }),
    [conversation.dock, dockRuntimeViewCache, typingAgent],
  );
  const {
    agentRuntimeUpdatedAtByActorId: dockAgentRuntimeUpdatedAtByActorId,
    runStatuses: dockRunStatuses,
    runtimePresentationEventsByRunStatusId:
      dockRuntimePresentationEventsByRunStatusId,
    typingAgent: dockTypingAgent,
    waitingDecisionSince: dockWaitingDecisionSince,
  } = dock;
  const dockVisible = useMemo(
    () =>
      hasAgentStreamingStatusDockEntries({
        agentRuntimeUpdatedAtByActorId: dockAgentRuntimeUpdatedAtByActorId,
        backgroundTasks,
        cache: dockRuntimeViewCache,
        runStatuses: dockRunStatuses,
        runtimePresentationEventsByRunStatusId:
          dockRuntimePresentationEventsByRunStatusId,
        t,
        typingAgent: dockTypingAgent,
        waitingDecisionSince: dockWaitingDecisionSince,
      }),
    [
      backgroundTasks,
      dockAgentRuntimeUpdatedAtByActorId,
      dockRunStatuses,
      dockRuntimePresentationEventsByRunStatusId,
      dockRuntimeViewCache,
      dockTypingAgent,
      dockWaitingDecisionSince,
      t,
    ],
  );
  const reserveDockSlot = Boolean(roomVoiceSession || activeRoomLiveSession);
  const liveSessionKey = activeRoomLiveSession
    ? `${roomId}:${activeRoomLiveSession.startedAt}`
    : "";
  const [liveReplyBaseline, setLiveReplyBaseline] = useState<{
    excludedByLineId: Map<string, ReadonlySet<string>>;
    sessionKey: string;
  }>(() => ({ excludedByLineId: new Map(), sessionKey: "" }));
  let excludedMessageIdsByLineId =
    liveReplyBaseline.sessionKey === liveSessionKey
      ? liveReplyBaseline.excludedByLineId
      : undefined;
  if (activeRoomLiveSession?.live) {
    const base =
      liveReplyBaseline.sessionKey === liveSessionKey
        ? liveReplyBaseline.excludedByLineId
        : new Map<string, ReadonlySet<string>>();
    const pendingWithoutBaseline = activeRoomLiveSession.live.transcript.filter(
      (line) => line.speaker === "live" && line.pending && !base.has(line.id),
    );
    if (
      liveReplyBaseline.sessionKey !== liveSessionKey ||
      pendingWithoutBaseline.length > 0
    ) {
      const nextMap = new Map(base);
      if (pendingWithoutBaseline.length > 0) {
        const existingMessageIds = new Set(
          presentedMessages.map((message) => message.id),
        );
        for (const line of pendingWithoutBaseline) {
          nextMap.set(line.id, existingMessageIds);
        }
      }
      excludedMessageIdsByLineId = nextMap;
      setLiveReplyBaseline({
        excludedByLineId: nextMap,
        sessionKey: liveSessionKey,
      });
    }
  } else if (liveReplyBaseline.sessionKey !== "") {
    setLiveReplyBaseline({ excludedByLineId: new Map(), sessionKey: "" });
  }
  const activeLiveResolution = useMemo(() => {
    if (!activeRoomLiveSession?.live) return undefined;
    return resolveRoomLiveReplies({
      actor: liveReplyActor,
      excludedMessageIdsByLineId,
      messages: presentedMessages,
      pendingMessages: delivery.outgoing,
      startedAt: activeRoomLiveSession.startedAt,
      transcript: activeRoomLiveSession.live.transcript,
    });
  }, [
    activeRoomLiveSession,
    delivery.outgoing,
    excludedMessageIdsByLineId,
    liveReplyActor,
    presentedMessages,
  ]);
  const unsettledLiveLines = useMemo<readonly VoiceLiveLine[]>(() => {
    const lines: VoiceLiveLine[] = [];
    for (const reply of activeLiveResolution?.replies ?? []) {
      if (reply.id.endsWith(":reply") && reply.text.trim()) {
        lines.push({
          id: reply.id,
          speaker: "live",
          text: reply.text,
        });
      }
    }
    return lines;
  }, [activeLiveResolution]);
  const latestPresentedMessageId = presentedMessages.at(-1)?.id ?? "";
  const activeSnapshotKey = activeRoomLiveSession
    ? `${activeRoomLiveSession.startedAt}|${liveReplyActor?.id ?? ""}|${presentedMessages.length}:${latestPresentedMessageId}|${unsettledLiveLines.map((line) => `${line.id}:${line.text}`).join("\0")}`
    : "";
  const [liveCarryover, setLiveCarryover] = useState<{
    active: {
      key: string;
      snapshot: RetainedClosedLiveSession;
    } | null;
    closed: RetainedClosedLiveSession | null;
    roomId: string;
  }>(() => ({ active: null, closed: null, roomId }));
  let effectiveCarryover = liveCarryover;
  if (liveCarryover.roomId !== roomId) {
    effectiveCarryover = { active: null, closed: null, roomId };
    setLiveCarryover(effectiveCarryover);
  } else if (activeRoomLiveSession) {
    if (
      liveCarryover.active?.key !== activeSnapshotKey ||
      liveCarryover.closed !== null
    ) {
      // Exclude every message already present while Voice Mode is active from
      // post-close matching (even if an earlier turn spoke identical text).
      const existingIds = new Set(
        presentedMessages.map((message) => message.id),
      );
      const excluded = new Map<string, ReadonlySet<string>>();
      for (const line of unsettledLiveLines) {
        excluded.set(line.id, existingIds);
      }
      effectiveCarryover = {
        active: {
          key: activeSnapshotKey,
          snapshot: {
            actor: liveReplyActor,
            excludedMessageIdsByLineId: excluded,
            roomId,
            startedAt: activeRoomLiveSession.startedAt,
            transcript: unsettledLiveLines,
          },
        },
        closed: null,
        roomId,
      };
      setLiveCarryover(effectiveCarryover);
    }
  } else if (liveCarryover.active !== null) {
    effectiveCarryover = {
      active: null,
      closed:
        liveCarryover.active.snapshot.transcript.length > 0
          ? liveCarryover.active.snapshot
          : null,
      roomId,
    };
    setLiveCarryover(effectiveCarryover);
  }
  const closedLiveSession = activeRoomLiveSession
    ? null
    : effectiveCarryover.closed;
  const closedLiveResolution = useMemo(() => {
    if (!closedLiveSession) return undefined;
    return resolveRoomLiveReplies({
      actor: closedLiveSession.actor,
      excludedMessageIdsByLineId: closedLiveSession.excludedMessageIdsByLineId,
      messages: presentedMessages,
      startedAt: closedLiveSession.startedAt,
      transcript: closedLiveSession.transcript,
    });
  }, [closedLiveSession, presentedMessages]);
  const closedAllSettled =
    closedLiveSession !== null &&
    closedLiveResolution !== undefined &&
    closedLiveResolution.replies.length === 0;
  useEffect(() => {
    if (!closedLiveSession) return;
    const delayMs = closedAllSettled ? 0 : POST_CLOSE_LIVE_REPLY_WINDOW_MS;
    const timer = setTimeout(() => {
      setLiveCarryover((current) =>
        current.closed === closedLiveSession
          ? { ...current, closed: null }
          : current,
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [closedAllSettled, closedLiveSession]);
  const voiceLiveReplies: readonly VoiceLiveReply[] = roomLiveSession?.live
    ? (activeLiveResolution?.replies ?? [])
    : [];
  const settledLiveReplyMessageIds: ReadonlySet<string> =
    activeRoomLiveSession?.live
      ? (activeLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS)
      : (closedLiveResolution?.settledMessageIds ?? EMPTY_LIVE_REPLY_IDS);
  const [voiceLiveDraft, setVoiceLiveDraft] = useState<VoiceLiveDraft | null>(
    null,
  );
  function updateVoiceLiveDraft(presentation: VoiceModePresentation) {
    if (
      !presentation.entered ||
      !currentActor ||
      (!presentation.text && !presentation.error)
    ) {
      setVoiceLiveDraft(null);
      return;
    }
    const statusLabel = voiceModeStatusLabel(presentation, t);
    setVoiceLiveDraft((previous) => ({
      actor: currentActor,
      error: presentation.error,
      errorCode: presentation.errorCode,
      turns: presentation.heardTurns,
      speakingText: presentation.speakingText,
      speakingTurnId: presentation.speakingTurnId,
      startedAt: previous?.startedAt ?? Date.now(),
      statusLabel,
      text: presentation.text,
    }));
  }
  const isLiveVoiceActive = Boolean(roomLiveSession?.live);
  const effectiveVoiceLiveDraft = useMemo(() => {
    if (!voiceLiveDraft) return null;
    const settledTurnIds = activeLiveResolution?.finalizedUserTurnIds.size
      ? activeLiveResolution.finalizedUserTurnIds
      : undefined;
    if (!isLiveVoiceActive && !settledTurnIds) return voiceLiveDraft;
    return {
      ...voiceLiveDraft,
      ...(isLiveVoiceActive ? { live: true } : {}),
      ...(settledTurnIds ? { settledTurnIds } : {}),
    };
  }, [
    activeLiveResolution?.finalizedUserTurnIds,
    isLiveVoiceActive,
    voiceLiveDraft,
  ]);
  const liveRepliesVersion = voiceLiveReplies
    .map((reply) => `${reply.id}:${reply.pending ? 1 : 0}:${reply.text}`)
    .join("|");
  const pendingVoiceTurnIds = useMemo(
    () => collectPendingVoiceTurnIds(delivery.outgoing),
    [delivery.outgoing],
  );
  const voiceLiveDraftCount = countVoiceLiveDraftEntries(
    effectiveVoiceLiveDraft,
    voiceLiveReplies,
    pendingVoiceTurnIds,
  );
  const timeline = useRoomTimelineScroll({
    scope: draftScope,
    firstMessageId,
    leadingMessageId:
      room.participation === "left"
        ? null
        : (leadingYesterdayQuestion(
            orderedMessages,
            currentActorId,
            new Date(),
          ) ?? null),
    linkedJumpNonce: navigation.linkedJumpNonce,
    linkedMessageId,
    linkedMessageReady:
      linkedInTimeline || linkedMessage.data?.id === linkedMessageId,
    messageCount: orderedMessages.length,
    pendingMessageCount:
      delivery.outgoing.length + voiceLiveDraftCount + voiceLiveReplies.length,
    progressVersion: `${agentStreaming.progressVersion}:${voiceLiveDraft?.statusLabel ?? ""}:${voiceLiveDraft?.text ?? ""}:${liveRepliesVersion}`,
    smoothAutoFollow: Boolean(roomVoiceSession),
  });
  const readBoundary = useRoomReadBoundary(tenantId, roomId);
  const pinnedVoiceSourceIdRef = useRef<string | undefined>(undefined);
  const activeVoiceSourceId = roomVoiceSession?.sourceId;
  useEffect(() => {
    if (!activeVoiceSourceId) {
      pinnedVoiceSourceIdRef.current = undefined;
      return;
    }
    if (pinnedVoiceSourceIdRef.current === activeVoiceSourceId) return;
    pinnedVoiceSourceIdRef.current = activeVoiceSourceId;
    timeline.scrollToLatest();
  }, [activeVoiceSourceId, timeline]);
  return {
    admittableAgentIds,
    agentAvailability,
    agentComputerByActorId,
    agentDirectory,
    agentStreaming,
    backgroundTasks,
    computerDirectory,
    conversation,
    currentActor,
    currentActorId,
    delivery,
    directPeerState,
    directRoomWorkItems,
    dock,
    dockVisible,
    documentMetadata,
    documentOptions,
    loadingDocumentIds,
    documentTitles,
    draftScope,
    initialDraft,
    interactionMessages,
    interactions,
    linkedPresentedMessage,
    localComputers,
    memberMentionOptions,
    memoryRevisions,
    mentionOptions,
    onboarding,
    orderedMessages,
    presentedMessages,
    reserveDockSlot,
    roomNamesById,
    settledLiveReplyMessageIds,
    skillOptions,
    readBoundary,
    timeline,
    updateVoiceLiveDraft,
    voiceLiveDraft: effectiveVoiceLiveDraft,
    voiceLiveReplies,
  };
}

export type RoomChatConversationState = ReturnType<
  typeof useRoomChatConversationState
>;

function usePresentedRoomMessages({
  directPeer,
  linkedMessage,
  pages,
}: {
  directPeer: Parameters<typeof createDirectRoomMessagePresenter>[0];
  linkedMessage?: TeamHubMessage;
  pages: readonly { items: TeamHubMessage[] }[];
}) {
  const orderedMessages = useMemo(() => orderRoomMessages(pages), [pages]);
  const present = useMemo(
    () => createDirectRoomMessagePresenter(directPeer),
    [directPeer],
  );
  const presentedMessages = useMemo(
    () => orderedMessages.map(present),
    [orderedMessages, present],
  );
  const linkedPresentedMessage = useMemo(
    () => (linkedMessage ? present(linkedMessage) : undefined),
    [linkedMessage, present],
  );
  const interactionMessages = useMemo(() => {
    if (
      !linkedPresentedMessage ||
      presentedMessages.some(
        (message) => message.id === linkedPresentedMessage.id,
      )
    ) {
      return presentedMessages;
    }
    return [...presentedMessages, linkedPresentedMessage].sort(
      (first, second) =>
        Date.parse(first.created_at) - Date.parse(second.created_at) ||
        first.id.localeCompare(second.id),
    );
  }, [linkedPresentedMessage, presentedMessages]);

  return {
    interactionMessages,
    linkedPresentedMessage,
    orderedMessages,
    presentedMessages,
  };
}

export function useRoomComposerOptions(
  documents: TeamHubDocument[],
  agents: TeamHubTenantAgent[],
  members: TeamHubRoomMember[],
  skillManifests: TeamHubSkillManifest[],
  localComputers: readonly TeamHubLocalComputer[],
  tenantId: string,
) {
  return useMemo(() => {
    const documentOptions = documents
      .map((document) => ({
        documentId: document.id,
        name: document.title,
        tenantId,
        updatedAt: document.updated_at,
      }))
      .sort(
        (left, right) =>
          Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
          left.name.localeCompare(right.name),
      );
    const documentTitles = Object.fromEntries(
      documentOptions.map((document) => [document.documentId, document.name]),
    );

    const roomAgentIds = new Set<string>();
    for (const member of members) {
      if (member.actor.kind === "agent") roomAgentIds.add(member.actor.id);
    }
    const skillOptions: MessageSkillOption[] = [];
    const manifestsByIdentity = new Map<string, TeamHubSkillManifest>();
    for (const manifest of Array.isArray(skillManifests)
      ? skillManifests
      : []) {
      if (
        !isPlainRecord(manifest) ||
        typeof manifest.skill_id !== "string" ||
        !manifest.skill_id
      ) {
        continue;
      }
      const version =
        typeof manifest.manifest_version === "string"
          ? manifest.manifest_version
          : "";
      manifestsByIdentity.set(`${manifest.skill_id}\u0000${version}`, manifest);
    }
    const computersById = new Map(
      localComputers.map((computer) => [computer.computer_id, computer]),
    );
    for (const agent of agents) {
      if (!agent?.actor?.id || !roomAgentIds.has(agent.actor.id)) {
        continue;
      }
      const seenNames = new Set<string>();
      for (const skill of Array.isArray(agent.skill_bindings)
        ? agent.skill_bindings
        : []) {
        if (!isPlainRecord(skill)) continue;
        const skillId = safeString(skill.skill_id);
        const skillName = safeString(skill.name);
        if (!skillId || !skillName) continue;
        const manifestVersion = safeString(skill.manifest_version);
        const manifest = manifestsByIdentity.get(
          `${skillId}\u0000${manifestVersion}`,
        );
        seenNames.add(skillName.toLocaleLowerCase());
        skillOptions.push({
          agent: agent.actor,
          description:
            typeof skill.description === "string"
              ? skill.description
              : typeof manifest?.description === "string"
                ? manifest.description
                : undefined,
          manifestVersion,
          name: skillName,
          skillId,
          source: skill.is_default === true ? "builtin" : "custom",
          structured: true,
        });
      }
      const computerId =
        isPlainRecord(agent.runtime) &&
        isPlainRecord(agent.runtime.placement) &&
        agent.runtime.placement.type === "local"
          ? safeString(agent.runtime.placement.computer_id) || undefined
          : undefined;
      if (computerId) {
        const computer = computersById.get(computerId);
        if (!computer) continue;
        for (const plugin of Array.isArray(computer.local_plugins)
          ? computer.local_plugins
          : []) {
          if (!isPlainRecord(plugin) || !plugin.enabled) continue;
          const manifestVersion =
            typeof plugin.plugin_version === "string" &&
            SKILL_MANIFEST_VERSION_PATTERN.test(plugin.plugin_version)
              ? plugin.plugin_version
              : "1.0.0";
          for (const skill of Array.isArray(plugin.skills)
            ? plugin.skills
            : []) {
            if (!isPlainRecord(skill)) continue;
            const skillName = safeString(skill.name);
            if (!skillName) continue;
            if (skill.has_scripts && localExecutionBlocked(computer, plugin))
              continue;
            const normalizedName = skillName.toLocaleLowerCase();
            if (seenNames.has(normalizedName)) continue;
            seenNames.add(normalizedName);
            skillOptions.push({
              agent: agent.actor,
              description:
                typeof skill.description === "string"
                  ? skill.description
                  : undefined,
              localOnly: true,
              manifestVersion,
              name: skillName,
              skillId: `plugin:${safeString(plugin.id)}:${skillName}`.slice(
                0,
                128,
              ),
            });
          }
        }
      }
    }
    skillOptions.sort(
      (left, right) =>
        left.name.localeCompare(right.name) ||
        safeString(left.agent.display_name).localeCompare(
          safeString(right.agent.display_name),
        ),
    );
    return { documentOptions, documentTitles, skillOptions };
  }, [agents, documents, localComputers, members, skillManifests, tenantId]);
}
