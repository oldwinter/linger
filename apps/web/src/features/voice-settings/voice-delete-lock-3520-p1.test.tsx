import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { setVoiceModelDownloadPollMsForTest } from "./use-voice-model-action-state";
import { VoiceLocalModelsSection } from "./voice-local-models-section";
import { DEFAULT_VOICE_SETTINGS } from "./voice-settings-queries";
import { VoiceTtsSection } from "./voice-tts-section";

const TENANT_A = "tenant-qa";
const TENANT_B = "tenant-qa-b";
const COMP_A = "comp-mac-qa";
const COMP_B = "comp-mac-qa-2";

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

function makeInstalledAsrModel(
  id = "sensevoice-small",
  name = "SenseVoice Small (INT8)",
): TeamHubLocalSpeechModel {
  return {
    active: false,
    commercial_notice: null,
    disk_size_bytes: 248_512_512,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id,
    language_count: 5,
    languages: ["en", "zh"],
    license: "MIT",
    license_url: "https://example.com/license",
    name,
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 629_145_600,
    state: "idle",
    vram_estimate_bytes: 0,
  };
}

function makeSpeechView(
  computerId: string,
  model: TeamHubLocalSpeechModel,
): TeamHubLocalSpeechView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Mac mini QA",
      status: "online",
    },
    models: [model],
    observed_at: "2026-12-31T00:00:00Z",
    viewer_is_owner: true,
  };
}

function makeInstalledTtsModel(
  id = "kokoro-v1.0-int8",
  name = "Kokoro v1.0 INT8",
): TeamHubLocalTtsModel {
  return {
    active: false,
    default_voice: "af_heart",
    disk_size_bytes: 135_251_465,
    engine: "onnxruntime",
    gpu_supported: false,
    id,
    language_count: 2,
    languages: ["zh", "en"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name,
    opt_in_only: false,
    ram_estimate_bytes: 1_342_177_280,
    sample_rate: 24_000,
    state: "idle",
    streaming: false,
    supports_clone: false,
    voice_count: 2,
    voices: [
      { gender: "female", id: "af_heart", language: "en", name: "Heart" },
      { gender: "female", id: "zf_xiaoxiao", language: "zh", name: "Xiaoxiao" },
    ],
    vram_estimate_bytes: 0,
  };
}

function makeTtsView(
  computerId: string,
  model: TeamHubLocalTtsModel,
): TeamHubLocalTtsView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Mac mini QA",
      status: "online",
    },
    models: [model],
    observed_at: "2026-12-31T00:00:00Z",
    viewer_is_owner: true,
  };
}

afterEach(() => {
  setVoiceModelDownloadPollMsForTest(null);
  cleanup();
  vi.restoreAllMocks();
});

