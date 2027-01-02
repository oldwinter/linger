import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalTtsModel,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, translate } from "@/i18n/language";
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
import { VoiceTtsSection } from "./voice-tts-section";

const TENANT_ID = "tenant-qa";
const COMP_ID = "comp-mac-qa";
const LOCAL_SPEECH_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const LOCAL_SPEECH_ACTIONS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";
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
    languages: ["en", "zh"],
    license: "Apache-2.0",
    license_url: "https://example.invalid/license",
    name: "SenseVoice Small",
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 512 * 1024 * 1024,
    state: "idle",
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
    license_url: "https://example.invalid/license",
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

describe("Chaos QA #3755 P1-1: Voice ANSI, URL userinfo, and Python traceback sanitization", () => {
  it("strips ANSI escapes and blocks ANSI-wrapped paths, userless/single-token URL credentials, and Python tracebacks", () => {
    const unsafeSamples = [
      "\u001b[31m/Users/qa_host/Library/Application Support/LingerX/tts-sidecar\u001b[0m",
      "\u001b[31m/tmp/linger-daemon/ipc\u001b[0m",
      "\u001b]8;;file:///etc/passwd\u0007/Users/qa_host/.lingerx/secret.key\u001b]8;;\u001b\\",
      "\ufffd31m/Users/qa_host/secret\ufffdm",
      "\ufffd31m/etc/passwd",
      "\u009b31m/Users/qa_host/secret\u009bm",
      "https://:sk_live_qa_synthetic_999@api.example.invalid/v1 rejected",
      "postgres://:qa_synthetic_pass@db.example.invalid:5432/prod failed",
      "https://tok_secret@host.example.invalid/path failed",
      'Traceback (most recent call last): File "loader.py", line 42, in load',
      "at <anonymous> (eval)",
    ];
    for (const sample of unsafeSamples) {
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

    const speechView = normalizeLocalSpeechView({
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
            message:
              "\u001b[31m/Users/qa_host/Library/Application Support/LingerX/tts-sidecar\u001b[0m",
          },
          state: "failed",
        }),
      ],
      observed_at: "2027-01-02T03:00:00Z",
      viewer_is_owner: true,
    });
    expect(speechView.models[0]?.error?.message).toBe("");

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
            message:
              'Traceback (most recent call last): File "loader.py", line 42, in load',
          },
          state: "failed",
        }),
      ],
      observed_at: "2027-01-02T03:00:00Z",
      viewer_is_owner: true,
    });
    expect(ttsView.models[0]?.error?.message).toBe("");
  });
});

describe("Chaos QA #3755 P1-5: Synchronous useScopedActionLock on handleRetryLoad, ASR Refresh, and TTS Refresh", () => {
  it("deduplicates same-tick triple clicks on handleRetryLoad to strictly 1 POST and recovers after settlement", async () => {
    let resolveFirst: (() => void) | undefined;
    let postCount = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => ({
        ...DEFAULT_VOICE_SETTINGS,
        local_computer_id: COMP_ID,
        local_model_id: "sensevoice-small",
        speech_provider: "local",
      }))
      .on("GET", LOCAL_SPEECH_PATH, () => ({
        available: true,
        computer: {
          computer_id: COMP_ID,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [makeSpeechModel({ state: "idle" })],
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
          state: "error",
          vram_used_bytes: 0,
        },
        viewer_is_owner: true,
      }))
      .on("POST", LOCAL_SPEECH_ACTIONS_PATH, async () => {
        postCount += 1;
        if (postCount === 1) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
          return Response.json(
            {
              error: {
                code: "LOCAL_SPEECH_ACTION_FAILED",
                message: "Retry failed",
              },
            },
            { status: 502 },
          );
        }
        return {
          action: "load",
          computer_id: COMP_ID,
          model_id: "sensevoice-small",
        };
      });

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
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        container.querySelector("[data-speech-runtime-error]"),
      ).not.toBeNull();
    });
    const retryBtn = container.querySelector(
      "[data-speech-runtime-error] button",
    ) as HTMLButtonElement;
    // Same-frame triple click before React re-renders pending state.
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(postCount).toBe(1);
    });
    resolveFirst?.();
    await waitFor(() => {
      expect(retryBtn.disabled).toBe(false);
    });
    // Lock released after settlement: a fresh click sends request #2.
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(postCount).toBe(2);
    });
  });

  it("deduplicates same-tick double clicks on unavailable ASR Refresh and TTS Refresh to strictly 1 POST each", async () => {
    let asrRefreshCount = 0;
    let ttsRefreshCount = 0;
    let resolveAsr: (() => void) | undefined;
    let resolveTts: (() => void) | undefined;

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => ({
        ...DEFAULT_VOICE_SETTINGS,
        local_computer_id: COMP_ID,
        speech_provider: "local",
        tts_engine: "local",
      }))
      .on("GET", LOCAL_SPEECH_PATH, () => ({
        available: false,
        computer: {
          computer_id: COMP_ID,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [],
        observed_at: "2027-01-02T03:00:00Z",
        reason: { code: "TOOL_FAILED" },
        viewer_is_owner: true,
      }))
      .on("POST", LOCAL_SPEECH_PATH, async () => {
        asrRefreshCount += 1;
        if (asrRefreshCount === 1) {
          await new Promise<void>((resolve) => {
            resolveAsr = resolve;
          });
        }
        return { action: "refresh", computer_id: COMP_ID };
      })
      .on("GET", LOCAL_TTS_PATH, () => ({
        available: false,
        computer: {
          computer_id: COMP_ID,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [],
        observed_at: "2027-01-02T03:00:00Z",
        reason: { code: "TOOL_FAILED" },
        viewer_is_owner: true,
      }))
      .on("POST", LOCAL_TTS_PATH, async () => {
        ttsRefreshCount += 1;
        if (ttsRefreshCount === 1) {
          await new Promise<void>((resolve) => {
            resolveTts = resolve;
          });
        }
        return { action: "refresh", computer_id: COMP_ID };
      });

    const queryClient = createQueryClient();
    render(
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
              }}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    let refreshButtons: HTMLElement[] = [];
    await waitFor(() => {
      refreshButtons = screen.getAllByRole("button", { name: /Refresh/i });
      expect(refreshButtons.length).toBe(2);
    });

    // Same-tick double click on ASR Refresh and TTS Refresh.
    fireEvent.click(refreshButtons[0]!);
    fireEvent.click(refreshButtons[0]!);
    fireEvent.click(refreshButtons[1]!);
    fireEvent.click(refreshButtons[1]!);

    await waitFor(() => {
      expect(asrRefreshCount).toBe(1);
      expect(ttsRefreshCount).toBe(1);
    });

    resolveAsr?.();
    resolveTts?.();

    // After settlement, locks release and subsequent clicks send request #2.
    await waitFor(() => {
      expect((refreshButtons[0] as HTMLButtonElement).disabled).toBe(false);
      expect((refreshButtons[1] as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(refreshButtons[0]!);
    fireEvent.click(refreshButtons[1]!);
    await waitFor(() => {
      expect(asrRefreshCount).toBe(2);
      expect(ttsRefreshCount).toBe(2);
    });
  });
});
