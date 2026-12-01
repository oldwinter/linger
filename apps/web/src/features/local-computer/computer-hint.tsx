import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { cn } from "@/lib/cn";

const viewportMarginPx = 12;
const hintGapPx = 6;
const defaultHintWidthPx = 240;
const defaultHintHeightPx = 36;
const defaultCardWidthPx = 320;
const defaultCardHeightPx = 96;

interface FloatingBox {
  readonly left: number;
  readonly maxWidth: number;
  readonly top: number;
}

function viewportBounds(): { height: number; width: number } {
  const docWidth = document.documentElement.clientWidth;
  const docHeight = document.documentElement.clientHeight;
  const width =
    docWidth > 0 ? Math.min(docWidth, window.innerWidth) : window.innerWidth;
  const height =
    docHeight > 0
      ? Math.min(docHeight, window.innerHeight)
      : window.innerHeight;
  return { height, width };
}

function clampFloatingBox({
  align,
  anchor,
  fallbackHeight,
  fallbackWidth,
  gap,
  maxWidthCap,
  panelRect,
  placement,
}: {
  readonly align: "center" | "end" | "start";
  readonly anchor: DOMRect;
  readonly fallbackHeight: number;
  readonly fallbackWidth: number;
  readonly gap: number;
  readonly maxWidthCap: number;
  readonly panelRect: DOMRect | undefined;
  readonly placement: "top" | "bottom";
}): FloatingBox {
  const { height: viewportHeight, width: viewportWidth } = viewportBounds();
  const maxWidth = Math.max(
    120,
    Math.min(maxWidthCap, viewportWidth - viewportMarginPx * 2),
  );
  const measuredWidth =
    panelRect && panelRect.width > 0 ? panelRect.width : fallbackWidth;
  const width = Math.min(measuredWidth, maxWidth);
  const height =
    panelRect && panelRect.height > 0 ? panelRect.height : fallbackHeight;

  const preferredLeft =
    align === "start"
      ? anchor.left
      : align === "end"
        ? anchor.right - width
        : anchor.left + anchor.width / 2 - width / 2;
  const maxLeft = Math.max(
    viewportMarginPx,
    viewportWidth - width - viewportMarginPx,
  );
  const left = Math.min(Math.max(preferredLeft, viewportMarginPx), maxLeft);

  const aboveTop = anchor.top - gap - height;
  const belowTop = anchor.bottom + gap;
  const preferTop = placement === "top";
  const fitsAbove = aboveTop >= viewportMarginPx;
  const fitsBelow = belowTop + height <= viewportHeight - viewportMarginPx;
  const preferredTop = preferTop
    ? fitsAbove || !fitsBelow
      ? aboveTop
      : belowTop
    : fitsBelow || !fitsAbove
      ? belowTop
      : aboveTop;
  const maxTop = Math.max(
    viewportMarginPx,
    viewportHeight - height - viewportMarginPx,
  );
  const top = Math.min(Math.max(preferredTop, viewportMarginPx), maxTop);

  return { left, maxWidth, top };
}

/**
 * Explanations on this page appear on hover or keyboard focus, so the page
 * itself only carries names, one-line states and actions.
 */
export function Hint({
  align = "center",
  children,
  className,
  floating = false,
  focusable = false,
  fullWidth = false,
  placement = "top",
  text,
}: {
  /** Horizontal anchor for the tooltip so edge triggers stay inside the viewport. */
  align?: "center" | "end" | "start";
  children: ReactNode;
  className?: string;
  /** Uses fixed viewport coordinates so tooltips escape overflow-x scroll containers. */
  floating?: boolean;
  /** Lets keyboard users reach a hint whose content is not itself a control. */
  focusable?: boolean;
  /** Uses block-level flex sizing without stacking competing display utilities. */
  fullWidth?: boolean;
  placement?: "top" | "bottom";
  text?: ReactNode;
}) {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const [box, setBox] = useState<FloatingBox | null>(null);
  if (!text) return <>{children}</>;

  function measure() {
    if (!floating) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    setBox(
      clampFloatingBox({
        align,
        anchor: rect,
        fallbackHeight: defaultHintHeightPx,
        fallbackWidth: defaultHintWidthPx,
        gap: hintGapPx,
        maxWidthCap: defaultHintWidthPx,
        panelRect: tooltipRef.current?.getBoundingClientRect(),
        placement,
      }),
    );
  }

  const floatingStyle: CSSProperties | undefined =
    floating && box
      ? {
          left: box.left,
          maxWidth: box.maxWidth,
          top: box.top,
        }
      : undefined;

  return (
    <span
      aria-describedby={focusable ? tooltipId : undefined}
      className={cn(
        "group/hint relative rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        fullWidth ? "flex w-full min-w-0" : "inline-flex",
        className,
      )}
      onFocus={measure}
      onPointerEnter={measure}
      ref={triggerRef}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the focusable wrapper reveals its hint for keyboard users
      tabIndex={focusable ? 0 : undefined}
    >
      {children}
      <span
        className={cn(
          "pointer-events-none invisible z-30 w-max max-w-[min(15rem,calc(100vw-1.5rem))] rounded-md bg-primary px-2.5 py-1.5 text-left text-[11px] leading-snug font-normal text-primary-foreground shadow-sm opacity-0 transition-opacity delay-200 duration-150 group-focus-visible/hint:visible group-focus-visible/hint:opacity-100 group-has-[:focus-visible]/hint:visible group-has-[:focus-visible]/hint:opacity-100 group-hover/hint:visible group-hover/hint:opacity-100 motion-reduce:transition-none",
          floating
            ? "fixed"
            : cn(
                "absolute",
                align === "start"
                  ? "left-0"
                  : align === "end"
                    ? "right-0"
                    : "left-1/2 -translate-x-1/2",
                placement === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5",
              ),
        )}
        id={tooltipId}
        ref={tooltipRef}
        role="tooltip"
        style={floatingStyle}
      >
        {text}
      </span>
    </span>
  );
}

