export interface SelectionPopoverSize {
  readonly width: number;
  readonly height: number;
}

export type SelectionPopoverSide = "top" | "bottom";

export interface SelectionPopoverPlacement {
  readonly left: number;
  readonly top: number;
  readonly side: SelectionPopoverSide;
}

interface BoxRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Shared floating-layer positioning for portaled chat selection popovers.
 * Keeps selection actions well above chat rows/headers while staying below
 * context menus (`z-[100]`), reaction pickers (`z-[110]`), toasts (`z-[200]`),
 * and top-layer modal dialogs.
 */
export const SELECTION_POPOVER_LAYER_CLASS = "fixed z-[70] isolate";

/**
 * Opaque floating toolbar surface using the elevated Town popover token so
 * underlying message text and inline code can never bleed through in Light,
 * Town Dark, or Pure Black themes.
 */
export const SELECTION_POPOVER_STATIC_SURFACE_CLASS =
  "inline-flex items-center rounded-lg border border-border bg-popover p-0.5 text-foreground shadow-lg";

export const SELECTION_POPOVER_SURFACE_CLASS = `app-floating-enter ${SELECTION_POPOVER_STATIC_SURFACE_CLASS}`;

/**
 * Compact action button styled for opaque selection popover surfaces without
 * relying on `tone="secondary"` (which intentionally paints `bg-transparent`).
 */
export const SELECTION_POPOVER_BUTTON_CLASS =
  "group ui-button-compact inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap px-2.5 text-xs font-medium text-foreground transition-[color,background-color,transform] duration-150 hover:bg-accent active:scale-(--chat-press-scale) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none motion-reduce:active:scale-100 disabled:pointer-events-none disabled:opacity-50";

export const SELECTION_POPOVER_ICON_CLASS =
  "shrink-0 text-muted-foreground transition-colors group-hover:text-foreground";

export const DEFAULT_SELECTION_POPOVER_SIZE: SelectionPopoverSize = {
  width: 148,
  height: 34,
};

export const SELECTION_POPOVER_GAP_PX = 8;
export const SELECTION_POPOVER_MARGIN_PX = 8;

const LINE_MIDPOINT_TOLERANCE_PX = 0.5;

/**
 * Reads unscaled layout dimensions from a rendered popover element.
 * Uses `offsetWidth`/`offsetHeight` so entrance scale transforms (and jsdom
 * `getBoundingClientRect` mocks) never distort popover sizing.
 */
export function readMeasuredPopoverSize(
  element: HTMLElement | null,
  fallback: SelectionPopoverSize = DEFAULT_SELECTION_POPOVER_SIZE,
): SelectionPopoverSize {
  if (!element) return fallback;
  const width = element.offsetWidth > 0 ? element.offsetWidth : fallback.width;
  const height =
    element.offsetHeight > 0 ? element.offsetHeight : fallback.height;
  return { width, height };
}

export function sameSelectionPopoverPlacement(
  a: SelectionPopoverPlacement | null,
  b: SelectionPopoverPlacement | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.left === b.left && a.top === b.top && a.side === b.side;
}

/**
 * Computes fixed-viewport coordinates for a chat text selection popover:
 * - Inspects `Range.getClientRects()` (with bounding-rect fallback) to track
 *   multi-line selections and inline `<code>` boxes accurately.
 * - Prefers floating above the first selected line with breathing room so
 *   unread lines below the selection remain unobstructed.
 * - Flips cleanly below the last selected line when there is insufficient
 *   room above within the scroll container or viewport.
 * - Clamps horizontally and vertically within the visible timeline & viewport.
 */
