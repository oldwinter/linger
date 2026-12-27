import {
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  GiftIcon,
  RotateLeft01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { isRecord } from "@linger/service-kit";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useInRouterContext, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type {
  DesktopChangelogFeed,
  DesktopRollbackResult,
  DesktopRollbackUnavailableReason,
  DesktopUpdateGuardReport,
  DesktopUpdateRollbackHistoryItem,
} from "@/features/auth/desktop-update";
import { openDesktopWhatsNewPanel } from "@/features/desktop-update/desktop-update-panel-trigger";
import {
  mergeReleaseHighlights,
  rankHighlightsForUser,
  readModuleActivity,
  selectGuardReportSummary,
} from "@/features/desktop-update/release-unbox-model";
import { useTranslation } from "@/i18n/use-translation";

import { desktopRollbackMessages as r } from "./desktop-rollback.messages";
import { desktopUpdatesSettingsMessages as m } from "./desktop-updates-settings.messages";

const LazyDesktopWhatsNewCard = lazy(() =>
  import("@/features/desktop-update/desktop-whats-new-card").then((mod) => ({
    default: mod.DesktopWhatsNewCard,
  })),
);

export interface DesktopUpdateTimeMachineBridge {
  getGuardReport?(): Promise<DesktopUpdateGuardReport>;
  rollbackToPreviousVersion?(): Promise<DesktopRollbackResult>;
  getChangelog?(): Promise<DesktopChangelogFeed | null>;
  markChangelogSeen?(version: string): Promise<unknown>;
}

function RouterNavHelper({
  onReady,
}: {
  readonly onReady: (fn: ((to: string) => void) | null) => void;
}) {
  const navigate = useNavigate();
  useEffect(() => {
    onReady((to) => {
      void navigate(to);
    });
    return () => onReady(null);
  }, [navigate, onReady]);
  return null;
}

function formatHistoryTimestamp(raw: unknown, locale: string): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return raw;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(parsed));
  } catch {
    return raw;
  }
}

function rollbackReasonCopy(
  reason:
    | DesktopRollbackUnavailableReason
    | "invalid_request"
    | "rollback_failed"
    | undefined,
  t: ReturnType<typeof useTranslation>["t"],
  targetVersion?: string,
): string | undefined {
  switch (reason) {
    case "no_previous_release":
      return t(r.noCandidate);
    case "rollback_unsafe":
      return targetVersion
        ? t(r.unsafeVersion, { version: targetVersion })
        : t(m.rollbackReasonUnsafe);
    case "schema_incompatible":
      return targetVersion
        ? t(r.schemaVersion, { version: targetVersion })
        : t(r.schema);
    case "shell_incompatible":
      return targetVersion
        ? t(r.shellVersion, { version: targetVersion })
        : t(r.shell);
    case "bundle_integrity_failed":
      return targetVersion
        ? t(r.integrityVersion, { version: targetVersion })
        : t(r.integrity);
    case "previous_denylisted":
      return targetVersion
        ? t(r.denylistedVersion, { version: targetVersion })
        : t(r.denylisted);
    case "update_in_progress":
      return targetVersion
        ? t(r.updateBusyVersion, { version: targetVersion })
        : t(m.rollbackReasonUpdateBusy);
    case "active_operations":
      return targetVersion
        ? t(r.activeOpsVersion, { version: targetVersion })
        : t(m.rollbackReasonActiveOps);
    case "invalid_request":
      return t(r.invalidRequest);
    case "rollback_failed":
      return t(r.restoreFailed);
    default:
      if (targetVersion)
        return t(r.unavailableVersion, { version: targetVersion });
      return reason === "not_available"
        ? t(m.rollbackReasonUnavailable)
        : undefined;
  }
}

function formatHistoryReason(
  rawReason: string | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const trimmed = typeof rawReason === "string" ? rawReason.trim() : "";
  if (!trimmed) return "";
  if (trimmed === "User-initiated verified version rollback") {
    return t(m.historyReasonManualRollback);
  }
  if (trimmed === "Automatic rollback recorded") {
    return t(m.historyReasonAutomaticRollback);
  }
  return trimmed;
}

function stageLabel(
  stage: DesktopUpdateRollbackHistoryItem["stage"],
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (stage) {
    case "migrate":
      return t(m.historyStageMigrate);
    case "crash-watchdog":
      return t(m.historyStageWatchdog);
    default:
      return t(m.historyStageHealthcheck);
  }
}

