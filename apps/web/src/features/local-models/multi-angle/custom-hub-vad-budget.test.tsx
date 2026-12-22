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

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { HardwareBudgetBar } from "../hardware-budget-bar";
import { HubSearchDrawer } from "../hub-search-drawer";
import {
  localModelsHubSearchPath,
  type LocalModelsHubSearchResponse,
  type LocalModelsView,
  type LocalMultimodalStatusView,
} from "../local-models-queries";
import { computeUnifiedMultimodalBudget } from "../multimodal-budget";
import { MultimodalBudgetSection } from "../multimodal-budget-section";
import {
  localCustomModelItemPath,
  localCustomModelProbePath,
  localCustomModelsPath,
  type LocalCustomModelView,
} from "./custom-models-queries";
import { CustomModelsSection } from "./custom-models-section";
import { VadStatusCard } from "./vad-status-card";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const tenantId = "tenant-demo";
const computerId = "computer-mac-24";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

function makeBaseLocalModelsView(): LocalModelsView {
  return {
    available: true,
    viewer_is_owner: true,
    computer: {
      id: computerId,
      name: "Demo Mac",
      status: "online",
      host: {
        os: "darwin",
        arch: "arm64",
        ram_total_bytes: 24 * GiB,
        disk_free_bytes: 120 * GiB,
      },
    },
    pools: [
      {
        id: "unified",
        kind: "unified",
        total_bytes: 18 * GiB,
        used_bytes: 6 * GiB,
        holders: [],
      },
    ],
    models: [
      {
        model: {
          id: "qwen3-4b:Q4_K_M",
          name: "Qwen3 4B",
          state: "loaded",
          engine: "omlx",
          memory_bytes: 4 * GiB,
          download_bytes: 3 * GiB,
          quantization: "Q4_K_M",
        },
      },
    ],
  } as unknown as LocalModelsView;
}

