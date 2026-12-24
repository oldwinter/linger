import { createElement, lazy, useState, type ComponentType } from "react";

const pendingRoomChatLoads = new Set<Promise<void>>();
let loadedRoomChat: ComponentType | undefined;
let roomChatModule: Promise<typeof import("./chat/room-chat")> | undefined;

function loadRoomChatModule() {
  if (!roomChatModule) {
    const load = import("./chat/room-chat").then(
      (module) => {
        loadedRoomChat = module.RoomChat;
        return module;
      },
      (error: unknown) => {
        roomChatModule = undefined;
        throw error;
      },
    );
    roomChatModule = load;
    // Start the composer alongside the route. Waiting for the timeline to mount
    // puts it behind background module requests on cold connections.
    const settled = Promise.allSettled([
      load,
      import("./chat/room-chat-composer-section"),
    ]).then(() => {
      pendingRoomChatLoads.delete(settled);
    });
    pendingRoomChatLoads.add(settled);
  }
  return roomChatModule;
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

const LazyRoomChatFallback = lazy(async () => ({
  default: (await loadRoomChatModule()).RoomChat,
}));

/**
 * Renders the warmed RoomChat export directly when preloaded, avoiding
 * React.lazy's first-mount Suspense tick while keeping the chunk lazy.
 */
export function LazyRoomChat() {
  const [Component] = useState<ComponentType>(
    () => loadedRoomChat ?? LazyRoomChatFallback,
  );
  return createElement(Component);
}
