// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderAnnotatedImageFile } from "../media-annotation-canvas";
import {
  MAX_EXPORT_EDGE_PX,
  MAX_VIDEO_FRAMES,
  MIN_BOX_SIZE_NORMALIZED,
  buildAnnotatedFilename,
  clampBoxRect,
  clampNormalized,
  computeScaledDimensions,
  createHistorySnapshot,
  createInitialImageAnnotationState,
  createInitialVideoAnnotationState,
  formatImageAnnotationsText,
  formatTimestamp,
  formatVideoAnnotationsText,
  getActiveFrame,
  getTotalAnnotationCount,
  mediaAnnotationReducer,
  mergeDraftWithAnnotationText,
  normalizedToPixelBox,
  normalizedToPixelPoint,
  pixelToNormalizedPoint,
} from "../media-annotation-model";
import {
  captureVideoElementFrame,
  isCanvasSecurityError,
} from "../media-annotation-video-capture";
import type { CapturedFrameData } from "../media-annotation-types";

function makeFrame(
  timestampSec: number,
  overrides: Partial<CapturedFrameData> = {},
): CapturedFrameData {
  return {
    dataUrl: `data:image/png;base64,FRAME_${timestampSec}`,
    naturalHeight: 720,
    naturalWidth: 1280,
    timestampSec,
    ...overrides,
  };
}

