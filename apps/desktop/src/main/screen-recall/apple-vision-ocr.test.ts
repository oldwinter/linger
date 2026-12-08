import { afterEach, describe, expect, it, vi } from "vitest";

import { createAppleVisionOcr } from "./apple-vision-ocr.js";
import {
  AUTO_LOCAL_MODEL_ID,
  resetLoopbackModelDiscoveryCache,
  resolveLoopbackModelId,
} from "./loopback-model-discovery.js";

afterEach(() => {
  resetLoopbackModelDiscoveryCache();
});

const SAMPLE_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("0000IHDRfake-body", "ascii"),
]);

describe("apple-vision-ocr", () => {
  it("reports unsupported on non-macOS hosts without spawning any process", async () => {
    const runProcess = vi.fn(async () => '{"lines":["ignored"]}');
    const ocr = createAppleVisionOcr({ platform: "linux", runProcess });
    expect(ocr.supported).toBe(false);
    expect(
      await ocr.recognize(
        { imageBytes: SAMPLE_PNG_BYTES, mimeType: "image/png" },
        5_000,
      ),
    ).toBe("");
    expect(runProcess).not.toHaveBeenCalled();
  });

  it("skips non-image byte payloads and parses structured Vision JSON lines on macOS", async () => {
    const runProcess = vi.fn(async (base64: string) => {
      expect(base64).toBe(SAMPLE_PNG_BYTES.toString("base64"));
      return JSON.stringify({
        lines: ["  LingerX Local Recall  ", "", "Quarterly Architecture Doc"],
      });
    });
    const ocr = createAppleVisionOcr({ platform: "darwin", runProcess });
    expect(ocr.supported).toBe(true);

    // Garbage bytes never invoke the OS process.
    expect(
      await ocr.recognize(
        { imageBytes: Buffer.from("not-an-image"), mimeType: "image/png" },
        5_000,
      ),
    ).toBe("");
    expect(runProcess).not.toHaveBeenCalled();

    // Valid PNG signature streams base64 and joins extracted lines.
    const text = await ocr.recognize(
      { imageBytes: SAMPLE_PNG_BYTES, mimeType: "image/png" },
      5_000,
    );
    expect(text).toBe("LingerX Local Recall\nQuarterly Architecture Doc");
    expect(runProcess).toHaveBeenCalledTimes(1);
  });

  it("degrades to empty text when Vision output is malformed JSON", async () => {
    const ocr = createAppleVisionOcr({
      platform: "darwin",
      runProcess: async () => "not-json",
    });
    expect(
      await ocr.recognize(
        { imageBytes: SAMPLE_PNG_BYTES, mimeType: "image/png" },
        5_000,
      ),
    ).toBe("");
  });
});

describe("resolveLoopbackModelId", () => {
  it("returns explicit model IDs without calling /v1/models and resolves 'auto' with caching", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (url) => {
      const textUrl =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      expect(textUrl).toBe("http://127.0.0.1:8000/v1/models");
      return new Response(
        JSON.stringify({
          data: [{ id: "mlx-community/Qwen3.5-9B-4bit" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const explicit = await resolveLoopbackModelId({
      endpointUrl: new URL("http://127.0.0.1:8000/v1/chat/completions"),
      configuredModelId: "custom-vlm",
      fetchFn,
    });
    expect(explicit).toBe("custom-vlm");
    expect(fetchFn).not.toHaveBeenCalled();

    const firstAuto = await resolveLoopbackModelId({
      endpointUrl: new URL("http://127.0.0.1:8000/v1/chat/completions"),
      configuredModelId: AUTO_LOCAL_MODEL_ID,
      fetchFn,
      now: () => 1_000,
    });
    expect(firstAuto).toBe("mlx-community/Qwen3.5-9B-4bit");
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Cached within TTL window.
    const secondAuto = await resolveLoopbackModelId({
      endpointUrl: new URL("http://127.0.0.1:8000/v1/chat/completions"),
      configuredModelId: AUTO_LOCAL_MODEL_ID,
      fetchFn,
      now: () => 5_000,
    });
    expect(secondAuto).toBe("mlx-community/Qwen3.5-9B-4bit");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
