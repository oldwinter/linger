import {
  AlertCircleIcon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Bug01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download01Icon,
  Folder01Icon,
  RefreshIcon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useId, useState } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type {
  DesktopAboutApi,
  DesktopAboutInfo,
  DesktopAboutLinkTarget,
  DesktopAboutPathTarget,
  DesktopReleaseChannel,
  DesktopUpdateApi,
  DesktopUpdateCheckIntervalMinutes,
  DesktopUpdatePreferencesPatch,
  DesktopUpdateState,
} from "@/features/auth/desktop-update";
import { openDesktopUpdatePanel } from "@/features/desktop-update/desktop-update-panel-trigger";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { aboutSettingsMessages as m } from "./about-settings.messages";
import { DesktopUpdatesSettings } from "./desktop-updates-settings";
import { SaveDiagnosticsButton } from "./save-diagnostics-button";
import { SettingsPageHeading } from "./settings-page-heading";

const LazyDesktopUpdateTimeMachinePanel = lazy(() =>
  import("./desktop-update-time-machine-panel").then((mod) => ({
    default: mod.DesktopUpdateTimeMachinePanel,
  })),
);

const GITHUB_REPO_URL = "https://github.com/oldwinter/linger";
const GITHUB_RELEASES_URL = "https://github.com/oldwinter/linger/releases";
const GITHUB_ISSUES_URL = "https://github.com/oldwinter/linger/issues";

interface ChannelOption {
  readonly value: DesktopReleaseChannel;
  readonly label:
    | typeof m.channelStable
    | typeof m.channelDaily
    | typeof m.channelLatest;
  readonly description:
    | typeof m.channelStableDescription
    | typeof m.channelDailyDescription
    | typeof m.channelLatestDescription;
}

const DEFAULT_CHANNEL_OPTION: ChannelOption = {
  value: "stable",
  label: m.channelStable,
  description: m.channelStableDescription,
};

const CHANNEL_OPTIONS: readonly ChannelOption[] = [
  DEFAULT_CHANNEL_OPTION,
  {
    value: "daily",
    label: m.channelDaily,
    description: m.channelDailyDescription,
  },
  {
    value: "latest",
    label: m.channelLatest,
    description: m.channelLatestDescription,
  },
];

const INTERVAL_OPTIONS: ReadonlyArray<{
  readonly value: DesktopUpdateCheckIntervalMinutes;
  readonly label:
    | typeof m.interval1h
    | typeof m.interval6h
    | typeof m.interval12h
    | typeof m.interval24h;
}> = [
  { value: 60, label: m.interval1h },
  { value: 360, label: m.interval6h },
  { value: 720, label: m.interval12h },
  { value: 1440, label: m.interval24h },
];

interface DesktopAboutHostWindow {
  readonly lingerDesktop?: {
    readonly version?: string;
    readonly platform?: "darwin" | "win32" | "linux";
    readonly about?: DesktopAboutApi;
    readonly update?: DesktopUpdateApi;
  };
}

function readDesktopHost(): {
  readonly version: string | undefined;
  readonly platform: "darwin" | "win32" | "linux" | undefined;
  readonly about: DesktopAboutApi | undefined;
  readonly update: DesktopUpdateApi | undefined;
} {
  if (typeof window === "undefined") {
    return {
      version: undefined,
      platform: undefined,
      about: undefined,
      update: undefined,
    };
  }
  const desktop = (window as DesktopAboutHostWindow).lingerDesktop;
  return {
    version: desktop?.version,
    platform: desktop?.platform,
    about: desktop?.about,
    update: desktop?.update,
  };
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return "";
  }
  const mb = 1024 * 1024;
  if (bytes >= mb) {
    const val = bytes / mb;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const timestampFormatters = new Map<string, Intl.DateTimeFormat>();

function getTimestampFormatter(locale: string): Intl.DateTimeFormat {
  const existing = timestampFormatters.get(locale);
  if (existing) return existing;
  const created = new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "medium",
  });
  timestampFormatters.set(locale, created);
  return created;
}

function formatTimestamp(
  iso: string | undefined,
  locale: string,
): string | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    return getTimestampFormatter(locale).format(new Date(parsed));
  } catch {
    return iso;
  }
}

