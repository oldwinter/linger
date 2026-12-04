function loadRoomShellModule() {
  return import("./room-shell");
}

/** Preloads the Room shell chunk without surfacing rejections to route loaders. */
export function preloadRoomShell(): Promise<unknown> {
  return loadRoomShellModule().catch(() => {});
}

export async function loadRoomShellRoute() {
  return { Component: (await loadRoomShellModule()).RoomShell };
}
