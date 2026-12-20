import {
  Airplane01Icon,
  Cancel01Icon,
  Compass01Icon,
  Delete02Icon,
  Film01Icon,
  PlayIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  buildAtlasVideoDaemonMediaUrl,
  buildAtlasVideoDirectUrl,
  clearAtlasVideosCache,
  observeAtlasVideoDirectPlayback,
  preflightAtlasVideoDaemonMedia,
  type AtlasVideosBridgeConfig,
  type AtlasVideosStatusResponse,
} from "@/features/teamhub/atlas-videos-client";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  ATLAS_RELEASE_VIDEO_BY_VERSION,
  READY_ATLAS_RELEASE_VIDEOS,
  formatCacheBytes,
  formatReleaseDuration,
  resolveConfiguredAtlasVideoBaseUrl,
  type AtlasReleaseVideoEntry,
} from "./evolution-release-videos";
import {
  evolutionReleaseVideoMessages as vm,
  getReleaseVideoMessages,
} from "./evolution-release-videos.messages";

type StageState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "playing";
      readonly videoUrl: string;
      readonly posterUrl?: string;
    }
  | { readonly kind: "air_gapped_uncached" }
  | { readonly kind: "unconfigured" }
  | { readonly kind: "integrity_error" }
  | { readonly kind: "error"; readonly detail?: string };

