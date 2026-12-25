// Floating Watch PiP triggers and preference switches for Open Kitchen Web UI
// (Alma A9 Phase 1). Gracefully renders nothing in pure web browsers or older
// desktop builds that do not expose `window.lingerDesktop.watchPip`.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import "@/app/library-surface.css";
import { ArrowUpRight01Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  OpenKitchenWindow,
  WatchPipBridgeApi,
  WatchPipDesktopState,
  WatchPipPreferencesPatch,
} from "../open-kitchen-types";
import { watchPipWebMessages as m } from "./watch-pip-lingerx.messages";

export function getWatchPipBridge(): WatchPipBridgeApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as OpenKitchenWindow).lingerDesktop?.watchPip;
}

export function useWatchPipState(): {
  readonly bridge: WatchPipBridgeApi | undefined;
  readonly state: WatchPipDesktopState | null;
  readonly updatePreferences: (
    patch: WatchPipPreferencesPatch,
  ) => Promise<boolean>;
  readonly resetPosition: () => Promise<boolean>;
  readonly saving: boolean;
  readonly error: boolean;
} {
  const [bridge] = useState<WatchPipBridgeApi | undefined>(getWatchPipBridge);
  const [state, setState] = useState<WatchPipDesktopState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const revisionRef = useRef(0);

  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    let pushed = false;

    void bridge
      .getState()
      .then((initial) => {
        if (!mounted || pushed || !initial) return;
        setState(initial);
      })
      .catch(() => undefined);

    const off =
      typeof bridge.onState === "function"
        ? bridge.onState((next) => {
            if (!mounted || !next) return;
            pushed = true;
            revisionRef.current += 1;
            setState(next);
            setError(false);
          })
        : undefined;

    return () => {
      mounted = false;
      off?.();
    };
  }, [bridge]);

  const updatePreferences = useCallback(
    async (patch: WatchPipPreferencesPatch): Promise<boolean> => {
      if (!bridge) return false;
      setSaving(true);
      setError(false);
      const before = revisionRef.current;
      try {
        const next = await bridge.updatePreferences(patch);
        if (revisionRef.current === before && next) {
          setState(next);
        }
        return true;
      } catch {
        setError(true);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [bridge],
  );

  const resetPosition = useCallback(async (): Promise<boolean> => {
    if (!bridge) return false;
    setSaving(true);
    setError(false);
    const before = revisionRef.current;
    try {
      const next = await bridge.resetPosition();
      if (revisionRef.current === before && next) {
        setState(next);
      }
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      setSaving(false);
    }
  }, [bridge]);

  return {
    bridge,
    state,
    updatePreferences,
    resetPosition,
    saving,
    error,
  };
}

/**
 * Compact toolbar button that pops an active Open Kitchen browser session into
 * the desktop floating Watch PiP window. Renders nothing when `watchPip` bridge
 * is absent (plain Web browsers or older desktop clients).
 */
export function WatchPipPopOutButton({
  className,
  mode = "popout",
  onAfterOpen,
  sessionId,
}: {
  readonly className?: string;
  readonly mode?: "popout" | "minimize";
  readonly onAfterOpen?: () => void;
  readonly sessionId: string;
}) {
  const t = useT();
  const bridge = getWatchPipBridge();
  const [opening, setOpening] = useState(false);

  if (!bridge) return null;

  const isMinimize = mode === "minimize";
  const label = isMinimize ? t(m.minimizeToPipButton) : t(m.popOutButton);
  const ariaLabel = isMinimize ? t(m.minimizeToPipAria) : t(m.popOutAria);

  async function handleClick() {
    if (!bridge || opening) return;
    setOpening(true);
    try {
      const result = await bridge.open(sessionId);
      if (result?.ok) {
        onAfterOpen?.();
      }
    } catch {
      // Non-fatal: inline viewport remains visible.
    } finally {
      setOpening(false);
    }
  }

  return (
    <button
      aria-label={ariaLabel}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card font-medium text-foreground shadow-xs transition-colors hover:bg-app-surface-soft focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-60 motion-reduce:transition-none",
        isMinimize ? "h-8 px-2.5 text-xs" : "h-6 px-2 text-2xs",
        className,
      )}
      data-testid={
        isMinimize ? "open-kitchen-minimize-to-pip" : "open-kitchen-popout-pip"
      }
      disabled={opening}
      onClick={() => void handleClick()}
      type="button"
    >
      <Icon icon={ArrowUpRight01Icon} size={isMinimize ? 13 : 11} />
      <span>{label}</span>
    </button>
  );
}

