import {
  Airplane01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Compass01Icon,
  Delete02Icon,
  Film01Icon,
  InformationCircleIcon,
  PlayIcon,
  RefreshIcon,
  SystemUpdate01Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  buildAtlasVideoDaemonMediaUrl,
  buildAtlasVideoDirectUrl,
  clearAtlasVideosCache,
  fetchAtlasVideosStatus,
  getAtlasVideosDaemonBridge,
  observeAtlasVideoDirectPlayback,
  preflightAtlasVideoDaemonMedia,
  promoteAtlasVideosBridge,
  resolveCurrentAtlasVideosBridge,
  type AtlasVideosBridgeConfig,
  type AtlasVideosClearCacheResult,
  type AtlasVideosStatusResponse,
} from "@/features/teamhub/atlas-videos-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  ATLAS_RELEASE_VIDEO_BY_VERSION,
  READY_ATLAS_RELEASE_VIDEOS,
  filterPlayableAtlasReleaseVideos,
  findAdjacentPlayableAtlasReleaseVideo,
  formatCacheBytes,
  formatReleaseDuration,
  hasDaemonMediaIdentityMismatch,
  hasHealthyDaemonVersionStatus,
  requiresStrictDaemonMediaVerification,
  resolveAtlasReleaseVideoAvailability,
  resolveConfiguredAtlasVideoBaseUrl,
  type AtlasReleaseVideoEntry,
} from "./evolution-release-videos";
import {
  evolutionReleaseVideoMessages as vm,
  getReleaseVideoCopy,
} from "./evolution-release-videos.messages";

