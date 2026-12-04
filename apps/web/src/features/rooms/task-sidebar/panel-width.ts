export const PANEL_SIDEBAR_DEFAULT_WIDTH = 430;
export const PANEL_SIDEBAR_MIN_WIDTH = 272;
/** Minimum chat column width protected whenever the right sidebar sits side-by-side. */
export const PANEL_SIDEBAR_MIN_CHAT_WIDTH = 380;
/** Matches the 70rem (1120px) overlay breakpoint in globals.css. */
export const PANEL_SIDEBAR_OVERLAY_BREAKPOINT = 1120;
/** Viewports narrower than this auto-collapse the Room list when the docked right sidebar opens. */
export const PANEL_SIDEBAR_AUTO_COLLAPSE_VIEWPORT = 1360;

/**
 * Standard laptop viewports where the right sidebar docks beside chat benefit
 * from collapsing the Room list while the right panel is open. Narrower
 * viewports already render the right sidebar as an overlay.
 */
export function shouldAutoCollapseRoomList(viewportWidth: number): boolean {
  return (
    Number.isFinite(viewportWidth) &&
    viewportWidth >= PANEL_SIDEBAR_OVERLAY_BREAKPOINT &&
    viewportWidth < PANEL_SIDEBAR_AUTO_COLLAPSE_VIEWPORT
  );
}

export function panelSidebarMaxWidth(containerWidth?: number) {
  if (
    containerWidth !== undefined &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0
  ) {
    return Math.max(
      PANEL_SIDEBAR_MIN_WIDTH,
      Math.round(containerWidth - PANEL_SIDEBAR_MIN_CHAT_WIDTH),
    );
  }
  return Math.max(
    540,
    Math.round((typeof window === "undefined" ? 0 : window.innerWidth) * 0.6),
  );
}

function storageKey(accountId: string) {
  return `linger.panel-sidebar.width:v2:${encodeURIComponent(accountId)}`;
}

export function clampPanelSidebarWidth(width: number, containerWidth?: number) {
  if (!Number.isFinite(width)) {
    width = PANEL_SIDEBAR_DEFAULT_WIDTH;
  }
  return Math.min(
    panelSidebarMaxWidth(containerWidth),
    Math.max(PANEL_SIDEBAR_MIN_WIDTH, Math.round(width)),
  );
}

export function readPanelSidebarWidth(accountId = "default") {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey(accountId));
    if (!raw) return PANEL_SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return PANEL_SIDEBAR_DEFAULT_WIDTH;
    }
    return clampPanelSidebarWidth(parsed);
  } catch {
    return PANEL_SIDEBAR_DEFAULT_WIDTH;
  }
}

export function writePanelSidebarWidth(width: number, accountId = "default") {
  const next = clampPanelSidebarWidth(width);
  try {
    globalThis.localStorage?.setItem(storageKey(accountId), String(next));
  } catch {
    // session-only fallback
  }
  return next;
}
