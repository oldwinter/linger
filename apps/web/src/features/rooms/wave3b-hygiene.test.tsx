import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useActionHomeController } from "@/features/action-home/action-home-queries";
import { useComputerConnectionStatus } from "@/features/local-computer/computer-connection-status";
import { LivePanelCard } from "@/features/pinned-widgets/live-panel-card";
import { LiveRunDetailsPanel } from "@/features/rooms/chat/live-run-capsule";
import { formatRelativeActivityTitle } from "@/features/rooms/relative-activity-time";
import { roomRunStatusesQueryKey } from "@/features/rooms/room-queries";
import {
  dayHeading,
  formatClock,
  formatHour,
  formatWhen,
  weekdayName,
} from "@/features/rooms/task-sidebar/routine-cadence";
import RoutineRunsDrawerContent from "@/features/routines/routine-runs-drawer-content";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoutine,
  TeamHubRoutineRun,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("Wave 3B P2 hygiene regressions (C-45)", () => {
  beforeEach(() => {
    setDocumentHidden(false);
  });

  afterEach(() => {
    setDocumentHidden(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("caches Intl.DateTimeFormat instances across repeated calls in relative-activity-time, routine-cadence, and LivePanelCard", () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    let dtfConstructCount = 0;
    const SpyDateTimeFormat = function (
      this: unknown,
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) {
      dtfConstructCount += 1;
      return new OriginalDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat;
    Object.setPrototypeOf(SpyDateTimeFormat, OriginalDateTimeFormat);
    SpyDateTimeFormat.supportedLocalesOf =
      OriginalDateTimeFormat.supportedLocalesOf.bind(OriginalDateTimeFormat);
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(SpyDateTimeFormat);

    // Warm each formatter once with a unique locale tag to avoid prior-test cache hits.
    const locale = "en-GB";
    const nowMs = Date.parse("2026-12-21T12:00:00Z");
    formatRelativeActivityTitle("2026-12-21T11:30:00Z", locale, nowMs);
    formatRelativeActivityTitle("2025-11-10T11:30:00Z", locale, nowMs);
    dayHeading(new Date("2026-12-25T09:00:00Z"), new Date(nowMs));
    formatWhen("2026-12-25T09:30:00Z");
    formatHour(9);
    formatClock(9, 15);
    weekdayName("monday", "short");
    weekdayName("monday", "long");

    const countAfterWarm = dtfConstructCount;

    // 20 repeated calls each should hit the cache (0 new Intl.DateTimeFormat allocations).
    for (let i = 0; i < 20; i += 1) {
      formatRelativeActivityTitle("2026-12-21T11:45:00Z", locale, nowMs);
      formatRelativeActivityTitle("2025-11-12T11:45:00Z", locale, nowMs);
      dayHeading(new Date("2026-12-26T09:00:00Z"), new Date(nowMs));
      formatWhen("2026-12-26T10:30:00Z");
      formatHour(10);
      formatClock(10, 45);
      weekdayName("tuesday", "short");
      weekdayName("wednesday", "long");
    }
    expect(dtfConstructCount).toBe(countAfterWarm);

    // LivePanelCard freshness formatter reuses its cached instance across rerenders.
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    const widget = {
      created_at: "2026-12-21T00:00:00Z",
      desktop_pinned: false,
      html_fragment: "<div></div>",
      id: "lp-cache-1",
      last_refreshed_at: "2026-12-21T10:00:00Z",
      owner_actor_id: "actor-1",
      panel_spec: { blocks: [], template_kind: "custom" as const, version: 1 },
      size_preset: "medium" as const,
      source_message_id: "m-1",
      source_room_id: "r-1",
      summary_json: {},
      tenant_id: runtime.seed.tenant.id,
      title: "Cache Check",
      updated_at: "2026-12-21T10:00:00Z",
    };

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LivePanelCard tenantId={runtime.seed.tenant.id} widget={widget} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const afterFirstPanelRender = dtfConstructCount;
    for (let i = 0; i < 5; i += 1) {
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LivePanelCard
              tenantId={runtime.seed.tenant.id}
              widget={{
                ...widget,
                last_refreshed_at: `2026-12-21T10:0${i + 1}:00Z`,
              }}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
    }
    expect(dtfConstructCount).toBe(afterFirstPanelRender);
    view.unmount();
    queryClient.clear();
  });

  it("suppresses LiveRunDetailsPanel 2s polling while SSE stream is live and enforces refetchIntervalInBackground: false", async () => {
    vi.useFakeTimers();
    const runtime = createTestTeamHubRuntime();
    let eventFetches = 0;
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
      () => {
        eventFetches += 1;
        return { has_more: false, items: [], published_through_ordinal: "1" };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const run: TeamHubRunStatus = {
      agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
      created_at: "2026-12-21T10:00:00Z",
      id: "rs-live",
      replied: false,
      revision: 1,
      room_id: "room-1",
      run_id: "run-1",
      status: "active",
      updated_at: "2026-12-21T10:00:00Z",
    };

    // Simulate active SSE publisher for the Room.
    queryClient.setQueryData(roomRunStatusesQueryKey("tenant-a", "room-1"), {
      items: [run],
      livePublishers: 1,
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <LiveRunDetailsPanel
          client={runtime.client}
          onSendSteer={vi.fn()}
          roomId="room-1"
          run={run}
          tenantId="tenant-a"
        />
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const baseline = eventFetches;

    // 10s elapsed while SSE is live -> 0 redundant polling fetches.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(eventFetches).toBe(baseline);

    const query = queryClient.getQueryCache().findAll({
      predicate: (q) => q.queryKey.includes("rs-live"),
    })[0];
    expect(query?.observers[0]?.options.refetchIntervalInBackground).toBe(
      false,
    );

    view.unmount();
    queryClient.clear();
  });

  it("pauses RoutineRunsDrawerContent convergence polling and useComputerConnectionStatus ticks when document.hidden is true", async () => {
    vi.useFakeTimers();

    // 1. Computer connection status pauses interval while hidden and catches up on visible.
    function StatusProbe({ status }: { status: "online" | "offline" }) {
      return (
        <span data-testid="conn-status">
          {useComputerConnectionStatus("comp-1", status)}
        </span>
      );
    }

    const statusView = render(<StatusProbe status="online" />);
    statusView.rerender(<StatusProbe status="offline" />);
    expect(screen.getByTestId("conn-status")).toHaveTextContent("reconnecting");

    act(() => {
      setDocumentHidden(true);
    });
    act(() => {
      vi.advanceTimersByTime(16_000);
    });
    // Still reconnecting while hidden because the 1s timer paused.
    expect(screen.getByTestId("conn-status")).toHaveTextContent("reconnecting");

    act(() => {
      setDocumentHidden(false);
    });
    // Immediately settles on becoming visible.
    expect(screen.getByTestId("conn-status")).toHaveTextContent("offline");
    statusView.unmount();

    // 2. RoutineRunsDrawerContent pauses convergence polling while hidden.
    const runtime = createTestTeamHubRuntime();
    let runListFetches = 0;
    const runningRun: TeamHubRoutineRun = {
      created_at: "2026-12-21T09:00:00Z",
      id: "run-active-bg",
      room_id: "room-1",
      routine_id: "rt-bg",
      started_at: "2026-12-21T09:00:00Z",
      status: "running",
      tenant_id: "tenant-a",
      trigger_kind: "manual",
      updated_at: "2026-12-21T09:00:00Z",
    };
    const routine: TeamHubRoutine = {
      cadence: { hour: 9, kind: "daily", minute: 0, timezone: "UTC" },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: "actor-1",
      enabled: true,
      id: "rt-bg",
      instruction: "Check health",
      name: "Health Check",
      revision: 1,
      room_id: "room-1",
      updated_at: "2026-12-10T00:00:00Z",
    };
    runtime.server.on("GET", "/v0/routines/{routineId}/runs", () => {
      runListFetches += 1;
      return { items: [runningRun], page: { has_more: false } };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const drawerView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoutineRunsDrawerContent
              client={runtime.client}
              onClose={vi.fn()}
              routine={routine}
              tenantId="tenant-a"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(runListFetches).toBe(1);

    // Hide tab -> advance 20s -> 0 background fetches.
    act(() => {
      setDocumentHidden(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(runListFetches).toBe(1);

    // Unhide tab -> immediate catch-up invalidation fires.
    await act(async () => {
      setDocumentHidden(false);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(runListFetches).toBeGreaterThanOrEqual(2);

    drawerView.unmount();
    queryClient.clear();
  });

  it("narrows ActionHome muteSimilar invalidations without touching room or work-item caches", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
        generated_at: "2026-12-21T10:00:00Z",
        items: [
          {
            can_mute: true,
            category: "code_health",
            context_label: "Another Me",
            created_at: "2026-12-21T09:05:00Z",
            fact: "Organize three scattered notes into one summary",
            id: "look_around:sug_1",
            look_around: {
              agent_actor_id: "actor_agent_1",
              agent_display_name: "Another Me",
              category: "code_health",
              suggestion_id: "sug_1",
            },
            mute_key: "look_around.code_health",
            mute_label: "Cleanup tips",
            priority: "normal",
            source: "look_around",
            verb_kind: "organize",
          },
        ],
        muted_rules: [],
      }))
      .on("POST", "/v0/tenants/{tenantId}/action-home/mutes", () => ({
        items: [],
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    function Harness() {
      const controller = useActionHomeController({
        client: runtime.client,
        tenantId,
      });
      const first = controller.items[0];
      return first ? (
        <button
          onClick={() => void controller.muteSimilar(first)}
          type="button"
        >
          Mute item
        </button>
      ) : null;
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const button = await screen.findByRole("button", { name: "Mute item" });
    invalidateSpy.mockClear();
    fireEvent.click(button);

    await vi.waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalled();
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) =>
      JSON.stringify(arg?.queryKey),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(["teamhub", tenantId, "action-home", "feed"]),
    );
    expect(invalidatedKeys).toContain(
      JSON.stringify(["teamhub", tenantId, "action-home", "mutes"]),
    );
    expect(invalidatedKeys).not.toContain(
      JSON.stringify(["teamhub", tenantId, "rooms"]),
    );
    expect(invalidatedKeys).not.toContain(
      JSON.stringify(["teamhub", tenantId, "work-items"]),
    );

    view.unmount();
    queryClient.clear();
  });
});
