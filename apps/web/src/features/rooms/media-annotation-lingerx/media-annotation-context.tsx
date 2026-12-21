import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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

interface ActiveAnnotationSession {
  readonly request: MediaAnnotationRequest;
  readonly sessionId: number;
}

function hasHiddenOrInertAncestor(element: HTMLElement | null): boolean {
  let node = element?.parentElement ?? null;
  while (node) {
    if (node.hidden || node.hasAttribute("inert")) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * Lightweight Room/Thread boundary for media annotation. Keeps the heavy
 * canvas/modal studio behind `React.lazy()` so initial JS/CSS and Room Chat
 * static closures pay zero bundle overhead until a user clicks Annotate.
 *
 * Tracks monotonic session generations and host visibility so discarded,
 * superseded, unmounted, or backgrounded keep-alive sessions can never mutate
 * a composer or float over another tab.
 */
export function MediaAnnotationHost({
  children,
  composerRef,
  enabled,
}: MediaAnnotationHostProps) {
  const [activeSession, setActiveSession] =
    useState<ActiveAnnotationSession | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const sessionCounterRef = useRef(0);
  const activeSessionIdRef = useRef<number | null>(null);

  const invalidateSession = useCallback(() => {
    sessionCounterRef.current += 1;
    activeSessionIdRef.current = null;
    setActiveSession(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionCounterRef.current += 1;
      activeSessionIdRef.current = null;
    };
  }, []);

  const hasActiveSession = activeSession !== null;

  // Close and invalidate any active studio if the host disables annotation
  // (e.g. room archived, left, or keep-alive thread tab switched away).
  useEffect(() => {
    if (!enabled && activeSessionIdRef.current !== null) {
      invalidateSession();
    }
  }, [enabled, invalidateSession]);

  // Also observe ancestor `hidden`/`inert` mutations so a keep-alive host
  // hidden by a parent container immediately dismisses its top-layer dialog.
  useEffect(() => {
    if (!hasActiveSession) return;
    const hostEl = hostRef.current;
    if (!hostEl) return;

    if (hasHiddenOrInertAncestor(hostEl)) {
      invalidateSession();
      return;
    }
    if (typeof MutationObserver === "undefined") return;

    const observer = new MutationObserver(() => {
      if (hasHiddenOrInertAncestor(hostRef.current)) {
        invalidateSession();
      }
    });
    let ancestor = hostEl.parentElement;
    while (ancestor && ancestor !== document.documentElement) {
      observer.observe(ancestor, {
        attributeFilter: ["hidden", "inert"],
        attributes: true,
      });
      ancestor = ancestor.parentElement;
    }
    return () => observer.disconnect();
  }, [hasActiveSession, invalidateSession]);

  const openImageAnnotation = useCallback(
    (input: Omit<ImageAnnotationRequest, "kind">) => {
      if (!enabled || !mountedRef.current) return;
      if (hasHiddenOrInertAncestor(hostRef.current)) return;
      const nextSessionId = sessionCounterRef.current + 1;
      sessionCounterRef.current = nextSessionId;
      activeSessionIdRef.current = nextSessionId;
      setActiveSession({
        request: { kind: "image", ...input },
        sessionId: nextSessionId,
      });
    },
    [enabled],
  );

  const openVideoAnnotation = useCallback(
    (input: Omit<VideoAnnotationRequest, "kind">) => {
      if (!enabled || !mountedRef.current) return;
      if (hasHiddenOrInertAncestor(hostRef.current)) return;
      const nextSessionId = sessionCounterRef.current + 1;
      sessionCounterRef.current = nextSessionId;
      activeSessionIdRef.current = nextSessionId;
      setActiveSession({
        request: { kind: "video", ...input },
        sessionId: nextSessionId,
      });
    },
    [enabled],
  );

  const handleClose = useCallback((sessionId: number) => {
    if (activeSessionIdRef.current !== sessionId) return;
    sessionCounterRef.current += 1;
    activeSessionIdRef.current = null;
    setActiveSession(null);
  }, []);

  const handleSubmit = useCallback(
    (
      sessionId: number,
      payload: AnnotationSubmitPayload,
    ): AnnotationSubmitResult => {
      if (
        !mountedRef.current ||
        !enabled ||
        activeSessionIdRef.current !== sessionId ||
        hasHiddenOrInertAncestor(hostRef.current)
      ) {
        return { ok: false, error: "stale_session" };
      }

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
      if (activeSessionIdRef.current === sessionId) {
        sessionCounterRef.current += 1;
        activeSessionIdRef.current = null;
        setActiveSession(null);
      }
      return { ok: true };
    },
    [composerRef, enabled],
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
      <div className="contents" ref={hostRef}>
        {children}
      </div>
      {activeSession && enabled ? (
        <Suspense fallback={null}>
          <LazyMediaAnnotationStudio
            key={activeSession.sessionId}
            onClose={handleClose}
            onSubmit={handleSubmit}
            request={activeSession.request}
            sessionId={activeSession.sessionId}
          />
        </Suspense>
      ) : null}
    </MediaAnnotationHostContext.Provider>
  );
}
