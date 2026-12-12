import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubNeedsYouInbox } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { ActionCenterTab } from "../action-center/action-center-summary";
import { OPEN_COMPOSER_CONTEXT_GAUGE_EVENT } from "../chat/composer-context-gauge";
import { AmbientStatusBar } from "./ambient-status-bar";

function createDecisionInbox(roomId: string): TeamHubNeedsYouInbox {
  return {
    counts: { needs_you: 1, snoozed: 0, waiting: 0 },
    decisions: [
      {
        card: {
          card_type: "personal_notice",
          decision_id: "dec-1",
          decision_owner: {
            display_name: "Jenny Bin",
            id: "actor-jenny",
            kind: "human",
          },
          intent: "decision_requested",
          kind: "runtime_permission",
          requester: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
          },
          status: "pending",
          title: "Approve setup",
          version: 1,
        },
        created_at: "2026-12-09T09:00:00Z",
        decision_id: "dec-1",
        message_id: "msg-1",
        room_id: roomId,
        room_kind: "room",
        room_member_decision_allowed: true,
        room_name: roomId,
        snoozed: false,
      },
    ],
    generated_at: "2026-12-09T09:00:00Z",
    herdr_terminals: [],
    waiting_work_items: [],
  };
}

function renderStatusBarWithSingleDecision({
  actionCenterHidden,
  activeRoomId,
  decisionRoomId,
  onOpenActionCenter = vi.fn<(tab?: ActionCenterTab) => void>(),
}: {
  actionCenterHidden?: boolean;
  activeRoomId?: string;
  decisionRoomId: string;
  onOpenActionCenter?: (tab?: ActionCenterTab) => void;
}) {
  const runtime = createTestTeamHubRuntime();
  const quietRooms = runtime.seed.rooms.map((room) => ({
    ...room,
    unread_mention_count: 0,
    unread_message_count: 0,
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [],
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
    failed_room_ids: [],
    running_room_ids: [],
    running_tasks: [],
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () =>
    createDecisionInbox(decisionRoomId),
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AmbientStatusBar
            actionCenterHidden={actionCenterHidden}
            activeRoomId={activeRoomId}
            onOpenActionCenter={onOpenActionCenter}
            rooms={quietRooms}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { onOpenActionCenter };
}

describe("AmbientStatusBar", () => {
  it("displays online local computer, active model source, and live running activity", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-mac-1",
          display_name: "MacBook Pro",
          enrolled_at: "2026-08-01T00:00:00Z",
          last_seen_at: "2026-12-09T09:00:00Z",
          platform: "darwin",
          runtimes: [{ status: "ready", type: "claude" }],
          status: "online",
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
      () => ({
        agents: [],
        computer_id: "comp-mac-1",
        online: true,
        status: {
          byok: { configured: false, key_saved: false },
          direct_pi: true,
          mode: "subscription" as const,
          runtime: "claude" as const,
          runtime_model: "claude-sonnet-4-6",
        },
        supported: true,
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [],
      running_room_ids: ["room-all"],
      running_tasks: [
        {
          assignee_agent_id: "agent-1",
          origin_room_id: "room-all",
          started_at: "2026-12-09T08:59:00Z",
          status: "running",
          task_id: "task-1",
          title: "Summarize release notes",
          work_item_id: "wi-1",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: {
        approval_requests: 1,
        blocked_work_items: 0,
        failed_tasks: 0,
        total: 1,
        unread_mentions: 0,
      },
      items: [],
    }));

    const onOpenActionCenter = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AmbientStatusBar
              onOpenActionCenter={onOpenActionCenter}
              rooms={runtime.seed.rooms}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const computerLink = await screen.findByTestId("status-bar-computer");
    expect(computerLink).toHaveTextContent("MacBook Pro online");
    expect(computerLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/computers",
    );

    const quotaLink = await screen.findByTestId("status-bar-quota");
    await waitFor(() => {
      expect(quotaLink).toHaveTextContent(
        "Model: Claude Code · claude-sonnet-4-6",
      );
    });
    expect(quotaLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/models",
    );

    const activityButton = screen.getByTestId("status-bar-activity");
    await waitFor(() => {
      expect(activityButton).toHaveTextContent("1 running");
      expect(activityButton).toHaveTextContent("1 needs you");
    });
    fireEvent.click(activityButton);
    expect(onOpenActionCenter).toHaveBeenCalledWith("running");
  });

  it("falls back gracefully when computers are offline and workspace is idle", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-1",
          display_name: "Studio Mac",
          enrolled_at: "2026-08-01T00:00:00Z",
          last_seen_at: "2026-12-09T09:00:00Z",
          platform: "darwin",
          runtimes: [],
          status: "offline",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [],
      running_room_ids: [],
      running_tasks: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: {
        approval_requests: 0,
        blocked_work_items: 0,
        failed_tasks: 0,
        total: 0,
        unread_mentions: 0,
      },
      items: [],
    }));

    const onOpenActionCenter = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AmbientStatusBar
              onOpenActionCenter={onOpenActionCenter}
              rooms={runtime.seed.rooms}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("status-bar-computer")).toHaveTextContent(
      "Computer offline",
    );
    expect(screen.queryByTestId("status-bar-quota")).toBeNull();
    const activityButton = screen.getByTestId("status-bar-activity");
    expect(activityButton).toHaveTextContent("Idle");
    fireEvent.click(activityButton);
    expect(onOpenActionCenter).toHaveBeenCalledWith("needs-you");
  });

  it("renders a quiet in-room Town badge without vermilion unread highlight when all pending items belong to activeRoomId", async () => {
    const { onOpenActionCenter } = renderStatusBarWithSingleDecision({
      actionCenterHidden: true,
      activeRoomId: "room-all",
      decisionRoomId: "room-all",
    });

    const badge = await screen.findByTestId("status-bar-needs-you");
    expect(badge).toHaveTextContent("1 needs you");
    expect(badge).toHaveAttribute("data-urgency", "in-room");
    expect(badge).toHaveClass("bg-muted", "text-app-muted");
    expect(badge).not.toHaveClass("bg-(--app-unread)");
    const dot = badge.querySelector("span[aria-hidden='true']");
    expect(dot).toHaveClass("bg-app-muted/60");

    fireEvent.click(screen.getByTestId("status-bar-activity"));
    expect(onOpenActionCenter).toHaveBeenCalledWith("needs-you");
  });

  it("renders a calm ambient Town badge with warning dot when pending items exist outside activeRoomId and Action Center is visible in the rail", async () => {
    renderStatusBarWithSingleDecision({
      actionCenterHidden: false,
      activeRoomId: "room-product-v0",
      decisionRoomId: "room-all",
    });

    const badge = await screen.findByTestId("status-bar-needs-you");
    expect(badge).toHaveTextContent("1 needs you");
    expect(badge).toHaveAttribute("data-urgency", "ambient");
    expect(badge).toHaveClass("bg-muted", "text-app-ink");
    expect(badge).not.toHaveClass("bg-(--app-unread)");
    const dot = badge.querySelector("span[aria-hidden='true']");
    expect(dot).toHaveClass("bg-app-warning");
  });

  it("elevates to the high-urgency vermilion pill only when external pending items exist and Action Center is hidden in More", async () => {
    renderStatusBarWithSingleDecision({
      actionCenterHidden: true,
      activeRoomId: "room-product-v0",
      decisionRoomId: "room-all",
    });

    const badge = await screen.findByTestId("status-bar-needs-you");
    expect(badge).toHaveTextContent("1 needs you");
    expect(badge).toHaveAttribute("data-urgency", "high");
    expect(badge).toHaveClass(
      "bg-(--app-unread)",
      "text-(--app-unread-foreground)",
    );
    expect(badge.querySelector("span[aria-hidden='true']")).toBeNull();
  });

  it("keeps the badge ambient by default on non-room pages unless Action Center is hidden in More", async () => {
    renderStatusBarWithSingleDecision({
      activeRoomId: undefined,
      decisionRoomId: "room-all",
    });

    const badge = await screen.findByTestId("status-bar-needs-you");
    expect(badge).toHaveTextContent("1 needs you");
    expect(badge).toHaveAttribute("data-urgency", "ambient");
    expect(badge).not.toHaveClass("bg-(--app-unread)");
  });

  it("surfaces away recap and catch-up reminders on the right side and lets users dismiss the recap", async () => {
    window.localStorage.clear();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [],
      running_room_ids: [],
      running_tasks: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: {
        approval_requests: 0,
        blocked_work_items: 0,
        failed_tasks: 0,
        total: 0,
        unread_mentions: 0,
      },
      items: [],
    }));

    const roomsWithUnread = runtime.seed.rooms.map((room, index) =>
      index === 0
        ? {
            ...room,
            latest_message: {
              ...(room.latest_message ?? {
                author: {
                  display_name: "Alice",
                  id: "actor-alice",
                  kind: "human" as const,
                  tenant_id: "tenant-northstar",
                },
                id: "msg-away-1",
                raw_message: "Checking in",
                room_seq: 9,
              }),
              created_at: "2026-12-10T01:00:00Z",
            },
            unread_mention_count: 0,
            unread_message_count: 12,
          }
        : {
            ...room,
            unread_mention_count: 0,
            unread_message_count: 0,
          },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AmbientStatusBar
              accountId="acct-test"
              onOpenActionCenter={vi.fn()}
              rooms={roomsWithUnread}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const awayRecap = await screen.findByTestId("status-bar-away-recap");
    expect(awayRecap).toHaveTextContent("12 new messages");
    const recapLink = awayRecap.querySelector("a");
    expect(recapLink).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/catch-up",
    );

    fireEvent.click(screen.getByTestId("status-bar-dismiss-recap"));
    expect(screen.queryByTestId("status-bar-away-recap")).toBeNull();
    const catchUp = screen.getByTestId("status-bar-catch-up");
    expect(catchUp).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms/catch-up",
    );
  });

  it("renders active-room context ring pill and conditional >=70% Antigravity quota alert pill", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-mac-1",
          display_name: "Studio Mac",
          runtimes: [{ status: "ready", type: "antigravity" }],
          status: "online",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [],
      running_room_ids: [],
      running_tasks: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: {
        approval_requests: 0,
        blocked_work_items: 0,
        failed_tasks: 0,
        total: 0,
        unread_mentions: 0,
      },
      items: [],
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
      room_id: "room-active",
      items: [
        {
          agent_actor_id: "actor-agent-1",
          availability: "exact",
          compaction_count: 0,
          context_window: 200_000,
          instruction_tier: "full",
          is_local: false,
          last_usage: {
            cache_hit_pct: 80,
            cache_read: 64_000,
            cache_write: 4_000,
            context_used_tokens: 84_000,
            input: 12_000,
            occupancy_pct: 42,
            output: 4_000,
          },
          model: "claude-sonnet-4-6",
          runtime_type: "claude",
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts",
      () => ({
        accounts: [
          {
            display_name: "Work",
            id: "acc-1",
            is_active: true,
            is_selected: true,
            quota_buckets: [
              {
                bucket: "claude",
                id: "bucket-claude",
                used_percent: 78,
                window: "5h",
              },
            ],
          },
        ],
        computer_id: "comp-mac-1",
        current_account: { present: true, storage_mode: "keychain" },
        orca_installed: true,
        source: "orca",
        storage_mode: "keychain",
        viewer_is_owner: true,
      }),
    );

    const openSpy = vi.fn();
    window.addEventListener(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, openSpy);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <AmbientStatusBar
                activeRoomId="room-active"
                onOpenActionCenter={vi.fn()}
                rooms={[]}
                tenantId="tenant-northstar"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const contextBtn = await screen.findByTestId("status-bar-context");
      expect(contextBtn).toHaveTextContent("42%");
      fireEvent.click(contextBtn);
      expect(openSpy).toHaveBeenCalledTimes(1);

      const quotaAlert = await screen.findByTestId("status-bar-quota-alert");
      expect(quotaAlert).toHaveTextContent("Quota 78%");
      expect(quotaAlert).toHaveAttribute(
        "href",
        "/t/tenant-northstar/settings/models?computer=comp-mac-1",
      );
    } finally {
      window.removeEventListener(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, openSpy);
    }
  });
});
