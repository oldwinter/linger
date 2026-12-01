import { AlertCircleIcon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

const VIEWPORT_EDGE_GAP_PX = 12;
const DEFAULT_CARD_WIDTH_PX = 288;

function isInsideNotice(
  wrapper: HTMLDivElement | null,
  popover: HTMLDivElement | null,
  node: EventTarget | null,
): boolean {
  if (!(node instanceof Node)) return false;
  return Boolean(wrapper?.contains(node) || popover?.contains(node));
}

export interface HeaderAlertNoticeAction {
  readonly label: string;
  readonly to: string;
}

export interface HeaderAlertNoticeProps {
  readonly action?: HeaderAlertNoticeAction;
  readonly className?: string;
  readonly dismissLabel: string;
  readonly onDismiss: () => void;
  readonly text: string;
}

/**
 * Collapsed header alert icon that reveals a portaled floating card on hover,
 * keyboard focus, or click/tap. The card clamps inside the viewport so sibling
 * header buttons on narrow screens cannot push it off the left or right edge.
 * Mouse hover and click-pinned states stay separate so clicking a hovered icon
 * pins it open instead of immediately closing it, and pointer-triggered focus
 * does not race the first tap on touch devices.
 */
export function HeaderAlertNotice({
  action,
  className,
  dismissLabel,
  onDismiss,
  text,
}: HeaderAlertNoticeProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const suppressFocusRef = useRef(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const open = hovered || focused || pinned;

  function close(): void {
    setHovered(false);
    setFocused(false);
    setPinned(false);
  }

  useLayoutEffect(() => {
    if (!open || !wrapperRef.current || !popoverRef.current) return;
    const anchor = wrapperRef.current;
    const popover = popoverRef.current;

    function positionPopover(): void {
      const viewportWidth =
        document.documentElement.clientWidth > 0
          ? Math.min(document.documentElement.clientWidth, window.innerWidth)
          : window.innerWidth;
      const viewportHeight =
        document.documentElement.clientHeight > 0
          ? Math.min(document.documentElement.clientHeight, window.innerHeight)
          : window.innerHeight;
      const maxWidth = Math.max(0, viewportWidth - VIEWPORT_EDGE_GAP_PX * 2);
      popover.style.maxWidth = `${maxWidth}px`;

      const anchorBounds = anchor.getBoundingClientRect();
      const popoverBounds = popover.getBoundingClientRect();
      const width =
        popoverBounds.width > 0
          ? popoverBounds.width
          : Math.min(DEFAULT_CARD_WIDTH_PX, maxWidth);
      const height = popoverBounds.height;

      const maxLeft = Math.max(
        VIEWPORT_EDGE_GAP_PX,
        viewportWidth - width - VIEWPORT_EDGE_GAP_PX,
      );
      const left = Math.max(
        VIEWPORT_EDGE_GAP_PX,
        Math.min(anchorBounds.right - width, maxLeft),
      );

      const spaceBelow =
        viewportHeight - anchorBounds.bottom - VIEWPORT_EDGE_GAP_PX;
      const spaceAbove = anchorBounds.top - VIEWPORT_EDGE_GAP_PX;
      const placeAbove =
        height > 0 && height > spaceBelow && spaceAbove > spaceBelow;
      popover.dataset.side = placeAbove ? "top" : "bottom";

      const idealTop = placeAbove
        ? anchorBounds.top - height
        : anchorBounds.bottom;
      const maxTop = Math.max(
        VIEWPORT_EDGE_GAP_PX,
        viewportHeight - height - VIEWPORT_EDGE_GAP_PX,
      );
      const top = Math.max(VIEWPORT_EDGE_GAP_PX, Math.min(idealTop, maxTop));

      popover.style.left = `${left}px`;
      popover.style.top = `${top}px`;
    }

    positionPopover();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(positionPopover)
        : null;
    if (observer) {
      observer.observe(anchor);
      observer.observe(popover);
      const header = anchor.closest("header");
      if (header) observer.observe(header);
    }
    window.addEventListener("resize", positionPopover);
    window.addEventListener("scroll", positionPopover, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", positionPopover);
      window.removeEventListener("scroll", positionPopover, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      const trigger = wrapperRef.current?.querySelector<HTMLButtonElement>(
        "button[aria-expanded]",
      );
      const focusInside = isInsideNotice(
        wrapperRef.current,
        popoverRef.current,
        document.activeElement,
      );
      close();
      if (focusInside && trigger && document.activeElement !== trigger) {
        suppressFocusRef.current = true;
        trigger.focus();
        suppressFocusRef.current = false;
      }
    }
    function handlePointerDown(event: PointerEvent): void {
      if (
        !isInsideNotice(wrapperRef.current, popoverRef.current, event.target)
      ) {
        close();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [open]);

  return (
    <div
      className={cn("relative shrink-0", className)}
      onBlur={(event) => {
        if (
          !isInsideNotice(
            wrapperRef.current,
            popoverRef.current,
            event.relatedTarget,
          )
        ) {
          setFocused(false);
          // Only unpin when focus moves to another element outside the trigger
          // and popover; clicking non-focusable text inside the popover blurs
          // with relatedTarget === null, and outside taps are closed by
          // pointerdown.
          if (event.relatedTarget !== null) {
            setPinned(false);
          }
        }
      }}
      onFocus={() => {
        if (suppressFocusRef.current) {
          suppressFocusRef.current = false;
          return;
        }
        setFocused(true);
      }}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return;
        setHovered(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "touch") return;
        if (
          isInsideNotice(
            wrapperRef.current,
            popoverRef.current,
            event.relatedTarget,
          )
        ) {
          return;
        }
        setHovered(false);
      }}
      ref={wrapperRef}
    >
      <Button
        aria-expanded={open}
        aria-label={text}
        className="!rounded-lg border-0 text-app-danger"
        onClick={() => {
          suppressFocusRef.current = false;
          if (pinned) {
            close();
            return;
          }
          setPinned(true);
        }}
        onPointerCancel={() => {
          suppressFocusRef.current = false;
        }}
        onPointerDown={() => {
          suppressFocusRef.current = true;
        }}
        onPointerLeave={() => {
          suppressFocusRef.current = false;
        }}
        onPointerUp={() => {
          suppressFocusRef.current = false;
        }}
        size="compactIcon"
        tone="ghost"
        type="button"
      >
        <Icon icon={AlertCircleIcon} size={16} />
      </Button>
      {open
        ? createPortal(
            <div
              className="fixed top-0 left-0 z-50 w-72 max-w-[calc(100vw-1.5rem)] pt-1.5 data-[side=top]:pt-0 data-[side=top]:pb-1.5"
              data-side="bottom"
              onPointerEnter={(event) => {
                if (event.pointerType === "touch") return;
                setHovered(true);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "touch") return;
                if (
                  isInsideNotice(
                    wrapperRef.current,
                    popoverRef.current,
                    event.relatedTarget,
                  )
                ) {
                  return;
                }
                setHovered(false);
              }}
              ref={popoverRef}
            >
              <div
                className="flex w-full items-start gap-2 rounded-xl bg-app-surface px-3 py-2.5 text-xs text-app-ink shadow-lg"
                role="alert"
              >
                <span
                  aria-hidden="true"
                  className="mt-1.5 size-1.5 shrink-0 rounded-full bg-app-danger"
                />
                <div className="min-w-0 flex-1 leading-5">
                  <p>{text}</p>
                  {action ? (
                    <Link
                      className="mt-1 inline-block font-medium text-app-link underline-offset-2 hover:underline"
                      onClick={close}
                      to={action.to}
                    >
                      {action.label}
                    </Link>
                  ) : null}
                </div>
                <Button
                  aria-label={dismissLabel}
                  className="-mt-0.5 -mr-1 size-7 shrink-0 text-app-subtle hover:text-app-ink"
                  data-voice-close=""
                  onClick={() => {
                    close();
                    onDismiss();
                  }}
                  size="compactIcon"
                  title={dismissLabel}
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={14} />
                </Button>
              </div>
            </div>,
            // A modal dialog makes everything outside it inert, so a notice
            // opened inside one stays inside the dialog to remain interactive.
            wrapperRef.current?.closest("dialog[open]") ?? document.body,
          )
        : null}
    </div>
  );
}
