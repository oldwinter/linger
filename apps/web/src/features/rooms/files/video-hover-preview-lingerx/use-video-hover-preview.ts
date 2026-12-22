import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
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
  readonly cardRef?: RefObject<HTMLDivElement | null>;
  readonly coordinator?: HoverPreviewCoordinator;
  readonly dwellMs?: number;
  readonly enabled: boolean;
  readonly srcKey?: string;
  readonly stageRef?: RefObject<HTMLDivElement | null>;
  readonly videoRef: RefObject<HTMLVideoElement | null>;
}

export interface VideoHoverPreviewController {
  readonly activateButtonRef: RefObject<HTMLButtonElement | null>;
  readonly activateFullPlayback: () => void;
  readonly cancelPreview: (options?: CancelPreviewOptions) => void;
  readonly currentTimeSec: number;
  readonly durationSec: number | null;
  readonly handleCardPointerLeave: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleDurationChange: () => void;
  readonly handleEmptied: () => void;
  readonly handleLoadedMetadata: () => void;
  readonly handleScrubBlur: () => void;
  readonly handleScrubClick: (event: MouseEvent<HTMLDivElement>) => void;
  readonly handleScrubKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly handleScrubKeyUp: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly handleScrubPointerEnter: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleScrubPointerLeave: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleScrubPointerMove: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleStagePointerDown: (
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
  readonly scrubTrackRef: RefObject<HTMLDivElement | null>;
  readonly showNativeControls: boolean;
}

interface SavedMediaState {
  readonly loop: boolean;
  readonly muted: boolean;
  readonly restoreTime: number;
}

interface HeldPreviewFrame {
  readonly restoreTime: number;
  readonly video: HTMLVideoElement;
}

type PendingFocusTarget = "activate_button" | "video" | null;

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

function readLiveDuration(video: HTMLVideoElement | null): number | null {
  if (!video || video.readyState === 0) return null;
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    return null;
  }
  return video.duration;
}

