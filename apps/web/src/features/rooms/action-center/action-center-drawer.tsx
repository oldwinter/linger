import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { getOpenModalDialogs } from "@/lib/modal-presence";

import { requestPocketNoteClose } from "../pocket-notes/pocket-note-hold";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import type { RecentlyCompletedTask } from "../working-now";
import type { ActionCenterTab } from "./action-center-summary";
import { LiveCenterErrorBoundary } from "./live-center-boundary";
import {
  type ActionCenterTabRequest,
  LiveCenterPanel,
} from "./live-center-panel";

export type { ActionCenterTab, ActionCenterTabRequest };

export interface ActionCenterDrawerProps {
  accountId?: string;
  activeRoomId?: string;
  currentActorId?: string;
  failedRoomIds: readonly string[];
  failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
  initialTab?: ActionCenterTab;
  onClose: () => void;
  onNavigate?: () => void;
  onTaskCanceled?: (taskId: string) => void;
  onTaskCancelFailed?: (taskId: string) => void;
  recentlyCompletedTasks?: readonly RecentlyCompletedTask[];
  /** Fallback trigger element to restore focus to when the drawer closes. */
  returnFocusTo?: RefObject<HTMLElement | null>;
  rooms: readonly TeamHubRoomListItem[];
  runningRoomIds: readonly string[];
  runningTasks?: readonly TenantRunningTask[];
  tabRequest?: ActionCenterTabRequest;
  tenantId: string;
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  '[href]:not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isFocusableElement(
  element: HTMLElement | null,
): element is HTMLElement {
  return Boolean(
    element &&
    element.isConnected &&
    !element.hidden &&
    !element.closest("[inert]") &&
    !element.hasAttribute("disabled") &&
    element.getAttribute("aria-disabled") !== "true",
  );
}

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => isFocusableElement(element),
  );
}

function isVisiblePopupElement(element: HTMLElement): boolean {
  return (
    element.isConnected &&
    !element.hidden &&
    !element.closest("[hidden]") &&
    element.getAttribute("aria-hidden") !== "true"
  );
}

function hasOpenNestedDismissible(dialog: HTMLElement | null): boolean {
  if (document.querySelector('[data-activity-popover-open="true"]')) {
    return true;
  }
  if (getOpenModalDialogs().some((modal) => modal !== dialog)) return true;
  if (dialog?.querySelector('[data-snooze-preset-open="true"]')) return true;
  const liveCenterFilter = document.querySelector<HTMLElement>(
    '[data-testid="live-center-filter-popover"]',
  );
  if (liveCenterFilter && isVisiblePopupElement(liveCenterFilter)) {
    return true;
  }
  for (const popup of document.querySelectorAll<HTMLElement>(
    '[role="menu"], [role="listbox"]',
  )) {
    if (isVisiblePopupElement(popup)) return true;
  }
  return false;
}

/**
 * Accessible overlay dialog shell hosting the unified Live Center panel.
 * Used in Simple Mode (where the left navigation rail is hidden) and on
 * routes without the three-column Rooms workbench sidebar.
 */
export function ActionCenterDrawer({
  accountId,
  activeRoomId,
  currentActorId,
  failedRoomIds,
  failedRoomsByRoomId,
  initialTab,
  onClose,
  onNavigate,
  onTaskCanceled,
  onTaskCancelFailed,
  recentlyCompletedTasks,
  returnFocusTo,
  rooms,
  runningRoomIds,
  runningTasks,
  tabRequest,
  tenantId,
}: ActionCenterDrawerProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const skipFocusRestoreRef = useRef(false);

  const [initialOpener] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null,
  );
  const resolveReturnFocus = useEffectEvent(
    () => returnFocusTo?.current ?? null,
  );
  const handleClose = useEffectEvent(() => onClose());

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener =
      initialOpener && (!dialog || !dialog.contains(initialOpener))
        ? initialOpener
        : document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body &&
            (!dialog || !dialog.contains(document.activeElement))
          ? document.activeElement
          : null;

    requestPocketNoteClose();
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented || hasOpenNestedDismissible(dialog)) {
          return;
        }
        event.preventDefault();
        handleClose();
        return;
      }
      if (event.key === "Tab" && dialog) {
        if (event.defaultPrevented || hasOpenNestedDismissible(dialog)) {
          return;
        }
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (skipFocusRestoreRef.current) return;
      const focusWasInside =
        !dialog ||
        document.activeElement === null ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement ||
        dialog.contains(document.activeElement);
      if (focusWasInside) {
        const fallback = resolveReturnFocus();
        queueMicrotask(() => {
          if (skipFocusRestoreRef.current || dialog?.isConnected) return;
          const active = document.activeElement;
          if (
            active !== null &&
            active !== document.body &&
            active !== document.documentElement
          ) {
            return;
          }
          const target = isFocusableElement(opener)
            ? opener
            : isFocusableElement(fallback)
              ? fallback
              : null;
          target?.focus();
        });
      }
    };
  }, [initialOpener]);

  const handleRoomJump = () => {
    skipFocusRestoreRef.current = true;
    onClose();
    onNavigate?.();
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="action-center-backdrop fixed inset-0 z-50 flex justify-start"
      data-side="left"
      data-testid="action-center-backdrop"
    >
      <div
        aria-hidden="true"
        className="fixed inset-0 bg-(--app-overlay)"
        data-testid="action-center-scrim"
        onClick={onClose}
        style={{
          WebkitBackdropFilter: "blur(2px)",
          backdropFilter: "blur(2px)",
        }}
      />
      <section
        aria-labelledby={titleId}
        aria-modal="true"
        className="action-center-drawer-panel relative z-10 flex h-full w-full max-w-[440px] flex-col border-r border-border bg-card shadow-2xl outline-none"
        data-desktop-no-drag=""
        data-side="left"
        data-testid="action-center-drawer"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <LiveCenterErrorBoundary
          mode="overlay"
          resetKey={`${tenantId}:${tabRequest?.seq ?? 0}`}
        >
          <LiveCenterPanel
            accountId={accountId}
            activeRoomId={activeRoomId}
            closeButtonRef={closeButtonRef}
            currentActorId={currentActorId}
            failedRoomIds={failedRoomIds}
            failedRoomsByRoomId={failedRoomsByRoomId}
            initialTab={initialTab}
            mode="overlay"
            onClose={onClose}
            onNavigate={handleRoomJump}
            onTaskCanceled={onTaskCanceled}
            onTaskCancelFailed={onTaskCancelFailed}
            recentlyCompletedTasks={recentlyCompletedTasks}
            rooms={rooms}
            runningRoomIds={runningRoomIds}
            runningTasks={runningTasks}
            tabRequest={tabRequest}
            tenantId={tenantId}
            titleId={titleId}
          />
        </LiveCenterErrorBoundary>
      </section>
    </div>,
    document.body,
  );
}
