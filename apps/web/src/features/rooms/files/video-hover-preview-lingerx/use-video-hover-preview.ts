import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";

import {
  videoHoverPreviewCoordinator,
  type HoverPreviewCoordinator,
} from "./hover-preview-coordinator";
import {
  computeScrubProgress,
  computeScrubTimeSec,
} from "./video-hover-preview-format";

export const HOVER_PREVIEW_DWELL_MS = 180;

export type VideoHoverPreviewPhase =
  | "idle"
  | "hover_pending"
  | "hover_preview"
  | "playing_full"
  | "user_paused";

export interface CancelPreviewOptions {
  /** When false, caller pauses the underlying video element itself. */
  readonly pauseVideo?: boolean;
  /** When false, preserves the video's current playback timestamp. */
  readonly resetTime?: boolean;
}

export interface UseVideoHoverPreviewOptions {
  readonly coordinator?: HoverPreviewCoordinator;
  readonly dwellMs?: number;
  readonly enabled: boolean;
  readonly srcKey?: string;
  readonly videoRef: RefObject<HTMLVideoElement | null>;
}

export interface VideoHoverPreviewController {
  readonly activateFullPlayback: () => void;
  readonly cancelPreview: (options?: CancelPreviewOptions) => void;
  readonly currentTimeSec: number;
  readonly durationSec: number | null;
  readonly handleDurationChange: () => void;
  readonly handleLoadedMetadata: () => void;
  readonly handleScrubClick: (event: MouseEvent<HTMLDivElement>) => void;
  readonly handleScrubKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly handleScrubPointerLeave: () => void;
  readonly handleScrubPointerMove: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleStagePointerEnter: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleStagePointerLeave: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleTimeUpdate: () => void;
  readonly handleVideoEnded: () => void;
  readonly handleVideoKeyDown: (event: KeyboardEvent<HTMLVideoElement>) => void;
  readonly handleVideoPause: () => void;
  readonly handleVideoPlay: () => void;
  readonly isScrubbing: boolean;
  readonly phase: VideoHoverPreviewPhase;
  readonly reducedMotion: boolean;
  readonly showNativeControls: boolean;
}

