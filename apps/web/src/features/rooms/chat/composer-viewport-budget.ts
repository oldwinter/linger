import { isMainRoomComposerTextarea } from "./composer-live-metrics";

export {
  AUTO_COMPOSER_MAX_HEIGHT_PX,
  clearRoomComposerMetrics,
  computeEffectiveComposerMaxHeight,
  getComposerActiveDragHeight,
  getRoomComposerAvailableHeightSnapshot,
  getRoomComposerEditorHeightSnapshot,
  isMainRoomComposerTextarea,
  publishRoomComposerAvailableHeight,
  publishRoomComposerEditorHeight,
  setComposerActiveDragHeight,
  subscribeRoomComposerAvailableHeight,
  subscribeRoomComposerEditorHeight,
} from "./composer-live-metrics";

const FALLBACK_MIN_LINE_HEIGHT_PX = 20;
const COMPACT_VERTICAL_PADDING_PX = 4;
const COMPACT_DOCK_PADDING_TOP_PX = 2;
const COMPACT_DOCK_PADDING_BOTTOM_PX = 4;
const COMPACT_PREVIEW_MARGIN_BOTTOM_PX = 2;
const MIN_PREVIEW_HEIGHT_PX = 28;
const MIN_TIMELINE_VISIBLE_HEIGHT_PX = 50;
const JUMP_TO_LATEST_CLEARANCE_PX = 2;
const DEFAULT_JUMP_BOTTOM_OFFSET_PX = 12;

export interface ComposerDockAllocation {
  readonly compactDockPadding: boolean;
  readonly dockPaddingSaved: number;
  readonly editorAvailable: number;
  readonly previewMarginBottom: number | null;
  readonly previewMaxHeight: number | null;
  readonly previewOuterHeight: number;
}

export interface ComposerViewportBudget {
  /** Available editor height with all currently mounted in-flow banners. */
  readonly availableHeight: number;
  /**
   * Available editor height ignoring `.another-me-arrived-safe-slot` (still
   * accounting for header, non-textarea dock chrome, visible Jump-to-Latest,
   * and any user-selected `position="bottom"` banner).
   */
  readonly availableHeightWithoutSafeSlot: number;
  /** Unclamped editor space remaining before enforcing the one-line floor. */
  readonly rawAvailableHeight: number;
  /** Computed complete one-line height (line-height + compact padding + border). */
  readonly minSingleLineHeight: number;
  /** Invariant allocation for the active layout (with safe slot if mounted). */
  readonly allocation: ComposerDockAllocation;
  /** Invariant allocation ignoring any `.another-me-arrived-safe-slot`. */
  readonly allocationWithoutSafeSlot: ComposerDockAllocation;
}

interface UncompressedComposerRecord {
  readonly withoutSafeSlotDockVarHeight: number;
}

interface NaturalPreviewRecord {
  readonly childCount: number;
  readonly height: number;
}

const uncompressedVarHeightByTextarea = new WeakMap<
  HTMLTextAreaElement,
  UncompressedComposerRecord
>();
const appliedDockPaddingSavedByDock = new WeakMap<HTMLElement, number>();
const appliedPreviewMarginSavedByStrip = new WeakMap<HTMLElement, number>();
const naturalPreviewHeightByStrip = new WeakMap<
  HTMLElement,
  NaturalPreviewRecord
>();
const constrainedPreviewItemsByStrip = new WeakMap<
  HTMLElement,
  Set<HTMLElement>
>();

function parsePx(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseLineHeightPx(style: CSSStyleDeclaration | undefined): number {
  if (!style) return FALLBACK_MIN_LINE_HEIGHT_PX;
  const raw = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(raw) && raw > 0) return raw;
  const fontSize = Number.parseFloat(style.fontSize);
  if (Number.isFinite(fontSize) && fontSize > 0) return fontSize * 1.375;
  return FALLBACK_MIN_LINE_HEIGHT_PX;
}

/**
 * Computes the minimum border-box height required to render at least one full,
 * unclipped line of text in `textarea` under compact vertical padding.
 */
export function computeMinSingleLineEditorHeight(
  textarea: HTMLTextAreaElement,
  win?: Window | null,
): number {
  const view = win ?? textarea.ownerDocument.defaultView;
  const style = view?.getComputedStyle(textarea);
  const lineHeight = parseLineHeightPx(style);
  const borderV =
    parsePx(style?.borderTopWidth) + parsePx(style?.borderBottomWidth);
  const naturalPadV =
    parsePx(style?.paddingTop) + parsePx(style?.paddingBottom);
  const padV = Math.min(naturalPadV, COMPACT_VERTICAL_PADDING_PX);
  return Math.max(18, Math.ceil(lineHeight + padV + borderV));
}

