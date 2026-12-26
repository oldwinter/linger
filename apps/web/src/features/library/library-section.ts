import type { LibrarySection } from "./library-sidebar";

/**
 * Which Library section a path shows. Kept apart from the lazy layout so the
 * route loading placeholder, on the initial graph, draws the same chrome.
 */
export function workspaceSection(pathname: string): LibrarySection | null {
  const rest = pathname.match(/^\/t\/[^/]+\/library(?=\/|$)(.*)$/)?.[1];
  if (rest === undefined) return null;
  if (
    rest.startsWith("/wiki") ||
    rest.startsWith("/remembered") ||
    rest.startsWith("/introduction") ||
    rest === "/life" ||
    rest.startsWith("/life/")
  ) {
    return "wiki";
  }
  // This day and Image Gallery sit beside the Library sidebar like the Library overview.
  if (rest === "/day" || rest === "/gallery" || rest.startsWith("/gallery/"))
    return "overview";
  // An open meeting, its reminders/story subpages, carrying a decision, and up-next keep the Library sidebar beside them.
  if (
    rest.startsWith("/meetings") ||
    rest.startsWith("/meeting-reminders") ||
    rest.startsWith("/meeting-story") ||
    rest.startsWith("/carry-decision") ||
    rest.startsWith("/up-next")
  )
    return null;
  return "overview";
}

/** Library overview, Wiki, open Documents, and Meetings all keep a persistent secondary sidebar. */
export function sectionHasSidebar(_section: LibrarySection | null) {
  return true;
}
