import {
  AlertCircleIcon,
  Cancel01Icon,
  CropIcon,
  Delete02Icon,
  Film01Icon,
  Location01Icon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  loadImageElement,
  renderAnnotatedImageFile,
} from "./media-annotation-canvas";
import {
  MAX_VIDEO_FRAMES,
  buildAnnotatedFilename,
  createHistorySnapshot,
  createInitialImageAnnotationState,
  createInitialVideoAnnotationState,
  formatImageAnnotationsText,
  formatTimestamp,
  formatVideoAnnotationsText,
  getActiveFrame,
  getAnnotatedFrameCount,
  getTotalAnnotationCount,
  mediaAnnotationReducer,
  sortVideoFramesAscending,
} from "./media-annotation-model";
import { mediaAnnotationMessages as m } from "./media-annotation.messages";
import { MediaAnnotationStage } from "./media-annotation-stage";
import type {
  AnnotationSubmitPayload,
  AnnotationSubmitResult,
  CapturedFrameData,
  MediaAnnotationRequest,
} from "./media-annotation-types";
import {
  VideoFilmstrip,
  VideoMomentPicker,
} from "./media-annotation-video-strip";

export interface MediaAnnotationStudioProps {
  readonly onClose: () => void;
  readonly onSubmit: (
    payload: AnnotationSubmitPayload,
  ) => AnnotationSubmitResult;
  readonly request: MediaAnnotationRequest;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/iu.test(
    navigator.platform || navigator.userAgent,
  );
}

/**
 * Unified full-featured modal studio for image pin/box annotation and
 * multi-frame video timestamp annotation. Loaded lazily via `React.lazy()`.
 */
