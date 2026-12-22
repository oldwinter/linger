import { describe, expect, it } from "vitest";

import type { LocalMultimodalStatusView } from "./local-models-queries";
import {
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
      partial: false,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
    });
  });

  it("returns telemetry_unavailable instead of assuming 1.3 GB active when live telemetry or basis is absent", () => {
    const missingStatus = resolvePinnedRetrievalFootprint({
      defaultReserveBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      liveStatus: null,
    });
    expect(missingStatus).toEqual({
      kind: "telemetry_unavailable",
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: null,
    });

    const explicitUnavailable = resolvePinnedRetrievalFootprint({
      liveStatus: baseLiveStatus({
        arbiter: {
          ...baseLiveStatus().arbiter!,
          pinned_resident_basis: "unavailable",
        },
      }),
    });
    expect(explicitUnavailable).toEqual({
      kind: "telemetry_unavailable",
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: null,
    });
  });

  it("surfaces active ONNX retrieval only when includeOnnxRetrieval is enabled so budget bars never double-count", () => {
    const status = baseLiveStatus({
      arbiter: {
        ...baseLiveStatus().arbiter!,
        onnx_active_models: ["qwen3-embedding-0.6b-onnx", "pp-ocrv6-medium"],
        onnx_resident_bytes: 750_000_000 + 512 * 1024 ** 2,
        pinned_resident_basis: "measured",
        pinned_resident_bytes: 0,
      },
    });

    const budgetView = resolvePinnedRetrievalFootprint({
      includeOnnxRetrieval: false,
      liveStatus: status,
    });
    expect(budgetView.kind).toBe("inactive");

    const topologyView = resolvePinnedRetrievalFootprint({
      includeOnnxRetrieval: true,
      liveStatus: status,
    });
    expect(topologyView).toEqual({
      activeModels: ["qwen3-embedding-0.6b-onnx"],
      kind: "estimated_resident",
      partial: true,
      reservedBytes: PINNED_RETRIEVAL_RESERVE_BYTES,
      residentBytes: 750_000_000,
      source: "onnx",
    });
  });
});
