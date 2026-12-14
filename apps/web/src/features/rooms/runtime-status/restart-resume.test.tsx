import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentStreamingStatusDock,
  AgentTerminalRunNotices,
} from "@/features/rooms/chat/agent-streaming-status-dock";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";

import { RestartResumeButton } from "./restart-resume-button";
import {
  RestartResumeDetailsCallout,
  RestartResumePill,
} from "./restart-resume-pill";

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: {
      display_name: "Another Me",
      id: "actor-agent-1",
      kind: "agent",
    },
    created_at: "2026-12-14T02:00:00Z",
    id: "local-run-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "local-run-1",
    status: "active",
    updated_at: "2026-12-14T02:00:05Z",
    ...overrides,
  };
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLanguage("en");
});

describe("RestartResumePill and LiveRunDetailsPanel recovery UX", () => {
  it("renders auto-resumed pill for attempt 1, attempt 2/2, manual_resume, and omits when unset", () => {
    const { rerender } = render(<RestartResumePill run={makeRunStatus()} />);
    expect(screen.queryByTestId("restart-resume-pill")).toBeNull();

    rerender(
      <RestartResumePill
        run={makeRunStatus({
          recovery_attempt_number: 1,
          recovery_interrupted_cause: "process_interrupted",
          recovery_max_attempts: 2,
          recovery_origin: "auto_restart",
          resumed_from_run_id: "local-run-prev-001",
        })}
      />,
    );
    const firstPill = screen.getByTestId("restart-resume-pill");
    expect(firstPill).toHaveTextContent("Restarted \u00b7 Auto-resumed");
    expect(firstPill).toHaveClass("town-badge", "town-badge-info");
    expect(firstPill).toHaveAttribute(
      "title",
      "Interrupted by unexpected restart",
    );

    rerender(
      <RestartResumePill
        run={makeRunStatus({
          recovery_attempt_number: 2,
          recovery_interrupted_cause: "update_install",
          recovery_max_attempts: 2,
          recovery_origin: "auto_restart",
          status: "completed",
        })}
      />,
    );
    expect(screen.getByTestId("restart-resume-pill")).toHaveTextContent(
      "Restarted \u00b7 Auto-resumed (2/2)",
    );

    rerender(
      <RestartResumePill
        run={makeRunStatus({
          recovery_origin: "manual_resume",
        })}
      />,
    );
    const manualPill = screen.getByTestId("restart-resume-pill");
    expect(manualPill).toHaveTextContent("Resumed");
    expect(manualPill).toHaveClass("town-badge", "town-badge-neutral");
  });

  it("keeps Stop button inline in AgentStreamingStatusDock and displays structured cause & prior run inside LiveRunDetailsPanel", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
      () => ({
        has_more: false,
        items: [],
        published_through_ordinal: "1",
      }),
    );
    const cancelRoomRun = vi.fn().mockResolvedValue({
      agent_actor_id: "actor-agent-1",
      message_ids: ["msg-1"],
      run_id: "local-run-recovered-2",
      status: "cancel_requested" as const,
    });
    const run = makeRunStatus({
      id: "local-run-recovered-2",
      recovery_attempt_number: 2,
      recovery_interrupted_cause: "update_install",
      recovery_max_attempts: 2,
      recovery_origin: "auto_restart",
      resumed_from_run_id: "local-run-interrupted-998877",
      run_id: "local-run-recovered-2",
    });

    const queryClient = createQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AgentStreamingStatusDock
          cancelRoomRun={cancelRoomRun}
          liveRunControls={{
            client: runtime.client,
            onSendSteer: vi.fn(),
            roomId: "room-1",
            tenantId: "tenant-northstar",
          }}
          runStatuses={[run]}
          scopeKey={["teamhub", "tenant-northstar", "room-1"]}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("restart-resume-pill")).toHaveTextContent(
      "Restarted \u00b7 Auto-resumed (2/2)",
    );

    // Inline Stop remains immediately clickable.
    const stopButton = screen.getByRole("button", {
      name: "Stop Another Me's task",
    });
    fireEvent.click(stopButton);
    await waitFor(() =>
      expect(cancelRoomRun).toHaveBeenCalledWith(
        "local-run-recovered-2",
        expect.any(String),
      ),
    );

    // Expanding LiveRunDetailsPanel surfaces cause and prior interrupted run ID.
    const expandButton = screen.getByRole("button", {
      name: "Expand live run details",
    });
    fireEvent.click(expandButton);

    const details = await screen.findByTestId("restart-resume-details");
    expect(details).toHaveTextContent("Interrupted by update");
    expect(details).toHaveTextContent("Continuing from run 998877");
    expect(details).toHaveAttribute(
      "data-resumed-from-run-id",
      "local-run-interrupted-998877",
    );
    queryClient.clear();
  });

  it("maps every structured interruption cause cleanly inside RestartResumeDetailsCallout", () => {
    const cases = [
      ["process_interrupted", "Interrupted by unexpected restart"],
      ["update_install", "Interrupted by update"],
      ["host_restart", "Interrupted by host disconnect"],
      ["manual_quit", "Paused when LingerX quit"],
    ] as const;

    for (const [cause, expected] of cases) {
      const { unmount } = render(
        <RestartResumeDetailsCallout
          run={makeRunStatus({
            recovery_interrupted_cause: cause,
            recovery_origin: "auto_restart",
            resumed_from_run_id: "run-origin-1",
          })}
        />,
      );
      expect(screen.getByTestId("restart-resume-details")).toHaveTextContent(
        expected,
      );
      unmount();
    }
  });
});

