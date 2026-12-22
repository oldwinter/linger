import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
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
  } = {},
) {
  let currentTime = 0;
  let paused = true;
  const duration = options.duration ?? 18.4;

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
    setPaused: (value: boolean) => {
      paused = value;
    },
  };
}

function Harness({
  coordinator,
  enabled = true,
  filename = "demo.mp4",
  srcKey = "blob:demo",
  testIdPrefix = "vid",
}: {
  coordinator?: HoverPreviewCoordinator;
  enabled?: boolean;
  filename?: string;
  srcKey?: string;
  testIdPrefix?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const controller = useVideoHoverPreview({
    coordinator,
    enabled,
    srcKey,
    videoRef,
  });

  return (
    <div
      data-testid={`${testIdPrefix}-stage`}
      data-video-preview-phase={controller.phase}
      onPointerEnter={controller.handleStagePointerEnter}
      onPointerLeave={controller.handleStagePointerLeave}
    >
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <video
        aria-label={filename}
        controls={controller.showNativeControls}
        onDurationChange={controller.handleDurationChange}
        onEnded={controller.handleVideoEnded}
        onKeyDown={controller.handleVideoKeyDown}
        onLoadedMetadata={controller.handleLoadedMetadata}
        onPause={controller.handleVideoPause}
        onPlay={controller.handleVideoPlay}
        onTimeUpdate={controller.handleTimeUpdate}
        playsInline
        preload="metadata"
        ref={videoRef}
        src={srcKey}
      />
      <VideoHoverPreviewOverlay
        currentTimeSec={controller.currentTimeSec}
        durationSec={controller.durationSec}
        filename={filename}
        isScrubbing={controller.isScrubbing}
        onActivateFullPlayback={controller.activateFullPlayback}
        onScrubClick={controller.handleScrubClick}
        onScrubKeyDown={controller.handleScrubKeyDown}
        onScrubPointerLeave={controller.handleScrubPointerLeave}
        onScrubPointerMove={controller.handleScrubPointerMove}
        phase={controller.phase}
      />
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

    // Scroll within 180ms: cancels pending preview without playing.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    window.dispatchEvent(new Event("scroll"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(media.playSpy).not.toHaveBeenCalled();
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");

    // Full 180ms dwell: enters hover_preview, mutes, loops, hides native controls.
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

    // Leaving stops preview, resets currentTime to 0, restores muted/loop/controls.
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

  it("hands off seamlessly to full playback on click, survives pointerleave, and does not hijack user_paused", async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const coordinator = createHoverPreviewCoordinator();

    render(<Harness coordinator={coordinator} />);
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
    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.currentTime).toBe(6.5);

    // Next mouse hover can preview again.
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");
  });

  it("throttles hover scrubbing via requestAnimationFrame and supports scrub click and keyboard seek", async () => {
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

    render(<Harness coordinator={coordinator} />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    configureVideoElement(video, { duration: 20 });
    fireEvent.loadedMetadata(video);

    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });

    const scrubber = screen.getByTestId("video-hover-preview-scrubber");
    vi.spyOn(scrubber, "getBoundingClientRect").mockReturnValue({
      bottom: 300,
      height: 28,
      left: 100,
      right: 300,
      toJSON: () => ({}),
      top: 272,
      width: 200,
      x: 100,
      y: 272,
    });

    // Two rapid moves within one frame coalesce into the latest seek position.
    fireEvent.pointerMove(scrubber, { clientX: 150, pointerType: "mouse" });
    fireEvent.pointerMove(scrubber, { clientX: 250, pointerType: "mouse" });
    expect(rafCallbacks.size).toBe(1);
    expect(video.currentTime).toBe(0);

    act(() => {
      for (const [, cb] of [...rafCallbacks]) {
        rafCallbacks.clear();
        cb(16);
      }
    });
    expect(video.currentTime).toBe(15);
    expect(
      screen.getByTestId("video-hover-preview-duration"),
    ).toHaveTextContent("0:15 / 0:20");

    // Keyboard arrow step on scrubber updates position cleanly.
    fireEvent.keyDown(scrubber, { key: "ArrowLeft" });
    expect(video.currentTime).toBe(10);

    // Leaving scrubber back onto the video frame cancels any pending rAF
    // without exiting hover_preview.
    fireEvent.pointerMove(scrubber, { clientX: 280, pointerType: "mouse" });
    fireEvent.pointerLeave(scrubber, {
      pointerType: "mouse",
      relatedTarget: stage,
    });
    expect(cancelRafSpy).toHaveBeenCalled();

    // Clicking scrubber at 50% seeks and promotes to playing_full.
    fireEvent.click(scrubber, { clientX: 200 });
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(video.currentTime).toBe(10);
    expect(video.muted).toBe(false);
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

  it("supports keyboard Enter and Space full playback promotion on the video element", () => {
    stubMatchMedia(false);
    render(<Harness />);
    const stage = screen.getByTestId("vid-stage");
    const video = screen.getByLabelText<HTMLVideoElement>("demo.mp4");
    const media = configureVideoElement(video, { duration: 15 });

    fireEvent.keyDown(video, { key: "Enter" });
    expect(stage).toHaveAttribute("data-video-preview-phase", "playing_full");
    expect(media.playSpy).toHaveBeenCalledOnce();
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
  it("cancels active hover preview cleanly when opening video frame annotation without double-pausing", async () => {
    stubMatchMedia(false);
    const runtime = createDocumentTestRuntime();
    const doc = await seedRoomUpload(runtime, "hover-annotate-video", {
      file: new File(["mp4-bytes"], "annotate-clip.mp4", { type: "video/mp4" }),
      representationFormat: "mp4",
    });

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
    const media = configureVideoElement(video, { duration: 24 });
    fireEvent.loadedMetadata(video);

    const stage = video.parentElement!;
    vi.useFakeTimers();
    fireEvent.pointerEnter(stage, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_PREVIEW_DWELL_MS);
    });
    expect(stage).toHaveAttribute("data-video-preview-phase", "hover_preview");
    video.currentTime = 9.2;

    const annotateBtn = screen.getByTestId("message-video-annotate-frame");
    fireEvent.click(annotateBtn);

    expect(stage).toHaveAttribute("data-video-preview-phase", "idle");
    expect(video.muted).toBe(false);
    expect(video.loop).toBe(false);
    expect(video.currentTime).toBe(9.2);
    expect(media.pauseSpy).toHaveBeenCalledOnce();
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
