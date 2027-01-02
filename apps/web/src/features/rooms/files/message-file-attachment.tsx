import "@/app/room-chat-surface.css";
import {
  Camera01Icon,
  Cancel01Icon,
  PencilEdit02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { FileTypeIcon } from "@/features/library/workspace-file-icon";
import { commonMessages } from "@/i18n/common.messages";
import {
  useOptionalTeamHubRuntime,
  useTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { loadArtifactPreview } from "./artifact-preview-loader";
import {
  chatImageSize,
  localMessageImage,
  useDecodedImage,
} from "./local-message-images";
import {
  resolveArtifactPreviewMediaType,
  selectArtifactRenderer,
} from "./artifact-renderer-policy";
import {
  artifactFileTypeLabel,
  fileItemDetail,
  type ArtifactFileKind,
} from "./artifact-file-kind";
import { useDesktopArtifactFileActions } from "./desktop-artifact-files";
import {
  FileDownloadActionButton,
  FileDownloadProgressBar,
} from "./file-download-control";
import { filePreviewMessages } from "./file-preview.messages";
import { MessageAudioCard } from "./message-audio-card";
import { MessageFileItem } from "./message-file-item";
import { useFileDownload, type FileDownloadState } from "./use-file-download";
import { chatMessages } from "../chat/chat.messages";
import { FileVoiceMaterialButton } from "../chat/voice-mode/file-voice-material-button";
import { useOptionalMediaAnnotationHost } from "../media-annotation-lingerx/media-annotation-context";
import { mediaAnnotationEntryMessages } from "../media-annotation-lingerx/media-annotation-entry.messages";
import {
  useVideoHoverPreview,
  VideoHoverPreviewOverlay,
} from "./video-hover-preview-lingerx";

/**
 * A Document-backed file in a Message. An image shows itself in the chat
 * and a video plays there; any other file, or media that cannot load, is a
 * MessageFileItem whose media type decides whether it previews or opens.
 * Every file that can open here can also be downloaded; an image opens in
 * a full-screen viewer.
 */
export function MessageFileAttachment({
  actionLabel,
  disabled = false,
  documentId,
  downloadFilename,
  filename,
  iconKind,
  isOnlineDocument = false,
  mediaType,
  onOpen,
  previewEnabled = true,
  sizeBytes,
  sourceFilename = filename,
  typeLabel,
  versionId,
}: {
  /** Overrides the action the media type picks. */
  actionLabel?: "Open" | "Preview";
  disabled?: boolean;
  documentId?: string;
  /** The saved file's name; defaults to the stored file name. */
  downloadFilename?: string;
  /** The name people see, such as a Document's current title. */
  filename: string;
  iconKind?: ArtifactFileKind;
  /** Native collaborative Online Document rendered as a pure-white card. */
  isOnlineDocument?: boolean;
  mediaType?: string;
  onOpen: () => void;
  previewEnabled?: boolean;
  sizeBytes?: number;
  /** The stored file name, which with the media type decides previewability. */
  sourceFilename?: string;
  typeLabel?: string;
  versionId?: string;
}) {
  const t = useT();
  const renderer = selectArtifactRenderer({
    filename: sourceFilename,
    mediaType: mediaType ?? "",
    sizeBytes: sizeBytes ?? 0,
  }).kind;
  const canOpen = previewEnabled && !disabled;
  // Message rows also render outside a TeamHub runtime, where nothing can
  // be downloaded.
  const client = useOptionalTeamHubRuntime()?.client;
  const activeDocumentId = canOpen ? documentId : undefined;
  const resolvedFilename = downloadFilename ?? sourceFilename;
  const image =
    canOpen && documentId && versionId && renderer === "image"
      ? { documentId, versionId }
      : undefined;
  // Target the latest document (matching Web's downloadLatestDocument below)
  // so updated documents never download stale pinned versions on Desktop.
  const desktopActions = useDesktopArtifactFileActions({
    disabled: !canOpen,
    documentId: activeDocumentId,
    filename: resolvedFilename,
    mediaType,
  });
  const download = useFileDownload({
    download:
      activeDocumentId && client && (!desktopActions || Boolean(image))
        ? async ({ onProgress, signal }) =>
            (
              await client.downloadLatestDocument(activeDocumentId, {
                onProgress,
                signal,
              })
            ).blob
        : undefined,
    filename: resolvedFilename,
    resetKey: activeDocumentId,
  });
  const resolvedMediaType = resolveArtifactPreviewMediaType(
    sourceFilename,
    mediaType ?? "",
  );
  const video =
    canOpen &&
    versionId &&
    client &&
    renderer === "media" &&
    resolvedMediaType.startsWith("video/")
      ? versionId
      : undefined;
  const audio =
    canOpen &&
    versionId &&
    client &&
    !isOnlineDocument &&
    renderer === "media" &&
    resolvedMediaType.startsWith("audio/")
      ? versionId
      : undefined;
  const icon = (
    <FileTypeIcon
      filename={sourceFilename}
      kind={iconKind}
      mediaType={mediaType}
    />
  );
  const voiceAction =
    documentId && !disabled ? (
      <FileVoiceMaterialButton
        documentId={documentId}
        filename={filename}
        versionId={versionId}
      />
    ) : null;
  const overlay = (
    <span className="absolute top-2 right-2 [--chat-card-button:var(--app-surface)] empty:hidden">
      {voiceAction}
    </span>
  );
  const detail = fileItemDetail(
    typeLabel ?? artifactFileTypeLabel(sourceFilename, mediaType, t),
    sizeBytes,
  );
  const item = (
    <div
      className={
        isOnlineDocument
          ? "w-(--chat-card-width) max-w-full min-w-0"
          : "w-(--chat-card-file-width) max-w-full min-w-0"
      }
    >
      <MessageFileItem
        actionLabel={
          actionLabel ?? (renderer === "download" ? "Open" : "Preview")
        }
        extraAction={voiceAction}
        desktopActions={desktopActions}
        detail={detail}
        disabled={disabled}
        downloadState={download.state}
        iconKind={iconKind}
        mediaType={mediaType}
        name={filename}
        onCancelDownload={download.cancel}
        onDownload={download.start}
        onOpen={canOpen ? onOpen : undefined}
        sourceFilename={sourceFilename}
        variant={isOnlineDocument ? "online-document" : "attachment"}
        visual={icon}
      />
    </div>
  );
  return image ? (
    <MessageImage
      {...image}
      downloadState={download.state}
      fallback={item}
      action={overlay}
      filename={filename}
      key={`${image.documentId}:${image.versionId}`}
      onCancelDownload={download.cancel}
      onDownload={download.start}
    />
  ) : video ? (
    <MessageVideo
      fallback={item}
      action={overlay}
      filename={filename}
      key={video}
      versionId={video}
    />
  ) : audio ? (
    <div className="w-(--chat-card-file-width) max-w-full min-w-0">
      <MessageAudioCard
        desktopActions={desktopActions}
        detail={detail}
        disabled={disabled}
        documentId={documentId}
        downloadState={download.state}
        extraAction={voiceAction}
        filename={filename}
        key={audio}
        mediaType={resolvedMediaType}
        onCancelDownload={download.cancel}
        onDownload={download.start}
        onOpen={canOpen ? onOpen : undefined}
        sizeBytes={sizeBytes}
        sourceFilename={sourceFilename}
        versionId={audio}
      />
    </div>
  ) : (
    item
  );
}

/**
 * A video played in the chat at the size of an image. It streams from its
 * content URL, so only its metadata loads before someone plays it.
 */
function MessageVideo({
  action,
  fallback,
  filename,
  versionId,
}: {
  action: ReactNode;
  fallback: ReactNode;
  filename: string;
  versionId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const mediaAnnotation = useOptionalMediaAnnotationHost();
  const cardRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [annotateError, setAnnotateError] = useState(false);
  const hoverPreview = useVideoHoverPreview({
    cardRef,
    enabled: Boolean(url) && !failed,
    srcKey: url,
    stageRef,
    videoRef,
  });

  useEffect(() => {
    let active = true;
    let dispose = () => {};
    client.getDocumentVersionContentLocation(versionId).then(
      (location) => {
        if (!active) {
          location.dispose();
          return;
        }
        dispose = location.dispose;
        setUrl(location.url);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      dispose();
    };
  }, [client, versionId]);

  async function handleAnnotateFrame() {
    if (!mediaAnnotation?.canAnnotate || !url) return;
    setAnnotateError(false);
    const captureSession = hoverPreview.beginFrameCapture();
    const videoEl = videoRef.current;
    videoEl?.pause();
    const currentTime =
      videoEl && Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
    const duration =
      videoEl && Number.isFinite(videoEl.duration) ? videoEl.duration : 0;

    if (!videoEl) {
      if (!captureSession.isActive()) return;
      captureSession.finish();
      mediaAnnotation.openVideoAnnotation({
        durationSec: duration,
        filename,
        initialTimestampSec: currentTime,
        videoUrl: url,
      });
      return;
    }

    try {
      const { captureVideoElementFrame } = await withLocalPreloadRetry(
        () =>
          import("../media-annotation-lingerx/media-annotation-video-capture"),
      );
      if (!captureSession.isActive()) {
        return;
      }
      const captured = captureVideoElementFrame(videoEl);
      if (!captureSession.isActive()) {
        return;
      }
      captureSession.finish();
      if (captured.ok) {
        mediaAnnotation.openVideoAnnotation({
          durationSec: duration,
          filename,
          initialFrame: captured.frame,
          initialTimestampSec: captured.frame.timestampSec,
          videoUrl: url,
        });
        return;
      }
      mediaAnnotation.openVideoAnnotation({
        durationSec: duration,
        filename,
        ...(captured.reason === "cors_restricted"
          ? { initialError: "cors_restricted" as const }
          : {}),
        initialTimestampSec: currentTime,
        videoUrl: url,
      });
    } catch {
      if (!captureSession.isActive()) {
        return;
      }
      captureSession.finish();
      // Surface an independent inline alert without relying on another lazy
      // module chunk that may fail under the same offline/load condition.
      setAnnotateError(true);
    }
  }

  if (failed) return fallback;
  return (
    <div
      className="card-video-frame w-fit max-w-[min(100%,28rem)] overflow-hidden rounded-2xl border border-app-border/60 bg-black"
      onPointerEnter={hoverPreview.handleCardPointerEnter}
      onPointerLeave={hoverPreview.handleCardPointerLeave}
      ref={cardRef}
    >
      <div
        className="relative"
        data-video-preview-phase={hoverPreview.phase}
        onPointerDown={hoverPreview.handleStagePointerDown}
        onPointerEnter={hoverPreview.handleStagePointerEnter}
        onPointerLeave={hoverPreview.handleStagePointerLeave}
        onPointerMove={hoverPreview.handleStagePointerMove}
        ref={stageRef}
      >
        {/* eslint-disable-next-line jsx-a11y/media-has-caption -- user-provided media has no caption track to reference */}
        <video
          aria-label={filename}
          className="block h-auto max-h-[360px] max-w-full"
          controls={hoverPreview.showNativeControls}
          onDurationChange={hoverPreview.handleDurationChange}
          onEmptied={hoverPreview.handleEmptied}
          onEnded={hoverPreview.handleVideoEnded}
          onError={() => setFailed(true)}
          onKeyDown={hoverPreview.handleVideoKeyDown}
          onLoadedMetadata={hoverPreview.handleLoadedMetadata}
          onPause={hoverPreview.handleVideoPause}
          onPlay={hoverPreview.handleVideoPlay}
          onRateChange={hoverPreview.handleVideoRateChange}
          onSeeked={hoverPreview.handleVideoSeeked}
          onSeeking={hoverPreview.handleVideoSeeking}
          onTimeUpdate={hoverPreview.handleTimeUpdate}
          onVolumeChange={hoverPreview.handleVideoVolumeChange}
          playsInline
          preload="metadata"
          ref={videoRef}
          src={url}
        />
        <VideoHoverPreviewOverlay
          activateButtonRef={hoverPreview.activateButtonRef}
          currentTimeSec={hoverPreview.currentTimeSec}
          durationSec={hoverPreview.durationSec}
          filename={filename}
          isScrubbing={hoverPreview.isScrubbing}
          onActivateFullPlayback={hoverPreview.activateFullPlayback}
          onScrubBlur={hoverPreview.handleScrubBlur}
          onScrubClick={hoverPreview.handleScrubClick}
          onScrubKeyDown={hoverPreview.handleScrubKeyDown}
          onScrubKeyUp={hoverPreview.handleScrubKeyUp}
          onScrubPointerEnter={hoverPreview.handleScrubPointerEnter}
          onScrubPointerLeave={hoverPreview.handleScrubPointerLeave}
          onScrubPointerMove={hoverPreview.handleScrubPointerMove}
          phase={hoverPreview.phase}
          scrubTrackRef={hoverPreview.scrubTrackRef}
        />
        {action}
      </div>
      {mediaAnnotation?.canAnnotate && url ? (
        <div className="flex flex-col border-t border-app-border bg-app-surface">
          <div className="flex items-center justify-end px-2.5 py-1.5">
            <Button
              aria-label={t(mediaAnnotationEntryMessages.annotateFrameFor, {
                name: filename,
              })}
              data-testid="message-video-annotate-frame"
              onClick={() => void handleAnnotateFrame()}
              size="compact"
              tone="subtle"
            >
              <Icon icon={Camera01Icon} size={14} />
              <span>{t(mediaAnnotationEntryMessages.annotateFrame)}</span>
            </Button>
          </div>
          {annotateError ? (
            <div
              className="flex items-center justify-between gap-2 border-t border-app-danger-border bg-app-status-danger-surface px-2.5 py-1.5 text-xs text-app-danger"
              data-testid="message-video-annotate-error"
              role="alert"
            >
              <span>
                {t(mediaAnnotationEntryMessages.videoCaptureUnavailable)}
              </span>
              <Button
                aria-label={t(commonMessages.close)}
                data-voice-close
                onClick={() => setAnnotateError(false)}
                size="compactIcon"
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={12} />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * An image shown in the chat at a readable size; opening it shows it full
 * screen.
 */
function MessageImage({
  documentId,
  downloadState,
  action,
  fallback,
  filename,
  onCancelDownload,
  onDownload,
  versionId,
}: {
  documentId: string;
  downloadState: FileDownloadState;
  action: ReactNode;
  fallback: ReactNode;
  filename: string;
  onCancelDownload?: () => void;
  onDownload?: () => void;
  versionId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const mediaAnnotation = useOptionalMediaAnnotationHost();
  const container = useRef<HTMLDivElement>(null);
  const localFile = localMessageImage(documentId);
  const local = useDecodedImage(localFile);
  // A local file past the remembered limit falls back to the download.
  const hasLocalFile = localFile !== undefined;
  const [objectUrl, setObjectUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [viewing, setViewing] = useState(false);

  useEffect(() => {
    let active = true;
    let started = false;
    let dispose = () => {};
    const controller = new AbortController();
    setObjectUrl(undefined);
    setFailed(false);
    if (hasLocalFile) return;

    async function load() {
      if (started) return;
      started = true;
      try {
        const preview = await loadArtifactPreview({
          client,
          documentId,
          signal: controller.signal,
          versionId,
        });
        if (!active) {
          preview.dispose();
          return;
        }
        if (preview.decision.kind !== "image" || !preview.objectUrl) {
          preview.dispose();
          setFailed(true);
          return;
        }
        dispose = preview.dispose;
        setObjectUrl(preview.objectUrl);
      } catch {
        if (active) setFailed(true);
      }
    }

    // Defer the authenticated Blob transfer until this item approaches the
    // viewport (including scrollable Threads).
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(
            (entries) => {
              if (entries.some((entry) => entry.isIntersecting)) {
                observer?.disconnect();
                void load();
              }
            },
            { rootMargin: "300px" },
          );
    if (observer && container.current) observer.observe(container.current);
    else void load();

    return () => {
      active = false;
      observer?.disconnect();
      controller.abort();
      dispose();
    };
  }, [client, documentId, hasLocalFile, versionId]);

  const imageSrc = local?.url ?? objectUrl;
  const handleAnnotateImage =
    mediaAnnotation?.canAnnotate && imageSrc
      ? () => {
          setViewing(false);
          mediaAnnotation.openImageAnnotation({
            filename,
            src: imageSrc,
          });
        }
      : undefined;

  return (
    // Only as wide as the image, so an own Message can align it right.
    <div className="w-fit max-w-full" ref={container}>
      {failed ? (
        fallback
      ) : imageSrc ? (
        <div className="group/img relative w-fit max-w-[28rem]">
          <button
            aria-label={t(chatMessages.previewFile, { name: filename })}
            className="block w-fit max-w-[28rem] overflow-hidden rounded-xl transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setViewing(true)}
            type="button"
          >
            <img
              alt={filename}
              className="block h-auto max-h-[360px] max-w-full object-contain"
              decoding="async"
              {...(local ? chatImageSize(local) : {})}
              onError={() => setFailed(true)}
              src={imageSrc}
            />
          </button>
          {action}
          {handleAnnotateImage ? (
            <div className="absolute top-2 left-2 z-10 opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover/img:opacity-100 group-focus-within/img:opacity-100 [@media(hover:none)]:opacity-100">
              <Button
                aria-label={t(mediaAnnotationEntryMessages.annotateFile, {
                  name: filename,
                })}
                data-testid="message-image-hover-annotate"
                onClick={handleAnnotateImage}
                size="compact"
                tone="surface"
              >
                <Icon icon={PencilEdit02Icon} size={13} />
                <span>{t(mediaAnnotationEntryMessages.annotate)}</span>
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div
          aria-label={t(chatMessages.loadingFile, { name: filename })}
          className="flex h-40 w-80 max-w-full items-center justify-center rounded-xl bg-app-surface-soft text-sm text-app-muted"
          role="status"
        >
          {t(chatMessages.loadingImage)}
        </div>
      )}
      {viewing && imageSrc ? (
        <MessageImageViewer
          downloadState={downloadState}
          filename={filename}
          onAnnotate={handleAnnotateImage}
          onCancelDownload={onCancelDownload}
          onClose={() => setViewing(false)}
          onDownload={onDownload}
          src={imageSrc}
        />
      ) : null}
    </div>
  );
}

/** A Message image at full size over a dimmed screen. */
function MessageImageViewer({
  downloadState,
  filename,
  onAnnotate,
  onCancelDownload,
  onClose,
  onDownload,
  src,
}: {
  downloadState: FileDownloadState;
  filename: string;
  onAnnotate?: () => void;
  onCancelDownload?: () => void;
  onClose: () => void;
  onDownload?: () => void;
  src: string;
}) {
  const t = useT();
  return (
    <ModalDialog
      ariaLabel={t(chatMessages.imageViewer, { name: filename })}
      className="chat-image-viewer flex items-center justify-center p-10"
      closeOnBackdrop
      onClose={onClose}
    >
      <div className="pointer-events-none absolute inset-x-0 top-0">
        <FileDownloadProgressBar filename={filename} state={downloadState} />
      </div>
      <img
        alt={filename}
        className="block max-h-full max-w-full rounded-lg object-contain shadow-2xl"
        src={src}
      />
      <div className="absolute top-4 right-4 flex items-center gap-2">
        {downloadState.status === "error" ? (
          <span
            className="rounded-lg bg-card/95 px-2.5 py-1 text-xs font-medium text-destructive shadow-sm"
            role="alert"
          >
            {t(filePreviewMessages.downloadFailedShort)}
          </span>
        ) : downloadState.status === "done" ||
          downloadState.status === "preparing" ? (
          <span className="sr-only" role="status">
            {t(
              downloadState.status === "done"
                ? filePreviewMessages.downloaded
                : filePreviewMessages.preparingDownload,
            )}
          </span>
        ) : null}
        {onAnnotate ? (
          <Button
            aria-label={t(mediaAnnotationEntryMessages.annotateFile, {
              name: filename,
            })}
            data-testid="message-image-viewer-annotate"
            onClick={onAnnotate}
            size="compact"
            tone="subtle"
          >
            <Icon icon={PencilEdit02Icon} size={14} />
            <span>{t(mediaAnnotationEntryMessages.annotate)}</span>
          </Button>
        ) : null}
        {onDownload ? (
          <FileDownloadActionButton
            filename={filename}
            onCancel={onCancelDownload}
            onDownload={onDownload}
            state={downloadState}
            tone="subtle"
          />
        ) : null}
        <Button
          aria-label={t(commonMessages.close)}
          data-voice-close
          onClick={onClose}
          size="icon"
          title={t(commonMessages.close)}
          tone="subtle"
        >
          <Icon icon={Cancel01Icon} />
        </Button>
      </div>
    </ModalDialog>
  );
}
