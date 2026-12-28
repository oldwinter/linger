import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopUnifiedGatewayApi,
  DesktopUnifiedGatewayMetrics,
  DesktopUnifiedGatewayModelEntry,
  DesktopUnifiedGatewayStatus,
} from "@/app/desktop-shell";
import { AirgapProvider } from "@/features/airgap/airgap-context";

import { UnifiedGatewayPage } from "./unified-gateway-page";

function sampleStatus(
  overrides: Partial<DesktopUnifiedGatewayStatus> = {},
): DesktopUnifiedGatewayStatus {
  const port = overrides.port ?? 23333;
  const base = `http://127.0.0.1:${port}/v1`;
  return {
    daemonReachable: true,
    running: false,
    enabled: false,
    port,
    baseUrl: base,
    endpoints: {
      base,
      openaiChat: `${base}/chat/completions`,
      openaiResponses: `${base}/responses`,
      anthropicMessages: `${base}/messages`,
      models: `${base}/models`,
    },
    lanEnabled: false,
    lanEffective: false,
    lanAddresses: ["192.168.1.42"],
    lanBaseUrls: [`http://192.168.1.42:${port}/v1`],
    airgapEnabled: false,
    airgapLanSuspended: false,
    allowUnauthenticatedLocalhost: false,
    authRequiredEffective: true,
    autoLoadIdle: true,
    idleUnloadTtlSec: 0,
    activeRequests: 0,
    hasApiKey: true,
    maskedApiKey: "sk-lx-test...9999",
    modelCount: 2,
    exposedModelCount: 2,
    loadedModelCount: 1,
    modelExposure: { "qwen-2.5-7b": true, "gemma-3-4b": true },
    ...overrides,
  };
}

function sampleModels(): DesktopUnifiedGatewayModelEntry[] {
  return [
    {
      id: "qwen-2.5-7b",
      name: "Qwen 2.5 7B Instruct",
      piModel: "qwen-2.5-7b",
      state: "loaded",
      engine: "omlx",
      contextTokens: 32768,
      vision: false,
      reasoning: true,
      efforts: ["low", "medium", "high"],
      maxConcurrency: 2,
      exposed: true,
      activeRequests: 0,
    },
    {
      id: "gemma-3-4b",
      name: "Gemma 3 4B Vision",
      piModel: "gemma-3-4b",
      state: "idle",
      engine: "llama.cpp",
      contextTokens: 16384,
      vision: true,
      reasoning: false,
      maxConcurrency: 1,
      exposed: true,
      activeRequests: 0,
    },
  ];
}

function sampleMetrics(
  overrides: Partial<DesktopUnifiedGatewayMetrics> = {},
): DesktopUnifiedGatewayMetrics {
  return {
    totalRequests: 0,
    activeRequests: 0,
    errorRequests: 0,
    blockedRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    recent: [],
    ...overrides,
  };
}

function createMockBridge(options?: {
  status?: DesktopUnifiedGatewayStatus;
  models?: DesktopUnifiedGatewayModelEntry[];
  metrics?: DesktopUnifiedGatewayMetrics;
}) {
  let status = options?.status ?? sampleStatus();
  let models = options?.models ?? sampleModels();
  const metrics = options?.metrics ?? sampleMetrics();

  const api: DesktopUnifiedGatewayApi = {
    getStatus: vi.fn(async () => status),
    getSecret: vi.fn(async () => ({
      ok: true as const,
      data: {
        apiKey: "sk-lx-SyntheticTestKey0123456789abcdef012345678",
        maskedKey: "sk-lx-Synt...5678",
      },
    })),
    start: vi.fn(async () => {
      status = {
        ...status,
        running: true,
        enabled: true,
        boundPort: status.port,
      };
      return { ok: true as const, data: status };
    }),
    stop: vi.fn(async () => {
      status = { ...status, running: false, enabled: false };
      return { ok: true as const, data: status };
    }),
    updateConfig: vi.fn(async (patch) => {
      const nextLan = patch.lanEnabled ?? status.lanEnabled;
      const nextUnauth = nextLan
        ? false
        : (patch.allowUnauthenticatedLocalhost ??
          status.allowUnauthenticatedLocalhost);
      const nextPort = patch.port ?? status.port;
      const nextExposure = patch.modelExposure ?? status.modelExposure;
      models = models.map((m) => ({
        ...m,
        exposed: nextExposure[m.id] ?? m.exposed,
      }));
      status = sampleStatus({
        ...status,
        port: nextPort,
        boundPort: status.running ? nextPort : status.boundPort,
        lanEnabled: nextLan,
        lanEffective: nextLan && !status.airgapEnabled,
        airgapLanSuspended: nextLan && status.airgapEnabled,
        allowUnauthenticatedLocalhost: nextUnauth,
        authRequiredEffective: nextLan || !nextUnauth,
        autoLoadIdle: patch.autoLoadIdle ?? status.autoLoadIdle,
        modelExposure: nextExposure,
      });
      return { ok: true as const, data: status };
    }),
    rotateKey: vi.fn(async () => {
      status = { ...status, maskedApiKey: "sk-lx-Rota...7777" };
      return {
        ok: true as const,
        data: {
          apiKey: "sk-lx-RotatedTestKey0123456789abcdef01234567777",
          maskedKey: "sk-lx-Rota...7777",
        },
      };
    }),
    listModels: vi.fn(async () => models),
    getMetrics: vi.fn(async () => metrics),
  };

  (window as { lingerDesktop?: unknown }).lingerDesktop = {
    unifiedGateway: api,
  };
  return api;
}