describe("Chaos QA #3520 P1-4: Voice ASR & TTS destructive Confirm Delete synchronous useRef locks", () => {
  it("deduplicates same-tick double-click on ASR Confirm Delete to 1 remove POST, releases on error, and isolates computer/tenant switches", async () => {
    setVoiceModelDownloadPollMsForTest(60_000);
    const runtime = createTestTeamHubRuntime();
    const removeCalls: Array<{
      readonly computerId: string;
      readonly modelId: string;
      readonly tenantId: string;
    }> = [];
    const removeResolvers: Array<(response: Response) => void> = [];

    runtime.server
      .on("GET", VOICE_SETTINGS_PATH, () => DEFAULT_VOICE_SETTINGS)
      .on("PUT", VOICE_SETTINGS_PATH, ({ body }) => ({
        ...DEFAULT_VOICE_SETTINGS,
        ...(body as object),
      }))
      .on("GET", VOICE_POLICY_PATH, () => ({
        live_supported: true,
        local_speech_available: true,
        local_speech_enabled: true,
        voice_media_supported: true,
      }))
      .on("GET", LOCAL_SPEECH_PATH, ({ params }) =>
        makeSpeechView(params.computerId!, makeInstalledAsrModel()),
      )
      .on("POST", LOCAL_SPEECH_ACTION_PATH, async ({ body, params }) => {
        const req = (body ?? {}) as { action?: string; model_id?: string };
        if (req.action === "remove") {
          removeCalls.push({
            computerId: params.computerId!,
            modelId: req.model_id ?? "",
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            removeResolvers.push(resolve);
          });
        }
        return Response.json(
          {
            action: req.action,
            computer_id: params.computerId,
            model_id: req.model_id,
          },
          { status: 202 },
        );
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

    const rowDeleteBtn = await screen.findByRole("button", {
      name: /^Delete /i,
    });
    fireEvent.click(rowDeleteBtn);

    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: /^Delete$/i,
    });

    // 1. Same-tick double-click on Confirm Delete -> strictly 1 remove POST!
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });

    await waitFor(() => expect(removeCalls.length).toBeGreaterThanOrEqual(1));
    expect(removeCalls).toHaveLength(1);
    expect(removeCalls[0]).toEqual({
      computerId: COMP_A,
      modelId: "sensevoice-small",
      tenantId: TENANT_A,
    });

    // 2. Reject first remove -> lock releases so subsequent delete attempt works cleanly
    act(() => {
      removeResolvers.shift()?.(
        teamHubErrorResponse(
          503,
          "LOCAL_SPEECH_SERVICE_UNAVAILABLE",
          "temporary speech error",
        ),
      );
    });

    const retryRowDeleteBtn = await screen.findByRole("button", {
      name: /^Delete /i,
    });
    await waitFor(() => expect(retryRowDeleteBtn).not.toBeDisabled());
    fireEvent.click(retryRowDeleteBtn);

    const retryDialog = await screen.findByRole("dialog");
    const retryConfirmBtn = within(retryDialog).getByRole("button", {
      name: /^Delete$/i,
    });
    act(() => {
      retryConfirmBtn.click();
      retryConfirmBtn.click();
    });

    await waitFor(() => expect(removeCalls).toHaveLength(2));

    // 3. Switch computer/tenant while COMP_A remove (#2) is still in flight:
    //    COMP_B must be able to delete immediately, and stale COMP_A settlement
    //    must NOT clobber COMP_B's active lock.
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

    const compBDeleteBtn = await screen.findByRole("button", {
      name: /^Delete /i,
    });
    fireEvent.click(compBDeleteBtn);
    const compBDialog = await screen.findByRole("dialog");
    const compBConfirmBtn = within(compBDialog).getByRole("button", {
      name: /^Delete$/i,
    });

    act(() => {
      compBConfirmBtn.click();
      // Settle stale COMP_A request while COMP_B delete is in flight
      removeResolvers.shift()?.(
        Response.json(
          {
            action: "remove",
            computer_id: COMP_A,
            model_id: "sensevoice-small",
          },
          { status: 202 },
        ),
      );
      compBConfirmBtn.click();
    });

    await waitFor(() => expect(removeCalls).toHaveLength(3));
    expect(removeCalls[2]).toEqual({
      computerId: COMP_B,
      modelId: "sensevoice-small",
      tenantId: TENANT_B,
    });

    // Cleanly settle COMP_B request
    act(() => {
      removeResolvers.shift()?.(
        Response.json(
          {
            action: "remove",
            computer_id: COMP_B,
            model_id: "sensevoice-small",
          },
          { status: 202 },
        ),
      );
    });
  });

  it("deduplicates same-tick double-click on TTS Confirm Delete to 1 remove POST, releases on error, and isolates computer/tenant switches", async () => {
    setVoiceModelDownloadPollMsForTest(60_000);
    const runtime = createTestTeamHubRuntime();
    const ttsRemoveCalls: Array<{
      readonly computerId: string;
      readonly modelId: string;
      readonly tenantId: string;
    }> = [];
    const ttsRemoveResolvers: Array<(response: Response) => void> = [];

    runtime.server
      .on("GET", LOCAL_TTS_PATH, ({ params }) =>
        makeTtsView(params.computerId!, makeInstalledTtsModel()),
      )
      .on("POST", LOCAL_TTS_ACTION_PATH, async ({ body, params }) => {
        const req = (body ?? {}) as { action?: string; model_id?: string };
        if (req.action === "remove") {
          ttsRemoveCalls.push({
            computerId: params.computerId!,
            modelId: req.model_id ?? "",
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            ttsRemoveResolvers.push(resolve);
          });
        }
        return Response.json(
          {
            action: req.action,
            computer_id: params.computerId,
            model_id: req.model_id,
          },
          { status: 202 },
        );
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

    const rowDeleteBtn = await screen.findByRole("button", {
      name: /^Delete /i,
    });
    fireEvent.click(rowDeleteBtn);

    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: /^Delete$/i,
    });

    // 1. Same-tick double-click on Confirm Delete -> strictly 1 remove POST!
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });

    await waitFor(() =>
      expect(ttsRemoveCalls.length).toBeGreaterThanOrEqual(1),
    );
    expect(ttsRemoveCalls).toHaveLength(1);
    expect(ttsRemoveCalls[0]).toEqual({
      computerId: COMP_A,
      modelId: "kokoro-v1.0-int8",
      tenantId: TENANT_A,
    });

    // 2. Reject first remove -> lock releases so subsequent delete works cleanly
    act(() => {
      ttsRemoveResolvers.shift()?.(
        teamHubErrorResponse(
          503,
          "LOCAL_TTS_SERVICE_UNAVAILABLE",
          "temporary tts error",
        ),
      );
    });

    const retryRowDeleteBtn = await screen.findByRole("button", {
      name: /^Delete /i,
    });
    await waitFor(() => expect(retryRowDeleteBtn).not.toBeDisabled());
    fireEvent.click(retryRowDeleteBtn);

    const retryDialog = await screen.findByRole("dialog");
    const retryConfirmBtn = within(retryDialog).getByRole("button", {
      name: /^Delete$/i,
    });
    act(() => {
      retryConfirmBtn.click();
      retryConfirmBtn.click();
    });

    await waitFor(() => expect(ttsRemoveCalls).toHaveLength(2));

    // 3. Switch computer/tenant while COMP_A remove (#2) is still in flight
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

    const compBDeleteBtn = await screen.findByRole("button", {
      name: /^Delete /i,
    });
    fireEvent.click(compBDeleteBtn);
    const compBDialog = await screen.findByRole("dialog");
    const compBConfirmBtn = within(compBDialog).getByRole("button", {
      name: /^Delete$/i,
    });

    act(() => {
      compBConfirmBtn.click();
      ttsRemoveResolvers.shift()?.(
        Response.json(
          {
            action: "remove",
            computer_id: COMP_A,
            model_id: "kokoro-v1.0-int8",
          },
          { status: 202 },
        ),
      );
      compBConfirmBtn.click();
    });

    await waitFor(() => expect(ttsRemoveCalls).toHaveLength(3));
    expect(ttsRemoveCalls[2]).toEqual({
      computerId: COMP_B,
      modelId: "kokoro-v1.0-int8",
      tenantId: TENANT_B,
    });

    act(() => {
      ttsRemoveResolvers.shift()?.(
        Response.json(
          {
            action: "remove",
            computer_id: COMP_B,
            model_id: "kokoro-v1.0-int8",
          },
          { status: 202 },
        ),
      );
    });
  });
});
