import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  SpeechModelSpecStrip,
  TtsModelSpecStrip,
  VoiceFallbackBanner,
  VoiceRuntimeTelemetryBar,
} from "./voice-runtime-telemetry";
import { VoiceTtsModelRow } from "./voice-tts-model-row";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("Voice runtime telemetry and audio spec visuals", () => {
  it("renders accelerator badge, VRAM/RAM usage, active sessions, and CountdownRing for TTL and pinned modes", () => {
    const { container, rerender } = render(
      <VoiceRuntimeTelemetryBar
        runtime={{
          active_sessions: 2,
          effective_device: "cuda",
          engine: "whisper.cpp",
          idle_remaining_seconds: 252,
          keep_loaded_seconds: 600,
          ram_used_bytes: 380 * 1024 * 1024,
          requested_device: "gpu",
          running: true,
          state: "loaded",
          vram_used_bytes: 1_288_490_189,
        }}
      />,
    );

    expect(screen.getByText("CUDA")).toBeVisible();
    expect(screen.getByText("whisper.cpp")).toBeVisible();
    expect(screen.getByText("1.2 GB VRAM")).toBeVisible();
    expect(screen.getByText("380 MB RAM")).toBeVisible();
    expect(screen.getByText("2 active sessions")).toBeVisible();
    expect(screen.getByText("4m 12s")).toBeVisible();
    expect(container.querySelector("[data-countdown-ring]")).toBeVisible();

    rerender(
      <VoiceRuntimeTelemetryBar
        runtime={{
          active_sessions: 0,
          effective_device: "metal",
          engine: "sherpa-onnx",
          idle_remaining_seconds: null,
          keep_loaded_seconds: -1,
          ram_used_bytes: 256 * 1024 * 1024,
          requested_device: "gpu",
          running: true,
          state: "loaded",
          vram_used_bytes: 0,
        }}
      />,
    );

    expect(screen.getByText("Metal")).toBeVisible();
    expect(screen.getByText("Idle")).toBeVisible();
    expect(screen.getByText("Pinned")).toBeVisible();
    expect(
      container.querySelector('[data-countdown-pinned="true"]'),
    ).toBeVisible();
  });

  it("renders amber fallback banner with GPU → CPU badge", () => {
    render(
      <VoiceFallbackBanner
        message="Running on CPU because available GPU memory (VRAM) is not enough."
        runtime={{ effective_device: "cpu", requested_device: "gpu" }}
      />,
    );

    expect(screen.getByText("GPU → CPU")).toBeVisible();
    expect(
      screen.getByText(
        "Running on CPU because available GPU memory (VRAM) is not enough.",
      ),
    ).toBeVisible();
  });

  it("renders rich STT and TTS model audio specifications", () => {
    const sttModel: TeamHubLocalSpeechModel = {
      active: true,
      disk_size_bytes: 800 * 1024 * 1024,
      engine: "whisper.cpp",
      gpu_supported: true,
      id: "whisper-large-v3-turbo",
      language_count: 99,
      languages: ["en", "zh"],
      license: "MIT",
      license_url: "https://opensource.org/licenses/MIT",
      name: "Whisper Large v3 Turbo",
      quality_rating: "high-multilingual",
      ram_estimate_bytes: 512 * 1024 * 1024,
      state: "loaded",
      vram_estimate_bytes: 1_610_612_736,
    };
    render(<SpeechModelSpecStrip model={sttModel} />);
    expect(screen.getByText("~1.5 GB VRAM")).toBeVisible();
    expect(screen.getByText("~512 MB RAM")).toBeVisible();
    expect(screen.getByText("GPU accelerated")).toBeVisible();
    expect(screen.getByText("High-accuracy multilingual")).toBeVisible();
    expect(screen.getByText("MIT")).toBeVisible();

    cleanup();

    const ttsModel: TeamHubLocalTtsModel = {
      active: true,
      disk_size_bytes: 600 * 1024 * 1024,
      engine: "qwen3-tts",
      gpu_supported: true,
      id: "qwen3-tts-0.6b-customvoice",
      language_count: 10,
      languages: ["en", "zh"],
      license: "Apache-2.0",
      license_url: "https://www.apache.org/licenses/LICENSE-2.0",
      name: "Qwen3 TTS 0.6B",
      ram_estimate_bytes: 512 * 1024 * 1024,
      sample_rate: 24_000,
      state: "loaded",
      streaming: true,
      supports_clone: true,
      voice_count: 54,
      vram_estimate_bytes: 1_073_741_824,
    };
    render(<TtsModelSpecStrip model={ttsModel} />);
    expect(screen.getByText("24 kHz")).toBeVisible();
    expect(screen.getByText("Streaming")).toBeVisible();
    expect(screen.getByText("54 voices")).toBeVisible();
    expect(screen.getByText("Voice clone")).toBeVisible();
    expect(screen.getByText("~1.0 GB VRAM")).toBeVisible();
    expect(screen.getByText("Apache-2.0")).toBeVisible();
  });

  it("renders TTS runtime telemetry and amber fallback banner inside VoiceTtsModelRow", () => {
    const ttsModel: TeamHubLocalTtsModel = {
      active: true,
      disk_size_bytes: 320 * 1024 * 1024,
      engine: "kokoro",
      gpu_supported: true,
      id: "kokoro-v1.0-int8",
      language_count: 2,
      languages: ["en", "zh"],
      license: "Apache-2.0",
      license_url: "https://www.apache.org/licenses/LICENSE-2.0",
      name: "Kokoro v1.0",
      ram_estimate_bytes: 400 * 1024 * 1024,
      sample_rate: 24_000,
      state: "loaded",
      streaming: true,
      supports_clone: false,
      voice_count: 12,
      vram_estimate_bytes: 0,
    };
    const view: TeamHubLocalTtsView = {
      available: true,
      computer: {
        computer_id: "comp-1",
        display_name: "Studio PC",
        status: "online",
      },
      models: [ttsModel],
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 1,
        effective_device: "cpu",
        engine: "kokoro",
        fallback_reason: "insufficient_vram",
        idle_remaining_seconds: 180,
        keep_loaded_seconds: 600,
        ram_used_bytes: 390 * 1024 * 1024,
        requested_device: "gpu",
        running: true,
        state: "loaded",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    };

    render(
      <MemoryRouter>
        <VoiceTtsModelRow
          canAct
          canRefresh
          computerId="comp-1"
          computerName="Studio PC"
          computerOffline={false}
          isError={false}
          isLoading={false}
          localEngineActive
          localSpeech
          models={[ttsModel]}
          onCancel={vi.fn()}
          onDownload={vi.fn()}
          onRefresh={vi.fn()}
          onRemoveRequest={vi.fn()}
          onRetryQuery={vi.fn()}
          onSelectModel={vi.fn()}
          refreshing={false}
          savingSettings={false}
          selectedModel={ttsModel}
          tenantId="tenant-northstar"
          view={view}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("GPU → CPU")).toBeVisible();
    expect(screen.getByText("390 MB RAM")).toBeVisible();
    expect(screen.getByText("1 active session")).toBeVisible();
    expect(screen.getByText("3m")).toBeVisible();
    expect(screen.getByText("24 kHz")).toBeVisible();
    expect(screen.getByText("Streaming")).toBeVisible();
    expect(screen.getByText("12 voices")).toBeVisible();
  });

  it("localizes speech quality_rating enums in zh-CN and en without leaking raw English tokens (#1310)", async () => {
    const baseModel: TeamHubLocalSpeechModel = {
      active: true,
      disk_size_bytes: 143 * 1024 * 1024,
      engine: "sherpa-onnx",
      gpu_supported: false,
      id: "stt-quality-test",
      language_count: 2,
      languages: ["zh", "en"],
      license: "Apache-2.0",
      license_url: "https://www.apache.org/licenses/LICENSE-2.0",
      name: "Test STT",
      quality_rating: "accurate" as TeamHubLocalSpeechModel["quality_rating"],
      ram_estimate_bytes: 0,
      state: "loaded",
      vram_estimate_bytes: 0,
    };

    await setLanguage("zh-CN");
    const { container, rerender } = render(
      <SpeechModelSpecStrip model={baseModel} />,
    );
    expect(container).toHaveTextContent(zhCN.voiceSettings.specCpuOnly);
    expect(container).toHaveTextContent(zhCN.voiceSettings.specQualityAccurate);
    expect(container.textContent).not.toMatch(/\baccurate\b/i);

    rerender(
      <SpeechModelSpecStrip
        model={{
          ...baseModel,
          quality_rating:
            "compact" as TeamHubLocalSpeechModel["quality_rating"],
        }}
      />,
    );
    expect(container).toHaveTextContent(zhCN.voiceSettings.specQualityCompact);
    expect(container.textContent).not.toMatch(/\bcompact\b/i);

    rerender(
      <SpeechModelSpecStrip
        model={{
          ...baseModel,
          quality_rating: "fast-cjk",
        }}
      />,
    );
    expect(container).toHaveTextContent(zhCN.voiceSettings.specQualityFastCjk);
    expect(container.textContent).not.toContain("fast-cjk");

    rerender(
      <SpeechModelSpecStrip
        model={{
          ...baseModel,
          quality_rating:
            "future-unknown-tier" as TeamHubLocalSpeechModel["quality_rating"],
        }}
      />,
    );
    expect(container.textContent).not.toContain("future-unknown-tier");
  });
});
