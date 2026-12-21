const BLOCKING_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  '[role="listbox"]',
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
  "[data-sidebar]",
  "[data-panel]",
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
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(", ");

function isMobileOrCoarsePointer(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return (
    window.matchMedia("(pointer: coarse)").matches ||
    window.matchMedia("(max-width: 767px)").matches
  );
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
  return document.querySelector(BLOCKING_OVERLAY_SELECTOR) !== null;
}

/**
 * Checks whether gently returning focus to the chat composer textarea is safe
 * and non-intrusive. Never steals focus from modals, drawers, sidebars, search
 * fields, settings forms, active text selections, keyboard/AT-focused controls
 * outside the composer, or touch/mobile viewports where focusing would pop open
 * the soft keyboard.
 */
export function canSafelyRestoreComposerFocus(
  textarea: HTMLTextAreaElement | null,
): boolean {
  if (typeof document === "undefined" || !textarea) return false;
  if (!textarea.isConnected || textarea.disabled || textarea.readOnly) {
    return false;
  }
  if (textarea.closest("[inert]")) return false;
  if (document.visibilityState === "hidden") return false;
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

  const composerBox = textarea.closest(".message-composer-box");
  if (composerBox?.contains(active)) {
    // Respect an open popover/menu trigger inside the composer toolbar.
    if (active.getAttribute("aria-expanded") === "true") {
      return false;
    }
    return true;
  }

  // Never steal focus from another editable field, sidebar, nav, or header.
  if (
    active.matches(EDITABLE_CONTROL_SELECTOR) ||
    active.closest(EDITABLE_CONTROL_SELECTOR) ||
    active.closest(NON_COMPOSER_CHROME_SELECTOR)
  ) {
    return false;
  }

  // Never steal keyboard/accessibility focus from interactive controls outside
  // the composer (e.g. message actions, approval cards, links, tabs).
  if (active.matches(INTERACTIVE_ELEMENT_SELECTOR)) {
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
): boolean {
  if (!canSafelyRestoreComposerFocus(textarea) || !textarea) {
    return false;
  }
  if (document.activeElement !== textarea) {
    textarea.focus({ preventScroll: true });
  }
  return document.activeElement === textarea;
}
