import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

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
});
