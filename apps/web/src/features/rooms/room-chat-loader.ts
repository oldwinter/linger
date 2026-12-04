import { lazy } from "react";

const pendingRoomChatLoads = new Set<Promise<void>>();

function loadRoomChatModule() {
  const load = import("./chat/room-chat");
  const settled = load
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      pendingRoomChatLoads.delete(settled);
    });
  pendingRoomChatLoads.add(settled);
  return load;
}

/** Preloads the Room chat chunk without surfacing rejections to route loaders. */
export function preloadRoomChat(): Promise<unknown> {
  return loadRoomChatModule().catch(() => {});
}

/** Waits for in-flight Room chat chunk loads to settle before teardown. */
export async function waitForPendingRoomChatPreloads(): Promise<void> {
  while (pendingRoomChatLoads.size > 0) {
    await Promise.all([...pendingRoomChatLoads]);
  }
}

export const LazyRoomChat = lazy(async () => ({
  default: (await loadRoomChatModule()).RoomChat,
}));
