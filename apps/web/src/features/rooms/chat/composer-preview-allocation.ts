export type AttachmentErrorAllocationMode =
  | "inline-in-chip"
  | "compact-bar"
  | null;

export interface PreviewStripAllocationTarget {
  readonly previewMarginBottom: number | null;
  readonly previewMaxHeight: number | null;
}

export interface AttachmentErrorAllocationTarget {
  readonly attachmentErrorMaxHeight: number | null;
  readonly attachmentErrorMode: AttachmentErrorAllocationMode;
}

interface StripLayoutSnapshot {
  readonly allocationKey: string;
  readonly childCount: number;
  readonly clientWidth: number;
  readonly scrollWidth: number;
}

const MIN_COMPACT_FAILED_CHIP_WIDTH_PX = 168;

const appliedPreviewMarginSavedByStrip = new WeakMap<HTMLElement, number>();
const naturalPreviewHeightByStrip = new WeakMap<HTMLElement, number>();
const naturalHeightByPreviewItem = new WeakMap<HTMLElement, number>();
const constrainedPreviewItemsByStrip = new WeakMap<
  HTMLElement,
  Set<HTMLElement>
>();
const focusRevealCleanupByStrip = new WeakMap<HTMLElement, () => void>();
const lastStripLayoutByStrip = new WeakMap<HTMLElement, StripLayoutSnapshot>();
const naturalAlertOuterByEl = new WeakMap<
  HTMLElement,
  { readonly height: number; readonly text: string; readonly width: number }
>();
const compactedFailedChipsByBox = new WeakMap<HTMLElement, Set<HTMLElement>>();

function readStripLayoutSnapshot(
  previewStrip: HTMLElement,
  allocation:
    | (PreviewStripAllocationTarget & Partial<AttachmentErrorAllocationTarget>)
    | null,
): StripLayoutSnapshot {
  const allocationKey = allocation
    ? `${allocation.attachmentErrorMode ?? "null"}:${allocation.attachmentErrorMaxHeight ?? "null"}:${allocation.previewMaxHeight ?? "null"}:${allocation.previewMarginBottom ?? "null"}`
    : "none";
  return {
    allocationKey,
    childCount: previewStrip.childElementCount,
    clientWidth: Math.round(previewStrip.clientWidth),
    scrollWidth: Math.round(previewStrip.scrollWidth),
  };
}

function stripLayoutChanged(
  prev: StripLayoutSnapshot | undefined,
  next: StripLayoutSnapshot,
): boolean {
  return (
    !prev ||
    prev.clientWidth !== next.clientWidth ||
    prev.scrollWidth !== next.scrollWidth ||
    prev.childCount !== next.childCount ||
    prev.allocationKey !== next.allocationKey
  );
}

function revealHorizontallyInStrip(
  region: HTMLElement,
  target: HTMLElement,
): void {
  if (region.scrollWidth <= region.clientWidth) return;
  const regionRect = region.getBoundingClientRect();
  if (regionRect.width <= 0) return;
  const pad = 4;
  const visibleLeft = regionRect.left + pad;
  const visibleRight = regionRect.right - pad;
  const targetRect = target.getBoundingClientRect();
  if (targetRect.width <= 0) return;
  let owner: HTMLElement | null = target;
  while (owner && owner.parentElement !== region) {
    owner = owner.parentElement;
  }
  const ownerRect = owner ? owner.getBoundingClientRect() : null;
  const revealRect =
    ownerRect &&
    ownerRect.width > 0 &&
    ownerRect.width <= Math.max(0, visibleRight - visibleLeft)
      ? ownerRect
      : targetRect;
  let delta = 0;
  if (revealRect.left < visibleLeft) {
    delta = Math.floor(revealRect.left - visibleLeft);
  } else if (revealRect.right > visibleRight) {
    delta = Math.ceil(revealRect.right - visibleRight);
  }
  if (delta !== 0) {
    const maxScrollLeft = Math.max(0, region.scrollWidth - region.clientWidth);
    const nextScrollLeft = Math.max(
      0,
      Math.min(maxScrollLeft, region.scrollLeft + delta),
    );
    if (nextScrollLeft !== region.scrollLeft) {
      region.scrollLeft = nextScrollLeft;
    }
  }
}

