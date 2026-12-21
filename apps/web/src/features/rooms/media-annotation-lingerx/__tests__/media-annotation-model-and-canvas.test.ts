// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderAnnotatedImageFile } from "../media-annotation-canvas";
import {
  ANNOTATION_MARKER_FILL,
  computeMarkerMetrics,
  resolveBoxPlacement,
  resolveCanonicalTimestampPlacement,
  resolvePinPlacements,
  resolveTimestampBadgePlacement,
} from "../media-annotation-geometry";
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
  normalizedToPixelBox,
  normalizedToPixelPoint,
  pixelToNormalizedPoint,
  resolveFrameTimestampLabels,
  truncateTimestampTenths,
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
    lineCap: "butt" as CanvasLineCap,
    lineTo: vi.fn(),
    lineWidth: 1,
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
    moveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    restore: vi.fn(),
    rotate: vi.fn(),
    save: vi.fn(),
    shadowBlur: 0,
    shadowColor: "",
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    stroke: vi.fn(),
    strokeStyle: "",
    textAlign: "left" as CanvasTextAlign,
    textBaseline: "alphabetic" as CanvasTextBaseline,
    translate: vi.fn(),
    ...overrides,
  } as unknown as CanvasRenderingContext2D;
}

function spyCanvas2dContext(fakeCtx: CanvasRenderingContext2D) {
  return vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(((contextId: string) =>
      contextId === "2d" ? fakeCtx : null) as HTMLCanvasElement["getContext"]);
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

  it("truncates sub-second timestamps without carrying into the next second and formats cleanly", () => {
    expect(truncateTimestampTenths(-5)).toBe(0);
    expect(truncateTimestampTenths(14.98)).toBe(14.9);
    expect(truncateTimestampTenths(14.12)).toBe(14.1);

    expect(formatTimestamp(-5)).toBe("00:00");
    expect(formatTimestamp(Number.NaN)).toBe("00:00");
    expect(formatTimestamp(14.98)).toBe("00:14");
    expect(formatTimestamp(14.98, { includeTenths: true })).toBe("00:14.9");
    expect(formatTimestamp(65)).toBe("01:05");
    expect(formatTimestamp(3599)).toBe("59:59");
    expect(formatTimestamp(3734)).toBe("1:02:14");
  });

  it("builds safe annotated PNG filenames for images and sub-second/whole-second video frames", () => {
    expect(buildAnnotatedFilename("hero screen.jpg")).toBe(
      "hero-screen-annotated.png",
    );
    expect(buildAnnotatedFilename("bug-repro.mp4", "00:14")).toBe(
      "bug-repro-00-14-annotated.png",
    );
    expect(buildAnnotatedFilename("bug-repro.mp4", "00:14.9")).toBe(
      "bug-repro-00-14.9-annotated.png",
    );
    expect(buildAnnotatedFilename("long-recording.mov", "1:02:14")).toBe(
      "long-recording-1-02-14-annotated.png",
    );
  });
});

