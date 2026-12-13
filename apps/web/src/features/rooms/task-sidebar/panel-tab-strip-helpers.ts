import { isPanelCollectionTab, type PanelTab } from "./panel-tab-types";

export const PANEL_TAB_FLOATING_MARGIN = 8;
export const PANEL_TAB_CONTEXT_MENU_WIDTH = 188;

export interface PanelTabDragGeometry {
  centers: number[];
  gap: number;
  lefts: number[];
  widths: number[];
}

export interface FloatingPosition {
  left: number;
  side: "bottom" | "top";
  top: number;
}

/**
 * Logical visual group for deciding when inactive tabs need a short inline
 * label to stay distinguishable.
 *
 * - Agent tabs with an `actorId` render a distinct `ActorAvatar` (and
 *   `agentActivity` adds a micro pulse badge), so they stay unique as icons.
 * - The Files collection library (`Files01Icon`) and an opened single document
 *   (`File01Icon`) use distinct icons and belong to separate groups.
 * - `taskActivity` and an actorless `agentActivity` share `Pulse01Icon`.
 */
export function panelTabCollisionGroup(tab: PanelTab): string | null {
  if (
    (tab.kind === "agentInfo" || tab.kind === "agentActivity") &&
    Boolean(tab.actorId)
  ) {
    return null;
  }
  if (tab.kind === "file") {
    return isPanelCollectionTab(tab) ? "file:collection" : "file:document";
  }
  if (tab.kind === "taskActivity" || tab.kind === "agentActivity") {
    return "activity:pulse";
  }
  return tab.kind;
}

/**
 * Returns the IDs of tabs whose icon group appears at least twice among open
 * tabs, so inactive members keep a compact label instead of identical icons.
 */
export function getCollidingTabIds(
  tabs: readonly PanelTab[],
): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const tab of tabs) {
    const group = panelTabCollisionGroup(tab);
    if (!group) continue;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const colliding = new Set<string>();
  for (const tab of tabs) {
    const group = panelTabCollisionGroup(tab);
    if (group && (counts.get(group) ?? 0) >= 2) {
      colliding.add(tab.id);
    }
  }
  return colliding;
}

/**
 * Measures each tab wrapper in the scroll strip to support accurate drag
 * previews across mixed widths (expanded active pill vs 32px icon buttons).
 */
export function measureDragGeometry(
  rects: readonly Pick<DOMRect, "left" | "width">[],
  scrollLeft: number,
): PanelTabDragGeometry {
  const lefts = rects.map((rect) => rect.left + scrollLeft);
  const widths = rects.map((rect) => rect.width);
  const centers = rects.map((rect) => rect.left + rect.width / 2 + scrollLeft);
  const gap =
    rects.length > 1 ? Math.max(0, lefts[1]! - (lefts[0]! + widths[0]!)) : 0;
  return { centers, gap, lefts, widths };
}

/**
 * Chooses the drop slot using non-source item centers captured at drag start so
 * dragging a wide active pill past narrow 32px icons neither jumps prematurely
 * nor oscillates under CSS transforms.
 */
export function computeDragTargetIndex(
  geometry: PanelTabDragGeometry,
  sourceIndex: number,
  pointerX: number,
): number {
  const { centers } = geometry;
  if (centers.length === 0) return sourceIndex;
  let target = sourceIndex;
  for (let index = sourceIndex + 1; index < centers.length; index += 1) {
    if (pointerX >= centers[index]!) {
      target = index;
    } else {
      break;
    }
  }
  if (target !== sourceIndex) return target;
  for (let index = sourceIndex - 1; index >= 0; index -= 1) {
    if (pointerX <= centers[index]!) {
      target = index;
    } else {
      break;
    }
  }
  return target;
}

/**
 * Computes exact per-tab horizontal translate deltas for a tentative reorder
 * across unequal tab widths, keeping total width and inter-tab gap intact.
 */
export function computeDragTranslateOffsets(
  geometry: PanelTabDragGeometry,
  sourceIndex: number,
  targetIndex: number,
): number[] {
  const { gap, lefts, widths } = geometry;
  const count = lefts.length;
  if (count === 0 || sourceIndex === targetIndex) {
    return new Array<number>(count).fill(0);
  }
  const order = Array.from({ length: count }, (_, index) => index);
  const [moved] = order.splice(sourceIndex, 1);
  if (moved === undefined) {
    return new Array<number>(count).fill(0);
  }
  order.splice(targetIndex, 0, moved);

  const targetLefts = new Array<number>(count).fill(0);
  let cursor = lefts[0] ?? 0;
  for (const tabIndex of order) {
    targetLefts[tabIndex] = cursor;
    cursor += (widths[tabIndex] ?? 0) + gap;
  }
  return lefts.map((originLeft, index) => targetLefts[index]! - originLeft);
}

/**
 * Positions a context menu near a pointer coordinate, flipping left/up when
 * near the viewport edge and clamping inside `margin`.
 */
export function computeFloatingMenuPosition(
  point: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin: number = PANEL_TAB_FLOATING_MARGIN,
): FloatingPosition {
  const width = size.width > 0 ? size.width : PANEL_TAB_CONTEXT_MENU_WIDTH;
  const height = Math.max(0, size.height);
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const maxTop = Math.max(margin, viewport.height - height - margin);

  const preferredLeft =
    point.x + width > viewport.width - margin && point.x - width >= margin
      ? point.x - width
      : point.x;
  const preferredTop =
    height > 0 &&
    point.y + height > viewport.height - margin &&
    point.y - height >= margin
      ? point.y - height
      : point.y;

  const left = Math.max(margin, Math.min(preferredLeft, maxLeft));
  const top = Math.max(margin, Math.min(preferredTop, maxTop));
  return {
    left,
    side: top < point.y ? "top" : "bottom",
    top,
  };
}

/**
 * Centers a portal tooltip beneath its tab button, clamping horizontally inside
 * the viewport and flipping above if near the bottom edge.
 */
export function computeTabTooltipPosition(
  anchor: Pick<DOMRect, "bottom" | "left" | "top" | "width">,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin: number = PANEL_TAB_FLOATING_MARGIN,
): FloatingPosition {
  const gap = 6;
  const width = Math.max(0, size.width);
  const height = Math.max(0, size.height);
  const centeredLeft = anchor.left + anchor.width / 2 - width / 2;
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const left = Math.max(margin, Math.min(centeredLeft, maxLeft));

  const belowTop = anchor.bottom + gap;
  const aboveTop = anchor.top - height - gap;
  const fitsBelow = belowTop + height <= viewport.height - margin;
  const side: "bottom" | "top" =
    fitsBelow || aboveTop < margin ? "bottom" : "top";
  const rawTop = side === "bottom" ? belowTop : aboveTop;
  const maxTop = Math.max(margin, viewport.height - height - margin);
  const top = Math.max(margin, Math.min(rawTop, maxTop));

  return { left, side, top };
}
