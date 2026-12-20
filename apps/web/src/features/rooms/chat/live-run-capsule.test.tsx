import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ContextType } from "react";
import { describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

import { AgentStreamingStatusDock } from "./agent-streaming-status-dock";
import { LiveRunDetailsPanel } from "./live-run-capsule";

function makeRun(overrides: Partial<TeamHubRunStatus> = {}): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "agent-codex", kind: "agent" },
    created_at: new Date(Date.now() - 42_000).toISOString(),
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-live",
    run_id: "run-1",
    status: "active",
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makePlanEvent(): TeamHubRuntimePresentationEventRecord {
  return {
    event: {
      steps: [
        { content: "Inspect codebase", status: "completed" },
        { content: "Implement steer bar", status: "in_progress" },
        { content: "Run verification", status: "pending" },
      ],
      type: "plan.updated",
    },
    event_ordinal: "1",
    segment_id: "seg-1",
  };
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

describe("LiveRunDetailsPanel and unified AgentStreamingStatusDock", () => {
  it("keeps active work in one status row and expands plan and steer details in place", async () => {
    const runtime = createTestTeamHubRuntime();
    const run = makeRun();
    const planEvent = makePlanEvent();
    const onViewActivity = vi.fn();
    const onSendSteer = vi.fn().mockResolvedValue(undefined);

    renderWithQuery(
      <AgentStreamingStatusDock
        liveRunControls={{
          client: runtime.client,
          onSendSteer,
          roomId: "room-live",
          roomKind: "room",
          tenantId: "tenant-northstar",
        }}
        onViewActivity={onViewActivity}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{ [run.id]: [planEvent] }}
      />,
    );

    expect(screen.getAllByTestId("agent-streaming-status-dock")).toHaveLength(
      1,
    );
    expect(screen.queryByTestId("live-run-details-panel")).toBeNull();
    expect(screen.getByText("1/3")).toBeVisible();
    expect(screen.getByRole("button", { name: "Activity" })).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Expand live run details" }),
    );

    expect(await screen.findByTestId("live-run-details-panel")).toBeVisible();
    expect(screen.getByRole("list", { name: "Run plan" })).toBeVisible();
    expect(screen.getByText("Inspect codebase")).toBeVisible();
    expect(screen.getByText("Implement steer bar")).toBeVisible();
    expect(screen.getByText("Run verification")).toBeVisible();

    const input = screen.getByRole("textbox", {
      name: "Steer or follow up with Codex",
    });
    fireEvent.change(input, { target: { value: "Focus on tests first" } });
    fireEvent.click(screen.getByRole("button", { name: "Steer" }));

    expect(await screen.findByText("Follow-up sent to Codex.")).toBeVisible();
    expect(onSendSteer).toHaveBeenCalledWith({
      body: "@Codex Focus on tests first",
      deliveryMode: "steer",
      files: [],
      mentions: [
        {
          display_name: "Codex",
          id: "agent-codex",
          kind: "agent",
          tenant_id: "tenant-northstar",
        },
      ],
    });
    expect(input).toHaveValue("");

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(onViewActivity).toHaveBeenCalledWith(run.id, run.agent, run.run_id);

    fireEvent.click(
      screen.getByRole("button", { name: "Collapse live run details" }),
    );
    expect(screen.queryByTestId("live-run-details-panel")).toBeNull();
  });

  it("sends direct-room follow-ups without prepending an @mention and reports steer errors", async () => {
    const runtime = createTestTeamHubRuntime();
    const run = makeRun({
      agent: { display_name: "Reviewer", id: "agent-rev", kind: "agent" },
      id: "run-status-2",
      run_id: "run-2",
    });
    const onSendSteer = vi
      .fn()
      .mockRejectedValueOnce(new Error("Room offline"))
      .mockResolvedValueOnce(undefined);

    renderWithQuery(
      <LiveRunDetailsPanel
        client={runtime.client}
        onSendSteer={onSendSteer}
        roomId="room-dm"
        roomKind="direct"
        run={run}
        streamedEvents={[
          {
            event: {
              activity_id: "act-1",
              kind: "search",
              title: "Searching docs",
              type: "activity.started",
            },
            event_ordinal: "1",
            segment_id: "seg-r",
          },
        ]}
        tenantId="tenant-northstar"
      />,
    );

    expect(screen.getByText("Searching docs")).toBeVisible();
    const input = screen.getByRole("textbox", {
      name: "Steer or follow up with Reviewer",
    });
    fireEvent.change(input, { target: { value: "Keep it brief" } });
    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Room offline");

    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    expect(
      await screen.findByText("Follow-up sent to Reviewer."),
    ).toBeVisible();
    expect(onSendSteer).toHaveBeenLastCalledWith({
      body: "Keep it brief",
      deliveryMode: "steer",
      files: [],
      mentions: [],
    });
  });

  it("blocks Enter submit while Chinese IME keyCode === 229 is active", () => {
    const runtime = createTestTeamHubRuntime();
    const onSendSteer = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(
      <LiveRunDetailsPanel
        client={runtime.client}
        onSendSteer={onSendSteer}
        roomId="room-dm"
        roomKind="direct"
        run={makeRun()}
        tenantId="tenant-northstar"
      />,
    );

    const input = screen.getByRole("textbox", {
      name: "Steer or follow up with Codex",
    });
    fireEvent.change(input, { target: { value: "\u5148\u7ed9\u7ed3\u8bba" } });
    const prevented = !fireEvent.keyDown(input, {
      key: "Enter",
      keyCode: 229,
      which: 229,
    });
    expect(prevented).toBe(true);
    expect(onSendSteer).not.toHaveBeenCalled();
  });

  it("renders tabular elapsed timer, queue pill, 4-stage phase stepper, retry badge, and live mid-turn usage pill", async () => {
    const runtime = createTestTeamHubRuntime();
    const run = makeRun({
      created_at: new Date(Date.now() - 75_000).toISOString(),
      queue_ahead: 2,
      queued: true,
    });
    const events: TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          activity_id: "tool-1",
          kind: "read",
          title: "Reading schema",
          type: "activity.started",
        },
        event_ordinal: "1",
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
        event_ordinal: "2",
        segment_id: "seg-1",
      },
      {
        event: {
          request_count: 3,
          tool_count: 2,
          tool_error_count: 0,
          tool_total_ms: 640,
          type: "usage.updated",
          kv_degraded_reason: "kv_cache_evicted",
          last_usage: {
            cache_read: 18_000,
            cache_write: 500,
            input: 2_500,
            output: 1_000,
          },
          cumulative_usage: {
            cache_read: 40_000,
            cache_write: 1_000,
            input: 5_000,
            output: 2_000,
          },
        },
        event_ordinal: "3",
        segment_id: "seg-1",
      },
    ];

    renderWithQuery(
      <AgentStreamingStatusDock
        liveRunControls={{
          client: runtime.client,
          onSendSteer: vi.fn(),
          roomId: "room-live",
          roomKind: "direct",
          tenantId: "tenant-northstar",
        }}
        runStatuses={[run]}
        runtimePresentationEventsByRunStatusId={{ [run.id]: events }}
      />,
    );

    expect(screen.getByTestId("dock-elapsed-timer")).toHaveTextContent(
      /1m 1[4-9]s/u,
    );
    expect(screen.getByTestId("dock-queue-pill")).toHaveTextContent("Local #2");

    fireEvent.click(
      screen.getByRole("button", { name: "Expand live run details" }),
    );

    const stepper = await screen.findByTestId("live-run-phase-stepper");
    expect(stepper).toHaveAttribute("data-active-stage", "2");
    expect(stepper).not.toHaveTextContent("Local wait");
    expect(stepper).toHaveTextContent("Tools (2)");
    expect(screen.getByTestId("live-run-retry-badge")).toHaveTextContent(
      "Retrying · attempt 2, HTTP 429",
    );
    expect(screen.getByTestId("live-run-usage-pill")).toHaveTextContent(
      "22K tok · 3 steps · 2 tools",
    );
  });

  it("renders a 3-stage phase stepper without queue pills for cloud/proxy runs and shows Local wait only when genuinely waiting", async () => {
    const runtime = createTestTeamHubRuntime();
    const cloudRun = makeRun({
      id: "run-cloud",
      queued: false,
      queue_ahead: 0,
      created_at: new Date(Date.now() - 8_000).toISOString(),
    });
    const events: TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          status: "thinking",
          title: "Planning response",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg-cloud-1",
      },
    ];

    const mounted = renderWithQuery(
      <AgentStreamingStatusDock
        liveRunControls={{
          client: runtime.client,
          onSendSteer: vi.fn(),
          roomId: "room-cloud",
          roomKind: "direct",
          tenantId: "tenant-northstar",
        }}
        runStatuses={[cloudRun]}
        runtimePresentationEventsByRunStatusId={{ [cloudRun.id]: events }}
      />,
    );

    expect(screen.queryByTestId("dock-queue-pill")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Expand live run details" }),
    );

    const cloudStepper = await screen.findByTestId("live-run-phase-stepper");
    expect(cloudStepper).toHaveAttribute("data-active-stage", "1");
    expect(cloudStepper).not.toHaveTextContent("Local wait");
    expect(cloudStepper).not.toHaveTextContent("Queued");
    expect(cloudStepper).toHaveTextContent("Thinking");
    expect(cloudStepper).toHaveTextContent("Tools");
    expect(cloudStepper).toHaveTextContent("Writing");
    mounted.unmount();

    // Protected local Pi run genuinely waiting in local queue dynamically prepends stage 0.
    const localWaitRun = makeRun({
      id: "run-local-wait",
      queued: true,
      queue_ahead: 1,
      created_at: new Date(Date.now() - 4_000).toISOString(),
    });
    renderWithQuery(
      <AgentStreamingStatusDock
        liveRunControls={{
          client: runtime.client,
          onSendSteer: vi.fn(),
          roomId: "room-local-pi",
          roomKind: "direct",
          tenantId: "tenant-northstar",
        }}
        runStatuses={[localWaitRun]}
        runtimePresentationEventsByRunStatusId={{
          [localWaitRun.id]: [
            {
              event: {
                status: "queued",
                queue_ahead: 1,
                type: "status.changed",
              },
              event_ordinal: "1",
              segment_id: "seg-local-1",
            },
          ],
        }}
      />,
    );
    expect(screen.getByTestId("dock-queue-pill")).toHaveTextContent("Local #1");
    fireEvent.click(
      screen.getByRole("button", { name: "Expand live run details" }),
    );
    const localStepper = await screen.findByTestId("live-run-phase-stepper");
    expect(localStepper).toHaveAttribute("data-active-stage", "0");
    expect(localStepper).toHaveTextContent("Local wait");
  });

  it("de-jargons telemetry and eliminates pulse animations inside Simple Mode workspaces", async () => {
    const runtime = createTestTeamHubRuntime();
    const run = makeRun();
    const simpleMode = {
      ComposerTools: () => null,
      Invitation: () => null,
      busy: false,
      createRoom: () => undefined,
      direct: true,
      inChat: true,
      mode: "simple",
      openActions: () => undefined,
      openSearch: () => undefined,
      openSettings: () => undefined,
      pending: 0,
      rooms: [],
      simple: true,
    } as unknown as NonNullable<ContextType<typeof InterfaceContext>>;

    const { container } = renderWithQuery(
      <InterfaceContext.Provider value={simpleMode}>
        <AgentStreamingStatusDock
          liveRunControls={{
            client: runtime.client,
            onSendSteer: vi.fn(),
            roomId: "room-live",
            roomKind: "direct",
            tenantId: "tenant-northstar",
          }}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{
            [run.id]: [
              makePlanEvent(),
              {
                event: {
                  activity_id: "retry-simple",
                  content: [
                    {
                      content: JSON.stringify({ attempt: 2, http_status: 429 }),
                      format: "json",
                    },
                  ],
                  kind: "recovery",
                  title: "model_retry",
                  type: "activity.started",
                },
                event_ordinal: "2",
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
                event_ordinal: "3",
                segment_id: "seg-1",
              },
            ],
          }}
        />
      </InterfaceContext.Provider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Expand live run details" }),
    );
    expect(await screen.findByTestId("live-run-details-panel")).toBeVisible();
    expect(screen.queryByTestId("live-run-usage-pill")).toBeNull();
    expect(screen.getByTestId("live-run-calm-retry-notice")).toHaveTextContent(
      "Retrying automatically (attempt 2)",
    );
    expect(
      screen.getByRole("progressbar", { name: "Step progress" }),
    ).toHaveAttribute("aria-valuenow", "1");
    expect(
      container.querySelectorAll(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toHaveLength(0);
  });
});
