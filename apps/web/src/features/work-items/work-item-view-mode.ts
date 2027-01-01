export type WorkItemViewMode = "board" | "factory" | "list";

export const DEFAULT_WORK_ITEM_VIEW_MODE: WorkItemViewMode = "list";

export const WORK_ITEM_VIEW_MODE_STORAGE_KEY = "linger:dashboard:view-mode";

export type WorkItemDashboardScope = "active" | "completed" | "all";

export const DEFAULT_WORK_ITEM_DASHBOARD_SCOPE: WorkItemDashboardScope =
  "active";

/** Reads an explicit Dashboard view mode from a URL query parameter, or undefined when omitted. */
export function parseExplicitWorkItemViewMode(
  value: string | null | undefined,
): WorkItemViewMode | undefined {
  if (value === "board" || value === "factory" || value === "list") {
    return value;
  }
  return undefined;
}

/** Reads the Dashboard view mode from a URL query parameter, defaulting to list. */
export function parseWorkItemViewMode(
  value: string | null | undefined,
): WorkItemViewMode {
  return parseExplicitWorkItemViewMode(value) ?? DEFAULT_WORK_ITEM_VIEW_MODE;
}

/** Safely reads the persisted Dashboard view mode preference from localStorage. */
export function readStoredWorkItemViewMode(): WorkItemViewMode | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(
      WORK_ITEM_VIEW_MODE_STORAGE_KEY,
    );
    return parseExplicitWorkItemViewMode(raw);
  } catch {
    return undefined;
  }
}

/** Safely persists the user's chosen Dashboard view mode to localStorage. */
export function writeStoredWorkItemViewMode(viewMode: WorkItemViewMode): void {
  try {
    globalThis.localStorage?.setItem(WORK_ITEM_VIEW_MODE_STORAGE_KEY, viewMode);
  } catch {
    // Ignore storage unavailability in private browsing or restricted runtimes.
  }
}

/**
 * Resolves the effective Dashboard view mode with precedence:
 * URL `?view=board|list` > localStorage preference > default `"list"`.
 */
export function resolveWorkItemViewMode(
  urlValue: string | null | undefined,
  storedValue: WorkItemViewMode | undefined = readStoredWorkItemViewMode(),
): WorkItemViewMode {
  return (
    parseExplicitWorkItemViewMode(urlValue) ??
    storedValue ??
    DEFAULT_WORK_ITEM_VIEW_MODE
  );
}

/** Reads an explicit Dashboard scope tab from a URL query parameter, or undefined when omitted. */
export function parseWorkItemDashboardScope(
  value: string | null | undefined,
): WorkItemDashboardScope | undefined {
  if (value === "active" || value === "completed" || value === "all") {
    return value;
  }
  return undefined;
}

/**
 * Appends or removes `view=...` on a serialized Dashboard query string.
 * Pass `{ explicit: true }` when generating shareable links so recipients always
 * land on the exact shared view regardless of their localStorage preference.
 */
export function workItemDashboardViewSearch(
  search: string,
  viewMode: WorkItemViewMode,
  options?: { explicit?: boolean },
): string {
  const params = new URLSearchParams(search);
  if (options?.explicit || viewMode !== DEFAULT_WORK_ITEM_VIEW_MODE) {
    params.set("view", viewMode);
  } else {
    params.delete("view");
  }
  return params.toString();
}

/** Appends or removes `tab=...` on a serialized Dashboard query string. */
export function workItemDashboardTabSearch(
  search: string,
  scope: WorkItemDashboardScope | undefined,
): string {
  const params = new URLSearchParams(search);
  if (scope === "completed" || scope === "all") {
    params.set("tab", scope);
  } else {
    params.delete("tab");
  }
  return params.toString();
}
