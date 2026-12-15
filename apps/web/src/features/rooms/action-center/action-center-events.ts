import type { ActionCenterTab } from "./action-center-summary";

/** Window custom event for opening Action Center (optionally targeting a tab). */
export const OPEN_ACTION_CENTER_EVENT = "linger:open-action-center";

export type ActionCenterPresentation = "default" | "overlay";

export interface OpenActionCenterEventDetail {
  tab?: ActionCenterTab;
  /** Opens the overlay ActionCenterDrawer in-place without navigating away from non-Room routes. */
  presentation?: ActionCenterPresentation;
}

export interface ActionCenterShellTabRequest {
  readonly overlay?: boolean;
  readonly seq: number;
  readonly tab?: ActionCenterTab;
}

export interface ActionCenterShellState extends ActionCenterShellTabRequest {
  readonly open: boolean;
}

export type OpenActionCenterFn = (
  tab?: ActionCenterTab,
  options?: { readonly overlay?: boolean },
) => void;

const VALID_ACTION_CENTER_TABS: ReadonlySet<string> = new Set<ActionCenterTab>([
  "needs-you",
  "waiting",
  "running",
  "snoozed",
]);

/** Validates an untrusted tab string from URL query params or custom events. */
export function parseActionCenterTab(
  value: unknown,
): ActionCenterTab | undefined {
  return typeof value === "string" && VALID_ACTION_CENTER_TABS.has(value)
    ? (value as ActionCenterTab)
    : undefined;
}

/**
 * Matches Desktop IPC navigation paths for Action Center:
 * `/__action-center` and `/__action-center?tab=running` (etc.).
 */
export function parseDesktopActionCenterPath(
  path: string,
): { matched: true; tab?: ActionCenterTab } | { matched: false } {
  if (path === "/__action-center") {
    return { matched: true };
  }
  if (!path.startsWith("/__action-center?")) {
    return { matched: false };
  }
  const params = new URLSearchParams(path.slice("/__action-center?".length));
  return {
    matched: true,
    tab: parseActionCenterTab(params.get("tab")),
  };
}

/** Dispatches the lightweight window event that opens Action Center. */
export function dispatchOpenActionCenter(tab?: ActionCenterTab): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenActionCenterEventDetail>(OPEN_ACTION_CENTER_EVENT, {
      detail: tab ? { tab } : {},
    }),
  );
}
