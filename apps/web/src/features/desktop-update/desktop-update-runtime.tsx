import "./desktop-update.css";

import {
  AlertCircleIcon,
  ArrowDown02Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  GiftIcon,
} from "@hugeicons/core-free-icons";
import { isRecord } from "@linger/service-kit";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useInRouterContext, useLocation, useNavigate } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  type DeferredBackgroundUpgradeState,
  type DesktopChangelogEntry,
  type DesktopChangelogFeed,
  type DesktopShellUpdateHost,
  type DesktopUpdateGuardReport,
  type DesktopUpdateOpenPanelPayload,
  type DesktopUpdateProgress,
  type DesktopUpdateState,
  type DesktopVersionInfo,
  normalizeVersion as normalizeVersionString,
} from "@/features/auth/desktop-update";
import { useTranslation } from "@/i18n/use-translation";

import type { DesktopUpdateOrbKind } from "./desktop-update-orb";
import {
  beginDesktopUpdateDownloadCancel,
  registerDesktopUpdatePanelOpener,
  registerDesktopWhatsNewOpener,
  settleDesktopUpdateDownloadCancel,
  subscribeDesktopUpdateDownloadCanceled,
} from "./desktop-update-panel-trigger";
import { desktopUpdateMessages as m } from "./desktop-update.messages";
import {
  compareSemver,
  mergeReleaseHighlights,
  normalizeSemver,
  parseSemver,
  rankHighlightsForUser,
  readModuleActivity,
  recordModuleVisit,
  resolveUnseenUpgradeRange,
} from "./release-unbox-model";
import { useManualUpdateCheck } from "./use-manual-update-check";

const LazyDesktopUpdateSheet = lazy(() =>
  import("./desktop-update-sheet").then((mod) => ({
    default: mod.DesktopUpdateSheet,
  })),
);

const LazyDesktopWhatsNewCard = lazy(() =>
  import("./desktop-whats-new-card").then((mod) => ({
    default: mod.DesktopWhatsNewCard,
  })),
);

function RouterActivityAndNavBridge({
  onNavigateReady,
}: {
  readonly onNavigateReady: (fn: ((to: string) => void) | null) => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    recordModuleVisit(location.pathname);
  }, [location.pathname]);

  useEffect(() => {
    onNavigateReady((to) => {
      void navigate(to);
    });
    return () => onNavigateReady(null);
  }, [navigate, onNavigateReady]);

  return null;
}

const ORB_RADIUS = 13.2;
const ORB_CIRCUMFERENCE = 2 * Math.PI * ORB_RADIUS;
const COMPLETED_TOAST_AUTO_DISMISS_MS = 8_000;
const UP_TO_DATE_TOAST_AUTO_DISMISS_MS = 4_000;

const DESKTOP_UPDATE_STATE_KIND_MAP = {
  idle: true,
  checking: true,
  downloading: true,
  ready: true,
  waiting: true,
  installing: true,
  available: true,
  failed: true,
} as const satisfies Record<DesktopUpdateState["kind"], true>;

const DESKTOP_UPDATE_STATE_KINDS = new Set<string>(
  Object.keys(DESKTOP_UPDATE_STATE_KIND_MAP),
);

function isValidDesktopUpdateState(
  value: unknown,
): value is DesktopUpdateState {
  return (
    isRecord(value) &&
    typeof value.kind === "string" &&
    DESKTOP_UPDATE_STATE_KINDS.has(value.kind)
  );
}

function readDesktopHost(): DesktopShellUpdateHost | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: DesktopShellUpdateHost }).lingerDesktop;
}

function normalizeVersion(version: unknown): string {
  return typeof version === "string" ? normalizeVersionString(version) : "";
}

function normalizeRollbackNotice(
  raw: unknown,
  fallbackVersion: string,
): DesktopVersionInfo["rollbackNotice"] {
  if (!isRecord(raw)) return undefined;
  const fromVersion =
    typeof raw.fromVersion === "string" ? raw.fromVersion.trim() : "";
  const rawTo = typeof raw.toVersion === "string" ? raw.toVersion.trim() : "";
  const toVersion = rawTo || fallbackVersion;
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  return { fromVersion, toVersion, reason };
}

