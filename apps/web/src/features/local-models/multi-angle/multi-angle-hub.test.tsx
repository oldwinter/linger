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
  OcrAnglePanel,
  useVoiceModelCounts,
  VoiceModelsUnifiedSection,
} from "./multi-angle-sections";
import { localComputerOcrPath } from "./ocr-queries";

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

  it("renders OcrAnglePanel with dual PP-OCRv6 repos, guided install when absent, and live OCR testing when ready", async () => {
    const onOpenVision = vi.fn();
    const onManageAction = vi.fn();
    const runtime = createTestTeamHubRuntime();
    let seenOcrModel = "";
    runtime.server.on("POST", localComputerOcrPath, ({ body }) => {
      if (
        typeof body === "object" &&
        body !== null &&
        "model" in body &&
        typeof body.model === "string"
      ) {
        seenOcrModel = body.model;
      }
      return {
        latency_ms: 214,
        lines: [
          {
            box: [
              [12, 16],
              [300, 16],
              [300, 46],
              [12, 46],
            ],
            confidence: 0.996,
            text: "LingerX Local Models 2026",
          },
          {
            box: [
              [12, 60],
              [280, 60],
              [280, 90],
              [12, 90],
            ],
            confidence: 0.984,
            text: "Cross-Platform ONNX OCR",
          },
        ],
        model: "pp-ocrv6-medium",
        provider: "CoreMLExecutionProvider",
        text: "LingerX Local Models 2026\nCross-Platform ONNX OCR",
      };
    });

    const absentStatus: LocalMultimodalStatusView = {
      available: true,
      computer_id: computerId,
      engines: [
        {
          can_install: true,
          can_uninstall: false,
          description: "Cross-platform ONNX Runtime.",
          id: "onnx-runtime",
          installed: false,
          modality: "onnx",
          name: "ONNX Runtime",
          origin: "none",
          running: false,
          state: "absent",
          supported: true,
          supported_platforms: [
            "darwin/arm64",
            "darwin/x86_64",
            "linux/x86_64",
            "linux/arm64",
            "windows/x86_64",
          ],
          supports_service_control: false,
        },
      ],
      management_available: true,
      models: [
        {
          artifact_repo_id: "PaddlePaddle/PP-OCRv6_medium_det_onnx",
          artifacts_count: 2,
          can_download: true,
          can_remove: false,
          disk_bytes: 0,
          engine: "onnx-runtime",
          estimated_disk_bytes: 146_800_640,
          estimated_peak_bytes: 671_088_640,
          id: "pp-ocrv6-medium",
          installed: false,
          license: "Apache-2.0",
          modality: "ocr",
          name: "PP-OCRv6 Medium (ONNX)",
          origin: "none",
          quantization: "FP32 ONNX",
          repo_id: "PaddlePaddle/PP-OCRv6_medium_det_onnx",
          requires_exclusive_lease: false,
          resident: false,
          role: "ocr",
          state: "absent",
          supported: true,
          supports_edit: false,
          upstream_repo_id:
            "PaddlePaddle/PP-OCRv6_medium_det_onnx + PaddlePaddle/PP-OCRv6_medium_rec_onnx",
        },
      ],
      ocr: {
        active_provider: "CoreMLExecutionProvider",
        engine_ready: false,
        installed: false,
        model: "pp-ocrv6-medium",
        model_installed: false,
        running: false,
      },
      online: true,
      platform_supported: true,
    };

    const { rerender } = render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <OcrAnglePanel
              computerId={computerId}
              liveStatus={absentStatus}
              offline={false}
              onManageAction={onManageAction}
              onOpenVisionModels={onOpenVision}
              readOnly={false}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      screen.getByText("PaddlePaddle/PP-OCRv6_medium_det_onnx"),
    ).toBeVisible();
    expect(
      screen.getByText("PaddlePaddle/PP-OCRv6_medium_rec_onnx"),
    ).toBeVisible();
    expect(screen.getByText("2 packages")).toBeVisible();

    fireEvent.click(
      screen.getAllByRole("button", { name: "Install ONNX Runtime" })[0]!,
    );
    expect(onManageAction).toHaveBeenCalledWith({
      action: "install",
      target_id: "onnx-runtime",
      target_type: "engine",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Browse Vision (VLM) models" }),
    );
    expect(onOpenVision).toHaveBeenCalledTimes(1);

    const readyStatus: LocalMultimodalStatusView = {
      ...absentStatus,
      engines: [
        {
          ...absentStatus.engines![0]!,
          can_install: false,
          can_uninstall: true,
          installed: true,
          origin: "managed",
          running: true,
          state: "installed",
        },
      ],
      models: [
        {
          ...absentStatus.models![0]!,
          can_download: false,
          can_remove: true,
          disk_bytes: 145_000_000,
          installed: true,
          origin: "managed",
          state: "installed",
        },
      ],
      ocr: {
        active_provider: "CoreMLExecutionProvider",
        engine_ready: true,
        installed: true,
        model: "pp-ocrv6-medium",
        model_installed: true,
        running: true,
      },
    };

    rerender(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <OcrAnglePanel
              computerId={computerId}
              liveStatus={readyStatus}
              offline={false}
              onManageAction={onManageAction}
              onOpenVisionModels={onOpenVision}
              readOnly={false}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const fileInput = document.querySelector<HTMLInputElement>(
      "[data-ocr-file-input]",
    );
    expect(fileInput).not.toBeNull();
    const sampleFile = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      "receipt.png",
      { type: "image/png" },
    );
    fireEvent.change(fileInput!, { target: { files: [sampleFile] } });

    const runBtn = await screen.findByRole("button", {
      name: "Recognize text",
    });
    fireEvent.click(runBtn);

    await waitFor(() => {
      expect(screen.getByText("214 ms")).toBeVisible();
    });
    expect(seenOcrModel).toBe("pp-ocrv6-medium");
    expect(screen.getByText("LingerX Local Models 2026")).toBeVisible();
    expect(screen.getByText("99.6%")).toBeVisible();
    expect(screen.getByText("98.4%")).toBeVisible();
  });

  it("distinguishes cross-platform ONNX retrieval models from Apple Silicon MLX models", () => {
    const status: LocalMultimodalStatusView = {
      available: true,
      computer_id: computerId,
      engines: [
        {
          can_install: false,
          can_uninstall: true,
          id: "omlx",
          installed: true,
          modality: "retrieval",
          name: "oMLX",
          origin: "managed",
          running: true,
          state: "installed",
          supported: true,
          supports_service_control: true,
        },
        {
          can_install: false,
          can_uninstall: true,
          id: "onnx-runtime",
          installed: true,
          modality: "onnx",
          name: "ONNX Runtime",
          origin: "managed",
          running: false,
          state: "installed",
          supported: true,
          supports_service_control: false,
        },
      ],
      management_available: true,
      models: [
        {
          can_download: false,
          can_remove: true,
          disk_bytes: 680_000_000,
          engine: "omlx",
          estimated_disk_bytes: 680_000_000,
          estimated_peak_bytes: 750_000_000,
          id: "qwen3-embedding-0.6b",
          installed: true,
          license: "Apache-2.0",
          modality: "retrieval",
          name: "Qwen3-Embedding-0.6B",
          origin: "managed",
          quantization: "8-bit MLX",
          repo_id: "mlx-community/Qwen3-Embedding-0.6B-8bit",
          requires_exclusive_lease: false,
          resident: true,
          role: "embedding",
          state: "installed",
          supported: true,
          supports_edit: false,
          upstream_repo_id: "Qwen/Qwen3-Embedding-0.6B",
        },
        {
          can_download: true,
          can_remove: false,
          disk_bytes: 0,
          engine: "onnx-runtime",
          estimated_disk_bytes: 645_000_000,
          estimated_peak_bytes: 950_000_000,
          id: "qwen3-embedding-0.6b-onnx",
          installed: false,
          license: "Apache-2.0",
          modality: "retrieval",
          name: "Qwen3-Embedding-0.6B (ONNX)",
          origin: "none",
          quantization: "INT8 ONNX",
          repo_id: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
          requires_exclusive_lease: false,
          resident: false,
          role: "embedding",
          state: "absent",
          supported: true,
          supports_edit: false,
          upstream_repo_id: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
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

    expect(screen.getByText("ONNX Runtime")).toBeVisible();
    expect(screen.getByText("oMLX")).toBeVisible();
    expect(screen.getByText("Cross-platform")).toBeVisible();
    expect(screen.getByText("Cross-platform · ONNX")).toBeVisible();
    expect(screen.getAllByText("Apple Silicon · MLX").length).toBeGreaterThan(
      0,
    );
    expect(screen.getByText("Qwen3-Embedding-0.6B (ONNX)")).toBeVisible();
    expect(
      screen.getByText("Source: onnx-community/Qwen3-Embedding-0.6B-ONNX"),
    ).toBeVisible();
  });

  it("aborts stale OCR requests on image replacement/cancel and never leaks image A text under image B", async () => {
    interface OcrMockResponse {
      latency_ms: number;
      lines: Array<{
        box: number[][];
        confidence: number;
        text: string;
      }>;
      model: string;
      provider: string;
      text: string;
    }
    let resolveFirst: ((value: OcrMockResponse) => void) | null = null;
    const seenSignals: Array<AbortSignal | undefined> = [];
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/ocr",
      ({ request }) => {
        seenSignals.push(request.signal);
        if (seenSignals.length === 1 || seenSignals.length === 2) {
          return new Promise<OcrMockResponse>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return {
          latency_ms: 42,
          lines: [
            {
              box: [
                [0, 0],
                [50, 0],
                [50, 20],
                [0, 20],
              ],
              confidence: 0.99,
              text: "Image B Result",
            },
          ],
          model: "pp-ocrv6-medium",
          provider: "CPUExecutionProvider",
          text: "Image B Result",
        };
      },
    );

    const readyStatus: LocalMultimodalStatusView = {
      available: true,
      computer_id: computerId,
      engines: [
        {
          can_install: false,
          can_uninstall: true,
          id: "onnx-runtime",
          installed: true,
          modality: "onnx",
          name: "ONNX Runtime",
          origin: "managed",
          running: true,
          state: "installed",
          supported: true,
          supports_service_control: false,
        },
      ],
      management_available: true,
      models: [
        {
          can_download: false,
          can_remove: true,
          disk_bytes: 28_000_000,
          engine: "onnx-runtime",
          estimated_disk_bytes: 28_000_000,
          estimated_peak_bytes: 180_000_000,
          id: "pp-ocrv6-medium",
          installed: true,
          license: "Apache-2.0",
          modality: "ocr",
          name: "PP-OCRv6 Medium (ONNX)",
          origin: "managed",
          quantization: "FP32 ONNX",
          repo_id: "PaddlePaddle/PP-OCRv6_medium_det_onnx",
          requires_exclusive_lease: false,
          resident: false,
          role: "ocr",
          state: "installed",
          supported: true,
          supports_edit: false,
          upstream_repo_id:
            "PaddlePaddle/PP-OCRv6_medium_det_onnx + PaddlePaddle/PP-OCRv6_medium_rec_onnx",
        },
      ],
      ocr: {
        active_provider: "CoreMLExecutionProvider",
        engine_ready: true,
        installed: true,
        model: "pp-ocrv6-medium",
        model_installed: true,
        running: true,
      },
      online: true,
      platform_supported: true,
    };

    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <OcrAnglePanel
              computerId={computerId}
              liveStatus={readyStatus}
              offline={false}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const fileInput = container.querySelector<HTMLInputElement>(
      "[data-ocr-file-input]",
    )!;
    const fileA = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      "a.png",
      {
        type: "image/png",
      },
    );
    const fileB = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      "b.png",
      {
        type: "image/png",
      },
    );

    // Select Image A and start recognition (stays pending).
    fireEvent.change(fileInput, { target: { files: [fileA] } });
    await screen.findByText("a.png");
    fireEvent.click(screen.getByRole("button", { name: "Recognize text" }));
    await screen.findByRole("button", { name: "Cancel recognition" });
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]?.aborted).toBe(false);

    // Replace with Image B while Image A is in flight -> A's signal aborts immediately.
    const dropzone = container.querySelector("[data-ocr-dropzone]")!;
    fireEvent.drop(dropzone, { dataTransfer: { files: [fileB] } });
    await screen.findByText("b.png");
    expect(seenSignals[0]?.aborted).toBe(true);

    // Even if Image A's late response resolves now, Image B MUST NOT show Image A's text.
    const releaseA = resolveFirst as ((value: OcrMockResponse) => void) | null;
    if (releaseA) {
      releaseA({
        latency_ms: 999,
        lines: [],
        model: "pp-ocrv6-medium",
        provider: "CoreMLExecutionProvider",
        text: "STALE IMAGE A TEXT",
      });
    }
    await new Promise((r) => setTimeout(r, 25));
    expect(screen.queryByText("STALE IMAGE A TEXT")).toBeNull();
    expect(screen.getByText("b.png")).toBeVisible();

    // Explicit Cancel button aborts an in-flight recognition request immediately while keeping preview.
    fireEvent.click(screen.getByRole("button", { name: "Recognize text" }));
    const cancelBtn = await screen.findByRole("button", {
      name: "Cancel recognition",
    });
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[1]?.aborted).toBe(false);
    fireEvent.click(cancelBtn);
    expect(seenSignals[1]?.aborted).toBe(true);
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Cancel recognition" }),
      ).toBeNull();
    });
    expect(screen.getByText("b.png")).toBeVisible();

    // Run recognition on Image B and verify honest clipboard failure when clipboard API is absent.
    const origClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const origExec = document.execCommand;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    document.execCommand = vi.fn(() => false);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Recognize text" }));
      await waitFor(() => {
        expect(
          container.querySelector("[data-ocr-result-text]")?.textContent,
        ).toBe("Image B Result");
      });
      fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
      await screen.findByText(
        "Could not access the clipboard. Select and copy the recognized text manually.",
      );
      expect(screen.queryByText("Copied")).toBeNull();
    } finally {
      document.execCommand = origExec;
      if (origClipboard) {
        Object.defineProperty(navigator, "clipboard", origClipboard);
      }
    }
  });

  it("clears previous image immediately while reading a replacement image so image A can never submit under image B sequence", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const computerId = "comp_ocr_read_race";
    const seenPayloads: string[] = [];

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/ocr",
      async ({ request }) => {
        const body = (await request.json()) as { image_base64: string };
        seenPayloads.push(body.image_base64);
        return {
          latency_ms: 15,
          lines: [
            {
              box: [
                [0, 0],
                [10, 0],
                [10, 10],
                [0, 10],
              ],
              confidence: 0.99,
              text:
                body.image_base64 === "QkJC" ? "Image B OK" : "Image A LEAK",
            },
          ],
          model: "pp-ocrv6-medium",
          provider: "CoreMLExecutionProvider",
          text: body.image_base64 === "QkJC" ? "Image B OK" : "Image A LEAK",
        };
      },
    );

    const readyStatus: LocalMultimodalStatusView = {
      available: true,
      computer_id: computerId,
      engines: [
        {
          can_install: false,
          can_uninstall: true,
          id: "onnx-runtime",
          installed: true,
          modality: "onnx",
          name: "ONNX Runtime",
          origin: "managed",
          running: true,
          state: "installed",
          supported: true,
          supported_platforms: ["darwin/arm64", "linux/x86_64"],
          supports_service_control: false,
        },
      ],
      management_available: true,
      models: [
        {
          artifact_repo_id: "PaddlePaddle/PP-OCRv6_medium_det_onnx",
          artifacts_count: 2,
          can_download: false,
          can_remove: true,
          disk_bytes: 145_000_000,
          engine: "onnx-runtime",
          estimated_disk_bytes: 146_800_640,
          estimated_peak_bytes: 671_088_640,
          id: "pp-ocrv6-medium",
          installed: true,
          license: "Apache-2.0",
          modality: "ocr",
          name: "PP-OCRv6 Medium (ONNX)",
          origin: "managed",
          quantization: "FP32 ONNX",
          repo_id: "PaddlePaddle/PP-OCRv6_medium_det_onnx",
          requires_exclusive_lease: false,
          resident: false,
          role: "ocr",
          state: "installed",
          supported: true,
          supports_edit: false,
          upstream_repo_id:
            "PaddlePaddle/PP-OCRv6_medium_det_onnx + PaddlePaddle/PP-OCRv6_medium_rec_onnx",
        },
      ],
      ocr: {
        active_provider: "CoreMLExecutionProvider",
        engine_ready: true,
        installed: true,
        model: "pp-ocrv6-medium",
        model_installed: true,
        running: true,
      },
      online: true,
      platform_supported: true,
    };

    const OriginalFileReader = globalThis.FileReader;
    let releaseFileBRead: (() => void) | null = null;
    class ControlledFileReader {
      result: string | ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        const name = blob instanceof File ? blob.name : "";
        if (name === "b.png") {
          releaseFileBRead = () => {
            this.result = "data:image/png;base64,QkJC";
            this.onload?.();
          };
          return;
        }
        this.result = "data:image/png;base64,QUFB";
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("FileReader", ControlledFileReader);

    try {
      const { container } = render(
        <MemoryRouter>
          <QueryClientProvider client={createQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <OcrAnglePanel
                computerId={computerId}
                liveStatus={readyStatus}
                offline={false}
                onOpenVisionModels={() => undefined}
                readOnly={false}
                tenantId={tenantId}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const fileInput = container.querySelector<HTMLInputElement>(
        "[data-ocr-file-input]",
      )!;
      const dropzone = container.querySelector("[data-ocr-dropzone]")!;
      const fileA = new File(
        [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01])],
        "a.png",
        { type: "image/png" },
      );
      const fileB = new File(
        [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x02])],
        "b.png",
        { type: "image/png" },
      );

      // Select valid PNG A -> A is displayed and Recognize button is available.
      fireEvent.change(fileInput, { target: { files: [fileA] } });
      await screen.findByText("a.png");
      expect(
        screen.getByRole("button", { name: "Recognize text" }),
      ).toBeEnabled();

      // Drop PNG B while B's FileReader is suspended -> old A and Recognize button MUST disappear immediately.
      fireEvent.drop(dropzone, { dataTransfer: { files: [fileB] } });
      await waitFor(() => {
        expect(screen.queryByText("a.png")).toBeNull();
      });
      expect(
        screen.queryByRole("button", { name: "Recognize text" }),
      ).toBeNull();
      expect(seenPayloads).toHaveLength(0);
      expect(releaseFileBRead).not.toBeNull();

      // Now finish reading B -> b.png renders and Recognize submits ONLY B's bytes, never A's.
      const finishB = releaseFileBRead as (() => void) | null;
      finishB?.();
      await screen.findByText("b.png");
      fireEvent.click(screen.getByRole("button", { name: "Recognize text" }));
      await waitFor(() => {
        expect(
          container.querySelector("[data-ocr-result-text]")?.textContent,
        ).toBe("Image B OK");
      });
      expect(seenPayloads).toEqual(["QkJC"]);
      expect(screen.queryByText("Image A LEAK")).toBeNull();
    } finally {
      vi.stubGlobal("FileReader", OriginalFileReader);
    }
  });

  it("disables unsupported OCR setup button with reason and keeps retrieval accel badge honest", async () => {
    const status: LocalMultimodalStatusView = {
      available: true,
      computer_id: computerId,
      engines: [
        {
          can_install: false,
          can_uninstall: false,
          id: "onnx-runtime",
          installed: false,
          modality: "onnx",
          name: "ONNX Runtime",
          origin: "none",
          running: false,
          state: "absent",
          supported: false,
          supported_platforms: ["darwin/arm64", "linux/x86_64"],
          supports_service_control: false,
          unsupported_reason: "ONNX Runtime is unavailable on windows/arm64.",
        },
      ],
      management_available: true,
      models: [],
      ocr: {
        active_provider: "CoreMLExecutionProvider",
        engine_ready: false,
        installed: false,
        model: "pp-ocrv6-medium",
        model_installed: false,
        running: false,
      },
      online: true,
      platform_supported: true,
    };

    const { rerender } = render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
            <OcrAnglePanel
              computerId={computerId}
              liveStatus={status}
              offline={false}
              onManageAction={() => undefined}
              onOpenVisionModels={() => undefined}
              readOnly={false}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const installBtn = screen.getByRole("button", {
      name: "Install ONNX Runtime",
    });
    expect(installBtn).toBeDisabled();
    expect(
      screen.getAllByText("ONNX Runtime is unavailable on windows/arm64.")
        .length,
    ).toBeGreaterThan(0);

    // Retrieval tab must NOT borrow liveStatus.ocr.active_provider (CoreML) as retrieval's EP.
    rerender(
      <MemoryRouter>
        <MultiAngleMultimodalPanel
          focus="retrieval"
          hardwareAccel={{
            available_providers: [
              "CoreMLExecutionProvider",
              "CPUExecutionProvider",
            ],
            computer_id: computerId,
            detected_backend: "metal",
            device_label: "Apple Silicon",
            effective_backend: "metal",
            enabled: true,
            excluded_engines: [],
            online: true,
            sync_state: "synced",
            voice_use_gpu_synced: true,
          }}
          liveStatus={status}
          offline={false}
          readOnly={false}
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByText("Follows hardware acceleration setting"),
    ).toBeVisible();
    expect(screen.queryByText("Backend · CoreML")).toBeNull();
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
