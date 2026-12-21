import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import type {
  AnnotationSubmitPayload,
  AnnotationSubmitResult,
  ImageAnnotationRequest,
  MediaAnnotationComposerBridge,
  MediaAnnotationRequest,
  VideoAnnotationRequest,
} from "./media-annotation-types";

const LazyMediaAnnotationStudio = lazy(async () => ({
  default: (await import("./media-annotation-studio")).MediaAnnotationStudio,
}));

export interface MediaAnnotationHostValue {
  readonly canAnnotate: boolean;
  readonly openImageAnnotation: (
    input: Omit<ImageAnnotationRequest, "kind">,
  ) => void;
  readonly openVideoAnnotation: (
    input: Omit<VideoAnnotationRequest, "kind">,
  ) => void;
}

const MediaAnnotationHostContext = createContext<
  MediaAnnotationHostValue | undefined
>(undefined);

export function useOptionalMediaAnnotationHost():
  | MediaAnnotationHostValue
  | undefined {
  return useContext(MediaAnnotationHostContext);
}

export interface MediaAnnotationHostProps {
  readonly children: ReactNode;
  readonly composerRef: RefObject<MediaAnnotationComposerBridge | null>;
  readonly enabled: boolean;
}

/**
 * Lightweight Room/Thread boundary for media annotation. Keeps the heavy
 * canvas/modal studio behind `React.lazy()` so initial JS/CSS and Room Chat
 * static closures pay zero bundle overhead until a user clicks Annotate.
 */
export function MediaAnnotationHost({
  children,
  composerRef,
  enabled,
}: MediaAnnotationHostProps) {
  const [activeRequest, setActiveRequest] =
    useState<MediaAnnotationRequest | null>(null);

  const openImageAnnotation = useCallback(
    (input: Omit<ImageAnnotationRequest, "kind">) => {
      if (!enabled) return;
      setActiveRequest({ kind: "image", ...input });
    },
    [enabled],
  );

  const openVideoAnnotation = useCallback(
    (input: Omit<VideoAnnotationRequest, "kind">) => {
      if (!enabled) return;
      setActiveRequest({ kind: "video", ...input });
    },
    [enabled],
  );

  const handleClose = useCallback(() => {
    setActiveRequest(null);
  }, []);

  const handleSubmit = useCallback(
    (payload: AnnotationSubmitPayload): AnnotationSubmitResult => {
      const composer = composerRef.current;
      if (!composer || !composer.canAcceptFiles()) {
        return { ok: false, error: "composer_unavailable" };
      }

      if (payload.replaceAttachmentClientId) {
        const replacement = payload.files[0];
        if (!replacement) {
          return { ok: false, error: "composer_unavailable" };
        }
        const replaced = composer.replaceAttachment(
          payload.replaceAttachmentClientId,
          replacement,
        );
        if (!replaced) {
          // Fall back to appending when the original pending chip was removed.
          if (!composer.addFiles([replacement])) {
            return { ok: false, error: "attachment_limit" };
          }
        }
      } else if (payload.files.length > 0) {
        const added = composer.addFiles(payload.files);
        if (!added) {
          return { ok: false, error: "attachment_limit" };
        }
      }

      if (payload.text.trim().length > 0) {
        composer.restoreDraft({ body: payload.text });
      }
      setActiveRequest(null);
      return { ok: true };
    },
    [composerRef],
  );

  const value = useMemo<MediaAnnotationHostValue>(
    () => ({
      canAnnotate: enabled,
      openImageAnnotation,
      openVideoAnnotation,
    }),
    [enabled, openImageAnnotation, openVideoAnnotation],
  );

  return (
    <MediaAnnotationHostContext.Provider value={value}>
      {children}
      {activeRequest ? (
        <Suspense fallback={null}>
          <LazyMediaAnnotationStudio
            onClose={handleClose}
            onSubmit={handleSubmit}
            request={activeRequest}
          />
        </Suspense>
      ) : null}
    </MediaAnnotationHostContext.Provider>
  );
}
