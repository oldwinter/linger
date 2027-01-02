import type { RoomDraftScope } from "../room-drafts";
import {
  type QueryClient,
  type QueryKey,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type ComponentProps,
  useCallback,
  useMemo,
  useSyncExternalStore,
} from "react";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import {
  isPlainRecord,
  nonEmptyString,
  safeString,
} from "@/lib/payload-records";

import { usePendingDecisionSince } from "../cards/use-pending-decision-since";

import type { RoomMessageSender } from "./room-message-sender";

import {
  roomPinsQueryOptions,
  roomQueuedMessagesQueryKey,
  teamHubQueryRoot,
  tenantAgentsQueryOptions,
  tenantRoomActivityQueryKey,
} from "../room-queries";
import { visibleDirectPeerRunStatuses } from "./direct-peer-streaming";
import { buildLocalPrefillContext } from "./local-prefill-progress-lingerx/local-prefill-progress-model";
import type { AgentStreamingStatusDock } from "./message-timeline";
import { useMessageReactionToggle } from "./message-reactions/use-message-reaction-toggle";
import { useMessagePinToggle } from "./message-pins/use-message-pin-toggle";
import type { RoomMessageOutboxScope } from "./room-message-outbox";
import { useRoomAgentStreamingStatus } from "./use-room-agent-streaming-status";
import { useRoomMessageDelivery } from "./use-room-message-delivery";

const EMPTY_AGENT_RUNTIME_UPDATED_AT: Readonly<Record<string, string>> = {};

interface ObservedAgentRuntime {
  runtimeKey: string;
  changedAt?: string;
}

interface AgentRuntimeChangeTracker {
  getSnapshot(tenantId: string): Readonly<Record<string, string>>;
  subscribe(listener: () => void): () => void;
}

// Scoped per QueryClient so runtime-change timestamps survive Room <-> Settings
// navigation within a session while staying isolated across test clients.
const agentRuntimeTrackers = new WeakMap<
  QueryClient,
  AgentRuntimeChangeTracker
>();

function agentRuntimeFingerprint(
  runtime: TeamHubTenantAgent["runtime"] | null | undefined,
): string {
  if (!isPlainRecord(runtime)) return "";
  const placement = isPlainRecord(runtime.placement)
    ? runtime.placement
    : undefined;
  return JSON.stringify([
    safeString(runtime.model),
    safeString(runtime.reasoning_effort),
    safeString(placement?.type),
    safeString(placement?.computer_id),
    safeString(placement?.runtime_type),
    safeString(placement?.workspace_grant_id),
  ]);
}

function tenantIdFromAgentsQueryKey(
  queryKey: readonly unknown[],
): string | undefined {
  if (
    queryKey.length === 3 &&
    queryKey[0] === teamHubQueryRoot[0] &&
    typeof queryKey[1] === "string" &&
    queryKey[2] === "agents"
  ) {
    return queryKey[1];
  }
  return undefined;
}

function tenantAgentItems(
  value: unknown,
): readonly TeamHubTenantAgent[] | undefined {
  if (typeof value !== "object" || value === null || !("items" in value)) {
    return undefined;
  }
  return Array.isArray(value.items)
    ? (value.items as readonly TeamHubTenantAgent[])
    : undefined;
}

function getOrCreateAgentRuntimeTracker(
  queryClient: QueryClient,
): AgentRuntimeChangeTracker {
  const existing = agentRuntimeTrackers.get(queryClient);
  if (existing) return existing;

  const observedByTenant = new Map<string, Map<string, ObservedAgentRuntime>>();
  const snapshotsByTenant = new Map<string, Readonly<Record<string, string>>>();
  const listeners = new Set<() => void>();

  const observe = (tenantId: string, items: readonly TeamHubTenantAgent[]) => {
    let observed = observedByTenant.get(tenantId);
    if (!observed) {
      observed = new Map();
      observedByTenant.set(tenantId, observed);
    }
    let snapshotChanged = false;
    for (const agent of items) {
      if (!isPlainRecord(agent) || !isPlainRecord(agent.actor)) continue;
      const actorId = nonEmptyString(agent.actor.id);
      if (!actorId) continue;
      const runtimeKey = agentRuntimeFingerprint(agent.runtime);
      const previous = observed.get(actorId);
      if (!previous) {
        observed.set(actorId, { runtimeKey });
      } else if (previous.runtimeKey !== runtimeKey) {
        observed.set(actorId, {
          runtimeKey,
          changedAt: safeString(agent.updated_at),
        });
        snapshotChanged = true;
      }
    }
    if (!snapshotChanged) return;
    const nextSnapshot: Record<string, string> = {};
    for (const [actorId, entry] of observed) {
      if (entry.changedAt !== undefined) {
        nextSnapshot[actorId] = entry.changedAt;
      }
    }
    snapshotsByTenant.set(tenantId, nextSnapshot);
    for (const listener of listeners) {
      listener();
    }
  };

  for (const query of queryClient.getQueryCache().getAll()) {
    const tenantId = tenantIdFromAgentsQueryKey(query.queryKey);
    const items = tenantId ? tenantAgentItems(query.state.data) : undefined;
    if (tenantId && items) {
      observe(tenantId, items);
    }
  }

  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "added" && event.type !== "updated") return;
    const tenantId = tenantIdFromAgentsQueryKey(event.query.queryKey);
    const items = tenantId
      ? tenantAgentItems(event.query.state.data)
      : undefined;
    if (tenantId && items) {
      observe(tenantId, items);
    }
  });

  const tracker: AgentRuntimeChangeTracker = {
    getSnapshot(tenantId: string) {
      return snapshotsByTenant.get(tenantId) ?? EMPTY_AGENT_RUNTIME_UPDATED_AT;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  agentRuntimeTrackers.set(queryClient, tracker);
  return tracker;
}

/**
 * Tracks per-Agent timestamps when `agent.runtime` changes in the tenant
 * directory cache, ignoring profile/avatar edits that bump `updated_at`
 * without changing model, reasoning effort, or placement.
 */
export function useAgentRuntimeUpdatedAtByActorId(
  tenantId: string,
): Readonly<Record<string, string>> {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (listener: () => void) =>
      getOrCreateAgentRuntimeTracker(queryClient).subscribe(listener),
    [queryClient],
  );
  const getSnapshot = useCallback(
    () =>
      agentRuntimeTrackers.get(queryClient)?.getSnapshot(tenantId) ??
      EMPTY_AGENT_RUNTIME_UPDATED_AT,
    [queryClient, tenantId],
  );
  return useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => EMPTY_AGENT_RUNTIME_UPDATED_AT,
  );
}

