import {
  AlertCircleIcon,
  Cancel01Icon,
  CpuIcon,
  CropIcon,
  Delete02Icon,
  EyeIcon,
  Film01Icon,
  Grid2X2Icon,
  Location01Icon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import {
  loadImageElement,
  renderAnnotatedImageFile,
} from "./media-annotation-canvas";
import { ANNOTATION_MARKER_FILL } from "./media-annotation-geometry";
import {
  resolveLocalModelsSettingsHref,
  resolveTenantIdFromLocation,
  runStudioLocalOcr,
  type StudioLocalAsrResult,
  type StudioLocalOcrInput,
  type StudioLocalOcrResult,
  type TranscribeVideoLocallyInput,
} from "./media-annotation-local-ai";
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
  getCalloutAnnotationCount,
  getRedactionCount,
  getTotalAnnotationCount,
  isRectFullyCoveredByRedactions,
  mediaAnnotationReducer,
  resolveFrameTimestampLabels,
  sortVideoFramesAscending,
  type MediaAnnotationState,
  type NormalizedBoxRect,
} from "./media-annotation-model";
import { mediaAnnotationMessages as m } from "./media-annotation.messages";
import { MediaAnnotationStage } from "./media-annotation-stage";
import type {
  AnnotationSubmitPayload,
  AnnotationSubmitResult,
  BoxAnnotation,
  CapturedFrameData,
  MediaAnnotationRequest,
  RedactAnnotation,
} from "./media-annotation-types";
import {
  VideoFilmstrip,
  VideoMomentPicker,
} from "./media-annotation-video-strip";

function useIsMobileAnnotationViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(max-width: 639.98px)").matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const media = window.matchMedia("(max-width: 639.98px)");
    const sync = () => setIsMobile(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  return isMobile;
}

export interface MediaAnnotationStudioProps {
  readonly computerId?: string;
  readonly localAsrRunner?: (
    input: TranscribeVideoLocallyInput,
  ) => Promise<StudioLocalAsrResult>;
  readonly localOcrRunner?: (
    input: StudioLocalOcrInput,
  ) => Promise<StudioLocalOcrResult>;
  readonly onClose: (sessionId: number) => void;
  readonly onSubmit: (
    sessionId: number,
    payload: AnnotationSubmitPayload,
  ) => AnnotationSubmitResult;
  readonly request: MediaAnnotationRequest;
  readonly sessionId: number;
  readonly tenantId?: string;
}

interface OcrBannerState {
  readonly kind: "done" | "notice" | "scanning";
  readonly showLocalModelsLink?: boolean;
  readonly text: string;
}

interface EditingNoteDraft {
  readonly id: string;
  readonly note: string;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/iu.test(
    navigator.platform || navigator.userAgent,
  );
}

function isSidebarTabShortcut(event: KeyboardEvent): boolean {
  const mod = event.metaKey || event.ctrlKey;
  if (!mod) return false;
  // Match TaskSidebar's exact predicates in task-sidebar.tsx (without extra
  // !shiftKey / !altKey exclusions so combinations like Ctrl+Alt+Shift+Right or
  // Ctrl+Alt+Shift+T cannot leak through while the annotation modal is open).
  if (
    event.altKey &&
    (event.key === "ArrowLeft" || event.key === "ArrowRight")
  ) {
    return true;
  }
  return event.shiftKey && event.key.toLowerCase() === "t";
}

/**
 * Unified full-featured modal studio for image pin/box annotation and
 * multi-frame video timestamp annotation. Loaded lazily via `React.lazy()`.
 */
