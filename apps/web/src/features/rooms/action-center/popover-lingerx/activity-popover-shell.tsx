import {
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";
import { getOpenModalDialogs } from "@/lib/modal-presence";

export type ActivityPopoverLayoutMode = "anchored" | "centered" | "mobile";

export interface ActivityPopoverShellProps {
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly onOpenInChat?: () => void;
  readonly onStep?: (delta: -1 | 1) => void;
  readonly panelMode: "sidebar" | "overlay";
  readonly skipFocusRestoreRef?: RefObject<boolean>;
  readonly targetKey: string;
  readonly titleId: string;
}

interface PopoverGeometry {
  readonly layoutMode: ActivityPopoverLayoutMode;
  readonly left: number;
  readonly portalHost: HTMLElement | null;
  readonly sidebarRight: number;
  readonly topChromeHeight: number;
  readonly topOffset: number;
  readonly viewportWidth: number;
  readonly width: number;
}

const DESKTOP_ANCHOR_MIN_WIDTH = 960;
const MOBILE_MAX_WIDTH = 768;
const ANCHOR_GAP_PX = 12;
const VIEWPORT_RIGHT_MARGIN_PX = 16;
const MIN_POPOVER_WIDTH = 480;
const MAX_POPOVER_WIDTH = 640;

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isFocusableElement(node: HTMLElement | null): node is HTMLElement {
  if (!node || !node.isConnected || node.hidden) return false;
  if (node.closest("[hidden], [aria-hidden='true']")) return false;
  if (
    "disabled" in node &&
    Boolean((node as HTMLButtonElement | HTMLInputElement).disabled)
  ) {
    return false;
  }
  return node.tabIndex >= 0;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ].filter(isFocusableElement);
}

function parseCssPixels(raw: string): number {
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function measureTopChromeHeight(): number {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return 44;
  }
  const root = document.documentElement;
  const computed = window.getComputedStyle(root);
  if (root.hasAttribute("data-desktop-shell")) {
    const headerPx = parseCssPixels(
      computed.getPropertyValue("--app-header-height"),
    );
    return headerPx > 0 ? headerPx : 44;
  }
  const topbarPx = parseCssPixels(
    computed.getPropertyValue("--app-web-topbar-height"),
  );
  if (topbarPx > 0) return topbarPx;
  const topbarEl = document.querySelector<HTMLElement>(
    "[data-web-topbar], .app-web-topbar",
  );
  if (topbarEl) {
    const height = topbarEl.getBoundingClientRect().height;
    if (height > 0) return height;
  }
  return 40;
}

function resolvePortalHost(anchorEl: HTMLElement | null): HTMLElement | null {
  if (!anchorEl) return null;
  const enclosingDialog = anchorEl.closest<HTMLElement>("dialog[open]");
  return enclosingDialog?.isConnected ? enclosingDialog : null;
}