type StageState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "playing";
      readonly videoUrl: string;
      readonly posterUrl?: string;
    }
  | { readonly kind: "air_gapped_uncached" }
  | { readonly kind: "daemon_media_mismatch"; readonly version: string }
  | { readonly kind: "daemon_update_required" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unconfigured" }
  | { readonly kind: "integrity_error" }
  | { readonly kind: "error"; readonly detail?: string };

export type AtlasStatusRefreshKind = "read" | "cache_fill" | "cache_clear";

export interface AtlasStatusRefreshOptions {
  readonly signal?: AbortSignal;
  /**
   * Distinguishes read-only status queries (initial discovery, 404 recheck,
   * playback cache hits) from confirmed cache mutations:
   * - `"read"`: never invalidates earlier still-valid snapshots on failure.
   * - `"cache_fill"`: defers older snapshots while the post-fill refresh is
   *   in flight, falling back cleanly if the post-fill refresh fails.
   * - `"cache_clear"`: permanently invalidates all pre-delete snapshots.
   */
  readonly kind?: AtlasStatusRefreshKind;
  readonly clearedCache?: AtlasVideosClearCacheResult;
}

export interface AtlasReleaseTheaterModalProps {
  readonly version: string;
  readonly bridge: AtlasVideosBridgeConfig | null;
  readonly bridgeReady?: boolean;
  readonly status: AtlasVideosStatusResponse | null;
  readonly directBaseUrlOverride?: string;
  readonly onSelectVersion: (version: string) => void;
  readonly onLocateVersion: (version: string) => void;
  readonly onFetchStatus?: (
    options?: AtlasStatusRefreshOptions,
  ) => Promise<AtlasVideosStatusResponse | null>;
  readonly onRefreshStatus: (
    options?: AtlasStatusRefreshOptions,
  ) => void | Promise<void | AtlasVideosStatusResponse | null>;
  readonly onClose: () => void;
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "BUTTON" ||
    tag === "A" ||
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * Raycast-grade matte darkroom screening modal for LingerX release films.
 * Enforces strict on-demand fetching: no video/poster network request fires
 * until the user opens the theater or switches episodes; local-daemon hits
 * persistent disk cache with HTTP Range seeking and hard-refuses uncached
 * egress under Air-Gapped Mode.
 */
export function AtlasReleaseTheaterModal({
  version,
  bridge,
  bridgeReady = true,
  status,
  directBaseUrlOverride,
  onSelectVersion,
  onLocateVersion,
  onFetchStatus,
  onRefreshStatus,
  onClose,
}: AtlasReleaseTheaterModalProps) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const onFetchStatusRef = useRef(onFetchStatus);
  useEffect(() => {
    onFetchStatusRef.current = onFetchStatus;
  }, [onFetchStatus]);
  const onRefreshStatusRef = useRef(onRefreshStatus);
  useEffect(() => {
    onRefreshStatusRef.current = onRefreshStatus;
  }, [onRefreshStatus]);
  const statusVersionsRef = useRef(status?.versions);
  useEffect(() => {
    statusVersionsRef.current = status?.versions;
  }, [status?.versions]);
  const entry: AtlasReleaseVideoEntry = useMemo(
    () =>
      ATLAS_RELEASE_VIDEO_BY_VERSION[version] ??
      READY_ATLAS_RELEASE_VIDEOS[READY_ATLAS_RELEASE_VIDEOS.length - 1]!,
    [version],
  );
  const activeVersionRef = useRef(entry.version);
  useLayoutEffect(() => {
    activeVersionRef.current = entry.version;
  }, [entry.version]);

  const [autoplayNext, setAutoplayNext] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState<{
    readonly version: string;
    readonly nonce: number;
  }>({ version: entry.version, nonce: 0 });
  if (retryAttempt.version !== entry.version) {
    setRetryAttempt({ version: entry.version, nonce: 0 });
  }
  const [stage, setStage] = useState<StageState>({ kind: "loading" });
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [clearedNotice, setClearedNotice] = useState<string | null>(null);
  const [standaloneStatus, setStandaloneStatus] = useState<{
    readonly bridge: AtlasVideosBridgeConfig | null;
    readonly status: AtlasVideosStatusResponse;
  } | null>(null);
  const activeRunSeqRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeRunSeqRef.current += 1;
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
    };
  }, []);

  const effectiveBridge = bridge
    ? resolveCurrentAtlasVideosBridge(bridge)
    : null;
  const rawEffectiveStatus =
    !onFetchStatus && standaloneStatus && standaloneStatus.bridge === bridge
      ? standaloneStatus.status
      : status;
  const effectiveStatus =
    rawEffectiveStatus && rawEffectiveStatus.ok === true
      ? rawEffectiveStatus
      : null;
  const effectiveStatusVersionsRef = useRef(effectiveStatus?.versions);
  useLayoutEffect(() => {
    effectiveStatusVersionsRef.current = effectiveStatus?.versions;
  }, [effectiveStatus?.versions]);

  const retryNonceForEntry =
    retryAttempt.version === entry.version ? retryAttempt.nonce : 0;

  const directBaseUrl = useMemo(
    () => resolveConfiguredAtlasVideoBaseUrl(directBaseUrlOverride),
    [directBaseUrlOverride],
  );

  const versionCache = effectiveStatus?.versions[entry.version];
  const mediaMismatchByStatus = useMemo(
    () => hasDaemonMediaIdentityMismatch(entry, versionCache),
    [entry, versionCache],
  );
  const entryAvailability = useMemo(
    () =>
      resolveAtlasReleaseVideoAvailability(entry, effectiveStatus?.versions),
    [entry, effectiveStatus?.versions],
  );
  const playableVideos = useMemo(
    () => filterPlayableAtlasReleaseVideos(effectiveStatus?.versions),
    [effectiveStatus?.versions],
  );
  const isCached = Boolean(
    entryAvailability === "ready" && versionCache?.videoCached,
  );
  const isAirGapped = Boolean(
    effectiveStatus?.airGapped ?? effectiveBridge?.airGapped,
  );
  const pureWebAirGapped = effectiveBridge ? false : isAirGapped;
  const totalCacheBytes = effectiveStatus?.cacheDirBytes ?? 0;

  const stageRef = useRef(stage);
  useLayoutEffect(() => {
    stageRef.current = stage;
  }, [stage]);

  // Fail closed immediately if a refreshed /status reveals a media identity
  // mismatch after playback already mounted.
  useEffect(() => {
    if (effectiveBridge && mediaMismatchByStatus && stage.kind === "playing") {
      setStage({ kind: "daemon_media_mismatch", version: entry.version });
    }
  }, [effectiveBridge, entry.version, mediaMismatchByStatus, stage.kind]);

  const copy = getReleaseVideoCopy(entry.version, t);
  const baselineLabel =
    entry.baselineVersion === "edc9f5de"
      ? t(vm.baselineUpstreamFork)
      : entry.baselineVersion;
  const durationLabel = formatReleaseDuration(entry.durationSec);

  const stepEpisode = useCallback(
    (delta: -1 | 1) => {
      const next = findAdjacentPlayableAtlasReleaseVideo(
        entry.version,
        delta,
        effectiveStatus?.versions,
      );
      if (next && next.version !== entry.version) {
        setConfirmClearCache(false);
        setClearedNotice(null);
        activeRunSeqRef.current += 1;
        activeControllerRef.current?.abort();
        onSelectVersion(next.version);
      }
    },
    [effectiveStatus?.versions, entry.version, onSelectVersion],
  );

  // Synchronous retry trigger: aborts any in-flight request immediately and
  // increments the entry's attempt nonce so bridge discovery, /status identity
  // verification, and preflight all execute under one guarded sequence.
  const handleRetry = useCallback(() => {
    activeRunSeqRef.current += 1;
    activeControllerRef.current?.abort();
    setRetryAttempt((prev) => ({
      version: entry.version,
      nonce: prev.version === entry.version ? prev.nonce + 1 : 1,
    }));
  }, [entry.version]);

  // Resolve playback source on demand whenever the active release or retry nonce changes.
  useEffect(() => {
    const runSeq = ++activeRunSeqRef.current;
    const targetVersion = entry.version;

    if (entry.status !== "ready") {
      setStage({ kind: "unconfigured" });
      return;
    }

    if (!bridgeReady) {
      setStage({ kind: "loading" });
      return;
    }

    const controller = new AbortController();
    activeControllerRef.current = controller;
    let active = true;

    const isCurrent = () =>
      active &&
      mountedRef.current &&
      !controller.signal.aborted &&
      runSeq === activeRunSeqRef.current &&
      targetVersion === activeVersionRef.current;

    if (bridge) {
      const priorVersions = effectiveStatusVersionsRef.current;
      const priorStatusMismatch = hasDaemonMediaIdentityMismatch(
        entry,
        priorVersions?.[entry.version],
      );
      const priorStageMismatch =
        stageRef.current.kind === "daemon_media_mismatch" &&
        stageRef.current.version === entry.version;
      const hadKnownMismatch = priorStatusMismatch || priorStageMismatch;
      const priorAvailability = resolveAtlasReleaseVideoAvailability(
        entry,
        priorVersions,
      );

      if (retryNonceForEntry === 0) {
        if (priorStatusMismatch) {
          setStage({ kind: "daemon_media_mismatch", version: entry.version });
          return () => {
            active = false;
            activeRunSeqRef.current += 1;
            controller.abort();
            if (activeControllerRef.current === controller) {
              activeControllerRef.current = null;
            }
          };
        }
        if (priorAvailability === "daemon_update_required") {
          setStage({ kind: "daemon_update_required" });
          return () => {
            active = false;
            activeRunSeqRef.current += 1;
            controller.abort();
            if (activeControllerRef.current === controller) {
              activeControllerRef.current = null;
            }
          };
        }
      }

      setStage({ kind: "loading" });

      void (async () => {
        let targetBridge = resolveCurrentAtlasVideosBridge(bridge);

        if (retryNonceForEntry > 0) {
          const discovered = await getAtlasVideosDaemonBridge();
          if (!isCurrent()) return;
          if (discovered) {
            targetBridge = promoteAtlasVideosBridge(bridge, discovered);
          }

          // Re-fetch fresh /status (cache: no-store) on EVERY retry so a known
          // trusted identity conflict can never be bypassed by clicking Retry.
          const freshStatus = onFetchStatusRef.current
            ? await onFetchStatusRef.current({
                signal: controller.signal,
                kind: "read",
              })
            : await fetchAtlasVideosStatus(targetBridge, controller.signal);
          if (!isCurrent()) return;

          if (hasHealthyDaemonVersionStatus(freshStatus, entry.version)) {
            const validStatus = freshStatus!;
            const freshEntry = validStatus.versions[entry.version];
            effectiveStatusVersionsRef.current = validStatus.versions;
            if (!onFetchStatusRef.current) {
              setStandaloneStatus({ bridge, status: validStatus });
            }
            if (hasDaemonMediaIdentityMismatch(entry, freshEntry)) {
              setStage({
                kind: "daemon_media_mismatch",
                version: entry.version,
              });
              return;
            }
            if (
              resolveAtlasReleaseVideoAvailability(
                entry,
                validStatus.versions,
              ) === "daemon_update_required"
            ) {
              setStage({ kind: "daemon_update_required" });
              return;
            }
          } else if (hadKnownMismatch) {
            setStage({ kind: "daemon_media_mismatch", version: entry.version });
            return;
          }
        }

        const result = await preflightAtlasVideoDaemonMedia(
          targetBridge,
          entry.version,
          "video",
          controller.signal,
          undefined,
          {
            sizeBytes: entry.sizeBytes,
            sha256: entry.sha256,
            videoKey: entry.videoKey,
            posterKey: entry.posterKey,
            strict: requiresStrictDaemonMediaVerification(entry),
          },
        );
        if (!isCurrent()) return;

        if (result.ok) {
          if (
            hasDaemonMediaIdentityMismatch(
              entry,
              effectiveStatusVersionsRef.current?.[entry.version],
            )
          ) {
            setStage({ kind: "daemon_media_mismatch", version: entry.version });
            return;
          }
          const videoUrl = buildAtlasVideoDaemonMediaUrl(
            targetBridge,
            entry.version,
            "video",
          );
          setStage({ kind: "playing", videoUrl });
          void onRefreshStatusRef.current({
            kind: result.cacheState === "miss" ? "cache_fill" : "read",
          });
          return;
        }

        switch (result.code) {
          case "air_gapped_uncached":
            setStage({ kind: "air_gapped_uncached" });
            return;
          case "atlas_video_daemon_mismatch":
            setStage({ kind: "daemon_media_mismatch", version: entry.version });
            void onRefreshStatusRef.current({ kind: "read" });
            return;
          case "atlas_video_unconfigured":
            setStage({ kind: "unconfigured" });
            return;
          case "atlas_video_integrity_mismatch":
            setStage({ kind: "integrity_error" });
            return;
          case "atlas_video_unavailable": {
            // Loopback-only status check (0 B outbound) with built-in 3s timeout
            // + caller abort distinguishes an older local-daemon manifest from
            // a missing upstream R2 object without blocking indefinitely or
            // bypassing the gateway. Routes through parent sequencer when present.
            const freshStatus = onFetchStatusRef.current
              ? await onFetchStatusRef.current({
                  signal: controller.signal,
                  kind: "read",
                })
              : await fetchAtlasVideosStatus(targetBridge, controller.signal);
            if (!isCurrent()) return;
            if (
              !onFetchStatusRef.current &&
              freshStatus &&
              freshStatus.ok === true
            ) {
              setStandaloneStatus({ bridge, status: freshStatus });
              effectiveStatusVersionsRef.current = freshStatus.versions;
              void onRefreshStatusRef.current();
            }
            const resolved = resolveAtlasReleaseVideoAvailability(
              entry,
              freshStatus?.versions ??
                effectiveStatusVersionsRef.current ??
                statusVersionsRef.current,
            );
            setStage({
              kind:
                resolved === "daemon_update_required"
                  ? "daemon_update_required"
                  : "unavailable",
            });
            return;
          }
          default:
            setStage({ kind: "error", detail: result.message });
        }
      })().catch((error: unknown) => {
        if (!isCurrent()) return;
        if (error instanceof Error && error.name === "AbortError") return;
        setStage({
          kind: "error",
          detail: error instanceof Error ? error.message : undefined,
        });
      });

      return () => {
        active = false;
        activeRunSeqRef.current += 1;
        controller.abort();
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
        }
      };
    }

    // Pure Web mode (no local-daemon bridge): respect air-gapped flag and configured base URL.
    if (pureWebAirGapped) {
      setStage({ kind: "air_gapped_uncached" });
      return;
    }
    const directVideo = buildAtlasVideoDirectUrl(directBaseUrl, entry.videoKey);
    if (!directVideo) {
      setStage({ kind: "unconfigured" });
      return;
    }
    const directPoster =
      buildAtlasVideoDirectUrl(directBaseUrl, entry.posterKey) ?? undefined;
    const record = observeAtlasVideoDirectPlayback(directVideo, "video");
    record("active");
    setStage({
      kind: "playing",
      videoUrl: directVideo,
      posterUrl: directPoster,
    });
    return () => {
      active = false;
      record("complete");
    };
  }, [
    bridge,
    bridgeReady,
    directBaseUrl,
    entry,
    pureWebAirGapped,
    retryNonceForEntry,
  ]);

  // Theater keyboard controls: Left/Right switch episode, Space toggles playback.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        stepEpisode(-1);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        stepEpisode(1);
        return;
      }
      if (event.key === " " && !isInteractiveControl(event.target)) {
        const video = videoRef.current;
        if (!video) return;
        event.preventDefault();
        if (video.paused) {
          void video.play().catch(() => undefined);
        } else {
          video.pause();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stepEpisode]);

  const handleVideoEnded = useCallback(() => {
    if (!autoplayNext) return;
    stepEpisode(1);
  }, [autoplayNext, stepEpisode]);

  const handleClearCache = useCallback(async () => {
    if (!bridge || clearingCache) return;
    if (!confirmClearCache) {
      setConfirmClearCache(true);
      return;
    }
    setClearingCache(true);
    try {
      const result = await clearAtlasVideosCache(bridge);
      setConfirmClearCache(false);
      if (result?.ok) {
        setClearedNotice(
          t(vm.theaterClearCacheDone, {
            size: formatCacheBytes(result.freedBytes),
          }),
        );
        if (!onFetchStatus) {
          const fresh = await fetchAtlasVideosStatus(bridge);
          if (fresh) {
            setStandaloneStatus({ bridge, status: fresh });
          } else {
            setStandaloneStatus((current) =>
              current && current.bridge === bridge
                ? {
                    bridge,
                    status: {
                      ...current.status,
                      cacheDirBytes: result.cacheDirBytes,
                      versions: result.versions,
                    },
                  }
                : current,
            );
          }
        }
        await onRefreshStatus({ kind: "cache_clear", clearedCache: result });
      }
    } finally {
      setClearingCache(false);
    }
  }, [
    bridge,
    clearingCache,
    confirmClearCache,
    onFetchStatus,
    onRefreshStatus,
    t,
  ]);

  const statusBadge = useMemo(() => {
    if (stage.kind === "air_gapped_uncached") {
      return {
        dotColor: "var(--app-status-danger-text)",
        label: t(vm.theaterStatusAirGappedBlocked),
      };
    }
    if (
      stage.kind === "daemon_update_required" ||
      stage.kind === "daemon_media_mismatch"
    ) {
      return {
        dotColor: "var(--app-status-warning-text)",
        label: t(vm.theaterStatusDaemonUpdateRequired),
      };
    }
    if (stage.kind === "unavailable") {
      return {
        dotColor: "var(--app-muted)",
        label: t(vm.theaterStatusUnavailable),
      };
    }
    if (isCached) {
      return {
        dotColor: "var(--app-status-success-text)",
        label: t(vm.theaterStatusCached),
      };
    }
    if (stage.kind === "unconfigured") {
      return {
        dotColor: "var(--app-muted)",
        label: t(vm.theaterStatusUnconfigured),
      };
    }
    if (effectiveBridge) {
      return {
        dotColor: entry.accentHex,
        label: t(vm.theaterStatusOnDemandDaemon),
      };
    }
    return {
      dotColor: entry.accentHex,
      label: t(vm.theaterStatusOnDemandWeb),
    };
  }, [effectiveBridge, entry.accentHex, isCached, stage.kind, t]);

  return (
    <ModalDialog
      ariaLabel={t(vm.theaterDialogAria, { version: entry.version })}
      className="m-auto w-[min(1040px,calc(100vw-32px))] border border-border bg-card p-0 text-foreground shadow-2xl"
      closeOnBackdrop
      onClose={onClose}
    >
      <div
        className="relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-2xl bg-card text-foreground"
        data-testid="atlas-release-theater"
        data-version={entry.version}
      >
        {/* Subtle 2px release-signature accent hairline */}
        <div
          aria-hidden="true"
          className="h-0.5 w-full shrink-0"
          style={{ backgroundColor: entry.accentHex }}
        />

        {/* Top Precision Metadata Header */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-app-surface-soft px-4 py-3 md:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-xs font-semibold text-foreground tabular-nums"
              data-testid="theater-version-pill"
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full"
                style={{ backgroundColor: entry.accentHex }}
              />
              <span>{entry.version}</span>
            </span>

            <span className="hidden font-mono text-[11px] text-muted-foreground tabular-nums sm:inline">
              {t(vm.theaterSpanLabel, {
                baseline: baselineLabel,
                version: entry.version,
              })}
            </span>

            <span
              aria-hidden="true"
              className="hidden text-muted-foreground/50 sm:inline"
            >
              ·
            </span>

            <h2
              className="truncate text-sm font-semibold tracking-tight text-foreground"
              data-testid="theater-motif-title"
            >
              {copy.heading}
            </h2>

            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
              {durationLabel}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-[11px] text-secondary-foreground"
              data-testid="theater-privacy-status"
            >
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: statusBadge.dotColor }}
              />
              <span className="max-w-[240px] truncate">
                {statusBadge.label}
              </span>
            </span>

            {effectiveBridge && totalCacheBytes > 0 ? (
              <button
                className={cn(
                  "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                  confirmClearCache
                    ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                    : "border-border bg-transparent text-muted-foreground hover:border-app-border-strong hover:text-foreground",
                )}
                data-testid="theater-clear-cache"
                data-voice-risk="confirm"
                disabled={clearingCache}
                onClick={() => {
                  void handleClearCache();
                }}
                type="button"
              >
                <Icon icon={Delete02Icon} size={12} />
                <span>
                  {confirmClearCache
                    ? t(vm.theaterClearCacheConfirm, {
                        size: formatCacheBytes(totalCacheBytes),
                      })
                    : t(vm.theaterClearCacheButton)}
                </span>
              </button>
            ) : null}

            <button
              aria-label={t(vm.theaterClose)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:border-app-border-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
              data-testid="theater-close-button"
              data-voice-close
              onClick={onClose}
              title={t(vm.theaterClose)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </div>
        </header>

        {/* Main Screening Stage: 16:9 for active video, flexible non-clipping surface for loading/diagnostics */}
        <div
          className={cn(
            "relative w-full overflow-hidden bg-background",
            stage.kind === "playing"
              ? "aspect-video shrink-0"
              : "flex min-h-0 flex-1 flex-col lg:min-h-[min(540px,58dvh)]",
          )}
          data-testid="theater-stage"
        >
          {stage.kind === "loading" ? (
            <div
              className="flex min-h-[220px] flex-1 flex-col items-center justify-center gap-4 px-6 py-8 text-center"
              data-testid="theater-loading-state"
            >
              <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-app-surface-soft">
                <Icon
                  className="text-muted-foreground"
                  icon={Film01Icon}
                  size={20}
                />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {t(vm.theaterLoading, { version: entry.version })}
                </p>
                <p className="font-mono text-xs text-muted-foreground tabular-nums">
                  {copy.heading} · {durationLabel}
                </p>
              </div>
              <div className="h-1 w-44 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full w-1/2 rounded-full motion-safe:animate-pulse"
                  style={{ backgroundColor: entry.accentHex }}
                />
              </div>
            </div>
          ) : null}

          {stage.kind === "playing" ? (
            <video
              autoPlay
              className="h-full w-full bg-background object-contain outline-none"
              controls
              data-testid="theater-video-element"
              key={`${entry.version}-${retryNonceForEntry}`}
              onEnded={handleVideoEnded}
              onError={() => {
                setStage({ kind: "error" });
              }}
              playsInline
              poster={stage.posterUrl}
              preload="auto"
              ref={videoRef}
              src={stage.videoUrl}
            >
              <track kind="captions" />
            </video>
          ) : null}

          {stage.kind === "air_gapped_uncached" ||
          stage.kind === "daemon_media_mismatch" ||
          stage.kind === "daemon_update_required" ||
          stage.kind === "unavailable" ||
          stage.kind === "unconfigured" ||
          stage.kind === "integrity_error" ||
          stage.kind === "error" ? (
            <TheaterFallbackPoster
              baselineLabel={baselineLabel}
              durationLabel={durationLabel}
              entry={entry}
              key={entry.version}
              mode={stage.kind}
              onRetry={
                stage.kind === "daemon_media_mismatch" ||
                stage.kind === "error" ||
                stage.kind === "integrity_error"
                  ? handleRetry
                  : undefined
              }
            />
          ) : null}
        </div>

        {/* Optional Cache Cleared Feedback Strip */}
        {clearedNotice ? (
          <div
            className="flex items-center justify-between border-t border-border bg-(--app-status-success-surface) px-4 py-1.5 text-[11px] text-(--app-status-success-text)"
            data-testid="theater-cache-cleared-notice"
            role="status"
          >
            <span>{clearedNotice}</span>
          </div>
        ) : null}

        {/* Bottom Binge Switcher & Atlas Locate Strip */}
        <footer className="flex shrink-0 flex-col gap-2.5 border-t border-border bg-app-surface-soft px-4 py-3 md:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            {/* Horizontal Episode Switcher (playable releases for current gateway/Web) */}
            <div
              aria-label={t(vm.theaterSwitchHint)}
              className="workspace-scrollbar flex w-full min-w-0 basis-full items-center gap-1 overflow-x-auto pb-0.5 sm:w-auto sm:basis-0 sm:flex-1"
              data-testid="theater-episode-strip"
              role="tablist"
            >
              {playableVideos.map((item) => {
                const selected = item.version === entry.version;
                const itemCached = Boolean(
                  effectiveStatus?.versions[item.version]?.videoCached,
                );
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors tabular-nums focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                      selected
                        ? "border-app-border-strong bg-card font-semibold text-foreground"
                        : "border-border bg-transparent text-muted-foreground hover:border-app-border-strong hover:bg-muted/60 hover:text-foreground",
                    )}
                    data-active={selected ? "true" : undefined}
                    data-cached={itemCached ? "true" : "false"}
                    data-testid={`theater-episode-${item.version}`}
                    key={item.version}
                    onClick={() => {
                      if (item.version === entry.version) return;
                      setConfirmClearCache(false);
                      setClearedNotice(null);
                      activeRunSeqRef.current += 1;
                      activeControllerRef.current?.abort();
                      onSelectVersion(item.version);
                    }}
                    role="tab"
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: selected
                          ? item.accentHex
                          : itemCached
                            ? "var(--app-status-success-text)"
                            : "var(--app-border-strong)",
                      }}
                    />
                    <span>{item.version}</span>
                  </button>
                );
              })}
            </div>

            {/* Autoplay Next + Locate in Atlas Controls */}
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <button
                aria-checked={autoplayNext}
                className={cn(
                  "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none",
                  autoplayNext
                    ? "border-app-border-strong bg-card text-foreground"
                    : "border-border bg-transparent text-muted-foreground hover:border-app-border-strong hover:text-foreground",
                )}
                data-testid="theater-autoplay-toggle"
                onClick={() => setAutoplayNext((prev) => !prev)}
                role="switch"
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-flex h-3 w-5 items-center rounded-full p-0.5 transition-colors",
                    autoplayNext ? "bg-app-success" : "bg-muted-foreground/30",
                  )}
                >
                  <span
                    className={cn(
                      "size-2 rounded-full bg-card transition-transform",
                      autoplayNext ? "translate-x-2" : "translate-x-0",
                    )}
                  />
                </span>
                <span>{t(vm.theaterAutoplayNext)}</span>
              </button>

              <button
                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-app-border-strong hover:bg-muted focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
                data-testid="theater-locate-in-atlas"
                onClick={() => onLocateVersion(entry.version)}
                type="button"
              >
                <Icon icon={Compass01Icon} size={13} />
                <span>
                  {t(vm.theaterLocateInAtlas, { version: entry.version })}
                </span>
              </button>
            </div>
          </div>

          {/* Quiet Raycast Keyboard Hint Row */}
          <div className="hidden items-center justify-between gap-2 border-t border-border/70 pt-2 text-[11px] text-muted-foreground sm:flex">
            <span className="truncate">{copy.subtitle}</span>
            <div className="flex shrink-0 items-center gap-3 font-mono text-[10px]">
              <span>{t(vm.theaterPlayPauseHint)}</span>
              <span>{t(vm.theaterSwitchHint)}</span>
              <span>{t(vm.theaterEscHint)}</span>
            </div>
          </div>
        </footer>
      </div>
    </ModalDialog>
  );
}

