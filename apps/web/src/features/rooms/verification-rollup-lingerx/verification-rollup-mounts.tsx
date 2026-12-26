import {
  type InfiniteData,
  QueryClientContext,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import { useInRouterContext, useNavigate } from "react-router";

import type {
  TeamHubMessagePage,
  TeamHubRoom,
  TeamHubRoomBackgroundTask,
  TeamHubSideChatSummary,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

interface CachedIdentitySnapshot {
  readonly account?: { readonly id?: string };
}

import { roomMessagesQueryKey, teamHubIdentityQueryKey } from "../room-queries";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { VerificationRollupCard } from "./verification-rollup-card";
import {
  buildReturnToSourceNavigation,
  type ReturnToSourceNavigation,
  stageVerificationFollowUp,
} from "./verification-rollup-followup-store";
import {
  buildVerificationRollupProjection,
  type VerificationCheckItem,
} from "./verification-rollup-model";

function subscribeOnlineStatus(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

function getNavigatorOfflineSnapshot(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function useNavigatorOffline(): boolean {
  return useSyncExternalStore(
    subscribeOnlineStatus,
    getNavigatorOfflineSnapshot,
    () => false,
  );
}

function RouterAwareVerificationRollupCard({
  className,
  fallbackNavigate,
  onStageAndNavigate,
  projection,
}: {
  readonly className?: string;
  readonly fallbackNavigate?: (item: VerificationCheckItem) => void;
  readonly onStageAndNavigate: (
    item: VerificationCheckItem,
    routerNavigate?: (nav: ReturnToSourceNavigation) => void,
  ) => void;
  readonly projection: ReturnType<typeof buildVerificationRollupProjection>;
}) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return (
      <RouterBoundVerificationRollupCard
        className={className}
        onStageAndNavigate={onStageAndNavigate}
        projection={projection}
      />
    );
  }
  return (
    <VerificationRollupCard
      className={className}
      onReturnToSource={(item) => {
        onStageAndNavigate(item);
        fallbackNavigate?.(item);
      }}
      projection={projection}
    />
  );
}

function RouterBoundVerificationRollupCard({
  className,
  onStageAndNavigate,
  projection,
}: {
  readonly className?: string;
  readonly onStageAndNavigate: (
    item: VerificationCheckItem,
    routerNavigate?: (nav: ReturnToSourceNavigation) => void,
  ) => void;
  readonly projection: ReturnType<typeof buildVerificationRollupProjection>;
}) {
  const navigate = useNavigate();
  const handleReturnToSource = useCallback(
    (item: VerificationCheckItem) => {
      onStageAndNavigate(item, (nav) => {
        void navigate(nav.href, { state: nav.state });
      });
    },
    [navigate, onStageAndNavigate],
  );
  return (
    <VerificationRollupCard
      className={className}
      onReturnToSource={handleReturnToSource}
      projection={projection}
    />
  );
}

export interface SideChatVerificationRollupProps {
  readonly currentRoom: TeamHubRoom;
  readonly defaultSideChatTitle: string;
  readonly directRoomId: string;
  readonly runningRoomIds: readonly string[];
  readonly sideChats: readonly TeamHubSideChatSummary[];
  readonly tenantId: string;
}

/**
 * Lazy-mounted verification rollup bar for `SideChatStrip`.
 * Strictly zero-network: reads ONLY already-cached React Query message pages
 * and identity from `queryClient.getQueryData`.
 */
export function SideChatVerificationRollup({
  currentRoom,
  defaultSideChatTitle,
  directRoomId,
  runningRoomIds,
  sideChats,
  tenantId,
}: SideChatVerificationRollupProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const isOffline = useNavigatorOffline();

  const accountId =
    queryClient.getQueryData<CachedIdentitySnapshot>(teamHubIdentityQueryKey)
      ?.account?.id ?? "";

  // Only treat the parent room as archived when viewing the parent room itself;
  // individual child side-chats already carry their own `sideChat.archived_at`,
  // so viewing an archived side-chat never disables active sibling side-chats.
  const parentRoomArchived =
    !currentRoom.side_chat_of_room_id && Boolean(currentRoom.archived_at);
  const canComposeParent =
    !parentRoomArchived &&
    !currentRoom.direct_peer_archived &&
    currentRoom.direct_peer_active !== false &&
    currentRoom.participation !== "left" &&
    !currentRoom.channel;

  const cachedMessagesByRoomId = useMemo(() => {
    const map = new Map<string, InfiniteData<TeamHubMessagePage> | undefined>();
    for (const item of sideChats) {
      map.set(
        item.id,
        queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(
          roomMessagesQueryKey(tenantId, item.id),
        ),
      );
    }
    return map;
  }, [queryClient, sideChats, tenantId]);

  const projection = useMemo(
    () =>
      buildVerificationRollupProjection({
        accountId,
        cachedMessagesByRoomId,
        canCompose: canComposeParent,
        defaultSideChatTitle,
        isOffline,
        roomArchived: parentRoomArchived,
        roomId: directRoomId,
        runningRoomIds,
        scopeMode: "room",
        sideChats,
        tenantId,
      }),
    [
      accountId,
      cachedMessagesByRoomId,
      canComposeParent,
      defaultSideChatTitle,
      directRoomId,
      isOffline,
      parentRoomArchived,
      runningRoomIds,
      sideChats,
      tenantId,
    ],
  );

  const handleReturnToSource = useCallback(
    (item: VerificationCheckItem) => {
      if (!item.canFollowUp || !item.evidenceAnchor.roomId) return;
      const nav = buildReturnToSourceNavigation({
        messageId: item.evidenceAnchor.messageId,
        roomId: item.evidenceAnchor.roomId,
        tenantId,
      });
      if (item.evidenceAnchor.message) {
        stageVerificationFollowUp({
          accountId,
          helperName: item.helperName,
          jumpNonce: nav.state.sourceJumpNonce,
          message: item.evidenceAnchor.message,
          roomId: item.evidenceAnchor.roomId,
          tenantId,
        });
      }
      void navigate(nav.href, { state: nav.state });
    },
    [accountId, navigate, tenantId],
  );

  return (
    <VerificationRollupCard
      onReturnToSource={handleReturnToSource}
      projection={projection}
    />
  );
}

export interface HandoffVerificationRollupProps {
  readonly accountId?: string;
  readonly failedRooms: readonly TenantFailedRoomRun[];
  readonly onClosePanel?: () => void;
  readonly onOpenConversation?: (roomId: string) => void;
  readonly pendingDecisionWorkItemIds?: ReadonlySet<string>;
  readonly runningTasks: readonly TenantRunningTask[];
  readonly tenantId: string;
  readonly workItems: readonly TeamHubWorkItem[];
}

/**
 * Lazy-mounted verification rollup card for `HandoffBriefPanel`.
 * Purely projects existing Activity Center props with zero network calls and
 * works safely both inside and outside React Router / QueryClient contexts.
 */
export function HandoffVerificationRollup({
  accountId,
  failedRooms,
  onClosePanel,
  onOpenConversation,
  pendingDecisionWorkItemIds,
  runningTasks,
  tenantId,
  workItems,
}: HandoffVerificationRollupProps) {
  const queryClient = useContext(QueryClientContext);
  const isOffline = useNavigatorOffline();
  const resolvedAccountId =
    accountId?.trim() ||
    queryClient?.getQueryData<CachedIdentitySnapshot>(teamHubIdentityQueryKey)
      ?.account?.id ||
    "";

  const projection = useMemo(
    () =>
      buildVerificationRollupProjection({
        accountId: resolvedAccountId,
        canCompose: Boolean(onOpenConversation),
        failedRooms,
        isOffline,
        pendingDecisionWorkItemIds,
        roomId: `handoff:${tenantId}`,
        runningTasks,
        scopeMode: "tenant_handoff",
        tenantId,
        workItems,
      }),
    [
      failedRooms,
      isOffline,
      onOpenConversation,
      pendingDecisionWorkItemIds,
      resolvedAccountId,
      runningTasks,
      tenantId,
      workItems,
    ],
  );

  const handleStageAndNavigate = useCallback(
    (
      item: VerificationCheckItem,
      routerNavigate?: (nav: ReturnToSourceNavigation) => void,
    ) => {
      if (!item.canFollowUp || !item.evidenceAnchor.roomId) return;
      const nav = buildReturnToSourceNavigation({
        messageId: item.evidenceAnchor.messageId,
        roomId: item.evidenceAnchor.roomId,
        tenantId,
      });
      if (item.evidenceAnchor.message && resolvedAccountId) {
        stageVerificationFollowUp({
          accountId: resolvedAccountId,
          helperName: item.helperName,
          jumpNonce: nav.state.sourceJumpNonce,
          message: item.evidenceAnchor.message,
          roomId: item.evidenceAnchor.roomId,
          tenantId,
        });
      }
      if (routerNavigate && item.evidenceAnchor.messageId) {
        routerNavigate(nav);
        onClosePanel?.();
        return;
      }
      onOpenConversation?.(item.evidenceAnchor.roomId);
    },
    [onClosePanel, onOpenConversation, resolvedAccountId, tenantId],
  );

  return (
    <RouterAwareVerificationRollupCard
      className="border-b-0 bg-transparent px-0 py-0"
      onStageAndNavigate={handleStageAndNavigate}
      projection={projection}
    />
  );
}

export interface TopologyVerificationRollupProps {
  readonly backgroundTasks: readonly TeamHubRoomBackgroundTask[];
  readonly roomId: string;
  readonly tenantId: string;
  readonly workItems: readonly TeamHubWorkItem[];
}

/**
 * Lazy-mounted verification rollup bar for `LiveTopologyView` when a room has
 * >= 2 delegated tasks/work items. Zero extra network requests.
 */
export function TopologyVerificationRollup({
  backgroundTasks,
  roomId,
  tenantId,
  workItems,
}: TopologyVerificationRollupProps) {
  const queryClient = useQueryClient();
  const isOffline = useNavigatorOffline();
  const accountId =
    queryClient.getQueryData<CachedIdentitySnapshot>(teamHubIdentityQueryKey)
      ?.account?.id ?? "";

  const cachedMessagesByRoomId = useMemo(() => {
    const map = new Map<string, InfiniteData<TeamHubMessagePage> | undefined>();
    const roomIds = new Set<string>([roomId]);
    for (const wi of workItems) {
      if (wi.work_room_id) roomIds.add(wi.work_room_id);
      if (wi.origin_room_id) roomIds.add(wi.origin_room_id);
    }
    for (const id of roomIds) {
      map.set(
        id,
        queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(
          roomMessagesQueryKey(tenantId, id),
        ),
      );
    }
    return map;
  }, [queryClient, roomId, tenantId, workItems]);

  const projection = useMemo(
    () =>
      buildVerificationRollupProjection({
        accountId,
        backgroundTasks,
        cachedMessagesByRoomId,
        canCompose: true,
        isOffline,
        roomId,
        scopeMode: "room",
        tenantId,
        workItems,
      }),
    [
      accountId,
      backgroundTasks,
      cachedMessagesByRoomId,
      isOffline,
      roomId,
      tenantId,
      workItems,
    ],
  );

  const handleStageAndNavigate = useCallback(
    (
      item: VerificationCheckItem,
      routerNavigate?: (nav: ReturnToSourceNavigation) => void,
    ) => {
      if (!item.canFollowUp || !item.evidenceAnchor.roomId) return;
      const nav = buildReturnToSourceNavigation({
        messageId: item.evidenceAnchor.messageId,
        roomId: item.evidenceAnchor.roomId,
        tenantId,
      });
      if (item.evidenceAnchor.message) {
        stageVerificationFollowUp({
          accountId,
          helperName: item.helperName,
          jumpNonce: nav.state.sourceJumpNonce,
          message: item.evidenceAnchor.message,
          roomId: item.evidenceAnchor.roomId,
          tenantId,
        });
      }
      routerNavigate?.(nav);
    },
    [accountId, tenantId],
  );

  return (
    <RouterAwareVerificationRollupCard
      className="mx-3 mb-2.5 border-b-0 bg-transparent px-0 py-0"
      onStageAndNavigate={handleStageAndNavigate}
      projection={projection}
    />
  );
}
