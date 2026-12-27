import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Delete02Icon,
  InformationCircleIcon,
  RefreshIcon,
  SentIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type { HerdrCoreScheduledSendItem } from "../types";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  computeRemainingSecondsFromIso,
  formatCountdownDuration,
} from "./session-health-helpers";
import {
  formatSafeUserError,
  isAbortError,
  restoreFocusIfUnclaimed,
} from "./wave-3a-capabilities";
import {
  formatShortClockTime,
  isUnsupportedEndpointError,
  toDatetimeLocalValue,
} from "./wave-3b-helpers";

const PRESET_MINUTES = [5, 15, 30] as const;

export interface ScheduledSendPopoverProps {
  readonly open: boolean;
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly initialDraft: string;
  readonly simple: boolean;
  readonly triggerEl?: HTMLElement | null;
  readonly onClose: () => void;
  readonly onQueueCountChange?: (count: number) => void;
  readonly onScheduled?: (item: HerdrCoreScheduledSendItem) => void;
}

function resolveItemStatusLabel(
  status: HerdrCoreScheduledSendItem["status"],
  t: ReturnType<typeof useT>,
): string {
  switch (status) {
    case "deferred_busy":
      return t(ux.scheduledSendStatusDeferredBusy);
    case "deferred_blocked":
      return t(ux.scheduledSendStatusDeferredBlocked);
    case "sent":
      return t(ux.scheduledSendStatusSent);
    default:
      return t(ux.scheduledSendStatusPending);
  }
}

/**
 * Terminal Scheduled Send popover (A3B.1, UX-SCOUT-09 disambiguated from
 * assistant `/automations`). Supports quick presets (+5m/+15m/+30m), custom
 * time, live tabular-nums countdowns, 1-click cancel, load-error save lock +
 * read-only Retry, controller-owned anti-deadlock locks, and focus restore.
 */
