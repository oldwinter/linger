import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type { LocalModelsView } from "./local-models-queries";
import {
  gb,
  labView,
  localModel,
  memoryPool,
  modelView,
} from "./local-models-test-support";
import {
  computeUnifiedMultimodalBudget,
  DEFAULT_24GB_SAFE_CEILING_BYTES,
} from "./multimodal-budget";
import { MultimodalBudgetSection } from "./multimodal-budget-section";

function mac24GbView(loadedModel?: {
  id: string;
  memoryGb: number;
  name: string;
}): LocalModelsView {
  const models = loadedModel
    ? [
        modelView(
          localModel({
            engine: "omlx",
            fit: "unified",
            id: loadedModel.id,
            memory_bytes: gb(loadedModel.memoryGb),
            name: loadedModel.name,
            pool: "unified",
            state: "loaded",
          }),
        ),
      ]
    : [];
  const holders = loadedModel
    ? [
        {
          gb: loadedModel.memoryGb,
          id: loadedModel.id,
          name: loadedModel.name,
        },
      ]
    : [];

  return {
    available: true,
    computer: {
      computer_id: "computer-m6-24gb",
      display_name: "Mac mini M6",
      host: {
        arch: "arm64",
        disk_free_bytes: gb(220),
        engine_label: "oMLX · Apple Silicon",
        gpus: [],
        os_label: "macOS 26",
        platform: "darwin",
        ram_total_bytes: gb(24),
      },
      status: "online",
    },
    models,
    observed_at: "2026-12-05T12:00:00.000Z",
    pools: [memoryPool("unified", 17.8, holders)],
    viewer_is_owner: true,
  };
}

describe("MultimodalBudgetSection and computeUnifiedMultimodalBudget", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("returns null on discrete-GPU computers without a unified pool or oMLX/MLX runtime", () => {
    expect(computeUnifiedMultimodalBudget(labView())).toBeNull();
    const { container } = render(<MultimodalBudgetSection view={labView()} />);
    expect(container.firstChild).toBeNull();
  });

  it("derives 15.5 GiB / 24 GiB ceiling and Coexist vs Soft yield vs Exclusive lease with Qwen3.5-9B", () => {
    const view = mac24GbView({
      id: "qwen3.5-9b-oq4e",
      memoryGb: 7.5,
      name: "Qwen3.5-9B-oQ4e",
    });
    const budget = computeUnifiedMultimodalBudget(view);
    expect(budget).not.toBeNull();
    expect(budget?.safeCeilingBytes).toBe(DEFAULT_24GB_SAFE_CEILING_BYTES);
    expect(budget?.overSafeCeiling).toBe(false);
    expect(budget?.imagePresets[0].strategy).toBe("soft_yield"); // FLUX.2 Klein 4B (10.5 GiB)
    expect(budget?.imagePresets[1].strategy).toBe("coexist"); // Z-Image-Turbo (5.5 GiB)
    expect(budget?.videoPreset.strategy).toBe("exclusive_lease"); // Wan2.1-T2V-1.3B (6.5 GiB)

    render(<MultimodalBudgetSection view={view} />);
    expect(
      screen.getByRole("region", { name: "Unified memory multimodal budget" }),
    ).toBeVisible();
    expect(screen.getByText("Safe ceiling 15.5 GB / 24 GB")).toBeVisible();
    expect(screen.getByText("8.8 GB / 15.5 GB active")).toBeVisible();
    expect(screen.getByText("Qwen3.5-9B-oQ4e")).toBeVisible();
    expect(screen.getByText("FLUX.2 Klein 4B")).toBeVisible();
    expect(screen.getByText("Z-Image-Turbo")).toBeVisible();
    expect(screen.getByText("Wan2.1-T2V-1.3B")).toBeVisible();
    expect(screen.getByText("Soft yield")).toBeVisible();
    expect(screen.getByText("Exclusive lease")).toBeVisible();
  });

  it("switches both image presets to Soft yield when a 20B MoE LLM is loaded and Coexist when standby", () => {
    const heavyView = mac24GbView({
      id: "gpt-oss-20b-mxfp4-q8",
      memoryGb: 13.7,
      name: "gpt-oss-20b-MXFP4-Q8",
    });
    const heavyBudget = computeUnifiedMultimodalBudget(heavyView);
    expect(heavyBudget?.nearSafeCeiling).toBe(true);
    expect(heavyBudget?.imagePresets[0].strategy).toBe("soft_yield");
    expect(heavyBudget?.imagePresets[1].strategy).toBe("soft_yield");
    expect(heavyBudget?.videoPreset.strategy).toBe("exclusive_lease");

    const standbyBudget = computeUnifiedMultimodalBudget(mac24GbView());
    expect(standbyBudget?.loadedLlmBytes).toBe(0);
    expect(standbyBudget?.imagePresets[0].strategy).toBe("coexist");
    expect(standbyBudget?.imagePresets[1].strategy).toBe("coexist");
    expect(standbyBudget?.videoPreset.strategy).toBe("exclusive_lease");
  });

  it("shows over-ceiling status when loaded models exceed the 15.5 GiB safe ceiling and anchors system reserve without shrinking usage bars", () => {
    const view = mac24GbView({
      id: "qwen3.6-35b-a3b-oq3e",
      memoryGb: 16.5,
      name: "Qwen3.6-35B-A3B-oQ3e",
    });
    const { container } = render(<MultimodalBudgetSection view={view} />);
    expect(screen.getByText("Above safe ceiling")).toBeVisible();

    const reserveSegment = container.querySelector<HTMLElement>(
      '[title*="System reserve"]',
    );
    const llmSegment = container.querySelector<HTMLElement>(
      '[title*="Primary LLM"]',
    );
    expect(reserveSegment?.className).toContain("right-0");
    expect(llmSegment?.className).toContain("shrink-0");

    // Every modality grid card must carry min-w-0 so narrow viewports never overflow horizontally.
    const cards = container.querySelectorAll(
      "[data-multimodal-budget] .grid > div",
    );
    expect(cards.length).toBe(4);
    for (const card of cards) {
      expect(card.className).toContain("min-w-0");
    }
  });

  it("renders Simplified Chinese terminology cleanly", async () => {
    await setLanguage("zh-CN");
    const view = mac24GbView({
      id: "qwen3.5-9b-oq4e",
      memoryGb: 7.5,
      name: "Qwen3.5-9B-oQ4e",
    });
    render(<MultimodalBudgetSection view={view} />);
    expect(
      screen.getByRole("region", {
        name: zhCN.localModels.multimodalBudgetRegion,
      }),
    ).toBeVisible();
    expect(
      screen.getByText(
        zhCN.localModels.multimodalBudgetSafeLine
          .replace("{ceiling}", "15.5 GB")
          .replace("{total}", "24 GB"),
      ),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.localModels.multimodalStrategySoftYield),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.localModels.multimodalStrategyExclusive),
    ).toBeVisible();
  });

  it("uses calibrated status-danger-text tokens on danger pills for dark-mode WCAG AA contrast", () => {
    const view = mac24GbView({
      id: "qwen3.6-35b-a3b-oq3e",
      memoryGb: 16.5,
      name: "Qwen3.6-35B-A3B-oQ3e",
    });
    render(<MultimodalBudgetSection view={view} />);

    for (const label of ["Above safe ceiling", "Active", "Exclusive lease"]) {
      const pill = screen.getByText(label);
      expect(pill.className).toContain("text-(--app-status-danger-text)");
      expect(pill.className).not.toContain("text-app-danger");
    }
  });
});