export interface AtlasReleaseTheaterModalProps {
  readonly version: string;
  readonly bridge: AtlasVideosBridgeConfig | null;
  readonly status: AtlasVideosStatusResponse | null;
  readonly directBaseUrlOverride?: string;
  readonly onSelectVersion: (version: string) => void;
  readonly onLocateVersion: (version: string) => void;
  readonly onRefreshStatus: () => void | Promise<void>;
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
  status,
  directBaseUrlOverride,
  onSelectVersion,
  onLocateVersion,
  onRefreshStatus,
  onClose,
}: AtlasReleaseTheaterModalProps) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const onRefreshStatusRef = useRef(onRefreshStatus);
  onRefreshStatusRef.current = onRefreshStatus;
  const [autoplayNext, setAutoplayNext] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [stage, setStage] = useState<StageState>({ kind: "loading" });
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [clearedNotice, setClearedNotice] = useState<string | null>(null);

  const entry: AtlasReleaseVideoEntry = useMemo(
    () =>
      ATLAS_RELEASE_VIDEO_BY_VERSION[version] ??
      READY_ATLAS_RELEASE_VIDEOS[READY_ATLAS_RELEASE_VIDEOS.length - 1]!,
    [version],
  );

  const directBaseUrl = useMemo(
    () => resolveConfiguredAtlasVideoBaseUrl(directBaseUrlOverride),
    [directBaseUrlOverride],
  );

  const versionCache = status?.versions[entry.version];
  const isCached = Boolean(versionCache?.videoCached);
  const isAirGapped = Boolean(status?.airGapped ?? bridge?.airGapped);
  const totalCacheBytes = status?.cacheDirBytes ?? 0;

  const entryMsgs = getReleaseVideoMessages(entry.version);
  const baselineLabel =
    entry.baselineVersion === "edc9f5de"
      ? t(vm.baselineUpstreamFork)
      : entry.baselineVersion;
  const durationLabel = formatReleaseDuration(entry.durationSec);

  const readyIndex = useMemo(
    () =>
      READY_ATLAS_RELEASE_VIDEOS.findIndex(
        (item) => item.version === entry.version,
      ),
    [entry.version],
  );

  const stepEpisode = useCallback(
    (delta: -1 | 1) => {
      if (readyIndex < 0) return;
      const next = READY_ATLAS_RELEASE_VIDEOS[readyIndex + delta];
      if (next) {
        setConfirmClearCache(false);
        setClearedNotice(null);
        onSelectVersion(next.version);
      }
    },
    [onSelectVersion, readyIndex],
  );

  // Resolve playback source on demand whenever the active release or retry nonce changes.
  useEffect(() => {
    if (entry.status !== "ready") {
      setStage({ kind: "unconfigured" });
      return;
    }

    const controller = new AbortController();
    let active = true;

    if (bridge) {
      setStage({ kind: "loading" });
      void preflightAtlasVideoDaemonMedia(
        bridge,
        entry.version,
        "video",
        controller.signal,
      )
        .then((result) => {
          if (!active) return;
          if (result.ok) {
            const videoUrl = buildAtlasVideoDaemonMediaUrl(
              bridge,
              entry.version,
              "video",
            );
            setStage({ kind: "playing", videoUrl });
            void onRefreshStatusRef.current();
            return;
          }
          switch (result.code) {
            case "air_gapped_uncached":
              setStage({ kind: "air_gapped_uncached" });
              return;
            case "atlas_video_unconfigured":
              setStage({ kind: "unconfigured" });
              return;
            case "atlas_video_integrity_mismatch":
              setStage({ kind: "integrity_error" });
              return;
            default:
              setStage({ kind: "error", detail: result.message });
          }
        })
        .catch((error: unknown) => {
          if (!active) return;
          if (error instanceof Error && error.name === "AbortError") return;
          setStage({
            kind: "error",
            detail: error instanceof Error ? error.message : undefined,
          });
        });

      return () => {
        active = false;
        controller.abort();
      };
    }

    // Pure Web mode (no local-daemon bridge): respect air-gapped flag and configured base URL.
    if (isAirGapped) {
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
    directBaseUrl,
    entry.posterKey,
    entry.status,
    entry.version,
    entry.videoKey,
    isAirGapped,
    reloadNonce,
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
        await onRefreshStatus();
      }
    } finally {
      setClearingCache(false);
    }
  }, [bridge, clearingCache, confirmClearCache, onRefreshStatus, t]);

  const statusBadge = useMemo(() => {
    if (stage.kind === "air_gapped_uncached") {
      return {
        dotColor: "#FF6363",
        label: t(vm.theaterStatusAirGappedBlocked),
      };
    }
    if (isCached) {
      return {
        dotColor: "#34D399",
        label: t(vm.theaterStatusCached),
      };
    }
    if (stage.kind === "unconfigured") {
      return {
        dotColor: "#8E929B",
        label: t(vm.theaterStatusUnconfigured),
      };
    }
    if (bridge) {
      return {
        dotColor: entry.accentHex,
        label: t(vm.theaterStatusOnDemandDaemon),
      };
    }
    return {
      dotColor: entry.accentHex,
      label: t(vm.theaterStatusOnDemandWeb),
    };
  }, [bridge, entry.accentHex, isCached, stage.kind, t]);

  return (
    <ModalDialog
      ariaLabel={t(vm.theaterDialogAria, { version: entry.version })}
      className="m-auto w-[min(1040px,calc(100vw-32px))] border border-white/10 bg-[#0B0C0F] p-0 text-[#F5F5F7] shadow-2xl"
      closeOnBackdrop
      onClose={onClose}
    >
      <div
        className="relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-2xl bg-[#0B0C0F] text-[#F5F5F7]"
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
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-[#121316] px-4 py-3 md:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-white/12 bg-[#1B1D22] px-2 py-0.5 font-mono text-xs font-semibold text-[#F5F5F7] tabular-nums"
              data-testid="theater-version-pill"
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full"
                style={{ backgroundColor: entry.accentHex }}
              />
              <span>{entry.version}</span>
            </span>

            <span className="hidden font-mono text-[11px] text-[#8E929B] tabular-nums sm:inline">
              {t(vm.theaterSpanLabel, {
                baseline: baselineLabel,
                version: entry.version,
              })}
            </span>

            <span aria-hidden="true" className="hidden text-white/20 sm:inline">
              ·
            </span>

            <h2
              className="truncate text-sm font-semibold tracking-tight text-[#F5F5F7]"
              data-testid="theater-motif-title"
            >
              {t(entryMsgs.motif)}
            </h2>

            <span className="shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-[#A1A6B0] tabular-nums">
              {durationLabel}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-[#0B0C0F] px-2 py-1 text-[11px] text-[#C8CCD4]"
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

            {bridge && totalCacheBytes > 0 ? (
              <button
                className={cn(
                  "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none",
                  confirmClearCache
                    ? "border-[#FF6363]/50 bg-[#FF6363]/15 text-[#FFB4B4]"
                    : "border-white/10 bg-transparent text-[#8E929B] hover:border-white/20 hover:text-[#F5F5F7]",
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
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-white/10 bg-[#1B1D22] text-[#C8CCD4] transition-colors hover:border-white/25 hover:text-white focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none"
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

        {/* Main 16:9 Darkroom Screening Stage */}
        <div
          className="relative aspect-video w-full shrink-0 overflow-hidden bg-[#07080A]"
          data-testid="theater-stage"
        >
          {stage.kind === "loading" ? (
            <div
              className="flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-center"
              data-testid="theater-loading-state"
            >
              <div className="flex size-11 items-center justify-center rounded-xl border border-white/10 bg-[#121316]">
                <Icon className="text-[#C8CCD4]" icon={Film01Icon} size={20} />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-[#F5F5F7]">
                  {t(vm.theaterLoading, { version: entry.version })}
                </p>
                <p className="font-mono text-xs text-[#8E929B]">
                  {t(entryMsgs.motif)} · {durationLabel}
                </p>
              </div>
              <div className="h-1 w-44 overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full w-1/2 animate-pulse rounded-full"
                  style={{ backgroundColor: entry.accentHex }}
                />
              </div>
            </div>
          ) : null}

          {stage.kind === "playing" ? (
            <video
              autoPlay
              className="h-full w-full bg-[#07080A] object-contain outline-none"
              controls
              data-testid="theater-video-element"
              key={`${entry.version}-${reloadNonce}`}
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
          stage.kind === "unconfigured" ||
          stage.kind === "integrity_error" ||
          stage.kind === "error" ? (
            <TheaterFallbackPoster
              baselineLabel={baselineLabel}
              durationLabel={durationLabel}
              entry={entry}
              mode={stage.kind}
              onRetry={
                stage.kind === "error" || stage.kind === "integrity_error"
                  ? () => setReloadNonce((n) => n + 1)
                  : undefined
              }
            />
          ) : null}
        </div>

        {/* Optional Cache Cleared Feedback Strip */}
        {clearedNotice ? (
          <div
            className="flex items-center justify-between border-t border-white/10 bg-[#121316] px-4 py-1.5 text-[11px] text-[#34D399]"
            data-testid="theater-cache-cleared-notice"
            role="status"
          >
            <span>{clearedNotice}</span>
          </div>
        ) : null}

        {/* Bottom Binge Switcher & Atlas Locate Strip */}
        <footer className="flex shrink-0 flex-col gap-2.5 border-t border-white/10 bg-[#121316] px-4 py-3 md:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            {/* Horizontal Episode Switcher (v0.1.0 -> v0.9.0) */}
            <div
              aria-label={t(vm.theaterSwitchHint)}
              className="workspace-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-0.5"
              data-testid="theater-episode-strip"
              role="tablist"
            >
              {READY_ATLAS_RELEASE_VIDEOS.map((item) => {
                const selected = item.version === entry.version;
                const itemCached = Boolean(
                  status?.versions[item.version]?.videoCached,
                );
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors tabular-nums focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none",
                      selected
                        ? "border-white/20 bg-[#1E2026] font-semibold text-white"
                        : "border-white/8 bg-transparent text-[#8E929B] hover:border-white/15 hover:bg-white/[0.04] hover:text-[#E4E7EC]",
                    )}
                    data-active={selected ? "true" : undefined}
                    data-cached={itemCached ? "true" : "false"}
                    data-testid={`theater-episode-${item.version}`}
                    key={item.version}
                    onClick={() => {
                      setConfirmClearCache(false);
                      setClearedNotice(null);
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
                            ? "#34D399"
                            : "rgba(255,255,255,0.22)",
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
                  "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none",
                  autoplayNext
                    ? "border-white/25 bg-[#1E2026] text-white"
                    : "border-white/10 bg-transparent text-[#8E929B] hover:border-white/20 hover:text-[#E4E7EC]",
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
                    autoplayNext ? "bg-[#34D399]" : "bg-white/20",
                  )}
                >
                  <span
                    className={cn(
                      "size-2 rounded-full bg-[#0B0C0F] transition-transform",
                      autoplayNext ? "translate-x-2" : "translate-x-0",
                    )}
                  />
                </span>
                <span>{t(vm.theaterAutoplayNext)}</span>
              </button>

              <button
                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-white/15 bg-[#1E2026] px-2.5 text-[11px] font-medium text-[#F5F5F7] transition-colors hover:border-white/30 hover:bg-[#262932] focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none"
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
          <div className="hidden items-center justify-between gap-2 border-t border-white/[0.06] pt-2 text-[11px] text-[#7A7F8A] sm:flex">
            <span className="truncate">{t(entryMsgs.title)}</span>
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
    | "unconfigured"
    | "integrity_error"
    | "error";
  readonly onRetry?: () => void;
}) {
  const t = useT();
  const msgs = getReleaseVideoMessages(entry.version);

  const bannerTitle =
    mode === "air_gapped_uncached"
      ? t(vm.fallbackAirGappedTitle)
      : mode === "unconfigured"
        ? t(vm.fallbackUnconfiguredTitle)
        : t(vm.fallbackErrorTitle, { version: entry.version });

  const bannerDescription =
    mode === "air_gapped_uncached"
      ? t(vm.fallbackAirGappedDescription)
      : mode === "unconfigured"
        ? t(vm.fallbackUnconfiguredDescription)
        : mode === "integrity_error"
          ? t(vm.fallbackIntegrityError)
          : t(vm.fallbackErrorDescription);

  return (
    <div
      className="relative flex h-full w-full flex-col justify-between overflow-hidden p-5 sm:p-8"
      data-fallback-mode={mode}
      data-testid="theater-fallback-card"
      style={{
        backgroundColor: "#0B0C0F",
        backgroundImage:
          "radial-gradient(rgba(255,255,255,0.06) 1px, transparent 1px)",
        backgroundSize: "20px 20px",
      }}
    >
      {/* Subtle architectural corner reticle framing in version accent color */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-4 rounded-xl border border-white/10"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-4 left-4 h-3 w-3 border-t-2 border-l-2"
        style={{ borderColor: entry.accentHex }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute right-4 bottom-4 h-3 w-3 border-r-2 border-b-2"
        style={{ borderColor: entry.accentHex }}
      />

      {/* Top Edition Metadata */}
      <div className="relative z-10 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-block h-4 w-1 rounded-full"
            style={{ backgroundColor: entry.accentHex }}
          />
          <span className="font-mono text-xs font-medium text-[#C8CCD4] tabular-nums">
            {baselineLabel} → {entry.version}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-3.5 rounded border border-white/20"
            style={{ backgroundColor: entry.surfaceHex }}
            title={entry.surfaceHex}
          />
          <span
            aria-hidden="true"
            className="size-3.5 rounded border border-white/20"
            style={{ backgroundColor: entry.accentHex }}
            title={entry.accentHex}
          />
          <span className="font-mono text-xs text-[#8E929B] tabular-nums">
            {durationLabel}
          </span>
        </div>
      </div>

      {/* Editorial Motif & Highlights Centerpiece */}
      <div className="relative z-10 my-auto max-w-2xl space-y-2.5 py-2">
        <p className="font-mono text-[11px] tracking-wider text-[#8E929B] uppercase">
          {t(vm.fallbackKeyHighlightsLabel)}
        </p>
        <h3 className="text-xl leading-tight font-semibold tracking-tight text-white sm:text-2xl">
          {t(msgs.motif)}
        </h3>
        <p className="text-sm font-medium text-[#D1D5DB]">{t(msgs.title)}</p>
        <p className="text-xs leading-relaxed text-[#9CA3AF] sm:text-sm">
          {t(msgs.summary)}
        </p>
      </div>

      {/* Bottom Calm Diagnostic Banner */}
      <div className="relative z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#121316]/95 px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-white/[0.06] text-[#E5E7EB]">
            <Icon
              icon={
                mode === "air_gapped_uncached"
                  ? Airplane01Icon
                  : mode === "unconfigured"
                    ? PlayIcon
                    : RefreshIcon
              }
              size={13}
            />
          </span>
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-semibold text-[#F5F5F7]">
              {bannerTitle}
            </p>
            <p className="text-[11px] leading-relaxed text-[#9CA3AF]">
              {bannerDescription}
            </p>
          </div>
        </div>

        {onRetry ? (
          <button
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-white/15 bg-[#1E2026] px-2.5 text-xs font-medium text-white transition-colors hover:border-white/30 hover:bg-[#2A2D36] focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:outline-none"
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