describe("shared marker geometry, edge callouts, ultra-flat bounds, and timestamp avoidance", () => {
  it("separates edge-clamped pins at (0,0) and (1%,1%) with callout leader lines to exact raw anchors", () => {
    const placements = resolvePinPlacements(
      [
        { id: "p1", kind: "pin", note: "Origin", number: 1, x: 0, y: 0 },
        { id: "p2", kind: "pin", note: "Offset", number: 2, x: 0.01, y: 0.01 },
      ],
      2048,
      1152,
    );
    const [p1, p2] = placements;
    expect(p1).toBeDefined();
    expect(p2).toBeDefined();
    expect(p1!.hasCallout).toBe(true);
    expect(p2!.hasCallout).toBe(true);
    expect(p1!.anchorX).toBe(0);
    expect(p1!.anchorY).toBe(0);
    expect(p2!.anchorX).toBeCloseTo(20.48, 2);
    expect(p2!.anchorY).toBeCloseTo(11.52, 2);

    const badgeDistance = Math.hypot(
      p2!.badgeX - p1!.badgeX,
      p2!.badgeY - p1!.badgeY,
    );
    expect(badgeDistance).toBeGreaterThanOrEqual(p1!.radius * 2);

    for (const pin of placements) {
      expect(pin.badgeX - pin.radius).toBeGreaterThanOrEqual(0);
      expect(pin.badgeY - pin.radius).toBeGreaterThanOrEqual(0);
      expect(pin.badgeX + pin.radius).toBeLessThanOrEqual(2048);
      expect(pin.badgeY + pin.radius).toBeLessThanOrEqual(1152);
    }
  });

  it("separates dual same-edge pins on all 4 edges in both forward and reverse order and keeps single edge callouts outside badge circles", () => {
    const edgeCases: readonly {
      readonly label: string;
      readonly pair: readonly [
        { readonly x: number; readonly y: number },
        { readonly x: number; readonly y: number },
      ];
    }[] = [
      {
        label: "right-edge forward",
        pair: [
          { x: 0.982, y: 0.5 },
          { x: 0.998, y: 0.5 },
        ],
      },
      {
        label: "right-edge reverse",
        pair: [
          { x: 0.998, y: 0.5 },
          { x: 0.982, y: 0.5 },
        ],
      },
      {
        label: "left-edge forward",
        pair: [
          { x: 0.002, y: 0.5 },
          { x: 0.018, y: 0.5 },
        ],
      },
      {
        label: "left-edge reverse",
        pair: [
          { x: 0.018, y: 0.5 },
          { x: 0.002, y: 0.5 },
        ],
      },
      {
        label: "top-edge forward",
        pair: [
          { x: 0.5, y: 0.004 },
          { x: 0.5, y: 0.022 },
        ],
      },
      {
        label: "top-edge reverse",
        pair: [
          { x: 0.5, y: 0.022 },
          { x: 0.5, y: 0.004 },
        ],
      },
      {
        label: "bottom-edge forward",
        pair: [
          { x: 0.5, y: 0.978 },
          { x: 0.5, y: 0.996 },
        ],
      },
      {
        label: "bottom-edge reverse",
        pair: [
          { x: 0.5, y: 0.996 },
          { x: 0.5, y: 0.978 },
        ],
      },
    ];

    for (const dims of [
      { height: 563, width: 1000 },
      { height: 1152, width: 2048 },
    ]) {
      for (const testCase of edgeCases) {
        const [a, b] = resolvePinPlacements(
          [
            {
              id: "p1",
              kind: "pin",
              note: "First",
              number: 1,
              x: testCase.pair[0].x,
              y: testCase.pair[0].y,
            },
            {
              id: "p2",
              kind: "pin",
              note: "Second",
              number: 2,
              x: testCase.pair[1].x,
              y: testCase.pair[1].y,
            },
          ],
          dims.width,
          dims.height,
        );
        expect(a, testCase.label).toBeDefined();
        expect(b, testCase.label).toBeDefined();
        const separation = Math.hypot(
          b!.badgeX - a!.badgeX,
          b!.badgeY - a!.badgeY,
        );
        expect(separation, testCase.label).toBeGreaterThanOrEqual(
          a!.radius * 2,
        );
        for (const pin of [a!, b!]) {
          expect(pin.badgeX - pin.radius).toBeGreaterThanOrEqual(0);
          expect(pin.badgeY - pin.radius).toBeGreaterThanOrEqual(0);
          expect(pin.badgeX + pin.radius).toBeLessThanOrEqual(dims.width);
          expect(pin.badgeY + pin.radius).toBeLessThanOrEqual(dims.height);
          const anchorDist = Math.hypot(
            pin.badgeX - pin.anchorX,
            pin.badgeY - pin.anchorY,
          );
          if (pin.hasCallout) {
            expect(anchorDist, testCase.label).toBeGreaterThan(
              pin.radius + pin.anchorDotRadius,
            );
          }
        }
      }
    }

    // Single pin near right edge (x=99%): callout stem & anchor dot must sit strictly outside badge circle.
    const [singleEdge] = resolvePinPlacements(
      [{ id: "p1", kind: "pin", note: "Edge", number: 1, x: 0.99, y: 0.5 }],
      1000,
      563,
    );
    expect(singleEdge!.hasCallout).toBe(true);
    const badgeToAnchor = Math.hypot(
      singleEdge!.anchorX - singleEdge!.badgeX,
      singleEdge!.anchorY - singleEdge!.badgeY,
    );
    expect(badgeToAnchor).toBeGreaterThan(
      singleEdge!.radius + singleEdge!.anchorDotRadius,
    );
    const exposedStem = Math.hypot(
      singleEdge!.anchorX - singleEdge!.calloutStartX,
      singleEdge!.anchorY - singleEdge!.calloutStartY,
    );
    expect(exposedStem).toBeGreaterThan(singleEdge!.anchorDotRadius);
  });

  it("clamps badge radii and coordinates strictly inside ultra-flat 2048x32 images", () => {
    const metrics = computeMarkerMetrics(2048, 32);
    expect(metrics.pinRadius * 2).toBeLessThanOrEqual(32);
    expect(metrics.boxBadgeRadius * 2).toBeLessThanOrEqual(32);

    const [pin] = resolvePinPlacements(
      [{ id: "p1", kind: "pin", note: "Flat", number: 1, x: 0.5, y: 0 }],
      2048,
      32,
    );
    expect(pin!.badgeY - pin!.radius).toBeGreaterThanOrEqual(0);
    expect(pin!.badgeY + pin!.radius).toBeLessThanOrEqual(32);

    const box = resolveBoxPlacement(
      {
        height: 0.5,
        id: "b1",
        kind: "box",
        note: "Flat box",
        number: 1,
        width: 0.2,
        x: 0.1,
        y: 0,
      },
      2048,
      32,
    );
    expect(box.badgeY - box.radius).toBeGreaterThanOrEqual(0);
    expect(box.badgeY + box.radius).toBeLessThanOrEqual(32);
  });

  it("moves the video timestamp pill away from top-left when a marker occupies that corner", () => {
    const emptyCorner = resolveTimestampBadgePlacement({
      annotations: [],
      height: 720,
      label: "00:14",
      width: 1280,
    });
    expect(emptyCorner.corner).toBe("top-left");

    const topLeftBusy = resolveTimestampBadgePlacement({
      annotations: [
        { id: "p1", kind: "pin", note: "Corner", number: 1, x: 0.02, y: 0.03 },
      ],
      height: 720,
      label: "00:14",
      width: 1280,
    });
    expect(topLeftBusy.corner).toBe("top-right");

    const topRowBusy = resolveTimestampBadgePlacement({
      annotations: [
        { id: "p1", kind: "pin", note: "TL", number: 1, x: 0.02, y: 0.03 },
        { id: "p2", kind: "pin", note: "TR", number: 2, x: 0.96, y: 0.03 },
      ],
      height: 720,
      label: "00:14",
      width: 1280,
    });
    expect(topRowBusy.corner).toBe("bottom-left");
  });

  it("keeps timestamp pills strictly inside both ultra-narrow 32x2048 and ultra-flat 2048x32 frames", () => {
    const narrowPortrait = resolveTimestampBadgePlacement({
      annotations: [],
      height: 2048,
      label: "00:14",
      measuredTextWidth: 50,
      width: 32,
    });
    expect(narrowPortrait.orientation).toBe("vertical");
    expect(narrowPortrait.width).toBeGreaterThan(0);
    expect(narrowPortrait.height).toBeGreaterThan(0);
    expect(narrowPortrait.maxTextWidth).toBeGreaterThan(0);
    expect(narrowPortrait.x).toBeGreaterThanOrEqual(0);
    expect(narrowPortrait.y).toBeGreaterThanOrEqual(0);
    expect(narrowPortrait.x + narrowPortrait.width).toBeLessThanOrEqual(32);
    expect(narrowPortrait.y + narrowPortrait.height).toBeLessThanOrEqual(2048);

    const ultraFlat = resolveTimestampBadgePlacement({
      annotations: [],
      height: 32,
      label: "00:14",
      measuredTextWidth: 50,
      width: 2048,
    });
    expect(ultraFlat.orientation).toBe("horizontal");
    expect(ultraFlat.width).toBeGreaterThan(0);
    expect(ultraFlat.height).toBeGreaterThan(0);
    expect(ultraFlat.maxTextWidth).toBeGreaterThan(0);
    expect(ultraFlat.x).toBeGreaterThanOrEqual(0);
    expect(ultraFlat.y).toBeGreaterThanOrEqual(0);
    expect(ultraFlat.x + ultraFlat.width).toBeLessThanOrEqual(2048);
    expect(ultraFlat.y + ultraFlat.height).toBeLessThanOrEqual(32);
  });

  it("places video timestamps along open edge spans with zero badge intersection when all corners or strip ends are occupied", async () => {
    const rectsIntersect = (
      a: { left: number; top: number; right: number; bottom: number },
      b: { left: number; top: number; right: number; bottom: number },
    ) =>
      Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
      Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);

    const assertCollisionFreeTimestamp = (input: {
      readonly height: number;
      readonly label: string;
      readonly measuredTextWidth?: number;
      readonly pins: readonly {
        readonly id: string;
        readonly kind: "pin";
        readonly note: string;
        readonly number: number;
        readonly x: number;
        readonly y: number;
      }[];
      readonly width: number;
    }) => {
      const pill = resolveTimestampBadgePlacement({
        annotations: input.pins,
        height: input.height,
        label: input.label,
        measuredTextWidth: input.measuredTextWidth,
        width: input.width,
      });
      expect(pill.x).toBeGreaterThanOrEqual(0);
      expect(pill.y).toBeGreaterThanOrEqual(0);
      expect(pill.x + pill.width).toBeLessThanOrEqual(input.width);
      expect(pill.y + pill.height).toBeLessThanOrEqual(input.height);

      const pillRect = {
        bottom: pill.y + pill.height,
        left: pill.x,
        right: pill.x + pill.width,
        top: pill.y,
      };
      const placedPins = resolvePinPlacements(
        input.pins,
        input.width,
        input.height,
      );
      for (const pin of placedPins) {
        const badgeRect = {
          bottom: pin.badgeY + pin.radius,
          left: pin.badgeX - pin.radius,
          right: pin.badgeX + pin.radius,
          top: pin.badgeY - pin.radius,
        };
        expect(rectsIntersect(pillRect, badgeRect)).toBe(false);
      }
      return { pill, placedPins };
    };

    // 1. 1920x1080 with all 4 corners occupied -> moves to open edge span with zero badge overlap
    const fourCornerPins = [
      {
        id: "p1",
        kind: "pin" as const,
        note: "TL",
        number: 1,
        x: 0.075,
        y: 0.064,
      },
      {
        id: "p2",
        kind: "pin" as const,
        note: "TR",
        number: 2,
        x: 0.94,
        y: 0.064,
      },
      {
        id: "p3",
        kind: "pin" as const,
        note: "BL",
        number: 3,
        x: 0.075,
        y: 0.936,
      },
      {
        id: "p4",
        kind: "pin" as const,
        note: "BR",
        number: 4,
        x: 0.94,
        y: 0.936,
      },
    ];
    const hd1080 = assertCollisionFreeTimestamp({
      height: 1080,
      label: "00:14",
      measuredTextWidth: 110,
      pins: fourCornerPins,
      width: 1920,
    });
    expect(hd1080.pill.orientation).toBe("horizontal");

    // Verify exported Canvas fillText coordinates on 1920x1080 also have zero badge overlap
    const fakeCtx = createFake2dContext({
      measureText: vi.fn(
        (text: string) => ({ width: text.length * 22 }) as TextMetrics,
      ),
    });
    spyCanvas2dContext(fakeCtx);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob(["png-data"], { type: "image/png" }));
    });
    const exported1080 = await renderAnnotatedImageFile({
      annotations: fourCornerPins,
      filename: "corners-00-14-annotated.png",
      naturalHeight: 1080,
      naturalWidth: 1920,
      source: document.createElement("img"),
      timestampLabel: "00:14",
    });
    expect(exported1080.ok).toBe(true);
    const tsCall = vi
      .mocked(fakeCtx.fillText)
      .mock.calls.find(([label]) => label === "00:14")!;
    expect(tsCall).toBeDefined();
    const tsTextX = Number(tsCall[1]);
    const tsTextY = Number(tsCall[2]);
    const tsTextRect = {
      bottom: tsTextY + 18,
      left: tsTextX,
      right: tsTextX + 110,
      top: tsTextY - 18,
    };
    for (const pin of hd1080.placedPins) {
      expect(
        rectsIntersect(tsTextRect, {
          bottom: pin.badgeY + pin.radius,
          left: pin.badgeX - pin.radius,
          right: pin.badgeX + pin.radius,
          top: pin.badgeY - pin.radius,
        }),
      ).toBe(false);
    }

    // 2. 32x2048 narrow portrait strip with both ends pinned (both "00:14" and "00:14.9")
    const portraitEndPins = [
      {
        id: "p1",
        kind: "pin" as const,
        note: "Top",
        number: 1,
        x: 0.5,
        y: 0.025,
      },
      {
        id: "p2",
        kind: "pin" as const,
        note: "Bot",
        number: 2,
        x: 0.5,
        y: 0.975,
      },
    ];
    for (const label of ["00:14", "00:14.9"]) {
      const portrait = assertCollisionFreeTimestamp({
        height: 2048,
        label,
        measuredTextWidth: label.length * 10,
        pins: portraitEndPins,
        width: 32,
      });
      expect(portrait.pill.orientation).toBe("vertical");
    }

    // 3. 2048x32 ultra-flat strip with both ends pinned (both "00:14" and "00:14.9")
    const landscapeEndPins = [
      {
        id: "p1",
        kind: "pin" as const,
        note: "Left",
        number: 1,
        x: 0.025,
        y: 0.5,
      },
      {
        id: "p2",
        kind: "pin" as const,
        note: "Right",
        number: 2,
        x: 0.975,
        y: 0.5,
      },
    ];
    for (const label of ["00:14", "00:14.9"]) {
      const flat = assertCollisionFreeTimestamp({
        height: 32,
        label,
        measuredTextWidth: label.length * 10,
        pins: landscapeEndPins,
        width: 2048,
      });
      expect(flat.pill.orientation).toBe("horizontal");
    }
  });

  it("produces identical canonical export-space timestamp placement across boundary points when preview and export share Canvas 2D measureText", async () => {
    const fakeCtx = createFake2dContext({
      measureText: vi.fn(function (
        this: CanvasRenderingContext2D,
        text: string,
      ) {
        const sizeMatch = /(\d+(?:\.\d+)?)px/u.exec(this.font);
        const px = sizeMatch ? Number(sizeMatch[1]) : 16;
        // Realistic monospace advance (0.60em, distinct from 0.66em fallback)
        return { width: text.length * px * 0.6 } as TextMetrics;
      }),
    });
    spyCanvas2dContext(fakeCtx);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob(["png-data"], { type: "image/png" }));
    });

    const fourCorners = [
      {
        id: "c1",
        kind: "pin" as const,
        note: "TL",
        number: 1,
        x: 0.075,
        y: 0.064,
      },
      {
        id: "c2",
        kind: "pin" as const,
        note: "TR",
        number: 2,
        x: 0.94,
        y: 0.064,
      },
      {
        id: "c3",
        kind: "pin" as const,
        note: "BL",
        number: 3,
        x: 0.075,
        y: 0.936,
      },
      {
        id: "c4",
        kind: "pin" as const,
        note: "BR",
        number: 4,
        x: 0.94,
        y: 0.936,
      },
    ];

    const boundaryCases = [
      {
        annotations: [
          {
            id: "p1",
            kind: "pin" as const,
            note: "Boundary 1",
            number: 1,
            x: 153 / 1044,
            y: 38 / 587,
          },
        ],
        label: "00:14",
        name: "1920x1080 single pin at (153/1044, 38/587)",
      },
      {
        annotations: [
          ...fourCorners,
          {
            id: "p5",
            kind: "pin" as const,
            note: "Boundary 5",
            number: 5,
            x: 442 / 1044,
            y: 38 / 587,
          },
        ],
        label: "00:14",
        name: "1920x1080 4 corners + 5th pin at (442/1044, 38/587)",
      },
      {
        annotations: [
          ...fourCorners,
          {
            id: "p5",
            kind: "pin" as const,
            note: "Boundary 5 tenths",
            number: 5,
            x: 430 / 1044,
            y: 38 / 587,
          },
        ],
        label: "00:14.9",
        name: "1920x1080 4 corners + 5th pin at (430/1044, 38/587) with 00:14.9",
      },
    ];

    for (const tc of boundaryCases) {
      vi.mocked(fakeCtx.fillText).mockClear();
      const previewCanonical = resolveCanonicalTimestampPlacement({
        annotations: tc.annotations,
        label: tc.label,
        naturalHeight: 1080,
        naturalWidth: 1920,
      });
      const exported = await renderAnnotatedImageFile({
        annotations: tc.annotations,
        filename: "parity.png",
        naturalHeight: 1080,
        naturalWidth: 1920,
        source: document.createElement("img"),
        timestampLabel: tc.label,
      });
      expect(exported.ok, tc.name).toBe(true);
      const tsCall = vi
        .mocked(fakeCtx.fillText)
        .mock.calls.find(([text]) => text === tc.label);
      expect(tsCall, tc.name).toBeDefined();
      const expectedTextX =
        previewCanonical.pill.x +
        previewCanonical.pill.padX +
        previewCanonical.pill.dotRadius * 2 +
        previewCanonical.pill.dotGap;
      const expectedTextY =
        previewCanonical.pill.y + previewCanonical.pill.height / 2 + 0.5;
      expect(Number(tsCall![1]), tc.name).toBeCloseTo(expectedTextX, 4);
      expect(Number(tsCall![2]), tc.name).toBeCloseTo(expectedTextY, 4);
    }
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

  it("keeps distinct sub-second moments inside the same whole second separate without cross-copying annotations", () => {
    let state = createInitialVideoAnnotationState(makeFrame(14.1));
    const firstFrameId = state.activeFrameId;
    state = mediaAnnotationReducer(state, { type: "add_pin", x: 0.2, y: 0.2 });
    state = mediaAnnotationReducer(state, {
      id: getActiveFrame(state)!.annotations[0]!.id,
      note: "Header opens",
      type: "update_note",
    });

    // Capturing 14.98s truncates to 14.9s and stays separate from 14.1s
    state = mediaAnnotationReducer(state, {
      frame: makeFrame(14.98),
      type: "add_video_frame",
    });
    const secondFrameId = state.activeFrameId;
    expect(state.frames).toHaveLength(2);
    expect(secondFrameId).not.toBe(firstFrameId);
    expect(getActiveFrame(state)!.timestampSec).toBe(14.9);
    expect(getActiveFrame(state)!.annotations).toEqual([]);

    state = mediaAnnotationReducer(state, { type: "add_pin", x: 0.8, y: 0.7 });
    state = mediaAnnotationReducer(state, {
      id: getActiveFrame(state)!.annotations[0]!.id,
      note: "Drawer clips",
      type: "update_note",
    });

    // Distinct whole second stays compact (00:28) while 14.1/14.9 show tenths
    state = mediaAnnotationReducer(state, {
      frame: makeFrame(28.0),
      type: "add_video_frame",
    });
    state = mediaAnnotationReducer(state, { type: "add_pin", x: 0.5, y: 0.5 });
    state = mediaAnnotationReducer(state, {
      id: getActiveFrame(state)!.annotations[0]!.id,
      note: "Toast overlaps",
      type: "update_note",
    });

    const labels = resolveFrameTimestampLabels(state.frames);
    expect(labels.get(firstFrameId)).toBe("00:14.1");
    expect(labels.get(secondFrameId)).toBe("00:14.9");
    expect(labels.get(state.activeFrameId)).toBe("00:28");

    expect(
      formatVideoAnnotationsText({
        emptyNoteFallback: "Marked area",
        frames: state.frames,
      }),
    ).toBe(
      "[00:14.1] #1 Header opens\n[00:14.9] #1 Drawer clips\n[00:28] #1 Toast overlaps",
    );

    // Re-capturing the exact same tenth focuses the existing frame without wiping notes
    state = mediaAnnotationReducer(state, {
      frame: makeFrame(14.12),
      type: "add_video_frame",
    });
    expect(state.activeFrameId).toBe(firstFrameId);
    expect(getActiveFrame(state)!.annotations[0]!.note).toBe("Header opens");
  });

  it("establishes the first picked video frame as baseline so immediate undo does not empty frames", () => {
    let state = createInitialVideoAnnotationState();
    expect(state.frames).toHaveLength(0);
    state = mediaAnnotationReducer(state, {
      frame: makeFrame(12.3),
      type: "add_video_frame",
    });
    expect(state.frames).toHaveLength(1);
    expect(state.past).toHaveLength(0);

    const afterUndo = mediaAnnotationReducer(state, { type: "undo" });
    expect(afterUndo.frames).toHaveLength(1);
    expect(afterUndo.activeFrameId).toBe(state.activeFrameId);
  });

  it("caps retained media pool entries across repeated frame additions and deletions", () => {
    let state = createInitialVideoAnnotationState(makeFrame(1));
    for (let sec = 2; sec <= 20; sec += 1) {
      state = mediaAnnotationReducer(state, {
        frame: makeFrame(sec, {
          dataUrl: `data:image/png;base64,UNIQUE_FRAME_${sec}`,
        }),
        type: "add_video_frame",
      });
      if (state.frames.length >= MAX_VIDEO_FRAMES) {
        state = mediaAnnotationReducer(state, {
          frameId: state.frames[0]!.id,
          type: "delete_video_frame",
        });
      }
    }
    expect(Object.keys(state.mediaPool).length).toBeLessThanOrEqual(10);
  });

  it("prunes mediaPool to <= 10 even when re-capturing an 11th frame after deleting all active frames", () => {
    let state = createInitialVideoAnnotationState(
      makeFrame(1, { dataUrl: "data:image/png;base64,POOL_1" }),
    );
    for (let sec = 2; sec <= 10; sec += 1) {
      state = mediaAnnotationReducer(state, {
        frame: makeFrame(sec, {
          dataUrl: `data:image/png;base64,POOL_${sec}`,
        }),
        type: "add_video_frame",
      });
      if (state.frames.length >= MAX_VIDEO_FRAMES) {
        state = mediaAnnotationReducer(state, {
          frameId: state.frames[0]!.id,
          type: "delete_video_frame",
        });
      }
    }
    // Delete every remaining active frame so frames.length === 0 while past still holds 10 unique media keys.
    while (state.frames.length > 0) {
      state = mediaAnnotationReducer(state, {
        frameId: state.frames[0]!.id,
        type: "delete_video_frame",
      });
    }
    expect(state.frames).toHaveLength(0);
    expect(Object.keys(state.mediaPool).length).toBeLessThanOrEqual(10);

    // Capturing an 11th unique frame from empty frames must still prune mediaPool <= 10.
    state = mediaAnnotationReducer(state, {
      frame: makeFrame(11, { dataUrl: "data:image/png;base64,POOL_11" }),
      type: "add_video_frame",
    });
    expect(state.frames).toHaveLength(1);
    expect(Object.keys(state.mediaPool).length).toBeLessThanOrEqual(10);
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

    const summary = formatVideoAnnotationsText({
      emptyNoteFallback: "Marked area",
      frames: state.frames,
    });
    expect(summary).toBe(
      "[00:14] #1 Top navigation flickers\n[00:28] #1 Button click gives no feedback",
    );

    for (let sec = 35; sec <= 75; sec += 10) {
      state = mediaAnnotationReducer(state, {
        frame: makeFrame(sec),
        type: "add_video_frame",
      });
    }
    expect(state.frames.length).toBe(MAX_VIDEO_FRAMES);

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

describe("structured text formatting", () => {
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
});

describe("canvas compositing export and structured SecurityError classification", () => {
  it("exports an annotated PNG File capped to 2048px with WCAG AA accent, edge callouts, boxes, and timestamp badge", async () => {
    const fakeCtx = createFake2dContext();
    let exportedCanvasSize: { height: number; width: number } | undefined;
    spyCanvas2dContext(fakeCtx);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      function (this: HTMLCanvasElement, cb) {
        exportedCanvasSize = { height: this.height, width: this.width };
        cb(new Blob(["png-data"], { type: "image/png" }));
      },
    );

    const result = await renderAnnotatedImageFile({
      annotations: [
        { id: "p1", kind: "pin", note: "Origin", number: 1, x: 0, y: 0 },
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
    expect(exportedCanvasSize).toEqual({ height: 1152, width: 2048 });
    expect(fakeCtx.drawImage).toHaveBeenCalledOnce();
    // Edge pin at (0, 0) draws a leader line pointing to exact anchor (0, 0)
    expect(fakeCtx.lineTo).toHaveBeenCalledWith(0, 0);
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
      expect.any(Number),
    );
    expect(ANNOTATION_MARKER_FILL).toBe("#c81e2c");
  });

  it("exports non-overlapping right-edge dual pins (98.2% & 99.8%) and keeps 32x2048 / 2048x32 timestamps in bounds", async () => {
    const fakeCtx = createFake2dContext();
    spyCanvas2dContext(fakeCtx);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob(["png-data"], { type: "image/png" }));
    });

    const dualEdge = await renderAnnotatedImageFile({
      annotations: [
        { id: "p1", kind: "pin", note: "Inner", number: 1, x: 0.982, y: 0.5 },
        { id: "p2", kind: "pin", note: "Outer", number: 2, x: 0.998, y: 0.5 },
      ],
      filename: "dual-right-edge.png",
      naturalHeight: 2160,
      naturalWidth: 3840,
      source: document.createElement("img"),
    });
    expect(dualEdge.ok).toBe(true);
    const fillCalls = vi.mocked(fakeCtx.fillText).mock.calls;
    const pin1Call = fillCalls.find(([label]) => label === "1");
    const pin2Call = fillCalls.find(([label]) => label === "2");
    expect(pin1Call).toBeDefined();
    expect(pin2Call).toBeDefined();
    expect(
      Math.hypot(
        Number(pin2Call![1]) - Number(pin1Call![1]),
        Number(pin2Call![2]) - Number(pin1Call![2]),
      ),
    ).toBeGreaterThanOrEqual(60);

    // 32x2048 narrow portrait video rotates timestamp vertically inside [0..32] x [0..2048]
    const narrowCtx = createFake2dContext();
    spyCanvas2dContext(narrowCtx);
    const narrowRes = await renderAnnotatedImageFile({
      annotations: [],
      filename: "narrow-00-14-annotated.png",
      naturalHeight: 2048,
      naturalWidth: 32,
      source: document.createElement("img"),
      timestampLabel: "00:14",
    });
    expect(narrowRes.ok).toBe(true);
    expect(narrowCtx.rotate).toHaveBeenCalledWith(Math.PI / 2);
    const [tx, ty] = vi.mocked(narrowCtx.translate).mock.calls[0]!;
    expect(tx).toBeGreaterThan(0);
    expect(tx).toBeLessThan(32);
    expect(ty).toBeGreaterThan(0);
    const narrowTextCall = vi.mocked(narrowCtx.fillText).mock.calls[0]!;
    expect(narrowTextCall[0]).toBe("00:14");
    expect(ty + Number(narrowTextCall[3])).toBeLessThanOrEqual(2048);

    // 2048x32 ultra-flat video renders horizontal timestamp strictly inside [0..2048] x [0..32]
    const flatCtx = createFake2dContext();
    spyCanvas2dContext(flatCtx);
    const flatRes = await renderAnnotatedImageFile({
      annotations: [],
      filename: "flat-00-14-annotated.png",
      naturalHeight: 32,
      naturalWidth: 2048,
      source: document.createElement("img"),
      timestampLabel: "00:14",
    });
    expect(flatRes.ok).toBe(true);
    expect(flatCtx.rotate).not.toHaveBeenCalled();
    const flatTextCall = vi.mocked(flatCtx.fillText).mock.calls[0]!;
    expect(flatTextCall[0]).toBe("00:14");
    expect(Number(flatTextCall[1])).toBeGreaterThan(0);
    expect(
      Number(flatTextCall[1]) + Number(flatTextCall[3]),
    ).toBeLessThanOrEqual(2048);
    expect(Number(flatTextCall[2])).toBeGreaterThan(0);
    expect(Number(flatTextCall[2])).toBeLessThan(32);
  });

  it("classifies CORS restrictions strictly via structured SecurityError/code rather than English message prose", async () => {
    expect(
      isCanvasSecurityError(new DOMException("Blocked", "SecurityError")),
    ).toBe(true);
    expect(isCanvasSecurityError({ code: 18 })).toBe(true);
    // Plain Errors mentioning English CORS keywords must NOT be misclassified.
    expect(
      isCanvasSecurityError(new Error("cross-origin video decode failed")),
    ).toBe(false);
    expect(
      isCanvasSecurityError(new Error("tainted canvas generic error")),
    ).toBe(false);
    expect(isCanvasSecurityError("SecurityError")).toBe(false);

    const fakeCtx = createFake2dContext();
    spyCanvas2dContext(fakeCtx);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(() => {
      throw new DOMException(
        "The canvas has been tainted by cross-origin data.",
        "SecurityError",
      );
    });

    const restricted = await renderAnnotatedImageFile({
      annotations: [
        { id: "p1", kind: "pin", note: "Fix", number: 1, x: 0.5, y: 0.5 },
      ],
      filename: "remote-annotated.png",
      naturalHeight: 600,
      naturalWidth: 800,
      source: document.createElement("img"),
    });
    expect(restricted).toEqual({ ok: false, reason: "cors_restricted" });
  });

  it("captures decoded video frames and handles both SecurityError and non-CORS failures cleanly", () => {
    const fakeCtx = createFake2dContext();
    let mode: "ok" | "cors" | "generic_error" = "ok";

    spyCanvas2dContext(fakeCtx);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
      () => {
        if (mode === "cors") {
          throw new DOMException(
            "Tainted canvases may not be exported.",
            "SecurityError",
          );
        }
        if (mode === "generic_error") {
          throw new Error("cross-origin metadata warning");
        }
        return "data:image/png;base64,AAAA";
      },
    );

    const video = document.createElement("video");
    Object.defineProperties(video, {
      currentTime: { configurable: true, value: 14.98 },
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
        timestampSec: 14.9,
      },
      ok: true,
    });

    mode = "cors";
    expect(captureVideoElementFrame(video)).toEqual({
      ok: false,
      reason: "cors_restricted",
    });

    mode = "generic_error";
    expect(captureVideoElementFrame(video)).toEqual({
      ok: false,
      reason: "capture_failed",
    });
  });
});
