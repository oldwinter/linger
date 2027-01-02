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
import AirgapSyncController from "@/features/airgap/airgap-sync";
import { browserRecords } from "@/features/teamhub/network-observation";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { IncidentTimelineStrip } from "./incident-timeline-strip";
import { InferenceLedgerPanel } from "./inference-ledger-panel";
import { MagpieCockpit } from "./magpie-cockpit";
import { activityWindow, totals } from "./network-activity";
import NetworkActivityPanel from "./network-activity-panel";
import { SiliconInspectorPanel } from "./silicon-inspector-panel";
import type {
  SystemTelemetryInference,
  SystemTelemetrySnapshot,
} from "./system-monitor-queries";

const GiB = 1024 ** 3;

function makeInference(
  overrides: Partial<SystemTelemetryInference> = {},
): SystemTelemetryInference {
  return {
    active_requests_count: 0,
    active_slots: 0,
    bandwidth_efficiency_pct: 50,
    bottleneck: {
      kind: "idle",
      reason_code: "idle",
      severity: "healthy",
    },
    decode_tok_s: 42,
    kv_cache_tokens_capacity: 32_768,
    kv_cache_tokens_used: 0,
    kv_cache_used_pct: 20,
    loaded_models: [],
    prefill_tok_s: 120,
    prefix_cache_hit_rate_pct: 80,
    queued_requests_count: 0,
    requests: [],
    slots: [],
    total_slots: 2,
    total_tokens_session: 0,
    ttft_live_ms: 80,
    ttft_p50_ms: 75,
    ...overrides,
  };
}

function makeSnapshot(
  inference: SystemTelemetryInference,
): SystemTelemetrySnapshot {
  return {
    events: [null as never],
    hardware: {
      ane_cores: 16,
      arch: "arm64",
      architecture: "uma",
      bandwidth: {
        effective_decode_gb_s: 100,
        source: "estimated",
        theoretical_gb_s: 150,
        utilization_pct: 66,
      },
      chip_name: "Apple M6",
      cpu: {
        clusters: [null as never],
        load_avg: [1, 1, 1],
        load_pct: 20,
        total_cores: 12,
      },
      disk: {
        free_bytes: 100 * GiB,
        model_cache_bytes: 10 * GiB,
        total_bytes: 500 * GiB,
      },
      gpu: {
        alloc_system_bytes: 6 * GiB,
        in_use_system_bytes: 5 * GiB,
        renderer_pct: 40,
        tiler_pct: 10,
        util_pct: 45,
      },
      gpu_core_count: 12,
      gpu_name: "Apple M6",
      hostname: "mac-mini.local",
      memory: {
        active_apps_bytes: 4 * GiB,
        compressed_bytes: 0,
        compute_buffer_bytes: 1 * GiB,
        free_headroom_bytes: 10 * GiB,
        kv_cache_bytes: 1 * GiB,
        memory_pressure: "normal",
        model_weights_bytes: 5 * GiB,
        os_wired_bytes: 3 * GiB,
        recommended_working_set_bytes: 18 * GiB,
        swap_io_mb_s: 0,
        swap_total_bytes: 0,
        swap_used_bytes: 0,
        system_ram_available_bytes: 10 * GiB,
        system_ram_total_bytes: 24 * GiB,
        system_ram_used_bytes: 14 * GiB,
        total_bytes: 24 * GiB,
        used_bytes: 14 * GiB,
      },
      os_label: "macOS",
      platform: "darwin",
      power: {
        ane_w: null,
        cpu_w: null,
        gpu_w: null,
        limit_w: null,
        package_w: 15,
      },
      thermal: {
        cpu_speed_limit_pct: 100,
        fan_max_rpm: null,
        fan_pct: null,
        fan_rpm: null,
        gpu_temp_c: 48,
        soc_temp_c: 46,
        state: "nominal",
        throttling: false,
      },
    },
    history: [null as never],
    inference,
    observed_at: "2026-12-17T00:00:00Z",
    sample_interval_ms: 1000,
  };
}