async function copyText(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Formats a secret-free plain-text environment summary suitable for pasting
 * into bug reports and GitHub issues.
 */
export function buildTroubleshootingSummary(params: {
  readonly aboutInfo?: DesktopAboutInfo;
  readonly updateState?: DesktopUpdateState;
  readonly fallbackVersion?: string;
  readonly serverOrigin?: string;
  readonly language: string;
}): string {
  const { aboutInfo, updateState, fallbackVersion, serverOrigin, language } =
    params;
  const lines: string[] = [];
  if (aboutInfo) {
    lines.push(
      `LingerX Desktop ${aboutInfo.appVersion}` +
        (aboutInfo.shellVersion !== aboutInfo.appVersion
          ? ` (shell ${aboutInfo.shellVersion})`
          : ""),
    );
    lines.push(`Channel: ${aboutInfo.channel}`);
    lines.push(
      `Platform: ${aboutInfo.platform} ${aboutInfo.arch} (OS ${aboutInfo.osRelease})`,
    );
    lines.push(
      `Runtime: Electron ${aboutInfo.electronVersion || "n/a"}, Node ${aboutInfo.nodeVersion || "n/a"}, Chromium ${aboutInfo.chromeVersion || "n/a"}`,
    );
    lines.push(
      `Mode: ${aboutInfo.isPackaged ? "packaged" : "dev"} / ${aboutInfo.serverMode}`,
    );
    lines.push(
      `Daemon: ${aboutInfo.daemonRuntime} (bridge: ${aboutInfo.daemonBridge}, active ops: ${aboutInfo.activeOperations})`,
    );
    if (aboutInfo.computerId) {
      lines.push(`Computer ID: ${aboutInfo.computerId}`);
    }
    if (aboutInfo.installId) {
      lines.push(`Install ID: ${aboutInfo.installId}`);
    }
    if (updateState) {
      const stateDetail =
        "version" in updateState
          ? `${updateState.kind} (${updateState.version})`
          : updateState.kind === "failed"
            ? `failed (${updateState.error})`
            : updateState.kind;
      lines.push(`Update state: ${stateDetail}`);
    }
    const diag = aboutInfo.updateDiagnostics;
    if (diag.lastCheckedAt) {
      lines.push(`Last update check: ${diag.lastCheckedAt}`);
    }
    if (diag.consecutiveFailures > 0 || diag.lastError) {
      const parts = [
        `failures=${diag.consecutiveFailures}`,
        diag.lastErrorCategory ? `category=${diag.lastErrorCategory}` : "",
        diag.lastHttpStatus !== undefined
          ? `status=${diag.lastHttpStatus}`
          : "",
        diag.lastErrorHost ? `host=${diag.lastErrorHost}` : "",
      ].filter(Boolean);
      lines.push(
        `Update diagnostics: ${parts.join(", ")}${diag.lastError ? ` — ${diag.lastError}` : ""}`,
      );
    }
    if (aboutInfo.rollbackNotice) {
      lines.push(
        `Rollback notice: ${aboutInfo.rollbackNotice.fromVersion} -> ${aboutInfo.rollbackNotice.toVersion} (${aboutInfo.rollbackNotice.reason})`,
      );
    }
  } else {
    lines.push(
      fallbackVersion
        ? `LingerX ${fallbackVersion} (browser)`
        : "LingerX Web (browser)",
    );
    if (serverOrigin) {
      lines.push(`Origin: ${serverOrigin}`);
    }
    if (typeof navigator !== "undefined" && navigator.userAgent) {
      lines.push(`User-Agent: ${navigator.userAgent}`);
    }
  }
  lines.push(`Language: ${language}`);
  return lines.join("\n");
}

/**
 * Settings › About (`/settings/about`): version details, release channel
 * controls (Stable / Daily / Every version), update preferences, local paths,
 * and troubleshooting diagnostics for advanced users and issue reporting.
 */
export function AboutSettingsPage() {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { tenantId } = useParams();
  const browserOrigin =
    typeof window !== "undefined" ? window.location.origin : "";
  const [host] = useState(readDesktopHost);
  const [aboutInfo, setAboutInfo] = useState<DesktopAboutInfo>();
  const [updateState, setUpdateState] = useState<DesktopUpdateState>();
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [prefMessage, setPrefMessage] = useState<{
    readonly tone: "ok" | "error";
    readonly text: string;
  } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartFailed, setRestartFailed] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [reportFeedback, setReportFeedback] = useState(false);
  const [pathError, setPathError] = useState<string | null>(null);
  const [mirrorDraft, setMirrorDraft] = useState("");
  const [feedDraft, setFeedDraft] = useState("");

  const updatesHeadingId = useId();
  const channelLabelId = useId();
  const intervalLabelId = useId();
  const diagnosticsHeadingId = useId();
  const pathsHeadingId = useId();
  const linksHeadingId = useId();

  useEffect(() => {
    const aboutApi = host.about;
    const updateApi = host.update;
    let active = true;
    let draftsSeeded = false;

    const refreshAbout = () => {
      if (typeof aboutApi?.getInfo !== "function") return;
      void aboutApi
        .getInfo()
        .then((next) => {
          if (!active || !next) return;
          setAboutInfo(next);
          if (!draftsSeeded) {
            draftsSeeded = true;
            setMirrorDraft(next.updateMirrorUrl ?? "");
            setFeedDraft(next.customUpdateFeedUrl ?? "");
          }
        })
        .catch(() => undefined);
    };

    refreshAbout();

    if (typeof updateApi?.getState === "function") {
      void updateApi
        .getState()
        .then((next) => {
          if (active && next) setUpdateState(next);
        })
        .catch(() => undefined);
    }

    const offState =
      typeof updateApi?.onState === "function"
        ? updateApi.onState((next) => {
            if (!active || !next) return;
            setUpdateState(next);
            if (
              next.kind === "idle" ||
              next.kind === "failed" ||
              next.kind === "ready" ||
              next.kind === "available"
            ) {
              refreshAbout();
            }
          })
        : undefined;

    return () => {
      active = false;
      offState?.();
    };
  }, [host]);

  const markCopied = (key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1800);
  };

  const applyUpdatePreferences = async (
    patch: DesktopUpdatePreferencesPatch,
  ) => {
    if (typeof host.update?.setPreferences !== "function") return;
    setSavingPrefs(true);
    setPrefMessage(null);
    try {
      const updated = await host.update.setPreferences(patch);
      setAboutInfo(updated);
      if (patch.updateMirrorUrl !== undefined) {
        setMirrorDraft(updated.updateMirrorUrl ?? "");
      }
      if (patch.updateFeedUrl !== undefined) {
        setFeedDraft(updated.customUpdateFeedUrl ?? "");
      }
      setPrefMessage({ tone: "ok", text: t(m.savedFeedback) });
    } catch {
      setPrefMessage({ tone: "error", text: t(m.savePreferencesFailed) });
    } finally {
      setSavingPrefs(false);
    }
  };

  const runUpdateAction = async (fn: (() => Promise<void>) | undefined) => {
    if (!fn) return;
    setActionBusy(true);
    try {
      await fn();
      if (typeof host.about?.getInfo === "function") {
        const refreshed = await host.about.getInfo().catch(() => undefined);
        if (refreshed) setAboutInfo(refreshed);
      }
    } catch {
      // Updater emits structured failed state via onState.
    } finally {
      setActionBusy(false);
    }
  };

  const handleRevealPath = async (target: DesktopAboutPathTarget) => {
    if (typeof host.about?.revealPath !== "function") return;
    setPathError(null);
    try {
      await host.about.revealPath(target);
    } catch {
      setPathError(t(m.openFolderFailed));
    }
  };

  const handleOpenLink = async (
    target: DesktopAboutLinkTarget,
    fallbackUrl: string,
  ) => {
    if (typeof host.about?.openExternal === "function") {
      try {
        await host.about.openExternal(target);
        return;
      } catch {
        // Fall back to window.open below.
      }
    }
    window.open(fallbackUrl, "_blank", "noopener,noreferrer");
  };

  const handleCopySummary = async () => {
    const summary = buildTroubleshootingSummary({
      aboutInfo,
      updateState,
      fallbackVersion: host.version,
      serverOrigin: browserOrigin,
      language,
    });
    if (await copyText(summary)) {
      markCopied("summary");
    }
  };

  const handleReportProblem = async () => {
    const summary = buildTroubleshootingSummary({
      aboutInfo,
      updateState,
      fallbackVersion: host.version,
      serverOrigin: browserOrigin,
      language,
    });
    const copied = await copyText(summary);
    if (copied) {
      setReportFeedback(true);
      window.setTimeout(() => setReportFeedback(false), 4000);
    }
    await handleOpenLink("issues", GITHUB_ISSUES_URL);
  };

  const handleRestartApp = async () => {
    if (typeof host.about?.restartApp !== "function") return;
    setRestartFailed(false);
    setRestarting(true);
    try {
      await host.about.restartApp();
    } catch {
      setRestarting(false);
      setRestartFailed(true);
    }
  };

  const effectiveChannel: DesktopReleaseChannel =
    aboutInfo?.channel ?? "stable";
  const channelOption =
    CHANNEL_OPTIONS.find((opt) => opt.value === effectiveChannel) ??
    DEFAULT_CHANNEL_OPTION;
  const channelLabel = t(channelOption.label);
  const displayVersion = aboutInfo?.appVersion || host.version;
  const hasFullDesktopAbout = Boolean(aboutInfo);
  const hasDesktopUpdateBridge = typeof host.update?.check === "function";

  const platformName = (() => {
    const p = aboutInfo?.platform ?? host.platform;
    if (p === "darwin") return t(m.platformMac);
    if (p === "win32") return t(m.platformWindows);
    if (p === "linux") return t(m.platformLinux);
    return undefined;
  })();

  const dlProgress =
    updateState?.kind === "downloading" ? updateState.progress : undefined;
  const dlPercent =
    dlProgress && dlProgress.bytesTotal > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(
              (dlProgress.bytesDownloaded / dlProgress.bytesTotal) * 100,
            ),
          ),
        )
      : null;

  const updateStatusCopy = (() => {
    if (!updateState || updateState.kind === "idle") {
      return t(m.statusUpToDate, { channel: channelLabel });
    }
    switch (updateState.kind) {
      case "checking":
        return t(m.statusChecking);
      case "downloading":
        return dlPercent !== null && dlProgress
          ? t(m.statusDownloadingProgress, {
              version: updateState.version,
              percent: dlPercent,
              downloaded: formatBytes(dlProgress.bytesDownloaded),
              total: formatBytes(dlProgress.bytesTotal),
            })
          : t(m.statusDownloading, { version: updateState.version });
      case "available":
        return updateState.downloadPending
          ? t(m.statusAvailableDownload, {
              version: updateState.version,
              size: formatBytes(updateState.packageSize) || "—",
            })
          : t(m.statusAvailableExternal, { version: updateState.version });
      case "ready":
        if (
          updateState.action === "reload-page" ||
          updateState.scope === "web"
        ) {
          return t(m.statusReadyWeb, { version: updateState.version });
        }
        if (
          updateState.action === "restart-services" ||
          updateState.scope === "backend"
        ) {
          return t(m.statusReadyServices, { version: updateState.version });
        }
        return t(m.statusReadyApp, { version: updateState.version });
      case "waiting":
        return updateState.scope === "web" || updateState.scope === "backend"
          ? t(m.statusWaitingServices)
          : t(m.statusWaitingApp, { version: updateState.version });
      case "installing":
        return t(m.statusInstalling, { version: updateState.version });
      case "failed":
        return t(m.statusFailed, { error: updateState.error });
    }
  })();

  const pathRows = aboutInfo
    ? [
        {
          key: "config" as const,
          label: t(m.pathConfig),
          hint: t(m.pathConfigHint),
          value: aboutInfo.paths.userData,
        },
        {
          key: "logs" as const,
          label: t(m.pathLogs),
          hint: t(m.pathLogsHint),
          value: aboutInfo.paths.logsDir,
        },
        ...(aboutInfo.paths.localHome
          ? [
              {
                key: "localHome" as const,
                label: t(m.pathLocalHome),
                hint: t(m.pathLocalHomeHint),
                value: aboutInfo.paths.localHome,
              },
            ]
          : []),
        {
          key: "updates" as const,
          label: t(m.pathUpdates),
          hint: t(m.pathUpdatesHint),
          value: aboutInfo.paths.updatesDir,
        },
      ].filter((row) => Boolean(row.value))
    : [];

  const mirrorDirty =
    Boolean(aboutInfo) &&
    mirrorDraft.trim() !== (aboutInfo?.updateMirrorUrl ?? "").trim();
  const feedDirty =
    Boolean(aboutInfo) &&
    feedDraft.trim() !== (aboutInfo?.customUpdateFeedUrl ?? "").trim();

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6 pb-8">
      <SettingsPageHeading description={t(m.description)} title={t(m.title)} />

      {/* Version & Live Update Hero */}
      <section className="rounded-2xl border border-border bg-background p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-3.5">
            <img
              alt=""
              aria-hidden="true"
              className="size-11 shrink-0 rounded-xl border border-border/60 bg-card p-1.5"
              src="/favicon.svg"
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">
                  {t(m.appName)}
                </h2>
                {displayVersion ? (
                  <StatusPill tone="info">
                    {t(m.versionBadge, { version: displayVersion })}
                  </StatusPill>
                ) : null}
                {aboutInfo ? (
                  <StatusPill tone="neutral">{channelLabel}</StatusPill>
                ) : (
                  <StatusPill tone="neutral">{t(m.webClientBadge)}</StatusPill>
                )}
                {aboutInfo &&
                aboutInfo.shellVersion !== aboutInfo.appVersion ? (
                  <StatusPill tone="neutral">
                    {t(m.shellVersionBadge, {
                      version: aboutInfo.shellVersion,
                    })}
                  </StatusPill>
                ) : null}
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                {aboutInfo
                  ? `${platformName ?? aboutInfo.platform} · ${aboutInfo.arch} · ${
                      aboutInfo.isPackaged
                        ? t(m.packagedBuildBadge)
                        : t(m.devBuildBadge)
                    }`
                  : t(m.desktopOnlyUpdatesHint)}
              </p>
            </div>
          </div>

          {hasDesktopUpdateBridge ? (
            <div className="flex flex-wrap items-center gap-2">
              {updateState?.kind === "available" &&
              updateState.downloadPending ? (
                <Button
                  disabled={actionBusy}
                  onClick={() =>
                    void runUpdateAction(
                      host.update?.download ?? host.update?.install,
                    )
                  }
                  size="compact"
                  tone="primary"
                >
                  <Icon icon={Download01Icon} size={14} />
                  <span>
                    {updateState.packageSize
                      ? t(m.downloadUpdateWithSize, {
                          size: formatBytes(updateState.packageSize),
                        })
                      : t(m.downloadUpdate)}
                  </span>
                </Button>
              ) : updateState?.kind === "available" ? (
                <Button
                  disabled={actionBusy}
                  onClick={() =>
                    void runUpdateAction(
                      host.update?.openDownloadPage ?? host.update?.install,
                    )
                  }
                  size="compact"
                  tone="primary"
                >
                  <Icon icon={ArrowUpRight01Icon} size={14} />
                  <span>{t(m.openDownloadPage)}</span>
                </Button>
              ) : updateState?.kind === "ready" ? (
                <Button
                  disabled={actionBusy}
                  onClick={() =>
                    void runUpdateAction(
                      updateState.action === "reload-page"
                        ? host.update?.reloadPage
                        : host.update?.install,
                    )
                  }
                  size="compact"
                  tone="primary"
                >
                  {updateState.action === "reload-page"
                    ? t(m.reloadToUpdate)
                    : t(m.restartToUpdate)}
                </Button>
              ) : updateState?.kind === "waiting" ? (
                <>
                  {typeof host.update?.installNow === "function" ? (
                    <Button
                      disabled={actionBusy}
                      onClick={() =>
                        void runUpdateAction(host.update?.installNow)
                      }
                      size="compact"
                      tone="primary"
                    >
                      {t(m.updateNow)}
                    </Button>
                  ) : null}
                  {typeof host.update?.cancelWait === "function" ? (
                    <Button
                      disabled={actionBusy}
                      onClick={() =>
                        void runUpdateAction(host.update?.cancelWait)
                      }
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.cancelWaiting)}
                    </Button>
                  ) : null}
                </>
              ) : updateState?.kind === "downloading" ? (
                typeof host.update?.cancelDownload === "function" ? (
                  <Button
                    disabled={actionBusy}
                    onClick={() =>
                      void runUpdateAction(host.update?.cancelDownload)
                    }
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.cancelDownload)}
                  </Button>
                ) : null
              ) : (
                <Button
                  disabled={
                    actionBusy ||
                    updateState?.kind === "checking" ||
                    updateState?.kind === "installing"
                  }
                  loading={updateState?.kind === "checking"}
                  onClick={() => void runUpdateAction(host.update?.check)}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={RefreshIcon} size={14} />
                  <span>
                    {updateState?.kind === "checking"
                      ? t(m.checkingForUpdates)
                      : updateState?.kind === "failed"
                        ? t(m.tryAgain)
                        : t(m.checkForUpdates)}
                  </span>
                </Button>
              )}

              <Button
                onClick={() => {
                  openDesktopUpdatePanel();
                }}
                size="compact"
                tone="ghost"
              >
                <Icon icon={SparklesIcon} size={14} />
                <span>{t(m.whatsNew)}</span>
              </Button>

              {aboutInfo?.canRestartApp ? (
                <Button
                  data-voice-risk="confirm"
                  disabled={restarting}
                  loading={restarting}
                  onClick={() => void handleRestartApp()}
                  size="compact"
                  tone="ghost"
                >
                  {restarting ? t(m.restartingApp) : t(m.restartApp)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        {hasDesktopUpdateBridge ? (
          <div
            className={cn(
              "mt-4 rounded-xl border px-4 py-3 text-xs",
              updateState?.kind === "failed"
                ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                : "border-border bg-muted/40 text-foreground",
            )}
            role="status"
          >
            <div className="flex items-center gap-2">
              <Icon
                className="shrink-0"
                icon={
                  updateState?.kind === "failed"
                    ? AlertCircleIcon
                    : CheckmarkCircle02Icon
                }
                size={14}
              />
              <span className="[overflow-wrap:anywhere]">
                {updateStatusCopy}
              </span>
            </div>
            {updateState?.kind === "downloading" ? (
              <div
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={dlPercent ?? undefined}
                className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-border"
                role="progressbar"
              >
                <div
                  className="h-full w-full origin-left rounded-full bg-foreground transition-transform duration-200"
                  style={{ transform: `scaleX(${(dlPercent ?? 15) / 100})` }}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {aboutInfo?.rollbackNotice ? (
          <div
            className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-4 py-2.5 text-xs text-(--app-status-danger-text)"
            role="alert"
          >
            <span>
              {t(m.rollbackNotice, {
                fromVersion: aboutInfo.rollbackNotice.fromVersion,
                toVersion: aboutInfo.rollbackNotice.toVersion,
                reason: aboutInfo.rollbackNotice.reason,
              })}
            </span>
            {typeof host.update?.dismissRollbackNotice === "function" ? (
              <Button
                data-voice-close=""
                onClick={() =>
                  void runUpdateAction(host.update?.dismissRollbackNotice)
                }
                size="compact"
                tone="ghost"
              >
                {t(m.dismissNotice)}
              </Button>
            ) : null}
          </div>
        ) : null}

        {restartFailed ? (
          <p
            className="mt-3 text-xs text-(--app-status-danger-text)"
            role="alert"
          >
            {t(m.restartAppFailed)}
          </p>
        ) : null}
      </section>

      {/* Update Channel & Policy Controls (Desktop) */}
      {hasFullDesktopAbout && aboutInfo ? (
        <section
          aria-labelledby={updatesHeadingId}
          className="rounded-2xl border border-border bg-background p-6"
        >
          <h2
            className="text-sm font-medium text-foreground"
            id={updatesHeadingId}
          >
            {t(m.updatesHeading)}
          </h2>

          <div className="mt-4 divide-y divide-border/60">
            {/* Release Channel */}
            <div className="flex flex-col gap-3 pb-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 flex-1">
                <p
                  className="text-sm font-medium text-foreground"
                  id={channelLabelId}
                >
                  {t(m.updatesChannelLabel)}
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {t(channelOption.description)}
                </p>
              </div>
              <div
                aria-labelledby={channelLabelId}
                className="inline-flex shrink-0 flex-wrap items-center gap-1 self-start rounded-lg border border-border bg-muted p-1"
                role="radiogroup"
              >
                {CHANNEL_OPTIONS.map((option) => {
                  const active = effectiveChannel === option.value;
                  return (
                    <button
                      aria-checked={active}
                      className={cn(
                        "inline-flex min-h-8 items-center rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                        active
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      disabled={savingPrefs}
                      key={option.value}
                      onClick={() => {
                        if (!active) {
                          void applyUpdatePreferences({
                            channel: option.value,
                          });
                        }
                      }}
                      role="radio"
                      type="button"
                    >
                      {t(option.label)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Automatic Update Checks */}
            <label className="flex min-h-12 w-full cursor-pointer items-center justify-between gap-4 py-3.5">
              <span className="min-w-0 flex-1 text-left">
                <span className="block text-sm font-medium text-foreground">
                  {t(m.autoCheckLabel)}
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                  {t(m.autoCheckHint)}
                </span>
              </span>
              <input
                aria-label={t(m.autoCheckLabel)}
                checked={aboutInfo.autoCheckUpdates}
                className="agent-connector-switch"
                disabled={savingPrefs}
                onChange={(event) =>
                  void applyUpdatePreferences({
                    autoCheckUpdates: event.target.checked,
                  })
                }
                role="switch"
                type="checkbox"
              />
            </label>

            {/* Check Interval */}
            <div
              className={cn(
                "flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between",
                !aboutInfo.autoCheckUpdates && "opacity-60",
              )}
            >
              <div className="min-w-0 flex-1">
                <p
                  className="text-sm font-medium text-foreground"
                  id={intervalLabelId}
                >
                  {t(m.checkIntervalLabel)}
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {aboutInfo.autoCheckUpdates
                    ? t(m.checkIntervalHint)
                    : t(m.checkIntervalDisabledHint)}
                </p>
              </div>
              <div
                aria-labelledby={intervalLabelId}
                className="inline-flex shrink-0 flex-wrap items-center gap-1 self-start rounded-lg border border-border bg-muted p-1 sm:self-auto"
                role="radiogroup"
              >
                {INTERVAL_OPTIONS.map((option) => {
                  const active =
                    aboutInfo.updateCheckIntervalMinutes === option.value;
                  return (
                    <button
                      aria-checked={active}
                      className={cn(
                        "inline-flex min-h-8 items-center rounded-md px-2.5 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed",
                        active
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      disabled={savingPrefs || !aboutInfo.autoCheckUpdates}
                      key={option.value}
                      onClick={() => {
                        if (!active) {
                          void applyUpdatePreferences({
                            updateCheckIntervalMinutes: option.value,
                          });
                        }
                      }}
                      role="radio"
                      type="button"
                    >
                      {t(option.label)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Download Automatically */}
            <label className="flex min-h-12 w-full cursor-pointer items-center justify-between gap-4 py-3.5">
              <span className="min-w-0 flex-1 text-left">
                <span className="block text-sm font-medium text-foreground">
                  {t(m.autoDownloadLabel)}
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                  {aboutInfo.autoDownloadUpdates
                    ? t(m.autoDownloadOnHint)
                    : t(m.autoDownloadOffHint)}
                </span>
              </span>
              <input
                aria-label={t(m.autoDownloadLabel)}
                checked={aboutInfo.autoDownloadUpdates}
                className="agent-connector-switch"
                disabled={savingPrefs}
                onChange={(event) =>
                  void applyUpdatePreferences({
                    autoDownloadUpdates: event.target.checked,
                  })
                }
                role="switch"
                type="checkbox"
              />
            </label>

            {/* Auto-install When Idle */}
            <label className="flex min-h-12 w-full cursor-pointer items-center justify-between gap-4 pt-3.5">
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
                checked={aboutInfo.autoInstallUpdatesWhenIdle}
                className="agent-connector-switch"
                disabled={savingPrefs}
                onChange={(event) =>
                  void applyUpdatePreferences({
                    autoInstallUpdatesWhenIdle: event.target.checked,
                  })
                }
                role="switch"
                type="checkbox"
              />
            </label>
          </div>

          {/* Collapsible Advanced Update Source */}
          <details className="mt-4 rounded-xl border border-border/70 bg-muted/25 px-4 py-3">
            <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground hover:text-foreground">
              {t(m.advancedSourceSummary)}
            </summary>
            <div className="mt-4 flex flex-col gap-4">
              <form
                className="flex flex-col gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const trimmed = mirrorDraft.trim();
                  void applyUpdatePreferences({
                    updateMirrorUrl: trimmed || null,
                  });
                }}
              >
                <Field
                  disabled={savingPrefs}
                  hint={t(m.mirrorHint)}
                  label={t(m.mirrorLabel)}
                  onChange={(event) => setMirrorDraft(event.target.value)}
                  placeholder={t(m.mirrorPlaceholder)}
                  type="url"
                  value={mirrorDraft}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    disabled={savingPrefs || !mirrorDirty}
                    size="compact"
                    tone="secondary"
                    type="submit"
                  >
                    {t(m.save)}
                  </Button>
                  {aboutInfo.updateMirrorUrl ? (
                    <Button
                      disabled={savingPrefs}
                      onClick={() =>
                        void applyUpdatePreferences({ updateMirrorUrl: null })
                      }
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      {t(m.clear)}
                    </Button>
                  ) : null}
                </div>
              </form>

              <form
                className="flex flex-col gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const trimmed = feedDraft.trim();
                  void applyUpdatePreferences({
                    updateFeedUrl: trimmed || null,
                  });
                }}
              >
                <Field
                  disabled={savingPrefs || aboutInfo.updateFeedFromEnv}
                  hint={
                    aboutInfo.updateFeedFromEnv
                      ? t(m.feedOverriddenByEnv)
                      : t(m.feedHint)
                  }
                  label={t(m.feedLabel)}
                  onChange={(event) => setFeedDraft(event.target.value)}
                  placeholder={t(m.feedPlaceholder)}
                  type="url"
                  value={
                    aboutInfo.updateFeedFromEnv
                      ? aboutInfo.updateFeedUrl
                      : feedDraft
                  }
                />
                {!aboutInfo.updateFeedFromEnv ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      disabled={savingPrefs || !feedDirty}
                      size="compact"
                      tone="secondary"
                      type="submit"
                    >
                      {t(m.save)}
                    </Button>
                    {aboutInfo.customUpdateFeedUrl ? (
                      <Button
                        data-voice-risk="confirm"
                        disabled={savingPrefs}
                        onClick={() =>
                          void applyUpdatePreferences({ updateFeedUrl: null })
                        }
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        {t(m.resetDefault)}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </form>
            </div>
          </details>

          {prefMessage ? (
            <p
              className={cn(
                "mt-3 text-xs",
                prefMessage.tone === "error"
                  ? "text-(--app-status-danger-text)"
                  : "text-app-success",
              )}
              role={prefMessage.tone === "error" ? "alert" : "status"}
            >
              {prefMessage.text}
            </p>
          ) : null}
          {typeof host.update?.getGuardReport === "function" ? (
            <Suspense fallback={null}>
              <LazyDesktopUpdateTimeMachinePanel
                updateApi={host.update}
                updateStateKind={updateState?.kind}
              />
            </Suspense>
          ) : null}
        </section>
      ) : (
        <DesktopUpdatesSettings />
      )}

      {/* Diagnostics & Troubleshooting */}
      <section
        aria-labelledby={diagnosticsHeadingId}
        className="rounded-2xl border border-border bg-background p-6"
      >
        <div className="flex flex-col gap-1">
          <h2
            className="text-sm font-medium text-foreground"
            id={diagnosticsHeadingId}
          >
            {t(m.diagnosticsHeading)}
          </h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(m.diagnosticsDescription)}
          </p>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <SaveDiagnosticsButton />
          <Button
            onClick={() => void handleCopySummary()}
            size="compact"
            tone="secondary"
          >
            <Icon
              icon={copiedKey === "summary" ? Tick02Icon : Copy01Icon}
              size={14}
            />
            <span>
              {copiedKey === "summary" ? t(m.copied) : t(m.copySummary)}
            </span>
          </Button>
          <Button
            onClick={() => void handleReportProblem()}
            size="compact"
            tone="ghost"
          >
            <Icon icon={Bug01Icon} size={14} />
            <span>{t(m.reportProblem)}</span>
          </Button>
        </div>

        {reportFeedback ? (
          <p className="mt-2.5 text-xs text-app-success" role="status">
            {t(m.reportProblemCopied)}
          </p>
        ) : null}

        <details className="mt-4 rounded-xl border border-border/70 bg-muted/25 px-4 py-3">
          <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground hover:text-foreground">
            {t(m.technicalDetailsSummary)}
          </summary>
          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2.5 text-xs sm:grid-cols-2">
            {aboutInfo ? (
              <>
                <DiagnosticItem
                  label={t(m.fieldShellVersion)}
                  value={aboutInfo.shellVersion}
                />
                <DiagnosticItem
                  label={t(m.fieldAppVersion)}
                  value={aboutInfo.appVersion}
                />
                <DiagnosticItem
                  label={t(m.fieldChannel)}
                  value={channelLabel}
                />
                <DiagnosticItem
                  label={t(m.fieldPlatform)}
                  value={`${aboutInfo.platform} ${aboutInfo.arch} (${aboutInfo.osRelease})`}
                />
                <DiagnosticItem
                  label={t(m.fieldRuntimeVersions)}
                  value={`${aboutInfo.electronVersion || "—"} / ${aboutInfo.nodeVersion || "—"} / ${aboutInfo.chromeVersion || "—"}`}
                />
                <DiagnosticItem
                  label={t(m.fieldBuildMode)}
                  value={
                    aboutInfo.isPackaged
                      ? t(m.packagedBuildBadge)
                      : t(m.devBuildBadge)
                  }
                />
                <DiagnosticItem
                  label={t(m.fieldServerMode)}
                  value={
                    aboutInfo.serverMode === "local"
                      ? t(m.serverModeLocal)
                      : t(m.serverModeRemote)
                  }
                />
                <DiagnosticItem
                  label={t(m.fieldServerUrl)}
                  value={aboutInfo.serverUrl ?? t(m.notAvailable)}
                />
                <DiagnosticItem
                  label={t(m.fieldComputerId)}
                  value={aboutInfo.computerId ?? t(m.notAvailable)}
                />
                <DiagnosticItem
                  label={t(m.fieldInstallId)}
                  value={aboutInfo.installId ?? t(m.notAvailable)}
                />
                <DiagnosticItem
                  label={t(m.fieldDaemonStatus)}
                  value={`${aboutInfo.daemonRuntime} (${aboutInfo.daemonBridge})`}
                />
                <DiagnosticItem
                  label={t(m.fieldActiveRuns)}
                  value={String(aboutInfo.activeOperations)}
                />
                <DiagnosticItem
                  label={t(m.fieldLastChecked)}
                  value={
                    formatTimestamp(
                      aboutInfo.updateDiagnostics.lastCheckedAt,
                      locale,
                    ) ?? t(m.notAvailable)
                  }
                />
                <DiagnosticItem
                  label={t(m.fieldLastSucceeded)}
                  value={
                    formatTimestamp(
                      aboutInfo.updateDiagnostics.lastSucceededAt,
                      locale,
                    ) ?? t(m.notAvailable)
                  }
                />
                <DiagnosticItem
                  label={t(m.fieldLastManifest)}
                  value={
                    aboutInfo.updateDiagnostics.lastManifestUrl ??
                    aboutInfo.updateFeedUrl
                  }
                />
                <DiagnosticItem
                  label={t(m.fieldConsecutiveFailures)}
                  value={String(
                    aboutInfo.updateDiagnostics.consecutiveFailures,
                  )}
                />
                {aboutInfo.updateDiagnostics.lastError ? (
                  <DiagnosticItem
                    label={t(m.fieldLastError)}
                    value={[
                      aboutInfo.updateDiagnostics.lastErrorCategory,
                      aboutInfo.updateDiagnostics.lastHttpStatus !== undefined
                        ? `HTTP ${aboutInfo.updateDiagnostics.lastHttpStatus}`
                        : undefined,
                      aboutInfo.updateDiagnostics.lastErrorHost,
                      aboutInfo.updateDiagnostics.lastError,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  />
                ) : null}
                {aboutInfo.updateDiagnostics.lastUpdateInstall ? (
                  <DiagnosticItem
                    label={t(m.fieldLastInstalled)}
                    value={`${aboutInfo.updateDiagnostics.lastUpdateInstall.version} (${
                      formatTimestamp(
                        aboutInfo.updateDiagnostics.lastUpdateInstall
                          .installedAt,
                        locale,
                      ) ??
                      aboutInfo.updateDiagnostics.lastUpdateInstall.installedAt
                    })`}
                  />
                ) : null}
              </>
            ) : (
              <>
                <DiagnosticItem
                  label={t(m.fieldBrowserOrigin)}
                  value={browserOrigin || t(m.notAvailable)}
                />
                <DiagnosticItem
                  label={t(m.fieldBrowserLanguage)}
                  value={language}
                />
                <DiagnosticItem
                  label={t(m.fieldUserAgent)}
                  value={
                    typeof navigator !== "undefined"
                      ? navigator.userAgent
                      : t(m.notAvailable)
                  }
                />
              </>
            )}
          </dl>
        </details>
      </section>

      {/* Directories & Data */}
      {pathRows.length > 0 || tenantId ? (
        <section
          aria-labelledby={pathsHeadingId}
          className="rounded-2xl border border-border bg-background p-6"
          data-testid="about-directories-and-data"
        >
          <h2
            className="text-sm font-medium text-foreground"
            id={pathsHeadingId}
          >
            {t(m.pathsHeading)}
          </h2>
          {pathRows.length > 0 ? (
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t(m.pathsDescription)}
            </p>
          ) : null}
          <div className="mt-4 divide-y divide-border/60">
            {pathRows.map((row) => (
              <div
                className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                key={row.key}
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {row.label}
                  </p>
                  <p className="text-xs text-muted-foreground">{row.hint}</p>
                  <code
                    className="mt-1 block truncate font-mono text-[11px] text-muted-foreground"
                    title={row.value}
                  >
                    {row.value}
                  </code>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    onClick={() => {
                      void copyText(row.value).then((ok) => {
                        if (ok) markCopied(`path:${row.key}`);
                      });
                    }}
                    size="compact"
                    tone="ghost"
                  >
                    <Icon
                      icon={
                        copiedKey === `path:${row.key}`
                          ? Tick02Icon
                          : Copy01Icon
                      }
                      size={13}
                    />
                    <span>
                      {copiedKey === `path:${row.key}`
                        ? t(m.copied)
                        : t(m.copyPath)}
                    </span>
                  </Button>
                  <Button
                    onClick={() => void handleRevealPath(row.key)}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={Folder01Icon} size={13} />
                    <span>{t(m.openFolder)}</span>
                  </Button>
                </div>
              </div>
            ))}
            {tenantId ? (
              <div className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(m.dataMigrationRowTitle)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t(m.dataMigrationRowHint)}
                  </p>
                </div>
                <Link
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 self-start rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:self-center"
                  data-testid="about-data-migration-link"
                  to={`/t/${encodeURIComponent(tenantId)}/settings/data`}
                >
                  <span>{t(m.dataMigrationRowAction)}</span>
                  <Icon icon={ArrowRight01Icon} size={13} />
                </Link>
              </div>
            ) : null}
          </div>
          {pathError ? (
            <p
              className="mt-3 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {pathError}
            </p>
          ) : null}
        </section>
      ) : null}

      {/* Project & Links */}
      <section
        aria-labelledby={linksHeadingId}
        className="rounded-2xl border border-border bg-background p-6"
      >
        <h2 className="text-sm font-medium text-foreground" id={linksHeadingId}>
          {t(m.linksHeading)}
        </h2>
        <div className="mt-4 divide-y divide-border/60">
          <div className="flex flex-col gap-2 pb-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(m.linkGitHub)}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(m.linkGitHubHint)}
              </p>
            </div>
            <Button
              onClick={() => void handleOpenLink("repo", GITHUB_REPO_URL)}
              size="compact"
              tone="secondary"
            >
              <span>{t(m.open)}</span>
              <Icon icon={ArrowUpRight01Icon} size={13} />
            </Button>
          </div>
          <div className="flex flex-col gap-2 pt-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(m.linkReleases)}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(m.linkReleasesHint)}
              </p>
            </div>
            <Button
              onClick={() =>
                void handleOpenLink("releases", GITHUB_RELEASES_URL)
              }
              size="compact"
              tone="secondary"
            >
              <span>{t(m.open)}</span>
              <Icon icon={ArrowUpRight01Icon} size={13} />
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}

function DiagnosticItem({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium text-muted-foreground">{label}</dt>
      <dd
        className="mt-0.5 break-all font-mono text-[11px] text-foreground"
        title={value}
      >
        {value}
      </dd>
    </div>
  );
}
