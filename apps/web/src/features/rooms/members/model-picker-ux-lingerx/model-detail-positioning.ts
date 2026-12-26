export const MODEL_DETAIL_CARD_WIDTH_PX = 264;
export const MODEL_DETAIL_CARD_GAP_PX = 8;
export const MODEL_DETAIL_VIEWPORT_MARGIN_PX = 12;
const DEFAULT_CARD_ESTIMATED_HEIGHT_PX = 196;

export interface RectLike {
  readonly bottom: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly width: number;
}

export interface ModelDetailCardPosition {
  readonly left: number;
  readonly maxHeight: number;
  readonly side: "left" | "right";
  readonly top: number;
  readonly width: number;
}

/**
 * Computes the floating position of `<ModelDetailHoverCard>` beside the model
 * picker popup: prefers the right side, flips to the left when right lacks
 * room, clamps vertically inside viewport margins, and returns `null` (auto-hide)
 * when neither side can fit the 264px card cleanly (e.g. 390px mobile viewports).
 */
export function computeModelDetailCardPosition({
  anchorRect,
  cardHeight,
  popupRect,
  viewportHeight,
  viewportWidth,
}: {
  readonly anchorRect?: RectLike | null;
  readonly cardHeight?: number;
  readonly popupRect: RectLike;
  readonly viewportHeight: number;
  readonly viewportWidth: number;
}): ModelDetailCardPosition | null {
  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return null;
  }

  const rightSpace =
    viewportWidth -
    popupRect.right -
    MODEL_DETAIL_CARD_GAP_PX -
    MODEL_DETAIL_VIEWPORT_MARGIN_PX;
  const leftSpace =
    popupRect.left - MODEL_DETAIL_CARD_GAP_PX - MODEL_DETAIL_VIEWPORT_MARGIN_PX;

  let side: "left" | "right";
  let left: number;
  if (rightSpace >= MODEL_DETAIL_CARD_WIDTH_PX) {
    side = "right";
    left = Math.round(popupRect.right + MODEL_DETAIL_CARD_GAP_PX);
  } else if (leftSpace >= MODEL_DETAIL_CARD_WIDTH_PX) {
    side = "left";
    left = Math.round(
      popupRect.left - MODEL_DETAIL_CARD_GAP_PX - MODEL_DETAIL_CARD_WIDTH_PX,
    );
  } else {
    return null;
  }

  const maxHeight = Math.max(
    120,
    Math.floor(viewportHeight - MODEL_DETAIL_VIEWPORT_MARGIN_PX * 2),
  );
  const measuredHeight =
    typeof cardHeight === "number" &&
    Number.isFinite(cardHeight) &&
    cardHeight > 0
      ? Math.min(cardHeight, maxHeight)
      : Math.min(DEFAULT_CARD_ESTIMATED_HEIGHT_PX, maxHeight);

  const preferredTop = anchorRect ? anchorRect.top : popupRect.top;
  const maxTop = Math.max(
    MODEL_DETAIL_VIEWPORT_MARGIN_PX,
    viewportHeight - MODEL_DETAIL_VIEWPORT_MARGIN_PX - measuredHeight,
  );
  const top = Math.round(
    Math.max(MODEL_DETAIL_VIEWPORT_MARGIN_PX, Math.min(preferredTop, maxTop)),
  );

  return {
    left,
    maxHeight,
    side,
    top,
    width: MODEL_DETAIL_CARD_WIDTH_PX,
  };
}

/**
 * True on touch-only or coarse-pointer devices where hover detail cards and
 * keyboard shortcut `<kbd>` badges should stay hidden.
 */
export function isCoarseOrNoHoverDevice(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  try {
    return window.matchMedia("(hover: none), (pointer: coarse)").matches;
  } catch {
    return false;
  }
}
