import "@/app/library-surface.css";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type {
  DesktopChangelogFeed,
  DesktopRollbackResult,
  DesktopUpdateGuardReport,
} from "@/features/auth/desktop-update";
import { desktopUpdateMessages } from "@/features/desktop-update/desktop-update.messages";
import { useT } from "@/i18n/use-translation";

import { desktopUpdatesSettingsMessages as m } from "./desktop-updates-settings.messages";

const LazyDesktopUpdateTimeMachinePanel = lazy(() =>
  import("./desktop-update-time-machine-panel").then((mod) => ({
    default: mod.DesktopUpdateTimeMachinePanel,
  })),
);

interface DesktopSettingsSnapshot {
  readonly autoInstallUpdatesWhenIdle?: boolean;
}

interface DesktopSettingsBridge {
  get(): Promise<DesktopSettingsSnapshot>;
  set(patch: {
    autoInstallUpdatesWhenIdle: boolean;
  }): Promise<DesktopSettingsSnapshot>;
  onChange?(callback: (settings: DesktopSettingsSnapshot) => void): () => void;
}

interface DesktopUpdateSnapshot {
  readonly kind: string;
  readonly version?: string;
  readonly scope?: "shell" | "backend" | "web";
}

interface DesktopUpdateBridge {
  getState?(): Promise<DesktopUpdateSnapshot>;
  onState?(callback: (state: DesktopUpdateSnapshot) => void): () => void;
  installNow?(): Promise<void>;
  cancelWait?(): Promise<void>;
  getGuardReport?(): Promise<DesktopUpdateGuardReport>;
  rollbackToPreviousVersion?(): Promise<DesktopRollbackResult>;
  getChangelog?(): Promise<DesktopChangelogFeed | null>;
  markChangelogSeen?(version: string): Promise<unknown>;
}

interface DesktopBridgeWindow {
  readonly lingerDesktop?: {
    readonly settings?: DesktopSettingsBridge;
    readonly update?: DesktopUpdateBridge;
  };
}

function readDesktopBridges(): {
  readonly settings: DesktopSettingsBridge | undefined;
  readonly update: DesktopUpdateBridge | undefined;
} {
  if (typeof window === "undefined") {
    return { settings: undefined, update: undefined };
  }
  const desktop = (window as DesktopBridgeWindow).lingerDesktop;
  return {
    settings: desktop?.settings,
    update: desktop?.update,
  };
}

/**
 * Exposes the desktop shell's idle auto-update toggle inside Settings › Account
 * and shows live waiting status when a verified update is queued for idle.
 * Renders nothing in plain browsers or older desktop builds without the field.
 */
