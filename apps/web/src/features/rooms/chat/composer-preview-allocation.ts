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

const appliedPreviewMarginSavedByStrip = new WeakMap<HTMLElement, number>();
const naturalPreviewHeightByStrip = new WeakMap<HTMLElement, number>();
const naturalHeightByPreviewItem = new WeakMap<HTMLElement, number>();
const constrainedPreviewItemsByStrip = new WeakMap<
  HTMLElement,
  Set<HTMLElement>
>();
const naturalAlertOuterByEl = new WeakMap<
  HTMLElement,
  { readonly height: number; readonly text: string }
>();
const compactedFailedChipsByBox = new WeakMap<HTMLElement, Set<HTMLElement>>();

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
  const cached = naturalAlertOuterByEl.get(alertEl);
  if (mode === "inline-in-chip") {
    const naturalOuter =
      cached && cached.text === text ? cached.height : (cached?.height ?? 44);
    return { currentOuter: 0, naturalOuter };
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
    const naturalOuter =
      cached && cached.text === text
        ? Math.max(cached.height, currentOuter)
        : Math.max(cached?.height ?? 44, currentOuter);
    return { currentOuter, naturalOuter };
  }
  naturalAlertOuterByEl.set(alertEl, { height: currentOuter, text });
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
  const chipCount = region?.childElementCount ?? liveChips.size;
  const expectedMaxW = chipCount <= 1 ? "100%" : "min(100%, 250px)";
  for (const chip of liveChips) {
    if (!tracked?.has(chip) || chip.style.maxWidth !== expectedMaxW) {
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
 *   (0px layout height) while expanding and revealing the inline error text
 *   inside the failed attachment chip alongside its Retry and Remove controls.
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
    const chipCount = region?.childElementCount ?? liveChips.size;
    const targetMaxWidth = chipCount <= 1 ? "100%" : "min(100%, 250px)";
    for (const chip of liveChips) {
      const wasTracked = Boolean(tracked?.has(chip));
      if (!tracked) {
        tracked = new Set<HTMLElement>();
        compactedFailedChipsByBox.set(box, tracked);
      }
      if (chip.style.maxWidth !== targetMaxWidth) {
        chip.style.maxWidth = targetMaxWidth;
      }
      const inlineErr = chip.querySelector<HTMLElement>(
        '[data-attachment-inline-error="true"]',
      );
      if (inlineErr && inlineErr.style.display !== "inline") {
        inlineErr.style.display = "inline";
      }
      tracked.add(chip);
      if (!wasTracked && region && region.scrollWidth > region.clientWidth) {
        const regionRect = region.getBoundingClientRect();
        const chipRect = chip.getBoundingClientRect();
        if (chipRect.right > regionRect.right) {
          region.scrollLeft += Math.ceil(chipRect.right - regionRect.right);
        } else if (chipRect.left < regionRect.left) {
          region.scrollLeft -= Math.ceil(regionRect.left - chipRect.left);
        }
      }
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
