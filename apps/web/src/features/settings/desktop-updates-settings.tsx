import "@/app/library-surface.css";
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { invokeBridge, subscribeBridge } from "@/app/desktop-shell";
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

function normalizeUpdateSnapshot(
  raw: unknown,
): DesktopUpdateSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.kind !== "string" || !record.kind) return undefined;
  const scope =
    record.scope === "shell" ||
    record.scope === "backend" ||
    record.scope === "web"
      ? record.scope
      : undefined;
  const version =
    typeof record.version === "string" ? record.version : undefined;
  return {
    kind: record.kind,
    ...(version !== undefined ? { version } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

function readDesktopBridges(): {
  readonly settings: DesktopSettingsBridge | undefined;
  readonly update: DesktopUpdateBridge | undefined;
} {
  if (typeof window === "undefined") {
    return { settings: undefined, update: undefined };
  }
  try {
    const desktop = (window as DesktopBridgeWindow).lingerDesktop;
    const settings =
      desktop?.settings && typeof desktop.settings === "object"
        ? desktop.settings
        : undefined;
    const update =
      desktop?.update && typeof desktop.update === "object"
        ? desktop.update
        : undefined;
    return { settings, update };
  } catch {
    return { settings: undefined, update: undefined };
  }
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
  const settingsSeqRef = useRef(0);
  const updateSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const safeTimeMachineApi = useMemo<DesktopUpdateBridge | undefined>(() => {
    const api = bridges.update;
    if (!api || typeof api.getGuardReport !== "function") return undefined;
    return {
      getGuardReport: () => invokeBridge(() => api.getGuardReport!()),
      ...(typeof api.rollbackToPreviousVersion === "function"
        ? {
            rollbackToPreviousVersion: () =>
              invokeBridge(() => api.rollbackToPreviousVersion!()),
          }
        : {}),
      ...(typeof api.getChangelog === "function"
        ? { getChangelog: () => invokeBridge(() => api.getChangelog!()) }
        : {}),
      ...(typeof api.markChangelogSeen === "function"
        ? {
            markChangelogSeen: (version: string) =>
              invokeBridge(() => api.markChangelogSeen!(version)),
          }
        : {}),
    };
  }, [bridges.update]);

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
    const offSettings = subscribeBridge(() =>
      typeof settingsApi.onChange === "function"
        ? settingsApi.onChange((next) => {
            if (
              active &&
              next &&
              typeof next === "object" &&
              typeof next.autoInstallUpdatesWhenIdle === "boolean"
            ) {
              settingsSeqRef.current += 1;
              setAutoInstall(next.autoInstallUpdatesWhenIdle);
              setPrefFailed(false);
            }
          })
        : undefined,
    );
    const settingsFetchSeq = ++settingsSeqRef.current;
    void invokeBridge(() => settingsApi.get())
      .then((next) => {
        if (
          active &&
          settingsSeqRef.current === settingsFetchSeq &&
          next &&
          typeof next === "object" &&
          typeof next.autoInstallUpdatesWhenIdle === "boolean"
        ) {
          setAutoInstall(next.autoInstallUpdatesWhenIdle);
        }
      })
      .catch(() => undefined);

    const updateApi = bridges.update;
    const offUpdate = subscribeBridge(() =>
      typeof updateApi?.onState === "function"
        ? updateApi.onState((next) => {
            if (!active) return;
            const normalized = normalizeUpdateSnapshot(next);
            if (!normalized) return;
            updateSeqRef.current += 1;
            setUpdateState(normalized);
            setActionFailed(false);
          })
        : undefined,
    );
    if (typeof updateApi?.getState === "function") {
      const updateFetchSeq = ++updateSeqRef.current;
      void invokeBridge(() => updateApi.getState!())
        .then((next) => {
          if (!active || updateSeqRef.current !== updateFetchSeq) return;
          const normalized = normalizeUpdateSnapshot(next);
          if (normalized) setUpdateState(normalized);
        })
        .catch(() => undefined);
    }

    return () => {
      active = false;
      mountedRef.current = false;
      settingsSeqRef.current += 1;
      updateSeqRef.current += 1;
      offSettings();
      offUpdate();
    };
  }, [bridges]);

  if (
    autoInstall === undefined ||
    typeof bridges.settings?.set !== "function"
  ) {
    return null;
  }

  const toggle = (next: boolean) => {
    const settingsApi = bridges.settings;
    if (!settingsApi || savingInFlightRef.current) return;
    savingInFlightRef.current = true;
    setPrefFailed(false);
    setSaving(true);
    void invokeBridge(() =>
      settingsApi.set({ autoInstallUpdatesWhenIdle: next }),
    )
      .then((updated) => {
        if (!mountedRef.current) return;
        settingsSeqRef.current += 1;
        if (
          updated &&
          typeof updated === "object" &&
          typeof updated.autoInstallUpdatesWhenIdle === "boolean"
        ) {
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

  const runUpdateAction = (invoke: () => Promise<void>) => {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setActionFailed(false);
    setActing(true);
    void invokeBridge(invoke)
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
                  onClick={() =>
                    runUpdateAction(() => bridges.update!.installNow!())
                  }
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
                  onClick={() =>
                    runUpdateAction(() => bridges.update!.cancelWait!())
                  }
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
      {safeTimeMachineApi ? (
        <Suspense fallback={null}>
          <LazyDesktopUpdateTimeMachinePanel
            updateApi={safeTimeMachineApi}
            updateStateKind={updateState?.kind}
          />
        </Suspense>
      ) : null}
    </section>
  );
}