/**
 * Plain-language Watch PiP preferences panel mounted inside
 * `OpenKitchenSessionsSection` (isolated from `settings-page.tsx`).
 */
export function WatchPipPreferencesCard({
  className,
}: {
  readonly className?: string;
}) {
  const t = useT();
  const { bridge, state, updatePreferences, resetPosition, saving, error } =
    useWatchPipState();
  const [resetNotice, setResetNotice] = useState(false);

  if (!bridge || !state || !state.supported) return null;

  const prefs = state.preferences;

  async function handleReset() {
    const ok = await resetPosition();
    if (ok) {
      setResetNotice(true);
    }
  }

  return (
    <div
      className={cn(
        "mt-4 rounded-xl border border-border bg-app-surface-soft/35 p-3.5",
        className,
      )}
      data-testid="watch-pip-preferences-card"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <h4 className="text-xs font-semibold text-foreground">
            {t(m.settingsHeading)}
          </h4>
          <p className="mt-0.5 text-xs leading-5 text-app-muted">
            {t(m.settingsSubtitle)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            data-testid="watch-pip-reset-position"
            data-voice-risk="confirm"
            disabled={saving}
            onClick={() => void handleReset()}
            size="compact"
            tone="ghost"
          >
            <Icon icon={RefreshIcon} size={12} />
            <span>
              {resetNotice ? t(m.resetPositionDone) : t(m.resetPositionButton)}
            </span>
          </Button>
        </div>
      </div>

      <div className="mt-3 divide-y divide-border rounded-lg border border-border bg-card">
        <WatchPipToggleRow
          checked={prefs.autoShow}
          description={t(m.autoShowDescription)}
          disabled={saving}
          label={t(m.autoShowLabel)}
          onChange={(checked) => {
            setResetNotice(false);
            void updatePreferences({ autoShow: checked });
          }}
          testId="watch-pip-toggle-auto-show"
        />
        <WatchPipToggleRow
          checked={prefs.alwaysOnTop}
          description={t(m.alwaysOnTopDescription)}
          disabled={saving}
          label={t(m.alwaysOnTopLabel)}
          onChange={(checked) => {
            setResetNotice(false);
            void updatePreferences({ alwaysOnTop: checked });
          }}
          testId="watch-pip-toggle-always-on-top"
        />
        <WatchPipToggleRow
          checked={prefs.hideInFullscreen}
          description={t(m.hideInFullscreenDescription)}
          disabled={saving}
          label={t(m.hideInFullscreenLabel)}
          onChange={(checked) => {
            setResetNotice(false);
            void updatePreferences({ hideInFullscreen: checked });
          }}
          testId="watch-pip-toggle-hide-fullscreen"
        />
        <WatchPipToggleRow
          checked={prefs.contentProtection}
          description={t(m.contentProtectionDescription)}
          disabled={saving}
          label={t(m.contentProtectionLabel)}
          onChange={(checked) => {
            setResetNotice(false);
            void updatePreferences({ contentProtection: checked });
          }}
          testId="watch-pip-toggle-content-protection"
        />
      </div>

      {error ? (
        <p className="mt-2 text-xs text-app-danger" role="alert">
          {t(m.saveFailed)}
        </p>
      ) : null}
    </div>
  );
}

function WatchPipToggleRow({
  checked,
  description,
  disabled,
  label,
  onChange,
  testId,
}: {
  readonly checked: boolean;
  readonly description: string;
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
  readonly testId: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium text-foreground">{label}</p>
        <p className="mt-0.5 text-2xs leading-4 text-app-muted">
          {description}
        </p>
      </div>
      <input
        aria-label={label}
        checked={checked}
        className="agent-connector-switch shrink-0"
        data-testid={testId}
        data-voice-risk="never"
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        role="switch"
        type="checkbox"
      />
    </div>
  );
}