export function computeSelectionPopoverPlacement({
  gap = SELECTION_POPOVER_GAP_PX,
  margin = SELECTION_POPOVER_MARGIN_PX,
  popoverSize = DEFAULT_SELECTION_POPOVER_SIZE,
  range,
  root,
}: {
  readonly gap?: number;
  readonly margin?: number;
  readonly popoverSize?: SelectionPopoverSize;
  readonly range: Range;
  readonly root: HTMLElement;
}): SelectionPopoverPlacement | null {
  const rects = readVisibleSelectionRects(range);
  if (rects.length === 0) return null;

  const selectionTop = Math.min(...rects.map((rect) => rect.top));
  const selectionBottom = Math.max(...rects.map((rect) => rect.bottom));
  const selectionLeft = Math.min(...rects.map((rect) => rect.left));
  const selectionRight = Math.max(...rects.map((rect) => rect.right));
  if (selectionRight <= selectionLeft && selectionBottom <= selectionTop) {
    return null;
  }

  const bounds = root.getBoundingClientRect();
  if (bounds.bottom <= bounds.top) return null;

  const view = root.ownerDocument.defaultView;
  const viewportWidth =
    view?.visualViewport?.width ?? view?.innerWidth ?? Infinity;
  const viewportHeight =
    view?.visualViewport?.height ?? view?.innerHeight ?? Infinity;

  if (
    selectionBottom <= bounds.top ||
    selectionTop >= bounds.bottom ||
    selectionBottom <= 0 ||
    selectionTop >= viewportHeight
  ) {
    return null;
  }

  const firstLineRects = selectExtremeLineRects(rects, "first");
  const lastLineRects = selectExtremeLineRects(rects, "last");
  const firstLineLeft = Math.min(...firstLineRects.map((rect) => rect.left));
  const lastLineLeft = Math.min(...lastLineRects.map((rect) => rect.left));

  const visibleTop = Math.max(bounds.top, 0) + margin;
  const visibleBottom = Math.min(bounds.bottom, viewportHeight) - margin;
  const maxTop = Math.max(visibleTop, visibleBottom - popoverSize.height);

  const aboveTop = selectionTop - popoverSize.height - gap;
  const belowTop = selectionBottom + gap;

  const canPlaceAbove = selectionTop >= bounds.top && aboveTop >= visibleTop;
  const canPlaceBelow =
    selectionBottom <= bounds.bottom &&
    belowTop + popoverSize.height <= visibleBottom;

  let side: SelectionPopoverSide;
  let rawTop: number;

  if (canPlaceAbove) {
    side = "top";
    rawTop = aboveTop;
  } else if (canPlaceBelow) {
    side = "bottom";
    rawTop = belowTop;
  } else if (selectionTop < bounds.top && selectionBottom <= bounds.bottom) {
    side = "bottom";
    rawTop = belowTop;
  } else {
    const spaceAbove = Math.max(0, selectionTop - visibleTop);
    const spaceBelow = Math.max(0, visibleBottom - selectionBottom);
    if (spaceBelow > spaceAbove) {
      side = "bottom";
      rawTop = belowTop;
    } else {
      side = "top";
      rawTop = aboveTop;
    }
  }

  const top = Math.round(clamp(rawTop, visibleTop, maxTop));

  const anchorLeft = side === "top" ? firstLineLeft : lastLineLeft;
  const hasHorizontalBounds = bounds.right > bounds.left;
  const containerLeft = hasHorizontalBounds ? bounds.left : 0;
  const containerRight = hasHorizontalBounds ? bounds.right : viewportWidth;
  const minLeft = Math.max(containerLeft, 0) + margin;
  const rightLimit =
    Math.min(containerRight, viewportWidth) - popoverSize.width - margin;
  const maxLeft = Math.max(minLeft, rightLimit);
  const left = Math.round(clamp(anchorLeft, minLeft, maxLeft));

  return { left, top, side };
}

function readVisibleSelectionRects(range: Range): BoxRect[] {
  const rawRects =
    typeof range.getClientRects === "function"
      ? Array.from(range.getClientRects())
      : [];
  const areaRects = rawRects.filter(
    (rect) => rect.width > 0 && rect.height > 0,
  );
  if (areaRects.length > 0) return areaRects;

  const axisRects = rawRects.filter(
    (rect) => rect.width > 0 || rect.height > 0,
  );
  if (axisRects.length > 0) return axisRects;

  if (typeof range.getBoundingClientRect !== "function") return [];
  const bounding = range.getBoundingClientRect();
  return bounding.width > 0 || bounding.height > 0 ? [bounding] : [];
}

function selectExtremeLineRects(
  rects: readonly BoxRect[],
  edge: "first" | "last",
): readonly BoxRect[] {
  const midpoints = rects.map((rect) => (rect.top + rect.bottom) / 2);
  const targetMid =
    edge === "first" ? Math.min(...midpoints) : Math.max(...midpoints);
  const matched = rects.filter(
    (rect) =>
      rect.top - LINE_MIDPOINT_TOLERANCE_PX <= targetMid &&
      rect.bottom + LINE_MIDPOINT_TOLERANCE_PX >= targetMid,
  );
  return matched.length > 0 ? matched : rects;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}
