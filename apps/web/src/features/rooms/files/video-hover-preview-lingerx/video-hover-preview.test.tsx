import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import { MessageFileAttachment } from "../message-file-attachment";
import { MediaAnnotationHost } from "../../media-annotation-lingerx/media-annotation-context";
import type { MediaAnnotationComposerBridge } from "../../media-annotation-lingerx/media-annotation-types";
import * as videoCaptureModule from "../../media-annotation-lingerx/media-annotation-video-capture";

import {
  HOVER_PREVIEW_DWELL_MS,
  VideoHoverPreviewOverlay,
  computePlaybackProgressRatio,
  computeScrubProgress,
  computeScrubTimeSec,
  createHoverPreviewCoordinator,
  formatVideoDuration,
  formatVideoTimestamp,
  useVideoHoverPreview,
  videoHoverPreviewCoordinator,
  videoHoverPreviewMessages,
  type HoverPreviewCoordinator,
} from "./index";

interface MockMediaQueryController {
  setMatches(next: boolean): void;
}

function stubMatchMedia(initialMatches = false): MockMediaQueryController {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      addEventListener: (
        _type: string,
        cb: (event: MediaQueryListEvent) => void,
      ) => {
        listeners.add(cb);
      },
      addListener: (cb: (event: MediaQueryListEvent) => void) => {
        listeners.add(cb);
      },
      dispatchEvent: () => true,
      get matches() {
        return matches;
      },
      media: query,
      onchange: null,
      removeEventListener: (
        _type: string,
        cb: (event: MediaQueryListEvent) => void,
      ) => {
        listeners.delete(cb);
      },
      removeListener: (cb: (event: MediaQueryListEvent) => void) => {
        listeners.delete(cb);
      },
    })),
  );
  return {
    setMatches(next: boolean) {
      matches = next;
      const event = { matches: next } as MediaQueryListEvent;
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

function configureVideoElement(
  video: HTMLVideoElement,
  options: {
    duration?: number;
    playImpl?: () => Promise<void>;
    readyState?: number;
  } = {},
) {
  let currentTime = 0;
  let paused = true;
  let duration = options.duration ?? 18.4;
  let readyState = options.readyState ?? 1;

  Object.defineProperties(video, {
    currentTime: {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
    },
    duration: {
      configurable: true,
      get: () => duration,
    },
    paused: {
      configurable: true,
      get: () => paused,
    },
    readyState: {
      configurable: true,
      get: () => readyState,
    },
  });

  const playSpy = vi.spyOn(video, "play").mockImplementation(() => {
    if (options.playImpl) {
      return options.playImpl();
    }
    paused = false;
    return Promise.resolve();
  });
  const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => {
    paused = true;
  });

  return {
    getCurrentTime: () => currentTime,
    isPaused: () => paused,
    pauseSpy,
    playSpy,
    setDuration: (value: number) => {
      duration = value;
    },
    setPaused: (value: boolean) => {
      paused = value;
    },
    setReadyState: (value: number) => {
      readyState = value;
    },
  };
}

function makeRect(
  left: number,
  width: number,
  top = 272,
  height = 28,
): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    toJSON: () => ({}),
    top,
    width,
    x: left,
    y: top,
  };
}

