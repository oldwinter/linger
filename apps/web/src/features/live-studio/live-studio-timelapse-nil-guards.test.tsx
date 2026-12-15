import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveStudioPage } from "./live-studio-page";
import { normalizeLiveStudioTimelapse } from "./queries";
import { readTimelapseThemePalette } from "./timelapse-palette";
import { renderTimelapseFrame } from "./timelapse-renderer";
import type {
  LiveStudioSnapshotResponse,
  LiveStudioTimelapseEvent,
  LiveStudioTimelapseResponse,
} from "./types";

function renderStudio(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tenantId = runtime.seed.tenant.id;
  const view = render(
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
  return { queryClient, runtime, tenantId, view };
}

function makeSnapshot(): LiveStudioSnapshotResponse {
  return {
    agents: [
      {
        actor_id: "actor-working",
        avatar_key: "figure:band_04:698470",
        compacting: false,
        display_name: "Panther",
        error_streak: 0,
        role: "Implementer",
        room_id: "room-main",
        state: "working",
        updated_at: "2026-12-05T10:01:00Z",
      },
    ],
    generated_at: "2026-12-05T10:06:00Z",
    handoff_edges: [],
    studio_lighting: "day",
  };
}

function makeValidTimelapse(): LiveStudioTimelapseResponse {
  return {
    events: [
      {
        actor_id: "actor-working",
        avatar_key: "figure:band_04:698470",
        display_name: "Panther",
        event_kind: "done",
        id: "tl-1",
        label: "Finished nightly checks",
        occurred_at: "2026-12-05T02:10:00Z",
        redacted_label: "Completed overnight verification",
      },
    ],
    redacted: true,
    summary: {
      active_duration_sec: 4_200,
      completed_work_items: 1,
      look_around_sweeps: 0,
      merged_prs: 0,
      quota_waits: 0,
    },
    window_end: "2026-12-05T08:00:00Z",
    window_start: "2026-12-05T00:00:00Z",
  };
}

describe("Live Studio timelapse null-element resilience (#1402)", () => {
  it("handles timelapse.events containing [null] and [null, validEvent] without crashing page or renderer", async () => {
    const valid = makeValidTimelapse();
    const nullOnly = normalizeLiveStudioTimelapse({
      events: [null as unknown as LiveStudioTimelapseEvent],
      summary: valid.summary,
    });
    expect(nullOnly.events).toEqual([]);

    const mixed = normalizeLiveStudioTimelapse({
      events: [null as unknown as LiveStudioTimelapseEvent, valid.events[0]!],
      summary: valid.summary,
    });
    expect(mixed.events).toHaveLength(1);

    const ctxStub = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "measureText") return () => ({ width: 24 });
          if (
            prop === "createLinearGradient" ||
            prop === "createRadialGradient"
          ) {
            return () => ({ addColorStop: () => {} });
          }
          return () => {};
        },
        set() {
          return true;
        },
      },
    ) as unknown as CanvasRenderingContext2D;
    expect(() =>
      renderTimelapseFrame(ctxStub, {
        aspectRatio: "16:9",
        data: {
          ...valid,
          events: [
            null as unknown as LiveStudioTimelapseEvent,
            valid.events[0]!,
          ],
        },
        height: 540,
        labels: {
          activeWindow: "1h 10m",
          brandMark: "LingerX",
          dawnTitle: "Dawn",
          idleReplayNote: "",
          metrics: [],
          redactedBadge: "Redacted",
          titleNight: "Overnight",
        },
        palette: readTimelapseThemePalette(),
        progress: 0.4,
        redact: true,
        width: 960,
      }),
    ).not.toThrow();

    const runtimeNullOnly = createTestTeamHubRuntime();
    runtimeNullOnly.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => makeSnapshot())
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
        events: [null],
        summary: valid.summary,
      }));
    const firstView = renderStudio(runtimeNullOnly);
    expect(await screen.findByTestId("live-studio-page")).toBeVisible();
    expect(await screen.findByTestId("timelapse-empty-state")).toBeVisible();
    expect(
      screen.queryByTestId("morning-timelapse-banner"),
    ).not.toBeInTheDocument();
    firstView.view.unmount();

    const runtimeMixed = createTestTeamHubRuntime();
    runtimeMixed.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => makeSnapshot())
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
        events: [null, ...valid.events],
        summary: valid.summary,
      }));
    renderStudio(runtimeMixed);
    expect(await screen.findByTestId("morning-timelapse-banner")).toBeVisible();
    expect(await screen.findByTestId("timelapse-canvas")).toBeVisible();
  });
});
