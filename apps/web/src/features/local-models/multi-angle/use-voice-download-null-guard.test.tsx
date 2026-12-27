import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ContextType } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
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
  type LocalModelHost,
  type LocalMultimodalStatusView,
} from "../local-models-queries";
import { macView } from "../local-models-test-support";
import {
  MultiAngleMultimodalPanel,
  useVoiceModelCounts,
} from "./multi-angle-sections";
import { OcrTesterCard } from "./ocr-tester-card";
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
    expect(normalizedMixed.engines).toHaveLength(1);
    expect(normalizedMixed.engines?.[0]?.id).toBe("mlx-video");
    expect(normalizedMixed.engines?.[0]?.name).toBe("");
    expect(normalizedMixed.engines?.[0]?.version).toBeUndefined();
    expect(normalizedMixed.engines?.[0]?.supported_platforms).toEqual([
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

    // Inject unnormalized malformed cache data directly to verify defensive
    // normalization inside local-models-page.tsx itself.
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

    expect(screen.getByRole("heading", { name: "Models" })).toBeVisible();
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

    // Also verify unnormalized direct cache injection cannot shadow valid entries.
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

    expect(asrButton).toBeEnabled();
    expect(ttsButton).toBeEnabled();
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

      // Even if injected unnormalized straight into cache, string "false" must stay disabled.
      act(() => {
        queryClient.setQueryData(
          localMultimodalStatusQueryKey(tenantId, computerId),
          parseMalformedStatus(JSON.stringify(payload)),
        );
      });
      expect(asrButton).toBeDisabled();
      expect(ttsButton).toBeDisabled();
    },
  );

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
});
