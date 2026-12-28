import "@/app/library-surface.css";
import {
  AlertCircleIcon,
  ArrowUpRight01Icon,
  Bug01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download01Icon,
  File02Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { isRecord } from "@linger/service-kit";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { UpstreamAttributionInline } from "@/components/upstream-attribution";
import { UpstreamAttributionAboutCard } from "@/components/upstream-attribution/about-card";
import type {
  DesktopAboutApi,
  DesktopAboutInfo,
  DesktopAboutLinkTarget,
  DesktopAboutPathTarget,
  DesktopReleaseChannel,
  DesktopUpdateApi,
  DesktopUpdateCheckIntervalMinutes,
  DesktopUpdateDiagnosticsSnapshot,
  DesktopUpdatePreferencesPatch,
  DesktopUpdateState,
} from "@/features/auth/desktop-update";
import {
  beginDesktopUpdateDownloadCancel,
  openDesktopUpdatePanel,
  settleDesktopUpdateDownloadCancel,
  subscribeDesktopUpdateDownloadCanceled,
} from "@/features/desktop-update/desktop-update-panel-trigger";
import { desktopUpdateMessages } from "@/features/desktop-update/desktop-update.messages";
import { AboutEvolutionAtlasButton } from "@/features/evolution-atlas/about-evolution-atlas-button";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { AboutWrappedButton } from "@/features/wrapped-lingerx/about-wrapped-button";
import { formatLocale, type Language, type Translate } from "@/i18n/language";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { AboutDirectoriesSection } from "./about-data-migration-row";
import {
  aboutActionMessages,
  aboutSettingsMessages as m,
} from "./about-settings.messages";
import { aboutDiagnosticsI18nMessages as diagnosticsMessages } from "./about-diagnostics-i18n.messages";
import { DesktopUpdatesSettings } from "./desktop-updates-settings";
import { SaveDiagnosticsButton } from "./save-diagnostics-button";
import { SettingsPageHeading } from "./settings-page-heading";

const LazyDesktopUpdateTimeMachinePanel = lazy(() =>
  import("./desktop-update-time-machine-panel").then((mod) => ({
    default: mod.DesktopUpdateTimeMachinePanel,
  })),
);

const LazyAboutChangelogDialog = lazy(() =>
  import("./about-changelog-dialog").then((mod) => ({
    default: mod.AboutChangelogDialog,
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

const DAEMON_RUNTIME_MESSAGES = {
  stopped: diagnosticsMessages.daemonRuntimeStopped,
  starting: diagnosticsMessages.daemonRuntimeStarting,
  ready: diagnosticsMessages.daemonRuntimeReady,
  draining: diagnosticsMessages.daemonRuntimeDraining,
  crashed: diagnosticsMessages.daemonRuntimeCrashed,
} as const;

const DAEMON_BRIDGE_MESSAGES = {
  online: diagnosticsMessages.daemonBridgeOnline,
  offline: diagnosticsMessages.daemonBridgeOffline,
  connecting: diagnosticsMessages.daemonBridgeConnecting,
  reconnecting: diagnosticsMessages.daemonBridgeReconnecting,
  disconnected: diagnosticsMessages.daemonBridgeDisconnected,
  disabled: diagnosticsMessages.daemonBridgeDisabled,
  auth_failed: diagnosticsMessages.daemonBridgeAuthFailed,
  identity_conflict: diagnosticsMessages.daemonBridgeIdentityConflict,
  upgrade_required: diagnosticsMessages.daemonBridgeUpgradeRequired,
} as const;

const LAST_ERROR_CATEGORY_MESSAGES = {
  timeout: diagnosticsMessages.lastErrorTimeout,
  dns: diagnosticsMessages.lastErrorDns,
  http_403: diagnosticsMessages.lastErrorHttp403,
  http_4xx: diagnosticsMessages.lastErrorHttp4xx,
  http_5xx: diagnosticsMessages.lastErrorHttp5xx,
  redirect_blocked: diagnosticsMessages.lastErrorRedirectBlocked,
  restricted_ip: diagnosticsMessages.lastErrorRestrictedIp,
  tls: diagnosticsMessages.lastErrorTls,
  network: diagnosticsMessages.lastErrorNetwork,
  manifest: diagnosticsMessages.lastErrorManifest,
  http: diagnosticsMessages.lastErrorHttp,
  verification: diagnosticsMessages.lastErrorVerification,
  unknown: diagnosticsMessages.lastErrorUnknown,
} as const;

function localizeDiagnosticStatus(
  value: string,
  messages: Readonly<Record<string, Parameters<Translate>[0]>>,
  t: Translate,
): string {
  if (typeof value !== "string") return "";
  return Object.hasOwn(messages, value) ? t(messages[value]!) : value;
}

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeOptionalText(value: unknown): string | undefined {
  const trimmed = normalizeText(value);
  return trimmed || undefined;
}

function isActiveUpdateOperationState(
  state: DesktopUpdateState | undefined,
): boolean {
  return (
    state?.kind === "checking" ||
    state?.kind === "downloading" ||
    state?.kind === "waiting" ||
    state?.kind === "installing"
  );
}

const VALID_UPDATE_CHECK_INTERVALS = new Set<number>([60, 360, 720, 1440]);

function normalizeReleaseChannel(
  channel: string,
): DesktopReleaseChannel | null {
  if (channel === "stable" || channel === "daily" || channel === "latest") {
    return channel;
  }
  if (channel === "beta") return "daily";
  if (channel === "canary") return "latest";
  return null;
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function canonicalizeHttpUrlForComparison(raw: string): string | null {
  const trimmed = raw.trim();
  const parsed = parseHttpUrl(trimmed);
  if (!parsed) return null;
  // Preserve exact pathname (including trailing slash), search query (including
  // a bare `?`), and hash (including a bare `#`); only normalize scheme + host
  // case via URL.origin while keeping explicit root trailing-slash differences
  // distinct.
  const withoutOrigin = trimmed.replace(/^[a-z]+:\/\/[^/?#]+/i, "");
  const pathPart =
    parsed.pathname === "/" && !withoutOrigin.startsWith("/")
      ? ""
      : parsed.pathname;
  const hashIndex = withoutOrigin.indexOf("#");
  const hasHash = hashIndex >= 0;
  const beforeHash = hasHash
    ? withoutOrigin.slice(0, hashIndex)
    : withoutOrigin;
  const hasQuery = beforeHash.includes("?");
  const searchPart = parsed.search || (hasQuery ? "?" : "");
  const hashPart = parsed.hash || (hasHash ? "#" : "");
  const authPrefix =
    parsed.username || parsed.password
      ? `${parsed.username}:${parsed.password}@`
      : "";
  return `${authPrefix}${parsed.origin}${pathPart}${searchPart}${hashPart}`;
}

function httpUrlsMatch(actual: string, expected: string): boolean {
  const actualCanonical = canonicalizeHttpUrlForComparison(actual);
  const expectedCanonical = canonicalizeHttpUrlForComparison(expected);
  return actualCanonical !== null && actualCanonical === expectedCanonical;
}

function isValidPreferencesResponse(
  value: unknown,
  patch: DesktopUpdatePreferencesPatch,
): value is DesktopAboutInfo {
  if (!isRecord(value)) return false;
  const validChannel =
    value.channel === "stable" ||
    value.channel === "daily" ||
    value.channel === "latest";
  const validVersion =
    typeof value.appVersion === "string" && value.appVersion.trim().length > 0;
  if (!validChannel || !validVersion) return false;
  if (
    value.updateFeedFromEnv !== undefined &&
    typeof value.updateFeedFromEnv !== "boolean"
  ) {
    return false;
  }
  const envFeedOverride = value.updateFeedFromEnv === true;
  if (patch.channel !== undefined) {
    const expectedChannel = normalizeReleaseChannel(patch.channel);
    if (!expectedChannel || value.channel !== expectedChannel) {
      return false;
    }
  }
  if (
    patch.autoCheckUpdates !== undefined &&
    value.autoCheckUpdates !== patch.autoCheckUpdates
  ) {
    return false;
  }
  if (
    patch.autoDownloadUpdates !== undefined &&
    value.autoDownloadUpdates !== patch.autoDownloadUpdates
  ) {
    return false;
  }
  if (
    patch.autoInstallUpdatesWhenIdle !== undefined &&
    value.autoInstallUpdatesWhenIdle !== patch.autoInstallUpdatesWhenIdle
  ) {
    return false;
  }
  if (
    patch.updateCheckIntervalMinutes !== undefined &&
    (typeof value.updateCheckIntervalMinutes !== "number" ||
      !VALID_UPDATE_CHECK_INTERVALS.has(value.updateCheckIntervalMinutes) ||
      value.updateCheckIntervalMinutes !== patch.updateCheckIntervalMinutes)
  ) {
    return false;
  }
  const isSourcePatch =
    patch.channel !== undefined ||
    patch.updateFeedUrl !== undefined ||
    patch.updateMirrorUrl !== undefined;
  if (isSourcePatch) {
    if (
      typeof value.updateFeedUrl !== "string" ||
      parseHttpUrl(value.updateFeedUrl) === null
    ) {
      return false;
    }
    if (
      value.customUpdateFeedUrl !== undefined &&
      value.customUpdateFeedUrl !== null &&
      (typeof value.customUpdateFeedUrl !== "string" ||
        (value.customUpdateFeedUrl.trim().length > 0 &&
          parseHttpUrl(value.customUpdateFeedUrl) === null))
    ) {
      return false;
    }
    if (
      value.updateMirrorUrl !== undefined &&
      value.updateMirrorUrl !== null &&
      (typeof value.updateMirrorUrl !== "string" ||
        (value.updateMirrorUrl.trim().length > 0 &&
          parseHttpUrl(value.updateMirrorUrl) === null))
    ) {
      return false;
    }
  }
  if (patch.updateMirrorUrl !== undefined) {
    if (
      patch.updateMirrorUrl === null ||
      patch.updateMirrorUrl.trim().length === 0
    ) {
      if (
        value.updateMirrorUrl !== undefined &&
        value.updateMirrorUrl !== null &&
        (typeof value.updateMirrorUrl !== "string" ||
          value.updateMirrorUrl.trim().length > 0)
      ) {
        return false;
      }
    } else if (
      typeof value.updateMirrorUrl !== "string" ||
      !httpUrlsMatch(value.updateMirrorUrl, patch.updateMirrorUrl)
    ) {
      return false;
    }
  }
  if (patch.updateFeedUrl !== undefined) {
    if (
      patch.updateFeedUrl === null ||
      patch.updateFeedUrl.trim().length === 0
    ) {
      if (
        value.customUpdateFeedUrl !== undefined &&
        value.customUpdateFeedUrl !== null &&
        (typeof value.customUpdateFeedUrl !== "string" ||
          value.customUpdateFeedUrl.trim().length > 0)
      ) {
        return false;
      }
      if (!envFeedOverride) {
        if (
          typeof value.defaultUpdateFeedUrl !== "string" ||
          !httpUrlsMatch(
            value.updateFeedUrl as string,
            value.defaultUpdateFeedUrl,
          )
        ) {
          return false;
        }
      }
    } else {
      if (
        typeof value.customUpdateFeedUrl !== "string" ||
        !httpUrlsMatch(value.customUpdateFeedUrl, patch.updateFeedUrl)
      ) {
        return false;
      }
      if (
        !envFeedOverride &&
        !httpUrlsMatch(value.updateFeedUrl as string, patch.updateFeedUrl)
      ) {
        return false;
      }
    }
  } else if (isSourcePatch && !envFeedOverride) {
    const expectedEffectiveFeed =
      typeof value.customUpdateFeedUrl === "string" &&
      value.customUpdateFeedUrl.trim().length > 0
        ? value.customUpdateFeedUrl
        : typeof value.defaultUpdateFeedUrl === "string"
          ? value.defaultUpdateFeedUrl
          : null;
    if (
      expectedEffectiveFeed === null ||
      !httpUrlsMatch(value.updateFeedUrl as string, expectedEffectiveFeed)
    ) {
      return false;
    }
  }
  return true;
}

function failureStateSignature(state: DesktopUpdateState | undefined): string {
  if (!state || state.kind !== "failed") return "";
  return [
    state.phase ?? "",
    state.errorCode ?? "",
    state.errorKind ?? "",
    state.version ?? "",
    state.error ?? "",
    state.attempts ?? "",
    state.resumedBytes ?? "",
  ].join("|");
}

function normalizeAboutInfo(raw: DesktopAboutInfo): DesktopAboutInfo {
  const rawDiag = isRecord(raw.updateDiagnostics)
    ? raw.updateDiagnostics
    : undefined;
  const rawLastInstall =
    rawDiag && isRecord(rawDiag.lastUpdateInstall)
      ? rawDiag.lastUpdateInstall
      : undefined;
  const rawRollback = isRecord(raw.rollbackNotice)
    ? raw.rollbackNotice
    : undefined;
  const rawPaths = isRecord(raw.paths) ? raw.paths : undefined;
  const appVersion = normalizeText(raw.appVersion);
  const shellVersion = normalizeText(raw.shellVersion);
  const normalizedChannel: DesktopReleaseChannel =
    raw.channel === "stable" ||
    raw.channel === "daily" ||
    raw.channel === "latest"
      ? raw.channel
      : "stable";
  const normalizedPlatform: DesktopAboutInfo["platform"] =
    raw.platform === "darwin" ||
    raw.platform === "win32" ||
    raw.platform === "linux"
      ? raw.platform
      : "darwin";

  return {
    ...raw,
    shellVersion,
    appVersion,
    electronVersion: normalizeText(raw.electronVersion),
    nodeVersion: normalizeText(raw.nodeVersion),
    chromeVersion: normalizeText(raw.chromeVersion),
    platform: normalizedPlatform,
    arch: normalizeText(raw.arch),
    osRelease: normalizeText(raw.osRelease),
    channel: normalizedChannel,
    updateFeedUrl: normalizeText(raw.updateFeedUrl),
    defaultUpdateFeedUrl: normalizeText(raw.defaultUpdateFeedUrl),
    customUpdateFeedUrl: normalizeOptionalText(raw.customUpdateFeedUrl),
    updateMirrorUrl: normalizeOptionalText(raw.updateMirrorUrl),
    serverUrl: normalizeOptionalText(raw.serverUrl),
    computerId: normalizeOptionalText(raw.computerId),
    installId: normalizeOptionalText(raw.installId),
    daemonRuntime: normalizeText(raw.daemonRuntime),
    daemonBridge: normalizeText(raw.daemonBridge),
    paths: rawPaths
      ? {
          userData: normalizeText(rawPaths.userData),
          configFile: normalizeText(rawPaths.configFile),
          logsDir: normalizeText(rawPaths.logsDir),
          updatesDir: normalizeText(rawPaths.updatesDir),
          localHome: normalizeOptionalText(rawPaths.localHome),
        }
      : (undefined as unknown as DesktopAboutInfo["paths"]),
    updateDiagnostics: rawDiag
      ? {
          lastCheckedAt: normalizeOptionalText(rawDiag.lastCheckedAt),
          lastSucceededAt: normalizeOptionalText(rawDiag.lastSucceededAt),
          lastChannel:
            rawDiag.lastChannel === "stable" ||
            rawDiag.lastChannel === "daily" ||
            rawDiag.lastChannel === "latest"
              ? rawDiag.lastChannel
              : undefined,
          lastManifestUrl: normalizeOptionalText(rawDiag.lastManifestUrl),
          consecutiveFailures:
            typeof rawDiag.consecutiveFailures === "number" &&
            Number.isFinite(rawDiag.consecutiveFailures)
              ? rawDiag.consecutiveFailures
              : 0,
          suppressedFailures:
            typeof rawDiag.suppressedFailures === "number" &&
            Number.isFinite(rawDiag.suppressedFailures)
              ? rawDiag.suppressedFailures
              : 0,
          escalated: rawDiag.escalated === true,
          lastError: normalizeOptionalText(rawDiag.lastError),
          lastErrorCategory: normalizeOptionalText(rawDiag.lastErrorCategory),
          lastErrorHost: normalizeOptionalText(rawDiag.lastErrorHost),
          lastHttpStatus:
            typeof rawDiag.lastHttpStatus === "number" &&
            Number.isFinite(rawDiag.lastHttpStatus)
              ? rawDiag.lastHttpStatus
              : undefined,
          lastUpdateInstall: rawLastInstall
            ? {
                version: normalizeText(rawLastInstall.version),
                installedAt: normalizeText(rawLastInstall.installedAt),
                forced:
                  typeof rawLastInstall.forced === "boolean"
                    ? rawLastInstall.forced
                    : undefined,
                recoveredAt: normalizeOptionalText(rawLastInstall.recoveredAt),
              }
            : undefined,
        }
      : (undefined as unknown as DesktopUpdateDiagnosticsSnapshot),
    rollbackNotice: rawRollback
      ? {
          fromVersion: normalizeText(rawRollback.fromVersion),
          toVersion: normalizeText(rawRollback.toVersion) || appVersion,
          reason: normalizeText(rawRollback.reason),
        }
      : undefined,
  };
}

function readUpdateDiagnostics(
  aboutInfo: DesktopAboutInfo | undefined,
): DesktopUpdateDiagnosticsSnapshot | undefined {
  if (!aboutInfo || !isRecord(aboutInfo.updateDiagnostics)) {
    return undefined;
  }
  return aboutInfo.updateDiagnostics;
}

function readAboutPaths(
  aboutInfo: DesktopAboutInfo | undefined,
): DesktopAboutInfo["paths"] | undefined {
  if (!aboutInfo || !isRecord(aboutInfo.paths)) {
    return undefined;
  }
  return aboutInfo.paths;
}

export function formatDaemonStatus(
  daemonRuntime: string,
  daemonBridge: string,
  language: Language,
  t: Translate,
): string {
  const runtime = localizeDiagnosticStatus(
    daemonRuntime,
    DAEMON_RUNTIME_MESSAGES,
    t,
  );
  const bridge = localizeDiagnosticStatus(
    daemonBridge,
    DAEMON_BRIDGE_MESSAGES,
    t,
  );
  return language === "zh-CN"
    ? `${runtime}（${bridge}）`
    : `${runtime} (${bridge})`;
}

export function formatLastErrorCategory(
  category: string | undefined,
  t: Translate,
): string | undefined {
  if (!category) return undefined;
  return localizeDiagnosticStatus(category, LAST_ERROR_CATEGORY_MESSAGES, t);
}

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
  if (typeof iso !== "string" || !iso) return undefined;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    return getTimestampFormatter(locale).format(new Date(parsed));
  } catch {
    return iso;
  }
}

function formatTimeOnly(
  iso: string | undefined,
  locale: string,
): string | undefined {
  if (typeof iso !== "string" || !iso) return undefined;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return undefined;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeStyle: "medium",
    }).format(new Date(parsed));
  } catch {
    return undefined;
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
        updateState.kind === "failed"
          ? `${updateState.phase === "check" ? "check_failed" : "failed"}${
              updateState.version ? ` (${updateState.version})` : ""
            } (${updateState.error})`
          : "version" in updateState
            ? `${updateState.kind} (${updateState.version})`
            : updateState.kind;
      lines.push(`Update state: ${stateDetail}`);
    }
    const diag = readUpdateDiagnostics(aboutInfo);
    if (diag?.lastCheckedAt) {
      lines.push(`Last update check: ${diag.lastCheckedAt}`);
    }
    const consecutiveFailures =
      typeof diag?.consecutiveFailures === "number"
        ? diag.consecutiveFailures
        : 0;
    if (consecutiveFailures > 0 || diag?.lastError) {
      const parts = [
        `failures=${consecutiveFailures}`,
        diag?.lastErrorCategory ? `category=${diag.lastErrorCategory}` : "",
        diag?.lastHttpStatus !== undefined
          ? `status=${diag.lastHttpStatus}`
          : "",
        diag?.lastErrorHost ? `host=${diag.lastErrorHost}` : "",
      ].filter(Boolean);
      lines.push(
        `Update diagnostics: ${parts.join(", ")}${diag?.lastError ? ` — ${diag.lastError}` : ""}`,
      );
    }
    if (isRecord(aboutInfo.rollbackNotice)) {
      lines.push(
        `Rollback notice: ${aboutInfo.rollbackNotice.fromVersion ?? ""} -> ${aboutInfo.rollbackNotice.toVersion ?? ""} (${aboutInfo.rollbackNotice.reason ?? ""})`,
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
  const { tenantId } = useParams();
  const interfaceMode = useInterfaceMode();
  const isEveryday = Boolean(interfaceMode?.simple);
  const locale = formatLocale(language);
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
  const [cancelDownloadBusy, setCancelDownloadBusy] = useState(false);
  const [cancelDownloadRequested, setCancelDownloadRequested] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [manualChecking, setManualChecking] = useState(false);
  const [manualCheckResult, setManualCheckResult] = useState<{
    readonly kind: "up-to-date" | "failed" | "found";
    readonly checkedAt: string;
  } | null>(null);
  const checkIpcInFlightRef = useRef(false);
  const checkLockSeqRef = useRef(0);
  const manualCheckPendingResultRef = useRef(false);
  const mountedRef = useRef(true);
  const prefsRequestSeqRef = useRef(0);
  const prefsInFlightPatchRef = useRef<string | null>(null);
  const prefEpochRef = useRef(0);
  const aboutInfoSeqRef = useRef(0);
  const actionInFlightRef = useRef(false);
  const cancelDownloadInFlightRef = useRef(false);
  const cancelDownloadSeqRef = useRef(0);
  const downloadCanceledDuringActionRef = useRef(false);
  const downloadCanceledDuringCheckRef = useRef(false);
  const canceledActionSeqRef = useRef<number | null>(null);
  const canceledActionGenRef = useRef<number | null>(null);
  const canceledCheckSeqRef = useRef<number | null>(null);
  const canceledCheckGenRef = useRef<number | null>(null);
  const downloadEpochRef = useRef(0);
  const canceledDownloadEpochRef = useRef<number | null>(null);
  const actionSeqRef = useRef(0);
  const failureReportSeqRef = useRef(0);
  const restartingRef = useRef(false);
  const latestUpdateStateRef = useRef<DesktopUpdateState | undefined>(
    undefined,
  );
  const [restarting, setRestarting] = useState(false);
  const [restartFailed, setRestartFailed] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [reportFeedback, setReportFeedback] = useState(false);
  const [pathError, setPathError] = useState<string | null>(null);
  const [mirrorDraft, setMirrorDraft] = useState("");
  const [feedDraft, setFeedDraft] = useState("");
  const [changelogOpen, setChangelogOpen] = useState(false);

  const updatesHeadingId = useId();
  const channelLabelId = useId();
  const intervalLabelId = useId();
  const diagnosticsHeadingId = useId();
  const pathsHeadingId = useId();
  const linksHeadingId = useId();

  useEffect(() => {
    mountedRef.current = true;
    const aboutApi = host.about;
    const updateApi = host.update;
    let active = true;
    let draftsSeeded = false;

    const refreshAbout = () => {
      if (
        typeof aboutApi?.getInfo !== "function" ||
        prefsInFlightPatchRef.current !== null
      ) {
        return;
      }
      const seq = ++aboutInfoSeqRef.current;
      const prefEpoch = prefEpochRef.current;
      void aboutApi
        .getInfo()
        .then((next) => {
          if (
            !active ||
            seq !== aboutInfoSeqRef.current ||
            prefEpoch !== prefEpochRef.current ||
            prefsInFlightPatchRef.current !== null ||
            !isRecord(next)
          ) {
            return;
          }
          const normalized = normalizeAboutInfo(next);
          setAboutInfo(normalized);
          if (!draftsSeeded) {
            draftsSeeded = true;
            setMirrorDraft(normalized.updateMirrorUrl ?? "");
            setFeedDraft(normalized.customUpdateFeedUrl ?? "");
          }
        })
        .catch(() => undefined);
    };

    refreshAbout();

    let receivedLiveState = false;
    if (typeof updateApi?.getState === "function") {
      void updateApi
        .getState()
        .then((next) => {
          if (!active || receivedLiveState || !next) return;
          const previousKind = latestUpdateStateRef.current?.kind;
          if (next.kind === "downloading" && previousKind !== "downloading") {
            downloadEpochRef.current += 1;
            canceledDownloadEpochRef.current = null;
            setCancelDownloadRequested(false);
          } else if (next.kind !== "downloading") {
            canceledDownloadEpochRef.current = null;
            setCancelDownloadRequested(false);
          }
          latestUpdateStateRef.current = next;
          setUpdateState(next);
        })
        .catch(() => undefined);
    }

    const offState =
      typeof updateApi?.onState === "function"
        ? updateApi.onState((next) => {
            if (!active || !next) return;
            receivedLiveState = true;
            const previousState = latestUpdateStateRef.current;
            const previousKind = previousState?.kind;
            const isNewFailureReport =
              next.kind === "failed" &&
              (previousKind !== "failed" ||
                failureStateSignature(next) !==
                  failureStateSignature(previousState));
            if (isNewFailureReport) {
              failureReportSeqRef.current += 1;
            }
            if (next.kind === "downloading" && previousKind !== "downloading") {
              downloadEpochRef.current += 1;
              canceledDownloadEpochRef.current = null;
              setCancelDownloadRequested(false);
              if (cancelDownloadInFlightRef.current) {
                cancelDownloadSeqRef.current += 1;
                cancelDownloadInFlightRef.current = false;
                setCancelDownloadBusy(false);
              }
            } else if (next.kind !== "downloading") {
              canceledDownloadEpochRef.current = null;
              setCancelDownloadRequested(false);
              if (cancelDownloadInFlightRef.current) {
                cancelDownloadSeqRef.current += 1;
                cancelDownloadInFlightRef.current = false;
                setCancelDownloadBusy(false);
              }
            }
            if (next.kind === "idle" || next.kind === "failed") {
              const downloadCanceledToIdle =
                previousKind === "downloading" && next.kind === "idle";
              let releasedAny = false;
              if (
                actionInFlightRef.current &&
                (downloadCanceledToIdle ||
                  downloadCanceledDuringActionRef.current ||
                  canceledActionSeqRef.current === actionSeqRef.current)
              ) {
                actionSeqRef.current += 1;
                actionInFlightRef.current = false;
                downloadCanceledDuringActionRef.current = false;
                canceledActionSeqRef.current = null;
                canceledActionGenRef.current = null;
                releasedAny = true;
              }
              if (
                checkIpcInFlightRef.current &&
                (downloadCanceledToIdle ||
                  downloadCanceledDuringCheckRef.current ||
                  canceledCheckSeqRef.current === checkLockSeqRef.current)
              ) {
                checkLockSeqRef.current += 1;
                checkIpcInFlightRef.current = false;
                downloadCanceledDuringCheckRef.current = false;
                canceledCheckSeqRef.current = null;
                canceledCheckGenRef.current = null;
                manualCheckPendingResultRef.current = false;
                setManualChecking(false);
                releasedAny = true;
              }
              if (
                releasedAny &&
                !actionInFlightRef.current &&
                !checkIpcInFlightRef.current
              ) {
                setActionBusy(false);
              }
            }
            latestUpdateStateRef.current = next;
            setUpdateState(next);
            if (next.kind !== "failed" || isNewFailureReport) {
              setActionError(null);
            }
            if (manualCheckPendingResultRef.current) {
              if (
                next.kind === "available" ||
                next.kind === "downloading" ||
                next.kind === "ready" ||
                next.kind === "waiting"
              ) {
                manualCheckPendingResultRef.current = false;
                setManualChecking(false);
                setManualCheckResult({
                  kind: "found",
                  checkedAt: new Date().toISOString(),
                });
                openDesktopUpdatePanel({ mode: "sheet" });
              } else if (next.kind === "failed") {
                manualCheckPendingResultRef.current = false;
                setManualChecking(false);
                setManualCheckResult({
                  kind: "failed",
                  checkedAt: new Date().toISOString(),
                });
              } else if (
                next.kind === "idle" &&
                (!checkIpcInFlightRef.current || previousKind === "checking")
              ) {
                manualCheckPendingResultRef.current = false;
                setManualChecking(false);
                setManualCheckResult({
                  kind: "up-to-date",
                  checkedAt: new Date().toISOString(),
                });
              }
            }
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

    const offExternalCancel = subscribeDesktopUpdateDownloadCanceled(
      (event) => {
        if (!active || event.source === "about") return;
        if (event.phase === "started") {
          if (actionInFlightRef.current) {
            canceledActionSeqRef.current = actionSeqRef.current;
            canceledActionGenRef.current = event.gen;
          }
          if (checkIpcInFlightRef.current) {
            canceledCheckSeqRef.current = checkLockSeqRef.current;
            canceledCheckGenRef.current = event.gen;
          }
          return;
        }
        if (event.phase === "failed") {
          if (
            canceledActionGenRef.current === event.gen &&
            !downloadCanceledDuringActionRef.current
          ) {
            canceledActionSeqRef.current = null;
            canceledActionGenRef.current = null;
          }
          if (
            canceledCheckGenRef.current === event.gen &&
            !downloadCanceledDuringCheckRef.current
          ) {
            canceledCheckSeqRef.current = null;
            canceledCheckGenRef.current = null;
          }
          return;
        }
        const settledAfterCancel =
          latestUpdateStateRef.current?.kind === "idle" ||
          latestUpdateStateRef.current?.kind === "failed";
        if (
          actionInFlightRef.current &&
          canceledActionGenRef.current === event.gen &&
          canceledActionSeqRef.current === actionSeqRef.current
        ) {
          if (settledAfterCancel) {
            actionSeqRef.current += 1;
            actionInFlightRef.current = false;
            downloadCanceledDuringActionRef.current = false;
            canceledActionSeqRef.current = null;
            canceledActionGenRef.current = null;
          } else {
            downloadCanceledDuringActionRef.current = true;
          }
        }
        if (
          checkIpcInFlightRef.current &&
          canceledCheckGenRef.current === event.gen &&
          canceledCheckSeqRef.current === checkLockSeqRef.current
        ) {
          if (settledAfterCancel) {
            checkLockSeqRef.current += 1;
            checkIpcInFlightRef.current = false;
            downloadCanceledDuringCheckRef.current = false;
            canceledCheckSeqRef.current = null;
            canceledCheckGenRef.current = null;
            manualCheckPendingResultRef.current = false;
            if (mountedRef.current) {
              setManualChecking(false);
            }
          } else {
            downloadCanceledDuringCheckRef.current = true;
          }
        }
        if (
          settledAfterCancel &&
          mountedRef.current &&
          !actionInFlightRef.current &&
          !checkIpcInFlightRef.current
        ) {
          setActionBusy(false);
        }
      },
    );

    return () => {
      active = false;
      mountedRef.current = false;
      offState?.();
      offExternalCancel();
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
    const isSourceChange =
      patch.channel !== undefined ||
      patch.updateFeedUrl !== undefined ||
      patch.updateMirrorUrl !== undefined;
    if (
      isSourceChange &&
      (checkIpcInFlightRef.current ||
        actionInFlightRef.current ||
        cancelDownloadInFlightRef.current ||
        isActiveUpdateOperationState(latestUpdateStateRef.current))
    ) {
      return;
    }
    const patchKey = JSON.stringify(patch);
    if (prefsInFlightPatchRef.current === patchKey) return;
    const seq = ++prefsRequestSeqRef.current;
    prefEpochRef.current += 1;
    aboutInfoSeqRef.current += 1;
    prefsInFlightPatchRef.current = patchKey;
    setSavingPrefs(true);
    setPrefMessage(null);
    try {
      const updated = await host.update.setPreferences(patch);
      if (!mountedRef.current || seq !== prefsRequestSeqRef.current) return;
      if (!isValidPreferencesResponse(updated, patch)) {
        setPrefMessage({ tone: "error", text: t(m.savePreferencesFailed) });
        return;
      }
      const normalized = normalizeAboutInfo(updated);
      prefEpochRef.current += 1;
      aboutInfoSeqRef.current += 1;
      setAboutInfo(normalized);
      if (patch.updateMirrorUrl !== undefined) {
        setMirrorDraft(normalized.updateMirrorUrl ?? "");
      }
      if (patch.updateFeedUrl !== undefined) {
        setFeedDraft(normalized.customUpdateFeedUrl ?? "");
      }
      setPrefMessage({ tone: "ok", text: t(m.savedFeedback) });
      if (isSourceChange) {
        setManualCheckResult(null);
        setActionError(null);
      }
    } catch {
      if (!mountedRef.current || seq !== prefsRequestSeqRef.current) return;
      setPrefMessage({ tone: "error", text: t(m.savePreferencesFailed) });
    } finally {
      if (seq === prefsRequestSeqRef.current) {
        prefsInFlightPatchRef.current = null;
        if (mountedRef.current) {
          setSavingPrefs(false);
        }
      }
    }
  };

  const runUpdateAction = async (fn: (() => Promise<void>) | undefined) => {
    if (
      !fn ||
      actionInFlightRef.current ||
      checkIpcInFlightRef.current ||
      prefsInFlightPatchRef.current !== null
    ) {
      return;
    }
    const failureSeqBefore = failureReportSeqRef.current;
    const actionSeq = ++actionSeqRef.current;
    downloadCanceledDuringActionRef.current = false;
    canceledActionSeqRef.current = null;
    canceledActionGenRef.current = null;
    actionInFlightRef.current = true;
    setActionError(null);
    setActionBusy(true);
    try {
      await fn();
      if (actionSeqRef.current !== actionSeq) return;
      if (
        typeof host.about?.getInfo === "function" &&
        prefsInFlightPatchRef.current === null
      ) {
        const seq = ++aboutInfoSeqRef.current;
        const prefEpoch = prefEpochRef.current;
        const refreshed = await host.about.getInfo().catch(() => undefined);
        if (
          mountedRef.current &&
          actionSeqRef.current === actionSeq &&
          seq === aboutInfoSeqRef.current &&
          prefEpoch === prefEpochRef.current &&
          prefsInFlightPatchRef.current === null &&
          isRecord(refreshed)
        ) {
          setAboutInfo(normalizeAboutInfo(refreshed));
        }
      }
    } catch {
      if (actionSeqRef.current !== actionSeq) return;
      const reportedViaState =
        failureReportSeqRef.current > failureSeqBefore &&
        latestUpdateStateRef.current?.kind === "failed";
      if (
        mountedRef.current &&
        !reportedViaState &&
        !downloadCanceledDuringActionRef.current
      ) {
        setActionError(t(desktopUpdateMessages.actionFailed));
      }
    } finally {
      if (actionSeqRef.current === actionSeq) {
        actionInFlightRef.current = false;
        downloadCanceledDuringActionRef.current = false;
        if (canceledActionSeqRef.current === actionSeq) {
          canceledActionSeqRef.current = null;
          canceledActionGenRef.current = null;
        }
        if (
          mountedRef.current &&
          !actionInFlightRef.current &&
          !checkIpcInFlightRef.current
        ) {
          setActionBusy(false);
        }
      }
    }
  };

  const handleCancelDownload = async () => {
    const cancelFn = host.update?.cancelDownload;
    const activeState = latestUpdateStateRef.current;
    const isNonCancellableScope =
      activeState?.kind === "downloading" &&
      (activeState.scope === "web" || activeState.scope === "backend");
    const currentDownloadEpoch = downloadEpochRef.current;
    if (
      !cancelFn ||
      isNonCancellableScope ||
      cancelDownloadInFlightRef.current ||
      canceledDownloadEpochRef.current === currentDownloadEpoch
    ) {
      return;
    }
    const failureSeqBefore = failureReportSeqRef.current;
    const cancelSeq = ++cancelDownloadSeqRef.current;
    const activeActionSeq = actionInFlightRef.current
      ? actionSeqRef.current
      : null;
    const activeCheckSeq = checkIpcInFlightRef.current
      ? checkLockSeqRef.current
      : null;
    const cancelGen = beginDesktopUpdateDownloadCancel("about");
    canceledActionSeqRef.current = activeActionSeq;
    canceledActionGenRef.current = activeActionSeq !== null ? cancelGen : null;
    canceledCheckSeqRef.current = activeCheckSeq;
    canceledCheckGenRef.current = activeCheckSeq !== null ? cancelGen : null;
    cancelDownloadInFlightRef.current = true;
    setCancelDownloadBusy(true);
    setActionError(null);
    try {
      await cancelFn();
      if (cancelDownloadSeqRef.current !== cancelSeq) return;
      settleDesktopUpdateDownloadCancel(cancelGen, "succeeded", "about");
      if (
        downloadEpochRef.current === currentDownloadEpoch &&
        latestUpdateStateRef.current?.kind === "downloading"
      ) {
        canceledDownloadEpochRef.current = currentDownloadEpoch;
        if (mountedRef.current) {
          setCancelDownloadRequested(true);
        }
      }
      const settledAfterCancel =
        latestUpdateStateRef.current?.kind === "idle" ||
        latestUpdateStateRef.current?.kind === "failed";
      if (
        activeActionSeq !== null &&
        actionInFlightRef.current &&
        actionSeqRef.current === activeActionSeq
      ) {
        if (settledAfterCancel) {
          actionSeqRef.current += 1;
          actionInFlightRef.current = false;
          downloadCanceledDuringActionRef.current = false;
          canceledActionSeqRef.current = null;
          canceledActionGenRef.current = null;
        } else {
          downloadCanceledDuringActionRef.current = true;
        }
      }
      if (
        activeCheckSeq !== null &&
        checkIpcInFlightRef.current &&
        checkLockSeqRef.current === activeCheckSeq
      ) {
        if (settledAfterCancel) {
          checkLockSeqRef.current += 1;
          checkIpcInFlightRef.current = false;
          downloadCanceledDuringCheckRef.current = false;
          canceledCheckSeqRef.current = null;
          canceledCheckGenRef.current = null;
          manualCheckPendingResultRef.current = false;
          if (mountedRef.current) {
            setManualChecking(false);
          }
        } else {
          downloadCanceledDuringCheckRef.current = true;
        }
      }
      if (
        settledAfterCancel &&
        mountedRef.current &&
        !actionInFlightRef.current &&
        !checkIpcInFlightRef.current
      ) {
        setActionBusy(false);
      }
      if (
        typeof host.about?.getInfo === "function" &&
        prefsInFlightPatchRef.current === null
      ) {
        const seq = ++aboutInfoSeqRef.current;
        const prefEpoch = prefEpochRef.current;
        const refreshed = await host.about.getInfo().catch(() => undefined);
        if (
          mountedRef.current &&
          cancelDownloadSeqRef.current === cancelSeq &&
          seq === aboutInfoSeqRef.current &&
          prefEpoch === prefEpochRef.current &&
          prefsInFlightPatchRef.current === null &&
          isRecord(refreshed)
        ) {
          setAboutInfo(normalizeAboutInfo(refreshed));
        }
      }
    } catch {
      if (cancelDownloadSeqRef.current !== cancelSeq) return;
      settleDesktopUpdateDownloadCancel(cancelGen, "failed", "about");
      if (
        canceledActionGenRef.current === cancelGen &&
        !downloadCanceledDuringActionRef.current
      ) {
        canceledActionSeqRef.current = null;
        canceledActionGenRef.current = null;
      }
      if (
        canceledCheckGenRef.current === cancelGen &&
        !downloadCanceledDuringCheckRef.current
      ) {
        canceledCheckSeqRef.current = null;
        canceledCheckGenRef.current = null;
      }
      const reportedViaState =
        failureReportSeqRef.current > failureSeqBefore &&
        latestUpdateStateRef.current?.kind === "failed";
      if (mountedRef.current && !reportedViaState) {
        setActionError(t(desktopUpdateMessages.actionFailed));
      }
    } finally {
      if (cancelDownloadSeqRef.current === cancelSeq) {
        cancelDownloadInFlightRef.current = false;
        if (mountedRef.current) {
          setCancelDownloadBusy(false);
        }
      }
    }
  };

  const handleCheckForUpdates = async () => {
    const checkFn = host.update?.check;
    if (
      !checkFn ||
      checkIpcInFlightRef.current ||
      actionInFlightRef.current ||
      prefsInFlightPatchRef.current !== null ||
      manualChecking ||
      updateState?.kind === "checking" ||
      isActiveUpdateOperationState(latestUpdateStateRef.current)
    ) {
      return;
    }
    const failureSeqBefore = failureReportSeqRef.current;
    const checkSeq = ++checkLockSeqRef.current;
    downloadCanceledDuringCheckRef.current = false;
    canceledCheckSeqRef.current = null;
    canceledCheckGenRef.current = null;
    checkIpcInFlightRef.current = true;
    manualCheckPendingResultRef.current = true;
    setManualChecking(true);
    setManualCheckResult(null);
    setActionError(null);
    setActionBusy(true);
    try {
      await checkFn();
      if (checkLockSeqRef.current !== checkSeq) return;
      let refreshed: DesktopAboutInfo | undefined;
      if (
        typeof host.about?.getInfo === "function" &&
        prefsInFlightPatchRef.current === null
      ) {
        const seq = ++aboutInfoSeqRef.current;
        const prefEpoch = prefEpochRef.current;
        const nextInfo = await host.about.getInfo().catch(() => undefined);
        if (
          mountedRef.current &&
          checkLockSeqRef.current === checkSeq &&
          seq === aboutInfoSeqRef.current &&
          prefEpoch === prefEpochRef.current &&
          prefsInFlightPatchRef.current === null &&
          isRecord(nextInfo)
        ) {
          refreshed = normalizeAboutInfo(nextInfo);
          setAboutInfo(refreshed);
        }
      }
      if (
        checkLockSeqRef.current === checkSeq &&
        manualCheckPendingResultRef.current &&
        mountedRef.current
      ) {
        const latest = latestUpdateStateRef.current;
        const checkedAt =
          readUpdateDiagnostics(refreshed)?.lastCheckedAt ??
          new Date().toISOString();
        if (
          latest &&
          (latest.kind === "available" ||
            latest.kind === "downloading" ||
            latest.kind === "ready" ||
            latest.kind === "waiting")
        ) {
          manualCheckPendingResultRef.current = false;
          setManualCheckResult({ kind: "found", checkedAt });
          openDesktopUpdatePanel({ mode: "sheet" });
        } else if (latest?.kind === "failed") {
          manualCheckPendingResultRef.current = false;
          setManualCheckResult({ kind: "failed", checkedAt });
        } else if (!latest || latest.kind === "idle") {
          manualCheckPendingResultRef.current = false;
          setManualCheckResult({ kind: "up-to-date", checkedAt });
        }
      }
    } catch {
      if (checkLockSeqRef.current !== checkSeq) return;
      manualCheckPendingResultRef.current = false;
      const reportedViaState =
        failureReportSeqRef.current > failureSeqBefore &&
        latestUpdateStateRef.current?.kind === "failed";
      if (
        mountedRef.current &&
        !reportedViaState &&
        !downloadCanceledDuringCheckRef.current
      ) {
        setActionError(t(desktopUpdateMessages.actionFailed));
      }
    } finally {
      if (checkLockSeqRef.current === checkSeq) {
        checkIpcInFlightRef.current = false;
        downloadCanceledDuringCheckRef.current = false;
        if (canceledCheckSeqRef.current === checkSeq) {
          canceledCheckSeqRef.current = null;
          canceledCheckGenRef.current = null;
        }
        if (mountedRef.current) {
          setManualChecking(false);
          if (!actionInFlightRef.current && !checkIpcInFlightRef.current) {
            setActionBusy(false);
          }
        }
      }
    }
  };

  const handleRetryDownload = () => {
    const retryFn =
      updateState?.kind === "failed" &&
      updateState.phase === "download" &&
      typeof host.update?.download === "function"
        ? host.update.download
        : host.update?.check;
    if (retryFn === host.update?.check) {
      void handleCheckForUpdates();
      return;
    }
    void runUpdateAction(retryFn);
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
    if (restartingRef.current || typeof host.about?.restartApp !== "function") {
      return;
    }
    restartingRef.current = true;
    setRestartFailed(false);
    setRestarting(true);
    try {
      const restarted = await host.about.restartApp();
      if (restarted === false && mountedRef.current) {
        setRestarting(false);
      }
    } catch {
      if (mountedRef.current) {
        setRestarting(false);
        setRestartFailed(true);
      }
    } finally {
      restartingRef.current = false;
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

  const isCheckingUpdates = manualChecking || updateState?.kind === "checking";
  const isUpdateOperationActive =
    actionBusy ||
    cancelDownloadBusy ||
    isCheckingUpdates ||
    updateState?.kind === "downloading" ||
    updateState?.kind === "waiting" ||
    updateState?.kind === "installing";
  const isRetryingDownload = Boolean(dlProgress?.retrying);
  const failedErrorKind =
    updateState?.kind === "failed" ? updateState.errorKind : undefined;
  const isDownloadFailure =
    updateState?.kind === "failed" && updateState.phase === "download";
  const isUpgradeActionable =
    updateState?.kind === "available" ||
    updateState?.kind === "downloading" ||
    updateState?.kind === "ready" ||
    updateState?.kind === "waiting";
  const updateDiagnostics = readUpdateDiagnostics(aboutInfo);
  const aboutPaths = readAboutPaths(aboutInfo);
  const effectiveCheckedAt =
    manualCheckResult?.checkedAt ?? updateDiagnostics?.lastCheckedAt;
  const formattedCheckedTime = formatTimeOnly(effectiveCheckedAt, locale);

  const updateStatusCopy = (() => {
    if (isCheckingUpdates) {
      return t(m.statusChecking);
    }
    if (!updateState || updateState.kind === "idle") {
      return manualCheckResult?.kind === "up-to-date" && displayVersion
        ? t(m.statusUpToDateVersion, { version: displayVersion })
        : t(m.statusUpToDate, { channel: channelLabel });
    }
    switch (updateState.kind) {
      case "downloading":
        return dlPercent !== null && dlProgress
          ? t(m.statusDownloadingProgress, {
              version: updateState.version,
              percent: dlPercent,
              downloaded: formatBytes(dlProgress.bytesDownloaded) || "0 KB",
              total: formatBytes(dlProgress.bytesTotal) || "—",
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
        return updateState.phase === "download" ||
          updateState.phase === "install"
          ? t(m.statusUpdateFailed, { error: updateState.error })
          : t(m.statusFailed, { error: updateState.error });
    }
  })();

  const pathRows = aboutPaths
    ? [
        {
          key: "config" as const,
          label: t(m.pathConfig),
          hint: t(m.pathConfigHint),
          value:
            typeof aboutPaths.userData === "string" ? aboutPaths.userData : "",
        },
        {
          key: "logs" as const,
          label: t(m.pathLogs),
          hint: t(m.pathLogsHint),
          value:
            typeof aboutPaths.logsDir === "string" ? aboutPaths.logsDir : "",
        },
        ...(typeof aboutPaths.localHome === "string" && aboutPaths.localHome
          ? [
              {
                key: "localHome" as const,
                label: t(m.pathLocalHome),
                hint: t(m.pathLocalHomeHint),
                value: aboutPaths.localHome,
              },
            ]
          : []),
        {
          key: "updates" as const,
          label: t(m.pathUpdates),
          hint: t(m.pathUpdatesHint),
          value:
            typeof aboutPaths.updatesDir === "string"
              ? aboutPaths.updatesDir
              : "",
        },
      ].filter((row) => Boolean(row.value))
    : [];

  const mirrorDirty =
    Boolean(aboutInfo) &&
    mirrorDraft.trim() !== normalizeText(aboutInfo?.updateMirrorUrl);
  const feedDirty =
    Boolean(aboutInfo) &&
    feedDraft.trim() !== normalizeText(aboutInfo?.customUpdateFeedUrl);

  const updatePolicyExtraRows = aboutInfo ? (
    <>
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
    </>
  ) : null;

  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-(--app-settings-width) flex-col pb-8",
        isEveryday ? "gap-4" : "gap-6",
      )}
    >
      <SettingsPageHeading description={t(m.description)} title={t(m.title)} />

      {/* Version & Live Update Hero */}
      <section
        className={cn(
          "rounded-2xl border border-border/70 bg-card shadow-outline",
          isEveryday ? "p-5" : "p-6",
        )}
      >
        <div className="flex flex-col gap-4">
          <div className="flex min-w-0 items-start gap-3.5">
            <img
              alt=""
              aria-hidden="true"
              className="size-11 shrink-0 rounded-xl border border-border/60 bg-app-surface-soft p-1.5"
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
              <UpstreamAttributionInline className="mt-2" />
            </div>
          </div>

          {hasDesktopUpdateBridge ? (
            <div
              className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-4"
              data-testid="about-hero-actions"
            >
              {updateState?.kind === "available" &&
              updateState.downloadPending ? (
                <Button
                  data-voice-risk="never"
                  disabled={actionBusy || savingPrefs}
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
                  disabled={actionBusy || savingPrefs}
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
                  data-voice-risk="never"
                  disabled={actionBusy || savingPrefs}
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
                      data-voice-risk="never"
                      disabled={actionBusy || savingPrefs}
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
                      data-voice-risk="never"
                      disabled={actionBusy || savingPrefs}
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
                typeof host.update?.cancelDownload === "function" &&
                updateState.scope !== "web" &&
                updateState.scope !== "backend" ? (
                  <Button
                    data-voice-risk="never"
                    disabled={cancelDownloadBusy || cancelDownloadRequested}
                    onClick={() => void handleCancelDownload()}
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
                    savingPrefs ||
                    isCheckingUpdates ||
                    updateState?.kind === "installing"
                  }
                  loading={isCheckingUpdates}
                  onClick={() => void handleCheckForUpdates()}
                  size="compact"
                  tone="primary"
                >
                  {!isCheckingUpdates ? (
                    <Icon icon={RefreshIcon} size={14} />
                  ) : null}
                  <span>
                    {isCheckingUpdates
                      ? t(m.checkingForUpdates)
                      : t(m.checkForUpdates)}
                  </span>
                </Button>
              )}

              <Button
                data-testid="about-open-changelog"
                onClick={() => {
                  setChangelogOpen(true);
                }}
                size="compact"
                tone="secondary"
              >
                <Icon icon={File02Icon} size={14} />
                <span>{t(m.whatsNew)}</span>
              </Button>

              {aboutInfo?.canRestartApp ? (
                <Button
                  className="sm:ml-auto"
                  data-voice-risk="confirm"
                  disabled={restarting}
                  loading={restarting}
                  onClick={() => void handleRestartApp()}
                  size="compact"
                  tone="secondary"
                >
                  {restarting ? t(m.restartingApp) : t(m.restartApp)}
                </Button>
              ) : null}
            </div>
          ) : (
            <div
              className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-4"
              data-testid="about-hero-actions"
            >
              <Button
                data-testid="about-open-changelog"
                onClick={() => {
                  setChangelogOpen(true);
                }}
                size="compact"
                tone="secondary"
              >
                <Icon icon={File02Icon} size={14} />
                <span>{t(m.whatsNew)}</span>
              </Button>
            </div>
          )}
        </div>

        {hasDesktopUpdateBridge ? (
          <div
            className={cn(
              "mt-4 rounded-xl border px-4 py-3 text-xs transition-colors",
              updateState?.kind === "failed"
                ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                : isUpgradeActionable
                  ? "border-primary/25 bg-card text-foreground shadow-sm"
                  : !isCheckingUpdates &&
                      manualCheckResult?.kind === "up-to-date"
                    ? "border-(--app-status-success-border) bg-(--app-status-success-surface) text-foreground"
                    : "border-border bg-muted/40 text-foreground",
            )}
            data-check-result={
              isCheckingUpdates
                ? "checking"
                : updateState?.kind === "failed"
                  ? "failed"
                  : isUpgradeActionable
                    ? "found"
                    : manualCheckResult?.kind === "up-to-date"
                      ? "up-to-date"
                      : "idle"
            }
            data-testid={
              isUpgradeActionable
                ? "about-update-upgrade-card"
                : "about-update-status"
            }
            role={updateState?.kind === "failed" ? "alert" : "status"}
          >
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {isCheckingUpdates ? (
                  <span className="mt-0.5 shrink-0">
                    <Spinner size={14} />
                  </span>
                ) : (
                  <Icon
                    className={cn(
                      "mt-0.5 shrink-0",
                      updateState?.kind === "failed"
                        ? "text-(--app-status-danger-text)"
                        : isUpgradeActionable
                          ? "text-primary"
                          : "text-(--app-status-success-text)",
                    )}
                    icon={
                      updateState?.kind === "failed"
                        ? AlertCircleIcon
                        : isUpgradeActionable
                          ? Download01Icon
                          : CheckmarkCircle02Icon
                    }
                    size={15}
                  />
                )}
                <div className="min-w-0 flex-1">
                  {isUpgradeActionable &&
                  updateState &&
                  "version" in updateState ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-foreground">
                        {updateState.kind === "ready"
                          ? t(m.statusReadyTitle, {
                              version: updateState.version,
                            })
                          : updateState.kind === "available"
                            ? t(m.statusAvailableTitle, {
                                version: updateState.version,
                              })
                            : updateStatusCopy}
                      </span>
                      <StatusPill tone="info">
                        {t(m.versionBadge, { version: updateState.version })}
                      </StatusPill>
                    </div>
                  ) : isDownloadFailure &&
                    (failedErrorKind === "network" ||
                      failedErrorKind === "verification" ||
                      failedErrorKind === "http") ? (
                    <>
                      <p className="font-semibold">
                        {failedErrorKind === "verification"
                          ? t(m.statusDownloadFailedVerification)
                          : t(m.statusDownloadFailedNetwork)}
                      </p>
                      <p className="mt-0.5 text-[11px] opacity-90 [overflow-wrap:anywhere]">
                        {failedErrorKind === "verification"
                          ? t(m.statusDownloadFailedVerificationHint)
                          : updateState.resumedBytes &&
                              updateState.resumedBytes > 0 &&
                              updateState.bytesTotal
                            ? t(m.statusDownloadFailedNetworkCached, {
                                downloaded: formatBytes(
                                  updateState.resumedBytes,
                                ),
                                total: formatBytes(updateState.bytesTotal),
                              })
                            : updateStatusCopy}
                      </p>
                      {failedErrorKind === "verification" ||
                      (updateState.resumedBytes &&
                        updateState.resumedBytes > 0) ? (
                        <p className="mt-0.5 font-mono text-[11px] opacity-75 [overflow-wrap:anywhere]">
                          {updateStatusCopy}
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span
                        className={cn(
                          "[overflow-wrap:anywhere]",
                          !isCheckingUpdates &&
                            (!updateState || updateState.kind === "idle") &&
                            "font-medium",
                        )}
                      >
                        {updateStatusCopy}
                      </span>
                      {!isCheckingUpdates &&
                      (!updateState || updateState.kind === "idle") &&
                      manualCheckResult?.kind === "up-to-date" ? (
                        <span className="text-[11px] text-muted-foreground tabular-nums">
                          {[
                            channelLabel,
                            formattedCheckedTime
                              ? t(m.statusCheckedAt, {
                                  time: formattedCheckedTime,
                                })
                              : undefined,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      ) : null}
                    </div>
                  )}

                  {isUpgradeActionable &&
                  (updateState?.kind === "ready" ||
                    updateState?.kind === "available") ? (
                    <p className="mt-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                      {updateStatusCopy}
                    </p>
                  ) : null}

                  {updateState?.kind === "downloading" && isRetryingDownload ? (
                    <p
                      className="mt-1 font-medium text-(--app-status-warning-text)"
                      data-testid="about-update-retry-notice"
                    >
                      {t(m.statusDownloadingRetrying, {
                        attempt: Math.max(1, dlProgress?.attempt ?? 1),
                      })}
                    </p>
                  ) : null}
                </div>
              </div>

              {updateState?.kind === "failed" ? (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    data-voice-risk="never"
                    disabled={actionBusy || savingPrefs}
                    onClick={handleRetryDownload}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={RefreshIcon} size={13} />
                    <span>
                      {isDownloadFailure
                        ? failedErrorKind === "verification"
                          ? t(m.redownload)
                          : t(m.retryDownload)
                        : t(m.tryAgain)}
                    </span>
                  </Button>
                  {isDownloadFailure &&
                  typeof host.update?.openDownloadPage === "function" ? (
                    <Button
                      disabled={actionBusy || savingPrefs}
                      onClick={() =>
                        void runUpdateAction(host.update?.openDownloadPage)
                      }
                      size="compact"
                      tone="ghost"
                    >
                      <Icon icon={ArrowUpRight01Icon} size={13} />
                      <span>{t(m.openReleasePage)}</span>
                    </Button>
                  ) : null}
                </div>
              ) : isUpgradeActionable ? (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {updateState?.kind === "ready" ? (
                    <Button
                      data-voice-risk="never"
                      disabled={actionBusy || savingPrefs}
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
                        : t(m.updateNow)}
                    </Button>
                  ) : updateState?.kind === "available" &&
                    updateState.downloadPending ? (
                    <Button
                      data-voice-risk="never"
                      disabled={actionBusy || savingPrefs}
                      onClick={() =>
                        void runUpdateAction(
                          host.update?.download ?? host.update?.install,
                        )
                      }
                      size="compact"
                      tone="primary"
                    >
                      <Icon icon={Download01Icon} size={13} />
                      <span>{t(m.downloadUpdate)}</span>
                    </Button>
                  ) : null}
                  <Button
                    onClick={() => openDesktopUpdatePanel({ mode: "sheet" })}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.viewUpdateDetails)}
                  </Button>
                </div>
              ) : null}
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
                  className={cn(
                    "h-full w-full origin-left rounded-full transition-transform duration-200",
                    isRetryingDownload
                      ? "bg-(--app-status-warning-text)"
                      : "bg-foreground",
                  )}
                  style={{
                    transform: `scaleX(${(dlPercent ?? 0) / 100})`,
                  }}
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

        {actionError ? (
          <p
            className="mt-3 text-xs text-(--app-status-danger-text)"
            data-testid="about-update-action-error"
            role="alert"
          >
            {actionError}
          </p>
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
          className={cn(
            "rounded-2xl border border-border/70 bg-card shadow-outline",
            isEveryday ? "p-5" : "p-6",
          )}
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
                      disabled={savingPrefs || isUpdateOperationActive}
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

            {/* Check Interval, Auto-Download & Auto-Install (directly visible in Engineering; tucked under Advanced in Everyday so About stays < 950px) */}
            {!isEveryday ? updatePolicyExtraRows : null}
          </div>

          {/* Collapsible Advanced Update Source */}
          <details className="mt-4 rounded-xl border border-border/70 bg-muted/25 px-4 py-3">
            <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground hover:text-foreground">
              {t(m.advancedSourceSummary)}
            </summary>
            <div className="mt-4 flex flex-col gap-4">
              {isEveryday ? (
                <div className="divide-y divide-border/60 border-b border-border/60 pb-2">
                  {updatePolicyExtraRows}
                </div>
              ) : null}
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
                  disabled={savingPrefs || isUpdateOperationActive}
                  hint={t(m.mirrorHint)}
                  label={t(m.mirrorLabel)}
                  onChange={(event) => setMirrorDraft(event.target.value)}
                  placeholder={t(m.mirrorPlaceholder)}
                  type="url"
                  value={mirrorDraft}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    disabled={
                      savingPrefs || isUpdateOperationActive || !mirrorDirty
                    }
                    size="compact"
                    tone="secondary"
                    type="submit"
                  >
                    {t(m.save)}
                  </Button>
                  {aboutInfo.updateMirrorUrl ? (
                    <Button
                      disabled={savingPrefs || isUpdateOperationActive}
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
                  disabled={
                    savingPrefs ||
                    isUpdateOperationActive ||
                    aboutInfo.updateFeedFromEnv
                  }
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
                      disabled={
                        savingPrefs || isUpdateOperationActive || !feedDirty
                      }
                      size="compact"
                      tone="secondary"
                      type="submit"
                    >
                      {t(m.save)}
                    </Button>
                    {aboutInfo.customUpdateFeedUrl ? (
                      <Button
                        data-voice-risk="confirm"
                        disabled={savingPrefs || isUpdateOperationActive}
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

      {/* Diagnostics & Troubleshooting (collapsed in Everyday Mode for calm hierarchy) */}
      {isEveryday ? (
        <details
          className="rounded-2xl border border-border/70 bg-card px-5 py-3.5 shadow-outline"
          data-testid="about-everyday-diagnostics-disclosure"
        >
          <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
            {t(dm.aboutDiagnosticsDisclosure)}
          </summary>
          <div className="mt-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(m.diagnosticsDescription)}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <SaveDiagnosticsButton tone="secondary" />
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
          </div>
        </details>
      ) : (
        <section
          aria-labelledby={diagnosticsHeadingId}
          className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline"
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
            <SaveDiagnosticsButton tone="secondary" />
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
                    value={aboutInfo.shellVersion || t(m.notAvailable)}
                  />
                  <DiagnosticItem
                    label={t(m.fieldAppVersion)}
                    value={aboutInfo.appVersion || t(m.notAvailable)}
                  />
                  <DiagnosticItem
                    label={t(m.fieldChannel)}
                    value={channelLabel}
                  />
                  <DiagnosticItem
                    label={t(m.fieldPlatform)}
                    value={`${aboutInfo.platform ?? "—"} ${aboutInfo.arch ?? "—"} (${aboutInfo.osRelease ?? "—"})`}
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
                    value={formatDaemonStatus(
                      aboutInfo.daemonRuntime ?? "",
                      aboutInfo.daemonBridge ?? "",
                      language,
                      t,
                    )}
                  />
                  <DiagnosticItem
                    label={t(m.fieldActiveRuns)}
                    value={String(aboutInfo.activeOperations ?? 0)}
                  />
                  <DiagnosticItem
                    label={t(m.fieldLastChecked)}
                    value={
                      formatTimestamp(
                        updateDiagnostics?.lastCheckedAt,
                        locale,
                      ) ?? t(m.notAvailable)
                    }
                  />
                  <DiagnosticItem
                    label={t(m.fieldLastSucceeded)}
                    value={
                      formatTimestamp(
                        updateDiagnostics?.lastSucceededAt,
                        locale,
                      ) ?? t(m.notAvailable)
                    }
                  />
                  <DiagnosticItem
                    label={t(m.fieldLastManifest)}
                    value={
                      normalizeOptionalText(
                        updateDiagnostics?.lastManifestUrl,
                      ) ??
                      normalizeOptionalText(aboutInfo.updateFeedUrl) ??
                      t(m.notAvailable)
                    }
                  />
                  <DiagnosticItem
                    label={t(m.fieldConsecutiveFailures)}
                    value={String(updateDiagnostics?.consecutiveFailures ?? 0)}
                  />
                  {updateDiagnostics?.lastError ? (
                    <DiagnosticItem
                      label={t(m.fieldLastError)}
                      value={[
                        formatLastErrorCategory(
                          updateDiagnostics.lastErrorCategory,
                          t,
                        ),
                        updateDiagnostics.lastHttpStatus !== undefined
                          ? `HTTP ${updateDiagnostics.lastHttpStatus}`
                          : undefined,
                        updateDiagnostics.lastErrorHost,
                        updateDiagnostics.lastError,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    />
                  ) : null}
                  {isRecord(updateDiagnostics?.lastUpdateInstall) ? (
                    <DiagnosticItem
                      label={t(m.fieldLastInstalled)}
                      value={`${updateDiagnostics.lastUpdateInstall.version ?? "—"} (${
                        formatTimestamp(
                          updateDiagnostics.lastUpdateInstall.installedAt,
                          locale,
                        ) ??
                        updateDiagnostics.lastUpdateInstall.installedAt ??
                        t(m.notAvailable)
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
      )}

      {/* Directories & Data */}
      {isEveryday ? (
        pathRows.length > 0 || Boolean(tenantId) ? (
          <details
            className="rounded-2xl border border-border/70 bg-card px-5 py-3.5 shadow-outline"
            data-testid="about-everyday-directories-disclosure"
          >
            <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
              {t(dm.aboutDirectoriesDisclosure)}
            </summary>
            <div className="mt-3">
              <AboutDirectoriesSection
                copiedKey={copiedKey}
                headingId={pathsHeadingId}
                onCopyPath={(key, value) => {
                  void copyText(value).then((ok) => {
                    if (ok) markCopied(`path:${key}`);
                  });
                }}
                onRevealPath={(key) => void handleRevealPath(key)}
                pathError={pathError}
                pathRows={pathRows}
              />
            </div>
          </details>
        ) : null
      ) : (
        <AboutDirectoriesSection
          copiedKey={copiedKey}
          headingId={pathsHeadingId}
          onCopyPath={(key, value) => {
            void copyText(value).then((ok) => {
              if (ok) markCopied(`path:${key}`);
            });
          }}
          onRevealPath={(key) => void handleRevealPath(key)}
          pathError={pathError}
          pathRows={pathRows}
        />
      )}

      {/* Open Source, Upstream Attribution & Project Links */}
      {isEveryday ? (
        <details
          className="rounded-2xl border border-border/70 bg-card px-5 py-3.5 shadow-outline"
          data-testid="about-everyday-links-disclosure"
        >
          <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
            {t(dm.aboutLinksAndLicenseDisclosure)}
          </summary>
          <div className="mt-4 flex flex-col gap-4">
            <UpstreamAttributionAboutCard onOpenLink={handleOpenLink} />
            <section
              aria-labelledby={linksHeadingId}
              className="rounded-2xl border border-border/70 bg-card p-5 shadow-outline"
            >
              <h2
                className="text-sm font-medium text-foreground"
                id={linksHeadingId}
              >
                {t(m.linksHeading)}
              </h2>
              <div className="mt-3 divide-y divide-border/60">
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
                    aria-label={t(aboutActionMessages.openProjectRepo, {
                      target: t(m.linkGitHub),
                    })}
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
                    aria-label={t(aboutActionMessages.open, {
                      target: t(m.linkReleases),
                    })}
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
        </details>
      ) : (
        <>
          <UpstreamAttributionAboutCard onOpenLink={handleOpenLink} />

          <section
            aria-labelledby={linksHeadingId}
            className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline"
          >
            <h2
              className="text-sm font-medium text-foreground"
              id={linksHeadingId}
            >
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
                  aria-label={t(aboutActionMessages.openProjectRepo, {
                    target: t(m.linkGitHub),
                  })}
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
                  aria-label={t(aboutActionMessages.open, {
                    target: t(m.linkReleases),
                  })}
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
        </>
      )}

      {/* Low-emphasis secondary Explore footer row */}
      <footer
        className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/60 bg-card/60 px-5 py-3"
        data-testid="about-explore-footer"
      >
        <span className="text-xs font-medium text-muted-foreground">
          {t(dm.aboutExploreHeading)}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <AboutEvolutionAtlasButton />
          <AboutWrappedButton />
        </div>
      </footer>
      {changelogOpen ? (
        <Suspense fallback={null}>
          <LazyAboutChangelogDialog
            currentVersion={displayVersion}
            getChangelog={host.update?.getChangelog}
            onClose={() => setChangelogOpen(false)}
            onOpenReleases={() =>
              void handleOpenLink("releases", GITHUB_RELEASES_URL)
            }
          />
        </Suspense>
      ) : null}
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
  const safeValue = typeof value === "string" ? value : "";
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium text-muted-foreground">{label}</dt>
      <dd
        className="mt-0.5 break-all font-mono text-[11px] text-foreground"
        title={safeValue}
      >
        {safeValue}
      </dd>
    </div>
  );
}
