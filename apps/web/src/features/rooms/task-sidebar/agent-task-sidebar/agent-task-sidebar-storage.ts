const PINNED_STORAGE_PREFIX = "linger.agent-task-sidebar.pinned.v1:";

function pinnedStorageKey(accountId: string): string {
  return `${PINNED_STORAGE_PREFIX}${encodeURIComponent(accountId || "default")}`;
}

export function readAgentTaskSidebarPinned(accountId: string): boolean {
  try {
    return (
      globalThis.localStorage?.getItem(pinnedStorageKey(accountId)) === "1"
    );
  } catch {
    return false;
  }
}

export function writeAgentTaskSidebarPinned(
  accountId: string,
  pinned: boolean,
): void {
  try {
    globalThis.localStorage?.setItem(
      pinnedStorageKey(accountId),
      pinned ? "1" : "0",
    );
  } catch {
    // Session-only fallback when storage is unavailable.
  }
}