describe("AgentTerminalRunNotices and RestartResumeButton", () => {
  it("renders manual_quit, stale, disabled, and cap_exhausted / fast_crash copy and button labels", () => {
    const scenarios = [
      {
        buttonLabel: "Resume",
        expectedText: "Another Me: Paused on quit",
        reason: "manual_quit",
      },
      {
        buttonLabel: "Resume",
        expectedText: "Another Me: Interrupted by restart",
        reason: "stale",
      },
      {
        buttonLabel: "Resume",
        expectedText: "Another Me: Interrupted by restart",
        reason: "disabled",
      },
      {
        buttonLabel: "Resume anyway",
        expectedText:
          "Another Me: Auto-resume paused after repeated interruption",
        reason: "attempt_cap_reached",
      },
      {
        buttonLabel: "Resume anyway",
        expectedText:
          "Another Me: Auto-resume paused after repeated interruption",
        reason: "fast_crash",
      },
    ] as const;

    for (const scenario of scenarios) {
      const queryClient = createQueryClient();
      const { unmount } = render(
        <QueryClientProvider client={queryClient}>
          <AgentTerminalRunNotices
            resumeRoomRun={vi.fn()}
            runStatuses={[
              makeRunStatus({
                failure: { code: "interrupted" },
                finished_at: "2026-12-14T02:01:00Z",
                recovery_suppression_reason: scenario.reason,
                resume_available: true,
                status: "aborted",
              }),
            ]}
            scopeKey={["teamhub", "tenant-northstar", "room-1"]}
          />
        </QueryClientProvider>,
      );

      expect(screen.getByText(scenario.expectedText)).toBeVisible();
      const button = screen.getByTestId("restart-resume-button");
      expect(button).toHaveTextContent(scenario.buttonLabel);
      unmount();
      queryClient.clear();
    }
  });

  it("keeps resume_available interrupted notices visible even after a newer agent runtime update", () => {
    const queryClient = createQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTerminalRunNotices
          agentRuntimeUpdatedAtByActorId={{
            "actor-agent-1": "2026-12-14T03:30:00Z",
          }}
          resumeRoomRun={vi.fn()}
          runStatuses={[
            makeRunStatus({
              failure: { code: "interrupted" },
              finished_at: "2026-12-14T02:01:00Z",
              recovery_suppression_reason: "manual_quit",
              resume_available: true,
              status: "aborted",
              updated_at: "2026-12-14T02:01:00Z",
            }),
          ]}
          scopeKey={["teamhub", "tenant-northstar", "room-1"]}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Another Me: Paused on quit")).toBeVisible();
    expect(screen.getByTestId("restart-resume-button")).toHaveTextContent(
      "Resume",
    );
    queryClient.clear();
  });

  it("still surfaces resumable interrupted notices when pre-crash presentation events lack a terminal event", () => {
    const queryClient = createQueryClient();
    const run = makeRunStatus({
      failure: { code: "interrupted" },
      finished_at: "2026-12-14T02:01:00Z",
      id: "local-run-crashed-mid-think",
      recovery_suppression_reason: "manual_quit",
      resume_available: true,
      run_id: "local-run-crashed-mid-think",
      status: "aborted",
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AgentTerminalRunNotices
          resumeRoomRun={vi.fn()}
          runStatuses={[run]}
          runtimePresentationEventsByRunStatusId={{
            [run.id]: [
              {
                event: {
                  status: "thinking",
                  title: "Checking workspace state",
                  type: "status.changed",
                },
                event_ordinal: "1",
                segment_id: "seg-1",
              },
            ],
          }}
          scopeKey={["teamhub", "tenant-northstar", "room-1"]}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Another Me: Paused on quit")).toBeVisible();
    expect(screen.getByTestId("restart-resume-button")).toHaveTextContent(
      "Resume",
    );
    queryClient.clear();
  });

  it("guards against double-click, reuses request_id across retry after failure, and settles cleanly on success", async () => {
    vi.stubGlobal("crypto", {});
    const { client, server } = createTestTeamHubRuntime();
    let releaseSecondCall: (() => void) | undefined;
    const resumeHandler = vi
      .fn<TestRouteHandler>()
      .mockImplementationOnce(() => {
        throw new Error("temporary network outage");
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseSecondCall = () =>
              resolve({
                agent_actor_id: "actor-agent-1",
                recovery_origin: "manual_resume",
                resumed_run_id: "local-run-new-2",
                source_run_id: "local-run-1",
                status: "resumed",
              });
          }),
      );
    server.on("POST", "/v1/rooms/{roomId}/runs/{runId}/resume", resumeHandler);

    const queryClient = createQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <RestartResumeButton
          controlKey="actor-agent-1"
          name="Another Me"
          resume={(requestId) =>
            teamHubData(
              client.api.POST("/v1/rooms/{roomId}/runs/{runId}/resume", {
                body: { request_id: requestId },
                params: { path: { roomId: "room-1", runId: "local-run-1" } },
              }),
            )
          }
          runId="local-run-1"
          scopeKey={["teamhub", "tenant-northstar", "room-1"]}
          suppressionReason="manual_quit"
        />
      </QueryClientProvider>,
    );

    const button = screen.getByRole("button", {
      name: "Resume Another Me's interrupted run",
    });
    fireEvent.click(button);

    const alert = await screen.findByTestId("restart-resume-error");
    expect(alert).toHaveTextContent("Resume failed. Try again.");
    expect(resumeHandler).toHaveBeenCalledTimes(1);
    const firstRequestId = (
      resumeHandler.mock.calls[0]![0].body as { request_id: string }
    ).request_id;
    expect(firstRequestId).toBeTruthy();

    // Retry and rapid double-click: only one in-flight call, exact same request_id.
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(button).toHaveTextContent("Resuming\u2026");
    fireEvent.click(button);
    expect(resumeHandler).toHaveBeenCalledTimes(2);
    expect(resumeHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: { request_id: firstRequestId },
        params: { roomId: "room-1", runId: "local-run-1" },
      }),
    );

    releaseSecondCall?.();
    const outcome = await screen.findByTestId("restart-resume-outcome");
    expect(outcome).toHaveTextContent("Resumed");
    expect(screen.queryByTestId("restart-resume-button")).toBeNull();
    expect(screen.queryByTestId("restart-resume-error")).toBeNull();
    queryClient.clear();
  });

  it("renders localized zh-CN copy for auto-resumed pills, causes, and manual resume buttons", async () => {
    await setLanguage("zh-CN");
    const queryClient = createQueryClient();

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <div>
          <RestartResumePill
            run={makeRunStatus({
              recovery_attempt_number: 1,
              recovery_origin: "auto_restart",
            })}
          />
          <RestartResumeDetailsCallout
            run={makeRunStatus({
              recovery_attempt_number: 2,
              recovery_interrupted_cause: "update_install",
              recovery_max_attempts: 2,
              recovery_origin: "auto_restart",
              resumed_from_run_id: "run-prev-42",
            })}
          />
          <AgentTerminalRunNotices
            resumeRoomRun={vi.fn()}
            runStatuses={[
              makeRunStatus({
                failure: { code: "interrupted" },
                finished_at: "2026-12-14T02:01:00Z",
                id: "local-run-quit",
                recovery_suppression_reason: "manual_quit",
                resume_available: true,
                run_id: "local-run-quit",
                status: "aborted",
              }),
              makeRunStatus({
                agent: {
                  display_name: "Scout",
                  id: "actor-agent-2",
                  kind: "agent",
                },
                failure: { code: "interrupted" },
                finished_at: "2026-12-14T02:02:00Z",
                id: "local-run-cap",
                recovery_suppression_reason: "attempt_cap_reached",
                resume_available: true,
                run_id: "local-run-cap",
                status: "aborted",
              }),
            ]}
            scopeKey={["teamhub", "tenant-northstar", "room-1"]}
          />
        </div>
      </QueryClientProvider>,
    );

    const pills = screen.getAllByTestId("restart-resume-pill");
    expect(pills[0]).toHaveTextContent(zhCN.restartResume.autoResumedPill);
    expect(pills[1]).toHaveTextContent(
      zhCN.restartResume.autoResumedPillAttempt
        .replace("{attempt}", "2")
        .replace("{max}", "2"),
    );

    const details = screen.getByTestId("restart-resume-details");
    expect(details).toHaveTextContent(zhCN.restartResume.causeUpdateInstall);
    expect(details).toHaveTextContent(
      zhCN.restartResume.priorRunReference.replace("{runId}", "run-prev-42"),
    );

    const buttons = within(container).getAllByTestId("restart-resume-button");
    expect(buttons[0]).toHaveTextContent(zhCN.restartResume.resumeAction);
    expect(buttons[1]).toHaveTextContent(zhCN.restartResume.resumeAnywayAction);
    expect(container).toHaveTextContent(zhCN.restartResume.noticePausedOnQuit);
    expect(container).toHaveTextContent(zhCN.restartResume.noticeCapExhausted);
    queryClient.clear();
  });

  it("sanitizes non-numeric recovery_max_attempts and invalid attempt counts without leaking NaN (#1242)", () => {
    const { rerender } = render(
      <RestartResumePill
        run={makeRunStatus({
          recovery_attempt_number: 3,
          recovery_max_attempts: "not_a_number" as unknown as number,
          recovery_origin: "auto_restart",
        })}
      />,
    );
    const pill = screen.getByTestId("restart-resume-pill");
    expect(pill).toHaveTextContent("Restarted \u00b7 Auto-resumed (3/3)");
    expect(pill.textContent).not.toContain("NaN");

    rerender(
      <RestartResumePill
        run={makeRunStatus({
          recovery_attempt_number: "bad" as unknown as number,
          recovery_max_attempts: -1,
          recovery_origin: "auto_restart",
        })}
      />,
    );
    expect(screen.getByTestId("restart-resume-pill")).toHaveTextContent(
      "Restarted \u00b7 Auto-resumed",
    );
  });
});
