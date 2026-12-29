import "@/app/room-chat-surface.css";

import { Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

export type DialogSize = "sm" | "md" | "lg" | "xl";

interface DialogCloseButtonProps {
  disabled?: boolean;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
}

export function DialogCloseButton({
  disabled,
  onClick,
  ref,
}: DialogCloseButtonProps) {
  const t = useT();
  return (
    <button
      aria-label={t(commonMessages.close)}
      className="app-dialog-close"
      data-voice-close
      disabled={disabled}
      onClick={onClick}
      ref={ref}
      type="button"
    >
      <Icon icon={Cancel01Icon} size={16} />
    </button>
  );
}

const focusableSelector = [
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

function focusableElements(root: Element | null): HTMLElement[] {
  if (!root) {
    return [];
  }

  const elements: HTMLElement[] = [];
  for (const element of root.querySelectorAll<HTMLElement>(focusableSelector)) {
    if (!element.closest("[inert]")) {
      elements.push(element);
    }
  }
  return elements;
}

function firstFocusable(root: Element | null): HTMLElement | null {
  return focusableElements(root)[0] ?? null;
}

function captureActiveOpener(): HTMLElement | null {
  if (typeof document === "undefined") {
    return null;
  }
  const active = document.activeElement;
  return active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement
    ? active
    : null;
}

export function ModalDialog({
  ariaLabel,
  children,
  className = "",
  closeDisabled = false,
  closeOnBackdrop = false,
  description,
  footer,
  headerActions,
  onCancel,
  onClose,
  open = true,
  returnFocusTo,
  size,
  title,
  trapFocus = false,
}: {
  /** Used when no `title` names the dialog; a titled dialog labels itself. */
  ariaLabel?: string;
  children: ReactNode;
  className?: string;
  /** Block Close, Escape and backdrop dismissal while an operation cannot be interrupted. */
  closeDisabled?: boolean;
  closeOnBackdrop?: boolean;
  /** Optional subtitle under the title. */
  description?: ReactNode;
  /** Right-aligned action row; omitted dialogs render no footer. */
  footer?: ReactNode;
  /** Icon buttons that sit before Close in the header, such as a toggle. */
  headerActions?: ReactNode;
  /** Overrides Escape handling when a dialog has an inner editing stage to exit first. */
  onCancel?: () => void;
  onClose: () => void;
  /** Keep-alive visibility toggle: `false` closes `<dialog>` without unmounting children. */
  open?: boolean;
  /** Fallback focus target when the element that opened this dialog unmounted. */
  returnFocusTo?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
  /** One of four standard widths; omit for a full-screen or custom frame. */
  size?: DialogSize;
  /** Rendering a title opts the dialog into the shared header/body/footer chrome. */
  title?: ReactNode;
  /** Opt-in explicit JS Tab/Shift+Tab focus trap and fallback Escape handling. */
  trapFocus?: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeFromBackdrop = useEffectEvent(() => {
    if (!closeDisabled) onClose();
  });
  const resolveReturnFocus = useEffectEvent(() =>
    typeof returnFocusTo === "function"
      ? returnFocusTo()
      : (returnFocusTo?.current ?? null),
  );
  const headingId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const standard = title !== undefined;
  // Capture the opener on every false -> true transition before commit so a
  // child `autoFocus` cannot overwrite it and keep-alive dialogs never retain
  // a stale opener from an earlier open cycle.
  const [openerSnapshot, setOpenerSnapshot] = useState<{
    open: boolean;
    opener: HTMLElement | null;
  }>(() => ({
    open,
    opener: open ? captureActiveOpener() : null,
  }));
  if (openerSnapshot.open !== open) {
    setOpenerSnapshot({
      open,
      opener: open ? captureActiveOpener() : null,
    });
  }
  const activeOpener = openerSnapshot.opener;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;

    if (!dialog) {
      return;
    }

    if (!open) {
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
      return;
    }

    const opener =
      activeOpener && !dialog.contains(activeOpener)
        ? activeOpener
        : document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body &&
            document.activeElement !== document.documentElement &&
            !dialog.contains(document.activeElement)
          ? document.activeElement
          : null;

    if (typeof dialog.showModal === "function") {
      if (!dialog.open) {
        dialog.showModal();
        // showModal focuses the header's first button (a header action or
        // Close); keep initial focus on the content. Moving focus on from a
        // focused control would mark it keyboard focus, so the first row or
        // field lit up on every open; it shows only once the person uses the
        // keyboard.
        const close = closeButtonRef.current;
        const focused = document.activeElement;
        const header = dialog.querySelector(".app-dialog-header");
        if (
          close &&
          focused instanceof HTMLElement &&
          header?.contains(focused)
        ) {
          // A control marked data-autofocus starts the dialog; React's
          // autoFocus never reaches the DOM, so showModal() cannot see it.
          const target =
            dialog.querySelector<HTMLElement>("[data-autofocus]") ??
            firstFocusable(dialog.querySelector(".app-dialog-body")) ??
            firstFocusable(dialog.querySelector(".app-dialog-footer")) ??
            close;
          // Refocusing a header button would keep its ring, so it lets go
          // first.
          focused.blur();
          target.focus({ focusVisible: false });
        }
      }
    } else {
      dialog.setAttribute("open", "");
      if (trapFocus) {
        const target =
          dialog.querySelector<HTMLElement>("[data-autofocus]") ??
          firstFocusable(dialog.querySelector(".app-dialog-body")) ??
          firstFocusable(dialog.querySelector(".app-dialog-footer")) ??
          closeButtonRef.current ??
          firstFocusable(dialog);
        target?.focus();
      }
    }

    return () => {
      const focusWasInside =
        document.activeElement === null ||
        document.activeElement === document.body ||
        dialog.contains(document.activeElement);
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
      if (focusWasInside) {
        const fallback = resolveReturnFocus();
        // Defer past StrictMode's synchronous effect replay so only a real
        // close or unmount restores focus, without stomping explicit caller focus.
        queueMicrotask(() => {
          if (dialog.isConnected && dialog.open) return;
          const active = document.activeElement;
          if (
            active !== null &&
            active !== document.body &&
            active !== document.documentElement &&
            !dialog.contains(active)
          ) {
            return;
          }
          const target = isFocusableTarget(opener)
            ? opener
            : isFocusableTarget(fallback)
              ? fallback
              : (() => {
                  const openDialogs =
                    document.querySelectorAll<HTMLDialogElement>(
                      "dialog[open]",
                    );
                  const outerDialog = openDialogs[openDialogs.length - 1];
                  return outerDialog ? firstFocusable(outerDialog) : null;
                })();
          if (target) target.focus();
        });
      }
    };
  }, [activeOpener, open, trapFocus]);

  useEffect(() => {
    const dialog = dialogRef.current;

    if (!dialog || !closeOnBackdrop || !open) {
      return;
    }

    const handleBackdropClick = (event: MouseEvent) => {
      if (event.target === dialog) closeFromBackdrop();
    };
    dialog.addEventListener("click", handleBackdropClick);
    return () => dialog.removeEventListener("click", handleBackdropClick);
  }, [closeOnBackdrop, open]);

  return createPortal(
    <dialog
      aria-label={standard ? undefined : ariaLabel}
      aria-labelledby={standard ? headingId : undefined}
      className={`app-dialog ${standard ? "app-dialog-standard" : ""} ${className}`}
      data-modal="true"
      data-size={size}
      hidden={!open}
      onCancel={(event) => {
        if (event.target !== event.currentTarget || event.defaultPrevented) {
          return;
        }
        event.preventDefault();
        if (!closeDisabled) (onCancel ?? onClose)();
      }}
      onKeyDown={
        trapFocus
          ? (event) => {
              if (
                event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                event.defaultPrevented
              ) {
                return;
              }
              if (event.key === "Escape") {
                const dialog = dialogRef.current;
                if (dialog && typeof dialog.showModal !== "function") {
                  event.preventDefault();
                  if (!closeDisabled) (onCancel ?? onClose)();
                }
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
              const dialog = dialogRef.current;
              if (!dialog) return;
              const focusables = focusableElements(dialog);
              if (focusables.length === 0) return;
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
                !(active instanceof Node) ||
                !dialog.contains(active)
              ) {
                event.preventDefault();
                first.focus();
              }
            }
          : undefined
      }
      ref={dialogRef}
    >
      {standard ? (
        <>
          {/* The title shares its row with the close button; the description
              runs below at the dialog's full width, as wide as the footer. */}
          <header className="app-dialog-header">
            <div className="app-dialog-title-row">
              <h2 className="app-dialog-title min-w-0 flex-1" id={headingId}>
                {title}
              </h2>
              {headerActions !== undefined ? (
                <div className="flex shrink-0 items-center gap-1">
                  {headerActions}
                  <DialogCloseButton
                    disabled={closeDisabled}
                    onClick={onClose}
                    ref={closeButtonRef}
                  />
                </div>
              ) : (
                <DialogCloseButton
                  disabled={closeDisabled}
                  onClick={onClose}
                  ref={closeButtonRef}
                />
              )}
            </div>
            {description !== undefined ? (
              <p className="app-dialog-description">{description}</p>
            ) : null}
          </header>
          <div className="app-dialog-body">{children}</div>
          {footer !== undefined ? (
            <footer className="app-dialog-footer">{footer}</footer>
          ) : null}
        </>
      ) : (
        children
      )}
    </dialog>,
    document.body,
  );
}