function TheaterFallbackPoster({
  entry,
  baselineLabel,
  durationLabel,
  mode,
  onRetry,
}: {
  readonly entry: AtlasReleaseVideoEntry;
  readonly baselineLabel: string;
  readonly durationLabel: string;
  readonly mode:
    | "air_gapped_uncached"
    | "daemon_media_mismatch"
    | "daemon_update_required"
    | "unavailable"
    | "unconfigured"
    | "integrity_error"
    | "error";
  readonly onRetry?: () => void;
}) {
  const t = useT();
  const copy = getReleaseVideoCopy(entry.version, t);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  const bannerTitle =
    mode === "air_gapped_uncached"
      ? t(vm.fallbackAirGappedTitle)
      : mode === "daemon_media_mismatch"
        ? t(vm.fallbackDaemonMediaMismatchTitle, { version: entry.version })
        : mode === "daemon_update_required"
          ? t(vm.fallbackDaemonUpdateTitle, { version: entry.version })
          : mode === "unavailable"
            ? t(vm.fallbackUnavailableTitle, { version: entry.version })
            : mode === "unconfigured"
              ? t(vm.fallbackUnconfiguredTitle)
              : t(vm.fallbackErrorTitle, { version: entry.version });

  const bannerDescription =
    mode === "air_gapped_uncached"
      ? t(vm.fallbackAirGappedDescription)
      : mode === "daemon_media_mismatch"
        ? t(vm.fallbackDaemonMediaMismatchDescription, {
            version: entry.version,
          })
        : mode === "daemon_update_required"
          ? t(vm.fallbackDaemonUpdateDescription)
          : mode === "unavailable"
            ? t(vm.fallbackUnavailableDescription)
            : mode === "unconfigured"
              ? t(vm.fallbackUnconfiguredDescription)
              : mode === "integrity_error"
                ? t(vm.fallbackIntegrityError)
                : t(vm.fallbackErrorDescription);

  const bannerIcon =
    mode === "air_gapped_uncached"
      ? Airplane01Icon
      : mode === "daemon_update_required" || mode === "daemon_media_mismatch"
        ? SystemUpdate01Icon
        : mode === "unavailable"
          ? InformationCircleIcon
          : mode === "unconfigured"
            ? PlayIcon
            : RefreshIcon;

  return (
    <div
      className="relative flex min-h-0 w-full flex-1 flex-col gap-3 overflow-hidden bg-background p-4 sm:gap-4 sm:p-7"
      data-fallback-mode={mode}
      data-testid="theater-fallback-card"
      style={{
        backgroundImage:
          "radial-gradient(hsl(var(--town-foreground) / 0.08) 1px, transparent 1px)",
        backgroundSize: "20px 20px",
      }}
    >
      {/* Subtle architectural corner reticle framing in version accent color */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-2.5 rounded-xl border border-border sm:inset-4"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-2.5 left-2.5 h-3 w-3 border-t-2 border-l-2 sm:top-4 sm:left-4"
        style={{ borderColor: entry.accentHex }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute right-2.5 bottom-2.5 h-3 w-3 border-r-2 border-b-2 sm:right-4 sm:bottom-4"
        style={{ borderColor: entry.accentHex }}
      />

      {/* Top Edition Metadata */}
      <div className="relative z-10 flex shrink-0 items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-block h-4 w-1 rounded-full"
            style={{ backgroundColor: entry.accentHex }}
          />
          <span className="font-mono text-xs font-medium text-secondary-foreground tabular-nums">
            {baselineLabel} → {entry.version}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-3.5 rounded border border-app-border-strong"
            style={{ backgroundColor: entry.surfaceHex }}
            title={entry.surfaceHex}
          />
          <span
            aria-hidden="true"
            className="size-3.5 rounded border border-app-border-strong"
            style={{ backgroundColor: entry.accentHex }}
            title={entry.accentHex}
          />
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {durationLabel}
          </span>
        </div>
      </div>

      {/* Editorial Motif & Highlights Centerpiece (scrolls safely before diagnostic banner ever clips) */}
      <div
        className="workspace-scrollbar relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto pr-1"
        data-testid="theater-fallback-summary-region"
      >
        <div className="my-auto max-w-2xl space-y-2 py-1">
          <p className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
            {t(vm.fallbackKeyHighlightsLabel)}
          </p>
          <h3 className="text-lg leading-tight font-semibold tracking-tight text-foreground sm:text-2xl">
            {copy.heading}
          </h3>
          {copy.subtitle ? (
            <p className="text-xs font-medium text-secondary-foreground sm:text-sm">
              {copy.subtitle}
            </p>
          ) : null}
          <p
            className={cn(
              "text-xs leading-relaxed text-muted-foreground sm:text-sm",
              !summaryExpanded && "line-clamp-3 sm:line-clamp-none",
            )}
            data-testid="theater-fallback-summary"
          >
            {copy.summary}
          </p>
          <button
            aria-expanded={summaryExpanded}
            className="inline-flex cursor-pointer items-center gap-1 rounded py-0.5 text-[11px] font-medium text-secondary-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none sm:hidden"
            data-testid="theater-summary-toggle"
            onClick={() => setSummaryExpanded((prev) => !prev)}
            type="button"
          >
            <span>
              {summaryExpanded
                ? t(vm.fallbackSummaryCollapse)
                : t(vm.fallbackSummaryExpand)}
            </span>
            <Icon
              icon={summaryExpanded ? ArrowUp01Icon : ArrowDown01Icon}
              size={12}
            />
          </button>
        </div>
      </div>

      {/* Bottom Calm Diagnostic Banner (pinned shrink-0 so status and Retry remain visible & clickable) */}
      <div
        className="relative z-10 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-app-surface-soft px-3.5 py-2.5 sm:px-4 sm:py-3"
        data-testid="theater-diagnostic-banner"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground">
            <Icon icon={bannerIcon} size={13} />
          </span>
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-semibold text-foreground">
              {bannerTitle}
            </p>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {bannerDescription}
            </p>
          </div>
        </div>

        {onRetry ? (
          <button
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-app-border-strong hover:bg-muted focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:outline-none"
            data-testid="theater-retry-button"
            onClick={onRetry}
            type="button"
          >
            <Icon icon={RefreshIcon} size={12} />
            <span>{t(vm.theaterRetry)}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