function bindPreviewStripFocusReveal(previewStrip: HTMLElement): void {
  if (focusRevealCleanupByStrip.has(previewStrip)) return;
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !previewStrip.contains(target)) {
      return;
    }
    revealHorizontallyInStrip(previewStrip, target);
  };
  previewStrip.addEventListener("focusin", onFocusIn);
  focusRevealCleanupByStrip.set(previewStrip, () => {
    previewStrip.removeEventListener("focusin", onFocusIn);
  });
}

function unbindPreviewStripFocusReveal(previewStrip: HTMLElement): void {
  const cleanup = focusRevealCleanupByStrip.get(previewStrip);
  if (!cleanup) return;
  cleanup();
  focusRevealCleanupByStrip.delete(previewStrip);
}

function computeFailedChipLayout(
  region: HTMLElement | null,
  liveChips: ReadonlySet<HTMLElement>,
  win: Window | null,
): { readonly flexShrink: string; readonly maxWidth: string } {
  const failedCount = liveChips.size;
  if (!region || failedCount <= 0) {
    return {
      flexShrink: failedCount <= 1 ? "1" : "",
      maxWidth:
        failedCount <= 1 ? "100%" : `${MIN_COMPACT_FAILED_CHIP_WIDTH_PX}px`,
    };
  }
  const style = win?.getComputedStyle(region);
  const padX = parsePx(style?.paddingLeft) + parsePx(style?.paddingRight);
  const gapX = parsePx(style?.columnGap || style?.gap);
  const innerWidth = Math.max(0, Math.floor(region.clientWidth - padX));
  let totalChildren = 0;
  let otherWidth = 0;
  for (const child of Array.from(region.children)) {
    if (!(child instanceof HTMLElement)) continue;
    totalChildren += 1;
    if (!liveChips.has(child)) {
      otherWidth += Math.ceil(child.getBoundingClientRect().width);
    }
  }
  if (failedCount === 1 && otherWidth === 0) {
    return { flexShrink: "1", maxWidth: "100%" };
  }
  if (innerWidth <= 0) {
    return {
      flexShrink: failedCount <= 1 ? "1" : "",
      maxWidth:
        failedCount <= 1 ? "100%" : `${MIN_COMPACT_FAILED_CHIP_WIDTH_PX}px`,
    };
  }
  const totalGaps = Math.max(0, totalChildren - 1) * gapX;
  const remaining = innerWidth - otherWidth - totalGaps;
  const fitsWithinStrip =
    remaining >= MIN_COMPACT_FAILED_CHIP_WIDTH_PX * failedCount;
  const perChip = Math.max(
    MIN_COMPACT_FAILED_CHIP_WIDTH_PX,
    Math.floor(remaining / failedCount),
  );
  return {
    // Allow flexbox to absorb async sibling image decode growth smoothly when
    // all items fit; keep shrink-0 when intentionally overflowing at the floor.
    flexShrink: fitsWithinStrip ? "1" : "",
    maxWidth: `${Math.min(innerWidth, perChip)}px`,
  };
}

function measureAlertAvailableWidth(
  alertEl: HTMLElement,
  win: Window | null,
): number {
  const parent = alertEl.parentElement;
  if (!parent) return 0;
  const parentRect = parent.getBoundingClientRect();
  if (parentRect.width <= 0) return 0;
  const parentStyle = win?.getComputedStyle(parent);
  const padAndBorderX =
    parsePx(parentStyle?.paddingLeft) +
    parsePx(parentStyle?.paddingRight) +
    parsePx(parentStyle?.borderLeftWidth) +
    parsePx(parentStyle?.borderRightWidth);
  return Math.max(0, Math.round(parentRect.width - padAndBorderX));
}

