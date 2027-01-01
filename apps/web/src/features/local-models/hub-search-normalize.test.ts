import { describe, expect, it } from "vitest";

import {
  buildHubSearchResultKeys,
  normalizeHubSearchBudget,
  normalizeHubSearchResponse,
  normalizeHubSearchResults,
  normalizeHubSearchWarnings,
  safeExternalUrl,
} from "./hub-search-normalize";

describe("hub-search-normalize", () => {
  it("filters null, primitives, arrays, and repo-less objects from results while normalizing nested fields", () => {
    const normalized = normalizeHubSearchResults([
      null,
      undefined,
      42,
      "bad",
      [],
      {},
      { hub: "huggingface", repo_id: "   " },
      {
        hub: "ModelScope",
        repo_id: "  Qwen/Qwen3-8B-GGUF  ",
        name: "Qwen3-8B-GGUF",
        author: "Qwen",
        description: "  Quantized GGUF weights  ",
        tags: [null, 123, " gguf ", ""],
        files: [null, "model-q4.gguf", {}],
        quantizations: [null, "Q4_K_M", 99],
        compatible_engines: ["llama.cpp", null, 42],
        size_bytes: 4_500_000_000,
        estimated_memory_bytes: Number.NaN,
        downloads: Number.POSITIVE_INFINITY,
        likes: -12,
        url: 123,
        fit: "bogus",
      },
    ]);

    expect(normalized).toHaveLength(1);
    expect(normalized[0]).toMatchObject({
      hub: "modelscope",
      repo_id: "Qwen/Qwen3-8B-GGUF",
      title: "Qwen3-8B-GGUF",
      owner: "Qwen",
      description: "Quantized GGUF weights",
      quantization: "Q4_K_M",
      quantizations: ["Q4_K_M"],
      tags: ["gguf"],
      files: ["model-q4.gguf"],
      compatible_engines: ["llama.cpp"],
      estimated_memory_bytes: null,
      estimated_disk_bytes: 4_500_000_000,
      downloads: 0,
      likes: 0,
      url: "",
      fit: "unknown",
      compatible: true,
      gated: false,
    });
  });

  it("handles non-array results, malformed warnings, malformed memory_budget, and non-object responses", () => {
    expect(normalizeHubSearchResults(null)).toEqual([]);
    expect(normalizeHubSearchResults({})).toEqual([]);
    expect(normalizeHubSearchWarnings(null)).toEqual([]);
    expect(
      normalizeHubSearchWarnings([
        null,
        42,
        {},
        { hub: "huggingface", code: "TIMEOUT", detail: null },
      ]),
    ).toEqual([{ hub: "huggingface", code: "TIMEOUT", detail: "" }]);

    expect(normalizeHubSearchBudget(null)).toBeUndefined();
    expect(
      normalizeHubSearchBudget({
        total_bytes: Number.NaN,
        safe_budget_bytes: 10,
        comfortable_bytes: 8,
        system_reserve_bytes: 2,
      }),
    ).toBeUndefined();

    const fallback = normalizeHubSearchResponse(null, "comp-1");
    expect(fallback).toEqual({
      computer_id: "comp-1",
      online: false,
      supported: false,
      query: "",
      hub: "all",
      format: "auto",
      platform: "",
      arch: "",
      supported_formats: [],
      results: [],
      warnings: [],
    });
  });

  it("rejects non-http(s) and non-string URLs and generates deterministic unique React keys", () => {
    expect(safeExternalUrl(null)).toBeNull();
    expect(safeExternalUrl(123)).toBeNull();
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,hi")).toBeNull();
    expect(safeExternalUrl("https://huggingface.co/test/ok")).toBe(
      "https://huggingface.co/test/ok",
    );

    expect(
      buildHubSearchResultKeys([
        { hub: "huggingface", repo_id: "test/ok" },
        { hub: "huggingface", repo_id: "test/ok" },
        { hub: "modelscope", repo_id: "test/ok" },
      ]),
    ).toEqual([
      "huggingface:test/ok",
      "huggingface:test/ok#1",
      "modelscope:test/ok",
    ]);
  });
});
