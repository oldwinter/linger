export type WorkItemViewMode = "board" | "list";

export const DEFAULT_WORK_ITEM_VIEW_MODE: WorkItemViewMode = "board";

export type WorkItemDashboardScope = "active" | "completed" | "all";

export const DEFAULT_WORK_ITEM_DASHBOARD_SCOPE: WorkItemDashboardScope =
  "active";

/** Reads the Dashboard view mode from a URL query parameter, defaulting to board. */
export function parseWorkItemViewMode(
  value: string | null | undefined,
): WorkItemViewMode {
  return value === "list" ? "list" : "board";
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

/** Appends or removes `view=list` on a serialized Dashboard query string. */
export function workItemDashboardViewSearch(
  search: string,
  viewMode: WorkItemViewMode,
): string {
  const params = new URLSearchParams(search);
  if (viewMode === "list") {
    params.set("view", "list");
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