function probeNaturalAlertOuterHeight(
  alertEl: HTMLElement,
  availableWidth: number,
  win: Window | null,
): number | null {
  if (availableWidth <= 0) return null;
  const prev = {
    border: alertEl.style.border,
    clipPath: alertEl.style.clipPath,
    height: alertEl.style.height,
    left: alertEl.style.left,
    lineHeight: alertEl.style.lineHeight,
    margin: alertEl.style.margin,
    marginBottom: alertEl.style.marginBottom,
    maxHeight: alertEl.style.maxHeight,
    overflow: alertEl.style.overflow,
    overflowY: alertEl.style.overflowY,
    padding: alertEl.style.padding,
    pointerEvents: alertEl.style.pointerEvents,
    position: alertEl.style.position,
    top: alertEl.style.top,
    visibility: alertEl.style.visibility,
    whiteSpace: alertEl.style.whiteSpace,
    width: alertEl.style.width,
  };
  try {
    // Keep position: absolute + visibility: hidden so probing never perturbs
    // normal flow, triggers childList mutations, or paints an intermediate frame.
    alertEl.style.position = "absolute";
    alertEl.style.visibility = "hidden";
    alertEl.style.pointerEvents = "none";
    alertEl.style.left = "0";
    alertEl.style.top = "0";
    alertEl.style.width = `${availableWidth}px`;
    alertEl.style.height = "auto";
    alertEl.style.maxHeight = "none";
    alertEl.style.padding = "";
    alertEl.style.margin = "";
    alertEl.style.marginBottom = "";
    alertEl.style.overflow = "visible";
    alertEl.style.overflowY = "";
    alertEl.style.clipPath = "none";
    alertEl.style.whiteSpace = "";
    alertEl.style.border = "";
    alertEl.style.lineHeight = "";
    const rect = alertEl.getBoundingClientRect();
    if (rect.height <= 1) return null;
    const cs = win?.getComputedStyle(alertEl);
    const marginTop = Math.max(0, parsePx(cs?.marginTop));
    const marginBottom = Math.max(0, parsePx(cs?.marginBottom));
    return Math.ceil(rect.height + marginTop + marginBottom);
  } finally {
    alertEl.style.position = prev.position;
    alertEl.style.visibility = prev.visibility;
    alertEl.style.pointerEvents = prev.pointerEvents;
    alertEl.style.left = prev.left;
    alertEl.style.top = prev.top;
    alertEl.style.width = prev.width;
    alertEl.style.height = prev.height;
    alertEl.style.maxHeight = prev.maxHeight;
    alertEl.style.padding = prev.padding;
    alertEl.style.margin = prev.margin;
    alertEl.style.marginBottom = prev.marginBottom;
    alertEl.style.overflow = prev.overflow;
    alertEl.style.overflowY = prev.overflowY;
    alertEl.style.clipPath = prev.clipPath;
    alertEl.style.whiteSpace = prev.whiteSpace;
    alertEl.style.border = prev.border;
    alertEl.style.lineHeight = prev.lineHeight;
  }
}