/**
 * Records the total variable dock height (`editor + previewOuter - dockPadSaved`)
 * the Room composer would occupy when no `.another-me-arrived-safe-slot` is
 * mounted, so `computeFloatingArrivalLayout` can compute exact live safe-slot
 * compression at every frame (including mid-CSS-transition) without oscillation.
 */
export function recordComposerUncompressedDockVarHeight(
  textarea: HTMLTextAreaElement,
  withoutSafeSlotDockVarHeight: number,
): void {
  if (
    !Number.isFinite(withoutSafeSlotDockVarHeight) ||
    withoutSafeSlotDockVarHeight <= 0
  ) {
    uncompressedVarHeightByTextarea.delete(textarea);
    return;
  }
  uncompressedVarHeightByTextarea.set(textarea, {
    withoutSafeSlotDockVarHeight,
  });
}

export function clearComposerSafeSlotCompression(
  textarea: HTMLTextAreaElement,
): void {
  uncompressedVarHeightByTextarea.delete(textarea);
}

function measureLiveDockVarHeight(
  textarea: HTMLTextAreaElement,
  win: Window | null,
): number {
  const taRect = textarea.getBoundingClientRect();
  const taHeight =
    taRect.height > 0 ? taRect.height : parsePx(textarea.style.height);
  const dock = textarea.closest<HTMLElement>(".room-composer-dock");
  const box = textarea.closest<HTMLElement>(".message-composer-box");
  const preview = box?.querySelector<HTMLElement>('[role="region"]') ?? null;
  let previewOuter = 0;
  if (preview && isVisibleInFlow(preview, win)) {
    const style = win?.getComputedStyle(preview);
    previewOuter =
      preview.getBoundingClientRect().height +
      Math.max(0, parsePx(style?.marginTop)) +
      Math.max(0, parsePx(style?.marginBottom));
  }
  const dockPadSaved = dock
    ? (appliedDockPaddingSavedByDock.get(dock) ?? 0)
    : 0;
  return taHeight + previewOuter - dockPadSaved;
}

export function getComposerSafeSlotCompression(container: HTMLElement): number {
  const win = container.ownerDocument.defaultView;
  let maxDeficit = 0;
  for (const textarea of container.querySelectorAll<HTMLTextAreaElement>(
    ".app-room-surface .room-composer-dock textarea",
  )) {
    if (!isMainRoomComposerTextarea(textarea)) continue;
    const record = uncompressedVarHeightByTextarea.get(textarea);
    if (!record) continue;
    const liveVarHeight = measureLiveDockVarHeight(textarea, win);
    const deficit = Math.ceil(
      record.withoutSafeSlotDockVarHeight - liveVarHeight,
    );
    if (deficit > maxDeficit) {
      maxDeficit = deficit;
    }
  }
  return maxDeficit;
}

/**
 * Applies or clears compact dock vertical padding while recording the exact
 * pixels saved so `computeComposerViewportBudget` remains invariant.
 */
export function setCompactDockPadding(
  dock: HTMLElement | null,
  compact: boolean,
): void {
  if (!dock) return;
  const win = dock.ownerDocument.defaultView;
  if (!compact) {
    if (appliedDockPaddingSavedByDock.has(dock)) {
      dock.style.paddingTop = "";
      dock.style.paddingBottom = "";
      appliedDockPaddingSavedByDock.delete(dock);
    }
    return;
  }
  if (!appliedDockPaddingSavedByDock.has(dock)) {
    const style = win?.getComputedStyle(dock);
    const naturalTop = parsePx(style?.paddingTop);
    const naturalBottom = parsePx(style?.paddingBottom);
    const nextTop = Math.min(naturalTop, COMPACT_DOCK_PADDING_TOP_PX);
    const nextBottom = Math.min(naturalBottom, COMPACT_DOCK_PADDING_BOTTOM_PX);
    const saved = Math.max(
      0,
      naturalTop - nextTop + naturalBottom - nextBottom,
    );
    if (saved <= 0) return;
    appliedDockPaddingSavedByDock.set(dock, saved);
    dock.style.paddingTop = `${nextTop}px`;
    dock.style.paddingBottom = `${nextBottom}px`;
  }
}

