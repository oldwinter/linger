import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { LocalAiTopologyPanel } from "./local-ai-topology-panel";
import type {
  LocalModelsView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import type { ModelSourceStatus } from "./model-source-queries";

const GiB = 1024 ** 3;

function sampleLocalModelsView(): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Mac Studio",
      status: "online",
    },
    viewer_is_owner: true,
    pools: [],
    models: [
      {
        model: {
          id: "qwen3-14b-omlx",
          name: "Qwen3 14B oMLX",
          description: "Local Qwen3",
          quant: "4bit",
          context_tokens: 32768,
          vision: false,
          download_bytes: 8 * GiB,
          memory_bytes: 9 * GiB,
          fit: "unified",
          recommended: true,
          availability: { downloadable: true },
          state: "loaded",
        },
        used_by: [{ agent_id: "agent-1", name: "Another Me" }],
      },
    ],
  };
}

function sampleMultimodalStatus(): LocalMultimodalStatusView {
  return {
    available: true,
    computer_id: "comp-1",
    online: true,
    arbiter: {
      host_total_memory_bytes: 24 * GiB,
      safe_budget_bytes: 15.5 * GiB,
      pinned_bytes: 1.3 * GiB,
      loaded_llm_bytes: 9 * GiB,
      active_multimodal_bytes: 3.2 * GiB,
      active_leases: 0,
      exclusive_active: false,
      queued_waiters: 0,
    },
    models: [
      {
        id: "mflux-dev",
        name: "mflux",
        engine: "mflux",
        modality: "image",
        role: "image_generation",
        license: "apache-2.0",
        quantization: "4bit",
        repo_id: "mflux/dev",
        estimated_disk_bytes: 4 * GiB,
        estimated_peak_bytes: 3.2 * GiB,
        disk_bytes: 4 * GiB,
        state: "installed",
        origin: "managed",
        installed: true,
        can_download: false,
        can_remove: true,
        resident: false,
        supports_edit: false,
        requires_exclusive_lease: false,
      },
    ],
  };
}

