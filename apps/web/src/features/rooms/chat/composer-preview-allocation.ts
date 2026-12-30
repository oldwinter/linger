export interface PreviewStripAllocationTarget {
  readonly previewMarginBottom: number | null;
  readonly previewMaxHeight: number | null;
}

const appliedPreviewMarginSavedByStrip = new WeakMap<HTMLElement, number>();
const naturalPreviewHeightByStrip = new WeakMap<HTMLElement, number>();
const naturalHeightByPreviewItem = new WeakMap<HTMLElement, number>();
const constrainedPreviewItemsByStrip = new WeakMap<
  HTMLElement,
  Set<HTMLElement>
>();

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
  allocation: PreviewStripAllocationTarget | null,
): boolean {
  if (!previewStrip) return false;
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
