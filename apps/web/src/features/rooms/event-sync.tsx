import {
  isPermanentBackgroundRefreshError,
  refreshQueriesInBackground,
} from "@/features/teamhub/background-query-refresh";
import { artifactPreviewCache } from "./files/artifact-preview-cache";
import {
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";

import { actionHomeFeedQueryKey } from "@/features/action-home/action-home-query-keys";
import {
  externalConnectionsQueryKey,
  tenantExternalConnectionsQueryKey,
} from "@/features/apps/connected-apps-queries";
import { meetingsQueryKey } from "@/features/memory/memory-queries";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import {
  localModelsQueryKey,
  tenantLocalModelsQueryKey,
} from "@/features/local-models/local-models-queries";
import { tenantModelSourceQueryKey } from "@/features/local-models/model-source-queries";
import { privacyRouterTenantQueryKey } from "@/features/privacy-router/queries";
import {
  antigravityAccountsQueryKey,
  tenantAntigravityAccountsQueryKey,
} from "@/features/local-models/antigravity-accounts-queries";
import {
  localSpeechQueryKey,
  localTtsQueryKey,
  tenantLocalSpeechQueryKey,
  tenantLocalTtsQueryKey,
  voiceSettingsQueryKey,
} from "@/features/voice-settings/voice-settings-query-keys";
import { teamHubDocumentsQueryKey } from "@/features/teamhub/document-queries";
import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubResourceInvalidation,
  TeamHubRoomEvent,
} from "@/features/teamhub/teamhub-types";

import { needsYouInboxQueryKey } from "./action-center/use-needs-you-inbox";
import { recordBatchedRoomCreatedMessages } from "./another-me-arrived";
import { tenantSideChatsQueryKey } from "./side-chat/side-chat-queries";
import { notifySidebarOrganizationInvalidated } from "./sidebar-organization/sidebar-organization-sync";
import {
  anotherMeQueryKey,
  isTenantTeamHubQuery,
  roomBackgroundTasksQueryKey,
  roomContextTelemetryQueryKey,
  roomQueriesKey,
  roomQueryKey,
  roomRoutinesQueryKey,
  routineRunsQueryKey,
  routineRunsQueryPrefix,
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
  tenantRoomActivityQueryKey,
  tenantRoomsQueryKey,
  tenantRoutinesQueryKey,
} from "./room-queries";

export const EVENT_SIGNAL_BATCH_WINDOW_MS = 60;

/**
 * Applies the /v0/events signals to TanStack Query: Room Events and
 * invalidation hints refresh the queries they name, and a resync refreshes
 * every displayed TeamHub query once. Displayed Room timelines follow their
 * own Room cursor subscriptions.
 */
export function TeamHubEventSync() {
  const { events } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  useEffect(() => {
    const batcher = createTeamHubEventSignalBatcher(queryClient);
    const unsubscribe = events.subscribeSignals((signal) => {
      batcher.enqueue(signal);
    });
    return () => {
      unsubscribe();
      batcher.dispose();
    };
  }, [events, queryClient]);

  return null;
}

export interface TeamHubEventSignalBatcher {
  readonly dispose: () => void;
  readonly enqueue: (signal: TeamHubEventSignal) => void;
  readonly flush: () => Promise<void>;
}

/**
 * Coalesces burst SSE invalidation signals over a short batching window so
 * multi-agent event bursts deduplicate overlapping query refreshes before
 * hitting TanStack Query. Security-critical cache clears and synchronous local
 * sidebar notifications still happen immediately on arrival.
 */
export function createTeamHubEventSignalBatcher(
  queryClient: QueryClient,
  windowMs = EVENT_SIGNAL_BATCH_WINDOW_MS,
): TeamHubEventSignalBatcher {
  let pending: TeamHubEventSignal[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const flush = async () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (disposed || pending.length === 0) {
      pending = [];
      return;
    }
    const batch = pending;
    pending = [];
    await applyTeamHubEventSignals(queryClient, batch);
  };

  const enqueue = (signal: TeamHubEventSignal) => {
    if (disposed) return;
    if (signal.type === "resource.invalidated") {
      if (signal.hint.resource === "document-access") {
        // Access may have been revoked: clear retained preview bytes immediately.
        artifactPreviewCache.clear();
      } else if (signal.hint.resource === "sidebar-organization") {
        notifySidebarOrganizationInvalidated(
          signal.hint.id || signal.hint.tenant_id,
        );
        return;
      }
    }
    pending.push(signal);
    if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, windowMs);
    }
  };

  const dispose = () => {
    disposed = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending = [];
  };

  return { dispose, enqueue, flush };
}

