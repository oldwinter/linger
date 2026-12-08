// @vitest-environment jsdom
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  exportTimelapseWebm,
  WEBM_FRAME_COUNT,
  WEBM_FRAME_INTERVAL_MS,
  WEBM_TARGET_DURATION_MS,
} from "./timelapse-exporter";
import { readTimelapseThemePalette } from "./timelapse-palette";
import { createSampleTimelapseData } from "./timelapse-renderer";

// Covers commit d06c0c678 (timelapse-webm-deadline-pacing).

function createCanvas2dStub(): CanvasRenderingContext2D {
  const gradient = { addColorStop: vi.fn() };
  return {
    arc: vi.fn(),
    beginPath: vi.fn(),
    clearRect: vi.fn(),
    clip: vi.fn(),
    closePath: vi.fn(),
    createLinearGradient: vi.fn(() => gradient),
    createRadialGradient: vi.fn(() => gradient),
    drawImage: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: "",
    fillText: vi.fn(),
    font: "",
    globalAlpha: 1,
    lineCap: "butt",
    lineJoin: "miter",
    lineTo: vi.fn(),
    lineWidth: 1,
    measureText: vi.fn((text: string) => ({ width: text.length * 7.5 })),
    moveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    restore: vi.fn(),
    rotate: vi.fn(),
    save: vi.fn(),
    scale: vi.fn(),
    setLineDash: vi.fn(),
    shadowBlur: 0,
    shadowColor: "",
    stroke: vi.fn(),
    strokeStyle: "",
    textAlign: "left",
    textBaseline: "top",
    translate: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
}

describe("exportTimelapseWebm deadline pacing property invariants [d06c0c678]", () => {
  const originalCaptureStream = Object.getOwnPropertyDescriptor(
    HTMLCanvasElement.prototype,
    "captureStream",
  );

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalCaptureStream) {
      Object.defineProperty(
        HTMLCanvasElement.prototype,
        "captureStream",
        originalCaptureStream,
      );
    } else {
      Reflect.deleteProperty(HTMLCanvasElement.prototype, "captureStream");
    }
  });

  function installWebmStubs() {
    const ctx = createCanvas2dStub();
    const trackStop = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
    Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
      configurable: true,
      value: vi.fn(() => ({ getTracks: () => [{ stop: trackStop }] })),
      writable: true,
    });

    class FakeMediaRecorder {
      static isTypeSupported = vi.fn((mime: string) => mime === "video/webm");
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onerror: (() => void) | null = null;
      onstop: (() => void) | null = null;
      state: "inactive" | "recording" = "inactive";

      start() {
        this.state = "recording";
      }

      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["webm-data"]) });
        this.onstop?.();
      }
    }

    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    return { trackStop };
  }

  it("satisfies deadline pacing math, non-negative waits, monotonic progress, and clean abort across arbitrary frame latencies", async () => {
    expect(WEBM_FRAME_COUNT * WEBM_FRAME_INTERVAL_MS).toBeCloseTo(
      WEBM_TARGET_DURATION_MS,
      6,
    );

    const sampleData = createSampleTimelapseData();
    const palette = readTimelapseThemePalette(null);
    const labels = {
      activeWindow: "4h active",
      brandMark: "LingerX",
      dawnTitle: "Morning ready",
      idleReplayNote: "Idle",
      metrics: [],
      redactedBadge: "Redacted",
      titleNight: "Overnight",
    };

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.double({ min: 0, max: 80, noNaN: true }), {
          minLength: 4,
          maxLength: 12,
        }),
        fc.option(fc.integer({ min: 0, max: WEBM_FRAME_COUNT - 1 }), {
          nil: undefined,
        }),
        async (latencyPattern, abortAtFrame) => {
          const { trackStop } = installWebmStubs();
          const controller = new AbortController();
          if (abortAtFrame === 0) {
            controller.abort();
          }

          let virtualNow = 1_000;
          let frameIndex = 0;
          let startedAt = -1;
          const recordedWaits: number[] = [];
          const recordedProgress: number[] = [];

          const exportPromise = exportTimelapseWebm({
            aspectRatio: "16:9",
            avatarImages: new Map(),
            data: sampleData,
            labels,
            now: () => {
              if (startedAt < 0) {
                startedAt = virtualNow;
                return virtualNow;
              }
              // Simulate per-frame render latency before deadline calculation
              const latency =
                latencyPattern[frameIndex % latencyPattern.length]!;
              virtualNow += latency;
              return virtualNow;
            },
            onProgress: (pct) => {
              recordedProgress.push(pct);
            },
            palette,
            redact: true,
            signal: controller.signal,
            wait: async (ms) => {
              const targetElapsed = (frameIndex + 1) * WEBM_FRAME_INTERVAL_MS;
              const expectedWait = Math.max(
                0,
                targetElapsed - (virtualNow - startedAt),
              );
              expect(ms).toBeGreaterThanOrEqual(0);
              expect(ms).toBeCloseTo(expectedWait, 6);
              recordedWaits.push(ms);
              virtualNow += ms;
              frameIndex += 1;
              if (abortAtFrame !== undefined && frameIndex === abortAtFrame) {
                controller.abort();
              }
            },
          });

          if (abortAtFrame !== undefined) {
            await expect(exportPromise).rejects.toMatchObject({
              name: "AbortError",
            });
            if (abortAtFrame > 0) {
              expect(trackStop).toHaveBeenCalledTimes(1);
            }
          } else {
            const blob = await exportPromise;
            expect(blob).toBeInstanceOf(Blob);
            expect(recordedWaits).toHaveLength(WEBM_FRAME_COUNT);
            expect(virtualNow - startedAt).toBeGreaterThanOrEqual(
              WEBM_TARGET_DURATION_MS - 1e-6,
            );
            expect(recordedProgress.at(-1)).toBe(100);
            expect(trackStop).toHaveBeenCalledTimes(1);
          }

          // Progress values are always monotonically non-decreasing in [0, 100],
          // and all per-frame progress updates before completion stay in [0, 98].
          for (let i = 1; i < recordedProgress.length; i += 1) {
            expect(recordedProgress[i]!).toBeGreaterThanOrEqual(
              recordedProgress[i - 1]!,
            );
          }
          const frameProgress =
            abortAtFrame === undefined
              ? recordedProgress.slice(0, -1)
              : recordedProgress;
          for (const pct of frameProgress) {
            expect(pct).toBeGreaterThanOrEqual(0);
            expect(pct).toBeLessThanOrEqual(98);
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});
