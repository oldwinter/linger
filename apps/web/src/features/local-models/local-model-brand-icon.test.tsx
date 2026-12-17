import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest } from "@/i18n/language";

import { ModelBrandIcon, SpeechModelBrandIcon } from "./local-model-brand-icon";
import type { LocalModel } from "./local-models-queries";
import { localModel } from "./local-models-test-support";
import { ModelSourceTabs } from "./model-source-panel";

function brandOf(fields: Pick<LocalModel, "id"> & Partial<LocalModel>) {
  const { container } = render(
    <ModelBrandIcon model={localModel({ name: fields.id, ...fields })} />,
  );
  return container.querySelector("[data-brand]")?.getAttribute("data-brand");
}

describe("ModelBrandIcon dark-mode monochrome markers", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("marks monochrome black SVG logos so Town Dark mode inverts them", () => {
    const { container } = render(
      <div>
        <ModelBrandIcon
          model={localModel({
            family: "openai",
            id: "gpt-oss-20b",
            name: "GPT OSS 20B",
          })}
        />
        <ModelBrandIcon
          model={localModel({
            family: "grok",
            id: "grok-mini",
            name: "Grok Mini",
          })}
        />
        <SpeechModelBrandIcon modelId="whisper-large-v3-turbo" />
      </div>,
    );

    const images = [...container.querySelectorAll("img")];
    expect(images).toHaveLength(3);
    for (const img of images) {
      expect(img).toHaveAttribute("data-brand-monochrome", "true");
    }
  });

  it("does not invert full-color or full-bleed brand logos", () => {
    const { container } = render(
      <div>
        <ModelBrandIcon
          model={localModel({
            family: "qwen",
            id: "qwen3-8b",
            name: "Qwen 3 8B",
          })}
        />
        <ModelBrandIcon
          model={localModel({
            family: "claude",
            id: "claude-local",
            name: "Claude Local",
          })}
        />
        <ModelBrandIcon
          model={localModel({
            family: "other",
            id: "inkling-2-mini-q4",
            name: "Inkling 2 Mini",
            source_url:
              "https://huggingface.co/thinkingmachines/inkling-2-mini",
          })}
        />
        <SpeechModelBrandIcon modelId="sensevoice-small" />
        <SpeechModelBrandIcon modelId="qwen3-asr-0.6b" />
      </div>,
    );

    const images = [...container.querySelectorAll("img")];
    expect(images).toHaveLength(5);
    for (const img of images) {
      expect(img).not.toHaveAttribute("data-brand-monochrome");
    }
  });

  it("renders the BYOK hint tooltip with fixed positioning so it escapes SegmentedTabs overflow containment", () => {
    render(<ModelSourceTabs active="local" onChange={vi.fn()} value="local" />);

    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveClass("fixed");
  });
});

describe("ModelBrandIcon", () => {
  it.each([
    [
      "minicpm5-15b-a2.5b:Q4_K_M",
      "https://huggingface.co/bartowski/x",
      "openbmb",
    ],
    ["nanbeige4.3-3b:Q4_K_M", "https://huggingface.co/Nanbeige/x", "nanbeige"],
    [
      "nemotron-3-nano-30b-a3b:Q4_K_M",
      "https://huggingface.co/unsloth/x",
      "nvidia",
    ],
    ["lfm2.5-24b-a2b:Q4_K_M", "https://huggingface.co/LiquidAI/x", "liquidai"],
    [
      "underdog-saluki-27b:Q4_K_M",
      "https://huggingface.co/ConwayResearch/x",
      "loyalai",
    ],
    [
      "swift-qwen4-35b-a3b-gsq-iq3s:IQ3_S",
      "https://huggingface.co/ukisai/x",
      "ukisai",
    ],
    [
      "qwen3.8-27b-gsq-iq2s:IQ2_S",
      "https://huggingface.co/ISTA-DASLab/x",
      "qwen",
    ],
  ])("marks %s with its publisher", (id, sourceURL, brand) => {
    expect(brandOf({ id, family: "other", source_url: sourceURL })).toBe(brand);
  });

  it("marks a fine-tune with its publisher even when its family is its base model's", () => {
    expect(
      brandOf({ id: "ternary-bonsai-2.5-27b:PTQ1_0-mtp", family: "qwen" }),
    ).toBe("prismml");
  });

  it("marks a model by its Hugging Face publisher when its id names none", () => {
    expect(
      brandOf({
        id: "future-model:Q4_K_M",
        family: "other",
        source_url: "https://huggingface.co/nvidia/x",
      }),
    ).toBe("nvidia");
  });
});
