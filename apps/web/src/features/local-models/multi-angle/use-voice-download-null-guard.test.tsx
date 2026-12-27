import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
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

import type {
  LocalModelHost,
  LocalMultimodalStatusView,
} from "../local-models-queries";
import { MultiAngleMultimodalPanel } from "./multi-angle-sections";
import { OcrTesterCard } from "./ocr-tester-card";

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
    .on("GET", `${root}local-models/multimodal-status`, () => {
      multimodalProbes += 1;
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
});
