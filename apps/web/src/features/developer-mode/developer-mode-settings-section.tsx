import {
  Bug01Icon,
  Copy01Icon,
  InformationCircleIcon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import {
  invokeBridge,
  type DesktopCdpRuntimeStatus,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { Hint } from "@/features/local-computer/computer-hint";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { useOptionalDeveloperMode } from "./developer-mode-context";
import { developerModeMessages as m } from "./developer-mode.messages";
import {
  MAX_CDP_PORT,
  MIN_CDP_PORT,
  isValidCdpPort,
  shouldShowDeveloperModeSection,
  useDeveloperModeStore,
} from "./developer-mode-store";

const SAFE_INACTIVE_CDP_RUNTIME: DesktopCdpRuntimeStatus = {
  active: false,
  host: "127.0.0.1",
  source: "disabled",
  bindState: "inactive",
};

interface DesktopAboutRestartBridge {
  restartApp?(): Promise<boolean | void>;
}

function getDesktopRestartApp(): (() => Promise<boolean | void>) | undefined {
  if (typeof window === "undefined") return undefined;
  const about = (
    window as { lingerDesktop?: { about?: DesktopAboutRestartBridge } }
  ).lingerDesktop?.about;
  return typeof about?.restartApp === "function"
    ? () => about.restartApp!()
    : undefined;
}

export function DeveloperModeSettingsSection() {
  const t = useT();
  const mode = useInterfaceMode();
  const isSimpleMode = Boolean(mode?.simple);
  const context = useOptionalDeveloperMode();
  const fallbackStore = useDeveloperModeStore();
  const state = context ? context.state : fallbackStore.state;
  const saving = context ? context.saving : fallbackStore.saving;
  const storeError = context ? context.error : fallbackStore.error;
  const setEnabled = context ? context.setEnabled : fallbackStore.setEnabled;
  const setCdpEnabled = context
    ? context.setCdpEnabled
    : fallbackStore.setCdpEnabled;
  const setCdpPort = context ? context.setCdpPort : fallbackStore.setCdpPort;
  const retryLoad = context ? context.retryLoad : fallbackStore.retryLoad;
  const openDebugPanel = context?.openDebugPanel;

  const portInputId = useId();
  const [portDraft, setPortDraft] = useState(String(state.cdpPort));
  const [portError, setPortError] = useState<string | null>(null);
  const [copiedClientId, setCopiedClientId] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState(false);
  const restartingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setPortDraft(String(state.cdpPort));
    setPortError(null);
  }, [state.cdpPort]);

  if (!shouldShowDeveloperModeSection({ isSimpleMode, state })) {
    return null;
  }

  const desktopReady = !state.isDesktop || state.loadStatus === "ready";
  const restartApp = getDesktopRestartApp();
  const cdpRuntime =
    state.cdpRuntime && typeof state.cdpRuntime === "object"
      ? state.cdpRuntime
      : SAFE_INACTIVE_CDP_RUNTIME;

  async function commitPortDraft() {
    if (!state.isDesktop || !desktopReady) return;
    const trimmed = portDraft.trim();
    if (!/^[0-9]{4,5}$/.test(trimmed)) {
      setPortError(t(m.cdpPortInvalid));
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!isValidCdpPort(parsed)) {
      setPortError(t(m.cdpPortInvalid));
      return;
    }
    setPortError(null);
    if (parsed === state.cdpPort) return;
    const ok = await setCdpPort(parsed);
    if (!ok) {
      setPortError(t(m.cdpSaveError));
    }
  }

  function handlePortKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      void commitPortDraft();
    } else if (event.key === "Escape") {
      setPortDraft(String(state.cdpPort));
      setPortError(null);
    }
  }

  async function handleCopyClientId() {
    if (!state.clientId) return;
    try {
      await writeClipboardText(state.clientId);
    } catch {
      return;
    }
    setCopiedClientId(true);
    showToast({ message: t(m.clientIdCopied), tone: "neutral" });
    window.setTimeout(() => setCopiedClientId(false), 1_800);
  }

  async function handleRestart() {
    if (!restartApp || restartingRef.current) return;
    restartingRef.current = true;
    setRestartError(false);
    setRestarting(true);
    try {
      await invokeBridge(() => restartApp());
    } catch {
      if (mountedRef.current) {
        setRestartError(true);
      }
    } finally {
      restartingRef.current = false;
      if (mountedRef.current) {
        setRestarting(false);
      }
    }
  }

  const cdpBadge = (() => {
    if (!state.isDesktop || !desktopReady || !cdpRuntime.active) return null;
    if (cdpRuntime.bindState === "port_in_use") {
      return (
        <SettingsStatusBadge tone="danger">
          {t(m.cdpStatusPortInUse, {
            port: String(cdpRuntime.port ?? state.cdpPort),
          })}
        </SettingsStatusBadge>
      );
    }
    if (cdpRuntime.bindState === "not_listening" && cdpRuntime.address) {
      return (
        <SettingsStatusBadge tone="danger">
          {t(m.cdpStatusNotListening, { address: cdpRuntime.address })}
        </SettingsStatusBadge>
      );
    }
    if (cdpRuntime.bindState === "probe_failed" && cdpRuntime.address) {
      return (
        <SettingsStatusBadge tone="warning">
          {t(m.cdpStatusProbeFailed, { address: cdpRuntime.address })}
        </SettingsStatusBadge>
      );
    }
    if (cdpRuntime.bindState === "pending" && cdpRuntime.address) {
      return (
        <SettingsStatusBadge tone="neutral">
          {t(m.cdpStatusPending, { address: cdpRuntime.address })}
        </SettingsStatusBadge>
      );
    }
    if (cdpRuntime.source === "cli" && cdpRuntime.address) {
      return (
        <SettingsStatusBadge tone="warning">
          {t(m.cdpStatusCliOverride, { address: cdpRuntime.address })}
        </SettingsStatusBadge>
      );
    }
    if (cdpRuntime.bindState === "listening" && cdpRuntime.address) {
      return (
        <SettingsStatusBadge tone="neutral">
          {t(m.cdpStatusListening, { address: cdpRuntime.address })}
        </SettingsStatusBadge>
      );
    }
    return null;
  })();

  const isCdpProblem =
    cdpRuntime.bindState === "port_in_use" ||
    cdpRuntime.bindState === "not_listening" ||
    cdpRuntime.bindState === "probe_failed";

  const canOpenDebugPanel =
    Boolean(openDebugPanel) && state.enabled && desktopReady;

  return (
    <SettingsSection
      data-testid="developer-mode-settings-section"
      hint={t(m.sectionHint)}
      meta={
        state.loadStatus === "error" ? (
          <SettingsStatusBadge tone="danger">
            {t(m.cdpSaveError)}
          </SettingsStatusBadge>
        ) : state.enabled || cdpRuntime.active ? (
          <SettingsStatusBadge tone={isCdpProblem ? "danger" : "warning"}>
            {t(m.activeBadge)}
          </SettingsStatusBadge>
        ) : undefined
      }
      title={t(m.sectionTitle)}
    >
      <SettingsCard>
        {state.isDesktop && state.loadStatus === "error" ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-(--app-status-danger-surface) px-4 py-3 text-xs text-(--app-status-danger-text)"
            data-testid="developer-mode-load-error"
            role="alert"
          >
            <span>{t(m.desktopLoadError)}</span>
            <Button onClick={retryLoad} size="compact" tone="secondary">
              <Icon icon={RefreshIcon} size={13} />
              {t(m.retryLoad)}
            </Button>
          </div>
        ) : null}

        {/* Row 1: Enable developer mode */}
        <SettingRow
          description={t(m.enableDescription)}
          label={
            <span className="inline-flex items-center gap-1.5">
              <span>{t(m.enableLabel)}</span>
              <Hint
                align="start"
                className="rounded-full"
                focusable
                placement="top"
                text={t(m.enableTooltip)}
              >
                <span
                  aria-label={t(m.enableTooltip)}
                  className="inline-flex text-muted-foreground/65 transition-colors hover:text-foreground"
                >
                  <Icon icon={InformationCircleIcon} size={14} />
                </span>
              </Hint>
            </span>
          }
        >
          <input
            aria-label={t(m.enableLabel)}
            checked={state.enabled}
            className="agent-connector-switch"
            data-testid="developer-mode-toggle"
            data-voice-risk="never"
            disabled={saving || !desktopReady}
            onChange={(event) => {
              void setEnabled(event.target.checked);
            }}
            role="switch"
            type="checkbox"
          />
        </SettingRow>

        {/* Row 2: Local automation (CDP) */}
        <SettingRow
          description={
            state.isDesktop
              ? t(m.cdpDescription, { address: state.savedCdpAddress })
              : t(m.cdpWebOnlyDescription)
          }
          footer={
            <>
              {state.isDesktop &&
              desktopReady &&
              cdpRuntime.source === "cli" ? (
                <div
                  className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-(--app-status-warning-text)"
                  data-testid="developer-mode-cdp-cli-banner"
                  role="status"
                >
                  <span>
                    {cdpRuntime.cliOverrideExitHint === "restart_clears_cli"
                      ? t(m.cdpCliExitPackagedMac)
                      : t(m.cdpCliExitRelaunch)}
                  </span>
                  {cdpRuntime.cliOverrideExitHint === "restart_clears_cli" &&
                  restartApp ? (
                    <Button
                      data-voice-risk="never"
                      loading={restarting}
                      onClick={() => void handleRestart()}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={RefreshIcon} size={13} />
                      {restarting ? t(m.cdpRestarting) : t(m.cdpRestartNow)}
                    </Button>
                  ) : null}
                </div>
              ) : state.isDesktop && desktopReady && state.restartRequired ? (
                <div
                  className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-(--app-status-warning-text)"
                  data-testid="developer-mode-cdp-restart-banner"
                  role="status"
                >
                  <span>{t(m.cdpRestartNotice)}</span>
                  {restartApp ? (
                    <Button
                      data-voice-risk="never"
                      loading={restarting}
                      onClick={() => void handleRestart()}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={RefreshIcon} size={13} />
                      {restarting ? t(m.cdpRestarting) : t(m.cdpRestartNow)}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {restartError || storeError === "save_failed" ? (
                <p
                  className="mt-2 text-xs text-(--app-status-danger-text)"
                  role="alert"
                >
                  {t(m.cdpSaveError)}
                </p>
              ) : null}
            </>
          }
          label={
            <span className="flex flex-wrap items-center gap-2">
              <span>{t(m.cdpLabel)}</span>
              {cdpBadge}
            </span>
          }
        >
          <input
            aria-label={t(m.cdpLabel)}
            checked={state.isDesktop ? state.cdpEnabled : false}
            className="agent-connector-switch"
            data-testid="developer-mode-cdp-toggle"
            data-voice-risk="never"
            disabled={!state.isDesktop || !desktopReady || saving}
            onChange={(event) => {
              void setCdpEnabled(event.target.checked);
            }}
            role="switch"
            type="checkbox"
          />
        </SettingRow>

        {/* Row 3: CDP port */}
        <SettingRow
          description={t(m.cdpPortDescription)}
          footer={
            portError ? (
              <p
                className="mt-1.5 text-xs text-(--app-status-danger-text)"
                role="alert"
              >
                {portError}
              </p>
            ) : undefined
          }
          label={<label htmlFor={portInputId}>{t(m.cdpPortLabel)}</label>}
        >
          <input
            aria-invalid={Boolean(portError) || undefined}
            className={cn(
              "h-8 w-28 rounded-lg border bg-background px-2.5 text-right font-mono text-sm tabular-nums text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              portError
                ? "border-(--app-status-danger-border)"
                : "border-border",
            )}
            data-testid="developer-mode-cdp-port"
            disabled={!state.isDesktop || !desktopReady || saving}
            id={portInputId}
            inputMode="numeric"
            max={MAX_CDP_PORT}
            min={MIN_CDP_PORT}
            onBlur={() => void commitPortDraft()}
            onChange={(event) => {
              setPortDraft(event.target.value);
              if (portError) setPortError(null);
            }}
            onKeyDown={handlePortKeyDown}
            type="text"
            value={portDraft}
          />
        </SettingRow>

        {/* Row 4: Client ID */}
        <SettingRow
          description={t(m.clientIdDescription)}
          label={t(m.clientIdLabel)}
        >
          <div className="flex min-w-0 max-w-full items-center gap-1.5">
            <code
              className="truncate rounded-md bg-muted/60 px-2 py-1 font-mono text-xs text-muted-foreground select-all"
              data-testid="developer-mode-client-id"
              title={state.clientId || t(m.clientIdLoading)}
            >
              {state.clientId || t(m.clientIdLoading)}
            </code>
            <button
              aria-label={t(m.copyClientId)}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
              data-testid="developer-mode-copy-client-id"
              disabled={!state.clientId}
              onClick={() => void handleCopyClientId()}
              title={t(m.copyClientId)}
              type="button"
            >
              <Icon
                className={copiedClientId ? "text-app-success" : undefined}
                icon={copiedClientId ? Tick02Icon : Copy01Icon}
                size={15}
              />
            </button>
          </div>
        </SettingRow>

        {/* Row 5: Debug panel */}
        <SettingRow
          description={
            state.enabled
              ? t(m.debugPanelDescription)
              : `${t(m.debugPanelDescription)} ${t(m.debugPanelDisabledHint)}`
          }
          label={t(m.debugPanelLabel)}
          leading={
            <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
              <Icon icon={Bug01Icon} size={16} />
            </span>
          }
        >
          <Button
            data-testid="developer-mode-open-debug-panel"
            disabled={!canOpenDebugPanel}
            onClick={() => openDebugPanel?.("traces")}
            size="compact"
            title={
              state.enabled ? t(m.openDebugPanel) : t(m.debugPanelDisabledHint)
            }
            tone="secondary"
          >
            {t(m.openDebugPanel)}
          </Button>
        </SettingRow>
      </SettingsCard>
    </SettingsSection>
  );
}
