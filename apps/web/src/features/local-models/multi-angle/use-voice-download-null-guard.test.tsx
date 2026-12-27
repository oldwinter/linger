import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ContextType, ReactNode } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechView,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";
import { VoiceSettingsPage } from "@/features/voice-settings/voice-settings-page";
import { DEFAULT_VOICE_SETTINGS } from "@/features/voice-settings/voice-settings-queries";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ModelsPage } from "../local-models-page";
import {
  actOnLocalComputerMultimodal,
  hasActiveMultimodalJob,
  localMultimodalStatusQueryKey,
  localMultimodalStatusQueryOptions,
  normalizeMultimodalActionResponse,
  normalizeMultimodalStatus,
  trimMultimodalTargetId,
  trimMultimodalToken,
  type LocalModelHost,
  type LocalMultimodalStatusView,
} from "../local-models-queries";
import {
  gb,
  localModel,
  macView,
  memoryPool,
  modelView,
} from "../local-models-test-support";
import {
  computeUnifiedMultimodalBudget,
  DEFAULT_24GB_SAFE_CEILING_BYTES,
  GIB,
} from "../multimodal-budget";
import {
  MultiAngleMultimodalPanel,
  useVoiceModelCounts,
} from "./multi-angle-sections";
import { OcrTesterCard } from "./ocr-tester-card";
import { useVoiceDownload } from "./use-voice-download";
import { localModelsVoiceEnginesMessages } from "./voice-engines.messages";
import {
  appleSiliconSupport,
  isHostAppleSilicon,
  isPhase3VoiceModelSupportedOnHost,
} from "./voice-models-enhanced";

const root = "/v0/tenants/{tenantId}/local-computers/{computerId}/";
const tenantId = "tenant-demo";
const computerId = "comp-mac-1";
const asrId = "lx-qwen3-asr-1.7b-8bit";
const ttsId = "lx-qwen3-tts-0.6b-customvoice";

const appleHost: LocalModelHost = {
  platform: "darwin",
  arch: "arm64",
  os_label: "macOS",
  engine_label: "Metal",
  ram_total_bytes: 24 * 1024 ** 3,
  disk_free_bytes: 12 * 1024 ** 3,
  gpus: [],
};

const validMlxEngine = {
  id: "mlx-audio",
  state: "installed",
  installed: true,
  can_install: false,
  supported: true,
};

const validAsrCatalogModel = {
  id: asrId,
  engine: "mlx-audio",
  state: "absent",
  installed: false,
  can_download: true,
  supported: true,
};

const validTtsCatalogModel = {
  id: ttsId,
  engine: "mlx-audio",
  state: "absent",
  installed: false,
  can_download: true,
  supported: true,
};

function setupVoiceSettings(options: {
  getMultimodalPayload: () => unknown;
  hostOverride?: unknown;
  multimodalActionResponse?: unknown;
  onMultimodalProbe?: () => Promise<void> | undefined;
  simple?: boolean;
  speechModelsOverride?: unknown;
  ttsModelsOverride?: unknown;
  voiceState?: "absent" | "failed";
}) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const actions: unknown[] = [];
  let multimodalProbes = 0;

  const computer = {
    computer_id: computerId,
    display_name: "Mac Studio",
    status: "online" as const,
    host: appleHost,
  };
  runtime.seed.localComputers = [
    { ...runtime.seed.localComputers[0]!, ...computer },
  ];

  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
      ...DEFAULT_VOICE_SETTINGS,
      local_computer_id: computerId,
      speech_provider: "local",
      tts_engine: "local",
    }))
    .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
      local_speech_enabled: true,
      local_speech_available: true,
      active_speech_provider: "local",
      soniox_key: { source: "none" },
      openai_key: { source: "none" },
      xai_key: { source: "none" },
    }))
    .on("GET", `${root}model-source`, () => ({
      computer_id: computerId,
      online: true,
      viewer_is_owner: true,
    }))
    .on("POST", `${root}local-models`, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    )
    .on("GET", `${root}local-models/multimodal-status`, async () => {
      multimodalProbes += 1;
      await options.onMultimodalProbe?.();
      return Response.json(options.getMultimodalPayload());
    })
    .on("POST", `${root}local-models/multimodal-actions`, () =>
      Response.json(
        options.multimodalActionResponse ?? {
          accepted: true,
          status: {
            computer_id: computerId,
            online: true,
            available: true,
          },
        },
      ),
    );

  const speechModel = {
    id: asrId,
    name: asrId,
    state: options.voiceState ?? "absent",
    engine: "mlx-audio",
    disk_size_bytes: 2_467_900_000,
    gpu_supported: true,
    languages: ["zh", "en"],
  };
  const ttsModel = {
    id: ttsId,
    name: ttsId,
    state: options.voiceState ?? "absent",
    engine: "mlx-audio",
    disk_size_bytes: 1_973_600_000,
    gpu_supported: true,
    languages: ["zh", "en"],
    voices: [],
  };

  for (const [path, defaultModel, override] of [
    ["local-speech", speechModel, options.speechModelsOverride],
    ["local-tts", ttsModel, options.ttsModelsOverride],
  ] as const) {
    runtime.server
      .on("GET", `${root}${path}`, ({ params }) =>
        Response.json({
          computer: {
            computer_id: params.computerId,
            display_name: "Mac Studio",
            status: "online",
            host: "hostOverride" in options ? options.hostOverride : appleHost,
          },
          available: true,
          viewer_is_owner: true,
          models: override !== undefined ? override : [defaultModel],
        }),
      )
      .on("POST", `${root}${path}/actions`, ({ body, params }) => {
        actions.push({ path, computer: params.computerId, body });
        return Response.json(
          { action: "download", computer_id: params.computerId },
          { status: 202 },
        );
      });
  }

  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings/voice",
        element: <VoiceSettingsPage />,
      },
    ],
    { initialEntries: [`/t/${tenantId}/settings/voice`] },
  );

  const everydayContext = options.simple
    ? ({ simple: true } as unknown as NonNullable<
        ContextType<typeof InterfaceContext>
      >)
    : null;

  const content = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapProvider initialState={{ enabled: false }}>
          <RouterProvider router={router} />
        </AirgapProvider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );

  render(
    everydayContext ? (
      <InterfaceContext.Provider value={everydayContext}>
        {content}
      </InterfaceContext.Provider>
    ) : (
      content
    ),
  );

  return {
    actions,
    getMultimodalProbes: () => multimodalProbes,
    queryClient,
  };
}

function parseMalformedStatus(json: string): LocalMultimodalStatusView {
  return JSON.parse(json) as LocalMultimodalStatusView;
}

