import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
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
const focusableTriggerSelector = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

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

function hasFocusVisibleWithin(root: HTMLElement | null): boolean {
  if (!root) return false;
  try {
    return (
      root.matches(":focus-visible") ||
      root.querySelector(":focus-visible") !== null
    );
  } catch {
    return false;
  }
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
  const pointerFocusRef = useRef(false);
  const hoveredRef = useRef(false);
  const focusVisibleRef = useRef(false);
  const [hovered, setHovered] = useState(false);
  const [focusVisible, setFocusVisible] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [box, setBox] = useState<FloatingBox | null>(null);

  const hasText = Boolean(text);
  const open = hasText && !dismissed && (hovered || focusVisible);

  function measure() {
    if (!floating || !hasText) return;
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

  const remeasure = useEffectEvent(() => {
    measure();
  });

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setDismissed(true);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!floating || !open) return;
    function onReposition() {
      remeasure();
    }
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [floating, open]);

  if (!hasText) return <>{children}</>;

  function handleKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    pointerFocusRef.current = false;
    if (event.key !== "Escape" || event.defaultPrevented || !open) return;
    event.preventDefault();
    event.stopPropagation();
    setDismissed(true);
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
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape dismisses an active tooltip without moving keyboard focus
    <span
      aria-describedby={focusable ? tooltipId : undefined}
      className={cn(
        "group/hint relative rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        fullWidth ? "flex w-full min-w-0" : "inline-flex",
        className,
      )}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          pointerFocusRef.current = false;
          focusVisibleRef.current = false;
          setFocusVisible(false);
          // A dismissed tooltip stays dismissed while the pointer still hovers.
          if (!hoveredRef.current) setDismissed(false);
        }
      }}
      onFocus={(event) => {
        const externalFocus = !event.currentTarget.contains(
          event.relatedTarget,
        );
        if (externalFocus) setDismissed(false);
        const kbFocus =
          hasFocusVisibleWithin(event.currentTarget) ||
          !pointerFocusRef.current;
        focusVisibleRef.current = kbFocus;
        setFocusVisible(kbFocus);
        measure();
      }}
      onKeyDown={handleKeyDown}
      onPointerDown={() => {
        pointerFocusRef.current = true;
      }}
      onPointerEnter={() => {
        hoveredRef.current = true;
        setDismissed(false);
        setHovered(true);
        measure();
      }}
      onPointerLeave={() => {
        hoveredRef.current = false;
        setHovered(false);
        // A dismissed tooltip stays dismissed while keyboard focus remains.
        if (!focusVisibleRef.current) setDismissed(false);
      }}
      ref={triggerRef}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the focusable wrapper reveals its hint for keyboard users
      tabIndex={focusable ? 0 : undefined}
    >
      {children}
      <span
        className={cn(
          "pointer-events-none invisible z-30 w-max max-w-[min(15rem,calc(100vw-1.5rem))] rounded-md bg-primary px-2.5 py-1.5 text-left text-[11px] leading-snug font-normal text-primary-foreground shadow-sm opacity-0 transition-opacity motion-reduce:transition-none",
          dismissed ? "delay-0 duration-0" : "delay-200 duration-150",
          !dismissed &&
            "group-focus-visible/hint:visible group-focus-visible/hint:opacity-100 group-has-[:focus-visible]/hint:visible group-has-[:focus-visible]/hint:opacity-100 group-hover/hint:visible group-hover/hint:opacity-100",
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
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [box, setBox] = useState<FloatingBox | null>(null);

  const open = !dismissed && (pinned || hovered || focused);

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

  function restoreTriggerFocus() {
    const root = triggerRef.current;
    const card = cardRef.current;
    if (!root || !card) return;
    const active = document.activeElement;
    if (!active || !card.contains(active)) return;
    if (focusable) {
      root.focus();
      return;
    }
    for (const control of root.querySelectorAll<HTMLElement>(
      focusableTriggerSelector,
    )) {
      if (!card.contains(control)) {
        control.focus();
        return;
      }
    }
  }

  function dismissCard() {
    setPinned(false);
    setDismissed(true);
    restoreTriggerFocus();
  }

  const remeasure = useEffectEvent(() => {
    measure();
  });

  const dismissFromDocument = useEffectEvent(() => {
    dismissCard();
  });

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
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [pinned]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      dismissFromDocument();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!floating || !open) return;
    function onReposition() {
      remeasure();
    }
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [floating, open]);

  function handleKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    if (event.key !== "Escape" || event.defaultPrevented || !open) return;
    event.preventDefault();
    event.stopPropagation();
    dismissCard();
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
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape dismisses an open hint card and keeps focus on its trigger
    <span
      className="group/hint-card relative inline-flex"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          focusedRef.current = false;
          setFocused(false);
          setPinned(false);
          // A dismissed card stays dismissed while the pointer still hovers.
          if (!hoveredRef.current) setDismissed(false);
        }
      }}
      onFocus={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setDismissed(false);
        }
        focusedRef.current = true;
        setFocused(true);
        measure();
      }}
      onKeyDown={handleKeyDown}
      onPointerEnter={() => {
        hoveredRef.current = true;
        setDismissed(false);
        setHovered(true);
        measure();
      }}
      onPointerLeave={() => {
        hoveredRef.current = false;
        setHovered(false);
        // A dismissed card stays dismissed while keyboard focus remains.
        if (!focusedRef.current) setDismissed(false);
      }}
      onPointerUp={(event) => {
        // Taps inside the card, such as Copy, leave it open.
        if (!(event.target as Element).closest("[data-hint-card]")) {
          measure();
          if (dismissed) {
            setDismissed(false);
            setPinned(true);
          } else {
            setPinned((value) => !value);
          }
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
          "pointer-events-none invisible z-30 w-[min(20rem,calc(100vw-1.5rem))] pt-1.5 opacity-0 transition-opacity motion-reduce:transition-none",
          dismissed ? "delay-0 duration-0" : "delay-150 duration-150",
          !dismissed &&
            "group-focus-within/hint-card:pointer-events-auto group-focus-within/hint-card:visible group-focus-within/hint-card:opacity-100 group-hover/hint-card:pointer-events-auto group-hover/hint-card:visible group-hover/hint-card:opacity-100",
          floating
            ? "fixed"
            : cn("absolute top-full", align === "end" ? "right-0" : "left-0"),
          !dismissed && pinned && "pointer-events-auto visible opacity-100",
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
