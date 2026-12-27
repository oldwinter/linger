import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhVoiceShard from "@/i18n/locales/lingerx/local-models-voice-engines.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { VoiceModelsUnifiedSection } from "./multi-angle-sections";
import { localModelsVoiceEnginesMessages } from "./voice-engines.messages";
import {
  isHostAppleSilicon,
  isPhase3VoiceModelSupportedOnHost,
} from "./voice-models-enhanced";

const tenantId = "tenant-northstar";
const computerId = "computer-jenny-mac";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function makeComputer(os: string, arch: string) {
  return {
    computer_id: computerId,
    display_name: os === "darwin" ? "MacBook Pro M4" : "Windows Workstation",
    status: "online" as const,
    last_seen_at: "2026-12-21T00:00:00Z",
    host: {
      os,
      arch,
      cpu_cores: 12,
      ram_total_bytes: 24 * 1024 ** 3,
      unified_memory: os === "darwin" && arch === "arm64",
    },
  };
}

describe("Phase 3 Voice Engines UI", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it("renders FunASR Nano and Qwen3-ASR 1.7B (8-bit) with engine badges, repos, and cross-platform guidance", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        actor_id: runtime.seed.identity.actors[0]!.id,
        active_speech_provider: "local",
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: true,
        openai_key: { source: "none" },
        soniox_key: { source: "none" },
        xai_key: { source: "none" },
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: makeComputer("windows", "amd64"),
          observed_at: "2026-12-21T00:00:00Z",
          viewer_is_owner: true,
          models: [
            {
              id: "lx-funasr-nano-int8",
              name: "FunASR Nano",
              engine: "sherpa-onnx",
              languages: ["zh", "en"],
              language_count: 2,
              quality_rating: "fast-cjk",
              license: "Apache-2.0",
              license_url:
                "https://huggingface.co/csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
              disk_size_bytes: 1_009_700_000,
              vram_estimate_bytes: 0,
              ram_estimate_bytes: 1_288_490_188,
              gpu_supported: true,
              state: "idle",
              active: true,
            },
            {
              id: "lx-qwen3-asr-1.7b-8bit",
              name: "Qwen3-ASR 1.7B (8-bit)",
              engine: "mlx-audio",
              languages: ["zh", "en", "ja", "ko"],
              language_count: 30,
              quality_rating: "high-multilingual",
              license: "Apache-2.0",
              license_url: "https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf",
              disk_size_bytes: 2_467_900_000,
              vram_estimate_bytes: 3_400_000_000,
              ram_estimate_bytes: 3_400_000_000,
              gpu_supported: true,
              state: "absent",
              active: false,
            },
          ],
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
        () => Response.json({ accepted: true }, { status: 202 }),
      );

    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName="Windows Workstation"
              computerOffline={false}
              mode="asr"
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("FunASR Nano")).toBeVisible();
    expect(screen.getByText("Qwen3-ASR 1.7B (8-bit)")).toBeVisible();
    expect(screen.getByText("Sherpa-ONNX")).toBeVisible();
    expect(screen.getByText("MLX Audio 8-bit")).toBeVisible();
    expect(
      screen.getByText(
        "Source: csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
      ),
    ).toBeVisible();
    expect(screen.getByText("Source: Qwen/Qwen3-ASR-1.7B-hf")).toBeVisible();

    // Honest cross-platform warning on Windows + Download disabled for MLX ASR
    expect(
      screen.getByText(
        "Requires Apple Silicon Mac (M-series). Use FunASR Nano on this computer.",
      ),
    ).toBeVisible();
    const qwenDownload = screen.getByRole("button", {
      name: "Download Qwen3-ASR 1.7B (8-bit)",
    });
    expect(qwenDownload).toBeDisabled();
  });

  it("renders Kokoro v1.1 and Qwen3-TTS CustomVoice with voice selector and bilingual preview", async () => {
    const synthCalls: Array<{
      input?: string;
      model_id?: string;
      voice?: string;
    }> = [];
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        actor_id: runtime.seed.identity.actors[0]!.id,
        active_speech_provider: "local",
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: true,
        openai_key: { source: "none" },
        soniox_key: { source: "none" },
        xai_key: { source: "none" },
      }))
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "lx-funasr-nano-int8",
        silence_timeout_seconds: 0,
        speech_provider: "local",
        tts_auto_read_reply: false,
        tts_coexist_policy: "yield_to_llm",
        tts_engine: "local",
        tts_model_id: "lx-kokoro-v1.1-multi",
        tts_show_read_button: true,
        tts_speed: 1,
        tts_voice: "lx_kokoro_zf_001",
        tts_volume: 100,
        use_gpu: true,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => ({
          available: true,
          computer: makeComputer("darwin", "arm64"),
          observed_at: "2026-12-21T00:00:00Z",
          viewer_is_owner: true,
          models: [
            {
              id: "lx-kokoro-v1.1-multi",
              name: "Kokoro v1.1 (ZH/EN)",
              engine: "sherpa-onnx",
              languages: ["zh", "en"],
              language_count: 2,
              license: "Apache-2.0",
              license_url:
                "https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_1",
              disk_size_bytes: 426_600_000,
              vram_estimate_bytes: 0,
              ram_estimate_bytes: 805_306_368,
              gpu_supported: true,
              streaming: true,
              sample_rate: 24000,
              default_voice: "lx_kokoro_zf_001",
              voice_count: 2,
              voices: [
                {
                  id: "lx_kokoro_zf_001",
                  name: "Xiaomei (ZH/EN Female)",
                  language: "zh",
                  gender: "female",
                },
                {
                  id: "lx_kokoro_af_maple",
                  name: "Maple (US Female)",
                  language: "en",
                  gender: "female",
                },
              ],
              state: "loaded",
              active: true,
            },
            {
              id: "lx-qwen3-tts-0.6b-customvoice",
              name: "Qwen3-TTS CustomVoice (8-bit)",
              engine: "mlx-audio",
              languages: ["zh", "en", "ja", "ko"],
              language_count: 10,
              license: "Apache-2.0",
              license_url:
                "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
              disk_size_bytes: 1_973_600_000,
              vram_estimate_bytes: 2_800_000_000,
              ram_estimate_bytes: 2_800_000_000,
              gpu_supported: true,
              streaming: true,
              sample_rate: 24000,
              default_voice: "vivian",
              voice_count: 2,
              voices: [
                {
                  id: "vivian",
                  name: "Vivian",
                  language: "zh",
                  gender: "female",
                },
                { id: "ryan", name: "Ryan", language: "en", gender: "male" },
              ],
              state: "idle",
              active: false,
            },
          ],
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize",
        ({ body }) => {
          synthCalls.push(
            body as { input?: string; model_id?: string; voice?: string },
          );
          return {
            audio_wav_base64: "UklGRg==",
            content_type: "audio/wav",
            duration_seconds: 0.5,
            effective_device: "metal",
            model: "lx-kokoro-v1.1-multi",
            requested_device: "gpu",
            sample_rate: 24000,
            voice: "lx_kokoro_zf_001",
          };
        },
      );

    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName="MacBook Pro M4"
              computerOffline={false}
              mode="tts"
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByText("Kokoro v1.1 (ZH/EN Bilingual)"),
    ).toBeVisible();
    expect(screen.getByText("Qwen3-TTS CustomVoice (8-bit)")).toBeVisible();
    expect(
      screen.getByText("Source: csukuangfj/kokoro-multi-lang-v1_1"),
    ).toBeVisible();
    expect(
      screen.getByText("Source: Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"),
    ).toBeVisible();

    const previewButton = screen.getByRole("button", {
      name: "Preview ZH/EN",
    });
    expect(previewButton).toBeEnabled();
    fireEvent.click(previewButton);

    await waitFor(() => {
      expect(synthCalls.length).toBe(1);
    });
    expect(synthCalls[0]?.model_id).toBe("lx-kokoro-v1.1-multi");
    expect(synthCalls[0]?.voice).toBe("lx_kokoro_zf_001");
    expect(synthCalls[0]?.input).toContain("LingerX");
    expect(synthCalls[0]?.input).toContain("\u4f60\u597d");
  });

  it("does not optimistically assume Apple Silicon when host platform is unknown", () => {
    expect(isHostAppleSilicon(undefined)).toBe(false);
    expect(isHostAppleSilicon({})).toBe(false);
    expect(isHostAppleSilicon({ os: "darwin", arch: "" })).toBe(false);
    expect(isHostAppleSilicon({ os: "darwin", arch: "arm64" })).toBe(true);
    expect(
      isPhase3VoiceModelSupportedOnHost("lx-qwen3-asr-1.7b-8bit", undefined),
    ).toBe(false);
    expect(
      isPhase3VoiceModelSupportedOnHost("lx-funasr-nano-int8", undefined),
    ).toBe(true);
  });

  it("keeps zh-CN voice engines shard in exact parity with EN messages", async () => {
    await setLanguage("zh-CN");
    const enKeys = Object.keys(localModelsVoiceEnginesMessages).sort();
    const zhKeys = Object.keys(zhVoiceShard.localModelsVoiceEngines).sort();
    expect(zhKeys).toEqual(enKeys);
  });

  it("disables Retry (failed) and Select (idle) for Apple-Silicon-only MLX ASR & TTS models on Windows x64", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        actor_id: runtime.seed.identity.actors[0]!.id,
        active_speech_provider: "local",
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: true,
        openai_key: { source: "none" },
        soniox_key: { source: "none" },
        xai_key: { source: "none" },
      }))
      .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
        keep_loaded_seconds: 900,
        language: "auto",
        local_computer_id: computerId,
        local_model_id: "lx-funasr-nano-int8",
        silence_timeout_seconds: 0,
        speech_provider: "local",
        tts_auto_read_reply: false,
        tts_coexist_policy: "yield_to_llm",
        tts_engine: "local",
        tts_model_id: "lx-kokoro-v1.1-multi",
        tts_show_read_button: true,
        tts_speed: 1,
        tts_voice: "lx_kokoro_zf_001",
        tts_volume: 100,
        use_gpu: true,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: makeComputer("windows", "amd64"),
          observed_at: "2026-12-21T00:00:00Z",
          viewer_is_owner: true,
          models: [
            {
              id: "lx-qwen3-asr-1.7b-8bit",
              name: "Qwen3-ASR 1.7B (8-bit)",
              engine: "mlx-audio",
              languages: ["zh", "en"],
              language_count: 30,
              quality_rating: "high-multilingual",
              license: "Apache-2.0",
              disk_size_bytes: 2_467_900_000,
              vram_estimate_bytes: 3_400_000_000,
              ram_estimate_bytes: 3_400_000_000,
              gpu_supported: true,
              state: "failed",
              active: false,
              error: { code: "PLATFORM_UNSUPPORTED", message: "macOS only" },
            },
          ],
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => ({
          available: true,
          computer: makeComputer("windows", "amd64"),
          observed_at: "2026-12-21T00:00:00Z",
          viewer_is_owner: true,
          models: [
            {
              id: "lx-qwen3-tts-0.6b-customvoice",
              name: "Qwen3-TTS CustomVoice (8-bit)",
              engine: "mlx-audio",
              languages: ["zh", "en"],
              language_count: 10,
              license: "Apache-2.0",
              disk_size_bytes: 1_973_600_000,
              vram_estimate_bytes: 2_800_000_000,
              ram_estimate_bytes: 2_800_000_000,
              gpu_supported: true,
              streaming: true,
              sample_rate: 24000,
              default_voice: "vivian",
              voice_count: 1,
              voices: [
                {
                  id: "vivian",
                  name: "Vivian",
                  language: "zh",
                  gender: "female",
                },
              ],
              state: "failed",
              active: false,
              error: { code: "PLATFORM_UNSUPPORTED", message: "macOS only" },
            },
          ],
        }),
      );

    // 1. Failed state on Windows x64: Retry disabled for both ASR and TTS MLX models.
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName="Windows Workstation"
              computerOffline={false}
              mode="asr"
              tenantId={tenantId}
            />
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName="Windows Workstation"
              computerOffline={false}
              mode="tts"
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("button", {
        name: "Retry Qwen3-ASR 1.7B (8-bit)",
      }),
    ).toBeDisabled();
    expect(
      await screen.findByRole("button", {
        name: "Retry Qwen3-TTS CustomVoice (8-bit)",
      }),
    ).toBeDisabled();

    view.unmount();

    // 2. Idle state on Windows x64: Select radio disabled for both ASR and TTS MLX models.
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: makeComputer("windows", "amd64"),
          observed_at: "2026-12-21T00:00:00Z",
          viewer_is_owner: true,
          models: [
            {
              id: "lx-qwen3-asr-1.7b-8bit",
              name: "Qwen3-ASR 1.7B (8-bit)",
              engine: "mlx-audio",
              languages: ["zh", "en"],
              language_count: 30,
              quality_rating: "high-multilingual",
              license: "Apache-2.0",
              disk_size_bytes: 2_467_900_000,
              vram_estimate_bytes: 3_400_000_000,
              ram_estimate_bytes: 3_400_000_000,
              gpu_supported: true,
              state: "idle",
              active: false,
            },
          ],
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => ({
          available: true,
          computer: makeComputer("windows", "amd64"),
          observed_at: "2026-12-21T00:00:00Z",
          viewer_is_owner: true,
          models: [
            {
              id: "lx-qwen3-tts-0.6b-customvoice",
              name: "Qwen3-TTS CustomVoice (8-bit)",
              engine: "mlx-audio",
              languages: ["zh", "en"],
              language_count: 10,
              license: "Apache-2.0",
              disk_size_bytes: 1_973_600_000,
              vram_estimate_bytes: 2_800_000_000,
              ram_estimate_bytes: 2_800_000_000,
              gpu_supported: true,
              streaming: true,
              sample_rate: 24000,
              default_voice: "vivian",
              voice_count: 1,
              voices: [
                {
                  id: "vivian",
                  name: "Vivian",
                  language: "zh",
                  gender: "female",
                },
              ],
              state: "idle",
              active: false,
            },
          ],
        }),
      );

    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName="Windows Workstation"
              computerOffline={false}
              mode="asr"
              tenantId={tenantId}
            />
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName="Windows Workstation"
              computerOffline={false}
              mode="tts"
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("radio", { name: "Qwen3-ASR 1.7B (8-bit)" }),
    ).toBeDisabled();
    expect(
      await screen.findByRole("radio", {
        name: "Qwen3-TTS CustomVoice (8-bit)",
      }),
    ).toBeDisabled();
  });
});