function Harness({
  coordinator,
  enabled = true,
  filename = "demo.mp4",
  onCaptureStart,
  showFooterAction = false,
  srcKey = "blob:demo",
  testIdPrefix = "vid",
  videoTabIndex,
}: {
  coordinator?: HoverPreviewCoordinator;
  enabled?: boolean;
  filename?: string;
  onCaptureStart?: (
    session: ReturnType<
      ReturnType<typeof useVideoHoverPreview>["beginFrameCapture"]
    >,
  ) => void;
  showFooterAction?: boolean;
  srcKey?: string;
  testIdPrefix?: string;
  videoTabIndex?: number;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const controller = useVideoHoverPreview({
    cardRef,
    coordinator,
    enabled,
    srcKey,
    stageRef,
    videoRef,
  });

  return (
    <div
      data-testid={`${testIdPrefix}-card`}
      onPointerEnter={controller.handleCardPointerEnter}
      onPointerLeave={controller.handleCardPointerLeave}
      ref={cardRef}
    >
      <div
        data-testid={`${testIdPrefix}-stage`}
        data-video-preview-phase={controller.phase}
        onPointerDown={controller.handleStagePointerDown}
        onPointerEnter={controller.handleStagePointerEnter}
        onPointerLeave={controller.handleStagePointerLeave}
        onPointerMove={controller.handleStagePointerMove}
        ref={stageRef}
      >
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <video
          aria-label={filename}
          controls={controller.showNativeControls}
          onDurationChange={controller.handleDurationChange}
          onEmptied={controller.handleEmptied}
          onEnded={controller.handleVideoEnded}
          onKeyDown={controller.handleVideoKeyDown}
          onLoadedMetadata={controller.handleLoadedMetadata}
          onPause={controller.handleVideoPause}
          onPlay={controller.handleVideoPlay}
          onRateChange={controller.handleVideoRateChange}
          onSeeked={controller.handleVideoSeeked}
          onSeeking={controller.handleVideoSeeking}
          onTimeUpdate={controller.handleTimeUpdate}
          onVolumeChange={controller.handleVideoVolumeChange}
          playsInline
          preload="metadata"
          ref={videoRef}
          src={srcKey}
          tabIndex={videoTabIndex}
        />
        <VideoHoverPreviewOverlay
          activateButtonRef={controller.activateButtonRef}
          currentTimeSec={controller.currentTimeSec}
          durationSec={controller.durationSec}
          filename={filename}
          isScrubbing={controller.isScrubbing}
          onActivateFullPlayback={controller.activateFullPlayback}
          onScrubBlur={controller.handleScrubBlur}
          onScrubClick={controller.handleScrubClick}
          onScrubKeyDown={controller.handleScrubKeyDown}
          onScrubKeyUp={controller.handleScrubKeyUp}
          onScrubPointerEnter={controller.handleScrubPointerEnter}
          onScrubPointerLeave={controller.handleScrubPointerLeave}
          onScrubPointerMove={controller.handleScrubPointerMove}
          phase={controller.phase}
          scrubTrackRef={controller.scrubTrackRef}
        />
      </div>
      {showFooterAction ? (
        <button
          data-testid={`${testIdPrefix}-footer-action`}
          onClick={() => {
            if (onCaptureStart) {
              onCaptureStart(controller.beginFrameCapture());
            }
          }}
          type="button"
        >
          Footer action
        </button>
      ) : null}
    </div>
  );
}

afterEach(async () => {
  cleanup();
  videoHoverPreviewCoordinator.stopAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await setLanguage("en");
});

describe("video-hover-preview-format", () => {
  it("formats durations cleanly and rejects invalid or non-positive numbers", () => {
    expect(formatVideoDuration(18)).toBe("0:18");
    expect(formatVideoDuration(18.9)).toBe("0:18");
    expect(formatVideoDuration(65)).toBe("1:05");
    expect(formatVideoDuration(3849)).toBe("1:04:09");
    expect(formatVideoDuration(0.4)).toBe("0:01");

    expect(formatVideoDuration(0)).toBeNull();
    expect(formatVideoDuration(-5)).toBeNull();
    expect(formatVideoDuration(Number.NaN)).toBeNull();
    expect(formatVideoDuration(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatVideoDuration(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  it("formats timestamps and clamps scrub progress and seek times", () => {
    expect(formatVideoTimestamp(0)).toBe("0:00");
    expect(formatVideoTimestamp(-4)).toBe("0:00");
    expect(formatVideoTimestamp(Number.NaN)).toBe("0:00");
    expect(formatVideoTimestamp(18.7)).toBe("0:18");
    expect(formatVideoTimestamp(3849)).toBe("1:04:09");

    expect(computeScrubProgress(50, 0, 200)).toBe(0.25);
    expect(computeScrubProgress(-40, 0, 200)).toBe(0);
    expect(computeScrubProgress(400, 0, 200)).toBe(1);
    expect(computeScrubProgress(50, 0, 0)).toBe(0);
    expect(computeScrubProgress(Number.NaN, 0, 200)).toBe(0);

    expect(computeScrubTimeSec(0.5, 20)).toBe(10);
    expect(computeScrubTimeSec(-1, 20)).toBe(0);
    expect(computeScrubTimeSec(2, 20)).toBe(20);
    expect(computeScrubTimeSec(0.5, Number.NaN)).toBe(0);

    expect(computePlaybackProgressRatio(9, 18)).toBe(0.5);
    expect(computePlaybackProgressRatio(25, 18)).toBe(1);
    expect(computePlaybackProgressRatio(-1, 18)).toBe(0);
    expect(computePlaybackProgressRatio(5, null)).toBe(0);
  });
});

describe("hover-preview-coordinator", () => {
  it("enforces single active preview and handles visibilitychange and blur", () => {
    const coordinator = createHoverPreviewCoordinator();
    const stopA = vi.fn(() => {
      coordinator.release("a");
    });
    const stopB = vi.fn(() => {
      coordinator.release("b");
    });

    coordinator.claim({ id: "a", stop: stopA });
    expect(coordinator.getActiveId()).toBe("a");

    // Claiming B stops A and keeps B active even if A's stop calls release("a").
    coordinator.claim({ id: "b", stop: stopB });
    expect(stopA).toHaveBeenCalledOnce();
    expect(coordinator.getActiveId()).toBe("b");

    // Releasing a stale ID does not affect B.
    coordinator.release("a");
    expect(coordinator.getActiveId()).toBe("b");

    // Document hidden immediately stops B.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(stopB).toHaveBeenCalledOnce();
    expect(coordinator.getActiveId()).toBeNull();

    // Window blur immediately stops active preview.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    const stopC = vi.fn();
    coordinator.claim({ id: "c", stop: stopC });
    window.dispatchEvent(new Event("blur"));
    expect(stopC).toHaveBeenCalledOnce();
    expect(coordinator.getActiveId()).toBeNull();
  });
});

describe("useVideoHoverPreview and VideoHoverPreviewOverlay", () => {
  it("debounces mouse hover by 180ms, starts muted preview, and cancels cleanly on early leave or scroll", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 18.4 });

    fireEvent.loadedMetadata(video);
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:18");
    expect(video).toHaveAttribute("controls");

    // Leave before 180ms: no playback.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS - 30);
    });
    expect(media.playSpy).not.toHaveBeenCalled();
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(media.playSpy).not.toHaveBeenCalled();
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    // Scroll within 180ms: cancels pending preview without playing and suppresses
    // re-entry until the pointer leaves the card (Round 2 P2-3).
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    window.dispatchEvent(new Event("scroll"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(media.playSpy).not.toHaveBeenCalled();
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    // Full card exit clears scroll suppression; full 180ms dwell enters hover_preview.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");
    expect(media.playSpy).toHaveBeenCalledOnce();
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video).not.toHaveAttribute("controls");
    expect(screen.getByTestId("video-hover-preview-badge")).toHaveTextContent(
      "Silent preview",
    );
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:00 / 0:18");

    // Leaving stops preview, resets currentTime to baseline 0, restores muted/loop/controls.
    video.currentTime = 7.2;
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.pauseSpy).toHaveBeenCalledOnce();
    expect(video.currentTime).toBe(0);
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);
    expect(video).toHaveAttribute("controls");
    expect(coordinator.getActiveId()).toBeNull();
  });

  it("cancels pending 180ms dwell on immediate pointerdown so quick click enters full unmuted playback (P1-1)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 18 });
    fireEvent.loadedMetadata(video);

    // Pointer enters, then user clicks within 50ms before dwell timer expires.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    fireEvent.pointerDown(stage, { button: 0, pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    // 250ms later (>180ms dwell), hover_preview must NOT have preempted the click.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.playSpy).not.toHaveBeenCalled();
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);
    expect(video).toHaveAttribute("controls");

    // Native browser play event arrives at ~300ms -> clean playing_full.
    media.setPaused(false);
    video.currentTime = 1.2;
    fireEvent.play(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);

    // Moving pointer off the card must keep playing_full uninterrupted.
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(media.pauseSpy).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(1.2);
  });

  it("defers Space on native-controls video to the browser without double-toggling while supporting Enter and scrubber Space keyup (P1-2)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} videoTabIndex={0} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    // Pressing Space while hover_pending cancels the dwell timer without
    // calling play() or preventDefault(), so native keyup toggles once.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    const spaceKeyDown = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: " ",
    });
    act(() => {
      video.dispatchEvent(spaceKeyDown);
    });
    expect(spaceKeyDown.defaultPrevented).toBe(false);
    expect(media.playSpy).not.toHaveBeenCalled();
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    // Native Space keyup fires browser play -> stays in playing_full.
    media.setPaused(false);
    fireEvent.play(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(media.pauseSpy).not.toHaveBeenCalled();

    // Reset back to idle via pause + leave, then verify Enter promotes cleanly.
    media.setPaused(true);
    fireEvent.pause(video);
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    fireEvent.keyDown(video, { key: "Enter" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(media.playSpy).toHaveBeenCalledOnce();

    // Scrubber Space activates on keyup (never keydown) so focus handoff to
    // <video controls> cannot receive Space keyup and immediately pause.
    media.setPaused(true);
    fireEvent.pause(video);
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    fireEvent.keyDown(scrubber, { key: " " });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");
    fireEvent.keyUp(scrubber, { key: " " });
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(video.muted).toBe(false);
  });

  it("enforces mutual exclusion across multiple videos when hovering from video A to video B", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(
      <>
        <Harness
          coordinator={coordinator}
          filename="clip-a.mp4"
          srcKey="blob:a"
          testIdPrefix="a"
        />
        <Harness
          coordinator={coordinator}
          filename="clip-b.mp4"
          srcKey="blob:b"
          testIdPrefix="b"
        />
      </>,
    );

    const stageA = screen.getByTestId("a-stage");
    const stageB = screen.getByTestId("b-stage");
    const videoA = screen.getByLabelText<HTMLVideoElement>("clip-a.mp4");
    const videoB = screen.getByLabelText<HTMLVideoElement>("clip-b.mp4");
    const mediaA = configureVideoElement(videoA, { duration: 20 });
    const mediaB = configureVideoElement(videoB, { duration: 15 });

    fireEvent.loadedMetadata(videoA);
    fireEvent.loadedMetadata(videoB);

    fireEvent.pointerEnter(stageA, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stageA).toHaveAttribute("data-video-preview-phase", "hover_preview");
    videoA.currentTime = 5;

    // Hover B without leaving A first (or fast switch): B stops and resets A.
    fireEvent.pointerEnter(stageB, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stageA).toHaveAttribute("data-video-preview-phase", "idle");
    expect(mediaA.pauseSpy).toHaveBeenCalledOnce();
    expect(videoA.currentTime).toBe(0);
    expect(videoA.muted).toBe(false);
    expect(stageB).toHaveAttribute("data-video-preview-phase", "hover_preview");
    expect(mediaB.playSpy).toHaveBeenCalledOnce();
    expect(videoB.muted).toBe(true);
  });

  it("preserves prior paused playback position across a second hover preview and exit (P2-1)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 30 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    video.currentTime = 6.5;

    // Click overlay button -> enters playing_full with sound & native controls.
    fireEvent.click(screen.getByTestId("video-hover-preview-activate"));
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);
    expect(video).toHaveAttribute("controls");
    expect(
      screen.queryByTestId("video-hover-preview-badge"),
    ).not.toBeInTheDocument();

    // Pointer leave during playing_full must NOT pause or reset currentTime.
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(media.pauseSpy).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(6.5);

    // User re-enters and pauses playback -> user_paused must not auto-replay.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    media.setPaused(true);
    fireEvent.pause(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "user_paused");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "user_paused");
    expect(media.playSpy).toHaveBeenCalledTimes(1);

    // Leaving from user_paused returns to idle WITHOUT resetting currentTime.
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.currentTime).toBe(6.5);

    // Second hover snapshots 6.5s baseline, previews forward to 14s, then
    // leaving restores 6.5s instead of wiping back to 0.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");
    video.currentTime = 14;

    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.currentTime).toBe(6.5);
  });

  it("computes scrub ratio from the inner track bounds, locks frame while scrubbing, resumes on return to stage, and cancels rAF on active scroll (P2-3, P2-4, P2-5)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafCallbacks.set(id, cb);
        return id;
      }),
    );
    const cancelRafSpy = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal("cancelAnimationFrame", cancelRafSpy);

    render(<Harness coordinator={coordinator} showFooterAction />);
    const stage = screen.getByTestId("vid-stage");
    const footerAction = screen.getByTestId("vid-footer-action");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(media.playSpy).toHaveBeenCalledTimes(1);

    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    // Outer scrubber has 14px padding on each side (left: 100, width: 200);
    // inner visible track spans left: 114, width: 172 (390px narrow layout).
    vi.spyOn(scrubber, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200),
    );
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(114, 172),
    );

    // Entering scrub rail pauses muted preview so frame and timestamp stay locked (P2-5).
    fireEvent.pointerEnter(scrubber, { pointerType: "mouse" });
    expect(media.pauseSpy).toHaveBeenCalledTimes(1);

    // Pointer inside left outer padding (x=104 < track.left=114) clamps to exact 0:00 (P2-4).
    fireEvent.pointerMove(scrubber, { clientX: 104, pointerType: "mouse" });
    act(() => {
      for (const [, cb] of [...rafCallbacks]) {
        rafCallbacks.clear();
        cb(16);
      }
    });
    expect(video.currentTime).toBe(0);

    // Rapid moves coalesce into one rAF and map exact track midpoint (114 + 86 = 200) -> 50% (10s).
    fireEvent.pointerMove(scrubber, { clientX: 150, pointerType: "mouse" });
    fireEvent.pointerMove(scrubber, { clientX: 200, pointerType: "mouse" });
    expect(rafCallbacks.size).toBe(1);
    act(() => {
      for (const [, cb] of [...rafCallbacks]) {
        rafCallbacks.clear();
        cb(32);
      }
    });
    expect(video.currentTime).toBe(10);
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:10 / 0:20");

    // Right edge of visible track (114 + 172 = 286) clamps 1ms inside final
    // frame (19.999s for 20s clip -> 0:20 / 0:20) with loop=false so Chromium
    // decodes the true final frame without wrapping to 0 (Round 2 P1-2, Round 3 P2-1).
    fireEvent.pointerMove(scrubber, {
      clientX: 286,
      clientY: 280,
      pointerType: "mouse",
    });
    act(() => {
      for (const [, cb] of [...rafCallbacks]) {
        rafCallbacks.clear();
        cb(48);
      }
    });
    expect(video.loop).toBe(false);
    expect(video.currentTime).toBeCloseTo(19.999, 3);
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:20 / 0:20");

    // Moving 1px past the right edge (287) deduplicates without wrapping to 0.
    fireEvent.pointerMove(scrubber, {
      clientX: 287,
      clientY: 280,
      pointerType: "mouse",
    });
    act(() => {
      for (const [, cb] of [...rafCallbacks]) {
        rafCallbacks.clear();
        cb(64);
      }
    });
    expect(video.currentTime).toBeCloseTo(19.999, 3);

    // Moving from mouse scrub rail back up onto the video stage restores loop=true & resumes (P2-5).
    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: stage,
    });
    expect(video.loop).toBe(true);
    expect(media.playSpy).toHaveBeenCalledTimes(2);

    // Pressing End twice keeps video paused at final frame (19.999s, pill 0:20 / 0:20, never 0).
    fireEvent.keyDown(scrubber, { key: "End" });
    fireEvent.keyDown(scrubber, { key: "End" });
    expect(video.loop).toBe(false);
    expect(video.currentTime).toBeCloseTo(19.999, 3);
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:20 / 0:20");
    // Blurring scrubber back to stage unlocks keyboard lock so subsequent mouse scrub works.
    fireEvent.blur(scrubber, { relatedTarget: stage });

    // Active hover_preview scroll cancels queued rAF, exits preview cleanly, and
    // blocks synthetic pointerenter re-entry until pointer leaves the card (P2-3).
    fireEvent.pointerMove(scrubber, {
      clientX: 157,
      clientY: 280,
      pointerType: "mouse",
    });
    expect(rafCallbacks.size).toBe(1);
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.currentTime).toBe(0);

    // Synthetic pointerenter immediately after scroll must NOT re-enter preview (P2-3).
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    // Full card exit clears scroll suppression so subsequent hover previews cleanly.
    const card = screen.getByTestId("vid-card");
    fireEvent.pointerLeave(card, { pointerType: "mouse" });

    // Re-enter preview, scrub, then move downward off scrubber toward footer:
    // leaving scrubber outside stage must NOT resume playback before stage leave.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const playCallsBeforeDownwardExit = media.playSpy.mock.calls.length;
    const scrubberAgain = screen.getByTestId("video-hover-preview-scrubber");
    fireEvent.pointerEnter(scrubberAgain, {
      clientY: 280,
      pointerType: "mouse",
    });
    fireEvent.pointerLeave(scrubberAgain, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    expect(media.playSpy).toHaveBeenCalledTimes(playCallsBeforeDownwardExit);
  });

  it("excludes native bottom controls hotzone and native media interactions from hover dwell (Round 2 P1-1)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 20 });
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(
      makeRect(0, 448, 0, 252),
    );
    fireEvent.loadedMetadata(video);

    // 1. Entering bottom 56px native controls zone (y=220 >= 252-56=196) does not start dwell.
    fireEvent.pointerEnter(stage, { clientY: 220, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.playSpy).not.toHaveBeenCalled();

    // 2. Entering upper frame starts hover_pending, moving down into controls cancels it.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { clientY: 100, pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    fireEvent.pointerMove(stage, { clientY: 230, pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(media.playSpy).not.toHaveBeenCalled();

    // 3. Native seeking/seeked/volumechange/fullscreen suppresses dwell until card exit.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { clientY: 100, pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    video.currentTime = 13.4;
    fireEvent.seeking(video);
    fireEvent.seeked(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.currentTime).toBe(13.4);

    // Volume change inside card also cancels pending dwell without hijacking.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { clientY: 100, pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    act(() => {
      video.muted = true;
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    // Rate change and fullscreen entry inside card also suppress hover dwell.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { clientY: 100, pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    fireEvent.rateChange(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { clientY: 100, pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_pending");
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: video,
    });
    act(() => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: null,
    });

    // Dragging with primary button held (buttons=1) never triggers hover preview.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, {
      buttons: 1,
      clientY: 100,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
  });

  it("excludes bottom 72px controls zone on compact 238x134 videos while keeping upper stage hoverable (Round 3 P1-1)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 12 });
    // Compact 238x134 video: controlsHeight = min(72, 134 - 44) = 72px -> y >= 62 excluded.
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(
      makeRect(0, 238, 0, 134),
    );
    fireEvent.loadedMetadata(video);

    // Native mute/fullscreen button center sits 48px from bottom (y=86 >= 62): stays idle >350ms.
    fireEvent.pointerEnter(stage, { clientY: 86, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(380);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.playSpy).not.toHaveBeenCalled();

    // Moving up to y=24 (24px from top, well above controls zone) enters hover_preview cleanly.
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { clientY: 24, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");
    expect(media.playSpy).toHaveBeenCalledOnce();
  });

  it("releases held pre-preview restore snapshot when user manually drags native timeline (Round 3 P1-2)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} showFooterAction />);
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const footerAction = screen.getByTestId("vid-footer-action");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 20 });
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(
      makeRect(0, 448, 0, 252),
    );
    fireEvent.loadedMetadata(video);

    // Prior baseline 6.5s -> hover -> scrub 10s -> move to footer (arms heldPreviewRef).
    video.currentTime = 6.5;
    fireEvent.pointerEnter(stage, { clientY: 80, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 230, 6),
    );
    fireEvent.pointerMove(scrubber, {
      clientX: 200,
      clientY: 233,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBe(10);

    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    expect(video.currentTime).toBe(10);

    // Return to native timeline controls and manually drag to 13.43s.
    fireEvent.pointerEnter(stage, { clientY: 238, pointerType: "mouse" });
    video.currentTime = 13.43;
    fireEvent.seeking(video);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    fireEvent.seeked(video);

    // Leaving card MUST preserve 13.43s (never revert to old 6.5s baseline).
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(video.currentTime).toBe(13.43);
    expect(coordinator.getActiveId()).toBeNull();
  });

  it("preserves keyboard End selection when pointer passively crosses the scrubber toward footer actions (Round 3 P1-3)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(
      <Harness coordinator={coordinator} showFooterAction videoTabIndex={0} />,
    );
    const stage = screen.getByTestId("vid-stage");
    const footerAction = screen.getByTestId("vid-footer-action");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { clientY: 80, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });

    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 280, 6),
    );

    // Keyboard End twice locks true final frame (19.999s, pill 0:20 / 0:20).
    scrubber.focus();
    fireEvent.keyDown(scrubber, { key: "End" });
    fireEvent.keyDown(scrubber, { key: "End" });
    expect(video.currentTime).toBeCloseTo(19.999, 3);
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:20 / 0:20");

    // Diagonal pointer path crosses the scrubber at 75% (15s) heading downward
    // toward footer actions: MUST NOT overwrite keyboard End selection!
    fireEvent.pointerEnter(scrubber, {
      clientX: 250,
      clientY: 274,
      pointerType: "mouse",
    });
    for (let step = 0; step < 5; step++) {
      fireEvent.pointerMove(scrubber, {
        clientX: 250 + step * 3,
        clientY: 277 + step * 3,
        pointerType: "mouse",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(18);
      });
    }
    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    expect(video.currentTime).toBeCloseTo(19.999, 3);
  });

  it("unlocks keyboard End selection smoothly after vertical entry to track center followed by horizontal sweep 80%->20% (Round 4 P1-1)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} videoTabIndex={0} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 20 });
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue(
      makeRect(0, 238, 0, 134),
    );
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { clientY: 24, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });

    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    // Compact 238x134 track spans x=[14, 224] (width 210), y=[114, 120].
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(14, 210, 114, 6),
    );

    scrubber.focus();
    fireEvent.keyDown(scrubber, { key: "End" });
    fireEvent.keyDown(scrubber, { key: "End" });
    expect(video.currentTime).toBeCloseTo(19.999, 3);

    // Move vertically down onto track center at 80% (x=182, traversing 6px vertically
    // from top pad y=111 down to y=117 — previously stuck anchor forever!).
    const x80 = 14 + 210 * 0.8;
    fireEvent.pointerEnter(scrubber, {
      clientX: x80,
      clientY: 111,
      pointerType: "mouse",
    });
    for (const y of [112, 113.5, 115, 116.5, 117]) {
      fireEvent.pointerMove(scrubber, {
        clientX: x80,
        clientY: y,
        pointerType: "mouse",
      });
    }
    // Vertical entry alone must NOT overwrite keyboard End yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBeCloseTo(19.999, 3);

    // Now sweep horizontally from 80% -> 20% at track center y=117: MUST unlock
    // and track smoothly all the way to 20% (4.0s).
    const x20 = 14 + 210 * 0.2;
    for (let step = 1; step <= 6; step++) {
      const nextX = x80 + ((x20 - x80) * step) / 6;
      fireEvent.pointerMove(scrubber, {
        clientX: nextX,
        clientY: 117,
        pointerType: "mouse",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
    }
    expect(video.currentTime).toBeCloseTo(4, 1);
  });

  it("invalidates in-flight annotation capture on manual native seek or unmount without reverting timestamp or leaking coordinator listeners (Round 4 P1-2, P2-1)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    const captures: Array<
      ReturnType<ReturnType<typeof useVideoHoverPreview>["beginFrameCapture"]>
    > = [];
    const view = render(
      <Harness
        coordinator={coordinator}
        onCaptureStart={(session) => {
          captures.push(session);
        }}
        showFooterAction
      />,
    );
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const footerAction = screen.getByTestId("vid-footer-action");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    // 1. P1-2: 6.5s baseline -> scrub 10s -> move to footer -> begin delayed capture
    // -> user drags native timeline to 13.43s and leaves card -> stale capture is
    // invalidated (isActive()=false) and calling finish() NEVER reverts 13.43s to 6.5s.
    video.currentTime = 6.5;
    fireEvent.pointerEnter(stage, { clientY: 60, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 280, 6),
    );
    fireEvent.pointerMove(scrubber, {
      clientX: 200,
      clientY: 283,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBe(10);

    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });

    fireEvent.click(footerAction);
    const capture1 = captures.at(-1)!;
    expect(capture1.isActive()).toBe(true);

    // User takes over via native timeline drag to 13.43s while lazy import is pending.
    video.currentTime = 13.43;
    fireEvent.seeking(video);
    fireEvent.seeked(video);
    fireEvent.pointerLeave(card, { pointerType: "mouse" });

    expect(capture1.isActive()).toBe(false);
    capture1.finish();
    expect(video.currentTime).toBe(13.43);
    expect(coordinator.getActiveId()).toBeNull();

    // 2. P2-1: Unmount card while capture is in flight -> stale capture is
    // invalidated, and late finish() NEVER re-claims coordinator or adds blur listener.
    video.currentTime = 6.5;
    fireEvent.pointerEnter(stage, { clientY: 60, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber2 = screen.getByTestId("video-hover-preview-scrubber");
    const track2 = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track2, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 280, 6),
    );
    fireEvent.pointerMove(scrubber2, {
      clientX: 200,
      clientY: 283,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    fireEvent.pointerLeave(scrubber2, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });

    fireEvent.click(footerAction);
    const capture2 = captures.at(-1)!;
    expect(capture2.isActive()).toBe(true);

    const addListenerSpy = vi.spyOn(window, "addEventListener");
    view.unmount();
    expect(coordinator.getActiveId()).toBeNull();
    expect(capture2.isActive()).toBe(false);

    // Late async completion 450ms after unmount must be a pure no-op.
    addListenerSpy.mockClear();
    capture2.finish();
    expect(coordinator.getActiveId()).toBeNull();
    expect(addListenerSpy).not.toHaveBeenCalledWith("blur", expect.anything());
    expect(addListenerSpy).not.toHaveBeenCalledWith(
      "pointermove",
      expect.anything(),
      expect.anything(),
    );
  });

  it("blocks passive hover re-entry and coalesces repeated annotate clicks during in-flight capture while preserving 6.5s baseline (Round 5 P1, P2)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    const captures: Array<
      ReturnType<ReturnType<typeof useVideoHoverPreview>["beginFrameCapture"]>
    > = [];
    render(
      <Harness
        coordinator={coordinator}
        onCaptureStart={(session) => {
          captures.push(session);
        }}
        showFooterAction
      />,
    );
    const card = screen.getByTestId("vid-card");
    const stage = screen.getByTestId("vid-stage");
    const footerAction = screen.getByTestId("vid-footer-action");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    // 1. Round 5 P1: 6.5s -> scrub 10s -> begin delayed capture -> pointer moves
    // back onto video stage for 300ms and leaves card -> passive hover MUST NOT
    // start or invalidate capture; finishing capture restores 6.5s cleanly!
    video.currentTime = 6.5;
    fireEvent.pointerEnter(stage, { clientY: 24, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 280, 6),
    );
    fireEvent.pointerMove(scrubber, {
      clientX: 200,
      clientY: 283,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBe(10);

    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });

    const playCallsBeforeCapture = media.playSpy.mock.calls.length;
    fireEvent.click(footerAction);
    const firstCapture = captures.at(-1)!;
    expect(firstCapture.isActive()).toBe(true);

    // Passive return to upper stage for 300ms during lazy module load.
    fireEvent.pointerEnter(stage, { clientY: 24, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.playSpy).toHaveBeenCalledTimes(playCallsBeforeCapture);
    expect(firstCapture.isActive()).toBe(true);
    expect(video.currentTime).toBe(10);

    // Leaving card while capture is still in flight holds 10s until finish().
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(video.currentTime).toBe(10);
    expect(firstCapture.isActive()).toBe(true);

    // Capture finishes -> restores 6.5s baseline cleanly.
    firstCapture.finish();
    expect(video.currentTime).toBe(6.5);

    // 2. Round 5 P2: Repeated annotate click ~110ms later during in-flight
    // capture coalesces without invalidating the first capture or dropping 6.5s.
    fireEvent.pointerEnter(stage, { clientY: 24, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber2 = screen.getByTestId("video-hover-preview-scrubber");
    const track2 = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track2, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 280, 6),
    );
    fireEvent.pointerMove(scrubber2, {
      clientX: 200,
      clientY: 283,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    fireEvent.pointerLeave(scrubber2, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });

    fireEvent.click(footerAction);
    const primaryCapture = captures.at(-1)!;
    expect(primaryCapture.isActive()).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(110);
    });
    // Duplicate click while first capture is still loading.
    fireEvent.click(footerAction);
    const duplicateCapture = captures.at(-1)!;
    expect(duplicateCapture.isActive()).toBe(false);
    expect(primaryCapture.isActive()).toBe(true);

    // Duplicate finish is a no-op; primary finish still restores 6.5s on card exit.
    duplicateCapture.finish();
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(primaryCapture.isActive()).toBe(true);
    expect(video.currentTime).toBe(10);
    primaryCapture.finish();
    expect(video.currentTime).toBe(6.5);
    expect(coordinator.getActiveId()).toBeNull();
  });

  it("freezes and reverts brief downward diagonal drift when exiting the expanded track toward footer actions (Round 2 P2-1, Round 3 P2-2)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} showFooterAction />);
    const stage = screen.getByTestId("vid-stage");
    const footerAction = screen.getByTestId("vid-footer-action");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });

    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    // Visible track spans y=[280, 286]; bottom padding lies at y=[287, 300].
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 280, 6),
    );

    // 1. Scrub horizontally 4s -> 10s (pure horizontal stays smooth and unblocked).
    fireEvent.pointerMove(scrubber, {
      clientX: 140,
      clientY: 283,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBe(4);

    fireEvent.pointerMove(scrubber, {
      clientX: 200,
      clientY: 283,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(video.currentTime).toBe(10);

    // 2. Slow shallow diagonal exit: step 1 lands inside lower half of expanded
    // track (y=284.8 <= 286, x=206 -> transient 10.6s), then step 2 drops below
    // track bottom (y=287 > 286) -> immediately reverts back to settled 10.0s!
    fireEvent.pointerMove(scrubber, {
      clientX: 206,
      clientY: 284.8,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    fireEvent.pointerMove(scrubber, {
      clientX: 260,
      clientY: 287,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBe(10);

    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: footerAction,
    });
    expect(video.currentTime).toBe(10);
  });

  it("resumes muted preview when keyboard scrubber blurs back to activate button while mouse stays on stage (Round 2 P2-5)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} videoTabIndex={0} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(media.playSpy).toHaveBeenCalledTimes(1);

    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const activateBtn = screen.getByTestId("video-hover-preview-activate");
    scrubber.focus();
    fireEvent.keyDown(scrubber, { key: "ArrowRight" });
    expect(media.pauseSpy).toHaveBeenCalledTimes(1);
    expect(video.loop).toBe(false);
    expect(video.currentTime).toBe(5);

    // Shift+Tab back to activate button while mouse remains on video stage -> resumes!
    fireEvent.blur(scrubber, { relatedTarget: activateBtn });
    activateBtn.focus();
    expect(video.loop).toBe(true);
    expect(media.playSpy).toHaveBeenCalledTimes(2);
  });

  it("clears cached duration, exits preview to idle, and restores focus from scrubber to video on invalid durationchange or readyState=0 (P2-2, Round 2 P2-4)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} videoTabIndex={0} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 18, readyState: 1 });
    fireEvent.loadedMetadata(video);

    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:18");

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    scrubber.focus();
    fireEvent.keyDown(scrubber, { key: "ArrowRight" });
    expect(document.activeElement).toBe(scrubber);

    // Invalid durationchange exits preview cleanly to idle, suppresses synthetic
    // pointerover re-entry, AND hands focus to <video> (not body).
    media.setDuration(Number.NaN);
    fireEvent.durationChange(video);
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(document.activeElement).toBe(video);
    expect(
      screen.queryByTestId("video-hover-preview-duration"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("video-hover-preview-scrubber"),
    ).not.toBeInTheDocument();

    // Restore valid duration -> pill reappears cleanly in idle (not stuck paused in preview).
    media.setDuration(24);
    media.setReadyState(1);
    fireEvent.durationChange(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:24");

    // readyState=0 also clears duration and hands focus back if scrubber was focused.
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber2 = screen.getByTestId("video-hover-preview-scrubber");
    scrubber2.focus();
    media.setReadyState(0);
    fireEvent.durationChange(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(document.activeElement).toBe(video);
    expect(
      screen.queryByTestId("video-hover-preview-duration"),
    ).not.toBeInTheDocument();

    // Restore valid duration, then fire emptied -> resets preview & clears pill.
    media.setReadyState(1);
    fireEvent.durationChange(video);
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:24");

    fireEvent.emptied(video);
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(
      screen.queryByTestId("video-hover-preview-duration"),
    ).not.toBeInTheDocument();
  });

  it("hands focus between video and overlay button without dropping to document.body or stealing external focus (P2-6)", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(
      <>
        <input aria-label="External draft" />
        <Harness coordinator={coordinator} videoTabIndex={0} />
      </>,
    );
    const externalInput = screen.getByLabelText("External draft");
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 16 });
    fireEvent.loadedMetadata(video);

    // 1. Focus inside video -> entering hover_preview moves focus to overlay button;
    // activating full playback moves focus cleanly back to <video> (not body).
    video.focus();
    expect(document.activeElement).toBe(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const activateBtn = screen.getByTestId("video-hover-preview-activate");
    expect(document.activeElement).toBe(activateBtn);

    fireEvent.click(activateBtn);
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(document.activeElement).toBe(video);

    // Reset back to idle.
    fireEvent.pause(video);
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });

    // 2. Focus on external input -> hover enter & exit must NEVER steal focus.
    externalInput.focus();
    expect(document.activeElement).toBe(externalInput);
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(document.activeElement).toBe(externalInput);
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    expect(document.activeElement).toBe(externalInput);
  });

  it("disables hover autoplay under prefers-reduced-motion and stops active previews when reduced-motion turns on", async () => {
    vi.useFakeTimers();
    const mq = stubMatchMedia(true);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 12 });
    fireEvent.loadedMetadata(video);

    // Duration capsule still renders, but mouse hover does not autoplay.
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:12");
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.playSpy).not.toHaveBeenCalled();

    // Turning reduced motion off allows preview; turning it back on stops it.
    act(() => mq.setMatches(false));
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");

    act(() => mq.setMatches(true));
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.pauseSpy).toHaveBeenCalledOnce();
    expect(video.currentTime).toBe(0);
  });

  it("ignores touch and pen pointer events so mobile tap-to-play remains native", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    render(<Harness />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 14 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "touch" });
    fireEvent.pointerEnter(stage, { pointerType: "pen" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.playSpy).not.toHaveBeenCalled();
    expect(video).toHaveAttribute("controls");
  });

  it("falls back cleanly to idle when play() rejects with AbortError or NotAllowedError", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, {
      duration: 22,
      playImpl: () =>
        Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError")),
    });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
      await Promise.resolve();
    });

    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);
    expect(video).toHaveAttribute("controls");
    expect(coordinator.getActiveId()).toBeNull();
  });

  it("cleans up active preview on visibility hidden, window blur, and component unmount", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    const view = render(<Harness coordinator={coordinator} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 16 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    video.currentTime = 4;

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.currentTime).toBe(0);
    expect(media.pauseSpy).toHaveBeenCalledTimes(1);

    // Re-enter and unmount while previewing.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(coordinator.getActiveId()).not.toBeNull();

    view.unmount();
    expect(coordinator.getActiveId()).toBeNull();
    expect(media.pauseSpy).toHaveBeenCalledTimes(2);
  });

  it("pauses a late-resolving hover play() promise when pointer already left", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    let resolvePlay!: () => void;
    render(<Harness coordinator={coordinator} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, {
      duration: 18,
      playImpl: () =>
        new Promise<void>((resolve) => {
          resolvePlay = resolve;
        }),
    });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");

    // Pointer leaves before the async play() settles.
    fireEvent.pointerLeave(stage, { pointerType: "mouse" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.pauseSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePlay();
      await Promise.resolve();
    });
    // Late settlement re-pauses defensively and stays idle.
    expect(media.pauseSpy).toHaveBeenCalledTimes(2);
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
  });

  it("preserves pre-existing muted=true state when exiting hover preview or promoting to full playback", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 18 });
    video.muted = true;
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(video.muted).toBe(true);

    fireEvent.click(screen.getByTestId("video-hover-preview-activate"));
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(false);
  });

  it("cancels pending hover and stops other active previews when native play fires", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(
      <>
        <Harness
          coordinator={coordinator}
          filename="clip-a.mp4"
          srcKey="blob:a"
          testIdPrefix="a"
        />
        <Harness
          coordinator={coordinator}
          filename="clip-b.mp4"
          srcKey="blob:b"
          testIdPrefix="b"
        />
      </>,
    );

    const stageA = screen.getByTestId("a-stage");
    const stageB = screen.getByTestId("b-stage");
    const videoA = screen.getByLabelText<HTMLVideoElement>("clip-a.mp4");
    const videoB = screen.getByLabelText<HTMLVideoElement>("clip-b.mp4");
    const mediaA = configureVideoElement(videoA, { duration: 20 });
    configureVideoElement(videoB, { duration: 15 });

    fireEvent.pointerEnter(stageA, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stageA).toHaveAttribute("data-video-preview-phase", "hover_preview");

    // Native play on video B stops video A's hover preview and enters playing_full.
    fireEvent.pointerEnter(stageB, { pointerType: "mouse" });
    fireEvent.play(videoB);
    expect(stageB).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(stageA).toHaveAttribute("data-video-preview-phase", "idle");
    expect(mediaA.pauseSpy).toHaveBeenCalledOnce();
    expect(coordinator.getActiveId()).toBeNull();
  });

  it("resets preview and metadata when srcKey changes mid-preview", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    const view = render(<Harness coordinator={coordinator} srcKey="blob:v1" />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 18 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");

    view.rerender(<Harness coordinator={coordinator} srcKey="blob:v2" />);
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(media.pauseSpy).toHaveBeenCalledOnce();
    expect(coordinator.getActiveId()).toBeNull();
    expect(
      screen.queryByTestId("video-hover-preview-duration"),
    ).not.toBeInTheDocument();
  });
});