/**
 * A card for explanations that carry a command to copy. It opens on hover or
 * focus, and a tap on its trigger keeps it open, so touch screens reach it.
 */
export function HintCard({
  align = "start",
  children,
  content,
  floating = false,
  focusable = false,
}: {
  /** Which edge of the trigger the card lines up with. */
  align?: "start" | "end";
  children: ReactNode;
  content: ReactNode;
  /** Uses fixed viewport coordinates so the card escapes overflow-x scroll containers. */
  floating?: boolean;
  /** Lets keyboard users reach a card whose trigger is not itself a control. */
  focusable?: boolean;
}) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLSpanElement>(null);
  const [pinned, setPinned] = useState(false);
  const [box, setBox] = useState<FloatingBox | null>(null);

  function measure() {
    if (!floating) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    setBox(
      clampFloatingBox({
        align,
        anchor: rect,
        fallbackHeight: defaultCardHeightPx,
        fallbackWidth: defaultCardWidthPx,
        gap: 0,
        maxWidthCap: defaultCardWidthPx,
        panelRect: cardRef.current?.getBoundingClientRect(),
        placement: "bottom",
      }),
    );
  }

  useEffect(() => {
    if (!pinned) return;
    function onPointerDown(event: PointerEvent) {
      if (
        triggerRef.current &&
        event.target instanceof Node &&
        !triggerRef.current.contains(event.target)
      ) {
        setPinned(false);
      }
    }
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setPinned(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pinned]);

  function handleKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    if (event.key !== "Escape" || !pinned) return;
    event.preventDefault();
    event.stopPropagation();
    setPinned(false);
    triggerRef.current?.focus();
  }

  const floatingStyle: CSSProperties | undefined =
    floating && box
      ? {
          left: box.left,
          maxWidth: box.maxWidth,
          top: box.top,
        }
      : undefined;

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape closes a pinned hint card and returns focus to its trigger
    <span
      className="group/card relative inline-flex"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setPinned(false);
      }}
      onFocus={measure}
      onKeyDown={handleKeyDown}
      onPointerEnter={measure}
      onPointerUp={(event) => {
        // Taps inside the card, such as Copy, leave it open.
        if (!(event.target as Element).closest("[data-hint-card]")) {
          measure();
          setPinned((value) => !value);
        }
      }}
      ref={triggerRef}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the focusable wrapper reveals its card for keyboard users
      tabIndex={focusable ? 0 : undefined}
    >
      {children}
      {/* The transparent top padding bridges the gap so the card stays open while the pointer moves onto it. */}
      <span
        className={cn(
          "invisible z-30 w-[min(20rem,calc(100vw-1.5rem))] pt-1.5 opacity-0 transition-opacity delay-150 duration-150 group-focus-within/card:visible group-focus-within/card:opacity-100 group-hover/card:visible group-hover/card:opacity-100 motion-reduce:transition-none",
          floating
            ? "fixed"
            : cn("absolute top-full", align === "end" ? "right-0" : "left-0"),
          pinned && "visible opacity-100",
        )}
        data-hint-card
        ref={cardRef}
        style={floatingStyle}
      >
        <span className="block rounded-lg bg-popover px-3 py-2.5 text-left text-xs text-muted-foreground shadow-md">
          {content}
        </span>
      </span>
    </span>
  );
}
