import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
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

const NATIVE_CONTROLS_MAX_HEIGHT_PX = 64;
const NATIVE_CONTROLS_MAX_RATIO = 0.35;
const SCRUB_END_EPSILON_SEC = 0.05;
const SCRUB_DEDUP_EPSILON_SEC = 0.01;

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
  /**
   * Freezes/cancels preview before frame capture without losing the pre-preview
   * baseline timestamp; returns a completion callback to run once capture finishes.
   */
  readonly beginFrameCapture: () => () => void;
  readonly cancelPreview: (options?: CancelPreviewOptions) => void;
  readonly currentTimeSec: number;
  readonly durationSec: number | null;
  readonly handleCardPointerEnter: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleCardPointerLeave: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleDurationChange: () => void;
  readonly handleEmptied: () => void;
  readonly handleLoadedMetadata: () => void;
  readonly handleScrubBlur: (event: FocusEvent<HTMLDivElement>) => void;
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
  readonly handleStagePointerMove: (
    event: PointerEvent<HTMLDivElement>,
  ) => void;
  readonly handleTimeUpdate: () => void;
  readonly handleVideoEnded: () => void;
  readonly handleVideoKeyDown: (event: KeyboardEvent<HTMLVideoElement>) => void;
  readonly handleVideoPause: () => void;
  readonly handleVideoPlay: () => void;
  readonly handleVideoRateChange: () => void;
  readonly handleVideoSeeked: () => void;
  readonly handleVideoSeeking: () => void;
  readonly handleVideoVolumeChange: () => void;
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

/**
 * Clamps scrub targets slightly inside the final frame boundary so seeking to
 * the right edge or pressing End repeatedly never hits EOS wrap-around or an
 * empty post-EOF frame while keeping currentTime, pill text, and Studio in sync.
 */
function resolveSafeScrubTime(
  targetSeconds: number,
  durationSec: number,
): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return 0;
  }
  const maxScrubSec =
    durationSec > SCRUB_END_EPSILON_SEC * 2
      ? Math.max(0, durationSec - SCRUB_END_EPSILON_SEC)
      : durationSec;
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) {
    return 0;
  }
  return Math.min(maxScrubSec, targetSeconds);
}

function isInNativeControlsZone(
  video: HTMLVideoElement | null,
  clientY: number,
): boolean {
  if (!video || !Number.isFinite(clientY)) return false;
  const rect = video.getBoundingClientRect();
  if (rect.height <= 0) return false;
  const controlsHeight = Math.min(
    NATIVE_CONTROLS_MAX_HEIGHT_PX,
    rect.height * NATIVE_CONTROLS_MAX_RATIO,
  );
  return clientY >= rect.bottom - controlsHeight;
}

