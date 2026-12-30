import { describe, expect, it } from "vitest";

import {
  createLoopbackLlmCaller,
  LocalChatRuntimeUnavailableError,
  OMLX_CACHE_STORE_HEADER,
} from "./loopback-llm-caller.js";
import {
  LoopbackServedModelResolver,
  selectPreferredChatModel,
} from "./served-model-resolver.js";

function createModelsFetch(
  servedModels: readonly string[],
  onChatCompletion?: (model: string | undefined) => void,
): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.endsWith("/v1/models")) {
      return Response.json({
        object: "list",
        data: servedModels.map((id) => ({ id, object: "model" })),
      });
    }
    if (method === "POST" && url.endsWith("/v1/chat/completions")) {
      const raw = typeof init?.body === "string" ? init.body : "{}";
      const parsed = JSON.parse(raw) as { model?: string };
      onChatCompletion?.(parsed.model);
      return Response.json({
        model: parsed.model ?? "",
        choices: [
          {
            message: {
              content: `Answered by ${parsed.model ?? ""}`,
            },
          },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  };
}

describe("LoopbackServedModelResolver non-chat filtering and no-blind-fallback (#3320)", () => {
  const endpointUrl = new URL("http://127.0.0.1:8000/v1/chat/completions");

  it('skips OCR, embedding, reranker, ASR, and TTS models to select valid chat models for "auto" and "local-default"', async () => {
    const resolver = new LoopbackServedModelResolver();
    const fetchImpl = createModelsFetch([
      "paddleocr-v4",
      "pp-ocrv6-medium",
      "DeepSeek-OCR",
      "bge-m3-embedding",
      "bge-reranker-v2",
      "qwen3-reranker-4b",
      "whisper-large-v3",
      "sensevoice-small",
      "kokoro-v1.1-zh",
      "sherpa-onnx-paraformer",
      "qwen3-asr-8bit",
      "qwen3-tts-custom",
      "mlx-community/Qwen3-8B-4bit",
    ]);

    for (const sentinel of [
      "auto",
      "AUTO",
      "default",
      "local-default",
      "omlx-local/auto",
      "",
    ]) {
      const resolved = await resolver.resolveModelId({
        requestedModelId: sentinel,
        endpointUrl,
        fetchImpl,
        cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
      });
      expect(resolved).toBe("mlx-community/Qwen3-8B-4bit");
    }

    const withAdapter = await resolver.resolveModelId({
      requestedModelId: "auto::lora-v2",
      endpointUrl,
      fetchImpl,
      cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
    });
    expect(withAdapter).toBe("mlx-community/Qwen3-8B-4bit::lora-v2");
  });

  it('never falls back to models[0] ("paddleocr-v4" or "bge-m3-embedding") when /v1/models serves only non-chat models', async () => {
    const nonChatOnlySets: readonly (readonly string[])[] = [
      ["paddleocr-v4"],
      ["bge-m3-embedding"],
      ["paddleocr-v4", "bge-m3-embedding", "bge-reranker-v2"],
      [
        "pp-ocrv6-medium",
        "whisper-large-v3",
        "kokoro-v1.1-zh",
        "sherpa-onnx-asr",
      ],
    ];

    for (const models of nonChatOnlySets) {
      expect(selectPreferredChatModel(models)).toBeUndefined();
      const resolver = new LoopbackServedModelResolver();
      const postModels: Array<string | undefined> = [];
      const fetchImpl = createModelsFetch(models, (m) => postModels.push(m));

      for (const sentinel of ["auto", "default", "local-default", ""]) {
        const resolved = await resolver.resolveModelId({
          requestedModelId: sentinel,
          endpointUrl,
          fetchImpl,
          cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
        });
        expect(resolved).toBeUndefined();
      }

      const caller = createLoopbackLlmCaller({
        baseUrl: "http://127.0.0.1:8000",
        environment: {},
        fetchImpl,
      });
      await expect(
        caller({
          modelId: "auto",
          messages: [{ role: "user", content: "hello" }],
          maxTokens: 32,
        }),
      ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
      expect(postModels).toEqual([]);
    }
  });

  it("preserves valid chat model names including substrings like socrates-7b and wire ID normalization", async () => {
    const resolver = new LoopbackServedModelResolver();
    const fetchImpl = createModelsFetch([
      "paddleocr-v4",
      "mlx-community/Socrates-7B-Instruct-4bit",
    ]);

    const autoPicked = await resolver.resolveModelId({
      requestedModelId: "auto",
      endpointUrl,
      fetchImpl,
      cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
    });
    expect(autoPicked).toBe("mlx-community/Socrates-7B-Instruct-4bit");

    const wirePicked = await resolver.resolveModelId({
      requestedModelId: "mlx-community--Socrates-7B-Instruct-4bit",
      endpointUrl,
      fetchImpl,
      cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
    });
    expect(wirePicked).toBe("mlx-community/Socrates-7B-Instruct-4bit");
  });
});
