/**
 * Shared sizing, row classes, and route helpers for Library and Wiki sidebar
 * collections (My pages, Shared with me, Meetings, and Wiki directory entries).
 */
export const WORKSPACE_HEADING_ICON_SIZE = 14;

/**
 * A top-level navigation row in a secondary sidebar (Wiki directory, Work
 * sidebar). Same 36px height, 14px/18px label and muted tone as the Library
 * collection rows, so every secondary sidebar reads as one system.
 */
export const workspaceNavRowClass =
  "flex h-9 w-full items-center gap-2 rounded-lg px-2 text-sm leading-[18px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none";

export const workspaceNavRowCurrentClass = "bg-app-selected text-app-ink";

export const workspaceNavRowIdleClass =
  "text-app-muted hover:bg-app-hover hover:text-app-ink";

/** Compact disclosure chevron beside a unified Library collection link. */
export const workspaceHeadingChevronClass =
  "flex size-6 max-sm:size-11 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none";

/** Collection view-switching link paired with its disclosure chevron. */
export const workspaceHeadingLinkClass =
  "flex h-9 max-sm:min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-sm leading-[18px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none";

export const workspaceHeadingActionClass =
  "mr-1 flex size-8 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus";

/** Folder chevrons, and the gap files keep where a chevron would sit. */
export const WORKSPACE_TREE_CHEVRON_SIZE = 14;

export type LibraryCollectionTab = "owned" | "shared" | "meetings" | "gallery";

export function libraryCollectionPath(
  tenantId: string,
  tab: LibraryCollectionTab,
): string {
  const base = `/t/${encodeURIComponent(tenantId)}/library`;
  return tab === "owned" ? base : `${base}?tab=${tab}`;
}

export function isLibraryCollectionCurrent(
  pathname: string,
  search: string,
  tenantId: string,
  tab: LibraryCollectionTab,
): boolean {
  const base = `/t/${encodeURIComponent(tenantId)}/library`;
  if (tab === "gallery" && pathname === `${base}/gallery`) return true;
  if (pathname !== base) return false;
  const activeTab = new URLSearchParams(search).get("tab");
  const normalizedTab: LibraryCollectionTab =
    activeTab === "shared" ||
    activeTab === "meetings" ||
    activeTab === "gallery"
      ? activeTab
      : "owned";
  return normalizedTab === tab;
}
