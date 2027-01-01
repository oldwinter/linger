import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubLocalTtsVoice,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { setVoiceModelDownloadPollMsForTest } from "./use-voice-model-action-state";
import { VoiceLocalModelsSection } from "./voice-local-models-section";
import {
  SpeechModelSpecStrip,
  speechQualityRatingLabel,
  TtsModelSpecStrip,
  VoiceFallbackBanner,
  VoiceRuntimeTelemetryBar,
} from "./voice-runtime-telemetry";
import { DEFAULT_VOICE_SETTINGS } from "./voice-settings-queries";
import {
  formatTtsVoiceLabel,
  resolvePlayableSystemVoice,
  selectDefaultSystemVoice,
  sortLocalTtsVoices,
  type SystemVoiceDescriptor,
} from "./voice-tts-copy";
import { VoiceTtsSection } from "./voice-tts-section";

const TENANT_A = "tenant-qa";
const TENANT_B = "tenant-qa-b";
const COMP_A = "comp-mac-qa";
const COMP_B = "comp-mac-qa-2";
const MiB = 1024 ** 2;

const VOICE_SETTINGS_PATH = "/v0/tenants/{tenantId}/voice-settings";
const VOICE_POLICY_PATH = "/v0/tenants/{tenantId}/voice-media-policy";
const LOCAL_SPEECH_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const LOCAL_SPEECH_ACTION_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";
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

class TestErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly error: Error | null }
> {
  override state: { readonly error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      return (
        <div data-test-error-boundary="">
          {this.state.error.name}: {this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

function makeAsrModel(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: false,
    commercial_notice: null,
    disk_size_bytes: 248_512_512,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "sensevoice-small",
    language_count: 2,
    languages: ["en", "zh"],
    license: "MIT",
    license_url: "https://example.com/license",
    name: "SenseVoice Small (INT8)",
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 629_145_600,
    state: "idle",
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function makeTtsModel(
  overrides: Partial<TeamHubLocalTtsModel> = {},
): TeamHubLocalTtsModel {
  return {
    active: false,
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
    voice_count: 2,
    voices: [
      { gender: "female", id: "af_heart", language: "en", name: "Heart" },
      { gender: "female", id: "zf_xiaoxiao", language: "zh", name: "Xiaoxiao" },
    ],
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

afterEach(() => {
  setVoiceModelDownloadPollMsForTest(null);
  cleanup();
  vi.restoreAllMocks();
});

describe("Chaos QA #3554: VoiceSettings P1-5 malformed object guards & P1-7 write locks", () => {
  describe("P1-5: VoiceSettings survives object-typed local-tts and local-speech string fields and null array items", () => {
    it("guards voice-tts-copy and voice-runtime-telemetry helpers against object/null string fields", () => {
      const badVoice = {
        id: "v-bad",
        language: { bad: 1 },
        name: { bad: 1 },
      } as unknown as TeamHubLocalTtsVoice;
      const validVoice: TeamHubLocalTtsVoice = {
        gender: "female",
        id: "af_heart",
        language: "en-US",
        name: "Heart",
      };

      expect(formatTtsVoiceLabel(badVoice)).toBe("v-bad");
      const sorted = sortLocalTtsVoices([
        null as unknown as TeamHubLocalTtsVoice,
        badVoice,
        validVoice,
      ]);
      expect(sorted.map((v) => v.id)).toEqual(["af_heart", "v-bad"]);

      const badOsVoices = [
        null,
        { lang: { bad: 1 }, name: { bad: 1 }, voiceURI: { bad: 1 } },
        {
          lang: "en-US",
          localService: true,
          name: "Samantha",
          voiceURI: "sam",
        },
      ] as unknown as SystemVoiceDescriptor[];
      expect(selectDefaultSystemVoice(badOsVoices, ["en-US"])?.name).toBe(
        "Samantha",
      );
      expect(
        resolvePlayableSystemVoice(
          badOsVoices,
          { bad: 1 } as unknown as string,
          ["en-US"],
        )?.name,
      ).toBe("Samantha");

      expect(
        speechQualityRatingLabel({ bad: 1 } as unknown as string, translate),
      ).toBeUndefined();

      const { container } = render(
        <TestErrorBoundary>
          <VoiceFallbackBanner
            message="Fell back to CPU"
            runtime={
              {
                effective_device: { bad: 1 },
                requested_device: { bad: 1 },
              } as never
            }
          />
          <VoiceRuntimeTelemetryBar
            runtime={
              {
                active_sessions: 1,
                effective_device: "cpu",
                engine: { bad: 1 },
                fallback_reason: "gpu_init_failed",
                idle_remaining_seconds: 120,
                keep_loaded_seconds: 900,
                ram_used_bytes: 256 * MiB,
                requested_device: { bad: 1 },
                running: true,
                state: "loaded",
                vram_used_bytes: 0,
              } as never
            }
          />
          <SpeechModelSpecStrip
            model={makeAsrModel({
              license: { bad: 1 } as unknown as string,
              quality_rating: {
                bad: 1,
              } as unknown as TeamHubLocalSpeechModel["quality_rating"],
            })}
          />
          <TtsModelSpecStrip
            model={makeTtsModel({
              license: { bad: 1 } as unknown as string,
              voices: [null as never, badVoice, validVoice],
            })}
          />
        </TestErrorBoundary>,
      );
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(container.textContent ?? "").not.toContain("[object Object]");
    });

    it("renders VoiceLocalModelsSection and VoiceTtsSection cleanly when models/voices contain null and string fields are objects", async () => {
      setVoiceModelDownloadPollMsForTest(60_000);
      const runtime = createTestTeamHubRuntime();

      runtime.server
        .on("GET", VOICE_SETTINGS_PATH, () => ({
          ...DEFAULT_VOICE_SETTINGS,
          local_computer_id: COMP_A,
          speech_provider: "local",
          tts_engine: "local",
        }))
        .on("GET", VOICE_POLICY_PATH, () => ({
          live_supported: true,
          local_speech_available: true,
          local_speech_enabled: true,
          voice_media_supported: true,
        }))
        .on("GET", LOCAL_SPEECH_PATH, () => ({
          available: true,
          computer: {
            computer_id: COMP_A,
            display_name: "Mac mini QA",
            status: "online",
          },
          models: [
            null,
            {
              ...makeAsrModel({ active: true, state: "loaded" }),
              languages: [null, { bad: 1 }, "en"],
              license: { bad: 1 },
              name: { bad: 1 },
              quality_rating: { bad: 1 },
            },
          ],
          observed_at: "2026-12-31T08:00:00Z",
          runtime: {
            active_model: "sensevoice-small",
            active_sessions: 0,
            effective_device: "cpu",
            engine: { bad: 1 },
            fallback_reason: "gpu_init_failed",
            idle_remaining_seconds: 840,
            keep_loaded_seconds: 900,
            ram_used_bytes: 512 * MiB,
            requested_device: { bad: 1 },
            running: true,
            state: "loaded",
            vram_used_bytes: 0,
          },
          viewer_is_owner: true,
        }))
        .on("POST", LOCAL_SPEECH_ACTION_PATH, () =>
          Response.json({ ok: true }, { status: 202 }),
        )
        .on("GET", LOCAL_TTS_PATH, () => ({
          available: true,
          computer: {
            computer_id: COMP_A,
            display_name: "Mac mini QA",
            status: "online",
          },
          models: [
            null,
            {
              ...makeTtsModel({ active: true, state: "loaded" }),
              default_voice: { bad: 1 },
              languages: [null, { bad: 1 }, "en"],
              license: { bad: 1 },
              name: { bad: 1 },
              voices: [
                null,
                { id: "v-bad", language: { bad: 1 }, name: { bad: 1 } },
                {
                  gender: "female",
                  id: "af_heart",
                  language: "en-US",
                  name: "Heart",
                },
              ],
            },
          ],
          observed_at: "2026-12-31T08:00:00Z",
          runtime: {
            active_model: "kokoro-v1.0-int8",
            active_sessions: 0,
            effective_device: "cpu",
            engine: { bad: 1 },
            fallback_reason: "gpu_init_failed",
            idle_remaining_seconds: 840,
            keep_loaded_seconds: 900,
            ram_used_bytes: 384 * MiB,
            requested_device: { bad: 1 },
            running: true,
            state: "loaded",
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
              <TestErrorBoundary>
                <VoiceLocalModelsSection
                  computerId={COMP_A}
                  computerName="Mac mini QA"
                  localInUse
                  tenantId={TENANT_A}
                />
                <VoiceTtsSection
                  computerId={COMP_A}
                  computerName="Mac mini QA"
                  computerOffline={false}
                  localInUse
                  onUpdateSettings={vi.fn()}
                  savingSettings={false}
                  settings={{
                    ...DEFAULT_VOICE_SETTINGS,
                    local_computer_id: COMP_A,
                    tts_engine: "local",
                  }}
                  tenantId={TENANT_A}
                />
              </TestErrorBoundary>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(
          container.querySelector('[data-speech-model="sensevoice-small"]'),
        ).not.toBeNull();
        expect(
          container.querySelector('[data-tts-model="kokoro-v1.0-int8"]'),
        ).not.toBeNull();
      });
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(container.textContent ?? "").not.toContain("[object Object]");
    });
  });

  describe("P1-7: Synchronous useRef write locks on ASR Cancel, ASR Use, and TTS Cancel", () => {
    it("locks ASR handleCancel to 1 POST on same-tick triple-click, releases on error/settlement, and fences computer/tenant switch", async () => {
      setVoiceModelDownloadPollMsForTest(60_000);
      const runtime = createTestTeamHubRuntime();
      const cancelCalls: Array<{
        readonly computerId: string;
        readonly modelId: string;
        readonly tenantId: string;
      }> = [];
      const cancelResolvers: Array<(res: Response) => void> = [];

      const makeDownloadingView = (
        computerId: string,
      ): TeamHubLocalSpeechView => ({
        available: true,
        computer: {
          computer_id: computerId,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [
          makeAsrModel({
            download: {
              bytes_per_second: 0,
              done_bytes: 64 * MiB,
              step: "download",
              total_bytes: 248_512_512,
            },
            state: "downloading",
          }),
        ],
        observed_at: "2026-12-31T08:00:00Z",
        viewer_is_owner: true,
      });

      runtime.server
        .on("GET", VOICE_SETTINGS_PATH, () => DEFAULT_VOICE_SETTINGS)
        .on("GET", VOICE_POLICY_PATH, () => ({
          live_supported: true,
          local_speech_available: true,
          local_speech_enabled: true,
          voice_media_supported: true,
        }))
        .on("GET", LOCAL_SPEECH_PATH, ({ params }) =>
          makeDownloadingView(params.computerId!),
        )
        .on("POST", LOCAL_SPEECH_ACTION_PATH, async ({ body, params }) => {
          const req = (body ?? {}) as { action?: string; model_id?: string };
          if (req.action === "cancel") {
            cancelCalls.push({
              computerId: params.computerId!,
              modelId: req.model_id ?? "",
              tenantId: params.tenantId!,
            });
            return new Promise<Response>((resolve) => {
              cancelResolvers.push(resolve);
            });
          }
          return Response.json({ ok: true }, { status: 202 });
        });

      const queryClient = createQueryClient();
      const { rerender } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceLocalModelsSection
                computerId={COMP_A}
                computerName="Mac mini QA"
                localInUse={false}
                tenantId={TENANT_A}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const cancelBtn = await screen.findByRole("button", {
        name: /^Cancel /i,
      });
      act(() => {
        cancelBtn.click();
        cancelBtn.click();
        cancelBtn.click();
      });

      await waitFor(() => expect(cancelCalls.length).toBeGreaterThanOrEqual(1));
      expect(cancelCalls).toHaveLength(1);

      // Reject -> lock releases so retry works
      act(() => {
        cancelResolvers.shift()?.(
          teamHubErrorResponse(
            503,
            "LOCAL_SPEECH_SERVICE_UNAVAILABLE",
            "speech busy",
          ),
        );
      });

      const retryBtn = await screen.findByRole("button", { name: /^Cancel /i });
      await waitFor(() => expect(retryBtn).not.toBeDisabled());
      act(() => {
        retryBtn.click();
        retryBtn.click();
        retryBtn.click();
      });
      await waitFor(() => expect(cancelCalls).toHaveLength(2));

      // Scope switch while COMP_A (#2) is in flight -> COMP_B can cancel immediately,
      // and stale COMP_A settlement does not release COMP_B's active lock.
      rerender(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceLocalModelsSection
                computerId={COMP_B}
                computerName="Mac mini QA 2"
                localInUse={false}
                tenantId={TENANT_B}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const compBBtn = await screen.findByRole("button", { name: /^Cancel /i });
      await waitFor(() => expect(compBBtn).not.toBeDisabled());
      act(() => {
        compBBtn.click();
        // Settle stale COMP_A cancel while COMP_B cancel is in flight
        cancelResolvers.shift()?.(
          Response.json(
            {
              action: "cancel",
              computer_id: COMP_A,
              model_id: "sensevoice-small",
            },
            { status: 202 },
          ),
        );
        compBBtn.click();
      });

      await waitFor(() => expect(cancelCalls).toHaveLength(3));
      expect(cancelCalls[2]).toEqual({
        computerId: COMP_B,
        modelId: "sensevoice-small",
        tenantId: TENANT_B,
      });

      act(() => {
        cancelResolvers.shift()?.(
          Response.json(
            {
              action: "cancel",
              computer_id: COMP_B,
              model_id: "sensevoice-small",
            },
            { status: 202 },
          ),
        );
      });
    });

    it("locks ASR handleUse to 1 PUT on same-tick triple-click, releases on error/settlement, and fences computer/tenant switch", async () => {
      setVoiceModelDownloadPollMsForTest(60_000);
      const runtime = createTestTeamHubRuntime();
      const putCalls: Array<{
        readonly computerId?: string;
        readonly modelId?: string;
        readonly tenantId: string;
      }> = [];
      const putResolvers: Array<(res: Response) => void> = [];

      runtime.server
        .on("GET", VOICE_SETTINGS_PATH, () => ({
          ...DEFAULT_VOICE_SETTINGS,
          local_computer_id: COMP_A,
          local_model_id: "sensevoice-small",
          speech_provider: "local",
        }))
        .on("PUT", VOICE_SETTINGS_PATH, async ({ body, params }) => {
          const req = (body ?? {}) as {
            local_computer_id?: string;
            local_model_id?: string;
          };
          putCalls.push({
            computerId: req.local_computer_id,
            modelId: req.local_model_id,
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            putResolvers.push(resolve);
          });
        })
        .on("GET", VOICE_POLICY_PATH, () => ({
          live_supported: true,
          local_speech_available: true,
          local_speech_enabled: true,
          voice_media_supported: true,
        }))
        .on("GET", LOCAL_SPEECH_PATH, ({ params }) => ({
          available: true,
          computer: {
            computer_id: params.computerId!,
            display_name: "Mac mini QA",
            status: "online",
          },
          models: [
            makeAsrModel({
              active: true,
              id: "sensevoice-small",
              state: "loaded",
            }),
            makeAsrModel({
              active: false,
              disk_size_bytes: 512_000_000,
              id: "whisper-turbo",
              name: "Whisper Turbo",
              quality_rating: "high-multilingual",
              state: "idle",
            }),
          ],
          observed_at: "2026-12-31T08:00:00Z",
          viewer_is_owner: true,
        }))
        .on("POST", LOCAL_SPEECH_ACTION_PATH, () =>
          Response.json({ ok: true }, { status: 202 }),
        );

      const queryClient = createQueryClient();
      const { container, rerender } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceLocalModelsSection
                computerId={COMP_A}
                computerName="Mac mini QA"
                localInUse
                tenantId={TENANT_A}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      await waitFor(() =>
        expect(
          container.querySelector(
            '[data-speech-model="whisper-turbo"] button[role="radio"]',
          ),
        ).not.toBeNull(),
      );
      const radio = container.querySelector<HTMLButtonElement>(
        '[data-speech-model="whisper-turbo"] button[role="radio"]',
      )!;

      act(() => {
        radio.click();
        radio.click();
        radio.click();
      });

      await waitFor(() => expect(putCalls.length).toBeGreaterThanOrEqual(1));
      expect(putCalls).toHaveLength(1);
      expect(putCalls[0]).toEqual({
        computerId: COMP_A,
        modelId: "whisper-turbo",
        tenantId: TENANT_A,
      });

      // Reject first PUT -> no queued duplicate PUT should start, and lock releases for retry
      await act(async () => {
        putResolvers.shift()?.(
          teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "temp failure"),
        );
        await Promise.resolve();
      });
      expect(putCalls).toHaveLength(1);

      await waitFor(() =>
        expect(
          container.querySelector<HTMLButtonElement>(
            '[data-speech-model="whisper-turbo"] button[role="radio"]',
          ),
        ).not.toBeDisabled(),
      );
      const retryRadio = container.querySelector<HTMLButtonElement>(
        '[data-speech-model="whisper-turbo"] button[role="radio"]',
      )!;
      act(() => {
        retryRadio.click();
        retryRadio.click();
        retryRadio.click();
      });
      await waitFor(() => expect(putCalls).toHaveLength(2));

      // Scope switch while COMP_A (#2) is in flight -> COMP_B can switch immediately
      rerender(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceLocalModelsSection
                computerId={COMP_B}
                computerName="Mac mini QA 2"
                localInUse
                tenantId={TENANT_B}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      await waitFor(() =>
        expect(
          container.querySelector<HTMLButtonElement>(
            '[data-speech-model="whisper-turbo"] button[role="radio"]',
          ),
        ).not.toBeDisabled(),
      );
      const compBRadio = container.querySelector<HTMLButtonElement>(
        '[data-speech-model="whisper-turbo"] button[role="radio"]',
      )!;
      act(() => {
        compBRadio.click();
        // Settle stale COMP_A PUT while COMP_B PUT is in flight
        putResolvers.shift()?.(
          Response.json({
            ...DEFAULT_VOICE_SETTINGS,
            local_computer_id: COMP_A,
            local_model_id: "whisper-turbo",
            speech_provider: "local",
          }),
        );
        compBRadio.click();
      });

      await waitFor(() => expect(putCalls).toHaveLength(3));
      expect(putCalls[2]).toEqual({
        computerId: COMP_B,
        modelId: "whisper-turbo",
        tenantId: TENANT_B,
      });

      act(() => {
        putResolvers.shift()?.(
          Response.json({
            ...DEFAULT_VOICE_SETTINGS,
            local_computer_id: COMP_B,
            local_model_id: "whisper-turbo",
            speech_provider: "local",
          }),
        );
      });
    });

    it("locks TTS handleCancel to 1 POST on same-tick triple-click, releases on error/settlement, and fences computer/tenant switch", async () => {
      setVoiceModelDownloadPollMsForTest(60_000);
      const runtime = createTestTeamHubRuntime();
      const cancelCalls: Array<{
        readonly computerId: string;
        readonly modelId: string;
        readonly tenantId: string;
      }> = [];
      const cancelResolvers: Array<(res: Response) => void> = [];

      const makeDownloadingTtsView = (
        computerId: string,
      ): TeamHubLocalTtsView => ({
        available: true,
        computer: {
          computer_id: computerId,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [
          makeTtsModel({
            download: {
              bytes_per_second: 0,
              done_bytes: 32 * MiB,
              step: "download",
              total_bytes: 135_251_465,
            },
            state: "downloading",
          }),
        ],
        observed_at: "2026-12-31T08:00:00Z",
        viewer_is_owner: true,
      });

      runtime.server
        .on("GET", LOCAL_TTS_PATH, ({ params }) =>
          makeDownloadingTtsView(params.computerId!),
        )
        .on("POST", LOCAL_TTS_ACTION_PATH, async ({ body, params }) => {
          const req = (body ?? {}) as { action?: string; model_id?: string };
          if (req.action === "cancel") {
            cancelCalls.push({
              computerId: params.computerId!,
              modelId: req.model_id ?? "",
              tenantId: params.tenantId!,
            });
            return new Promise<Response>((resolve) => {
              cancelResolvers.push(resolve);
            });
          }
          return Response.json({ ok: true }, { status: 202 });
        });

      const queryClient = createQueryClient();
      const { rerender } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceTtsSection
                computerId={COMP_A}
                computerName="Mac mini QA"
                computerOffline={false}
                localInUse={false}
                onUpdateSettings={vi.fn()}
                savingSettings={false}
                settings={DEFAULT_VOICE_SETTINGS}
                tenantId={TENANT_A}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const cancelBtn = await screen.findByRole("button", {
        name: /^Cancel /i,
      });
      act(() => {
        cancelBtn.click();
        cancelBtn.click();
        cancelBtn.click();
      });

      await waitFor(() => expect(cancelCalls.length).toBeGreaterThanOrEqual(1));
      expect(cancelCalls).toHaveLength(1);

      act(() => {
        cancelResolvers.shift()?.(
          teamHubErrorResponse(
            503,
            "LOCAL_TTS_SERVICE_UNAVAILABLE",
            "tts busy",
          ),
        );
      });

      const retryBtn = await screen.findByRole("button", { name: /^Cancel /i });
      await waitFor(() => expect(retryBtn).not.toBeDisabled());
      act(() => {
        retryBtn.click();
        retryBtn.click();
        retryBtn.click();
      });
      await waitFor(() => expect(cancelCalls).toHaveLength(2));

      rerender(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceTtsSection
                computerId={COMP_B}
                computerName="Mac mini QA 2"
                computerOffline={false}
                localInUse={false}
                onUpdateSettings={vi.fn()}
                savingSettings={false}
                settings={DEFAULT_VOICE_SETTINGS}
                tenantId={TENANT_B}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const compBBtn = await screen.findByRole("button", { name: /^Cancel /i });
      await waitFor(() => expect(compBBtn).not.toBeDisabled());
      act(() => {
        compBBtn.click();
        cancelResolvers.shift()?.(
          Response.json(
            {
              action: "cancel",
              computer_id: COMP_A,
              model_id: "kokoro-v1.0-int8",
            },
            { status: 202 },
          ),
        );
        compBBtn.click();
      });

      await waitFor(() => expect(cancelCalls).toHaveLength(3));
      expect(cancelCalls[2]).toEqual({
        computerId: COMP_B,
        modelId: "kokoro-v1.0-int8",
        tenantId: TENANT_B,
      });

      act(() => {
        cancelResolvers.shift()?.(
          Response.json(
            {
              action: "cancel",
              computer_id: COMP_B,
              model_id: "kokoro-v1.0-int8",
            },
            { status: 202 },
          ),
        );
      });
    });
  });
});