describe("useVoiceDownload null and malformed array element guards (#2697)", () => {
  afterEach(cleanup);

  it.each([false, true] as const)(
    "renders degraded guidance without crashing when multimodal-status returns engines: [null] (simple=%s) and recovers on Check again",
    async (simple) => {
      let payload: unknown = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [null],
        models: [validAsrCatalogModel, validTtsCatalogModel],
      };

      const { getMultimodalProbes } = setupVoiceSettings({
        getMultimodalPayload: () => payload,
        simple,
      });

      const asrButton = await screen.findByRole("button", {
        name: /Download Qwen3-ASR/,
      });
      const ttsButton = await screen.findByRole("button", {
        name: /Download Qwen3-TTS/,
      });

      for (const button of [asrButton, ttsButton]) {
        await waitFor(() =>
          expect(button).toHaveAccessibleDescription(/can’t be installed/),
        );
        expect(button).toBeDisabled();
        const describedBy = button.getAttribute("aria-describedby");
        expect(describedBy).toBeTruthy();
        expect(document.getElementById(describedBy!)).toBeVisible();
      }
      expect(getMultimodalProbes()).toBe(1);

      const checkAgain = await screen.findByRole("button", {
        name: /Check again.*Qwen3-ASR/,
      });
      payload = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: [validAsrCatalogModel, validTtsCatalogModel],
      };
      fireEvent.click(checkAgain);

      await waitFor(() => expect(asrButton).toBeEnabled());
      await waitFor(() => expect(ttsButton).toBeEnabled());
      expect(getMultimodalProbes()).toBe(2);
    },
  );

  it.each([false, true] as const)(
    "renders degraded guidance without crashing when multimodal-status returns models: [null] (simple=%s) and recovers on Check again",
    async (simple) => {
      let payload: unknown = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: [null],
      };

      const { getMultimodalProbes } = setupVoiceSettings({
        getMultimodalPayload: () => payload,
        simple,
      });

      const asrButton = await screen.findByRole("button", {
        name: /Download Qwen3-ASR/,
      });
      const ttsButton = await screen.findByRole("button", {
        name: /Download Qwen3-TTS/,
      });

      for (const button of [asrButton, ttsButton]) {
        await waitFor(() =>
          expect(button).toHaveAccessibleDescription(/confirm voice support/),
        );
        expect(button).toBeDisabled();
        const describedBy = button.getAttribute("aria-describedby");
        expect(describedBy).toBeTruthy();
        expect(document.getElementById(describedBy!)).toBeVisible();
      }
      expect(getMultimodalProbes()).toBe(1);

      const checkAgain = await screen.findByRole("button", {
        name: /Check again.*Qwen3-ASR/,
      });
      payload = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: [validAsrCatalogModel, validTtsCatalogModel],
      };
      fireEvent.click(checkAgain);

      await waitFor(() => expect(asrButton).toBeEnabled());
      await waitFor(() => expect(ttsButton).toBeEnabled());
      expect(getMultimodalProbes()).toBe(2);
    },
  );

  it("ignores null and non-object entries in engines and models while preserving valid entries", async () => {
    const { actions } = setupVoiceSettings({
      getMultimodalPayload: () => ({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [null, "mlx-audio", 42, true, [], validMlxEngine, null],
        models: [
          null,
          "lx-qwen3-asr-1.7b-8bit",
          123,
          [],
          validAsrCatalogModel,
          null,
          validTtsCatalogModel,
        ],
      }),
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    const ttsButton = await screen.findByRole("button", {
      name: /Download Qwen3-TTS/,
    });

    await waitFor(() => expect(asrButton).toBeEnabled());
    await waitFor(() => expect(ttsButton).toBeEnabled());

    fireEvent.click(asrButton);
    fireEvent.click(ttsButton);

    await waitFor(() =>
      expect(actions).toEqual([
        {
          computer: computerId,
          path: "local-speech",
          body: {
            action: "download",
            include_gpu_engine: true,
            model_id: asrId,
          },
        },
        {
          computer: computerId,
          path: "local-tts",
          body: {
            action: "download",
            include_gpu_engine: true,
            model_id: ttsId,
          },
        },
      ]),
    );
  });

  it("still detects installable engine guidance when null entries precede a valid installable engine", async () => {
    setupVoiceSettings({
      getMultimodalPayload: () => ({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [
          null,
          {
            id: "mlx-audio",
            state: "absent",
            installed: false,
            can_install: true,
            supported: true,
          },
        ],
        models: [null, validAsrCatalogModel, validTtsCatalogModel],
      }),
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    await waitFor(() => expect(asrButton).toBeEnabled());
    expect(asrButton).toHaveAccessibleDescription(/installed with the model/);
  });

  it.each([
    [
      "engines: null and models: null",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: null,
        models: null,
      },
      /can’t be installed/,
    ],
    [
      "non-array engines object and models string",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: { id: "mlx-audio" },
        models: "invalid",
      },
      /can’t be installed/,
    ],
    [
      "valid engine with models: null",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: null,
      },
      /confirm voice support/,
    ],
    [
      "valid engine with non-array models object",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: { id: asrId },
      },
      /confirm voice support/,
    ],
    [
      "engines containing only primitives and nested arrays",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [null, 0, "", "mlx-audio", false, []],
        models: [null, 0, "", asrId, false, []],
      },
      /can’t be installed/,
    ],
    ["status: null", null, /confirm voice support/],
    ["status: []", [], /confirm voice support/],
    ["status: primitive string", "malformed", /confirm voice support/],
  ] as const)(
    "handles malformed multimodal-status (%s) without throwing",
    async (_label, payload, expectedHint) => {
      setupVoiceSettings({
        getMultimodalPayload: () => payload,
      });

      const asrButton = await screen.findByRole("button", {
        name: /Download Qwen3-ASR/,
      });
      await waitFor(() =>
        expect(asrButton).toHaveAccessibleDescription(expectedHint),
      );
      expect(asrButton).toBeDisabled();
      expect(
        await screen.findByRole("button", { name: /Check again.*Qwen3-ASR/ }),
      ).toBeVisible();
    },
  );

  it("handles null and non-object entries in speech/tts view.models and malformed host safely", async () => {
    setupVoiceSettings({
      getMultimodalPayload: () => ({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: [validAsrCatalogModel, validTtsCatalogModel],
      }),
      speechModelsOverride: [
        null,
        "bad-entry",
        {
          id: asrId,
          name: asrId,
          state: "absent",
          engine: "mlx-audio",
          disk_size_bytes: 2_467_900_000,
          gpu_supported: true,
          languages: ["zh", "en"],
        },
      ],
      ttsModelsOverride: [
        null,
        123,
        {
          id: ttsId,
          name: ttsId,
          state: "absent",
          engine: "mlx-audio",
          disk_size_bytes: 1_973_600_000,
          gpu_supported: true,
          languages: ["zh", "en"],
          voices: [],
        },
      ],
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    const ttsButton = await screen.findByRole("button", {
      name: /Download Qwen3-TTS/,
    });
    await waitFor(() => expect(asrButton).toBeEnabled());
    await waitFor(() => expect(ttsButton).toBeEnabled());

    cleanup();

    setupVoiceSettings({
      getMultimodalPayload: () => null,
      hostOverride: "darwin",
    });

    const unknownHostAsrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    expect(unknownHostAsrButton).toBeDisabled();
    expect(unknownHostAsrButton).toHaveAccessibleDescription(
      /reported its chip/,
    );
    expect(
      await screen.findByRole("button", { name: /Check again.*Qwen3-ASR/ }),
    ).toBeVisible();
  });

  it("handles malformed repair action status without crashing", async () => {
    setupVoiceSettings({
      getMultimodalPayload: () => ({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [
          null,
          {
            id: "mlx-audio",
            state: "absent",
            installed: false,
            can_install: true,
            supported: true,
          },
        ],
        models: [
          null,
          {
            id: asrId,
            engine: "mlx-audio",
            state: "installed",
            installed: true,
            can_download: false,
            supported: true,
          },
        ],
      }),
      multimodalActionResponse: {
        accepted: true,
        status: null,
      },
      voiceState: "failed",
    });

    const retryButton = await screen.findByRole("button", {
      name: /Retry Qwen3-ASR/,
    });
    await waitFor(() => expect(retryButton).toBeEnabled());
    fireEvent.click(retryButton);

    await waitFor(() =>
      expect(retryButton).toHaveAccessibleDescription(/couldn’t be installed/i),
    );
  });

  it("guards null and malformed multimodal-status array entries in sibling multi-angle panels", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const onlyNulls = parseMalformedStatus(
      JSON.stringify({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [null, "bad", []],
        models: [null, 42, []],
      }),
    );

    const mixedValid = parseMalformedStatus(
      JSON.stringify({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [
          null,
          {
            id: "onnx-runtime",
            name: "ONNX Runtime",
            modality: "ocr",
            state: "installed",
            installed: true,
            running: false,
            supported: true,
            can_install: false,
            can_uninstall: false,
            supports_service_control: false,
          },
        ],
        models: [
          null,
          {
            id: "pp-ocrv6-medium",
            name: "PP-OCRv6 Medium",
            engine: "onnx-runtime",
            modality: "ocr",
            quantization: "INT8",
            disk_bytes: 0,
            estimated_disk_bytes: 120_000_000,
            state: "installed",
            installed: true,
            can_download: false,
            can_remove: false,
            supported: true,
          },
        ],
      }),
    );

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="all"
              liveStatus={onlyNulls}
              offline={false}
              readOnly={false}
            />
            <OcrTesterCard
              computerId={computerId}
              liveStatus={onlyNulls}
              offline={false}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      document.querySelector("[data-multi-angle-multimodal='all']"),
    ).not.toBeNull();
    expect(document.querySelector("[data-ocr-tester-setup]")).not.toBeNull();

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="ocr"
              liveStatus={mixedValid}
              offline={false}
              readOnly={false}
            />
            <OcrTesterCard
              computerId={computerId}
              liveStatus={mixedValid}
              offline={false}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      document.querySelector("[data-cross-platform-engine='onnx-runtime']"),
    ).not.toBeNull();
    expect(
      document.querySelector("[data-cross-platform-model='pp-ocrv6-medium']"),
    ).not.toBeNull();
    expect(document.querySelector("[data-ocr-tester]")).not.toBeNull();
  });

  it("normalizes multimodal-status GET and action payloads at the boundary and guards hasActiveMultimodalJob", async () => {
    const normalizedNull = normalizeMultimodalStatus(null);
    expect(normalizedNull).toEqual({
      computer_id: "",
      online: false,
      available: false,
      engines: [],
      models: [],
      custom_models: [],
    });

    const normalizedMixed = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: "false",
      platform_supported: "false",
      engines: [
        null,
        "bad",
        [],
        { id: "mlx-audio" },
        {
          id: "mlx-video",
          name: 123,
          modality: "video",
          state: "absent",
          installed: false,
          can_install: false,
          supported: false,
          supported_platforms: [null, 42, "darwin/arm64", ""],
          version: 99,
          description: {},
        },
      ],
      models: [
        null,
        42,
        { id: "wan2.1-t2v-1.3b", engine: "mlx-video" },
        {
          id: "wan2.1-t2v-1.3b",
          name: "Wan2.1",
          engine: "mlx-video",
          modality: "video",
          state: "absent",
          installed: false,
          can_download: false,
          supported: false,
          supported_platforms: [null, "darwin/arm64"],
          upstream_repo_id: 12345,
          quantization: null,
        },
      ],
      custom_models: [null, "bad", { name: "missing-id" }],
      jobs: [
        null,
        "bad",
        [],
        { id: "job-1", action: "install", status: "running", phase: "venv" },
      ],
      host: {
        platform: "darwin",
        arch: 64,
        os_label: 123,
        engine_label: "Metal",
        gpus: [null, "bad", { name: "M4" }],
      },
    }) as LocalMultimodalStatusView & {
      host?: Record<string, unknown> | null;
      jobs?: unknown[];
    };

    expect(normalizedMixed.management_available).toBe(false);
    expect(normalizedMixed.platform_supported).toBe(false);
    expect(normalizedMixed.engines).toHaveLength(2);
    expect(normalizedMixed.engines?.[0]).toMatchObject({
      id: "mlx-audio",
      state: "absent",
      installed: false,
      can_install: false,
    });
    expect(normalizedMixed.engines?.[1]?.id).toBe("mlx-video");
    expect(normalizedMixed.engines?.[1]?.name).toBe("");
    expect(normalizedMixed.engines?.[1]?.version).toBeUndefined();
    expect(normalizedMixed.engines?.[1]?.supported_platforms).toEqual([
      "darwin/arm64",
    ]);
    expect(normalizedMixed.models).toHaveLength(1);
    expect(normalizedMixed.models?.[0]?.upstream_repo_id).toBeUndefined();
    expect(normalizedMixed.models?.[0]?.supported_platforms).toEqual([
      "darwin/arm64",
    ]);
    expect(normalizedMixed.custom_models).toEqual([]);
    expect(normalizedMixed.jobs).toEqual([
      { id: "job-1", action: "install", status: "running", phase: "venv" },
    ]);
    expect(normalizedMixed.host).toEqual({
      platform: "darwin",
      engine_label: "Metal",
      gpus: [{ name: "M4" }],
    });

    const normalizedBadHostAndNonArrays = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      engines: "not-an-array",
      models: { id: "bad" },
      custom_models: 123,
      jobs: "not-an-array",
      host: "darwin",
    }) as LocalMultimodalStatusView & {
      host?: Record<string, unknown> | null;
      jobs?: unknown[];
    };
    expect(normalizedBadHostAndNonArrays.engines).toEqual([]);
    expect(normalizedBadHostAndNonArrays.models).toEqual([]);
    expect(normalizedBadHostAndNonArrays.custom_models).toEqual([]);
    expect(normalizedBadHostAndNonArrays.jobs).toEqual([]);
    expect(normalizedBadHostAndNonArrays.host).toBeNull();

    const normalizedAction = normalizeMultimodalActionResponse({
      accepted: "false",
      status: {
        computer_id: computerId,
        online: true,
        available: true,
        engines: [null],
        models: [null],
        jobs: [null],
      },
    });
    expect(normalizedAction.accepted).toBe(false);
    expect(normalizedAction.status.engines).toEqual([]);
    expect(normalizedAction.status.models).toEqual([]);

    // Direct defensive guards in hasActiveMultimodalJob on unnormalized payloads.
    expect(hasActiveMultimodalJob(undefined)).toBe(false);
    expect(hasActiveMultimodalJob(parseMalformedStatus("null"))).toBe(false);
    expect(
      hasActiveMultimodalJob(
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            engines: [null, "bad"],
            models: [null, 42],
            jobs: [null, "bad"],
          }),
        ),
      ),
    ).toBe(false);
    expect(
      hasActiveMultimodalJob(
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            engines: "bad",
            models: {},
            jobs: "bad",
          }),
        ),
      ),
    ).toBe(false);
    expect(hasActiveMultimodalJob(normalizedMixed)).toBe(true);
    expect(
      hasActiveMultimodalJob(
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: "false",
            engines: [{ id: "omlx", state: "installing" }],
          }),
        ),
      ),
    ).toBe(false);

    // Boundary normalization through real queryFn and actOnLocalComputerMultimodal.
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", `${root}local-models/multimodal-status`, () =>
        Response.json({
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines: [null, "bad"],
          models: [null, 42],
          jobs: [null],
          host: "invalid",
        }),
      )
      .on("POST", `${root}local-models/multimodal-actions`, () =>
        Response.json({
          accepted: true,
          status: {
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [null],
            models: [null],
            jobs: [null],
            host: { platform: "darwin", arch: 64 },
          },
        }),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fetched = await queryClient.fetchQuery(
      localMultimodalStatusQueryOptions(runtime.client, tenantId, computerId),
    );
    expect(fetched.engines).toEqual([]);
    expect(fetched.models).toEqual([]);
    expect(
      (
        fetched as LocalMultimodalStatusView & {
          host?: unknown;
          jobs?: unknown;
        }
      ).jobs,
    ).toEqual([]);
    expect(
      (
        fetched as LocalMultimodalStatusView & {
          host?: unknown;
          jobs?: unknown;
        }
      ).host,
    ).toBeNull();

    const acted = await actOnLocalComputerMultimodal(
      runtime.client,
      tenantId,
      computerId,
      { action: "install", target_id: "omlx", target_type: "engine" },
    );
    expect(acted.accepted).toBe(true);
    expect(acted.status.engines).toEqual([]);
    expect(acted.status.models).toEqual([]);
    expect(
      (
        acted.status as LocalMultimodalStatusView & {
          host?: Record<string, unknown> | null;
        }
      ).host,
    ).toEqual({ platform: "darwin" });
  });

  it("mounts Local Models page without throwing on malformed [null] multimodal-status GET and direct cache injection", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const computer = {
      computer_id: computerId,
      display_name: "Mac Studio",
      status: "online" as const,
      host: appleHost,
    };
    runtime.seed.localComputers = [
      { ...runtime.seed.localComputers[0]!, ...computer },
    ];
    runtime.server
      .on("GET", `${root}local-models`, () =>
        macView({ computer, models: [], viewer_is_owner: true }),
      )
      .on("POST", `${root}local-models`, ({ params }) =>
        Response.json(
          { action: "refresh", computer_id: params.computerId },
          { status: 202 },
        ),
      )
      .on("GET", `${root}model-source`, () => ({
        computer_id: computerId,
        online: true,
        viewer_is_owner: true,
      }))
      .on("GET", `${root}local-models/hardware-accel`, () => ({
        available_providers: ["metal", "cpu"],
        computer_id: computerId,
        detected_backend: "metal",
        device_label: "Apple Silicon",
        effective_backend: "metal",
        enabled: true,
        online: true,
      }))
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        local_speech_enabled: false,
        local_speech_available: false,
        active_speech_provider: "cloud",
        soniox_key: { source: "none" },
        openai_key: { source: "none" },
        xai_key: { source: "none" },
      }))
      .on("GET", `${root}local-models/multimodal-status`, () =>
        Response.json({
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines: [null, "bad"],
          models: [null, 42],
          custom_models: [null],
          jobs: [null],
          host: "bad",
          arbiter: {
            safe_budget_bytes: 15 * 1024 ** 3,
            host_total_memory_bytes: 24 * 1024 ** 3,
            pinned_bytes: 0,
            loaded_llm_bytes: 0,
            active_multimodal_bytes: 0,
            active_leases: 0,
            exclusive_active: false,
            queued_waiters: 0,
            yielded_to_modality: 123,
            yielded_models: [null],
            onnx_active_models: [null],
            audio_active_models: [null],
          },
        }),
      );

    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId/settings/models",
          element: <ModelsPage initialTab="local" />,
        },
      ],
      { initialEntries: [`/t/${tenantId}/settings/models`] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ enabled: false }}>
            <RouterProvider router={router} />
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "Models" }),
    ).toBeVisible();

    await waitFor(() => {
      const cached = queryClient.getQueryData<LocalMultimodalStatusView>(
        localMultimodalStatusQueryKey(tenantId, computerId),
      );
      expect(cached?.available).toBe(true);
      expect(cached?.engines).toEqual([]);
      expect(cached?.models).toEqual([]);
      expect(cached?.custom_models).toEqual([]);
    });

    const customAngleTab = () =>
      document.querySelector<HTMLElement>("[data-angle-tab='custom']");

    await waitFor(() => {
      expect(customAngleTab()).toHaveTextContent(/0/);
    });

    // Inject unnormalized malformed cache data directly to verify defensive
    // normalization inside local-models-page.tsx itself, awaiting observable
    // UI transitions (0 -> 1 -> 0) after each cache injection.
    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [null],
            models: [null],
            custom_models: [
              null,
              {
                id: "custom-injected-1",
                name: "Injected Custom",
                state: "installed",
                installed: true,
              },
            ],
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(customAngleTab()).toHaveTextContent(/1/);
    });

    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [null],
            models: [null],
            custom_models: "not-an-array",
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(customAngleTab()).toHaveTextContent(/0/);
    });
    expect(
      await screen.findByRole("heading", { name: "Models" }),
    ).toBeVisible();
  });

  it("handles non-string computer.host.arch (64) and null without throwing across voice-models-enhanced and Voice settings", async () => {
    expect(
      appleSiliconSupport({
        platform: "darwin",
        arch: 64 as unknown as string,
      }),
    ).toBeUndefined();
    expect(
      appleSiliconSupport({
        platform: "darwin",
        arch: null,
      }),
    ).toBeUndefined();
    expect(
      appleSiliconSupport({
        platform: 123 as unknown as string,
        os: "darwin",
        arch: "arm64",
      }),
    ).toBe(true);
    expect(
      appleSiliconSupport({
        platform: "windows",
        arch: 64 as unknown as string,
      }),
    ).toBe(false);
    expect(
      isHostAppleSilicon({
        platform: "darwin",
        arch: 64 as unknown as string,
      }),
    ).toBe(false);
    expect(
      isPhase3VoiceModelSupportedOnHost(asrId, {
        platform: "darwin",
        arch: 64 as unknown as string,
      }),
    ).toBe(false);

    for (const archOverride of [64, null] as const) {
      setupVoiceSettings({
        getMultimodalPayload: () => ({
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines: [validMlxEngine],
          models: [validAsrCatalogModel, validTtsCatalogModel],
        }),
        hostOverride: {
          ...appleHost,
          arch: archOverride,
        },
      });

      const asrButton = await screen.findByRole("button", {
        name: /Download Qwen3-ASR/,
      });
      const ttsButton = await screen.findByRole("button", {
        name: /Download Qwen3-TTS/,
      });
      expect(asrButton).toBeDisabled();
      expect(ttsButton).toBeDisabled();
      expect(asrButton).toHaveAccessibleDescription(/reported its chip/);
      expect(ttsButton).toHaveAccessibleDescription(/reported its chip/);
      cleanup();
    }
  });

  it("renders unsupported items with supported_platforms: [null] and numeric upstream_repo_id without throwing", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const malformedCatalog = parseMalformedStatus(
      JSON.stringify({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        ocr: {
          installed: "false",
          engine_ready: false,
          model_installed: false,
          running: false,
          active_provider: 123,
        },
        engines: [
          {
            id: "mlx-video",
            name: "MLX Video",
            modality: "video",
            state: "absent",
            origin: "none",
            installed: false,
            running: false,
            supported: false,
            supported_platforms: [null],
            unsupported_reason: 404,
            can_install: false,
            can_uninstall: false,
            supports_service_control: false,
          },
          {
            id: "mflux",
            name: "mflux",
            modality: "image",
            state: "absent",
            origin: "none",
            installed: false,
            running: false,
            supported: false,
            supported_platforms: [null, "darwin/arm64"],
            can_install: false,
            can_uninstall: false,
            supports_service_control: false,
          },
          {
            id: "onnx-runtime",
            name: "ONNX Runtime",
            modality: "ocr",
            state: "absent",
            origin: "none",
            installed: false,
            running: false,
            supported: false,
            supported_platforms: [null],
            unsupported_reason: 99,
            can_install: false,
            can_uninstall: false,
            supports_service_control: false,
          },
        ],
        models: [
          {
            id: "wan2.1-t2v-1.3b",
            name: "Wan2.1",
            engine: "mlx-video",
            modality: "video",
            role: "video",
            license: "Apache-2.0",
            quantization: "4-bit",
            repo_id: "wan/repo",
            upstream_repo_id: 12345,
            disk_bytes: 0,
            estimated_disk_bytes: 2_000_000_000,
            estimated_peak_bytes: 6_000_000_000,
            state: "absent",
            origin: "none",
            installed: false,
            can_download: false,
            can_remove: false,
            resident: false,
            supports_edit: false,
            requires_exclusive_lease: true,
            supported: false,
            supported_platforms: [null],
          },
          {
            id: "flux2-klein-4b",
            name: "FLUX.2 Klein 4B",
            engine: "mflux",
            modality: "image",
            role: "image",
            license: "Apache-2.0",
            quantization: "4-bit",
            repo_id: "flux/repo",
            upstream_repo_id: 67890,
            disk_bytes: 0,
            estimated_disk_bytes: 4_000_000_000,
            estimated_peak_bytes: 10_000_000_000,
            state: "absent",
            origin: "none",
            installed: false,
            can_download: true,
            can_remove: false,
            resident: false,
            supports_edit: false,
            requires_exclusive_lease: false,
            supported: true,
          },
        ],
      }),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="all"
              liveStatus={malformedCatalog}
              offline={false}
              readOnly={false}
            />
            <OcrTesterCard
              computerId={computerId}
              liveStatus={malformedCatalog}
              offline={false}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      document.querySelector("[data-cross-platform-engine='mlx-video']"),
    ).not.toBeNull();
    expect(
      document.querySelector("[data-cross-platform-engine='mflux']"),
    ).not.toBeNull();
    expect(
      document.querySelector("[data-cross-platform-model='wan2.1-t2v-1.3b']"),
    ).not.toBeNull();
    expect(
      document.querySelector("[data-cross-platform-model='flux2-klein-4b']"),
    ).not.toBeNull();
    expect(document.querySelector("[data-ocr-tester-setup]")).not.toBeNull();
  });

  it("excludes id-less TTS rows from useVoiceModelCounts so counts match rendered voiceInventoryItems", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        local_speech_enabled: true,
        local_speech_available: true,
        active_speech_provider: "local",
        soniox_key: { source: "none" },
        openai_key: { source: "none" },
        xai_key: { source: "none" },
      }))
      .on("GET", `${root}local-speech`, () =>
        Response.json({
          computer: {
            computer_id: computerId,
            display_name: "Mac Studio",
            status: "online",
            host: appleHost,
          },
          available: true,
          viewer_is_owner: true,
          models: [
            null,
            { state: "idle", engine: "mlx-audio" },
            {
              id: asrId,
              name: asrId,
              state: "idle",
              engine: "mlx-audio",
              disk_size_bytes: 2_467_900_000,
              gpu_supported: true,
              languages: ["en", "zh"],
            },
          ],
        }),
      )
      .on("GET", `${root}local-tts`, () =>
        Response.json({
          computer: {
            computer_id: computerId,
            display_name: "Mac Studio",
            status: "online",
            host: appleHost,
          },
          available: true,
          viewer_is_owner: true,
          models: [
            null,
            { state: "idle", engine: "sherpa-onnx" },
            { id: "", state: "loaded", engine: "sherpa-onnx" },
            { id: 42, state: "idle", engine: "sherpa-onnx" },
            {
              id: "lx-kokoro-v1.1-multi",
              name: "Kokoro",
              state: "idle",
              engine: "sherpa-onnx",
              disk_size_bytes: 300_000_000,
              gpu_supported: false,
              languages: ["en", "zh"],
              voices: [],
            },
            {
              id: ttsId,
              name: ttsId,
              state: "absent",
              engine: "mlx-audio",
              disk_size_bytes: 1_973_600_000,
              gpu_supported: true,
              languages: ["en", "zh"],
              voices: [],
            },
          ],
        }),
      );

    function CountsProbe() {
      const counts = useVoiceModelCounts({
        computerId,
        enabled: true,
        tenantId,
      });
      return (
        <output data-testid="voice-counts">
          {`${counts.asrInstalled}/${String(counts.asrTotal)}|${counts.ttsInstalled}/${String(counts.ttsTotal)}`}
        </output>
      );
    }

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CountsProbe />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("voice-counts")).toHaveTextContent("1/1|1/2");
    });
  });

  it("ignores partial same-ID engine/model rows before valid entries so valid rows win", async () => {
    const { queryClient } = setupVoiceSettings({
      getMultimodalPayload: () => ({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [
          { id: "mlx-audio" },
          { id: "mlx-audio", state: "absent" },
          validMlxEngine,
        ],
        models: [
          { id: asrId },
          { id: asrId, engine: "mlx-audio" },
          validAsrCatalogModel,
          { id: ttsId, engine: "mlx-audio", state: "absent" },
          validTtsCatalogModel,
        ],
      }),
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    const ttsButton = await screen.findByRole("button", {
      name: /Download Qwen3-TTS/,
    });

    await waitFor(() => expect(asrButton).toBeEnabled());
    await waitFor(() => expect(ttsButton).toBeEnabled());

    // First transition to disabled using only partial entries, then inject
    // unnormalized cache data where partial entries precede valid same-ID rows
    // and await the observable disabled -> enabled UI transition.
    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [{ id: "mlx-audio" }],
            models: [
              { id: asrId, engine: "mlx-audio" },
              { id: ttsId, engine: "mlx-audio" },
            ],
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(asrButton).toBeDisabled();
      expect(ttsButton).toBeDisabled();
    });

    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [{ id: "mlx-audio" }, validMlxEngine],
            models: [
              { id: asrId, engine: "mlx-audio" },
              validAsrCatalogModel,
              { id: ttsId, engine: "mlx-audio" },
              validTtsCatalogModel,
            ],
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(asrButton).toBeEnabled();
      expect(ttsButton).toBeEnabled();
    });
  });

  it.each([
    [
      "string 'false' on catalogModel.can_download",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: [
          {
            id: asrId,
            engine: "mlx-audio",
            state: "absent",
            installed: false,
            can_download: "false",
            supported: true,
          },
          {
            id: ttsId,
            engine: "mlx-audio",
            state: "absent",
            installed: false,
            can_download: "false",
            supported: true,
          },
        ],
      },
    ],
    [
      "string 'false' on engine.can_install",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [
          {
            id: "mlx-audio",
            state: "absent",
            installed: false,
            can_install: "false",
            supported: true,
          },
        ],
        models: [validAsrCatalogModel, validTtsCatalogModel],
      },
    ],
    [
      "string 'false' on catalogModel.installed",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: [
          {
            id: asrId,
            engine: "mlx-audio",
            state: "absent",
            installed: "false",
            can_download: true,
            supported: true,
          },
          {
            id: ttsId,
            engine: "mlx-audio",
            state: "absent",
            installed: "false",
            can_download: true,
            supported: true,
          },
        ],
      },
    ],
    [
      "string 'false' on management_available",
      {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: "false",
        engines: [validMlxEngine],
        models: [validAsrCatalogModel, validTtsCatalogModel],
      },
    ],
  ] as const)(
    "never treats %s as enabling downloads (via HTTP or direct cache)",
    async (_label, payload) => {
      const { queryClient } = setupVoiceSettings({
        getMultimodalPayload: () => payload,
      });

      const asrButton = await screen.findByRole("button", {
        name: /Download Qwen3-ASR/,
      });
      const ttsButton = await screen.findByRole("button", {
        name: /Download Qwen3-TTS/,
      });

      await waitFor(() => {
        expect(asrButton).toBeDisabled();
        expect(ttsButton).toBeDisabled();
      });
      expect(
        await screen.findByRole("button", { name: /Check again.*Qwen3-ASR/ }),
      ).toBeVisible();

      // Transition to enabled first, then inject the unnormalized string-"false"
      // payload straight into cache and await the observable enabled -> disabled transition.
      act(() => {
        queryClient.setQueryData(
          localMultimodalStatusQueryKey(tenantId, computerId),
          {
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [validMlxEngine],
            models: [validAsrCatalogModel, validTtsCatalogModel],
          },
        );
      });

      await waitFor(() => {
        expect(asrButton).toBeEnabled();
        expect(ttsButton).toBeEnabled();
      });

      act(() => {
        queryClient.setQueryData(
          localMultimodalStatusQueryKey(tenantId, computerId),
          parseMalformedStatus(JSON.stringify(payload)),
        );
      });

      await waitFor(() => {
        expect(asrButton).toBeDisabled();
        expect(ttsButton).toBeDisabled();
      });
      expect(
        await screen.findByRole("button", { name: /Check again.*Qwen3-ASR/ }),
      ).toBeVisible();
    },
  );

  it("preserves denial rows with non-boolean can_install/can_download instead of dropping them (P2-1)", () => {
    const normalized = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        { id: "paddleocr", supported: false, can_install: "false" },
        { id: "onnx-runtime", supported: false, can_install: "false" },
      ],
      models: [
        { id: "ocr-model", supported: false, can_download: "false" },
        {
          id: "pp-ocrv6-medium",
          modality: "ocr",
          supported: false,
          can_download: "false",
        },
      ],
    });

    expect(normalized.engines).toHaveLength(2);
    expect(normalized.engines?.[0]).toMatchObject({
      id: "paddleocr",
      supported: false,
      can_install: false,
      installed: false,
    });
    expect(normalized.engines?.[1]).toMatchObject({
      id: "onnx-runtime",
      supported: false,
      can_install: false,
      installed: false,
    });
    expect(normalized.models).toHaveLength(2);
    expect(normalized.models?.[0]).toMatchObject({
      id: "ocr-model",
      supported: false,
      can_download: false,
      installed: false,
    });
    expect(normalized.models?.[1]).toMatchObject({
      id: "pp-ocrv6-medium",
      modality: "ocr",
      supported: false,
      can_download: false,
      installed: false,
    });

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Engine denial row preserved so OcrTesterCard does NOT default-allow install.
    const deniedEngineStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [{ id: "onnx-runtime", supported: false, can_install: "false" }],
      models: [],
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={deniedEngineStatus}
              offline={false}
              onManageAction={() => undefined}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-ocr-tester-setup]")).not.toBeNull();
    expect(
      document.querySelector("[data-ocr-setup-disabled-reason]"),
    ).not.toBeNull();
    const installButton = screen.getByRole("button", {
      name: /Install ONNX Runtime/i,
    });
    expect(installButton).toBeDisabled();

    // Model denial row preserved so OcrTesterCard does NOT default-allow download.
    const deniedModelStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        {
          id: "onnx-runtime",
          name: "ONNX Runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_install: false,
          supported: true,
        },
      ],
      models: [
        {
          id: "ocr-model",
          modality: "ocr",
          supported: false,
          can_download: "false",
        },
      ],
    });

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={deniedModelStatus}
              offline={false}
              onManageAction={() => undefined}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-ocr-tester-setup]")).not.toBeNull();
    expect(
      document.querySelector("[data-ocr-setup-disabled-reason]"),
    ).not.toBeNull();
    const downloadButton = screen.getByRole("button", {
      name: /Download PP-OCRv6/i,
    });
    expect(downloadButton).toBeDisabled();
  });

  it("preserves undefined for missing or non-boolean OCR readiness fields so OcrTesterCard fallback keeps installed OCR usable (P2-2)", () => {
    const partialOcrStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      ocr: {
        active_provider: "CoreMLExecutionProvider",
        model: "pp-ocrv6-medium",
      },
      engines: [
        {
          id: "onnx-runtime",
          name: "ONNX Runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_install: false,
          supported: true,
        },
      ],
      models: [
        {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_download: false,
          supported: true,
        },
      ],
    });

    expect(partialOcrStatus.ocr?.installed).toBeUndefined();
    expect(partialOcrStatus.ocr?.engine_ready).toBeUndefined();
    expect(partialOcrStatus.ocr?.model_installed).toBeUndefined();
    expect(partialOcrStatus.ocr?.running).toBeUndefined();
    expect(partialOcrStatus.ocr?.active_provider).toBe(
      "CoreMLExecutionProvider",
    );

    const invalidBooleanOcr = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      ocr: {
        installed: "true",
        engine_ready: 1,
        model_installed: null,
        running: "false",
      },
    });
    expect(invalidBooleanOcr.ocr?.installed).toBeUndefined();
    expect(invalidBooleanOcr.ocr?.engine_ready).toBeUndefined();
    expect(invalidBooleanOcr.ocr?.model_installed).toBeUndefined();
    expect(invalidBooleanOcr.ocr?.running).toBeUndefined();

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={partialOcrStatus}
              offline={false}
              onManageAction={() => undefined}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-ocr-tester]")).not.toBeNull();
    expect(document.querySelector("[data-ocr-tester-setup]")).toBeNull();
  });

  it("unifies supported: null handling and same-ID precedence across normalizer and useVoiceDownload (P3-1)", async () => {
    const normalizedSameId = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        { id: "x", supported: null },
        {
          id: "x",
          supported: true,
          can_install: true,
          installed: false,
          state: "absent",
        },
        {
          id: "mlx-audio",
          supported: null,
          state: "installed",
          installed: true,
          can_install: false,
        },
        {
          id: "mlx-audio",
          supported: true,
          can_install: true,
          installed: false,
          state: "absent",
        },
      ],
      models: [
        {
          id: asrId,
          engine: "mlx-audio",
          supported: null,
          state: "absent",
          installed: false,
          can_download: true,
        },
        validAsrCatalogModel,
      ],
    });

    expect(normalizedSameId.engines).toHaveLength(2);
    expect(normalizedSameId.engines?.[0]).toMatchObject({
      id: "x",
      supported: true,
      can_install: true,
      installed: false,
      state: "absent",
    });
    expect(normalizedSameId.engines?.[1]).toMatchObject({
      id: "mlx-audio",
      supported: true,
      can_install: true,
      installed: false,
      state: "absent",
    });
    expect(normalizedSameId.models).toHaveLength(1);
    expect(normalizedSameId.models?.[0]).toMatchObject({
      id: asrId,
      supported: true,
      can_download: true,
      installed: false,
      state: "absent",
    });

    // A sole supported: null row fails closed consistently (supported: false, can_install: false).
    const normalizedSoleNullSupported = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        {
          id: "mlx-audio",
          supported: null,
          state: "absent",
          installed: false,
          can_install: true,
        },
      ],
      models: [validAsrCatalogModel],
    });
    expect(normalizedSoleNullSupported.engines?.[0]).toMatchObject({
      id: "mlx-audio",
      supported: false,
      can_install: false,
    });

    // Verify end-to-end consistency in useVoiceDownload across HTTP and direct cache injection.
    const { queryClient } = setupVoiceSettings({
      getMultimodalPayload: () => ({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [
          { id: "mlx-audio", supported: null },
          {
            id: "mlx-audio",
            supported: true,
            can_install: true,
            installed: false,
            state: "absent",
          },
        ],
        models: [
          { id: asrId, engine: "mlx-audio", supported: null },
          validAsrCatalogModel,
          { id: ttsId, engine: "mlx-audio", supported: null },
          validTtsCatalogModel,
        ],
      }),
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    const ttsButton = await screen.findByRole("button", {
      name: /Download Qwen3-TTS/,
    });

    await waitFor(() => {
      expect(asrButton).toBeEnabled();
      expect(ttsButton).toBeEnabled();
    });
    expect(asrButton).toHaveAccessibleDescription(/installed with the model/);

    // Direct cache injection of sole supported: null row disables consistently with normalizer.
    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [
              {
                id: "mlx-audio",
                supported: null,
                state: "installed",
                installed: true,
                can_install: false,
              },
            ],
            models: [validAsrCatalogModel, validTtsCatalogModel],
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(asrButton).toBeDisabled();
      expect(ttsButton).toBeDisabled();
    });

    // Direct cache injection with earlier supported: null row + later valid row recovers cleanly.
    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [
              {
                id: "mlx-audio",
                supported: null,
                state: "installed",
                installed: true,
                can_install: false,
              },
              {
                id: "mlx-audio",
                supported: true,
                can_install: true,
                installed: false,
                state: "absent",
              },
            ],
            models: [
              {
                id: asrId,
                engine: "mlx-audio",
                supported: null,
                state: "absent",
                installed: false,
                can_download: true,
              },
              validAsrCatalogModel,
              validTtsCatalogModel,
            ],
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(asrButton).toBeEnabled();
      expect(ttsButton).toBeEnabled();
    });
  });

  it("preserves undefined for missing pinned_bytes instead of coercing to 0 so FLUX stays soft_yield under 15.5 GiB + 5 GiB LLM (P3-2)", () => {
    const llm = localModel({
      fit: "unified",
      id: "qwen3.5-7b",
      memory_bytes: gb(5),
      name: "Qwen3.5-7B",
      pool: "unified",
      state: "loaded",
    });
    const view = macView({
      computer: {
        computer_id: computerId,
        display_name: "Mac Studio",
        host: {
          ...appleHost,
          ram_total_bytes: gb(24),
        },
        status: "online",
      },
      models: [modelView(llm)],
      pools: [
        memoryPool("unified", 15.5, [{ gb: 5, id: llm.id, name: llm.name }]),
      ],
    });

    const missingPinnedStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      platform_supported: true,
      arbiter: {
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
        host_total_memory_bytes: 24 * GIB,
        loaded_llm_bytes: 5 * GIB,
        active_multimodal_bytes: 0,
        active_leases: 0,
        exclusive_active: false,
        queued_waiters: 0,
      },
    });

    expect(missingPinnedStatus.arbiter?.pinned_bytes).toBeUndefined();
    expect(missingPinnedStatus.arbiter?.pinned_resident_bytes).toBeUndefined();
    expect(missingPinnedStatus.arbiter?.onnx_resident_bytes).toBeUndefined();
    expect(missingPinnedStatus.arbiter?.audio_resident_bytes).toBeUndefined();

    const missingPinnedBudget = computeUnifiedMultimodalBudget(
      view,
      missingPinnedStatus,
    );
    expect(missingPinnedBudget?.imagePresets[0].id).toBe("flux2-klein-4b");
    expect(missingPinnedBudget?.imagePresets[0].strategy).toBe("soft_yield");

    // Non-finite or negative pinned_bytes also remain undefined (not coerced to 0).
    for (const invalidPinned of [
      null,
      "0",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
    ]) {
      const normalized = normalizeMultimodalStatus({
        computer_id: computerId,
        online: true,
        available: true,
        arbiter: {
          safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
          host_total_memory_bytes: 24 * GIB,
          pinned_bytes: invalidPinned,
          loaded_llm_bytes: 5 * GIB,
        },
      });
      expect(normalized.arbiter?.pinned_bytes).toBeUndefined();
      expect(
        computeUnifiedMultimodalBudget(view, normalized)?.imagePresets[0]
          .strategy,
      ).toBe("soft_yield");
    }

    // Explicit pinned_bytes: 0 is preserved and evaluates FLUX (0 + 5 + 10.5 <= 15.5) as coexist.
    const explicitZeroStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      platform_supported: true,
      arbiter: {
        safe_budget_bytes: DEFAULT_24GB_SAFE_CEILING_BYTES,
        host_total_memory_bytes: 24 * GIB,
        pinned_bytes: 0,
        loaded_llm_bytes: 5 * GIB,
        active_multimodal_bytes: 0,
        active_leases: 0,
        exclusive_active: false,
        queued_waiters: 0,
      },
    });
    expect(explicitZeroStatus.arbiter?.pinned_bytes).toBe(0);
    expect(
      computeUnifiedMultimodalBudget(view, explicitZeroStatus)?.imagePresets[0]
        .strategy,
    ).toBe("coexist");
  });

  it("keeps rapid Check again clicks single-flight while a recheck probe is in flight", async () => {
    let payload: unknown = {
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [null],
      models: [validAsrCatalogModel, validTtsCatalogModel],
    };
    let resolveSecondProbe: (() => void) | null = null;
    let probeCount = 0;

    const { getMultimodalProbes } = setupVoiceSettings({
      getMultimodalPayload: () => payload,
      onMultimodalProbe: () => {
        probeCount += 1;
        if (probeCount === 2) {
          return new Promise<void>((resolve) => {
            resolveSecondProbe = resolve;
          });
        }
        return undefined;
      },
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    const ttsButton = await screen.findByRole("button", {
      name: /Download Qwen3-TTS/,
    });
    await waitFor(() =>
      expect(asrButton).toHaveAccessibleDescription(/can’t be installed/),
    );
    expect(getMultimodalProbes()).toBe(1);

    const checkAgainAsr = await screen.findByRole("button", {
      name: /Check again.*Qwen3-ASR/,
    });
    const checkAgainTts = await screen.findByRole("button", {
      name: /Check again.*Qwen3-TTS/,
    });

    payload = {
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [validMlxEngine],
      models: [validAsrCatalogModel, validTtsCatalogModel],
    };

    // Rapid double-click across both controls before the first recheck settles.
    fireEvent.click(checkAgainAsr);
    fireEvent.click(checkAgainTts);

    await waitFor(() => expect(getMultimodalProbes()).toBe(2));
    expect(resolveSecondProbe).not.toBeNull();
    expect(asrButton).toBeDisabled();

    act(() => {
      resolveSecondProbe?.();
    });

    await waitFor(() => expect(asrButton).toBeEnabled());
    await waitFor(() => expect(ttsButton).toBeEnabled());
    expect(getMultimodalProbes()).toBe(2);
  });

  it("prevents partial junk OCR rows ahead of installed PP-OCRv6 from hijacking selection or disabling OcrTesterCard (R3 P2-1)", async () => {
    const installedOnnxEngine = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_install: false,
      supported: true,
    };
    const installedPPOCRv6 = {
      id: "pp-ocrv6-medium",
      name: "PP-OCRv6 Medium",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };
    const runtime = createTestTeamHubRuntime();
    let seenOcrModel: string | undefined;
    runtime.server.on("POST", `${root}local-models/ocr`, ({ body }) => {
      const payload = body as { model?: string };
      seenOcrModel = payload.model;
      return {
        latency_ms: 14,
        lines: [{ bbox: [[0, 0]], confidence: 0.99, text: "Hello OCR" }],
        model: payload.model ?? "",
        provider: "CoreMLExecutionProvider",
        text: "Hello OCR",
      };
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const junkAheadStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [installedOnnxEngine],
      models: [{ id: "junk", modality: "ocr" }, installedPPOCRv6],
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={junkAheadStatus}
              offline={false}
              onManageAction={() => undefined}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-ocr-tester]")).not.toBeNull();
    expect(document.querySelector("[data-ocr-tester-setup]")).toBeNull();
    const fileInput = document.querySelector<HTMLInputElement>(
      "[data-ocr-file-input]",
    );
    expect(fileInput).not.toBeNull();
    const sampleFile = new File(["fake-png-bytes"], "sample.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput!, { target: { files: [sampleFile] } });

    const runButton = await screen.findByRole("button", {
      name: /Recognize text/i,
    });
    expect(runButton).toBeEnabled();
    fireEvent.click(runButton);

    await waitFor(() => {
      expect(seenOcrModel).toBe("pp-ocrv6-medium");
      expect(
        document.querySelector("[data-ocr-result-text]")?.textContent,
      ).toBe("Hello OCR");
    });

    // Also verify non-canonical installed OCR model beats a preceding partial junk row.
    const otherInstalledStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [installedOnnxEngine],
      models: [
        { id: "junk", modality: "ocr" },
        {
          id: "custom-ocr-v2",
          name: "Custom OCR v2",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_download: false,
          can_remove: true,
          supported: true,
        },
      ],
    });

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={otherInstalledStatus}
              offline={false}
              onManageAction={() => undefined}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-ocr-tester]")).not.toBeNull();
    expect(document.querySelector("[data-ocr-tester-setup]")).toBeNull();

    // When not installed yet, a partial junk row ahead of downloadable PP-OCRv6 must not disable or hijack Download.
    const manageActions: unknown[] = [];
    const downloadableStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [installedOnnxEngine],
      models: [
        { id: "junk", modality: "ocr" },
        {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "absent",
          installed: false,
          can_download: true,
          can_remove: false,
          supported: true,
        },
      ],
    });

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={downloadableStatus}
              offline={false}
              onManageAction={(req) => {
                manageActions.push(req);
              }}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-ocr-tester-setup]")).not.toBeNull();
    const downloadButton = screen.getByRole("button", {
      name: /Download PP-OCRv6/i,
    });
    expect(downloadButton).toBeEnabled();
    fireEvent.click(downloadButton);
    expect(manageActions).toEqual([
      {
        action: "download",
        target_id: "pp-ocrv6-medium",
        target_type: "model",
      },
    ]);
  });

  it("forces can_remove and can_uninstall to false when state is missing or busy and blocks destructive UI actions (R3 P2-2)", () => {
    const partialRow = {
      id: "x",
      installed: true,
      can_remove: true,
      can_uninstall: true,
    };
    const normalizedMissingState = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        partialRow,
        {
          id: "busy-eng",
          state: "installing",
          installed: true,
          can_uninstall: true,
        },
        {
          id: "loading-eng",
          state: "loading",
          installed: true,
          can_uninstall: true,
        },
        {
          id: "job-eng",
          state: "installed",
          installed: true,
          can_uninstall: true,
          job: {
            id: "j1",
            action: "uninstall",
            status: "running",
            phase: "rm",
          },
        },
        {
          id: "valid-eng",
          state: "installed",
          installed: true,
          can_uninstall: true,
        },
      ],
      models: [
        partialRow,
        {
          id: "busy-mdl",
          engine: "onnx-runtime",
          state: "downloading",
          installed: true,
          can_remove: true,
        },
        {
          id: "loading-mdl",
          engine: "onnx-runtime",
          state: "loading",
          installed: true,
          can_remove: true,
        },
        {
          id: "job-mdl",
          engine: "onnx-runtime",
          state: "installed",
          installed: true,
          can_remove: true,
          job: { id: "j2", action: "remove", status: "running", phase: "rm" },
        },
        {
          id: "valid-mdl",
          engine: "onnx-runtime",
          state: "installed",
          installed: true,
          can_remove: true,
        },
      ],
      custom_models: [partialRow],
    });

    expect(normalizedMissingState.engines?.[0]).toMatchObject({
      id: "x",
      state: "absent",
      installed: true,
      can_uninstall: false,
    });
    expect(normalizedMissingState.engines?.[1]?.can_uninstall).toBe(false);
    expect(normalizedMissingState.engines?.[2]?.can_uninstall).toBe(false);
    expect(normalizedMissingState.engines?.[3]?.can_uninstall).toBe(false);
    expect(normalizedMissingState.engines?.[4]?.can_uninstall).toBe(true);

    expect(normalizedMissingState.models?.[0]).toMatchObject({
      id: "x",
      state: "absent",
      installed: true,
      can_remove: false,
    });
    expect(normalizedMissingState.models?.[1]?.can_remove).toBe(false);
    expect(normalizedMissingState.models?.[2]?.can_remove).toBe(false);
    expect(normalizedMissingState.models?.[3]?.can_remove).toBe(false);
    expect(normalizedMissingState.models?.[4]?.can_remove).toBe(true);
    expect(normalizedMissingState.custom_models?.[0]?.can_remove).toBe(false);

    // Also verify MultiAngleMultimodalPanel blocks destructive buttons even on unnormalized partial/busy rows.
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const manageActions: unknown[] = [];

    const unnormalizedPartialStatus = parseMalformedStatus(
      JSON.stringify({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [
          {
            id: "onnx-runtime",
            name: "ONNX Missing State",
            modality: "ocr",
            installed: true,
            can_uninstall: true,
          },
          {
            id: "mflux",
            name: "mflux Loading",
            modality: "image",
            state: "loading",
            installed: true,
            can_uninstall: true,
          },
          {
            id: "mlx-video",
            name: "mlx-video Absent",
            modality: "video",
            state: "absent",
            installed: true,
            can_uninstall: true,
          },
        ],
        models: [
          {
            id: "x",
            name: "Model Missing State",
            engine: "onnx-runtime",
            modality: "ocr",
            installed: true,
            can_remove: true,
          },
          {
            id: "y",
            name: "Model Downloading",
            engine: "onnx-runtime",
            modality: "ocr",
            state: "downloading",
            installed: true,
            can_remove: true,
          },
          {
            id: "z",
            name: "Model Loading",
            engine: "onnx-runtime",
            modality: "ocr",
            state: "loading",
            installed: true,
            can_remove: true,
          },
        ],
      }),
    );

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="all"
              liveStatus={unnormalizedPartialStatus}
              offline={false}
              onManageAction={(req) => {
                manageActions.push(req);
              }}
              readOnly={false}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: /Uninstall/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove/i })).toBeNull();
    expect(manageActions).toEqual([]);

    // Valid installed rows still allow Uninstall and Remove cleanly.
    const validDestructiveStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        {
          id: "onnx-runtime",
          name: "ONNX Runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_install: false,
          can_uninstall: true,
          supported: true,
        },
      ],
      models: [
        {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_download: false,
          can_remove: true,
          supported: true,
        },
      ],
    });

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="all"
              liveStatus={validDestructiveStatus}
              offline={false}
              onManageAction={(req) => {
                manageActions.push(req);
              }}
              readOnly={false}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Uninstall ONNX Runtime/i }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Remove PP-OCRv6 Medium/i }),
    );
    expect(manageActions).toEqual([
      {
        action: "uninstall",
        target_id: "onnx-runtime",
        target_type: "engine",
      },
      {
        action: "remove",
        target_id: "pp-ocrv6-medium",
        target_type: "model",
      },
    ]);
  });

  it("keys model deduplication by (engine, id) so wrong-engine rows never clobber valid mlx-audio rows (R3 P3-1)", async () => {
    const wrongEngineAsrRow = {
      id: asrId,
      engine: "wrong-engine",
      state: "absent",
      installed: false,
      can_download: false,
      supported: false,
    };
    const wrongEngineTtsRow = {
      id: ttsId,
      engine: "wrong-engine",
      state: "installed",
      installed: true,
      can_download: false,
      supported: false,
    };

    const normalized = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [validMlxEngine],
      models: [
        wrongEngineAsrRow,
        validAsrCatalogModel,
        wrongEngineTtsRow,
        validTtsCatalogModel,
      ],
    });

    expect(normalized.models).toHaveLength(4);
    expect(
      normalized.models?.find(
        (item) => item.id === asrId && item.engine === "mlx-audio",
      ),
    ).toMatchObject({
      id: asrId,
      engine: "mlx-audio",
      supported: true,
      can_download: true,
      state: "absent",
    });
    expect(
      normalized.models?.find(
        (item) => item.id === asrId && String(item.engine) === "wrong-engine",
      ),
    ).toMatchObject({
      id: asrId,
      engine: "wrong-engine",
      supported: false,
      can_download: false,
    });

    const { actions, queryClient } = setupVoiceSettings({
      getMultimodalPayload: () => ({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [validMlxEngine],
        models: [
          wrongEngineAsrRow,
          validAsrCatalogModel,
          wrongEngineTtsRow,
          validTtsCatalogModel,
        ],
      }),
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    const ttsButton = await screen.findByRole("button", {
      name: /Download Qwen3-TTS/,
    });

    await waitFor(() => {
      expect(asrButton).toBeEnabled();
      expect(ttsButton).toBeEnabled();
    });

    // Direct cache injection with unnormalized wrong-engine rows ahead of mlx-audio stays enabled.
    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        parseMalformedStatus(
          JSON.stringify({
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [validMlxEngine],
            models: [
              wrongEngineAsrRow,
              validAsrCatalogModel,
              wrongEngineTtsRow,
              validTtsCatalogModel,
            ],
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(asrButton).toBeEnabled();
      expect(ttsButton).toBeEnabled();
    });

    fireEvent.click(asrButton);
    await waitFor(() =>
      expect(actions).toContainEqual({
        path: "local-speech",
        computer: computerId,
        body: {
          action: "download",
          include_gpu_engine: true,
          model_id: asrId,
        },
      }),
    );
  });

  it("prefers active in-progress states over tied inert absent rows and preserves 1.5s polling (R3 P3-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    const options = localMultimodalStatusQueryOptions(
      runtime.client,
      tenantId,
      computerId,
    );
    const resolvePollingMs = (
      data: LocalMultimodalStatusView | undefined,
    ): number | false | undefined =>
      typeof options.refetchInterval === "function"
        ? options.refetchInterval({
            state: { data },
          } as Parameters<typeof options.refetchInterval>[0])
        : options.refetchInterval;

    // Equal-completeness complete model rows: absent before downloading -> downloading wins.
    const tiedModelDownloading = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [validMlxEngine],
      models: [
        {
          id: "m1",
          engine: "mlx-audio",
          state: "absent",
          installed: false,
          can_download: true,
          supported: true,
        },
        {
          id: "m1",
          engine: "mlx-audio",
          state: "downloading",
          installed: false,
          can_download: false,
          supported: true,
        },
      ],
    });
    expect(tiedModelDownloading.models).toHaveLength(1);
    expect(tiedModelDownloading.models?.[0]?.state).toBe("downloading");
    expect(hasActiveMultimodalJob(tiedModelDownloading)).toBe(true);
    expect(resolvePollingMs(tiedModelDownloading)).toBe(1_500);

    // Equal-completeness partial model rows: absent before downloading -> downloading wins.
    const tiedPartialModelDownloading = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      models: [
        { id: "m1", engine: "mlx-audio", state: "absent" },
        { id: "m1", engine: "mlx-audio", state: "downloading" },
      ],
    });
    expect(tiedPartialModelDownloading.models).toHaveLength(1);
    expect(tiedPartialModelDownloading.models?.[0]?.state).toBe("downloading");
    expect(hasActiveMultimodalJob(tiedPartialModelDownloading)).toBe(true);
    expect(resolvePollingMs(tiedPartialModelDownloading)).toBe(1_500);

    // Equal-completeness engine rows: absent before installing -> installing wins.
    const tiedEngineInstalling = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      engines: [
        {
          id: "mlx-audio",
          state: "absent",
          installed: false,
          can_install: true,
          supported: true,
        },
        {
          id: "mlx-audio",
          state: "installing",
          installed: false,
          can_install: false,
          supported: true,
        },
      ],
      models: [],
    });
    expect(tiedEngineInstalling.engines).toHaveLength(1);
    expect(tiedEngineInstalling.engines?.[0]?.state).toBe("installing");
    expect(hasActiveMultimodalJob(tiedEngineInstalling)).toBe(true);
    expect(resolvePollingMs(tiedEngineInstalling)).toBe(1_500);

    // Reverse order (downloading before absent) still preserves downloading.
    const reverseOrderDownloading = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      models: [
        {
          id: "m1",
          engine: "mlx-audio",
          state: "downloading",
          installed: false,
          can_download: false,
          supported: true,
        },
        {
          id: "m1",
          engine: "mlx-audio",
          state: "absent",
          installed: false,
          can_download: true,
          supported: true,
        },
      ],
    });
    expect(reverseOrderDownloading.models?.[0]?.state).toBe("downloading");
    expect(hasActiveMultimodalJob(reverseOrderDownloading)).toBe(true);
    expect(resolvePollingMs(reverseOrderDownloading)).toBe(1_500);

    // Tied row with running job beats inert absent row.
    const tiedRunningJob = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      models: [
        {
          id: "m1",
          engine: "mlx-audio",
          state: "absent",
          installed: false,
          can_download: true,
          supported: true,
        },
        {
          id: "m1",
          engine: "mlx-audio",
          state: "absent",
          installed: false,
          can_download: false,
          supported: true,
          job: {
            id: "job-active",
            action: "download",
            status: "running",
            phase: "downloading",
          },
        },
      ],
    });
    expect(tiedRunningJob.models?.[0]?.job?.status).toBe("running");
    expect(hasActiveMultimodalJob(tiedRunningJob)).toBe(true);
    expect(resolvePollingMs(tiedRunningJob)).toBe(1_500);

    // Inert absent-only payload keeps idle 10s polling.
    const inertStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      engines: [validMlxEngine],
      models: [validAsrCatalogModel],
    });
    expect(hasActiveMultimodalJob(inertStatus)).toBe(false);
    expect(resolvePollingMs(inertStatus)).toBe(10_000);
  });

  it("ignores non-OCR models even when ocr.model points to an installed ASR model in both orders (R4 P2-1)", async () => {
    const installedOnnxEngine = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_install: false,
      supported: true,
    };
    const installedPPOCRv6 = {
      id: "pp-ocrv6-medium",
      name: "PP-OCRv6 Medium",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };
    const installedAsr = {
      id: asrId,
      name: "Qwen3-ASR 0.6B",
      engine: "mlx-audio",
      modality: "audio",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };
    const installedEmbedding = {
      id: "qwen3-embedding-0.6b-onnx",
      name: "Qwen3 Embedding 0.6B ONNX",
      engine: "onnx-runtime",
      modality: "retrieval",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };

    const runtime = createTestTeamHubRuntime();
    const seenOcrModels: Array<string | undefined> = [];
    runtime.server.on("POST", `${root}local-models/ocr`, ({ body }) => {
      const payload = body as { model?: string };
      seenOcrModels.push(payload.model);
      return {
        latency_ms: 11,
        lines: [{ bbox: [[0, 0]], confidence: 0.99, text: "OCR OK" }],
        model: payload.model ?? "",
        provider: "CoreMLExecutionProvider",
        text: "OCR OK",
      };
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const dualOrderCases = [
      {
        designatedModel: installedAsr.id,
        models: [installedAsr, installedPPOCRv6],
      },
      {
        designatedModel: installedAsr.id,
        models: [installedPPOCRv6, installedAsr],
      },
      {
        designatedModel: installedEmbedding.id,
        models: [installedEmbedding, installedPPOCRv6],
      },
      {
        designatedModel: installedEmbedding.id,
        models: [installedPPOCRv6, installedEmbedding],
      },
    ];

    for (const [index, testCase] of dualOrderCases.entries()) {
      const status = normalizeMultimodalStatus({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        ocr: { model: testCase.designatedModel },
        engines: [installedOnnxEngine],
        models: testCase.models,
      });

      const { unmount } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <OcrTesterCard
                computerId={computerId}
                liveStatus={status}
                offline={false}
                onManageAction={() => undefined}
                onOpenVisionModels={() => undefined}
                readOnly={false}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(document.querySelector("[data-ocr-tester]")).not.toBeNull();
      const fileInput = document.querySelector<HTMLInputElement>(
        "[data-ocr-file-input]",
      );
      expect(fileInput).not.toBeNull();
      const sampleFile = new File(["fake-png"], `sample-${index}.png`, {
        type: "image/png",
      });
      fireEvent.change(fileInput!, { target: { files: [sampleFile] } });

      const runButton = await screen.findByRole("button", {
        name: /Recognize text/i,
      });
      fireEvent.click(runButton);

      await waitFor(() => {
        expect(seenOcrModels).toHaveLength(index + 1);
      });
      expect(seenOcrModels[index]).toBe("pp-ocrv6-medium");
      unmount();
    }

    // Without any OCR-modality model, a misconfigured ASR ocr.model must not mark OCR installed or hijack Download.
    const manageActions: unknown[] = [];
    const asrOnlyStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      ocr: { model: installedAsr.id },
      engines: [installedOnnxEngine],
      models: [installedAsr],
    });
    const { unmount: unmountAsrOnly } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={asrOnlyStatus}
              offline={false}
              onManageAction={(req) => {
                manageActions.push(req);
              }}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(document.querySelector("[data-ocr-tester-setup]")).not.toBeNull();
    expect(document.querySelector("[data-ocr-tester]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Download PP-OCRv6/i }));
    expect(manageActions).toEqual([
      {
        action: "download",
        target_id: "pp-ocrv6-medium",
        target_type: "model",
      },
    ]);
    unmountAsrOnly();

    // A valid designated OCR-modality model still wins over PP-OCRv6.
    const designatedOcrModel = {
      id: "custom-ocr-v2",
      name: "Custom OCR v2",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };
    const validDesignatedStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      ocr: { model: designatedOcrModel.id },
      engines: [installedOnnxEngine],
      models: [installedPPOCRv6, designatedOcrModel],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={validDesignatedStatus}
              offline={false}
              onManageAction={() => undefined}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const fileInput = document.querySelector<HTMLInputElement>(
      "[data-ocr-file-input]",
    );
    fireEvent.change(fileInput!, {
      target: {
        files: [
          new File(["fake-png"], "designated.png", { type: "image/png" }),
        ],
      },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /Recognize text/i }),
    );
    await waitFor(() => {
      expect(seenOcrModels).toHaveLength(dualOrderCases.length + 1);
    });
    expect(seenOcrModels.at(-1)).toBe("custom-ocr-v2");
  });

  it("blocks engine-less remove across all rows sharing a model or engine ID when any sibling row is busy or unknown/missing state in both orders (R4 P2-2)", () => {
    const wrongEngineInstalled = {
      id: "pp-ocrv6-medium",
      name: "PP-OCRv6 Medium",
      engine: "wrong-engine",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };
    const unrelatedInstalled = {
      id: "other-ocr-model",
      name: "Other OCR Model",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };

    const conflictingOnnxVariants: Array<{
      readonly label: string;
      readonly row: Record<string, unknown>;
    }> = [
      {
        label: "removing",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "removing",
          installed: true,
          can_download: false,
          can_remove: false,
          supported: true,
        },
      },
      {
        label: "downloading",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "downloading",
          installed: false,
          can_download: false,
          can_remove: false,
          supported: true,
        },
      },
      {
        label: "loading",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "loading",
          installed: true,
          can_remove: false,
        },
      },
      {
        label: "starting",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "starting",
          installed: true,
          can_remove: false,
        },
      },
      {
        label: "running job",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_remove: true,
          job: { id: "j-rm", action: "remove", status: "running", phase: "rm" },
        },
      },
      {
        label: "missing state",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          installed: true,
        },
      },
      {
        label: "unknown state",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "migrating",
          installed: true,
        },
      },
      {
        label: "cross-modality removing",
        row: {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "audio",
          state: "removing",
          installed: true,
          can_remove: false,
        },
      },
    ];

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    for (const variant of conflictingOnnxVariants) {
      const orders = [
        [wrongEngineInstalled, variant.row, unrelatedInstalled],
        [variant.row, wrongEngineInstalled, unrelatedInstalled],
      ];

      for (const models of orders) {
        const rawPayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines: [],
          models,
        };

        const normalized = normalizeMultimodalStatus(rawPayload);
        const targetRows = (normalized.models ?? []).filter(
          (mdl) => mdl.id === "pp-ocrv6-medium",
        );
        expect(targetRows.length, variant.label).toBeGreaterThanOrEqual(2);
        for (const row of targetRows) {
          expect(row.can_remove, variant.label).toBe(false);
        }
        expect(
          normalized.models?.find((mdl) => mdl.id === "other-ocr-model")
            ?.can_remove,
          variant.label,
        ).toBe(true);

        // Verify both normalized and raw unnormalized status block Remove in MultiAngleMultimodalPanel.
        for (const status of [
          normalized,
          parseMalformedStatus(JSON.stringify(rawPayload)),
        ]) {
          const manageActions: unknown[] = [];
          const { unmount } = render(
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <MemoryRouter>
                  <MultiAngleMultimodalPanel
                    focus="ocr"
                    liveStatus={status}
                    offline={false}
                    onManageAction={(req) => {
                      manageActions.push(req);
                    }}
                    readOnly={false}
                  />
                </MemoryRouter>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>,
          );

          expect(
            screen.queryByRole("button", { name: /Remove PP-OCRv6 Medium/i }),
            variant.label,
          ).toBeNull();
          const unrelatedRemoveButton = screen.getByRole("button", {
            name: /Remove Other OCR Model/i,
          });
          fireEvent.click(unrelatedRemoveButton);
          expect(manageActions, variant.label).toEqual([
            {
              action: "remove",
              target_id: "other-ocr-model",
              target_type: "model",
            },
          ]);
          unmount();
        }
      }
    }

    // Also verify conflicting duplicate engine rows block uninstall in both orders (normalized & unnormalized).
    const installedOnnx = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_install: false,
      can_uninstall: true,
      supported: true,
    };
    const conflictingEngines = [
      {
        id: "onnx-runtime",
        name: "ONNX Runtime",
        modality: "ocr",
        state: "uninstalling",
      },
      {
        id: "onnx-runtime",
        name: "ONNX Runtime",
        modality: "ocr",
        state: "starting",
      },
      {
        id: "onnx-runtime",
        name: "ONNX Runtime",
        modality: "ocr",
        installed: true,
      },
    ];
    for (const conflict of conflictingEngines) {
      for (const engines of [
        [installedOnnx, conflict],
        [conflict, installedOnnx],
      ]) {
        const rawEnginePayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines,
          models: [],
        };
        const normalizedEngineStatus =
          normalizeMultimodalStatus(rawEnginePayload);
        expect(normalizedEngineStatus.engines?.[0]?.can_uninstall).toBe(false);

        const unnormalizedEngineStatus = parseMalformedStatus(
          JSON.stringify(rawEnginePayload),
        );
        const { unmount } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <MultiAngleMultimodalPanel
                  focus="ocr"
                  liveStatus={unnormalizedEngineStatus}
                  offline={false}
                  onManageAction={() => undefined}
                  readOnly={false}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );
        expect(
          screen.queryByRole("button", { name: /Uninstall ONNX Runtime/i }),
        ).toBeNull();
        unmount();
      }
    }
  });

  it("ranks active busy states strictly above completeness score in both orders so complete absent rows never drop 1.5s polling (R4 P3)", () => {
    const runtime = createTestTeamHubRuntime();
    const options = localMultimodalStatusQueryOptions(
      runtime.client,
      tenantId,
      computerId,
    );
    const resolvePollingMs = (
      data: LocalMultimodalStatusView | undefined,
    ): number | false | undefined =>
      typeof options.refetchInterval === "function"
        ? options.refetchInterval({
            state: { data },
          } as Parameters<typeof options.refetchInterval>[0])
        : options.refetchInterval;

    const completeAbsentModel = {
      id: "m1",
      engine: "mlx-audio",
      state: "absent",
      installed: false,
      can_download: true,
      can_remove: false,
      supported: true,
    };
    const partialDownloadingModel = {
      id: "m1",
      engine: "mlx-audio",
      state: "downloading",
    };
    const partialRemovingModel = {
      id: "m1",
      engine: "mlx-audio",
      state: "removing",
    };
    const partialRunningJobModel = {
      id: "m1",
      engine: "mlx-audio",
      job: {
        id: "job-partial",
        action: "download",
        status: "running",
        phase: "downloading",
      },
    };
    const completeInstalledModel = {
      id: "m1",
      engine: "mlx-audio",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };

    // Dual-order: [completeAbsent, partialDownloading] and [partialDownloading, completeAbsent].
    for (const models of [
      [completeAbsentModel, partialDownloadingModel],
      [partialDownloadingModel, completeAbsentModel],
    ]) {
      const normalized = normalizeMultimodalStatus({
        computer_id: computerId,
        online: true,
        available: true,
        engines: [],
        models,
      });
      expect(normalized.models).toHaveLength(1);
      expect(normalized.models?.[0]?.state).toBe("downloading");
      expect(hasActiveMultimodalJob(normalized)).toBe(true);
      expect(resolvePollingMs(normalized)).toBe(1_500);
    }

    // Dual-order: partial removing beats both complete absent and complete installed.
    for (const baseline of [completeAbsentModel, completeInstalledModel]) {
      for (const models of [
        [baseline, partialRemovingModel],
        [partialRemovingModel, baseline],
      ]) {
        const normalized = normalizeMultimodalStatus({
          computer_id: computerId,
          online: true,
          available: true,
          engines: [],
          models,
        });
        expect(normalized.models).toHaveLength(1);
        expect(normalized.models?.[0]?.state).toBe("removing");
        expect(normalized.models?.[0]?.can_remove).toBe(false);
        expect(hasActiveMultimodalJob(normalized)).toBe(true);
        expect(resolvePollingMs(normalized)).toBe(1_500);
      }
    }

    // Dual-order: partial running job beats complete absent.
    for (const models of [
      [completeAbsentModel, partialRunningJobModel],
      [partialRunningJobModel, completeAbsentModel],
    ]) {
      const normalized = normalizeMultimodalStatus({
        computer_id: computerId,
        online: true,
        available: true,
        engines: [],
        models,
      });
      expect(normalized.models).toHaveLength(1);
      expect(normalized.models?.[0]?.job?.status).toBe("running");
      expect(hasActiveMultimodalJob(normalized)).toBe(true);
      expect(resolvePollingMs(normalized)).toBe(1_500);
    }

    // Dual-order: engine partial installing / uninstalling beats complete absent engine.
    const completeAbsentEngine = {
      id: "onnx-runtime",
      state: "absent",
      installed: false,
      can_install: true,
      can_uninstall: false,
      supported: true,
    };
    for (const activeState of ["installing", "uninstalling"] as const) {
      const partialActiveEngine = {
        id: "onnx-runtime",
        state: activeState,
      };
      for (const engines of [
        [completeAbsentEngine, partialActiveEngine],
        [partialActiveEngine, completeAbsentEngine],
      ]) {
        const normalized = normalizeMultimodalStatus({
          computer_id: computerId,
          online: true,
          available: true,
          engines,
          models: [],
        });
        expect(normalized.engines).toHaveLength(1);
        expect(normalized.engines?.[0]?.state).toBe(activeState);
        expect(hasActiveMultimodalJob(normalized)).toBe(true);
        expect(resolvePollingMs(normalized)).toBe(1_500);
      }
    }

    // Dual-order: recognized transition states (loading/starting) beat complete absent/installed,
    // while schema-valid downloading still beats non-schema loading with more fields.
    for (const transitionState of ["loading", "starting"] as const) {
      const partialTransition = {
        id: "m1",
        engine: "mlx-audio",
        state: transitionState,
      };
      for (const models of [
        [completeAbsentModel, partialTransition],
        [partialTransition, completeAbsentModel],
      ]) {
        const normalized = normalizeMultimodalStatus({
          computer_id: computerId,
          online: true,
          available: true,
          engines: [],
          models,
        });
        expect(normalized.models).toHaveLength(1);
        expect(normalized.models?.[0]?.can_download).toBe(false);
        expect(normalized.models?.[0]?.can_remove).toBe(false);
      }
    }

    const richerLoadingModel = {
      id: "m1",
      engine: "mlx-audio",
      state: "loading",
      installed: false,
      can_download: false,
      supported: true,
    };
    for (const models of [
      [richerLoadingModel, partialDownloadingModel],
      [partialDownloadingModel, richerLoadingModel],
    ]) {
      const normalized = normalizeMultimodalStatus({
        computer_id: computerId,
        online: true,
        available: true,
        engines: [],
        models,
      });
      expect(normalized.models).toHaveLength(1);
      expect(normalized.models?.[0]?.state).toBe("downloading");
      expect(hasActiveMultimodalJob(normalized)).toBe(true);
      expect(resolvePollingMs(normalized)).toBe(1_500);
    }

    // Among two active rows of equal active priority, the more complete row wins in both orders.
    const completeDownloadingModel = {
      id: "m1",
      engine: "mlx-audio",
      state: "downloading",
      installed: false,
      can_download: false,
      supported: true,
      job: {
        id: "job-rich",
        action: "download",
        status: "running",
        phase: "downloading",
        done_bytes: 50,
        total_bytes: 100,
      },
    };
    for (const models of [
      [partialDownloadingModel, completeDownloadingModel],
      [completeDownloadingModel, partialDownloadingModel],
    ]) {
      const normalized = normalizeMultimodalStatus({
        computer_id: computerId,
        online: true,
        available: true,
        engines: [],
        models,
      });
      expect(normalized.models).toHaveLength(1);
      expect(normalized.models?.[0]?.state).toBe("downloading");
      expect(normalized.models?.[0]?.job?.id).toBe("job-rich");
      expect(hasActiveMultimodalJob(normalized)).toBe(true);
      expect(resolvePollingMs(normalized)).toBe(1_500);
    }
  });

  it("blocks OcrTesterCard fallback download when any matching target row omits modality and is busy, unknown/missing state, or denied (R5 P2)", () => {
    const installedOnnxEngine = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_install: false,
      supported: true,
    };
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const restrictedCases: Array<{
      readonly expectBusyLoading?: boolean;
      readonly expectReason?: boolean;
      readonly label: string;
      readonly models: readonly Record<string, unknown>[];
    }> = [
      {
        label: "downloading without modality",
        expectBusyLoading: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "downloading",
          },
        ],
      },
      {
        label: "removing without modality",
        expectReason: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "removing",
          },
        ],
      },
      {
        label: "removing without modality even if can_download is true",
        expectReason: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "removing",
            installed: false,
            can_download: true,
            supported: true,
          },
        ],
      },
      {
        label: "denied supported=false and can_download=false without modality",
        expectReason: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            supported: false,
            can_download: false,
            unsupported_reason: "CPU lacks AVX2 instructions.",
          },
        ],
      },
      {
        label: "denied supported=false with absent state without modality",
        expectReason: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "absent",
            installed: false,
            supported: false,
            can_download: true,
          },
        ],
      },
      {
        label: "denied can_download=false with absent state without modality",
        expectReason: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "absent",
            installed: false,
            supported: true,
            can_download: false,
          },
        ],
      },
      {
        label: "installing state without modality",
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "installing",
          },
        ],
      },
      {
        label: "uninstalling state without modality",
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "uninstalling",
          },
        ],
      },
      {
        label: "loading state without modality",
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "loading",
          },
        ],
      },
      {
        label: "starting state without modality",
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "starting",
          },
        ],
      },
      {
        label: "unknown state without modality",
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "migrating",
          },
        ],
      },
      {
        label: "missing state without modality",
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
          },
        ],
      },
      {
        label: "running job without modality",
        expectBusyLoading: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            state: "absent",
            installed: false,
            supported: true,
            can_download: true,
            job: {
              id: "job-ocr-dl",
              action: "download",
              status: "running",
              phase: "downloading",
            },
          },
        ],
      },
      {
        label: "padded target ID downloading without modality",
        expectBusyLoading: true,
        models: [
          {
            id: " pp-ocrv6-medium ",
            engine: "onnx-runtime",
            state: "downloading",
          },
        ],
      },
      {
        label: "padded target ID denied without modality",
        expectReason: true,
        models: [
          {
            id: " pp-ocrv6-medium ",
            engine: "onnx-runtime",
            supported: false,
            can_download: false,
          },
        ],
      },
      {
        label:
          "valid downloadable OCR row paired with padded-ID removing sibling",
        expectReason: true,
        models: [
          {
            id: "pp-ocrv6-medium",
            engine: "onnx-runtime",
            modality: "ocr",
            state: "absent",
            installed: false,
            supported: true,
            can_download: true,
          },
          {
            id: " pp-ocrv6-medium ",
            engine: "onnx-runtime",
            state: "removing",
          },
        ],
      },
    ];

    for (const testCase of restrictedCases) {
      const rawPayload = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [installedOnnxEngine],
        models: testCase.models,
      };
      const statuses = [
        normalizeMultimodalStatus(rawPayload),
        parseMalformedStatus(JSON.stringify(rawPayload)),
      ];

      for (const status of statuses) {
        const manageActions: unknown[] = [];
        const { unmount } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <OcrTesterCard
                  computerId={computerId}
                  liveStatus={status}
                  offline={false}
                  onManageAction={(req) => {
                    manageActions.push(req);
                  }}
                  onOpenVisionModels={() => undefined}
                  readOnly={false}
                  tenantId={tenantId}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        expect(
          document.querySelector("[data-ocr-tester-setup]"),
          testCase.label,
        ).not.toBeNull();
        expect(
          document.querySelector("[data-ocr-tester]"),
          testCase.label,
        ).toBeNull();

        const downloadButton = screen.getByRole("button", {
          name: /Download PP-OCRv6/i,
        });
        expect(downloadButton, testCase.label).toBeDisabled();
        if (testCase.expectBusyLoading) {
          expect(downloadButton, testCase.label).toHaveAttribute(
            "aria-busy",
            "true",
          );
        }
        if (testCase.expectReason) {
          expect(
            document.querySelector("[data-ocr-setup-disabled-reason]"),
            testCase.label,
          ).not.toBeNull();
        }
        fireEvent.click(downloadButton);
        expect(manageActions, testCase.label).toEqual([]);
        unmount();
      }
    }

    // Positive control: downloadable OCR row without conflicting siblings still dispatches download.
    const validActions: unknown[] = [];
    const validDownloadStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [installedOnnxEngine],
      models: [
        {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "absent",
          installed: false,
          can_download: true,
          supported: true,
        },
      ],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={validDownloadStatus}
              offline={false}
              onManageAction={(req) => {
                validActions.push(req);
              }}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const enabledDownloadButton = screen.getByRole("button", {
      name: /Download PP-OCRv6/i,
    });
    expect(enabledDownloadButton).toBeEnabled();
    fireEvent.click(enabledDownloadButton);
    expect(validActions).toEqual([
      {
        action: "download",
        target_id: "pp-ocrv6-medium",
        target_type: "model",
      },
    ]);
  });

  it("trims padded target IDs when matching conflicting remove/uninstall and pending target keys (R5 P3)", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const unrelatedInstalledModel = {
      id: "m2",
      name: "Model Two",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };

    const paddedModelPairs: Array<{
      readonly conflictId: string;
      readonly installedId: string;
      readonly label: string;
    }> = [
      {
        label: "installed m1 vs padded removing ' m1 '",
        installedId: "m1",
        conflictId: " m1 ",
      },
      {
        label: "padded installed ' m1 ' vs removing m1",
        installedId: " m1 ",
        conflictId: "m1",
      },
      {
        label: "installed pp-ocrv6-medium vs padded ' pp-ocrv6-medium '",
        installedId: "pp-ocrv6-medium",
        conflictId: " pp-ocrv6-medium ",
      },
    ];

    const conflictShapes: Array<{
      readonly label: string;
      readonly patch: Record<string, unknown>;
    }> = [
      {
        label: "removing",
        patch: { state: "removing", installed: true, can_remove: false },
      },
      {
        label: "downloading",
        patch: { state: "downloading", installed: false, can_remove: false },
      },
      {
        label: "loading",
        patch: { state: "loading", installed: true, can_remove: false },
      },
      {
        label: "missing state",
        patch: { installed: true },
      },
      {
        label: "unknown state",
        patch: { state: "migrating", installed: true },
      },
      {
        label: "running job",
        patch: {
          state: "installed",
          installed: true,
          can_remove: true,
          job: {
            id: "j-pad",
            action: "remove",
            status: "running",
            phase: "rm",
          },
        },
      },
    ];

    for (const pair of paddedModelPairs) {
      for (const shape of conflictShapes) {
        const installedRow = {
          id: pair.installedId,
          name: "Target Model",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "installed",
          installed: true,
          can_download: false,
          can_remove: true,
          supported: true,
        };
        const conflictRow = {
          id: pair.conflictId,
          name: "Target Model",
          engine: "wrong-engine",
          modality: "ocr",
          ...shape.patch,
        };

        for (const models of [
          [installedRow, conflictRow, unrelatedInstalledModel],
          [conflictRow, installedRow, unrelatedInstalledModel],
        ]) {
          const rawPayload = {
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [],
            models,
          };
          const normalized = normalizeMultimodalStatus(rawPayload);
          const matchingRows = (normalized.models ?? []).filter(
            (mdl) => mdl.id.trim() === pair.installedId.trim(),
          );
          expect(
            matchingRows.length,
            `${pair.label} (${shape.label})`,
          ).toBeGreaterThanOrEqual(2);
          for (const row of matchingRows) {
            expect(row.can_remove, `${pair.label} (${shape.label})`).toBe(
              false,
            );
          }
          expect(
            normalized.models?.find((mdl) => mdl.id === "m2")?.can_remove,
            `${pair.label} (${shape.label})`,
          ).toBe(true);

          for (const status of [
            normalized,
            parseMalformedStatus(JSON.stringify(rawPayload)),
          ]) {
            const manageActions: unknown[] = [];
            const { unmount } = render(
              <QueryClientProvider client={queryClient}>
                <TeamHubRuntimeProvider runtime={runtime}>
                  <MemoryRouter>
                    <MultiAngleMultimodalPanel
                      focus="ocr"
                      liveStatus={status}
                      offline={false}
                      onManageAction={(req) => {
                        manageActions.push(req);
                      }}
                      readOnly={false}
                    />
                  </MemoryRouter>
                </TeamHubRuntimeProvider>
              </QueryClientProvider>,
            );

            expect(
              screen.queryByRole("button", { name: /Remove Target Model/i }),
              `${pair.label} (${shape.label})`,
            ).toBeNull();
            fireEvent.click(
              screen.getByRole("button", { name: /Remove Model Two/i }),
            );
            expect(manageActions, `${pair.label} (${shape.label})`).toEqual([
              {
                action: "remove",
                target_id: "m2",
                target_type: "model",
              },
            ]);
            unmount();
          }
        }
      }
    }

    // Padded engine IDs also block uninstall across normalized and unnormalized payloads.
    const paddedEnginePairs = [
      { installedId: "onnx-runtime", conflictId: " onnx-runtime " },
      { installedId: " onnx-runtime ", conflictId: "onnx-runtime" },
    ];
    for (const pair of paddedEnginePairs) {
      const installedEngine = {
        id: pair.installedId,
        name: "ONNX Runtime",
        modality: "ocr",
        state: "installed",
        installed: true,
        can_install: false,
        can_uninstall: true,
        supported: true,
      };
      const conflictingEngine = {
        id: pair.conflictId,
        name: "ONNX Runtime",
        modality: "ocr",
        state: "uninstalling",
      };
      for (const engines of [
        [installedEngine, conflictingEngine],
        [conflictingEngine, installedEngine],
      ]) {
        const rawPayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines,
          models: [],
        };
        const normalized = normalizeMultimodalStatus(rawPayload);
        for (const row of normalized.engines ?? []) {
          expect(row.can_uninstall).toBe(false);
        }

        for (const status of [
          normalized,
          parseMalformedStatus(JSON.stringify(rawPayload)),
        ]) {
          const { unmount } = render(
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <MemoryRouter>
                  <MultiAngleMultimodalPanel
                    focus="ocr"
                    liveStatus={status}
                    offline={false}
                    onManageAction={() => undefined}
                    readOnly={false}
                  />
                </MemoryRouter>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>,
          );
          expect(
            screen.queryByRole("button", { name: /Uninstall ONNX Runtime/i }),
          ).toBeNull();
          unmount();
        }
      }
    }

    // Padded pendingTargetKey disables matching model remove button identically.
    const pendingRawStatus = parseMalformedStatus(
      JSON.stringify({
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [],
        models: [
          {
            id: " m1 ",
            name: "Pending Model",
            engine: "onnx-runtime",
            modality: "ocr",
            state: "installed",
            installed: true,
            can_download: false,
            can_remove: true,
            supported: true,
          },
        ],
      }),
    );
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="ocr"
              liveStatus={pendingRawStatus}
              offline={false}
              onManageAction={() => undefined}
              pendingTargetKey="model:m1"
              readOnly={false}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const pendingRemoveButton = screen.getByRole("button", {
      name: /Remove Pending Model/i,
    });
    expect(pendingRemoveButton).toBeDisabled();
    expect(pendingRemoveButton).toHaveAttribute("aria-busy", "true");
  });

  it("preserves per-target download restrictions across same-(engine, id) dedup in both orders for raw, GET, re-normalized, and POST payloads (R6 P2)", () => {
    const installedOnnxEngine = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_install: false,
      supported: true,
    };
    const permissiveNoModality = {
      id: "pp-ocrv6-medium",
      engine: "onnx-runtime",
      state: "absent",
      installed: false,
      supported: true,
      can_download: true,
    };
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const restrictedSiblings: Array<{
      readonly expectBusyLoading?: boolean;
      readonly expectReasonText?: string;
      readonly label: string;
      readonly row: Record<string, unknown>;
    }> = [
      {
        label: "can_download: false",
        expectReasonText: "Mirror disabled.",
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "absent",
          installed: false,
          supported: true,
          can_download: false,
          unsupported_reason: "Mirror disabled.",
        },
      },
      {
        label: "can_download: 'false'",
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "absent",
          installed: false,
          supported: true,
          can_download: "false",
        },
      },
      {
        label: "supported: false",
        expectReasonText: "CPU lacks AVX2.",
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "absent",
          installed: false,
          supported: false,
          can_download: true,
          unsupported_reason: "CPU lacks AVX2.",
        },
      },
      {
        label: "supported: 'false'",
        expectReasonText: "Unsupported GPU.",
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "absent",
          installed: false,
          supported: "false",
          can_download: true,
          unsupported_reason: "Unsupported GPU.",
        },
      },
      {
        label: "unknown state 'migrating'",
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "migrating",
          installed: false,
          supported: true,
          can_download: true,
        },
      },
      {
        label: "missing state undefined",
        expectReasonText: "Awaiting catalog sync.",
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: undefined,
          installed: false,
          supported: true,
          can_download: true,
          unsupported_reason: "Awaiting catalog sync.",
        },
      },
      {
        label: "busy state 'downloading'",
        expectBusyLoading: true,
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "downloading",
          installed: false,
          supported: true,
          can_download: true,
        },
      },
      {
        label: "busy state 'removing'",
        row: {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "removing",
          installed: false,
          supported: true,
          can_download: true,
        },
      },
    ];

    const assertOcrDownloadBlocked = (
      status: LocalMultimodalStatusView,
      contextLabel: string,
      options: {
        readonly expectBusyLoading?: boolean;
        readonly expectReasonText?: string;
      },
    ) => {
      const manageActions: unknown[] = [];
      const { unmount } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <OcrTesterCard
                computerId={computerId}
                liveStatus={status}
                offline={false}
                onManageAction={(req) => {
                  manageActions.push(req);
                }}
                onOpenVisionModels={() => undefined}
                readOnly={false}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        document.querySelector("[data-ocr-tester-setup]"),
        contextLabel,
      ).not.toBeNull();
      expect(
        document.querySelector("[data-ocr-tester]"),
        contextLabel,
      ).toBeNull();

      const downloadButton = screen.getByRole("button", {
        name: /Download PP-OCRv6/i,
      });
      expect(downloadButton, contextLabel).toBeDisabled();
      if (options.expectBusyLoading) {
        expect(downloadButton, contextLabel).toHaveAttribute(
          "aria-busy",
          "true",
        );
      } else {
        const reasonEl = document.querySelector(
          "[data-ocr-setup-disabled-reason]",
        );
        expect(reasonEl, contextLabel).not.toBeNull();
        if (options.expectReasonText) {
          expect(reasonEl?.textContent, contextLabel).toBe(
            options.expectReasonText,
          );
        }
      }
      fireEvent.click(downloadButton);
      expect(manageActions, contextLabel).toEqual([]);
      unmount();
    };

    for (const restricted of restrictedSiblings) {
      const rowOrders: Array<{
        readonly models: readonly Record<string, unknown>[];
        readonly orderLabel: string;
      }> = [
        {
          orderLabel: "[permissive, restricted]",
          models: [permissiveNoModality, restricted.row],
        },
        {
          orderLabel: "[restricted, permissive]",
          models: [restricted.row, permissiveNoModality],
        },
      ];

      for (const { models, orderLabel } of rowOrders) {
        const rawPayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines: [installedOnnxEngine],
          models,
        };
        const getNormalized = normalizeMultimodalStatus(rawPayload);
        const pageRenormalized = normalizeMultimodalStatus(getNormalized);
        const postNormalized = normalizeMultimodalActionResponse({
          accepted: true,
          status: rawPayload,
        }).status;
        const rawUnnormalized = parseMalformedStatus(
          JSON.stringify(rawPayload),
        );

        for (const [stage, status] of [
          ["raw", rawUnnormalized],
          ["GET", getNormalized],
          ["GET->page", pageRenormalized],
          ["POST", postNormalized],
        ] as const) {
          assertOcrDownloadBlocked(
            status,
            `${restricted.label} ${orderLabel} (${stage})`,
            {
              expectBusyLoading: restricted.expectBusyLoading,
              expectReasonText: restricted.expectReasonText,
            },
          );
        }
      }
    }

    // Single-row unknown or missing state with can_download: true must also fail closed on both can_download and can_remove.
    for (const [label, singleRow] of [
      [
        "single unknown state 'migrating'",
        {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: "migrating",
          installed: true,
          supported: true,
          can_download: true,
          can_remove: true,
        },
      ],
      [
        "single missing state undefined",
        {
          id: "pp-ocrv6-medium",
          engine: "onnx-runtime",
          state: undefined,
          installed: true,
          supported: true,
          can_download: true,
          can_remove: true,
        },
      ],
    ] as const) {
      const rawPayload = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [installedOnnxEngine],
        models: [singleRow],
      };
      const getNormalized = normalizeMultimodalStatus(rawPayload);
      const postNormalized = normalizeMultimodalActionResponse({
        accepted: true,
        status: rawPayload,
      }).status;
      expect(getNormalized.models?.[0]?.can_download, label).toBe(false);
      expect(getNormalized.models?.[0]?.can_remove, label).toBe(false);
      expect(postNormalized.models?.[0]?.can_download, label).toBe(false);
      expect(postNormalized.models?.[0]?.can_remove, label).toBe(false);

      assertOcrDownloadBlocked(
        parseMalformedStatus(JSON.stringify(rawPayload)),
        `${label} (raw)`,
        {},
      );
      assertOcrDownloadBlocked(getNormalized, `${label} (GET)`, {});
      assertOcrDownloadBlocked(postNormalized, `${label} (POST)`, {});
    }

    // Positive controls: a single healthy downloadable pp-ocrv6-medium row (with or without modality) still dispatches download.
    for (const [label, modelRow] of [
      [
        "single healthy OCR row with modality",
        {
          id: "pp-ocrv6-medium",
          name: "PP-OCRv6 Medium",
          engine: "onnx-runtime",
          modality: "ocr",
          state: "absent",
          installed: false,
          supported: true,
          can_download: true,
        },
      ],
      ["single healthy fallback row omitting modality", permissiveNoModality],
    ] as const) {
      const rawPayload = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [installedOnnxEngine],
        models: [modelRow],
      };
      for (const status of [
        parseMalformedStatus(JSON.stringify(rawPayload)),
        normalizeMultimodalStatus(rawPayload),
        normalizeMultimodalActionResponse({
          accepted: true,
          status: rawPayload,
        }).status,
      ]) {
        const actions: unknown[] = [];
        const { unmount } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <OcrTesterCard
                  computerId={computerId}
                  liveStatus={status}
                  offline={false}
                  onManageAction={(req) => {
                    actions.push(req);
                  }}
                  onOpenVisionModels={() => undefined}
                  readOnly={false}
                  tenantId={tenantId}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );
        const downloadButton = screen.getByRole("button", {
          name: /Download PP-OCRv6/i,
        });
        expect(downloadButton, label).toBeEnabled();
        fireEvent.click(downloadButton);
        expect(actions, label).toEqual([
          {
            action: "download",
            target_id: "pp-ocrv6-medium",
            target_type: "model",
          },
        ]);
        unmount();
      }
    }
  });

  it("matches Go strings.TrimSpace (strips U+0085 NEL and preserves U+FEFF BOM) across remove, uninstall, OCR download, and pending keys (R6 P3)", () => {
    // Direct parity checks against Go's unicode.IsSpace set.
    expect(trimMultimodalTargetId("\u0085pp-ocrv6-medium\u0085")).toBe(
      "pp-ocrv6-medium",
    );
    expect(
      trimMultimodalTargetId(
        "\u0085\t \n\r\u00a0\u3000onnx-runtime\u2000\u202f\u0085",
      ),
    ).toBe("onnx-runtime");
    expect(trimMultimodalTargetId("\u0085\u0085")).toBe("");
    // U+FEFF (BOM) is trimmed by JS String.prototype.trim() but NOT by Go strings.TrimSpace.
    expect(trimMultimodalTargetId("\ufeffpp-ocrv6-medium\ufeff")).toBe(
      "\ufeffpp-ocrv6-medium\ufeff",
    );
    expect(trimMultimodalTargetId("\u0085\ufeffonnx-runtime\ufeff\u0085")).toBe(
      "\ufeffonnx-runtime\ufeff",
    );

    // Entries whose id consists solely of U+0085 are rejected as empty target IDs.
    const nelOnlyStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      engines: [{ id: "\u0085\u0085", state: "installed", installed: true }],
      models: [
        {
          id: "\u0085",
          engine: "onnx-runtime",
          state: "installed",
          installed: true,
        },
      ],
      custom_models: [{ id: "\u0085", state: "installed", installed: true }],
    });
    expect(nelOnlyStatus.engines).toEqual([]);
    expect(nelOnlyStatus.models).toEqual([]);
    expect(nelOnlyStatus.custom_models).toEqual([]);

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. U+0085-padded conflicting model blocks can_remove / Remove button in both orders.
    const installedModel = {
      id: "pp-ocrv6-medium",
      name: "PP-OCRv6 Medium",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_download: false,
      can_remove: true,
      supported: true,
    };
    const nelRemovingModel = {
      id: "\u0085pp-ocrv6-medium\u0085",
      name: "PP-OCRv6 Medium",
      engine: "wrong-engine",
      modality: "ocr",
      state: "removing",
      installed: true,
      can_remove: false,
    };
    for (const models of [
      [installedModel, nelRemovingModel],
      [nelRemovingModel, installedModel],
    ]) {
      const rawPayload = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines: [],
        models,
      };
      const normalized = normalizeMultimodalStatus(rawPayload);
      for (const row of normalized.models ?? []) {
        expect(row.can_remove).toBe(false);
      }
      for (const status of [
        normalized,
        parseMalformedStatus(JSON.stringify(rawPayload)),
      ]) {
        const { unmount } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <MultiAngleMultimodalPanel
                  focus="ocr"
                  liveStatus={status}
                  offline={false}
                  onManageAction={() => undefined}
                  readOnly={false}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );
        expect(
          screen.queryByRole("button", { name: /Remove PP-OCRv6 Medium/i }),
        ).toBeNull();
        unmount();
      }
    }

    // 2. U+0085-padded conflicting engine blocks can_uninstall / Uninstall button in both orders.
    const installedEngine = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_install: false,
      can_uninstall: true,
      supported: true,
    };
    const nelUninstallingEngine = {
      id: "\u0085onnx-runtime\u0085",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "uninstalling",
    };
    for (const engines of [
      [installedEngine, nelUninstallingEngine],
      [nelUninstallingEngine, installedEngine],
    ]) {
      const rawPayload = {
        computer_id: computerId,
        online: true,
        available: true,
        management_available: true,
        engines,
        models: [],
      };
      const normalized = normalizeMultimodalStatus(rawPayload);
      for (const row of normalized.engines ?? []) {
        expect(row.can_uninstall).toBe(false);
      }
      for (const status of [
        normalized,
        parseMalformedStatus(JSON.stringify(rawPayload)),
      ]) {
        const { unmount } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <MultiAngleMultimodalPanel
                  focus="ocr"
                  liveStatus={status}
                  offline={false}
                  onManageAction={() => undefined}
                  readOnly={false}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );
        expect(
          screen.queryByRole("button", { name: /Uninstall ONNX Runtime/i }),
        ).toBeNull();
        unmount();
      }
    }

    // 3. U+0085-padded busy/conflicting rows block OcrTesterCard duplicate download across raw, GET, and POST.
    const permissiveOcrRow = {
      id: "pp-ocrv6-medium",
      name: "PP-OCRv6 Medium",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "absent",
      installed: false,
      supported: true,
      can_download: true,
    };
    for (const [label, conflictRow, expectBusy] of [
      [
        "NEL-padded downloading sibling",
        {
          id: "\u0085pp-ocrv6-medium\u0085",
          engine: "onnx-runtime",
          state: "downloading",
        },
        true,
      ],
      [
        "NEL-padded removing sibling",
        {
          id: "\u0085pp-ocrv6-medium\u0085",
          engine: "onnx-runtime",
          state: "removing",
        },
        false,
      ],
      [
        "NEL-padded can_download: false sibling",
        {
          id: "\u0085pp-ocrv6-medium\u0085",
          engine: "onnx-runtime",
          state: "absent",
          installed: false,
          supported: true,
          can_download: false,
        },
        false,
      ],
    ] as const) {
      for (const models of [
        [permissiveOcrRow, conflictRow],
        [conflictRow, permissiveOcrRow],
      ]) {
        const rawPayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines: [installedEngine],
          models,
        };
        for (const status of [
          parseMalformedStatus(JSON.stringify(rawPayload)),
          normalizeMultimodalStatus(rawPayload),
          normalizeMultimodalActionResponse({
            accepted: true,
            status: rawPayload,
          }).status,
        ]) {
          const actions: unknown[] = [];
          const { unmount } = render(
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <MemoryRouter>
                  <OcrTesterCard
                    computerId={computerId}
                    liveStatus={status}
                    offline={false}
                    onManageAction={(req) => {
                      actions.push(req);
                    }}
                    onOpenVisionModels={() => undefined}
                    readOnly={false}
                    tenantId={tenantId}
                  />
                </MemoryRouter>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>,
          );
          const downloadButton = screen.getByRole("button", {
            name: /Download PP-OCRv6/i,
          });
          expect(downloadButton, label).toBeDisabled();
          if (expectBusy) {
            expect(downloadButton, label).toHaveAttribute("aria-busy", "true");
          }
          fireEvent.click(downloadButton);
          expect(actions, label).toEqual([]);
          unmount();
        }
      }
    }

    // 4. U+0085-padded pendingTargetKey disables matching OcrTesterCard download and MultiAngleMultimodalPanel remove/uninstall buttons.
    const cleanOcrDownloadStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [installedEngine],
      models: [permissiveOcrRow],
    });
    const ocrPendingActions: unknown[] = [];
    const { unmount: unmountOcrPending } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <OcrTesterCard
              computerId={computerId}
              liveStatus={cleanOcrDownloadStatus}
              offline={false}
              onManageAction={(req) => {
                ocrPendingActions.push(req);
              }}
              onOpenVisionModels={() => undefined}
              pendingTargetKey={"model:\u0085pp-ocrv6-medium\u0085"}
              readOnly={false}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const pendingOcrButton = screen.getByRole("button", {
      name: /Download PP-OCRv6/i,
    });
    expect(pendingOcrButton).toBeDisabled();
    expect(pendingOcrButton).toHaveAttribute("aria-busy", "true");
    fireEvent.click(pendingOcrButton);
    expect(ocrPendingActions).toEqual([]);
    unmountOcrPending();

    const cleanPanelStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        {
          ...installedEngine,
          id: "\u0085onnx-runtime\u0085",
        },
      ],
      models: [
        {
          ...installedModel,
          id: "\u0085pp-ocrv6-medium\u0085",
        },
      ],
    });
    const { rerender: rerenderPendingPanel } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="ocr"
              liveStatus={cleanPanelStatus}
              offline={false}
              onManageAction={() => undefined}
              pendingTargetKey="model:pp-ocrv6-medium"
              readOnly={false}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const nelPendingRemove = screen.getByRole("button", {
      name: /Remove PP-OCRv6 Medium/i,
    });
    expect(nelPendingRemove).toBeDisabled();
    expect(nelPendingRemove).toHaveAttribute("aria-busy", "true");

    rerenderPendingPanel(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MultiAngleMultimodalPanel
              focus="ocr"
              liveStatus={cleanPanelStatus}
              offline={false}
              onManageAction={() => undefined}
              pendingTargetKey="engine:onnx-runtime"
              readOnly={false}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const nelPendingUninstall = screen.getByRole("button", {
      name: /Uninstall ONNX Runtime/i,
    });
    expect(nelPendingUninstall).toBeDisabled();
    expect(nelPendingUninstall).toHaveAttribute("aria-busy", "true");
  });

  it("deduplicates padded partial voice model/engine rows with Go-trimmed keys so renormalization preserves can_download: true while keeping genuine denials blocked (R7 P2)", async () => {
    const paddingVariants: Array<{
      readonly engine: string;
      readonly idFor: (baseId: string) => string;
      readonly label: string;
    }> = [
      {
        label: "space-padded id",
        engine: "mlx-audio",
        idFor: (baseId) => ` ${baseId} `,
      },
      {
        label: "NEL-padded id",
        engine: "mlx-audio",
        idFor: (baseId) => `\u0085${baseId}\u0085`,
      },
      {
        label: "space-padded engine",
        engine: " mlx-audio ",
        idFor: (baseId) => baseId,
      },
      {
        label: "NEL-padded engine",
        engine: "\u0085mlx-audio\u0085",
        idFor: (baseId) => baseId,
      },
      {
        label: "space+NEL-padded id and engine",
        engine: "\u0085 mlx-audio \u0085",
        idFor: (baseId) => ` \u0085${baseId}\u0085 `,
      },
    ];

    const partialShapes: Array<{
      readonly label: string;
      readonly patch: Record<string, unknown>;
    }> = [
      {
        label: "state absent only (omits can_download)",
        patch: { state: "absent" },
      },
      {
        label:
          "state absent + installed false + supported true (omits can_download)",
        patch: { state: "absent", installed: false, supported: true },
      },
    ];

    for (const variant of paddingVariants) {
      for (const shape of partialShapes) {
        const partialAsr = {
          id: variant.idFor(asrId),
          engine: variant.engine,
          ...shape.patch,
        };
        const partialTts = {
          id: variant.idFor(ttsId),
          engine: variant.engine,
          ...shape.patch,
        };
        const partialEngine = {
          id: variant.idFor("mlx-audio"),
          state: "absent",
        };

        for (const [orderLabel, engines, models] of [
          [
            "[valid, partial]",
            [validMlxEngine, partialEngine],
            [
              validAsrCatalogModel,
              partialAsr,
              validTtsCatalogModel,
              partialTts,
            ],
          ],
          [
            "[partial, valid]",
            [partialEngine, validMlxEngine],
            [
              partialAsr,
              validAsrCatalogModel,
              partialTts,
              validTtsCatalogModel,
            ],
          ],
        ] as const) {
          const contextLabel = `${variant.label} / ${shape.label} / ${orderLabel}`;
          const rawPayload = {
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines,
            models,
          };

          const pass1 = normalizeMultimodalStatus(rawPayload);
          const pass2 = normalizeMultimodalStatus(pass1);
          const post1 = normalizeMultimodalActionResponse({
            accepted: true,
            status: rawPayload,
          }).status;
          const post2 = normalizeMultimodalStatus(post1);

          for (const [stage, status] of [
            ["pass1", pass1],
            ["pass2", pass2],
            ["post1", post1],
            ["post2", post2],
          ] as const) {
            expect(status.engines, `${contextLabel} (${stage})`).toHaveLength(
              1,
            );
            expect(
              status.engines?.[0],
              `${contextLabel} (${stage})`,
            ).toMatchObject({
              id: "mlx-audio",
              state: "installed",
              installed: true,
              can_install: false,
              supported: true,
            });
            expect(status.models, `${contextLabel} (${stage})`).toHaveLength(2);
            expect(
              status.models?.find(
                (item) => item.id === asrId && item.engine === "mlx-audio",
              ),
              `${contextLabel} (${stage})`,
            ).toMatchObject({
              id: asrId,
              engine: "mlx-audio",
              state: "absent",
              installed: false,
              can_download: true,
              supported: true,
            });
            expect(
              status.models?.find(
                (item) => item.id === ttsId && item.engine === "mlx-audio",
              ),
              `${contextLabel} (${stage})`,
            ).toMatchObject({
              id: ttsId,
              engine: "mlx-audio",
              state: "absent",
              installed: false,
              can_download: true,
              supported: true,
            });
          }

          // Strict renormalization idempotence across GET and POST passes.
          expect(pass2, contextLabel).toEqual(pass1);
          expect(post1, contextLabel).toEqual(pass1);
          expect(post2, contextLabel).toEqual(pass1);
        }
      }
    }

    // End-to-end useVoiceDownload GET + POST renormalization check: padded partial copies
    // ahead of valid rows must keep both ASR and TTS download buttons enabled and dispatch.
    const rawVoiceStatusWithPaddedPartials = {
      computer_id: computerId,
      online: true,
      available: true,
      management_available: true,
      engines: [
        { id: "\u0085mlx-audio\u0085", state: "absent" },
        validMlxEngine,
      ],
      models: [
        { id: ` ${asrId} `, engine: "mlx-audio", state: "absent" },
        validAsrCatalogModel,
        {
          id: `\u0085${ttsId}\u0085`,
          engine: "\u0085mlx-audio\u0085",
          state: "absent",
        },
        validTtsCatalogModel,
      ],
    };
    const { actions, queryClient } = setupVoiceSettings({
      getMultimodalPayload: () => rawVoiceStatusWithPaddedPartials,
    });

    const asrButton = await screen.findByRole("button", {
      name: /Download Qwen3-ASR/,
    });
    const ttsButton = await screen.findByRole("button", {
      name: /Download Qwen3-TTS/,
    });

    await waitFor(() => {
      expect(asrButton).toBeEnabled();
      expect(ttsButton).toBeEnabled();
    });

    // Simulate POST multimodal-actions response renormalization written back into query cache.
    const postRenormalized = normalizeMultimodalStatus(
      normalizeMultimodalActionResponse({
        accepted: true,
        status: rawVoiceStatusWithPaddedPartials,
      }).status,
    );
    act(() => {
      queryClient.setQueryData(
        localMultimodalStatusQueryKey(tenantId, computerId),
        postRenormalized,
      );
    });

    await waitFor(() => {
      expect(asrButton).toBeEnabled();
      expect(ttsButton).toBeEnabled();
    });

    fireEvent.click(asrButton);
    fireEvent.click(ttsButton);
    await waitFor(() => {
      expect(actions).toHaveLength(2);
    });

    cleanup();

    // Negative controls: genuine same-engine target denials (trimmed or space/NEL-padded)
    // must STILL force can_download: false across BOTH orders and BOTH normalization passes,
    // and keep useVoiceDownload blocked.
    const genuineVoiceDenials: Array<{
      readonly expectedState?: string;
      readonly label: string;
      readonly patch: Record<string, unknown>;
    }> = [
      {
        label: "explicit can_download: false",
        patch: {
          state: "absent",
          installed: false,
          can_download: false,
          supported: true,
        },
      },
      {
        label: "explicit can_download: 'false'",
        patch: {
          state: "absent",
          installed: false,
          can_download: "false",
          supported: true,
        },
      },
      {
        label: "explicit can_download: BOM+NEL 'false'",
        patch: {
          state: "absent",
          installed: false,
          can_download: "\ufeff\u0085false\u0085",
          supported: true,
        },
      },
      {
        label: "explicit supported: false",
        patch: {
          state: "absent",
          installed: false,
          can_download: true,
          supported: false,
          unsupported_reason: "Requires Metal 3.",
        },
      },
      {
        label: "explicit supported: 'false'",
        patch: {
          state: "absent",
          installed: false,
          can_download: true,
          supported: "\ufefffalse",
        },
      },
      {
        label: "unknown state 'migrating'",
        patch: {
          state: "migrating",
          installed: false,
          can_download: true,
          supported: true,
        },
      },
      {
        label: "busy state 'downloading'",
        expectedState: "downloading",
        patch: {
          state: "downloading",
          installed: false,
          can_download: true,
          supported: true,
        },
      },
      {
        label: "busy state BOM 'downloading'",
        expectedState: "downloading",
        patch: {
          state: "\ufeffdownloading",
          installed: false,
          can_download: true,
          supported: true,
        },
      },
      {
        label: "busy state NEL 'downloading'",
        expectedState: "downloading",
        patch: {
          state: "\u0085downloading",
          installed: false,
          can_download: true,
          supported: true,
        },
      },
      {
        label: "running job",
        patch: {
          state: "absent",
          installed: false,
          can_download: true,
          supported: true,
          job: {
            id: "j-voice",
            action: "download",
            status: "running",
            phase: "downloading",
          },
        },
      },
    ];

    for (const denial of genuineVoiceDenials) {
      for (const paddedId of [asrId, ` ${asrId} `, `\u0085${asrId}\u0085`]) {
        const deniedRow = {
          id: paddedId,
          engine: "mlx-audio",
          ...denial.patch,
        };
        for (const models of [
          [validAsrCatalogModel, deniedRow],
          [deniedRow, validAsrCatalogModel],
        ]) {
          const rawPayload = {
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: [validMlxEngine],
            models,
          };
          const pass1 = normalizeMultimodalStatus(rawPayload);
          const pass2 = normalizeMultimodalStatus(pass1);
          const post1 = normalizeMultimodalActionResponse({
            accepted: true,
            status: rawPayload,
          }).status;
          const post2 = normalizeMultimodalStatus(post1);

          expect(pass1.models, `${denial.label} (${paddedId})`).toHaveLength(1);
          expect(
            pass1.models?.[0]?.can_download,
            `${denial.label} (${paddedId})`,
          ).toBe(false);
          if (denial.expectedState) {
            expect(
              pass1.models?.[0]?.state,
              `${denial.label} (${paddedId})`,
            ).toBe(denial.expectedState);
          }
          expect(pass2, `${denial.label} (${paddedId})`).toEqual(pass1);
          expect(post1, `${denial.label} (${paddedId})`).toEqual(pass1);
          expect(post2, `${denial.label} (${paddedId})`).toEqual(pass1);
        }
      }
    }

    // Missing state sibling (trimmed or space/NEL-padded) still blocks OCR download via
    // download_blocked_model_ids across raw, GET, GET->page renormalization, and POST.
    const runtime = createTestTeamHubRuntime();
    const ocrQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const installedOnnxEngine = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "installed",
      installed: true,
      can_install: false,
      supported: true,
    };
    const permissiveOcrRow = {
      id: "pp-ocrv6-medium",
      name: "PP-OCRv6 Medium",
      engine: "onnx-runtime",
      modality: "ocr",
      state: "absent",
      installed: false,
      supported: true,
      can_download: true,
    };
    for (const missingStateSibling of [
      {
        id: " pp-ocrv6-medium ",
        engine: "onnx-runtime",
        state: undefined,
        installed: false,
        supported: true,
        can_download: true,
      },
      {
        id: "\u0085pp-ocrv6-medium\u0085",
        engine: "onnx-runtime",
        state: undefined,
        installed: false,
        supported: true,
        can_download: true,
      },
      {
        id: "\u0085pp-ocrv6-medium\u0085",
        engine: "wrong-engine",
        state: "absent",
        installed: false,
        supported: false,
        can_download: false,
      },
    ]) {
      for (const models of [
        [permissiveOcrRow, missingStateSibling],
        [missingStateSibling, permissiveOcrRow],
      ]) {
        const rawPayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines: [installedOnnxEngine],
          models,
        };
        const pass1 = normalizeMultimodalStatus(rawPayload);
        const pass2 = normalizeMultimodalStatus(pass1);
        const post1 = normalizeMultimodalActionResponse({
          accepted: true,
          status: rawPayload,
        }).status;
        expect(pass2).toEqual(pass1);
        expect(post1).toEqual(pass1);

        for (const status of [
          parseMalformedStatus(JSON.stringify(rawPayload)),
          pass1,
          pass2,
          post1,
        ]) {
          const ocrActions: unknown[] = [];
          const { unmount } = render(
            <QueryClientProvider client={ocrQueryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <MemoryRouter>
                  <OcrTesterCard
                    computerId={computerId}
                    liveStatus={status}
                    offline={false}
                    onManageAction={(req) => {
                      ocrActions.push(req);
                    }}
                    onOpenVisionModels={() => undefined}
                    readOnly={false}
                    tenantId={tenantId}
                  />
                </MemoryRouter>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>,
          );
          const downloadBtn = screen.getByRole("button", {
            name: /Download PP-OCRv6/i,
          });
          expect(downloadBtn).toBeDisabled();
          fireEvent.click(downloadBtn);
          expect(ocrActions).toEqual([]);
          unmount();
        }
      }
    }

    // Padded engine install denials still block onnx-runtime install across both orders and passes.
    const installableAbsentOnnx = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "absent",
      installed: false,
      can_install: true,
      can_uninstall: false,
      supported: true,
    };
    for (const deniedEngine of [
      {
        id: " onnx-runtime ",
        state: "absent",
        installed: false,
        can_install: false,
        supported: true,
      },
      {
        id: "\u0085onnx-runtime\u0085",
        state: "absent",
        installed: false,
        can_install: true,
        supported: false,
        unsupported_reason: "CPU lacks AVX2.",
      },
      {
        id: " onnx-runtime ",
        state: "migrating",
        installed: false,
        can_install: true,
        supported: true,
      },
    ]) {
      for (const engines of [
        [installableAbsentOnnx, deniedEngine],
        [deniedEngine, installableAbsentOnnx],
      ]) {
        const rawPayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines,
          models: [],
        };
        const pass1 = normalizeMultimodalStatus(rawPayload);
        const pass2 = normalizeMultimodalStatus(pass1);
        expect(pass1.engines).toHaveLength(1);
        expect(pass1.engines?.[0]?.can_install).toBe(false);
        expect(pass2).toEqual(pass1);
      }
    }
  });

  it("trims U+FEFF BOM and U+0085 NEL on state and boolean tokens while preserving U+FEFF in Go-matched target IDs (R7 P3)", () => {
    // Token trimming accepts both JS whitespace (including U+FEFF BOM) and U+0085 NEL.
    expect(trimMultimodalToken("\ufeffinstalling")).toBe("installing");
    expect(trimMultimodalToken("\u0085installing")).toBe("installing");
    expect(trimMultimodalToken(" \ufeff\u0085installing\u0085\ufeff ")).toBe(
      "installing",
    );
    expect(trimMultimodalToken("\ufefffalse\u0085")).toBe("false");

    // Target ID trimming preserves U+FEFF BOM and matches Go unicode.IsSpace across all 1,112,064 Unicode scalar values.
    expect(trimMultimodalTargetId("\ufeffpp-ocrv6-medium")).toBe(
      "\ufeffpp-ocrv6-medium",
    );
    expect(trimMultimodalTargetId("\ufeffonnx-runtime\ufeff")).toBe(
      "\ufeffonnx-runtime\ufeff",
    );
    expect(trimMultimodalTargetId("\u0085pp-ocrv6-medium\u0085")).toBe(
      "pp-ocrv6-medium",
    );
    const goUnicodeSpaces = new Set<number>([
      0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680,
      0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
      0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
    ]);
    let discrepancies = 0;
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      const trimmed = trimMultimodalTargetId(`${ch}x${ch}`);
      const expected = goUnicodeSpaces.has(cp) ? "x" : `${ch}x${ch}`;
      if (trimmed !== expected) {
        discrepancies += 1;
      }
    }
    expect(discrepancies).toBe(0);

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const installableAbsentOnnx = {
      id: "onnx-runtime",
      name: "ONNX Runtime",
      modality: "ocr",
      state: "absent",
      installed: false,
      can_install: true,
      can_uninstall: false,
      supported: true,
    };

    for (const [label, stateToken] of [
      ["BOM-prefixed installing", "\ufeffinstalling"],
      ["NEL-prefixed installing", "\u0085installing"],
      ["BOM+NEL-wrapped installing", " \ufeff\u0085installing\u0085\ufeff "],
    ] as const) {
      for (const siblingId of [
        "onnx-runtime",
        " onnx-runtime ",
        "\u0085onnx-runtime\u0085",
      ]) {
        const busySibling = {
          id: siblingId,
          state: stateToken,
        };
        for (const [orderLabel, engines] of [
          ["[installable, busy]", [installableAbsentOnnx, busySibling]],
          ["[busy, installable]", [busySibling, installableAbsentOnnx]],
        ] as const) {
          const rawPayload = {
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines,
            models: [],
          };
          const getNormalized = normalizeMultimodalStatus(rawPayload);
          const reNormalized = normalizeMultimodalStatus(getNormalized);
          const postNormalized = normalizeMultimodalActionResponse({
            accepted: true,
            status: rawPayload,
          }).status;

          const caseLabel = `${label} / id=${JSON.stringify(siblingId)} / ${orderLabel}`;
          expect(getNormalized.engines, caseLabel).toHaveLength(1);
          expect(getNormalized.engines?.[0]?.state, caseLabel).toBe(
            "installing",
          );
          expect(getNormalized.engines?.[0]?.can_install, caseLabel).toBe(
            false,
          );
          expect(getNormalized.engines?.[0]?.can_uninstall, caseLabel).toBe(
            false,
          );
          expect(hasActiveMultimodalJob(getNormalized), caseLabel).toBe(true);
          expect(reNormalized, caseLabel).toEqual(getNormalized);
          expect(postNormalized, caseLabel).toEqual(getNormalized);

          for (const [stage, status] of [
            ["raw", parseMalformedStatus(JSON.stringify(rawPayload))],
            ["GET", getNormalized],
            ["GET->page", reNormalized],
            ["POST", postNormalized],
          ] as const) {
            const actions: unknown[] = [];
            const { unmount } = render(
              <QueryClientProvider client={queryClient}>
                <TeamHubRuntimeProvider runtime={runtime}>
                  <MemoryRouter>
                    <OcrTesterCard
                      computerId={computerId}
                      liveStatus={status}
                      offline={false}
                      onManageAction={(req) => {
                        actions.push(req);
                      }}
                      onOpenVisionModels={() => undefined}
                      readOnly={false}
                      tenantId={tenantId}
                    />
                  </MemoryRouter>
                </TeamHubRuntimeProvider>
              </QueryClientProvider>,
            );
            const installButton = screen.getByRole("button", {
              name: /Install ONNX Runtime/i,
            });
            expect(installButton, `${caseLabel} (${stage})`).toBeDisabled();
            expect(installButton, `${caseLabel} (${stage})`).toHaveAttribute(
              "aria-busy",
              "true",
            );
            fireEvent.click(installButton);
            expect(actions, `${caseLabel} (${stage})`).toEqual([]);
            unmount();
          }
        }
      }
    }
  });

  it("emits canonical Go-trimmed id and engine when padded failed siblings outrank canonical absent rows so useVoiceDownload has zero false blocks (R8 P2)", async () => {
    const canonicalAbsentEngine = {
      id: "mlx-audio",
      state: "absent",
      installed: false,
      can_install: true,
      supported: true,
    };

    const paddings = [
      { label: "space", pad: (value: string) => ` ${value} ` },
      { label: "NEL", pad: (value: string) => `\u0085${value}\u0085` },
    ] as const;

    const voiceComputer = {
      computer_id: computerId,
      display_name: "Mac Studio",
      status: "online" as const,
      host: appleHost,
    };
    const speechModel = {
      id: asrId,
      name: asrId,
      engine: "mlx-audio",
      languages: ["zh", "en"],
      language_count: 2,
      quality_rating: "high-multilingual" as const,
      license: "Apache-2.0",
      license_url: "https://www.apache.org/licenses/LICENSE-2.0",
      disk_size_bytes: 2_467_900_000,
      vram_estimate_bytes: 2_467_900_000,
      ram_estimate_bytes: 2_467_900_000,
      gpu_supported: true,
      state: "absent" as const,
      active: false,
    };
    const ttsModel = {
      id: ttsId,
      name: ttsId,
      engine: "mlx-audio",
      languages: ["zh", "en"],
      language_count: 2,
      license: "Apache-2.0",
      license_url: "https://www.apache.org/licenses/LICENSE-2.0",
      disk_size_bytes: 1_973_600_000,
      vram_estimate_bytes: 1_973_600_000,
      ram_estimate_bytes: 1_973_600_000,
      gpu_supported: true,
      state: "absent" as const,
      active: false,
      voices: [],
    };
    const speechView: TeamHubLocalSpeechView = {
      computer: voiceComputer,
      viewer_is_owner: true,
      available: true,
      models: [speechModel],
    };
    const ttsView: TeamHubLocalTtsView = {
      computer: voiceComputer,
      viewer_is_owner: true,
      available: true,
      models: [ttsModel],
    };

    const hookRuntime = createTestTeamHubRuntime();
    const hookQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const statusQueryKey = localMultimodalStatusQueryKey(tenantId, computerId);
    const sentinelStatus = normalizeMultimodalStatus({
      computer_id: "sentinel-reset",
      online: false,
      available: false,
      engines: [],
      models: [],
    });
    hookQueryClient.setQueryData(statusQueryKey, sentinelStatus);

    const { result, unmount: unmountHook } = renderHook(
      () => ({
        asr: useVoiceDownload(tenantId, computerId, false, speechView),
        tts: useVoiceDownload(tenantId, computerId, false, ttsView),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={hookQueryClient}>
            <TeamHubRuntimeProvider runtime={hookRuntime}>
              <AirgapProvider initialState={{ enabled: false }}>
                {children}
              </AirgapProvider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        ),
      },
    );

    const setHookStatus = async (status: LocalMultimodalStatusView) => {
      await act(async () => {
        hookQueryClient.setQueryData(statusQueryKey, status);
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      });
    };

    const downloadUnknownMessage =
      localModelsVoiceEnginesMessages.downloadUnknown.source;
    const engineUnavailableMessage =
      localModelsVoiceEnginesMessages.engineUnavailable.source;
    const engineIncludedHint = {
      blocked: false,
      message: localModelsVoiceEnginesMessages.engineIncluded.source,
    };

    let checkedHookCases = 0;

    for (const padding of paddings) {
      const paddedFailedEngine = {
        ...canonicalAbsentEngine,
        id: padding.pad("mlx-audio"),
        state: "failed",
      };
      const scenarios = [
        {
          label: "padded engine id",
          enginePair: [canonicalAbsentEngine, paddedFailedEngine] as const,
          expectedEngineState: "failed" as const,
          expectedHint: engineIncludedHint,
          expectedModelState: "absent" as const,
          asrPair: [validAsrCatalogModel] as const,
          ttsPair: [validTtsCatalogModel] as const,
        },
        {
          label: "padded model id",
          enginePair: [validMlxEngine] as const,
          expectedEngineState: "installed" as const,
          expectedHint: undefined,
          expectedModelState: "failed" as const,
          asrPair: [
            validAsrCatalogModel,
            {
              ...validAsrCatalogModel,
              id: padding.pad(asrId),
              state: "failed",
            },
          ] as const,
          ttsPair: [
            validTtsCatalogModel,
            {
              ...validTtsCatalogModel,
              id: padding.pad(ttsId),
              state: "failed",
            },
          ] as const,
        },
        {
          label: "padded model engine",
          enginePair: [validMlxEngine] as const,
          expectedEngineState: "installed" as const,
          expectedHint: undefined,
          expectedModelState: "failed" as const,
          asrPair: [
            validAsrCatalogModel,
            {
              ...validAsrCatalogModel,
              engine: padding.pad("mlx-audio"),
              state: "failed",
            },
          ] as const,
          ttsPair: [
            validTtsCatalogModel,
            {
              ...validTtsCatalogModel,
              engine: padding.pad("mlx-audio"),
              state: "failed",
            },
          ] as const,
        },
        {
          label: "padded engine id + model id + model engine",
          enginePair: [canonicalAbsentEngine, paddedFailedEngine] as const,
          expectedEngineState: "failed" as const,
          expectedHint: engineIncludedHint,
          expectedModelState: "failed" as const,
          asrPair: [
            validAsrCatalogModel,
            {
              ...validAsrCatalogModel,
              id: padding.pad(asrId),
              engine: padding.pad("mlx-audio"),
              state: "failed",
            },
          ] as const,
          ttsPair: [
            validTtsCatalogModel,
            {
              ...validTtsCatalogModel,
              id: padding.pad(ttsId),
              engine: padding.pad("mlx-audio"),
              state: "failed",
            },
          ] as const,
        },
      ] as const;

      for (const scenario of scenarios) {
        const orders = [
          {
            label: "[canonicalAbsent, paddedFailed]",
            engines: [...scenario.enginePair],
            models: [...scenario.asrPair, ...scenario.ttsPair],
          },
          {
            label: "[paddedFailed, canonicalAbsent]",
            engines: [...scenario.enginePair].reverse(),
            models: [
              ...[...scenario.asrPair].reverse(),
              ...[...scenario.ttsPair].reverse(),
            ],
          },
        ] as const;

        for (const order of orders) {
          const contextLabel = `${padding.label} / ${scenario.label} / ${order.label}`;
          const rawPayload = {
            computer_id: computerId,
            online: true,
            available: true,
            management_available: true,
            engines: order.engines,
            models: order.models,
          };

          const getNormalized = normalizeMultimodalStatus(rawPayload);
          const reNormalized = normalizeMultimodalStatus(getNormalized);
          const postNormalized = normalizeMultimodalActionResponse({
            accepted: true,
            status: rawPayload,
          }).status;
          const postReNormalized = normalizeMultimodalStatus(postNormalized);

          expect(reNormalized, contextLabel).toEqual(getNormalized);
          expect(postNormalized, contextLabel).toEqual(getNormalized);
          expect(postReNormalized, contextLabel).toEqual(getNormalized);

          for (const [stage, status] of [
            ["GET", getNormalized],
            ["renormalize", reNormalized],
            ["POST", postNormalized],
          ] as const) {
            const stageLabel = `${contextLabel} (${stage})`;
            expect(status.engines, stageLabel).toHaveLength(1);
            expect(status.engines?.[0], stageLabel).toMatchObject({
              id: "mlx-audio",
              state: scenario.expectedEngineState,
              supported: true,
            });
            expect(status.models, stageLabel).toHaveLength(2);
            expect(
              status.models?.find(
                (item) => item.id === asrId && item.engine === "mlx-audio",
              ),
              stageLabel,
            ).toMatchObject({
              id: asrId,
              engine: "mlx-audio",
              state: scenario.expectedModelState,
              installed: false,
              can_download: true,
              supported: true,
            });
            expect(
              status.models?.find(
                (item) => item.id === ttsId && item.engine === "mlx-audio",
              ),
              stageLabel,
            ).toMatchObject({
              id: ttsId,
              engine: "mlx-audio",
              state: scenario.expectedModelState,
              installed: false,
              can_download: true,
              supported: true,
            });

            await setHookStatus(sentinelStatus);
            expect(result.current.asr(speechModel)?.blocked, stageLabel).toBe(
              true,
            );
            expect(result.current.tts(ttsModel)?.blocked, stageLabel).toBe(
              true,
            );

            await setHookStatus(status);

            const asrHint = result.current.asr(speechModel);
            const ttsHint = result.current.tts(ttsModel);

            for (const [role, hint] of [
              ["asr", asrHint],
              ["tts", ttsHint],
            ] as const) {
              const roleLabel = `${stageLabel} [${role}]`;
              expect(hint?.blocked, roleLabel).not.toBe(true);
              expect(hint?.message, roleLabel).not.toBe(downloadUnknownMessage);
              expect(hint?.message, roleLabel).not.toBe(
                engineUnavailableMessage,
              );
              expect(hint, roleLabel).toEqual(scenario.expectedHint);
              checkedHookCases += 1;
            }
          }
        }
      }
    }

    // 2 paddings x 4 scenarios x 2 orders x 3 stages x 2 voice models = 96 hook evaluations.
    expect(checkedHookCases).toBe(96);
    unmountHook();

    // Missing or Go-whitespace-only engine preserves the exact "" fallback while still trimming id,
    // and U+FEFF BOM remains preserved in Go-trimmed target IDs and engine strings.
    const fallbackAndBomStatus = normalizeMultimodalStatus({
      computer_id: computerId,
      online: true,
      available: true,
      engines: [
        {
          id: " \u0085\ufeffmlx-audio\ufeff\u0085 ",
          state: "installed",
          installed: true,
          can_install: false,
          supported: true,
        },
      ],
      models: [
        {
          id: "\u0085pp-ocrv6-medium\u0085",
          state: "absent",
          installed: false,
          can_download: false,
          supported: true,
        },
        {
          id: " pp-ocrv6-small ",
          engine: " \u0085 ",
          state: "absent",
          installed: false,
          can_download: false,
          supported: true,
        },
        {
          id: "\u0085\ufeffbom-model\ufeff\u0085",
          engine: " \u0085\ufeffmlx-audio\ufeff\u0085 ",
          state: "absent",
          installed: false,
          can_download: true,
          supported: true,
        },
      ],
    });
    expect(fallbackAndBomStatus.engines?.[0]?.id).toBe("\ufeffmlx-audio\ufeff");
    expect(fallbackAndBomStatus.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "pp-ocrv6-medium", engine: "" }),
        expect.objectContaining({ id: "pp-ocrv6-small", engine: "" }),
        expect.objectContaining({
          id: "\ufeffbom-model\ufeff",
          engine: "\ufeffmlx-audio\ufeff",
        }),
      ]),
    );

    // End-to-end VoiceSettingsPage check across both row orders for space- and NEL-padded failed siblings
    // via live HTTP GET normalization and POST multimodal-actions renormalization.
    for (const padding of paddings) {
      const paddedFailedEngine = {
        ...canonicalAbsentEngine,
        id: padding.pad("mlx-audio"),
        state: "failed",
      };
      const paddedFailedAsr = {
        ...validAsrCatalogModel,
        id: padding.pad(asrId),
        engine: padding.pad("mlx-audio"),
        state: "failed",
      };
      const paddedFailedTts = {
        ...validTtsCatalogModel,
        id: padding.pad(ttsId),
        engine: padding.pad("mlx-audio"),
        state: "failed",
      };
      for (const [orderLabel, engines, models] of [
        [
          "[canonicalAbsent, paddedFailed]",
          [canonicalAbsentEngine, paddedFailedEngine],
          [
            validAsrCatalogModel,
            paddedFailedAsr,
            validTtsCatalogModel,
            paddedFailedTts,
          ],
        ],
        [
          "[paddedFailed, canonicalAbsent]",
          [paddedFailedEngine, canonicalAbsentEngine],
          [
            paddedFailedAsr,
            validAsrCatalogModel,
            paddedFailedTts,
            validTtsCatalogModel,
          ],
        ],
      ] as const) {
        const rawPayload = {
          computer_id: computerId,
          online: true,
          available: true,
          management_available: true,
          engines,
          models,
        };
        const { actions, queryClient } = setupVoiceSettings({
          getMultimodalPayload: () => rawPayload,
        });

        const asrButton = await screen.findByRole("button", {
          name: /Download Qwen3-ASR/,
        });
        const ttsButton = await screen.findByRole("button", {
          name: /Download Qwen3-TTS/,
        });

        const pageLabel = `${padding.label} / ${orderLabel}`;
        await waitFor(() => {
          expect(asrButton, pageLabel).toBeEnabled();
          expect(ttsButton, pageLabel).toBeEnabled();
        });
        expect(
          screen.queryByText(downloadUnknownMessage),
          pageLabel,
        ).toBeNull();
        expect(
          screen.queryByText(engineUnavailableMessage),
          pageLabel,
        ).toBeNull();

        const postRenormalized = normalizeMultimodalStatus(
          normalizeMultimodalActionResponse({
            accepted: true,
            status: rawPayload,
          }).status,
        );
        act(() => {
          queryClient.setQueryData(statusQueryKey, postRenormalized);
        });

        await waitFor(() => {
          expect(asrButton, `${pageLabel} (POST)`).toBeEnabled();
          expect(ttsButton, `${pageLabel} (POST)`).toBeEnabled();
        });
        expect(
          screen.queryByText(downloadUnknownMessage),
          `${pageLabel} (POST)`,
        ).toBeNull();
        expect(
          screen.queryByText(engineUnavailableMessage),
          `${pageLabel} (POST)`,
        ).toBeNull();

        fireEvent.click(asrButton);
        fireEvent.click(ttsButton);
        await waitFor(() => {
          expect(actions, pageLabel).toHaveLength(2);
        });

        cleanup();
      }
    }
  });
});
