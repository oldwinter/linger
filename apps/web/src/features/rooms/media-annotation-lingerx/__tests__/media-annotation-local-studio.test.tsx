// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { setLanguage } from "@/i18n/language";

import * as canvasModule from "../media-annotation-canvas";
import { resolveTimestampBadgePlacement } from "../media-annotation-geometry";
import {
  MAX_ASR_DURATION_SECONDS,
  MAX_VIDEO_ASR_FETCH_BYTES,
  cropNormalizedBoxToPngBase64,
  extractSpeechWindows,
  filterTranscriptSegments,
  isLocalOrSameOriginVideoUrl,
  runStudioLocalOcr,
  transcribeVideoUrlLocally,
  type StudioLocalAsrResult,
  type StudioLocalOcrResult,
} from "../media-annotation-local-ai";
import {
  createInitialImageAnnotationState,
  formatImageAnnotationsText,
  formatVideoAnnotationsText,
  getCalloutAnnotationCount,
  getRedactionCount,
  isRectFullyCoveredByRedactions,
  mediaAnnotationReducer,
} from "../media-annotation-model";
import {
  burnIrreversibleMosaicMask,
  computePixelRedactionRect,
  inspectPngChunkTypes,
  stripPngMetadataChunks,
} from "../media-annotation-redaction";
import { MediaAnnotationStudio } from "../media-annotation-studio";
import type { RedactAnnotation } from "../media-annotation-types";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

function stubStageBounds(
  stageRect: { width: number; height: number } = { width: 600, height: 400 },
  viewportRect: { width: number; height: number } = {
    width: 800,
    height: 600,
  },
) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.dataset?.annotationStage === "true") {
        return {
          bottom: stageRect.height,
          height: stageRect.height,
          left: 0,
          right: stageRect.width,
          toJSON: () => ({}),
          top: 0,
          width: stageRect.width,
          x: 0,
          y: 0,
        };
      }
      return {
        bottom: viewportRect.height,
        height: viewportRect.height,
        left: 0,
        right: viewportRect.width,
        toJSON: () => ({}),
        top: 0,
        width: viewportRect.width,
        x: 0,
        y: 0,
      };
    },
  );
}

function buildSyntheticPng(
  chunks: readonly { readonly type: string; readonly data: Uint8Array }[],
): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const totalLength =
    sig.byteLength +
    chunks.reduce((sum, chunk) => sum + 12 + chunk.data.byteLength, 0);
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  out.set(sig, 0);
  let offset = sig.byteLength;
  for (const chunk of chunks) {
    view.setUint32(offset, chunk.data.byteLength, false);
    for (let i = 0; i < 4; i += 1) {
      out[offset + 4 + i] = chunk.type.charCodeAt(i);
    }
    out.set(chunk.data, offset + 8);
    // Deterministic placeholder CRC bytes for chunk framing tests.
    view.setUint32(offset + 8 + chunk.data.byteLength, 0x12345678, false);
    offset += 12 + chunk.data.byteLength;
  }
  return out;
}

function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = hex.replace("#", "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function createPixelBackedContext(width: number, height: number) {
  interface ClipRect {
    readonly h: number;
    readonly w: number;
    readonly x: number;
    readonly y: number;
  }
  const pixels = new Uint8ClampedArray(width * height * 4);
  let fillStyle = "#000000";
  let clipRect: ClipRect | null = null;
  const saved: (ClipRect | null)[] = [];
  let pendingRect: ClipRect | null = null;

  const ctx = {
    beginPath: vi.fn(() => {
      pendingRect = null;
    }),
    clip: vi.fn(() => {
      if (pendingRect) clipRect = { ...pendingRect };
    }),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      const [r, g, b] = parseHexRgb(fillStyle);
      const x0 = Math.max(0, Math.floor(x), clipRect ? clipRect.x : 0);
      const y0 = Math.max(0, Math.floor(y), clipRect ? clipRect.y : 0);
      const x1 = Math.min(
        width,
        Math.ceil(x + w),
        clipRect ? clipRect.x + clipRect.w : width,
      );
      const y1 = Math.min(
        height,
        Math.ceil(y + h),
        clipRect ? clipRect.y + clipRect.h : height,
      );
      for (let py = y0; py < y1; py += 1) {
        for (let px = x0; px < x1; px += 1) {
          const idx = (py * width + px) * 4;
          pixels[idx] = r;
          pixels[idx + 1] = g;
          pixels[idx + 2] = b;
          pixels[idx + 3] = 255;
        }
      }
    }),
    get fillStyle() {
      return fillStyle;
    },
    set fillStyle(next: string) {
      fillStyle = next;
    },
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    rect: vi.fn((x: number, y: number, w: number, h: number) => {
      pendingRect = { h, w, x, y };
    }),
    restore: vi.fn(() => {
      clipRect = saved.pop() ?? null;
    }),
    save: vi.fn(() => {
      saved.push(clipRect ? { ...clipRect } : null);
    }),
  } as unknown as CanvasRenderingContext2D;

  return { ctx, pixels };
}

