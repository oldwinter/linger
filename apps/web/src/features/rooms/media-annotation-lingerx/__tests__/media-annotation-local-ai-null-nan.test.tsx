// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";

import * as canvasModule from "../media-annotation-canvas";
import {
  cropNormalizedBoxToPngBase64,
  extractSpeechWindows,
  filterTranscriptSegments,
  normalizeAsrWindowSegments,
  normalizeLocalOcrResponse,
  resampleMonoPcmTo16k,
  runStudioLocalOcr,
  sanitizeVideoTranscriptSegments,
  transcribeVideoUrlLocally,
  type StudioLocalAsrResult,
  type StudioLocalOcrResult,
  type VideoTranscriptSegment,
} from "../media-annotation-local-ai";
import { MediaAnnotationStudio } from "../media-annotation-studio";

function stubOcrCanvas() {
  const ctx = {
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: "#000000",
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high",
    restore: vi.fn(),
    save: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
    "data:image/png;base64,AAAA",
  );
  return ctx;
}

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

function createSpeechSamples(
  durationSec: number = 5,
  speechStartSec: number = 2,
  speechEndSec: number = 4,
): Float32Array {
  const rate = 16_000;
  const samples = new Float32Array(rate * durationSec);
  for (let i = rate * speechStartSec; i < rate * speechEndSec; i += 1) {
    samples[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / rate);
  }
  return samples;
}

function createOcrMockClient(
  ocrPayload: unknown,
  computersPayload?: unknown,
): TeamHubClient {
  return {
    api: {
      POST: vi.fn().mockResolvedValue({
        data: ocrPayload,
        response: new Response(null, { status: 200 }),
      }),
    },
    listTenantLocalComputers: vi.fn().mockResolvedValue(
      computersPayload ?? {
        items: [{ computer_id: "comp-1", status: "online" }],
      },
    ),
  } as unknown as TeamHubClient;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await setLanguage("en");
});

