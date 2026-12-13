/**
 * Shared modal-layer and terminal-focus detection helpers.
 *
 * Distinguishes true open modal dialogs from hidden or non-modal `<dialog>`
 * containers so embedded panels never silently lock global keyboard shortcuts.
 */

const CANDIDATE_MODAL_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]';

export function isInsideXterm(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm") !== null;
}

export function isElementHiddenInTree(element: Element): boolean {
  if (element instanceof HTMLElement && element.hidden) return true;
  if (element.closest("[hidden], [aria-hidden='true']")) return true;
  return false;
}

export function isRealOpenModal(element: Element): boolean {
  if (!element.isConnected || isElementHiddenInTree(element)) return false;

  if (element.tagName === "DIALOG") {
    if (!element.hasAttribute("open")) return false;
    if (element.getAttribute("role") === "group") return false;
    // In real browsers, prefer native `:modal` so non-modal `<dialog open>`
    // containers cannot masquerade as blocking top-layer modals.
    if (
      typeof (element as HTMLDialogElement).showModal === "function" &&
      element.getAttribute("data-modal") !== "true"
    ) {
      try {
        return element.matches(":modal");
      } catch {
        // Fallback for test environments without CSS `:modal` selector support.
      }
    }
    return true;
  }

  return true;
}

export function getOpenModalDialogs(): Element[] {
  if (typeof document === "undefined") return [];
  return Array.from(document.querySelectorAll(CANDIDATE_MODAL_SELECTOR)).filter(
    isRealOpenModal,
  );
}

export function hasOpenModalDialog(): boolean {
  return getOpenModalDialogs().length > 0;
}

export function hasNestedOpenModalDialog(): boolean {
  return getOpenModalDialogs().length > 1;
}