function dragOnStage(
  stage: HTMLElement,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  fireEvent.pointerDown(stage, {
    button: 0,
    clientX: from.x,
    clientY: from.y,
    pointerId: 1,
  });
  fireEvent.pointerMove(stage, {
    button: 0,
    clientX: to.x,
    clientY: to.y,
    pointerId: 1,
  });
  fireEvent.pointerUp(stage, {
    button: 0,
    clientX: to.x,
    clientY: to.y,
    pointerId: 1,
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await setLanguage("en");
});

describe("media-annotation irreversible mosaic redaction and PNG EXIF stripping", () => {
  it("burns zero-information opaque mosaic pixels identically across different underlying images and preserves outside pixels", () => {
    const width = 100;
    const height = 80;
    const canvasA = createPixelBackedContext(width, height);
    const canvasB = createPixelBackedContext(width, height);

    // Seed Image A with bright white secret text pixels (255,255,255)
    // and Image B with contrasting cyan pixels (12,210,180).
    for (let i = 0; i < width * height; i += 1) {
      const idx = i * 4;
      canvasA.pixels[idx] = 255;
      canvasA.pixels[idx + 1] = 255;
      canvasA.pixels[idx + 2] = 255;
      canvasA.pixels[idx + 3] = 255;

      canvasB.pixels[idx] = 12;
      canvasB.pixels[idx + 1] = 210;
      canvasB.pixels[idx + 2] = 180;
      canvasB.pixels[idx + 3] = 255;
    }

    const maskRect = computePixelRedactionRect(
      { height: 0.25, width: 0.4, x: 0.2, y: 0.3 },
      width,
      height,
    );
    expect(maskRect).toEqual({ height: 20, width: 40, x: 20, y: 24 });

    burnIrreversibleMosaicMask(canvasA.ctx, maskRect, width, height);
    burnIrreversibleMosaicMask(canvasB.ctx, maskRect, width, height);

    // Inside the masked rect, Image A and Image B must be byte-for-byte identical
    // (0 bits of original pixel mutual information -> 0% reverse OCR recall).
    let maskedPixelCount = 0;
    for (let py = maskRect.y; py < maskRect.y + maskRect.height; py += 1) {
      for (let px = maskRect.x; px < maskRect.x + maskRect.width; px += 1) {
        const idx = (py * width + px) * 4;
        expect(canvasA.pixels.slice(idx, idx + 4)).toEqual(
          canvasB.pixels.slice(idx, idx + 4),
        );
        // None of the original white (255,255,255) pixels survive.
        expect(canvasA.pixels[idx]).toBeLessThan(64);
        maskedPixelCount += 1;
      }
    }
    expect(maskedPixelCount).toBe(800);

    // Outside the masked rect, original pixels remain completely intact.
    expect(Array.from(canvasA.pixels.slice(0, 4))).toEqual([
      255, 255, 255, 255,
    ]);
    expect(Array.from(canvasB.pixels.slice(0, 4))).toEqual([12, 210, 180, 255]);
  });

  it("strips eXIf, tEXt, iTXt, and tIME metadata chunks from exported PNG bytes while preserving critical image chunks", async () => {
    const encoder = new TextEncoder();
    const pngWithMetadata = buildSyntheticPng([
      { data: new Uint8Array(13), type: "IHDR" },
      {
        data: encoder.encode("GPS:37.7749,-122.4194;Camera:Pro"),
        type: "eXIf",
      },
      { data: encoder.encode("Author\0secret-user-name"), type: "tEXt" },
      { data: encoder.encode("Comment\0internal-token"), type: "iTXt" },
      { data: new Uint8Array(7), type: "tIME" },
      { data: new Uint8Array([1, 2, 3, 4]), type: "IDAT" },
      { data: new Uint8Array(0), type: "IEND" },
    ]);

    expect(inspectPngChunkTypes(pngWithMetadata)).toEqual([
      "IHDR",
      "eXIf",
      "tEXt",
      "iTXt",
      "tIME",
      "IDAT",
      "IEND",
    ]);

    const stripped = stripPngMetadataChunks(pngWithMetadata);
    expect(inspectPngChunkTypes(stripped)).toEqual(["IHDR", "IDAT", "IEND"]);
    const strippedAscii = new TextDecoder("latin1").decode(stripped);
    expect(strippedAscii).not.toContain("GPS:37.7749");
    expect(strippedAscii).not.toContain("secret-user-name");
    expect(strippedAscii).not.toContain("internal-token");

    // Verify renderAnnotatedImageFile runs both mosaic burn-in and PNG EXIF stripping.
    const fakeCtx = createPixelBackedContext(200, 100).ctx;
    (fakeCtx as unknown as Record<string, unknown>).drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      fakeCtx,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob([new Uint8Array(pngWithMetadata)], { type: "image/png" }));
    });

    const mask: RedactAnnotation = {
      height: 0.3,
      id: "mask-1",
      kind: "redact",
      number: 1,
      note: "",
      width: 0.4,
      x: 0.1,
      y: 0.2,
    };
    const exported = await canvasModule.renderAnnotatedImageFile({
      annotations: [mask],
      filename: "invoice-annotated.png",
      naturalHeight: 100,
      naturalWidth: 200,
      source: {} as HTMLImageElement,
    });
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      const exportedBytes = new Uint8Array(await exported.file.arrayBuffer());
      expect(inspectPngChunkTypes(exportedBytes)).toEqual([
        "IHDR",
        "IDAT",
        "IEND",
      ]);
      expect(fakeCtx.fillRect).toHaveBeenCalled();
    }
  });

  it("keeps redaction numbering separate from pins/boxes, omits redactions from prompt text, and steers video timestamps away from masks", () => {
    let state = createInitialImageAnnotationState({
      naturalHeight: 600,
      naturalWidth: 800,
      src: "data:image/png;base64,AAA",
    });
    state = mediaAnnotationReducer(state, {
      rect: { height: 0.2, width: 0.3, x: 0.02, y: 0.02 },
      type: "add_redact",
    });
    state = mediaAnnotationReducer(state, {
      type: "add_pin",
      x: 0.5,
      y: 0.5,
    });
    state = mediaAnnotationReducer(state, {
      id: state.selectedId!,
      note: "Check button contrast",
      type: "update_note",
    });

    const frame = state.frames[0]!;
    expect(getRedactionCount(state)).toBe(1);
    expect(getCalloutAnnotationCount(state)).toBe(1);
    expect(frame.annotations[0]).toMatchObject({ kind: "redact", number: 1 });
    expect(frame.annotations[1]).toMatchObject({ kind: "pin", number: 1 });

    // Formatted prompt excludes privacy masks and preserves clean numbered callouts.
    expect(
      formatImageAnnotationsText({
        annotations: frame.annotations,
        emptyNoteFallback: "Marked area",
        header: "Annotations:",
      }),
    ).toBe("Annotations:\n1. Check button contrast");

    // Redact-only frame formats to empty text so user writes their own prompt.
    const redactOnly = [frame.annotations[0]!];
    expect(
      formatImageAnnotationsText({
        annotations: redactOnly,
        emptyNoteFallback: "Marked area",
        header: "Annotations:",
      }),
    ).toBe("");
    expect(
      formatVideoAnnotationsText({
        emptyNoteFallback: "Marked area",
        frames: [{ ...frame, annotations: redactOnly }],
      }),
    ).toBe("");

    // Timestamp placement avoids a top-left redaction mask.
    const pill = resolveTimestampBadgePlacement({
      annotations: redactOnly,
      height: 600,
      label: "00:12",
      width: 800,
    });
    expect(pill.corner).not.toBe("top-left");
  });
});

