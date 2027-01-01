import {
  Cancel01Icon,
  ExclamationMarkIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  type DesktopChangelogEntry,
  type DesktopChangelogLocaleBlock,
  type DesktopUpdateProgress,
  type DesktopUpdateState,
  type DesktopVersionInfo,
  normalizeVersion,
} from "@/features/auth/desktop-update";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { desktopUpdateMessages as m } from "./desktop-update.messages";
import {
  resolveDesktopUpdateFailureCode,
  resolveDesktopUpdateFailurePhase,
  resolveDesktopUpdateLockingApps,
} from "./update-error-copy";

export type ResolvedSheetKind =
  | "ready"
  | "available"
  | "downloading"
  | "waiting"
  | "installing"
  | "rollback"
  | "check-failed"
  | "failed"
  | "checking"
  | "idle";

export interface DesktopUpdateSheetProps {
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly state: DesktopUpdateState | undefined;
  readonly justUpdated?: boolean;
  readonly checkedAt?: string | null;
  readonly rollbackNotice: DesktopVersionInfo["rollbackNotice"];
  readonly changelogEntry: DesktopChangelogEntry | null;
  readonly fallbackChangelogEntry?: DesktopChangelogEntry | null;
  readonly changelogLoading: boolean;
  readonly onClose: () => void;
  readonly onDismissRollback: () => void;
  readonly onInstall: () => void | Promise<boolean | void>;
  readonly onInstallNow?: () => void;
  readonly onCancelWait?: () => void;
  readonly onCancelDownload?: () => void;
  readonly onOpenDownloadPage?: () => void;
  readonly onRetryDownload?: () => void;
  readonly onCheck: () => void;
  readonly actionBusy?: boolean;
  readonly cancelDownloadBusy?: boolean;
  readonly actionError?: string | null;
}

const MB = 1024 * 1024;
const KB = 1024;

function formatBytePair(
  downloaded: number,
  total: number,
): { readonly downloaded: string; readonly total: string } {
  const safeDl = Math.max(0, Number.isFinite(downloaded) ? downloaded : 0);
  const safeTotal = Math.max(0, Number.isFinite(total) ? total : 0);
  if (safeTotal >= MB) {
    const dlMb = safeDl / MB;
    const totalMb = safeTotal / MB;
    const fmt = (v: number) =>
      v >= 100 ? String(Math.round(v)) : v.toFixed(1);
    return { downloaded: fmt(dlMb), total: `${fmt(totalMb)} MB` };
  }
  return {
    downloaded: String(Math.round(safeDl / KB)),
    total: `${Math.max(1, Math.round(safeTotal / KB))} KB`,
  };
}

function formatHighlightLead(title: string, isZh: boolean): string {
  const trimmed = title.trim();
  if (!trimmed) return "";
  if (/[：:。.!?！？]$/.test(trimmed)) {
    return isZh ? trimmed : `${trimmed} `;
  }
  return isZh ? `${trimmed}：` : `${trimmed}: `;
}

interface NormalizedNotesBlock {
  readonly headline: string;
  readonly highlights: ReadonlyArray<{
    readonly title: string;
    readonly summary: string;
  }>;
  readonly fixes: readonly string[];
}

function normalizeNotesBlock(
  block: DesktopChangelogLocaleBlock | undefined,
): NormalizedNotesBlock | undefined {
  if (!block || typeof block !== "object") return undefined;
  const raw = block as {
    readonly headline?: unknown;
    readonly highlights?: unknown;
    readonly fixes?: unknown;
  };
  const headline = typeof raw.headline === "string" ? raw.headline.trim() : "";
  const highlights: Array<{
    readonly title: string;
    readonly summary: string;
  }> = [];
  if (Array.isArray(raw.highlights)) {
    for (const entry of raw.highlights) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as {
        readonly title?: unknown;
        readonly summary?: unknown;
      };
      const title = typeof item.title === "string" ? item.title.trim() : "";
      const summary =
        typeof item.summary === "string" ? item.summary.trim() : "";
      if (title || summary) {
        highlights.push({ title, summary });
      }
    }
  }
  const fixes: string[] = [];
  if (Array.isArray(raw.fixes)) {
    for (const fix of raw.fixes) {
      if (typeof fix === "string" && fix.trim()) {
        fixes.push(fix.trim());
      }
    }
  }
  if (!headline && highlights.length === 0 && fixes.length === 0) {
    return undefined;
  }
  return { headline, highlights, fixes };
}

