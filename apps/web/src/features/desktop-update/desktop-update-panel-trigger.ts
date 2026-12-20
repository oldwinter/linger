// Lightweight action bridge so callers outside the lazy desktop-update chunk
// (such as AccountMenu's "Check for Updates" row) can trigger a silent update
// check or open the v12 software update sheet when an update is active, without
// importing its runtime, UI, or styles eagerly.

export const DESKTOP_UPDATE_PANEL_OPEN_EVENT =
  "linger:open-desktop-update-panel";

export const DESKTOP_WHATS_NEW_OPEN_EVENT = "linger:open-desktop-whats-new";

type PanelOpener = () => void;

export function registerDesktopUpdatePanelOpener(
  opener: PanelOpener,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const onEvent = (event: Event) => {
    event.preventDefault();
    opener();
  };
  window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onEvent);
  return () => {
    window.removeEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onEvent);
  };
}

/**
 * Triggers the AccountMenu "Check for Updates" action on the mounted desktop
 * update runtime: opens the update sheet when an update/rollback is active, or
 * runs a silent update check while idle. Do not use for read-only changelog
 * views such as Settings › About › What's new.
 */
export function openDesktopUpdatePanel(): boolean {
  if (typeof window === "undefined") return false;
  return !window.dispatchEvent(
    new CustomEvent(DESKTOP_UPDATE_PANEL_OPEN_EVENT, { cancelable: true }),
  );
}

export function registerDesktopWhatsNewOpener(opener: PanelOpener): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const onEvent = (event: Event) => {
    event.preventDefault();
    opener();
  };
  window.addEventListener(DESKTOP_WHATS_NEW_OPEN_EVENT, onEvent);
  return () => {
    window.removeEventListener(DESKTOP_WHATS_NEW_OPEN_EVENT, onEvent);
  };
}

/** Replays the What's New Highlight gift card when the desktop update runtime is mounted. */
export function openDesktopWhatsNewPanel(): boolean {
  if (typeof window === "undefined") return false;
  return !window.dispatchEvent(
    new CustomEvent(DESKTOP_WHATS_NEW_OPEN_EVENT, { cancelable: true }),
  );
}