describe("Issue #2699 Box OCR null and malformed payload hardening", () => {
  it("recovers valid OCR text when response.text is null and lines contain null, primitives, empty objects, and non-string text", async () => {
    stubOcrCanvas();
    const client = createOcrMockClient({
      latency_ms: 41,
      lines: [
        null,
        123,
        {},
        { text: 42 },
        { text: "  " },
        { text: "Recovered OCR text" },
      ],
      provider: "coreml",
      text: null,
    });

    const result = await runStudioLocalOcr({
      client,
      computerId: "comp-1",
      naturalHeight: 400,
      naturalWidth: 600,
      rect: { height: 0.4, width: 0.5, x: 0.1, y: 0.1 },
      source: {} as HTMLImageElement,
      tenantId: "tenant-2699",
    });

    expect(result).toEqual({
      latencyMs: 41,
      lineCount: 1,
      ok: true,
      provider: "coreml",
      text: "Recovered OCR text",
    });
  });

  it("handles non-array lines safely with both direct text and null text without throwing", async () => {
    stubOcrCanvas();
    const malformedLinesVariants: readonly unknown[] = [
      null,
      "bad",
      {},
      42,
      undefined,
    ];

    for (const lines of malformedLinesVariants) {
      const withDirect = await runStudioLocalOcr({
        client: createOcrMockClient({
          latency_ms: 19,
          lines,
          provider: "metal",
          text: "  Direct text  ",
        }),
        computerId: "comp-1",
        naturalHeight: 200,
        naturalWidth: 300,
        rect: { height: 0.5, width: 0.5, x: 0.1, y: 0.1 },
        source: {} as HTMLImageElement,
        tenantId: "tenant-2699",
      });
      expect(withDirect).toEqual({
        latencyMs: 19,
        lineCount: 1,
        ok: true,
        provider: "metal",
        text: "Direct text",
      });

      const withNullText = await runStudioLocalOcr({
        client: createOcrMockClient({
          latency_ms: 19,
          lines,
          provider: "metal",
          text: null,
        }),
        computerId: "comp-1",
        naturalHeight: 200,
        naturalWidth: 300,
        rect: { height: 0.5, width: 0.5, x: 0.1, y: 0.1 },
        source: {} as HTMLImageElement,
        tenantId: "tenant-2699",
      });
      expect(withNullText).toEqual({
        latencyMs: 19,
        lineCount: 0,
        ok: true,
        provider: "metal",
        text: "",
      });
    }
  });

  it("guards malformed auxiliary OCR metadata, non-object top-level responses, and null entries in local computer discovery", async () => {
    expect(normalizeLocalOcrResponse(null)).toEqual({
      ok: false,
      reason: "request_failed",
    });
    expect(normalizeLocalOcrResponse("corrupt")).toEqual({
      ok: false,
      reason: "request_failed",
    });
    expect(normalizeLocalOcrResponse([])).toEqual({
      ok: false,
      reason: "request_failed",
    });

    expect(
      normalizeLocalOcrResponse({
        latency_ms: Number.NaN,
        lines: [
          null,
          ["nested"],
          { box: [null, "bad"], confidence: "NaN", text: "Line 1" },
          { bbox: null, text: "  Line 2  " },
        ],
        model: 999,
        provider: "   ",
        text: 123,
      }),
    ).toEqual({
      latencyMs: 0,
      lineCount: 2,
      ok: true,
      provider: "cpu",
      text: "Line 1\nLine 2",
    });

    expect(
      normalizeLocalOcrResponse({
        latency_ms: Number.POSITIVE_INFINITY,
        lines: [{ text: "Infinite latency" }],
        provider: 42,
      }),
    ).toEqual({
      latencyMs: 0,
      lineCount: 1,
      ok: true,
      provider: "cpu",
      text: "Infinite latency",
    });

    // Sibling listTenantLocalComputers discovery skips null and invalid items.
    stubOcrCanvas();
    const clientWithNullComputers = createOcrMockClient(
      {
        latency_ms: 25,
        lines: [null, { text: "Discovered computer OCR" }],
        provider: "coreml",
        text: null,
      },
      {
        items: [
          null,
          "bad",
          { computer_id: null, status: "online" },
          { computer_id: "   ", status: "online" },
          { computer_id: "comp-valid", status: "online" },
        ],
      },
    );

    const discovered = await runStudioLocalOcr({
      client: clientWithNullComputers,
      naturalHeight: 200,
      naturalWidth: 300,
      rect: { height: 0.4, width: 0.4, x: 0.1, y: 0.1 },
      source: {} as HTMLImageElement,
      tenantId: "tenant-2699",
    });
    expect(discovered).toEqual({
      latencyMs: 25,
      lineCount: 1,
      ok: true,
      provider: "coreml",
      text: "Discovered computer OCR",
    });

    // Non-finite natural dimensions never produce NaN crop output.
    const cropResult = cropNormalizedBoxToPngBase64({
      naturalHeight: Number.NaN,
      naturalWidth: Number.POSITIVE_INFINITY,
      rect: { height: 0.5, width: 0.5, x: 0.2, y: 0.2 },
      source: {} as HTMLImageElement,
    });
    expect(cropResult.ok).toBe(true);
    if (cropResult.ok) {
      expect(Number.isFinite(cropResult.width)).toBe(true);
      expect(Number.isFinite(cropResult.height)).toBe(true);
    }
  });
});

