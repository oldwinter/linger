const SHELL_FALLBACK_FOCUS_SELECTORS = [
  ".app-room-surface .message-composer-input:not([disabled])",
  ".room-composer-dock textarea:not([disabled])",
  '.panel-sidebar[data-open="true"] button:not([disabled])',
  ".room-header button:not([disabled])",
  '.app-navigation a[aria-current="page"]',
  "main button:not([disabled])",
  "main a[href]",
] as const;

function isFocusableElement(el: unknown): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (!el.isConnected) return false;
  const doc = el.ownerDocument;
  if (el === doc?.body || el === doc?.documentElement) return false;
  if (
    el.hasAttribute("disabled") ||
    el.getAttribute("aria-disabled") === "true"
  )
    return false;
  if (el.hidden) return false;
  if (el.closest("[inert]")) return false;
  return true;
}

function isExplicitZeroSize(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return trimmed === "0px" || trimmed === "0";
}

function isClippingOverflow(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim();
  return (
    normalized === "hidden" ||
    normalized === "clip" ||
    normalized === "auto" ||
    normalized === "scroll"
  );
}

function isRenderedVisible(el: HTMLElement): boolean {
  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  if (!win) return true;

  const docRect = doc.documentElement?.getBoundingClientRect();
  const hasDocumentLayout = Boolean(
    docRect && docRect.width > 0 && docRect.height > 0,
  );

  let current: HTMLElement | null = el;
  while (current && current !== doc.documentElement) {
    if (current.hidden || current.hasAttribute("inert")) {
      return false;
    }
    const style = win.getComputedStyle(current);
    const contentVisibility =
      style.contentVisibility ||
      style.getPropertyValue("content-visibility").trim();
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      contentVisibility === "hidden"
    ) {
      return false;
    }

    if (current === el) {
      if (
        isExplicitZeroSize(style.width) ||
        isExplicitZeroSize(style.height) ||
        isExplicitZeroSize(style.maxWidth) ||
        isExplicitZeroSize(style.maxHeight)
      ) {
        return false;
      }
      if (hasDocumentLayout) {
        if (el.getClientRects().length === 0) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
      }
    } else if (style.display !== "contents") {
      const overflowX = style.overflowX?.trim() || style.overflow?.trim();
      const overflowY = style.overflowY?.trim() || style.overflow?.trim();
      const clipsX = isClippingOverflow(overflowX);
      const clipsY = isClippingOverflow(overflowY);
      if (
        clipsX &&
        (isExplicitZeroSize(style.width) || isExplicitZeroSize(style.maxWidth))
      ) {
        return false;
      }
      if (
        clipsY &&
        (isExplicitZeroSize(style.height) ||
          isExplicitZeroSize(style.maxHeight))
      ) {
        return false;
      }
      if (clipsX || clipsY) {
        const rect = current.getBoundingClientRect();
        const collapsedByFullLayout =
          hasDocumentLayout &&
          ((clipsX && rect.width <= 0) || (clipsY && rect.height <= 0));
        const collapsedBySingleAxisRect =
          !hasDocumentLayout &&
          ((clipsY && rect.width > 0 && rect.height <= 0) ||
            (clipsX && rect.height > 0 && rect.width <= 0));
        if (collapsedByFullLayout || collapsedBySingleAxisRect) {
          return false;
        }
      }
    }

    current = current.parentElement;
  }
  return true;
}

/**
 * Attempts to focus a candidate element and verifies that it actually became
 * `document.activeElement` (skipping elements inside `display: none`,
 * `visibility: hidden/collapse`, `content-visibility: hidden`, or zero-size
 * collapsed subtrees, or elements whose `.focus()` silently fails).
 */
export function tryFocusElement(el: unknown): boolean {
  if (!isFocusableElement(el)) return false;
  if (!isRenderedVisible(el)) return false;
  el.focus();
  return el.ownerDocument?.activeElement === el;
}

export function isFocusLostToBody(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  const active = doc.activeElement;
  return (
    !active ||
    active === doc.body ||
    active === doc.documentElement ||
    !active.isConnected
  );
}

/**
 * Restores focus deterministically when a banner card is closed via keyboard
 * or the final card unmounts:
 * 1. Surviving action button inside the banner (preferring `neighborId`),
 * 2. Original pre-banner focused element if still connected, visible, and
 *    actually focusable,
 * 3. Stable visible shell target (composer -> open panel button -> header
 *    action -> active nav link) so focus never drops onto `document.body`.
 */
export function restoreArrivalFocus(options: {
  readonly aside: HTMLElement | null;
  readonly container: HTMLElement | null;
  readonly fallback: HTMLElement | null;
  readonly neighborId: string | null;
  readonly preferAction: "dismiss" | "open";
}): boolean {
  const { aside, container, fallback, neighborId, preferAction } = options;
  const actionSelector =
    preferAction === "open"
      ? "button[data-arrival-open]"
      : "button[data-voice-close]";

  if (aside && aside.isConnected) {
    if (neighborId) {
      const card = Array.from(
        aside.querySelectorAll<HTMLElement>(
          '[data-testid="another-me-arrived-card"]',
        ),
      ).find((el) => el.dataset.messageId === neighborId);
      const preferred =
        card?.querySelector<HTMLElement>(actionSelector) ??
        card?.querySelector<HTMLElement>("button");
      if (tryFocusElement(preferred)) return true;
    }
    const surviving =
      aside.querySelector<HTMLElement>(actionSelector) ??
      aside.querySelector<HTMLElement>("button");
    if (tryFocusElement(surviving)) return true;
  }

  if (
    fallback &&
    (!aside || !aside.contains(fallback)) &&
    tryFocusElement(fallback)
  ) {
    return true;
  }

  const doc =
    container?.ownerDocument ??
    fallback?.ownerDocument ??
    aside?.ownerDocument ??
    (typeof document !== "undefined" ? document : null);
  const searchRoots: HTMLElement[] = [];
  const shell =
    container?.closest<HTMLElement>(".app-shell") ??
    doc?.querySelector<HTMLElement>(".app-shell") ??
    null;
  if (container?.isConnected) searchRoots.push(container);
  if (shell?.isConnected && shell !== container) searchRoots.push(shell);
  if (doc?.body) searchRoots.push(doc.body);

  for (const root of searchRoots) {
    for (const selector of SHELL_FALLBACK_FOCUS_SELECTORS) {
      for (const candidate of root.querySelectorAll<HTMLElement>(selector)) {
        if (candidate.closest('[data-testid="another-me-arrived-banner"]')) {
          continue;
        }
        if (tryFocusElement(candidate)) return true;
      }
    }
  }
  return false;
}
