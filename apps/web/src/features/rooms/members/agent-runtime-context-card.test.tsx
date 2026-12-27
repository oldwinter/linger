import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { PrivacyRouterClient } from "@/features/privacy-router/api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomInfoPanel } from "../task-sidebar/room-info-panel";
import { AgentRuntimeContextCard } from "./agent-runtime-context-card";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

describe("AgentRuntimeContextCard & RoomInfoPanel multi-agent context summary", () => {
  it("renders context ring, last-10-runs sparkline with failed dot, capabilities strip, and Privacy Airlock bar", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
      room_id: "room-1",
      items: [
        {
          agent_actor_id: "actor-builder",
          agent_display_name: "Builder",
          runtime_type: "pi",
          model: "Qwen3-32B",
          availability: "exact",
          context_window: 32_768,
          compaction_count: 1,
          instruction_tier: "compact",
          is_local: true,
          last_usage: {
            input: 2_000,
            cache_read: 18_000,
            cache_write: 500,
            output: 1_500,
            context_used_tokens: 22_000,
            occupancy_pct: 67.1,
            cache_hit_pct: 87.8,
            kv_degraded_reason: "kv_cache_evicted",
          },
          estimated_context_breakdown: {
            system_instructions_tokens: 900,
            memory_tokens: 600,
            skills_tokens: 300,
            mcp_tools_tokens: 500,
            history_and_inbox_tokens: 1_100,
            total_estimated_tokens: 3_400,
            method: "char_estimate_v1",
            estimated: true,
          },
        },
      ],
    }));

    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
      tenant_id: "tenant-1",
      range: "30d",
      generated_at: "2026-12-12T10:00:00Z",
      kpi: {
        total_tokens: 185_000,
        local_tokens: 185_000,
        cloud_tokens: 0,
        cache_read_tokens: 120_000,
        cache_hit_pct: 75,
        compaction_count: 2,
        total_runs: 6,
        succeeded_runs: 5,
        failed_runs: 1,
        canceled_runs: 0,
        estimated_cloud_cost_usd: 0,
        local_savings_usd: 1.42,
      },
      daily: [],
      by_agent: [],
      by_model: [],
      by_failure_code: [{ code: "timeout", count: 1 }],
      recent_runs: [
        {
          agent_actor_id: "actor-builder",
          run_id: "run-2",
          status: "failed",
          prompt_tokens: 20_000,
          output_tokens: 4_000,
          duration_ms: 8_200,
          failure_code: "timeout",
          created_at: "2026-12-12T09:50:00Z",
        },
        {
          agent_actor_id: "actor-builder",
          run_id: "run-1",
          status: "succeeded",
          prompt_tokens: 15_000,
          output_tokens: 3_000,
          duration_ms: 3_100,
          created_at: "2026-12-12T09:10:00Z",
        },
      ],
    }));

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      () => ({
        items: [
          {
            enabled: true,
            skill: {
              description: "Code review",
              name: "Review",
              skill_id: "skill-1",
            },
          },
          {
            enabled: true,
            skill: {
              description: "Test runner",
              name: "Tests",
              skill_id: "skill-2",
            },
          },
        ],
      }),
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
      () => ({
        inherit_shared_mcps: true,
        servers: [
          {
            enabled: true,
            id: "mcp-1",
            name: "Linear",
            transport: "streamable_http",
          },
        ],
        shared_servers: [
          {
            enabled: true,
            id: "mcp-shared-1",
            name: "GitHub",
            transport: "streamable_http",
          },
        ],
      }),
    );

    runtime.server.on("GET", "/v0/external-connections", () => ({
      connections: [
        {
          account_label: "work@example.com",
          id: "conn-1",
          provider: "github",
          status: "active",
        },
      ],
    }));

    const privacyClientOverride: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue({
        computer_id: "comp-mac",
        glossary: [],
        pending_decisions: [],
        policy: {
          block_categories: [],
          local_classifier_enabled: true,
          max_high_risk_before_block: 3,
          mode: "standard",
        },
        pricing_models: [],
        savings: {
          local_offload_ratio_pct: 50,
          monthKey: "2026-12",
          month_cloud_spent_usd: 1,
          month_saved_usd: 1.5,
          per_task: [],
          referenceModelId: "claude-sonnet-4-6",
          total_cloud_calls: 2,
          total_escalated_calls: 0,
          total_local_calls: 4,
          total_saved_tokens: 100_000,
          updated_at: "2026-12-12T10:00:00Z",
        },
        session_audit: {
          allowed_count: 8,
          blocked_count: 1,
          entity_counts: {},
          last_activity: "2026-12-12T10:00:00Z",
          pseudonymized_count: 3,
          session_id: "sess-1",
          total_masked: 5,
          total_rehydrated: 5,
          total_requests: 12,
        },
      }),
      purgeSessionVault: vi.fn(),
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
    };

    const registration = {
      actor: {
        created_at: "2026-12-01T00:00:00Z",
        display_name: "Builder",
        id: "actor-builder",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      configuration_revision: 1,
      created_by: {
        display_name: "Alice",
        id: "actor-human",
        kind: "human",
      },
      instructions: "",
      runtime: {
        placement: {
          computer_id: "comp-mac",
          runtime_type: "pi",
          type: "local",
        },
      },
      skill_bindings: [],
    } as unknown as TeamHubTenantAgent;

    render(
      <QueryClientProvider client={createQueryClient()}>
        <AgentRuntimeContextCard
          actorId="actor-builder"
          client={runtime.client}
          privacyClientOverride={privacyClientOverride}
          registration={registration}
          roomId="room-1"
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    const card = await screen.findByTestId("agent-runtime-context-card");
    expect(await screen.findByText("22K / 32.8K tokens")).toBeVisible();
    expect(card).toHaveTextContent("67%");
    expect(card).toHaveTextContent("KV degraded");

    // Collapsible Estimated Context Sources bar opens cleanly with dotted variant.
    const estimatedToggle = screen.getByTestId(
      "estimated-context-sources-toggle",
    );
    expect(screen.getByTestId("estimated-context-badge")).toHaveTextContent(
      "Estimated",
    );
    fireEvent.click(estimatedToggle);
    const estimatedPanel = screen.getByTestId(
      "estimated-context-sources-panel",
    );
    expect(
      estimatedPanel.querySelector('[data-bar-variant="dotted"]'),
    ).not.toBeNull();
    expect(estimatedPanel).toHaveTextContent("MCP Tools");

    const sparkline = await screen.findByTestId("agent-recent-runs-sparkline");
    expect(
      sparkline.querySelectorAll('[data-testid="agent-recent-run-bar"]'),
    ).toHaveLength(2);
    expect(
      sparkline.querySelectorAll('[data-testid="agent-recent-run-failed-dot"]'),
    ).toHaveLength(1);

    const caps = screen.getByTestId("agent-mounted-capabilities");
    expect(caps).toHaveTextContent("Skills (2)");
    expect(caps).toHaveTextContent("MCP Servers (2)");
    expect(caps).toHaveTextContent("Connected Apps (1)");
    expect(caps).toHaveTextContent("Memory");

    const airlock = await screen.findByTestId("agent-privacy-airlock-bar");
    expect(airlock).toHaveTextContent("12 requests");
    expect(airlock).toHaveTextContent("Allowed");
    expect(airlock).toHaveTextContent("Masked");
    expect(airlock).toHaveTextContent("Blocked");

    // Collapses cleanly on click.
    fireEvent.click(screen.getByTestId("agent-runtime-context-toggle"));
    expect(screen.queryByTestId("agent-recent-runs-sparkline")).toBeNull();
  });

  it("renders multi-agent Room Context Summary in RoomInfoPanel", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
      room_id: "room-group-1",
      items: [
        {
          agent_actor_id: "agent-a",
          agent_display_name: "Architect",
          runtime_type: "claude",
          model: "claude-sonnet-4-6",
          availability: "exact",
          context_window: 200_000,
          compaction_count: 0,
          instruction_tier: "full",
          is_local: false,
          last_usage: {
            input: 10_000,
            cache_read: 70_000,
            cache_write: 2_000,
            output: 4_000,
            context_used_tokens: 86_000,
            occupancy_pct: 43,
            cache_hit_pct: 85.4,
          },
        },
        {
          agent_actor_id: "agent-b",
          agent_display_name: "Builder",
          runtime_type: "pi",
          model: "Qwen3-32B",
          availability: "exact",
          context_window: 32_768,
          compaction_count: 1,
          instruction_tier: "compact",
          is_local: true,
          last_usage: {
            input: 4_000,
            cache_read: 22_000,
            cache_write: 500,
            output: 1_500,
            context_used_tokens: 28_000,
            occupancy_pct: 85.4,
            cache_hit_pct: 83,
          },
        },
      ],
    }));

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomInfoPanel
            documents={[]}
            members={[
              {
                display_name: "Alice",
                id: "human-1",
                kind: "human",
                tenant_id: "tenant-1",
              },
              {
                display_name: "Architect",
                id: "agent-a",
                kind: "agent",
                tenant_id: "tenant-1",
              },
              {
                display_name: "Builder",
                id: "agent-b",
                kind: "agent",
                tenant_id: "tenant-1",
              },
            ]}
            roomId="room-group-1"
            roomName="Architecture Sync"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const summary = await screen.findByTestId("room-context-summary");
    expect(summary).toHaveTextContent("Room Context Summary");
    expect(screen.getByTestId("room-context-agent-agent-a")).toHaveTextContent(
      "43%",
    );
    expect(screen.getByTestId("room-context-agent-agent-a")).toHaveTextContent(
      "claude-sonnet-4-6",
    );
    expect(screen.getByTestId("room-context-agent-agent-b")).toHaveTextContent(
      "85%",
    );
    expect(screen.getByTestId("room-context-agent-agent-b")).toHaveTextContent(
      "Qwen3-32B",
    );
  });

  it("renders cleanly when /context-telemetry and sibling slices return Go null arrays (#1330)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
        room_id: "room-direct-codex",
        items: null,
      }))
      .on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
        tenant_id: "tenant-1",
        range: "30d",
        generated_at: "2026-12-12T10:00:00Z",
        kpi: {
          total_tokens: 0,
          local_tokens: 0,
          cloud_tokens: 0,
          cache_read_tokens: 0,
          cache_hit_pct: 0,
          compaction_count: 0,
          total_runs: 0,
          succeeded_runs: 0,
          failed_runs: 0,
          canceled_runs: 0,
          estimated_cloud_cost_usd: 0,
          local_savings_usd: 0,
        },
        daily: null,
        by_agent: null,
        by_model: null,
        by_failure_code: null,
        recent_runs: null,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
        () => ({ items: null }),
      )
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers", () => ({
        inherit_shared_mcps: true,
        servers: null,
        shared_servers: null,
      }))
      .on("GET", "/v0/external-connections", () => ({ connections: null }));

    render(
      <QueryClientProvider client={createQueryClient()}>
        <AgentRuntimeContextCard
          actorId="actor-codex"
          client={runtime.client}
          roomId="room-direct-codex"
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    const card = await screen.findByTestId("agent-runtime-context-card");
    expect(card).toBeVisible();
    const caps = screen.getByTestId("agent-mounted-capabilities");
    expect(caps).toHaveTextContent("Skills (0)");
    expect(caps).toHaveTextContent("MCP Servers (0)");
    expect(caps).toHaveTextContent("Connected Apps (0)");
  });

  it("normalizes null and non-finite recent_runs entries without throwing or emitting NaN SVG attributes (#2570)", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
          room_id: "room-malformed-runs",
          items: [],
        }))
        .on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
          tenant_id: "tenant-1",
          range: "30d",
          generated_at: "2026-12-12T10:00:00Z",
          kpi: null,
          daily: [],
          by_agent: [],
          by_model: [],
          by_failure_code: [],
          recent_runs: [
            null,
            "bad-entry",
            {
              run_id: null,
              agent_actor_id: null,
              status: null,
              prompt_tokens: Number.NaN,
              output_tokens: null,
              duration_ms: -5,
              created_at: null,
            },
            {
              run_id: "run-dup",
              agent_actor_id: "actor-builder",
              status: "failed",
              prompt_tokens: 10_000,
              output_tokens: 2_000,
              duration_ms: 1_200,
              created_at: "2026-12-12T09:50:00Z",
            },
            {
              run_id: "run-dup",
              agent_actor_id: "actor-builder",
              status: "succeeded",
              prompt_tokens: Number.POSITIVE_INFINITY,
              output_tokens: 4_000,
              duration_ms: Number.NaN,
              created_at: "2026-12-12T09:40:00Z",
            },
          ],
        }))
        .on(
          "GET",
          "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
          () => ({ items: [] }),
        )
        .on(
          "GET",
          "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers",
          () => ({
            inherit_shared_mcps: false,
            servers: [],
            shared_servers: [],
          }),
        )
        .on("GET", "/v0/external-connections", () => ({ connections: [] }));

      render(
        <QueryClientProvider client={createQueryClient()}>
          <AgentRuntimeContextCard
            actorId="actor-builder"
            client={runtime.client}
            roomId="room-malformed-runs"
            tenantId="tenant-1"
          />
        </QueryClientProvider>,
      );

      const sparkline = await screen.findByTestId(
        "agent-recent-runs-sparkline",
      );
      const bars = sparkline.querySelectorAll(
        '[data-testid="agent-recent-run-bar"]',
      );
      expect(bars).toHaveLength(3);
      expect(
        sparkline.querySelectorAll(
          '[data-testid="agent-recent-run-failed-dot"]',
        ),
      ).toHaveLength(1);

      for (const el of sparkline.querySelectorAll("rect, circle, line")) {
        for (const attr of [
          "x",
          "y",
          "width",
          "height",
          "cx",
          "cy",
          "x1",
          "x2",
          "y1",
          "y2",
        ]) {
          const val = el.getAttribute(attr);
          if (val !== null) {
            expect(val).not.toMatch(/NaN|Infinity/u);
            expect(Number.isFinite(Number(val))).toBe(true);
          }
        }
      }

      expect(sparkline.textContent).not.toMatch(/\b(?:NaN|null|undefined)\b/);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