describe("media-annotation studio local OCR, mosaic tool, and local video ASR", () => {
  it("draws a privacy mosaic mask via shortcut 3 and submits cleanly without requiring numbered callouts", async () => {
    stubStageBounds();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);
    const renderSpy = vi
      .spyOn(canvasModule, "renderAnnotatedImageFile")
      .mockResolvedValue({
        file: new File(["clean"], "secret-annotated.png", {
          type: "image/png",
        }),
        height: 400,
        ok: true,
        width: 600,
      });
    const onSubmit = vi.fn(() => ({ ok: true as const }));

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={onSubmit}
        request={{
          filename: "secret.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={1}
      />,
    );

    fireEvent.keyDown(window, { key: "3" });
    expect(screen.getByTestId("media-annotation-tool-redact")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    const stage = screen.getByTestId("media-annotation-stage");
    dragOnStage(stage, { x: 60, y: 60 }, { x: 240, y: 140 });

    expect(screen.getByTestId("annotation-redact-1")).toBeInTheDocument();
    expect(screen.getByTestId("media-annotation-count")).toHaveTextContent(
      "1 mask",
    );

    fireEvent.click(screen.getByTestId("media-annotation-submit"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));

    expect(renderSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        annotations: [expect.objectContaining({ kind: "redact", number: 1 })],
      }),
    );
    expect(onSubmit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        files: [expect.any(File)],
        text: "",
      }),
    );
  });

  it("extracts text locally via tool 4 (Scan text), populates the box note, and shows calm local-only setup guidance when unavailable", async () => {
    stubStageBounds();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);

    const ocrRunner =
      vi.fn<
        (
          input: Parameters<typeof runStudioLocalOcr>[0],
        ) => Promise<StudioLocalOcrResult>
      >();
    ocrRunner.mockResolvedValueOnce({
      latencyMs: 142,
      lineCount: 1,
      ok: true,
      provider: "coreml",
      text: "ERR_CONNECTION_TIMED_OUT at gateway.ts:88",
    });
    ocrRunner.mockResolvedValueOnce({
      ok: false,
      reason: "model_unavailable",
    });

    render(
      <MediaAnnotationStudio
        localOcrRunner={ocrRunner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "stacktrace.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={2}
        tenantId="tenant-demo"
      />,
    );

    // 1. Switch to Scan text via shortcut 4 and drag a box -> fills note automatically.
    fireEvent.keyDown(window, { key: "4" });
    expect(screen.getByTestId("media-annotation-tool-ocr")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    const stage = screen.getByTestId("media-annotation-stage");
    dragOnStage(stage, { x: 40, y: 40 }, { x: 300, y: 120 });

    await waitFor(() =>
      expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
        "ERR_CONNECTION_TIMED_OUT at gateway.ts:88",
      ),
    );
    expect(screen.getByTestId("media-annotation-ocr-banner")).toHaveTextContent(
      "Local OCR complete · 142 ms",
    );
    expect(
      screen.getByTestId("media-annotation-note-copy"),
    ).toBeInTheDocument();

    // 2. Re-triggering Scan text when model is unavailable shows calm setup notice + link (zero cloud fallback).
    fireEvent.click(screen.getByTestId("media-annotation-note-ocr"));
    await waitFor(() =>
      expect(
        screen.getByTestId("media-annotation-ocr-banner"),
      ).toHaveTextContent(
        "Local OCR model (PP-OCRv6) is not ready yet. No image data was sent to the cloud.",
      ),
    );
    const modelsLink = screen.getByTestId("media-annotation-open-local-models");
    expect(modelsLink).toHaveAttribute(
      "href",
      "/t/tenant-demo/settings/models?tab=local",
    );
    expect(modelsLink).toHaveAttribute("target", "_blank");
    expect(modelsLink).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("aborts in-flight local OCR and drops late responses if the box is deleted before completion", async () => {
    stubStageBounds();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);

    let capturedSignal: AbortSignal | undefined;
    let resolveOcr!: (result: StudioLocalOcrResult) => void;
    const ocrRunner = vi.fn(
      (input: Parameters<typeof runStudioLocalOcr>[0]) => {
        capturedSignal = input.signal;
        return new Promise<StudioLocalOcrResult>((resolve) => {
          resolveOcr = resolve;
        });
      },
    );

    render(
      <MediaAnnotationStudio
        localOcrRunner={ocrRunner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "slow.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={3}
        tenantId="tenant-demo"
      />,
    );

    fireEvent.click(screen.getByTestId("media-annotation-tool-ocr"));
    dragOnStage(
      screen.getByTestId("media-annotation-stage"),
      { x: 40, y: 40 },
      { x: 240, y: 140 },
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("media-annotation-ocr-banner"),
      ).toHaveTextContent("Scanning text locally"),
    );
    expect(capturedSignal?.aborted).toBe(false);

    // Cancel in-flight OCR -> aborts request and clears scanning banner.
    fireEvent.click(screen.getByTestId("media-annotation-ocr-cancel"));
    expect(capturedSignal?.aborted).toBe(true);
    expect(
      screen.queryByTestId("media-annotation-ocr-banner"),
    ).not.toBeInTheDocument();

    // Resolving late must not mutate state or re-open banner.
    await act(async () => {
      resolveOcr({
        latencyMs: 90,
        lineCount: 1,
        ok: true,
        provider: "cpu",
        text: "stale text",
      });
    });
    expect(
      screen.queryByTestId("media-annotation-ocr-banner"),
    ).not.toBeInTheDocument();
  });

  it("extracts non-silent speech windows, transcribes via local loopback ASR only, and jumps video currentTime within <= 500ms on keyword click", async () => {
    // 1. Unit check: speech window extraction skips 2s leading silence and preserves exact startSec.
    const rate = 16_000;
    const samples = new Float32Array(rate * 5);
    for (let i = rate * 2; i < rate * 4; i += 1) {
      samples[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / rate);
    }
    const windows = extractSpeechWindows(samples, rate);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.startSec).toBeCloseTo(2.0, 1);
    expect(windows[0]!.endSec).toBeCloseTo(4.0, 1);

    // 2. Unit check: transcribeVideoUrlLocally uses fine-grained segments when provided.
    const transcribeClip = vi.fn().mockResolvedValue({
      segments: [
        { end: 1.5, start: 0.4, text: "Gateway request timeout occurred" },
      ],
      transcript: "Gateway request timeout occurred",
    });
    const asrResult = await transcribeVideoUrlLocally({
      audioContextFactory: () =>
        ({
          close: vi.fn().mockResolvedValue(undefined),
          decodeAudioData: vi.fn().mockResolvedValue({
            getChannelData: () => samples,
            length: samples.length,
            numberOfChannels: 1,
            sampleRate: rate,
          }),
        }) as unknown as AudioContext,
      fetchImpl: vi.fn().mockResolvedValue({
        arrayBuffer: async () => new ArrayBuffer(16),
        ok: true,
      }) as typeof fetch,
      transcribeClip,
      videoUrl: "blob:local-demo-video",
    });
    expect(asrResult.ok).toBe(true);
    if (asrResult.ok) {
      expect(asrResult.segments[0]).toMatchObject({
        startSec: 2.4,
        endSec: 3.5,
        text: "Gateway request timeout occurred",
      });
      expect(
        filterTranscriptSegments(asrResult.segments, "TIMEOUT"),
      ).toHaveLength(1);
    }

    // 3. UI check: VideoMomentPicker local voice search filters keywords and seeks video.currentTime accurately.
    const localAsrRunner = vi
      .fn<() => Promise<StudioLocalAsrResult>>()
      .mockResolvedValue({
        ok: true,
        segments: [
          {
            endSec: 18,
            id: "seg-1",
            startSec: 12.2,
            text: "Opening settings panel",
          },
          {
            endSec: 204,
            id: "seg-2",
            startSec: 198.4,
            text: "Request timeout triggered here",
          },
        ],
      });

    render(
      <MediaAnnotationStudio
        localAsrRunner={localAsrRunner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: 240,
          filename: "bug-repro.mp4",
          initialTimestampSec: 0,
          kind: "video",
          videoUrl: "blob:local-bug-repro",
        }}
        sessionId={4}
        tenantId="tenant-demo"
      />,
    );

    const videoEl = screen.getByLabelText<HTMLVideoElement>("bug-repro.mp4");
    vi.spyOn(videoEl, "pause").mockImplementation(() => {});

    fireEvent.click(screen.getByTestId("media-annotation-video-asr-toggle"));
    await waitFor(() =>
      expect(
        screen.getByTestId("media-annotation-video-asr-search"),
      ).toBeVisible(),
    );

    fireEvent.change(screen.getByTestId("media-annotation-video-asr-search"), {
      target: { value: "timeout" },
    });
    const panel = screen.getByTestId("media-annotation-video-asr-panel");
    expect(
      within(panel).queryByTestId("media-annotation-video-asr-hit-seg-1"),
    ).not.toBeInTheDocument();

    const targetHit = within(panel).getByTestId(
      "media-annotation-video-asr-hit-seg-2",
    );
    fireEvent.click(targetHit);

    expect(Math.abs(videoEl.currentTime - 198.4)).toBeLessThanOrEqual(0.5);
    expect(
      screen.getByTestId("media-annotation-video-picker-time"),
    ).toHaveTextContent("03:18.4");
  });

  it("renders calm localized zh-CN labels and keeps MediaAnnotationHost strictly lazy-loaded", async () => {
    await setLanguage("zh-CN");
    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "zh-test.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={5}
      />,
    );

    expect(
      screen.getByTestId("media-annotation-tool-redact"),
    ).toHaveTextContent("\u9a6c\u8d5b\u514b");
    expect(screen.getByTestId("media-annotation-tool-ocr")).toHaveTextContent(
      "\u6846\u9009\u8bc6\u5b57",
    );

    // Zero initial entry bundle growth invariant: MediaAnnotationHost must never
    // statically import studio, redaction, or local AI helpers.
    const hostSource = readFileSync(
      path.join(CURRENT_DIR, "..", "media-annotation-context.tsx"),
      "utf8",
    );
    expect(hostSource).toContain('import("./media-annotation-studio")');
    expect(hostSource).not.toContain("media-annotation-redaction");
    expect(hostSource).not.toContain("media-annotation-local-ai");
  });

  it("fails closed with model_unavailable when TeamHub client or tenant context is absent", async () => {
    const result = await runStudioLocalOcr({
      client: null,
      naturalHeight: 100,
      naturalWidth: 100,
      rect: { height: 0.5, width: 0.5, x: 0.1, y: 0.1 },
      source: {} as HTMLImageElement,
      tenantId: null,
    });
    expect(result).toEqual({ ok: false, reason: "model_unavailable" });
  });

  it("blocks cross-origin video URLs and oversized >100 MiB responses before local ASR decode", async () => {
    expect(isLocalOrSameOriginVideoUrl("blob:http://localhost/abc")).toBe(true);
    expect(isLocalOrSameOriginVideoUrl("data:video/mp4;base64,AAA")).toBe(true);
    expect(
      isLocalOrSameOriginVideoUrl("/v0/attachments/vid-1", "http://localhost"),
    ).toBe(true);
    expect(
      isLocalOrSameOriginVideoUrl(
        "https://external-cdn.example.net/clip.mp4",
        "http://localhost",
      ),
    ).toBe(false);

    const fetchSpy = vi.fn<typeof fetch>();
    const crossOrigin = await transcribeVideoUrlLocally({
      audioContextFactory: () => ({}) as AudioContext,
      fetchImpl: fetchSpy,
      videoUrl: "https://third-party.cdn.org/demo.mp4",
    });
    expect(crossOrigin.ok).toBe(false);
    if (!crossOrigin.ok) {
      expect(crossOrigin.reason).toBe("cors_restricted");
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const oversizedFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          headers: { "content-length": String(101 * 1024 * 1024) },
          status: 200,
        }),
    );
    const oversized = await transcribeVideoUrlLocally({
      audioContextFactory: () => ({}) as AudioContext,
      fetchImpl: oversizedFetch,
      videoUrl: "blob:http://localhost/huge-recording",
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.reason).toBe("audio_unsupported");
    }
  });
});