function createFake2dContext(
  overrides: Partial<CanvasRenderingContext2D> = {},
) {
  return {
    arc: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    drawImage: vi.fn(),
    fill: vi.fn(),
    fillStyle: "",
    fillText: vi.fn(),
    font: "",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high" as ImageSmoothingQuality,
    lineTo: vi.fn(),
    lineWidth: 1,
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
    moveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
    shadowBlur: 0,
    shadowColor: "",
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    stroke: vi.fn(),
    strokeStyle: "",
    textAlign: "left" as CanvasTextAlign,
    textBaseline: "alphabetic" as CanvasTextBaseline,
    ...overrides,
  } as unknown as CanvasRenderingContext2D;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("media-annotation coordinate math and scaling limits", () => {
  it("clamps normalized coordinates to [0, 1] and converts accurately to/from pixels", () => {
    expect(clampNormalized(-0.4)).toBe(0);
    expect(clampNormalized(1.5)).toBe(1);
    expect(clampNormalized(Number.NaN)).toBe(0);
    expect(clampNormalized(0.35)).toBe(0.35);

    const px = normalizedToPixelPoint({ x: 0.25, y: 0.75 }, 1600, 1000);
    expect(px).toEqual({ x: 400, y: 750 });

    const norm = pixelToNormalizedPoint(400, 750, 1600, 1000);
    expect(norm).toEqual({ x: 0.25, y: 0.75 });
    expect(pixelToNormalizedPoint(100, 100, 0, 100)).toEqual({ x: 0, y: 0 });
  });

  it("clamps box rectangles within [0, 1] and enforces minimum box size", () => {
    const tiny = clampBoxRect({
      x: 0.99,
      y: 0.99,
      width: 0.001,
      height: 0.002,
    });
    expect(tiny.width).toBe(MIN_BOX_SIZE_NORMALIZED);
    expect(tiny.height).toBe(MIN_BOX_SIZE_NORMALIZED);
    expect(tiny.x + tiny.width).toBeCloseTo(1, 6);
    expect(tiny.y + tiny.height).toBeCloseTo(1, 6);

    const pixelBox = normalizedToPixelBox(
      { x: 0.1, y: 0.2, width: 0.4, height: 0.3 },
      1000,
      500,
    );
    expect(pixelBox).toEqual({ x: 100, y: 100, width: 400, height: 150 });
  });

  it("preserves dimensions <= 2048px and scales 4K/8K media proportionally within 2048px", () => {
    expect(computeScaledDimensions(1280, 720)).toEqual({
      height: 720,
      scale: 1,
      width: 1280,
    });
    expect(computeScaledDimensions(2048, 1024)).toEqual({
      height: 1024,
      scale: 1,
      width: 2048,
    });

    const fourKLandscape = computeScaledDimensions(3840, 2160);
    expect(fourKLandscape.width).toBe(MAX_EXPORT_EDGE_PX);
    expect(fourKLandscape.height).toBe(1152);
    expect(fourKLandscape.width / fourKLandscape.height).toBeCloseTo(
      3840 / 2160,
      3,
    );

    const eightKPortrait = computeScaledDimensions(4320, 7680);
    expect(eightKPortrait.height).toBe(MAX_EXPORT_EDGE_PX);
    expect(eightKPortrait.width).toBe(1152);
    expect(
      Math.max(eightKPortrait.width, eightKPortrait.height),
    ).toBeLessThanOrEqual(MAX_EXPORT_EDGE_PX);
  });

  it("formats video timestamps under and above 1 hour cleanly", () => {
    expect(formatTimestamp(-5)).toBe("00:00");
    expect(formatTimestamp(Number.NaN)).toBe("00:00");
    expect(formatTimestamp(14.9)).toBe("00:14");
    expect(formatTimestamp(65)).toBe("01:05");
    expect(formatTimestamp(3599)).toBe("59:59");
    expect(formatTimestamp(3734)).toBe("1:02:14");
  });

  it("builds safe annotated PNG filenames for images and timestamped video frames", () => {
    expect(buildAnnotatedFilename("hero screen.jpg")).toBe(
      "hero-screen-annotated.png",
    );
    expect(buildAnnotatedFilename("bug-repro.mp4", 14)).toBe(
      "bug-repro-00-14-annotated.png",
    );
    expect(buildAnnotatedFilename("long-recording.mov", 3734)).toBe(
      "long-recording-1-02-14-annotated.png",
    );
  });
});

describe("media-annotation reducer state machine", () => {
  it("supports pin/box creation, auto-numbering, note edits, drag moves, delete renumbering, undo, and clear", () => {
    let state = createInitialImageAnnotationState({
      naturalHeight: 800,
      naturalWidth: 1200,
      src: "blob:image-1",
    });

    state = mediaAnnotationReducer(state, { type: "add_pin", x: 0.2, y: 0.3 });
    const pin1Id = getActiveFrame(state)!.annotations[0]!.id;
    expect(getActiveFrame(state)!.annotations[0]).toMatchObject({
      kind: "pin",
      number: 1,
      x: 0.2,
      y: 0.3,
    });
    expect(state.editingId).toBe(pin1Id);

    state = mediaAnnotationReducer(state, {
      id: pin1Id,
      note: "Increase heading size",
      type: "update_note",
    });

    state = mediaAnnotationReducer(state, {
      rect: { height: 0.2, width: 0.25, x: 0.6, y: 0.5 },
      type: "add_box",
    });
    const box2Id = getActiveFrame(state)!.annotations[1]!.id;
    expect(getActiveFrame(state)!.annotations[1]).toMatchObject({
      kind: "box",
      number: 2,
    });

    state = mediaAnnotationReducer(state, { type: "add_pin", x: 0.8, y: 0.85 });
    expect(
      getActiveFrame(state)!.annotations.map((item) => item.number),
    ).toEqual([1, 2, 3]);

    // Drag pin 1 with history snapshot recording
    const beforeMove = createHistorySnapshot(state);
    state = mediaAnnotationReducer(state, {
      id: pin1Id,
      recordHistory: false,
      type: "move_pin",
      x: 0.35,
      y: 0.45,
    });
    state = mediaAnnotationReducer(state, {
      snapshot: beforeMove,
      type: "push_history_snapshot",
    });
    expect(getActiveFrame(state)!.annotations[0]).toMatchObject({
      x: 0.35,
      y: 0.45,
    });

    // Undo restores pin 1 back to (0.2, 0.3)
    state = mediaAnnotationReducer(state, { type: "undo" });
    expect(getActiveFrame(state)!.annotations[0]).toMatchObject({
      x: 0.2,
      y: 0.3,
    });

    // Deleting item #2 renumbers remaining items to [1, 2]
    state = mediaAnnotationReducer(state, {
      id: box2Id,
      type: "delete_annotation",
    });
    expect(
      getActiveFrame(state)!.annotations.map((item) => item.number),
    ).toEqual([1, 2]);
    expect(getTotalAnnotationCount(state)).toBe(2);

    // Clear empties active frame and can be undone cleanly
    state = mediaAnnotationReducer(state, { type: "clear_active_frame" });
    expect(getTotalAnnotationCount(state)).toBe(0);
    state = mediaAnnotationReducer(state, { type: "undo" });
    expect(getTotalAnnotationCount(state)).toBe(2);
  });

  it("sorts multi-frame video annotations ascending by timestamp, enforces frame cap, and handles frame deletion", () => {
    let state = createInitialVideoAnnotationState(makeFrame(28));
    const frame28Id = state.activeFrameId;
    state = mediaAnnotationReducer(state, { type: "add_pin", x: 0.7, y: 0.8 });
    state = mediaAnnotationReducer(state, {
      id: getActiveFrame(state)!.annotations[0]!.id,
      note: "Button click gives no feedback",
      type: "update_note",
    });

    // Add an earlier frame at 14s and an even earlier frame at 4s
    state = mediaAnnotationReducer(state, {
      frame: makeFrame(14),
      type: "add_video_frame",
    });
    const frame14Id = state.activeFrameId;
    state = mediaAnnotationReducer(state, { type: "add_pin", x: 0.5, y: 0.1 });
    state = mediaAnnotationReducer(state, {
      id: getActiveFrame(state)!.annotations[0]!.id,
      note: "Top navigation flickers",
      type: "update_note",
    });

    state = mediaAnnotationReducer(state, {
      frame: makeFrame(4),
      type: "add_video_frame",
    });

    expect(state.frames.map((frame) => frame.timestampSec)).toEqual([
      4, 14, 28,
    ]);

    // Structured video text skips the unannotated 4s frame and orders 14s before 28s
    const summary = formatVideoAnnotationsText({
      emptyNoteFallback: "Marked area",
      frames: state.frames,
    });
    expect(summary).toBe(
      "[00:14] #1 Top navigation flickers\n[00:28] #1 Button click gives no feedback",
    );

    // Enforce MAX_VIDEO_FRAMES cap
    for (let sec = 35; sec <= 75; sec += 10) {
      state = mediaAnnotationReducer(state, {
        frame: makeFrame(sec),
        type: "add_video_frame",
      });
    }
    expect(state.frames.length).toBe(MAX_VIDEO_FRAMES);

    // Delete active frame moves selection safely to a remaining frame
    state = mediaAnnotationReducer(state, {
      frameId: frame14Id,
      type: "select_video_frame",
    });
    state = mediaAnnotationReducer(state, {
      frameId: frame14Id,
      type: "delete_video_frame",
    });
    expect(state.frames.some((frame) => frame.id === frame14Id)).toBe(false);
    expect(state.frames.some((frame) => frame.id === frame28Id)).toBe(true);
    expect(state.activeFrameId).not.toBe(frame14Id);
  });
});

describe("structured text formatting and draft merging", () => {
  it("formats single image annotations and falls back gracefully for empty notes", () => {
    const text = formatImageAnnotationsText({
      annotations: [
        {
          id: "a1",
          kind: "pin",
          note: "Enlarge heading",
          number: 1,
          x: 0.2,
          y: 0.2,
        },
        {
          height: 0.2,
          id: "a2",
          kind: "box",
          note: "   ",
          number: 2,
          width: 0.3,
          x: 0.5,
          y: 0.5,
        },
      ],
      emptyNoteFallback: "Marked area",
      header: "Annotations for this image:",
    });
    expect(text).toBe(
      "Annotations for this image:\n1. Enlarge heading\n2. Marked area",
    );
  });

  it("appends annotation text to existing composer drafts without overwriting them", () => {
    expect(
      mergeDraftWithAnnotationText(
        "Please review this mockup",
        "Annotations for this image:\n1. Align CTA",
      ),
    ).toBe(
      "Please review this mockup\n\nAnnotations for this image:\n1. Align CTA",
    );

    expect(
      mergeDraftWithAnnotationText(
        "",
        "Annotations for this image:\n1. Align CTA",
      ),
    ).toBe("Annotations for this image:\n1. Align CTA");
  });
});

describe("canvas compositing export and CORS SecurityError degradation", () => {
  it("exports an annotated PNG File capped to 2048px with pins, boxes, and timestamp badge", async () => {
    const fakeCtx = createFake2dContext();
    let createdCanvas: HTMLCanvasElement | undefined;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(
      (tagName: string) => {
        const el = origCreateElement(tagName);
        if (tagName.toLowerCase() === "canvas") {
          createdCanvas = el as HTMLCanvasElement;
          vi.spyOn(createdCanvas, "getContext").mockReturnValue(fakeCtx);
          vi.spyOn(createdCanvas, "toBlob").mockImplementation((cb) => {
            cb(new Blob(["png-data"], { type: "image/png" }));
          });
        }
        return el;
      },
    );

    const result = await renderAnnotatedImageFile({
      annotations: [
        { id: "p1", kind: "pin", note: "Header", number: 1, x: 0.2, y: 0.1 },
        {
          height: 0.25,
          id: "b2",
          kind: "box",
          note: "CTA",
          number: 2,
          width: 0.3,
          x: 0.6,
          y: 0.7,
        },
      ],
      filename: "clip-00-14-annotated.png",
      naturalHeight: 2160,
      naturalWidth: 3840,
      source: document.createElement("img"),
      timestampLabel: "00:14",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.width).toBe(2048);
      expect(result.height).toBe(1152);
      expect(result.file).toBeInstanceOf(File);
      expect(result.file.type).toBe("image/png");
      expect(result.file.name).toBe("clip-00-14-annotated.png");
    }
    expect(createdCanvas?.width).toBe(2048);
    expect(createdCanvas?.height).toBe(1152);
    expect(fakeCtx.drawImage).toHaveBeenCalledOnce();
    expect(fakeCtx.fillText).toHaveBeenCalledWith(
      "1",
      expect.any(Number),
      expect.any(Number),
    );
    expect(fakeCtx.fillText).toHaveBeenCalledWith(
      "2",
      expect.any(Number),
      expect.any(Number),
    );
    expect(fakeCtx.fillText).toHaveBeenCalledWith(
      "00:14",
      expect.any(Number),
      expect.any(Number),
    );
  });

  it("degrades gracefully with cors_restricted when canvas export throws SecurityError", async () => {
    const fakeCtx = createFake2dContext();
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(
      (tagName: string) => {
        const el = origCreateElement(tagName);
        if (tagName.toLowerCase() === "canvas") {
          const canvas = el as HTMLCanvasElement;
          vi.spyOn(canvas, "getContext").mockReturnValue(fakeCtx);
          vi.spyOn(canvas, "toBlob").mockImplementation(() => {
            throw new DOMException(
              "The canvas has been tainted by cross-origin data.",
              "SecurityError",
            );
          });
        }
        return el;
      },
    );

    const result = await renderAnnotatedImageFile({
      annotations: [
        { id: "p1", kind: "pin", note: "Fix", number: 1, x: 0.5, y: 0.5 },
      ],
      filename: "remote-annotated.png",
      naturalHeight: 600,
      naturalWidth: 800,
      source: document.createElement("img"),
    });

    expect(result).toEqual({ ok: false, reason: "cors_restricted" });
    expect(
      isCanvasSecurityError(new DOMException("Tainted", "SecurityError")),
    ).toBe(true);
  });

  it("captures decoded video frames and catches SecurityError on CORS-restricted remote videos without throwing", () => {
    const fakeCtx = createFake2dContext();
    const origCreateElement = document.createElement.bind(document);
    let mode: "ok" | "cors" = "ok";

    vi.spyOn(document, "createElement").mockImplementation(
      (tagName: string) => {
        const el = origCreateElement(tagName);
        if (tagName.toLowerCase() === "canvas") {
          const canvas = el as HTMLCanvasElement;
          vi.spyOn(canvas, "getContext").mockReturnValue(fakeCtx);
          vi.spyOn(canvas, "toDataURL").mockImplementation(() => {
            if (mode === "cors") {
              throw new DOMException(
                "Tainted canvases may not be exported.",
                "SecurityError",
              );
            }
            return "data:image/png;base64,AAAA";
          });
        }
        return el;
      },
    );

    const video = origCreateElement("video");
    Object.defineProperties(video, {
      currentTime: { configurable: true, value: 14.4 },
      readyState: { configurable: true, value: 0 },
      videoHeight: { configurable: true, value: 0 },
      videoWidth: { configurable: true, value: 0 },
    });
    expect(captureVideoElementFrame(video)).toEqual({
      ok: false,
      reason: "not_ready",
    });

    Object.defineProperties(video, {
      readyState: { configurable: true, value: 4 },
      videoHeight: { configurable: true, value: 2160 },
      videoWidth: { configurable: true, value: 3840 },
    });
    const ok = captureVideoElementFrame(video);
    expect(ok).toEqual({
      frame: {
        dataUrl: "data:image/png;base64,AAAA",
        naturalHeight: 2160,
        naturalWidth: 3840,
        timestampSec: 14.4,
      },
      ok: true,
    });

    mode = "cors";
    const restricted = captureVideoElementFrame(video);
    expect(restricted).toEqual({ ok: false, reason: "cors_restricted" });
  });
});