function renderTopology(
  runtime = createTestTeamHubRuntime(),
  options?: {
    readonly defaultOpen?: boolean;
    readonly liveMultimodalStatus?: LocalMultimodalStatusView | null;
    readonly status?: ModelSourceStatus;
    readonly view?: LocalModelsView;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const liveMultimodalStatus =
    options && "liveMultimodalStatus" in options
      ? options.liveMultimodalStatus
      : sampleMultimodalStatus();
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <LocalAiTopologyPanel
            computerId="comp-1"
            defaultOpen={options?.defaultOpen ?? false}
            liveMultimodalStatus={liveMultimodalStatus}
            status={
              options?.status ?? {
                mode: "local",
                runtime: "pi",
                runtime_model: "localmodels/qwen3-14b-omlx",
                byok: { configured: false, key_saved: false },
              }
            }
            tenantId="tenant-1"
            view={options?.view ?? sampleLocalModelsView()}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("LocalAiTopologyPanel", () => {
  it("expands to render all 6 capability rows, companion circuit-breaker health, queue cooldown, background routes, privacy offload, and Compute Mesh", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/local-ai/companion-health", () => ({
        observed_at: "2026-12-12T12:00:00Z",
        retrieval: {
          available: true,
          enabled: true,
          embedding_enabled: true,
          rerank_enabled: true,
          embedding_model: "qwen3-embedding",
          rerank_model: "qwen3-reranker",
          circuit_open: false,
          consecutive_failures: 0,
          in_flight: 1,
        },
        decision: {
          available: true,
          enabled: true,
          model: "clef-flash-4bit",
          circuit_open: true,
          consecutive_failures: 3,
          in_flight: 0,
        },
        model_queue: {
          available: true,
          total_active_leases: 4,
          total_waiting: 1,
          lanes: [
            {
              computer_id: "comp-1",
              runtime_type: "codex",
              model: "gpt-6.3-astra",
              mode: "passthrough",
              active_leases: 2,
              suspended_leases: 0,
              queue_depth: 0,
              concurrency_limit: 0,
              concurrency_max: 0,
              probing: false,
              probing_concurrency: null,
              overload_cooldown_active: false,
              cooldown_remaining_ms: 0,
              quiet_window_active: false,
              quiet_window_remaining_ms: 0,
            },
            {
              computer_id: "comp-1",
              runtime_type: "pi",
              model: "qwen3-14b-omlx",
              mode: "protected",
              active_leases: 2,
              suspended_leases: 0,
              queue_depth: 1,
              concurrency_limit: 4,
              concurrency_max: 6,
              probing: false,
              probing_concurrency: null,
              overload_cooldown_active: true,
              cooldown_remaining_ms: 8000,
              quiet_window_active: true,
              quiet_window_remaining_ms: 3000,
            },
          ],
        },
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
        () => ({
          computer_id: "comp-1",
          policy: {
            mode: "standard",
            block_categories: [],
            max_high_risk_before_block: 3,
            local_classifier_enabled: true,
          },
          glossary: [],
          session_audit: { total_masked: 14 },
          pending_decisions: [],
          savings: {
            monthKey: "2026-12",
            referenceModelId: "claude-sonnet-4-5",
            month_saved_usd: 18.4,
            total_saved_tokens: 1_200_000,
            local_offload_ratio_pct: 68,
            month_cloud_spent_usd: 8.6,
            total_local_calls: 120,
            total_cloud_calls: 56,
            total_escalated_calls: 4,
            per_task: [],
            updated_at: "2026-12-12T12:00:00Z",
          },
          pricing_models: [],
          classifier_status: {
            active_engine: "hot_llm",
            hot_llm_available: true,
            hot_llm_model: "qwen3-14b-omlx",
          },
        }),
      )
      .on("GET", "/v0/local-computers/{computerId}/compute-mesh", () => ({
        computer_id: "comp-1",
        peers: [
          {
            id: "peer-local",
            display_name: "Mac Studio",
            endpoint_url: "http://127.0.0.1:8000",
            transport: "loopback",
            healthy: true,
            free_vram_gb: 14,
            total_vram_gb: 24,
            is_local: true,
          },
          {
            id: "peer-rtx",
            display_name: "RTX Workstation",
            endpoint_url: "http://100.64.0.2:8000",
            transport: "tailscale",
            healthy: true,
            free_vram_gb: 20,
            total_vram_gb: 24,
            is_local: false,
          },
        ],
        game_mode: {
          enabled: true,
          state: "normal",
          active_action: "none",
        },
        failover_target_id: "peer-rtx",
        is_local_fallback: false,
        online: true,
        supported: true,
      }));

    const { container } = renderTopology(runtime, { defaultOpen: false });

    expect(screen.getByText("Local AI Routing Topology")).toBeVisible();
    expect(screen.getByText("1 resident")).toBeVisible();
    const network = screen.getByRole("link", { name: "Network activity" });
    expect(network).toHaveAttribute(
      "href",
      "/t/tenant-1/settings/system?tab=network",
    );
    expect(network.parentElement).toBe(
      screen.getByRole("link", { name: "System Monitor" }).parentElement,
    );
    expect(network.closest("[data-local-ai-topology]")).not.toBeNull();
    expect(
      container.querySelector("[data-topology-matrix]"),
    ).not.toBeInTheDocument();

    fireEvent.click(container.querySelector("[data-topology-toggle]")!);

    expect(await screen.findByText("Interactive Chat Agents")).toBeVisible();
    expect(screen.getByText("Background Workloads")).toBeVisible();
    expect(screen.getByText("Memory Intelligence")).toBeVisible();
    expect(screen.getByText("Media & Voice")).toBeVisible();
    expect(screen.getByText("Privacy Airlock")).toBeVisible();
    expect(screen.getByText("Compute Mesh Peers")).toBeVisible();

    // Cloud/proxy passthrough + local Pi protected telemetry + companion circuit-breaker health
    expect(
      await screen.findByText(
        "Cloud / proxy passthrough: 2 active · no queueing",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("Local protection: 2 active · 1 waiting · cap 4"),
    ).toBeVisible();
    expect(screen.getByText("Overload cooldown")).toBeVisible();
    expect(screen.getByText("Quiet window")).toBeVisible();
    expect(screen.getByText("qwen3-embedding")).toBeVisible();
    expect(screen.getByText("qwen3-reranker")).toBeVisible();
    expect(screen.getByText("SystemOne (clef-flash-4bit)")).toBeVisible();
    expect(screen.getByText(/Circuit open \(3 fails\)/)).toBeVisible();

    // Multimodal, Privacy Airlock, and Compute Mesh rows
    expect(screen.getByText("Multimodal: mflux")).toBeVisible();
    expect(
      await screen.findByText("68% local offload · $18.40 saved"),
    ).toBeVisible();
    expect(screen.getByText("14 masked")).toBeVisible();
    expect(
      await screen.findByText("2/2 online · 34 / 48 GB free"),
    ).toBeVisible();
    expect(screen.getByText("Failover: RTX Workstation")).toBeVisible();
  });

  it("degrades gracefully when companion and airlock endpoints are unavailable and renders zh-CN copy", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/local-ai/companion-health", () =>
        teamHubErrorResponse(503, "UNAVAILABLE", "offline"),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
        () => teamHubErrorResponse(404, "NOT_FOUND", "missing"),
      );

    renderTopology(runtime, { defaultOpen: true });

    expect(
      await screen.findByText(zhCN.localAiTopology.sectionTitle),
    ).toBeVisible();
    expect(
      await screen.findByText(zhCN.localAiTopology.healthUnavailable),
    ).toBeVisible();
    expect(
      await screen.findByText(zhCN.localAiTopology.privacyUnavailable),
    ).toBeVisible();
  });

  it("gates GET /local-gateway behind ownerDiagnosticsEnabled for non-owner members (#1199)", async () => {
    const runtime = createTestTeamHubRuntime();
    let gatewayRequests = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway",
      () => {
        gatewayRequests += 1;
        return teamHubErrorResponse(403, "FORBIDDEN", "Owner only");
      },
    );

    renderTopology(runtime, {
      defaultOpen: true,
      view: {
        ...sampleLocalModelsView(),
        viewer_is_owner: false,
      },
    });

    expect(await screen.findByText("Interactive Chat Agents")).toBeVisible();
    expect(gatewayRequests).toBe(0);
  });

  it("distinguishes disabled, partial, measured resident (even if toggles disabled), and missing telemetry in zh-CN and en (#2012)", async () => {
    await setLanguage("zh-CN");

    const mountWith = (
      companion: {
        decisionEnabled: boolean;
        embeddingEnabled: boolean;
        rerankEnabled: boolean;
      },
      liveMultimodalStatus: LocalMultimodalStatusView | null,
    ) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
          () => teamHubErrorResponse(404, "NOT_FOUND", "missing"),
        )
        .on("GET", "/v0/tenants/{tenantId}/local-ai/companion-health", () => ({
          decision: {
            available: true,
            circuit_open: false,
            consecutive_failures: 0,
            enabled: companion.decisionEnabled,
            in_flight: 0,
            model: "clef-flash-4bit",
          },
          model_queue: {
            available: true,
            lanes: [],
            total_active_leases: 0,
            total_waiting: 0,
          },
          observed_at: "2026-12-22T06:05:00Z",
          retrieval: {
            available: true,
            circuit_open: false,
            consecutive_failures: 0,
            embedding_enabled: companion.embeddingEnabled,
            enabled: companion.embeddingEnabled || companion.rerankEnabled,
            in_flight: 0,
            rerank_enabled: companion.rerankEnabled,
          },
        }));
      return renderTopology(runtime, {
        defaultOpen: true,
        liveMultimodalStatus,
      });
    };

    // 1. All memory models disabled + confirmed 0 resident: must not show pinned 1.3 GB or green healthy pill.
    const disabledRender = mountWith(
      { decisionEnabled: false, embeddingEnabled: false, rerankEnabled: false },
      {
        ...sampleMultimodalStatus(),
        arbiter: {
          ...sampleMultimodalStatus().arbiter!,
          pinned_active_models: [],
          pinned_resident_basis: "measured",
          pinned_resident_bytes: 0,
        },
      },
    );
    expect(
      await screen.findByText(zhCN.localAiTopology.collapsedCompanionStandby),
    ).toBeVisible();
    expect(
      screen.queryByText(zhCN.localAiTopology.collapsedCompanionOk),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        zhCN.localAiTopology.memoryPinnedFootprint.replace("{size}", "1.3 GB"),
      ),
    ).not.toBeInTheDocument();
    expect(
      disabledRender.container.querySelector(
        '[data-memory-footprint-state="inactive"]',
      ),
    ).toHaveTextContent(
      zhCN.localAiTopology.memoryFootprintInactiveWithReserve.replace(
        "{reserve}",
        "1.3 GB",
      ),
    );
    expect(
      disabledRender.container.querySelector(
        '[data-topology-row="memory-intelligence"]',
      ),
    ).toHaveTextContent(zhCN.localAiTopology.routeCloudFallback);
    disabledRender.unmount();

    // 2. Partial enabled & partial measured resident (only qwen3-embedding loaded ~0.7 GB)
    const partialRender = mountWith(
      { decisionEnabled: false, embeddingEnabled: true, rerankEnabled: false },
      {
        ...sampleMultimodalStatus(),
        arbiter: {
          ...sampleMultimodalStatus().arbiter!,
          pinned_active_models: ["qwen3-embedding-0.6b"],
          pinned_resident_basis: "measured",
          pinned_resident_bytes: 750_000_000,
        },
      },
    );
    expect(
      await screen.findByText(
        zhCN.localAiTopology.collapsedCompanionPartial
          .replace("{active}", "1")
          .replace("{total}", "3"),
      ),
    ).toBeVisible();
    expect(
      partialRender.container.querySelector(
        '[data-memory-footprint-state="measured_resident"]',
      ),
    ).toHaveTextContent(
      zhCN.localAiTopology.memoryFootprintMeasuredWithReserve
        .replace("{size}", "0.7 GB")
        .replace("{reserve}", "1.3 GB"),
    );
    partialRender.unmount();

    // 3. CRITICAL: Companion toggles ALL disabled, yet daemon measures real resident weights -> must not blindly zero.
    const independentResidentRender = mountWith(
      { decisionEnabled: false, embeddingEnabled: false, rerankEnabled: false },
      {
        ...sampleMultimodalStatus(),
        arbiter: {
          ...sampleMultimodalStatus().arbiter!,
          pinned_active_models: ["qwen3-embedding-0.6b", "qwen3-reranker-0.6b"],
          pinned_resident_basis: "measured",
          pinned_resident_bytes: 1.3 * GiB,
        },
      },
    );
    expect(
      await independentResidentRender.findByText(
        zhCN.localAiTopology.collapsedCompanionStandby,
      ),
    ).toBeVisible();
    expect(
      independentResidentRender.container.querySelector(
        '[data-memory-footprint-state="measured_resident"]',
      ),
    ).toHaveTextContent(
      zhCN.localAiTopology.memoryFootprintMeasured.replace("{size}", "1.3 GB"),
    );
    independentResidentRender.unmount();

    // 4. Telemetry missing / unavailable -> explicit unknown notice, never claiming resident 1.3 GB.
    const unavailableRender = mountWith(
      { decisionEnabled: false, embeddingEnabled: false, rerankEnabled: false },
      {
        ...sampleMultimodalStatus(),
        arbiter: {
          ...sampleMultimodalStatus().arbiter!,
          pinned_resident_basis: "unavailable",
        },
      },
    );
    expect(
      await unavailableRender.findByText(
        zhCN.localAiTopology.memoryFootprintTelemetryUnavailableWithReserve.replace(
          "{reserve}",
          "1.3 GB",
        ),
      ),
    ).toBeVisible();
    expect(
      screen.queryByText(
        zhCN.localAiTopology.memoryPinnedFootprint.replace("{size}", "1.3 GB"),
      ),
    ).not.toBeInTheDocument();
    unavailableRender.unmount();

    // 5. Active ONNX retrieval fallback surfaces estimated footprint without confusing with static reserve.
    const onnxRender = mountWith(
      { decisionEnabled: false, embeddingEnabled: true, rerankEnabled: false },
      {
        ...sampleMultimodalStatus(),
        arbiter: {
          ...sampleMultimodalStatus().arbiter!,
          onnx_active_models: ["qwen3-embedding-0.6b-onnx"],
          onnx_resident_bytes: 750_000_000,
          pinned_active_models: [],
          pinned_resident_basis: "measured",
          pinned_resident_bytes: 0,
        },
      },
    );
    expect(
      await onnxRender.findByText(
        zhCN.localAiTopology.memoryFootprintEstimatedOnnxWithReserve
          .replace("{size}", "0.7 GB")
          .replace("{reserve}", "1.3 GB"),
      ),
    ).toBeVisible();
    onnxRender.unmount();

    // 6. Mixed oMLX reranker (645,864,371 B measured) + ONNX embedding (750,000,000 B estimated)
    // reconciles into combined ~1.3 GB estimated footprint matching Budget Card & Hardware Monitor.
    const mixedRender = mountWith(
      { decisionEnabled: false, embeddingEnabled: true, rerankEnabled: true },
      {
        ...sampleMultimodalStatus(),
        arbiter: {
          ...sampleMultimodalStatus().arbiter!,
          onnx_active_models: ["qwen3-embedding-0.6b-onnx"],
          onnx_resident_bytes: 750_000_000,
          pinned_active_models: ["qwen3-reranker-0.6b"],
          pinned_resident_basis: "measured",
          pinned_resident_bytes: 645_864_371,
        },
      },
    );
    expect(
      await mixedRender.findByText(
        zhCN.localAiTopology.memoryFootprintEstimated.replace(
          "{size}",
          "1.3 GB",
        ),
      ),
    ).toBeVisible();
    mixedRender.unmount();
  });
});