function readValidCurrentTime(video: HTMLVideoElement | null): number {
  if (!video || !Number.isFinite(video.currentTime) || video.currentTime < 0) {
    return 0;
  }
  return video.currentTime;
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

function focusElementSafely(element: HTMLElement | null): void {
  if (!element || !element.isConnected) return;
  try {
    element.focus({ preventScroll: true });
  } catch {
    element.focus();
  }
}

function isSpaceKey(key: string): boolean {
  return key === " " || key === "Spacebar";
}

function isNodeInside(
  container: HTMLElement | null | undefined,
  candidate: EventTarget | null,
): boolean {
  return Boolean(
    container && candidate instanceof Node && container.contains(candidate),
  );
}

export function useVideoHoverPreview({
  cardRef,
  coordinator = videoHoverPreviewCoordinator,
  dwellMs = HOVER_PREVIEW_DWELL_MS,
  enabled,
  srcKey,
  stageRef,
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

  const activateButtonRef = useRef<HTMLButtonElement | null>(null);
  const scrubTrackRef = useRef<HTMLDivElement | null>(null);

  const phaseRef = useRef<VideoHoverPreviewPhase>("idle");
  const durationRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);
  const pausedForScrubRef = useRef(false);
  const pendingScrubSpaceRef = useRef(false);
  const reducedMotionRef = useRef(reducedMotion);
  const pointerInsideStageRef = useRef(false);
  const hoverBlockedUntilLeaveRef = useRef(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrubRafRef = useRef<number | null>(null);
  const pendingScrubRatioRef = useRef<number | null>(null);
  const playAttemptIdRef = useRef(0);
  const inFlightPreviewPlayRef = useRef(false);
  const abortedPreviewPlayRef = useRef(false);
  const savedMediaStateRef = useRef<SavedMediaState | null>(null);
  const activePreviewVideoRef = useRef<HTMLVideoElement | null>(null);
  const heldPreviewRef = useRef<HeldPreviewFrame | null>(null);
  const pendingFocusTargetRef = useRef<PendingFocusTarget>(null);
  const prevSrcKeyRef = useRef<string | undefined>(undefined);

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

  const restoreMediaProperties = useCallback(
    (video: HTMLVideoElement): number | null => {
      const saved = savedMediaStateRef.current;
      if (!saved) return null;
      video.muted = saved.muted;
      video.loop = saved.loop;
      savedMediaStateRef.current = null;
      return saved.restoreTime;
    },
    [],
  );

  const queueFocusToVideoIfOverlayFocused = useCallback(
    (video: HTMLVideoElement | null) => {
      if (typeof document === "undefined" || !video) return;
      const activeEl = document.activeElement;
      if (!activeEl || activeEl === video) return;
      const stageEl = stageRef?.current ?? video.parentElement;
      if (stageEl && stageEl.contains(activeEl)) {
        pendingFocusTargetRef.current = "video";
      }
    },
    [stageRef],
  );

  const stopPreviewToIdle = useCallback(
    (options?: CancelPreviewOptions) => {
      const pauseVideo = options?.pauseVideo ?? true;
      const resetTime = options?.resetTime ?? true;
      const wasPreviewing = phaseRef.current === "hover_preview";
      const wasPending = phaseRef.current === "hover_pending";
      const held = heldPreviewRef.current;

      clearHoverTimer();
      cancelPendingScrubRaf();
      commitScrubbing(false);
      pausedForScrubRef.current = false;
      pendingScrubSpaceRef.current = false;

      if (!wasPreviewing && !wasPending && !held) {
        return;
      }

      heldPreviewRef.current = null;
      playAttemptIdRef.current += 1;
      if (inFlightPreviewPlayRef.current) {
        abortedPreviewPlayRef.current = true;
        inFlightPreviewPlayRef.current = false;
      }
      coordinator.release(instanceId);

      const video =
        videoRef.current ??
        activePreviewVideoRef.current ??
        held?.video ??
        null;
      activePreviewVideoRef.current = null;

      if (wasPreviewing) {
        queueFocusToVideoIfOverlayFocused(video);
      }

      // Move out of hover_preview before pausing so any synchronous or queued
      // pause event does not misclassify preview teardown as user_paused.
      if (wasPreviewing || wasPending) {
        commitPhase("idle");
      }

      if (wasPreviewing && video) {
        if (pauseVideo) {
          video.pause();
        }
        const savedRestoreTime = restoreMediaProperties(video);
        if (resetTime) {
          const targetTime = savedRestoreTime ?? 0;
          safelySetCurrentTime(video, targetTime);
          setCurrentTimeSec(targetTime);
        }
      } else if (held && resetTime) {
        safelySetCurrentTime(held.video, held.restoreTime);
        setCurrentTimeSec(held.restoreTime);
      } else if (wasPreviewing && resetTime) {
        setCurrentTimeSec(0);
      }
    },
    [
      cancelPendingScrubRaf,
      clearHoverTimer,
      commitPhase,
      commitScrubbing,
      coordinator,
      instanceId,
      queueFocusToVideoIfOverlayFocused,
      restoreMediaProperties,
      videoRef,
    ],
  );

  const holdPreviewForCardActions = useCallback(() => {
    const video = videoRef.current ?? activePreviewVideoRef.current;
    clearHoverTimer();
    cancelPendingScrubRaf();
    commitScrubbing(false);
    pausedForScrubRef.current = false;
    pendingScrubSpaceRef.current = false;

    if (phaseRef.current !== "hover_preview") {
      return;
    }

    playAttemptIdRef.current += 1;
    if (inFlightPreviewPlayRef.current) {
      abortedPreviewPlayRef.current = true;
      inFlightPreviewPlayRef.current = false;
    }

    queueFocusToVideoIfOverlayFocused(video);
    commitPhase("idle");

    if (!video) {
      coordinator.release(instanceId);
      activePreviewVideoRef.current = null;
      return;
    }

    video.pause();
    const restoreTime = restoreMediaProperties(video) ?? 0;
    activePreviewVideoRef.current = null;
    heldPreviewRef.current = { restoreTime, video };

    // Keep the coordinator entry armed while holding the frame so claiming
    // another video, blurring the window, or hiding the tab still resets it.
    coordinator.claim({
      id: instanceId,
      stop: () => stopPreviewToIdle({ pauseVideo: true, resetTime: true }),
    });
  }, [
    cancelPendingScrubRaf,
    clearHoverTimer,
    commitPhase,
    commitScrubbing,
    coordinator,
    instanceId,
    queueFocusToVideoIfOverlayFocused,
    restoreMediaProperties,
    stopPreviewToIdle,
    videoRef,
  ]);

  const startMutedPlaybackAttempt = useCallback(
    (video: HTMLVideoElement) => {
      abortedPreviewPlayRef.current = false;
      const attemptId = ++playAttemptIdRef.current;
      inFlightPreviewPlayRef.current = true;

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
            if (
              phaseRef.current !== "hover_preview" ||
              pausedForScrubRef.current
            ) {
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
    },
    [stopPreviewToIdle],
  );

  const startHoverPreview = useCallback(() => {
    const video = videoRef.current;
    if (
      !video ||
      !enabled ||
      reducedMotionRef.current ||
      hoverBlockedUntilLeaveRef.current ||
      phaseRef.current !== "hover_pending" ||
      !pointerInsideStageRef.current ||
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

    const baselineRestoreTime = heldPreviewRef.current
      ? heldPreviewRef.current.restoreTime
      : readValidCurrentTime(video);
    heldPreviewRef.current = null;

    if (!savedMediaStateRef.current) {
      savedMediaStateRef.current = {
        loop: video.loop,
        muted: video.muted,
        restoreTime: baselineRestoreTime,
      };
    }

    if (typeof document !== "undefined" && document.activeElement === video) {
      pendingFocusTargetRef.current = "activate_button";
    }

    video.muted = true;
    video.loop = true;
    activePreviewVideoRef.current = video;
    pausedForScrubRef.current = false;
    commitPhase("hover_preview");
    setCurrentTimeSec(readValidCurrentTime(video));
    startMutedPlaybackAttempt(video);
  }, [
    commitPhase,
    coordinator,
    enabled,
    instanceId,
    startMutedPlaybackAttempt,
    stopPreviewToIdle,
    videoRef,
  ]);

  const promoteToFullPlayback = useCallback(
    (seekTimeSec?: number) => {
      const video =
        videoRef.current ??
        activePreviewVideoRef.current ??
        heldPreviewRef.current?.video ??
        null;
      activePreviewVideoRef.current = null;
      heldPreviewRef.current = null;
      pausedForScrubRef.current = false;
      pendingScrubSpaceRef.current = false;
      playAttemptIdRef.current += 1;
      inFlightPreviewPlayRef.current = false;
      abortedPreviewPlayRef.current = false;
      clearHoverTimer();
      cancelPendingScrubRaf();
      commitScrubbing(false);
      coordinator.release(instanceId);
      coordinator.stopAll();

      if (phaseRef.current === "hover_preview") {
        queueFocusToVideoIfOverlayFocused(video);
      }

      if (video) {
        restoreMediaProperties(video);
        if (seekTimeSec !== undefined && Number.isFinite(seekTimeSec)) {
          const validDuration = readLiveDuration(video);
          if (validDuration !== null) {
            const clamped = Math.min(validDuration, Math.max(0, seekTimeSec));
            safelySetCurrentTime(video, clamped);
            setCurrentTimeSec(clamped);
          }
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
      queueFocusToVideoIfOverlayFocused,
      restoreMediaProperties,
      videoRef,
    ],
  );

  const activateFullPlayback = useCallback(() => {
    promoteToFullPlayback();
  }, [promoteToFullPlayback]);

  // Apply queued focus handoff synchronously after control/overlay transitions
  // so keyboard focus never drops to document.body and external focus is untouched.
  useLayoutEffect(() => {
    const target = pendingFocusTargetRef.current;
    if (!target) return;
    pendingFocusTargetRef.current = null;
    if (target === "activate_button" && phase === "hover_preview") {
      focusElementSafely(activateButtonRef.current);
      return;
    }
    if (target === "video" && phase !== "hover_preview") {
      focusElementSafely(videoRef.current);
    }
  }, [phase, videoRef]);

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

  // Cancel pending dwell or active hover preview immediately on scroll, wheel,
  // blur, or hidden tab so pending rAFs never jump frames mid-scroll.
  useEffect(() => {
    if (phase !== "hover_pending" && phase !== "hover_preview") return;
    const cancelOnScrollOrBlur = () => {
      if (
        phaseRef.current !== "hover_pending" &&
        phaseRef.current !== "hover_preview"
      ) {
        return;
      }
      pointerInsideStageRef.current = false;
      stopPreviewToIdle({ pauseVideo: true, resetTime: true });
    };
    const handleVisibility = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        cancelOnScrollOrBlur();
      }
    };
    window.addEventListener("scroll", cancelOnScrollOrBlur, {
      capture: true,
      passive: true,
    });
    window.addEventListener("wheel", cancelOnScrollOrBlur, { passive: true });
    window.addEventListener("blur", cancelOnScrollOrBlur);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("scroll", cancelOnScrollOrBlur, {
        capture: true,
      });
      window.removeEventListener("wheel", cancelOnScrollOrBlur);
      window.removeEventListener("blur", cancelOnScrollOrBlur);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [phase, stopPreviewToIdle]);

  // Reset metadata and tear down preview when source changes or preview disables.
  useEffect(() => {
    stopPreviewToIdle({ pauseVideo: true, resetTime: false });
    hoverBlockedUntilLeaveRef.current = false;
    const srcChanged =
      prevSrcKeyRef.current !== undefined && prevSrcKeyRef.current !== srcKey;
    prevSrcKeyRef.current = srcKey;
    const video = videoRef.current;
    const readyDuration =
      enabled && !srcChanged ? readLiveDuration(video) : null;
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
    const nextDuration = readLiveDuration(videoRef.current);
    durationRef.current = nextDuration;
    setDurationSec(nextDuration);
    if (nextDuration === null) {
      cancelPendingScrubRaf();
      commitScrubbing(false);
      pausedForScrubRef.current = false;
    }
  }, [cancelPendingScrubRaf, commitScrubbing, videoRef]);

  const handleEmptied = useCallback(() => {
    durationRef.current = null;
    setDurationSec(null);
    setCurrentTimeSec(0);
    stopPreviewToIdle({ pauseVideo: false, resetTime: false });
  }, [stopPreviewToIdle]);

  const handleStagePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      if (phaseRef.current === "idle" || phaseRef.current === "hover_pending") {
        clearHoverTimer();
        hoverBlockedUntilLeaveRef.current = true;
        if (phaseRef.current === "hover_pending") {
          commitPhase("idle");
        }
      }
    },
    [clearHoverTimer, commitPhase],
  );

  const handleStagePointerEnter = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      pointerInsideStageRef.current = true;
      if (
        !enabled ||
        reducedMotionRef.current ||
        hoverBlockedUntilLeaveRef.current ||
        phaseRef.current !== "idle"
      ) {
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
      pointerInsideStageRef.current = false;

      const stayingInCard = isNodeInside(cardRef?.current, event.relatedTarget);

      if (phaseRef.current === "hover_pending") {
        clearHoverTimer();
        commitPhase("idle");
        if (!stayingInCard) {
          hoverBlockedUntilLeaveRef.current = false;
        }
        return;
      }

      if (phaseRef.current === "hover_preview") {
        if (stayingInCard) {
          holdPreviewForCardActions();
        } else {
          hoverBlockedUntilLeaveRef.current = false;
          stopPreviewToIdle({ pauseVideo: true, resetTime: true });
        }
        return;
      }

      if (!stayingInCard) {
        hoverBlockedUntilLeaveRef.current = false;
      }

      if (phaseRef.current === "user_paused") {
        // Return to idle without resetting currentTime so the paused frame
        // remains intact (e.g. when moving down to annotate this frame).
        commitPhase("idle");
      }
    },
    [
      cardRef,
      clearHoverTimer,
      commitPhase,
      holdPreviewForCardActions,
      stopPreviewToIdle,
    ],
  );

  const handleCardPointerLeave = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      pointerInsideStageRef.current = false;
      hoverBlockedUntilLeaveRef.current = false;
      if (
        phaseRef.current === "hover_pending" ||
        phaseRef.current === "hover_preview" ||
        heldPreviewRef.current !== null
      ) {
        stopPreviewToIdle({ pauseVideo: true, resetTime: true });
        return;
      }
      if (phaseRef.current === "user_paused") {
        commitPhase("idle");
      }
    },
    [commitPhase, stopPreviewToIdle],
  );

  const pauseForActiveScrub = useCallback(() => {
    const video = videoRef.current;
    if (!video || phaseRef.current !== "hover_preview") return;
    if (!video.paused) {
      pausedForScrubRef.current = true;
      video.pause();
    } else if (inFlightPreviewPlayRef.current) {
      pausedForScrubRef.current = true;
    }
  }, [videoRef]);

  const handleScrubPointerEnter = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType !== "mouse" ||
        phaseRef.current !== "hover_preview"
      ) {
        return;
      }
      if (readLiveDuration(videoRef.current) === null) return;
      commitScrubbing(true);
      pauseForActiveScrub();
    },
    [commitScrubbing, pauseForActiveScrub, videoRef],
  );

  const handleScrubPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType !== "mouse" ||
        phaseRef.current !== "hover_preview"
      ) {
        return;
      }
      if (readLiveDuration(videoRef.current) === null) return;
      const trackEl = scrubTrackRef.current ?? event.currentTarget;
      const rect = trackEl.getBoundingClientRect();
      const ratio = computeScrubProgress(event.clientX, rect.left, rect.width);
      pendingScrubRatioRef.current = ratio;
      commitScrubbing(true);
      pauseForActiveScrub();

      if (scrubRafRef.current !== null) return;
      const flushScrub = () => {
        scrubRafRef.current = null;
        const nextRatio = pendingScrubRatioRef.current;
        pendingScrubRatioRef.current = null;
        if (nextRatio === null || phaseRef.current !== "hover_preview") {
          return;
        }
        const video = videoRef.current;
        const validDuration = readLiveDuration(video);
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
    [commitScrubbing, pauseForActiveScrub, videoRef],
  );

  const handleScrubPointerLeave = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      cancelPendingScrubRaf();
      commitScrubbing(false);
      const shouldResume = pausedForScrubRef.current;
      pausedForScrubRef.current = false;

      if (!shouldResume || phaseRef.current !== "hover_preview") {
        return;
      }
      const video = videoRef.current;
      if (!video) return;
      const stageEl = stageRef?.current ?? video.parentElement;
      // Only resume muted preview playback when moving back into the video
      // stage, not when exiting downward toward the card footer or outside.
      if (!isNodeInside(stageEl, event.relatedTarget)) {
        return;
      }
      startMutedPlaybackAttempt(video);
    },
    [
      cancelPendingScrubRaf,
      commitScrubbing,
      stageRef,
      startMutedPlaybackAttempt,
      videoRef,
    ],
  );

  const handleScrubClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      event.stopPropagation();
      const trackEl = scrubTrackRef.current ?? event.currentTarget;
      const rect = trackEl.getBoundingClientRect();
      const ratio = computeScrubProgress(event.clientX, rect.left, rect.width);
      const validDuration = readLiveDuration(videoRef.current);
      const targetTime =
        validDuration !== null
          ? computeScrubTimeSec(ratio, validDuration)
          : undefined;
      promoteToFullPlayback(targetTime);
    },
    [promoteToFullPlayback, videoRef],
  );

  const handleScrubBlur = useCallback(() => {
    pendingScrubSpaceRef.current = false;
  }, []);

  const handleScrubKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const video = videoRef.current;
      const validDuration = readLiveDuration(video);
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        promoteToFullPlayback(
          video && Number.isFinite(video.currentTime)
            ? video.currentTime
            : currentTimeSec,
        );
        return;
      }
      if (isSpaceKey(event.key)) {
        // Defer full-playback promotion until keyup so transferring focus onto
        // native <video controls> cannot receive Space keyup and immediately pause.
        event.preventDefault();
        event.stopPropagation();
        pendingScrubSpaceRef.current = true;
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
        pauseForActiveScrub();
        safelySetCurrentTime(video, nextTime);
        setCurrentTimeSec(nextTime);
      }
    },
    [currentTimeSec, pauseForActiveScrub, promoteToFullPlayback, videoRef],
  );

  const handleScrubKeyUp = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!isSpaceKey(event.key) || !pendingScrubSpaceRef.current) {
        return;
      }
      pendingScrubSpaceRef.current = false;
      event.preventDefault();
      event.stopPropagation();
      const video = videoRef.current;
      promoteToFullPlayback(
        video && Number.isFinite(video.currentTime)
          ? video.currentTime
          : currentTimeSec,
      );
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
    heldPreviewRef.current = null;
    pausedForScrubRef.current = false;
    pendingScrubSpaceRef.current = false;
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
      commitPhase(pointerInsideStageRef.current ? "user_paused" : "idle");
      return;
    }
    commitPhase("user_paused");
  }, [commitPhase, videoRef]);

  const handleVideoEnded = useCallback(() => {
    if (phaseRef.current !== "playing_full") {
      return;
    }
    commitPhase(pointerInsideStageRef.current ? "user_paused" : "idle");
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
      if (isSpaceKey(event.key)) {
        // When native controls are shown, let the browser's own Space keyup
        // handler toggle playback once without double-toggling; only cancel
        // any pending hover timer so it cannot preempt the native toggle.
        if (phaseRef.current === "hover_pending") {
          clearHoverTimer();
          hoverBlockedUntilLeaveRef.current = true;
          commitPhase("idle");
        }
        return;
      }
      if (
        event.key === "Enter" &&
        (phaseRef.current === "idle" ||
          phaseRef.current === "hover_pending" ||
          phaseRef.current === "hover_preview")
      ) {
        event.preventDefault();
        promoteToFullPlayback();
      }
    },
    [clearHoverTimer, commitPhase, promoteToFullPlayback],
  );

  return {
    activateButtonRef,
    activateFullPlayback,
    cancelPreview: stopPreviewToIdle,
    currentTimeSec,
    durationSec,
    handleCardPointerLeave,
    handleDurationChange: syncDurationFromElement,
    handleEmptied,
    handleLoadedMetadata: syncDurationFromElement,
    handleScrubBlur,
    handleScrubClick,
    handleScrubKeyDown,
    handleScrubKeyUp,
    handleScrubPointerEnter,
    handleScrubPointerLeave,
    handleScrubPointerMove,
    handleStagePointerDown,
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
    scrubTrackRef,
    showNativeControls: phase !== "hover_preview",
  };
}
