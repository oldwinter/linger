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
import { Component, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { localAiCompanionHealthPath } from "./companion-health-queries";
import { CheckupExpertView } from "./health-checkup/checkup-expert-view";
import { LocalModelCheckupModal } from "./health-checkup/checkup-modal";
import { buildExternalEngineCommands } from "./health-checkup/checkup-rules";
import { LocalModelCheckupStrip } from "./health-checkup/checkup-strip";
import {
  createMockCheckupClient,
  makeFinding,
  makeOverview,
  makeReport,
  makeSnapshot,
  makeVerification,
} from "./health-checkup/checkup-test-support";
import { CheckupVerificationLedger } from "./health-checkup/checkup-verification-ledger";
import { LocalAiTopologyPanel } from "./local-ai-topology-panel";
import type {
  LocalModelsView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import { localComputerOcrPath } from "./multi-angle/ocr-queries";
import { OcrTesterCard } from "./multi-angle/ocr-tester-card";
import { useMultimodalAction } from "./use-multimodal-action";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const TENANT_ID = "tenant-qa";
const COMPUTER_ID = "comp-mac-qa";
const MULTIMODAL_ACTIONS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-actions";
const RAW_DAEMON_SOCKET_ERR =
  "dial unix /Users/host/.lingerx/daemon.sock: connect: no such file or directory";
const RAW_WINDOWS_PATH_ERR =
  "open C:\\Users\\qa-host\\AppData\\Local\\LingerX\\models\\det.onnx: The system cannot find the file specified";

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

function assertNoSensitiveLeak(message: string) {
  expect(message).not.toContain("/Users/");
  expect(message).not.toContain("C:\\");
  expect(message).not.toContain("daemon.sock");
  expect(message).not.toContain("dial unix");
  expect(message).not.toContain("det.onnx");
  expect(message).not.toContain("127.0.0.1");
  expect(message).not.toContain("TypeError");
  expect(message).not.toContain("SyntaxError");
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Chaos QA #3520: web/local-models P1-1..P1-3 regression suite", () => {
  describe("P1-1: useMultimodalAction & OcrTesterCard error sanitization", () => {
    it("sanitizes HTTP 500 BAD_GATEWAY Unix socket leaks and maps structured codes cleanly in useMultimodalAction", async () => {
      const runtime = createTestTeamHubRuntime();
      let responseFactory: () => Response = () =>
        teamHubErrorResponse(500, "BAD_GATEWAY", RAW_DAEMON_SOCKET_ERR);

      runtime.server.on("POST", MULTIMODAL_ACTIONS_PATH, () =>
        responseFactory(),
      );

      const queryClient = createQueryClient();
      const { result } = renderHook(
        () =>
          useMultimodalAction({
            client: runtime.client,
            computerId: COMPUTER_ID,
            offline: false,
            queryClient,
            readOnly: false,
            t: translate,
            tenantId: TENANT_ID,
          }),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={queryClient}>
              {children}
            </QueryClientProvider>
          ),
        },
      );

      act(() => {
        result.current.handleMultimodalAction({
          action: "install",
          target_id: "onnx-runtime",
          target_type: "engine",
        });
      });

      await waitFor(() => {
        expect(result.current.multimodalError).not.toBeNull();
      });
      assertNoSensitiveLeak(result.current.multimodalError!);
      expect(result.current.multimodalError!.length).toBeGreaterThan(8);

      // Verify structured error codes map to clean user-facing messages while ignoring poisoned server messages
      const cases: Array<{
        readonly code: string;
        readonly expectedSubstring: string;
        readonly status: number;
      }> = [
        {
          code: "LOCAL_COMPUTER_OFFLINE",
          expectedSubstring: "offline",
          status: 503,
        },
        {
          code: "UNAUTHENTICATED",
          expectedSubstring: "sign-in",
          status: 401,
        },
        {
          code: "RATE_LIMITED",
          expectedSubstring: "Too many requests",
          status: 429,
        },
        {
          code: "AIRGAP_BLOCKED",
          expectedSubstring: "offline protection",
          status: 409,
        },
        {
          code: "LOCAL_MEDIA_FAILED",
          expectedSubstring: "Could not complete the multimodal action",
          status: 500,
        },
      ];

      for (const testCase of cases) {
        responseFactory = () =>
          teamHubErrorResponse(
            testCase.status,
            testCase.code,
            `${RAW_DAEMON_SOCKET_ERR} / ${RAW_WINDOWS_PATH_ERR}`,
          );
        act(() => {
          result.current.handleMultimodalAction({
            action: "install",
            target_id: "onnx-runtime",
            target_type: "engine",
          });
        });
        await waitFor(() => {
          expect(result.current.multimodalPendingKey).toBeNull();
          expect(result.current.multimodalError).toEqual(
            expect.stringMatching(new RegExp(testCase.expectedSubstring, "i")),
          );
        });
        assertNoSensitiveLeak(result.current.multimodalError!);
      }
    });

    it("sanitizes HTTP 500 BAD_GATEWAY / OCR_FAILED host path leaks and raw JS TypeErrors in OcrTesterCard", async () => {
      const runtime = createTestTeamHubRuntime();
      let mode: "bad_gateway" | "offline" | "too_large" | "type_error" =
        "bad_gateway";

      runtime.server.on("POST", localComputerOcrPath, () => {
        if (mode === "type_error") {
          throw new TypeError(
            "Cannot read properties of undefined (reading '/Users/host/.lingerx/daemon.sock')",
          );
        }
        if (mode === "offline") {
          return teamHubErrorResponse(
            503,
            "LOCAL_COMPUTER_OFFLINE",
            RAW_DAEMON_SOCKET_ERR,
          );
        }
        if (mode === "too_large") {
          return teamHubErrorResponse(
            413,
            "PAYLOAD_TOO_LARGE",
            RAW_WINDOWS_PATH_ERR,
          );
        }
        return teamHubErrorResponse(500, "BAD_GATEWAY", RAW_DAEMON_SOCKET_ERR);
      });

      const queryClient = createQueryClient();
      const { container } = render(
        <QueryClientProvider client={queryClient}>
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
        </QueryClientProvider>,
      );

      const fileInput = container.querySelector<HTMLInputElement>(
        "[data-ocr-file-input]",
      )!;
      const sampleFile = new File(["fake-png-bytes"], "receipt-qa.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [sampleFile] } });

      const runBtn = await screen.findByRole("button", {
        name: "Recognize text",
      });

      // 1. HTTP 500 BAD_GATEWAY with Unix socket path
      fireEvent.click(runBtn);
      const alert1 = await screen.findByRole("alert");
      assertNoSensitiveLeak(alert1.textContent ?? "");

      // 2a. Transport / fetch throw stays sanitized without leaking socket path
      mode = "type_error";
      fireEvent.click(runBtn);
      await waitFor(() => {
        const text = screen.getByRole("alert").textContent ?? "";
        assertNoSensitiveLeak(text);
        expect(text).toContain("Couldn't reach the server");
      });

      // 2b. Native non-transport JS TypeError thrown during client call maps to generic OCR error
      vi.spyOn(runtime.client.api, "POST").mockRejectedValueOnce(
        new TypeError(
          "Cannot read properties of undefined (reading '/Users/host/.lingerx/daemon.sock')",
        ),
      );
      mode = "bad_gateway";
      fireEvent.click(runBtn);
      await waitFor(() => {
        const text = screen.getByRole("alert").textContent ?? "";
        assertNoSensitiveLeak(text);
        expect(text).toContain("Local OCR could not process this image");
      });

      // 3. Structured PAYLOAD_TOO_LARGE maps to localized size limit copy without raw path
      mode = "too_large";
      fireEvent.click(runBtn);
      await waitFor(() => {
        const text = screen.getByRole("alert").textContent ?? "";
        assertNoSensitiveLeak(text);
        expect(text).toContain("2.5 MB");
      });

      // 4. Structured LOCAL_COMPUTER_OFFLINE maps to clean offline copy
      mode = "offline";
      fireEvent.click(runBtn);
      await waitFor(() => {
        const text = screen.getByRole("alert").textContent ?? "";
        assertNoSensitiveLeak(text);
        expect(text.toLowerCase()).toContain("offline");
      });

      // Transport errors also stay clean
      expect(new TeamHubTransportError().name).toBe("TeamHubTransportError");
      expect(
        new TeamHubError({
          code: "BAD_GATEWAY",
          message: RAW_DAEMON_SOCKET_ERR,
          status: 502,
        }).code,
      ).toBe("BAD_GATEWAY");
    });
  });

  describe("P1-2: Health Checkup nested [null] / non-object survival", () => {
    it("renders LocalModelCheckupStrip, CheckupModal, CheckupExpertView, and CheckupVerificationLedger without crashing when local-health arrays contain null", async () => {
      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      const poisonedFinding = {
        ...makeFinding({
          action_kind: "manual_guide",
          engine: "ollama",
          finding_id: "finding-poisoned",
          writable: false,
        }),
        evidence_metrics: [
          null,
          undefined,
          42,
          [],
          { key: null, unit: null, value: Number.NaN },
          { key: "ttft_ms_p50", unit: "ms", value: 920 },
          { key: "ttft_ms_p50", unit: "ms", value: 940 },
        ],
        external_holders: [
          null,
          "bad-holder",
          { memory_gb: Number.NaN, name: null },
          { memory_gb: 3.4, name: "Blender" },
        ],
        manual_commands: [
          null,
          undefined,
          123,
          {
            command: null,
            engine: null,
            kind: "shell_command",
            label_code: "",
          },
          {
            command: "OLLAMA_KV_CACHE_TYPE=q8_0 ollama serve",
            engine: "ollama",
            kind: "shell_command",
            label_code: "ollama_env",
          },
        ],
        param_diffs: [
          null,
          [],
          {
            after_value: null,
            before_value: null,
            knob_key: null,
            layer: null,
          },
          {
            after_value: "q8_0",
            before_value: "f16",
            knob_key: "kv_cache_quant",
            layer: "external",
          },
        ],
        sparkline_points: [null, Number.NaN, 72, 85, 91],
      } as never;

      const poisonedOverview = {
        ...makeOverview({
          engine_kind: "ollama",
          status: "advisory",
          writable: false,
        }),
        active_verification: {
          ...makeVerification({ verdict: "improved" }),
          deltas: [
            null,
            undefined,
            "bad-delta",
            {
              after_value: Number.NaN,
              before_value: null,
              delta_pct: Number.NaN,
              direction: null,
              metric_key: null,
              unit: null,
            },
            {
              after_value: 48.2,
              before_value: 35.0,
              delta_pct: 37.7,
              direction: "improved",
              metric_key: "decode_tok_s_avg",
              unit: "tok/s",
            },
          ],
        },
        latest_report: {
          ...makeReport(),
          findings: [null, undefined, "bad-finding", [], poisonedFinding],
          secondary_findings: [null, makeFinding({ finding_id: "sec-1" })],
        },
        recent_reports: [null, "bad"],
        snapshots: [
          null,
          undefined,
          42,
          makeSnapshot({
            param_diffs: [null] as never,
            snapshot_id: "snap-valid-1",
          }),
          makeSnapshot({
            snapshot_id: "snap-valid-2",
            status: "rolled_back",
          }),
        ],
      } as never;

      // 1. Direct rule call defense (unnormalized input)
      expect(() => buildExternalEngineCommands(poisonedFinding)).not.toThrow();
      expect(buildExternalEngineCommands(poisonedFinding)).toEqual([
        {
          command: "OLLAMA_KV_CACHE_TYPE=q8_0 ollama serve",
          engine: "ollama",
          kind: "shell_command",
          labelCode: "ollama_env",
        },
      ]);

      // 2. Strip + Modal query boundary and render survival
      const client = createMockCheckupClient({
        onGetOverview: () => poisonedOverview,
      });
      const queryClient = createQueryClient();

      const { container } = render(
        <TestErrorBoundary>
          <QueryClientProvider client={queryClient}>
            <LocalModelCheckupStrip
              client={client}
              computerId={COMPUTER_ID}
              readOnlyExternal
              tenantId={TENANT_ID}
            />
            <LocalModelCheckupModal
              client={client}
              computerId={COMPUTER_ID}
              initialOverview={poisonedOverview}
              onClose={vi.fn()}
              open
              readOnlyExternal
              tenantId={TENANT_ID}
            />
          </QueryClientProvider>
        </TestErrorBoundary>,
      );

      await waitFor(() => {
        expect(
          container.querySelector("[data-test-error-boundary]"),
        ).toBeNull();
        expect(
          screen.getByTestId("local-model-checkup-strip"),
        ).toBeInTheDocument();
        expect(screen.getByTestId("checkup-expert-view")).toBeInTheDocument();
      });

      // Expand snapshot history ("Show 1 earlier snapshot") and verify snapshots:[null] does not crash
      const expandHistoryBtn = screen.getAllByRole("button", {
        name: /earlier snapshot/i,
      })[0]!;
      fireEvent.click(expandHistoryBtn);
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();

      // 3. Direct unnormalized prop injection into CheckupExpertView & CheckupVerificationLedger
      const directRender = render(
        <TestErrorBoundary>
          <CheckupExpertView
            applyConflict={null}
            applyError={null}
            applyPending={false}
            applyStage="idle"
            deferredAgentCount={0}
            dismissPendingId={null}
            offline={false}
            onApplySelected={vi.fn()}
            onClearRollbackState={vi.fn()}
            onDismissFinding={vi.fn()}
            onRollback={vi.fn().mockResolvedValue(true)}
            onRunCheckup={vi.fn()}
            onToggleFinding={vi.fn()}
            overview={poisonedOverview}
            readOnlyExternal
            rollbackConflict={null}
            rollbackError={null}
            rollbackPending={false}
            runPending={false}
            selectedFindingIds={new Set()}
          />
          <CheckupVerificationLedger
            offline={false}
            onClearRollbackState={vi.fn()}
            onRollback={vi.fn().mockResolvedValue(true)}
            rollbackConflict={null}
            rollbackError={null}
            rollbackPending={false}
            snapshots={
              [null, makeSnapshot({ snapshot_id: "direct-snap" })] as never
            }
            verification={{
              ...makeVerification(),
              deltas: [null] as never,
            }}
            viewerIsOwner
          />
        </TestErrorBoundary>,
      );
      expect(
        directRender.container.querySelector("[data-test-error-boundary]"),
      ).toBeNull();

      const duplicateKeyWarnings = consoleErrorSpy.mock.calls
        .map((args) => args.map(String).join(" "))
        .filter((msg) => msg.includes("same key"));
      expect(duplicateKeyWarnings).toEqual([]);
    });
  });

  describe("P1-3: LocalAiTopologyPanel model_queue.lanes:[null] & sibling array survival", () => {
    it("renders expanded LocalAiTopologyPanel without crashing when model_queue.lanes and sibling arrays contain null", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on("GET", localAiCompanionHealthPath, () => ({
          decision: {
            available: true,
            circuit_open: false,
            consecutive_failures: null as never,
            enabled: true,
            in_flight: Number.NaN,
            model: null as never,
          },
          model_queue: {
            available: true,
            lanes: [
              null,
              undefined,
              42,
              "bad-lane",
              [],
              {
                active_leases: null as never,
                computer_id: COMPUTER_ID,
                concurrency_limit: Number.NaN,
                concurrency_max: 2,
                cooldown_remaining_ms: 0,
                mode: "protected" as const,
                overload_cooldown_active: false,
                queue_depth: null as never,
                quiet_window_active: false,
                quiet_window_remaining_ms: 0,
                runtime_type: "pi",
                suspended_leases: 0,
              },
              {
                active_leases: 2,
                computer_id: COMPUTER_ID,
                concurrency_limit: 4,
                concurrency_max: 4,
                cooldown_remaining_ms: 0,
                mode: "passthrough" as const,
                overload_cooldown_active: false,
                queue_depth: 0,
                quiet_window_active: false,
                quiet_window_remaining_ms: 0,
                runtime_type: "codex",
                suspended_leases: 0,
              },
            ] as never,
            total_active_leases: 2,
            total_waiting: 0,
          },
          observed_at: "2026-12-31T00:00:00Z",
          retrieval: {
            available: true,
            circuit_open: false,
            consecutive_failures: 0,
            embedding_enabled: true,
            in_flight: 0,
            rerank_enabled: true,
          },
        }))
        .on("GET", "/v0/tenants/{tenantId}/system-model-routes", () => ({
          items: [
            null,
            undefined,
            {
              effective: {
                model_id: "qwen3-8b",
                runtime_type: "pi",
                source: "custom",
              },
              mode: "custom",
              workload_kind: "wiki",
            },
          ],
        }))
        .on("GET", "/v0/local-computers/{computerId}/compute-mesh", () => ({
          computer_id: COMPUTER_ID,
          peers: [
            null,
            [],
            {
              display_name: "Mac mini QA",
              free_vram_gb: 14.5,
              healthy: true,
              id: COMPUTER_ID,
              is_local: true,
              total_vram_gb: 24,
            },
          ],
        }))
        .on(
          "GET",
          "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
          () => ({
            computer_id: COMPUTER_ID,
            glossary: [],
            pending_decisions: [],
            policy: {
              block_categories: [],
              local_classifier_enabled: false,
              max_high_risk_before_block: 3,
              mode: "standard",
            },
            pricing_models: [],
            savings: {
              local_offload_ratio_pct: 80,
              monthKey: "2026-12",
              month_cloud_spent_usd: 1,
              month_saved_usd: 10,
              per_task: [],
              referenceModelId: "gpt-5",
              total_cloud_calls: 2,
              total_escalated_calls: 0,
              total_local_calls: 8,
              total_saved_tokens: 50000,
              updated_at: "2026-12-31T00:00:00Z",
            },
            session_audit: { total_masked: 2 },
          }),
        );

      const poisonedView: LocalModelsView = {
        available: true,
        computer: {
          computer_id: COMPUTER_ID,
          display_name: "Mac mini QA",
          status: "online",
        },
        models: [
          null as never,
          {
            model: {
              availability: { downloadable: true },
              context_tokens: 32768,
              description: "QA model",
              download_bytes: 5 * GiB,
              fit: "unified",
              id: "qwen3-8b",
              memory_bytes: 6 * GiB,
              name: "Qwen3 8B",
              quant: "4bit",
              recommended: true,
              state: "loaded",
              vision: false,
            },
            used_by: [null as never, { agent_id: "ag-1", name: "QA Agent" }],
          },
        ],
        pools: [
          null as never,
          {
            free_bytes: 12 * GiB,
            holders: [null as never],
            kind: "unified",
            label: "Unified memory",
            total_bytes: 24 * GiB,
          } as never,
        ],
        viewer_is_owner: true,
      };

      const poisonedMultimodal = {
        available: true,
        computer_id: COMPUTER_ID,
        models: [
          null,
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
            name: "PP-OCRv6 Medium",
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
      } as unknown as LocalMultimodalStatusView;

      const { container } = render(
        <TestErrorBoundary>
          <QueryClientProvider client={createQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <LocalAiTopologyPanel
                  computerId={COMPUTER_ID}
                  defaultOpen
                  liveMultimodalStatus={poisonedMultimodal}
                  status={{
                    byok: { configured: false, key_saved: false },
                    mode: "local",
                    runtime: "pi",
                    runtime_model: "",
                  }}
                  tenantId={TENANT_ID}
                  view={poisonedView}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </TestErrorBoundary>,
      );

      await waitFor(() => {
        expect(
          container.querySelector("[data-test-error-boundary]"),
        ).toBeNull();
        expect(
          screen.getByTestId("topology-local-queue-summary"),
        ).toBeVisible();
      });

      const queueText =
        screen.getByTestId("topology-local-queue-summary").textContent ?? "";
      const passthroughText =
        screen.getByTestId("topology-passthrough-summary").textContent ?? "";
      expect(queueText).not.toContain("NaN");
      expect(passthroughText).not.toContain("NaN");
      expect(screen.getByText("Qwen3 8B")).toBeVisible();
    });
  });
});
