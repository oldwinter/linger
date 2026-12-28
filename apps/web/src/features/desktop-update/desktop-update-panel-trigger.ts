// Lightweight action bridge so callers outside the lazy desktop-update chunk
// (such as AccountMenu's "Check for Updates" row) can trigger a silent update
// check or open the v12 software update sheet when an update is active, without
// importing its runtime, UI, or styles eagerly.

export const DESKTOP_UPDATE_PANEL_OPEN_EVENT =
  "linger:open-desktop-update-panel";

export const DESKTOP_WHATS_NEW_OPEN_EVENT = "linger:open-desktop-whats-new";

export interface OpenDesktopUpdatePanelOptions {
  /**
   * `"sheet"` opens and focuses the centered Software Update modal immediately
   * without running a silent check or showing a top-center toast.
   * `"check"` preserves the legacy silent-check flow.
   */
  readonly mode?: "sheet" | "check";
}

type PanelOpener = (options?: OpenDesktopUpdatePanelOptions) => void;
type SimpleOpener = () => void;

export function registerDesktopUpdatePanelOpener(
  opener: PanelOpener,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const onEvent = (event: Event) => {
    event.preventDefault();
    const detail = (event as CustomEvent<OpenDesktopUpdatePanelOptions | null>)
      .detail;
    opener(detail ?? undefined);
  };
  window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onEvent);
  return () => {
    window.removeEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onEvent);
  };
}

/**
 * Opens the v12 software update sheet (`mode: "sheet"`) or runs the legacy
 * silent update check (`mode: "check"`) on the mounted desktop update runtime.
 * Do not use for read-only changelog views such as Settings › About › What's new.
 */
export function openDesktopUpdatePanel(
  options?: OpenDesktopUpdatePanelOptions,
): boolean {
  if (typeof window === "undefined") return false;
  return !window.dispatchEvent(
    new CustomEvent(DESKTOP_UPDATE_PANEL_OPEN_EVENT, {
      cancelable: true,
      detail: options ?? null,
    }),
  );
}

export function registerDesktopWhatsNewOpener(
  opener: SimpleOpener,
): () => void {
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

export type DesktopUpdateDownloadCancelPhase =
  | "started"
  | "succeeded"
  | "failed";

export type DesktopUpdateDownloadCancelSource = "sheet" | "about";

export interface DesktopUpdateDownloadCancelEvent {
  readonly gen: number;
  readonly phase: DesktopUpdateDownloadCancelPhase;
  readonly source: DesktopUpdateDownloadCancelSource;
}

type DownloadCancelListener = (event: DesktopUpdateDownloadCancelEvent) => void;

const downloadCancelListeners = new Set<DownloadCancelListener>();
let nextDownloadCancelGen = 0;
let activeDownloadCancelGen: number | null = null;

function emitDownloadCancelEvent(
  event: DesktopUpdateDownloadCancelEvent,
): void {
  for (const listener of [...downloadCancelListeners]) {
    listener(event);
  }
}

export function subscribeDesktopUpdateDownloadCanceled(
  listener: DownloadCancelListener,
): () => void {
  downloadCancelListeners.add(listener);
  return () => {
    downloadCancelListeners.delete(listener);
  };
}

/**
 * Starts a monotonic cross-component download-cancel generation, superseding
 * any older in-flight cancel attempt, and notifies subscribers.
 */
export function beginDesktopUpdateDownloadCancel(
  source: DesktopUpdateDownloadCancelSource,
): number {
  const gen = ++nextDownloadCancelGen;
  activeDownloadCancelGen = gen;
  emitDownloadCancelEvent({ gen, phase: "started", source });
  return gen;
}

/**
 * Settles an active download-cancel generation (`"succeeded"` or `"failed"`).
 * Superseded generations are ignored so stale settlements never clear or
 * overwrite a newer cancel marker.
 */
export function settleDesktopUpdateDownloadCancel(
  gen: number,
  phase: "succeeded" | "failed",
  source: DesktopUpdateDownloadCancelSource,
): boolean {
  if (activeDownloadCancelGen !== gen) {
    return false;
  }
  activeDownloadCancelGen = null;
  emitDownloadCancelEvent({ gen, phase, source });
  return true;
}
