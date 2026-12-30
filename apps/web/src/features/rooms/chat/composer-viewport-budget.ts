const MIN_ULTRA_SHORT_EDITOR_HEIGHT_PX = 20;
const MIN_TIMELINE_VISIBLE_HEIGHT_PX = 50;
const JUMP_TO_LATEST_CLEARANCE_PX = 2;
const DEFAULT_JUMP_BOTTOM_OFFSET_PX = 12;

export interface ComposerViewportBudget {
  /** Available editor height with all currently mounted in-flow banners. */
  readonly availableHeight: number;
  /**
   * Available editor height ignoring `.another-me-arrived-safe-slot` (still
   * accounting for header, non-textarea dock chrome, visible Jump-to-Latest,
   * and any user-selected `position="bottom"` banner).
   */
  readonly availableHeightWithoutSafeSlot: number;
  /** Unclamped space remaining before applying `MIN_ULTRA_SHORT_EDITOR_HEIGHT_PX`. */
  readonly rawAvailableHeight: number;
}

const safeSlotCompressionByTextarea = new WeakMap<
  HTMLTextAreaElement,
  number
>();

let latestRoomComposerAvailableHeight: number | null = null;
const budgetListeners = new Set<() => void>();

export function publishRoomComposerAvailableHeight(
  nextHeight: number | null,
): void {
  const normalized =
    nextHeight !== null && Number.isFinite(nextHeight) && nextHeight > 0
      ? Math.floor(nextHeight)
      : null;
  if (latestRoomComposerAvailableHeight === normalized) return;
  latestRoomComposerAvailableHeight = normalized;
  for (const listener of budgetListeners) {
    listener();
  }
}

export function getRoomComposerAvailableHeightSnapshot(): number | null {
  return latestRoomComposerAvailableHeight;
}

export function subscribeRoomComposerAvailableHeight(
  listener: () => void,
): () => void {
  budgetListeners.add(listener);
  return () => {
    budgetListeners.delete(listener);
  };
}

/**
 * Records how many vertical pixels the Room composer textarea is currently
 * compressed solely because of an active `.another-me-arrived-safe-slot`, so
 * `computeFloatingArrivalLayout` can evaluate safe-slot exit against the true
 * uncompressed composer height without oscillation.
 */
export function recordComposerSafeSlotCompression(
  textarea: HTMLTextAreaElement,
  deficitPx: number,
): void {
  const normalized =
    Number.isFinite(deficitPx) && deficitPx > 0 ? Math.ceil(deficitPx) : 0;
  if (normalized === 0) {
    safeSlotCompressionByTextarea.delete(textarea);
  } else {
    safeSlotCompressionByTextarea.set(textarea, normalized);
  }
}

export function clearComposerSafeSlotCompression(
  textarea: HTMLTextAreaElement,
): void {
  safeSlotCompressionByTextarea.delete(textarea);
}

