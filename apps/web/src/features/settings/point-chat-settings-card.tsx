import { ArrowRight01Icon, SparklesIcon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useState } from "react";
import { Link, useInRouterContext, useParams } from "react-router";

import {
  desktopPointChat,
  isDesktopShell,
  type DesktopPointChatSettingsPatch,
  type DesktopPointChatSettingsState,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";
import {
  BARE_MODIFIER_KEYS,
  captureAcceleratorFromEvent,
  DEFAULT_POINT_CHAT_ACCELERATOR,
  formatPointChatAccelerator,
} from "./point-chat-settings-model";

export { DEFAULT_POINT_CHAT_ACCELERATOR };

/**
 * Slimmed Point & Chat summary row inside Settings › Shortcuts: keeps only the
 * enable toggle, global shortcut recorder, conflict/suspended notice, and a
 * direct link to the dedicated `/settings/point-chat` page.
 */
export function PointChatSettingsCard() {
  const t = useT();
  const inDesktop = isDesktopShell();
  const bridge = desktopPointChat();
  const inRouter = useInRouterContext();
  const params = useParams();

  const [settingsState, setSettingsState] =
    useState<DesktopPointChatSettingsState | null>(null);
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!inDesktop || !bridge) return;
    let active = true;
    void bridge
      .getSettings()
      .then((next) => {
        if (active) setSettingsState(next);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onSettingsChanged?.((next) => {
      if (active) setSettingsState(next);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [bridge, inDesktop]);

  const applyPatch = useCallback(
    async (patch: DesktopPointChatSettingsPatch) => {
      if (!bridge) return;
      setSaving(true);
      setError(null);
      try {
        const next = await bridge.updateSettings(patch);
        setSettingsState(next);
      } catch {
        setError(t(m.saveFailed));
      } finally {
        setSaving(false);
      }
    },
    [bridge, t],
  );

  useEffect(() => {
    if (!recording || !bridge) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setError(null);
        setRecording(false);
        return;
      }
      if (BARE_MODIFIER_KEYS.has(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const accelerator = captureAcceleratorFromEvent(event);
      if (!accelerator) {
        setError(t(m.shortcutRequiresModifier));
        return;
      }
      setRecording(false);
      void applyPatch({ shortcut: accelerator, enabled: true });
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [applyPatch, bridge, recording, t]);

  if (!inDesktop || !bridge || !settingsState) {
    return null;
  }

  const { settings, shortcutRegistered, shortcutError, coreModuleSuspended } =
    settingsState;
  const activeAccel = settings.shortcut || DEFAULT_POINT_CHAT_ACCELERATOR;
  const formattedAccel = formatPointChatAccelerator(activeAccel);
  const isCustomAccel =
    !settings.enabled || activeAccel !== DEFAULT_POINT_CHAT_ACCELERATOR;
  const hasShortcutConflict =
    settings.enabled &&
    !coreModuleSuspended &&
    (!shortcutRegistered || Boolean(shortcutError));
  const settingsHref = params.tenantId
    ? `/t/${params.tenantId}/settings/point-chat`
    : "../point-chat";

  return (
    <section
      aria-labelledby="point-chat-settings-heading"
      className="rounded-2xl border border-border/70 bg-card p-5 shadow-outline sm:p-6"
      data-testid="point-chat-settings-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Icon
              className="shrink-0 text-foreground"
              icon={SparklesIcon}
              size={16}
            />
            <h2
              className="text-sm font-medium text-foreground"
              id="point-chat-settings-heading"
            >
              {t(m.title)}
            </h2>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(m.description)}
          </p>
        </div>

        {inRouter ? (
          <Link
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            data-testid="point-chat-goto-settings-link"
            to={settingsHref}
          >
            <span>{t(m.openDedicatedSettings)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        ) : null}
      </div>

      {coreModuleSuspended ? (
        <p
          className="mt-3 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-foreground"
          role="alert"
        >
          {t(m.coreModuleSuspendedTitle)}
        </p>
      ) : null}

      <div className="mt-4 border-t border-border pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <button
              aria-checked={settings.enabled}
              aria-label={t(m.enableLabel)}
              className={cn(
                "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                settings.enabled
                  ? "border-primary bg-primary"
                  : "border-border bg-muted",
              )}
              disabled={saving}
              onClick={() => {
                setRecording(false);
                void applyPatch({ enabled: !settings.enabled });
              }}
              role="switch"
              type="button"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform",
                  settings.enabled ? "translate-x-4" : "translate-x-0.5",
                )}
              />
            </button>
            <span className="text-sm text-foreground">
              {t(m.shortcutLabel)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {settings.enabled ? (
              <kbd className="inline-flex items-center rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                {formattedAccel}
              </kbd>
            ) : (
              <span className="text-xs text-muted-foreground">
                {t(m.shortcutDisabled)}
              </span>
            )}
            <Button
              disabled={saving}
              onClick={() => {
                setError(null);
                setRecording((prev) => !prev);
              }}
              size="compact"
              tone="secondary"
            >
              {recording ? t(m.shortcutCancel) : t(m.shortcutChange)}
            </Button>
            {isCustomAccel ? (
              <Button
                data-voice-risk="confirm"
                disabled={saving}
                onClick={() => {
                  setRecording(false);
                  void applyPatch({
                    shortcut: DEFAULT_POINT_CHAT_ACCELERATOR,
                    enabled: true,
                  });
                }}
                size="compact"
                tone="ghost"
              >
                {t(m.shortcutReset)}
              </Button>
            ) : null}
          </div>
        </div>

        {recording ? (
          <p className="mt-2.5 text-xs text-muted-foreground" role="status">
            {t(m.shortcutRecordPrompt)}
          </p>
        ) : null}

        {hasShortcutConflict ? (
          <p
            className="mt-2.5 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-foreground"
            role="alert"
          >
            {shortcutError || t(m.shortcutConflict)}
          </p>
        ) : null}
      </div>

      {error ? (
        <p
          className="mt-3 break-words text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
