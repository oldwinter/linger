import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalTtsModel } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  normalizeLocalSpeechView,
  normalizeLocalTtsView,
} from "./voice-inventory-normalize";
import { VoiceRuntimeTelemetryBar } from "./voice-runtime-telemetry";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { DEFAULT_VOICE_SETTINGS } from "./voice-settings-queries";
import { ttsRuntimeErrorCopy } from "./voice-tts-copy";
import { VoiceTtsSection } from "./voice-tts-section";

const TENANT_ID = "tenant-qa";
const COMP_ID = "comp-mac-qa";
const RAW_SOCKET_DETAIL =
  "dial unix /Users/host/.lingerx/daemon.sock: connect: no such file or directory";

const LOCAL_TTS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const LOCAL_TTS_ACTION_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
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
  vi.restoreAllMocks();
});

describe("Chaos QA #3589 P1-5 & P2: VoiceTtsSection fallback_detail sanitization and telemetry NaN guard", () => {
  it("strips raw fallback_detail and non-finite idle_remaining_seconds in normalizeLocalTtsView / normalizeLocalSpeechView", () => {
    const ttsView = normalizeLocalTtsView({
      available: true,
      computer: {
        computer_id: COMP_ID,
        display_name: "Mac mini QA",
        status: "online",
      },
      models: [makeTtsModel()],
      observed_at: "2026-12-31T08:00:00Z",
      runtime: {
        active_model: "kokoro-v1.0-int8",
        active_sessions: 0,
        effective_device: "cpu",
        engine: "onnxruntime",
        fallback_detail: RAW_SOCKET_DETAIL,
        fallback_reason: "sidecar_start_failed" as never,
        idle_remaining_seconds: Number.NaN,
        keep_loaded_seconds: 900,
        ram_used_bytes: 1024,
        requested_device: "gpu",
        running: false,
        state: "error",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    expect(ttsView.runtime?.fallback_detail).toBeUndefined();
    expect(ttsView.runtime?.idle_remaining_seconds).toBeUndefined();

    const speechView = normalizeLocalSpeechView({
      available: true,
      computer: {
        computer_id: COMP_ID,
        display_name: "Mac mini QA",
        status: "online",
      },
      models: [],
      observed_at: "2026-12-31T08:00:00Z",
      runtime: {
        active_sessions: 0,
        effective_device: "cpu",
        fallback_detail: RAW_SOCKET_DETAIL,
        fallback_reason: "gpu_init_failed",
        idle_remaining_seconds: -42,
        keep_loaded_seconds: Number.NaN,
        ram_used_bytes: 0,
        requested_device: "gpu",
        running: false,
        state: "error",
        vram_used_bytes: 0,
      },
      viewer_is_owner: true,
    });

    expect(speechView.runtime?.fallback_detail).toBeUndefined();
    expect(speechView.runtime?.idle_remaining_seconds).toBeUndefined();
    expect(speechView.runtime?.keep_loaded_seconds).toBe(0);
  });

  it("maps structured TTS fallback_reason to localized copy and falls back to statusLoadFailed without leaking fallback_detail", async () => {
    expect(
      ttsRuntimeErrorCopy("sidecar_start_failed" as never, translate),
    ).toBe(translate(m.statusLoadFailed));
    expect(ttsRuntimeErrorCopy("yielded_to_stt", translate)).toBe(
      translate(m.ttsFallbackYieldedToStt),
    );
    expect(ttsRuntimeErrorCopy("gpu_init_failed", translate)).toBe(
      translate(m.fallbackGpuInitFailed),
    );

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", LOCAL_TTS_PATH, () => ({
        available: true,
        computer: {
          computer_id: COMP_ID,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [makeTtsModel()],
        observed_at: "2026-12-31T08:00:00Z",
        runtime: {
          active_model: "kokoro-v1.0-int8",
          active_sessions: 0,
          effective_device: "cpu",
          engine: "onnxruntime",
          fallback_detail: RAW_SOCKET_DETAIL,
          fallback_reason: "sidecar_start_failed",
          idle_remaining_seconds: "bad-nan",
          keep_loaded_seconds: 900,
          ram_used_bytes: 256 * 1024 * 1024,
          requested_device: "gpu",
          running: false,
          state: "error",
          vram_used_bytes: 0,
        },
        viewer_is_owner: true,
      }))
      .on("POST", LOCAL_TTS_ACTION_PATH, () =>
        Response.json({ ok: true }, { status: 202 }),
      );

    const queryClient = createQueryClient();
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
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
      expect(container.textContent ?? "").toContain(
        translate(m.statusLoadFailed),
      );
    });
    const text = container.textContent ?? "";
    expect(text).not.toContain("daemon.sock");
    expect(text).not.toContain("/Users/host");
    expect(text).not.toContain("dial unix");
    expect(text).not.toContain("NaNh");
    expect(text).not.toContain("NaNm");
  });

  it("guards VoiceRuntimeTelemetryBar against non-finite and negative idle_remaining_seconds", () => {
    const { container } = render(
      <>
        <VoiceRuntimeTelemetryBar
          runtime={{
            active_sessions: 0,
            effective_device: "cpu",
            engine: "onnxruntime",
            idle_remaining_seconds: Number.NaN,
            keep_loaded_seconds: 900,
            ram_used_bytes: 256 * 1024 * 1024,
            requested_device: "gpu",
            running: true,
            state: "loaded",
            vram_used_bytes: 0,
          }}
        />
        <VoiceRuntimeTelemetryBar
          runtime={{
            active_sessions: 0,
            effective_device: "cpu",
            engine: "onnxruntime",
            idle_remaining_seconds: -120,
            keep_loaded_seconds: 900,
            ram_used_bytes: 256 * 1024 * 1024,
            requested_device: "gpu",
            running: true,
            state: "loaded",
            vram_used_bytes: 0,
          }}
        />
        <VoiceRuntimeTelemetryBar
          runtime={
            {
              active_sessions: 0,
              effective_device: "cpu",
              engine: "onnxruntime",
              idle_remaining_seconds: "bad-nan",
              keep_loaded_seconds: Number.NaN,
              ram_used_bytes: 256 * 1024 * 1024,
              requested_device: "gpu",
              running: true,
              state: "loaded",
              vram_used_bytes: 0,
            } as never
          }
        />
      </>,
    );
    const text = container.textContent ?? "";
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("NaNh");
    expect(text).not.toContain("NaNm");
  });
});