function isVideoInFullscreen(
  video: HTMLVideoElement | null,
  card: HTMLDivElement | null | undefined,
): boolean {
  if (typeof document === "undefined") return false;
  const fsEl = document.fullscreenElement;
  if (!fsEl) return false;
  if (video && (fsEl === video || fsEl.contains(video))) return true;
  if (card && (fsEl === card || card.contains(fsEl))) return true;
  return false;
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
  const pointerInsideCardRef = useRef(false);
  const pointerInsideStageRef = useRef(false);
  const pointerInsideScrubberRef = useRef(false);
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
  const cleanupHeldOutsideListenerRef = useRef<(() => void) | null>(null);
  const capturingFrameRef = useRef(false);
  const pendingFocusTargetRef = useRef<PendingFocusTarget>(null);
  const prevSrcKeyRef = useRef<string | undefined>(undefined);
  const pendingInternalVolumeChangesRef = useRef(0);
  const expectedInternalMutedRef = useRef<boolean | null>(null);
  const expectedInternalVolumeRef = useRef<number | null>(null);
  const expectedInternalSeekRef = useRef<number | null>(null);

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

  const setInternalMuted = useCallback(
    (video: HTMLVideoElement, muted: boolean) => {
      if (video.muted !== muted) {
        pendingInternalVolumeChangesRef.current += 1;
        expectedInternalMutedRef.current = muted;
        expectedInternalVolumeRef.current = video.volume;
        video.muted = muted;
      }
    },
    [],
  );

  const setInternalCurrentTime = useCallback(
    (video: HTMLVideoElement, seconds: number) => {
      if (Math.abs(readValidCurrentTime(video) - seconds) > 0.001) {
        expectedInternalSeekRef.current = seconds;
      }
      safelySetCurrentTime(video, seconds);
    },
    [],
  );

  const restoreMediaProperties = useCallback(
    (video: HTMLVideoElement): number | null => {
      const saved = savedMediaStateRef.current;
      if (!saved) return null;
      setInternalMuted(video, saved.muted);
      video.loop = saved.loop;
      savedMediaStateRef.current = null;
      return saved.restoreTime;
    },
    [setInternalMuted],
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

  const detachHeldOutsideListener = useCallback(() => {
    if (cleanupHeldOutsideListenerRef.current) {
      cleanupHeldOutsideListenerRef.current();
      cleanupHeldOutsideListenerRef.current = null;
    }
  }, []);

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
      pointerInsideScrubberRef.current = false;
      detachHeldOutsideListener();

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
          setInternalCurrentTime(video, targetTime);
          setCurrentTimeSec(targetTime);
        }
      } else if (held && resetTime) {
        setInternalCurrentTime(held.video, held.restoreTime);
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
      detachHeldOutsideListener,
      instanceId,
      queueFocusToVideoIfOverlayFocused,
      restoreMediaProperties,
      setInternalCurrentTime,
      videoRef,
    ],
  );

  const armHeldRestore = useCallback(
    (held: HeldPreviewFrame) => {
      detachHeldOutsideListener();
      heldPreviewRef.current = held;
      coordinator.claim({
        id: instanceId,
        stop: () => stopPreviewToIdle({ pauseVideo: true, resetTime: true }),
      });
      // When a top-layer modal (<dialog>.showModal()) opens over the card,
      // background elements become inert and may not receive pointerleave.
      // Watch capture pointermove/pointerdown while holding so leaving the card
      // or interacting with the modal still restores the baseline timestamp.
      if (typeof window !== "undefined") {
        const handleOutsidePointer = (
          pointerEvent: globalThis.PointerEvent,
        ) => {
          if (capturingFrameRef.current || heldPreviewRef.current === null) {
            return;
          }
          const cardEl = cardRef?.current;
          if (!cardEl || !isNodeInside(cardEl, pointerEvent.target)) {
            pointerInsideCardRef.current = false;
            pointerInsideStageRef.current = false;
            stopPreviewToIdle({ pauseVideo: true, resetTime: true });
          }
        };
        window.addEventListener("pointermove", handleOutsidePointer, {
          capture: true,
          passive: true,
        });
        window.addEventListener("pointerdown", handleOutsidePointer, {
          capture: true,
          passive: true,
        });
        cleanupHeldOutsideListenerRef.current = () => {
          window.removeEventListener("pointermove", handleOutsidePointer, {
            capture: true,
          });
          window.removeEventListener("pointerdown", handleOutsidePointer, {
            capture: true,
          });
        };
      }
    },
    [
      cardRef,
      coordinator,
      detachHeldOutsideListener,
      instanceId,
      stopPreviewToIdle,
    ],
  );

  const holdPreviewForCardActions = useCallback(() => {
    const video = videoRef.current ?? activePreviewVideoRef.current;
    clearHoverTimer();
    cancelPendingScrubRaf();
    commitScrubbing(false);
    pausedForScrubRef.current = false;
    pendingScrubSpaceRef.current = false;
    pointerInsideScrubberRef.current = false;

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
    armHeldRestore({ restoreTime, video });
  }, [
    armHeldRestore,
    cancelPendingScrubRaf,
    clearHoverTimer,
    commitPhase,
    commitScrubbing,
    coordinator,
    instanceId,
    queueFocusToVideoIfOverlayFocused,
    restoreMediaProperties,
    videoRef,
  ]);

  const beginFrameCapture = useCallback(() => {
    const video =
      videoRef.current ??
      activePreviewVideoRef.current ??
      heldPreviewRef.current?.video ??
      null;
    let savedRestore: HeldPreviewFrame | null = heldPreviewRef.current;

    if (phaseRef.current === "hover_preview" && video) {
      const restoreTime = savedMediaStateRef.current?.restoreTime ?? 0;
      savedRestore = { restoreTime, video };
      stopPreviewToIdle({ pauseVideo: false, resetTime: false });
    } else if (phaseRef.current === "hover_pending") {
      stopPreviewToIdle({ pauseVideo: false, resetTime: false });
    } else if (savedRestore) {
      detachHeldOutsideListener();
      heldPreviewRef.current = null;
      coordinator.release(instanceId);
    }

    if (!savedRestore) {
      return () => {};
    }

    capturingFrameRef.current = true;
    let completed = false;
    return () => {
      if (completed) return;
      completed = true;
      capturingFrameRef.current = false;
      if (
        phaseRef.current === "playing_full" ||
        phaseRef.current === "user_paused"
      ) {
        return;
      }
      if (!pointerInsideCardRef.current) {
        setInternalCurrentTime(savedRestore.video, savedRestore.restoreTime);
        setCurrentTimeSec(savedRestore.restoreTime);
        return;
      }
      // Pointer is still inside the card (e.g. resting on the Annotate button);
      // arm held restore so moving off the card or into the Studio dialog
      // restores the original baseline timestamp automatically.
      armHeldRestore(savedRestore);
    };
  }, [
    armHeldRestore,
    coordinator,
    detachHeldOutsideListener,
    instanceId,
    setInternalCurrentTime,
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
        hoverBlockedUntilLeaveRef.current = true;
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
              hoverBlockedUntilLeaveRef.current = true;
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
      readLiveDuration(video) === null ||
      isVideoInFullscreen(video, cardRef?.current) ||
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
    detachHeldOutsideListener();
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

    setInternalMuted(video, true);
    video.loop = true;
    activePreviewVideoRef.current = video;
    pausedForScrubRef.current = false;
    pointerInsideScrubberRef.current = false;
    commitPhase("hover_preview");
    setCurrentTimeSec(readValidCurrentTime(video));
    startMutedPlaybackAttempt(video);
  }, [
    cardRef,
    commitPhase,
    coordinator,
    detachHeldOutsideListener,
    enabled,
    instanceId,
    setInternalMuted,
    startMutedPlaybackAttempt,
    stopPreviewToIdle,
    videoRef,
  ]);

  const scheduleHoverDwell = useCallback(() => {
    if (
      !enabled ||
      reducedMotionRef.current ||
      hoverBlockedUntilLeaveRef.current ||
      phaseRef.current !== "idle" ||
      readLiveDuration(videoRef.current) === null ||
      isVideoInFullscreen(videoRef.current, cardRef?.current)
    ) {
      return;
    }
    clearHoverTimer();
    commitPhase("hover_pending");
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      startHoverPreview();
    }, dwellMs);
  }, [
    cardRef,
    clearHoverTimer,
    commitPhase,
    dwellMs,
    enabled,
    startHoverPreview,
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
      detachHeldOutsideListener();
      heldPreviewRef.current = null;
      pausedForScrubRef.current = false;
      pendingScrubSpaceRef.current = false;
      pointerInsideScrubberRef.current = false;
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
            const safeTime = resolveSafeScrubTime(seekTimeSec, validDuration);
            setInternalCurrentTime(video, safeTime);
            setCurrentTimeSec(safeTime);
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
      detachHeldOutsideListener,
      instanceId,
      queueFocusToVideoIfOverlayFocused,
      restoreMediaProperties,
      setInternalCurrentTime,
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

  // Suppress hover preview whenever the video enters native fullscreen.
  useEffect(() => {
    const handleFullscreen = () => {
      const video = videoRef.current;
      if (!isVideoInFullscreen(video, cardRef?.current)) {
        return;
      }
      hoverBlockedUntilLeaveRef.current = true;
      stopPreviewToIdle({ pauseVideo: false, resetTime: false });
    };
    const handleWebkitFullscreen = () => {
      hoverBlockedUntilLeaveRef.current = true;
      stopPreviewToIdle({ pauseVideo: false, resetTime: false });
    };
    if (typeof document !== "undefined") {
      document.addEventListener("fullscreenchange", handleFullscreen);
    }
    const video = videoRef.current;
    video?.addEventListener("webkitbeginfullscreen", handleWebkitFullscreen);
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("fullscreenchange", handleFullscreen);
      }
      video?.removeEventListener(
        "webkitbeginfullscreen",
        handleWebkitFullscreen,
      );
    };
  }, [cardRef, stopPreviewToIdle, videoRef]);

  // Cancel pending dwell or active hover preview immediately on scroll, wheel,
  // blur, or hidden tab, suppressing synthetic pointerover re-entry on scroll.
  useEffect(() => {
    if (phase !== "hover_pending" && phase !== "hover_preview") return;
    const cancelOnScroll = () => {
      if (
        phaseRef.current !== "hover_pending" &&
        phaseRef.current !== "hover_preview"
      ) {
        return;
      }
      hoverBlockedUntilLeaveRef.current = true;
      pointerInsideStageRef.current = false;
      stopPreviewToIdle({ pauseVideo: true, resetTime: true });
    };
    const cancelOnBlurOrHide = () => {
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
        cancelOnBlurOrHide();
      }
    };
    window.addEventListener("scroll", cancelOnScroll, {
      capture: true,
      passive: true,
    });
    window.addEventListener("wheel", cancelOnScroll, { passive: true });
    window.addEventListener("blur", cancelOnBlurOrHide);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("scroll", cancelOnScroll, {
        capture: true,
      });
      window.removeEventListener("wheel", cancelOnScroll);
      window.removeEventListener("blur", cancelOnBlurOrHide);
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
      // If metadata becomes invalid while previewing/scrubbing, exit cleanly to
      // idle (handing focus back from any unmounting scrubber to <video>) and
      // suppress synthetic pointerover re-entry until the pointer leaves.
      if (
        phaseRef.current === "hover_preview" ||
        phaseRef.current === "hover_pending"
      ) {
        hoverBlockedUntilLeaveRef.current = true;
      }
      stopPreviewToIdle({ pauseVideo: true, resetTime: false });
    }
  }, [stopPreviewToIdle, videoRef]);

  const handleEmptied = useCallback(() => {
    durationRef.current = null;
    setDurationSec(null);
    setCurrentTimeSec(0);
    if (
      phaseRef.current === "hover_preview" ||
      phaseRef.current === "hover_pending"
    ) {
      hoverBlockedUntilLeaveRef.current = true;
    }
    stopPreviewToIdle({ pauseVideo: false, resetTime: false });
  }, [stopPreviewToIdle]);

  const suppressHoverForNativeControl = useCallback(() => {
    if (phaseRef.current === "hover_preview") return;
    if (
      !pointerInsideCardRef.current &&
      !isVideoInFullscreen(videoRef.current, cardRef?.current)
    ) {
      return;
    }
    clearHoverTimer();
    hoverBlockedUntilLeaveRef.current = true;
    if (phaseRef.current === "hover_pending") {
      commitPhase("idle");
    }
  }, [cardRef, clearHoverTimer, commitPhase, videoRef]);

  const handleVideoSeeking = useCallback(() => {
    const video = videoRef.current;
    if (
      expectedInternalSeekRef.current !== null &&
      video &&
      Math.abs(video.currentTime - expectedInternalSeekRef.current) < 0.15
    ) {
      return;
    }
    suppressHoverForNativeControl();
  }, [suppressHoverForNativeControl, videoRef]);

  const handleVideoSeeked = useCallback(() => {
    const video = videoRef.current;
    if (
      expectedInternalSeekRef.current !== null &&
      video &&
      Math.abs(video.currentTime - expectedInternalSeekRef.current) < 0.15
    ) {
      expectedInternalSeekRef.current = null;
      return;
    }
    expectedInternalSeekRef.current = null;
    suppressHoverForNativeControl();
  }, [suppressHoverForNativeControl, videoRef]);

  const handleVideoVolumeChange = useCallback(() => {
    const video = videoRef.current;
    if (
      pendingInternalVolumeChangesRef.current > 0 &&
      video &&
      expectedInternalMutedRef.current !== null &&
      video.muted === expectedInternalMutedRef.current &&
      (expectedInternalVolumeRef.current === null ||
        video.volume === expectedInternalVolumeRef.current)
    ) {
      pendingInternalVolumeChangesRef.current -= 1;
      if (pendingInternalVolumeChangesRef.current === 0) {
        expectedInternalMutedRef.current = null;
        expectedInternalVolumeRef.current = null;
      }
      return;
    }
    pendingInternalVolumeChangesRef.current = 0;
    expectedInternalMutedRef.current = null;
    expectedInternalVolumeRef.current = null;
    suppressHoverForNativeControl();
  }, [suppressHoverForNativeControl, videoRef]);

  const handleVideoRateChange = useCallback(() => {
    suppressHoverForNativeControl();
  }, [suppressHoverForNativeControl]);

  const handleCardPointerEnter = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      pointerInsideCardRef.current = true;
    },
    [],
  );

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
      pointerInsideCardRef.current = true;
      pointerInsideStageRef.current = true;
      if (phaseRef.current === "idle" && !videoRef.current?.seeking) {
        expectedInternalSeekRef.current = null;
      }
      if (event.buttons !== 0) {
        return;
      }
      if (
        phaseRef.current === "idle" &&
        isInNativeControlsZone(videoRef.current, event.clientY)
      ) {
        return;
      }
      scheduleHoverDwell();
    },
    [scheduleHoverDwell, videoRef],
  );

  const handleStagePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      if (phaseRef.current !== "idle" && phaseRef.current !== "hover_pending") {
        return;
      }
      if (event.buttons !== 0) {
        if (phaseRef.current === "hover_pending") {
          clearHoverTimer();
          commitPhase("idle");
        }
        return;
      }
      const inControls = isInNativeControlsZone(
        videoRef.current,
        event.clientY,
      );
      if (inControls) {
        if (phaseRef.current === "hover_pending") {
          clearHoverTimer();
          commitPhase("idle");
        }
        return;
      }
      if (phaseRef.current === "idle") {
        scheduleHoverDwell();
      }
    },
    [clearHoverTimer, commitPhase, scheduleHoverDwell, videoRef],
  );

  const handleStagePointerLeave = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "mouse") return;
      pointerInsideStageRef.current = false;
      pointerInsideScrubberRef.current = false;

      const stayingInCard = isNodeInside(cardRef?.current, event.relatedTarget);
      if (!stayingInCard) {
        pointerInsideCardRef.current = false;
      }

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
      pointerInsideCardRef.current = false;
      pointerInsideStageRef.current = false;
      pointerInsideScrubberRef.current = false;
      hoverBlockedUntilLeaveRef.current = false;
      if (capturingFrameRef.current) {
        return;
      }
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
    // Disable looping while frame-locked on the scrubber so seeking near or at
    // the right end never wraps around to 00:00 in Chromium.
    video.loop = false;
    if (!video.paused) {
      pausedForScrubRef.current = true;
      video.pause();
    } else if (inFlightPreviewPlayRef.current) {
      pausedForScrubRef.current = true;
    } else {
      pausedForScrubRef.current = true;
    }
  }, [videoRef]);

  const applyScrubSeek = useCallback(
    (video: HTMLVideoElement, rawTargetSec: number, validDuration: number) => {
      const safeTarget = resolveSafeScrubTime(rawTargetSec, validDuration);
      if (
        Math.abs(readValidCurrentTime(video) - safeTarget) >=
        SCRUB_DEDUP_EPSILON_SEC
      ) {
        setInternalCurrentTime(video, safeTarget);
      }
      setCurrentTimeSec(safeTarget);
    },
    [setInternalCurrentTime],
  );

  const handleScrubPointerEnter = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (
        event.pointerType !== "mouse" ||
        phaseRef.current !== "hover_preview"
      ) {
        return;
      }
      if (readLiveDuration(videoRef.current) === null) return;
      const trackEl = scrubTrackRef.current;
      if (trackEl) {
        const trackRect = trackEl.getBoundingClientRect();
        if (trackRect.height > 0 && event.clientY > trackRect.bottom) {
          return;
        }
      }
      pointerInsideScrubberRef.current = true;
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
      // Once the pointer drops below the visible track toward the footer bar,
      // freeze the currently scrubbed frame instead of letting diagonal exit
      // travel across the bottom padding drift the timestamp.
      if (rect.height > 0 && event.clientY > rect.bottom) {
        cancelPendingScrubRaf();
        pointerInsideScrubberRef.current = false;
        commitScrubbing(false);
        return;
      }
      pointerInsideScrubberRef.current = true;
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
        const rawTarget = computeScrubTimeSec(nextRatio, validDuration);
        applyScrubSeek(video, rawTarget, validDuration);
      };

      if (typeof requestAnimationFrame === "function") {
        scrubRafRef.current = requestAnimationFrame(flushScrub);
      } else {
        flushScrub();
      }
    },
    [
      applyScrubSeek,
      cancelPendingScrubRaf,
      commitScrubbing,
      pauseForActiveScrub,
      videoRef,
    ],
  );

  const handleScrubPointerLeave = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      cancelPendingScrubRaf();
      pointerInsideScrubberRef.current = false;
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
      video.loop = true;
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
          ? resolveSafeScrubTime(
              computeScrubTimeSec(ratio, validDuration),
              validDuration,
            )
          : undefined;
      promoteToFullPlayback(targetTime);
    },
    [promoteToFullPlayback, videoRef],
  );

  const handleScrubBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      pendingScrubSpaceRef.current = false;
      if (
        !pausedForScrubRef.current ||
        pointerInsideScrubberRef.current ||
        phaseRef.current !== "hover_preview" ||
        !pointerInsideStageRef.current
      ) {
        return;
      }
      const video = videoRef.current;
      if (!video) return;
      const stageEl = stageRef?.current ?? video.parentElement;
      const movingToCardFooter =
        isNodeInside(cardRef?.current, event.relatedTarget) &&
        !isNodeInside(stageEl, event.relatedTarget);
      if (movingToCardFooter) {
        return;
      }
      pausedForScrubRef.current = false;
      video.loop = true;
      startMutedPlaybackAttempt(video);
    },
    [cardRef, stageRef, startMutedPlaybackAttempt, videoRef],
  );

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
        applyScrubSeek(video, nextTime, validDuration);
      }
    },
    [
      applyScrubSeek,
      currentTimeSec,
      pauseForActiveScrub,
      promoteToFullPlayback,
      videoRef,
    ],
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
    detachHeldOutsideListener();
    heldPreviewRef.current = null;
    pausedForScrubRef.current = false;
    pendingScrubSpaceRef.current = false;
    pointerInsideScrubberRef.current = false;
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
    detachHeldOutsideListener,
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
    if (
      phaseRef.current !== "hover_preview" ||
      isScrubbingRef.current ||
      pausedForScrubRef.current
    ) {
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
    beginFrameCapture,
    cancelPreview: stopPreviewToIdle,
    currentTimeSec,
    durationSec,
    handleCardPointerEnter,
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
    handleStagePointerMove,
    handleTimeUpdate,
    handleVideoEnded,
    handleVideoKeyDown,
    handleVideoPause,
    handleVideoPlay,
    handleVideoRateChange,
    handleVideoSeeked,
    handleVideoSeeking,
    handleVideoVolumeChange,
    isScrubbing,
    phase,
    reducedMotion,
    scrubTrackRef,
    showNativeControls: phase !== "hover_preview",
  };
}
