export const AUTO_COMPOSER_MAX_HEIGHT_PX = 400;

interface ComposerLiveMetrics {
  availableHeight: number | null;
  editorHeight: number | null;
}

const activeDragHeightByTextarea = new WeakMap<HTMLTextAreaElement, number>();
const liveMetricsByTextarea = new Map<
  HTMLTextAreaElement,
  ComposerLiveMetrics
>();
const metricsListeners = new Set<() => void>();

/**
 * Caps user-resized custom height at the tighter of the viewport ratio ceiling
 * (`computeMaxComposerHeight`) and the measured Room surface budget.
 */
export function computeEffectiveComposerMaxHeight(
  viewportMaxHeight: number,
  roomAvailableHeight: number | null,
): number {
  if (roomAvailableHeight === null) return viewportMaxHeight;
  return Math.min(viewportMaxHeight, roomAvailableHeight);
}

/**
 * Identifies the primary Room chat composer editor while excluding auxiliary
 * composers (Thread panel in `.panel-sidebar`, Document comment composer, etc.)
 * so secondary composers can never clobber main-room layout metrics.
 */
export function isMainRoomComposerTextarea(
  textarea: HTMLTextAreaElement,
): boolean {
  if (textarea.closest(".room-document-comment-composer")) return false;
  if (textarea.closest(".panel-sidebar")) return false;
  return Boolean(
    textarea.closest(".app-room-surface") &&
    textarea.closest(".room-composer-dock"),
  );
}

function pruneDisconnectedMetricOwners(): void {
  for (const textarea of liveMetricsByTextarea.keys()) {
    if (!textarea.isConnected) {
      liveMetricsByTextarea.delete(textarea);
    }
  }
}

function notifyMetricsListeners(): void {
  for (const listener of metricsListeners) {
    listener();
  }
}

function resolveLatestConnectedMetrics(): ComposerLiveMetrics | null {
  let latest: ComposerLiveMetrics | null = null;
  for (const [textarea, metrics] of liveMetricsByTextarea) {
    if (textarea.isConnected) {
      latest = metrics;
    }
  }
  return latest;
}

export function publishRoomComposerAvailableHeight(
  textarea: HTMLTextAreaElement,
  nextHeight: number | null,
): void {
  pruneDisconnectedMetricOwners();
  const normalized =
    nextHeight !== null && Number.isFinite(nextHeight) && nextHeight > 0
      ? Math.floor(nextHeight)
      : null;
  const existing = liveMetricsByTextarea.get(textarea);
  if (existing && existing.availableHeight === normalized) return;
  const next: ComposerLiveMetrics = {
    availableHeight: normalized,
    editorHeight: existing?.editorHeight ?? null,
  };
  if (next.availableHeight === null && next.editorHeight === null) {
    if (!existing) return;
    liveMetricsByTextarea.delete(textarea);
  } else {
    // Re-insert so the most recently updated connected Room stays last.
    liveMetricsByTextarea.delete(textarea);
    liveMetricsByTextarea.set(textarea, next);
  }
  notifyMetricsListeners();
}

export function getRoomComposerAvailableHeightSnapshot(
  textarea?: HTMLTextAreaElement | null,
): number | null {
  if (textarea) {
    return liveMetricsByTextarea.get(textarea)?.availableHeight ?? null;
  }
  return resolveLatestConnectedMetrics()?.availableHeight ?? null;
}

export function subscribeRoomComposerAvailableHeight(
  listener: () => void,
): () => void {
  metricsListeners.add(listener);
  return () => {
    metricsListeners.delete(listener);
  };
}

export function publishRoomComposerEditorHeight(
  textarea: HTMLTextAreaElement,
  nextHeight: number | null,
): void {
  pruneDisconnectedMetricOwners();
  const normalized =
    nextHeight !== null && Number.isFinite(nextHeight) && nextHeight > 0
      ? Math.round(nextHeight)
      : null;
  const existing = liveMetricsByTextarea.get(textarea);
  if (existing && existing.editorHeight === normalized) return;
  const next: ComposerLiveMetrics = {
    availableHeight: existing?.availableHeight ?? null,
    editorHeight: normalized,
  };
  if (next.availableHeight === null && next.editorHeight === null) {
    if (!existing) return;
    liveMetricsByTextarea.delete(textarea);
  } else {
    liveMetricsByTextarea.delete(textarea);
    liveMetricsByTextarea.set(textarea, next);
  }
  notifyMetricsListeners();
}

export function getRoomComposerEditorHeightSnapshot(
  textarea?: HTMLTextAreaElement | null,
): number | null {
  if (textarea) {
    return liveMetricsByTextarea.get(textarea)?.editorHeight ?? null;
  }
  return resolveLatestConnectedMetrics()?.editorHeight ?? null;
}

export function subscribeRoomComposerEditorHeight(
  listener: () => void,
): () => void {
  metricsListeners.add(listener);
  return () => {
    metricsListeners.delete(listener);
  };
}

/**
 * Releases live Room composer metrics owned exclusively by `textarea` so
 * unmounting a previous Room or auxiliary composer cannot erase another
 * mounted Room composer's metrics.
 */
export function clearRoomComposerMetrics(textarea: HTMLTextAreaElement): void {
  const removed = liveMetricsByTextarea.delete(textarea);
  if (removed) {
    notifyMetricsListeners();
  }
}

/**
 * Tracks an in-progress pointer drag height scoped strictly to `textarea` so
 * `useComposerTextarea` compares the user's true desired height with vs
 * without safe-slot compression without any shared singleton state.
 */
export function setComposerActiveDragHeight(
  textarea: HTMLTextAreaElement | null,
  height: number | null,
): void {
  if (!textarea) return;
  if (height === null || !Number.isFinite(height) || height <= 0) {
    activeDragHeightByTextarea.delete(textarea);
    return;
  }
  activeDragHeightByTextarea.set(textarea, Math.round(height));
}

export function getComposerActiveDragHeight(
  textarea: HTMLTextAreaElement,
): number | null {
  return activeDragHeightByTextarea.get(textarea) ?? null;
}