export function getComposerSafeSlotCompression(container: HTMLElement): number {
  let maxDeficit = 0;
  for (const textarea of container.querySelectorAll<HTMLTextAreaElement>(
    ".app-room-surface .room-composer-dock textarea",
  )) {
    const deficit = safeSlotCompressionByTextarea.get(textarea) ?? 0;
    if (deficit > maxDeficit) {
      maxDeficit = deficit;
    }
  }
  return maxDeficit;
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

function sumInFlowSiblings(
  parent: HTMLElement,
  win: Window | null,
  skip: (child: HTMLElement) => boolean,
): number {
  let total = 0;
  for (const child of Array.from(parent.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (skip(child)) continue;
    if (!isVisibleInFlow(child, win)) continue;
    total += child.getBoundingClientRect().height;
  }
  return total;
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

/**
 * Measures the real vertical budget available for the main Room chat composer
 * editor inside `.app-work-surface` / `.app-room-surface`, accounting for
 * actual headers, non-textarea dock chrome (attachments, previews, toolbar,
 * Simple mode chrome), active in-flow notifications (safe-slot or user-selected
 * variable-height bottom banner), and any visible Jump-to-Latest button.
 *
 * Returns `null` for non-Room composers (e.g. Document comments, Thread panel)
 * or unmeasured environments (e.g. jsdom without layout rects).
 */
export function computeComposerViewportBudget(
  textarea: HTMLTextAreaElement,
): ComposerViewportBudget | null {
  if (textarea.closest(".room-document-comment-composer")) return null;
  const roomSurface = textarea.closest<HTMLElement>(".app-room-surface");
  const dock = textarea.closest<HTMLElement>(".room-composer-dock");
  if (!roomSurface || !dock) return null;

  const workSurface = roomSurface.closest<HTMLElement>(".app-work-surface");
  const container = workSurface ?? roomSurface;
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0 || containerRect.height <= 0) return null;

  const win = textarea.ownerDocument.defaultView;
  const containerTop = Math.max(0, containerRect.top);
  const containerBottom =
    win && win.innerHeight > 0
      ? Math.min(containerRect.bottom, win.innerHeight)
      : containerRect.bottom;
  const surfaceHeight = Math.max(0, containerBottom - containerTop);
  if (surfaceHeight <= 0) return null;

  let safeSlotHeight = 0;
  let bottomBannerHeight = 0;
  let otherWorkSurfaceChrome = 0;

  if (workSurface) {
    const safeSlot = workSurface.querySelector<HTMLElement>(
      ".another-me-arrived-safe-slot",
    );
    if (isVisibleInFlow(safeSlot, win)) {
      safeSlotHeight = Math.ceil(safeSlot!.getBoundingClientRect().height);
    }

    const bottomBanner = workSurface.querySelector<HTMLElement>(
      '[data-testid="another-me-arrived-banner"][data-notification-position="bottom"]',
    );
    if (isVisibleInFlow(bottomBanner, win)) {
      bottomBannerHeight = Math.ceil(
        bottomBanner!.getBoundingClientRect().height,
      );
    }

    otherWorkSurfaceChrome = sumInFlowSiblings(
      workSurface,
      win,
      (child) =>
        child.contains(roomSurface) ||
        child.hasAttribute("data-arrival-top-slot") ||
        child.classList.contains("another-me-arrived-safe-slot") ||
        child.dataset.testid === "another-me-arrived-banner" ||
        child.dataset.testid === "another-me-arrived-live-region",
    );
  }

  const roomHeightWithoutSafeSlot = Math.max(
    0,
    surfaceHeight - otherWorkSurfaceChrome - bottomBannerHeight,
  );
  const roomHeightWithBanners = Math.max(
    0,
    roomHeightWithoutSafeSlot - safeSlotHeight,
  );

  // Measure chrome stacked above/below the chat column inside `.app-room-surface`
  // (such as `.room-header`, wrapped banner, or side chat strip).
  const roomChromeHeight = sumInFlowSiblings(roomSurface, win, (child) =>
    child.contains(dock),
  );

  // Measure non-timeline, non-dock strips inside `.room-chat-column`
  // (such as Simple mode action strip or streaming status bars).
  const chatColumn = textarea.closest<HTMLElement>(".room-chat-column");
  const extraColumnChrome = chatColumn
    ? sumInFlowSiblings(
        chatColumn,
        win,
        (child) =>
          child === dock ||
          child.contains(dock) ||
          Boolean(child.querySelector(".room-timeline")),
      )
    : 0;

  const dockRect = dock.getBoundingClientRect();
  const taRect = textarea.getBoundingClientRect();
  const dockNonTextareaHeight =
    dockRect.height > 0
      ? taRect.height > 0
        ? Math.max(0, Math.ceil(dockRect.height - taRect.height))
        : Math.ceil(dockRect.height)
      : 0;

  const jumpReserve = measureTimelineAndJumpReserve(roomSurface, win);
  const fixedOverhead =
    roomChromeHeight + extraColumnChrome + dockNonTextareaHeight + jumpReserve;

  const rawWithBanners = Math.floor(roomHeightWithBanners - fixedOverhead);
  const rawWithoutSafeSlot = Math.floor(
    roomHeightWithoutSafeSlot - fixedOverhead,
  );

  return {
    availableHeight: Math.max(MIN_ULTRA_SHORT_EDITOR_HEIGHT_PX, rawWithBanners),
    availableHeightWithoutSafeSlot: Math.max(
      MIN_ULTRA_SHORT_EDITOR_HEIGHT_PX,
      rawWithoutSafeSlot,
    ),
    rawAvailableHeight: rawWithBanners,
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
 *
 * When the textarea is not inside `.app-room-surface`, avoids creating extra
 * `ResizeObserver` instances (only watches `.app-shell[data-interface]` when
 * present) so standalone composer harnesses keep minimal observer counts.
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
  const roomSurface = textarea.closest(".room-document-comment-composer")
    ? null
    : textarea.closest<HTMLElement>(".app-room-surface");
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