describe("Issue #2699 Video ASR null and NaN timestamp hardening", () => {
  it("skips null, undefined, primitive, array, and non-string segment entries while preserving valid segments", async () => {
    const samples = createSpeechSamples(5, 2, 4);
    const transcribeClip = vi.fn().mockResolvedValue({
      segments: [
        null,
        undefined,
        "bad",
        42,
        ["nested"],
        {},
        { text: 99 },
        { text: "   " },
        { end: 0.5, start: 0.1, text: "Ok" },
      ],
    });

    const result = await transcribeVideoUrlLocally({
      audioContextFactory: () =>
        ({
          close: vi.fn().mockResolvedValue(undefined),
          decodeAudioData: vi.fn().mockResolvedValue({
            getChannelData: () => samples,
            length: samples.length,
            numberOfChannels: 1,
            sampleRate: 16_000,
          }),
        }) as unknown as AudioContext,
      fetchImpl: vi.fn().mockResolvedValue({
        arrayBuffer: async () => new ArrayBuffer(16),
        ok: true,
      }) as typeof fetch,
      transcribeClip,
      videoUrl: "blob:local-asr-null-entries",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.segments).toHaveLength(1);
      expect(result.segments[0]).toMatchObject({
        endSec: 2.5,
        startSec: 2.1,
        text: "Ok",
      });
      expect(Number.isFinite(result.segments[0]!.startSec)).toBe(true);
      expect(Number.isFinite(result.segments[0]!.endSec)).toBe(true);
    }
  });

  it("normalizes string, NaN, Infinity, negative, and inverted ASR timestamps to finite non-negative ranges with startSec <= endSec", async () => {
    const samples = createSpeechSamples(5, 2, 4);
    const streamed: VideoTranscriptSegment[] = [];
    const transcribeClip = vi.fn().mockResolvedValue({
      segments: [
        {
          end: "bad",
          start: "not-a-number",
          text: "Corrupted timestamp segment",
        },
        {
          end: Number.POSITIVE_INFINITY,
          start: Number.NaN,
          text: "NaN/Inf",
        },
        {
          end: -1,
          start: -5,
          text: "Negative",
        },
        {
          end: 1,
          start: 5,
          text: "Inverted",
        },
        {
          end: 0.2,
          start: 0.5,
          text: "Inverted inside window",
        },
        {
          end: Number.NEGATIVE_INFINITY,
          start: Number.NEGATIVE_INFINITY,
          text: "NegInf",
        },
      ],
    });

    const result = await transcribeVideoUrlLocally({
      audioContextFactory: () =>
        ({
          close: vi.fn().mockResolvedValue(undefined),
          decodeAudioData: vi.fn().mockResolvedValue({
            getChannelData: () => samples,
            length: samples.length,
            numberOfChannels: 1,
            sampleRate: 16_000,
          }),
        }) as unknown as AudioContext,
      fetchImpl: vi.fn().mockResolvedValue({
        arrayBuffer: async () => new ArrayBuffer(16),
        ok: true,
      }) as typeof fetch,
      onSegment: (seg) => streamed.push(seg),
      transcribeClip,
      videoUrl: "blob:local-asr-corrupted-timestamps",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.segments).toHaveLength(6);
      expect(streamed).toEqual(result.segments);

      for (const seg of result.segments) {
        expect(Number.isFinite(seg.startSec)).toBe(true);
        expect(Number.isFinite(seg.endSec)).toBe(true);
        expect(seg.startSec).toBeGreaterThanOrEqual(0);
        expect(seg.endSec).toBeGreaterThanOrEqual(seg.startSec);
      }

      expect(result.segments[0]).toMatchObject({
        endSec: 4,
        startSec: 2,
        text: "Corrupted timestamp segment",
      });
      expect(result.segments[1]).toMatchObject({
        endSec: 4,
        startSec: 2,
        text: "NaN/Inf",
      });
      expect(result.segments[2]).toMatchObject({
        endSec: 4,
        startSec: 2,
        text: "Negative",
      });
      expect(result.segments[3]).toMatchObject({
        endSec: 7,
        startSec: 7,
        text: "Inverted",
      });
      expect(result.segments[4]).toMatchObject({
        endSec: 4,
        startSec: 2.5,
        text: "Inverted inside window",
      });
      expect(result.segments[5]).toMatchObject({
        endSec: 4,
        startSec: 2,
        text: "NegInf",
      });
    }
  });

  it("guards top-level non-object ASR responses, non-array segments, non-string transcript/text, corrupted window bounds, and sibling helpers", () => {
    let seq = 0;
    const nextId = () => `id-${++seq}`;

    expect(
      normalizeAsrWindowSegments(null, { endSec: 4, startSec: 2 }, nextId),
    ).toEqual([]);
    expect(
      normalizeAsrWindowSegments("bad", { endSec: 4, startSec: 2 }, nextId),
    ).toEqual([]);
    expect(
      normalizeAsrWindowSegments([], { endSec: 4, startSec: 2 }, nextId),
    ).toEqual([]);

    // Non-array segments + non-string transcript falls back safely to response.text.
    expect(
      normalizeAsrWindowSegments(
        {
          segments: "not-an-array",
          text: "Recovered via text",
          transcript: 42,
        },
        { endSec: Number.NaN, startSec: Number.NaN },
        nextId,
      ),
    ).toEqual([
      {
        endSec: 0,
        id: "id-1",
        startSec: 0,
        text: "Recovered via text",
      },
    ]);

    // Corrupted window bounds still produce finite non-negative segments.
    const withBadWindow = normalizeAsrWindowSegments(
      { segments: [{ end: 1.5, start: 0.5, text: "Finite inside bad win" }] },
      { endSec: -3, startSec: Number.POSITIVE_INFINITY },
      nextId,
    );
    expect(withBadWindow).toEqual([
      {
        endSec: 1.5,
        id: "id-2",
        startSec: 0.5,
        text: "Finite inside bad win",
      },
    ]);

    // filterTranscriptSegments & sanitizeVideoTranscriptSegments tolerate malformed runtime data.
    const mixed = [
      null,
      { endSec: Number.NaN, id: "s1", startSec: Number.NaN, text: "Safe hit" },
      { endSec: 5, id: "", startSec: 1, text: "Missing id" },
      { endSec: 5, id: "s2", startSec: 1, text: 123 },
    ];
    expect(sanitizeVideoTranscriptSegments(mixed)).toEqual([
      { endSec: 0, id: "s1", startSec: 0, text: "Safe hit" },
    ]);
    expect(
      filterTranscriptSegments(
        mixed as unknown as readonly VideoTranscriptSegment[],
        "safe",
      ),
    ).toHaveLength(1);

    // Speech window extraction & resampling ignore NaN options and NaN samples safely.
    const pcm = createSpeechSamples(3, 1, 2);
    pcm[16_000] = Number.NaN;
    const windows = extractSpeechWindows(pcm, 16_000, {
      maxWindowSec: Number.NaN,
      maxWindows: Number.NaN,
    });
    expect(windows).toHaveLength(1);
    expect(Number.isFinite(windows[0]!.startSec)).toBe(true);
    expect(Number.isFinite(windows[0]!.endSec)).toBe(true);
    expect(resampleMonoPcmTo16k(pcm, Number.NaN)).toBe(pcm);
  });
});