function restorePreviewStripChildren(previewStrip: HTMLElement): void {
  const tracked = constrainedPreviewItemsByStrip.get(previewStrip);
  if (tracked) {
    for (const item of tracked) {
      item.style.height = "";
      for (const img of item.querySelectorAll<HTMLImageElement>("img")) {
        img.style.minWidth = "";
      }
    }
    tracked.clear();
    constrainedPreviewItemsByStrip.delete(previewStrip);
  }
  naturalPreviewHeightByStrip.delete(previewStrip);
}

/**
 * Applies or clears compact preview constraints while synchronizing child item
 * heights and recording the exact natural height and margin saved so
 * `computeComposerViewportBudget` remains invariant and controls stay 100%
 * visible without vertical clipping.
 */
export function applyPreviewStripAllocation(
  previewStrip: HTMLElement | null,
  allocation: ComposerDockAllocation | null,
): void {
  if (!previewStrip) return;
  const win = previewStrip.ownerDocument.defaultView;
  if (!allocation) {
    if (previewStrip.style.maxHeight) {
      previewStrip.style.maxHeight = "";
      previewStrip.style.overflowY = "";
    }
    restorePreviewStripChildren(previewStrip);
    if (appliedPreviewMarginSavedByStrip.has(previewStrip)) {
      previewStrip.style.marginBottom = "";
      appliedPreviewMarginSavedByStrip.delete(previewStrip);
    }
    return;
  }

  if (allocation.previewMarginBottom !== null) {
    if (!appliedPreviewMarginSavedByStrip.has(previewStrip)) {
      const naturalMargin = Math.max(
        0,
        parsePx(win?.getComputedStyle(previewStrip).marginBottom),
      );
      const saved = Math.max(0, naturalMargin - allocation.previewMarginBottom);
      if (saved > 0) {
        appliedPreviewMarginSavedByStrip.set(previewStrip, saved);
        previewStrip.style.marginBottom = `${allocation.previewMarginBottom}px`;
      }
    }
  } else if (appliedPreviewMarginSavedByStrip.has(previewStrip)) {
    previewStrip.style.marginBottom = "";
    appliedPreviewMarginSavedByStrip.delete(previewStrip);
  }

  if (allocation.previewMaxHeight !== null) {
    const targetHeight = allocation.previewMaxHeight;
    const childCount = previewStrip.childElementCount;
    const existingNatural = naturalPreviewHeightByStrip.get(previewStrip);
    if (!existingNatural || existingNatural.childCount !== childCount) {
      const rectHeight = previewStrip.getBoundingClientRect().height;
      const scrollDelta = Math.max(
        0,
        previewStrip.scrollHeight - previewStrip.clientHeight,
      );
      const measuredNatural = Math.ceil(rectHeight + scrollDelta);
      if (measuredNatural > targetHeight) {
        naturalPreviewHeightByStrip.set(previewStrip, {
          childCount,
          height: measuredNatural,
        });
      }
    }

    previewStrip.style.maxHeight = `${targetHeight}px`;
    previewStrip.style.overflowY = "auto";

    let tracked = constrainedPreviewItemsByStrip.get(previewStrip);
    if (!tracked) {
      tracked = new Set<HTMLElement>();
      constrainedPreviewItemsByStrip.set(previewStrip, tracked);
    }
    const minImgWidth = `${Math.max(24, targetHeight - 2)}px`;
    for (const child of Array.from(previewStrip.children)) {
      if (!(child instanceof HTMLElement)) continue;
      child.style.height = `${targetHeight}px`;
      for (const img of child.querySelectorAll<HTMLImageElement>("img")) {
        img.style.minWidth = minImgWidth;
      }
      tracked.add(child);
    }
  } else {
    if (previewStrip.style.maxHeight) {
      previewStrip.style.maxHeight = "";
      previewStrip.style.overflowY = "";
    }
    restorePreviewStripChildren(previewStrip);
  }
}

