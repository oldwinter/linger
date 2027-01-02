import { useCallback, useEffect } from "react";

import { isImeComposition } from "@/lib/ime";

import {
  getActiveApprovalCard,
  getRoomComposerApprovalState,
  setRoomKeyboardShortcutsEligible,
  type RegisteredApprovalCard,
  type RoomComposerApprovalState,
} from "./approval-ux-store";

const BLOCKING_OVERLAY_SELECTOR = [
  "dialog[open]:not([hidden])",
  '[aria-modal="true"]:not([hidden])',
  '[role="dialog"]:not([hidden])',
  '[role="alertdialog"]:not([hidden])',
  '[role="menu"]:not([hidden])',
  '[role="listbox"]:not([hidden])',
  '[role="combobox"][aria-expanded="true"]',
  '[data-snooze-preset-open="true"]',
].join(", ");

const INTERACTIVE_ENTER_SELECTOR = [
  "button",
  "a[href]",
  "summary",
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="menuitem"]',
  'input[type="checkbox"]',
  'input[type="radio"]',
  'input[type="submit"]',
  'input[type="button"]',
].join(", ");

function affectsOverlayVisibility(record: MutationRecord): boolean {
  if (record.type === "attributes") return true;
  for (const node of record.addedNodes) {
    if (node.nodeType === Node.ELEMENT_NODE) return true;
  }
  for (const node of record.removedNodes) {
    if (node.nodeType === Node.ELEMENT_NODE) return true;
  }
  return false;
}

function isVisibleOverlayElement(element: Element): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  return true;
}

/**
 * Checks whether any modal, dialog, alertdialog, menu, listbox, popover, or
 * command palette is currently open in the DOM so keyboard shortcuts never
 * steal input from foreground overlays.
 */
function hasBlockingOverlayOpen(): boolean {
  if (typeof document === "undefined") return false;
  const candidates = document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR);
  for (const candidate of candidates) {
    if (isVisibleOverlayElement(candidate)) return true;
  }
  try {
    const popovers = document.querySelectorAll(":popover-open");
    for (const popover of popovers) {
      if (isVisibleOverlayElement(popover)) return true;
    }
  } catch {
    // jsdom and older engines may not implement the `:popover-open` pseudo-class.
  }
  return false;
}

/** True when `element` is an editable text/select control. */
function isEditableControl(element: Element | null): boolean {
  if (!element) return false;
  const tag = element.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (
    element instanceof HTMLElement &&
    (element.isContentEditable ||
      element.getAttribute("contenteditable") === "true" ||
      element.getAttribute("contenteditable") === "")
  ) {
    return true;
  }
  if (element.getAttribute("role") === "textbox") {
    return true;
  }
  return false;
}

/**
 * True when pressing `Enter` on `element` should natively activate THAT
 * focused interactive element (for example a Tab-focused Reject or Expand
 * button) instead of triggering the approval shortcut.
 */
function isNativeInteractiveEnterTarget(element: Element | null): boolean {
  if (!element) return false;
  return element.closest(INTERACTIVE_ENTER_SELECTOR) !== null;
}

function isFocusAllowedForApprovalShortcut(
  activeEl: Element | null,
  composer: RoomComposerApprovalState,
  card: RegisteredApprovalCard,
  scopeKey: string,
): boolean {
  if (
    !activeEl ||
    activeEl === document.body ||
    activeEl === document.documentElement
  ) {
    return true;
  }
  if (composer.textareaElement && activeEl === composer.textareaElement) {
    return true;
  }
  if (isEditableControl(activeEl)) {
    return false;
  }
  if (card.element && card.element.contains(activeEl)) {
    return true;
  }
  // Only this room's docked card may forward keys; split panes host others.
  return (
    activeEl
      .closest('[data-docked-approval-card="true"]')
      ?.getAttribute("data-approval-scope-key") === scopeKey
  );
}

function isComposerCleanForShortcut(
  composer: RoomComposerApprovalState,
  hasSelectedContextMessages: boolean,
  voiceActive: boolean,
): boolean {
  if (
    composer.disabled ||
    Boolean(composer.textareaElement?.disabled) ||
    composer.submitting ||
    composer.voiceModeActive ||
    voiceActive ||
    composer.hasAttachments ||
    composer.hasQuoteOrReference ||
    composer.pickerOpen ||
    hasSelectedContextMessages
  ) {
    return false;
  }
  if (!composer.isEmpty) return false;
  if (
    composer.textareaElement &&
    composer.textareaElement.value.trim().length > 0
  ) {
    return false;
  }
  return true;
}

function resolveShortcutActionIndex(key: string): number | null {
  switch (key) {
    case "1":
      return 0;
    case "2":
      return 1;
    case "3":
      return 2;
    case "4":
      return 3;
    default:
      return null;
  }
}

/**
 * Keyboard approval shortcuts for one Room, mounted by `ApprovalKeyboardHost`
 * only while a pending approval card is registered. Handles `1–4` / `Enter`
 * under all 8 guardrails and keeps desktop `<kbd>` hints in sync.
 */