describe("Phase 4 Web UI: Custom Models, Multi-Modality Hub, VAD Card & ONNX/Audio Memory Pool", () => {
  it("probes a remote repo, imports a local folder, and unregisters without destructive deletion", async () => {
    const runtime = createTestTeamHubRuntime();
    let models: LocalCustomModelView[] = [
      {
        id: "custom-existing-local",
        name: "My Local ONNX",
        origin: "local_import" as const,
        category: "asr" as const,
        format: "onnx",
        engine: "sherpa-onnx",
        local_path: "/Users/demo/models/my-asr",
        estimated_disk_bytes: 200 * MiB,
        disk_bytes: 200 * MiB,
        state: "installed" as const,
        installed: true,
        can_remove: true,
        deletes_files_on_remove: false,
      },
    ];

    runtime.server.on("GET", localCustomModelsPath, () => ({
      computer_id: computerId,
      online: true,
      models,
    }));
    runtime.server.on("POST", localCustomModelProbePath, () => ({
      computer_id: computerId,
      repo_id: "BAAI/bge-m3-onnx",
      source: "huggingface",
      suggested_id: "custom-baai-bge-m3-onnx",
      suggested_name: "bge-m3-onnx",
      detected_format: "onnx",
      suggested_category: "embedding",
      suggested_engine: "onnx-runtime",
      estimated_disk_bytes: 540 * MiB,
      estimated_peak_bytes: 700 * MiB,
      file_count: 5,
      weight_file_count: 1,
      has_weights: true,
      fit: "fits_comfortably",
    }));
    runtime.server.on("POST", localCustomModelsPath, ({ body }) => {
      const payload = (body ?? {}) as { mode?: string; local_path?: string };
      if (payload.mode === "local_import") {
        const added = {
          id: "custom-imported-dir",
          name: "Imported Dir",
          origin: "local_import" as const,
          category: "embedding" as const,
          format: "onnx",
          engine: "onnx-runtime",
          local_path: payload.local_path ?? "/Users/demo/onnx",
          estimated_disk_bytes: 120 * MiB,
          disk_bytes: 120 * MiB,
          state: "installed" as const,
          installed: true,
          can_remove: true,
          deletes_files_on_remove: false,
        };
        models = [...models, added];
        return {
          accepted: true,
          computer_id: computerId,
          model: added,
          models,
        };
      }
      return {
        accepted: true,
        computer_id: computerId,
        models,
      };
    });
    runtime.server.on("DELETE", localCustomModelItemPath, () => {
      models = [];
      return {
        computer_id: computerId,
        id: "custom-existing-local",
        origin: "local_import",
        removed: true,
        deleted_files: false,
        models,
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CustomModelsSection
              computerId={computerId}
              readOnly={false}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("My Local ONNX")).toBeTruthy();
    });

    // Probe a remote repo
    const repoInput = container.querySelector("[data-custom-repo-input]")!;
    fireEvent.change(repoInput, { target: { value: "BAAI/bge-m3-onnx" } });
    fireEvent.click(container.querySelector("[data-custom-probe-btn]")!);

    await waitFor(() => {
      expect(
        container.querySelector("[data-custom-probe-result]"),
      ).toBeTruthy();
    });
    expect(screen.getByText(/onnx-runtime/i)).toBeTruthy();

    // Import a local directory
    const pathInput = container.querySelector(
      "[data-custom-local-path-input]",
    )!;
    fireEvent.change(pathInput, { target: { value: "/Users/demo/new-onnx" } });
    fireEvent.click(container.querySelector("[data-custom-import-local-btn]")!);

    await waitFor(() => {
      expect(screen.getByText("Imported Dir")).toBeTruthy();
    });

    // Unregister local folder
    fireEvent.click(
      container.querySelector(
        '[data-custom-remove-btn="custom-existing-local"]',
      )!,
    );
    await waitFor(() => {
      expect(
        screen.getByText(/original folder was not modified/i),
      ).toBeTruthy();
    });
  });

  it("blocks Hub one-click install under Air-Gapped Mode and supports multi-modality filtering + install when online", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenModalities: string[] = [];
    let installCalledWith: Record<string, unknown> | null = null;

    runtime.server.on("GET", localModelsHubSearchPath, ({ query }) => {
      seenModalities.push(query.get("modality") ?? "all");
      const resp: LocalModelsHubSearchResponse = {
        computer_id: computerId,
        online: true,
        supported: true,
        query: query.get("q") ?? "Qwen3",
        hub: "all",
        format: "auto",
        modality: (query.get("modality") as "tts") ?? "all",
        platform: "darwin",
        arch: "arm64",
        supported_formats: ["mlx", "gguf", "onnx", "sherpa-onnx"],
        results: [
          {
            hub: "huggingface",
            repo_id: "hexgrad/Kokoro-82M-ONNX",
            title: "Kokoro-82M-ONNX",
            owner: "hexgrad",
            format: "onnx",
            modality: "tts",
            suggested_engine: "sherpa-onnx",
            estimated_disk_bytes: 310 * MiB,
            estimated_memory_bytes: 420 * MiB,
            downloads: 42_000,
            likes: 880,
            url: "https://huggingface.co/hexgrad/Kokoro-82M-ONNX",
            fit: "fits_comfortably",
            compatible: true,
            gated: false,
          },
        ],
        warnings: [],
      };
      return resp;
    });
    runtime.server.on("POST", localCustomModelsPath, ({ body }) => {
      installCalledWith = (body ?? null) as Record<string, unknown> | null;
      return {
        accepted: true,
        computer_id: computerId,
        models: [],
      };
    });

    // 1. Air-Gapped Mode disables one-click install button and shows notice.
    const qcAirgap = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qcAirgap}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: true }}>
            <HubSearchDrawer
              client={runtime.client}
              computerId={computerId}
              onClose={vi.fn()}
              open
              tenantId={tenantId}
            />
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("hexgrad/Kokoro-82M-ONNX")).toBeTruthy();
    });
    const disabledBtn = document.querySelector(
      '[data-hub-install-repo="hexgrad/Kokoro-82M-ONNX"]',
    ) as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    expect(document.querySelector("[data-hub-airgap-notice]")).toBeTruthy();

    cleanup();

    // 2. Online mode filters by TTS modality and triggers one-click install.
    const qcOnline = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qcOnline}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: true, enabled: false }}>
            <HubSearchDrawer
              client={runtime.client}
              computerId={computerId}
              onClose={vi.fn()}
              open
              tenantId={tenantId}
            />
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("hexgrad/Kokoro-82M-ONNX")).toBeTruthy();
    });
    fireEvent.click(document.querySelector('[data-hub-modality="tts"]')!);
    await waitFor(() => {
      expect(seenModalities).toContain("tts");
    });

    fireEvent.click(
      document.querySelector(
        '[data-hub-install-repo="hexgrad/Kokoro-82M-ONNX"]',
      )!,
    );
    await waitFor(() => {
      expect(installCalledWith).toMatchObject({
        mode: "remote",
        repo_id: "hexgrad/Kokoro-82M-ONNX",
        source: "huggingface",
        category: "tts",
      });
    });
  });

  it("renders honest Silero VAD vs RMS fallback status from real Voice Pack & policy state", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        voice_available: true,
        local_speech_enabled: true,
        local_speech_available: true,
        local_speech_ready: false,
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
      () => ({
        available: false,
        models: [],
      }),
    );

    // Case 1: Desktop Slim without Voice Pack -> honest RMS fallback
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      optionalPacks: {
        getSnapshot: async () => ({
          profile: "slim",
          packs: [{ id: "voice", state: "not-installed", supported: true }],
        }),
      },
    };
    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={qc1}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("rms");
    });

    cleanup();

    // Case 2: Desktop with Voice Pack installed -> honest Silero VAD Ready
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      optionalPacks: {
        getSnapshot: async () => ({
          profile: "offline-full",
          packs: [{ id: "voice", state: "installed", supported: true }],
        }),
      },
    };
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const res2 = render(
      <MemoryRouter>
        <QueryClientProvider client={qc2}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        res2.container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("silero");
    });
  });

  it("breaks down ONNX and Audio resident memory honestly (zero when unloaded, distinct segments when active)", () => {
    const view = makeBaseLocalModelsView();

    const idleStatus: LocalMultimodalStatusView = {
      computer_id: computerId,
      online: true,
      available: true,
      arbiter: {
        safe_budget_bytes: 15.5 * GiB,
        host_total_memory_bytes: 24 * GiB,
        pinned_bytes: 1.3 * GiB,
        loaded_llm_bytes: 4 * GiB,
        active_multimodal_bytes: 0,
        onnx_resident_bytes: 0,
        audio_resident_bytes: 0,
        active_leases: 0,
        exclusive_active: false,
        queued_waiters: 0,
      },
    };
    const idleBudget = computeUnifiedMultimodalBudget(view, idleStatus)!;
    expect(idleBudget.onnxResidentBytes).toBe(0);
    expect(idleBudget.audioResidentBytes).toBe(0);

    const activeStatus: LocalMultimodalStatusView = {
      ...idleStatus,
      arbiter: {
        ...idleStatus.arbiter!,
        onnx_resident_bytes: 512 * MiB,
        audio_resident_bytes: 768 * MiB,
        onnx_active_models: ["pp-ocrv6-medium"],
        audio_active_models: ["lx-kokoro-v1.1-multi"],
      },
    };
    const activeBudget = computeUnifiedMultimodalBudget(view, activeStatus)!;
    expect(activeBudget.onnxResidentBytes).toBe(512 * MiB);
    expect(activeBudget.audioResidentBytes).toBe(768 * MiB);
    expect(activeBudget.onnxPercent).toBeGreaterThan(0);
    expect(activeBudget.audioPercent).toBeGreaterThan(0);

    const { container } = render(
      <MemoryRouter>
        <HardwareBudgetBar
          computerId={computerId}
          liveMultimodalStatus={activeStatus}
          tenantId={tenantId}
          view={view}
        />
        <MultimodalBudgetSection liveStatus={activeStatus} view={view} />
      </MemoryRouter>,
    );

    expect(
      container.querySelector('[data-memory-segment="onnx"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-memory-segment="audio"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-multimodal-bar-segment="onnx"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('[data-multimodal-bar-segment="audio"]'),
    ).toBeTruthy();
    expect(screen.getByText(/pp-ocrv6-medium/)).toBeTruthy();
    expect(screen.getByText(/lx-kokoro-v1\.1-multi/)).toBeTruthy();
  });
});
