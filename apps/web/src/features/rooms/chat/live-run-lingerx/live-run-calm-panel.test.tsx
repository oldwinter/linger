import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ContextType, ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentStreamingStatusDock } from "../agent-streaming-status-dock";
import { LiveRunDetailsPanel } from "../live-run-capsule";

type InterfaceContextValue = NonNullable<ContextType<typeof InterfaceContext>>;

function makeInterfaceContext(simple: boolean): InterfaceContextValue {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    createRoom: () => undefined,
    direct: true,
    inChat: true,
    mode: simple ? "simple" : "expert",
    openActions: () => undefined,
    openSearch: () => undefined,
    openSettings: () => undefined,
    pending: 0,
    rooms: [],
    simple,
  } as unknown as InterfaceContextValue;
}

function makeRun(overrides: Partial<TeamHubRunStatus> = {}): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "agent-codex", kind: "agent" },
    created_at: new Date(Date.now() - 45_000).toISOString(),
    id: "run-calm-1",
    replied: false,
    revision: 1,
    room_id: "room-live",
    run_id: "run-1",
    status: "active",
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeRichEvents(): TeamHubRuntimePresentationEventRecord[] {
  return [
    {
      event: {
        steps: [
          { content: "Inspect repository", status: "completed" },
          { content: "Implement calm capsule", status: "in_progress" },
          { content: "Run verification", status: "pending" },
        ],
        type: "plan.updated",
      },
      event_ordinal: "1",
      segment_id: "seg-1",
    },
    {
      event: {
        activity_id: "tool-1",
        kind: "read",
        title: "Reading schema",
        type: "activity.started",
      },
      event_ordinal: "2",
      segment_id: "seg-1",
    },
    {
      event: {
        activity_id: "compact-1",
        kind: "recovery",
        title: "context_compaction",
        type: "activity.started",
      },
      event_ordinal: "3",
      segment_id: "seg-1",
    },
    {
      event: {
        activity_id: "retry-1",
        content: [
          {
            content: JSON.stringify({
              attempt: 2,
              http_status: 429,
              retry_reason: "rate_limited",
            }),
            format: "json",
          },
        ],
        kind: "recovery",
        title: "model_retry",
        type: "activity.started",
      },
      event_ordinal: "4",
      segment_id: "seg-1",
    },
    {
      event: {
        cumulative_usage: {
          cache_read: 40_000,
          cache_write: 1_000,
          input: 5_000,
          output: 2_000,
        },
        kv_degraded_reason: "kv_cache_evicted",
        last_usage: {
          cache_read: 18_000,
          cache_write: 500,
          input: 2_500,
          output: 1_000,
        },
        request_count: 3,
        tool_count: 2,
        tool_error_count: 0,
        tool_total_ms: 640,
        type: "usage.updated",
      },
      event_ordinal: "5",
      segment_id: "seg-1",
    },
  ];
}

function renderPanel(ui: ReactElement, simple: boolean) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <InterfaceContext.Provider value={makeInterfaceContext(simple)}>
        {ui}
      </InterfaceContext.Provider>
    </QueryClientProvider>,
  );
}