/**
 * The live conversation of one Room: Agent streaming from the Run statuses
 * TeamHub pushes, the Message Outbox, and reactions. Room chat and a Thread
 * share it. Until `roomId` names a Room nothing subscribes.
 */
export function useRoomConversation({
  client,
  composition,
  draftScope,
  onQuoteExpired,
  currentActorId,
  directPeerAgentId,
  documentsQueryKey,
  enabled,
  messages,
  messagesQueryKey,
  onMessagePresented,
  openLiveActivity,
  membershipRoomId,
  outboxScope,
  roomId,
  tenantId,
}: {
  client: TeamHubClient;
  composition: RoomMessageSender;
  draftScope?: RoomDraftScope;
  onQuoteExpired?: (id: string, body?: string) => void;
  currentActorId?: string;
  /** Streaming shows only this Agent: the peer of a Direct Room. */
  directPeerAgentId?: string;
  documentsQueryKey?: QueryKey;
  enabled: boolean;
  /** The Room's Messages, oldest first. */
  messages: readonly TeamHubMessage[];
  messagesQueryKey: QueryKey;
  onMessagePresented?: (
    messageId: string,
    presentation: TeamHubMessagePresentation,
  ) => void;
  openLiveActivity: (
    agent: { display_name: string; id: string },
    runStatusId: string,
    runId?: string,
    activityRoomId?: string,
    sourceMessageId?: string,
    focusActivityId?: string,
  ) => void;
  membershipRoomId?: string;
  outboxScope: RoomMessageOutboxScope;
  roomId: string;
  tenantId: string;
}) {
  const queryClient = useQueryClient();
  const live = enabled && Boolean(roomId);
  const agentStreaming = useRoomAgentStreamingStatus({
    enabled: live,
    messages,
    roomId,
    tenantId,
  });
  const delivery = useRoomMessageDelivery({
    client,
    draftScope,
    onQuoteExpired,
    composition,
    documentsQueryKey,
    messagesQueryKey,
    // The woken Agent's Run status arrives on the event stream.
    onMessageCommitted: () => {
      void queryClient.invalidateQueries({
        queryKey: tenantRoomActivityQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: roomQueuedMessagesQueryKey(tenantId, roomId),
      });
    },
    onMessagePresented,
    membershipRoomId,
    outboxScope,
    roomId,
  });
  const toggleReaction = useMessageReactionToggle({
    client,
    currentActorId,
    queryClient,
    roomId,
    tenantId,
  });
  const pins = useQuery({
    ...roomPinsQueryOptions(client, tenantId, roomId),
    enabled: live,
  });
  const pinnedMessageIds = useMemo(
    () =>
      new Set(
        (Array.isArray(pins.data?.items) ? pins.data.items : [])
          .map((pin) => pin?.message?.id)
          .filter((id): id is string => typeof id === "string"),
      ),
    [pins.data],
  );
  const togglePin = useMessagePinToggle({
    client,
    queryClient,
    roomId,
    tenantId,
  });
  const tenantAgents = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: live,
  });
  const agentRuntimeUpdatedAtByActorId =
    useAgentRuntimeUpdatedAtByActorId(tenantId);
  const streamingRunStatuses = useMemo(
    () =>
      visibleDirectPeerRunStatuses(
        agentStreaming.runStatuses,
        directPeerAgentId,
      ),
    [agentStreaming.runStatuses, directPeerAgentId],
  );
  const cachedComputers = queryClient.getQueryData<TeamHubLocalComputerPage>(
    localComputersQueryKey(tenantId),
  );
  const localPrefillContext = useMemo(
    () =>
      buildLocalPrefillContext({
        agents: tenantAgents.data?.items,
        computers: cachedComputers?.items,
        currentActorId,
        messages,
        outgoingMessages: delivery.outgoing,
      }),
    [
      cachedComputers?.items,
      currentActorId,
      delivery.outgoing,
      messages,
      tenantAgents.data?.items,
    ],
  );
  const waitingDecisionSince = usePendingDecisionSince(
    messages,
    currentActorId,
  );
  const dock: ComponentProps<typeof AgentStreamingStatusDock> = {
    agentRuntimeUpdatedAtByActorId,
    localPrefillContext,
    cancelRoomRun: (runId, requestId) =>
      teamHubData(
        client.api.POST("/v0/rooms/{roomId}/runs/{runId}/cancel", {
          params: { path: { roomId, runId } },
          body: { request_id: requestId },
        }),
      ),
    redeliverRoomRun: (runId) =>
      teamHubData(
        client.api.POST(
          "/v0/rooms/{roomId}/runs/{runId}/redeliver-unconfirmed-inputs",
          { params: { path: { roomId, runId } } },
        ),
      ),
    resumeRoomRun: (runId, requestId) =>
      teamHubData(
        client.api.POST("/v1/rooms/{roomId}/runs/{runId}/resume", {
          params: { path: { roomId, runId } },
          body: { request_id: requestId },
        }),
      ),
    runStatuses: streamingRunStatuses,
    onViewActivity: (runStatusId, agent, runId, focusActivityId) => {
      if (runId) {
        if (focusActivityId) {
          openLiveActivity(
            agent,
            runStatusId,
            runId,
            undefined,
            undefined,
            focusActivityId,
          );
        } else {
          openLiveActivity(agent, runStatusId, runId);
        }
        return;
      }
      const runStatus = streamingRunStatuses.find(
        (item) => item.id === runStatusId,
      );
      if (focusActivityId) {
        openLiveActivity(
          runStatus?.agent ?? agent,
          runStatus?.id ?? runStatusId,
          runStatus?.run_id,
          undefined,
          undefined,
          focusActivityId,
        );
      } else {
        openLiveActivity(
          runStatus?.agent ?? agent,
          runStatus?.id ?? runStatusId,
          runStatus?.run_id,
        );
      }
    },
    runtimePresentationEventsByRunStatusId:
      agentStreaming.runtimePresentationEventsByRunStatusId,
    scopeKey: ["teamhub", tenantId, roomId],
    waitingDecisionSince,
  };

  return {
    agentStreaming,
    delivery,
    dock,
    pendingMessages: delivery.outgoing,
    pinnedMessageIds,
    streamingRunStatuses,
    togglePin,
    toggleReaction,
  };
}