export function MediaAnnotationStudio({
  computerId,
  localAsrRunner,
  localOcrRunner = runStudioLocalOcr,
  onClose,
  onSubmit,
  request,
  sessionId,
  tenantId: tenantIdProp,
}: MediaAnnotationStudioProps) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const resolvedTenantId = useMemo(
    () =>
      (typeof tenantIdProp === "string" ? tenantIdProp.trim() : "") ||
      resolveTenantIdFromLocation(),
    [tenantIdProp],
  );
  const localModelsHref = useMemo(
    () => resolveLocalModelsSettingsHref(resolvedTenantId),
    [resolvedTenantId],
  );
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
  const [editingDraft, setEditingDraft] = useState<EditingNoteDraft | null>(
    null,
  );
  const [ocrBusyBoxId, setOcrBusyBoxId] = useState<string | null>(null);
  const [ocrBanner, setOcrBanner] = useState<OcrBannerState | null>(null);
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
  const editingDraftRef = useRef<EditingNoteDraft | null>(null);
  const submittingRef = useRef(false);
  const exportGenerationRef = useRef(0);
  const ocrGenerationRef = useRef(0);
  const ocrAbortRef = useRef<AbortController | null>(null);
  const ocrTargetBoxIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const imeEscapeGuardRef = useRef(false);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    editingDraftRef.current = editingDraft;
  }, [editingDraft]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportGenerationRef.current += 1;
      ocrGenerationRef.current += 1;
      ocrAbortRef.current?.abort();
      ocrAbortRef.current = null;
      ocrTargetBoxIdRef.current = null;
      submittingRef.current = false;
    };
  }, []);

  const showVideoPicker =
    request.kind === "video" &&
    !errorMessage &&
    (pickingMoment || state.frames.length === 0);

  const activeFrame = getActiveFrame(state);
  const activeAnnotations = activeFrame?.annotations ?? [];
  const totalAnnotations = getTotalAnnotationCount(state);
  const totalCallouts = getCalloutAnnotationCount(state);
  const totalRedactions = getRedactionCount(state);
  const annotatedFrameCount = getAnnotatedFrameCount(state);
  const canUndo = state.past.length > 0;
  const canSubmit = totalAnnotations > 0 && !submitting && !showVideoPicker;

  const frameTimestampLabels = useMemo(
    () => resolveFrameTimestampLabels(state.frames),
    [state.frames],
  );

  const activeEditingItem = state.editingId
    ? (activeAnnotations.find((item) => item.id === state.editingId) ?? null)
    : null;
  const currentNoteDraft =
    activeEditingItem === null
      ? ""
      : editingDraft && editingDraft.id === activeEditingItem.id
        ? editingDraft.note
        : activeEditingItem.note;

  const isMac = isMacPlatform();
  const undoShortcut = isMac ? "⌘Z" : "Ctrl+Z";
  const submitShortcut = isMac ? "⌘↵" : "Ctrl+↵";

  const clearEditingDraft = useCallback(() => {
    editingDraftRef.current = null;
    setEditingDraft(null);
  }, []);

  const cancelPendingOcr = useCallback(() => {
    ocrGenerationRef.current += 1;
    ocrAbortRef.current?.abort();
    ocrAbortRef.current = null;
    ocrTargetBoxIdRef.current = null;
    setOcrBusyBoxId(null);
    setOcrBanner((current) => (current?.kind === "scanning" ? null : current));
  }, []);

  /**
   * Synchronously commits any in-progress inline note text before submitting,
   * switching frames, adding a moment, selecting another marker, or placing a
   * new pin/box so users never lose unconfirmed typing, and invalidates any
   * in-flight OCR request so late results cannot overwrite committed notes.
   */
  const flushEditingDraft = useCallback((): MediaAnnotationState => {
    cancelPendingOcr();
    const current = stateRef.current;
    const draft = editingDraftRef.current;
    if (!current.editingId) {
      clearEditingDraft();
      return current;
    }

    const active = getActiveFrame(current);
    const existing = active?.annotations.find(
      (item) => item.id === current.editingId,
    );
    let nextState = current;
    if (
      existing &&
      draft &&
      draft.id === existing.id &&
      draft.note !== existing.note
    ) {
      setConfirmingDiscard(false);
      dispatch({ type: "update_note", id: existing.id, note: draft.note });
      nextState = mediaAnnotationReducer(nextState, {
        type: "update_note",
        id: existing.id,
        note: draft.note,
      });
    }
    dispatch({ type: "close_editor" });
    nextState = mediaAnnotationReducer(nextState, { type: "close_editor" });
    stateRef.current = nextState;
    clearEditingDraft();
    return nextState;
  }, [cancelPendingOcr, clearEditingDraft]);

  const runOcrForBox = useCallback(
    async (
      boxId: string,
      rect: NormalizedBoxRect,
      options: { readonly expectEditorOpen: boolean },
    ) => {
      if (submittingRef.current || !mountedRef.current) return;
      const frame = getActiveFrame(stateRef.current);
      if (!frame) return;

      const activeRedactions = frame.annotations
        .filter((item): item is RedactAnnotation => item.kind === "redact")
        .map(({ height, width, x, y }) => ({ height, width, x, y }));
      if (
        activeRedactions.length > 0 &&
        isRectFullyCoveredByRedactions(rect, activeRedactions)
      ) {
        cancelPendingOcr();
        setOcrBanner({ kind: "notice", text: t(m.ocrRedactedNotice) });
        return;
      }

      const startFrameId = frame.id;
      const generation = ocrGenerationRef.current + 1;
      ocrGenerationRef.current = generation;
      ocrAbortRef.current?.abort();
      const controller = new AbortController();
      ocrAbortRef.current = controller;
      ocrTargetBoxIdRef.current = boxId;

      setOcrBusyBoxId(boxId);
      setOcrBanner({ kind: "scanning", text: t(m.ocrScanning) });

      const isStale = () =>
        !mountedRef.current ||
        ocrGenerationRef.current !== generation ||
        controller.signal.aborted;

      try {
        const img = await loadImageElement(frame.dataUrl);
        if (isStale()) return;

        const result = await localOcrRunner({
          client: runtime?.client ?? null,
          computerId,
          naturalHeight: img.naturalHeight || frame.naturalHeight || 1,
          naturalWidth: img.naturalWidth || frame.naturalWidth || 1,
          rect,
          redactions: activeRedactions,
          signal: controller.signal,
          source: img,
          tenantId: resolvedTenantId,
        });
        if (isStale()) return;

        if (ocrAbortRef.current === controller) {
          ocrAbortRef.current = null;
          ocrTargetBoxIdRef.current = null;
        }
        setOcrBusyBoxId(null);

        if (!result || typeof result !== "object") {
          setOcrBanner({ kind: "notice", text: t(m.ocrFailed) });
          return;
        }

        if (!result.ok) {
          if (result.reason === "aborted") {
            setOcrBanner(null);
            return;
          }
          const showLink =
            result.reason === "model_unavailable" && Boolean(localModelsHref);
          setOcrBanner({
            kind: "notice",
            showLocalModelsLink: showLink,
            text: t(
              result.reason === "model_unavailable"
                ? m.ocrModelUnavailable
                : result.reason === "computer_offline"
                  ? m.ocrComputerOffline
                  : result.reason === "cors_restricted"
                    ? m.ocrCorsRestricted
                    : result.reason === "redacted"
                      ? m.ocrRedactedNotice
                      : result.reason === "update_required"
                        ? m.ocrUpdateRequired
                        : m.ocrFailed,
            ),
          });
          return;
        }

        const recognized =
          typeof result.text === "string" ? result.text.trim() : "";
        if (!recognized) {
          setOcrBanner({ kind: "notice", text: t(m.ocrEmptyNotice) });
          return;
        }

        // Verify the target box still exists on the same frame and the editor
        // session has not been committed, closed, or switched away.
        const latestState = stateRef.current;
        const latestFrame = getActiveFrame(latestState);
        const editorMatches = options.expectEditorOpen
          ? latestState.editingId === boxId
          : latestState.editingId === null;
        if (
          !latestFrame ||
          latestFrame.id !== startFrameId ||
          latestState.selectedId !== boxId ||
          !editorMatches ||
          !latestFrame.annotations.some((item) => item.id === boxId)
        ) {
          setOcrBanner(null);
          return;
        }

        const clipped = recognized.slice(0, 1000);
        dispatch({
          fromOcr: true,
          id: boxId,
          note: clipped,
          type: "update_note",
        });
        if (!options.expectEditorOpen) {
          dispatch({ id: boxId, openEditor: true, type: "select_annotation" });
        }
        const draft = { id: boxId, note: clipped };
        editingDraftRef.current = draft;
        setEditingDraft(draft);
        const safeLatencyMs =
          typeof result.latencyMs === "number" &&
          Number.isFinite(result.latencyMs)
            ? Math.max(0, Math.round(result.latencyMs))
            : 0;
        setOcrBanner({
          kind: "done",
          text: t(m.ocrDoneSummary, { ms: safeLatencyMs }),
        });
      } catch {
        if (isStale()) return;
        if (ocrAbortRef.current === controller) {
          ocrAbortRef.current = null;
          ocrTargetBoxIdRef.current = null;
        }
        setOcrBusyBoxId(null);
        setOcrBanner({ kind: "notice", text: t(m.ocrFailed) });
      }
    },
    [
      cancelPendingOcr,
      computerId,
      localModelsHref,
      localOcrRunner,
      resolvedTenantId,
      runtime?.client,
      t,
    ],
  );

  const invalidateAndClose = useCallback(() => {
    exportGenerationRef.current += 1;
    cancelPendingOcr();
    submittingRef.current = false;
    clearEditingDraft();
    setSubmitting(false);
    onClose(sessionId);
  }, [cancelPendingOcr, clearEditingDraft, onClose, sessionId]);

  const markImeEscapeGuard = useCallback(() => {
    imeEscapeGuardRef.current = true;
    queueMicrotask(() => {
      imeEscapeGuardRef.current = false;
    });
  }, []);

  const handleRequestClose = useCallback(() => {
    if (imeEscapeGuardRef.current) {
      imeEscapeGuardRef.current = false;
      return;
    }
    const current = stateRef.current;
    if (current.editingId !== null && !submittingRef.current) {
      cancelPendingOcr();
      clearEditingDraft();
      dispatch({ type: "close_editor" });
      return;
    }
    if (pickingMoment && current.frames.length > 0 && !submittingRef.current) {
      setPickingMoment(false);
      return;
    }
    if (getTotalAnnotationCount(current) > 0 && !confirmingDiscard) {
      setConfirmingDiscard(true);
      return;
    }
    invalidateAndClose();
  }, [
    cancelPendingOcr,
    clearEditingDraft,
    confirmingDiscard,
    invalidateAndClose,
    pickingMoment,
  ]);

  const handleSubmit = useCallback(async () => {
    if (submittingRef.current || !mountedRef.current) return;
    cancelPendingOcr();
    const current = flushEditingDraft();
    if (getTotalAnnotationCount(current) === 0) return;

    const generation = exportGenerationRef.current + 1;
    exportGenerationRef.current = generation;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage(null);
    setConfirmingDiscard(false);

    const isStale = () =>
      !mountedRef.current || exportGenerationRef.current !== generation;

    try {
      if (request.kind === "image") {
        const frame = getActiveFrame(current);
        if (!frame) {
          if (!isStale()) setErrorMessage(t(m.exportFailed));
          return;
        }
        const img = await loadImageElement(request.src);
        if (isStale()) return;
        const exported = await renderAnnotatedImageFile({
          annotations: frame.annotations,
          filename: buildAnnotatedFilename(request.filename),
          naturalHeight: img.naturalHeight || frame.naturalHeight,
          naturalWidth: img.naturalWidth || frame.naturalWidth,
          source: img,
        });
        if (isStale()) return;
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
        if (isStale()) return;
        const result = onSubmit(sessionId, {
          files: [exported.file],
          replaceAttachmentClientId: request.replaceAttachmentClientId,
          text,
        });
        if (isStale()) return;
        if (!result.ok && result.error !== "stale_session") {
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
      // Compute timestamp precision from all session frames (matching preview,
      // header, and filmstrip) so PNG badges, filenames, and checklist text
      // stay 100% identical even when a same-second frame has no annotations.
      const exportLabels = resolveFrameTimestampLabels(current.frames);
      const files: File[] = [];
      for (const frame of annotatedFrames) {
        const img = await loadImageElement(frame.dataUrl);
        if (isStale()) return;
        const stamp =
          exportLabels.get(frame.id) ?? formatTimestamp(frame.timestampSec);
        const exported = await renderAnnotatedImageFile({
          annotations: frame.annotations,
          filename: buildAnnotatedFilename(request.filename, stamp),
          naturalHeight: img.naturalHeight || frame.naturalHeight,
          naturalWidth: img.naturalWidth || frame.naturalWidth,
          source: img,
          timestampLabel: stamp,
        });
        if (isStale()) return;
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
        timestampLabels: exportLabels,
      });
      if (isStale()) return;
      const result = onSubmit(sessionId, { files, text });
      if (isStale()) return;
      if (!result.ok && result.error !== "stale_session") {
        setErrorMessage(
          result.error === "attachment_limit"
            ? t(m.attachmentLimitReached, { limit: MAX_VIDEO_FRAMES })
            : t(m.composerUnavailable),
        );
      }
    } catch {
      if (!isStale()) {
        setErrorMessage(
          t(
            request.kind === "video" ? m.videoCaptureFailed : m.imageLoadFailed,
          ),
        );
      }
    } finally {
      if (exportGenerationRef.current === generation) {
        submittingRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  }, [cancelPendingOcr, flushEditingDraft, onSubmit, request, sessionId, t]);

  const handleUndo = useCallback(() => {
    if (submittingRef.current || stateRef.current.past.length === 0) return;
    setConfirmingDiscard(false);
    clearEditingDraft();
    cancelPendingOcr();
    dispatch({ type: "undo" });
  }, [cancelPendingOcr, clearEditingDraft]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event)) {
        if (event.key === "Escape") {
          markImeEscapeGuard();
        }
        return;
      }

      // Prevent TaskSidebar shortcuts (Cmd/Ctrl+Alt+Arrow, Cmd/Ctrl+Shift+T)
      // from switching tabs underneath an open annotation modal.
      if (isSidebarTabShortcut(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }

      if (submittingRef.current) {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      const target = event.target;
      const inEditableField =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (getTotalAnnotationCount(stateRef.current) > 0 && !showVideoPicker) {
          event.preventDefault();
          event.stopPropagation();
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
          handleUndo();
        }
        return;
      }

      if (
        !inEditableField &&
        !showVideoPicker &&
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
        } else if (event.key === "3") {
          event.preventDefault();
          dispatch({ type: "set_tool", tool: "redact" });
        } else if (event.key === "4") {
          event.preventDefault();
          dispatch({ type: "set_tool", tool: "ocr" });
        }
      }
    };

    // Capture phase ensures modal shortcuts intercept before outer window
    // bubble-phase listeners such as TaskSidebar's tab switcher.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [handleSubmit, handleUndo, markImeEscapeGuard, showVideoPicker]);

  const handleChangeNoteDraft = useCallback(
    (id: string, note: string) => {
      if (ocrAbortRef.current || ocrTargetBoxIdRef.current !== null) {
        cancelPendingOcr();
      }
      const next = { id, note };
      editingDraftRef.current = next;
      setEditingDraft(next);
    },
    [cancelPendingOcr],
  );

  const handleAddCapturedVideoFrame = useCallback(
    (frame: CapturedFrameData) => {
      if (submittingRef.current) return;
      cancelPendingOcr();
      setErrorMessage(null);
      setConfirmingDiscard(false);
      clearEditingDraft();
      dispatch({ type: "add_video_frame", frame });
      setPickingMoment(false);
    },
    [cancelPendingOcr, clearEditingDraft],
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
      ? (frameTimestampLabels.get(activeFrame.id) ??
        formatTimestamp(activeFrame.timestampSec))
      : undefined;

  const dialogAriaLabel =
    request.kind === "image"
      ? t(m.dialogAriaImage, { name: request.filename })
      : t(m.dialogAriaVideo, { name: request.filename });

  const isMobileViewport = useIsMobileAnnotationViewport();

  const clearActionButton = (
    <Button
      aria-label={t(m.clearAllAria)}
      data-testid="media-annotation-clear"
      data-voice-risk="never"
      disabled={activeAnnotations.length === 0 || submitting || showVideoPicker}
      onClick={() => {
        if (submittingRef.current) return;
        cancelPendingOcr();
        setConfirmingDiscard(false);
        clearEditingDraft();
        dispatch({ type: "clear_active_frame" });
      }}
      size="compact"
      tone="ghost"
    >
      <Icon icon={Delete02Icon} size={14} />
      <span className="hidden sm:inline">{t(m.clearAll)}</span>
    </Button>
  );

  const undoActionButton = (
    <Button
      aria-label={t(m.undoShortcut, { shortcut: undoShortcut })}
      data-testid="media-annotation-undo"
      disabled={!canUndo || submitting}
      onClick={handleUndo}
      size="compact"
      title={t(m.undoShortcut, { shortcut: undoShortcut })}
      tone="ghost"
    >
      <Icon icon={Undo02Icon} size={14} />
      <span className="hidden sm:inline">{t(m.undo)}</span>
    </Button>
  );

  const submitActionButton = (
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
  );

  const closeActionButton = (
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
  );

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
        className="flex shrink-0 flex-col gap-2 border-b border-app-border bg-app-surface px-3 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4"
        data-testid="media-annotation-header"
      >
        <div className="flex min-w-0 items-center justify-between gap-2 sm:justify-start">
          <div className="flex min-w-0 items-center gap-2">
            {request.kind === "video" ? (
              <span
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-1 font-mono text-xs font-semibold tabular-nums text-app-ink"
                data-testid="media-annotation-header-timestamp"
              >
                <span style={{ color: ANNOTATION_MARKER_FILL }}>
                  <Icon icon={Film01Icon} size={14} />
                </span>
                <span>
                  {activeTimestampLabel ??
                    formatTimestamp(request.initialTimestampSec)}
                </span>
              </span>
            ) : null}
            <span className="max-w-[14rem] truncate text-sm font-semibold text-app-ink sm:max-w-[16rem]">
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
                  : totalRedactions > 0 && totalCallouts > 0
                    ? t(m.annotationAndMaskCount, {
                        annotations: totalCallouts,
                        masks: totalRedactions,
                      })
                    : totalRedactions > 0
                      ? t(m.redactionCount, { count: totalRedactions })
                      : t(m.annotationCount, { count: totalCallouts })}
              </span>
            ) : null}
          </div>
          {isMobileViewport ? closeActionButton : null}
        </div>

        {/* Restrained Pin / Box / Mosaic / Local OCR Tool Switcher */}
        <div
          aria-label={t(m.toolGroupAria)}
          className="inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-app-border bg-app-surface-soft p-0.5"
          role="group"
        >
          <button
            aria-pressed={state.tool === "pin"}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
              state.tool === "pin"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="media-annotation-tool-pin"
            disabled={showVideoPicker || submitting}
            onClick={() => dispatch({ type: "set_tool", tool: "pin" })}
            title={t(m.toolPinHint)}
            type="button"
          >
            <Icon icon={Location01Icon} size={14} />
            <span>{t(m.toolPin)}</span>
          </button>
          <button
            aria-pressed={state.tool === "box"}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
              state.tool === "box"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="media-annotation-tool-box"
            disabled={showVideoPicker || submitting}
            onClick={() => dispatch({ type: "set_tool", tool: "box" })}
            title={t(m.toolBoxHint)}
            type="button"
          >
            <Icon icon={CropIcon} size={14} />
            <span>{t(m.toolBox)}</span>
          </button>
          <button
            aria-pressed={state.tool === "redact"}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
              state.tool === "redact"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="media-annotation-tool-redact"
            disabled={showVideoPicker || submitting}
            onClick={() => dispatch({ type: "set_tool", tool: "redact" })}
            title={t(m.toolRedactHint)}
            type="button"
          >
            <Icon icon={Grid2X2Icon} size={14} />
            <span>{t(m.toolRedact)}</span>
          </button>
          <button
            aria-pressed={state.tool === "ocr"}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
              state.tool === "ocr"
                ? "bg-app-surface text-app-ink shadow-sm"
                : "text-app-muted hover:text-app-ink"
            }`}
            data-testid="media-annotation-tool-ocr"
            disabled={showVideoPicker || submitting}
            onClick={() => dispatch({ type: "set_tool", tool: "ocr" })}
            title={t(m.toolOcrHint)}
            type="button"
          >
            <Icon icon={EyeIcon} size={14} />
            <span>{t(m.toolOcr)}</span>
          </button>
        </div>

        {/* Desktop Actions: Undo, Clear, Put in Composer, Close */}
        {!isMobileViewport ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {undoActionButton}
            {clearActionButton}
            {submitActionButton}
            {closeActionButton}
          </div>
        ) : null}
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
              onClick={invalidateAndClose}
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

      {/* Inline Calm Local OCR Status / Setup Strip (Never falls back to cloud) */}
      {ocrBanner && !showVideoPicker ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-surface-soft px-4 py-2 text-xs text-app-ink"
          data-ocr-banner-kind={ocrBanner.kind}
          data-testid="media-annotation-ocr-banner"
          role="status"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-app-muted"
              icon={CpuIcon}
              size={14}
            />
            <span className="min-w-0">{ocrBanner.text}</span>
            {ocrBanner.showLocalModelsLink && localModelsHref ? (
              <a
                className="shrink-0 font-medium text-primary underline-offset-2 hover:underline"
                data-testid="media-annotation-open-local-models"
                href={localModelsHref}
                rel="noopener noreferrer"
                target="_blank"
              >
                {t(m.openLocalModels)}
              </a>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            {ocrBanner.kind === "scanning" ? (
              <Button
                data-testid="media-annotation-ocr-cancel"
                onClick={cancelPendingOcr}
                size="compact"
                tone="ghost"
              >
                {t(m.ocrCancel)}
              </Button>
            ) : (
              <Button
                aria-label={t(commonMessages.close)}
                data-voice-close
                onClick={() => setOcrBanner(null)}
                size="compactIcon"
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </Button>
            )}
          </div>
        </div>
      ) : null}

      {/* Main Content Area: Stage or Video Moment Picker */}
      {showVideoPicker ? (
        <VideoMomentPicker
          canReturnToAnnotate={state.frames.length > 0}
          durationSec={request.durationSec}
          filename={request.filename}
          initialTimestampSec={
            activeFrame?.timestampSec ?? request.initialTimestampSec
          }
          localAsrRunner={localAsrRunner}
          localModelsHref={localModelsHref}
          onBack={() => setPickingMoment(false)}
          onCaptureError={handleVideoCaptureError}
          onCaptureFrame={handleAddCapturedVideoFrame}
          videoUrl={request.videoUrl}
        />
      ) : activeFrame ? (
        <MediaAnnotationStage
          annotations={activeFrame.annotations}
          disabled={submitting}
          editingId={state.editingId}
          editingNoteDraft={currentNoteDraft}
          filename={request.filename}
          imageSrc={activeFrame.dataUrl}
          naturalHeight={activeFrame.naturalHeight}
          naturalWidth={activeFrame.naturalWidth}
          ocrBusyBoxId={ocrBusyBoxId}
          onAddBox={(rect) => {
            if (submittingRef.current) return;
            flushEditingDraft();
            setConfirmingDiscard(false);
            dispatch({ type: "add_box", rect });
          }}
          onAddOcrBox={(rect) => {
            if (submittingRef.current) return;
            const current = flushEditingDraft();
            const boxId = `ann-${current.nextIdSeq}`;
            setConfirmingDiscard(false);
            dispatch({
              id: boxId,
              openEditor: false,
              rect,
              type: "add_box",
            });
            void runOcrForBox(boxId, rect, { expectEditorOpen: false });
          }}
          onAddPin={(x, y) => {
            if (submittingRef.current) return;
            flushEditingDraft();
            setConfirmingDiscard(false);
            dispatch({ type: "add_pin", x, y });
          }}
          onAddRedact={(rect) => {
            if (submittingRef.current) return;
            flushEditingDraft();
            setConfirmingDiscard(false);
            dispatch({ type: "add_redact", rect });
          }}
          onCancelEditor={() => {
            cancelPendingOcr();
            clearEditingDraft();
            dispatch({ type: "close_editor" });
          }}
          onCaptureHistorySnapshot={() =>
            createHistorySnapshot(stateRef.current)
          }
          onChangeNoteDraft={handleChangeNoteDraft}
          onCommitDragHistory={(snapshot, changedRedactId) => {
            if (submittingRef.current) return;
            setConfirmingDiscard(false);
            dispatch({
              changedRedactId,
              snapshot,
              type: "push_history_snapshot",
            });
          }}
          onCommitNoteDraft={() => {
            if (submittingRef.current) return;
            flushEditingDraft();
          }}
          onDeleteAnnotation={(id) => {
            if (submittingRef.current) return;
            if (ocrTargetBoxIdRef.current === id) {
              cancelPendingOcr();
            }
            if (editingDraftRef.current?.id === id) {
              clearEditingDraft();
            }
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
          onImeEscapeGuard={markImeEscapeGuard}
          onMovePin={(id, x, y) => {
            if (submittingRef.current) return;
            dispatch({ type: "move_pin", id, x, y, recordHistory: false });
          }}
          onScanBoxText={(box: BoxAnnotation) => {
            if (submittingRef.current) return;
            void runOcrForBox(
              box.id,
              {
                height: box.height,
                width: box.width,
                x: box.x,
                y: box.y,
              },
              { expectEditorOpen: true },
            );
          }}
          onSelectAnnotation={(id, openEditor) => {
            if (submittingRef.current) return;
            if (ocrTargetBoxIdRef.current !== null) {
              cancelPendingOcr();
            }
            if (
              stateRef.current.editingId !== null &&
              (stateRef.current.editingId !== id || !openEditor)
            ) {
              flushEditingDraft();
            }
            dispatch({ type: "select_annotation", id, openEditor });
          }}
          onSubmitShortcut={() => {
            void handleSubmit();
          }}
          onUpdateBox={(id, rect) => {
            if (submittingRef.current) return;
            if (ocrTargetBoxIdRef.current === id) cancelPendingOcr();
            dispatch({ type: "update_box", id, rect, recordHistory: false });
          }}
          onUpdateRedact={(id, rect) => {
            if (submittingRef.current) return;
            if (ocrTargetBoxIdRef.current !== null) cancelPendingOcr();
            dispatch({ type: "update_redact", id, rect, recordHistory: false });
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
            onClick={invalidateAndClose}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.close)}
          </Button>
        </div>
      )}

      {/* Mobile Bottom Action Bar */}
      {isMobileViewport ? (
        <footer
          className="flex shrink-0 items-center justify-between gap-2 border-t border-app-border bg-app-surface px-3 py-2.5"
          data-testid="media-annotation-mobile-footer"
        >
          <div className="flex items-center gap-1">
            {undoActionButton}
            {clearActionButton}
          </div>
          {submitActionButton}
        </footer>
      ) : null}

      {/* Bottom Video Filmstrip */}
      {request.kind === "video" && state.frames.length > 0 ? (
        <VideoFilmstrip
          activeFrameId={state.activeFrameId}
          disabled={submitting}
          frames={state.frames}
          onAddMoment={() => {
            if (submittingRef.current) return;
            cancelPendingOcr();
            flushEditingDraft();
            setConfirmingDiscard(false);
            setPickingMoment(true);
          }}
          onDeleteFrame={(frameId) => {
            if (submittingRef.current) return;
            cancelPendingOcr();
            if (frameId === stateRef.current.activeFrameId) {
              clearEditingDraft();
            } else {
              flushEditingDraft();
            }
            setConfirmingDiscard(false);
            const remainingCount = stateRef.current.frames.length - 1;
            dispatch({ type: "delete_video_frame", frameId });
            if (remainingCount === 0) {
              setPickingMoment(true);
            }
          }}
          onSelectFrame={(frameId) => {
            if (submittingRef.current) return;
            cancelPendingOcr();
            flushEditingDraft();
            setPickingMoment(false);
            dispatch({ type: "select_video_frame", frameId });
          }}
          pickingMoment={showVideoPicker}
          timestampLabels={frameTimestampLabels}
        />
      ) : null}
    </ModalDialog>
  );
}