function computeProgressPercent(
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
function findReleaseEntry(
  feed: DesktopChangelogFeed | null | undefined,
  version: unknown,
): DesktopChangelogEntry | null {
  const target = normalizeVersion(version);
  if (
    !feed ||
    !Array.isArray(feed.releases) ||
    !feed.releases.length ||
    !target
  )
    return null;
  return (
    feed.releases.find(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        normalizeVersion(entry.version) === target,
    ) ?? null
  );
}

/**
 * Picks the most recent valid release entry at or below `targetVersion` (or the
 * newest entry in the feed) so "About > Changelog" never degenerates into a
 * bare status line when an exact version entry is temporarily absent (#1572).
 */
function findFallbackReleaseEntry(
  feed: DesktopChangelogFeed | null | undefined,
  version: unknown,
): DesktopChangelogEntry | null {
  if (!feed || !Array.isArray(feed.releases) || !feed.releases.length) {
    return null;
  }
  const valid = feed.releases
    .filter(
      (entry): entry is DesktopChangelogEntry =>
        entry !== null &&
        typeof entry === "object" &&
        Boolean(parseSemver(entry.version)),
    )
    .sort((a, b) => compareSemver(b.version, a.version));
  if (valid.length === 0) return null;
  const target = normalizeVersion(version);
  if (target && parseSemver(target)) {
    const atOrBelow = valid.find(
      (entry) => compareSemver(entry.version, target) <= 0,
    );
    if (atOrBelow) return atOrBelow;
  }
  return valid[0] ?? null;
}

function resolveSheetTargetMode(
  state: DesktopUpdateState | undefined,
  rollbackNotice: DesktopVersionInfo["rollbackNotice"],
): string {
  if (state) {
    if (state.kind === "failed") {
      return state.phase === "check" ? "check-failed" : "failed";
    }
    if (state.kind === "available") {
      return state.downloadPending
        ? "available:download"
        : "available:external";
    }
    if (state.kind !== "idle") {
      return state.kind;
    }
  }
  if (rollbackNotice) return "rollback";
  return state?.kind ?? "idle";
}

function updateStateTargetIdentity(
  state: DesktopUpdateState | undefined,
): string {
  if (!state) return "";
  const scope =
    "scope" in state && typeof state.scope === "string" ? state.scope : "";
  const action =
    "action" in state && typeof state.action === "string" ? state.action : "";
  const version = "version" in state ? normalizeVersion(state.version) : "";
  const mode = resolveSheetTargetMode(state, undefined);
  return `${scope}|${mode}|${action}|${version}`;
}

function deferredUpgradeIdentity(
  state: DeferredBackgroundUpgradeState | null | undefined,
): string {
  if (!state) return "";
  const components = Array.isArray(state.pendingComponents)
    ? [...state.pendingComponents].sort().join(",")
    : "";
  return `${state.phase ?? ""}|${state.mode ?? ""}|${normalizeVersion(state.targetVersion)}|${components}`;
}

/**
 * Portaled top-center porcelain status capsule with independent hover/focus
 * pause flags. Unmounting the component resets both flags cleanly.
 */
function UpdateStatusToast({
  actionLabel,
  autoDismissMs,
  closeLabel,
  label,
  onAction,
  onDismiss,
  testId,
}: {
  readonly actionLabel?: string;
  readonly autoDismissMs: number;
  readonly closeLabel: string;
  readonly label: string;
  readonly onAction?: () => void;
  readonly onDismiss: () => void;
  readonly testId: string;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pageVisible, setPageVisible] = useState(
    () =>
      typeof document === "undefined" || document.visibilityState === "visible",
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncVisibility = () => {
      setPageVisible(document.visibilityState === "visible");
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, []);

  useEffect(() => {
    if (hovered || focused || !pageVisible) return;
    const timer = window.setTimeout(onDismiss, autoDismissMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [autoDismissMs, focused, hovered, onDismiss, pageVisible]);

  const toastNode = (
    <div
      className="linger-upd-toast"
      data-testid={testId}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
        }
      }}
      onFocus={() => setFocused(true)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      role="status"
    >
      <span aria-hidden="true" className="linger-upd-toast-dot" />
      <span className="linger-upd-toast-label">{label}</span>
      {actionLabel && onAction ? (
        <button
          className="linger-upd-toast-action"
          onClick={onAction}
          type="button"
        >
          {actionLabel}
        </button>
      ) : null}
      <button
        aria-label={closeLabel}
        className="linger-upd-toast-close"
        data-voice-close
        onClick={onDismiss}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={11} />
      </button>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(toastNode, document.body)
    : toastNode;
}

/**
 * Lazy-loaded v12 desktop update controller. Renders the 28×28 porcelain orb
 * above the bottom-left avatar only when an update is downloading, ready,
 * available, waiting, installing, failed during download/install, or rolled
 * back (never for background/manual check failures where no update is known),
 * and hosts the lazy-loaded centered macOS Software Update sheet on demand.
 */
export interface DesktopUpdateRuntimeProps {
  readonly onPanelOpenerMount?: () => boolean;
  readonly onPanelOpenerUnmount?: () => void;
}

export function DesktopUpdateRuntime({
  onPanelOpenerMount,
  onPanelOpenerUnmount,
}: DesktopUpdateRuntimeProps = {}) {
  const { language, t } = useTranslation();
  const isZh = language === "zh-CN";
  const inRouter = useInRouterContext();
  const [host] = useState(readDesktopHost);
  const api = host?.update;
  const [state, setState] = useState<DesktopUpdateState>();
  const [initialStateHydration, setInitialStateHydration] = useState<
    "pending" | "ready" | "failed"
  >(() => (api ? "pending" : "ready"));
  const initialStateHydrationRef = useRef<"pending" | "ready" | "failed">(
    api ? "pending" : "ready",
  );
  const liveStateVersionRef = useRef(0);
  const stateReadSeqRef = useRef(0);
  const updateInitialStateHydration = useCallback(
    (next: "pending" | "ready" | "failed") => {
      initialStateHydrationRef.current = next;
      setInitialStateHydration(next);
    },
    [],
  );
  const applyStateSnapshot = useCallback(
    (next: DesktopUpdateState) => {
      const previousKind = stateRef.current?.kind;
      if (next.kind === "downloading" && previousKind !== "downloading") {
        downloadEpochRef.current += 1;
        canceledDownloadEpochRef.current = null;
        setCancelDownloadRequested(false);
      } else if (next.kind !== "downloading") {
        canceledDownloadEpochRef.current = null;
        setCancelDownloadRequested(false);
      }
      stateRef.current = next;
      setState(next);
      updateInitialStateHydration("ready");
      if (next.kind === "idle" && sheetCheckTrackingRef.current) {
        sheetCheckTrackingRef.current = false;
        setSheetCheckedAt(new Date().toISOString());
      } else if (next.kind !== "checking") {
        sheetCheckTrackingRef.current = false;
      }
    },
    [updateInitialStateHydration],
  );
  const [deferredUpgrade, setDeferredUpgrade] =
    useState<DeferredBackgroundUpgradeState | null>(null);
  const [confirmForceSwitch, setConfirmForceSwitch] = useState(false);
  const [info, setInfo] = useState<Partial<DesktopVersionInfo>>();
  const [guardReport, setGuardReport] =
    useState<DesktopUpdateGuardReport | null>(null);
  const [open, setOpen] = useState(false);
  const [openCount, setOpenCount] = useState(0);
  const [dismissedCompletedVersion, setDismissedCompletedVersion] = useState<
    string | null
  >(null);
  const [justUpdatedVersion, setJustUpdatedVersion] = useState<string | null>(
    null,
  );
  const [sheetCheckedAt, setSheetCheckedAt] = useState<string | null>(null);
  const [sheetActionBusy, setSheetActionBusy] = useState(false);
  const [cancelDownloadBusy, setCancelDownloadBusy] = useState(false);
  const [cancelDownloadRequested, setCancelDownloadRequested] = useState(false);
  const [sheetActionError, setSheetActionError] = useState<string | null>(null);
  const [deferredActionBusy, setDeferredActionBusy] = useState(false);
  const [deferredActionError, setDeferredActionError] = useState<string | null>(
    null,
  );
  const sheetActionInFlightRef = useRef(false);
  const sheetActionTokenSeqRef = useRef(0);
  const activeSheetActionTokenRef = useRef<number | null>(null);
  const recoveryReadActionTokenRef = useRef<number | null>(null);
  const cancelDownloadInFlightRef = useRef(false);
  const downloadCanceledDuringActionRef = useRef(false);
  const downloadEpochRef = useRef(0);
  const canceledDownloadEpochRef = useRef<number | null>(null);
  const sheetGenerationRef = useRef(0);
  const sheetActionSeqRef = useRef(0);
  const sheetTargetKeyRef = useRef("");
  const deferredActionInFlightRef = useRef(false);
  const deferredGenerationRef = useRef(0);
  const deferredActionSeqRef = useRef(0);
  const deferredIdentityRef = useRef("");
  const sheetCheckTrackingRef = useRef(false);
  const runtimeMountedRef = useRef(false);
  const consumePendingInFlightRef = useRef(false);
  const consumePendingSeqRef = useRef(0);
  const cancelDownloadSeqRef = useRef(0);
  const canceledSheetActionSeqRef = useRef<number | null>(null);
  const canceledSheetActionGenRef = useRef<number | null>(null);
  const openPanelRequestHandlerRef = useRef<
    (payload?: DesktopUpdateOpenPanelPayload | null) => void
  >(() => undefined);
  const [changelogResult, setChangelogResult] = useState<{
    readonly key: string;
    readonly attempt: number;
    readonly matched: boolean;
    readonly feed: DesktopChangelogFeed | null;
  } | null>(null);
  const [unboxFeed, setUnboxFeed] = useState<DesktopChangelogFeed | null>(null);
  const [unboxCheckedKey, setUnboxCheckedKey] = useState<string>("");
  const [giftCardOpen, setGiftCardOpen] = useState(false);
  const [giftCardReplay, setGiftCardReplay] = useState(false);
  const [giftFocusOnOpen, setGiftFocusOnOpen] = useState(false);
  const [giftReplayLoading, setGiftReplayLoading] = useState(false);
  const [giftReplayError, setGiftReplayError] = useState(false);
  const [giftDismissedVersion, setGiftDismissedVersion] = useState<string>("");
  const autoOpenedKeyRef = useRef<string>("");
  const silentMarkedKeyRef = useRef<string>("");
  const replaySeqRef = useRef(0);
  const giftOrbRef = useRef<HTMLButtonElement>(null);
  const routerNavigateRef = useRef<((to: string) => void) | null>(null);

  const handleRouterNavigateReady = useCallback(
    (fn: ((to: string) => void) | null) => {
      routerNavigateRef.current = fn;
    },
    [],
  );

  const stateRef = useRef<DesktopUpdateState | undefined>(undefined);
  const currentVersionRef = useRef(host?.version ?? "");
  const rollbackNoticeRef =
    useRef<DesktopVersionInfo["rollbackNotice"]>(undefined);

  const currentVersion =
    typeof guardReport?.currentVersion === "string" &&
    guardReport.currentVersion.trim()
      ? guardReport.currentVersion
      : typeof info?.appVersion === "string"
        ? info.appVersion
        : typeof host?.version === "string"
          ? host.version
          : "";
  const rollbackNotice = useMemo(
    () => normalizeRollbackNotice(info?.rollbackNotice, currentVersion),
    [currentVersion, info?.rollbackNotice],
  );
  const completedUpdate = info?.completedUpdate;

  useEffect(() => {
    currentVersionRef.current = currentVersion;
  }, [currentVersion]);

  useEffect(() => {
    rollbackNoticeRef.current = rollbackNotice;
  }, [rollbackNotice]);

  const activeCompletedUpdate =
    completedUpdate &&
    info?.lastSeenChangelogVersion !== completedUpdate.version &&
    dismissedCompletedVersion !== completedUpdate.version
      ? completedUpdate
      : undefined;

  const acknowledgeCompletedUpdate = useCallback(
    (version: string) => {
      setDismissedCompletedVersion(version);
      setInfo((prev) =>
        prev
          ? {
              ...prev,
              lastSeenChangelogVersion: version,
              completedUpdate:
                prev.completedUpdate?.version === version
                  ? undefined
                  : prev.completedUpdate,
            }
          : prev,
      );
      void api?.markChangelogSeen?.(version).catch(() => undefined);
    },
    [api],
  );

  const openPanel = useCallback(() => {
    sheetGenerationRef.current += 1;
    setGiftCardOpen(false);
    setSheetActionError(null);
    setOpen(true);
    setOpenCount((count) => count + 1);
  }, []);

  const openWhatsNewReplay = useCallback(() => {
    const seq = ++replaySeqRef.current;
    setOpen(false);
    setGiftCardReplay(true);
    setGiftFocusOnOpen(false);
    setGiftReplayError(false);
    setGiftCardOpen(true);
    if (api?.getChangelog) {
      setGiftReplayLoading(true);
      void api
        .getChangelog()
        .then((feed) => {
          if (replaySeqRef.current !== seq) return;
          setGiftReplayLoading(false);
          if (feed) {
            setUnboxFeed(feed);
            setGiftReplayError(false);
          } else {
            setGiftReplayError(true);
          }
        })
        .catch(() => {
          if (replaySeqRef.current !== seq) return;
          setGiftReplayLoading(false);
          setGiftReplayError(true);
        });
    } else {
      setGiftReplayLoading(false);
    }
    if (api?.getGuardReport) {
      void api
        .getGuardReport()
        .then((report) => {
          if (replaySeqRef.current !== seq) return;
          if (report) setGuardReport(report);
        })
        .catch(() => undefined);
    }
  }, [api]);

  useEffect(() => {
    if (inRouter || typeof window === "undefined") return;
    recordModuleVisit(window.location.pathname);
    const onPopState = () => recordModuleVisit(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [inRouter]);

  const handleBeforeManualCheck = useCallback(() => {
    if (activeCompletedUpdate) {
      acknowledgeCompletedUpdate(activeCompletedUpdate.version);
    }
  }, [acknowledgeCompletedUpdate, activeCompletedUpdate]);

  const {
    upToDateToast,
    dismissUpToDateToast,
    handleStateChange,
    triggerMenuAction,
  } = useManualUpdateCheck({
    api,
    stateRef,
    currentVersionRef,
    rollbackNoticeRef,
    onBeforeManualCheck: handleBeforeManualCheck,
    onOpenPanel: openPanel,
  });

  const openPanelAndClearToast = useCallback(() => {
    dismissUpToDateToast();
    openPanel();
  }, [dismissUpToDateToast, openPanel]);

  useEffect(() => {
    if (!api) return;
    let active = true;
    runtimeMountedRef.current = true;
    const handleOpenPanelRequest = (
      payload?: DesktopUpdateOpenPanelPayload | null,
    ) => {
      if (payload?.checkStarted) {
        sheetCheckTrackingRef.current = true;
        if (stateRef.current?.kind === "idle") {
          setSheetCheckedAt(new Date().toISOString());
        } else {
          setSheetCheckedAt(null);
        }
      }
      openPanelAndClearToast();
    };
    openPanelRequestHandlerRef.current = handleOpenPanelRequest;
    const refreshInfo = () => {
      void api
        .getInfo?.()
        .then((next) => {
          if (!active || !isRecord(next)) return;
          const nextAppVersion =
            typeof next.appVersion === "string" && next.appVersion.trim()
              ? next.appVersion.trim()
              : currentVersionRef.current;
          const normalizedRollback = normalizeRollbackNotice(
            next.rollbackNotice,
            nextAppVersion,
          );
          const normalizedInfo: Partial<DesktopVersionInfo> = {
            ...next,
            ...(typeof next.appVersion === "string"
              ? { appVersion: next.appVersion }
              : {}),
            rollbackNotice: normalizedRollback,
          };
          setInfo(normalizedInfo);
          if (nextAppVersion) currentVersionRef.current = nextAppVersion;
          rollbackNoticeRef.current = normalizedRollback;
        })
        .catch(() => undefined);
      void api
        .getGuardReport?.()
        .then((report) => {
          if (active && report) setGuardReport(report);
        })
        .catch(() => undefined);
    };
    const initialReadSeq = ++stateReadSeqRef.current;
    const liveVersionAtMount = liveStateVersionRef.current;
    void api
      .getState()
      .then((next) => {
        if (
          !active ||
          stateReadSeqRef.current !== initialReadSeq ||
          liveStateVersionRef.current !== liveVersionAtMount
        ) {
          return;
        }
        if (!isValidDesktopUpdateState(next)) {
          if (stateRef.current === undefined) {
            updateInitialStateHydration("failed");
          }
          return;
        }
        applyStateSnapshot(next);
      })
      .catch(() => {
        if (
          !active ||
          stateReadSeqRef.current !== initialReadSeq ||
          liveStateVersionRef.current !== liveVersionAtMount
        ) {
          return;
        }
        if (stateRef.current === undefined) {
          updateInitialStateHydration("failed");
        }
      });
    refreshInfo();
    const off = api.onState((next) => {
      if (!active || !isValidDesktopUpdateState(next)) return;
      liveStateVersionRef.current += 1;
      updateInitialStateHydration("ready");
      if (
        recoveryReadActionTokenRef.current !== null &&
        activeSheetActionTokenRef.current === recoveryReadActionTokenRef.current
      ) {
        recoveryReadActionTokenRef.current = null;
        activeSheetActionTokenRef.current = null;
        sheetActionSeqRef.current += 1;
        sheetActionInFlightRef.current = false;
        downloadCanceledDuringActionRef.current = false;
        canceledSheetActionSeqRef.current = null;
        canceledSheetActionGenRef.current = null;
        setSheetActionBusy(false);
      }
      const previous = stateRef.current;
      const previousKind = previous?.kind;
      const prevIdentity = updateStateTargetIdentity(previous);
      const nextIdentity = updateStateTargetIdentity(next);
      if (prevIdentity && nextIdentity && prevIdentity !== nextIdentity) {
        sheetGenerationRef.current += 1;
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
      if (
        (next.kind === "idle" || next.kind === "failed") &&
        sheetActionInFlightRef.current &&
        (downloadCanceledDuringActionRef.current ||
          canceledSheetActionSeqRef.current === sheetActionSeqRef.current)
      ) {
        sheetActionSeqRef.current += 1;
        activeSheetActionTokenRef.current = null;
        recoveryReadActionTokenRef.current = null;
        sheetActionInFlightRef.current = false;
        downloadCanceledDuringActionRef.current = false;
        canceledSheetActionSeqRef.current = null;
        canceledSheetActionGenRef.current = null;
        setSheetActionBusy(false);
      }
      stateRef.current = next;
      setState(next);
      setSheetActionError(null);
      if (next.kind === "checking") {
        setSheetCheckedAt(null);
      } else if (next.kind === "idle") {
        if (sheetCheckTrackingRef.current || previousKind === "checking") {
          sheetCheckTrackingRef.current = false;
          setSheetCheckedAt(new Date().toISOString());
        }
        refreshInfo();
      } else if (next.kind === "failed") {
        sheetCheckTrackingRef.current = false;
        refreshInfo();
      } else {
        sheetCheckTrackingRef.current = false;
      }
      handleStateChange(next);
    });
    const offOpenPanel = api.onOpenPanel?.((payload) => {
      if (!active) return;
      handleOpenPanelRequest(payload);
    });
    if (
      typeof api.consumePendingOpenPanel === "function" &&
      !consumePendingInFlightRef.current
    ) {
      const consumeSeq = ++consumePendingSeqRef.current;
      consumePendingInFlightRef.current = true;
      void api
        .consumePendingOpenPanel()
        .then((pending) => {
          if (consumePendingSeqRef.current === consumeSeq) {
            consumePendingInFlightRef.current = false;
          }
          if (!runtimeMountedRef.current || !pending) return;
          openPanelRequestHandlerRef.current(pending);
        })
        .catch(() => {
          if (consumePendingSeqRef.current === consumeSeq) {
            consumePendingInFlightRef.current = false;
          }
        });
    }
    let receivedLiveDeferred = false;
    if (api.getDeferredBackgroundUpgrade) {
      void api
        .getDeferredBackgroundUpgrade()
        .then((next) => {
          if (
            active &&
            !receivedLiveDeferred &&
            next &&
            typeof next === "object"
          ) {
            deferredIdentityRef.current = deferredUpgradeIdentity(next);
            setDeferredUpgrade(next);
          }
        })
        .catch(() => undefined);
    }
    const offDeferred = api.onDeferredBackgroundUpgrade?.((next) => {
      if (!active || !next || typeof next !== "object") return;
      receivedLiveDeferred = true;
      const nextIdentity = deferredUpgradeIdentity(next);
      const identityChanged = nextIdentity !== deferredIdentityRef.current;
      deferredIdentityRef.current = nextIdentity;
      if (identityChanged) {
        deferredGenerationRef.current += 1;
        setDeferredActionError(null);
      }
      setDeferredUpgrade(next);
      if (next.phase === "idle" || next.phase === "switching") {
        setConfirmForceSwitch(false);
      }
      if (next.phase === "idle") {
        refreshInfo();
      }
    });
    return () => {
      active = false;
      runtimeMountedRef.current = false;
      off();
      offOpenPanel?.();
      offDeferred?.();
    };
  }, [
    api,
    applyStateSnapshot,
    handleStateChange,
    openPanelAndClearToast,
    updateInitialStateHydration,
  ]);

  useEffect(() => {
    if (!api) return;
    const offUpdate = registerDesktopUpdatePanelOpener((options) => {
      if (options?.mode === "sheet") {
        openPanelAndClearToast();
        return;
      }
      triggerMenuAction();
    });
    if (onPanelOpenerMount?.()) {
      openPanelAndClearToast();
    }
    const offWhatsNew = registerDesktopWhatsNewOpener(openWhatsNewReplay);
    const offCancel = subscribeDesktopUpdateDownloadCanceled((event) => {
      if (event.source === "sheet") return;
      if (event.phase === "started") {
        if (sheetActionInFlightRef.current) {
          canceledSheetActionSeqRef.current = sheetActionSeqRef.current;
          canceledSheetActionGenRef.current = event.gen;
        }
        return;
      }
      if (canceledSheetActionGenRef.current !== event.gen) {
        return;
      }
      if (event.phase === "failed") {
        if (!downloadCanceledDuringActionRef.current) {
          canceledSheetActionSeqRef.current = null;
          canceledSheetActionGenRef.current = null;
        }
        return;
      }
      if (
        sheetActionInFlightRef.current &&
        canceledSheetActionSeqRef.current === sheetActionSeqRef.current
      ) {
        if (
          stateRef.current?.kind === "idle" ||
          stateRef.current?.kind === "failed"
        ) {
          sheetActionSeqRef.current += 1;
          activeSheetActionTokenRef.current = null;
          recoveryReadActionTokenRef.current = null;
          sheetActionInFlightRef.current = false;
          downloadCanceledDuringActionRef.current = false;
          canceledSheetActionSeqRef.current = null;
          canceledSheetActionGenRef.current = null;
          if (runtimeMountedRef.current) {
            setSheetActionBusy(false);
          }
        } else {
          downloadCanceledDuringActionRef.current = true;
        }
      }
    });
    return () => {
      onPanelOpenerUnmount?.();
      offUpdate();
      offWhatsNew();
      offCancel();
    };
  }, [
    api,
    onPanelOpenerMount,
    onPanelOpenerUnmount,
    openPanelAndClearToast,
    openWhatsNewReplay,
    triggerMenuAction,
  ]);

  const isSheetStatePending =
    state === undefined && initialStateHydration === "pending";
  const sheetState: DesktopUpdateState | undefined =
    state !== undefined
      ? state
      : initialStateHydration === "pending"
        ? { kind: "checking" }
        : initialStateHydration === "failed"
          ? {
              kind: "failed",
              phase: "check",
              error: "Unable to read update state",
            }
          : undefined;
  const isCheckFailed =
    sheetState?.kind === "failed" && sheetState.phase === "check";

  const orbKind = useMemo<DesktopUpdateOrbKind | null>(() => {
    if (state) {
      if (
        state.kind === "installing" ||
        state.kind === "ready" ||
        state.kind === "waiting" ||
        state.kind === "downloading" ||
        state.kind === "available"
      ) {
        return state.kind;
      }
      if (state.kind === "failed" && state.phase !== "check") {
        return "failed";
      }
    }
    if (rollbackNotice) return "rollback";
    return null;
  }, [rollbackNotice, state]);

  const normalizedCurrentVersion = normalizeSemver(currentVersion);
  const lastSeenVersion =
    giftDismissedVersion === normalizedCurrentVersion &&
    normalizedCurrentVersion
      ? normalizedCurrentVersion
      : (info?.lastSeenChangelogVersion ??
        guardReport?.lastSeenChangelogVersion);

  const unseenRange = useMemo(
    () =>
      resolveUnseenUpgradeRange({
        currentVersion,
        upgradedFrom: guardReport?.upgradedFrom,
        lastSeenChangelogVersion: lastSeenVersion,
      }),
    [currentVersion, guardReport?.upgradedFrom, lastSeenVersion],
  );

  const unboxRangeKey =
    unseenRange.shouldCheck && unseenRange.baselineVersion
      ? `${unseenRange.baselineVersion}->${normalizedCurrentVersion}`
      : "";

  useEffect(() => {
    if (
      !api?.getChangelog ||
      !unseenRange.shouldCheck ||
      !unboxRangeKey ||
      unboxCheckedKey === unboxRangeKey
    ) {
      return;
    }
    let active = true;
    void api
      .getChangelog()
      .then((feed) => {
        if (!active) return;
        setUnboxFeed(feed ?? null);
        setUnboxCheckedKey(unboxRangeKey);
      })
      .catch(() => {
        if (!active) return;
        setUnboxCheckedKey(unboxRangeKey);
      });
    return () => {
      active = false;
    };
  }, [api, unseenRange.shouldCheck, unboxRangeKey, unboxCheckedKey]);

  const activeChangelogFeed = unboxFeed ?? changelogResult?.feed ?? null;
  const effectiveBaselineVersion = giftCardReplay
    ? (unseenRange.baselineVersion ?? guardReport?.upgradedFrom)
    : unseenRange.baselineVersion;

  const mergedUnbox = useMemo(
    () =>
      mergeReleaseHighlights({
        feed: activeChangelogFeed,
        baselineVersion: effectiveBaselineVersion,
        currentVersion,
        isZh,
        replayLatest: giftCardReplay,
      }),
    [
      activeChangelogFeed,
      effectiveBaselineVersion,
      currentVersion,
      isZh,
      giftCardReplay,
    ],
  );

  // 100% silence on pure bug-fix upgrades: no popup, no badge, silently advance watermark.
  useEffect(() => {
    if (
      !unseenRange.shouldCheck ||
      !unboxRangeKey ||
      unboxCheckedKey !== unboxRangeKey ||
      mergedUnbox.matchedReleaseCount === 0 ||
      mergedUnbox.highlights.length > 0 ||
      !normalizedCurrentVersion ||
      silentMarkedKeyRef.current === unboxRangeKey
    ) {
      return;
    }
    silentMarkedKeyRef.current = unboxRangeKey;
    setGiftDismissedVersion(normalizedCurrentVersion);
    setInfo((prev) =>
      prev
        ? { ...prev, lastSeenChangelogVersion: normalizedCurrentVersion }
        : { lastSeenChangelogVersion: normalizedCurrentVersion },
    );
    void api
      ?.markChangelogSeen?.(normalizedCurrentVersion)
      .catch(() => undefined);
  }, [
    api,
    mergedUnbox.highlights.length,
    mergedUnbox.matchedReleaseCount,
    normalizedCurrentVersion,
    unboxCheckedKey,
    unboxRangeKey,
    unseenRange.shouldCheck,
  ]);

  const hasUnseenHighlights = Boolean(
    unseenRange.shouldCheck &&
    unboxRangeKey &&
    unboxCheckedKey === unboxRangeKey &&
    mergedUnbox.highlights.length > 0 &&
    giftDismissedVersion !== normalizedCurrentVersion,
  );

  // Auto-open the single merged Gift Card once for an unseen feature highlight upgrade.
  useEffect(() => {
    if (
      !hasUnseenHighlights ||
      orbKind !== null ||
      open ||
      autoOpenedKeyRef.current === unboxRangeKey
    ) {
      return;
    }
    autoOpenedKeyRef.current = unboxRangeKey;
    setGiftCardReplay(false);
    setGiftFocusOnOpen(false);
    setGiftReplayError(false);
    setGiftCardOpen(true);
  }, [hasUnseenHighlights, open, orbKind, unboxRangeKey]);

  const rankedUnbox = useMemo(() => {
    if (!giftCardOpen) {
      return { topHighlight: null, foldedHighlights: [], hiddenCount: 0 };
    }
    const pathname =
      typeof window !== "undefined" ? window.location.pathname : "";
    return rankHighlightsForUser(
      mergedUnbox.highlights,
      readModuleActivity(),
      pathname,
    );
  }, [mergedUnbox.highlights, giftCardOpen]);

  const handleGiftCollapse = useCallback(() => {
    setGiftCardOpen(false);
    setGiftCardReplay(false);
    setGiftFocusOnOpen(false);
    setGiftReplayLoading(false);
    setGiftReplayError(false);
  }, []);

  const handleGiftAcknowledge = useCallback(() => {
    setGiftCardOpen(false);
    setGiftCardReplay(false);
    setGiftFocusOnOpen(false);
    setGiftReplayLoading(false);
    setGiftReplayError(false);
    if (normalizedCurrentVersion) {
      setGiftDismissedVersion(normalizedCurrentVersion);
      setInfo((prev) =>
        prev
          ? { ...prev, lastSeenChangelogVersion: normalizedCurrentVersion }
          : { lastSeenChangelogVersion: normalizedCurrentVersion },
      );
      void api
        ?.markChangelogSeen?.(normalizedCurrentVersion)
        .catch(() => undefined);
    }
  }, [api, normalizedCurrentVersion]);

  const handleGiftTryHighlight = useCallback(
    (targetPath: string) => {
      handleGiftAcknowledge();
      if (routerNavigateRef.current) {
        routerNavigateRef.current(targetPath);
        return;
      }
      if (typeof window !== "undefined") {
        window.history.pushState({}, "", targetPath);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
    },
    [handleGiftAcknowledge],
  );

  const handleOpenEvolutionAtlas = useCallback(() => {
    const pathname =
      typeof window !== "undefined" ? window.location.pathname : "";
    const match = pathname.match(/^\/t\/([^/]+)/u);
    if (!match?.[1]) return;
    handleGiftTryHighlight(`/t/${match[1]}/evolution`);
  }, [handleGiftTryHighlight]);

  const targetVersion = useMemo(() => {
    if (
      state &&
      (state.kind === "downloading" ||
        state.kind === "ready" ||
        state.kind === "waiting" ||
        state.kind === "installing" ||
        state.kind === "available" ||
        (state.kind === "failed" && state.phase !== "check")) &&
      typeof state.version === "string" &&
      state.version.trim()
    ) {
      return state.version;
    }
    if (
      state?.kind === "failed" &&
      typeof state.failedVersion === "string" &&
      state.failedVersion.trim()
    ) {
      return state.failedVersion;
    }
    if (
      typeof rollbackNotice?.fromVersion === "string" &&
      rollbackNotice.fromVersion.trim()
    ) {
      return rollbackNotice.fromVersion;
    }
    return currentVersion;
  }, [currentVersion, rollbackNotice, state]);

  const cacheKey = normalizeVersion(targetVersion);
  const hasSettledChangelog =
    changelogResult !== null &&
    changelogResult.key === cacheKey &&
    (changelogResult.matched || changelogResult.attempt === openCount);

  useEffect(() => {
    if (
      !open ||
      isCheckFailed ||
      isSheetStatePending ||
      !api?.getChangelog ||
      hasSettledChangelog
    ) {
      return;
    }
    let active = true;
    void api
      .getChangelog()
      .then((feed) => {
        if (!active) return;
        const normalizedFeed = feed ?? null;
        setChangelogResult({
          key: cacheKey,
          attempt: openCount,
          matched: findReleaseEntry(normalizedFeed, cacheKey) !== null,
          feed: normalizedFeed,
        });
      })
      .catch(() => {
        if (!active) return;
        setChangelogResult({
          key: cacheKey,
          attempt: openCount,
          matched: false,
          feed: null,
        });
      });
    return () => {
      active = false;
    };
  }, [
    api,
    cacheKey,
    hasSettledChangelog,
    isCheckFailed,
    isSheetStatePending,
    open,
    openCount,
  ]);

  const changelogLoading = Boolean(
    open &&
    !isCheckFailed &&
    (isSheetStatePending || (api?.getChangelog && !hasSettledChangelog)),
  );
  const changelog = changelogResult?.feed ?? null;

  const sheetMode = resolveSheetTargetMode(sheetState, rollbackNotice);
  const sheetScope =
    sheetState && "scope" in sheetState && typeof sheetState.scope === "string"
      ? sheetState.scope
      : "";
  const sheetAction =
    sheetState &&
    "action" in sheetState &&
    typeof sheetState.action === "string"
      ? sheetState.action
      : "";
  const sheetTargetKey = `${sheetScope}|${sheetMode}|${sheetAction}|${normalizeVersion(targetVersion)}|${normalizeVersion(rollbackNotice?.fromVersion)}|${normalizeVersion(rollbackNotice?.toVersion)}`;

  useEffect(() => {
    if (sheetTargetKeyRef.current !== sheetTargetKey) {
      sheetTargetKeyRef.current = sheetTargetKey;
      sheetGenerationRef.current += 1;
      setSheetActionError(null);
    }
  }, [sheetTargetKey]);

  const handleClose = useCallback(() => {
    sheetGenerationRef.current += 1;
    setOpen(false);
    setJustUpdatedVersion(null);
    setSheetCheckedAt(null);
    setSheetActionError(null);
    sheetCheckTrackingRef.current = false;
  }, []);
  const runSheetAction = useCallback(
    async (
      action: (() => Promise<void>) | undefined,
      options?: { readonly recoverUnhydratedState?: boolean },
    ): Promise<boolean> => {
      if (
        sheetActionInFlightRef.current ||
        activeSheetActionTokenRef.current !== null ||
        typeof action !== "function"
      ) {
        return false;
      }
      const actionGen = sheetGenerationRef.current;
      const actionTarget = sheetTargetKeyRef.current;
      const actionSeq = ++sheetActionSeqRef.current;
      const actionToken = ++sheetActionTokenSeqRef.current;
      const liveVersionBeforeAction = liveStateVersionRef.current;
      downloadCanceledDuringActionRef.current = false;
      canceledSheetActionSeqRef.current = null;
      canceledSheetActionGenRef.current = null;
      sheetActionInFlightRef.current = true;
      activeSheetActionTokenRef.current = actionToken;
      setSheetActionBusy(true);
      setSheetActionError(null);
      try {
        await action();
        if (
          options?.recoverUnhydratedState &&
          api &&
          runtimeMountedRef.current &&
          activeSheetActionTokenRef.current === actionToken &&
          liveStateVersionRef.current === liveVersionBeforeAction &&
          initialStateHydrationRef.current !== "ready"
        ) {
          const readSeq = ++stateReadSeqRef.current;
          recoveryReadActionTokenRef.current = actionToken;
          try {
            const snapshot = await api.getState();
            if (
              runtimeMountedRef.current &&
              stateReadSeqRef.current === readSeq &&
              liveStateVersionRef.current === liveVersionBeforeAction
            ) {
              if (!isValidDesktopUpdateState(snapshot)) {
                if (stateRef.current === undefined) {
                  updateInitialStateHydration("failed");
                }
              } else {
                applyStateSnapshot(snapshot);
              }
            }
          } catch {
            if (
              runtimeMountedRef.current &&
              stateReadSeqRef.current === readSeq &&
              liveStateVersionRef.current === liveVersionBeforeAction &&
              stateRef.current === undefined
            ) {
              updateInitialStateHydration("failed");
            }
          } finally {
            if (recoveryReadActionTokenRef.current === actionToken) {
              recoveryReadActionTokenRef.current = null;
            }
          }
        }
        return (
          runtimeMountedRef.current &&
          activeSheetActionTokenRef.current === actionToken &&
          sheetActionSeqRef.current === actionSeq &&
          sheetGenerationRef.current === actionGen &&
          sheetTargetKeyRef.current === actionTarget
        );
      } catch {
        if (
          runtimeMountedRef.current &&
          activeSheetActionTokenRef.current === actionToken &&
          sheetActionSeqRef.current === actionSeq &&
          !downloadCanceledDuringActionRef.current &&
          sheetGenerationRef.current === actionGen &&
          sheetTargetKeyRef.current === actionTarget
        ) {
          setSheetActionError(t(m.actionFailed));
        }
        return false;
      } finally {
        if (recoveryReadActionTokenRef.current === actionToken) {
          recoveryReadActionTokenRef.current = null;
        }
        if (
          activeSheetActionTokenRef.current === actionToken &&
          sheetActionSeqRef.current === actionSeq
        ) {
          activeSheetActionTokenRef.current = null;
          sheetActionInFlightRef.current = false;
          downloadCanceledDuringActionRef.current = false;
          if (canceledSheetActionSeqRef.current === actionSeq) {
            canceledSheetActionSeqRef.current = null;
            canceledSheetActionGenRef.current = null;
          }
          if (runtimeMountedRef.current) {
            setSheetActionBusy(false);
          }
        }
      }
    },
    [api, applyStateSnapshot, t, updateInitialStateHydration],
  );
  const runDeferredAction = useCallback(
    async (action: (() => Promise<void>) | undefined): Promise<void> => {
      if (deferredActionInFlightRef.current || typeof action !== "function") {
        return;
      }
      const actionGen = deferredGenerationRef.current;
      const actionSeq = ++deferredActionSeqRef.current;
      deferredActionInFlightRef.current = true;
      setDeferredActionBusy(true);
      setDeferredActionError(null);
      try {
        await action();
      } catch {
        if (
          runtimeMountedRef.current &&
          deferredActionSeqRef.current === actionSeq &&
          deferredGenerationRef.current === actionGen
        ) {
          setDeferredActionError(t(m.deferredActionFailed));
        }
      } finally {
        if (deferredActionSeqRef.current === actionSeq) {
          deferredActionInFlightRef.current = false;
          if (runtimeMountedRef.current) {
            setDeferredActionBusy(false);
          }
        }
      }
    },
    [t],
  );
  const handleInstall = useCallback(
    () => runSheetAction(api ? () => api.install() : undefined),
    [api, runSheetAction],
  );
  const handleInstallNow = useMemo(
    () =>
      typeof api?.installNow === "function"
        ? () => {
            void runSheetAction(() => api.installNow!());
          }
        : undefined,
    [api, runSheetAction],
  );
  const handleCancelWait = useMemo(
    () =>
      typeof api?.cancelWait === "function"
        ? () => {
            void runSheetAction(() => api.cancelWait!());
          }
        : undefined,
    [api, runSheetAction],
  );
  const handleCancelDownload = useMemo(
    () =>
      typeof api?.cancelDownload === "function"
        ? () => {
            const activeState = stateRef.current;
            const isNonCancellableScope =
              activeState?.kind === "downloading" &&
              (activeState.scope === "web" || activeState.scope === "backend");
            const currentDownloadEpoch = downloadEpochRef.current;
            if (
              isNonCancellableScope ||
              cancelDownloadInFlightRef.current ||
              canceledDownloadEpochRef.current === currentDownloadEpoch
            ) {
              return;
            }
            const actionGen = sheetGenerationRef.current;
            const actionTarget = sheetTargetKeyRef.current;
            const cancelSeq = ++cancelDownloadSeqRef.current;
            const activeActionSeq = sheetActionInFlightRef.current
              ? sheetActionSeqRef.current
              : null;
            const cancelGen = beginDesktopUpdateDownloadCancel("sheet");
            canceledSheetActionSeqRef.current = activeActionSeq;
            canceledSheetActionGenRef.current =
              activeActionSeq !== null ? cancelGen : null;
            cancelDownloadInFlightRef.current = true;
            setCancelDownloadBusy(true);
            setSheetActionError(null);
            void api.cancelDownload!()
              .then(() => {
                if (cancelDownloadSeqRef.current !== cancelSeq) return;
                settleDesktopUpdateDownloadCancel(
                  cancelGen,
                  "succeeded",
                  "sheet",
                );
                if (
                  downloadEpochRef.current === currentDownloadEpoch &&
                  stateRef.current?.kind === "downloading"
                ) {
                  canceledDownloadEpochRef.current = currentDownloadEpoch;
                  if (runtimeMountedRef.current) {
                    setCancelDownloadRequested(true);
                  }
                }
                if (
                  activeActionSeq !== null &&
                  sheetActionInFlightRef.current &&
                  sheetActionSeqRef.current === activeActionSeq
                ) {
                  if (
                    stateRef.current?.kind === "idle" ||
                    stateRef.current?.kind === "failed"
                  ) {
                    sheetActionSeqRef.current += 1;
                    activeSheetActionTokenRef.current = null;
                    recoveryReadActionTokenRef.current = null;
                    sheetActionInFlightRef.current = false;
                    downloadCanceledDuringActionRef.current = false;
                    canceledSheetActionSeqRef.current = null;
                    canceledSheetActionGenRef.current = null;
                    if (runtimeMountedRef.current) {
                      setSheetActionBusy(false);
                    }
                  } else {
                    downloadCanceledDuringActionRef.current = true;
                  }
                }
              })
              .catch(() => {
                if (cancelDownloadSeqRef.current !== cancelSeq) return;
                settleDesktopUpdateDownloadCancel(cancelGen, "failed", "sheet");
                if (
                  canceledSheetActionGenRef.current === cancelGen &&
                  !downloadCanceledDuringActionRef.current
                ) {
                  canceledSheetActionSeqRef.current = null;
                  canceledSheetActionGenRef.current = null;
                }
                if (
                  runtimeMountedRef.current &&
                  sheetGenerationRef.current === actionGen &&
                  sheetTargetKeyRef.current === actionTarget
                ) {
                  setSheetActionError(t(m.actionFailed));
                }
              })
              .finally(() => {
                if (cancelDownloadSeqRef.current === cancelSeq) {
                  cancelDownloadInFlightRef.current = false;
                  if (runtimeMountedRef.current) {
                    setCancelDownloadBusy(false);
                  }
                }
              });
          }
        : undefined,
    [api, t],
  );
  const handleOpenDownloadPage = useMemo(
    () =>
      typeof api?.openDownloadPage === "function"
        ? () => {
            void runSheetAction(() => api.openDownloadPage!());
          }
        : undefined,
    [api, runSheetAction],
  );
  const handleCheck = useCallback(() => {
    if (
      sheetActionInFlightRef.current ||
      activeSheetActionTokenRef.current !== null ||
      !api
    ) {
      return;
    }
    setJustUpdatedVersion(null);
    sheetCheckTrackingRef.current = true;
    void runSheetAction(() => api.check(), { recoverUnhydratedState: true });
  }, [api, runSheetAction]);
  const handleRetryDownload = useCallback(() => {
    if (
      sheetActionInFlightRef.current ||
      activeSheetActionTokenRef.current !== null ||
      !api
    ) {
      return;
    }
    setJustUpdatedVersion(null);
    if (
      stateRef.current?.kind === "failed" &&
      stateRef.current.phase === "download" &&
      typeof api.download === "function"
    ) {
      void runSheetAction(() => api.download!());
      return;
    }
    sheetCheckTrackingRef.current = true;
    void runSheetAction(() => api.check(), { recoverUnhydratedState: true });
  }, [api, runSheetAction]);
  const handleDismissRollback = useCallback(() => {
    setInfo((prev) => (prev ? { ...prev, rollbackNotice: undefined } : prev));
    void api?.dismissRollbackNotice?.().catch(() => undefined);
  }, [api]);
  const handleDrainBackgroundEngine = useCallback(() => {
    if (deferredActionInFlightRef.current) return;
    setConfirmForceSwitch(false);
    void runDeferredAction(
      typeof api?.drainAndSwitchBackgroundEngine === "function"
        ? () => api.drainAndSwitchBackgroundEngine!()
        : undefined,
    );
  }, [api, runDeferredAction]);
  const handleCancelBackgroundEngineDrain = useCallback(() => {
    if (deferredActionInFlightRef.current) return;
    setConfirmForceSwitch(false);
    void runDeferredAction(
      typeof api?.cancelBackgroundEngineDrain === "function"
        ? () => api.cancelBackgroundEngineDrain!()
        : undefined,
    );
  }, [api, runDeferredAction]);
  const handleForceSwitchBackgroundEngine = useCallback(() => {
    if (deferredActionInFlightRef.current) return;
    setConfirmForceSwitch(false);
    void runDeferredAction(
      typeof api?.forceSwitchBackgroundEngine === "function"
        ? () => api.forceSwitchBackgroundEngine!()
        : undefined,
    );
  }, [api, runDeferredAction]);
  const handleOpenCompletedNotes = useCallback(() => {
    if (!activeCompletedUpdate) return;
    setJustUpdatedVersion(activeCompletedUpdate.version);
    acknowledgeCompletedUpdate(activeCompletedUpdate.version);
    openPanelAndClearToast();
  }, [
    acknowledgeCompletedUpdate,
    activeCompletedUpdate,
    openPanelAndClearToast,
  ]);
  const handleDismissCompletedToast = useCallback(() => {
    if (!activeCompletedUpdate) return;
    acknowledgeCompletedUpdate(activeCompletedUpdate.version);
  }, [acknowledgeCompletedUpdate, activeCompletedUpdate]);

  const changelogEntry = useMemo(
    () => findReleaseEntry(changelog, targetVersion),
    [changelog, targetVersion],
  );
  const isViewingInstalledChangelog =
    !rollbackNotice &&
    (state === undefined || state.kind === "idle" || state.kind === "checking");
  const fallbackChangelogEntry = useMemo(
    () =>
      !changelogEntry && isViewingInstalledChangelog
        ? findFallbackReleaseEntry(changelog, targetVersion)
        : null,
    [changelog, changelogEntry, isViewingInstalledChangelog, targetVersion],
  );

  const showDeferredStrip = Boolean(
    deferredUpgrade && deferredUpgrade.phase !== "idle",
  );
  const showGiftOrb = !orbKind && hasUnseenHighlights;
  const showCompletedToast = Boolean(
    activeCompletedUpdate && !orbKind && !open,
  );
  const showUpToDateToast = Boolean(
    upToDateToast && !showCompletedToast && !orbKind && !open,
  );

  if (
    !api ||
    (!orbKind &&
      !open &&
      !showCompletedToast &&
      !showUpToDateToast &&
      !showGiftOrb &&
      !giftCardOpen &&
      !showDeferredStrip)
  ) {
    return inRouter ? (
      <RouterActivityAndNavBridge onNavigateReady={handleRouterNavigateReady} />
    ) : null;
  }

  const dlProgress = state?.kind === "downloading" ? state.progress : undefined;
  const pct = computeProgressPercent(dlProgress);
  const isDownloading = orbKind === "downloading";
  const isInstalling = orbKind === "installing";
  const showRing = isDownloading || isInstalling;
  const ringIndeterminate = isInstalling || pct === null;
  const dashOffset =
    !ringIndeterminate && pct !== null
      ? ORB_CIRCUMFERENCE * (1 - pct / 100)
      : ORB_CIRCUMFERENCE * 0.72;
  const isErrorTone = orbKind === "rollback" || orbKind === "failed";
  const normalizedTargetVersion = normalizeVersion(targetVersion);

  const tooltip = (() => {
    switch (orbKind) {
      case "ready":
        return t(m.tooltipReady, { version: normalizedTargetVersion });
      case "downloading":
        return pct !== null
          ? t(m.tooltipDownloadingPercent, {
              version: normalizedTargetVersion,
              percent: pct,
            })
          : t(m.tooltipDownloading, { version: normalizedTargetVersion });
      case "waiting":
        return t(m.tooltipWaiting, { version: normalizedTargetVersion });
      case "installing":
        return t(m.tooltipInstalling, { version: normalizedTargetVersion });
      case "rollback":
        return t(m.tooltipRollback);
      case "failed":
        return state?.kind === "failed" && state.version
          ? t(m.tooltipFailedVersion, {
              version: normalizeVersion(state.version),
            })
          : t(m.tooltipFailed);
      default:
        return t(m.tooltipAvailable, { version: normalizedTargetVersion });
    }
  })();

  const upToDateVersion = normalizeVersion(
    upToDateToast?.version || currentVersion,
  );

  return (
    <>
      {inRouter ? (
        <RouterActivityAndNavBridge
          onNavigateReady={handleRouterNavigateReady}
        />
      ) : null}
      {orbKind ? (
        <button
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={tooltip}
          className="linger-upd-orb"
          data-state={orbKind}
          data-testid="desktop-update-orb"
          onClick={() => {
            if (open) {
              handleClose();
            } else {
              // Promote an in-flight background download when the user inspects
              // its progress sheet so an interruption surfaces a retryable
              // failure instead of reverting to idle ("LingerX is up to date").
              if (state?.kind === "downloading") {
                void api.check().catch(() => undefined);
              }
              openPanelAndClearToast();
            }
          }}
          type="button"
        >
          {showRing ? (
            <svg
              aria-hidden="true"
              className="linger-upd-orb-ring"
              data-indeterminate={ringIndeterminate ? "true" : undefined}
              viewBox="0 0 30 30"
            >
              <circle
                className="linger-upd-orb-ring-track"
                cx="15"
                cy="15"
                fill="none"
                r={ORB_RADIUS}
                strokeWidth="1.75"
              />
              <circle
                className="linger-upd-orb-ring-arc"
                cx="15"
                cy="15"
                fill="none"
                r={ORB_RADIUS}
                stroke="currentColor"
                strokeDasharray={ORB_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                strokeLinecap="round"
                strokeWidth="1.75"
              />
            </svg>
          ) : (
            <span
              aria-hidden="true"
              className="linger-upd-orb-signal"
              data-testid="desktop-update-orb-signal"
              data-tone={isErrorTone ? "error" : "amber"}
            />
          )}
          <Icon
            icon={
              isErrorTone
                ? AlertCircleIcon
                : isDownloading
                  ? ArrowDown02Icon
                  : ArrowUp02Icon
            }
            size={13}
          />
          <span aria-hidden="true" className="linger-upd-orb-tooltip">
            {tooltip}
          </span>
        </button>
      ) : showGiftOrb ? (
        <button
          aria-expanded={giftCardOpen}
          aria-haspopup="dialog"
          aria-label={t(m.giftOrbTooltip, { version: currentVersion })}
          className="linger-gift-orb"
          data-testid="desktop-whats-new-orb"
          onClick={() => {
            setGiftCardReplay(false);
            setGiftReplayLoading(false);
            setGiftReplayError(false);
            setGiftFocusOnOpen(true);
            setGiftCardOpen((prev) => !prev);
          }}
          ref={giftOrbRef}
          type="button"
        >
          <span
            aria-hidden="true"
            className="linger-gift-orb-dot"
            data-testid="desktop-whats-new-orb-dot"
          />
          <Icon icon={GiftIcon} size={13} />
          <span aria-hidden="true" className="linger-gift-orb-tooltip">
            {t(m.giftOrbTooltip, { version: currentVersion })}
          </span>
        </button>
      ) : null}

      {showCompletedToast && activeCompletedUpdate ? (
        <UpdateStatusToast
          actionLabel={t(m.viewReleaseNotes)}
          autoDismissMs={COMPLETED_TOAST_AUTO_DISMISS_MS}
          closeLabel={t(m.dismissNotice)}
          key={`completed-${activeCompletedUpdate.version}`}
          label={t(m.completedToast, {
            version: normalizeVersion(activeCompletedUpdate.version),
          })}
          onAction={handleOpenCompletedNotes}
          onDismiss={handleDismissCompletedToast}
          testId="desktop-update-completed-toast"
        />
      ) : null}

      {showUpToDateToast && upToDateToast ? (
        <UpdateStatusToast
          autoDismissMs={UP_TO_DATE_TOAST_AUTO_DISMISS_MS}
          closeLabel={t(m.dismissNotice)}
          key={`uptodate-${upToDateToast.id}`}
          label={
            upToDateVersion
              ? t(m.upToDateToast, { version: upToDateVersion })
              : t(m.subUpToDate)
          }
          onDismiss={dismissUpToDateToast}
          testId="desktop-update-uptodate-toast"
        />
      ) : null}

      {giftCardOpen ? (
        <Suspense fallback={null}>
          <LazyDesktopWhatsNewCard
            anchorRef={giftOrbRef}
            currentVersion={currentVersion}
            focusOnOpen={giftFocusOnOpen}
            foldedHighlights={rankedUnbox.foldedHighlights}
            guardReport={guardReport}
            hiddenCount={rankedUnbox.hiddenCount}
            loadError={giftCardReplay && giftReplayError}
            loading={giftCardReplay && giftReplayLoading}
            mode={giftCardReplay ? "modal" : "popover"}
            onAcknowledge={handleGiftAcknowledge}
            onCollapse={handleGiftCollapse}
            onOpenEvolutionAtlas={handleOpenEvolutionAtlas}
            onTryHighlight={handleGiftTryHighlight}
            topHighlight={rankedUnbox.topHighlight}
            upgradedFrom={
              unseenRange.baselineVersion ?? guardReport?.upgradedFrom
            }
          />
        </Suspense>
      ) : null}

      {showDeferredStrip && deferredUpgrade
        ? (() => {
            const stripNode = (
              <div
                aria-live="polite"
                className="linger-deferred-strip"
                data-phase={deferredUpgrade.phase}
                data-testid="desktop-deferred-upgrade-strip"
                role="status"
              >
                <span
                  aria-hidden="true"
                  className="linger-deferred-strip-dot"
                  data-tone={
                    deferredUpgrade.phase === "failed" || deferredActionError
                      ? "error"
                      : deferredUpgrade.phase === "switching"
                        ? "active"
                        : "pending"
                  }
                />
                <span className="linger-deferred-strip-text">
                  {confirmForceSwitch
                    ? t(m.deferredForceConfirmPrompt)
                    : deferredUpgrade.phase === "switching"
                      ? t(m.deferredSwitching, {
                          version:
                            deferredUpgrade.targetVersion || currentVersion,
                        })
                      : deferredUpgrade.phase === "failed"
                        ? t(m.deferredFailed)
                        : deferredUpgrade.mode === "draining"
                          ? t(m.deferredDraining, {
                              version:
                                deferredUpgrade.targetVersion || currentVersion,
                            })
                          : deferredUpgrade.activeOperations +
                                deferredUpgrade.activeModelInvokes >
                              0
                            ? t(m.deferredPendingWithTasks, {
                                version:
                                  deferredUpgrade.targetVersion ||
                                  currentVersion,
                                count:
                                  deferredUpgrade.activeOperations +
                                  deferredUpgrade.activeModelInvokes,
                              })
                            : t(m.deferredPendingIdle, {
                                version:
                                  deferredUpgrade.targetVersion ||
                                  currentVersion,
                              })}
                </span>
                {deferredUpgrade.phase !== "switching" ? (
                  <div className="linger-deferred-strip-actions">
                    {confirmForceSwitch ? (
                      <>
                        <button
                          className="linger-deferred-strip-btn linger-deferred-strip-btn-danger"
                          data-testid="desktop-deferred-confirm-force"
                          data-voice-risk="never"
                          disabled={deferredActionBusy}
                          onClick={handleForceSwitchBackgroundEngine}
                          type="button"
                        >
                          {t(m.deferredForceConfirmOk)}
                        </button>
                        <button
                          className="linger-deferred-strip-btn"
                          data-testid="desktop-deferred-cancel-force"
                          disabled={deferredActionBusy}
                          onClick={() => setConfirmForceSwitch(false)}
                          type="button"
                        >
                          {t(m.deferredForceConfirmCancel)}
                        </button>
                      </>
                    ) : (
                      <>
                        {deferredUpgrade.phase === "failed" ? (
                          <button
                            className="linger-deferred-strip-btn"
                            data-testid="desktop-deferred-retry"
                            data-voice-risk="never"
                            disabled={deferredActionBusy}
                            onClick={handleDrainBackgroundEngine}
                            type="button"
                          >
                            {t(m.deferredRetryAction)}
                          </button>
                        ) : deferredUpgrade.mode === "draining" ? (
                          <button
                            className="linger-deferred-strip-btn"
                            data-testid="desktop-deferred-cancel-drain"
                            data-voice-risk="never"
                            disabled={deferredActionBusy}
                            onClick={handleCancelBackgroundEngineDrain}
                            type="button"
                          >
                            {t(m.deferredCancelDrainAction)}
                          </button>
                        ) : (
                          <button
                            className="linger-deferred-strip-btn"
                            data-testid="desktop-deferred-drain"
                            data-voice-risk="never"
                            disabled={deferredActionBusy}
                            onClick={handleDrainBackgroundEngine}
                            type="button"
                          >
                            {t(m.deferredDrainAction)}
                          </button>
                        )}
                        <button
                          className="linger-deferred-strip-btn linger-deferred-strip-btn-muted"
                          data-testid="desktop-deferred-force"
                          data-voice-risk="never"
                          disabled={deferredActionBusy}
                          onClick={() => setConfirmForceSwitch(true)}
                          type="button"
                        >
                          {t(m.deferredForceAction)}
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
                {deferredActionError ? (
                  <span
                    className="linger-deferred-strip-error"
                    data-testid="desktop-deferred-action-error"
                    role="alert"
                  >
                    {deferredActionError}
                  </span>
                ) : null}
              </div>
            );
            return typeof document !== "undefined"
              ? createPortal(stripNode, document.body)
              : stripNode;
          })()
        : null}

      {open ? (
        <Suspense fallback={null}>
          <LazyDesktopUpdateSheet
            actionBusy={sheetActionBusy}
            actionError={sheetActionError}
            cancelDownloadBusy={cancelDownloadBusy || cancelDownloadRequested}
            changelogEntry={changelogEntry}
            changelogLoading={changelogLoading}
            checkedAt={sheetCheckedAt}
            currentVersion={currentVersion}
            fallbackChangelogEntry={fallbackChangelogEntry}
            justUpdated={
              Boolean(justUpdatedVersion) &&
              normalizeVersion(justUpdatedVersion ?? "") ===
                normalizeVersion(currentVersion)
            }
            onCancelDownload={handleCancelDownload}
            onCancelWait={handleCancelWait}
            onCheck={handleCheck}
            onClose={handleClose}
            onDismissRollback={handleDismissRollback}
            onInstall={handleInstall}
            onInstallNow={handleInstallNow}
            onOpenDownloadPage={handleOpenDownloadPage}
            onRetryDownload={handleRetryDownload}
            rollbackNotice={rollbackNotice}
            state={sheetState}
            targetVersion={targetVersion}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export default DesktopUpdateRuntime;
