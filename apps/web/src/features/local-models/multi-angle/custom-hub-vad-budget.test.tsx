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
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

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
    let liveCustomList: LocalCustomModelView[] = [];

    runtime.server.on("GET", localCustomModelsPath, () => ({
      computer_id: computerId,
      online: true,
      models: liveCustomList,
    }));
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
      liveCustomList = [
        {
          id: "custom-kokoro-onnx",
          name: "Kokoro-82M-ONNX",
          origin: "remote",
          category: "tts",
          format: "onnx",
          engine: "sherpa-onnx",
          source: "huggingface",
          repo_id: "hexgrad/Kokoro-82M-ONNX",
          estimated_disk_bytes: 310 * MiB,
          disk_bytes: 310 * MiB,
          state: "installed",
          installed: true,
          can_remove: true,
          deletes_files_on_remove: true,
        },
      ];
      return {
        accepted: true,
        computer_id: computerId,
        model: liveCustomList[0],
        models: liveCustomList,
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
    // Verify distinct vlm, reranker, and video pills all dispatch exact modalities (P1-5)
    for (const mod of ["vlm", "reranker", "video", "tts"] as const) {
      fireEvent.click(document.querySelector(`[data-hub-modality="${mod}"]`)!);
      await waitFor(() => {
        expect(seenModalities).toContain(mod);
      });
    }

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

    // P2-3: Live registry cache drives button state -> Installed, and recovers when removed/failed!
    await waitFor(() => {
      const btn = document.querySelector(
        '[data-hub-install-repo="hexgrad/Kokoro-82M-ONNX"]',
      ) as HTMLButtonElement;
      expect(btn.getAttribute("data-hub-install-state")).toBe("installed");
      expect(btn.disabled).toBe(true);
    });

    liveCustomList = [];
    await qcOnline.invalidateQueries();
    await waitFor(() => {
      const btn = document.querySelector(
        '[data-hub-install-repo="hexgrad/Kokoro-82M-ONNX"]',
      ) as HTMLButtonElement;
      expect(btn.getAttribute("data-hub-install-state")).toBe("available");
      expect(btn.disabled).toBe(false);
    });
  });

  it("renders honest VAD runtime state: never claims silero without runtime confirmation", async () => {
    const runtime = createTestTeamHubRuntime();
    const vadState: {
      detector?: "silero" | "rms_fallback" | "unknown";
      running: boolean;
      state: "loaded" | "stopped" | "standby";
      computerStatus: "online" | "offline";
    } = {
      running: true,
      state: "loaded",
      computerStatus: "online",
    };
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
        available: true,
        computer: {
          computer_id: computerId,
          display_name: "Demo Studio Mac",
          status: vadState.computerStatus,
        },
        models: [],
        ...(vadState.detector
          ? {
              runtime: {
                running: vadState.running,
                state: vadState.state,
                requested_device: "gpu",
                vram_used_bytes: 0,
                ram_used_bytes: 0,
                keep_loaded_seconds: 900,
                active_sessions: vadState.running ? 1 : 0,
                vad_detector: vadState.detector,
              },
            }
          : {}),
      }),
    );

    // Case 1 (P1-8 adversarial): No Desktop bridge + local_speech_enabled=true + local_speech_ready=false + models=[]
    // MUST NOT render silero ready! Must honestly show unverified.
    const qcNoBridge = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resNoBridge = render(
      <MemoryRouter>
        <QueryClientProvider client={qcNoBridge}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        resNoBridge.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("unverified");
    });
    expect(
      resNoBridge.container.querySelector('[data-vad-status-pill="silero"]'),
    ).toBeNull();

    cleanup();

    // Case 2: Desktop Slim without Voice Pack + no reported vad_detector -> honest pack_missing (NEVER "Fallback active"!)
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      optionalPacks: {
        getSnapshot: async () => ({
          profile: "slim",
          packs: [{ id: "voice", state: "not-installed", supported: true }],
        }),
        install: async () => ({ state: "installed" }),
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
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("pack_missing");
      expect(
        container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("unknown");
    });
    expect(container.textContent).not.toMatch(/Fallback active/i);
    expect(container.textContent).toMatch(/Install Voice Pack/i);

    cleanup();

    // Case 3: Desktop Voice Pack installed, runtime NOT yet reporting silero -> honest standby (NOT silero ready!)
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
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("standby");
      expect(
        res2.container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("unknown");
    });

    cleanup();

    // Case 4: Desktop Voice Pack IS installed, and runtime explicitly reports vad_detector="rms_fallback" ->
    // MUST NOT falsely claim "The local Voice Pack is not installed yet"!
    vadState.detector = "rms_fallback";
    const qcRmsWithPack = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resRmsWithPack = render(
      <MemoryRouter>
        <QueryClientProvider client={qcRmsWithPack}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        resRmsWithPack.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("rms_fallback");
      expect(
        resRmsWithPack.container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("rms");
    });
    expect(resRmsWithPack.container.textContent).not.toMatch(
      /Voice Pack is not installed yet/i,
    );
    expect(resRmsWithPack.container.textContent).toMatch(
      /Voice Pack is installed, but the voice runtime fell back to RMS/i,
    );

    cleanup();

    // Case 5: Slim without Voice Pack + runtime explicitly reports vad_detector="rms_fallback" -> RMS fallback + install CTA
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      optionalPacks: {
        getSnapshot: async () => ({
          profile: "slim",
          packs: [{ id: "voice", state: "not-installed", supported: true }],
        }),
        install: async () => ({ state: "installed" }),
      },
    };
    const qcRmsNoPack = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resRmsNoPack = render(
      <MemoryRouter>
        <QueryClientProvider client={qcRmsNoPack}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        resRmsNoPack.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("rms_fallback");
      expect(
        resRmsNoPack.container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("rms");
    });
    expect(resRmsNoPack.container.textContent).toMatch(/Install Voice Pack/i);

    cleanup();

    // Case 6: Live voice runtime explicitly confirms vad_detector="silero" -> lights up Silero Ready!
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vadState.detector = "silero";
    const qc3 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const res3 = render(
      <MemoryRouter>
        <QueryClientProvider client={qc3}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        res3.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("silero");
      expect(
        res3.container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("silero");
    });

    cleanup();

    // Case 7 (Round-3 P1-8): Runtime stopped (running=false, state="stopped") even with stale vad_detector="silero"
    // MUST NOT display "Ready" or "Confirmed active"!
    vadState.detector = "silero";
    vadState.running = false;
    vadState.state = "stopped";
    vadState.computerStatus = "online";
    const qcStopped = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resStopped = render(
      <MemoryRouter>
        <QueryClientProvider client={qcStopped}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        resStopped.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("stopped");
      expect(
        resStopped.container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("unknown");
    });
    expect(resStopped.container.textContent).not.toMatch(
      /Confirmed active|Ready/i,
    );

    cleanup();

    // Case 8 (Round-3 P1-8): Computer offline with stale vad_detector="silero" MUST show offline, NEVER Ready/Confirmed active!
    vadState.detector = "silero";
    vadState.running = true;
    vadState.state = "loaded";
    vadState.computerStatus = "offline";
    const qcOffline = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resOffline = render(
      <MemoryRouter>
        <QueryClientProvider client={qcOffline}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        resOffline.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("offline");
      expect(
        resOffline.container
          .querySelector("[data-vad-status-card]")
          ?.getAttribute("data-vad-engine"),
      ).toBe("unknown");
    });
    expect(resOffline.container.textContent).not.toMatch(
      /Confirmed active|Ready/i,
    );

    cleanup();

    // Case 9 (Round-3 P1-8): rms_fallback with unconfirmed pack (no Desktop bridge) -> neutral copy, NEVER "Voice Pack is not installed"!
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vadState.detector = "rms_fallback";
    vadState.running = true;
    vadState.state = "loaded";
    vadState.computerStatus = "online";
    const qcNeutralNoBridge = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resNeutralNoBridge = render(
      <MemoryRouter>
        <QueryClientProvider client={qcNeutralNoBridge}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        resNeutralNoBridge.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("rms_fallback");
    });
    expect(resNeutralNoBridge.container.textContent).not.toMatch(
      /Voice Pack is not installed/i,
    );

    cleanup();

    // Case 10 (Round-3 P1-8): rms_fallback with pack state "verifying" -> neutral copy, NEVER "Voice Pack is not installed"!
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      optionalPacks: {
        getSnapshot: async () => ({
          profile: "slim",
          packs: [{ id: "voice", state: "verifying", supported: true }],
        }),
      },
    };
    const qcNeutralVerifying = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resNeutralVerifying = render(
      <MemoryRouter>
        <QueryClientProvider client={qcNeutralVerifying}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VadStatusCard computerId={computerId} tenantId={tenantId} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(
        resNeutralVerifying.container
          .querySelector("[data-vad-status-pill]")
          ?.getAttribute("data-vad-status-pill"),
      ).toBe("rms_fallback");
    });
    expect(resNeutralVerifying.container.textContent).not.toMatch(
      /Voice Pack is not installed/i,
    );
  });

  it("aborts stale probe when repo changes, preserves user-edited fields, handles already-installed cancel, and sanitizes unknown errors", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveStaleProbe!: (value: unknown) => void;
    let submittedInstallBody: Record<string, unknown> | null = null;
    let cancelHitCount = 0;

    const downloadingModel: LocalCustomModelView = {
      id: "custom-dl-1",
      name: "Race Model",
      origin: "remote",
      category: "embedding",
      format: "onnx",
      engine: "onnx-runtime",
      repo_id: "org/race-model",
      estimated_disk_bytes: 200 * MiB,
      disk_bytes: 0,
      state: "downloading",
      installed: false,
      can_remove: true,
      deletes_files_on_remove: true,
    };

    runtime.server.on("GET", localCustomModelsPath, () => ({
      computer_id: computerId,
      online: true,
      models: [downloadingModel],
    }));
    runtime.server.on("POST", localCustomModelProbePath, ({ body }) => {
      const payload = (body ?? {}) as { repo_id?: string };
      if (payload.repo_id === "org/A") {
        return new Promise((resolve) => {
          resolveStaleProbe = resolve;
        });
      }
      return teamHubErrorResponse(
        502,
        "INTERNAL_UNMAPPED_PANIC",
        "dial tcp 10.0.0.1:8080: raw internal traceback",
      );
    });
    runtime.server.on("POST", localCustomModelsPath, ({ body }) => {
      submittedInstallBody = (body ?? null) as Record<string, unknown> | null;
      return {
        accepted: true,
        computer_id: computerId,
        models: [downloadingModel],
      };
    });
    runtime.server.on("DELETE", localCustomModelItemPath, () => {
      cancelHitCount += 1;
      return {
        computer_id: computerId,
        id: "custom-dl-1",
        origin: "remote",
        removed: false,
        deleted_files: false,
        cancelled: false,
        already_installed: true,
        models: [],
      };
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={qc}>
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
      expect(screen.getByText("Race Model")).toBeTruthy();
    });

    // P1-7: Probe org/A -> while in flight, change input to org/B and fill name "chosen-B"
    const repoInput = container.querySelector(
      "[data-custom-repo-input]",
    ) as HTMLInputElement;
    fireEvent.change(repoInput, { target: { value: "org/A" } });
    fireEvent.click(container.querySelector("[data-custom-probe-btn]")!);

    await waitFor(() => {
      expect(resolveStaleProbe).toBeTypeOf("function");
    });

    fireEvent.change(repoInput, { target: { value: "org/B" } });
    const nameInput = container.querySelector(
      'form[data-custom-remote-card] input[maxlength="128"]',
    ) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "chosen-B" } });

    // Late org/A probe resolves with stale name & tts category -> MUST be ignored!
    resolveStaleProbe({
      computer_id: computerId,
      repo_id: "org/A",
      source: "huggingface",
      suggested_id: "custom-org-a",
      suggested_name: "stale-A",
      detected_format: "onnx",
      suggested_category: "tts",
      suggested_engine: "sherpa-onnx",
      estimated_disk_bytes: 100 * MiB,
      estimated_peak_bytes: 150 * MiB,
      file_count: 2,
      weight_file_count: 1,
      has_weights: true,
      fit: "fits_comfortably",
    });

    // Wait a tick and submit install -> MUST submit org/B + chosen-B (never stale-A or tts)
    await Promise.resolve();
    fireEvent.click(
      container.querySelector(
        'form[data-custom-remote-card] button[type="submit"]',
      )!,
    );
    await waitFor(() => {
      expect(submittedInstallBody).toMatchObject({
        mode: "remote",
        repo_id: "org/B",
        name: "chosen-B",
        category: "other",
      });
    });

    // P2-5: Unmapped backend error MUST NOT leak raw internal prose
    fireEvent.change(repoInput, { target: { value: "org/panic" } });
    fireEvent.click(container.querySelector("[data-custom-probe-btn]")!);
    await waitFor(() => {
      expect(
        screen.getByText(/Could not complete the custom model action/i),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/raw internal traceback/i)).toBeNull();

    // P1-1: Cancel response with already_installed=true shows honest kept message (not "Cancelled download")
    fireEvent.click(
      container.querySelector('[data-custom-cancel-btn="custom-dl-1"]')!,
    );
    await waitFor(() => {
      expect(cancelHitCount).toBe(1);
      expect(
        screen.getByText(/already finished downloading and was kept intact/i),
      ).toBeTruthy();
    });
  });

  it("clears completed probe auto-fill suggestions on repo change and auto-fills next probed repo cleanly (P1-7)", async () => {
    const runtime = createTestTeamHubRuntime();
    const submittedBodies: Record<string, unknown>[] = [];

    runtime.server.on("GET", localCustomModelsPath, () => ({
      computer_id: computerId,
      online: true,
      models: [],
    }));
    runtime.server.on("POST", localCustomModelProbePath, ({ body }) => {
      const payload = (body ?? {}) as { repo_id?: string };
      if (payload.repo_id === "org/A") {
        return {
          computer_id: computerId,
          repo_id: "org/A",
          source: "huggingface",
          suggested_id: "custom-org-a",
          suggested_name: "stale-A",
          detected_format: "onnx",
          suggested_category: "tts",
          suggested_engine: "sherpa-onnx",
          estimated_disk_bytes: 120 * MiB,
          estimated_peak_bytes: 180 * MiB,
          file_count: 3,
          weight_file_count: 1,
          has_weights: true,
          fit: "fits_comfortably",
        };
      }
      return {
        computer_id: computerId,
        repo_id: "org/B",
        source: "huggingface",
        suggested_id: "custom-org-b",
        suggested_name: "fresh-B",
        detected_format: "onnx",
        suggested_category: "embedding",
        suggested_engine: "onnx-runtime",
        estimated_disk_bytes: 200 * MiB,
        estimated_peak_bytes: 300 * MiB,
        file_count: 4,
        weight_file_count: 1,
        has_weights: true,
        fit: "fits_comfortably",
      };
    });
    runtime.server.on("POST", localCustomModelsPath, ({ body }) => {
      submittedBodies.push((body ?? {}) as Record<string, unknown>);
      return {
        accepted: true,
        computer_id: computerId,
        models: [],
      };
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={qc}>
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

    const repoInput = container.querySelector(
      "[data-custom-repo-input]",
    ) as HTMLInputElement;
    const nameInput = container.querySelector(
      'form[data-custom-remote-card] input[maxlength="128"]',
    ) as HTMLInputElement;

    // 1. Probe org/A and wait for auto-filled "stale-A" + "tts".
    fireEvent.change(repoInput, { target: { value: "org/A" } });
    fireEvent.click(container.querySelector("[data-custom-probe-btn]")!);
    await waitFor(() => {
      expect(nameInput.value).toBe("stale-A");
    });

    // 2. Switch repo to org/B directly -> stale-A & tts MUST immediately clear, and install POST MUST NOT leak them!
    fireEvent.change(repoInput, { target: { value: "org/B" } });
    await waitFor(() => {
      expect(nameInput.value).toBe("");
    });
    fireEvent.click(
      container.querySelector(
        'form[data-custom-remote-card] button[type="submit"]',
      )!,
    );
    await waitFor(() => {
      expect(submittedBodies.length).toBe(1);
    });
    expect(submittedBodies[0]).toEqual({
      mode: "remote",
      repo_id: "org/B",
      source: "auto",
      category: "other",
    });

    // 3. Subsequent probe of org/B cleanly auto-fills "fresh-B" + "embedding".
    fireEvent.change(repoInput, { target: { value: "org/B" } });
    fireEvent.click(container.querySelector("[data-custom-probe-btn]")!);
    await waitFor(() => {
      expect(nameInput.value).toBe("fresh-B");
    });
    fireEvent.click(
      container.querySelector(
        'form[data-custom-remote-card] button[type="submit"]',
      )!,
    );
    await waitFor(() => {
      expect(submittedBodies.length).toBe(2);
    });
    expect(submittedBodies[1]).toMatchObject({
      mode: "remote",
      repo_id: "org/B",
      name: "fresh-B",
      category: "embedding",
    });
  });

  it("breaks down ONNX and Audio resident memory honestly (zero when unloaded, distinct segments when active)", () => {
    const view = makeBaseLocalModelsView();

    const idleStatus: LocalMultimodalStatusView = {
      computer_id: computerId,
      online: true,
      available: true,
      arbiter: {
        safe_budget_bytes: Math.round(15.5 * GiB),
        host_total_memory_bytes: 24 * GiB,
        pinned_bytes: Math.round(1.3 * GiB),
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
        resident_memory_estimated: true,
      },
    };
    const activeBudget = computeUnifiedMultimodalBudget(view, activeStatus)!;
    expect(activeBudget.onnxResidentBytes).toBe(512 * MiB);
    expect(activeBudget.audioResidentBytes).toBe(768 * MiB);
    expect(activeBudget.residentMemoryEstimated).toBe(true);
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
    // P2-B: Estimated resident footprint MUST display explicit Estimated badge.
    expect(
      container.querySelector("[data-pool-estimated-badge]")?.textContent,
    ).toMatch(/Estimated/i);
    expect(screen.getByText(/pp-ocrv6-medium/)).toBeTruthy();
    expect(screen.getByText(/lx-kokoro-v1\.1-multi/)).toBeTruthy();

    // P1-6: Active MLX Audio lease overlapping with audio_resident_bytes MUST NOT double count (3.4 GB, not 6.8 GB)!
    const qwenAsrBytes = Math.round(3.4 * GiB);
    const mlxAudioLeaseStatus: LocalMultimodalStatusView = {
      ...idleStatus,
      arbiter: {
        ...idleStatus.arbiter!,
        active_modality: "audio",
        active_multimodal_bytes: qwenAsrBytes,
        audio_resident_bytes: qwenAsrBytes,
        audio_active_models: ["lx-qwen3-asr-1.7b-8bit"],
        active_leases: 1,
      },
    };
    const dedupBudget = computeUnifiedMultimodalBudget(
      view,
      mlxAudioLeaseStatus,
    )!;
    expect(dedupBudget.audioResidentBytes).toBe(qwenAsrBytes);
    expect(dedupBudget.activeMultimodalBytes).toBe(0);
    expect(dedupBudget.activeModelBytes - idleBudget.activeModelBytes).toBe(
      qwenAsrBytes,
    );
  });
});
