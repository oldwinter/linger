import { describe, expect, it } from "vitest";

import type { LocalMultimodalStatusView } from "./local-models-queries";
import {
  extractLegacyRetrievalPoolComponentBytes,
  type LocalModelPoolHolder,
  ONNX_EMBEDDING_MODEL_ID,
  PINNED_RETRIEVAL_RESERVE_BYTES,
  resolvePinnedRetrievalFootprint,
} from "./retrieval-memory-footprint";

const GIB = 1024 ** 3;

function baseLiveStatus(
  overrides: Partial<LocalMultimodalStatusView> = {},
): LocalMultimodalStatusView {
  return {
    arbiter: {
      active_leases: 0,
      active_multimodal_bytes: 0,
      exclusive_active: false,
      host_total_memory_bytes: 24 * GIB,
      loaded_llm_bytes: 0,
      pinned_bytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      queued_waiters: 0,
      safe_budget_bytes: 15.5 * GIB,
    },
    available: true,
    computer_id: "comp-mac-24",
    online: true,
    ...overrides,
  };
}

describe("resolvePinnedRetrievalFootprint", () => {
  it("resolves disabled / confirmed 0 resident without fabricating active memory from pinned_bytes", () => {
    const status = baseLiveStatus({
      arbiter: {
        ...baseLiveStatus().arbiter!,
        pinned_active_models: [],
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 0,
      },
    });
    const res = resolvePinnedRetrievalFootprint({
      defaultReserveBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      liveStatus: status,
    });
    expect(res).toEqual({
      installedCount: 0,
      kind: "inactive",
      onnxOverlapBytes: 0,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: 0,
      totalCount: 0,
    });
  });

  it("distinguishes partial measured resident from full measured resident", () => {
    const partial = resolvePinnedRetrievalFootprint({
      liveStatus: baseLiveStatus({
        arbiter: {
          ...baseLiveStatus().arbiter!,
          pinned_active_models: ["qwen3-embedding-0.6b"],
          pinned_resident_basis: "measured",
          pinned_resident_bytes: 750_000_000,
        },
      }),
    });
    expect(partial).toEqual({
      activeModels: ["qwen3-embedding-0.6b"],
      kind: "measured_resident",
      onnxOverlapBytes: 0,
      partial: true,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: 750_000_000,
    });

    const full = resolvePinnedRetrievalFootprint({
      liveStatus: baseLiveStatus({
        arbiter: {
          ...baseLiveStatus().arbiter!,
          pinned_active_models: ["qwen3-embedding-0.6b", "qwen3-reranker-0.6b"],
          pinned_resident_basis: "measured",
          pinned_resident_bytes: PINNED_RETRIEVAL_RESERVE_BYTES,
        },
      }),
    });
    expect(full).toEqual({
      activeModels: ["qwen3-embedding-0.6b", "qwen3-reranker-0.6b"],
      kind: "measured_resident",
      onnxOverlapBytes: 0,
      partial: false,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
    });
  });

  it("normalizes null/invalid basis and missing/invalid bytes to telemetry_unavailable instead of crashing or returning 0", () => {
    const missingStatus = resolvePinnedRetrievalFootprint({
      defaultReserveBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      liveStatus: null,
    });
    expect(missingStatus).toEqual({
      kind: "telemetry_unavailable",
      onnxOverlapBytes: 0,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: null,
    });

    const explicitUnavailable = resolvePinnedRetrievalFootprint({
      liveStatus: baseLiveStatus({
        arbiter: {
          ...baseLiveStatus().arbiter!,
          pinned_active_models: ["e"],
          pinned_resident_basis: "unavailable",
        },
      }),
    });
    expect(explicitUnavailable).toEqual({
      activeModels: ["e"],
      kind: "telemetry_unavailable",
      onnxOverlapBytes: 0,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: null,
    });

    // Runtime null or unknown basis must never return null or throw.
    const nullBasis = resolvePinnedRetrievalFootprint({
      liveStatus: baseLiveStatus({
        arbiter: {
          ...baseLiveStatus().arbiter!,
          pinned_resident_basis: null as unknown as "measured",
        },
      }),
    });
    expect(nullBasis.kind).toBe("telemetry_unavailable");

    const invalidBasis = resolvePinnedRetrievalFootprint({
      liveStatus: baseLiveStatus({
        arbiter: {
          ...baseLiveStatus().arbiter!,
          pinned_resident_basis: "bogus" as unknown as "measured",
        },
      }),
    });
    expect(invalidBasis.kind).toBe("telemetry_unavailable");

    // Missing, null, NaN, or negative bytes with a claimed basis must normalize to unavailable.
    for (const badBytes of [undefined, null, Number.NaN, -100] as const) {
      const res = resolvePinnedRetrievalFootprint({
        liveStatus: baseLiveStatus({
          arbiter: {
            ...baseLiveStatus().arbiter!,
            pinned_resident_basis: "measured",
            pinned_resident_bytes: badBytes as unknown as number,
          },
        }),
      });
      expect(res.kind).toBe("telemetry_unavailable");
      expect(res.residentBytes).toBeNull();
    }
  });

  it("reconciles ONNX-only retrieval + OCR and mixed oMLX + ONNX retrieval with explicit overlap bytes", () => {
    const onnxOcrBytes = 512 * 1024 ** 2;

    // 1. Daemon-reconciled ONNX-only retrieval alongside OCR.
    const onnxOnlyStatus = baseLiveStatus({
      arbiter: {
        ...baseLiveStatus().arbiter!,
        onnx_active_models: [ONNX_EMBEDDING_MODEL_ID, "pp-ocrv6-medium"],
        onnx_resident_bytes: 750_000_000 + onnxOcrBytes,
        onnx_retrieval_resident_bytes: 750_000_000,
        pinned_active_models: [ONNX_EMBEDDING_MODEL_ID],
        pinned_resident_basis: "estimated",
        pinned_resident_bytes: 750_000_000,
      },
    });
    expect(
      resolvePinnedRetrievalFootprint({ liveStatus: onnxOnlyStatus }),
    ).toEqual({
      activeModels: [ONNX_EMBEDDING_MODEL_ID],
      kind: "estimated_resident",
      onnxOverlapBytes: 750_000_000,
      partial: true,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: 750_000_000,
      source: "onnx",
    });

    // 2. Mixed oMLX reranker (measured) + ONNX embedding (estimated) reconciles into
    // combined estimated bytes even when a fixture omits onnx_retrieval_resident_bytes.
    const mixedStatus = baseLiveStatus({
      arbiter: {
        ...baseLiveStatus().arbiter!,
        onnx_active_models: [ONNX_EMBEDDING_MODEL_ID, "pp-ocrv6-medium"],
        onnx_resident_bytes: 750_000_000 + onnxOcrBytes,
        pinned_active_models: ["qwen3-reranker-0.6b"],
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 645_864_371,
      },
    });
    expect(
      resolvePinnedRetrievalFootprint({ liveStatus: mixedStatus }),
    ).toEqual({
      activeModels: [ONNX_EMBEDDING_MODEL_ID, "qwen3-reranker-0.6b"],
      kind: "estimated_resident",
      onnxOverlapBytes: 750_000_000,
      partial: false,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: 1_395_864_371,
      source: "mixed",
    });
  });

  it("filters speech-only and unknown component holders out of legacy retrieval fallback", () => {
    const speechOnlyHolders: LocalModelPoolHolder[] = [
      {
        bytes: GIB,
        id: "speech-whisper-large-v3",
        kind: "component",
        name: "Speech Whisper",
      },
      {
        bytes: 512 * 1024 ** 2,
        id: "helper-ocr",
        kind: "component",
        name: "PP-OCRv6",
      },
    ];
    expect(extractLegacyRetrievalPoolComponentBytes(speechOnlyHolders)).toBe(0);
    expect(
      resolvePinnedRetrievalFootprint({
        defaultReserveBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
        liveStatus: null,
        poolHolders: speechOnlyHolders,
      }).kind,
    ).toBe("telemetry_unavailable");

    const retrievalHolders: LocalModelPoolHolder[] = [
      ...speechOnlyHolders,
      {
        bytes: 750_000_000,
        id: "embedding",
        kind: "component",
        name: "Embedding",
      },
    ];
    expect(extractLegacyRetrievalPoolComponentBytes(retrievalHolders)).toBe(
      750_000_000,
    );
    const legacyFallback = resolvePinnedRetrievalFootprint({
      defaultReserveBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      liveStatus: null,
      poolHolders: retrievalHolders,
    });
    expect(legacyFallback).toEqual({
      activeModels: [],
      kind: "estimated_resident",
      onnxOverlapBytes: 0,
      partial: false,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: 750_000_000,
      source: "component_pool",
    });
  });

  it("rejects explicit null/invalid basis or negative bytes without triggering legacy catalog fallback, while preserving explicit zero and true absent fields", () => {
    const withCatalogRunning = (
      arbiterOverrides: Record<string, unknown>,
    ): LocalMultimodalStatusView =>
      baseLiveStatus({
        arbiter: {
          ...baseLiveStatus().arbiter!,
          ...(arbiterOverrides as Partial<
            NonNullable<LocalMultimodalStatusView["arbiter"]>
          >),
        },
        engines: [
          {
            can_install: false,
            can_uninstall: true,
            id: "omlx",
            installed: true,
            modality: "retrieval",
            name: "oMLX",
            origin: "managed",
            running: true,
            state: "installed",
            supports_service_control: true,
          },
        ],
        management_available: true,
        models: [
          {
            can_download: false,
            can_remove: true,
            disk_bytes: 680_000_000,
            engine: "omlx",
            estimated_disk_bytes: 680_000_000,
            estimated_peak_bytes: 750_000_000,
            id: "qwen3-embedding-0.6b",
            installed: true,
            license: "Apache-2.0",
            modality: "retrieval",
            name: "Qwen3-Embedding-0.6B",
            origin: "managed",
            quantization: "8-bit MLX",
            repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
            requires_exclusive_lease: false,
            resident: true,
            role: "embedding",
            state: "installed",
            supports_edit: false,
          },
        ],
      });

    // Explicit null basis -> telemetry_unavailable (must NOT fall back to 750 MB catalog estimate).
    expect(
      resolvePinnedRetrievalFootprint({
        liveStatus: withCatalogRunning({ pinned_resident_basis: null }),
      }).kind,
    ).toBe("telemetry_unavailable");

    // Invalid string basis -> telemetry_unavailable.
    expect(
      resolvePinnedRetrievalFootprint({
        liveStatus: withCatalogRunning({
          pinned_resident_basis: "bogus",
          pinned_resident_bytes: 750_000_000,
        }),
      }).kind,
    ).toBe("telemetry_unavailable");

    // Negative measured bytes (with or without basis) -> telemetry_unavailable (NEVER inactive 0).
    expect(
      resolvePinnedRetrievalFootprint({
        liveStatus: withCatalogRunning({
          pinned_resident_basis: "measured",
          pinned_resident_bytes: -10,
        }),
      }).kind,
    ).toBe("telemetry_unavailable");
    expect(
      resolvePinnedRetrievalFootprint({
        liveStatus: withCatalogRunning({ pinned_resident_bytes: -10 }),
      }).kind,
    ).toBe("telemetry_unavailable");

    // Explicit 0 bytes with measured basis -> inactive 0 GB.
    expect(
      resolvePinnedRetrievalFootprint({
        liveStatus: withCatalogRunning({
          pinned_resident_basis: "measured",
          pinned_resident_bytes: 0,
        }),
      }).kind,
    ).toBe("inactive");

    // True absent fields on legacy daemon -> catalog fallback estimate (750 MB).
    const legacyCatalog = resolvePinnedRetrievalFootprint({
      liveStatus: withCatalogRunning({}),
    });
    expect(legacyCatalog.kind).toBe("estimated_resident");
    if (legacyCatalog.kind === "estimated_resident") {
      expect(legacyCatalog.residentBytes).toBe(750_000_000);
    }
  });
});
