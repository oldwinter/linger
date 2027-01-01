import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { GlobalSearchResultList } from "@/features/search/global-search-sections";
import {
  readTeamHubError,
  TeamHubError,
} from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubSideChatSummary,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { WebSearchKeyForm } from "@/features/web-search/web-search-key-form";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  resetActivityPopoverDraftsForTest,
  setPendingSuggestionNoteRetry,
} from "./action-center/popover-lingerx/activity-popover-drafts";
import { AttentionPopoverView } from "./action-center/popover-lingerx/views/attention-view";
import { RoutinePopoverView } from "./action-center/popover-lingerx/views/routine-view";
import { WorkItemPopoverView } from "./action-center/popover-lingerx/views/work-item-view";
import { RoomMessageCard } from "./cards/room-message-card";
import type { DecisionMessageCard } from "./cards/room-message-card-contract";
import { RoomCreator } from "./room-creator";
import { RoomSecondaryNavigation } from "./room-secondary-navigation";
import { BtwSideCabin } from "./side-chat/btw-side-cabin";
import {
  clearBtwCabinSession,
  writeBtwCabinSession,
} from "./side-chat/btw-side-cabin-drafts";

const LEAKED_SOCKET_STACK =
  "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)";

const BTW_SCOPE = {
  accountId: "account-jenny",
  parentRoomId: "room-all",
  tenantId: "tenant-northstar",
} as const;

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function makeWorkItem(
  tenantId: string,
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  const owner = {
    display_name: "Jenny",
    id: "actor-jenny",
    kind: "human" as const,
    tenant_id: tenantId,
  };
  return {
    assignees: [],
    created_at: "2026-12-20T08:00:00Z",
    created_by: owner,
    description: "Check release readiness.",
    explicit_access_grants: [],
    id: "wi-lock-1",
    kind: "task",
    number: 17,
    origin_room_id: "room-all",
    priority: "high",
    referenced_actors: [],
    state: "open",
    tenant_id: tenantId,
    title: "Release readiness check",
    updated_at: "2026-12-20T08:00:00Z",
    updated_by: owner,
    version: 3,
    ...overrides,
  };
}