export async function applyTeamHubEventSignal(
  queryClient: QueryClient,
  signal: TeamHubEventSignal,
) {
  await applyTeamHubEventSignals(queryClient, [signal]);
}

interface SignalRefreshCollector {
  readonly antigravityKeys: Map<string, QueryKey>;
  readonly documentIds: Set<string>;
  readonly exactKeys: Map<string, QueryKey>;
  readonly invalidateRoomQueriesTenants: Set<string>;
  readonly prefixKeys: Map<string, QueryKey>;
  readonly refreshBackgroundTasksTenants: Set<string>;
  readonly sidebarOrgTargets: Set<string | undefined>;
  clearArtifactPreviews: boolean;
  refreshAllDocuments: boolean;
  streamResync: boolean;
}

function createCollector(): SignalRefreshCollector {
  return {
    antigravityKeys: new Map(),
    clearArtifactPreviews: false,
    documentIds: new Set(),
    exactKeys: new Map(),
    invalidateRoomQueriesTenants: new Set(),
    prefixKeys: new Map(),
    refreshAllDocuments: false,
    refreshBackgroundTasksTenants: new Set(),
    sidebarOrgTargets: new Set(),
    streamResync: false,
  };
}

function serializeQueryKey(queryKey: QueryKey): string {
  return JSON.stringify(queryKey);
}

function addExactKey(collector: SignalRefreshCollector, queryKey: QueryKey) {
  const id = serializeQueryKey(queryKey);
  if (!collector.prefixKeys.has(id)) {
    collector.exactKeys.set(id, queryKey);
  }
}

function addPrefixKey(collector: SignalRefreshCollector, queryKey: QueryKey) {
  const id = serializeQueryKey(queryKey);
  collector.exactKeys.delete(id);
  collector.prefixKeys.set(id, queryKey);
}

function addPrefixKeys(
  collector: SignalRefreshCollector,
  queryKeys: readonly QueryKey[],
) {
  for (const queryKey of queryKeys) {
    addPrefixKey(collector, queryKey);
  }
}

function addAntigravityKey(
  collector: SignalRefreshCollector,
  queryKey: QueryKey,
) {
  collector.antigravityKeys.set(serializeQueryKey(queryKey), queryKey);
}

export async function applyTeamHubEventSignals(
  queryClient: QueryClient,
  signals: readonly TeamHubEventSignal[],
) {
  if (signals.length === 0) return;
  recordBatchedRoomCreatedMessages(signals);
  const collector = createCollector();

  for (const signal of signals) {
    collectSignal(queryClient, signal, collector);
  }

  if (collector.clearArtifactPreviews) {
    // Access may have been revoked: no retained preview bytes outlive it.
    artifactPreviewCache.clear();
  }

  for (const target of collector.sidebarOrgTargets) {
    notifySidebarOrganizationInvalidated(target);
  }

  if (collector.streamResync) {
    if (!collector.sidebarOrgTargets.has(undefined)) {
      notifySidebarOrganizationInvalidated();
    }
    // Inactive queries are marked stale and reload when they mount again.
    await refreshQueriesInBackground(queryClient, {
      predicate: (query) =>
        query.queryKey[0] === "teamhub" ||
        query.queryKey[0] === "privacy-router",
    });
    return;
  }

  const tasks: Promise<unknown>[] = [];

  for (const tenantId of collector.invalidateRoomQueriesTenants) {
    tasks.push(
      queryClient.invalidateQueries({ queryKey: roomQueriesKey(tenantId) }),
    );
  }
  for (const queryKey of collector.exactKeys.values()) {
    tasks.push(
      refreshQueriesInBackground(queryClient, {
        exact: true,
        queryKey,
      }),
    );
  }
  for (const queryKey of collector.prefixKeys.values()) {
    tasks.push(refreshQueriesInBackground(queryClient, { queryKey }));
  }
  for (const queryKey of collector.antigravityKeys.values()) {
    tasks.push(
      refreshQueriesInBackground(queryClient, {
        queryKey,
        predicate: (query) =>
          !isPermanentBackgroundRefreshError(query.state.error),
      }),
    );
  }
  if (collector.refreshAllDocuments) {
    tasks.push(
      refreshQueriesInBackground(queryClient, {
        queryKey: teamHubDocumentsQueryKey,
      }),
    );
  }
  for (const documentId of collector.documentIds) {
    tasks.push(
      refreshQueriesInBackground(queryClient, {
        predicate: (query) => query.queryKey.includes(documentId),
      }),
    );
  }
  for (const tenantId of collector.refreshBackgroundTasksTenants) {
    tasks.push(refreshActiveBackgroundTasks(queryClient, tenantId));
  }

  await Promise.all(tasks);
}