interface NormalizedRollbackHistoryItem {
  readonly timestamp: string;
  readonly failedVersion: string;
  readonly restoredVersion: string;
  readonly stage?: DesktopUpdateRollbackHistoryItem["stage"];
  readonly reason: string | undefined;
  readonly rollbackSafe: boolean;
  readonly dbRestored: boolean;
  readonly manualRecoveryRequired: boolean;
}

function normalizeHistoryItems(
  rawHistory: unknown,
): readonly NormalizedRollbackHistoryItem[] {
  if (!Array.isArray(rawHistory)) return [];
  const items: NormalizedRollbackHistoryItem[] = [];
  for (const entry of rawHistory) {
    if (!isRecord(entry)) continue;
    const stage: DesktopUpdateRollbackHistoryItem["stage"] | undefined =
      entry.stage === "migrate" ||
      entry.stage === "crash-watchdog" ||
      entry.stage === "healthcheck"
        ? entry.stage
        : undefined;
    items.push({
      timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
      failedVersion:
        typeof entry.failedVersion === "string" && entry.failedVersion.trim()
          ? entry.failedVersion
          : "—",
      restoredVersion:
        typeof entry.restoredVersion === "string" &&
        entry.restoredVersion.trim()
          ? entry.restoredVersion
          : "—",
      stage,
      reason: typeof entry.reason === "string" ? entry.reason : undefined,
      rollbackSafe: entry.rollbackSafe === true,
      dbRestored: entry.dbRestored === true,
      manualRecoveryRequired: entry.manualRecoveryRequired === true,
    });
  }
  return items;
}

/**
 * Lazy-loaded Time-Machine & Guard Report sub-panel for Settings -> Updates.
 * Shows release highlights, the local rollback candidate, and update history.
 */