function parsePx(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function restorePreviewItemStyle(item: HTMLElement): void {
  if (item.style.height) item.style.height = "";
  for (const img of item.querySelectorAll<HTMLImageElement>("img")) {
    if (img.style.minWidth) img.style.minWidth = "";
  }
  for (const btn of item.querySelectorAll<HTMLButtonElement>("button")) {
    if (btn.style.maxHeight) btn.style.maxHeight = "";
  }
}

function pruneDetachedPreviewItems(
  previewStrip: HTMLElement,
  liveChildren: ReadonlySet<HTMLElement>,
): Set<HTMLElement> | undefined {
  const tracked = constrainedPreviewItemsByStrip.get(previewStrip);
  if (!tracked) return undefined;
  for (const item of Array.from(tracked)) {
    if (!liveChildren.has(item)) {
      restorePreviewItemStyle(item);
      tracked.delete(item);
    }
  }
  if (tracked.size === 0) {
    constrainedPreviewItemsByStrip.delete(previewStrip);
    return undefined;
  }
  return tracked;
}

function restorePreviewStripChildren(previewStrip: HTMLElement): void {
  const tracked = constrainedPreviewItemsByStrip.get(previewStrip);
  if (tracked) {
    for (const item of tracked) restorePreviewItemStyle(item);
    tracked.clear();
    constrainedPreviewItemsByStrip.delete(previewStrip);
  }
  for (const child of Array.from(previewStrip.children)) {
    if (child instanceof HTMLElement) restorePreviewItemStyle(child);
  }
  naturalPreviewHeightByStrip.delete(previewStrip);
}

/** Read-only count of currently tracked live constrained preview items. */
export function getTrackedConstrainedPreviewItemCount(
  previewStrip: HTMLElement | null,
): number {
  return previewStrip
    ? (constrainedPreviewItemsByStrip.get(previewStrip)?.size ?? 0)
    : 0;
}

/** Returns exact margin pixels currently saved on `previewStrip` by compact mode. */
export function getAppliedPreviewMarginSaved(
  previewStrip: HTMLElement,
): number {
  return appliedPreviewMarginSavedByStrip.get(previewStrip) ?? 0;
}

/**
 * Computes the invariant unconstrained natural height of `previewStrip` from
 * live child items (using cached pre-clamp height for constrained items and
 * live measurements for unconstrained/new items, with a strip-level fallback
 * for layoutless test environments).
 */
export function measureNaturalPreviewStripHeight(
  previewStrip: HTMLElement,
  rectHeight: number,
  scrollDelta: number,
): number {
  const measuredNaturalPreview = Math.ceil(rectHeight + scrollDelta);
  const trackedItems = constrainedPreviewItemsByStrip.get(previewStrip);
  let maxLiveChildNatural = 0;
  for (const child of Array.from(previewStrip.children)) {
    if (!(child instanceof HTMLElement)) continue;
    const childNatural = trackedItems?.has(child)
      ? (naturalHeightByPreviewItem.get(child) ?? 0)
      : Math.ceil(child.getBoundingClientRect().height);
    if (childNatural > maxLiveChildNatural) {
      maxLiveChildNatural = childNatural;
    }
  }
  const cachedStripNatural = naturalPreviewHeightByStrip.get(previewStrip);
  if (maxLiveChildNatural > 0) {
    return Math.max(measuredNaturalPreview, maxLiveChildNatural);
  }
  return previewStrip.style.maxHeight && cachedStripNatural
    ? Math.max(cachedStripNatural, measuredNaturalPreview)
    : measuredNaturalPreview;
}

/**
 * Returns true when `previewStrip` or any live child/image node has drifted
 * from `allocation` (e.g. an attachment replaced 2 -> 1 -> 2 at identical
 * budget or transitioned uploading -> ready), or when stale removed items need
 * pruning from the tracked set.
 */
export function previewStripNeedsAllocationSync(
  previewStrip: HTMLElement | null,
  allocation:
    | (PreviewStripAllocationTarget & Partial<AttachmentErrorAllocationTarget>)
    | null,
): boolean {
  if (!previewStrip) return false;
  if (allocation) {
    const active = previewStrip.ownerDocument.activeElement;
    if (active instanceof HTMLElement && previewStrip.contains(active)) {
      const next = readStripLayoutSnapshot(previewStrip, allocation);
      if (
        next.scrollWidth > next.clientWidth &&
        stripLayoutChanged(lastStripLayoutByStrip.get(previewStrip), next)
      ) {
        return true;
      }
    }
  }
  const targetHeight = allocation?.previewMaxHeight ?? null;
  const tracked = constrainedPreviewItemsByStrip.get(previewStrip);
  if (targetHeight === null) {
    return Boolean(previewStrip.style.maxHeight || tracked?.size);
  }
  const heightPx = `${targetHeight}px`;
  if (previewStrip.style.maxHeight !== heightPx) return true;
  const minImgWidth = `${Math.max(24, targetHeight - 2)}px`;
  const liveChildren = new Set<HTMLElement>();
  for (const child of Array.from(previewStrip.children)) {
    if (child instanceof HTMLElement) liveChildren.add(child);
  }
  if (tracked) {
    for (const item of tracked) {
      if (!liveChildren.has(item)) return true;
    }
  }
  for (const child of liveChildren) {
    const imgs = child.querySelectorAll<HTMLImageElement>("img");
    const isTracked = Boolean(tracked?.has(child));
    const needsClamp =
      imgs.length > 0 ||
      (!isTracked &&
        Math.ceil(child.getBoundingClientRect().height) > targetHeight);
    if (!needsClamp) continue;
    if (!isTracked || child.style.height !== heightPx) return true;
    for (const img of imgs) {
      if (img.style.minWidth !== minImgWidth) return true;
    }
    for (const btn of child.querySelectorAll<HTMLButtonElement>("button")) {
      if (btn.style.maxHeight !== heightPx) return true;
    }
  }
  return false;
}

/**
 * Applies or clears compact preview constraints while synchronizing live child
 * item heights/thumbnails by node identity, pruning removed nodes immediately,
 * and preserving exact natural heights so `computeComposerViewportBudget`
 * stays invariant with zero vertical clipping.
 */
export function applyPreviewStripAllocation(
  previewStrip: HTMLElement | null,
  allocation: PreviewStripAllocationTarget | null,
): void {
  if (!previewStrip) return;
  const win = previewStrip.ownerDocument.defaultView;
  if (!allocation) {
    unbindPreviewStripFocusReveal(previewStrip);
    lastStripLayoutByStrip.delete(previewStrip);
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

  bindPreviewStripFocusReveal(previewStrip);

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
    const heightPx = `${targetHeight}px`;
    const minImgWidth = `${Math.max(24, targetHeight - 2)}px`;
    const rectHeight = previewStrip.getBoundingClientRect().height;
    const scrollDelta = Math.max(
      0,
      previewStrip.scrollHeight - previewStrip.clientHeight,
    );
    const measuredNatural = Math.ceil(rectHeight + scrollDelta);
    if (measuredNatural > targetHeight) {
      naturalPreviewHeightByStrip.set(
        previewStrip,
        Math.max(
          measuredNatural,
          naturalPreviewHeightByStrip.get(previewStrip) ?? 0,
        ),
      );
    }

    if (previewStrip.style.maxHeight !== heightPx) {
      previewStrip.style.maxHeight = heightPx;
    }
    if (previewStrip.style.overflowY !== "auto") {
      previewStrip.style.overflowY = "auto";
    }

    const liveChildren = new Set<HTMLElement>();
    for (const child of Array.from(previewStrip.children)) {
      if (child instanceof HTMLElement) liveChildren.add(child);
    }
    let tracked = pruneDetachedPreviewItems(previewStrip, liveChildren);
    for (const child of liveChildren) {
      const imgs = child.querySelectorAll<HTMLImageElement>("img");
      const alreadyTracked = Boolean(tracked?.has(child));
      if (!alreadyTracked) {
        const liveChildHeight = Math.ceil(child.getBoundingClientRect().height);
        if (liveChildHeight <= targetHeight && imgs.length === 0) continue;
        naturalHeightByPreviewItem.set(
          child,
          liveChildHeight > 0
            ? liveChildHeight
            : Math.max(
                targetHeight + 1,
                naturalPreviewHeightByStrip.get(previewStrip) ??
                  targetHeight + 1,
              ),
        );
      } else if (
        imgs.length === 0 &&
        (naturalHeightByPreviewItem.get(child) ?? 0) <= targetHeight
      ) {
        restorePreviewItemStyle(child);
        tracked?.delete(child);
        continue;
      }
      if (!tracked) {
        tracked = new Set<HTMLElement>();
        constrainedPreviewItemsByStrip.set(previewStrip, tracked);
      }
      if (child.style.height !== heightPx) child.style.height = heightPx;
      for (const img of imgs) {
        if (img.style.minWidth !== minImgWidth)
          img.style.minWidth = minImgWidth;
      }
      for (const btn of child.querySelectorAll<HTMLButtonElement>("button")) {
        if (btn.style.maxHeight !== heightPx) btn.style.maxHeight = heightPx;
      }
      tracked.add(child);
    }
    if (tracked && tracked.size === 0) {
      constrainedPreviewItemsByStrip.delete(previewStrip);
    }
  } else {
    if (previewStrip.style.maxHeight) {
      previewStrip.style.maxHeight = "";
      previewStrip.style.overflowY = "";
    }
    restorePreviewStripChildren(previewStrip);
  }
}

function restoreFailedChipStyle(chip: HTMLElement): void {
  if (chip.style.maxWidth) chip.style.maxWidth = "";
  if (chip.style.flexShrink) chip.style.flexShrink = "";
  const inlineError = chip.querySelector<HTMLElement>(
    '[data-attachment-inline-error="true"]',
  );
  if (inlineError && inlineError.style.display !== "none") {
    inlineError.style.display = "none";
  }
}

function clearAlertInlineStyles(alertEl: HTMLElement): void {
  if (alertEl.style.position) alertEl.style.position = "";
  if (alertEl.style.width) alertEl.style.width = "";
  if (alertEl.style.height) alertEl.style.height = "";
  if (alertEl.style.padding) alertEl.style.padding = "";
  if (alertEl.style.margin) alertEl.style.margin = "";
  if (alertEl.style.marginBottom) alertEl.style.marginBottom = "";
  if (alertEl.style.overflow) alertEl.style.overflow = "";
  if (alertEl.style.overflowY) alertEl.style.overflowY = "";
  if (alertEl.style.clipPath) alertEl.style.clipPath = "";
  if (alertEl.style.whiteSpace) alertEl.style.whiteSpace = "";
  if (alertEl.style.border) alertEl.style.border = "";
  if (alertEl.style.maxHeight) alertEl.style.maxHeight = "";
  if (alertEl.style.lineHeight) alertEl.style.lineHeight = "";
  if (alertEl.hasAttribute("data-compact-error-mode")) {
    alertEl.removeAttribute("data-compact-error-mode");
  }
}

function restoreCompactedFailedChips(box: HTMLElement | null): void {
  if (!box) return;
  const tracked = compactedFailedChipsByBox.get(box);
  if (tracked) {
    for (const chip of tracked) restoreFailedChipStyle(chip);
    tracked.clear();
    compactedFailedChipsByBox.delete(box);
  }
  for (const chip of box.querySelectorAll<HTMLElement>(
    '[data-attachment-failed="true"]',
  )) {
    restoreFailedChipStyle(chip);
  }
}

/**
 * Measures both the current in-flow outer height and invariant natural outer
 * height of `<AttachmentError>` so tight-space folding into failed attachment
 * chips never oscillates across frames.
 */
export function measureAttachmentErrorOuterHeight(
  alertEl: HTMLElement | null,
  win: Window | null,
): { readonly currentOuter: number; readonly naturalOuter: number } {
  if (!alertEl || !alertEl.isConnected) {
    return { currentOuter: 0, naturalOuter: 0 };
  }
  const text = alertEl.textContent ?? "";
  const mode = alertEl.getAttribute("data-compact-error-mode");
  const availableWidth = measureAlertAvailableWidth(alertEl, win);
  const cached = naturalAlertOuterByEl.get(alertEl);
  const cacheMatches =
    cached !== undefined &&
    cached.text === text &&
    (availableWidth <= 0 || Math.abs(cached.width - availableWidth) <= 1);
  if (mode === "inline-in-chip") {
    if (cacheMatches) {
      return { currentOuter: 0, naturalOuter: cached.height };
    }
    const probed = probeNaturalAlertOuterHeight(alertEl, availableWidth, win);
    if (probed !== null) {
      naturalAlertOuterByEl.set(alertEl, {
        height: probed,
        text,
        width: availableWidth,
      });
      return { currentOuter: 0, naturalOuter: probed };
    }
    return { currentOuter: 0, naturalOuter: cached?.height ?? 44 };
  }
  const style = win?.getComputedStyle(alertEl);
  if (
    style &&
    (style.display === "none" ||
      style.position === "absolute" ||
      style.position === "fixed")
  ) {
    return { currentOuter: 0, naturalOuter: 0 };
  }
  const rect = alertEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { currentOuter: 0, naturalOuter: 0 };
  }
  const currentOuter = Math.ceil(
    rect.height +
      Math.max(0, parsePx(style?.marginTop)) +
      Math.max(0, parsePx(style?.marginBottom)),
  );
  if (mode === "compact-bar") {
    if (cacheMatches) {
      return {
        currentOuter,
        naturalOuter: Math.max(cached.height, currentOuter),
      };
    }
    const probed = probeNaturalAlertOuterHeight(alertEl, availableWidth, win);
    if (probed !== null) {
      const naturalOuter = Math.max(probed, currentOuter);
      naturalAlertOuterByEl.set(alertEl, {
        height: naturalOuter,
        text,
        width: availableWidth,
      });
      return { currentOuter, naturalOuter };
    }
    return {
      currentOuter,
      naturalOuter: Math.max(cached?.height ?? 44, currentOuter),
    };
  }
  const measuredWidth =
    availableWidth > 0 ? availableWidth : Math.round(rect.width);
  naturalAlertOuterByEl.set(alertEl, {
    height: currentOuter,
    text,
    width: measuredWidth,
  });
  return { currentOuter, naturalOuter: currentOuter };
}

