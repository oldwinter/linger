import { useMemo, useCallback, useEffect, useRef, useState } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { RoomCardDecision } from "@/features/rooms/cards/room-message-card-contract";
import { createRoomChatMessageActions } from "@/features/rooms/chat/use-room-chat-message-actions";
import { teamHubData } from "@/features/teamhub/teamhub-api";

import { tenantRoomsQueryKey } from "../room-queries";
import { preloadUnifiedDocumentPage } from "../documents/document-route-preload";
import type { MessageComposition } from "./message-composer";
import {
  mergePresentationActors,
  useRoomMessagePresentations,
} from "./room-message-presentations";
import { useRoomMessageWindowTrim } from "./room-message-window";
import { replaceLoadedRoomMessage } from "./room-projection";
import { useFocusComposerOnEntry } from "./use-focus-composer-on-entry";
import { createLocalMessageId } from "./use-room-message-delivery";
import { usePrefetchPanelAfterPaint } from "./use-prefetch-panel-after-paint";
import {
  directPeerCanCompose,
  projectDirectPeerState,
} from "./room-composer-dock";
import { taskWaitingOnDecision } from "@/features/work-items/task-waiting-on-decision";
import type { TaskWaitingOnDecision } from "@/features/work-items/task-waiting-on-decision";

import type { RoomChatData } from "./use-room-chat-data";
import type { RoomChatConversationState } from "./use-room-chat-conversation-state";

const OLDER_MESSAGES_SCROLL_THRESHOLD_PX = 200;

function prefetchDocumentSurface() {
  // Opening a card still surfaces a failed import through its lazy boundary.
  void preloadUnifiedDocumentPage().catch(() => undefined);
}

/**
 * Owns the timeline and composer actions: card decisions, actor lookups,
 * profile and direct-chat navigation, panel prefetching, older-page loading
 * and sending.
 */