export function resolveSheetKind(
  state: DesktopUpdateState | undefined,
  rollbackNotice: DesktopVersionInfo["rollbackNotice"],
): ResolvedSheetKind {
  // Active updater states always supersede an older unacknowledged rollback notice.
  if (state) {
    if (state.kind === "failed") {
      return state.phase === "check" ? "check-failed" : "failed";
    }
    if (
      state.kind === "installing" ||
      state.kind === "ready" ||
      state.kind === "waiting" ||
      state.kind === "downloading" ||
      state.kind === "available" ||
      state.kind === "checking"
    ) {
      return state.kind;
    }
  }
  if (rollbackNotice) return "rollback";
  return "idle";
}

export function progressPercent(
  progress: DesktopUpdateProgress | undefined,
): number | null {
  if (!progress) return null;
  const { bytesDownloaded, bytesTotal } = progress;
  if (
    !Number.isFinite(bytesDownloaded) ||
    !Number.isFinite(bytesTotal) ||
    bytesTotal <= 0
  ) {
    return null;
  }
  const raw = Math.round((bytesDownloaded / bytesTotal) * 100);
  if (!Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, raw));
}

/**
 * Centered macOS-inspired single-version Software Update sheet (v12).
 * Displays only the target version's dynamic release notes with pure typography
 * and no version history or decorative icons.
 */