describe("LiveRunDetailsPanel calm Simple vs Expert stratification", () => {
  it("hides raw engine metrics in Simple Mode, shows calm progress and plain retry/tidying, and reveals details on demand without localStorage", () => {
    const runtime = createTestTeamHubRuntime();
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    try {
      const { container } = renderPanel(
        <LiveRunDetailsPanel
          client={runtime.client}
          onSendSteer={vi.fn()}
          roomId="room-live"
          roomKind="direct"
          run={makeRun()}
          streamedEvents={makeRichEvents()}
          tenantId="tenant-northstar"
        />,
        true,
      );

      // Raw jargon is hidden by default in Simple Mode.
      expect(screen.queryByTestId("live-run-usage-pill")).toBeNull();
      expect(screen.queryByTestId("live-run-retry-badge")).toBeNull();
      expect(screen.queryByTestId("live-run-compaction-badge")).toBeNull();
      expect(container.textContent).not.toContain("22K tok");
      expect(container.textContent).not.toContain("HTTP 429");
      expect(container.textContent).not.toContain("KV degraded");

      // Plain-language notices and 2px progress bar are visible.
      expect(
        screen.getByTestId("live-run-calm-retry-notice"),
      ).toHaveTextContent("Retrying automatically (attempt 2)");
      expect(
        screen.getByTestId("live-run-calm-tidying-notice"),
      ).toHaveTextContent("Tidying long conversation notes");

      const progressBar = screen.getByRole("progressbar", {
        name: "Step progress",
      });
      expect(progressBar).toHaveAttribute("aria-valuemin", "0");
      expect(progressBar).toHaveAttribute("aria-valuemax", "3");
      expect(progressBar).toHaveAttribute("aria-valuenow", "1");
      expect(screen.getByText("1 of 3 steps done")).toBeVisible();

      // Voice risk semantics: read-only disclosure omits data-voice-risk; Steer keeps "never".
      const detailsToggle = screen.getByTestId("live-run-calm-details-toggle");
      expect(detailsToggle).toHaveTextContent("Run details");
      expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
      expect(detailsToggle).not.toHaveAttribute("data-voice-risk");
      expect(detailsToggle).not.toHaveAttribute("data-voice-close");

      const steerButton = screen.getByRole("button", { name: "Steer" });
      expect(steerButton).toHaveAttribute("data-voice-risk", "never");

      // Expand technical details on demand.
      fireEvent.click(detailsToggle);
      expect(detailsToggle).toHaveTextContent("Hide details");
      expect(detailsToggle).toHaveAttribute("aria-expanded", "true");
      expect(detailsToggle).not.toHaveAttribute("data-voice-risk");
      expect(detailsToggle).toHaveAttribute("data-voice-close", "");

      const detailsRegion = screen.getByRole("region", {
        name: "Technical run metrics",
      });
      expect(detailsRegion).toHaveTextContent("22K tokens");
      expect(detailsRegion).toHaveTextContent("Context cache rebuilding");
      expect(detailsRegion).toHaveTextContent(
        "Retrying \u00b7 attempt 2, HTTP 429",
      );

      // Collapse again.
      fireEvent.click(detailsToggle);
      expect(
        screen.queryByTestId("live-run-calm-technical-details"),
      ).toBeNull();

      // Zero pulse animations anywhere in the rendered tree.
      expect(
        container.querySelectorAll(
          '[class*="animate-pulse"], [class*="animate-ping"]',
        ),
      ).toHaveLength(0);

      // Zero localStorage reads or writes.
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it("shows calm stage narratives in Simple Mode when no step plan is published yet", () => {
    const runtime = createTestTeamHubRuntime();
    renderPanel(
      <LiveRunDetailsPanel
        client={runtime.client}
        onSendSteer={vi.fn()}
        roomId="room-live"
        roomKind="direct"
        run={makeRun({ queue_ahead: 1, queued: true })}
        streamedEvents={[
          {
            event: {
              queue_ahead: 1,
              status: "queued",
              type: "status.changed",
            },
            event_ordinal: "1",
            segment_id: "seg-q",
          },
        ]}
        tenantId="tenant-northstar"
      />,
      true,
    );

    expect(screen.getByTestId("live-run-calm-narrative")).toHaveTextContent(
      "Waiting for the local model queue to clear\u2026",
    );
  });

  it("preserves full telemetry badges and upgrades progress bar with zero pulse in Expert Mode", () => {
    const runtime = createTestTeamHubRuntime();
    const { container } = renderPanel(
      <LiveRunDetailsPanel
        client={runtime.client}
        onSendSteer={vi.fn()}
        roomId="room-live"
        roomKind="direct"
        run={makeRun()}
        streamedEvents={makeRichEvents()}
        tenantId="tenant-northstar"
      />,
      false,
    );

    expect(screen.getByTestId("live-run-usage-pill")).toHaveTextContent(
      "22K tok \u00b7 3 steps \u00b7 2 tools",
    );
    expect(screen.getByTestId("live-run-retry-badge")).toHaveTextContent(
      "Retrying \u00b7 attempt 2, HTTP 429",
    );
    expect(screen.getByTestId("live-run-compaction-badge")).toHaveTextContent(
      "Compacting context",
    );
    expect(screen.queryByTestId("live-run-calm-details-toggle")).toBeNull();
    expect(
      screen.getByRole("progressbar", { name: "Step progress" }),
    ).toHaveAttribute("aria-valuenow", "1");
    expect(
      container.querySelectorAll(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toHaveLength(0);
  });

  it("eliminates pulse classes in AgentStreamingStatusDock for waiting and expanded active runs", async () => {
    const runtime = createTestTeamHubRuntime();
    const activeRun = makeRun();
    const waitingRun = makeRun({
      id: "run-waiting",
      replied: false,
      run_id: "run-waiting",
      status: "active",
      stop_reason: "waiting_for_approval",
    });

    const { container } = renderPanel(
      <AgentStreamingStatusDock
        liveRunControls={{
          client: runtime.client,
          onSendSteer: vi.fn(),
          roomId: "room-live",
          roomKind: "direct",
          tenantId: "tenant-northstar",
        }}
        runStatuses={[activeRun, waitingRun]}
        runtimePresentationEventsByRunStatusId={{
          [activeRun.id]: makeRichEvents(),
        }}
      />,
      true,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand live run details" }),
    );
    expect(await screen.findByTestId("live-run-details-panel")).toBeVisible();
    expect(
      container.querySelectorAll(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toHaveLength(0);
  });
});
