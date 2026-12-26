import {
  BellOffIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
  Moon02Icon,
  PinIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type { HerdrCoreSleepSettings } from "../types";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  formatSafeUserError,
  isAbortError,
  restoreFocusIfUnclaimed,
} from "./wave-3a-capabilities";

const DEFAULT_SLEEP_SETTINGS: HerdrCoreSleepSettings = {
  auto_sleep_enabled: false,
  pty_emergency_archive_enabled: false,
  idle_timeout_seconds: 1_800,
  rest_shell_timeout_seconds: 3_600,
};

/**
 * Static understated badge shown on sleeping terminal panes.
 * Strictly zero pulsing/breathing animations.
 */
export const SleepingPaneBadge = memo(function SleepingPaneBadge() {
  const t = useT();
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
      data-testid="herdr-sleeping-badge"
    >
      <Icon className="shrink-0" icon={Moon02Icon} size={10} />
      <span className="truncate">{t(ux.paneSleepingBadge)}</span>
    </span>
  );
});

/**
 * Static understated pin & mute badges for sidebar rows / headers.
 */
export const PaneMutePinBadges = memo(function PaneMutePinBadges({
  pinned,
  muted,
}: {
  readonly pinned?: boolean;
  readonly muted?: boolean;
}) {
  const t = useT();
  if (!pinned && !muted) return null;
  return (
    <>
      {pinned ? (
        <span
          aria-label={t(ux.panePinnedBadge)}
          className="inline-flex shrink-0 items-center text-foreground"
          data-testid="herdr-pinned-indicator"
          title={t(ux.panePinnedBadge)}
        >
          <Icon icon={PinIcon} size={11} />
        </span>
      ) : null}
      {muted ? (
        <span
          aria-label={t(ux.paneMutedBadge)}
          className="inline-flex shrink-0 items-center text-muted-foreground"
          data-testid="herdr-muted-indicator"
          title={t(ux.paneMutedBadge)}
        >
          <Icon icon={BellOffIcon} size={11} />
        </span>
      ) : null}
    </>
  );
});

export interface SleepSettingsPanelProps {
  readonly open: boolean;
  readonly client: HerdrCoreClient;
  readonly simple: boolean;
  readonly triggerEl?: HTMLElement | null;
  readonly onClose: () => void;
}

/**
 * Optional terminal sleep settings panel (gated on `herdr_core_sleep_v1`).
 * Hard requirement: both automatic switches default strictly to `false` and
 * display an explicit off-by-default notice.
 */