/**
 * Returns true when `<AttachmentError>` or any failed attachment chip has
 * drifted from the computed error compaction allocation.
 */
export function attachmentErrorNeedsAllocationSync(
  box: HTMLElement | null,
  alertEl: HTMLElement | null,
  allocation: AttachmentErrorAllocationTarget | null,
): boolean {
  const targetMode = allocation?.attachmentErrorMode ?? null;
  const tracked = box ? compactedFailedChipsByBox.get(box) : undefined;
  if (!alertEl || targetMode === null) {
    return Boolean(
      alertEl?.hasAttribute("data-compact-error-mode") || tracked?.size,
    );
  }
  if (alertEl.getAttribute("data-compact-error-mode") !== targetMode) {
    return true;
  }
  if (targetMode === "compact-bar") {
    const targetMax = `${allocation?.attachmentErrorMaxHeight ?? 24}px`;
    return alertEl.style.maxHeight !== targetMax || Boolean(tracked?.size);
  }
  if (!box) return false;
  const liveChips = new Set(
    Array.from(
      box.querySelectorAll<HTMLElement>('[data-attachment-failed="true"]'),
    ),
  );
  if (tracked) {
    for (const chip of tracked) {
      if (!liveChips.has(chip)) return true;
    }
  }
  const region = box.querySelector<HTMLElement>('[role="region"]');
  const win = box.ownerDocument.defaultView;
  const expectedLayout = computeFailedChipLayout(region, liveChips, win);
  for (const chip of liveChips) {
    if (
      !tracked?.has(chip) ||
      chip.style.maxWidth !== expectedLayout.maxWidth ||
      chip.style.flexShrink !== expectedLayout.flexShrink
    ) {
      return true;
    }
    const inlineErr = chip.querySelector<HTMLElement>(
      '[data-attachment-inline-error="true"]',
    );
    if (inlineErr && inlineErr.style.display !== "inline") return true;
  }
  return false;
}