export function DesktopUpdateSheet({
  currentVersion,
  targetVersion,
  state,
  justUpdated = false,
  checkedAt = null,
  rollbackNotice,
  changelogEntry,
  fallbackChangelogEntry = null,
  changelogLoading,
  onClose,
  onDismissRollback,
  onInstall: runInstall,
  onInstallNow,
  onCancelWait,
  onCancelDownload,
  onOpenDownloadPage,
  onRetryDownload,
  onCheck,
  actionBusy = false,
  cancelDownloadBusy = false,
  actionError = null,
}: DesktopUpdateSheetProps) {
  const { language, t } = useTranslation();
  const isZh = language === "zh-CN";
  const locale = formatLocale(language);
  const innerRef = useRef<HTMLDivElement>(null);
  const notesBodyRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const sheetMountedRef = useRef(true);
  const latestTargetVersionRef = useRef(targetVersion);
  const [notesOverflowBottom, setNotesOverflowBottom] = useState(false);
  const kind = resolveSheetKind(state, rollbackNotice);
  const targetIdentity = `${kind}|${state && "scope" in state && typeof state.scope === "string" ? state.scope : ""}|${state && "action" in state && typeof state.action === "string" ? state.action : ""}|${targetVersion}`;
  const onInstall = useCallback(() => {
    void runInstall();
  }, [runInstall]);

  useEffect(() => {
    latestTargetVersionRef.current = targetIdentity;
  }, [targetIdentity]);

  useEffect(() => {
    sheetMountedRef.current = true;
    return () => {
      sheetMountedRef.current = false;
    };
  }, []);

  const updateNotesOverflow = useCallback(() => {
    const el = notesBodyRef.current;
    if (!el) {
      setNotesOverflowBottom(false);
      return;
    }
    setNotesOverflowBottom(
      el.scrollHeight - el.scrollTop - el.clientHeight > 2,
    );
  }, []);

  // Capture the opener before ModalDialog's passive useEffect calls showModal(),
  // which moves document.activeElement onto the dialog's own close button.
  useLayoutEffect(() => {
    const active =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const inner = innerRef.current;
    if (active && (!inner || !inner.contains(active))) {
      previousFocusRef.current = active;
    }
  }, []);

  useEffect(() => {
    const inner = innerRef.current;
    if (inner) {
      const target =
        inner.querySelector<HTMLElement>(
          "[data-autofocus-target]:not(:disabled)",
        ) ??
        inner.querySelector<HTMLElement>("button:not(:disabled)") ??
        inner;
      if (
        document.activeElement instanceof HTMLElement &&
        inner.contains(document.activeElement) &&
        document.activeElement !== target
      ) {
        document.activeElement.blur();
      }
      target.focus({ focusVisible: false, preventScroll: true });
    }
    return () => {
      const previousFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  const normalizedCurrentVersion = normalizeVersion(currentVersion);
  const normalizedTargetVersion = normalizeVersion(targetVersion);
  const showCurrentVersionMeta = Boolean(
    normalizedCurrentVersion &&
    normalizedTargetVersion &&
    normalizedCurrentVersion !== normalizedTargetVersion,
  );

  const dlProgress = state?.kind === "downloading" ? state.progress : undefined;
  const isRetryingDownload = Boolean(dlProgress?.retrying);
  const failedErrorKind =
    state?.kind === "failed" ? state.errorKind : undefined;
  const failedPhase =
    state?.kind === "failed"
      ? resolveDesktopUpdateFailurePhase(state)
      : undefined;
  const failedCode =
    state?.kind === "failed"
      ? resolveDesktopUpdateFailureCode(state)
      : undefined;
  const hasStructuredDownloadError =
    kind === "failed" &&
    (failedErrorKind === "network" ||
      failedErrorKind === "verification" ||
      failedErrorKind === "http");
  const formattedCheckedTime = (() => {
    if (!checkedAt) return undefined;
    const parsed = Date.parse(checkedAt);
    if (!Number.isFinite(parsed)) return undefined;
    try {
      return new Intl.DateTimeFormat(locale, {
        timeStyle: "medium",
      }).format(new Date(parsed));
    } catch {
      return undefined;
    }
  })();

  const subtitle = (() => {
    switch (kind) {
      case "ready": {
        const action = state?.kind === "ready" ? state.action : undefined;
        const scope = state?.kind === "ready" ? state.scope : undefined;
        if (action === "reload-page" || scope === "web") {
          return t(m.subReadyReload);
        }
        if (action === "restart-services" || scope === "backend") {
          return t(m.subReadyServices);
        }
        return t(m.subReadyApp);
      }
      case "available":
        return t(m.subAvailableShell);
      case "downloading":
        return isRetryingDownload
          ? t(m.subDownloadingRetrying)
          : t(m.subDownloading);
      case "waiting": {
        const reason =
          state?.kind === "waiting" ? state.waitingReason : undefined;
        if (reason === "voice_active") {
          return t(m.subWaitingVoice);
        }
        if (
          reason === "breaking_update" ||
          reason === "incompatible_protocol" ||
          reason === "incompatible_backend"
        ) {
          return t(m.subWaitingBreaking);
        }
        if (
          reason === "unsafe_runtime_path" ||
          reason === "platform_unsupported" ||
          reason === "daemon_not_detachable" ||
          reason === "desktop_owned_runtime_proxy"
        ) {
          return t(m.subWaitingCleanRestart);
        }
        return t(m.subWaiting);
      }
      case "installing":
        return t(m.subInstalling);
      case "rollback": {
        const rollbackTarget = normalizeVersion(
          rollbackNotice?.toVersion ?? "",
        );
        const fallbackVersion = /^\d/.test(rollbackTarget)
          ? rollbackTarget
          : normalizedCurrentVersion;
        return t(m.subRollback, { version: fallbackVersion });
      }
      case "check-failed":
        return t(m.subCheckFailed, { version: normalizedCurrentVersion });
      case "failed":
        if (failedErrorKind === "verification") {
          return t(m.subFailedVerification, {
            version: normalizedCurrentVersion,
          });
        }
        if (failedErrorKind === "network" || failedErrorKind === "http") {
          return t(m.subFailedNetwork, { version: normalizedCurrentVersion });
        }
        return t(m.subFailed, { version: normalizedCurrentVersion });
      case "checking":
        return t(m.subChecking);
      case "idle":
        if (justUpdated) return t(m.subUpdated);
        if (formattedCheckedTime) {
          return t(m.subUpToDateCheckedAt, { time: formattedCheckedTime });
        }
        return t(m.subUpToDate);
    }
  })();

  const failedBannerText = (() => {
    if (
      (kind !== "failed" && kind !== "check-failed") ||
      !failedPhase ||
      !failedCode
    ) {
      return null;
    }
    if (kind === "check-failed" || failedPhase === "check") {
      return failedCode === "network"
        ? t(m.checkFailedNetworkBanner)
        : t(m.checkFailedGenericBanner);
    }
    if (failedCode === "network") {
      return t(m.installFailedNetworkBanner);
    }
    if (failedCode === "locked") {
      const lockingApps =
        state?.kind === "failed" ? resolveDesktopUpdateLockingApps(state) : [];
      if (lockingApps.length > 0) {
        return t(m.installFailedLockedWithAppsBanner, {
          apps: lockingApps.join(isZh ? "\u3001" : ", "),
        });
      }
      return t(m.installFailedLockedBanner);
    }
    if (failedCode === "disk_full") {
      return t(m.installFailedDiskFullBanner);
    }
    if (failedCode === "permission") {
      return t(m.installFailedPermissionBanner);
    }
    return t(m.installFailedGenericBanner);
  })();
  const pct = progressPercent(dlProgress);
  const safeDownloadedBytes =
    dlProgress && Number.isFinite(dlProgress.bytesDownloaded)
      ? dlProgress.bytesDownloaded
      : 0;
  const dlMetaText =
    pct !== null && dlProgress
      ? t(m.downloadingProgress, {
          percent: pct,
          ...formatBytePair(dlProgress.bytesDownloaded, dlProgress.bytesTotal),
        })
      : safeDownloadedBytes > 0
        ? safeDownloadedBytes >= MB
          ? `${(safeDownloadedBytes / MB).toFixed(1)} MB`
          : `${Math.max(1, Math.round(safeDownloadedBytes / KB))} KB`
        : t(m.downloadingPreparing);
  const failedResumedBytes =
    state?.kind === "failed" &&
    typeof state.resumedBytes === "number" &&
    state.resumedBytes > 0
      ? state.resumedBytes
      : 0;
  const failedBytesTotal =
    state?.kind === "failed" &&
    typeof state.bytesTotal === "number" &&
    state.bytesTotal > 0
      ? state.bytesTotal
      : 0;

  const preferredBlock = normalizeNotesBlock(
    changelogEntry ? (isZh ? changelogEntry.zh : changelogEntry.en) : undefined,
  );
  const fallbackBlock = normalizeNotesBlock(
    changelogEntry ? (isZh ? changelogEntry.en : changelogEntry.zh) : undefined,
  );
  const exactNotesBlock = preferredBlock ?? fallbackBlock;
  const recentFallbackEntry =
    !exactNotesBlock && kind === "idle" ? fallbackChangelogEntry : null;
  const recentFallbackBlock = recentFallbackEntry
    ? (normalizeNotesBlock(
        isZh ? recentFallbackEntry.zh : recentFallbackEntry.en,
      ) ??
      normalizeNotesBlock(
        isZh ? recentFallbackEntry.en : recentFallbackEntry.zh,
      ))
    : null;
  const notesBlock = exactNotesBlock ?? recentFallbackBlock;
  const isShowingLatestFallback = Boolean(
    !exactNotesBlock && recentFallbackBlock && recentFallbackEntry,
  );
  const hasBullets = Boolean(
    notesBlock &&
    (notesBlock.highlights.length > 0 || notesBlock.fixes.length > 0),
  );
  const leadText = notesBlock
    ? notesBlock.headline ||
      (hasBullets
        ? t(kind === "idle" ? m.notesLeadInstalled : m.notesLeadDefault)
        : "")
    : "";

  const displayTitle =
    kind === "check-failed"
      ? t(m.titleCheckFailed)
      : t(m.titleVersion, { version: normalizedTargetVersion });
  const isErrorState =
    kind === "rollback" || kind === "failed" || kind === "check-failed";
  const isServiceUpdate =
    state !== undefined &&
    "scope" in state &&
    (state.scope === "web" || state.scope === "backend");

  useLayoutEffect(() => {
    updateNotesOverflow();
    const el = notesBodyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateNotesOverflow);
    observer.observe(el);
    return () => observer.disconnect();
  }, [changelogLoading, kind, notesBlock, updateNotesOverflow]);

  return (
    <ModalDialog
      ariaLabel={displayTitle}
      className="linger-upd-sheet"
      closeOnBackdrop
      onClose={onClose}
    >
      <div
        className="linger-upd-sheet-inner"
        data-state={kind}
        data-testid="desktop-update-sheet-inner"
        ref={innerRef}
        tabIndex={-1}
      >
        <button
          aria-label={t(m.close)}
          className="linger-upd-close"
          data-voice-close
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>

        <div className="linger-upd-header">
          <div className="linger-upd-icon-wrap">
            <div className="linger-upd-icon-inner">
              <img
                alt=""
                aria-hidden="true"
                className="linger-upd-icon-img"
                src="/favicon.svg"
              />
            </div>
            {isErrorState ? (
              <span
                aria-hidden="true"
                className="linger-upd-icon-badge"
                data-testid="desktop-update-icon-badge"
              >
                <Icon icon={ExclamationMarkIcon} size={11} />
              </span>
            ) : kind === "idle" && formattedCheckedTime ? (
              <span
                aria-hidden="true"
                className="linger-upd-icon-badge"
                data-testid="desktop-update-uptodate-badge"
                data-tone="success"
              >
                <Icon icon={Tick02Icon} size={11} />
              </span>
            ) : null}
          </div>
          <div className="linger-upd-head-copy">
            <h2 className="linger-upd-title">{displayTitle}</h2>
            <p className="linger-upd-sub">{subtitle}</p>
          </div>
        </div>

        <div className="linger-upd-group">
          {kind === "downloading" ? (
            <div className="linger-upd-dl-row">
              <div className="linger-upd-dl-meta">
                <span className="linger-upd-dl-label">
                  {t(m.downloadingLabel, { version: normalizedTargetVersion })}
                </span>
                <span className="linger-upd-dl-pct">{dlMetaText}</span>
              </div>
              <div
                aria-label={t(m.downloadingLabel, {
                  version: normalizedTargetVersion,
                })}
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={pct ?? undefined}
                className="linger-upd-track"
                role="progressbar"
              >
                <div
                  className="linger-upd-fill"
                  data-indeterminate={pct === null ? "true" : undefined}
                  data-retrying={isRetryingDownload ? "true" : undefined}
                  style={pct !== null ? { width: `${pct}%` } : undefined}
                />
              </div>
              {isRetryingDownload ? (
                <div
                  aria-live="polite"
                  className="linger-upd-retry-banner"
                  data-testid="desktop-update-retry-banner"
                  role="status"
                >
                  <span aria-hidden="true" className="linger-upd-retry-dot" />
                  <span>
                    {t(m.downloadingRetrying, {
                      attempt: Math.max(1, dlProgress?.attempt ?? 1),
                    })}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          <div
            className="linger-upd-notes-wrap"
            data-overflow-bottom={notesOverflowBottom ? "true" : undefined}
          >
            <div
              className="linger-upd-notes-body workspace-scrollbar"
              onScroll={updateNotesOverflow}
              ref={notesBodyRef}
            >
              {kind === "check-failed" ? (
                <p className="linger-upd-notes-lead">{t(m.notesCheckFailed)}</p>
              ) : changelogLoading && !notesBlock ? (
                <p className="linger-upd-notes-lead">{t(m.notesLoading)}</p>
              ) : notesBlock ? (
                <>
                  {kind === "idle" &&
                  !isShowingLatestFallback &&
                  normalizedCurrentVersion ? (
                    <p
                      className="linger-upd-notes-eyebrow"
                      data-testid="desktop-update-installed-eyebrow"
                    >
                      {t(m.notesInstalledEyebrow, {
                        version: normalizedCurrentVersion,
                      })}
                    </p>
                  ) : null}
                  {isShowingLatestFallback && recentFallbackEntry ? (
                    <p className="linger-upd-notes-lead">
                      {t(m.notesLatestFallbackLead, {
                        version: recentFallbackEntry.version,
                      })}
                    </p>
                  ) : null}
                  {leadText ? (
                    <p className="linger-upd-notes-lead">{leadText}</p>
                  ) : null}
                  {hasBullets ? (
                    <ul className="linger-upd-notes-list">
                      {notesBlock.highlights.map((item, idx) => (
                        <li key={`h-${idx}-${item.title}`}>
                          {item.title ? (
                            <strong>
                              {formatHighlightLead(item.title, isZh)}
                            </strong>
                          ) : null}
                          {item.summary}
                        </li>
                      ))}
                      {notesBlock.fixes.map((fix, idx) => (
                        <li key={`f-${idx}`}>{fix}</li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : (
                <p className="linger-upd-notes-lead">
                  {kind === "idle"
                    ? t(m.notesUpToDate)
                    : t(m.notesEmptyFallback)}
                </p>
              )}
            </div>
          </div>
        </div>

        {kind === "rollback" && rollbackNotice ? (
          <div
            className="linger-upd-err-footnote"
            role="alert"
            title={
              typeof rollbackNotice.reason === "string" &&
              rollbackNotice.reason.trim()
                ? rollbackNotice.reason
                : undefined
            }
          >
            <span aria-hidden="true" className="linger-upd-err-dot" />
            <span>{t(m.rollbackBanner)}</span>
          </div>
        ) : null}

        {(kind === "failed" || kind === "check-failed") &&
        state?.kind === "failed" ? (
          hasStructuredDownloadError ? (
            <div
              className="linger-upd-err-card"
              data-error-kind={failedErrorKind}
              data-testid="desktop-update-error-callout"
              role="alert"
            >
              <div className="linger-upd-err-card-head">
                <span aria-hidden="true" className="linger-upd-err-dot" />
                <span className="linger-upd-err-card-title">
                  {failedErrorKind === "verification"
                    ? t(m.failedVerificationTitle)
                    : t(m.failedNetworkTitle)}
                </span>
              </div>
              <p className="linger-upd-err-card-hint">
                {failedErrorKind === "verification"
                  ? t(m.failedVerificationHint)
                  : failedResumedBytes > 0 && failedBytesTotal > 0
                    ? t(
                        m.failedNetworkCachedHint,
                        formatBytePair(failedResumedBytes, failedBytesTotal),
                      )
                    : t(m.failedNetworkHint)}
              </p>
            </div>
          ) : failedBannerText ? (
            <div className="linger-upd-err-footnote" role="alert">
              <span aria-hidden="true" className="linger-upd-err-dot" />
              <span>{failedBannerText}</span>
            </div>
          ) : null
        ) : null}

        {actionError ? (
          <div
            className="linger-upd-err-footnote"
            data-testid="desktop-update-action-error"
            role="alert"
          >
            <span aria-hidden="true" className="linger-upd-err-dot" />
            <span>{actionError}</span>
          </div>
        ) : null}

        <div className="linger-upd-footer">
          {showCurrentVersionMeta ? (
            <span className="linger-upd-meta">
              {t(m.currentVersion, { version: normalizedCurrentVersion })}
            </span>
          ) : null}
          <div className="linger-upd-actions">
            {kind === "downloading" ? (
              <>
                {!isServiceUpdate && onCancelDownload ? (
                  <button
                    className="linger-upd-btn linger-upd-btn-white"
                    data-voice-risk="never"
                    disabled={cancelDownloadBusy}
                    onClick={onCancelDownload}
                    type="button"
                  >
                    {t(m.cancelDownload)}
                  </button>
                ) : null}
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-autofocus-target
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.hide)}
                </button>
              </>
            ) : kind === "installing" ? (
              <button
                className="linger-upd-btn linger-upd-btn-primary"
                disabled
                type="button"
              >
                {t(m.updatingCta)}
              </button>
            ) : kind === "waiting" ? (
              <>
                {onCancelWait ? (
                  <button
                    className="linger-upd-btn linger-upd-btn-white"
                    data-autofocus-target={onInstallNow ? undefined : true}
                    data-voice-risk="never"
                    disabled={actionBusy}
                    onClick={onCancelWait}
                    type="button"
                  >
                    {t(m.cancelWaiting)}
                  </button>
                ) : (
                  <button
                    className="linger-upd-btn linger-upd-btn-white"
                    data-autofocus-target={onInstallNow ? undefined : true}
                    data-voice-close
                    onClick={onClose}
                    type="button"
                  >
                    {t(m.notNow)}
                  </button>
                )}
                {onInstallNow ? (
                  <button
                    className="linger-upd-btn linger-upd-btn-primary"
                    data-autofocus-target
                    data-voice-risk="never"
                    disabled={actionBusy}
                    onClick={onInstallNow}
                    type="button"
                  >
                    {t(m.stopTasksAndUpdateNow)}
                  </button>
                ) : (
                  <button
                    className="linger-upd-btn linger-upd-btn-primary"
                    disabled
                    type="button"
                  >
                    {t(m.waitingCta)}
                  </button>
                )}
              </>
            ) : kind === "rollback" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={() => {
                    onDismissRollback();
                    onClose();
                  }}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  disabled={actionBusy}
                  onClick={() => {
                    onDismissRollback();
                    onCheck();
                  }}
                  type="button"
                >
                  {t(m.tryAgain)}
                </button>
              </>
            ) : kind === "check-failed" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.close)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  disabled={actionBusy}
                  onClick={onCheck}
                  type="button"
                >
                  {t(m.checkAgain)}
                </button>
              </>
            ) : kind === "failed" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                {onOpenDownloadPage ? (
                  <button
                    className="linger-upd-btn linger-upd-btn-white"
                    disabled={actionBusy}
                    onClick={onOpenDownloadPage}
                    type="button"
                  >
                    {hasStructuredDownloadError
                      ? t(m.openReleasePage)
                      : t(m.downloadInBrowser)}
                  </button>
                ) : null}
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  data-voice-risk="never"
                  disabled={actionBusy}
                  onClick={
                    hasStructuredDownloadError && onRetryDownload
                      ? onRetryDownload
                      : onCheck
                  }
                  type="button"
                >
                  {hasStructuredDownloadError
                    ? failedErrorKind === "verification"
                      ? t(m.redownload)
                      : t(m.retryDownload)
                    : t(m.tryAgain)}
                </button>
              </>
            ) : kind === "available" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  data-voice-risk="never"
                  disabled={actionBusy}
                  onClick={() => {
                    const shouldClose = !(
                      state?.kind === "available" && state.downloadPending
                    );
                    const capturedTarget = targetIdentity;
                    void Promise.resolve(runInstall()).then((ok) => {
                      if (
                        ok !== false &&
                        shouldClose &&
                        sheetMountedRef.current &&
                        latestTargetVersionRef.current === capturedTarget
                      ) {
                        onClose();
                      }
                    });
                  }}
                  type="button"
                >
                  {t(m.download)}
                </button>
              </>
            ) : kind === "ready" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.notNow)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  data-autofocus-target
                  data-voice-risk="never"
                  disabled={actionBusy}
                  onClick={onInstall}
                  type="button"
                >
                  {t(m.updateNow)}
                </button>
              </>
            ) : kind === "checking" ? (
              <>
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-autofocus-target
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.close)}
                </button>
                <button
                  className="linger-upd-btn linger-upd-btn-primary"
                  disabled
                  type="button"
                >
                  {t(m.checkingCta)}
                </button>
              </>
            ) : (
              <>
                {!exactNotesBlock && onOpenDownloadPage ? (
                  <button
                    className="linger-upd-btn linger-upd-btn-white"
                    disabled={actionBusy}
                    onClick={onOpenDownloadPage}
                    type="button"
                  >
                    {t(m.viewReleaseNotes)}
                  </button>
                ) : null}
                <button
                  className="linger-upd-btn linger-upd-btn-white"
                  data-autofocus-target
                  data-voice-close
                  onClick={onClose}
                  type="button"
                >
                  {t(m.close)}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
