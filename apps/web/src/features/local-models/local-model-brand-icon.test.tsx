import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ModelBrandIcon, SpeechModelBrandIcon } from "./local-model-brand-icon";
import { localModel } from "./local-models-test-support";
import { ModelSourceTabs } from "./model-source-panel";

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

  it("translates the fallback Voice tab label in ModelSourceTabs", async () => {
    await setLanguage("zh-CN");
    render(
      <ModelSourceTabs
        active="local"
        onChange={vi.fn()}
        showVoiceTab
        value="local"
      />,
    );

    expect(
      screen.getByRole("tab", { name: zhCN.localModels.modeVoice }),
    ).toBeVisible();
  });

  it("renders the BYOK hint tooltip with fixed positioning so it escapes SegmentedTabs overflow containment", () => {
    render(<ModelSourceTabs active="local" onChange={vi.fn()} value="local" />);

    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveClass("fixed");
  });
});
