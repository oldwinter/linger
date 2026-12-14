const pendingRoomSurfaceLoads = new Set<Promise<void>>();
let roomSurfaceModule: Promise<typeof import("./room-surface")> | undefined;

function loadRoomSurfaceModule() {
  if (!roomSurfaceModule) {
    const load = import("./room-surface").catch((error: unknown) => {
      roomSurfaceModule = undefined;
      throw error;
    });
    roomSurfaceModule = load;
    const settled = load
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        pendingRoomSurfaceLoads.delete(settled);
      });
    pendingRoomSurfaceLoads.add(settled);
  }
  return roomSurfaceModule;
}

/** Preloads the Room surface chunk without surfacing rejections to callers. */
export function preloadRoomSurface(): Promise<unknown> {
  return loadRoomSurfaceModule().catch(() => {});
}

/** Waits for in-flight Room surface chunk loads to settle before teardown. */
export async function waitForPendingRoomSurfacePreloads(): Promise<void> {
  while (pendingRoomSurfaceLoads.size > 0) {
    await Promise.all([...pendingRoomSurfaceLoads]);
  }
}

export async function loadRoomSurfaceRoute() {
  return { Component: (await loadRoomSurfaceModule()).RoomSurface };
}