/** Infinite-query pages arrive newest first; the timeline reads oldest first. */
export function orderRoomMessages(
  pages: readonly { items: TeamHubMessage[] }[],
) {
  return pages
    .slice()
    .reverse()
    .flatMap((page) => (Array.isArray(page.items) ? page.items : []))
    .sort(compareRoomMessages);
}

function compareRoomMessages(
  left: TeamHubMessage,
  right: TeamHubMessage,
): number {
  if (left.created_at !== right.created_at) {
    return left.created_at < right.created_at ? -1 : 1;
  }
  if (left.id === right.id) return 0;
  // A Room notice written with a Message, such as the member a mention just
  // admitted, shares its time and reads before it.
  const leftNotice = left.message_kind === "room_notice";
  if (leftNotice !== (right.message_kind === "room_notice")) {
    return leftNotice ? -1 : 1;
  }
  return left.id < right.id ? -1 : 1;
}
/**
 * The decision cards in these Messages that still wait on `ownerId`: for each
 * requesting Agent, when its newest one was posted, and when the first of
 * them lapses. Cards another Human decides are left out, since this Human
 * cannot answer them.
 */
export function pendingDecisionsByRequester(
  messages: readonly TeamHubMessage[],
  ownerId: string | undefined,
  now: number,
): { since: ReadonlyMap<string, string>; nextExpiry?: number } {
  const since = new Map<string, string>();
  let nextExpiry: number | undefined;
  if (!ownerId) return { since };
  for (const { card, created_at } of messages) {
    if (card?.status !== "pending" || card.decision_owner?.id !== ownerId)
      continue;
    const expiry = card.expires_at ? Date.parse(card.expires_at) : undefined;
    if (expiry !== undefined && expiry <= now) continue;
    if (
      expiry !== undefined &&
      (nextExpiry === undefined || expiry < nextExpiry)
    )
      nextExpiry = expiry;
    const requesterId = card.requester?.id;
    if (!requesterId) continue;
    const newest = since.get(requesterId);
    if (!newest || Date.parse(newest) < Date.parse(created_at))
      since.set(requesterId, created_at);
  }
  return nextExpiry === undefined ? { since } : { since, nextExpiry };
}