function collectSignal(
  queryClient: QueryClient,
  signal: TeamHubEventSignal,
  collector: SignalRefreshCollector,
) {
  if (signal.type === "stream.resync") {
    collector.streamResync = true;
    return;
  }
  if (signal.type === "room.event") {
    collectRoomEvent(signal.event, collector);
    return;
  }
  if (signal.type === "room.resync") {
    const tenantId = signal.resync.tenant_id;
    addExactKey(collector, tenantRoomsQueryKey(tenantId));
    addPrefixKey(collector, tenantRoomActivityQueryKey(tenantId));
    collectWorkItems(tenantId, collector);
    return;
  }
  collectInvalidation(queryClient, signal.hint, collector);
}

const roomDirectoryEventKinds = new Set([
  "message.created",
  "room.created",
  "room.updated",
  "room.participation.changed",
  "room.deleted",
  "room.member.added",
  "room.member.removed",
  "room.member.role_changed",
]);

// Room Events of a displayed Room; other Rooms arrive as room hints.
function collectRoomEvent(
  event: TeamHubRoomEvent,
  collector: SignalRefreshCollector,
) {
  const tenantId = event.tenant_id;
  if (event.event_type === "room.participation.changed") {
    collector.invalidateRoomQueriesTenants.add(tenantId);
  }
  if (roomDirectoryEventKinds.has(event.event_type)) {
    addExactKey(collector, tenantRoomsQueryKey(tenantId));
    addExactKey(collector, tenantSideChatsQueryKey(tenantId));
  }
  // A message, Run status, or Work Item change updates the Tenant's Room
  // activity immediately so the sidebar stays aligned with active Room Runs
  // and background Tasks.
  if (
    event.event_type === "message.created" ||
    event.event_type === "agent_run.status_changed" ||
    event.event_type === "work_item.changed"
  ) {
    addPrefixKey(collector, tenantRoomActivityQueryKey(tenantId));
    if (event.event_type !== "message.created") {
      addPrefixKey(collector, tenantSideChatsQueryKey(tenantId));
    }
    if (event.event_type !== "work_item.changed") {
      addPrefixKeys(collector, [
        needsYouInboxQueryKey(tenantId),
        actionHomeFeedQueryKey(tenantId),
      ]);
    }
  }
  if (event.event_type === "agent_run.status_changed") {
    addPrefixKeys(collector, [
      privacyRouterTenantQueryKey(tenantId),
      roomContextTelemetryQueryKey(tenantId, event.room_id),
      routineRunsQueryPrefix(tenantId),
    ]);
  }
  if (event.event_type === "card.changed") {
    addPrefixKeys(collector, [
      needsYouInboxQueryKey(tenantId),
      actionHomeFeedQueryKey(tenantId),
    ]);
  }
  if (event.event_type === "work_item.changed") {
    collectWorkItems(tenantId, collector);
  }
  if (event.event_type === "routine.changed") {
    addPrefixKeys(collector, [
      roomRoutinesQueryKey(tenantId, event.room_id),
      tenantRoutinesQueryKey(tenantId),
      event.payload.kind === "routine.changed" && event.payload.routine_id
        ? routineRunsQueryKey(tenantId, event.payload.routine_id)
        : routineRunsQueryPrefix(tenantId),
    ]);
  } else if (
    event.event_type === "room.updated" ||
    event.event_type === "room.deleted" ||
    event.event_type === "room.participation.changed"
  ) {
    addPrefixKey(collector, tenantRoutinesQueryKey(tenantId));
  }
}