export default function ApprovalKeyboardShortcuts({
  activeCard,
  composerState,
  hasSelectedContextMessages,
  scopeKey,
  voiceActive,
}: {
  readonly activeCard: RegisteredApprovalCard;
  readonly composerState: RoomComposerApprovalState;
  readonly hasSelectedContextMessages: boolean;
  readonly scopeKey: string;
  readonly voiceActive: boolean;
}) {
  const computeShortcutsEligible = useCallback(() => {
    const card = getActiveApprovalCard(scopeKey);
    if (!card || card.actions.length === 0) return false;
    if (
      card.cooldownActive ||
      card.requiresExpandBeforeApprove ||
      card.secondConfirmOpen ||
      card.denyReasonComposing ||
      card.draftEditing
    ) {
      return false;
    }
    const composer = getRoomComposerApprovalState(scopeKey);
    if (
      !isComposerCleanForShortcut(
        composer,
        hasSelectedContextMessages,
        voiceActive,
      )
    ) {
      return false;
    }
    if (hasBlockingOverlayOpen()) return false;
    const activeEl =
      typeof document !== "undefined" ? document.activeElement : null;
    return isFocusAllowedForApprovalShortcut(
      activeEl,
      composer,
      card,
      scopeKey,
    );
  }, [hasSelectedContextMessages, scopeKey, voiceActive]);

  // Hints switch off as soon as the last pending card leaves the Room.
  useEffect(
    () => () => setRoomKeyboardShortcutsEligible(scopeKey, false),
    [scopeKey],
  );

  // Keep desktop `<kbd>` hint visibility synced with composer, focus, and DOM overlays.
  // Skip listeners and MutationObserver completely when the room has no pending approval card.
  useEffect(() => {
    const syncEligibility = () => {
      setRoomKeyboardShortcutsEligible(scopeKey, computeShortcutsEligible());
    };
    syncEligibility();

    const onFocusChange = () => syncEligibility();
    document.addEventListener("focusin", onFocusChange, true);
    document.addEventListener("focusout", onFocusChange, true);

    // Overlays can be portaled anywhere under body. Text-only updates cannot open one.
    let frame: number | undefined;
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && document.body) {
      observer = new MutationObserver((records) => {
        if (frame !== undefined || !records.some(affectsOverlayVisibility))
          return;
        frame = window.requestAnimationFrame(() => {
          frame = undefined;
          syncEligibility();
        });
      });
      observer.observe(document.body, {
        attributeFilter: [
          "aria-expanded",
          "aria-hidden",
          "aria-modal",
          "data-snooze-preset-open",
          "disabled",
          "hidden",
          "inert",
          "open",
          "role",
        ],
        attributes: true,
        childList: true,
        subtree: true,
      });
    }

    return () => {
      document.removeEventListener("focusin", onFocusChange, true);
      document.removeEventListener("focusout", onFocusChange, true);
      observer?.disconnect();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [activeCard, composerState, computeShortcutsEligible, scopeKey]);

  // Capture-phase keydown listener enforcing all 8 approval shortcut guardrails.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Guardrail 2: Never fire during IME composition.
      if (isImeComposition(event) || event.key === "Process") return;

      // Guardrail 3: Never fire with modifier keys (Meta, Ctrl, Alt, Shift).
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }

      const isEnter = event.key === "Enter";
      const digitIndex = resolveShortcutActionIndex(event.key);
      if (!isEnter && digitIndex === null) return;

      // Guardrail 1: Must have an active pending approval card in this room.
      const card = getActiveApprovalCard(scopeKey);
      if (!card || card.actions.length === 0) return;

      // Guardrail 7a: Suspend shortcuts while Tier C SecondConfirmBox, deny reason, or draft editor is active.
      if (
        card.secondConfirmOpen ||
        card.denyReasonComposing ||
        card.draftEditing
      ) {
        return;
      }

      // Guardrail 4: Never steal keys from open modals, dialogs, menus, listboxes, or popovers.
      if (hasBlockingOverlayOpen()) return;

      // Guardrail 5: Composer must be strictly empty with no attachments, quotes, picker, or voice mode.
      const composer = getRoomComposerApprovalState(scopeKey);
      if (
        !isComposerCleanForShortcut(
          composer,
          hasSelectedContextMessages,
          voiceActive,
        )
      ) {
        return;
      }

      // Guardrail 6: Focus must be on the empty composer textarea, document.body, or inside the active card.
      const activeEl =
        document.activeElement && document.activeElement !== document.body
          ? document.activeElement
          : event.target instanceof Element
            ? event.target
            : document.activeElement;
      if (
        !isFocusAllowedForApprovalShortcut(activeEl, composer, card, scopeKey)
      ) {
        return;
      }

      // Critical A11y guard: Never hijack Enter when focus is on a button, link, checkbox, or other interactive control.
      if (isEnter && isNativeInteractiveEnterTarget(activeEl)) {
        return;
      }

      // Guardrail 7b (strict alignment with hidden `<kbd>` hints, checked ONLY after Guardrails 4/5/6
      // and native interactive Enter target checks so Enter is never swallowed outside eligible shortcuts):
      // - While collapsed/truncated, do not intercept 1-4 or Enter at all so typing works normally.
      // - During 500ms cooldown, block ALL keyboard shortcuts (approve, remember, deny, and secondary)
      //   so rapid sequential keypresses cannot silently reject or discard while `<kbd>` hints are hidden.
      if (card.requiresExpandBeforeApprove) {
        return;
      }
      if (card.cooldownActive) {
        if (isEnter) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      const targetAction = isEnter
        ? card.actions.find((action) => action.kind === "approve")
        : card.actions[digitIndex!];
      if (!targetAction || targetAction.disabled) return;

      event.preventDefault();
      event.stopPropagation();
      targetAction.invoke();
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [activeCard, hasSelectedContextMessages, scopeKey, voiceActive]);

  return null;
}
