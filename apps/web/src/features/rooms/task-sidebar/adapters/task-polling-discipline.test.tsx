import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pinnedWidgetsQueryKey } from "@/features/pinned-widgets/pinned-widgets-api";
import TearOffCard from "@/features/pinned-widgets/tear-off-card";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { TaskConversationDialog } from "./task-conversation-dialog";

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: hidden ? "hidden" : "visible",
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("TaskConversationDialog SSE polling suppression & TearOffCard background discipline (C-29)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentHidden(false);
  });

  afterEach(() => {
    setDocumentHidden(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("sends 0 polling requests in TaskConversationDialog / useTaskActivities while SSE runStatuses stream is live", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const activeRun: TeamHubRunStatus = {
      agent: { display_name: "Codex", id: "agent-codex", kind: "agent" },
      created_at: "2026-12-21T09:00:00Z",
      id: "status-live-1",
      replied: false,
      revision: 1,
      room_id: "room-work",
      run_id: "run-live-1",
      status: "active",
      updated_at: "2026-12-21T09:00:00Z",
    };

    const counts = {
      activities: 0,
      conversation: 0,
      execution: 0,
      messages: 0,
      nativeHistory: 0,
      workItem: 0,
    };

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => {
        counts.workItem += 1;
        return {
          assignees: [],
          created_at: "2026-12-21T09:00:00Z",
          created_by: {
            display_name: "Alice",
            id: "actor-1",
            kind: "human",
            tenant_id: "tenant-a",
          },
          description: "Run verification",
          explicit_access_grants: [],
          id: "task-live",
          kind: "task",
          number: 7,
          priority: "medium",
          referenced_actors: [],
          state: "in_progress",
          tenant_id: "tenant-a",
          title: "Live task",
          updated_at: "2026-12-21T09:00:00Z",
          updated_by: {
            display_name: "Alice",
            id: "actor-1",
            kind: "human",
            tenant_id: "tenant-a",
          },
          version: 1,
          work_room_id: "room-work",
        };
      })
      .on("GET", "/v0/tasks/{taskId}/execution", () => {
        counts.execution += 1;
        return {
          control_revision: 0,
          control_settled_revision: 0,
          desired_control: "run",
          execution_revision: 1,
          execution_updated_at: "2026-12-21T09:00:00Z",
          generation: 1,
          run_spec: {
            attempt_policy: {
              max_retries: 0,
              policy_version: 1,
              retry_on_agent_failure: false,
              retry_on_timeout: false,
              timeout_seconds: 60,
            },
            result_agent_actor_id: "agent-codex",
            schema_version: 1,
          },
          status: "running",
          task_id: "task-live",
        };
      })
      .on("GET", "/v0/tasks/{taskId}/conversation", () => {
        counts.conversation += 1;
        return { cards: [], inputs: [] };
      })
      .on("GET", "/v0/rooms/{roomId}/messages", () => {
        counts.messages += 1;
        return { items: [], page: { has_more: false } };
      })
      .on("GET", "/v0/rooms/{roomId}/runs/{runId}/activities", () => {
        counts.nativeHistory += 1;
        return {
          has_native_turn: true,
          provider_kind: "codex",
          records: [
            {
              category: "message",
              native_record: { payload: { text: "Working on task" } },
              native_type: "response_item.message",
              ordinal: 0,
              redacted_fields: [],
              role: "assistant",
            },
          ],
          status: "available",
          truncated: false,
        };
      });

    vi.spyOn(runtime.client.workItems, "listActivities").mockImplementation(
      async () => {
        counts.activities += 1;
        return {
          active_items: [activeRun],
          history_items: [],
          work_room_id: "room-work",
        };
      },
    );

    let streamCallbacks:
      | {
          onCollection: (items: TeamHubRunStatus[]) => void;
          onError?: (error: Error) => void;
        }
      | undefined;
    vi.spyOn(runtime.runStatuses, "subscribe").mockImplementation((opts) => {
      streamCallbacks = opts;
      return vi.fn();
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TaskConversationDialog
              onClose={vi.fn()}
              originRoomId="room-origin"
              taskId="task-live"
              tenantId="tenant-a"
              title="Live task"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Flush initial queries and wait for runStatuses.subscribe to attach.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(streamCallbacks).toBeDefined();

    // Deliver initial SSE snapshot -> marks stream connected and settles the 100ms recovery refresh.
    await act(async () => {
      streamCallbacks!.onCollection([activeRun]);
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(screen.getByText("Working on task")).toBeVisible();

    const connectedBaseline = { ...counts };

    // Advance 12 full seconds while SSE stream stays live: 0 polling requests across all 6 queries!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(counts).toEqual(connectedBaseline);

    // When SSE disconnects, fallback polling resumes automatically.
    act(() => {
      streamCallbacks!.onError?.(new Error("disconnected"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(counts.workItem).toBeGreaterThan(connectedBaseline.workItem);
    expect(counts.execution).toBeGreaterThan(connectedBaseline.execution);
    expect(counts.conversation).toBeGreaterThan(connectedBaseline.conversation);
    expect(counts.nativeHistory).toBeGreaterThan(
      connectedBaseline.nativeHistory,
    );

    view.unmount();
    queryClient.clear();
  });

  it("uses refetchIntervalInBackground: false for inline TearOffCard and true for torn-off popout TearOffCard", async () => {
    const setupTearOff = () => {
      const runtime = createTestTeamHubRuntime();
      const tenantId = runtime.seed.tenant.id;
      let listFetches = 0;
      const card = {
        created_at: "2026-12-21T00:00:00Z",
        desktop_pinned: false,
        html_fragment: "<div></div>",
        id: "pw-1",
        owner_actor_id: "a",
        size_preset: "wide" as const,
        source_message_id: "m",
        source_room_id: "r",
        summary_json: {
          briefing: { days: 7, room_ids: ["r"], seconds: 180 },
        },
        tenant_id: tenantId,
        title: "Commute",
        updated_at: "2026-12-21T00:00:00Z",
      };
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => {
          listFetches += 1;
          return {
            desktop_pinned_count: 0,
            items: [card],
            max_desktop_pinned: 3,
            max_widgets: 20,
          };
        })
        .on(
          "POST",
          "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/briefing",
          () => ({ outline: ["Ready"], outline_id: "o1" }),
        );
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      return {
        getListFetches: () => listFetches,
        queryClient,
        runtime,
        tenantId,
      };
    };

    // 1. Inline card (main document)
    const inlineFixture = setupTearOff();
    const inlineView = render(
      <QueryClientProvider client={inlineFixture.queryClient}>
        <TeamHubRuntimeProvider runtime={inlineFixture.runtime}>
          <TearOffCard
            rooms={[]}
            source={{ tenantId: inlineFixture.tenantId, widgetId: "pw-1" }}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const inlineQuery = inlineFixture.queryClient
      .getQueryCache()
      .findAll({ queryKey: pinnedWidgetsQueryKey(inlineFixture.tenantId) })[0];
    expect(inlineQuery?.observers[0]?.options.refetchIntervalInBackground).toBe(
      false,
    );

    // Hide main tab -> inline card pauses polling completely.
    setDocumentHidden(true);
    const fetchesBeforeHide = inlineFixture.getListFetches();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(inlineFixture.getListFetches()).toBe(fetchesBeforeHide);
    inlineView.unmount();
    inlineFixture.queryClient.clear();

    // 2. Popout / PiP card rendered into a separate popup document
    const popoutFixture = setupTearOff();
    const popupDoc = document.implementation.createHTMLDocument("Popout");
    Object.defineProperty(popupDoc, "hidden", {
      configurable: true,
      value: false,
    });
    const popoutView = render(
      <QueryClientProvider client={popoutFixture.queryClient}>
        <TeamHubRuntimeProvider runtime={popoutFixture.runtime}>
          {createPortal(
            <TearOffCard
              rooms={[]}
              source={{ tenantId: popoutFixture.tenantId, widgetId: "pw-1" }}
            />,
            popupDoc.body,
          )}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const popoutQuery = popoutFixture.queryClient
      .getQueryCache()
      .findAll({ queryKey: pinnedWidgetsQueryKey(popoutFixture.tenantId) })[0];
    expect(popoutQuery?.observers[0]?.options.refetchIntervalInBackground).toBe(
      true,
    );

    // Main tab is still hidden, but popout document is visible -> continues polling.
    const popoutFetchesBefore = popoutFixture.getListFetches();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_500);
    });
    expect(popoutFixture.getListFetches()).toBeGreaterThan(popoutFetchesBefore);

    popoutView.unmount();
    popoutFixture.queryClient.clear();
  });
});
