import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalTtsModel,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  formatSafeUiError,
  hasUnsafeErrorDetail,
} from "@/lib/safe-error-detail";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  normalizeLocalSpeechView,
  normalizeLocalTtsView,
  sanitizeVoiceErrorMessage,
} from "./voice-inventory-normalize";
import { VoiceLocalModelsSection } from "./voice-local-models-section";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { DEFAULT_VOICE_SETTINGS } from "./voice-settings-queries";
import { speechModelErrorCopy } from "./voice-speech-copy";
import { ttsModelErrorCopy } from "./voice-tts-copy";
import { VoiceTtsModelRow } from "./voice-tts-model-row";
import { VoiceTtsSection } from "./voice-tts-section";

const TENANT_ID = "tenant-qa";
const COMP_ID = "comp-mac-qa";
const RAW_SOCKET_ERROR =
  "dial unix /Users/host/.lingerx/tts-sidecar.sock: connect: no such file or directory";
const LOCAL_SPEECH_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const LOCAL_TTS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const VOICE_SETTINGS_PATH = "/v0/tenants/{tenantId}/voice-settings";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function makeSpeechModel(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: true,
    disk_size_bytes: 240 * 1024 * 1024,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "sensevoice-small",
    language_count: 5,
    languages: ["zh", "en", "ja", "ko", "yue"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name: "SenseVoice Small",
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 512 * 1024 * 1024,
    state: "failed",
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function makeTtsModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: true,
    default_voice: "af_heart",
    disk_size_bytes: 135_251_465,
    engine: "onnxruntime",
    gpu_supported: false,
    id: "kokoro-v1.0-int8",
    language_count: 2,
    languages: ["en", "zh"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name: "Kokoro v1.0 INT8",
    opt_in_only: false,
    ram_estimate_bytes: 1_342_177_280,
    sample_rate: 24_000,
    state: "idle",
    streaming: true,
    supports_clone: false,
    voice_count: 1,
    voices: [
      { gender: "female", id: "af_heart", language: "en", name: "Heart" },
    ],
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Chaos QA #3673 P1-1: Voice model.error.message sanitization and fallback copy", () => {
  it("rejects Unix sockets, host paths, Windows pipes, and syscall tails while preserving benign errors", () => {
    const coreUnsafeSamples = [
      RAW_SOCKET_ERROR,
      "dial unix /tmp/linger-daemon.sock: connect: ECONNREFUSED",
      "open /home/alice/.cache/model.bin: ENOENT",
      "stat /var/run/linger.sock: permission denied",
      "read /private/tmp/sidecar.sock: broken pipe",
      "Failed to connect \\\\.\\pipe\\linger-voice-sidecar",
      "Failed at loadModel (/srv/voice/runtime.js:42:9)",
    ];
    for (const sample of coreUnsafeSamples) {
      expect(hasUnsafeErrorDetail(sample), sample).toBe(true);
      expect(formatSafeUiError({ message: sample }, ""), sample).toBe("");
      expect(sanitizeVoiceErrorMessage(sample), sample).toBe("");
    }

    const syscallTailSamples = [
      "connect: no such file or directory",
      "connect: connection refused",
      "listen: address already in use",
      "read: connection reset by peer",
    ];
    for (const sample of syscallTailSamples) {
      expect(sanitizeVoiceErrorMessage(sample), sample).toBe("");
      expect(
        speechModelErrorCopy(
          { code: "ENGINE_START_FAILED", message: sample },
          translate,
        ),
        sample,
      ).toBe(translate(m.unavailableToolFailed));
      expect(
        ttsModelErrorCopy({ code: "LOAD_FAILED", message: sample }, translate),
        sample,
      ).toBe(translate(m.ttsUnavailableToolFailed));
    }

    const safeSamples = [
      "ONNX runtime DLL failed to initialize",
      "network unreachable",
      "port 18100 in use",
      "sensevoice-small worker crashed 2 times in a row with exit status 3221225477",
    ];
    for (const sample of safeSamples) {
      expect(hasUnsafeErrorDetail(sample), sample).toBe(false);
      expect(formatSafeUiError({ message: sample }, ""), sample).toBe(sample);
      expect(sanitizeVoiceErrorMessage(sample), sample).toBe(sample);
    }
  });

  it("sanitizes unsafe model.error.message in normalizeLocalSpeechView and normalizeLocalTtsView while keeping benign text", () => {
    const speechView = normalizeLocalSpeechView({
      available: true,
      computer: {
        computer_id: COMP_ID,
        display_name: "Mac mini QA",
        status: "online",
      },
      models: [
        makeSpeechModel({
          error: { code: "ENGINE_START_FAILED", message: RAW_SOCKET_ERROR },
        }),
        makeSpeechModel({
          error: { code: "DOWNLOAD_FAILED", message: "network unreachable" },
          id: "whisper-large-v3-turbo",
          name: "Whisper Large v3 Turbo",
        }),
      ],
      observed_at: "2027-01-02T03:00:00Z",
      viewer_is_owner: true,
    });

    expect(speechView.models[0]?.error).toEqual({
      code: "ENGINE_START_FAILED",
      message: "",
    });
    expect(speechView.models[1]?.error).toEqual({
      code: "DOWNLOAD_FAILED",
      message: "network unreachable",
    });

    const ttsView = normalizeLocalTtsView({
      available: true,
      computer: {
        computer_id: COMP_ID,
        display_name: "Mac mini QA",
        status: "online",
      },
      models: [
        makeTtsModel({
          error: {
            code: "LOAD_FAILED",
            message: "\\\\.\\pipe\\linger-tts-sidecar: connect: ECONNREFUSED",
          },
        }),
        makeTtsModel({
          error: {
            code: "LOAD_FAILED",
            message: "ONNX runtime DLL failed to initialize",
          },
          id: "moss-tts-nano-100m",
          name: "MOSS TTS Nano",
        }),
      ],
      observed_at: "2027-01-02T03:00:00Z",
      viewer_is_owner: true,
    });

    expect(ttsView.models[0]?.error).toEqual({
      code: "LOAD_FAILED",
      message: "",
    });
    expect(ttsView.models[1]?.error).toEqual({
      code: "LOAD_FAILED",
      message: "ONNX runtime DLL failed to initialize",
    });
  });

  it("maps unsafe or empty voice model errors by error.code in EN and ZH without leaking raw paths", async () => {
    expect(
      speechModelErrorCopy(
        { code: "ENGINE_START_FAILED", message: RAW_SOCKET_ERROR },
        translate,
      ),
    ).toBe(translate(m.unavailableToolFailed));
    expect(
      speechModelErrorCopy(
        { code: "DISK_INSUFFICIENT", message: "" },
        translate,
      ),
    ).toBe(translate(m.errorDiskInsufficient));
    expect(
      speechModelErrorCopy(
        { code: "UNKNOWN_FUTURE_CODE", message: RAW_SOCKET_ERROR },
        translate,
      ),
    ).toBe(translate(m.errorActionFailed));

    expect(
      ttsModelErrorCopy(
        { code: "LOAD_FAILED", message: RAW_SOCKET_ERROR },
        translate,
      ),
    ).toBe(translate(m.ttsUnavailableToolFailed));
    expect(
      ttsModelErrorCopy(
        { code: "MEMORY_INSUFFICIENT", message: "" },
        translate,
      ),
    ).toBe(translate(m.errorMemoryInsufficient));
    expect(
      ttsModelErrorCopy(
        { code: "UNKNOWN_FUTURE_CODE", message: RAW_SOCKET_ERROR },
        translate,
      ),
    ).toBe(translate(m.ttsErrorActionFailed));

    await setLanguage("zh-CN");
    expect(
      speechModelErrorCopy(
        { code: "ENGINE_START_FAILED", message: RAW_SOCKET_ERROR },
        translate,
      ),
    ).toBe(zhCN.voiceSettings.unavailableToolFailed);
    expect(
      ttsModelErrorCopy(
        { code: "LOAD_FAILED", message: RAW_SOCKET_ERROR },
        translate,
      ),
    ).toBe(zhCN.voiceSettings.ttsUnavailableToolFailed);
  });

  it("renders safe localized copy in both VoiceLocalModelsSection (ASR) and VoiceTtsSection (TTS) with zero socket leaks", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => ({
        ...DEFAULT_VOICE_SETTINGS,
        local_computer_id: COMP_ID,
        speech_model_id: "sensevoice-small",
        speech_provider: "local",
        tts_engine: "local",
        tts_model_id: "kokoro-v1.0-int8",
      }))
      .on("GET", LOCAL_SPEECH_PATH, () => ({
        available: true,
        computer: {
          computer_id: COMP_ID,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [
          makeSpeechModel({
            error: {
              code: "ENGINE_START_FAILED",
              message: RAW_SOCKET_ERROR,
            },
            state: "failed",
          }),
        ],
        observed_at: "2027-01-02T03:00:00Z",
        runtime: {
          active_model: "sensevoice-small",
          active_sessions: 0,
          effective_device: "cpu",
          engine: "sherpa-onnx",
          keep_loaded_seconds: 900,
          ram_used_bytes: 0,
          requested_device: "cpu",
          running: false,
          state: "stopped",
          vram_used_bytes: 0,
        },
        viewer_is_owner: true,
      }))
      .on("GET", LOCAL_TTS_PATH, () => ({
        available: true,
        computer: {
          computer_id: COMP_ID,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [
          makeTtsModel({
            error: {
              code: "LOAD_FAILED",
              message: RAW_SOCKET_ERROR,
            },
            state: "idle",
          }),
        ],
        observed_at: "2027-01-02T03:00:00Z",
        runtime: {
          active_model: "kokoro-v1.0-int8",
          active_sessions: 0,
          effective_device: "cpu",
          engine: "onnxruntime",
          keep_loaded_seconds: 600,
          ram_used_bytes: 0,
          requested_device: "cpu",
          running: false,
          state: "stopped",
          vram_used_bytes: 0,
        },
        viewer_is_owner: true,
      }));

    const queryClient = createQueryClient();
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceLocalModelsSection
              computerId={COMP_ID}
              computerName="Mac mini QA"
              computerOffline={false}
              localInUse
              tenantId={TENANT_ID}
            />
            <VoiceTtsSection
              computerId={COMP_ID}
              computerName="Mac mini QA"
              computerOffline={false}
              localInUse
              onUpdateSettings={vi.fn()}
              savingSettings={false}
              settings={{
                ...DEFAULT_VOICE_SETTINGS,
                local_computer_id: COMP_ID,
                tts_engine: "local",
                tts_model_id: "kokoro-v1.0-int8",
              }}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const text = container.textContent ?? "";
      expect(text).toContain(translate(m.unavailableToolFailed));
      expect(text).toContain(translate(m.ttsUnavailableToolFailed));
    });
    const text = container.textContent ?? "";
    expect(text).not.toContain("dial unix");
    expect(text).not.toContain(".sock");
    expect(text).not.toContain("/Users/host");
    expect(text).not.toContain("no such file or directory");
  });

  it("handles missing view.computer safely in VoiceTtsModelRow without throwing", () => {
    const { container } = render(
      <MemoryRouter>
        <VoiceTtsModelRow
          canAct={false}
          canRefresh={false}
          computerId={COMP_ID}
          computerOffline
          isError={false}
          isLoading={false}
          localEngineActive
          localSpeech
          models={[]}
          onCancel={vi.fn()}
          onDownload={vi.fn()}
          onRefresh={vi.fn()}
          onRemoveRequest={vi.fn()}
          onRetryQuery={vi.fn()}
          onSelectModel={vi.fn()}
          refreshing={false}
          savingSettings={false}
          tenantId={TENANT_ID}
          view={{ available: false, models: [] } as never}
        />
      </MemoryRouter>,
    );

    expect(container.querySelector("[data-tts-model-row]")).not.toBeNull();
    expect(container.textContent ?? "").toContain(translate(m.tabLocal));
  });
});