function isVisibleInFlow(el: HTMLElement | null, win: Window | null): boolean {
  if (!el || !el.isConnected) return false;
  const style = win?.getComputedStyle(el);
  if (
    style &&
    (style.display === "none" ||
      style.display === "contents" ||
      style.position === "absolute" ||
      style.position === "fixed")
  ) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function verticalPaddingAndBorder(
  el: HTMLElement,
  win: Window | null,
): { readonly bottom: number; readonly top: number } {
  const style = win?.getComputedStyle(el);
  if (!style) return { bottom: 0, top: 0 };
  return {
    bottom: parsePx(style.paddingBottom) + parsePx(style.borderBottomWidth),
    top: parsePx(style.paddingTop) + parsePx(style.borderTopWidth),
  };
}

function verticalMargins(el: HTMLElement, win: Window | null): number {
  const style = win?.getComputedStyle(el);
  if (!style) return 0;
  return (
    Math.max(0, parsePx(style.marginTop)) +
    Math.max(0, parsePx(style.marginBottom))
  );
}

function isVerticalLayoutParent(el: HTMLElement, win: Window | null): boolean {
  const style = win?.getComputedStyle(el);
  if (!style) return true;
  const display = style.display;
  if (display === "flex" || display === "inline-flex") {
    return (
      style.flexDirection === "column" ||
      style.flexDirection === "column-reverse"
    );
  }
  if (display === "grid" || display === "inline-grid") return true;
  return display === "block" || display === ["flow", "root"].join("-");
}

function isTransparentWrapper(el: HTMLElement, win: Window | null): boolean {
  if (
    el.classList.contains("contents") ||
    el.hasAttribute("data-arrival-top-slot")
  ) {
    return true;
  }
  return win?.getComputedStyle(el).display === "contents";
}

function collectLayoutChildren(
  parent: HTMLElement,
  win: Window | null,
): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (const child of Array.from(parent.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (isTransparentWrapper(child, win)) {
      result.push(...collectLayoutChildren(child, win));
    } else {
      result.push(child);
    }
  }
  return result;
}

function findLayoutParent(
  el: HTMLElement,
  win: Window | null,
): HTMLElement | null {
  let parent = el.parentElement;
  while (parent && isTransparentWrapper(parent, win)) {
    parent = parent.parentElement;
  }
  return parent;
}

/**
 * Shared exact outer vertical footprint (border-box height + vertical margins +
 * flex/grid row-gap) of an active `.another-me-arrived-safe-slot` so both
 * `computeComposerViewportBudget` and `computeFloatingArrivalLayout` agree to
 * the exact pixel.
 */
export function measureSafeSlotVerticalFootprint(
  safeSlotEl: HTMLElement | null,
  win: Window | null,
): number {
  if (!safeSlotEl || !isVisibleInFlow(safeSlotEl, win)) return 0;
  const rect = safeSlotEl.getBoundingClientRect();
  const margins = verticalMargins(safeSlotEl, win);
  const layoutParent = findLayoutParent(safeSlotEl, win);
  const rowGap =
    layoutParent && isVerticalLayoutParent(layoutParent, win)
      ? Math.max(0, parsePx(win?.getComputedStyle(layoutParent).rowGap))
      : 0;
  return Math.ceil(rect.height + margins + rowGap);
}

function measureTimelineAndJumpReserve(
  roomSurface: HTMLElement,
  win: Window | null,
): number {
  let reserve = 0;
  const timeline = roomSurface.querySelector<HTMLElement>(".room-timeline");
  if (timeline && timeline.isConnected) {
    const style = win?.getComputedStyle(timeline);
    const hidden =
      style?.display === "none" ||
      Boolean(timeline.closest(".hidden, .first-chat"));
    if (!hidden) {
      reserve = MIN_TIMELINE_VISIBLE_HEIGHT_PX;
    }
  }
  const jumpBtn = roomSurface.querySelector<HTMLElement>(
    "button[data-agent-working]",
  );
  if (!jumpBtn || !jumpBtn.isConnected) return reserve;
  const btnRect = jumpBtn.getBoundingClientRect();
  if (btnRect.width <= 0 || btnRect.height <= 0) return reserve;
  const positionedWrapper = jumpBtn.closest<HTMLElement>(".absolute");
  const bottomRaw =
    positionedWrapper && win
      ? Number.parseFloat(win.getComputedStyle(positionedWrapper).bottom)
      : Number.NaN;
  const bottomOffset = Number.isFinite(bottomRaw)
    ? Math.max(0, bottomRaw)
    : DEFAULT_JUMP_BOTTOM_OFFSET_PX;
  return Math.max(
    reserve,
    Math.ceil(btnRect.height + bottomOffset + JUMP_TO_LATEST_CLEARANCE_PX),
  );
}

function allocateComposerDockBudget({
  maxDockPaddingSavings,
  minSingleLineHeight,
  naturalPreviewHeight,
  naturalPreviewMargin,
  naturalSpace,
}: {
  readonly maxDockPaddingSavings: number;
  readonly minSingleLineHeight: number;
  readonly naturalPreviewHeight: number;
  readonly naturalPreviewMargin: number;
  readonly naturalSpace: number;
}): ComposerDockAllocation {
  const naturalPreviewOuter = naturalPreviewHeight + naturalPreviewMargin;
  const rawRemaining = naturalSpace - naturalPreviewOuter;
  if (rawRemaining >= minSingleLineHeight) {
    return {
      compactDockPadding: false,
      dockPaddingSaved: 0,
      editorAvailable: Math.floor(rawRemaining),
      previewMarginBottom: null,
      previewMaxHeight: null,
      previewOuterHeight: naturalPreviewOuter,
    };
  }

  const dockPaddingSaved = Math.max(0, maxDockPaddingSavings);
  const compactDockPadding = dockPaddingSaved > 0;
  const spaceAfterDock = naturalSpace + dockPaddingSaved;
  if (spaceAfterDock - naturalPreviewOuter >= minSingleLineHeight) {
    return {
      compactDockPadding,
      dockPaddingSaved,
      editorAvailable: Math.floor(spaceAfterDock - naturalPreviewOuter),
      previewMarginBottom: null,
      previewMaxHeight: null,
      previewOuterHeight: naturalPreviewOuter,
    };
  }

  let previewMargin = naturalPreviewMargin;
  let previewMarginBottom: number | null = null;
  if (naturalPreviewMargin > COMPACT_PREVIEW_MARGIN_BOTTOM_PX) {
    previewMargin = COMPACT_PREVIEW_MARGIN_BOTTOM_PX;
    previewMarginBottom = COMPACT_PREVIEW_MARGIN_BOTTOM_PX;
  }
  const spaceAfterMargin =
    spaceAfterDock - (naturalPreviewHeight + previewMargin);
  if (spaceAfterMargin >= minSingleLineHeight) {
    return {
      compactDockPadding,
      dockPaddingSaved,
      editorAvailable: Math.floor(spaceAfterMargin),
      previewMarginBottom,
      previewMaxHeight: null,
      previewOuterHeight: naturalPreviewHeight + previewMargin,
    };
  }

  let previewHeight = naturalPreviewHeight;
  let previewMaxHeight: number | null = null;
  if (naturalPreviewHeight > MIN_PREVIEW_HEIGHT_PX) {
    const deficit = minSingleLineHeight - spaceAfterMargin;
    previewHeight = Math.max(
      MIN_PREVIEW_HEIGHT_PX,
      Math.floor(naturalPreviewHeight - deficit),
    );
    previewMaxHeight = previewHeight;
  }
  const allocatedPreviewOuter = previewHeight + previewMargin;
  return {
    compactDockPadding,
    dockPaddingSaved,
    editorAvailable: Math.max(
      minSingleLineHeight,
      Math.floor(spaceAfterDock - allocatedPreviewOuter),
    ),
    previewMarginBottom,
    previewMaxHeight,
    previewOuterHeight: allocatedPreviewOuter,
  };
}

/**
 * Measures the real vertical budget available for the main Room chat composer
 * editor inside `.app-work-surface` / `.app-room-surface`, deducting container
 * and intermediate vertical padding/borders (including the 40px Web topbar
 * padding on `.app-work-surface`), vertical siblings, non-textarea dock chrome,
 * active in-flow notifications (safe-slot tracked separately so it is never
 * double-counted), and visible timeline / Jump-to-Latest clearance.
 *
 * Returns `null` for non-Room composers (e.g. Document comments, Thread panel)
 * or unmeasured environments (e.g. jsdom without layout rects).
 */
export function computeComposerViewportBudget(
  textarea: HTMLTextAreaElement,
): ComposerViewportBudget | null {
  if (!isMainRoomComposerTextarea(textarea)) return null;
  const roomSurface = textarea.closest<HTMLElement>(".app-room-surface");
  const dock = textarea.closest<HTMLElement>(".room-composer-dock");
  if (!roomSurface || !dock) return null;

  const workSurface = roomSurface.closest<HTMLElement>(".app-work-surface");
  const container = workSurface ?? roomSurface;
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0 || containerRect.height <= 0) return null;

  const doc = textarea.ownerDocument;
  const win = doc.defaultView;
  const containerInsets = verticalPaddingAndBorder(container, win);
  let contentTop = Math.max(0, containerRect.top + containerInsets.top);

  if (workSurface) {
    const webTopbar = doc.querySelector<HTMLElement>(".app-web-topbar");
    if (webTopbar && webTopbar.isConnected) {
      const barRect = webTopbar.getBoundingClientRect();
      const overlapsX =
        Math.min(containerRect.right, barRect.right) -
          Math.max(containerRect.left, barRect.left) >
        0;
      if (
        barRect.width > 0 &&
        barRect.height > 0 &&
        overlapsX &&
        barRect.top <= containerRect.top + 4 &&
        barRect.bottom < containerRect.bottom
      ) {
        contentTop = Math.max(contentTop, barRect.bottom);
      }
    }
  }

  const viewportBottom =
    win && win.innerHeight > 0 ? win.innerHeight : containerRect.bottom;
  const contentBottom = Math.min(
    containerRect.bottom - containerInsets.bottom,
    viewportBottom,
  );
  const surfaceContentHeight = Math.max(0, contentBottom - contentTop);
  if (surfaceContentHeight <= 0) return null;

  // Walk box-generating ancestors from dock up to container so every
  // intermediate padding/border, vertical margin, vertical sibling, and
  // row-gap is accounted for without ever double-counting safe slots.
  const chain: HTMLElement[] = [dock];
  let cursor = findLayoutParent(dock, win);
  while (cursor) {
    chain.push(cursor);
    if (cursor === container) break;
    cursor = findLayoutParent(cursor, win);
  }
  chain.reverse();

  let ancestorOverhead = 0;
  let safeSlotFootprint = 0;
  let bottomBannerFootprint = 0;

  for (let i = 0; i < chain.length - 1; i += 1) {
    const parent = chain[i]!;
    const branch = chain[i + 1]!;
    if (i > 0) {
      const insets = verticalPaddingAndBorder(parent, win);
      ancestorOverhead += insets.top + insets.bottom;
    }
    if (!branch.closest(".first-chat")) {
      ancestorOverhead += verticalMargins(branch, win);
    }
    if (!isVerticalLayoutParent(parent, win)) continue;

    const rowGap = Math.max(0, parsePx(win?.getComputedStyle(parent).rowGap));
    const layoutChildren = collectLayoutChildren(parent, win);
    for (const sibling of layoutChildren) {
      if (sibling === branch || sibling.contains(dock)) continue;
      if (
        sibling.classList.contains("room-timeline") ||
        Boolean(sibling.querySelector(".room-timeline"))
      ) {
        if (isVisibleInFlow(sibling, win)) {
          ancestorOverhead += rowGap;
        }
        continue;
      }
      if (sibling.classList.contains("another-me-arrived-safe-slot")) {
        if (isVisibleInFlow(sibling, win)) {
          safeSlotFootprint +=
            Math.ceil(
              sibling.getBoundingClientRect().height +
                verticalMargins(sibling, win),
            ) + rowGap;
        }
        continue;
      }
      const siblingTestId = sibling.dataset.testid;
      if (
        siblingTestId === "another-me-arrived-banner" &&
        sibling.dataset.notificationPosition === "bottom"
      ) {
        if (isVisibleInFlow(sibling, win)) {
          bottomBannerFootprint +=
            Math.ceil(
              sibling.getBoundingClientRect().height +
                verticalMargins(sibling, win),
            ) + rowGap;
        }
        continue;
      }
      if (
        siblingTestId === "another-me-arrived-banner" ||
        siblingTestId === "another-me-arrived-live-region"
      ) {
        continue;
      }
      if (!isVisibleInFlow(sibling, win)) continue;
      ancestorOverhead +=
        sibling.getBoundingClientRect().height +
        verticalMargins(sibling, win) +
        rowGap;
    }
  }

  const dockRect = dock.getBoundingClientRect();
  const taRect = textarea.getBoundingClientRect();
  const currentDockNonTextareaHeight =
    dockRect.height > 0
      ? taRect.height > 0
        ? Math.max(0, Math.ceil(dockRect.height - taRect.height))
        : Math.ceil(dockRect.height)
      : 0;

  const box = textarea.closest<HTMLElement>(".message-composer-box");
  const previewStrip =
    box?.querySelector<HTMLElement>('[role="region"]') ?? null;
  let currentPreviewOuter = 0;
  let naturalPreviewHeight = 0;
  let naturalPreviewMargin = 0;
  if (previewStrip && isVisibleInFlow(previewStrip, win)) {
    const pStyle = win?.getComputedStyle(previewStrip);
    const pRect = previewStrip.getBoundingClientRect();
    const currentMarginTop = Math.max(0, parsePx(pStyle?.marginTop));
    const currentMarginBottom = Math.max(0, parsePx(pStyle?.marginBottom));
    currentPreviewOuter = Math.ceil(
      pRect.height + currentMarginTop + currentMarginBottom,
    );
    const previewScrollDelta = Math.max(
      0,
      previewStrip.scrollHeight - previewStrip.clientHeight,
    );
    const measuredNaturalPreview = Math.ceil(pRect.height + previewScrollDelta);
    const cachedNatural = naturalPreviewHeightByStrip.get(previewStrip);
    naturalPreviewHeight =
      previewStrip.style.maxHeight &&
      cachedNatural &&
      cachedNatural.childCount === previewStrip.childElementCount
        ? Math.max(cachedNatural.height, measuredNaturalPreview)
        : measuredNaturalPreview;
    const savedMargin = appliedPreviewMarginSavedByStrip.get(previewStrip) ?? 0;
    naturalPreviewMargin = Math.ceil(
      currentMarginTop + currentMarginBottom + savedMargin,
    );
  }

  const dockPaddingSavedNow = appliedDockPaddingSavedByDock.get(dock) ?? 0;
  const dockStyle = win?.getComputedStyle(dock);
  const currentDockPadTop = parsePx(dockStyle?.paddingTop);
  const currentDockPadBottom = parsePx(dockStyle?.paddingBottom);
  const maxDockPaddingSavings =
    dockPaddingSavedNow > 0
      ? dockPaddingSavedNow
      : Math.max(
          0,
          Math.floor(
            Math.max(0, currentDockPadTop - COMPACT_DOCK_PADDING_TOP_PX) +
              Math.max(
                0,
                currentDockPadBottom - COMPACT_DOCK_PADDING_BOTTOM_PX,
              ),
          ),
        );

  const naturalDockNonTextareaNonPreview = Math.max(
    0,
    currentDockNonTextareaHeight - currentPreviewOuter + dockPaddingSavedNow,
  );
  const jumpReserve = measureTimelineAndJumpReserve(roomSurface, win);
  const fixedOverhead =
    ancestorOverhead + naturalDockNonTextareaNonPreview + jumpReserve;

  const naturalSpaceWithoutSafeSlot =
    surfaceContentHeight - bottomBannerFootprint - fixedOverhead;
  const naturalSpaceWithSafeSlot =
    naturalSpaceWithoutSafeSlot - safeSlotFootprint;

  const minSingleLineHeight = computeMinSingleLineEditorHeight(textarea, win);
  const allocation = allocateComposerDockBudget({
    maxDockPaddingSavings,
    minSingleLineHeight,
    naturalPreviewHeight,
    naturalPreviewMargin,
    naturalSpace: naturalSpaceWithSafeSlot,
  });
  const allocationWithoutSafeSlot = allocateComposerDockBudget({
    maxDockPaddingSavings,
    minSingleLineHeight,
    naturalPreviewHeight,
    naturalPreviewMargin,
    naturalSpace: naturalSpaceWithoutSafeSlot,
  });

  return {
    allocation,
    allocationWithoutSafeSlot,
    availableHeight: allocation.editorAvailable,
    availableHeightWithoutSafeSlot: allocationWithoutSafeSlot.editorAvailable,
    minSingleLineHeight,
    rawAvailableHeight: Math.floor(
      naturalSpaceWithSafeSlot - (naturalPreviewHeight + naturalPreviewMargin),
    ),
  };
}