function collectInvalidation(
  queryClient: QueryClient,
  hint: TeamHubResourceInvalidation,
  collector: SignalRefreshCollector,
) {
  const tenantId = hint.tenant_id;
  switch (hint.resource) {
    case "room":
      // A Room the stream follows by cursor sends Room Events, not hints, so
      // a hint names a Room shown without one, such as a Room the Account
      // left; rereading it is how that view learns of a rejoin.
      addExactKey(collector, tenantRoomsQueryKey(tenantId));
      addExactKey(collector, tenantSideChatsQueryKey(tenantId));
      addExactKey(collector, roomQueryKey(tenantId, hint.id));
      collectAgentStatus(tenantId, collector);
      collectWorkItems(tenantId, collector);
      addPrefixKey(collector, tenantRoutinesQueryKey(tenantId));
      if (hint.id) {
        addPrefixKey(collector, roomRoutinesQueryKey(tenantId, hint.id));
      }
      collector.refreshBackgroundTasksTenants.add(tenantId);
      return;
    case "directory":
      addPrefixKeys(collector, [
        tenantActorsQueryKey(tenantId),
        tenantAgentsQueryKey(tenantId),
        // Room rows carry their Direct peer's name, so a renamed Actor
        // renames its Chat row too.
        tenantRoomsQueryKey(tenantId),
        // Local models views list which Agents use each model.
        tenantLocalModelsQueryKey(tenantId),
        ...findQueryKeys(
          queryClient,
          (queryKey) =>
            queryKey.length === 5 &&
            isTenantTeamHubQuery(queryKey, tenantId) &&
            queryKey[2] === "room" &&
            queryKey[4] === "members",
        ),
      ]);
      collectAgentStatus(tenantId, collector);
      return;
    case "room-run-status":
      addPrefixKeys(collector, [
        tenantRoomActivityQueryKey(tenantId),
        tenantSideChatsQueryKey(tenantId),
        needsYouInboxQueryKey(tenantId),
        actionHomeFeedQueryKey(tenantId),
        routineRunsQueryPrefix(tenantId),
        ...(hint.id ? [roomContextTelemetryQueryKey(tenantId, hint.id)] : []),
      ]);
      return;
    case "herdr-core":
      addPrefixKey(collector, needsYouInboxQueryKey(tenantId));
      return;
    case "room-background-tasks":
      addPrefixKey(collector, roomBackgroundTasksQueryKey(tenantId, hint.id));
      return;
    case "room-activity-summaries":
      // Handled directly by RoomRealtimeSync into the lightweight in-memory
      // activity-summary store without refetching the Room message list.
      return;
    case "agents":
    case "computers": {
      const queries: QueryKey[] = [
        localComputersQueryKey(tenantId),
        tenantLocalModelsQueryKey(tenantId),
      ];
      if (hint.resource === "computers") {
        queries.push(
          tenantModelSourceQueryKey(tenantId),
          tenantLocalSpeechQueryKey(tenantId),
          tenantLocalTtsQueryKey(tenantId),
          privacyRouterTenantQueryKey(tenantId),
        );
        addAntigravityKey(
          collector,
          tenantAntigravityAccountsQueryKey(tenantId),
        );
      }
      collectAgentStatus(tenantId, collector);
      // A Local models view carries its Computer's connection and the
      // Agents that use each model; only computer hints affect model-source.
      addPrefixKeys(collector, queries);
      return;
    }
    case "local-models":
      addPrefixKey(collector, localModelsQueryKey(tenantId, hint.id));
      addAntigravityKey(
        collector,
        antigravityAccountsQueryKey(tenantId, hint.id),
      );
      return;
    case "local-speech":
      addPrefixKeys(collector, [
        localSpeechQueryKey(tenantId, hint.id),
        voiceSettingsQueryKey(tenantId),
      ]);
      return;
    case "local-tts":
      addPrefixKeys(collector, [
        localTtsQueryKey(tenantId, hint.id),
        voiceSettingsQueryKey(tenantId),
      ]);
      return;
    case "meetings":
      // The open reader and all chat cards share this collection prefix.
      addPrefixKey(collector, meetingsQueryKey(tenantId));
      return;
    case "another-me":
      // A new Another Me joins the directory and brings its Chat; a
      // change in its failed background calls shows in its Chat banner.
      addPrefixKeys(collector, [
        anotherMeQueryKey(tenantId),
        tenantActorsQueryKey(tenantId),
        tenantAgentsQueryKey(tenantId),
        tenantRoomsQueryKey(tenantId),
      ]);
      collectAgentStatus(tenantId, collector);
      return;
    case "connections":
      addPrefixKeys(collector, [
        externalConnectionsQueryKey(),
        tenantExternalConnectionsQueryKey(tenantId),
        tenantRoutinesQueryKey(tenantId),
        actionHomeFeedQueryKey(tenantId),
      ]);
      return;
    case "work-items":
      collectWorkItems(tenantId, collector);
      collector.refreshBackgroundTasksTenants.add(tenantId);
      collectAgentStatus(tenantId, collector);
      return;
    case "document-access":
      collector.clearArtifactPreviews = true;
      collector.refreshAllDocuments = true;
      collector.documentIds.add(hint.id);
      return;
    case "document":
      collector.refreshAllDocuments = true;
      collector.documentIds.add(hint.id);
      return;
    case "sidebar-organization":
      collector.sidebarOrgTargets.add(hint.id || tenantId);
      return;
  }
}