function makeRoutine(
  tenantId: string,
  roomId: string,
  overrides: Partial<TeamHubRoutine> = {},
): TeamHubRoutine {
  return {
    cadence: { hour: 9, kind: "daily", minute: 0, timezone: "UTC" },
    created_at: "2026-12-20T08:00:00Z",
    created_by_actor_id: "actor-jenny",
    enabled: true,
    id: "routine-lock-1",
    instruction: "Review alerts daily.",
    name: "Morning alert digest",
    revision: 1,
    room_id: roomId,
    updated_at: "2026-12-20T08:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  clearToasts();
  clearBtwCabinSession(BTW_SCOPE);
  resetActivityPopoverDraftsForTest();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Direct UI error consumer redaction", () => {
  it("redacts 502 socket/stack errors and native TypeError in GlobalSearchResultList", () => {
    const serverError = new TeamHubError({
      code: "SEARCH_BACKEND_UNAVAILABLE",
      message: LEAKED_SOCKET_STACK,
      status: 502,
    });
    const baseProps = {
      activeIndex: 0,
      debouncedQuery: "daemon",
      debouncedRaw: "daemon",
      enterScope: vi.fn(),
      highlightShown: false,
      hoverRow: vi.fn(),
      indicatorRef: createRef<HTMLDivElement>(),
      inputRef: createRef<HTMLInputElement>(),
      listRef: createRef<HTMLDivElement>(),
      onListLeave: vi.fn(),
      onListScroll: vi.fn(),
      onRemoveRecent: vi.fn(),
      openResult: vi.fn(async () => undefined),
      roomScoped: false,
      scope: undefined,
      sections: [],
      tab: "all" as const,
      targetContext: {
        directRoomIdByPeer: new Map<string, string>(),
        roomNames: new Map<string, string>(),
        tenantId: "tenant-northstar",
      },
    };

    const { rerender } = render(
      <GlobalSearchResultList {...baseProps} error={serverError} />,
    );
    expect(
      screen.getByText(
        "The server is temporarily unavailable. Try again shortly.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/daemon\.sock|ipc\.js|ENOENT/)).toBeNull();

    rerender(
      <GlobalSearchResultList
        {...baseProps}
        error={new TypeError("Cannot read properties of null (reading 'hits')")}
      />,
    );
    expect(screen.getByText("Search is unavailable.")).toBeVisible();
    expect(screen.queryByText(/Cannot read properties/)).toBeNull();
  });

  it("masks a direct TeamHubError with a benign message and switches en to zh-CN after readTeamHubError", async () => {
    const parsed = await readTeamHubError(
      teamHubErrorResponse(
        502,
        "SEARCH_BACKEND_UNAVAILABLE",
        "raw backend detail",
      ),
    );
    const baseProps = {
      activeIndex: 0,
      debouncedQuery: "daemon",
      debouncedRaw: "daemon",
      enterScope: vi.fn(),
      highlightShown: false,
      hoverRow: vi.fn(),
      indicatorRef: createRef<HTMLDivElement>(),
      inputRef: createRef<HTMLInputElement>(),
      listRef: createRef<HTMLDivElement>(),
      onListLeave: vi.fn(),
      onListScroll: vi.fn(),
      onRemoveRecent: vi.fn(),
      openResult: vi.fn(async () => undefined),
      roomScoped: false,
      scope: undefined,
      sections: [],
      tab: "all" as const,
      targetContext: {
        directRoomIdByPeer: new Map<string, string>(),
        roomNames: new Map<string, string>(),
        tenantId: "tenant-northstar",
      },
    };

    const { rerender } = render(
      <GlobalSearchResultList {...baseProps} error={parsed} />,
    );
    expect(
      screen.getByText(
        "The server is temporarily unavailable. Try again shortly.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("raw backend detail")).toBeNull();

    await setLanguage("zh-CN");
    rerender(<GlobalSearchResultList {...baseProps} error={parsed} />);
    expect(screen.getByText(zhCN.teamHubErrors.unavailable)).toBeVisible();
    expect(screen.queryByText("raw backend detail")).toBeNull();
  });

  it("redacts 502 socket/stack errors in WebSearchKeyForm and preserves WEB_SEARCH_KEY_REJECTED", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempt = 0;
    runtime.server.on("PUT", "/v0/web-search/backends/{backend}/key", () => {
      attempt += 1;
      if (attempt === 1) {
        return teamHubErrorResponse(
          502,
          "UPSTREAM_UNAVAILABLE",
          LEAKED_SOCKET_STACK,
        );
      }
      return teamHubErrorResponse(
        400,
        "WEB_SEARCH_KEY_REJECTED",
        "Key rejected by upstream",
      );
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WebSearchKeyForm
            backend={{
              id: "tavily",
              key_url: "https://app.tavily.com/home",
              name: "Tavily",
            }}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const input = screen.getByLabelText("Tavily API key");
    fireEvent.change(input, { target: { value: "tvly-secret-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(alert.textContent).not.toContain("daemon.sock");
    expect(alert.textContent).not.toContain("ipc.js");

    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Tavily rejected this key/,
      ),
    );
  });

  it("redacts 502 socket/stack errors in SearchKeyDecision list and save errors", async () => {
    const runtime = createTestTeamHubRuntime();
    let listAttempt = 0;
    runtime.server.on("GET", "/v0/web-search/backends", () => {
      listAttempt += 1;
      if (listAttempt === 1) {
        return teamHubErrorResponse(
          502,
          "SEARCH_BACKEND_UNAVAILABLE",
          LEAKED_SOCKET_STACK,
        );
      }
      return runtime.seed.webSearch;
    });
    runtime.server.on("PUT", "/v0/web-search/backends/{backend}/key", () =>
      teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );

    const card: DecisionMessageCard = {
      card_type: "personal_notice",
      decision_id: "dec-search-502",
      decision_owner: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "search_key",
      requester: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
      },
      search_key: {
        backend: "tavily",
        origin: "requested",
        reason: "missing",
      },
      status: "pending",
      title: "Add a Tavily API key",
      version: 1,
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomMessageCard
            card={card}
            currentActorId="actor-jenny"
            messageId="msg-card-1"
            onDecision={vi.fn(async () => undefined)}
            roomId="room-all"
            tenantId={runtime.seed.tenant.id}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(
        "The server is temporarily unavailable. Try again shortly.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/daemon\.sock|ipc\.js|ENOENT/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const keyInput = await screen.findByLabelText("Tavily API key");
    fireEvent.change(keyInput, { target: { value: "tvly-123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByText(
        "The server is temporarily unavailable. Try again shortly.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/daemon\.sock|ipc\.js|ENOENT/)).toBeNull();
  });
});

describe("Synchronous useRef double-submit locks across /btw, Action Center, sidebar, and RoomCreator", () => {
  it("deduplicates same-tick /btw send and recap double-clicks, redacts 502 errors, and unlocks for retry", async () => {
    const runtime = createTestTeamHubRuntime();
    let createCalls = 0;
    let releaseCreate!: (value: unknown) => void;
    runtime.server.on("POST", "/v0/rooms/{roomId}/side-chats", () => {
      createCalls += 1;
      return new Promise((resolve) => {
        releaseCreate = resolve;
      });
    });

    const { unmount } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <BtwSideCabin
          accountId={BTW_SCOPE.accountId}
          agentMembers={[{ displayName: "Codex", id: "actor-codex" }]}
          client={runtime.client}
          insertComposerDraft={vi.fn(() => true)}
          mainRunSteerable={null}
          onClose={vi.fn()}
          parentRoomId={BTW_SCOPE.parentRoomId}
          tenantId={BTW_SCOPE.tenantId}
        />
      </QueryClientProvider>,
    );

    const input = screen.getByTestId("btw-side-cabin-input");
    fireEvent.change(input, { target: { value: "Quick private check" } });
    const sendBtn = screen.getByTestId("btw-side-cabin-send");
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);

    await waitFor(() => expect(createCalls).toBe(1));

    // Reject with 502 DAEMON_UNAVAILABLE containing raw socket+stack -> redacted + unlocked.
    releaseCreate(
      teamHubErrorResponse(502, "DAEMON_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(alert.textContent).not.toContain("daemon.sock");
    expect(alert.textContent).not.toContain("ipc.js");

    // Retry after failure works cleanly and sends a 2nd request.
    fireEvent.click(screen.getByTestId("btw-side-cabin-send"));
    await waitFor(() => expect(createCalls).toBe(2));
    releaseCreate({
      id: "room-btw-1",
      memory_excluded: true,
      parent_room_id: BTW_SCOPE.parentRoomId,
      tenant_id: BTW_SCOPE.tenantId,
    });
    await waitFor(() =>
      expect(
        screen.getByTestId<HTMLTextAreaElement>("btw-side-cabin-input").value,
      ).toBe(""),
    );
    unmount();

    // Now test Recap & Steer double-submit lock + 502 redaction + unlock on error.
    writeBtwCabinSession(BTW_SCOPE, {
      cabinId: "room-btw-recap",
      draft: "",
      targetAgentActorId: "actor-codex",
    });
    let recapCalls = 0;
    let releaseRecap!: (value: unknown) => void;
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [
        {
          attachments: [],
          author: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: BTW_SCOPE.tenantId,
          },
          created_at: "2026-12-30T10:00:00Z",
          id: "msg-btw-1",
          message_kind: "conversation",
          raw_message: "Ship the lock fix first.",
          room_id: "room-btw-recap",
          room_seq: 1,
          segments: [{ content: "Ship the lock fix first.", type: "text" }],
          tenant_id: BTW_SCOPE.tenantId,
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/side-chats/{sideChatId}/recap",
      () => {
        recapCalls += 1;
        return new Promise((resolve) => {
          releaseRecap = resolve;
        });
      },
    );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <BtwSideCabin
          accountId={BTW_SCOPE.accountId}
          agentMembers={[{ displayName: "Codex", id: "actor-codex" }]}
          client={runtime.client}
          insertComposerDraft={vi.fn(() => true)}
          mainRunSteerable={{
            agentId: "actor-codex",
            agentName: "Codex",
          }}
          onClose={vi.fn()}
          parentRoomId={BTW_SCOPE.parentRoomId}
          tenantId={BTW_SCOPE.tenantId}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("Ship the lock fix first.");
    fireEvent.click(screen.getByTestId("btw-recap-and-steer"));
    const recapSubmit = screen.getByTestId("btw-side-cabin-recap-submit");
    fireEvent.click(recapSubmit);
    fireEvent.click(recapSubmit);
    await waitFor(() => expect(recapCalls).toBe(1));

    releaseRecap(
      teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    const recapAlert = await screen.findByRole("alert");
    expect(recapAlert).toHaveTextContent(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(recapAlert.textContent).not.toContain("daemon.sock");

    fireEvent.click(screen.getByTestId("btw-side-cabin-recap-submit"));
    await waitFor(() => expect(recapCalls).toBe(2));
    releaseRecap({ steered: true });
    await waitFor(() =>
      expect(screen.queryByTestId("btw-side-cabin-recap-submit")).toBeNull(),
    );
  });

  it("deduplicates same-tick Routine Run Now (1 POST + 1 toast), Toggle, and Cancel Run and unlocks after error", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = runtime.seed.rooms[0]!.id;
    const routine = makeRoutine(tenantId, roomId);

    let runNowCalls = 0;
    let releaseRunNow!: (value: unknown) => void;
    let toggleCalls = 0;
    let releaseToggle!: (value: unknown) => void;
    let cancelCalls = 0;
    let releaseCancel!: (value: unknown) => void;

    runtime.server
      .on("GET", "/v0/routines/{routineId}/runs", () => ({
        items: [
          {
            id: "run-active-1",
            routine_id: routine.id,
            started_at: "2026-12-30T10:00:00Z",
            status: "running",
            trigger_kind: "manual",
          },
        ],
        page: { has_more: false },
      }))
      .on("POST", "/v0/routines/{routineId}/run", () => {
        runNowCalls += 1;
        return new Promise((resolve) => {
          releaseRunNow = resolve;
        });
      })
      .on("PATCH", "/v0/routines/{routineId}", () => {
        toggleCalls += 1;
        return new Promise((resolve) => {
          releaseToggle = resolve;
        });
      })
      .on("POST", "/v0/routines/{routineId}/runs/{runId}/cancel", () => {
        cancelCalls += 1;
        return new Promise((resolve) => {
          releaseCancel = resolve;
        });
      });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RoutinePopoverView
              itemKey={`routine:${routine.id}`}
              nowMs={Date.parse("2026-12-30T10:05:00Z")}
              routine={routine}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const runNowBtn = screen.getByTestId("activity-popover-routine-run-now");
    fireEvent.click(runNowBtn);
    fireEvent.click(runNowBtn);
    await waitFor(() => expect(runNowCalls).toBe(1));
    releaseRunNow({ id: "run-queued-1" });
    await waitFor(() =>
      expect(
        getToastsSnapshot().filter(
          (toast) => toast.message === "Automation run queued.",
        ),
      ).toHaveLength(1),
    );

    // Toggle double-click -> strictly 1 PATCH; error redacts and unlocks retry.
    const toggleBtn = screen.getByTestId("activity-popover-routine-toggle");
    fireEvent.click(toggleBtn);
    fireEvent.click(toggleBtn);
    await waitFor(() => expect(toggleCalls).toBe(1));
    releaseToggle(
      teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    await waitFor(() => expect(toggleBtn).toBeEnabled());
    expect(
      getToastsSnapshot().some((toast) =>
        toast.message.includes("daemon.sock"),
      ),
    ).toBe(false);

    fireEvent.click(toggleBtn);
    await waitFor(() => expect(toggleCalls).toBe(2));
    releaseToggle({ ...routine, enabled: false, revision: 2 });

    // Cancel running run double-click -> strictly 1 cancel POST; unlocks after error.
    const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtn);
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(cancelCalls).toBe(1));
    releaseCancel(
      teamHubErrorResponse(502, "DAEMON_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    await waitFor(() => expect(cancelBtn).toBeEnabled());

    fireEvent.click(cancelBtn);
    await waitFor(() => expect(cancelCalls).toBe(2));
    releaseCancel({ ok: true });
  });

  it("deduplicates same-tick WorkItemPopoverView transition, snooze, clearSnooze, stop task, and pending suggestion note retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const item = makeWorkItem(tenantId, {
      snoozed_until: "2026-12-31T18:00:00Z",
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 2,
        execution_updated_at: "2026-12-30T10:00:00Z",
        generation: 1,
        pending_control: false,
        status: "running",
      },
      work_room_id: "room-all",
    });
    setPendingSuggestionNoteRetry({
      body: "Follow up with QA.",
      idempotencyKey: "idem-note-1",
      sourceSuggestionKey: "suggestion:actor-codex:s-1",
      workItemId: item.id,
    });

    let transitionCalls = 0;
    let releaseTransition!: (value: unknown) => void;
    let patchCalls = 0;
    let releasePatch!: (value: unknown) => void;
    let cancelTaskCalls = 0;
    let releaseCancelTask!: (value: unknown) => void;
    let commentCalls = 0;
    let releaseComment!: (value: unknown) => void;

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => item)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        status: "running",
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        items: [],
      }))
      .on("POST", "/v0/work-items/{workItemId}/transitions", () => {
        transitionCalls += 1;
        return new Promise((resolve) => {
          releaseTransition = resolve;
        });
      })
      .on("PATCH", "/v0/work-items/{workItemId}", () => {
        patchCalls += 1;
        return new Promise((resolve) => {
          releasePatch = resolve;
        });
      })
      .on("POST", "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel", () => {
        cancelTaskCalls += 1;
        return new Promise((resolve) => {
          releaseCancelTask = resolve;
        });
      })
      .on("POST", "/v0/work-items/{workItemId}/comments", () => {
        commentCalls += 1;
        return new Promise((resolve) => {
          releaseComment = resolve;
        });
      });

    const roomsById = new Map<string, TeamHubRoomListItem>(
      runtime.seed.rooms.map((room) => [room.id, room]),
    );

    const { rerender } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              currentActorId="actor-jenny"
              decisions={[]}
              fallbackItem={item}
              itemKey={`work_item:${item.id}`}
              nowMs={Date.parse("2026-12-30T10:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={item.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Clear snooze same-tick double-click -> strictly 1 PATCH; error redacts & unlocks.
    const clearSnoozeBtn = screen.getByRole("button", { name: "Clear snooze" });
    fireEvent.click(clearSnoozeBtn);
    fireEvent.click(clearSnoozeBtn);
    await waitFor(() => expect(patchCalls).toBe(1));
    releasePatch(
      teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    await waitFor(() => expect(clearSnoozeBtn).toBeEnabled());
    expect(screen.queryByText(/daemon\.sock|ipc\.js/)).toBeNull();

    // Retry clearSnooze succeeds once unlocked.
    fireEvent.click(clearSnoozeBtn);
    await waitFor(() => expect(patchCalls).toBe(2));
    releasePatch({ ...item, snoozed_until: null, version: 4 });

    // 2. Stop managed task same-tick double-click -> strictly 1 cancel POST; unlocks on error.
    const stopBtn = screen.getByRole("button", { name: "Stop" });
    fireEvent.click(stopBtn);
    fireEvent.click(stopBtn);
    await waitFor(() => expect(cancelTaskCalls).toBe(1));
    releaseCancelTask(
      teamHubErrorResponse(502, "DAEMON_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    await waitFor(() => expect(stopBtn).toBeEnabled());

    fireEvent.click(stopBtn);
    await waitFor(() => expect(cancelTaskCalls).toBe(2));
    releaseCancelTask({ ok: true });

    // 3. Retry pending suggestion note same-tick double-click -> strictly 1 comment POST.
    const retryNoteBtn = screen.getByTestId(
      "activity-popover-suggestion-retry-send",
    );
    fireEvent.click(retryNoteBtn);
    fireEvent.click(retryNoteBtn);
    await waitFor(() => expect(commentCalls).toBe(1));
    releaseComment(
      teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    await waitFor(() => expect(retryNoteBtn).toBeEnabled());

    fireEvent.click(retryNoteBtn);
    await waitFor(() => expect(commentCalls).toBe(2));
    releaseComment({
      author: item.created_by,
      body: "Follow up with QA.",
      created_at: "2026-12-30T10:05:00Z",
      id: "comment-retried-1",
      segments: [{ content: "Follow up with QA.", type: "text" }],
      tenant_id: tenantId,
      work_item_id: item.id,
    });
    await waitFor(() =>
      expect(
        screen.queryByTestId("activity-popover-suggestion-retry-send"),
      ).toBeNull(),
    );

    // 4. Transition & Snooze menu on idle item -> strictly 1 request on same-tick double-click.
    const idleItem = makeWorkItem(tenantId, {
      id: "wi-lock-idle",
      task_execution: undefined,
    });
    runtime.server.on("GET", "/v0/work-items/{workItemId}", () => idleItem);
    rerender(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              currentActorId="actor-jenny"
              decisions={[]}
              fallbackItem={idleItem}
              itemKey={`work_item:${idleItem.id}`}
              nowMs={Date.parse("2026-12-30T10:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={idleItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("activity-popover-status-trigger"));
    const inProgressOpt = await screen.findByRole("menuitemradio", {
      name: "In progress",
    });
    fireEvent.click(inProgressOpt);
    fireEvent.click(inProgressOpt);
    await waitFor(() => expect(transitionCalls).toBe(1));
    releaseTransition({ ...idleItem, state: "in_progress", version: 4 });
  });

  it("renders the localized fallback when WorkItemPopoverView transition rejects with TypeError", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const item = makeWorkItem(tenantId);
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => item)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }));
    vi.spyOn(runtime.client.api, "POST").mockRejectedValueOnce(
      new TypeError("Failed to fetch"),
    );
    const roomsById = new Map<string, TeamHubRoomListItem>(
      runtime.seed.rooms.map((room) => [room.id, room]),
    );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              currentActorId="actor-jenny"
              decisions={[]}
              fallbackItem={item}
              itemKey={`work_item:${item.id}`}
              nowMs={Date.parse("2026-12-30T10:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={item.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("activity-popover-status-trigger"));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "In progress" }),
    );

    expect(
      await screen.findByText("Could not update work item."),
    ).toBeVisible();
    expect(screen.queryByText("Failed to fetch")).toBeNull();
  });

  it("redacts parsed and directly constructed TeamHubError transition failures", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const item = makeWorkItem(tenantId);
    const parsed = await readTeamHubError(
      teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    const constructed = new TeamHubError({
      code: "INTERNAL_ERROR",
      message: "ENOENT: open '/etc/shadow'",
      status: 500,
    });
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => item)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }));
    const post = vi.spyOn(runtime.client.api, "POST");
    post.mockRejectedValueOnce(parsed);
    const roomsById = new Map<string, TeamHubRoomListItem>(
      runtime.seed.rooms.map((room) => [room.id, room]),
    );
    const view = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              currentActorId="actor-jenny"
              decisions={[]}
              fallbackItem={item}
              itemKey={`work_item:${item.id}`}
              nowMs={Date.parse("2026-12-30T10:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={item.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("activity-popover-status-trigger"));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "In progress" }),
    );
    expect(
      await screen.findByText(
        "The server is temporarily unavailable. Try again shortly.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/daemon\.sock|ENOENT/)).toBeNull();

    post.mockRejectedValueOnce(constructed);
    view.rerender(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              currentActorId="actor-jenny"
              decisions={[]}
              fallbackItem={{ ...item, id: "wi-constructed" }}
              itemKey="work_item:wi-constructed"
              nowMs={Date.parse("2026-12-30T10:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId="wi-constructed"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("activity-popover-status-trigger"));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "In progress" }),
    );
    expect(
      await screen.findByText("Something went wrong on the server. Try again."),
    ).toBeVisible();
    expect(screen.queryByText(/ENOENT|\/etc\/shadow/)).toBeNull();
  });

  it("deduplicates same-tick AttentionPopoverView Retry Run and redacts 502 error details", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const room = runtime.seed.rooms[0]!;
    let resumeCalls = 0;
    const seenRequestIds: string[] = [];
    let releaseResume!: (value: unknown) => void;

    runtime.server.on(
      "POST",
      "/v1/rooms/{roomId}/runs/{runId}/resume",
      ({ body }) => {
        resumeCalls += 1;
        seenRequestIds.push(
          String((body as { request_id?: string } | undefined)?.request_id),
        );
        return new Promise((resolve) => {
          releaseResume = resolve;
        });
      },
    );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AttentionPopoverView
              failed
              failedRun={{
                agent_actor_id: "actor-codex",
                agent_display_name: "Codex",
                attempt_count: 1,
                event_ordinal: 1,
                failed_at: "2026-12-30T10:00:00Z",
                room_id: room.id,
                run_id: "run-failed-1",
              }}
              itemKey={`attention_room:${room.id}`}
              mentions={0}
              nowMs={Date.parse("2026-12-30T10:05:00Z")}
              room={room}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const retryBtn = screen.getByTestId("activity-popover-retry-run");
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(resumeCalls).toBe(1));
    expect(seenRequestIds).toHaveLength(1);

    releaseResume(
      teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", LEAKED_SOCKET_STACK),
    );
    const hint = await screen.findByTestId("activity-popover-resume-hint");
    expect(hint).toHaveTextContent(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(hint.textContent).not.toContain("daemon.sock");
    expect(hint.textContent).not.toContain("ipc.js");

    // Unlocked after failure -> second retry works cleanly.
    fireEvent.click(retryBtn);
    await waitFor(() => expect(resumeCalls).toBe(2));
    releaseResume({ status: "resumed" });
  });

  it("deduplicates same-tick RoomSecondaryNavigation createSideChat and archiveSideChat mutations", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenant = runtime.seed.tenant;
    const directRoom: TeamHubRoomListItem = {
      ...runtime.seed.rooms[0]!,
      direct_peer: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: tenant.id,
      },
      id: "room-direct-codex",
      kind: "direct",
      name: "Codex",
    };
    const existingSideChat: TeamHubSideChatSummary = {
      created_at: "2026-12-30T09:00:00Z",
      id: "room-sidechat-1",
      run_state: "idle",
      side_chat_of_room_id: directRoom.id,
      tenant_id: tenant.id,
      title: "Debug lock",
      unread_message_count: 0,
      updated_at: "2026-12-30T09:00:00Z",
    };

    let createSideChatCalls = 0;
    let releaseCreate!: (value: unknown) => void;
    let archiveSideChatCalls = 0;
    let releaseArchive!: (value: unknown) => void;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
        items: [existingSideChat],
        page: { has_more: false },
      }))
      .on("POST", "/v0/rooms/{roomId}/side-chats", () => {
        createSideChatCalls += 1;
        return new Promise((resolve) => {
          releaseCreate = resolve;
        });
      })
      .on("PATCH", "/v0/rooms/{roomId}/side-chats/{sideChatId}", () => {
        archiveSideChatCalls += 1;
        return new Promise((resolve) => {
          releaseArchive = resolve;
        });
      });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenant.id}/rooms/${directRoom.id}/chat`]}
          >
            <Routes>
              <Route
                element={
                  <RoomSecondaryNavigation
                    accountId="account-jenny"
                    activeRoomId={directRoom.id}
                    onCloseMobile={() => undefined}
                    onCreateRoom={() => undefined}
                    rooms={[directRoom]}
                    tenant={tenant}
                  />
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Wait for sidebar side-chat list to hydrate so DOM rows are stable.
    await screen.findByTestId(
      `sidebar-side-chat-archive-${existingSideChat.id}`,
    );
    const newSideChatBtn = screen.getByTestId(
      `agent-new-side-chat-${directRoom.id}`,
    );
    fireEvent.click(newSideChatBtn);
    fireEvent.click(newSideChatBtn);
    await waitFor(() => expect(createSideChatCalls).toBe(1));
    await waitFor(() =>
      expect(
        screen.getByTestId(`agent-new-side-chat-${directRoom.id}`),
      ).toBeDisabled(),
    );

    // Reject first create -> unlocks for retry.
    releaseCreate(teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", "down"));
    await waitFor(() =>
      expect(
        screen.getByTestId(`agent-new-side-chat-${directRoom.id}`),
      ).toBeEnabled(),
    );

    fireEvent.click(screen.getByTestId(`agent-new-side-chat-${directRoom.id}`));
    await waitFor(() => expect(createSideChatCalls).toBe(2));
    releaseCreate({
      ...existingSideChat,
      id: "room-sidechat-2",
      title: "Second side chat",
    });

    // Archive side chat same-tick double-click -> strictly 1 PATCH; unlocks after error.
    const archiveTestId = `sidebar-side-chat-archive-${existingSideChat.id}`;
    const archiveBtn = screen.getByTestId(archiveTestId);
    fireEvent.click(archiveBtn);
    fireEvent.click(archiveBtn);
    await waitFor(() => expect(archiveSideChatCalls).toBe(1));
    await waitFor(() =>
      expect(screen.getByTestId(archiveTestId)).toBeDisabled(),
    );

    releaseArchive(teamHubErrorResponse(502, "UPSTREAM_UNAVAILABLE", "down"));
    await waitFor(() =>
      expect(screen.getByTestId(archiveTestId)).toBeEnabled(),
    );

    fireEvent.click(screen.getByTestId(archiveTestId));
    await waitFor(() => expect(archiveSideChatCalls).toBe(2));
    releaseArchive({
      ...existingSideChat,
      archived_at: "2026-12-30T10:05:00Z",
    });
    await waitFor(() =>
      expect(screen.getByTestId(archiveTestId)).toBeEnabled(),
    );
  });

  it("deduplicates same-tick RoomCreator Retry double-clicks and unlocks after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let postCalls = 0;
    let releaseRetry!: (value: unknown) => void;

    runtime.server.on("POST", "/v0/tenants/{tenantId}/rooms", () => {
      postCalls += 1;
      if (postCalls === 1) {
        return teamHubErrorResponse(403, "FORBIDDEN", "Temporary refusal.");
      }
      return new Promise((resolve) => {
        releaseRetry = resolve;
      });
    });

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/"]}>
            <Routes>
              <Route
                element={
                  <RoomCreator
                    onClose={onClose}
                    tenantId={runtime.seed.tenant.id}
                  />
                }
                path="/"
              />
              <Route
                element={<p>Created room view</p>}
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Couldn't create the Room",
    });
    expect(postCalls).toBe(1);

    const retryBtn = within(dialog).getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(postCalls).toBe(2));

    // Reject retry -> unlocks cleanly for next retry.
    releaseRetry(
      teamHubErrorResponse(403, "FORBIDDEN", "Still temporarily refused."),
    );
    expect(
      await within(dialog).findByText("Still temporarily refused."),
    ).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(postCalls).toBe(3));
    releaseRetry({
      ...runtime.seed.rooms[0]!,
      id: "room-retried-ok",
      name: "New Room",
      tenant_id: runtime.seed.tenant.id,
    });
    expect(await screen.findByText("Created room view")).toBeVisible();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