function computeGeometry(
  anchorEl: HTMLElement | null,
  panelMode: "sidebar" | "overlay",
): PopoverGeometry {
  const portalHost = resolvePortalHost(anchorEl);
  const viewportWidth =
    typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : 1280;

  if (viewportWidth < MOBILE_MAX_WIDTH) {
    return {
      layoutMode: "mobile",
      left: 0,
      portalHost,
      sidebarRight: 0,
      topChromeHeight: 0,
      topOffset: 0,
      viewportWidth,
      width: viewportWidth,
    };
  }

  const anchorRect = anchorEl?.getBoundingClientRect();
  const measuredRight =
    anchorRect && anchorRect.width > 0 ? Math.round(anchorRect.right) : 380;
  const availableRightWidth =
    viewportWidth - measuredRight - ANCHOR_GAP_PX - VIEWPORT_RIGHT_MARGIN_PX;

  if (
    panelMode === "sidebar" &&
    viewportWidth >= DESKTOP_ANCHOR_MIN_WIDTH &&
    availableRightWidth >= 360
  ) {
    const idealWidth = Math.max(
      MIN_POPOVER_WIDTH,
      Math.min(MAX_POPOVER_WIDTH, Math.round(viewportWidth * 0.46)),
    );
    const width = Math.max(360, Math.min(idealWidth, availableRightWidth));
    const topChromeHeight = Math.round(measureTopChromeHeight());
    const topOffset = topChromeHeight + 10;
    return {
      layoutMode: "anchored",
      left: measuredRight + ANCHOR_GAP_PX,
      portalHost,
      sidebarRight: measuredRight,
      topChromeHeight,
      topOffset,
      viewportWidth,
      width,
    };
  }

  const topChromeHeight = Math.round(measureTopChromeHeight());
  return {
    layoutMode: "centered",
    left: 0,
    portalHost,
    sidebarRight: 0,
    topChromeHeight,
    topOffset: topChromeHeight + 12,
    viewportWidth,
    width: Math.min(600, viewportWidth - 32),
  };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function hasOpenNestedOverlay(panel: HTMLElement | null): boolean {
  if (
    getOpenModalDialogs().some(
      (modal) =>
        modal !== panel &&
        !(panel !== null && modal.contains(panel)) &&
        (modal.tagName === "DIALOG" ||
          (panel !== null &&
            Boolean(
              panel.compareDocumentPosition(modal) &
              Node.DOCUMENT_POSITION_FOLLOWING,
            ))),
    )
  ) {
    return true;
  }
  if (panel?.querySelector('[data-snooze-preset-open="true"]')) return true;
  const liveCenterFilter = document.querySelector<HTMLElement>(
    '[data-testid="live-center-filter-popover"]',
  );
  if (
    liveCenterFilter &&
    liveCenterFilter.isConnected &&
    !liveCenterFilter.hidden &&
    !liveCenterFilter.closest("[hidden]") &&
    liveCenterFilter.getAttribute("aria-hidden") !== "true"
  ) {
    return true;
  }
  for (const popup of document.querySelectorAll<HTMLElement>(
    '[role="menu"], [role="listbox"]',
  )) {
    if (
      popup.isConnected &&
      !popup.hidden &&
      !popup.closest("[hidden]") &&
      popup.getAttribute("aria-hidden") !== "true"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Orca-inspired floating interactive panel shell:
 * - Wide desktop (`>= 960px`, sidebar mode): anchors cleanly to the right edge
 *   of the Live Center sidebar (`sidebarRight + 12px`), dimming only the right
 *   main content area so the left Live Center list remains directly clickable
 *   for seamless in-place item switching.
 * - Narrow (`768–959px`) or Simple Mode overlay: centered floating modal.
 * - Mobile (`< 768px`): bottom rounded drawer sheet with safe-area padding.
 */
export function ActivityPopoverShell({
  anchorRef,
  children,
  onClose,
  onOpenInChat,
  onStep,
  panelMode,
  skipFocusRestoreRef: externalSkipFocusRestoreRef,
  targetKey,
  titleId,
}: ActivityPopoverShellProps) {
  const panelRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const [geometry, setGeometry] = useState<PopoverGeometry>(() =>
    computeGeometry(anchorRef?.current ?? null, panelMode),
  );

  const handleClose = useEffectEvent(() => onClose());
  const handleStep = useEffectEvent((delta: -1 | 1) => onStep?.(delta));
  const shouldSkipFocusRestore = useEffectEvent(() =>
    Boolean(
      skipFocusRestoreRef.current || externalSkipFocusRestoreRef?.current,
    ),
  );
  const handleOpenInChat = useEffectEvent(() => {
    skipFocusRestoreRef.current = true;
    onOpenInChat?.();
  });

  useLayoutEffect(() => {
    const update = () => {
      setGeometry(computeGeometry(anchorRef?.current ?? null, panelMode));
    };
    update();
    window.addEventListener("resize", update);
    const anchorEl = anchorRef?.current ?? null;
    const observer =
      typeof ResizeObserver !== "undefined" && anchorEl
        ? new ResizeObserver(update)
        : null;
    if (anchorEl && observer) {
      observer.observe(anchorEl);
    }
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [anchorRef, panelMode]);

  // Capture triggering element, move initial focus into the floating popover,
  // and reliably restore focus to the triggering element on close.
  useEffect(() => {
    const panel = panelRef.current;
    const active =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      document.activeElement !== document.documentElement &&
      (!panel || !panel.contains(document.activeElement))
        ? document.activeElement
        : null;
    openerRef.current = active;

    if (panel && !panel.contains(document.activeElement)) {
      const focusables = getFocusableElements(panel);
      const initialTarget = focusables[0] ?? panel;
      initialTarget.focus({ preventScroll: true });
    }

    return () => {
      if (shouldSkipFocusRestore()) {
        return;
      }
      const opener = openerRef.current;
      queueMicrotask(() => {
        if (shouldSkipFocusRestore() || panel?.isConnected) {
          return;
        }
        const current = document.activeElement;
        const focusWasUnset =
          current === null ||
          current === document.body ||
          current === document.documentElement;
        if (focusWasUnset && isFocusableElement(opener)) {
          opener.focus({ preventScroll: true });
        }
      });
    };
  }, []);

  useEffect(() => {
    const anchorEl = anchorRef?.current;
    const active = document.activeElement;
    if (
      anchorEl &&
      active instanceof HTMLElement &&
      anchorEl.contains(active)
    ) {
      openerRef.current = active;
    }
  }, [anchorRef, targetKey]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event) || event.defaultPrevented) return;

      if (event.key === "Escape") {
        if (hasOpenNestedOverlay(panelRef.current)) return;
        event.preventDefault();
        event.stopPropagation();
        handleClose();
        return;
      }

      if (event.key === "Tab") {
        const panel = panelRef.current;
        if (!panel || hasOpenNestedOverlay(panel)) return;
        const panelFocusables = getFocusableElements(panel);
        const anchorEl =
          geometry.layoutMode === "anchored"
            ? (anchorRef?.current ?? null)
            : null;
        const active =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;

        // When anchored on wide desktop, allow Tab navigation inside the
        // uncovered Live Center sidebar, handing off cleanly into the popover
        // at its boundary instead of ever escaping into the dimmed main chat.
        if (anchorEl && active && anchorEl.contains(active)) {
          const anchorFocusables = getFocusableElements(anchorEl);
          const firstAnchor = anchorFocusables[0];
          const lastAnchor = anchorFocusables[anchorFocusables.length - 1];
          if (!event.shiftKey && active === lastAnchor) {
            event.preventDefault();
            event.stopPropagation();
            (panelFocusables[0] ?? panel).focus();
          } else if (event.shiftKey && active === firstAnchor) {
            event.preventDefault();
            event.stopPropagation();
            (panelFocusables[panelFocusables.length - 1] ?? panel).focus();
          }
          return;
        }

        if (panelFocusables.length === 0) {
          event.preventDefault();
          event.stopPropagation();
          panel.focus();
          return;
        }

        const first = panelFocusables[0]!;
        const last = panelFocusables[panelFocusables.length - 1]!;
        const insidePanel = Boolean(active && panel.contains(active));

        if (!insidePanel) {
          event.preventDefault();
          event.stopPropagation();
          (event.shiftKey ? last : first).focus();
          return;
        }

        if (event.shiftKey && (active === first || active === panel)) {
          event.preventDefault();
          event.stopPropagation();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          event.stopPropagation();
          first.focus();
        }
        return;
      }

      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "o"
      ) {
        if (onOpenInChat) {
          event.preventDefault();
          event.stopPropagation();
          handleOpenInChat();
        }
        return;
      }

      if (
        (event.key === "ArrowUp" || event.key === "ArrowDown") &&
        onStep &&
        (event.altKey || !isEditableTarget(event.target))
      ) {
        if (hasOpenNestedOverlay(panelRef.current)) return;
        event.preventDefault();
        event.stopPropagation();
        handleStep(event.key === "ArrowUp" ? -1 : 1);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [anchorRef, geometry.layoutMode, onOpenInChat, onStep]);

  if (typeof document === "undefined") return null;

  const isAnchored = geometry.layoutMode === "anchored";
  const isMobile = geometry.layoutMode === "mobile";
  const backdropZ =
    panelMode === "overlay" || !isAnchored ? "z-[58]" : "z-[48]";
  const panelZ = panelMode === "overlay" || !isAnchored ? "z-[59]" : "z-[49]";

  return createPortal(
    <>
      {/* Backdrop: right-only veil on wide desktop so the left Live Center list stays directly clickable */}
      <div
        aria-hidden="true"
        className={cn(
          "fixed transition-opacity duration-150 motion-reduce:transition-none",
          backdropZ,
          isAnchored ? "bg-(--app-overlay)" : "inset-0 bg-(--app-overlay)",
        )}
        data-popover-backdrop={geometry.layoutMode}
        data-testid="activity-popover-backdrop"
        onClick={onClose}
        style={
          isAnchored
            ? {
                WebkitBackdropFilter: "blur(1px)",
                backdropFilter: "blur(1px)",
                bottom: 0,
                left: geometry.sidebarRight,
                right: 0,
                top: geometry.topChromeHeight,
              }
            : {
                WebkitBackdropFilter: "blur(2px)",
                backdropFilter: "blur(2px)",
              }
        }
      />

      <section
        aria-labelledby={titleId}
        aria-modal={isAnchored ? undefined : true}
        className={cn(
          "fixed flex flex-col overflow-hidden border border-border/90 bg-popover text-foreground shadow-xl ring-1 ring-border/40 outline-none",
          panelZ,
          isAnchored && "rounded-2xl",
          geometry.layoutMode === "centered" &&
            "top-1/2 left-1/2 max-h-[calc(100dvh-48px)] -translate-x-1/2 -translate-y-1/2 rounded-2xl",
          isMobile &&
            "inset-x-0 bottom-0 h-[92dvh] rounded-t-2xl border-x-0 border-b-0 pb-[env(safe-area-inset-bottom)]",
        )}
        data-activity-popover-open="true"
        data-desktop-no-drag=""
        data-popover-mode={geometry.layoutMode}
        data-popover-target-key={targetKey}
        data-testid="activity-popover-panel"
        ref={panelRef}
        role="dialog"
        style={
          isAnchored
            ? {
                height: `calc(100dvh - ${geometry.topOffset}px - 16px)`,
                left: geometry.left,
                top: geometry.topOffset,
                width: geometry.width,
              }
            : geometry.layoutMode === "centered"
              ? {
                  height: "min(720px, calc(100dvh - 48px))",
                  width: geometry.width,
                }
              : undefined
        }
        tabIndex={-1}
      >
        {isMobile ? (
          <div
            aria-hidden="true"
            className="flex shrink-0 justify-center pt-2 pb-1"
          >
            <span className="h-1 w-10 rounded-full bg-border-hover" />
          </div>
        ) : null}
        <div
          className="flex min-h-0 flex-1 flex-col"
          data-testid="live-center-detail-pane"
        >
          {children}
        </div>
      </section>
    </>,
    geometry.portalHost?.isConnected ? geometry.portalHost : document.body,
  );
}