// Agent availability and Room activity.
function collectAgentStatus(
  tenantId: string,
  collector: SignalRefreshCollector,
) {
  addPrefixKeys(collector, [
    tenantAgentAvailabilityQueryKey(tenantId),
    tenantRoomActivityQueryKey(tenantId),
  ]);
}

// The Work Item dashboard, details, Task lists, Needs You inbox, and Action Desk of the Tenant.
function collectWorkItems(tenantId: string, collector: SignalRefreshCollector) {
  addPrefixKeys(collector, [
    ["teamhub", tenantId, "work-items"],
    ["teamhub", tenantId, "tasks"],
    needsYouInboxQueryKey(tenantId),
    actionHomeFeedQueryKey(tenantId),
  ]);
}

// Refresh open Room background-task pills only while they display running
// Tasks, so Task completion/cancellation hints clear them without adding extra
// requests to idle Rooms.
function refreshActiveBackgroundTasks(
  queryClient: QueryClient,
  tenantId: string,
) {
  const queryKeys = queryClient
    .getQueryCache()
    .findAll({
      predicate: (query) => {
        const { queryKey } = query;
        if (
          queryKey.length !== 4 ||
          queryKey[0] !== "teamhub" ||
          queryKey[1] !== tenantId ||
          queryKey[3] !== "background-tasks"
        ) {
          return false;
        }
        const data = query.state.data as
          | { items?: readonly unknown[] }
          | undefined;
        return Boolean(data?.items?.length);
      },
    })
    .map((query) => query.queryKey);
  if (queryKeys.length === 0) return Promise.resolve();
  return refreshActiveQueries(queryClient, queryKeys);
}

function findQueryKeys(
  queryClient: QueryClient,
  matches: (queryKey: QueryKey) => boolean,
) {
  return queryClient
    .getQueryCache()
    .findAll({ predicate: (query) => matches(query.queryKey) })
    .map((query) => query.queryKey);
}

async function refreshActiveQueries(
  queryClient: QueryClient,
  queryKeys: readonly QueryKey[],
) {
  await Promise.all(
    queryKeys.map((queryKey) =>
      refreshQueriesInBackground(queryClient, { queryKey }),
    ),
  );
}