export function useRoomChatTimelineActions(
  {
    actorItems,
    client,
    linkedInTimeline,
    linkedMessage,
    linkedMessageId,
    members,
    messages,
    messagesQuery,
    navigate,
    navigation,
    openPanelTab,
    prefetchPanel,
    queryClient,
    room,
    roomId,
    roomMessagePresentations,
    tenantId,
  }: RoomChatData,
  {
    agentAvailability,
    agentDirectory,
    delivery,
    interactionMessages,
    interactions,
    mentionOptions,
    orderedMessages,
    timeline,
  }: RoomChatConversationState,
) {
  const [arrivedTask, setArrivedTask] = useState<TaskWaitingOnDecision | null>(
    null,
  );
  const clearArrivedTask = useCallback(() => setArrivedTask(null), []);
  useEffect(() => {
    setArrivedTask(null);
  }, [roomId]);
  const cardDecisionControllerRef = useRef<{
    client: typeof client;
    controller: { decide: (action: RoomCardDecision) => Promise<unknown> };
    queryClient: typeof queryClient;
    roomId: string;
    tenantId: string;
  } | null>(null);
  const getCardDecisionController = useCallback(async () => {
    const cached = cardDecisionControllerRef.current;
    if (
      cached &&
      cached.client === client &&
      cached.queryClient === queryClient &&
      cached.roomId === roomId &&
      cached.tenantId === tenantId
    ) {
      return cached.controller;
    }
    const { createRoomCardDecisionController } =
      await import("@/features/rooms/cards/room-card-decision-controller");
    const controller = createRoomCardDecisionController({
      client,
      onResolved: async (message) => {
        replaceLoadedRoomMessage(queryClient, tenantId, roomId, message);
      },
      roomId,
      tenantId,
    });
    cardDecisionControllerRef.current = {
      client,
      controller,
      queryClient,
      roomId,
      tenantId,
    };
    return controller;
  }, [client, queryClient, roomId, tenantId]);
  const presentationActors = useMemo(
    () =>
      mergePresentationActors(
        members.items.map((member) => member.actor),
        actorItems,
        mentionOptions,
      ),
    [actorItems, members.items, mentionOptions],
  );
  const resolvedPresentations = useResolvedRoomMessagePresentations({
    deliveryPresentations: delivery.presentations,
    linkedMessage: linkedMessage.data,
    mentionOptions: presentationActors,
    orderedMessages,
    roomMessagePresentations,
  });
  const actorDisplayNames = useMemo(
    () =>
      Object.fromEntries(
        actorItems.map((actor) => [actor.id, actor.display_name]),
      ),
    [actorItems],
  );
  const actorKinds = useMemo(
    () => Object.fromEntries(actorItems.map((actor) => [actor.id, actor.kind])),
    [actorItems],
  );
  const workspaceAgentIds = useMemo(() => {
    const actorIds = new Set<string>();
    for (const agent of agentDirectory.data?.items ?? []) {
      if (agent.visibility_scope === "workspace") {
        actorIds.add(agent.actor.id);
      }
    }
    return actorIds;
  }, [agentDirectory.data?.items]);
  const openActorProfile = useCallback(
    (actorId: string) => {
      const actor = actorItems.find((candidate) => candidate.id === actorId);
      if (actor?.kind === "agent") {
        navigation.openAgentInfo(actor);
        return;
      }
      navigation.openProfile(actorId);
    },
    [actorItems, navigation],
  );
  // A Room notice about an Agent created after approval opens its direct chat.
  const openDirectChat = useCallback(
    (peerActorId: string) => {
      void teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
          params: { path: { tenantId } },
          body: { peer_actor_id: peerActorId },
        }),
      )
        .then(async ({ id: directRoomId }) => {
          await queryClient.invalidateQueries({
            queryKey: tenantRoomsQueryKey(tenantId),
          });
          await navigate(`/t/${tenantId}/rooms/${directRoomId}/chat`, {
            state: { focusComposer: true },
          });
        })
        .catch(() => openActorProfile(peerActorId));
    },
    [client, navigate, openActorProfile, queryClient, tenantId],
  );
  const timelineActions = useMemo(
    () => ({
      onCardDecision: async (decision: RoomCardDecision) => {
        const controller = await getCardDecisionController();
        await controller.decide(decision);
        // The decision already stands. The task it was holding comes to this
        // person only after an acceptance, and a miss leaves the receipt.
        if (decision.decision !== "approve") return;
        try {
          const task = await taskWaitingOnDecision(
            client,
            tenantId,
            decision.requestId,
          );
          if (task) setArrivedTask(task);
        } catch {
          // The task could not be read. The accepted decision stays as it is.
        }
      },
      onOpenUrl: (href: string) => {
        const target = new URL(href);
        openPanelTab({
          kind: "url",
          previewUrl: target.href,
          title: target.hostname,
        });
      },
    }),
    [client, getCardDecisionController, openPanelTab, tenantId],
  );
  const directPeerState = projectDirectPeerState(
    room,
    agentDirectory.data?.items,
    agentAvailability.data?.items,
  );
  const focusComposerOnEntry = useFocusComposerOnEntry(
    directPeerCanCompose(directPeerState) && room.participation !== "left",
  );
  usePrefetchPanelAfterPaint(
    timeline.initialScrollReady &&
      directPeerCanCompose(directPeerState) &&
      room.participation !== "left",
    prefetchPanel,
  );
  // A card opens the Document surface; warm only that chunk so its /open is
  // not queued behind a cold lazy import. Editor and comment code stay lazy.
  usePrefetchPanelAfterPaint(
    timeline.initialScrollReady &&
      interactionMessages.some(
        (message) =>
          Array.isArray(message.segments) &&
          message.segments.some((segment) => segment.type === "document"),
      ),
    prefetchDocumentSurface,
  );
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = messages;
  const {
    cancelOlderMessagesIfUnchanged,
    initialScrollReady,
    prepareForOlderMessages,
    timelineElement: timelineViewport,
  } = timeline;
  const chatActions = createRoomChatMessageActions({
    delivery,
    messages,
    room,
    selectedContextMessages: interactions.selectedContextMessages,
    timeline,
  });
  const loadOlderMessages = useCallback(async () => {
    prepareForOlderMessages();
    const result = await fetchNextPage();
    const nextFirstMessageId = result.data?.pages
      .slice()
      .reverse()
      .flatMap((page) => page.items)[0]?.id;
    cancelOlderMessagesIfUnchanged(nextFirstMessageId);
  }, [cancelOlderMessagesIfUnchanged, fetchNextPage, prepareForOlderMessages]);
  // Scrolling near the top, or a timeline too short to scroll, loads the
  // previous page; the scroll hook keeps the reader's place as it prepends.
  const loadOlderNearTop = useCallback(
    (viewport: HTMLElement) => {
      if (
        hasNextPage &&
        !isFetchingNextPage &&
        viewport.scrollTop <= OLDER_MESSAGES_SCROLL_THRESHOLD_PX
      ) {
        void loadOlderMessages();
      }
    },
    [hasNextPage, isFetchingNextPage, loadOlderMessages],
  );
  // Trim only while the reader follows the newest Message. A linked Message
  // or a reader scrolled into history keeps every loaded page until the next
  // Message count change finds them following again. A timeline shorter than
  // five viewports is never trimmed, so the short-timeline loader below cannot
  // load the dropped page back in a loop.
  useRoomMessageWindowTrim({
    canTrim: () =>
      !linkedMessageId &&
      initialScrollReady &&
      timeline.isFollowingLatest() &&
      !!timelineViewport &&
      timelineViewport.scrollHeight > 5 * timelineViewport.clientHeight,
    messageCount: orderedMessages.length,
    queryClient,
    queryKey: messagesQuery.queryKey,
  });
  useEffect(() => {
    if (
      initialScrollReady &&
      hasNextPage &&
      !isFetchingNextPage &&
      !(linkedMessageId && !linkedInTimeline) &&
      timelineViewport &&
      timelineViewport.clientHeight > 0 &&
      timelineViewport.scrollHeight <= timelineViewport.clientHeight
    ) {
      loadOlderNearTop(timelineViewport);
    }
  }, [
    hasNextPage,
    initialScrollReady,
    isFetchingNextPage,
    linkedInTimeline,
    linkedMessageId,
    loadOlderNearTop,
    orderedMessages.length,
    timelineViewport,
  ]);
  async function sendMessage(value: MessageComposition) {
    const contextIds = (
      value.contextMessages ?? interactions.selectedContextMessages
    ).map((message) => message.id);
    const clientId =
      value.clientId ?? value.messageIdempotencyKey ?? createLocalMessageId();
    const anchorToken = timeline.scrollAfterSend({ clientId });
    const upstreamOnCommitted = value.onCommitted;
    await chatActions.sendMessage({
      ...value,
      clientId,
      onCommitted: (messageId, createdAt) => {
        timeline.bindSentPromptMessageId(anchorToken, messageId);
        upstreamOnCommitted?.(messageId, createdAt);
      },
    });
    interactions.clearContext(contextIds);
  }
  const directAgentRegistration =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? agentDirectory.data?.items.find(
          (agent) => agent.actor.id === room.direct_peer?.id,
        )
      : undefined;
  return {
    arrivedTask,
    clearArrivedTask,
    actorDisplayNames,
    actorKinds,
    directAgentRegistration,
    directPeerState,
    focusComposerOnEntry,
    loadOlderNearTop,
    openActorProfile,
    openDirectChat,
    resolvedPresentations,
    sendMessage,
    timelineActions,
    workspaceAgentIds,
  };
}

export type RoomChatTimelineActions = ReturnType<
  typeof useRoomChatTimelineActions
>;

type MessagePresentationResolutionInput = Parameters<
  typeof useRoomMessagePresentations
>[0];

function useResolvedRoomMessagePresentations({
  deliveryPresentations,
  linkedMessage,
  mentionOptions,
  orderedMessages,
  roomMessagePresentations,
}: Omit<MessagePresentationResolutionInput, "messages"> & {
  linkedMessage?: TeamHubMessage;
  orderedMessages: TeamHubMessage[];
}) {
  const messages = useMemo(
    () =>
      linkedMessage ? [...orderedMessages, linkedMessage] : orderedMessages,
    [linkedMessage, orderedMessages],
  );
  return useRoomMessagePresentations({
    deliveryPresentations,
    mentionOptions,
    messages,
    roomMessagePresentations,
  });
}
