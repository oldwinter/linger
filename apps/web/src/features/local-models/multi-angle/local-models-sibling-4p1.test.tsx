import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Component, type ReactNode, Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ModelsPage } from "../local-models-page";
import type {
  LocalModelsView,
  LocalMultimodalStatusView,
} from "../local-models-queries";
import {
  gb,
  localModel,
  memoryPool,
  modelView,
} from "../local-models-test-support";
import {
  buildCustomModelRowKeys,
  normalizeCustomModelEntry,
  normalizeCustomModelList,
  normalizeCustomModelProbeResponse,
} from "./custom-models-normalize";
import {
  localCustomModelItemPath,
  localCustomModelProbePath,
  localCustomModelsPath,
} from "./custom-models-queries";
import { CustomModelsSection } from "./custom-models-section";
import {
  buildOcrLineKeys,
  localComputerOcrPath,
  normalizeLocalOcrLine,
  normalizeLocalOcrResponse,
  runLocalComputerOcr,
} from "./ocr-queries";
import { OcrTesterCard } from "./ocr-tester-card";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const TENANT_ID = "tenant-qa";
const COMPUTER_ID = "comp-mac-qa";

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

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Chaos QA #3499: web/local-models 4xP1 resilience and synchronous useRef locks", () => {
  describe("P1-1: CustomModelsSection malformed payloads and null arrays", () => {
    it("renders CustomModelsSection safely when GET omits format, has duplicate/missing IDs, or probe returns detected_format: null", async () => {
      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", localCustomModelsPath, () => ({
        computer_id: COMPUTER_ID,
        models: [
          null,
          "bad-entry",
          42,
          [],
          {
            can_remove: true,
            category: "embedding",
            disk_bytes: 540 * MiB,
            engine: "onnx-runtime",
            estimated_disk_bytes: 540 * MiB,
            // format omitted intentionally
            id: "custom-dup-id",
            installed: true,
            name: "QA Missing Format A",
            origin: "remote",
            repo_id: "BAAI/bge-m3-onnx",
            state: "installed",
          },
          {
            can_remove: true,
            category: null,
            disk_bytes: Number.NaN,
            engine: null,
            estimated_disk_bytes: Number.NaN,
            format: null,
            id: "custom-dup-id",
            installed: true,
            name: "QA Null Format B",
            origin: "local_import",
            local_path: "/models/qa-local",
            state: null,
          },
          {
            // missing id and name
            format: undefined,
            origin: "remote",
            repo_id: "org/unnamed-repo",
            state: "downloading",
            job: {
              done_bytes: Number.NaN,
              phase: null,
              total_bytes: 0,
            },
          },
        ] as never,
        online: true,
      }));
      runtime.server.on("POST", localCustomModelProbePath, () => ({
        computer_id: COMPUTER_ID,
        detected_format: null as never,
        estimated_disk_bytes: Number.NaN,
        estimated_peak_bytes: 700 * MiB,
        file_count: null as never,
        fit: "fits_comfortably",
        has_weights: true,
        repo_id: "BAAI/bge-m3-onnx",
        sample_files: [null, "model.onnx"] as never,
        source: "huggingface",
        suggested_category: null as never,
        suggested_engine: null as never,
        suggested_id: "custom-baai-bge-m3-onnx",
        suggested_name: "bge-m3-onnx",
        weight_file_count: 1,
      }));

      const { container } = render(
        <TestErrorBoundary>
          <MemoryRouter>
            <QueryClientProvider client={createQueryClient()}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <AirgapProvider initialState={{ enabled: false }}>
                  <CustomModelsSection
                    computerId={COMPUTER_ID}
                    readOnly={false}
                    tenantId={TENANT_ID}
                  />
                </AirgapProvider>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </MemoryRouter>
        </TestErrorBoundary>,
      );

      await waitFor(
        () => {
          expect(
            container.querySelector("[data-test-error-boundary]"),
          ).toBeNull();
          expect(screen.getByText("QA Missing Format A")).toBeVisible();
        },
        { timeout: 1_500 },
      );
      expect(screen.getByText("QA Null Format B")).toBeVisible();

      const repoInput = container.querySelector("[data-custom-repo-input]")!;
      fireEvent.change(repoInput, { target: { value: "BAAI/bge-m3-onnx" } });
      fireEvent.click(container.querySelector("[data-custom-probe-btn]")!);

      await waitFor(() => {
        expect(
          container.querySelector("[data-custom-probe-result]"),
        ).toBeTruthy();
      });

      const duplicateKeyWarnings = consoleErrorSpy.mock.calls
        .map((args) => args.map(String).join(" "))
        .filter((msg) => msg.includes("same key"));
      expect(duplicateKeyWarnings).toEqual([]);
    });

    it("survives POST remote install, POST local import, and DELETE remove returning models: [null]", async () => {
      const runtime = createTestTeamHubRuntime();
      let currentModels: unknown[] = [
        {
          can_remove: true,
          category: "llm",
          disk_bytes: 2 * GiB,
          engine: "omlx",
          estimated_disk_bytes: 2 * GiB,
          format: "mlx",
          id: "custom-existing",
          installed: true,
          name: "Existing Custom",
          origin: "remote",
          repo_id: "mlx-community/Qwen3-4B-4bit",
          state: "installed",
        },
      ];

      runtime.server.on("GET", localCustomModelsPath, () => ({
        computer_id: COMPUTER_ID,
        models: currentModels as never,
        online: true,
      }));
      runtime.server.on("POST", localCustomModelsPath, () => {
        currentModels = [
          null,
          undefined,
          42,
          {
            can_remove: true,
            category: "llm",
            disk_bytes: 2 * GiB,
            engine: "omlx",
            estimated_disk_bytes: 2 * GiB,
            format: null,
            id: "custom-existing",
            installed: true,
            name: "Existing Custom",
            origin: "remote",
            state: "installed",
          },
        ];
        return {
          accepted: true,
          computer_id: COMPUTER_ID,
          models: currentModels as never,
        };
      });
      runtime.server.on("DELETE", localCustomModelItemPath, () => {
        currentModels = [null];
        return {
          computer_id: COMPUTER_ID,
          deleted_files: true,
          id: "custom-existing",
          models: [null] as never,
          removed: true,
        };
      });

      const { container } = render(
        <TestErrorBoundary>
          <MemoryRouter>
            <QueryClientProvider client={createQueryClient()}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <AirgapProvider initialState={{ enabled: false }}>
                  <CustomModelsSection
                    computerId={COMPUTER_ID}
                    readOnly={false}
                    tenantId={TENANT_ID}
                  />
                </AirgapProvider>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </MemoryRouter>
        </TestErrorBoundary>,
      );

      await waitFor(() => {
        expect(screen.getByText("Existing Custom")).toBeVisible();
      });

      // Remote install returning models: [null, ...]
      fireEvent.change(container.querySelector("[data-custom-repo-input]")!, {
        target: { value: "mlx-community/SmolLM2-135M" },
      });
      fireEvent.click(
        container.querySelector("[data-custom-install-remote-btn]")!,
      );
      await waitFor(
        () => {
          expect(
            container.querySelector("[data-test-error-boundary]"),
          ).toBeNull();
          expect(
            (
              container.querySelector(
                "[data-custom-repo-input]",
              ) as HTMLInputElement
            ).value,
          ).toBe("");
        },
        { timeout: 1_500 },
      );
      expect(screen.getByText("Existing Custom")).toBeVisible();

      // Local import returning models: [null, ...]
      fireEvent.change(
        container.querySelector("[data-custom-local-path-input]")!,
        { target: { value: "/models/qa-dir" } },
      );
      fireEvent.click(
        container.querySelector("[data-custom-import-local-btn]")!,
      );
      await waitFor(() => {
        expect(
          (
            container.querySelector(
              "[data-custom-local-path-input]",
            ) as HTMLInputElement
          ).value,
        ).toBe("");
      });
      expect(screen.getByText("Existing Custom")).toBeVisible();

      // Remove returning models: [null]
      fireEvent.click(
        container.querySelector('[data-custom-remove-btn="custom-existing"]')!,
      );
      await waitFor(() => {
        expect(screen.queryByText("Existing Custom")).toBeNull();
      });
    });
  });

  describe("P1-2: CustomModelsSection synchronous useRef locks", () => {
    it("deduplicates same-tick double-clicks on remote install, local import, and remove + cancel and releases locks on error", async () => {
      const runtime = createTestTeamHubRuntime();
      let remotePosts = 0;
      let localPosts = 0;
      let deleteCalls = 0;
      let failNextRemote = true;
      const remoteResolvers: Array<() => void> = [];
      const localResolvers: Array<() => void> = [];
      const deleteResolvers: Array<() => void> = [];

      const initialModels = [
        {
          can_remove: true,
          category: "llm" as const,
          disk_bytes: 2 * GiB,
          engine: "omlx",
          estimated_disk_bytes: 2 * GiB,
          format: "mlx",
          id: "custom-removable",
          installed: true,
          name: "Removable Custom",
          origin: "remote" as const,
          repo_id: "mlx-community/Removable",
          state: "installed" as const,
        },
        {
          can_remove: false,
          category: "llm" as const,
          disk_bytes: 0,
          engine: "omlx",
          estimated_disk_bytes: 2 * GiB,
          format: "mlx",
          id: "custom-downloading",
          installed: false,
          job: {
            action: "download",
            done_bytes: 512 * MiB,
            id: "job-1",
            phase: "downloading",
            status: "running" as const,
            total_bytes: 2 * GiB,
          },
          name: "Downloading Custom",
          origin: "remote" as const,
          repo_id: "mlx-community/Downloading",
          state: "downloading" as const,
        },
      ];

      runtime.server.on("GET", localCustomModelsPath, () => ({
        computer_id: COMPUTER_ID,
        models: initialModels,
        online: true,
      }));
      runtime.server.on("POST", localCustomModelsPath, async ({ body }) => {
        const payload = (body ?? {}) as { mode?: string };
        if (payload.mode === "remote") {
          remotePosts += 1;
          await new Promise<void>((resolve) => {
            remoteResolvers.push(resolve);
          });
          if (failNextRemote) {
            failNextRemote = false;
            return teamHubErrorResponse(
              503,
              "NETWORK_UNAVAILABLE",
              "temporary network failure",
            );
          }
          return {
            accepted: true,
            computer_id: COMPUTER_ID,
            models: initialModels,
          };
        }
        localPosts += 1;
        await new Promise<void>((resolve) => {
          localResolvers.push(resolve);
        });
        return {
          accepted: true,
          computer_id: COMPUTER_ID,
          models: initialModels,
        };
      });
      runtime.server.on("DELETE", localCustomModelItemPath, async () => {
        deleteCalls += 1;
        await new Promise<void>((resolve) => {
          deleteResolvers.push(resolve);
        });
        return {
          computer_id: COMPUTER_ID,
          deleted_files: true,
          id: "custom-removable",
          models: initialModels,
          removed: true,
        };
      });

      const { container } = render(
        <MemoryRouter>
          <QueryClientProvider client={createQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <AirgapProvider initialState={{ enabled: false }}>
                <CustomModelsSection
                  computerId={COMPUTER_ID}
                  readOnly={false}
                  tenantId={TENANT_ID}
                />
              </AirgapProvider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(screen.getByText("Removable Custom")).toBeVisible();
      });

      // 1. Same-tick double-click on remote install -> 1 POST, and lock releases after failure so retry works
      const repoInput = container.querySelector("[data-custom-repo-input]")!;
      fireEvent.change(repoInput, {
        target: { value: "mlx-community/Qwen3-4B-4bit" },
      });
      const remoteBtn = container.querySelector(
        "[data-custom-install-remote-btn]",
      ) as HTMLElement;
      act(() => {
        remoteBtn.click();
        remoteBtn.click();
      });

      await waitFor(() => expect(remotePosts).toBeGreaterThanOrEqual(1));
      expect(remotePosts).toBe(1);
      remoteResolvers.shift()?.();
      await waitFor(() => {
        expect(remoteBtn).not.toBeDisabled();
      });

      // Retry after rejection succeeds
      act(() => {
        remoteBtn.click();
      });
      await waitFor(() => expect(remotePosts).toBe(2));
      remoteResolvers.shift()?.();
      await waitFor(() => {
        expect((repoInput as HTMLInputElement).value).toBe("");
      });

      // 2. Same-tick double-click on local import -> 1 POST
      const localInput = container.querySelector(
        "[data-custom-local-path-input]",
      )!;
      fireEvent.change(localInput, { target: { value: "/models/qa-onnx" } });
      const localBtn = container.querySelector(
        "[data-custom-import-local-btn]",
      ) as HTMLElement;
      act(() => {
        localBtn.click();
        localBtn.click();
      });

      await waitFor(() => expect(localPosts).toBeGreaterThanOrEqual(1));
      expect(localPosts).toBe(1);
      localResolvers.shift()?.();
      await waitFor(() => {
        expect((localInput as HTMLInputElement).value).toBe("");
      });

      // 3. Same-tick double-click on remove + click on cancel -> 1 DELETE
      const removeBtn = container.querySelector(
        '[data-custom-remove-btn="custom-removable"]',
      ) as HTMLElement;
      const cancelBtn = container.querySelector(
        '[data-custom-cancel-btn="custom-downloading"]',
      ) as HTMLElement;
      act(() => {
        removeBtn.click();
        removeBtn.click();
        cancelBtn.click();
      });

      await waitFor(() => expect(deleteCalls).toBeGreaterThanOrEqual(1));
      expect(deleteCalls).toBe(1);
      deleteResolvers.shift()?.();
      await waitFor(() => {
        expect(removeBtn).not.toBeDisabled();
      });
    });
  });

  describe("P1-3: LocalModelsPage multimodalAction synchronous useRef lock", () => {
    it("deduplicates same-tick double-clicks on Install Engine, Download Model, and destructive uninstall/remove and releases lock on settle", async () => {
      const runtime = createTestTeamHubRuntime();
      const computer = runtime.seed.localComputers[0]!;
      const compId = computer.computer_id;

      const view: LocalModelsView = {
        available: true,
        computer: {
          computer_id: compId,
          display_name: computer.display_name,
          host: {
            arch: "arm64",
            disk_free_bytes: gb(120),
            engine_label: "oMLX",
            gpus: [],
            os_label: "macOS",
            platform: "darwin",
            ram_total_bytes: gb(24),
          },
          status: "online",
        },
        models: [
          modelView(
            localModel({
              engine: "omlx",
              fit: "unified",
              id: "qwen3-8b",
              memory_bytes: gb(6),
              name: "Qwen3 8B",
              pool: "unified",
              state: "loaded",
            }),
          ),
        ],
        observed_at: "2026-12-08T00:00:00Z",
        pools: [memoryPool("unified", 18)],
        viewer_is_owner: true,
      };

      const multimodalStatus: LocalMultimodalStatusView = {
        available: true,
        computer_id: compId,
        custom_models: [],
        engines: [
          {
            can_install: true,
            can_uninstall: false,
            id: "mflux",
            installed: false,
            modality: "image",
            name: "MFLUX Image Engine",
            origin: "none",
            running: false,
            state: "absent",
            supported: true,
            supports_service_control: false,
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
            can_download: true,
            can_remove: false,
            disk_bytes: 0,
            engine: "mflux",
            estimated_disk_bytes: 6 * GiB,
            estimated_peak_bytes: 8 * GiB,
            id: "flux-schnell-4bit",
            installed: false,
            license: "Apache-2.0",
            modality: "image",
            name: "FLUX.1 Schnell (4-bit)",
            origin: "none",
            quantization: "4-bit",
            repo_id: "dhairyashil/FLUX.1-schnell-mflux-4bit",
            requires_exclusive_lease: true,
            resident: false,
            role: "image_generation",
            state: "absent",
            supported: true,
            supports_edit: false,
          },
          {
            can_download: false,
            can_remove: true,
            disk_bytes: 28 * MiB,
            engine: "onnx-runtime",
            estimated_disk_bytes: 28 * MiB,
            estimated_peak_bytes: 180 * MiB,
            id: "pp-ocrv6-medium",
            installed: true,
            license: "Apache-2.0",
            modality: "ocr",
            name: "PP-OCRv6 Medium (ONNX)",
            origin: "managed",
            quantization: "FP32",
            repo_id: "PaddlePaddle/PP-OCRv6",
            requires_exclusive_lease: false,
            resident: false,
            role: "ocr",
            state: "installed",
            supported: true,
            supports_edit: false,
          },
        ],
        online: true,
        platform_supported: true,
      };

      const seenRequests: Array<Record<string, unknown>> = [];
      let failNextMultimodal = true;
      const multimodalResolvers: Array<() => void> = [];

      const root = "/v0/tenants/{tenantId}/local-computers/{computerId}/";
      runtime.server
        .on("GET", `${root}model-source`, ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            viewer_is_owner: true,
          }),
        )
        .on("GET", `${root}local-models`, () => view)
        .on("POST", `${root}local-models`, ({ params }) =>
          Response.json(
            { action: "refresh", computer_id: params.computerId },
            { status: 202 },
          ),
        )
        .on("GET", `${root}local-models/multimodal-status`, () =>
          Response.json(multimodalStatus),
        )
        .on(
          "POST",
          `${root}local-models/multimodal-actions`,
          async ({ body }) => {
            seenRequests.push((body ?? {}) as Record<string, unknown>);
            await new Promise<void>((resolve) => {
              multimodalResolvers.push(resolve);
            });
            if (failNextMultimodal) {
              failNextMultimodal = false;
              return teamHubErrorResponse(
                503,
                "SERVICE_UNAVAILABLE",
                "temporary failure",
              );
            }
            return Response.json({
              accepted: true,
              status: multimodalStatus,
            });
          },
        );

      const queryClient = createQueryClient();
      await queryClient.ensureQueryData(
        localComputersQueryOptions(runtime.client, "tenant-northstar"),
      );

      const router = createMemoryRouter(
        [
          {
            element: (
              <Suspense fallback={<p>Loading</p>}>
                <ModelsPage />
              </Suspense>
            ),
            path: "/t/:tenantId/settings/models",
          },
        ],
        {
          initialEntries: [
            `/t/tenant-northstar/settings/models?computer=${encodeURIComponent(compId)}`,
          ],
        },
      );

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider initialState={{ enabled: false }}>
              <RouterProvider router={router} />
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(
          container.querySelector('[data-angle-tab="media"]'),
        ).toBeTruthy();
      });

      // Switch to Image & Video angle tab (MultiAngleMultimodalPanel)
      fireEvent.click(container.querySelector('[data-angle-tab="media"]')!);

      const installMfluxBtn = await screen.findByRole("button", {
        name: /Install MFLUX Image Engine/i,
      });

      // 1. Same-tick double-click on Install Engine (mflux) -> 1 POST
      act(() => {
        installMfluxBtn.click();
        installMfluxBtn.click();
      });

      await waitFor(() =>
        expect(seenRequests.length).toBeGreaterThanOrEqual(1),
      );
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]).toMatchObject({
        action: "install",
        target_id: "mflux",
        target_type: "engine",
      });

      // Settle with error and verify retry works cleanly
      multimodalResolvers.shift()?.();
      await waitFor(() => {
        expect(installMfluxBtn).not.toBeDisabled();
      });

      // 2. Same-tick double-click on Download Model (flux-schnell-4bit) -> 1 POST
      const downloadFluxBtn = screen.getByRole("button", {
        name: /Download FLUX\.1 Schnell/i,
      });
      act(() => {
        downloadFluxBtn.click();
        downloadFluxBtn.click();
      });

      await waitFor(() =>
        expect(seenRequests.length).toBeGreaterThanOrEqual(2),
      );
      expect(seenRequests).toHaveLength(2);
      expect(seenRequests[1]).toMatchObject({
        action: "download",
        target_id: "flux-schnell-4bit",
        target_type: "model",
      });
      multimodalResolvers.shift()?.();
      await waitFor(() => {
        expect(downloadFluxBtn).not.toBeDisabled();
      });

      // 3. Switch to OCR tab and test destructive remove / uninstall same-tick double-click -> 1 POST
      fireEvent.click(container.querySelector('[data-angle-tab="ocr"]')!);
      const removeOcrModelBtn = await screen.findByRole("button", {
        name: /Remove PP-OCRv6 Medium/i,
      });
      act(() => {
        removeOcrModelBtn.click();
        removeOcrModelBtn.click();
      });

      await waitFor(() =>
        expect(seenRequests.length).toBeGreaterThanOrEqual(3),
      );
      expect(seenRequests).toHaveLength(3);
      expect(seenRequests[2]).toMatchObject({
        action: "remove",
        target_id: "pp-ocrv6-medium",
        target_type: "model",
      });
      multimodalResolvers.shift()?.();
    });
  });

  describe("P1-4: OcrTesterCard lines: null, malformed line items, and Run OCR synchronous lock", () => {
    function makeOcrReadyStatus(): LocalMultimodalStatusView {
      return {
        available: true,
        computer_id: COMPUTER_ID,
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
            disk_bytes: 28 * MiB,
            engine: "onnx-runtime",
            estimated_disk_bytes: 28 * MiB,
            estimated_peak_bytes: 180 * MiB,
            id: "pp-ocrv6-medium",
            installed: true,
            license: "Apache-2.0",
            modality: "ocr",
            name: "PP-OCRv6 Medium (ONNX)",
            origin: "managed",
            quantization: "FP32 ONNX",
            repo_id: "PaddlePaddle/PP-OCRv6",
            requires_exclusive_lease: false,
            resident: false,
            role: "ocr",
            state: "installed",
            supported: true,
            supports_edit: false,
          },
        ],
        ocr: {
          active_provider: "coreml",
          engine_ready: true,
          installed: true,
          model: "pp-ocrv6-medium",
          model_installed: true,
          running: true,
        },
        online: true,
      };
    }

    it("renders cleanly when POST .../local-models/ocr returns lines: null and deduplicates same-tick Recognize text clicks", async () => {
      let ocrPosts = 0;
      const ocrResolvers: Array<() => void> = [];
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("POST", localComputerOcrPath, async () => {
        ocrPosts += 1;
        await new Promise<void>((resolve) => {
          ocrResolvers.push(resolve);
        });
        return {
          latency_ms: 42,
          lines: null as never,
          model: "pp-ocrv6-medium",
          provider: "coreml",
          text: "Hello OCR",
        };
      });

      const { container } = render(
        <TestErrorBoundary>
          <QueryClientProvider client={createQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <OcrTesterCard
                computerId={COMPUTER_ID}
                liveStatus={makeOcrReadyStatus()}
                offline={false}
                onOpenVisionModels={vi.fn()}
                readOnly={false}
                tenantId={TENANT_ID}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </TestErrorBoundary>,
      );

      const fileInput = container.querySelector(
        "[data-ocr-file-input]",
      ) as HTMLInputElement;
      const sampleFile = new File(["fake-png"], "sample.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [sampleFile] } });

      const runBtn = await screen.findByRole("button", {
        name: "Recognize text",
      });
      act(() => {
        runBtn.click();
        runBtn.click();
      });

      await waitFor(() => expect(ocrPosts).toBeGreaterThanOrEqual(1));
      expect(ocrPosts).toBe(1);

      ocrResolvers.shift()?.();

      await waitFor(
        () => {
          expect(
            container.querySelector("[data-test-error-boundary]"),
          ).toBeNull();
          expect(container.querySelector("[data-ocr-result]")).toBeTruthy();
        },
        { timeout: 1_500 },
      );
      expect(
        container.querySelector("[data-ocr-result-text]")?.textContent,
      ).toBe("Hello OCR");
      expect(screen.getByText("0 lines")).toBeVisible();
    });

    it("filters malformed line items, coerces non-finite confidence/latency, and avoids duplicate React key warnings", async () => {
      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("POST", localComputerOcrPath, () => ({
        latency_ms: Number.NaN,
        lines: [
          null,
          undefined,
          42,
          { text: null, confidence: 0.5 },
          { text: "Repeated Line", confidence: Number.NaN },
          { text: "Repeated Line", confidence: 0.95 },
        ] as never,
        model: null as never,
        provider: null as never,
        text: null as never,
      }));

      const { container } = render(
        <TestErrorBoundary>
          <QueryClientProvider client={createQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <OcrTesterCard
                computerId={COMPUTER_ID}
                liveStatus={makeOcrReadyStatus()}
                offline={false}
                onOpenVisionModels={vi.fn()}
                readOnly={false}
                tenantId={TENANT_ID}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </TestErrorBoundary>,
      );

      const fileInput = container.querySelector(
        "[data-ocr-file-input]",
      ) as HTMLInputElement;
      const sampleFile = new File(["fake-png"], "sample2.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [sampleFile] } });

      const runBtn = await screen.findByRole("button", {
        name: "Recognize text",
      });
      fireEvent.click(runBtn);

      await waitFor(
        () => {
          expect(
            container.querySelector("[data-test-error-boundary]"),
          ).toBeNull();
          expect(container.querySelector("[data-ocr-result]")).toBeTruthy();
        },
        { timeout: 1_500 },
      );
      expect(screen.getAllByText("Repeated Line")).toHaveLength(2);
      expect(screen.getByText("95.0%")).toBeVisible();
      expect(screen.getByText("0.0%")).toBeVisible();

      const duplicateKeyWarnings = consoleErrorSpy.mock.calls
        .map((args) => args.map(String).join(" "))
        .filter((msg) => msg.includes("same key"));
      expect(duplicateKeyWarnings).toEqual([]);
    });

    it("normalizes custom model entries, probe responses, and OCR payloads across edge boundaries", () => {
      expect(normalizeCustomModelList(null)).toEqual([]);
      expect(normalizeCustomModelEntry(null)).toBeNull();
      expect(normalizeCustomModelEntry([])).toBeNull();

      const anon = normalizeCustomModelEntry(
        {
          can_remove: true,
          format: null,
          progress: 45,
          size_bytes: 128 * MiB,
          state: "DOWNLOADING",
        },
        3,
      );
      expect(anon).toMatchObject({
        can_remove: false,
        disk_bytes: 128 * MiB,
        estimated_disk_bytes: 128 * MiB,
        format: "",
        id: "custom-anon-3",
        name: "custom-anon-3",
        state: "downloading",
      });
      expect(anon?.job).toMatchObject({
        done_bytes: 45,
        status: "running",
        total_bytes: 100,
      });

      expect(
        buildCustomModelRowKeys([
          { id: "same", origin: "remote" },
          { id: "same", origin: "remote" },
          { id: "same", origin: "local_import" },
        ]),
      ).toEqual(["remote:same", "remote:same#1", "local_import:same"]);

      const probe = normalizeCustomModelProbeResponse(
        {
          detected_format: null,
          files: ["a.onnx", null, "b.onnx"],
          has_weights: null,
          suggested_category: "INVALID_CAT",
          suggested_engine: null,
          weight_file_count: 2,
        },
        COMPUTER_ID,
        "org/repo",
      );
      expect(probe).toMatchObject({
        computer_id: COMPUTER_ID,
        detected_format: "",
        file_count: 2,
        has_weights: true,
        repo_id: "org/repo",
        sample_files: ["a.onnx", "b.onnx"],
        suggested_category: "other",
        suggested_engine: "",
      });

      const ocr = normalizeLocalOcrResponse({
        latency_ms: -10,
        lines: [
          null,
          {
            box: [
              [0, 1],
              ["bad", 2],
              [3, Number.NaN],
            ],
            confidence: 1.8,
            text: "Clamped",
          },
        ],
        model: 123,
        provider: undefined,
        text: undefined,
      });
      expect(ocr).toEqual({
        latency_ms: 0,
        lines: [{ box: [[0, 1]], confidence: 1, text: "Clamped" }],
        model: "",
        provider: "",
        text: "",
      });
      expect(normalizeLocalOcrLine(null)).toBeNull();
      expect(normalizeLocalOcrResponse(null)).toEqual({
        latency_ms: 0,
        lines: [],
        model: "",
        provider: "",
        text: "",
      });
      expect(
        buildOcrLineKeys([{ text: "Dup" }, { text: "Dup" }, { text: "Other" }]),
      ).toEqual(["line:Dup", "line:Dup#1", "line:Other"]);
    });

    it("preserves raw runLocalComputerOcr payloads for downstream callers while OcrTesterCard normalizes non-object responses safely", async () => {
      let wirePayload: unknown = {
        latency_ms: 19,
        lines: null,
        model: "pp-ocrv6-medium",
        provider: "metal",
        text: "  Direct text  ",
      };
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("POST", localComputerOcrPath, () => wirePayload);

      const rawNonArrayLines: unknown = await runLocalComputerOcr(
        runtime.client,
        TENANT_ID,
        COMPUTER_ID,
        {
          image_base64: "ZmFrZQ==",
          mime_type: "image/png",
        },
      );
      expect(rawNonArrayLines).toEqual({
        latency_ms: 19,
        lines: null,
        model: "pp-ocrv6-medium",
        provider: "metal",
        text: "  Direct text  ",
      });

      wirePayload = null;
      const rawNullResponse: unknown = await runLocalComputerOcr(
        runtime.client,
        TENANT_ID,
        COMPUTER_ID,
        {
          image_base64: "ZmFrZQ==",
          mime_type: "image/png",
        },
      );
      expect(rawNullResponse).toBeNull();

      const { container } = render(
        <TestErrorBoundary>
          <QueryClientProvider client={createQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <OcrTesterCard
                computerId={COMPUTER_ID}
                liveStatus={makeOcrReadyStatus()}
                offline={false}
                onOpenVisionModels={vi.fn()}
                readOnly={false}
                tenantId={TENANT_ID}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </TestErrorBoundary>,
      );

      const fileInput = container.querySelector(
        "[data-ocr-file-input]",
      ) as HTMLInputElement;
      const sampleFile = new File(["fake-png"], "null-response.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [sampleFile] } });

      const runBtn = await screen.findByRole("button", {
        name: "Recognize text",
      });
      fireEvent.click(runBtn);

      await waitFor(
        () => {
          expect(
            container.querySelector("[data-test-error-boundary]"),
          ).toBeNull();
          expect(container.querySelector("[data-ocr-result]")).toBeTruthy();
        },
        { timeout: 1_500 },
      );
      expect(
        screen.getByText("No readable text was detected in this image."),
      ).toBeVisible();
      expect(screen.getByText("0 lines")).toBeVisible();
    });
  });
});