interface SavedMediaState {
  readonly loop: boolean;
  readonly muted: boolean;
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function readPrefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function readValidDuration(
  video: HTMLVideoElement | null,
  fallback: number | null,
): number | null {
  if (video && Number.isFinite(video.duration) && video.duration > 0) {
    return video.duration;
  }
  return fallback !== null && Number.isFinite(fallback) && fallback > 0
    ? fallback
    : null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function safelySetCurrentTime(video: HTMLVideoElement, seconds: number): void {
  try {
    video.currentTime = seconds;
  } catch {
    // Ignore early seek errors before media metadata or seekable ranges load.
  }
}

export function useVideoHoverPreview({
  coordinator = videoHoverPreviewCoordinator,
  dwellMs = HOVER_PREVIEW_DWELL_MS,
  enabled,
  srcKey,
  videoRef,
}: UseVideoHoverPreviewOptions): VideoHoverPreviewController {
  const instanceId = useId();
  const [phase, setPhase] = useState<VideoHoverPreviewPhase>("idle");
  const [durationSec, setDurationSec] = useState<number | null>(null);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [reducedMotion, setReducedMotion] = useState<boolean>(
    readPrefersReducedMotion,
  );

  const phaseRef = useRef<VideoHoverPreviewPhase>("idle");
  const durationRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);
  const reducedMotionRef = useRef(reducedMotion);
  const pointerInsideRef = useRef(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrubRafRef = useRef<number | null>(null);
  const pendingScrubRatioRef = useRef<number | null>(null);
  const playAttemptIdRef = useRef(0);
  const inFlightPreviewPlayRef = useRef(false);
  const abortedPreviewPlayRef = useRef(false);
  const savedMediaStateRef = useRef<SavedMediaState | null>(null);
  const activePreviewVideoRef = useRef<HTMLVideoElement | null>(null);

  const commitPhase = useCallback((next: VideoHoverPreviewPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const commitScrubbing = useCallback((next: boolean) => {
    if (isScrubbingRef.current === next) return;
    isScrubbingRef.current = next;
    setIsScrubbing(next);
  }, []);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const cancelPendingScrubRaf = useCallback(() => {
    if (
      scrubRafRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(scrubRafRef.current);
    }
    scrubRafRef.current = null;
    pendingScrubRatioRef.current = null;
  }, []);

  const restoreMediaProperties = useCallback((video: HTMLVideoElement) => {
    const saved = savedMediaStateRef.current;
    if (!saved) return;
    video.muted = saved.muted;
    video.loop = saved.loop;
    savedMediaStateRef.current = null;
  }, []);

  const stopPreviewToIdle = useCallback(
    (options?: CancelPreviewOptions) => {
      const pauseVideo = options?.pauseVideo ?? true;
      const resetTime = options?.resetTime ?? true;
      const wasPreviewing = phaseRef.current === "hover_preview";
      const wasPending = phaseRef.current === "hover_pending";

      clearHoverTimer();
      cancelPendingScrubRaf();
      commitScrubbing(false);

      if (!wasPreviewing && !wasPending) {
        return;
      }

      playAttemptIdRef.current += 1;
      if (inFlightPreviewPlayRef.current) {
        abortedPreviewPlayRef.current = true;
        inFlightPreviewPlayRef.current = false;
      }
      coordinator.release(instanceId);

      // Move out of hover_preview before pausing so any synchronous or queued
      // pause event does not misclassify preview teardown as user_paused.
      commitPhase("idle");

      if (wasPreviewing) {
        const video = videoRef.current ?? activePreviewVideoRef.current;
        activePreviewVideoRef.current = null;
        if (video) {
          if (pauseVideo) {
            video.pause();
          }
          restoreMediaProperties(video);
          if (resetTime) {
            safelySetCurrentTime(video, 0);
            setCurrentTimeSec(0);
          }
        } else if (resetTime) {
          setCurrentTimeSec(0);
        }
      } else {
        activePreviewVideoRef.current = null;
      }
    },
    [
      cancelPendingScrubRaf,
      clearHoverTimer,
      commitPhase,
      commitScrubbing,
      coordinator,
      instanceId,
      restoreMediaProperties,
      videoRef,
    ],
  );

  const startHoverPreview = useCallback(() => {
    const video = videoRef.current;
    if (
      !video ||
      !enabled ||
      reducedMotionRef.current ||
      phaseRef.current !== "hover_pending" ||
      !pointerInsideRef.current ||
      (typeof document !== "undefined" && document.visibilityState === "hidden")
    ) {
      if (phaseRef.current === "hover_pending") {
        commitPhase("idle");
      }
      return;
    }

    coordinator.claim({
      id: instanceId,
      stop: () => stopPreviewToIdle({ pauseVideo: true, resetTime: true }),
    });

    if (!savedMediaStateRef.current) {
      savedMediaStateRef.current = {
        loop: video.loop,
        muted: video.muted,
      };
    }

    video.muted = true;
    video.loop = true;
    activePreviewVideoRef.current = video;
    abortedPreviewPlayRef.current = false;
    const attemptId = ++playAttemptIdRef.current;
    inFlightPreviewPlayRef.current = true;
    commitPhase("hover_preview");

    let playResult: unknown;
    try {
      playResult = video.play();
    } catch {
      inFlightPreviewPlayRef.current = false;
      stopPreviewToIdle({ pauseVideo: false, resetTime: true });
      return;
    }

    if (isPromiseLike(playResult)) {
      void Promise.resolve(playResult).then(
        () => {
          if (playAttemptIdRef.current !== attemptId) {
            inFlightPreviewPlayRef.current = false;
            if (phaseRef.current === "idle") {
              video.pause();
            }
            return;
          }
          inFlightPreviewPlayRef.current = false;
          if (phaseRef.current !== "hover_preview") {
            video.pause();
          }
        },
        () => {
          if (playAttemptIdRef.current !== attemptId) {
            abortedPreviewPlayRef.current = false;
            return;
          }
          inFlightPreviewPlayRef.current = false;
          abortedPreviewPlayRef.current = false;
          if (phaseRef.current === "hover_preview") {
            stopPreviewToIdle({ pauseVideo: false, resetTime: true });
          }
        },
      );
    } else {
      inFlightPreviewPlayRef.current = false;
    }
  }, [
    commitPhase,
    coordinator,
    enabled,
    instanceId,
    stopPreviewToIdle,
    videoRef,
  ]);

  const promoteToFullPlayback = useCallback(
    (seekTimeSec?: number) => {
      const video = videoRef.current ?? activePreviewVideoRef.current;
      activePreviewVideoRef.current = null;
      playAttemptIdRef.current += 1;
      inFlightPreviewPlayRef.current = false;
      abortedPreviewPlayRef.current = false;
      clearHoverTimer();
      cancelPendingScrubRaf();
      commitScrubbing(false);
      coordinator.release(instanceId);
      coordinator.stopAll();

      if (video) {
        restoreMediaProperties(video);
        if (seekTimeSec !== undefined && Number.isFinite(seekTimeSec)) {
          const validDuration = readValidDuration(video, durationRef.current);
          const clamped =
            validDuration !== null
              ? Math.min(validDuration, Math.max(0, seekTimeSec))
              : Math.max(0, seekTimeSec);
          safelySetCurrentTime(video, clamped);
          setCurrentTimeSec(clamped);
        }
      }

      commitPhase("playing_full");

      if (video && video.paused) {
        let playResult: unknown;
        try {
          playResult = video.play();
        } catch {
          if (phaseRef.current === "playing_full") {
            commitPhase("idle");
          }
          return;
        }
        if (isPromiseLike(playResult)) {
          void Promise.resolve(playResult).catch(() => {
            if (phaseRef.current === "playing_full" && video.paused) {
              commitPhase("idle");
            }
          });
        }
      }
    },
    [
      cancelPendingScrubRaf,
      clearHoverTimer,
      commitPhase,
      commitScrubbing,
      coordinator,
      instanceId,
      restoreMediaProperties,
      videoRef,
    ],
  );

  const activateFullPlayback = useCallback(() => {
    promoteToFullPlayback();
  }, [promoteToFullPlayback]);

  // Subscribe to prefers-reduced-motion changes.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mediaQuery = window.matchMedia(REDUCED_MOTION_QUERY);
    const apply = (matches: boolean) => {
      reducedMotionRef.current = matches;
      setReducedMotion(matches);
      if (matches) {
        stopPreviewToIdle({ pauseVideo: true, resetTime: true });
      }
    };
    apply(mediaQuery.matches);
    const onChange = (event: MediaQueryListEvent) => apply(event.matches);
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", onChange);
      return () => mediaQuery.removeEventListener("change", onChange);
    }
    mediaQuery.addListener(onChange);
    return () => mediaQuery.removeListener(onChange);
  }, [stopPreviewToIdle]);

  // Cancel pending dwell timer immediately if scrolling or losing focus starts.
  useEffect(() => {
    if (phase !== "hover_pending") return;
    const cancelPending = () => {
      if (phaseRef.current !== "hover_pending") return;
      clearHoverTimer();
      commitPhase("idle");
    };
    const handleVisibility = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        cancelPending();
      }
    };
    window.addEventListener("scroll", cancelPending, {
      capture: true,
      passive: true,
    });
    window.addEventListener("wheel", cancelPending, { passive: true });
    window.addEventListener("blur", cancelPending);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("scroll", cancelPending, { capture: true });
      window.removeEventListener("wheel", cancelPending);
      window.removeEventListener("blur", cancelPending);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [clearHoverTimer, commitPhase, phase]);

