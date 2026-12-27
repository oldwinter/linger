import type { ComponentType } from "react";

const pendingRoomShellLoads = new Set<Promise<void>>();
let roomShellForTest: ComponentType | null = null;

export function setRoomShellComponentForTest(override: ComponentType | null) {
  roomShellForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    roomShellForTest = null;
  });
}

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
  if (import.meta.env.MODE === "test" && roomShellForTest !== null) {
    return Promise.resolve();
  }
  return loadRoomShellModule().catch(() => {});
}

/** Waits for in-flight Room shell chunk loads to settle before teardown. */
export async function waitForPendingRoomShellPreloads(): Promise<void> {
  while (pendingRoomShellLoads.size > 0) {
    await Promise.all([...pendingRoomShellLoads]);
  }
}

export async function loadRoomShellRoute() {
  if (import.meta.env.MODE === "test" && roomShellForTest !== null) {
    return { Component: roomShellForTest };
  }
  return { Component: (await loadRoomShellModule()).RoomShell };
}
