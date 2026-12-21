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
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-query-keys";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/local-models-multi-angle.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type { LocalMultimodalStatusView } from "../local-models-queries";
import { labView } from "../local-models-test-support";
import { HardwareAccelCard } from "./hardware-accel-card";
import {
  localHardwareAccelPath,
  localHardwareAccelQueryKey,
} from "./hardware-accel-queries";
import { type LocalModelAngle, ModelAngleTabs } from "./model-angle-tabs";
import {
  MultiAngleMultimodalPanel,
  OcrComingNextCard,
  useVoiceModelCounts,
  VoiceModelsUnifiedSection,
} from "./multi-angle-sections";

const tenantId = "tenant-northstar";
const computerId = "computer-jenny-mac";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

describe("Local Models Multi-Angle Hub", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it("renders HardwareAccelCard, toggles PUT hardware-accel, and updates status badge", async () => {
    const putCalls: boolean[] = [];
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", localHardwareAccelPath, () => ({
        available_providers: ["metal", "coreml", "cpu"],
        computer_id: computerId,
        detected_backend: "metal" as const,
        device_label: "Apple Silicon · Metal / CoreML",
        effective_backend: "metal" as const,
        enabled: true,
        online: true,
      }))
      .on("PUT", localHardwareAccelPath, ({ body }) => {
        const enabled =
          typeof body === "object" &&
          body !== null &&
          "enabled" in body &&
          Boolean(body.enabled);
        putCalls.push(enabled);
        return {
          available_providers: ["metal", "coreml", "cpu"],
          computer_id: computerId,
          detected_backend: "metal" as const,
          device_label: "Apple Silicon · Metal / CoreML",
          effective_backend: enabled ? "metal" : "cpu",
          enabled,
          online: true,
          voice_use_gpu_synced: true,
        };
      });

    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HardwareAccelCard
              computerId={computerId}
              offline={false}
              readOnly={false}
              tenantId={tenantId}
              view={labView()}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Toggle hardware acceleration for local models",
    });
    await waitFor(() => {
      expect(screen.getByText("Apple Silicon · Metal / CoreML")).toBeVisible();
    });
    expect(toggle).toBeChecked();
    expect(screen.getByText("Active · Metal")).toBeVisible();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(putCalls).toEqual([false]);
      expect(screen.getByText("CPU mode")).toBeVisible();
    });
    expect(toggle).not.toBeChecked();
    expect(
      screen.getByText(
        "Switched to CPU mode for speech and ONNX runtimes and synced with voice settings.",
      ),
    ).toBeVisible();
  });

  it("shows warning on partial sync (voice_use_gpu_synced=false) and invalidates both caches on PUT error", async () => {
    const queryClient = createQueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    let failNextPut = false;
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", localHardwareAccelPath, () => ({
        applies_to: ["voice_asr", "voice_tts", "onnx_extensions"],
        available_providers: ["metal", "coreml", "cpu"],
        computer_id: computerId,
        daemon_synced: true,
        detected_backend: "metal" as const,
        device_label: "Apple Silicon · Metal / CoreML",
        effective_backend: "metal" as const,
        enabled: true,
        excluded_engines: ["mflux", "mlx-video"],
        online: true,
        sync_state: "synced" as const,
        voice_use_gpu_synced: true,
      }))
      .on("PUT", localHardwareAccelPath, ({ body }) => {
        if (failNextPut) {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "daemon unreachable",
          );
        }
        const enabled =
          typeof body === "object" &&
          body !== null &&
          "enabled" in body &&
          Boolean(body.enabled);
        return {
          applies_to: ["voice_asr", "voice_tts", "onnx_extensions"],
          available_providers: ["metal", "coreml", "cpu"],
          computer_id: computerId,
          daemon_synced: true,
          detected_backend: "metal" as const,
          device_label: "Apple Silicon · Metal / CoreML",
          effective_backend: enabled ? "metal" : "cpu",
          enabled,
          excluded_engines: ["mflux", "mlx-video"],
          online: true,
          sync_state: "partial" as const,
          voice_use_gpu_synced: false,
        };
      });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HardwareAccelCard
              computerId={computerId}
              offline={false}
              readOnly={false}
              tenantId={tenantId}
              view={labView()}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Toggle hardware acceleration for local models",
    });
    await waitFor(() => {
      expect(screen.getByText("Active · Metal")).toBeVisible();
    });

    // Partial sync must show warning notice instead of synced success text.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(
        screen.getByText(
          "Saved on this computer, but voice settings could not be synced yet. Try again to reconcile.",
        ),
      ).toBeVisible();
    });
    expect(screen.getByText("Partial sync")).toBeVisible();

    // Failed PUT must invalidate both hardware-accel and voice-settings caches to avoid drift.
    invalidateSpy.mockClear();
    failNextPut = true;
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(
        screen.getByText(
          "Could not update hardware acceleration right now. Try again.",
        ),
      ).toBeVisible();
    });
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) =>
      JSON.stringify(call[0]?.queryKey),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(localHardwareAccelQueryKey(tenantId, computerId)),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(voiceSettingsQueryKey(tenantId)),
    );
  });

  it("cancels in-flight GET queries before PUT settles so stale GET cannot overwrite newer toggle state", async () => {
    const queryClient = createQueryClient();
    const cancelSpy = vi.spyOn(queryClient, "cancelQueries");
    let releaseStaleGet: (() => void) | null = null;
    let getCount = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", localHardwareAccelPath, async () => {
        getCount += 1;
        if (getCount === 1) {
          await new Promise<void>((resolve) => {
            releaseStaleGet = resolve;
          });
        }
        return {
          applies_to: ["voice_asr", "voice_tts", "onnx_extensions"],
          available_providers: ["metal", "coreml", "cpu"],
          computer_id: computerId,
          daemon_synced: true,
          detected_backend: "metal" as const,
          device_label: "Apple Silicon · Metal / CoreML",
          effective_backend: "metal" as const,
          enabled: true,
          excluded_engines: ["mflux", "mlx-video"],
          online: true,
          sync_state: "synced" as const,
          voice_use_gpu_synced: true,
        };
      })
      .on("PUT", localHardwareAccelPath, () => ({
        applies_to: ["voice_asr", "voice_tts", "onnx_extensions"],
        available_providers: ["metal", "coreml", "cpu"],
        computer_id: computerId,
        daemon_synced: true,
        detected_backend: "metal" as const,
        device_label: "Apple Silicon · Metal / CoreML",
        effective_backend: "cpu" as const,
        enabled: false,
        excluded_engines: ["mflux", "mlx-video"],
        online: true,
        sync_state: "synced" as const,
        voice_use_gpu_synced: true,
      }));

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HardwareAccelCard
              computerId={computerId}
              offline={false}
              readOnly={false}
              tenantId={tenantId}
              view={labView()}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Toggle hardware acceleration for local models",
    });
    expect(toggle).toBeChecked();

    // Trigger PUT while initial GET is still in flight.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(screen.getByText("CPU mode")).toBeVisible();
    });
    expect(toggle).not.toBeChecked();

    // Verify cancelQueries was called for both hardware-accel and voice-settings.
    const cancelledKeys = cancelSpy.mock.calls.map((call) =>
      JSON.stringify(call[0]?.queryKey),
    );
    expect(cancelledKeys).toContain(
      JSON.stringify(localHardwareAccelQueryKey(tenantId, computerId)),
    );
    expect(cancelledKeys).toContain(
      JSON.stringify(voiceSettingsQueryKey(tenantId)),
    );

    // Even when the stale GET resolves later, newer PUT state (CPU mode / unchecked) must remain intact.
    const release = releaseStaleGet as (() => void) | null;
    if (release) release();
    await new Promise((r) => setTimeout(r, 30));
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("CPU mode")).toBeVisible();
  });

  it("renders zh-CN translations cleanly for HardwareAccelCard and ModelAngleTabs", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const onSelect = vi.fn<(angle: LocalModelAngle) => void>();
    const zh = zhShard.localModelsMultiAngle;

    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HardwareAccelCard
              computerId={computerId}
              offline={false}
              readOnly={false}
              tenantId={tenantId}
              view={labView()}
            />
            <ModelAngleTabs
              activeAngle="all"
              counts={{
                all: 11,
                asr: 3,
                chat_vision: 3,
                custom: null,
                media: 3,
                ocr: 0,
                retrieval: 2,
                tts: 2,
              }}
              onSelectAngle={onSelect}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText(zh.hardwareAccelTitle)).toBeVisible();
    await waitFor(() => {
      expect(screen.getByText(zh.deviceLabelAppleSilicon)).toBeVisible();
    });
    expect(screen.getByText(zh.angleChatVision)).toBeVisible();
    expect(screen.getByText(zh.angleAsr)).toBeVisible();
    expect(screen.getByText(zh.angleTts)).toBeVisible();
    expect(screen.getByText(zh.angleRetrieval)).toBeVisible();
    expect(screen.getByText(zh.angleOcr)).toBeVisible();

    fireEvent.click(screen.getByText(zh.angleOcr));
    expect(onSelect).toHaveBeenCalledWith("ocr");
  });

  it("localizes platform unsupported reasons and engine descriptions in zh-CN", async () => {
    await setLanguage("zh-CN");
    const zh = zhShard.localModelsMultiAngle;
    const status: LocalMultimodalStatusView = {
      available: true,
      computer_id: computerId,
      engines: [
        {
          can_install: false,
          can_uninstall: false,
          description: "Apple Silicon MLX server.",
          id: "omlx",
          installed: false,
          modality: "retrieval",
          name: "oMLX",
          origin: "none",
          running: false,
          state: "absent",
          supported: false,
          supported_platforms: ["darwin/arm64"],
          supports_service_control: true,
          unsupported_reason:
            "Requires Apple Silicon macOS (darwin/arm64); current host is windows/x86_64.",
        },
      ],
      management_available: true,
      models: [
        {
          artifact_repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          artifacts_count: 1,
          can_download: false,
          can_remove: false,
          disk_bytes: 0,
          engine: "omlx",
          estimated_disk_bytes: 680_000_000,
          estimated_peak_bytes: 750_000_000,
          id: "qwen3-embedding-0.6b",
          installed: false,
          license: "Apache-2.0",
          modality: "retrieval",
          name: "Qwen3-Embedding-0.6B",
          origin: "none",
          quantization: "8-bit MLX",
          repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          requires_exclusive_lease: false,
          resident: true,
          role: "embedding",
          state: "absent",
          supported: false,
          supported_platforms: ["darwin/arm64"],
          supports_edit: false,
          unsupported_reason:
            "Requires Apple Silicon macOS (darwin/arm64); current host is windows/x86_64.",
          upstream_repo_id: "Qwen/Qwen3-Embedding-0.6B",
        },
      ],
      online: true,
      platform_supported: true,
    };

    render(
      <MemoryRouter>
        <MultiAngleMultimodalPanel
          focus="retrieval"
          liveStatus={status}
          offline={false}
          readOnly={false}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(zh.engineDescOmlx)).toBeVisible();
    expect(screen.getAllByText(zh.unsupportedRequiresAppleSilicon).length).toBe(
      2,
    );
    expect(
      screen.queryByText(/Requires Apple Silicon macOS/),
    ).not.toBeInTheDocument();
  });

  it("shows cross-platform engine and model platform notes on non-Apple-Silicon hosts", () => {
    const status: LocalMultimodalStatusView = {
      available: true,
      computer_id: computerId,
      engines: [
        {
          can_install: false,
          can_uninstall: false,
          description: "Apple Silicon MLX server.",
          id: "omlx",
          installed: false,
          modality: "retrieval",
          name: "oMLX",
          origin: "none",
          running: false,
          state: "absent",
          supported: false,
          supported_platforms: ["darwin/arm64"],
          supports_service_control: true,
          unsupported_reason:
            "Requires Apple Silicon macOS (darwin/arm64); current host is windows/x86_64.",
        },
      ],
      management_available: true,
      models: [
        {
          artifact_repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          artifacts_count: 1,
          can_download: false,
          can_remove: false,
          disk_bytes: 0,
          engine: "omlx",
          estimated_disk_bytes: 680_000_000,
          estimated_peak_bytes: 750_000_000,
          id: "qwen3-embedding-0.6b",
          installed: false,
          license: "Apache-2.0",
          modality: "retrieval",
          name: "Qwen3-Embedding-0.6B",
          origin: "none",
          quantization: "8-bit MLX",
          repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          requires_exclusive_lease: false,
          resident: true,
          role: "embedding",
          state: "absent",
          supported: false,
          supports_edit: false,
          unsupported_reason:
            "Requires Apple Silicon macOS (darwin/arm64); current host is windows/x86_64.",
          upstream_repo_id: "Qwen/Qwen3-Embedding-0.6B",
        },
      ],
      online: true,
      platform_supported: true,
    };

    render(
      <MemoryRouter>
        <MultiAngleMultimodalPanel
          focus="retrieval"
          liveStatus={status}
          offline={false}
          readOnly={false}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Embeddings and reranking")).toBeVisible();
    expect(screen.getByText("oMLX")).toBeVisible();
    expect(screen.getByText("Qwen3-Embedding-0.6B")).toBeVisible();
    expect(screen.getByText("Source: Qwen/Qwen3-Embedding-0.6B")).toBeVisible();
    expect(screen.getAllByText("Unsupported on this host").length).toBe(2);
    expect(
      screen.getByText("Requires Apple Silicon macOS (darwin/arm64)."),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Requires Apple Silicon macOS (darwin/arm64); current host is windows/x86_64.",
      ),
    ).toBeVisible();
  });

  it("renders honest OCR coming-next state and links to Vision VLM models", () => {
    const onOpenVision = vi.fn();
    render(<OcrComingNextCard onOpenVisionModels={onOpenVision} />);

    expect(
      screen.getByText("Dedicated local OCR models are scheduled next"),
    ).toBeVisible();
    expect(screen.getByText("Coming next")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Browse Vision (VLM) models" }),
    );
    expect(onOpenVision).toHaveBeenCalledTimes(1);
  });

  it("gates local speech and TTS queries behind voice-media-policy.local_speech_enabled", async () => {
    let speechRequests = 0;
    let ttsRequests = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
        live_supported: false,
        local_speech_available: false,
        local_speech_enabled: false,
        voice_media_supported: false,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => {
          speechRequests += 1;
          return {
            available: false,
            computer: {
              computer_id: computerId,
              display_name: "Mac Studio",
              status: "online" as const,
            },
            models: [],
            viewer_is_owner: true,
          };
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => {
          ttsRequests += 1;
          return {
            available: false,
            computer: {
              computer_id: computerId,
              display_name: "Mac Studio",
              status: "online" as const,
            },
            models: [],
            viewer_is_owner: true,
          };
        },
      );

    function CountsProbe() {
      const counts = useVoiceModelCounts({
        computerId,
        enabled: true,
        tenantId,
      });
      return (
        <output data-testid="voice-counts">
          {String(counts.asrTotal)}:{String(counts.ttsTotal)}
        </output>
      );
    }

    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CountsProbe />
            <VoiceModelsUnifiedSection
              computerId={computerId}
              computerName="Mac Studio"
              computerOffline={false}
              mode="asr"
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "Local speech and voice models are disabled on this server",
        ),
      ).toBeVisible();
    });
    expect(screen.getByTestId("voice-counts")).toHaveTextContent("null:null");
    expect(speechRequests).toBe(0);
    expect(ttsRequests).toBe(0);
  });
});
