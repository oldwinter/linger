import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  DeveloperModeProvider,
  useDeveloperMode,
} from "@/features/developer-mode/developer-mode-context";
import { resetDeveloperModeStoreForTest } from "@/features/developer-mode/developer-mode-store";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { MessageActivitiesPanelTab } from "./message-activities-panel-tab";

describe("MessageActivitiesPanelTab", () => {
  it("loads the complete exact Message log", async () => {
    const runtime = createTestTeamHubRuntime();
    const getMessageActivities = vi.fn<TestRouteHandler>(() => ({
      has_native_turn: true,
      provider_kind: "codex",
      records: [
        {
          category: "tool_call",
          native_record: {
            payload: {
              arguments: { room_id: "room-1" },
              call_id: "call-1",
              name: "get_room",
              type: "function_call",
            },
            type: "response_item",
          },
          native_type: "response_item.function_call",
          ordinal: 1,
          redacted_fields: [],
          tool_call_id: "call-1",
          tool_name: "get_room",
          turn_id: "turn-1",
        },
        {
          category: "tool_result",
          native_record: {
            payload: {
              call_id: "call-1",
              output: { content: [{ text: "Room loaded", type: "text" }] },
              type: "function_call_output",
            },
            type: "response_item",
          },
          native_type: "response_item.function_call_output",
          ordinal: 2,
          redacted_fields: [],
          tool_call_id: "call-1",
          tool_name: "get_room",
          turn_id: "turn-1",
        },
      ],
      status: "available",
      truncated: false,
    }));
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages/{messageId}/activities",
      getMessageActivities,
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MessageActivitiesPanelTab
              hidden={false}
              message={message()}
              roomId="room-1"
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect((await screen.findAllByText("Get room"))[0]).toBeVisible();
    expect(
      screen.queryByText("Tool result · get_room"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Input")).not.toBeInTheDocument();
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
    expect(screen.queryByText("Open message")).not.toBeInTheDocument();
    expect(screen.queryByText("2 records")).not.toBeInTheDocument();
    expect(getMessageActivities).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { messageId: "message-1", roomId: "room-1" },
      }),
    );
  });

  it("stops polling once the Message log is unavailable", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const runtime = createTestTeamHubRuntime();
    const getMessageActivities = vi.fn<TestRouteHandler>(() => ({
      has_native_turn: false,
      provider_kind: "codex",
      reason: "The linked Agent Runtime run is no longer available",
      records: [],
      status: "unavailable",
      truncated: false,
    }));
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages/{messageId}/activities",
      getMessageActivities,
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MessageActivitiesPanelTab
              hidden={false}
              message={message()}
              roomId="room-1"
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByText("Message activity log unavailable")).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(getMessageActivities).toHaveBeenCalledTimes(1);
  });

  it("incrementally refreshes the exact Message log while visible", async () => {
    const runtime = createTestTeamHubRuntime();
    const firstRecord = {
      category: "message" as const,
      native_record: {
        payload: { content: "Initial request", role: "user" },
      },
      native_type: "response_item.message",
      ordinal: 1,
      redacted_fields: [],
      role: "user" as const,
      turn_id: "turn-1",
    };
    const incrementalRecord = {
      category: "reasoning" as const,
      native_record: {
        payload: { text: "Checking the latest output" },
        type: "event_msg",
      },
      native_type: "event_msg.agent_reasoning",
      ordinal: 2,
      redacted_fields: [],
      turn_id: "turn-1",
    };
    const response = (
      records:
        | (typeof firstRecord)[]
        | Array<typeof firstRecord | typeof incrementalRecord>,
    ) => ({
      has_native_turn: true,
      provider_kind: "codex",
      records,
      status: "available" as const,
      truncated: false,
    });
    const getMessageActivities = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(response([firstRecord]))
      .mockReturnValue(response([firstRecord, incrementalRecord]));
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages/{messageId}/activities",
      getMessageActivities,
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MessageActivitiesPanelTab
              hidden={false}
              message={message()}
              roomId="room-1"
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Initial request")).toBeVisible();
    await screen.findByText("Checking the latest output");
    expect(screen.getByText("Checking the latest output")).toBeVisible();
    expect(getMessageActivities.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("renders Turn Telemetry Header with usage bar, sparkline, tool durations, and inline compaction milestone", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/messages/{messageId}/activities",
      () => ({
        has_native_turn: true,
        provider_kind: "codex",
        records: [
          {
            category: "usage",
            native_record: {
              type: "event_msg",
              payload: {
                type: "token_count",
                info: {
                  model_context_window: 200_000,
                  last_token_usage: {
                    input_tokens: 10_000,
                    cached_input_tokens: 8_000,
                    output_tokens: 400,
                  },
                },
              },
            },
            native_type: "event_msg.token_count",
            ordinal: 0,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:00.000Z",
          },
          {
            category: "tool_call",
            native_record: {
              type: "response_item",
              payload: {
                call_id: "call-read",
                name: "read_file",
                arguments: JSON.stringify({ path: "README.md" }),
                type: "function_call",
              },
            },
            native_type: "response_item.function_call",
            ordinal: 1,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:00.200Z",
            tool_call_id: "call-read",
            tool_name: "read_file",
          },
          {
            category: "tool_result",
            native_record: {
              type: "response_item",
              payload: {
                call_id: "call-read",
                output: "hello",
                type: "function_call_output",
              },
            },
            native_type: "response_item.function_call_output",
            ordinal: 2,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:00.350Z",
            tool_call_id: "call-read",
            tool_name: "read_file",
          },
          {
            category: "usage",
            native_record: {
              type: "event_msg",
              payload: {
                type: "token_count",
                info: {
                  model_context_window: 200_000,
                  last_token_usage: {
                    input_tokens: 24_000,
                    cached_input_tokens: 18_000,
                    output_tokens: 600,
                  },
                },
              },
            },
            native_type: "event_msg.token_count",
            ordinal: 3,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:01.200Z",
          },
          {
            category: "compaction",
            native_record: {
              type: "compacted",
              tokens_before: 142_000,
              tokens_after: 28_000,
            },
            native_type: "compacted",
            ordinal: 4,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:01.500Z",
          },
          {
            category: "tool_call",
            native_record: {
              type: "response_item",
              payload: {
                call_id: "call-bash",
                name: "exec_command",
                arguments: JSON.stringify({ cmd: "go test ./..." }),
                type: "function_call",
              },
            },
            native_type: "response_item.function_call",
            ordinal: 5,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:01.600Z",
            tool_call_id: "call-bash",
            tool_name: "exec_command",
          },
          {
            category: "tool_result",
            native_record: {
              type: "response_item",
              payload: {
                call_id: "call-bash",
                output: "ok",
                type: "function_call_output",
              },
            },
            native_type: "response_item.function_call_output",
            ordinal: 6,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:03.400Z",
            tool_call_id: "call-bash",
            tool_name: "exec_command",
          },
          {
            category: "usage",
            native_record: {
              type: "event_msg",
              payload: {
                type: "token_count",
                info: {
                  model_context_window: 200_000,
                  last_token_usage: {
                    input_tokens: 30_000,
                    cached_input_tokens: 22_000,
                    output_tokens: 1_000,
                  },
                },
              },
            },
            native_type: "event_msg.token_count",
            ordinal: 7,
            redacted_fields: [],
            timestamp: "2026-12-12T10:00:03.600Z",
          },
        ],
        status: "available",
        truncated: false,
      }),
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MessageActivitiesPanelTab
              hidden={false}
              message={message()}
              roomId="room-1"
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const header = await screen.findByTestId("turn-telemetry-header");
    expect(header).toHaveTextContent("66K tok");
    expect(header).toHaveTextContent("Cache 75%");
    expect(header).toHaveTextContent("3.6s");
    expect(header).toHaveTextContent("2 tools");
    expect(header).toHaveTextContent("1 compaction");
    expect(
      screen.getByRole("img", { name: "Context usage growth across 3 steps" }),
    ).toBeVisible();
    expect(
      screen.getByTestId("activity-compaction-milestone"),
    ).toHaveTextContent("Compacted context · 142K → 28K");
    const chips = screen.getAllByTestId("turn-tool-duration-chip");
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveTextContent("150ms");
    expect(chips[1]).toHaveTextContent("1.8s");
  });

  it("never binds an unrelated active Run B while Message A activities are pending, and adopts authoritative run_id once resolved (P1-4)", async () => {
    window.localStorage.setItem(
      "linger.developerMode.v1",
      JSON.stringify({ version: 1, enabled: true }),
    );
    resetDeveloperModeStoreForTest();

    let resolveActivities: ((value: unknown) => void) | undefined;
    const activitiesPromise = new Promise((resolve) => {
      resolveActivities = resolve;
    });

    const getApi = vi.fn(
      async (
        path: string,
        opts?: { params?: { path?: { runId?: string } } },
      ) => {
        if (path.includes("/messages/{messageId}/activities")) {
          return { data: await activitiesPromise };
        }
        if (path.includes("runtime-presentation-events")) {
          return {
            data: {
              has_more: false,
              items: [],
              published_through_ordinal: "0",
              runIdSeen: opts?.params?.path?.runId,
            },
          };
        }
        return { data: { items: [] } };
      },
    );

    const mockClient = {
      api: { GET: getApi },
      listRoomRuntimePresentationRuns: vi.fn(async () => ({
        items: [
          {
            id: "run-active-B",
            run_id: "run-active-B",
            room_id: "room-1",
            status: "active",
            created_at: "2026-12-21T09:00:00Z",
          },
        ],
      })),
    };

    const captured: {
      current: { runId?: string; messageId?: string } | null;
    } = { current: null };
    function TargetObserver() {
      const dev = useDeveloperMode();
      captured.current = dev.selectedTrace;
      return null;
    }

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider
          runtime={{ client: mockClient } as unknown as never}
        >
          <MemoryRouter>
            <DeveloperModeProvider>
              <TargetObserver />
              <MessageActivitiesPanelTab
                hidden={false}
                message={message()}
                roomId="room-1"
                tenantId="tenant-1"
              />
            </DeveloperModeProvider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Wait for linkedRuns (with active Run B) to settle while activities is STILL pending.
    await waitFor(() => {
      expect(mockClient.listRoomRuntimePresentationRuns).toHaveBeenCalled();
    });

    // Must NOT fetch presentation events for unrelated active Run B.
    expect(
      getApi.mock.calls.some(([p]) =>
        String(p).includes("runtime-presentation-events"),
      ),
    ).toBe(false);

    // Clicking "Trace" while activities is pending must NOT attach run-active-B.
    fireEvent.click(screen.getByRole("button", { name: /Inspect trace/i }));
    await waitFor(() => {
      expect(captured.current?.messageId).toBe("message-1");
    });
    expect(captured.current?.runId).toBeUndefined();

    // Now resolve Message A's authoritative run_id = "run-A".
    resolveActivities?.({
      has_native_turn: true,
      provider_kind: "codex",
      run_id: "run-A",
      records: [],
      status: "available",
      truncated: false,
    });

    await waitFor(() => {
      expect(
        getApi.mock.calls.some(
          ([p, opts]) =>
            String(p).includes("runtime-presentation-events") &&
            opts?.params?.path?.runId === "run-A",
        ),
      ).toBe(true);
    });
    expect(
      getApi.mock.calls.some(
        ([p, opts]) =>
          String(p).includes("runtime-presentation-events") &&
          opts?.params?.path?.runId === "run-active-B",
      ),
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /Inspect trace/i }));
    await waitFor(() => {
      expect(captured.current?.runId).toBe("run-A");
    });

    window.localStorage.clear();
    resetDeveloperModeStoreForTest();
  });
});

function message(): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Codex",
      id: "agent-1",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: "2026-09-11T00:00:00Z",
    id: "message-1",
    message_kind: "conversation",
    raw_message: "Done",
    room_id: "room-1",
    segments: [{ content: "Done", type: "text" }],
    tenant_id: "tenant-1",
  };
}
