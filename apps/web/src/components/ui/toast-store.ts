export type ToastTone = "neutral" | "success" | "danger";

export interface ToastAction {
  readonly label: string;
  readonly onClick: () => void;
}

export interface ShowToastOptions {
  readonly message: string;
  readonly tone?: ToastTone;
  readonly durationMs?: number;
  readonly action?: ToastAction;
  readonly onDismiss?: () => void;
}

export interface ToastRecord {
  readonly id: string;
  readonly message: string;
  readonly tone: ToastTone;
  readonly durationMs: number;
  readonly action?: ToastAction;
  readonly onDismiss?: () => void;
}

interface ToastTimerEntry {
  pausedBy: Set<PauseReason>;
  remainingMs: number;
  startedAt: number | null;
  timer?: ReturnType<typeof setTimeout>;
}

export const DEFAULT_TOAST_DURATION_MS = 4_000;
export const MAX_VISIBLE_TOASTS = 3;

let nextToastId = 0;
let toasts: readonly ToastRecord[] = [];
const timers = new Map<string, ToastTimerEntry>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function clearTimer(id: string): void {
  const entry = timers.get(id);
  if (entry?.timer !== undefined) {
    clearTimeout(entry.timer);
  }
  timers.delete(id);
}

function scheduleTimer(id: string, durationMs: number): void {
  if (durationMs <= 0) return;
  const entry: ToastTimerEntry = {
    pausedBy: new Set(),
    remainingMs: durationMs,
    startedAt: Date.now(),
  };
  entry.timer = setTimeout(() => {
    dismissToast(id);
  }, durationMs);
  timers.set(id, entry);
}

export function showToast(options: ShowToastOptions): string {
  const id = `toast-${++nextToastId}`;
  const durationMs = options.durationMs ?? DEFAULT_TOAST_DURATION_MS;
  const record: ToastRecord = {
    id,
    message: options.message,
    tone: options.tone ?? "neutral",
    durationMs,
    ...(options.action ? { action: options.action } : {}),
    ...(options.onDismiss ? { onDismiss: options.onDismiss } : {}),
  };

  // Include the incoming notice so a passive update cannot evict Undo or an error.
  const candidates = [...toasts, record];
  const overflow =
    candidates.length > MAX_VISIBLE_TOASTS
      ? (candidates.find((toast) => !toast.action && toast.tone !== "danger") ??
        toasts.find((toast) => !toast.action) ??
        toasts.find((toast) => !timers.get(toast.id)?.pausedBy.size) ??
        toasts[0])
      : undefined;
  if (overflow === record) {
    record.onDismiss?.();
    return id;
  }
  if (overflow) clearTimer(overflow.id);
  toasts = overflow
    ? candidates.filter((toast) => toast !== overflow)
    : candidates;
  scheduleTimer(id, durationMs);
  notify();
  overflow?.onDismiss?.();
  return id;
}

export function dismissToast(id: string): void {
  clearTimer(id);
  const removed = toasts.find((toast) => toast.id === id);
  if (!removed) return;
  toasts = toasts.filter((toast) => toast.id !== id);
  notify();
  removed.onDismiss?.();
}

export function clearToasts(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  if (toasts.length === 0) return;
  const previous = toasts;
  toasts = [];
  notify();
  for (const removed of previous) removed.onDismiss?.();
}

type PauseReason = "hover" | "focus" | "manual";

export function pauseToastTimer(
  id: string,
  reason: PauseReason = "manual",
): void {
  const entry = timers.get(id);
  entry?.pausedBy.add(reason);
  if (!entry || entry.timer === undefined || entry.startedAt === null) return;
  clearTimeout(entry.timer);
  entry.timer = undefined;
  entry.remainingMs = Math.max(
    0,
    entry.remainingMs - (Date.now() - entry.startedAt),
  );
  entry.startedAt = null;
}

export function resumeToastTimer(
  id: string,
  reason: PauseReason = "manual",
): void {
  const entry = timers.get(id);
  if (!entry || !entry.pausedBy.delete(reason) || entry.pausedBy.size > 0)
    return;
  if (entry.remainingMs <= 0) {
    dismissToast(id);
    return;
  }
  entry.startedAt = Date.now();
  entry.timer = setTimeout(() => {
    dismissToast(id);
  }, entry.remainingMs);
}

export function getToastsSnapshot(): readonly ToastRecord[] {
  return toasts;
}

export function subscribeToToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(clearToasts);
}
