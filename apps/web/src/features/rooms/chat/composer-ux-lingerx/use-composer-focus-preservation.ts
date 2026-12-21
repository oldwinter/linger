import { type RefObject, useEffect, useRef } from "react";

export type ComposerFocusRestoreReason = "post_send" | "reply_finished";

export interface ComposerFocusGuardOptions {
  /** Must be true for the composer to be eligible (not archived/read-only/voice). */
  readonly enabled?: boolean;
  /** Distinguishes post-send recovery (which may move from the composer's own send button) from reply completion. */
  readonly reason: ComposerFocusRestoreReason;
}

const MOBILE_VIEWPORT_BREAKPOINT_PX = 768;

const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  "dialog[open]",
  "[data-radix-popper-content-wrapper]",
  '[role="menu"]',
  '[role="listbox"]',
  '[data-composer-ux-popover="open"]',
].join(", ");

const INTERACTIVE_ELEMENT_SELECTOR = [
  "input",
  "textarea",
  "select",
  "button",
  "a[href]",
  "summary",
  "details",
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="separator"]',
].join(", ");

const CHROME_LANDMARK_SELECTOR = [
  "nav",
  "aside",
  "header",
  '[role="navigation"]',
  '[role="search"]',
  '[data-testid="shell-topbar"]',
].join(", ");

function isElementVisiblyActive(element: Element): boolean {
  if (!element.isConnected) return false;
  if (element.hasAttribute("hidden")) return false;
  if (element.getAttribute("aria-hidden") === "true") return false;
  if (element.closest('[hidden], [aria-hidden="true"]')) return false;
  if (element instanceof HTMLElement) {
    if (
      element.style.display === "none" ||
      element.style.visibility === "hidden"
    ) {
      return false;
    }
  }
  return true;
}

function hasOpenOverlay(doc: Document): boolean {
  const candidates = doc.querySelectorAll(OPEN_OVERLAY_SELECTOR);
  for (const candidate of candidates) {
    if (isElementVisiblyActive(candidate)) {
      return true;
    }
  }
  return false;
}

function isTouchOrMobileViewport(win: Window | null): boolean {
  if (!win) return false;
  if (typeof win.matchMedia === "function") {
    if (win.matchMedia("(pointer: coarse)").matches) return true;
    if (win.matchMedia("(hover: none) and (pointer: coarse)").matches) {
      return true;
    }
  }
  if (
    typeof win.innerWidth === "number" &&
    win.innerWidth > 0 &&
    win.innerWidth < MOBILE_VIEWPORT_BREAKPOINT_PX
  ) {
    return true;
  }
  return false;
}

function isInteractiveActiveElement(active: Element): boolean {
  if (active.matches(INTERACTIVE_ELEMENT_SELECTOR)) return true;
  if (active instanceof HTMLElement && active.isContentEditable) return true;
  const closestInteractive = active.closest(INTERACTIVE_ELEMENT_SELECTOR);
  return closestInteractive !== null;
}

function isAllowedActiveElementForRestore(
  active: Element | null,
  textarea: HTMLTextAreaElement,
  reason: ComposerFocusRestoreReason,
): boolean {
  const doc = textarea.ownerDocument;
  if (
    active === null ||
    active === doc.body ||
    active === doc.documentElement
  ) {
    return true;
  }
  if (active === textarea) {
    return true;
  }
  // Right after clicking Send, the composer's own send button becomes disabled
  // as the draft clears; moving focus smoothly back to its paired textarea is safe.
  if (reason === "post_send") {
    const composerBox = textarea.closest(".message-composer-box");
    if (
      composerBox &&
      composerBox.contains(active) &&
      active.closest('[data-testid="composer-send-button"]') !== null
    ) {
      return true;
    }
  }
  // Never steal focus from navigation chrome, sidebars, search bars, or topbar controls.
  if (active.closest(CHROME_LANDMARK_SELECTOR) !== null) {
    return false;
  }
  // Never steal focus from any interactive or editable business control.
  if (isInteractiveActiveElement(active)) {
    return false;
  }
  // Allow restoring only when focus rests on a non-interactive container in the
  // main chat timeline (for example after clicking blank reading space).
  return active.closest(".room-timeline, .room-chat-column") !== null;
}

/**
 * Evaluates all 6 accessibility safety guards before deciding whether focus can
 * be returned to the chat composer without disrupting the reader.
 */
export function canSafelyRestoreComposerFocus(
  textarea: HTMLTextAreaElement | null,
  options: ComposerFocusGuardOptions,
): boolean {
  // Guard 6: room read-only/archived/voice-mode or disabled/readonly input.
  if (options.enabled === false) return false;
  if (!textarea || !textarea.isConnected) return false;
  if (textarea.disabled || textarea.readOnly) return false;
  if (!isElementVisiblyActive(textarea)) return false;

  const doc = textarea.ownerDocument;
  const win = doc.defaultView;

  // Guard 4: hidden tab or unfocused window.
  if (doc.hidden || doc.visibilityState === "hidden") return false;
  if (typeof doc.hasFocus === "function" && !doc.hasFocus()) return false;

  // Guard 5: coarse touch pointer or narrow mobile viewport (prevent keyboard pop-up).
  if (isTouchOrMobileViewport(win)) return false;

  // Guard 3: user is actively selecting text.
  const selection = win?.getSelection?.();
  if (selection && selection.isCollapsed === false) return false;

  // Guard 1: any open modal dialog, drawer, alertdialog, menu, listbox, or popper.
  if (hasOpenOverlay(doc)) return false;

  // Guard 2: focus currently resides on another interactive/business control.
  if (
    !isAllowedActiveElementForRestore(
      doc.activeElement,
      textarea,
      options.reason,
    )
  ) {
    return false;
  }

  return true;
}

/**
 * Gently restores focus to the chat composer with `{ preventScroll: true }`
 * when all 6 accessibility safety guards pass. Leaves focus untouched if the
 * textarea is already focused so an in-progress caret position is preserved.
 */
export function restoreComposerFocusSafely(
  textarea: HTMLTextAreaElement | null,
  options: ComposerFocusGuardOptions,
): boolean {
  if (!textarea) return false;
  if (textarea.ownerDocument.activeElement === textarea) {
    return true;
  }
  if (!canSafelyRestoreComposerFocus(textarea, options)) {
    return false;
  }
  textarea.focus({ preventScroll: true });
  return true;
}

export interface ReplyFinishedFocusOptions {
  readonly agentWorking: boolean;
  readonly composerRef: RefObject<{
    readonly getTextarea?: () => HTMLTextAreaElement | null;
  } | null>;
  readonly enabled: boolean;
  readonly roomId: string;
}

/**
 * Restores focus safely to the active Room composer once an in-progress Agent
 * streaming reply settles in the same Room.
 */
export function useComposerReplyFinishedFocus({
  agentWorking,
  composerRef,
  enabled,
  roomId,
}: ReplyFinishedFocusOptions): void {
  const previousRef = useRef<{
    readonly roomId: string;
    readonly working: boolean;
  }>({
    roomId,
    working: agentWorking,
  });

  useEffect(() => {
    const prev = previousRef.current;
    previousRef.current = { roomId, working: agentWorking };

    const finishedInSameRoom =
      prev.roomId === roomId && prev.working && !agentWorking;
    if (!finishedInSameRoom || !enabled) {
      return;
    }

    let cancelled = false;
    const frameId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      restoreComposerFocusSafely(composerRef.current?.getTextarea?.() ?? null, {
        enabled,
        reason: "reply_finished",
      });
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frameId);
    };
  }, [agentWorking, composerRef, enabled, roomId]);
}