function renderGatewayPage(options?: {
  airgapEnabled?: boolean;
  queryClient?: QueryClient;
}) {
  const queryClient =
    options?.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider
          initialState={{
            available: true,
            enabled: options?.airgapEnabled ?? false,
          }}
        >
          <MemoryRouter initialEntries={["/t/t1/settings/gateway"]}>
            <Routes>
              <Route
                path="/t/:tenantId/settings/gateway"
                element={<UnifiedGatewayPage />}
              />
              <Route
                path="/t/:tenantId/settings/models"
                element={<div>Models Page</div>}
              />
            </Routes>
          </MemoryRouter>
        </AirgapProvider>
      </QueryClientProvider>,
    ),
  };
}

let restoreShowModal: (() => void) | undefined;
let writeTextSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  const originalShowModal = HTMLDialogElement.prototype.showModal;
  const originalClose = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.open = false;
  };
  restoreShowModal = () => {
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
  };
  writeTextSpy = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: writeTextSpy },
  });
});

afterEach(() => {
  restoreShowModal?.();
  restoreShowModal = undefined;
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("UnifiedGatewayPage", () => {
  it("shows desktop-required state when desktop bridge is absent", () => {
    renderGatewayPage();
    expect(
      screen.getByTestId("unified-gateway-desktop-required"),
    ).toBeInTheDocument();
  });

  it("starts and stops the gateway, copies endpoints, and filters models", async () => {
    const api = createMockBridge();
    renderGatewayPage();

    const pill = await screen.findByTestId("unified-gateway-status-pill");
    expect(pill).toHaveAttribute("data-gateway-state", "stopped");
    expect(screen.getByTestId("gateway-endpoint-base")).toHaveTextContent(
      "http://127.0.0.1:23333/v1",
    );
    expect(screen.getByTestId("gateway-endpoint-anthropic")).toHaveTextContent(
      "http://127.0.0.1:23333/v1/messages",
    );

    fireEvent.click(screen.getByTestId("unified-gateway-start-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("unified-gateway-status-pill")).toHaveAttribute(
        "data-gateway-state",
        "running",
      ),
    );
    expect(api.start).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("gateway-copy-endpoint-responses"));
    await waitFor(() =>
      expect(writeTextSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:23333/v1/responses",
      ),
    );

    // Search filters models cleanly.
    expect(screen.getByTestId("unified-gateway-model-count")).toHaveTextContent(
      "2",
    );
    fireEvent.change(screen.getByTestId("unified-gateway-model-search"), {
      target: { value: "gemma" },
    });
    expect(screen.queryByTestId("gateway-model-row-qwen-2.5-7b")).toBeNull();
    expect(
      screen.getByTestId("gateway-model-row-gemma-3-4b"),
    ).toBeInTheDocument();

    // Stop gateway (two-step confirmation).
    fireEvent.click(screen.getByTestId("unified-gateway-stop-btn"));
    fireEvent.click(screen.getByRole("button", { name: "Stop gateway" }));
    await waitFor(() =>
      expect(screen.getByTestId("unified-gateway-status-pill")).toHaveAttribute(
        "data-gateway-state",
        "stopped",
      ),
    );
  });

  it("shows install guidance when zero local models are installed", async () => {
    createMockBridge({ models: [], status: sampleStatus({ modelCount: 0 }) });
    renderGatewayPage();

    expect(
      await screen.findByTestId("unified-gateway-models-empty"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("unified-gateway-install-models-link"),
    ).toHaveAttribute("href", "/t/t1/settings/models");
  });

  it("locks unauthenticated localhost switch when LAN Sharing is enabled and surfaces Airgap pause", async () => {
    const api = createMockBridge({
      status: sampleStatus({
        lanEnabled: true,
        airgapEnabled: true,
        airgapLanSuspended: true,
        allowUnauthenticatedLocalhost: false,
        authRequiredEffective: true,
      }),
    });
    renderGatewayPage({ airgapEnabled: true });

    expect(
      await screen.findByTestId("unified-gateway-lan-airgap-notice"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    const unauthToggle = screen.getByTestId(
      "unified-gateway-allow-unauth-toggle",
    );
    expect(unauthToggle).toBeDisabled();
    expect(unauthToggle).not.toBeChecked();
    expect(
      screen.getByTestId("unified-gateway-unauth-locked-badge"),
    ).toBeInTheDocument();

    // Reveal and reset API key with confirmation dialog.
    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reveal"));
    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-SyntheticTestKey0123456789abcdef012345678"),
    );

    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reset"));
    fireEvent.click(screen.getByRole("button", { name: "Reset key" }));
    await waitFor(() => expect(api.rotateKey).toHaveBeenCalledTimes(1));
  });

  it("validates port range, reports GATEWAY_PORT_IN_USE, and renders API Docs presets", async () => {
    const api = createMockBridge();
    vi.mocked(api.updateConfig).mockResolvedValueOnce({
      ok: false,
      code: "GATEWAY_PORT_IN_USE",
      message: "Port 24444 is in use",
    });

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    const portInput = screen.getByTestId("unified-gateway-port-input");
    fireEvent.change(portInput, { target: { value: "80" } });
    fireEvent.click(screen.getByTestId("unified-gateway-port-save"));
    expect(
      screen.getByTestId("unified-gateway-port-error"),
    ).toBeInTheDocument();

    fireEvent.change(portInput, { target: { value: "24444" } });
    fireEvent.click(screen.getByTestId("unified-gateway-port-save"));
    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-error-banner"),
      ).toHaveTextContent("24444"),
    );

    // Open API Docs drawer and switch tabs.
    fireEvent.click(screen.getByTestId("unified-gateway-api-docs-btn"));
    expect(
      await screen.findByTestId("unified-gateway-docs-dialog"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("gateway-docs-code")).toHaveTextContent(
      "ANTHROPIC_BASE_URL",
    );

    fireEvent.click(screen.getByTestId("gateway-docs-tab-codex-cli"));
    expect(screen.getByTestId("gateway-docs-code")).toHaveTextContent(
      'wire_api = "responses"',
    );
  });

  it("sends single-model incremental exposure patches without overwriting sibling models", async () => {
    const api = createMockBridge();
    renderGatewayPage();

    const toggle = await screen.findByTestId(
      "gateway-expose-model-qwen-2.5-7b",
    );
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(api.updateConfig).toHaveBeenCalledWith({
        modelExposure: { "qwen-2.5-7b": false },
      }),
    );
  });

  it("discards late secret reads after API Docs closes and keeps rotated secrets out of React Query caches", async () => {
    const api = createMockBridge();
    let resolveSecret!: (val: {
      ok: true;
      data: { apiKey: string; maskedKey: string };
    }) => void;
    vi.mocked(api.getSecret).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecret = resolve;
        }),
    );

    const { queryClient } = renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    // 1. Open API Docs, trigger reveal, then close BEFORE secret resolves.
    fireEvent.click(screen.getByTestId("unified-gateway-api-docs-btn"));
    await screen.findByTestId("unified-gateway-docs-dialog");
    fireEvent.click(screen.getByTestId("gateway-docs-toggle-key"));

    // Click the modal's Close button before the secret request settles.
    const dialogEl = screen
      .getByTestId("unified-gateway-docs-dialog")
      .closest("dialog");
    expect(dialogEl?.open).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(dialogEl?.open).toBe(false));
    resolveSecret({
      ok: true,
      data: {
        apiKey: "sk-lx-LateResolvedSecret0123456789abcdef0123456",
        maskedKey: "sk-lx-Late...3456",
      },
    });
    await new Promise((r) => setTimeout(r, 0));

    // Reopen drawer: must STILL show placeholder key, never late-resolved plaintext!
    fireEvent.click(screen.getByTestId("unified-gateway-api-docs-btn"));
    await waitFor(() => expect(dialogEl?.open).toBe(true));
    expect(screen.getByTestId("gateway-docs-code")).toHaveTextContent(
      "sk-lx-YOUR_API_KEY",
    );
    expect(screen.getByTestId("gateway-docs-code")).not.toHaveTextContent(
      "sk-lx-LateResolvedSecret",
    );

    // 2. Rotate key and prove plaintext NEVER enters QueryCache or MutationCache.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reset"));
    fireEvent.click(screen.getByRole("button", { name: "Reset key" }));

    await waitFor(() => expect(api.rotateKey).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-RotatedTestKey0123456789abcdef01234567777"),
    );

    const cachedMutationData = JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((entry) => entry.state.data),
    );
    const cachedQueryData = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((entry) => entry.state.data),
    );
    expect(cachedMutationData).not.toContain("sk-lx-RotatedTestKey");
    expect(cachedQueryData).not.toContain("sk-lx-RotatedTestKey");
  });

  it("maps error codes via i18n without leaking raw backend English strings and falls back clipboard copy", async () => {
    const api = createMockBridge();
    vi.mocked(api.updateConfig).mockResolvedValueOnce({
      ok: false,
      code: "GATEWAY_PERSIST_FAILED",
      message: "RAW_UNLOCALIZED_BACKEND_STRING_DO_NOT_SHOW",
    });

    // Simulate non-HTTPS clipboard.writeText rejection and verify execCommand fallback succeeds.
    writeTextSpy.mockRejectedValueOnce(new Error("NotAllowedError"));
    const execCmdSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCmdSpy,
    });

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    fireEvent.click(screen.getByTestId("gateway-copy-endpoint-base"));
    await waitFor(() => expect(execCmdSpy).toHaveBeenCalledWith("copy"));

    fireEvent.click(screen.getByTestId("unified-gateway-lan-toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Enable LAN access" }));
    const banner = await screen.findByTestId("unified-gateway-error-banner");
    expect(banner).not.toHaveTextContent(
      "RAW_UNLOCALIZED_BACKEND_STRING_DO_NOT_SHOW",
    );
    expect(banner).toHaveTextContent("Could not save Unified Gateway");
  });

  it("keeps Hide API key clickable after rotation during a slow getSecret, clears secret on Advanced collapse, and hides unbound LAN URLs", async () => {
    const api = createMockBridge({
      status: sampleStatus({
        running: false,
        lanEnabled: true,
        lanEffective: false,
        lanAddresses: [],
        lanBaseUrls: [],
      }),
    });
    let resolvePendingGetSecret!: (val: {
      ok: true;
      data: { apiKey: string; maskedKey: string };
    }) => void;
    vi.mocked(api.getSecret).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingGetSecret = resolve;
        }),
    );

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    // Unbound LAN must NOT render fake copyable URLs.
    expect(
      screen.getByTestId("unified-gateway-lan-unbound-notice"),
    ).toBeInTheDocument();
    expect(screen.queryByText("http://192.168.1.42:23333/v1")).toBeNull();

    // Expand Advanced Settings and start a slow getSecret().
    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reveal"));

    // Rotate key BEFORE the slow getSecret() resolves.
    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reset"));
    fireEvent.click(screen.getByRole("button", { name: "Reset key" }));

    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-RotatedTestKey0123456789abcdef01234567777"),
    );

    // Hide button MUST be immediately clickable (not disabled by stale loadingSecret!).
    const revealHideBtn = screen.getByTestId("unified-gateway-api-key-reveal");
    expect(revealHideBtn).not.toBeDisabled();

    // Late getSecret() resolves now: must be discarded and must not overwrite rotated key.
    resolvePendingGetSecret({
      ok: true,
      data: {
        apiKey: "sk-lx-StaleOldSecret0123456789abcdef01234567890",
        maskedKey: "sk-lx-Stal...7890",
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(
      screen.getByTestId("unified-gateway-api-key-value"),
    ).toHaveTextContent("sk-lx-RotatedTestKey0123456789abcdef01234567777");

    // Collapsing Advanced Settings clears revealed plaintext secret!
    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    expect(
      screen.getByTestId("unified-gateway-api-key-value"),
    ).not.toHaveTextContent("sk-lx-RotatedTestKey");
  });

  it("reports GATEWAY_TRANSITION_CANCELED cleanly without faking port-saved success", async () => {
    const api = createMockBridge({ status: sampleStatus({ port: 23333 }) });
    vi.mocked(api.updateConfig).mockResolvedValueOnce({
      ok: false,
      code: "GATEWAY_TRANSITION_CANCELED",
      message: "canceled",
    });

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    fireEvent.change(screen.getByTestId("unified-gateway-port-input"), {
      target: { value: "24555" },
    });
    fireEvent.click(screen.getByTestId("unified-gateway-port-save"));

    const banner = await screen.findByTestId("unified-gateway-error-banner");
    expect(banner).toHaveTextContent("canceled because the gateway stopped");
  });

  it("invalidates stale revealed secret across same-second rotations via monotonic keyVersion", async () => {
    const sameTimestamp = "2026-12-21T12:00:00Z";
    const api = createMockBridge({
      status: sampleStatus({
        keyRotatedAt: sameTimestamp,
        keyVersion: 1,
        maskedApiKey: "sk-lx-same...mask",
      }),
    });
    vi.mocked(api.getSecret).mockResolvedValueOnce({
      ok: true,
      data: {
        apiKey: "sk-lx-FirstSameSecondSecret0123456789abcdef01234",
        maskedKey: "sk-lx-same...mask",
        rotatedAt: sameTimestamp,
        keyVersion: 1,
      },
    });
    vi.mocked(api.rotateKey).mockResolvedValueOnce({
      ok: true,
      data: {
        apiKey: "sk-lx-SecondSameSecondSecret0123456789abcdef9999",
        maskedKey: "sk-lx-same...mask",
        rotatedAt: sameTimestamp,
        keyVersion: 2,
      },
    });
    vi.mocked(api.getStatus).mockResolvedValueOnce(
      sampleStatus({
        keyRotatedAt: sameTimestamp,
        keyVersion: 1,
        maskedApiKey: "sk-lx-same...mask",
      }),
    );
    vi.mocked(api.getStatus).mockResolvedValue(
      sampleStatus({
        keyRotatedAt: sameTimestamp,
        keyVersion: 2,
        maskedApiKey: "sk-lx-same...mask",
      }),
    );

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    // Reveal first secret.
    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reveal"));
    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-FirstSameSecondSecret"),
    );

    // Rotate within the exact same second (same rotatedAt & maskedKey, keyVersion 1 -> 2).
    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reset"));
    fireEvent.click(screen.getByRole("button", { name: "Reset key" }));
    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-SecondSameSecondSecret"),
    );
  });

  it("displays multimodal endpoints, capability badges, and Gateway Mode entry with busy-task confirmation", async () => {
    createMockBridge({
      status: sampleStatus({
        endpoints: {
          base: "http://127.0.0.1:23333/v1",
          openaiChat: "http://127.0.0.1:23333/v1/chat/completions",
          openaiResponses: "http://127.0.0.1:23333/v1/responses",
          anthropicMessages: "http://127.0.0.1:23333/v1/messages",
          openaiEmbeddings: "http://127.0.0.1:23333/v1/embeddings",
          audioTranscriptions: "http://127.0.0.1:23333/v1/audio/transcriptions",
          audioSpeech: "http://127.0.0.1:23333/v1/audio/speech",
          imagesGenerations: "http://127.0.0.1:23333/v1/images/generations",
          models: "http://127.0.0.1:23333/v1/models",
        },
      }),
      models: [
        ...sampleModels(),
        {
          id: "qwen3-embedding-0.6b",
          name: "Qwen3 Embedding 0.6B",
          piModel: "qwen3-embedding-0.6b",
          state: "loaded",
          engine: "omlx",
          kind: "embedding",
          capabilities: ["embedding"],
          vision: false,
          reasoning: false,
          maxConcurrency: 2,
          exposed: true,
          activeRequests: 0,
        },
        {
          id: "sensevoice-small",
          name: "SenseVoice Small",
          piModel: "sensevoice-small",
          state: "loaded",
          engine: "sherpa-onnx",
          kind: "asr",
          capabilities: ["audio_transcription"],
          vision: false,
          reasoning: false,
          maxConcurrency: 1,
          exposed: true,
          activeRequests: 0,
        },
        {
          id: "kokoro-v1.0-int8",
          name: "Kokoro TTS",
          piModel: "kokoro-v1.0-int8",
          state: "loaded",
          engine: "kokoro-onnx",
          kind: "tts",
          capabilities: ["audio_speech"],
          vision: false,
          reasoning: false,
          maxConcurrency: 1,
          exposed: true,
          activeRequests: 0,
        },
        {
          id: "z-image-turbo",
          name: "Z-Image Turbo",
          piModel: "z-image-turbo",
          state: "idle",
          engine: "mflux",
          kind: "image_generation",
          capabilities: ["image_generation"],
          vision: false,
          reasoning: false,
          maxConcurrency: 1,
          exposed: true,
          activeRequests: 0,
        },
      ],
    });
    const enter = vi.fn(async () => ({
      ok: true as const,
      state: {
        appMode: "gateway" as const,
        phase: "gateway" as const,
        stoppedServicesCount: 6,
        stoppedServices: [],
        estimatedSavedBytes: 720 * 1024 * 1024,
        updatedAt: "2026-12-21T00:00:00Z",
      },
    }));
    const checkBusy = vi.fn(async () => ({
      busy: true,
      activeOperations: 2,
      activeModelInvokes: 0,
      voiceActive: false,
      updateTransitioning: false,
    }));
    (window as { lingerDesktop?: Record<string, unknown> }).lingerDesktop = {
      ...(window as { lingerDesktop?: Record<string, unknown> }).lingerDesktop,
      gatewayMode: {
        getState: vi.fn(),
        checkBusy,
        enter,
        exit: vi.fn(),
        onState: vi.fn(() => () => {}),
      },
    };

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    expect(screen.getByTestId("gateway-endpoint-embeddings")).toHaveTextContent(
      "http://127.0.0.1:23333/v1/embeddings",
    );
    expect(
      screen.getByTestId("gateway-endpoint-transcriptions"),
    ).toHaveTextContent("http://127.0.0.1:23333/v1/audio/transcriptions");
    expect(screen.getByTestId("gateway-endpoint-speech")).toHaveTextContent(
      "http://127.0.0.1:23333/v1/audio/speech",
    );
    expect(screen.getByTestId("gateway-endpoint-images")).toHaveTextContent(
      "http://127.0.0.1:23333/v1/images/generations",
    );
    expect(screen.getByText("Embedding")).toBeVisible();
    expect(screen.getByText("Speech ASR")).toBeVisible();
    expect(screen.getByText("Speech TTS")).toBeVisible();
    expect(screen.getByText("Image Generation")).toBeVisible();

    // Open API Docs drawer and verify previous_response_id + /v1/images/generations snippets.
    fireEvent.click(screen.getByTestId("unified-gateway-api-docs-btn"));
    await screen.findByTestId("unified-gateway-docs-dialog");
    fireEvent.click(screen.getByTestId("gateway-docs-tab-curl"));
    const curlCode = screen.getByTestId("gateway-docs-code").textContent ?? "";
    expect(curlCode).toContain("previous_response_id");
    expect(curlCode).toContain("/v1/images/generations");
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.click(screen.getByTestId("unified-gateway-enter-mode-btn"));
    await screen.findByText("Switch to Gateway Mode while tasks are active?");
    expect(enter).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Gateway Mode" }),
    );
    await waitFor(() => expect(enter).toHaveBeenCalledWith({ force: true }));
  });

  it("renders cleanly with fallback URLs when status.endpoints is null and does not crash API Docs", async () => {
    const partialStatus = {
      ...sampleStatus({ running: true, port: 24567, baseUrl: "" }),
      endpoints: null,
    } as unknown as DesktopUnifiedGatewayStatus;
    createMockBridge({ status: partialStatus });

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    const expectedBase = "http://127.0.0.1:24567/v1";
    expect(screen.getByTestId("gateway-endpoint-base")).toHaveTextContent(
      expectedBase,
    );
    expect(screen.getByTestId("gateway-endpoint-openai")).toHaveTextContent(
      `${expectedBase}/chat/completions`,
    );
    expect(screen.getByTestId("gateway-endpoint-responses")).toHaveTextContent(
      `${expectedBase}/responses`,
    );
    expect(screen.getByTestId("gateway-endpoint-anthropic")).toHaveTextContent(
      `${expectedBase}/messages`,
    );
    expect(screen.getByTestId("gateway-endpoint-embeddings")).toHaveTextContent(
      `${expectedBase}/embeddings`,
    );
    expect(
      screen.getByTestId("gateway-endpoint-transcriptions"),
    ).toHaveTextContent(`${expectedBase}/audio/transcriptions`);
    expect(screen.getByTestId("gateway-endpoint-speech")).toHaveTextContent(
      `${expectedBase}/audio/speech`,
    );
    expect(
      screen.getByTestId("unified-gateway-endpoints-card").textContent,
    ).not.toContain("undefined");

    fireEvent.click(screen.getByTestId("unified-gateway-api-docs-btn"));
    const docsDialog = await screen.findByTestId("unified-gateway-docs-dialog");
    expect(docsDialog.textContent).toContain(`${expectedBase}/models`);
    expect(docsDialog.textContent).not.toContain("undefined");
  });

  it("falls back cleanly without undefined substrings when status.endpoints is an empty object", async () => {
    const partialStatus = {
      ...sampleStatus({
        running: true,
        port: 23333,
        baseUrl: "http://127.0.0.1:23333/v1/",
      }),
      endpoints: {},
    } as unknown as DesktopUnifiedGatewayStatus;
    createMockBridge({ status: partialStatus });

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    const expectedBase = "http://127.0.0.1:23333/v1";
    expect(screen.getByTestId("gateway-endpoint-base")).toHaveTextContent(
      expectedBase,
    );
    expect(screen.getByTestId("gateway-endpoint-embeddings")).toHaveTextContent(
      `${expectedBase}/embeddings`,
    );
    expect(
      screen.getByTestId("gateway-endpoint-transcriptions"),
    ).toHaveTextContent(`${expectedBase}/audio/transcriptions`);
    expect(screen.getByTestId("gateway-endpoint-speech")).toHaveTextContent(
      `${expectedBase}/audio/speech`,
    );
    expect(
      screen.getByTestId("unified-gateway-endpoints-card").textContent,
    ).not.toContain("undefined");
  });

  it("survives partial status payloads with Go-nil slices and invalid port values", async () => {
    const partialStatus = {
      ...sampleStatus({
        running: true,
        lanEnabled: true,
        lanEffective: true,
      }),
      port: null,
      boundPort: 0,
      baseUrl: null,
      endpoints: null,
      lanAddresses: null,
      lanBaseUrls: null,
    } as unknown as DesktopUnifiedGatewayStatus;
    const api = createMockBridge({ status: partialStatus });
    vi.mocked(api.listModels).mockResolvedValueOnce(
      null as unknown as readonly DesktopUnifiedGatewayModelEntry[],
    );

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    expect(screen.getByTestId("gateway-endpoint-base")).toHaveTextContent(
      "http://127.0.0.1:23333/v1",
    );
    expect(
      screen.getByTestId("unified-gateway-lan-unbound-notice"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("unified-gateway-models-empty"),
    ).toBeInTheDocument();
  });

  it("ignores IME composition Enter on the port input and submits cleanly on real Enter without double-submit", async () => {
    const api = createMockBridge({ status: sampleStatus({ port: 23333 }) });
    let resolveUpdate!: (val: {
      ok: true;
      data: DesktopUnifiedGatewayStatus;
    }) => void;
    vi.mocked(api.updateConfig).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    renderGatewayPage();
    await screen.findByTestId("unified-gateway-page");

    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    const portInput = screen.getByTestId("unified-gateway-port-input");
    fireEvent.change(portInput, { target: { value: "24680" } });

    // Chinese IME composition Enter with isComposing: true must NOT save.
    fireEvent.compositionStart(portInput);
    fireEvent.keyDown(portInput, {
      key: "Enter",
      isComposing: true,
      keyCode: 229,
    });
    // Safari post-compositionend confirming Enter (isComposing: false, keyCode: 229) must NOT save.
    fireEvent.compositionEnd(portInput);
    fireEvent.keyDown(portInput, {
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(api.updateConfig).not.toHaveBeenCalled();

    // Real Enter submits once; rapid second Enter while in flight is ignored.
    fireEvent.keyDown(portInput, {
      key: "Enter",
      isComposing: false,
      keyCode: 13,
    });
    fireEvent.keyDown(portInput, {
      key: "Enter",
      isComposing: false,
      keyCode: 13,
    });
    await waitFor(() => expect(api.updateConfig).toHaveBeenCalledTimes(1));
    expect(api.updateConfig).toHaveBeenCalledWith({ port: 24680 });

    resolveUpdate({
      ok: true,
      data: sampleStatus({ port: 24680 }),
    });
    await waitFor(() =>
      expect(screen.getByTestId("unified-gateway-port-input")).toHaveValue(
        "24680",
      ),
    );

    // Subsequent Enter after settlement unlocks and saves the next port cleanly.
    fireEvent.change(portInput, { target: { value: "24681" } });
    fireEvent.keyDown(portInput, {
      key: "Enter",
      isComposing: false,
      keyCode: 13,
    });
    await waitFor(() => expect(api.updateConfig).toHaveBeenCalledTimes(2));
    expect(api.updateConfig).toHaveBeenLastCalledWith({ port: 24681 });
  });

  it("locks Start, Stop, Rotate Key, LAN enable, and Gateway Mode against rapid synchronous double-clicks and releases after rejection and success (#3036)", async () => {
    const api = createMockBridge({ status: sampleStatus({ running: false }) });

    // 1. Start rapid double-click: first attempt rejects -> lock releases -> second attempt succeeds.
    let rejectStart!: (err: Error) => void;
    let resolveStart!: (val: {
      ok: true;
      data: DesktopUnifiedGatewayStatus;
    }) => void;
    vi.mocked(api.start)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectStart = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );

    renderGatewayPage();
    const startBtn = await screen.findByTestId("unified-gateway-start-btn");

    // Same-tick double-click before React re-renders disabled.
    fireEvent.click(startBtn);
    fireEvent.click(startBtn);
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(api.start).toHaveBeenCalledTimes(1);

    // Reject first start and confirm lock releases cleanly.
    rejectStart(new Error("transient start failure"));
    await screen.findByTestId("unified-gateway-error-banner");

    fireEvent.click(screen.getByTestId("unified-gateway-start-btn"));
    fireEvent.click(screen.getByTestId("unified-gateway-start-btn"));
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(api.start).toHaveBeenCalledTimes(2);

    resolveStart({
      ok: true,
      data: sampleStatus({ running: true, enabled: true, boundPort: 23333 }),
    });
    await waitFor(() =>
      expect(screen.getByTestId("unified-gateway-status-pill")).toHaveAttribute(
        "data-gateway-state",
        "running",
      ),
    );

    // 2. Stop confirmation rapid double-click: rejects first -> releases -> succeeds second.
    let rejectStop!: (err: Error) => void;
    let resolveStop!: (val: {
      ok: true;
      data: DesktopUnifiedGatewayStatus;
    }) => void;
    vi.mocked(api.stop)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectStop = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStop = resolve;
          }),
      );

    fireEvent.click(screen.getByTestId("unified-gateway-stop-btn"));
    const stopConfirm1 = screen.getByRole("button", { name: "Stop gateway" });
    fireEvent.click(stopConfirm1);
    fireEvent.click(stopConfirm1);
    await waitFor(() => expect(api.stop).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(api.stop).toHaveBeenCalledTimes(1);

    rejectStop(new Error("transient stop failure"));
    await screen.findByTestId("unified-gateway-error-banner");

    fireEvent.click(screen.getByTestId("unified-gateway-stop-btn"));
    const stopConfirm2 = screen.getByRole("button", { name: "Stop gateway" });
    fireEvent.click(stopConfirm2);
    fireEvent.click(stopConfirm2);
    await waitFor(() => expect(api.stop).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(api.stop).toHaveBeenCalledTimes(2);

    resolveStop({ ok: true, data: sampleStatus({ running: false }) });
    await waitFor(() =>
      expect(screen.getByTestId("unified-gateway-status-pill")).toHaveAttribute(
        "data-gateway-state",
        "stopped",
      ),
    );

    // 3. Rotate API key confirmation rapid double-click: rejects first -> releases -> succeeds second.
    let rejectRotate!: (err: Error) => void;
    let resolveRotate!: (val: {
      ok: true;
      data: { apiKey: string; maskedKey: string };
    }) => void;
    vi.mocked(api.rotateKey)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRotate = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRotate = resolve;
          }),
      );

    fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
    fireEvent.click(screen.getByTestId("unified-gateway-api-key-reset"));
    const resetConfirm = screen.getByRole("button", { name: "Reset key" });
    fireEvent.click(resetConfirm);
    fireEvent.click(resetConfirm);
    await waitFor(() => expect(api.rotateKey).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(api.rotateKey).toHaveBeenCalledTimes(1);

    rejectRotate(new Error("rotate failure"));
    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-error-banner"),
      ).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Reset key" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset key" }));
    await waitFor(() => expect(api.rotateKey).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(api.rotateKey).toHaveBeenCalledTimes(2);

    vi.mocked(api.getStatus).mockResolvedValue(
      sampleStatus({ running: false, maskedApiKey: "sk-lx-Lock...cdef" }),
    );
    resolveRotate({
      ok: true,
      data: {
        apiKey: "sk-lx-LockedRotateKey0123456789abcdef",
        maskedKey: "sk-lx-Lock...cdef",
      },
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-LockedRotateKey0123456789abcdef"),
    );

    // 4. Model exposure switch rapid double-click dispatches updateConfig once.
    let resolveExposure!: (val: {
      ok: true;
      data: DesktopUnifiedGatewayStatus;
    }) => void;
    vi.mocked(api.updateConfig).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExposure = resolve;
        }),
    );
    const exposeSwitch = screen.getByTestId("gateway-expose-model-qwen-2.5-7b");
    fireEvent.click(exposeSwitch);
    fireEvent.click(exposeSwitch);
    await waitFor(() => expect(api.updateConfig).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(api.updateConfig).toHaveBeenCalledTimes(1);
    resolveExposure({
      ok: true,
      data: sampleStatus({
        modelExposure: { "qwen-2.5-7b": false, "gemma-3-4b": true },
      }),
    });
    await waitFor(() => expect(exposeSwitch).not.toBeDisabled());
  });

  it("locks Enter Gateway Mode against rapid double-clicks and releases after rejection (#3036)", async () => {
    createMockBridge();
    let rejectCheckBusy!: (err: Error) => void;
    let resolveCheckBusy!: (val: {
      busy: boolean;
      activeOperations: number;
      activeModelInvokes: number;
      voiceActive: boolean;
      updateTransitioning: boolean;
    }) => void;
    const checkBusy = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectCheckBusy = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCheckBusy = resolve;
          }),
      );
    const enter = vi.fn(async () => ({
      ok: true as const,
      state: {
        appMode: "gateway" as const,
        phase: "gateway" as const,
        stoppedServicesCount: 6,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: "2026-12-28T00:00:00Z",
      },
    }));
    (window as { lingerDesktop?: Record<string, unknown> }).lingerDesktop = {
      ...(window as { lingerDesktop?: Record<string, unknown> }).lingerDesktop,
      gatewayMode: {
        getState: vi.fn(),
        checkBusy,
        enter,
        exit: vi.fn(),
        onState: vi.fn(() => () => {}),
      },
    };

    renderGatewayPage();
    const enterBtn = await screen.findByTestId(
      "unified-gateway-enter-mode-btn",
    );
    fireEvent.click(enterBtn);
    fireEvent.click(enterBtn);
    expect(checkBusy).toHaveBeenCalledTimes(1);

    rejectCheckBusy(new Error("check failed"));
    await screen.findByTestId("unified-gateway-error-banner");

    fireEvent.click(enterBtn);
    fireEvent.click(enterBtn);
    expect(checkBusy).toHaveBeenCalledTimes(2);

    resolveCheckBusy({
      busy: false,
      activeOperations: 0,
      activeModelInvokes: 0,
      voiceActive: false,
      updateTransitioning: false,
    });
    await waitFor(() => expect(enter).toHaveBeenCalledTimes(1));
  });

  it("preserves the gateway lifecycle lock across unmount and remount until the in-flight start settles", async () => {
    for (const remountRunning of [false, true]) {
      const api = createMockBridge({
        status: sampleStatus({ running: false }),
      });
      let resolveStart!: (val: {
        ok: true;
        data: DesktopUnifiedGatewayStatus;
      }) => void;
      vi.mocked(api.start).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );

      const first = renderGatewayPage();
      fireEvent.click(await screen.findByTestId("unified-gateway-start-btn"));
      await waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));

      // Simulate switching away from the Settings tab while start() is still pending.
      first.unmount();
      vi.mocked(api.getStatus).mockResolvedValue(
        sampleStatus({ running: remountRunning }),
      );
      const second = renderGatewayPage({ queryClient: first.queryClient });

      if (remountRunning) {
        const stopBtn = await screen.findByTestId("unified-gateway-stop-btn");
        expect(stopBtn).toHaveAttribute("aria-busy", "true");
        fireEvent.click(stopBtn);
        const confirmBtn = screen.getByRole("button", { name: "Stop gateway" });
        expect(confirmBtn).toBeDisabled();
        fireEvent.click(confirmBtn);
      } else {
        const startBtn = await screen.findByTestId("unified-gateway-start-btn");
        expect(startBtn).toBeDisabled();
        fireEvent.click(startBtn);
      }

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(
        vi.mocked(api.start).mock.calls.length +
          vi.mocked(api.stop).mock.calls.length,
      ).toBe(1);

      // Once the original start settles, the cross-mount lock releases cleanly.
      const finalStatus = sampleStatus({
        running: true,
        enabled: true,
        boundPort: 23333,
      });
      vi.mocked(api.getStatus).mockResolvedValue(finalStatus);
      resolveStart({ ok: true, data: finalStatus });

      await waitFor(() =>
        expect(
          screen.getByTestId("unified-gateway-stop-btn"),
        ).not.toHaveAttribute("aria-busy", "true"),
      );
      second.unmount();
    }
  });
});