describe("local media retry and cancellation", () => {
  it("recovers from a failed scan after StrictMode effect replay", async () => {
    const runner = vi
      .fn<() => Promise<StudioLocalAsrResult>>()
      .mockRejectedValue(new Error("unavailable"));
    render(
      <StrictMode>
        <MediaAnnotationStudio
          localAsrRunner={runner}
          onClose={vi.fn()}
          onSubmit={vi.fn(() => ({ ok: true as const }))}
          request={{
            durationSec: 2,
            filename: "clip.mp4",
            initialTimestampSec: 0,
            kind: "video",
            videoUrl: "blob:clip",
          }}
          sessionId={6}
          tenantId="demo"
        />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("media-annotation-video-asr-toggle"));
    expect(
      await screen.findByTestId("media-annotation-video-asr-notice"),
    ).toBeVisible();
    runner.mockResolvedValue({
      ok: true,
      segments: [{ id: "hit", text: "ready", startSec: 1, endSec: 2 }],
    });
    fireEvent.click(screen.getByTestId("media-annotation-video-asr-rescan"));
    expect(
      await screen.findByTestId("media-annotation-video-asr-hit-hit"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("media-annotation-video-asr-status"),
    ).toBeNull();
  });

  it("maps audio context allocation failure to a recoverable result", async () => {
    const result = await transcribeVideoUrlLocally({
      audioContextFactory: () => {
        throw new DOMException("allocation failed", "NotSupportedError");
      },
      fetchImpl: async () => new Response(new Uint8Array([0])),
      videoUrl: "blob:clip",
    });
    expect(result).toMatchObject({ ok: false, reason: "audio_unsupported" });
  });

  it("does not replace a newer draft with a delayed OCR result", async () => {
    stubStageBounds();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);
    let finish!: (result: StudioLocalOcrResult) => void;
    const runner = vi.fn(
      () =>
        new Promise<StudioLocalOcrResult>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <MediaAnnotationStudio
        localOcrRunner={runner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "local.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={7}
        tenantId="demo"
      />,
    );
    fireEvent.click(screen.getByTestId("media-annotation-tool-box"));
    dragOnStage(
      screen.getByTestId("media-annotation-stage"),
      { x: 40, y: 40 },
      { x: 200, y: 120 },
    );
    fireEvent.click(screen.getByTestId("media-annotation-note-ocr"));
    await waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByTestId("media-annotation-note-input"), {
      target: { value: "manual draft" },
    });
    await act(async () =>
      finish({
        ok: true,
        text: "delayed",
        latencyMs: 100,
        lineCount: 1,
        provider: "cpu",
      }),
    );
    expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
      "manual draft",
    );
    expect(screen.queryByTestId("media-annotation-ocr-banner")).toBeNull();
  });

  it.each([
    ["LOCAL_COMPUTER_OFFLINE", 409, "computer_offline"],
    [null, 0, "computer_offline"],
    ["LOCAL_MEDIA_NOT_INSTALLED", 503, "model_unavailable"],
    ["LOCAL_MEDIA_TIMEOUT", 504, "request_failed"],
    ["local_ocr_unsupported", 409, "update_required"],
  ] as const)(
    "classifies OCR failures by code (%s)",
    async (code, status, reason) => {
      const message = status === 504 ? "OCR model timeout" : "translated";
      const error = code
        ? new TeamHubError({ code, status, message })
        : new TeamHubTransportError(message);
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
        drawImage: vi.fn(),
      } as unknown as CanvasRenderingContext2D);
      vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
        "data:image/png;base64,AAAA",
      );
      const result = await runStudioLocalOcr({
        client: {
          api: { POST: vi.fn().mockRejectedValue(error) },
        } as unknown as Parameters<typeof runStudioLocalOcr>[0]["client"],
        computerId: "local",
        naturalHeight: 10,
        naturalWidth: 10,
        rect: { height: 1, width: 1, x: 0, y: 0 },
        source: {} as HTMLImageElement,
        tenantId: "demo",
      });
      expect(result).toMatchObject({ ok: false, reason });
    },
  );
});