export function DesktopUpdateTimeMachinePanel({
  updateApi,
  updateStateKind,
}: {
  readonly updateApi: DesktopUpdateTimeMachineBridge;
  readonly updateStateKind?: string;
}) {
  const { language, t } = useTranslation();
  const isZh = language === "zh-CN";
  const inRouter = useInRouterContext();
  const reasonId = useId();
  const [report, setReport] = useState<DesktopUpdateGuardReport | null>(null);
  const [guardRefreshing, setGuardRefreshing] = useState(false);
  const [guardRefreshError, setGuardRefreshError] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmedTargetKey, setConfirmedTargetKey] = useState<string | null>(
    null,
  );
  const [rollingBack, setRollingBack] = useState(false);
  const rollbackInFlightRef = useRef(false);
  const guardReportReqIdRef = useRef(0);
  const guardRefreshingRef = useRef(false);
  const guardRefreshErrorRef = useRef(false);
  const canRollbackRef = useRef(false);
  const rollbackTargetKeyRef = useRef<string | null>(null);
  const confirmedTargetKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const [feedback, setFeedback] = useState<
    | { readonly tone: "success"; readonly text: string }
    | { readonly tone: "danger"; readonly text: string }
    | null
  >(null);
  const [localReplayOpen, setLocalReplayOpen] = useState(false);
  const [localReplayLoading, setLocalReplayLoading] = useState(false);
  const [localReplayError, setLocalReplayError] = useState(false);
  const [localReplayFeed, setLocalReplayFeed] =
    useState<DesktopChangelogFeed | null>(null);
  const [routerNav, setRouterNav] = useState<((to: string) => void) | null>(
    null,
  );

  const handleNavReady = useCallback((fn: ((to: string) => void) | null) => {
    setRouterNav(() => fn);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      guardReportReqIdRef.current += 1;
    };
  }, []);

  const refreshReport = useCallback(() => {
    if (typeof updateApi.getGuardReport !== "function") return;
    const reqId = ++guardReportReqIdRef.current;
    guardRefreshingRef.current = true;
    guardRefreshErrorRef.current = false;
    setGuardRefreshing(true);
    setGuardRefreshError(false);
    void updateApi
      .getGuardReport()
      .then((next) => {
        if (!mountedRef.current || reqId !== guardReportReqIdRef.current) {
          return;
        }
        guardRefreshingRef.current = false;
        setGuardRefreshing(false);
        if (isRecord(next)) {
          guardRefreshErrorRef.current = false;
          setGuardRefreshError(false);
          setReport(next);
        } else {
          guardRefreshErrorRef.current = true;
          setGuardRefreshError(true);
        }
      })
      .catch(() => {
        if (!mountedRef.current || reqId !== guardReportReqIdRef.current) {
          return;
        }
        guardRefreshingRef.current = false;
        guardRefreshErrorRef.current = true;
        setGuardRefreshing(false);
        setGuardRefreshError(true);
      });
  }, [updateApi]);

  useEffect(() => {
    refreshReport();
  }, [refreshReport, updateStateKind]);

  const guardText = useMemo(() => {
    const summary = selectGuardReportSummary(report);
    switch (summary.kind) {
      case "kept_operations":
        return t(m.guardKeptOps, { count: summary.count });
      case "auto_resumed":
        return t(m.guardAutoResumed, { count: summary.count });
      case "daemon_kept":
        return t(m.guardDaemonKept);
      case "clean_upgrade":
        return t(m.guardCleanUpgrade);
      case "none":
        return null;
    }
  }, [report, t]);

  const handleReplayWhatsNew = useCallback(() => {
    if (openDesktopWhatsNewPanel()) {
      return;
    }
    setLocalReplayOpen(true);
    setLocalReplayError(false);
    if (typeof updateApi.getChangelog === "function") {
      setLocalReplayLoading(true);
      void updateApi
        .getChangelog()
        .then((feed) => {
          setLocalReplayLoading(false);
          if (feed) {
            setLocalReplayFeed(feed);
            setLocalReplayError(false);
          } else {
            setLocalReplayFeed(null);
            setLocalReplayError(true);
          }
        })
        .catch(() => {
          setLocalReplayLoading(false);
          setLocalReplayFeed(null);
          setLocalReplayError(true);
        });
    } else {
      setLocalReplayLoading(false);
    }
  }, [updateApi]);

  const localMergedReplay = useMemo(() => {
    if (!localReplayOpen) return null;
    return mergeReleaseHighlights({
      feed: localReplayFeed,
      baselineVersion: report?.upgradedFrom,
      currentVersion: report?.currentVersion ?? "",
      isZh,
      replayLatest: true,
    });
  }, [
    isZh,
    localReplayFeed,
    localReplayOpen,
    report?.currentVersion,
    report?.upgradedFrom,
  ]);

  const localRankedReplay = useMemo(() => {
    if (!localMergedReplay) {
      return { topHighlight: null, foldedHighlights: [], hiddenCount: 0 };
    }
    const pathname =
      typeof window !== "undefined" ? window.location.pathname : "";
    return rankHighlightsForUser(
      localMergedReplay.highlights,
      readModuleActivity(),
      pathname,
    );
  }, [localMergedReplay]);

  const handleLocalTryHighlight = useCallback(
    (targetPath: string) => {
      setLocalReplayOpen(false);
      if (routerNav) {
        routerNav(targetPath);
        return;
      }
      if (typeof window !== "undefined") {
        window.history.pushState({}, "", targetPath);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
    },
    [routerNav],
  );

  const currentVersion =
    typeof report?.currentVersion === "string" ? report.currentVersion : "";
  const rollback =
    report && isRecord(report.rollback) ? report.rollback : undefined;
  const lastInstall =
    report && isRecord(report.lastInstall) ? report.lastInstall : undefined;
  const targetVersion =
    typeof rollback?.targetVersion === "string"
      ? rollback.targetVersion.trim() || undefined
      : undefined;
  const canRollback = Boolean(
    !guardRefreshing &&
    !guardRefreshError &&
    rollback?.available === true &&
    rollback?.rollbackSafe === true &&
    targetVersion &&
    typeof updateApi.rollbackToPreviousVersion === "function",
  );
  const rollbackTargetKey =
    canRollback && currentVersion && targetVersion
      ? `${currentVersion}->${targetVersion}`
      : null;
  const confirmChecked = Boolean(
    rollbackTargetKey && confirmedTargetKey === rollbackTargetKey,
  );

  useEffect(() => {
    canRollbackRef.current = canRollback;
    rollbackTargetKeyRef.current = rollbackTargetKey;
  }, [canRollback, rollbackTargetKey]);

  useEffect(() => {
    confirmedTargetKeyRef.current = confirmedTargetKey;
  }, [confirmedTargetKey]);

  useEffect(() => {
    confirmedTargetKeyRef.current = null;
    setConfirmedTargetKey(null);
  }, [rollbackTargetKey]);

  const handleConfirmRollback = useCallback(async () => {
    if (
      rollbackInFlightRef.current ||
      guardRefreshingRef.current ||
      guardRefreshErrorRef.current ||
      !canRollbackRef.current ||
      !rollbackTargetKeyRef.current ||
      confirmedTargetKeyRef.current !== rollbackTargetKeyRef.current ||
      typeof updateApi.rollbackToPreviousVersion !== "function"
    ) {
      return;
    }
    rollbackInFlightRef.current = true;
    setRollingBack(true);
    setFeedback(null);
    try {
      const result = await updateApi.rollbackToPreviousVersion();
      if (!mountedRef.current) return;
      if (result?.ok) {
        setConfirmOpen(false);
        confirmedTargetKeyRef.current = null;
        setConfirmedTargetKey(null);
        setFeedback({
          tone: "success",
          text: t(m.rollbackSuccess, { version: result.toVersion }),
        });
        refreshReport();
      } else {
        // The action rechecks eligibility and does not return a target on failure.
        setFeedback({
          tone: "danger",
          text: rollbackReasonCopy(result?.code, t) ?? t(r.unknownFailure),
        });
      }
    } catch {
      if (mountedRef.current) {
        setFeedback({ tone: "danger", text: t(r.unknownFailure) });
      }
    } finally {
      rollbackInFlightRef.current = false;
      if (mountedRef.current) {
        setRollingBack(false);
      }
    }
  }, [refreshReport, t, updateApi]);

  if (!report) {
    return null;
  }

  const effectiveFeedback =
    feedback ??
    (guardRefreshError
      ? { tone: "danger" as const, text: t(r.unknownFailure) }
      : null);
  const isConfirmDialogOpen = Boolean(confirmOpen && targetVersion);
  const suppressCardAlert = Boolean(
    isConfirmDialogOpen && effectiveFeedback?.tone === "danger",
  );
  // Desktop can also infer upgradedFrom from a local pointer or a viewed changelog.
  const from =
    typeof report.upgradedFrom === "string"
      ? report.upgradedFrom.trim()
      : undefined;
  const recordedUpgrade =
    from &&
    from !== currentVersion &&
    lastInstall?.version === currentVersion &&
    lastInstall.previousVersion === from;
  const history = normalizeHistoryItems(report.history);

  return (
    <div
      className="mt-5 space-y-5 border-t border-border pt-5"
      data-testid="desktop-update-time-machine"
    >
      {inRouter ? <RouterNavHelper onReady={handleNavReady} /> : null}

      {/* Replay What's New Highlight + 1-line Guard Report */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">
              {t(m.replayWhatsNewLabel)}
            </span>
            {currentVersion ? (
              <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
                {from && from !== currentVersion
                  ? t(recordedUpgrade ? m.upgradedFromSummary : r.changes, {
                      from,
                      to: currentVersion,
                    })
                  : t(m.versionSummary, { version: currentVersion })}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t(m.replayWhatsNewHint, { version: currentVersion })}
          </p>
        </div>
        <Button
          className="min-h-11 self-start sm:min-h-8 sm:self-center"
          data-testid="desktop-updates-replay-whats-new"
          onClick={handleReplayWhatsNew}
          size="compact"
          tone="secondary"
        >
          <Icon icon={GiftIcon} size={14} />
          <span>{t(m.replayWhatsNewButton)}</span>
        </Button>
      </div>

      {guardText ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3.5 py-2.5 text-xs leading-relaxed text-(--app-status-success-text)"
          data-testid="desktop-updates-guard-report"
          role="status"
        >
          <span aria-hidden="true" className="mt-0.5 shrink-0">
            <Icon icon={Shield01Icon} size={14} />
          </span>
          <span>{guardText}</span>
        </div>
      ) : null}

      {/* Local rollback candidate and eligibility */}
      <div
        className="rounded-xl border border-border bg-muted/35 p-4"
        data-testid="desktop-updates-rollback-card"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">
                {t(m.rollbackTitle)}
              </h3>
              <span
                className={
                  canRollback
                    ? "inline-flex items-center gap-1 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-0.5 text-xs font-medium text-(--app-status-success-text)"
                    : "inline-flex items-center gap-1 rounded-full border border-(--app-status-neutral-border) bg-(--app-status-neutral-surface) px-2 py-0.5 text-xs font-medium text-(--app-status-neutral-text)"
                }
                data-testid="desktop-updates-rollback-badge"
              >
                <Icon
                  icon={canRollback ? CheckmarkCircle02Icon : AlertCircleIcon}
                  size={12}
                />
                <span>
                  {canRollback
                    ? t(m.rollbackSafeBadge)
                    : t(m.rollbackUnavailableBadge)}
                </span>
              </span>
            </div>
            {recordedUpgrade && targetVersion && targetVersion !== from ? (
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {t(r.different)}
              </p>
            ) : null}
            <dl className="mt-3 grid grid-cols-2 gap-3 text-xs sm:max-w-sm">
              <div className="flex flex-col justify-between rounded-lg border border-border bg-background px-3 py-2">
                <dt className="text-muted-foreground">
                  {t(m.rollbackCurrentLabel)}
                </dt>
                <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                  {currentVersion || t(r.empty)}
                </dd>
              </div>
              <div className="flex flex-col justify-between rounded-lg border border-border bg-background px-3 py-2">
                <dt className="text-muted-foreground">{t(r.candidate)}</dt>
                <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                  {targetVersion ?? t(r.empty)}
                </dd>
              </div>
            </dl>
          </div>
          <Button
            aria-describedby={canRollback ? undefined : reasonId}
            className="min-h-11 self-start sm:min-h-8"
            data-testid="desktop-updates-rollback-btn"
            data-voice-risk="never"
            disabled={!canRollback || rollingBack}
            onClick={() => {
              confirmedTargetKeyRef.current = null;
              setConfirmedTargetKey(null);
              setFeedback(null);
              setConfirmOpen(true);
            }}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RotateLeft01Icon} size={14} />
            <span>
              {rollingBack
                ? t(m.rollbackRollingBack)
                : targetVersion
                  ? t(r.action, { version: targetVersion })
                  : t(m.rollbackButton)}
            </span>
          </Button>
        </div>

        {!canRollback ? (
          <div
            className="mt-3 rounded-lg border border-(--app-status-neutral-border) bg-background px-3 py-2 text-xs leading-relaxed text-muted-foreground"
            data-testid="desktop-updates-rollback-disabled-reason"
            id={reasonId}
          >
            <p>
              {rollbackReasonCopy(
                rollback?.reason ?? "not_available",
                t,
                targetVersion,
              ) ?? t(m.rollbackReasonUnavailable)}
            </p>
          </div>
        ) : null}

        {effectiveFeedback ? (
          <p
            aria-hidden={suppressCardAlert || undefined}
            className={
              suppressCardAlert
                ? "hidden"
                : effectiveFeedback.tone === "success"
                  ? "mt-3 text-xs text-(--app-status-success-text)"
                  : "mt-3 text-xs text-(--app-status-danger-text)"
            }
            data-testid="desktop-updates-rollback-feedback"
            hidden={suppressCardAlert}
            role={
              suppressCardAlert
                ? undefined
                : effectiveFeedback.tone === "danger"
                  ? "alert"
                  : "status"
            }
          >
            {effectiveFeedback.text}
          </p>
        ) : null}
      </div>

      {/* Update Health & Rollback History Timeline */}
      <div data-testid="desktop-updates-history">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Icon icon={Clock01Icon} size={14} />
          <h3>{t(m.historyTitle)}</h3>
        </div>
        {history.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {t(m.historyEmpty)}
          </p>
        ) : (
          <ol className="mt-2.5 space-y-2">
            {history.map((item, idx) => (
              <li
                className="rounded-xl border border-border bg-background px-3.5 py-2.5 text-xs"
                key={`${item.timestamp}-${item.failedVersion}-${idx}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium tabular-nums text-foreground">
                    {t(m.historyTransition, {
                      from: item.failedVersion,
                      to: item.restoredVersion,
                    })}
                  </span>
                  <span className="tabular-nums text-muted-foreground">
                    {formatHistoryTimestamp(item.timestamp, language)}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {item.stage ? (
                    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                      {stageLabel(item.stage, t)}
                    </span>
                  ) : null}
                  <span
                    className={
                      item.rollbackSafe
                        ? "rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] text-(--app-status-success-text)"
                        : "rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2 py-0.5 text-[11px] text-(--app-status-warning-text)"
                    }
                  >
                    {item.rollbackSafe
                      ? t(m.historySafeTag)
                      : t(m.historyUnsafeTag)}
                  </span>
                  {item.dbRestored ? (
                    <span className="rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] text-(--app-status-success-text)">
                      {t(m.historyDbRestored)}
                    </span>
                  ) : null}
                  {item.manualRecoveryRequired ? (
                    <span className="rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2 py-0.5 text-[11px] text-(--app-status-warning-text)">
                      {t(m.historyManualRecovery)}
                    </span>
                  ) : null}
                </div>
                {formatHistoryReason(item.reason, t) ? (
                  <p className="mt-1.5 leading-relaxed text-muted-foreground">
                    {formatHistoryReason(item.reason, t)}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </div>

      {/* Double-Confirmation Rollback Dialog */}
      {isConfirmDialogOpen && targetVersion ? (
        <ModalDialog
          closeOnBackdrop
          description={t(m.rollbackConfirmDescription, {
            from: currentVersion,
            to: targetVersion,
          })}
          footer={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                className="min-h-11 sm:min-h-8"
                disabled={rollingBack}
                onClick={() => setConfirmOpen(false)}
                size="compact"
                tone="ghost"
              >
                {t(m.rollbackConfirmCancel)}
              </Button>
              <Button
                className="min-h-11 sm:min-h-8"
                data-testid="desktop-updates-rollback-confirm-submit"
                data-voice-risk="never"
                disabled={!confirmChecked || !canRollback || rollingBack}
                onClick={() => void handleConfirmRollback()}
                size="compact"
                tone="primary"
              >
                {rollingBack
                  ? t(m.rollbackRollingBack)
                  : t(m.rollbackConfirmSubmit)}
              </Button>
            </div>
          }
          onClose={() => {
            if (!rollingBack) setConfirmOpen(false);
          }}
          size="sm"
          title={t(m.rollbackConfirmTitle)}
        >
          <div className="space-y-3 px-5 pt-1 pb-2 text-sm">
            <div
              className="flex items-start gap-2 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3.5 py-3 text-xs leading-relaxed text-(--app-status-success-text)"
              data-testid="desktop-updates-rollback-data-safe-note"
            >
              <span aria-hidden="true" className="mt-0.5 shrink-0">
                <Icon icon={Shield01Icon} size={14} />
              </span>
              <span>{t(m.rollbackConfirmDataSafe)}</span>
            </div>

            <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs leading-relaxed text-foreground">
              <input
                checked={confirmChecked}
                className="mt-0.5 size-4 shrink-0 accent-current"
                data-testid="desktop-updates-rollback-confirm-checkbox"
                disabled={rollingBack || !canRollback}
                onChange={(event) => {
                  const nextKey =
                    event.target.checked && rollbackTargetKey
                      ? rollbackTargetKey
                      : null;
                  confirmedTargetKeyRef.current = nextKey;
                  setConfirmedTargetKey(nextKey);
                }}
                type="checkbox"
              />
              <span>
                {t(m.rollbackConfirmCheckbox, { version: targetVersion })}
              </span>
            </label>

            {effectiveFeedback?.tone === "danger" ? (
              <p
                className="text-xs text-(--app-status-danger-text)"
                data-testid="desktop-updates-rollback-dialog-error"
                role="alert"
              >
                {effectiveFeedback.text}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}

      {/* Standalone Modal Fallback when replaying What's New outside the shell */}
      {localReplayOpen ? (
        <Suspense fallback={null}>
          <LazyDesktopWhatsNewCard
            currentVersion={report.currentVersion}
            foldedHighlights={localRankedReplay.foldedHighlights}
            guardReport={report}
            hiddenCount={localRankedReplay.hiddenCount}
            loadError={localReplayError}
            loading={localReplayLoading}
            mode="modal"
            onAcknowledge={() => setLocalReplayOpen(false)}
            onCollapse={() => setLocalReplayOpen(false)}
            onTryHighlight={handleLocalTryHighlight}
            topHighlight={localRankedReplay.topHighlight}
            upgradedFrom={report.upgradedFrom}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

export default DesktopUpdateTimeMachinePanel;
