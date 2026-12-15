/** A tree row, only as far as Back needs to find the open file's folder. */
export interface LibraryBackItem {
  document_id?: string;
  node_kind: string;
  parent_id?: string;
}

export interface LibraryBackContext {
  pathname?: string;
  sharedItems?: readonly LibraryBackItem[];
}

function isMeetingsLibraryPath(pathname: string): boolean {
  const rest = pathname.match(/^\/t\/[^/]+\/library(?=\/|$)(.*)$/)?.[1];
  if (!rest) return false;
  return (
    rest.startsWith("/meetings") ||
    rest.startsWith("/meeting-reminders") ||
    rest.startsWith("/meeting-story") ||
    rest.startsWith("/carry-decision") ||
    rest.startsWith("/up-next")
  );
}

/**
 * Library home, or the originating collection and folder (My pages folder,
 * Shared with me tab/folder, or Meetings tab) that holds the open view.
 */
export function libraryFolderBackPath(
  tenantId: string,
  items: readonly LibraryBackItem[],
  documentId: string | undefined,
  context?: LibraryBackContext,
): string {
  const home = `/t/${encodeURIComponent(tenantId)}/library`;
  if (context?.pathname && isMeetingsLibraryPath(context.pathname)) {
    return `${home}?tab=meetings`;
  }
  if (!documentId) return home;
  const ownedPlacement = (Array.isArray(items) ? items : []).find(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      item.node_kind === "document" &&
      item.document_id === documentId,
  );
  if (ownedPlacement) {
    return ownedPlacement.parent_id
      ? `${home}?folder=${encodeURIComponent(ownedPlacement.parent_id)}`
      : home;
  }
  const sharedPlacement = (
    Array.isArray(context?.sharedItems) ? context.sharedItems : []
  ).find(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      item.node_kind === "document" &&
      item.document_id === documentId,
  );
  if (sharedPlacement) {
    return sharedPlacement.parent_id
      ? `${home}?tab=shared&folder=${encodeURIComponent(sharedPlacement.parent_id)}`
      : `${home}?tab=shared`;
  }
  return home;
}