describe("Issue #2699 MediaAnnotationStudio UI rendering tests", () => {
  it("renders recovered Box OCR text and finite latency cleanly when the OCR backend returns null lines", async () => {
    stubStageBounds();
    stubOcrCanvas();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);

    const mockClient = createOcrMockClient({
      latency_ms: 41,
      lines: [null, { text: "Recovered OCR text" }],
      provider: "coreml",
      text: null,
    });
    const runtime = { client: mockClient } as unknown as TeamHubRuntime;

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MediaAnnotationStudio
          computerId="comp-1"
          onClose={vi.fn()}
          onSubmit={vi.fn(() => ({ ok: true as const }))}
          request={{
            filename: "diagnostic-capture.png",
            kind: "image",
            src: "data:image/png;base64,AAA",
          }}
          sessionId={2699}
          tenantId="tenant-2699"
        />
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByTestId("media-annotation-tool-ocr"));
    dragOnStage(
      screen.getByTestId("media-annotation-stage"),
      { x: 40, y: 40 },
      { x: 280, y: 140 },
    );

    await waitFor(() =>
      expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
        "Recovered OCR text",
      ),
    );
    const banner = screen.getByTestId("media-annotation-ocr-banner");
    expect(banner).toHaveAttribute("data-ocr-banner-kind", "done");
    expect(banner).toHaveTextContent("Local OCR complete · 41 ms");
    expect(banner.textContent).not.toContain("NaN");
  });

  it("guards NaN latencyMs from custom localOcrRunner in MediaAnnotationStudio", async () => {
    stubStageBounds();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 400,
      naturalWidth: 600,
    } as HTMLImageElement);

    const customRunner = vi
      .fn<() => Promise<StudioLocalOcrResult>>()
      .mockResolvedValue({
        latencyMs: Number.NaN,
        lineCount: 1,
        ok: true,
        provider: "cpu",
        text: "Recovered with NaN latency",
      });

    render(
      <MediaAnnotationStudio
        localOcrRunner={customRunner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "nan-latency.png",
          kind: "image",
          src: "data:image/png;base64,AAA",
        }}
        sessionId={2700}
        tenantId="tenant-2699"
      />,
    );

    fireEvent.click(screen.getByTestId("media-annotation-tool-ocr"));
    dragOnStage(
      screen.getByTestId("media-annotation-stage"),
      { x: 40, y: 40 },
      { x: 240, y: 140 },
    );

    await waitFor(() =>
      expect(screen.getByTestId("media-annotation-note-input")).toHaveValue(
        "Recovered with NaN latency",
      ),
    );
    const banner = screen.getByTestId("media-annotation-ocr-banner");
    expect(banner).toHaveTextContent("Local OCR complete · 0 ms");
    expect(banner.textContent).not.toContain("NaN");
  });

  it("renders recovered Video ASR transcript segments and clean formatted timestamps without NaN when backend sends null and corrupted timestamps", async () => {
    const samples = createSpeechSamples(5, 2, 4);

    render(
      <MediaAnnotationStudio
        localAsrRunner={(input) =>
          transcribeVideoUrlLocally({
            ...input,
            audioContextFactory: () =>
              ({
                close: vi.fn().mockResolvedValue(undefined),
                decodeAudioData: vi.fn().mockResolvedValue({
                  getChannelData: () => samples,
                  length: samples.length,
                  numberOfChannels: 1,
                  sampleRate: 16_000,
                }),
              }) as unknown as AudioContext,
            fetchImpl: vi.fn().mockResolvedValue({
              arrayBuffer: async () => new ArrayBuffer(16),
              ok: true,
            }) as typeof fetch,
            transcribeClip: vi.fn().mockResolvedValue({
              segments: [
                null,
                {
                  end: "bad",
                  start: "not-a-number",
                  text: "Corrupted timestamp segment",
                },
                {
                  end: 0.5,
                  start: 0.1,
                  text: "Ok",
                },
              ],
            }),
          })
        }
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: 5,
          filename: "session-recording.webm",
          initialTimestampSec: 0,
          kind: "video",
          videoUrl: "blob:local-session-recording",
        }}
        sessionId={2701}
        tenantId="tenant-2699"
      />,
    );

    const videoEl = screen.getByLabelText<HTMLVideoElement>(
      "session-recording.webm",
    );
    vi.spyOn(videoEl, "pause").mockImplementation(() => {});

    fireEvent.click(screen.getByTestId("media-annotation-video-asr-toggle"));

    const hit1 = await screen.findByTestId(
      "media-annotation-video-asr-hit-asr-1",
    );
    const hit2 = await screen.findByTestId(
      "media-annotation-video-asr-hit-asr-2",
    );

    expect(hit1).toHaveTextContent("00:02.0");
    expect(hit1).toHaveTextContent("Corrupted timestamp segment");
    expect(hit2).toHaveTextContent("00:02.1");
    expect(hit2).toHaveTextContent("Ok");

    const panel = screen.getByTestId("media-annotation-video-asr-panel");
    expect(panel.textContent).not.toContain("NaN");
    expect(panel.textContent).not.toContain("Infinity");

    fireEvent.click(hit2);
    expect(videoEl.currentTime).toBeCloseTo(2.1, 1);
    expect(
      screen.getByTestId("media-annotation-video-picker-time"),
    ).toHaveTextContent("00:02.1");
  });

  it("sanitizes corrupted segments and NaN progress/duration values in VideoLocalAsrDrawer without crashing or rendering NaN", async () => {
    const customAsrRunner = vi
      .fn<() => Promise<StudioLocalAsrResult>>()
      .mockResolvedValue({
        ok: true,
        segments: [
          null,
          {
            endSec: Number.POSITIVE_INFINITY,
            id: "seg-nan",
            startSec: Number.NaN,
            text: "Sanitized segment",
          },
        ] as unknown as readonly VideoTranscriptSegment[],
      });

    render(
      <MediaAnnotationStudio
        localAsrRunner={customAsrRunner}
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: Number.NaN,
          filename: "nan-duration.mp4",
          initialTimestampSec: Number.NaN,
          kind: "video",
          videoUrl: "blob:local-nan-duration",
        }}
        sessionId={2702}
        tenantId="tenant-2699"
      />,
    );

    fireEvent.click(screen.getByTestId("media-annotation-video-asr-toggle"));

    const hit = await screen.findByTestId(
      "media-annotation-video-asr-hit-seg-nan",
    );
    expect(hit).toHaveTextContent("00:00.0");
    expect(hit).toHaveTextContent("Sanitized segment");

    const picker = screen.getByTestId("media-annotation-video-picker");
    expect(picker.textContent).not.toContain("NaN");
    expect(
      within(picker).getByTestId("media-annotation-video-scrubber"),
    ).not.toHaveAttribute("max", "NaN");
  });
});
