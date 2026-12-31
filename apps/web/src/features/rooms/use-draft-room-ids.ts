import { useMemo, useSyncExternalStore } from "react";
import {
  draftKeysByRoom,
  isRoomComposerDraftKey,
  draftStorageEntries,
  subscribeRoomComposerDrafts,
} from "./room-drafts";

export function useDraftRoomIds(
  accountId: string | undefined,
  tenantId: string,
) {
  const store = useMemo(() => {
    let ids = new Set<string>();
    const subscribe = (notify: () => void) => {
      if (!accountId) return () => undefined;
      const read = () =>
        draftKeysByRoom(draftStorageEntries(), accountId, tenantId);
      let keys = read();
      ids = new Set(keys.keys());
      const onStorage = (event: StorageEvent) => {
        if (event.key !== null && !isRoomComposerDraftKey(event.key)) return;
        keys = read();
        ids = new Set(keys.keys());
        notify();
      };
      window.addEventListener("storage", onStorage);
      const unsubscribe = subscribeRoomComposerDrafts((change) => {
        if (!change) {
          keys = read();
        } else {
          const { scope, key, hasText } = change;
          if (
            scope.memoryOnly ||
            scope.accountId !== accountId ||
            scope.tenantId !== tenantId
          )
            return;
          const { roomId } = scope;
          const drafts = keys.get(roomId);
          if (hasText) {
            if (drafts) {
              drafts.add(key);
              return;
            }
            keys.set(roomId, new Set([key]));
          } else {
            if (!drafts?.delete(key) || drafts.size) return;
            keys.delete(roomId);
          }
        }
        ids = new Set(keys.keys());
        notify();
      });
      return () => {
        window.removeEventListener("storage", onStorage);
        unsubscribe();
      };
    };
    return { subscribe, getSnapshot: () => ids };
  }, [accountId, tenantId]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