describe("MessageFileAttachment video integration and i18n copy", () => {
  it("holds scrubbed preview frame while moving to the annotate button, passes non-zero timestamp to capture, and resets only on full card exit (P1-3, P1-4)", async () => {
    stubMatchMedia(false);
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(runtime, "hover-annotate-video", {
      file: new File(["mp4-bytes"], "annotate-clip.mp4", { type: "video/mp4" }),
      representationFormat: "mp4",
    });

    const captureSpy = vi
      .spyOn(videoCaptureModule, "captureVideoElementFrame")
      .mockImplementation((el) => ({
        frame: {
          dataUrl: "data:image/png;base64,SCRUBBED_FRAME",
          naturalHeight: 720,
          naturalWidth: 1280,
          timestampSec: el.currentTime,
        },
        ok: true,
      }));

    function Wrapper() {
      const composerRef = useRef<MediaAnnotationComposerBridge>(null);
      return (
        <TeamHubRuntimeProvider runtime={runtime}>
          <MediaAnnotationHost composerRef={composerRef} enabled>
            <MessageFileAttachment
              documentId={doc.id}
              filename="annotate-clip.mp4"
              mediaType="video/mp4"
              onOpen={vi.fn()}
              versionId={doc.current_version!.id}
            />
          </MediaAnnotationHost>
        </TeamHubRuntimeProvider>
      );
    }

    render(<Wrapper />);
    const video =
      await screen.findByLabelText<HTMLVideoElement>("annotate-clip.mp4");
    // Wait for async content URL AND annotate button before enabling fake timers (P1-4).
    const annotateBtn = await screen.findByTestId(
      "message-video-annotate-frame",
    );
    await waitFor(() =>
      expect(video).toHaveAttribute("src", expect.stringContaining("/content")),
    );

    const media = configureVideoElement(video, { duration: 24, readyState: 1 });
    fireEvent.loadedMetadata(video);

    const stage = video.parentElement!;
    const card = stage.parentElement!;

    vi.useFakeTimers();
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");

    // Scrub to 50% (12s) via inner track.
    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    const track = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200),
    );
    fireEvent.pointerMove(scrubber, { clientX: 200, pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBe(12);

    // First verify: moving to footer holds 12s, and leaving entire card resets to 0.
    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: annotateBtn,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: annotateBtn,
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.currentTime).toBe(12);
    expect(media.isPaused()).toBe(true);

    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(video.currentTime).toBe(0);
    expect(videoHoverPreviewCoordinator.getActiveId()).toBeNull();

    // Now test full annotate path from a non-zero prior baseline (6.5s):
    // hover -> scrub to 12s -> move onto annotateBtn -> click -> Studio gets 00:12
    // -> pointer leaves card -> video restores prior 6.5s baseline (Round 2 P2-2)!
    video.currentTime = 6.5;
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    const scrubber2 = screen.getByTestId("video-hover-preview-scrubber");
    const track2 = screen.getByTestId("video-hover-preview-track");
    vi.spyOn(track2, "getBoundingClientRect").mockReturnValue(
      makeRect(100, 200, 280, 6),
    );
    fireEvent.pointerMove(scrubber2, {
      clientX: 200,
      clientY: 283,
      pointerType: "mouse",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(video.currentTime).toBe(12);

    fireEvent.pointerLeave(scrubber2, {
      pointerType: "mouse",
      relatedTarget: annotateBtn,
    });
    fireEvent.pointerLeave(stage, {
      pointerType: "mouse",
      relatedTarget: annotateBtn,
    });
    expect(video.currentTime).toBe(12);

    vi.useRealTimers();
    fireEvent.click(annotateBtn);

    await waitFor(() => expect(captureSpy).toHaveBeenCalledOnce());
    expect(captureSpy.mock.results[0]?.value).toMatchObject({
      frame: { timestampSec: 12 },
      ok: true,
    });
    expect(
      await screen.findByTestId("media-annotation-header-timestamp"),
    ).toHaveTextContent("00:12");
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);

    // Once pointer leaves the card (e.g. moving into/closing Studio), video
    // restores its pre-preview 6.5s baseline (Round 2 P2-2).
    fireEvent.pointerLeave(card, { pointerType: "mouse" });
    expect(video.currentTime).toBe(6.5);
    expect(videoHoverPreviewCoordinator.getActiveId()).toBeNull();
  });

  it("localizes badges in zh-CN and keeps all EN/zh-CN copy free of developer jargon", async () => {
    const bannedJargon =
      /\b(?:canvas|cors|blob|dom|worktree|token|codec|buffer|fps|raf|preload|html5|kv\s*cache|vram)\b/iu;

    const englishValues = Object.values(videoHoverPreviewMessages).map(
      (entry) => entry.source,
    );
    for (const copy of englishValues) {
      expect(copy).not.toMatch(bannedJargon);
    }

    const shardPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../i18n/locales/lingerx/video-hover-preview.zh-CN.json",
    );
    const zhCatalog = JSON.parse(readFileSync(shardPath, "utf8")) as {
      videoHoverPreview: Record<string, string>;
    };
    for (const copy of Object.values(zhCatalog.videoHoverPreview)) {
      expect(copy).not.toMatch(bannedJargon);
    }

    await setLanguage("zh-CN");
    vi.useFakeTimers();
    stubMatchMedia(false);

    render(<Harness filename="clip.mp4" />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("clip.mp4");
    configureVideoElement(video, { duration: 18 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });

    expect(screen.getByTestId("video-hover-preview-badge")).toHaveTextContent(
      zhCatalog.videoHoverPreview.silentPreview!,
    );
  });
});