  // Reset metadata and tear down preview when source changes or preview disables.
  useEffect(() => {
    stopPreviewToIdle({ pauseVideo: true, resetTime: false });
    const video = videoRef.current;
    const readyDuration =
      video && video.readyState >= 1 ? readValidDuration(video, null) : null;
    durationRef.current = readyDuration;
    setDurationSec(readyDuration);
    setCurrentTimeSec(0);
  }, [enabled, srcKey, stopPreviewToIdle, videoRef]);

  // Guaranteed cleanup on unmount.
  useEffect(() => {
    return () => {
      stopPreviewToIdle({ pauseVideo: true, resetTime: true });
    };
  }, [stopPreviewToIdle]);

  const syncDurationFromElement = useCallback(() => {
    const nextDuration = readValidDuration(videoRef.current, null);
    if (nextDuration !== null) {
      durationRef.current = nextDuration;
      setDurationSec(nextDuration);
    }
  }, [videoRef]);

  const handleStagePointerEnter = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      pointerInsideRef.current = true;
      if (!enabled || reducedMotionRef.current || phaseRef.current !== "idle") {
        return;
      }
      clearHoverTimer();
      commitPhase("hover_pending");
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null;
        startHoverPreview();
      }, dwellMs);
    },
    [clearHoverTimer, commitPhase, dwellMs, enabled, startHoverPreview],
  );

  const handleStagePointerLeave = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      pointerInsideRef.current = false;
      if (phaseRef.current === "hover_pending") {
        clearHoverTimer();
        commitPhase("idle");
        return;
      }
      if (phaseRef.current === "hover_preview") {
        stopPreviewToIdle({ pauseVideo: true, resetTime: true });
        return;
      }
      if (phaseRef.current === "user_paused") {
        // Return to idle without resetting currentTime so the paused frame
        // remains intact (e.g. when moving down to annotate this frame).
        commitPhase("idle");
      }
    },
    [clearHoverTimer, commitPhase, stopPreviewToIdle],
  );

  const handleScrubPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType !== "mouse" ||
        phaseRef.current !== "hover_preview"
      ) {
        return;
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const ratio = computeScrubProgress(event.clientX, rect.left, rect.width);
      pendingScrubRatioRef.current = ratio;
      commitScrubbing(true);

      if (scrubRafRef.current !== null) return;
      const flushScrub = () => {
        scrubRafRef.current = null;
        const nextRatio = pendingScrubRatioRef.current;
        pendingScrubRatioRef.current = null;
        if (nextRatio === null || phaseRef.current !== "hover_preview") {
          return;
        }
        const video = videoRef.current;
        const validDuration = readValidDuration(video, durationRef.current);
        if (!video || validDuration === null) return;
        const targetTime = computeScrubTimeSec(nextRatio, validDuration);
        safelySetCurrentTime(video, targetTime);
        setCurrentTimeSec(targetTime);
      };

      if (typeof requestAnimationFrame === "function") {
        scrubRafRef.current = requestAnimationFrame(flushScrub);
      } else {
        flushScrub();
      }
    },
    [commitScrubbing, videoRef],
  );

  const handleScrubPointerLeave = useCallback(() => {
    cancelPendingScrubRaf();
    commitScrubbing(false);
  }, [cancelPendingScrubRaf, commitScrubbing]);

  const handleScrubClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const ratio = computeScrubProgress(event.clientX, rect.left, rect.width);
      const validDuration = readValidDuration(
        videoRef.current,
        durationRef.current,
      );
      const targetTime =
        validDuration !== null
          ? computeScrubTimeSec(ratio, validDuration)
          : undefined;
      promoteToFullPlayback(targetTime);
    },
    [promoteToFullPlayback, videoRef],
  );

  const handleScrubKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const video = videoRef.current;
      const validDuration = readValidDuration(video, durationRef.current);
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        promoteToFullPlayback(
          video && Number.isFinite(video.currentTime)
            ? video.currentTime
            : currentTimeSec,
        );
        return;
      }
      if (!video || validDuration === null) return;
      const step = validDuration < 15 ? Math.max(1, validDuration * 0.1) : 5;
      let nextTime: number | null = null;
      if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
        nextTime = Math.max(0, video.currentTime - step);
      } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
        nextTime = Math.min(validDuration, video.currentTime + step);
      } else if (event.key === "Home") {
        nextTime = 0;
      } else if (event.key === "End") {
        nextTime = validDuration;
      }
      if (nextTime !== null) {
        event.preventDefault();
        event.stopPropagation();
        safelySetCurrentTime(video, nextTime);
        setCurrentTimeSec(nextTime);
      }
    },
    [currentTimeSec, promoteToFullPlayback, videoRef],
  );

  const handleVideoPlay = useCallback(() => {
    if (phaseRef.current === "hover_preview") {
      return;
    }
    const video = videoRef.current;
    if (abortedPreviewPlayRef.current && video?.paused) {
      abortedPreviewPlayRef.current = false;
      return;
    }
    abortedPreviewPlayRef.current = false;
    playAttemptIdRef.current += 1;
    clearHoverTimer();
    cancelPendingScrubRaf();
    commitScrubbing(false);
    coordinator.stopAll();
    if (video && savedMediaStateRef.current) {
      restoreMediaProperties(video);
    }
    commitPhase("playing_full");
  }, [
    cancelPendingScrubRaf,
    clearHoverTimer,
    commitPhase,
    commitScrubbing,
    coordinator,
    restoreMediaProperties,
    videoRef,
  ]);

  const handleVideoPause = useCallback(() => {
    if (phaseRef.current !== "playing_full") {
      return;
    }
    const video = videoRef.current;
    if (video?.ended) {
      commitPhase(pointerInsideRef.current ? "user_paused" : "idle");
      return;
    }
    commitPhase("user_paused");
  }, [commitPhase, videoRef]);

  const handleVideoEnded = useCallback(() => {
    if (phaseRef.current !== "playing_full") {
      return;
    }
    commitPhase(pointerInsideRef.current ? "user_paused" : "idle");
  }, [commitPhase]);

  const handleTimeUpdate = useCallback(() => {
    if (phaseRef.current !== "hover_preview" || isScrubbingRef.current) {
      return;
    }
    const video = videoRef.current;
    if (video && Number.isFinite(video.currentTime)) {
      setCurrentTimeSec(video.currentTime);
    }
  }, [videoRef]);

  const handleVideoKeyDown = useCallback(
    (event: KeyboardEvent<HTMLVideoElement>) => {
      if (
        (event.key === "Enter" || event.key === " ") &&
        (phaseRef.current === "idle" ||
          phaseRef.current === "hover_pending" ||
          phaseRef.current === "hover_preview")
      ) {
        event.preventDefault();
        promoteToFullPlayback();
      }
    },
    [promoteToFullPlayback],
  );

  return {
    activateFullPlayback,
    cancelPreview: stopPreviewToIdle,
    currentTimeSec,
    durationSec,
    handleDurationChange: syncDurationFromElement,
    handleLoadedMetadata: syncDurationFromElement,
    handleScrubClick,
    handleScrubKeyDown,
    handleScrubPointerLeave,
    handleScrubPointerMove,
    handleStagePointerEnter,
    handleStagePointerLeave,
    handleTimeUpdate,
    handleVideoEnded,
    handleVideoKeyDown,
    handleVideoPause,
    handleVideoPlay,
    isScrubbing,
    phase,
    reducedMotion,
    showNativeControls: phase !== "hover_preview",
  };
}