export function MediaAnnotationStudio({
  onClose,
  onSubmit,
  request,
}: MediaAnnotationStudioProps) {
  const t = useT();
  const [state, dispatch] = useReducer(
    mediaAnnotationReducer,
    request,
    (initialRequest) =>
      initialRequest.kind === "image"
        ? createInitialImageAnnotationState({ src: initialRequest.src })
        : createInitialVideoAnnotationState(initialRequest.initialFrame),
  );
  const [pickingMoment, setPickingMoment] = useState(
    request.kind === "video" && !request.initialFrame && !request.initialError,
  );
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(() => {
    if (
      request.kind === "video" &&
      request.initialError === "cors_restricted"
    ) {
      return t(m.videoCorsRestricted);
    }
    if (request.kind === "video" && request.initialError === "capture_failed") {
      return t(m.videoCaptureFailed);
    }
    return null;
  });

  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const activeFrame = getActiveFrame(state);
  const activeAnnotations = activeFrame?.annotations ?? [];
  const totalAnnotations = getTotalAnnotationCount(state);
  const annotatedFrameCount = getAnnotatedFrameCount(state);
  const canUndo = state.past.length > 0;
  const canSubmit = totalAnnotations > 0 && !submitting && !pickingMoment;

  const isMac = isMacPlatform();
  const undoShortcut = isMac ? "⌘Z" : "Ctrl+Z";
  const submitShortcut = isMac ? "⌘↵" : "Ctrl+↵";

  const handleRequestClose = useCallback(() => {
    const current = stateRef.current;
    if (current.editingId !== null) {
      dispatch({ type: "close_editor" });
      return;
    }
    if (pickingMoment && current.frames.length > 0) {
      setPickingMoment(false);
      return;
    }
    if (getTotalAnnotationCount(current) > 0 && !confirmingDiscard) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }, [confirmingDiscard, onClose, pickingMoment]);

  const handleSubmit = useCallback(
    async (pendingNote?: { readonly id: string; readonly note: string }) => {
      const baseState = stateRef.current;
      const current = pendingNote
        ? {
            ...baseState,
            frames: baseState.frames.map((frame) =>
              frame.id === baseState.activeFrameId
                ? {
                    ...frame,
                    annotations: frame.annotations.map((item) =>
                      item.id === pendingNote.id
                        ? { ...item, note: pendingNote.note }
                        : item,
                    ),
                  }
                : frame,
            ),
          }
        : baseState;
      if (getTotalAnnotationCount(current) === 0) return;

      setSubmitting(true);
      setErrorMessage(null);
      setConfirmingDiscard(false);

      try {
        if (request.kind === "image") {
          const frame = getActiveFrame(current);
          if (!frame) {
            setErrorMessage(t(m.exportFailed));
            return;
          }
          const img = await loadImageElement(request.src);
          const exported = await renderAnnotatedImageFile({
            annotations: frame.annotations,
            filename: buildAnnotatedFilename(request.filename),
            naturalHeight: img.naturalHeight || frame.naturalHeight,
            naturalWidth: img.naturalWidth || frame.naturalWidth,
            source: img,
          });
          if (!exported.ok) {
            setErrorMessage(
              t(
                exported.reason === "cors_restricted"
                  ? m.imageCorsRestricted
                  : m.exportFailed,
              ),
            );
            return;
          }
          const text = formatImageAnnotationsText({
            annotations: frame.annotations,
            emptyNoteFallback: t(m.emptyNoteFallback),
            header: t(m.imageSummaryHeader),
          });
          const result = onSubmit({
            files: [exported.file],
            replaceAttachmentClientId: request.replaceAttachmentClientId,
            text,
          });
          if (!result.ok) {
            setErrorMessage(
              result.error === "attachment_limit"
                ? t(m.attachmentLimitReached, { limit: MAX_VIDEO_FRAMES })
                : t(m.composerUnavailable),
            );
          }
          return;
        }

        const annotatedFrames = sortVideoFramesAscending(current.frames).filter(
          (frame) => frame.annotations.length > 0,
        );
        const files: File[] = [];
        for (const frame of annotatedFrames) {
          const img = await loadImageElement(frame.dataUrl);
          const stamp = formatTimestamp(frame.timestampSec);
          const exported = await renderAnnotatedImageFile({
            annotations: frame.annotations,
            filename: buildAnnotatedFilename(
              request.filename,
              frame.timestampSec,
            ),
            naturalHeight: img.naturalHeight || frame.naturalHeight,
            naturalWidth: img.naturalWidth || frame.naturalWidth,
            source: img,
            timestampLabel: stamp,
          });
          if (!exported.ok) {
            setErrorMessage(
              t(
                exported.reason === "cors_restricted"
                  ? m.videoCorsRestricted
                  : m.exportFailed,
              ),
            );
            return;
          }
          files.push(exported.file);
        }

        const text = formatVideoAnnotationsText({
          emptyNoteFallback: t(m.emptyNoteFallback),
          frames: annotatedFrames,
        });
        const result = onSubmit({ files, text });
        if (!result.ok) {
          setErrorMessage(
            result.error === "attachment_limit"
              ? t(m.attachmentLimitReached, { limit: MAX_VIDEO_FRAMES })
              : t(m.composerUnavailable),
          );
        }
      } catch {
        setErrorMessage(
          t(
            request.kind === "video" ? m.videoCaptureFailed : m.imageLoadFailed,
          ),
        );
      } finally {
        setSubmitting(false);
      }
    },
    [onSubmit, request, t],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const inEditableField =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (getTotalAnnotationCount(stateRef.current) > 0 && !pickingMoment) {
          event.preventDefault();
          void handleSubmit();
        }
        return;
      }

      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === "z" &&
        !inEditableField
      ) {
        if (stateRef.current.past.length > 0) {
          event.preventDefault();
          setConfirmingDiscard(false);
          dispatch({ type: "undo" });
        }
        return;
      }

      if (
        !inEditableField &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        if (event.key === "1") {
          event.preventDefault();
          dispatch({ type: "set_tool", tool: "pin" });
        } else if (event.key === "2") {
          event.preventDefault();
          dispatch({ type: "set_tool", tool: "box" });
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleSubmit, pickingMoment]);

  const handleAddCapturedVideoFrame = useCallback(
    (frame: CapturedFrameData) => {
      setErrorMessage(null);
      setConfirmingDiscard(false);
      dispatch({ type: "add_video_frame", frame });
      setPickingMoment(false);
    },
    [],
  );

  const handleVideoCaptureError = useCallback(
    (reason: "cors_restricted" | "capture_failed") => {
      setErrorMessage(
        t(
          reason === "cors_restricted"
            ? m.videoCorsRestricted
            : m.videoCaptureFailed,
        ),
      );
    },
    [t],
  );

  const activeTimestampLabel =
    request.kind === "video" && activeFrame
      ? formatTimestamp(activeFrame.timestampSec)
      : undefined;

  const dialogAriaLabel =
    request.kind === "image"
      ? t(m.dialogAriaImage, { name: request.filename })
      : t(m.dialogAriaVideo, { name: request.filename });

  return (
    <ModalDialog
      ariaLabel={dialogAriaLabel}
      className="m-auto flex h-[min(100dvh-24px,840px)] w-[min(100vw-24px,1120px)] max-w-none flex-col overflow-hidden rounded-2xl border border-app-border bg-app-surface text-app-ink shadow-xl"
      closeOnBackdrop={false}
      onCancel={handleRequestClose}
      onClose={handleRequestClose}
    >
      {/* Top Toolbar */}
      <header
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-surface px-3 py-2.5 sm:px-4"
        data-testid="media-annotation-header"
      >
        <div className="flex min-w-0 items-center gap-2">
          {request.kind === "video" ? (
            <span
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-1 font-mono text-xs font-semibold tabular-nums text-app-ink"
              data-testid="media-annotation-header-timestamp"
            >
              <Icon
                className="text-app-voice-end"
                icon={Film01Icon}
                size={14}
              />
              <span>
                {activeTimestampLabel ??
                  formatTimestamp(request.initialTimestampSec)}
              </span>
            </span>
          ) : null}
          <span className="max-w-[10rem] truncate text-sm font-semibold text-app-ink sm:max-w-[16rem]">
            {request.filename}
          </span>
          {totalAnnotations > 0 ? (
            <span
              className="hidden rounded-full bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-app-muted sm:inline-flex"
              data-testid="media-annotation-count"
            >
              {request.kind === "video"
                ? t(m.videoSummaryCount, {
                    annotations: totalAnnotations,
                    frames: annotatedFrameCount,
                  })
                : t(m.annotationCount, { count: totalAnnotations })}
            </span>
          ) : null}
        </div>

        {/* Restrained Pin / Box Tool Switcher */}
        <div
          aria-label={t(m.toolGroupAria)}
          className="inline-flex items-center gap-1 rounded-lg border border-app-border bg-app-surface-soft p-0.5"
          role="group"
        >
          <button
            aria-pressed={state.tool === "pin"}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              state.tool === "pin"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="media-annotation-tool-pin"
            disabled={pickingMoment}
            onClick={() => dispatch({ type: "set_tool", tool: "pin" })}
            title={t(m.toolPinHint)}
            type="button"
          >
            <Icon icon={Location01Icon} size={14} />
            <span>{t(m.toolPin)}</span>
          </button>
          <button
            aria-pressed={state.tool === "box"}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              state.tool === "box"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="media-annotation-tool-box"
            disabled={pickingMoment}
            onClick={() => dispatch({ type: "set_tool", tool: "box" })}
            title={t(m.toolBoxHint)}
            type="button"
          >
            <Icon icon={CropIcon} size={14} />
            <span>{t(m.toolBox)}</span>
          </button>
        </div>

        {/* Actions: Undo, Clear, Put in Composer, Close */}
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            aria-label={t(m.undoShortcut, { shortcut: undoShortcut })}
            data-testid="media-annotation-undo"
            disabled={!canUndo || submitting}
            onClick={() => {
              setConfirmingDiscard(false);
              dispatch({ type: "undo" });
            }}
            size="compact"
            title={t(m.undoShortcut, { shortcut: undoShortcut })}
            tone="ghost"
          >
            <Icon icon={Undo02Icon} size={14} />
            <span className="hidden sm:inline">{t(m.undo)}</span>
          </Button>
          <Button
            aria-label={t(m.clearAllAria)}
            data-testid="media-annotation-clear"
            data-voice-risk="never"
            disabled={
              activeAnnotations.length === 0 || submitting || pickingMoment
            }
            onClick={() => {
              setConfirmingDiscard(false);
              dispatch({ type: "clear_active_frame" });
            }}
            size="compact"
            tone="ghost"
          >
            <Icon icon={Delete02Icon} size={14} />
            <span className="hidden sm:inline">{t(m.clearAll)}</span>
          </Button>
          <Button
            data-testid="media-annotation-submit"
            disabled={!canSubmit}
            loading={submitting}
            onClick={() => void handleSubmit()}
            size="compact"
            title={t(m.putInComposerHint, { shortcut: submitShortcut })}
            tone="primary"
          >
            <span>{submitting ? t(m.exporting) : t(m.putInComposer)}</span>
            <kbd className="hidden rounded bg-primary-foreground/15 px-1 py-0.5 font-mono text-[10px] leading-none sm:inline-block">
              {submitShortcut}
            </kbd>
          </Button>
          <Button
            aria-label={t(commonMessages.close)}
            data-testid="media-annotation-close"
            data-voice-close
            onClick={handleRequestClose}
            size="compactIcon"
            title={t(commonMessages.close)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={16} />
          </Button>
        </div>
      </header>

      {/* Inline Discard Confirmation Strip */}
      {confirmingDiscard ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-surface-soft px-4 py-2 text-xs"
          data-testid="media-annotation-discard-guard"
          role="status"
        >
          <div className="flex flex-wrap items-center gap-2 text-app-ink">
            <span className="font-medium">
              {t(m.discardPrompt, { count: totalAnnotations })}
            </span>
            <span className="text-app-muted">{t(m.discardEscHint)}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              onClick={() => setConfirmingDiscard(false)}
              size="compact"
              tone="ghost"
            >
              {t(m.keepEditing)}
            </Button>
            <Button
              data-testid="media-annotation-discard-confirm"
              data-voice-risk="never"
              onClick={onClose}
              size="compact"
              tone="danger"
            >
              {t(m.discardConfirm)}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Inline Graceful Error Strip (e.g. CORS-restricted remote video) */}
      {errorMessage ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-app-danger-border bg-app-status-danger-surface px-4 py-2 text-xs text-app-danger"
          data-testid="media-annotation-error"
          role="alert"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon className="shrink-0" icon={AlertCircleIcon} size={15} />
            <span className="min-w-0">{errorMessage}</span>
          </div>
          <Button
            aria-label={t(commonMessages.close)}
            data-voice-close
            onClick={() => setErrorMessage(null)}
            size="compactIcon"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      ) : null}

      {/* Main Content Area: Stage or Video Moment Picker */}
      {request.kind === "video" && pickingMoment ? (
        <VideoMomentPicker
          canReturnToAnnotate={state.frames.length > 0}
          durationSec={request.durationSec}
          filename={request.filename}
          initialTimestampSec={
            activeFrame?.timestampSec ?? request.initialTimestampSec
          }
          onBack={() => setPickingMoment(false)}
          onCaptureError={handleVideoCaptureError}
          onCaptureFrame={handleAddCapturedVideoFrame}
          videoUrl={request.videoUrl}
        />
      ) : activeFrame ? (
        <MediaAnnotationStage
          annotations={activeFrame.annotations}
          editingId={state.editingId}
          filename={request.filename}
          imageSrc={activeFrame.dataUrl}
          naturalHeight={activeFrame.naturalHeight}
          naturalWidth={activeFrame.naturalWidth}
          onAddBox={(rect) => {
            setConfirmingDiscard(false);
            dispatch({ type: "add_box", rect });
          }}
          onAddPin={(x, y) => {
            setConfirmingDiscard(false);
            dispatch({ type: "add_pin", x, y });
          }}
          onCaptureHistorySnapshot={() =>
            createHistorySnapshot(stateRef.current)
          }
          onCloseEditor={() => dispatch({ type: "close_editor" })}
          onCommitDragHistory={(snapshot) => {
            setConfirmingDiscard(false);
            dispatch({ type: "push_history_snapshot", snapshot });
          }}
          onDeleteAnnotation={(id) => {
            setConfirmingDiscard(false);
            dispatch({ type: "delete_annotation", id });
          }}
          onImageError={() => setErrorMessage(t(m.imageLoadFailed))}
          onImageLoaded={(width, height) => {
            if (
              activeFrame.naturalWidth !== width ||
              activeFrame.naturalHeight !== height
            ) {
              dispatch({
                type: "set_image_dimensions",
                naturalWidth: width,
                naturalHeight: height,
              });
            }
          }}
          onMovePin={(id, x, y) =>
            dispatch({ type: "move_pin", id, x, y, recordHistory: false })
          }
          onSelectAnnotation={(id, openEditor) =>
            dispatch({ type: "select_annotation", id, openEditor })
          }
          onSubmitShortcut={(pendingNote) => {
            void handleSubmit(pendingNote);
          }}
          onUpdateBox={(id, rect) =>
            dispatch({ type: "update_box", id, rect, recordHistory: false })
          }
          onUpdateNote={(id, note) => {
            setConfirmingDiscard(false);
            dispatch({ type: "update_note", id, note });
          }}
          selectedId={state.selectedId}
          timestampLabel={activeTimestampLabel}
          tool={state.tool}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-app-canvas p-6 text-center">
          <p className="max-w-md text-sm text-app-muted">
            {errorMessage ??
              t(
                request.kind === "video" ? m.loadingVideoFrame : m.loadingImage,
              )}
          </p>
          <Button
            data-voice-close
            onClick={onClose}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.close)}
          </Button>
        </div>
      )}

      {/* Bottom Video Filmstrip */}
      {request.kind === "video" && state.frames.length > 0 ? (
        <VideoFilmstrip
          activeFrameId={state.activeFrameId}
          frames={state.frames}
          onAddMoment={() => {
            setConfirmingDiscard(false);
            setPickingMoment(true);
          }}
          onDeleteFrame={(frameId) => {
            setConfirmingDiscard(false);
            const remainingCount = state.frames.length - 1;
            dispatch({ type: "delete_video_frame", frameId });
            if (remainingCount === 0) {
              setPickingMoment(true);
            }
          }}
          onSelectFrame={(frameId) => {
            setPickingMoment(false);
            dispatch({ type: "select_video_frame", frameId });
          }}
          pickingMoment={pickingMoment}
        />
      ) : null}
    </ModalDialog>
  );
}
