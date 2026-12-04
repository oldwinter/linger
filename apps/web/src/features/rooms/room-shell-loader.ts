const pendingRoomShellLoads = new Set<Promise<void>>();

function loadRoomShellModule() {
  const load = import("./room-shell");
  const settled = load
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      pendingRoomShellLoads.delete(settled);
    });
  pendingRoomShellLoads.add(settled);
  return load;
}

/** Preloads the Room shell chunk without surfacing rejections to route loaders. */
export function preloadRoomShell(): Promise<unknown> {
  return loadRoomShellModule().catch(() => {});
}

/** Waits for in-flight Room shell chunk loads to settle before teardown. */
export async function waitForPendingRoomShellPreloads(): Promise<void> {
  while (pendingRoomShellLoads.size > 0) {
    await Promise.all([...pendingRoomShellLoads]);
  }
}

export async function loadRoomShellRoute() {
  return { Component: (await loadRoomShellModule()).RoomShell };
}
