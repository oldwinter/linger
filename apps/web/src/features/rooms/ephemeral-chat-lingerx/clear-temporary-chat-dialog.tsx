import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Button, buttonClassName } from "@/components/ui/button";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { getOpenModalDialogs } from "@/lib/modal-presence";

import { temporaryChatMessages as m } from "./ephemeral-chat-lingerx.messages";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isFocusableTarget(
  element: HTMLElement | null,
): element is HTMLElement {
  return Boolean(
    element &&
    element.isConnected &&
    !element.closest("[inert]") &&
    !element.hasAttribute("disabled") &&
    element.getAttribute("aria-disabled") !== "true",
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (const element of container.querySelectorAll<HTMLElement>(
    FOCUSABLE_SELECTOR,
  )) {
    if (isFocusableTarget(element)) {
      result.push(element);
    }
  }
  return result;
}

export interface ClearTemporaryChatDialogProps {
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly returnFocusTo?: RefObject<HTMLElement | null>;
}

/**
 * Accessible confirmation modal for ending and clearing a Temporary Chat.
 * Initial focus lands on Cancel, destructive confirmation carries
 * `data-voice-risk="never"`, and keyboard trapping plus top-most modal Escape
 * handling preserve focus integrity without persisting any state.
 */
export function ClearTemporaryChatDialog({
  onCancel,
  onConfirm,
  returnFocusTo,
}: ClearTemporaryChatDialogProps) {
  const t = useT();
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const skipFocusRestoreRef = useRef(false);

  const [opener] = useState<HTMLElement | null>(() => {
    if (typeof document === "undefined") {
      return null;
    }
    const active = document.activeElement;
    return active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
      ? active
      : null;
  });

  const handleCancelEvent = useEffectEvent(() => onCancel());
  const resolveFallbackTarget = useEffectEvent(
    () => returnFocusTo?.current ?? null,
  );

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    cancelButtonRef.current?.focus();

    return () => {
      if (skipFocusRestoreRef.current) {
        return;
      }
      const fallback = resolveFallbackTarget();
      queueMicrotask(() => {
        if (dialog?.isConnected) {
          return;
        }
        const active = document.activeElement;
        if (
          active !== null &&
          active !== document.body &&
          active !== document.documentElement &&
          (!dialog || !dialog.contains(active))
        ) {
          return;
        }
        const target = isFocusableTarget(opener)
          ? opener
          : isFocusableTarget(fallback)
            ? fallback
            : null;
        target?.focus();
      });
    };
  }, [opener]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      const dialog = dialogRef.current;
      if (!dialog) {
        return;
      }
      const openModals = getOpenModalDialogs();
      const topModal = openModals[openModals.length - 1];
      if (topModal && topModal !== dialog) {
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handleCancelEvent();
        return;
      }

      if (
        event.key !== "Tab" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return;
      }

      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;

      if (event.shiftKey) {
        if (
          active === first ||
          active === dialog ||
          !(active instanceof Node) ||
          !dialog.contains(active)
        ) {
          event.preventDefault();
          last.focus();
        }
      } else if (
        active === last ||
        active === dialog ||
        !(active instanceof Node) ||
        !dialog.contains(active)
      ) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  function handleConfirm() {
    skipFocusRestoreRef.current = true;
    onConfirm();
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        aria-hidden="true"
        className="fixed inset-0 bg-black/50"
        data-testid="temporary-chat-clear-backdrop"
        onClick={onCancel}
      />
      <div
        aria-describedby={descriptionId}
        aria-labelledby={titleId}
        aria-modal="true"
        className="relative z-10 w-full max-w-sm rounded-2xl border border-app-border bg-app-surface p-5 text-app-ink shadow-xl outline-none"
        data-testid="temporary-chat-clear-dialog"
        ref={dialogRef}
        role="alertdialog"
        tabIndex={-1}
      >
        <h2 className="text-base font-semibold tracking-tight" id={titleId}>
          {t(m.clearConfirmTitle)}
        </h2>
        <p className="mt-2 text-sm leading-6 text-app-muted" id={descriptionId}>
          {t(m.clearConfirmDescription)}
        </p>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            className={buttonClassName({ size: "compact", tone: "secondary" })}
            data-testid="temporary-chat-clear-cancel"
            data-voice-close=""
            onClick={onCancel}
            ref={cancelButtonRef}
            type="button"
          >
            {t(commonMessages.cancel)}
          </button>
          <Button
            data-testid="temporary-chat-clear-confirm"
            data-voice-risk="never"
            onClick={handleConfirm}
            size="compact"
            tone="danger"
          >
            {t(m.clearConfirmAction)}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