function nodeAffectsComposerBudget(
  node: Node,
  dock: HTMLElement,
  textarea: HTMLTextAreaElement,
): boolean {
  if (!(node instanceof Element)) return false;
  if (node === textarea || node.contains(textarea)) return false;
  if (dock.contains(node)) return true;
  if (
    node.matches(
      '.another-me-arrived-safe-slot, [data-testid="another-me-arrived-banner"], button[data-agent-working], .room-header, [data-meeting-carry-bar], [data-testid="bot-fm-mini-bar"]',
    )
  ) {
    return true;
  }
  return Boolean(
    node.querySelector(
      '.another-me-arrived-safe-slot, [data-testid="another-me-arrived-banner"][data-notification-position="bottom"], button[data-agent-working]',
    ),
  );
}

/**
 * Observes Room composer surface size, non-textarea dock changes, in-flow
 * notification banners, Jump-to-Latest visibility, and `.app-shell[data-interface]`
 * Simple/Expert toggles with one paired cleanup.
 */
export function observeComposerViewportBudget(
  textarea: HTMLTextAreaElement,
  onChange: () => void,
): () => void {
  const doc = textarea.ownerDocument;
  const win = doc.defaultView;
  const appShell =
    textarea.closest<HTMLElement>(".app-shell") ??
    doc.querySelector<HTMLElement>(".app-shell");
  const isMainRoom = isMainRoomComposerTextarea(textarea);
  const roomSurface = isMainRoom
    ? textarea.closest<HTMLElement>(".app-room-surface")
    : null;
  const dock = roomSurface
    ? textarea.closest<HTMLElement>(".room-composer-dock")
    : null;
  const workSurface = roomSurface?.closest<HTMLElement>(".app-work-surface");
  const structuralRoot = workSurface ?? roomSurface;

  let disposed = false;
  let rafId: number | null = null;
  const scheduleChange = () => {
    if (disposed || rafId !== null) return;
    if (win && typeof win.requestAnimationFrame === "function") {
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        if (!disposed) onChange();
      });
    } else {
      onChange();
    }
  };

  const interfaceObserver =
    appShell && typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          if (!disposed) onChange();
        })
      : null;
  if (interfaceObserver && appShell) {
    interfaceObserver.observe(appShell, {
      attributeFilter: ["data-interface"],
      attributes: true,
    });
  }

  let resizeObserver: ResizeObserver | null = null;
  const observedResizeTargets = new Set<Element>();

  const syncObservedResizeTargets = () => {
    if (disposed || !resizeObserver || !roomSurface || !dock) return;
    const wanted = new Set<Element>([roomSurface, dock]);
    if (workSurface) wanted.add(workSurface);
    const webTopbar = doc.querySelector(".app-web-topbar");
    if (webTopbar) wanted.add(webTopbar);
    const header = roomSurface.querySelector(".room-header");
    if (header) wanted.add(header);
    const inFlowBanner = structuralRoot?.querySelector(
      '.another-me-arrived-safe-slot, [data-testid="another-me-arrived-banner"][data-notification-position="bottom"]',
    );
    if (inFlowBanner) wanted.add(inFlowBanner);
    for (const el of observedResizeTargets) {
      if (!wanted.has(el)) {
        resizeObserver.unobserve(el);
        observedResizeTargets.delete(el);
      }
    }
    for (const el of wanted) {
      if (!observedResizeTargets.has(el)) {
        resizeObserver.observe(el);
        observedResizeTargets.add(el);
      }
    }
  };

  if (roomSurface && dock && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(scheduleChange);
    syncObservedResizeTargets();
  }

  const structuralObserver =
    structuralRoot && dock && typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          if (disposed) return;
          let relevant = false;
          for (const record of records) {
            if (record.target === textarea) continue;
            if (
              record.target instanceof Element &&
              record.target.closest(".message-composer-editor")
            ) {
              continue;
            }
            for (const added of record.addedNodes) {
              if (nodeAffectsComposerBudget(added, dock, textarea)) {
                relevant = true;
                break;
              }
            }
            if (relevant) break;
            for (const removed of record.removedNodes) {
              if (nodeAffectsComposerBudget(removed, dock, textarea)) {
                relevant = true;
                break;
              }
            }
            if (relevant) break;
          }
          if (!relevant) return;
          syncObservedResizeTargets();
          scheduleChange();
        })
      : null;

  if (structuralObserver && structuralRoot) {
    structuralObserver.observe(structuralRoot, {
      childList: true,
      subtree: true,
    });
  }

  return () => {
    disposed = true;
    if (
      rafId !== null &&
      win &&
      typeof win.cancelAnimationFrame === "function"
    ) {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    interfaceObserver?.disconnect();
    structuralObserver?.disconnect();
    resizeObserver?.disconnect();
    observedResizeTargets.clear();
  };
}