export function DesktopUpdatesSettings() {
  const t = useT();
  const headingId = useId();
  const [bridges] = useState(readDesktopBridges);
  const [autoInstall, setAutoInstall] = useState<boolean>();
  const [updateState, setUpdateState] = useState<DesktopUpdateSnapshot>();
  const [saving, setSaving] = useState(false);
  const [acting, setActing] = useState(false);
  const [prefFailed, setPrefFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const savingInFlightRef = useRef(false);
  const actionInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const settingsApi = bridges.settings;
    if (
      typeof settingsApi?.get !== "function" ||
      typeof settingsApi.set !== "function"
    ) {
      return;
    }
    let active = true;
    let receivedSettings = false;
    void settingsApi
      .get()
      .then((next) => {
        if (
          active &&
          !receivedSettings &&
          typeof next?.autoInstallUpdatesWhenIdle === "boolean"
        ) {
          setAutoInstall(next.autoInstallUpdatesWhenIdle);
        }
      })
      .catch(() => undefined);
    const offSettings =
      typeof settingsApi.onChange === "function"
        ? settingsApi.onChange((next) => {
            if (typeof next?.autoInstallUpdatesWhenIdle === "boolean") {
              receivedSettings = true;
              setAutoInstall(next.autoInstallUpdatesWhenIdle);
              setPrefFailed(false);
            }
          })
        : undefined;

    const updateApi = bridges.update;
    let receivedUpdate = false;
    if (typeof updateApi?.getState === "function") {
      void updateApi
        .getState()
        .then((next) => {
          if (active && !receivedUpdate && next) {
            setUpdateState(next);
          }
        })
        .catch(() => undefined);
    }
    const offUpdate =
      typeof updateApi?.onState === "function"
        ? updateApi.onState((next) => {
            receivedUpdate = true;
            setUpdateState(next);
            setActionFailed(false);
          })
        : undefined;

    return () => {
      active = false;
      mountedRef.current = false;
      offSettings?.();
      offUpdate?.();
    };
  }, [bridges]);

  if (
    autoInstall === undefined ||
    typeof bridges.settings?.set !== "function"
  ) {
    return null;
  }

  const toggle = (next: boolean) => {
    if (savingInFlightRef.current) return;
    savingInFlightRef.current = true;
    setPrefFailed(false);
    setSaving(true);
    bridges.settings
      ?.set({ autoInstallUpdatesWhenIdle: next })
      .then((updated) => {
        if (!mountedRef.current) return;
        if (typeof updated?.autoInstallUpdatesWhenIdle === "boolean") {
          setAutoInstall(updated.autoInstallUpdatesWhenIdle);
        } else {
          setAutoInstall(next);
        }
      })
      .catch(() => {
        if (mountedRef.current) setPrefFailed(true);
      })
      .finally(() => {
        savingInFlightRef.current = false;
        if (mountedRef.current) setSaving(false);
      });
  };

  const runUpdateAction = (action: (() => Promise<void>) | undefined) => {
    if (!action || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setActionFailed(false);
    setActing(true);
    void action()
      .catch(() => {
        if (mountedRef.current) setActionFailed(true);
      })
      .finally(() => {
        actionInFlightRef.current = false;
        if (mountedRef.current) setActing(false);
      });
  };

  const isWaiting = updateState?.kind === "waiting";
  const isServiceUpdate =
    updateState?.scope === "web" || updateState?.scope === "backend";

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline"
    >
      <h2 className="text-sm font-medium text-app-ink" id={headingId}>
        {t(m.title)}
      </h2>
      <label className="mt-3 flex min-h-12 w-full cursor-pointer items-center justify-between gap-4">
        <span className="min-w-0 flex-1 text-left">
          <span className="block text-sm font-medium text-foreground">
            {t(m.autoInstallLabel)}
          </span>
          <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
            {t(m.autoInstallHint)}
          </span>
        </span>
        <input
          aria-label={t(m.autoInstallLabel)}
          checked={autoInstall}
          className="agent-connector-switch"
          disabled={saving}
          onChange={(event) => toggle(event.target.checked)}
          role="switch"
          type="checkbox"
        />
      </label>
      {isWaiting ? (
        <div
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-4 py-3"
          role="status"
        >
          <p className="text-xs text-foreground">
            {isServiceUpdate
              ? t(m.waitingForIdleServices)
              : t(m.waitingForIdle, { version: updateState.version ?? "" })}
          </p>
          {typeof bridges.update?.installNow === "function" ||
          typeof bridges.update?.cancelWait === "function" ? (
            <div className="flex flex-wrap items-center gap-2">
              {typeof bridges.update?.installNow === "function" ? (
                <Button
                  data-voice-risk="never"
                  disabled={acting}
                  onClick={() => runUpdateAction(bridges.update?.installNow)}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.updateNow)}
                </Button>
              ) : null}
              {typeof bridges.update?.cancelWait === "function" ? (
                <Button
                  data-voice-risk="never"
                  disabled={acting}
                  onClick={() => runUpdateAction(bridges.update?.cancelWait)}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.cancelWaiting)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {prefFailed ? (
        <p
          className="mt-3 text-xs text-(--app-status-danger-text)"
          data-testid="desktop-updates-pref-error"
          role="alert"
        >
          {t(m.autoInstallFailed)}
        </p>
      ) : null}
      {actionFailed ? (
        <p
          className="mt-3 text-xs text-(--app-status-danger-text)"
          data-testid="desktop-updates-action-error"
          role="alert"
        >
          {t(desktopUpdateMessages.actionFailed)}
        </p>
      ) : null}
      {typeof bridges.update?.getGuardReport === "function" ? (
        <Suspense fallback={null}>
          <LazyDesktopUpdateTimeMachinePanel
            updateApi={bridges.update}
            updateStateKind={updateState?.kind}
          />
        </Suspense>
      ) : null}
    </section>
  );
}