/**
 * Applies or clears compact error presentation:
 * - `"inline-in-chip"`: keeps full `role="alert"` accessible via sr-only styles
 *   (0px layout height) while allocating available strip width across failed
 *   chips and revealing their inline error text alongside Retry and Remove.
 * - `"compact-bar"`: constrains standalone validation errors (when no failed
 *   chip exists) to a compact scrollable alert strip.
 * - `null`: restores full standard `<AttachmentError>` and chip styles cleanly.
 */
export function applyAttachmentErrorAllocation(
  box: HTMLElement | null,
  alertEl: HTMLElement | null,
  allocation: AttachmentErrorAllocationTarget | null,
): void {
  const mode = allocation?.attachmentErrorMode ?? null;
  if (!alertEl || mode === null) {
    if (alertEl) clearAlertInlineStyles(alertEl);
    restoreCompactedFailedChips(box);
    return;
  }

  if (mode === "inline-in-chip") {
    if (alertEl.getAttribute("data-compact-error-mode") !== "inline-in-chip") {
      clearAlertInlineStyles(alertEl);
      alertEl.setAttribute("data-compact-error-mode", "inline-in-chip");
    }
    alertEl.style.position = "absolute";
    alertEl.style.width = "1px";
    alertEl.style.height = "1px";
    alertEl.style.padding = "0";
    alertEl.style.margin = "-1px";
    alertEl.style.overflow = "hidden";
    alertEl.style.clipPath = "inset(50%)";
    alertEl.style.whiteSpace = "nowrap";
    alertEl.style.border = "0";

    if (!box) return;
    const liveChips = new Set(
      Array.from(
        box.querySelectorAll<HTMLElement>('[data-attachment-failed="true"]'),
      ),
    );
    let tracked = compactedFailedChipsByBox.get(box);
    if (tracked) {
      for (const chip of Array.from(tracked)) {
        if (!liveChips.has(chip)) {
          restoreFailedChipStyle(chip);
          tracked.delete(chip);
        }
      }
      if (tracked.size === 0) {
        compactedFailedChipsByBox.delete(box);
        tracked = undefined;
      }
    }
    const region = box.querySelector<HTMLElement>('[role="region"]');
    if (region) bindPreviewStripFocusReveal(region);
    const win = box.ownerDocument.defaultView;
    const targetLayout = computeFailedChipLayout(region, liveChips, win);
    const newlyTracked: HTMLElement[] = [];
    for (const chip of liveChips) {
      const wasTracked = Boolean(tracked?.has(chip));
      if (!tracked) {
        tracked = new Set<HTMLElement>();
        compactedFailedChipsByBox.set(box, tracked);
      }
      if (chip.style.maxWidth !== targetLayout.maxWidth) {
        chip.style.maxWidth = targetLayout.maxWidth;
      }
      if (chip.style.flexShrink !== targetLayout.flexShrink) {
        chip.style.flexShrink = targetLayout.flexShrink;
      }
      const inlineErr = chip.querySelector<HTMLElement>(
        '[data-attachment-inline-error="true"]',
      );
      if (inlineErr && inlineErr.style.display !== "inline") {
        inlineErr.style.display = "inline";
      }
      tracked.add(chip);
      if (!wasTracked) newlyTracked.push(chip);
    }
    // Reveal newly failed chip once horizontally only after all chips adopt
    // their updated widths and only when focus is not already inside the strip.
    if (
      newlyTracked.length > 0 &&
      region &&
      region.scrollWidth > region.clientWidth &&
      !region.contains(box.ownerDocument.activeElement)
    ) {
      revealHorizontallyInStrip(region, newlyTracked[newlyTracked.length - 1]!);
    }
    return;
  }

  restoreCompactedFailedChips(box);
  if (alertEl.getAttribute("data-compact-error-mode") !== "compact-bar") {
    clearAlertInlineStyles(alertEl);
    alertEl.setAttribute("data-compact-error-mode", "compact-bar");
  }
  const maxH = `${allocation?.attachmentErrorMaxHeight ?? 24}px`;
  alertEl.style.padding = "2px 8px";
  alertEl.style.marginBottom = "2px";
  alertEl.style.maxHeight = maxH;
  alertEl.style.overflowY = "auto";
  alertEl.style.lineHeight = "16px";
}

/**
 * After strip size or allocation updates complete, keeps an already-focused
 * control inside the attachment strip (along with its attachment chip/filename)
 * horizontally in view with a minimal `scrollLeft` adjustment when clipped,
 * without stealing focus, scrolling outer containers, or overriding manual
 * scrolling while layout size and allocation stay unchanged.
 */
export function syncFocusedPreviewStripVisibility(
  previewStrip: HTMLElement | null,
  allocation:
    | (PreviewStripAllocationTarget & AttachmentErrorAllocationTarget)
    | null,
): void {
  if (!previewStrip || !allocation) {
    if (previewStrip) lastStripLayoutByStrip.delete(previewStrip);
    return;
  }
  const next = readStripLayoutSnapshot(previewStrip, allocation);
  const prev = lastStripLayoutByStrip.get(previewStrip);
  const changed = stripLayoutChanged(prev, next);
  lastStripLayoutByStrip.set(previewStrip, next);
  if (!changed || next.scrollWidth <= next.clientWidth) return;
  const active = previewStrip.ownerDocument.activeElement;
  if (active instanceof HTMLElement && previewStrip.contains(active)) {
    revealHorizontallyInStrip(previewStrip, active);
  }
}