export function SleepSettingsPanel({
  open,
  client,
  simple,
  triggerEl = null,
  onClose,
}: SleepSettingsPanelProps) {
  const t = useT();
  const [settings, setSettings] = useState<HerdrCoreSleepSettings>(
    DEFAULT_SLEEP_SETTINGS,
  );
  const [idleMinutesInput, setIdleMinutesInput] = useState("30");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadRetryNonce, setLoadRetryNonce] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadEpochRef = useRef(0);
  const saveAbortRef = useRef<AbortController | null>(null);
  const saveBusyRef = useRef(false);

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

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open]);

  useEffect(() => {
    loadEpochRef.current += 1;
    const epoch = loadEpochRef.current;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    setLoadError(null);
    setSaveError(null);
    setSavedNotice(false);

    if (!open) {
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
      saveBusyRef.current = false;
      setSaving(false);
      setLoading(false);
      return;
    }

    if (typeof client.getSleepSettings !== "function") {
      setSettings(DEFAULT_SLEEP_SETTINGS);
      setIdleMinutesInput(
        String(Math.round(DEFAULT_SLEEP_SETTINGS.idle_timeout_seconds / 60)),
      );
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);

    void client
      .getSleepSettings(controller.signal)
      .then((res) => {
        if (loadEpochRef.current !== epoch || controller.signal.aborted) return;
        const normalized: HerdrCoreSleepSettings = {
          auto_sleep_enabled: Boolean(res?.auto_sleep_enabled),
          pty_emergency_archive_enabled: Boolean(
            res?.pty_emergency_archive_enabled,
          ),
          idle_timeout_seconds:
            typeof res?.idle_timeout_seconds === "number" &&
            Number.isFinite(res.idle_timeout_seconds)
              ? Math.max(
                  60,
                  Math.min(86_400, Math.floor(res.idle_timeout_seconds)),
                )
              : DEFAULT_SLEEP_SETTINGS.idle_timeout_seconds,
          rest_shell_timeout_seconds:
            typeof res?.rest_shell_timeout_seconds === "number" &&
            Number.isFinite(res.rest_shell_timeout_seconds)
              ? Math.max(
                  60,
                  Math.min(86_400, Math.floor(res.rest_shell_timeout_seconds)),
                )
              : DEFAULT_SLEEP_SETTINGS.rest_shell_timeout_seconds,
        };
        setSettings(normalized);
        setIdleMinutesInput(
          String(Math.max(1, Math.round(normalized.idle_timeout_seconds / 60))),
        );
      })
      .catch((error: unknown) => {
        if (
          loadEpochRef.current !== epoch ||
          controller.signal.aborted ||
          isAbortError(error)
        ) {
          return;
        }
        setLoadError(
          formatSafeUserError(error, simple, t(ux.sleepSettingsLoadError)),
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
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
      saveBusyRef.current = false;
      setSaving(false);
    };
  }, [
    client,
    client.computerId,
    client.transportMode,
    loadRetryNonce,
    open,
    simple,
    t,
  ]);

  const handleSave = useCallback(async () => {
    if (
      saveBusyRef.current ||
      Boolean(loadError) ||
      typeof client.updateSleepSettings !== "function"
    ) {
      return;
    }
    const epoch = loadEpochRef.current;
    saveBusyRef.current = true;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    setSaving(true);
    setSaveError(null);
    setSavedNotice(false);

    const parsedMinutes = Number.parseInt(idleMinutesInput, 10);
    const clampedMinutes = Number.isFinite(parsedMinutes)
      ? Math.max(1, Math.min(1440, parsedMinutes))
      : Math.max(1, Math.round(settings.idle_timeout_seconds / 60));

    try {
      const updated = await client.updateSleepSettings(
        {
          auto_sleep_enabled: settings.auto_sleep_enabled,
          pty_emergency_archive_enabled: settings.pty_emergency_archive_enabled,
          idle_timeout_seconds: clampedMinutes * 60,
        },
        controller.signal,
      );
      if (loadEpochRef.current !== epoch || controller.signal.aborted) return;
      setSettings(updated);
      setIdleMinutesInput(
        String(Math.max(1, Math.round(updated.idle_timeout_seconds / 60))),
      );
      setSavedNotice(true);
    } catch (error: unknown) {
      if (isAbortError(error)) return;
      if (loadEpochRef.current === epoch) {
        setSaveError(
          formatSafeUserError(error, simple, t(ux.sleepSettingsSaveError)),
        );
      }
    } finally {
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null;
        saveBusyRef.current = false;
        setSaving(false);
      }
    }
  }, [client, idleMinutesInput, loadError, settings, simple, t]);

  if (!open) return null;

  return (
    <div
      aria-label={t(ux.sleepSettingsTitle)}
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-3 backdrop-blur-sm"
      data-testid="herdr-sleep-settings-panel"
      role="dialog"
    >
      <button
        aria-label={t(ux.sleepSettingsClose)}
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
              icon={Moon02Icon}
              size={16}
            />
            <h2 className="truncate text-sm font-semibold">
              {t(ux.sleepSettingsTitle)}
            </h2>
          </div>
          <button
            aria-label={t(ux.sleepSettingsClose)}
            className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-sleep-settings-close"
            data-voice-close=""
            onClick={onClose}
            ref={closeButtonRef}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </header>

        <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
          {/* Explicit off-by-default owner notice */}
          <div
            className="flex items-start gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground"
            data-testid="herdr-sleep-off-by-default-notice"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={InformationCircleIcon}
              size={13}
            />
            <span>{t(ux.sleepSettingsOffByDefaultNotice)}</span>
          </div>

          {loading ? (
            <div className="flex h-24 items-center justify-center">
              <Spinner size={14} />
            </div>
          ) : (
            <>
              {loadError ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
                  data-testid="herdr-sleep-load-error"
                  role="alert"
                >
                  <span className="min-w-0 flex-1">{loadError}</span>
                  <Button
                    data-testid="herdr-sleep-load-retry"
                    disabled={loading}
                    onClick={() => setLoadRetryNonce((n) => n + 1)}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={RefreshIcon} size={12} />
                    <span>{t(commonMessages.retry)}</span>
                  </Button>
                </div>
              ) : null}

              {/* Auto-sleep switch */}
              <div className="flex items-start justify-between gap-3 rounded-xl border border-border bg-background p-3">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium text-foreground">
                    {t(ux.sleepSettingsAutoSleepLabel)}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {t(
                      simple
                        ? ux.sleepSettingsAutoSleepHintSimple
                        : ux.sleepSettingsAutoSleepHintExpert,
                    )}
                  </span>
                </div>
                <button
                  aria-checked={settings.auto_sleep_enabled}
                  aria-label={t(ux.sleepSettingsAutoSleepLabel)}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    settings.auto_sleep_enabled
                      ? "border-foreground bg-foreground"
                      : "border-border bg-muted",
                  )}
                  data-testid="herdr-sleep-auto-toggle"
                  data-voice-risk="never"
                  onClick={() => {
                    setSavedNotice(false);
                    setSettings((prev) => ({
                      ...prev,
                      auto_sleep_enabled: !prev.auto_sleep_enabled,
                    }));
                  }}
                  role="switch"
                  type="button"
                >
                  <span
                    className={cn(
                      "inline-block size-3.5 rounded-full bg-background transition-transform",
                      settings.auto_sleep_enabled
                        ? "translate-x-4"
                        : "translate-x-0.5",
                    )}
                  />
                </button>
              </div>

              {/* Idle timeout minutes */}
              <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background px-3 py-2.5">
                <span className="font-medium text-foreground">
                  {t(ux.sleepSettingsIdleMinutesLabel)}
                </span>
                <input
                  aria-label={t(ux.sleepSettingsIdleMinutesLabel)}
                  className="h-7 w-20 rounded-lg border border-border bg-card px-2 text-right font-mono text-xs text-foreground tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="herdr-sleep-idle-minutes"
                  max={1440}
                  min={1}
                  onChange={(event) => {
                    setSavedNotice(false);
                    setIdleMinutesInput(event.target.value);
                  }}
                  type="number"
                  value={idleMinutesInput}
                />
              </label>

              {/* Emergency archive switch */}
              <div className="flex items-start justify-between gap-3 rounded-xl border border-border bg-background p-3">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium text-foreground">
                    {t(
                      simple
                        ? ux.sleepSettingsEmergencyLabelSimple
                        : ux.sleepSettingsEmergencyLabelExpert,
                    )}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {t(
                      simple
                        ? ux.sleepSettingsEmergencyHintSimple
                        : ux.sleepSettingsEmergencyHintExpert,
                    )}
                  </span>
                </div>
                <button
                  aria-checked={settings.pty_emergency_archive_enabled}
                  aria-label={t(
                    simple
                      ? ux.sleepSettingsEmergencyLabelSimple
                      : ux.sleepSettingsEmergencyLabelExpert,
                  )}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    settings.pty_emergency_archive_enabled
                      ? "border-foreground bg-foreground"
                      : "border-border bg-muted",
                  )}
                  data-testid="herdr-sleep-emergency-toggle"
                  data-voice-risk="never"
                  onClick={() => {
                    setSavedNotice(false);
                    setSettings((prev) => ({
                      ...prev,
                      pty_emergency_archive_enabled:
                        !prev.pty_emergency_archive_enabled,
                    }));
                  }}
                  role="switch"
                  type="button"
                >
                  <span
                    className={cn(
                      "inline-block size-3.5 rounded-full bg-background transition-transform",
                      settings.pty_emergency_archive_enabled
                        ? "translate-x-4"
                        : "translate-x-0.5",
                    )}
                  />
                </button>
              </div>
            </>
          )}

          {saveError ? (
            <p
              className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
              data-testid="herdr-sleep-save-error"
              role="alert"
            >
              {saveError}
            </p>
          ) : null}

          {savedNotice ? (
            <p
              className="flex items-center gap-1.5 rounded-lg border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-3 py-2 text-xs text-[var(--app-status-success-text)]"
              data-testid="herdr-sleep-saved-notice"
              role="status"
            >
              <Icon icon={CheckmarkCircle02Icon} size={13} />
              <span>{t(ux.sleepSettingsSavedFeedback)}</span>
            </p>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button
            data-voice-close=""
            disabled={saving}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(ux.sleepSettingsClose)}
          </Button>
          <Button
            data-testid="herdr-sleep-save-btn"
            data-voice-risk="never"
            disabled={loading || saving || Boolean(loadError)}
            loading={saving}
            onClick={() => void handleSave()}
            size="compact"
            tone="primary"
            type="button"
          >
            {saving
              ? t(ux.sleepSettingsSavingAction)
              : t(ux.sleepSettingsSaveAction)}
          </Button>
        </footer>
      </div>
    </div>
  );
}
