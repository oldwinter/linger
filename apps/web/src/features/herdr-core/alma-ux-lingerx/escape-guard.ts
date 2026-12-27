/**
 * Coordinates bare Escape handling between xterm.js, inner terminal panels
 * (observe canvas, pane toolbars, conversation view, worktree diff view),
 * and outer ModalDialog / fullscreen shells so Escape never accidentally
 * dismisses an active terminal session.
 */

const RECENT_ESCAPE_DEBOUNCE_MS = 250;

let lastXtermEscapeTimestamp = 0;

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function markXtermEscapeHandled(): void {
  lastXtermEscapeTimestamp = nowMs();
}

export function wasXtermEscapeRecent(
  windowMs: number = RECENT_ESCAPE_DEBOUNCE_MS,
): boolean {
  if (lastXtermEscapeTimestamp === 0) return false;
  if (typeof document !== "undefined") {
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement &&
      active.closest(".xterm") === null
    ) {
      return false;
    }
  }
  return nowMs() - lastXtermEscapeTimestamp <= windowMs;
}

export function resetXtermEscapeMarkerForTest(): void {
  lastXtermEscapeTimestamp = 0;
}

const PROTECTED_TERMINAL_SURFACE_SELECTOR = [
  ".xterm",
  '[data-testid="herdr-xterm-view"]',
  '[data-testid="herdr-light-view"]',
  '[data-testid="herdr-image-lightbox"]',
  '[data-testid="herdr-subagent-drawer"]',
  '[data-testid="herdr-archive-drawer"]',
  '[data-testid="herdr-rewind-dialog"]',
  '[data-testid="herdr-branch-dialog"]',
  '[data-testid="herdr-sleep-settings-panel"]',
  '[data-testid="herdr-scheduled-send-popover"]',
  '[data-testid="herdr-permission-mode-menu"]',
  '[data-testid="herdr-permission-bypass-modal"]',
  '[data-testid="herdr-model-catalog-popover"]',
  '[data-testid="worktree-diff-stepin"]',
  "[data-pane-toolbar]",
].join(", ");

export function isInsideProtectedTerminalSurface(
  target: EventTarget | null,
): boolean {
  return (
    target instanceof Element &&
    target.closest(PROTECTED_TERMINAL_SURFACE_SELECTOR) !== null
  );
}
