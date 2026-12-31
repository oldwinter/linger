import { useMemo, useSyncExternalStore } from "react";

import {
  createRoomComposerDraftStore,
  createStoredLocalQueueStore,
  EMPTY_COMPOSER_DRAFT,
  type LocalQueuePresenceScope,
  type RoomComposerDraft,
  type RoomDraftScope,
  type StoredLocalQueueStore,
} from "./room-drafts";

const DISABLED_LOCAL_QUEUE_STORE: StoredLocalQueueStore = {
  getSnapshot: () => false,
  subscribe: () => () => undefined,
};

function getFalseSnapshot(): boolean {
  return false;
}

/**
 * Selects a value from the subscribed parsed-draft snapshot cache without
 * reading browser storage or parsing JSON on streaming re-renders.
 */
export function useRoomComposerDraft<T>(
  scope: RoomDraftScope,
  select: (draft: RoomComposerDraft) => T,
): T {
  const memoryOnly = Boolean(scope.memoryOnly);
  const store = useMemo(
    () =>
      createRoomComposerDraftStore({
        accountId: scope.accountId,
        memoryOnly,
        roomId: scope.roomId,
        tenantId: scope.tenantId,
        ...(scope.threadId ? { threadId: scope.threadId } : {}),
      }),
    [scope.accountId, memoryOnly, scope.roomId, scope.tenantId, scope.threadId],
  );
  return useSyncExternalStore(
    store.subscribe,
    () => select(store.getSnapshot()),
    () => select(EMPTY_COMPOSER_DRAFT),
  );
}

/**
 * Subscribes to whether a Room scope currently holds a persisted local queue
 * without touching browser storage on streaming re-renders or memory-only rooms.
 */
export function useHasStoredLocalQueue(
  scope: LocalQueuePresenceScope,
  enabled = true,
  includeOwnerMismatch = true,
): boolean {
  const sideChatId = scope.sideChatId ?? null;
  const store = useMemo(
    () =>
      enabled
        ? createStoredLocalQueueStore(
            {
              accountId: scope.accountId,
              roomId: scope.roomId,
              sideChatId,
              tenantId: scope.tenantId,
            },
            includeOwnerMismatch,
          )
        : DISABLED_LOCAL_QUEUE_STORE,
    [
      enabled,
      includeOwnerMismatch,
      scope.accountId,
      scope.roomId,
      sideChatId,
      scope.tenantId,
    ],
  );
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    getFalseSnapshot,
  );
}
