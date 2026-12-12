import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveStudioPage } from "./live-studio-page";

describe("Live Studio context arcs and overnight tokens", () => {
  it("renders 2px desk context-occupancy arcs for working/compacting agents and overnight Tokens processed", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [
        {
          activity_label: "Refactoring parser",
          actor_id: "actor-working-high",
          compacting: false,
          context_occupancy_pct: 88,
          context_window: 128_000,
          display_name: "Builder",
          error_streak: 0,
          role: "Engineer",
          state: "working",
        },
        {
          activity_label: "Compacting history",
          actor_id: "actor-compacting",
          compacting: true,
          context_occupancy_pct: 72,
          context_window: 200_000,
          display_name: "Architect",
          error_streak: 0,
          role: "Designer",
          state: "idle",
        },
        {
          actor_id: "actor-idle-calm",
          compacting: false,
          context_occupancy_pct: 50,
          display_name: "Reviewer",
          error_streak: 0,
          state: "idle",
        },
      ],
      generated_at: "2026-12-12T08:00:00Z",
      handoff_edges: [],
      lighting: "day",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
      events: [
        {
          actor_id: "actor-working-high",
          display_name: "Builder",
          event_kind: "done",
          id: "evt-1",
          label: "Shipped PR #840",
          occurred_at: "2026-12-12T05:00:00Z",
          redacted_label: "Completed overnight task",
        },
      ],
      redacted: true,
      summary: {
        active_duration_sec: 5_400,
        completed_work_items: 3,
        local_savings_usd: 2.4,
        look_around_sweeps: 2,
        merged_prs: 1,
        quota_waits: 0,
        tokens_processed: 412_000,
      },
      window_end: "2026-12-12T06:30:00Z",
      window_start: "2026-12-11T23:00:00Z",
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tenantId = runtime.seed.tenant.id;
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/studio`]}>
            <Routes>
              <Route element={<LiveStudioPage />} path="/t/:tenantId/studio" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const highArc = await screen.findByTestId(
      "studio-desk-context-arc-actor-working-high",
    );
    expect(highArc).toHaveAttribute("data-occupancy-pct", "88");
    expect(
      screen.getByTestId("studio-desk-context-pct-actor-working-high"),
    ).toHaveTextContent("88%");

    const compactingArc = screen.getByTestId(
      "studio-desk-context-arc-actor-compacting",
    );
    expect(compactingArc).toHaveAttribute("data-occupancy-pct", "72");

    expect(
      screen.queryByTestId("studio-desk-context-arc-actor-idle-calm"),
    ).toBeNull();

    expect(
      await screen.findByTestId("timelapse-tokens-processed"),
    ).toHaveTextContent("412K");
    expect(screen.getByTestId("timelapse-local-savings")).toHaveTextContent(
      "$2.40",
    );
    expect(screen.getByTestId("timelapse-metrics-bar")).toHaveTextContent(
      "412K tokens processed",
    );
  });
});
