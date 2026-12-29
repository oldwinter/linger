// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Download01Icon,
  EyeOffIcon,
  PencilEdit02Icon,
  RotateLeft01Icon,
  Tick02Icon,
  ZoomInIcon,
  ZoomOutIcon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import type {
  AnnotationSubmitPayload,
  AnnotationSubmitResult,
} from "@/features/rooms/media-annotation-lingerx/media-annotation-types";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLibraryGalleryItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { copyImageBlobToClipboard } from "./gallery-clipboard";
import { galleryLingerxMessages as m } from "./gallery-lingerx.messages";
import { useGalleryImageBlob } from "./use-library-gallery";

const LazyMediaAnnotationStudio = lazy(async () => ({
  default: (
    await import("@/features/rooms/media-annotation-lingerx/media-annotation-studio")
  ).MediaAnnotationStudio,
}));

const ZOOM_STEPS = [1, 1.5, 2, 3] as const;
const DOWNLOAD_GESTURE_COOLDOWN_MS = 400;
const HIDE_GESTURE_COOLDOWN_MS = 400;
const RESTORE_GESTURE_COOLDOWN_MS = 400;

function formatLightboxTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(formatLocale(), {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export interface GalleryLightboxProps {
  readonly activeIndex: number;
  readonly canAnnotate: boolean;
  readonly hasMore: boolean;
  readonly isFetchNextPageError: boolean;
  readonly items: readonly TeamHubLibraryGalleryItem[];
  readonly mode?: "visible" | "hidden";
  readonly onAnnotateSubmit: (
    item: TeamHubLibraryGalleryItem,
    payload: AnnotationSubmitPayload,
  ) => AnnotationSubmitResult;
  readonly onClose: () => void;
  readonly onHideItem: (
    item: TeamHubLibraryGalleryItem,
  ) => Promise<void> | void;
  readonly onJumpToConversation: (item: TeamHubLibraryGalleryItem) => void;
  readonly onLoadMore: (trigger?: unknown) => void;
  readonly onRestoreItem?: (
    item: TeamHubLibraryGalleryItem,
  ) => Promise<void> | void;
  readonly onSelectIndex: (index: number) => void;
  readonly revocationEpoch: number;
  readonly totalCount: number;
}

export function GalleryLightbox({
  activeIndex,
  canAnnotate,
  hasMore,
  isFetchNextPageError,
  items,
  mode = "visible",
  onAnnotateSubmit,
  onClose,
  onHideItem,
  onJumpToConversation,
  onLoadMore,
  onRestoreItem,
  onSelectIndex,
  revocationEpoch,
  totalCount,
}: GalleryLightboxProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const item = items[activeIndex] ?? null;
  const [zoomState, setZoomState] = useState<{
    readonly mode: "fit" | "actual" | "scale";
    readonly scale: number;
    readonly versionId: string | null;
  }>({ mode: "fit", scale: 1, versionId: null });
  const [annotatingSessionId, setAnnotatingSessionId] = useState<number | null>(
    null,
  );
  const [downloadingVersionIds, setDownloadingVersionIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const [hideInFlight, setHideInFlight] = useState(false);
  const [hideCooldownActive, setHideCooldownActive] = useState(false);
  const [restoringVersionIds, setRestoringVersionIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const [restoreCooldownActive, setRestoreCooldownActive] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{
    readonly status: "copied" | "failed";
    readonly versionId: string;
  } | null>(null);
  const copyFeedbackTimerRef = useRef<number | null>(null);
  const downloadInFlightVersionIdsRef = useRef<Set<string>>(new Set());
  const downloadCooldownTimersRef = useRef<Map<string, number>>(new Map());
  const copyInFlightVersionIdsRef = useRef<Set<string>>(new Set());
  const hideInFlightRef = useRef(false);
  const hideCooldownUntilRef = useRef(0);
  const hideCooldownTimerRef = useRef<number | null>(null);
  const restoreInFlightVersionIdsRef = useRef<Set<string>>(new Set());
  const restoreCooldownUntilRef = useRef(0);
  const restoreCooldownTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const activeVersionId = item?.document_version_id ?? null;
  const activeVersionIdRef = useRef<string | null>(activeVersionId);

  useLayoutEffect(() => {
    activeVersionIdRef.current = activeVersionId;
  }, [activeVersionId]);

  useEffect(() => {
    mountedRef.current = true;
    const downloadInFlight = downloadInFlightVersionIdsRef.current;
    const downloadCooldowns = downloadCooldownTimersRef.current;
    const copyInFlight = copyInFlightVersionIdsRef.current;
    const restoreInFlight = restoreInFlightVersionIdsRef.current;
    return () => {
      mountedRef.current = false;
      activeVersionIdRef.current = null;
      downloadInFlight.clear();
      for (const timer of downloadCooldowns.values()) {
        window.clearTimeout(timer);
      }
      downloadCooldowns.clear();
      copyInFlight.clear();
      hideInFlightRef.current = false;
      hideCooldownUntilRef.current = 0;
      if (hideCooldownTimerRef.current !== null) {
        window.clearTimeout(hideCooldownTimerRef.current);
        hideCooldownTimerRef.current = null;
      }
      restoreInFlight.clear();
      restoreCooldownUntilRef.current = 0;
      if (restoreCooldownTimerRef.current !== null) {
        window.clearTimeout(restoreCooldownTimerRef.current);
        restoreCooldownTimerRef.current = null;
      }
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);
  const zoomMode =
    zoomState.versionId === activeVersionId ? zoomState.mode : "fit";
  const zoomScale =
    zoomState.versionId === activeVersionId ? zoomState.scale : 1;

  const image = useGalleryImageBlob({
    client,
    enabled: Boolean(item),
    item,
    revocationEpoch,
  });

  // Automatically prefetch the next gallery page when nearing the end.
  useEffect(() => {
    if (
      !isFetchNextPageError &&
      hasMore &&
      items.length > 0 &&
      activeIndex >= items.length - 3
    ) {
      onLoadMore();
    }
  }, [activeIndex, hasMore, isFetchNextPageError, items.length, onLoadMore]);

  const canGoPrev = activeIndex > 0;
  const canGoNext = activeIndex < items.length - 1;

  const goPrev = useCallback(() => {
    if (activeIndex > 0) onSelectIndex(activeIndex - 1);
  }, [activeIndex, onSelectIndex]);

  const goNext = useCallback(() => {
    if (activeIndex < items.length - 1) {
      onSelectIndex(activeIndex + 1);
    } else if (hasMore) {
      onLoadMore(true);
    }
  }, [activeIndex, hasMore, items.length, onLoadMore, onSelectIndex]);

  const handleZoomIn = useCallback(() => {
    setZoomState((current) => {
      const baseScale =
        current.versionId === activeVersionId ? current.scale : 1;
      const next = ZOOM_STEPS.find((step) => step > baseScale + 0.05);
      return {
        mode: "scale",
        scale: next ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!,
        versionId: activeVersionId,
      };
    });
  }, [activeVersionId]);

  const handleZoomOut = useCallback(() => {
    setZoomState((current) => {
      const baseScale =
        current.versionId === activeVersionId ? current.scale : 1;
      const lower = [...ZOOM_STEPS]
        .reverse()
        .find((step) => step < baseScale - 0.05);
      if (!lower || lower <= 1) {
        return { mode: "fit", scale: 1, versionId: activeVersionId };
      }
      return { mode: "scale", scale: lower, versionId: activeVersionId };
    });
  }, [activeVersionId]);

  const handleToggleActualSize = useCallback(() => {
    setZoomState((current) => {
      const currentMode =
        current.versionId === activeVersionId ? current.mode : "fit";
      return {
        mode: currentMode === "actual" ? "fit" : "actual",
        scale: 1,
        versionId: activeVersionId,
      };
    });
  }, [activeVersionId]);

  useEffect(() => {
    if (!item || annotatingSessionId !== null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        goPrev();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goNext();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        handleZoomIn();
      } else if (event.key === "-") {
        event.preventDefault();
        handleZoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        setZoomState({ mode: "fit", scale: 1, versionId: activeVersionId });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    activeVersionId,
    annotatingSessionId,
    goNext,
    goPrev,
    handleZoomIn,
    handleZoomOut,
    item,
  ]);

  if (!item) return null;

  const downloading =
    activeVersionId !== null && downloadingVersionIds.has(activeVersionId);

  async function handleDownload() {
    if (!item) return;
    const targetVersionId = item.document_version_id;
    const targetFilename = item.filename;
    if (
      downloadInFlightVersionIdsRef.current.has(targetVersionId) ||
      downloadCooldownTimersRef.current.has(targetVersionId)
    ) {
      return;
    }
    downloadInFlightVersionIdsRef.current.add(targetVersionId);
    const cooldownTimer = window.setTimeout(() => {
      downloadCooldownTimersRef.current.delete(targetVersionId);
    }, DOWNLOAD_GESTURE_COOLDOWN_MS);
    downloadCooldownTimersRef.current.set(targetVersionId, cooldownTimer);
    setDownloadingVersionIds((current) => {
      const next = new Set(current);
      next.add(targetVersionId);
      return next;
    });
    try {
      if (image.blob) {
        triggerArtifactDownload(image.blob, targetFilename);
        return;
      }
      const downloaded = await client.downloadDocumentVersion(targetVersionId, {
        expectedSizeBytes: item.size_bytes,
      });
      if (
        !mountedRef.current ||
        activeVersionIdRef.current !== targetVersionId
      ) {
        return;
      }
      triggerArtifactDownload(downloaded.blob, targetFilename);
    } catch {
      const activeTimer =
        downloadCooldownTimersRef.current.get(targetVersionId);
      if (activeTimer !== undefined) {
        window.clearTimeout(activeTimer);
        downloadCooldownTimersRef.current.delete(targetVersionId);
      }
      if (
        mountedRef.current &&
        activeVersionIdRef.current === targetVersionId
      ) {
        showToast({ message: t(m.downloadFailedToast), tone: "danger" });
      }
    } finally {
      downloadInFlightVersionIdsRef.current.delete(targetVersionId);
      setDownloadingVersionIds((current) => {
        if (!current.has(targetVersionId)) return current;
        const next = new Set(current);
        next.delete(targetVersionId);
        return next;
      });
    }
  }

  function handleCopy() {
    if (!item) return;
    const targetVersionId = item.document_version_id;
    if (copyInFlightVersionIdsRef.current.has(targetVersionId)) return;
    copyInFlightVersionIdsRef.current.add(targetVersionId);
    // Start clipboard.write synchronously inside the click handler (before any
    // await) so Safari/WebKit preserves user gesture activation while transcoding.
    try {
      const sourceBlobPromise = image.blob
        ? Promise.resolve(image.blob)
        : client
            .downloadDocumentVersion(targetVersionId, {
              expectedSizeBytes: item.size_bytes,
            })
            .then((result) => result.blob);

      const scheduleFeedbackReset = () => {
        if (copyFeedbackTimerRef.current !== null) {
          window.clearTimeout(copyFeedbackTimerRef.current);
        }
        copyFeedbackTimerRef.current = window.setTimeout(() => {
          copyFeedbackTimerRef.current = null;
          if (mountedRef.current) {
            setCopyFeedback((current) =>
              current?.versionId === targetVersionId ? null : current,
            );
          }
        }, 3_000);
      };

      void copyImageBlobToClipboard(sourceBlobPromise)
        .then(
          () => {
            if (
              !mountedRef.current ||
              activeVersionIdRef.current !== targetVersionId
            ) {
              return;
            }
            setCopyFeedback({ status: "copied", versionId: targetVersionId });
            scheduleFeedbackReset();
            showToast({ message: t(m.copiedImageToast), tone: "success" });
          },
          () => {
            if (
              !mountedRef.current ||
              activeVersionIdRef.current !== targetVersionId
            ) {
              return;
            }
            setCopyFeedback({ status: "failed", versionId: targetVersionId });
            scheduleFeedbackReset();
            showToast({ message: t(m.copyImageFailedToast), tone: "danger" });
          },
        )
        .finally(() => {
          copyInFlightVersionIdsRef.current.delete(targetVersionId);
        });
    } catch {
      copyInFlightVersionIdsRef.current.delete(targetVersionId);
      if (
        mountedRef.current &&
        activeVersionIdRef.current === targetVersionId
      ) {
        setCopyFeedback({ status: "failed", versionId: targetVersionId });
        showToast({ message: t(m.copyImageFailedToast), tone: "danger" });
      }
    }
  }

  async function handleLightboxHide(
    event?: ReactMouseEvent<HTMLButtonElement>,
  ) {
    if (
      !item ||
      hideInFlightRef.current ||
      Date.now() < hideCooldownUntilRef.current ||
      (event !== undefined && event.detail >= 2)
    ) {
      return;
    }
    hideInFlightRef.current = true;
    hideCooldownUntilRef.current = Date.now() + HIDE_GESTURE_COOLDOWN_MS;
    setHideInFlight(true);
    setHideCooldownActive(true);
    if (hideCooldownTimerRef.current !== null) {
      window.clearTimeout(hideCooldownTimerRef.current);
    }
    hideCooldownTimerRef.current = window.setTimeout(() => {
      hideCooldownTimerRef.current = null;
      setHideCooldownActive(false);
    }, HIDE_GESTURE_COOLDOWN_MS);
    try {
      await onHideItem(item);
    } finally {
      hideInFlightRef.current = false;
      setHideInFlight(false);
    }
  }

  async function handleLightboxRestore(
    event?: ReactMouseEvent<HTMLButtonElement>,
  ) {
    if (!item || !onRestoreItem) return;
    const targetVersionId = item.document_version_id;
    if (
      restoreInFlightVersionIdsRef.current.has(targetVersionId) ||
      Date.now() < restoreCooldownUntilRef.current ||
      (event !== undefined && event.detail >= 2)
    ) {
      return;
    }
    restoreInFlightVersionIdsRef.current.add(targetVersionId);
    restoreCooldownUntilRef.current = Date.now() + RESTORE_GESTURE_COOLDOWN_MS;
    setRestoringVersionIds((current) => {
      const next = new Set(current);
      next.add(targetVersionId);
      return next;
    });
    setRestoreCooldownActive(true);
    if (restoreCooldownTimerRef.current !== null) {
      window.clearTimeout(restoreCooldownTimerRef.current);
    }
    restoreCooldownTimerRef.current = window.setTimeout(() => {
      restoreCooldownTimerRef.current = null;
      if (mountedRef.current) {
        setRestoreCooldownActive(false);
      }
    }, RESTORE_GESTURE_COOLDOWN_MS);
    try {
      await onRestoreItem(item);
    } finally {
      restoreInFlightVersionIdsRef.current.delete(targetVersionId);
      if (mountedRef.current) {
        setRestoringVersionIds((current) => {
          if (!current.has(targetVersionId)) return current;
          const next = new Set(current);
          next.delete(targetVersionId);
          return next;
        });
      }
    }
  }

  const hiding = hideInFlight || hideCooldownActive;
  const restoring =
    (activeVersionId !== null && restoringVersionIds.has(activeVersionId)) ||
    restoreCooldownActive;

  const activeCopyStatus =
    copyFeedback?.versionId === activeVersionId ? copyFeedback.status : null;

  const displayTotal = Math.max(totalCount, items.length);

  return (
    <>
      <ModalDialog
        ariaLabel={t(m.lightboxLabel, { filename: item.filename })}
        className="gallery-lightbox-dialog !fixed !inset-0 !m-0 flex !h-dvh !max-h-dvh !w-screen !max-w-none flex-col !rounded-none !border-0 !bg-black/92 !p-0 text-white"
        closeOnBackdrop={false}
        onCancel={annotatingSessionId === null ? onClose : () => undefined}
        onClose={onClose}
        trapFocus={annotatingSessionId === null}
      >
        {/* Top bar: file metadata, zoom controls, close */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-black/60 px-4 py-3 backdrop-blur-md">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-medium text-white">
                {item.filename}
              </h2>
              {item.origin === "generated" ? (
                <span className="shrink-0 rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-medium text-white/90">
                  {t(m.originBadgeGenerated)}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-white/70">
              <span className="truncate">{item.room_name}</span>
              <span aria-hidden="true">·</span>
              <span>{formatLightboxTimestamp(item.created_at)}</span>
              {item.image_width && item.image_height ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {t(m.dimensionsLabel, {
                      height: item.image_height,
                      width: item.image_width,
                    })}
                  </span>
                </>
              ) : null}
              <span aria-hidden="true">·</span>
              <span data-testid="gallery-lightbox-counter">
                {t(m.positionCounter, {
                  current: activeIndex + 1,
                  total: displayTotal,
                })}
              </span>
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              aria-label={t(m.zoomOut)}
              className="!border-white/15 !bg-white/10 !text-white hover:!bg-white/20"
              disabled={zoomMode === "fit" && zoomScale <= 1}
              onClick={handleZoomOut}
              size="compactIcon"
              title={t(m.zoomOut)}
              tone="ghost"
              type="button"
            >
              <Icon icon={ZoomOutIcon} size={15} />
            </Button>
            <Button
              className="!border-white/15 !bg-white/10 !text-white hover:!bg-white/20"
              data-testid="gallery-lightbox-actual-size"
              onClick={handleToggleActualSize}
              size="compact"
              tone="ghost"
              type="button"
            >
              {zoomMode === "actual" ? t(m.fitToScreen) : t(m.actualSize)}
            </Button>
            <Button
              aria-label={t(m.zoomIn)}
              className="!border-white/15 !bg-white/10 !text-white hover:!bg-white/20"
              disabled={zoomScale >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!}
              onClick={handleZoomIn}
              size="compactIcon"
              title={t(m.zoomIn)}
              tone="ghost"
              type="button"
            >
              <Icon icon={ZoomInIcon} size={15} />
            </Button>
            <Button
              aria-label={t(commonMessages.close)}
              className="ml-1 !border-white/15 !bg-white/10 !text-white hover:!bg-white/20"
              data-testid="gallery-lightbox-close"
              data-voice-close
              onClick={onClose}
              size="compactIcon"
              title={t(commonMessages.close)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Cancel01Icon} size={16} />
            </Button>
          </div>
        </header>

        {/* Main stage with prev/next navigation */}
        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
          <button
            aria-label={t(commonMessages.close)}
            className="absolute inset-0 z-0 cursor-default"
            data-voice-close
            onClick={onClose}
            tabIndex={-1}
            type="button"
          />
          {canGoPrev ? (
            <button
              aria-label={t(m.previousImage)}
              className="fixed top-1/2 left-4 z-20 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-xs transition-colors hover:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              data-testid="gallery-lightbox-prev"
              onClick={(event) => {
                event.stopPropagation();
                goPrev();
              }}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={20} />
            </button>
          ) : null}

          {image.src ? (
            <img
              alt={item.filename}
              className={
                zoomMode === "actual"
                  ? "relative z-10 block max-h-none max-w-none rounded-lg shadow-2xl"
                  : "relative z-10 block max-h-full max-w-full rounded-lg object-contain shadow-2xl transition-transform duration-150 motion-reduce:transition-none"
              }
              data-testid="gallery-lightbox-image"
              data-zoom-mode={zoomMode}
              src={image.src}
              style={
                zoomMode === "scale"
                  ? { transform: `scale(${zoomScale})` }
                  : undefined
              }
            />
          ) : image.failed ? (
            <p className="relative z-10 text-sm text-white/75">
              {t(m.imageUnavailable)}
            </p>
          ) : (
            <div className="relative z-10 flex items-center gap-2 text-sm text-white/75">
              <Spinner size={16} />
              <span>{t(m.loadingImage)}</span>
            </div>
          )}

          {canGoNext || hasMore ? (
            <button
              aria-label={t(m.nextImage)}
              className="fixed top-1/2 right-4 z-20 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-xs transition-colors hover:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              data-testid="gallery-lightbox-next"
              onClick={(event) => {
                event.stopPropagation();
                goNext();
              }}
              type="button"
            >
              <Icon icon={ArrowRight01Icon} size={20} />
            </button>
          ) : null}
        </div>

        {/* Bottom action bar */}
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-white/10 bg-black/70 px-4 py-3 backdrop-blur-md">
          {activeCopyStatus === "copied" ? (
            <p
              className="text-xs font-medium text-white/90"
              data-testid="gallery-lightbox-copy-status"
              role="status"
            >
              {t(m.copiedImageToast)}
            </p>
          ) : activeCopyStatus === "failed" ? (
            <p
              className="text-xs font-medium !text-red-100"
              data-testid="gallery-lightbox-copy-status"
              role="alert"
            >
              {t(m.copyImageFailedToast)}
            </p>
          ) : (
            <p className="text-xs text-white/65">
              {mode === "hidden"
                ? t(m.hiddenLightboxHint)
                : t(m.removeFromGalleryHint)}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              className="!border-white/15 !bg-white/15 !text-white hover:!bg-white/25"
              data-testid="gallery-lightbox-jump"
              onClick={() => onJumpToConversation(item)}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={ArrowUpRight01Icon} size={14} />
              <span>{t(m.backToConversation)}</span>
            </Button>
            {canAnnotate ? (
              <Button
                className="!border-white/15 !bg-white/10 !text-white hover:!bg-white/20"
                data-testid="gallery-lightbox-annotate"
                disabled={!image.src}
                onClick={() => {
                  if (!image.src) {
                    showToast({
                      message: t(m.annotateUnavailableToast),
                      tone: "danger",
                    });
                    return;
                  }
                  setAnnotatingSessionId((current) => (current ?? 0) + 1);
                }}
                size="compact"
                tone="ghost"
                type="button"
              >
                <Icon icon={PencilEdit02Icon} size={14} />
                <span>{t(m.annotateAndFollowUp)}</span>
              </Button>
            ) : null}
            <Button
              className="!border-white/15 !bg-white/10 !text-white hover:!bg-white/20"
              data-testid="gallery-lightbox-download"
              loading={downloading}
              onClick={() => void handleDownload()}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={Download01Icon} size={14} />
              <span>{t(m.downloadImage)}</span>
            </Button>
            <Button
              className="!border-white/15 !bg-white/10 !text-white hover:!bg-white/20"
              data-testid="gallery-lightbox-copy"
              onClick={() => handleCopy()}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon
                icon={activeCopyStatus === "copied" ? Tick02Icon : Copy01Icon}
                size={14}
              />
              <span>
                {activeCopyStatus === "copied"
                  ? t(m.copiedImage)
                  : t(m.copyImage)}
              </span>
            </Button>
            {mode === "hidden" && onRestoreItem ? (
              <Button
                aria-label={t(m.restoreImageToGalleryAria, {
                  filename: item.filename,
                })}
                className="!border-white/15 !bg-white/15 !text-white hover:!bg-white/25"
                data-testid="gallery-lightbox-restore"
                disabled={restoring}
                onClick={(event) => void handleLightboxRestore(event)}
                size="compact"
                tone="ghost"
                type="button"
              >
                <Icon icon={RotateLeft01Icon} size={14} />
                <span>{t(m.restoreToGallery)}</span>
              </Button>
            ) : (
              <Button
                aria-label={t(m.removeImageFromGalleryAria, {
                  filename: item.filename,
                })}
                className="!border-red-400/30 !bg-red-500/20 !text-red-100 hover:!bg-red-500/35"
                data-testid="gallery-lightbox-hide"
                data-voice-risk="never"
                disabled={hiding}
                onClick={(event) => void handleLightboxHide(event)}
                size="compact"
                title={t(m.removeFromGalleryHint)}
                tone="ghost"
                type="button"
              >
                <Icon icon={EyeOffIcon} size={14} />
                <span>{t(m.removeFromGallery)}</span>
              </Button>
            )}
          </div>
        </footer>
      </ModalDialog>

      {annotatingSessionId !== null && image.src ? (
        <Suspense fallback={null}>
          <LazyMediaAnnotationStudio
            key={annotatingSessionId}
            onClose={() => setAnnotatingSessionId(null)}
            onSubmit={(_sessionId, payload) => {
              const result = onAnnotateSubmit(item, payload);
              if (result.ok) {
                setAnnotatingSessionId(null);
              }
              return result;
            }}
            request={{
              filename: item.filename,
              kind: "image",
              src: image.src,
            }}
            sessionId={annotatingSessionId}
          />
        </Suspense>
      ) : null}
    </>
  );
}