describe("System Monitor & Network Activity [null] resilience and double-click locks (#1767 / #1768)", () => {
  afterEach(() => {
    cleanup();
    browserRecords(true);
  });

  it("renders MagpieCockpit, IncidentTimelineStrip, InferenceLedgerPanel, and SiliconInspectorPanel safely with [null] arrays", () => {
    const inference = makeInference({
      loaded_models: [null as never],
      requests: [null as never],
      slots: [null as never],
    });
    const snapshot = makeSnapshot(inference);

    render(<IncidentTimelineStrip defaultExpanded events={[null as never]} />);
    expect(
      screen.getByText(/No memory evictions, throttles, stalls, or fallbacks/i),
    ).toBeInTheDocument();
    cleanup();

    render(<InferenceLedgerPanel inference={inference} />);
    expect(
      screen.getByText(/Concurrency Slots & Request Ledger/i),
    ).toBeInTheDocument();
    cleanup();

    render(
      <SiliconInspectorPanel
        hardware={snapshot.hardware}
        inference={inference}
        verbose
      />,
    );
    expect(screen.getByText(/Apple M6/i)).toBeInTheDocument();
    cleanup();

    render(<MagpieCockpit snapshot={snapshot} />);
    expect(document.querySelector('[data-cockpit="magpie"]')).not.toBeNull();
  });

  it("filters [null] events in network-activity helpers and locks Allow Once, Clear Records, and Air-Gap toggle to 1x", async () => {
    browserRecords(true);
    const now = Date.now();
    const validEvent = {
      at: now - 500,
      boundary: "internet" as const,
      estimated: false,
      id: "ev-1",
      kind: "query" as const,
      received: 200,
      sent: 100,
      source: "search" as const,
      state: "complete" as const,
      target: "search.example.com",
    };

    expect(totals([null as never, validEvent])).toEqual({
      down: 200,
      estimate: false,
      up: 100,
    });
    expect(
      activityWindow([null as never, validEvent], now, {}, false, false)
        .filtered,
    ).toHaveLength(1);

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on("GET", "/v0/local/network-activity", () => ({
      confirm: true,
      events: [null, validEvent],
      pending: [
        null,
        {
          at: now,
          boundary: "internet",
          estimated: false,
          id: "pending-1",
          kind: "query",
          received: 0,
          sent: 64,
          source: "search",
          state: "pending",
          target: "api.search.example",
        },
      ],
    }));

    const controlResolvers: Array<() => void> = [];
    const controlSpy = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          controlResolvers.push(() => resolve({ ok: true }));
        }),
    );
    runtime.server.on("POST", "/v0/local/network-activity", controlSpy);

    let resolveAirgap!: (val: unknown) => void;
    const airgapToggleSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAirgap = () => resolve();
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider
            initialState={{
              available: true,
              enabled: false,
              setEnabled: airgapToggleSpy,
            }}
          >
            <MemoryRouter>
              <NetworkActivityPanel
                client={runtime.client}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Valid event is preserved (not dropped to 0) and pending approval renders alongside [null].
    const allowBtn = await screen.findByRole("button", { name: "Allow once" });
    expect(screen.getByText(/Request details · 1/i)).toBeInTheDocument();
    expect(
      screen.getAllByText("search.example.com").length,
    ).toBeGreaterThanOrEqual(1);

    fireEvent.click(allowBtn);
    fireEvent.click(allowBtn);
    await waitFor(() => expect(controlSpy).toHaveBeenCalledTimes(1));
    controlResolvers.shift()?.();
    await waitFor(() => expect(allowBtn).not.toBeDisabled());

    const clearBtn = screen.getByRole("button", { name: "Clear records" });
    fireEvent.click(clearBtn);
    fireEvent.click(clearBtn);
    await waitFor(() => expect(controlSpy).toHaveBeenCalledTimes(2));
    controlResolvers.shift()?.();

    const airgapBtn = screen.getByTestId("network-airgap-toggle");
    fireEvent.click(airgapBtn);
    fireEvent.click(airgapBtn);
    await waitFor(() => expect(airgapToggleSpy).toHaveBeenCalledTimes(1));
    resolveAirgap(undefined);
  });

  it("locks AirgapSyncController setEnabled against same-frame duplicate PUT /v0/local/airgap", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolvePut!: (value: Record<string, unknown>) => void;
    const putSpy = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolvePut = resolve;
        }),
    );
    runtime.server.on("GET", "/v0/local/airgap", () => ({
      blocked_count: 0,
      enabled: false,
      enforcement: { node_services: "ok", teamhub: "ok" },
    }));
    runtime.server.on("PUT", "/v0/local/airgap", putSpy);

    let capturedSetEnabled:
      | ((enabled: boolean, source?: string) => Promise<void>)
      | undefined;

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapSyncController
          onPatch={(patch) => {
            if (patch.setEnabled) capturedSetEnabled = patch.setEnabled;
          }}
        />
      </TeamHubRuntimeProvider>,
    );

    await waitFor(() => expect(capturedSetEnabled).toBeDefined());
    const p1 = capturedSetEnabled!(true, "network-panel");
    const p2 = capturedSetEnabled!(true, "network-panel");
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    resolvePut({
      blocked_count: 0,
      enabled: true,
      enforcement: { node_services: "ok", teamhub: "ok" },
    });
    await Promise.all([p1, p2]);
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it("normalizes Desktop IPC updates[0].sent:{toString:null} and rejects HTTP 200 HTML as not Connected (#3760 P1-6 & P2/P3 #2)", async () => {
    browserRecords(true);
    const now = Date.now();
    // Direct helper call with non-primitive sent/received must never throw.
    expect(
      totals([
        {
          at: now - 100,
          boundary: "internet",
          estimated: false,
          id: "ipc-bad-1",
          kind: "query",
          received: { toString: null } as unknown as number,
          sent: { toString: null } as unknown as number,
          source: "search",
          state: "complete",
          target: "ipc.example.com",
        },
      ]),
    ).toEqual({ down: 0, estimate: false, up: 0 });

    // 1. Desktop IPC malformed updates payload renders cleanly with 0 crash.
    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        networkActivity: vi.fn(async () => ({
          daemon: [],
          updates: [
            {
              at: now - 200,
              boundary: "internet",
              estimated: false,
              id: "ipc-u1",
              kind: "query",
              received: 64,
              sent: { toString: null },
              source: "update",
              state: "complete",
              target: "updates.example.com",
            },
          ],
        })),
      },
    });
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on("GET", "/v0/local/network-activity", () => ({
      confirm: false,
      events: [],
      pending: [],
    }));

    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc1}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ available: false, enabled: false }}>
            <MemoryRouter>
              <NetworkActivityPanel
                client={runtime.client}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/Request details · 1/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("[object Object]");
    cleanup();

    // 2. HTTP 200 text/html must NOT falsely report Connected.
    defineGlobalProperty(window, "lingerDesktop", { value: undefined });
    const htmlRuntime = createTestTeamHubRuntime();
    htmlRuntime.server.on(
      "GET",
      "/v0/local/network-activity",
      () =>
        new Response("<html><body>proxy error</body></html>", {
          headers: { "content-type": "text/html" },
          status: 200,
        }),
    );

    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc2}>
        <TeamHubRuntimeProvider runtime={htmlRuntime}>
          <AirgapProvider initialState={{ available: false, enabled: false }}>
            <MemoryRouter>
              <NetworkActivityPanel
                client={htmlRuntime.client}
                tenantId={htmlRuntime.seed.tenant.id}
              />
            </MemoryRouter>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText(/Collection interrupted/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("Connected")).toBeNull();
  });
});
