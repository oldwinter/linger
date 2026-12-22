export type ComposerFocusRestoreReason = "post_send" | "reply_finished";

export interface ComposerFocusRestoreOptions {
  /**
   * Distinguishes post-send recovery (where focus may transition from the
   * composer's own send button as it disables) from reply completion (which
   * never steals focus from any interactive element, including inside the
   * composer such as the resize separator handle).
   */
  readonly reason?: ComposerFocusRestoreReason;
}

const MOBILE_VIEWPORT_BREAKPOINT_PX = 768;

const BLOCKING_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-radix-popper-content-wrapper]",
  '[data-composer-ux-popover="open"]',
  '[data-slot="drawer"][data-state="open"]',
].join(", ");

const EDITABLE_CONTROL_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="spinbutton"]',
].join(", ");

const NON_COMPOSER_CHROME_SELECTOR = [
  "aside",
  "nav",
  "header",
  '[role="navigation"]',
  '[role="complementary"]',
  '[role="search"]',
  "[data-sidebar]",
  "[data-panel]",
  '[data-testid="shell-topbar"]',
].join(", ");

const INTERACTIVE_ELEMENT_SELECTOR = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="tab"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="option"]',
  '[role="separator"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(", ");

function isNativePopoverOpen(element: Element): boolean {
  if (!element.hasAttribute("popover")) return true;
  try {
    return element.matches(":popover-open");
  } catch {
    // Fallback for test environments without CSS `:popover-open` support (e.g. jsdom).
    if (
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function"
    ) {
      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
    }
    if (element.id && typeof document !== "undefined") {
      const trigger = document.querySelector(
        `[popovertarget="${CSS.escape(element.id)}"]`,
      );
      if (trigger) {
        return trigger.getAttribute("aria-expanded") === "true";
      }
    }
    return (
      element.hasAttribute("open") ||
      element.getAttribute("data-state") === "open"
    );
  }
}

function isVisiblyActiveElement(element: Element): boolean {
  if (!element.isConnected) return false;
  if (element.hasAttribute("hidden")) return false;
  if (element.getAttribute("aria-hidden") === "true") return false;
  if (element.closest('[hidden], [aria-hidden="true"]')) return false;
  const popoverAncestor = element.closest("[popover]");
  if (popoverAncestor && !isNativePopoverOpen(popoverAncestor)) {
    return false;
  }
  if (element instanceof HTMLElement) {
    if (
      element.style.display === "none" ||
      element.style.visibility === "hidden"
    ) {
      return false;
    }
  }
  if (
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
  ) {
    const computed = window.getComputedStyle(element);
    if (computed.display === "none" || computed.visibility === "hidden") {
      return false;
    }
  }
  return true;
}

function isMobileOrCoarsePointer(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (typeof window.matchMedia === "function") {
    if (
      window.matchMedia("(pointer: coarse)").matches ||
      window.matchMedia("(max-width: 767px)").matches
    ) {
      return true;
    }
  }
  if (
    typeof window.innerWidth === "number" &&
    window.innerWidth > 0 &&
    window.innerWidth < MOBILE_VIEWPORT_BREAKPOINT_PX
  ) {
    return true;
  }
  return false;
}

function hasActiveTextSelection(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.getSelection !== "function"
  ) {
    return false;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return selection.toString().trim().length > 0;
}

function hasBlockingOverlayOpen(): boolean {
  if (typeof document === "undefined") return false;
  for (const overlay of document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)) {
    if (isVisiblyActiveElement(overlay)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether gently returning focus to the chat composer textarea is safe
 * and non-intrusive. Never steals focus from modals, drawers, sidebars, search
 * fields, settings forms, active text selections, keyboard/AT-focused controls
 * (including the composer's own resize separator handle on `reply_finished`),
 * or touch/mobile viewports where focusing would pop open the soft keyboard.
 */
export function canSafelyRestoreComposerFocus(
  textarea: HTMLTextAreaElement | null,
  options?: ComposerFocusRestoreOptions,
): boolean {
  const reason: ComposerFocusRestoreReason =
    options?.reason ?? "reply_finished";

  if (typeof document === "undefined" || !textarea) return false;
  if (!textarea.isConnected || textarea.disabled || textarea.readOnly) {
    return false;
  }
  if (textarea.closest("[inert]") || !isVisiblyActiveElement(textarea)) {
    return false;
  }
  if (document.hidden || document.visibilityState === "hidden") return false;
  if (typeof document.hasFocus === "function" && !document.hasFocus()) {
    return false;
  }
  if (isMobileOrCoarsePointer()) return false;
  if (hasBlockingOverlayOpen()) return false;
  if (hasActiveTextSelection()) return false;

  const active = document.activeElement;
  if (
    !active ||
    active === textarea ||
    active === document.body ||
    active === document.documentElement
  ) {
    return true;
  }

  if (!(active instanceof HTMLElement)) {
    return false;
  }

  // Right after clicking Send, the composer's send button becomes disabled as
  // the draft clears; moving focus smoothly back to its paired textarea is safe.
  // Never steal from any other composer control (e.g. resize separator, menus).
  if (reason === "post_send") {
    const composerBox = textarea.closest(".message-composer-box");
    if (
      composerBox?.contains(active) &&
      active.closest('[data-testid="composer-send-button"]') !== null
    ) {
      return true;
    }
  }

  // Never steal focus from another editable field, sidebar, nav, or header.
  if (
    active.matches(EDITABLE_CONTROL_SELECTOR) ||
    active.closest(EDITABLE_CONTROL_SELECTOR) ||
    active.closest(NON_COMPOSER_CHROME_SELECTOR)
  ) {
    return false;
  }

  // Never steal keyboard/accessibility focus from interactive controls
  // (including composer toolbar controls and the `role="separator"` drag handle).
  if (
    active.matches(INTERACTIVE_ELEMENT_SELECTOR) ||
    active.closest(INTERACTIVE_ELEMENT_SELECTOR) !== null
  ) {
    return false;
  }

  // Allow non-interactive main chat regions (e.g. clicked timeline container).
  return Boolean(active.closest(".room-chat-column, .room-timeline, main"));
}

/**
 * Restores focus to `textarea` without scrolling when all safety guards pass.
 * Returns `true` when focus is already on or was moved to `textarea`.
 */
export function restoreComposerFocusIfSafe(
  textarea: HTMLTextAreaElement | null,
  options?: ComposerFocusRestoreOptions,
): boolean {
  if (!canSafelyRestoreComposerFocus(textarea, options) || !textarea) {
    return false;
  }
  if (document.activeElement !== textarea) {
    textarea.focus({ preventScroll: true });
  }
  return document.activeElement === textarea;
}