export function ScheduledSendPopover({
  open,
  client,
  address,
  initialDraft,
  simple,
  triggerEl = null,
  onClose,
  onQueueCountChange,
  onScheduled,
}: ScheduledSendPopoverProps) {
  const t = useT();
  const [items, setItems] = useState<readonly HerdrCoreScheduledSendItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const [messageText, setMessageText] = useState("");
  const [presetMinutes, setPresetMinutes] = useState<number | null>(5);
  const [customTimeValue, setCustomTimeValue] = useState(() =>
    toDatetimeLocalValue(new Date(Date.now() + 5 * 60_000)),
  );
  const [submitting, setSubmitting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [savedFeedback, setSavedFeedback] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const initialDraftRef = useRef(initialDraft);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    initialDraftRef.current = initialDraft;
    onCloseRef.current = onClose;
  });
  const hasLoadedRef = useRef(false);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadEpochRef = useRef(0);
  const writeAbortRef = useRef<AbortController | null>(null);
  const writeBusyRef = useRef(false);

  // Restore focus cleanly on close or conditional unmount.
  useEffect(() => {
    if (!open) return;
    const returnTarget =
      triggerEl ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    closeButtonRef.current?.focus();
    return () => {
      restoreFocusIfUnclaimed(returnTarget);
    };
  }, [open, triggerEl]);

  // Prefill message draft and default target time when opening or switching terminal.
  useEffect(() => {
    if (!open) return;
    setMessageText(initialDraftRef.current);
    setPresetMinutes(5);
    setCustomTimeValue(toDatetimeLocalValue(new Date(Date.now() + 5 * 60_000)));
    setMutationError(null);
    setSavedFeedback(null);
  }, [address, client.computerId, client.transportMode, open]);

  // Guarded Escape: closes ONLY this popover without dismissing outer terminal dialogs.
  useEffect(() => {
    if (!open || unsupported) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      const openOverlay = document.querySelector(
        '[role="menu"], [role="listbox"]',
      );
      if (openOverlay) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open, unsupported]);

  // Live 1s countdown ticker while popover is open with pending items.
  useEffect(() => {
    if (!open || items.length === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [items.length, open]);

  // Load scheduled sends for this terminal with AbortController + epoch isolation.
  useEffect(() => {
    loadEpochRef.current += 1;
    const epoch = loadEpochRef.current;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    hasLoadedRef.current = false;
    setLoadError(null);
    setUnsupported(false);

    if (!open) {
      writeAbortRef.current?.abort();
      writeAbortRef.current = null;
      writeBusyRef.current = false;
      setSubmitting(false);
      setCancellingId(null);
      setLoading(false);
      return;
    }

    if (typeof client.listScheduledSends !== "function") {
      setItems([]);
      setUnsupported(true);
      setLoading(false);
      onCloseRef.current();
      return;
    }

    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);

    void client
      .listScheduledSends({ address }, controller.signal)
      .then((res) => {
        if (loadEpochRef.current !== epoch || controller.signal.aborted) return;
        const nextItems = Array.isArray(res?.items)
          ? res.items.filter((it) => it.status !== "sent")
          : [];
        hasLoadedRef.current = true;
        setItems(nextItems);
      })
      .catch((error: unknown) => {
        if (
          loadEpochRef.current !== epoch ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        if (isUnsupportedEndpointError(error)) {
          hasLoadedRef.current = true;
          setUnsupported(true);
          setItems([]);
          onCloseRef.current();
          return;
        }
        setLoadError(
          formatSafeUserError(error, simple, t(ux.scheduledSendLoadError)),
        );
      })
      .finally(() => {
        if (loadAbortRef.current === controller) {
          loadAbortRef.current = null;
          setLoading(false);
        }
      });

    return () => {
      loadEpochRef.current += 1;
      controller.abort();
      writeAbortRef.current?.abort();
      writeAbortRef.current = null;
      writeBusyRef.current = false;
      setSubmitting(false);
      setCancellingId(null);
    };
  }, [
    address,
    client,
    client.computerId,
    client.transportMode,
    open,
    retryNonce,
    simple,
    t,
  ]);

  // Notify parent of queue count cleanly after commit (never inside a setState updater).
  useEffect(() => {
    if (!hasLoadedRef.current) return;
    onQueueCountChange?.(items.length);
  }, [items.length, onQueueCountChange]);

  const handleSelectPreset = useCallback((minutes: number) => {
    setPresetMinutes(minutes);
    setCustomTimeValue(
      toDatetimeLocalValue(new Date(Date.now() + minutes * 60_000)),
    );
    setSavedFeedback(null);
  }, []);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (loading || !hasLoadedRef.current) {
        return;
      }
      const trimmedText = messageText.trim();
      if (
        writeBusyRef.current ||
        Boolean(loadError) ||
        unsupported ||
        !trimmedText ||
        typeof client.putScheduledSend !== "function"
      ) {
        return;
      }

      let targetDate: Date;
      if (presetMinutes !== null) {
        targetDate = new Date(Date.now() + presetMinutes * 60_000);
      } else {
        const parsedMs = Date.parse(customTimeValue);
        targetDate = Number.isFinite(parsedMs)
          ? new Date(parsedMs)
          : new Date(Date.now() + 5 * 60_000);
      }

      const epoch = loadEpochRef.current;
      writeBusyRef.current = true;
      writeAbortRef.current?.abort();
      const controller = new AbortController();
      writeAbortRef.current = controller;
      setSubmitting(true);
      setMutationError(null);
      setSavedFeedback(null);

      try {
        const res = await client.putScheduledSend(
          {
            address,
            text: trimmedText,
            scheduled_for: targetDate.toISOString(),
          },
          controller.signal,
        );
        if (loadEpochRef.current !== epoch || controller.signal.aborted) return;
        const created = res.item;
        hasLoadedRef.current = true;
        setItems((prev) => {
          const withoutDup = prev.filter((item) => item.id !== created.id);
          return [...withoutDup, created].sort((a, b) =>
            a.scheduled_for.localeCompare(b.scheduled_for),
          );
        });
        setMessageText("");
        setSavedFeedback(
          t(ux.scheduledSendSavedFeedback, {
            time: formatShortClockTime(created.scheduled_for) || "--:--",
          }),
        );
        onScheduled?.(created);
      } catch (error: unknown) {
        if (isAbortError(error)) return;
        if (loadEpochRef.current === epoch) {
          if (isUnsupportedEndpointError(error)) {
            setUnsupported(true);
            onCloseRef.current();
            return;
          }
          setMutationError(
            formatSafeUserError(error, simple, t(ux.scheduledSendSaveError)),
          );
        }
      } finally {
        if (writeAbortRef.current === controller) {
          writeAbortRef.current = null;
          writeBusyRef.current = false;
          setSubmitting(false);
        }
      }
    },
    [
      address,
      client,
      customTimeValue,
      loadError,
      loading,
      messageText,
      onScheduled,
      presetMinutes,
      simple,
      t,
      unsupported,
    ],
  );

  const handleCancelItem = useCallback(
    async (item: HerdrCoreScheduledSendItem) => {
      if (
        writeBusyRef.current ||
        typeof client.deleteScheduledSend !== "function"
      ) {
        return;
      }
      const epoch = loadEpochRef.current;
      writeBusyRef.current = true;
      writeAbortRef.current?.abort();
      const controller = new AbortController();
      writeAbortRef.current = controller;
      setCancellingId(item.id);
      setMutationError(null);
      setSavedFeedback(null);

      try {
        await client.deleteScheduledSend({ id: item.id }, controller.signal);
        if (loadEpochRef.current !== epoch || controller.signal.aborted) return;
        hasLoadedRef.current = true;
        setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      } catch (error: unknown) {
        if (isAbortError(error)) return;
        if (loadEpochRef.current === epoch) {
          setMutationError(
            formatSafeUserError(error, simple, t(ux.scheduledSendDeleteError)),
          );
        }
      } finally {
        if (writeAbortRef.current === controller) {
          writeAbortRef.current = null;
          writeBusyRef.current = false;
          setCancellingId(null);
        }
      }
    },
    [client, simple, t],
  );

  if (!open || unsupported) return null;

  const formLocked = loading || submitting || Boolean(loadError);
  const canSubmit =
    !formLocked && !cancellingId && messageText.trim().length > 0;

  return (
    <div
      aria-label={t(ux.scheduledSendTitle)}
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-3 backdrop-blur-sm"
      data-testid="herdr-scheduled-send-popover"
      role="dialog"
    >
      <button
        aria-label={t(ux.scheduledSendClose)}
        className="fixed inset-0"
        data-voice-close=""
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />

      <div className="relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-lg">
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={Clock01Icon}
              size={16}
            />
            <h2 className="truncate text-sm font-semibold">
              {t(ux.scheduledSendTitle)}
            </h2>
          </div>
          <button
            aria-label={t(ux.scheduledSendClose)}
            className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-scheduled-send-close"
            data-voice-close=""
            onClick={onClose}
            ref={closeButtonRef}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </header>

        <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
          {/* Busy / approval safety guarantee */}
          <div
            className="flex items-start gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground"
            data-testid="herdr-scheduled-send-safety-notice"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={InformationCircleIcon}
              size={13}
            />
            <span className="leading-snug">
              {t(ux.scheduledSendSafetyNotice)}
            </span>
          </div>

          {loadError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
              data-testid="herdr-scheduled-send-load-error"
              role="alert"
            >
              <span className="min-w-0 flex-1 break-words">{loadError}</span>
              <Button
                data-testid="herdr-scheduled-send-retry"
                disabled={loading}
                onClick={() => setRetryNonce((n) => n + 1)}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={12} />
                <span>{t(commonMessages.retry)}</span>
              </Button>
            </div>
          ) : null}

          <form
            className="flex flex-col gap-2.5"
            onSubmit={(event) => void handleSubmit(event)}
          >
            <label className="flex flex-col gap-1">
              <span className="font-medium text-foreground">
                {t(ux.scheduledSendDraftLabel)}
              </span>
              <input
                aria-label={t(ux.scheduledSendDraftLabel)}
                className="h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="herdr-scheduled-send-input"
                disabled={formLocked}
                onChange={(event) => {
                  setMessageText(event.target.value);
                  setSavedFeedback(null);
                }}
                placeholder={t(ux.scheduledSendDraftPlaceholder)}
                type="text"
                value={messageText}
              />
            </label>

            <div className="flex flex-col gap-1.5">
              <span className="font-medium text-foreground">
                {t(ux.scheduledSendPresetLabel)}
              </span>
              <div
                aria-label={t(ux.scheduledSendPresetLabel)}
                className="flex flex-wrap items-center gap-1.5"
                role="group"
              >
                {PRESET_MINUTES.map((mins) => {
                  const active = presetMinutes === mins;
                  const label =
                    mins === 5
                      ? t(ux.scheduledSendPreset5m)
                      : mins === 15
                        ? t(ux.scheduledSendPreset15m)
                        : t(ux.scheduledSendPreset30m);
                  return (
                    <button
                      aria-pressed={active}
                      className={cn(
                        "rounded-lg border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "border-foreground/50 bg-muted text-foreground"
                          : "border-border bg-background text-muted-foreground hover:text-foreground",
                      )}
                      data-testid={`herdr-scheduled-send-preset-${mins}m`}
                      disabled={formLocked}
                      key={mins}
                      onClick={() => handleSelectPreset(mins)}
                      type="button"
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <label className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2">
              <span className="font-medium text-foreground">
                {t(ux.scheduledSendCustomTimeLabel)}
              </span>
              <input
                aria-label={t(ux.scheduledSendCustomTimeLabel)}
                className="h-7 rounded-lg border border-border bg-card px-2 font-mono text-xs text-foreground tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="herdr-scheduled-send-custom-time"
                disabled={formLocked}
                onChange={(event) => {
                  setPresetMinutes(null);
                  setCustomTimeValue(event.target.value);
                  setSavedFeedback(null);
                }}
                type="datetime-local"
                value={customTimeValue}
              />
            </label>

            <div className="flex items-center justify-end gap-2">
              <Button
                data-testid="herdr-scheduled-send-submit"
                data-voice-risk="never"
                disabled={!canSubmit}
                loading={submitting}
                size="compact"
                tone="primary"
                type="submit"
              >
                <Icon icon={SentIcon} size={12} />
                <span>
                  {submitting
                    ? t(ux.scheduledSendSubmittingAction)
                    : t(ux.scheduledSendSubmitAction)}
                </span>
              </Button>
            </div>
          </form>

          {mutationError ? (
            <p
              className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
              data-testid="herdr-scheduled-send-mutation-error"
              role="alert"
            >
              {mutationError}
            </p>
          ) : null}

          {savedFeedback ? (
            <p
              className="flex items-center gap-1.5 rounded-lg border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-3 py-2 text-xs text-[var(--app-status-success-text)] tabular-nums"
              data-testid="herdr-scheduled-send-saved"
              role="status"
            >
              <Icon icon={CheckmarkCircle02Icon} size={13} />
              <span>{savedFeedback}</span>
            </p>
          ) : null}

          {/* Pending queue */}
          <div className="flex flex-col gap-1.5 border-t border-border pt-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t(ux.scheduledSendQueueTitle)}
              </span>
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {items.length}
              </span>
            </div>

            {loading ? (
              <div className="flex h-24 items-center justify-center">
                <Spinner size={14} />
              </div>
            ) : items.length === 0 ? (
              <p
                className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground"
                data-testid="herdr-scheduled-send-empty"
              >
                {t(ux.scheduledSendQueueEmpty)}
              </p>
            ) : (
              <ul
                className="flex flex-col gap-1.5"
                data-testid="herdr-scheduled-send-list"
              >
                {items.map((item) => {
                  const remaining = computeRemainingSecondsFromIso(
                    item.scheduled_for,
                    nowMs,
                  );
                  const clock = formatShortClockTime(item.scheduled_for, nowMs);
                  const isCancelling = cancellingId === item.id;
                  return (
                    <li
                      className="flex items-start justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2"
                      data-testid={`herdr-scheduled-send-item-${item.id}`}
                      key={item.id}
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                          <span className="font-mono font-medium text-foreground">
                            {clock || "--:--"}
                          </span>
                          {remaining !== null && remaining > 0 ? (
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                              {formatCountdownDuration(remaining)}
                            </span>
                          ) : null}
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 text-[10px] font-medium",
                              item.status === "deferred_blocked" ||
                                item.status === "deferred_busy"
                                ? "bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                                : "bg-muted text-muted-foreground",
                            )}
                          >
                            {resolveItemStatusLabel(item.status, t)}
                          </span>
                        </div>
                        <p className="truncate text-xs text-foreground/90">
                          {item.text}
                        </p>
                      </div>
                      <Button
                        aria-label={t(ux.scheduledSendCancelTarget, {
                          preview: item.text.slice(0, 32),
                        })}
                        data-testid={`herdr-scheduled-send-cancel-${item.id}`}
                        data-voice-risk="never"
                        disabled={submitting || cancellingId !== null}
                        loading={isCancelling}
                        onClick={() => void handleCancelItem(item)}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={12} />
                        <span>{t(ux.scheduledSendCancelAction)}</span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button
            data-voice-close=""
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(ux.scheduledSendClose)}
          </Button>
        </footer>
      </div>
    </div>
  );
}