it("keeps Voice Companion duration_ms separate from video seconds and falls back on empty segments", async () => {
  const pcm = new Float32Array(48000);
  pcm.fill(0.2, 32000);
  const signal = new AbortController().signal;
  const request = vi.fn(async () =>
    Response.json({
      transcript: "fallback",
      duration_ms: 1000,
      segments: [{ text: " " }],
    }),
  );
  vi.stubGlobal("fetch", request);
  const result = await transcribeVideoUrlLocally({
    signal,
    audioContextFactory: () =>
      ({
        close: async () => {},
        decodeAudioData: async () => ({
          getChannelData: () => pcm,
          length: pcm.length,
          numberOfChannels: 1,
          sampleRate: 16000,
        }),
      }) as unknown as AudioContext,
    fetchImpl: async () => new Response(new Uint8Array([0])),
    videoUrl: "blob:clip",
  });
  expect(request).toHaveBeenCalledWith(
    expect.stringContaining("/v1/voice-companion/audio/transcribe"),
    expect.objectContaining({ signal }),
  );
  expect(result).toMatchObject({
    ok: true,
    segments: [{ startSec: 2, endSec: 3, text: "fallback" }],
  });
});

describe("PR #2279 R1 regressions: OCR session cancellation, ASR memory bounds, and redaction privacy", () => {
  it("cancels in-flight OCR on Done commit, Escape cancel, Enter commit, and selection switch without overwriting manual note or reopening editor", async () => {
    stubStageBounds();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);

    const pending: {
      resolve: (result: StudioLocalOcrResult) => void;
      signal: AbortSignal | undefined;
    }[] = [];
    const ocrRunner = vi.fn(
      (input: Parameters<typeof runStudioLocalOcr>[0]) =>
        new Promise<StudioLocalOcrResult>((resolve) => {
          pending.push({ resolve, signal: input.signal });
        }),
    );

    render(
      <MediaAnnotationStudio
        localOcrRunner={ocrRunner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "editor-race.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={10}
        tenantId="demo"
      />,
    );

    // Draw box #1 and commit a manual note.
    fireEvent.click(screen.getByTestId("media-annotation-tool-box"));
    const stage = screen.getByTestId("media-annotation-stage");
    dragOnStage(stage, { x: 40, y: 40 }, { x: 220, y: 120 });

    fireEvent.change(screen.getByTestId("media-annotation-note-input"), {
      target: { value: "Keep manual note" },
    });
    fireEvent.click(screen.getByTestId("media-annotation-note-confirm"));
    expect(screen.queryByTestId("media-annotation-note-input")).toBeNull();

    // Case 1: Reopen box, start Scan text, then click Done before OCR resolves.
    const boxButton = within(
      screen.getByTestId("annotation-box-1"),
    ).getAllByRole("button")[0]!;
    fireEvent.keyDown(boxButton, { key: "Enter" });
    expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
      "Keep manual note",
    );

    fireEvent.click(screen.getByTestId("media-annotation-note-ocr"));
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.signal?.aborted).toBe(false);

    fireEvent.click(screen.getByTestId("media-annotation-note-confirm"));
    expect(pending[0]!.signal?.aborted).toBe(true);
    expect(screen.queryByTestId("media-annotation-note-input")).toBeNull();
    expect(screen.queryByTestId("media-annotation-ocr-banner")).toBeNull();

    await act(async () => {
      pending[0]!.resolve({
        latencyMs: 55,
        lineCount: 1,
        ok: true,
        provider: "cpu",
        text: "STALE OCR OVERWRITE 1",
      });
    });

    expect(screen.queryByTestId("media-annotation-note-input")).toBeNull();
    expect(screen.queryByTestId("media-annotation-ocr-banner")).toBeNull();

    // Case 2: Reopen box (verify manual note survived), start Scan text, then press Escape.
    fireEvent.keyDown(boxButton, { key: "Enter" });
    expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
      "Keep manual note",
    );

    fireEvent.click(screen.getByTestId("media-annotation-note-ocr"));
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.signal?.aborted).toBe(false);

    fireEvent.keyDown(screen.getByTestId("media-annotation-note-input"), {
      key: "Escape",
    });
    expect(pending[1]!.signal?.aborted).toBe(true);
    expect(screen.queryByTestId("media-annotation-note-input")).toBeNull();

    await act(async () => {
      pending[1]!.resolve({
        latencyMs: 65,
        lineCount: 1,
        ok: true,
        provider: "cpu",
        text: "STALE OCR OVERWRITE 2",
      });
    });

    expect(screen.queryByTestId("media-annotation-note-input")).toBeNull();

    // Case 3: Add pin #2, reopen box #1, start Scan text, then switch selection to pin #2.
    fireEvent.click(screen.getByTestId("media-annotation-tool-pin"));
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 420,
      clientY: 260,
      pointerId: 2,
    });
    fireEvent.click(screen.getByTestId("media-annotation-note-confirm"));

    fireEvent.keyDown(boxButton, { key: "Enter" });
    expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
      "Keep manual note",
    );
    fireEvent.click(screen.getByTestId("media-annotation-note-ocr"));
    await waitFor(() => expect(pending).toHaveLength(3));

    fireEvent.keyDown(screen.getByTestId("annotation-pin-2"), { key: "Enter" });
    expect(pending[2]!.signal?.aborted).toBe(true);
    await act(async () => {
      pending[2]!.resolve({
        latencyMs: 70,
        lineCount: 1,
        ok: true,
        provider: "cpu",
        text: "STALE OCR OVERWRITE 3",
      });
    });

    // Pin #2 stays open (empty note), and box #1 still preserves "Keep manual note".
    expect(screen.getByTestId("media-annotation-note-input")).toHaveValue("");
    fireEvent.keyDown(boxButton, { key: "Enter" });
    expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
      "Keep manual note",
    );

    // Case 4: Modal close button while editor is open closes editor and cancels pending OCR.
    fireEvent.click(screen.getByTestId("media-annotation-note-ocr"));
    await waitFor(() => expect(pending).toHaveLength(4));
    expect(pending[3]!.signal?.aborted).toBe(false);
    fireEvent.click(screen.getByTestId("media-annotation-close"));
    expect(pending[3]!.signal?.aborted).toBe(true);
    expect(screen.queryByTestId("media-annotation-note-input")).toBeNull();
    await act(async () => {
      pending[3]!.resolve({
        latencyMs: 75,
        lineCount: 1,
        ok: true,
        provider: "cpu",
        text: "STALE OCR OVERWRITE 4",
      });
    });
    expect(screen.queryByTestId("media-annotation-note-input")).toBeNull();

    // Case 5: Happy path — staying in the open editor lets OCR fill the note cleanly.
    fireEvent.keyDown(boxButton, { key: "Enter" });
    expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
      "Keep manual note",
    );
    fireEvent.click(screen.getByTestId("media-annotation-note-ocr"));
    await waitFor(() => expect(pending).toHaveLength(5));
    await act(async () => {
      pending[4]!.resolve({
        latencyMs: 42,
        lineCount: 1,
        ok: true,
        provider: "cpu",
        text: "Fresh OCR text",
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
        "Fresh OCR text",
      ),
    );
  });

  it("rejects over-budget video ASR before fetch/decode, rejects post-decode long audio before PCM mixing, and enforces Content-Length before reading body", async () => {
    // 1. Pre-decode duration guard: 0 fetch calls, 0 AudioContext calls.
    const fetchSpy = vi.fn<typeof fetch>();
    const audioCtxSpy = vi.fn();
    const preDecodeRejected = await transcribeVideoUrlLocally({
      audioContextFactory: audioCtxSpy,
      durationSec: MAX_ASR_DURATION_SECONDS + 1,
      fetchImpl: fetchSpy,
      videoUrl: "blob:http://localhost/long-meeting",
    });
    expect(preDecodeRejected).toMatchObject({
      ok: false,
      reason: "audio_too_long",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(audioCtxSpy).not.toHaveBeenCalled();

    // 2. UI check: VideoLocalAsrDrawer passes durationSec and shows calm notice without fetching.
    const uiFetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", uiFetchSpy);
    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: 600,
          filename: "hour-long-call.mp4",
          initialTimestampSec: 0,
          kind: "video",
          videoUrl: "blob:http://localhost/hour-long-call",
        }}
        sessionId={11}
        tenantId="demo"
      />,
    );
    fireEvent.click(screen.getByTestId("media-annotation-video-asr-toggle"));
    await waitFor(() =>
      expect(
        screen.getByTestId("media-annotation-video-asr-notice"),
      ).toHaveTextContent(
        "This video is longer than 8 minutes. Local voice search supports clips up to 8 minutes to keep your browser responsive.",
      ),
    );
    expect(uiFetchSpy).not.toHaveBeenCalled();

    // 3. Post-decode duration guard: rejects 3600s AudioBuffer BEFORE getChannelData / mixing / resampling / ASR.
    const getChannelDataSpy = vi.fn(() => new Float32Array(0));
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const transcribeClipSpy = vi.fn();
    const postDecodeRejected = await transcribeVideoUrlLocally({
      audioContextFactory: () =>
        ({
          close: closeSpy,
          decodeAudioData: vi.fn().mockResolvedValue({
            duration: 3600,
            getChannelData: getChannelDataSpy,
            length: 3600 * 48_000,
            numberOfChannels: 2,
            sampleRate: 48_000,
          }),
        }) as unknown as AudioContext,
      fetchImpl: vi.fn().mockResolvedValue({
        arrayBuffer: async () => new ArrayBuffer(32),
        ok: true,
      }) as typeof fetch,
      transcribeClip: transcribeClipSpy,
      videoUrl: "blob:http://localhost/unknown-duration-recording",
    });
    expect(postDecodeRejected).toMatchObject({
      ok: false,
      reason: "audio_too_long",
    });
    expect(getChannelDataSpy).not.toHaveBeenCalled();
    expect(transcribeClipSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // 4. Content-Length > maxBytes rejects before reading arrayBuffer in no-stream-reader fallback.
    const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(16));
    const oversizedNoReader = await transcribeVideoUrlLocally({
      audioContextFactory: () => ({}) as AudioContext,
      fetchImpl: vi.fn().mockResolvedValue({
        arrayBuffer: arrayBufferSpy,
        body: null,
        headers: new Headers({
          "content-length": String(MAX_VIDEO_ASR_FETCH_BYTES + 1),
        }),
        ok: true,
      }) as typeof fetch,
      videoUrl: "blob:http://localhost/huge-no-stream",
    });
    expect(oversizedNoReader).toMatchObject({
      ok: false,
      reason: "audio_unsupported",
    });
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    // 5. Same-origin HTTP 404 is not misreported as cors_restricted.
    const http404 = await transcribeVideoUrlLocally({
      audioContextFactory: () => ({}) as AudioContext,
      fetchImpl: vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
      }) as typeof fetch,
      videoUrl: "/v0/attachments/missing-clip",
    });
    expect(http404).toMatchObject({
      ok: false,
      reason: "audio_unsupported",
    });
  });

  it("burns opaque redaction masks onto OCR crop canvas before PNG export and short-circuits fully masked OCR boxes", async () => {
    // 1. Partial overlap: verify pixel-exact opaque wipe on intersection before toDataURL.
    const { ctx, pixels } = createPixelBackedContext(40, 40);
    const callOrder: string[] = [];
    const origFillRect = ctx.fillRect;
    ctx.fillRect = vi.fn((x: number, y: number, w: number, h: number) => {
      callOrder.push("fillRect");
      return origFillRect(x, y, w, h);
    });
    (ctx as unknown as Record<string, unknown>).drawImage = vi.fn(() => {
      callOrder.push("drawImage");
      // Fill crop canvas with bright white "secret + visible" pixels (255,255,255,255).
      pixels.fill(255);
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
      () => {
        callOrder.push("toDataURL");
        return "data:image/png;base64,AAAA";
      },
    );

    const crop = cropNormalizedBoxToPngBase64({
      naturalHeight: 100,
      naturalWidth: 100,
      rect: { height: 0.4, width: 0.4, x: 0.2, y: 0.2 },
      redactions: [{ height: 0.4, width: 0.2, x: 0.2, y: 0.2 }],
      source: {} as HTMLImageElement,
    });
    expect(crop.ok).toBe(true);
    expect(callOrder).toEqual(["drawImage", "fillRect", "toDataURL"]);

    // Left half [0..20) x [0..40) must be completely wiped to opaque #0f172a (15,23,42,255).
    for (let py = 0; py < 40; py += 1) {
      for (let px = 0; px < 20; px += 1) {
        const idx = (py * 40 + px) * 4;
        expect(Array.from(pixels.slice(idx, idx + 4))).toEqual([
          15, 23, 42, 255,
        ]);
      }
      // Unmasked right half [20..40) remains intact.
      for (let px = 20; px < 40; px += 1) {
        const idx = (py * 40 + px) * 4;
        expect(Array.from(pixels.slice(idx, idx + 4))).toEqual([
          255, 255, 255, 255,
        ]);
      }
    }

    // 2. Full coverage (single mask or union of two masks) short-circuits with zero OCR calls.
    expect(
      isRectFullyCoveredByRedactions(
        { height: 0.2, width: 0.4, x: 0.2, y: 0.2 },
        [
          { height: 0.2, width: 0.2, x: 0.2, y: 0.2 },
          { height: 0.2, width: 0.2, x: 0.4, y: 0.2 },
        ],
      ),
    ).toBe(true);

    const postSpy = vi.fn();
    const fullyMaskedOcr = await runStudioLocalOcr({
      client: {
        api: { POST: postSpy },
      } as unknown as Parameters<typeof runStudioLocalOcr>[0]["client"],
      computerId: "local",
      naturalHeight: 100,
      naturalWidth: 100,
      rect: { height: 0.2, width: 0.3, x: 0.2, y: 0.2 },
      redactions: [{ height: 0.4, width: 0.4, x: 0.15, y: 0.15 }],
      source: {} as HTMLImageElement,
      tenantId: "demo",
    });
    expect(fullyMaskedOcr).toEqual({ ok: false, reason: "redacted" });
    expect(postSpy).not.toHaveBeenCalled();

    // 3. Studio end-to-end: dragging OCR inside a redaction mask skips OCR; partial overlap forwards active redactions.
    stubStageBounds();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);
    const studioOcrRunner = vi.fn<
      (
        input: Parameters<typeof runStudioLocalOcr>[0],
      ) => Promise<StudioLocalOcrResult>
    >(async () => ({
      latencyMs: 30,
      lineCount: 1,
      ok: true,
      provider: "cpu",
      text: "Visible suffix only",
    }));

    render(
      <MediaAnnotationStudio
        localOcrRunner={studioOcrRunner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "secrets.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={12}
        tenantId="demo"
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    // Draw mosaic mask over [60..240] x [60..140].
    fireEvent.keyDown(window, { key: "3" });
    dragOnStage(stage, { x: 60, y: 60 }, { x: 240, y: 140 });

    // Drag OCR strictly inside the mosaic mask -> short-circuits with 0 OCR runner calls.
    fireEvent.keyDown(window, { key: "4" });
    dragOnStage(stage, { x: 80, y: 70 }, { x: 200, y: 130 });
    expect(studioOcrRunner).not.toHaveBeenCalled();
    expect(screen.getByTestId("media-annotation-ocr-banner")).toHaveTextContent(
      "This area is covered by a privacy mask, so local OCR was skipped.",
    );

    // Drag OCR partially overlapping the mask -> passes active redactions into localOcrRunner.
    dragOnStage(stage, { x: 180, y: 70 }, { x: 360, y: 130 });
    await waitFor(() => expect(studioOcrRunner).toHaveBeenCalledTimes(1));
    expect(studioOcrRunner.mock.calls[0]![0].redactions).toEqual([
      expect.objectContaining({
        height: expect.closeTo(0.2, 2),
        width: expect.closeTo(0.3, 2),
        x: expect.closeTo(0.1, 2),
        y: expect.closeTo(0.15, 2),
      }),
    ]);
  });

  it("omits redacted callouts from exported image/video prompts and clears stale OCR notes when a mask is later added over them", () => {
    const mask: RedactAnnotation = {
      height: 0.3,
      id: "redact-1",
      kind: "redact",
      note: "",
      number: 1,
      width: 0.3,
      x: 0.1,
      y: 0.1,
    };
    const annotations = [
      mask,
      {
        height: 0.2,
        id: "box-covered",
        kind: "box" as const,
        note: "sk-live-secret-token",
        number: 1,
        width: 0.2,
        x: 0.15,
        y: 0.15,
      },
      {
        id: "pin-covered",
        kind: "pin" as const,
        note: "Hidden SSN",
        number: 2,
        x: 0.2,
        y: 0.2,
      },
      {
        height: 0.2,
        id: "box-visible",
        kind: "box" as const,
        note: "Align submit button",
        number: 3,
        width: 0.2,
        x: 0.6,
        y: 0.6,
      },
      {
        id: "pin-visible",
        kind: "pin" as const,
        note: "Check footer copy",
        number: 4,
        x: 0.8,
        y: 0.8,
      },
    ];

    const imageText = formatImageAnnotationsText({
      annotations,
      emptyNoteFallback: "Marked area",
      header: "Annotations:",
    });
    expect(imageText).toBe(
      "Annotations:\n3. Align submit button\n4. Check footer copy",
    );
    expect(imageText).not.toContain("sk-live-secret-token");
    expect(imageText).not.toContain("Hidden SSN");

    const videoText = formatVideoAnnotationsText({
      emptyNoteFallback: "Marked area",
      frames: [
        {
          annotations: [mask, annotations[1]!],
          dataUrl: "data:image/png;base64,AAA",
          id: "frame-redacted-only",
          naturalHeight: 400,
          naturalWidth: 600,
          timestampSec: 5,
        },
        {
          annotations,
          dataUrl: "data:image/png;base64,BBB",
          id: "frame-mixed",
          naturalHeight: 400,
          naturalWidth: 600,
          timestampSec: 12,
        },
      ],
    });
    expect(videoText).toBe(
      "[00:12] #3 Align submit button\n[00:12] #4 Check footer copy",
    );
    expect(videoText).not.toContain("sk-live-secret-token");
    expect(videoText).not.toContain("00:05");

    // Post-OCR redaction: adding a mask overlapping an OCR-populated box clears the stale OCR note atomically.
    let state = createInitialImageAnnotationState({
      naturalHeight: 400,
      naturalWidth: 600,
      src: "data:image/png;base64,AAA",
    });
    state = mediaAnnotationReducer(state, {
      id: "ocr-box",
      openEditor: false,
      rect: { height: 0.2, width: 0.4, x: 0.1, y: 0.1 },
      type: "add_box",
    });
    state = mediaAnnotationReducer(state, {
      fromOcr: true,
      id: "ocr-box",
      note: "Password: hunter2",
      type: "update_note",
    });
    // Draw a mask partially overlapping the OCR box.
    state = mediaAnnotationReducer(state, {
      rect: { height: 0.2, width: 0.2, x: 0.3, y: 0.1 },
      type: "add_redact",
    });
    const frameAfterMask = state.frames[0]!;
    expect(frameAfterMask.annotations[0]).toMatchObject({
      id: "ocr-box",
      note: "",
    });
    expect(
      formatImageAnnotationsText({
        annotations: frameAfterMask.annotations,
        emptyNoteFallback: "Marked area",
        header: "Annotations:",
      }),
    ).not.toContain("hunter2");

    // Single Undo removes the mask and restores the prior note cleanly.
    const undone = mediaAnnotationReducer(state, { type: "undo" });
    expect(undone.frames[0]!.annotations).toHaveLength(1);
    expect(undone.frames[0]!.annotations[0]!.note).toBe("Password: hunter2");
  });
});
