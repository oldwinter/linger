import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VariantRowControls } from "./local-model-details";
import { ModelRow } from "./local-model-row";
import type { LocalModel, LocalModelsView } from "./local-models-queries";
import { modelStatus, type ModelEntry } from "./local-models-rules";
import { gb, localModel } from "./local-models-test-support";

afterEach(cleanup);

function makeRichModel(overrides: Partial<LocalModel> = {}): LocalModel {
  return localModel({
    active_parameters: "3B",
    architecture: "moe",
    baseline_comparison: {
      context_delta_tokens: 16_384,
      download_saved_bytes: gb(3.1),
      memory_saved_bytes: gb(4.2),
      reference_quant: "Q8_0",
    },
    bits_per_weight: 4.85,
    capabilities: ["vision", "tool_use", "reasoning", "coding"],
    concurrency: 4,
    context_tokens: 65_536,
    degradation_reason: "oom_retry",
    degraded: true,
    description: "Fast MoE coder tuned for local agentic work.",
    download_bytes: gb(16.2),
    effective_posture: {
      context_tokens: 32_768,
      kv_cache_quant: "q8_0",
      slots: 2,
    },
    engine: "polystrata",
    engine_display_name: "PolyStrata",
    engine_label: "PolyStrata 0.2.20 · CUDA",
    host_ram_bytes: gb(4.0),
    id: "qwen3-coder-30b:Q4_K_M",
    license: "Apache-2.0",
    memory_bytes: gb(14.5),
    memory_pressure_warning: { level: "soft" },
    name: "Qwen3 Coder 30B (Q4_K_M)",
    offload_mode: "hybrid_gpu_ram",
    oom_retries: 2,
    parameters: "30B",
    prompt_tokens_per_second: 612.4,
    publisher: "Qwen",
    quality_score: 88,
    quant: "Q4_K_M",
    quant_fidelity: "high_fidelity_compact",
    quant_method: "gsq_rco",
    recommendation_reasons: ["polystrata_engine", "hybrid_gpu_ram_offload"],
    requested_posture: {
      context_tokens: 65_536,
      kv_cache_quant: "f16",
      slots: 4,
    },
    source_url: "https://huggingface.co/Qwen/Qwen3-Coder-30B",
    state: "loaded",
    storage: {
      dedicated_dir: true,
      dir: "/home/dev/.linger/models/qwen3-coder",
      disk_bytes: gb(16.2),
      files: [
        {
          path: "/home/dev/.linger/models/qwen3-coder/weights.gguf",
          present: true,
          role: "weights",
          shared: false,
          size_bytes: gb(15.6),
        },
        {
          path: "/home/dev/.linger/models/qwen3-coder/mmproj.gguf",
          present: true,
          role: "mmproj",
          shared: true,
          size_bytes: gb(0.6),
        },
      ],
      files_present: true,
      primary_path: "/home/dev/.linger/models/qwen3-coder/weights.gguf",
    },
    tokens_per_second: 48.3,
    vision: true,
    ...overrides,
  });
}

function makeView(
  models: readonly LocalModel[],
  viewerIsOwner = true,
): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Workstation",
      status: "online",
    },
    models: models.map((model, idx) => ({
      model,
      used_by:
        idx === 0
          ? [
              { agent_id: "a1", name: "Another Me" },
              { agent_id: "a2", name: "Code Reviewer" },
            ]
          : [],
    })),
    observed_at: "2026-12-09T10:00:00Z",
    pools: [],
    viewer_is_owner: viewerIsOwner,
  };
}

describe("ModelRow & ModelFacts Tier-A anatomy and Variant Explorer", () => {
  it("renders full Tier-A anatomy, posture diff, used_by bindings, storage files, provenance, and sibling variants table", () => {
    const primary = makeRichModel();
    const compactVariant = localModel({
      baseline_comparison: {
        context_delta_tokens: 32_768,
        download_saved_bytes: gb(5.4),
        memory_saved_bytes: gb(6.2),
        reference_quant: "Q4_K_M",
      },
      bits_per_weight: 3.42,
      download_bytes: gb(10.8),
      engine: "llama.cpp",
      engine_display_name: "llama.cpp",
      estimated_tokens_per_second: 61.5,
      id: "qwen3-coder-30b:IQ3_S",
      memory_bytes: gb(10.2),
      name: "Qwen3 Coder 30B (IQ3_S)",
      quality_score: 82,
      quant: "IQ3_S",
      quant_fidelity: "compact",
      state: "absent",
    });

    const view = makeView([primary, compactVariant], true);
    const primaryEntry: ModelEntry = {
      model: primary,
      status: modelStatus(primary),
      used_by: view.models[0]!.used_by,
    };
    const siblingEntry: ModelEntry = {
      model: compactVariant,
      status: modelStatus(compactVariant),
      used_by: [],
    };

    const onVariantDownload = vi.fn();
    const variantControls: VariantRowControls = {
      canUseForAgents: () => false,
      isBusy: () => false,
      isSelectedForAgents: () => false,
      onCancel: vi.fn(),
      onDownload: onVariantDownload,
      onLoad: vi.fn(),
      onUnload: vi.fn(),
      onUseForAgents: vi.fn(),
      requestedOf: () => undefined,
    };

    const { container } = render(
      <ModelRow
        disabled={false}
        entry={primaryEntry}
        expanded
        onCancel={vi.fn()}
        onDownload={vi.fn()}
        onLoad={vi.fn()}
        onRemove={vi.fn()}
        onToggle={vi.fn()}
        onUnload={vi.fn()}
        variantControls={variantControls}
        variants={[primaryEntry, siblingEntry]}
        view={view}
      />,
    );

    // Row header chips: used_by, variant count, OOM step-down callout.
    expect(screen.getByText("Used by 2 Agents")).toBeVisible();
    expect(screen.getByText("2 variants")).toBeVisible();
    expect(screen.getAllByText("Step-down ×2 (OOM)").length).toBeGreaterThan(0);

    // Expanded details: MoE active bar, quant fidelity, capabilities, speeds, quality, hybrid offload, posture diff.
    const details = screen.getByRole("region", {
      name: "Qwen3 Coder 30B (Q4_K_M) details",
    });
    expect(within(details).getByText("MoE 3B / 30B")).toBeVisible();
    expect(within(details).getByText("Q4_K_M · 4.85 bpw")).toBeVisible();
    expect(within(details).getByText("GSQ-RCO")).toBeVisible();
    expect(
      within(details).getAllByText("High-fidelity").length,
    ).toBeGreaterThan(0);
    expect(within(details).getByText("612 tok/s")).toBeVisible();
    expect(within(details).getAllByText("48.3 tok/s").length).toBeGreaterThan(
      0,
    );
    expect(within(details).getByText("88 / 100")).toBeVisible();
    expect(within(details).getByText("PolyStrata acceleration")).toBeVisible();
    expect(within(details).getByText("Hybrid GPU + RAM")).toBeVisible();
    expect(within(details).getByText("4 concurrent slots")).toBeVisible();
    expect(container.querySelector("[data-hybrid-offload-bar]")).toBeVisible();

    // Posture diff: effective vs requested including kv_cache_quant.
    expect(within(details).getByText("2 slots · 32K · KV q8_0")).toBeVisible();
    expect(within(details).getByText("4 slots · 64K · KV f16")).toBeVisible();

    // Bound agents & owner-only storage breakdown.
    expect(within(details).getByText("Another Me")).toBeVisible();
    expect(within(details).getByText("Code Reviewer")).toBeVisible();
    expect(within(details).getByText("weights.gguf")).toBeVisible();
    expect(within(details).getByText("mmproj.gguf")).toBeVisible();

    // Provenance footer keeps description even when warnings/issues exist.
    expect(
      within(details).getByText("Fast MoE coder tuned for local agentic work."),
    ).toBeVisible();
    expect(within(details).getByText("Qwen")).toBeVisible();
    expect(within(details).getByText("Apache-2.0")).toBeVisible();
    expect(
      within(details).getByRole("link", { name: "Model card" }),
    ).toHaveAttribute("href", "https://huggingface.co/Qwen/Qwen3-Coder-30B");

    // Variant comparison table shows baseline deltas and dispatches variant download.
    const variantTable = container.querySelector<HTMLElement>(
      "[data-variant-comparison]",
    )!;
    expect(variantTable).toBeVisible();
    expect(
      within(variantTable).getByText("-6.2 GB RAM vs Q4_K_M"),
    ).toBeVisible();
    expect(within(variantTable).getByText("+32K ctx")).toBeVisible();
    expect(within(variantTable).getByText("~61.5 tok/s est.")).toBeVisible();

    fireEvent.click(
      within(variantTable).getByRole("button", {
        name: "Download Qwen3 Coder 30B (IQ3_S)",
      }),
    );
    expect(onVariantDownload).toHaveBeenCalledWith("qwen3-coder-30b:IQ3_S");
  });

  it("handles non-owner security redaction (storage: undefined) cleanly without crashing or broken chrome", () => {
    const redacted = makeRichModel({ storage: undefined });
    const view = makeView([redacted], false);
    const entry: ModelEntry = {
      model: redacted,
      status: modelStatus(redacted),
      used_by: [],
    };

    const { container } = render(
      <ModelRow
        disabled
        entry={entry}
        expanded
        onCancel={vi.fn()}
        onDownload={vi.fn()}
        onLoad={vi.fn()}
        onRemove={vi.fn()}
        onToggle={vi.fn()}
        onUnload={vi.fn()}
        view={view}
      />,
    );

    expect(
      container.querySelector("[data-model-storage-breakdown]"),
    ).toBeNull();
    expect(
      screen.getByText("Fast MoE coder tuned for local agentic work."),
    ).toBeVisible();
  });

  it("renders rich live download progress with bytes, transfer speed, ETA, and mirror source", () => {
    const MB = 1024 * 1024;
    const downloading = localModel({
      download: {
        bytes_per_second: 50 * MB,
        done_bytes: gb(2),
        source: "modelscope",
        step: "download",
        total_bytes: gb(5),
      },
      download_bytes: gb(5),
      id: "qwen-dl",
      name: "Qwen3 8B",
      state: "downloading",
    });
    const view = makeView([downloading], true);
    const entry: ModelEntry = {
      model: downloading,
      status: modelStatus(downloading),
      used_by: [],
    };

    render(
      <ModelRow
        disabled={false}
        entry={entry}
        expanded={false}
        onCancel={vi.fn()}
        onDownload={vi.fn()}
        onLoad={vi.fn()}
        onRemove={vi.fn()}
        onToggle={vi.fn()}
        onUnload={vi.fn()}
        view={view}
      />,
    );

    expect(screen.getByText("2 GB / 5 GB")).toBeVisible();
    expect(screen.getByText("50.0 MB/s")).toBeVisible();
    expect(screen.getByText("ModelScope")).toBeVisible();
    expect(screen.getByText(/m left/u)).toBeVisible();
  });
});
