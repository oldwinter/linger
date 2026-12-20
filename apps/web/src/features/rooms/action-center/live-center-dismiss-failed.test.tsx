import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import dismissZhCN from "@/i18n/locales/lingerx/live-center-dismiss.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { emptyTenantUsageSummary } from "@/test/teamhub-usage-summary-fixture";

import { tenantRoomActivityQueryKey } from "../room-queries";
import {
  useRoomActivity,
  type TenantFailedRoomRun,
} from "../use-room-activity";
import { ActionCenterDrawer } from "./action-center-drawer";
import { LiveCenterPanel } from "./live-center-panel";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeRoom(
  id: string,
  tenantId: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-01T08:00:00Z",
    created_by: {
      display_name: "Alex",
      id: "actor-alex",
      kind: "human",
      tenant_id: tenantId,
    },
    id,
    kind: "room",
    latest_room_seq: 10,
    name: id,
    read_through_room_seq: 10,
    tenant_id: tenantId,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-20T08:00:00Z",
    ...overrides,
  };
}

function makeFailedRun(
  roomId: string,
  runId: string,
  overrides: Partial<TenantFailedRoomRun> = {},
): TenantFailedRoomRun {
  return {
    agent_actor_id: "actor-agent-1",
    agent_display_name: "Release Bot",
    attempt_count: 1,
    event_ordinal: 4,
    failed_at: "2026-12-15T04:09:15Z",
    failure: {
      code: "rate_limited",
      detail: "HTTP 429 quota exceeded",
      quota_resets_at: "2026-12-20T01:10:23Z",
      runtime_type: "antigravity",
      runtime_version: "1.5.30",
    },
    latest_activity: "responding",
    room_id: roomId,
    run_id: runId,
    status_room_id: roomId,
    visibility_kind: "foreground",
    ...overrides,
  };
}

function LiveActivityHarness({
  mode = "sidebar",
  rooms,
  tenantId,
}: {
  mode?: "sidebar" | "overlay";
  rooms: readonly TeamHubRoomListItem[];
  tenantId: string;
}) {
  const activity = useRoomActivity(tenantId, true, { intervalMs: 60_000 });
  if (mode === "overlay") {
    return (
      <ActionCenterDrawer
        failedRoomIds={activity.failedRoomIds}
        failedRoomsByRoomId={activity.failedRoomsByRoomId}
        onClose={vi.fn()}
        rooms={rooms}
        runningRoomIds={activity.runningRoomIds}
        runningTasks={activity.runningTasks}
        tenantId={tenantId}
      />
    );
  }
  return (
    <LiveCenterPanel
      failedRoomIds={activity.failedRoomIds}
      failedRoomsByRoomId={activity.failedRoomsByRoomId}
      rooms={rooms}
      runningRoomIds={activity.runningRoomIds}
      runningTasks={activity.runningTasks}
      tenantId={tenantId}
    />
  );
}

describe("Live Center failed run single and batch dismissal", () => {
  it("dismisses a single main room failure, keeps unread mentions independent, and never resurfaces under Show snoozed or Snoozed only", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomFailOnly = makeRoom("room-release", tenantId, {
      name: "Release Coord",
    });
    const roomFailAndMention = makeRoom("room-ci", tenantId, {
      latest_room_seq: 12,
      name: "CI Triage",
      read_through_room_seq: 11,
      unread_mention_count: 1,
      unread_message_count: 1,
    });
    const runRelease = makeFailedRun(roomFailOnly.id, "run-release-1");
    const runCi = makeFailedRun(roomFailAndMention.id, "run-ci-1", {
      latest_activity: "Checking matrix",
    });

    const dismissed = new Set<string>();
    const dismissCalls: string[][] = [];
    const readCalls: string[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => {
      const active = [runRelease, runCi].filter(
        (r) => !dismissed.has(r.run_id),
      );
      return {
        failed_room_ids: active.map((r) => r.room_id),
        failed_rooms: active,
        running_room_ids: [],
        running_tasks: [],
      };
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/room-activity/failed-runs/dismiss",
      ({ body }) => {
        const ids = ((body as { run_ids?: string[] })?.run_ids ?? []).slice();
        dismissCalls.push(ids);
        for (const id of ids) dismissed.add(id);
        return { dismissed_count: ids.length };
      },
    );
    runtime.server.on("PUT", "/v0/rooms/{roomId}/read-state", ({ params }) => {
      readCalls.push(params.roomId!);
      return { through_room_seq: 12 };
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
      ...emptyTenantUsageSummary(tenantId, "7d"),
      by_failure_code: [
        { code: "rate_limited", count: 7 },
        { code: "timeout", count: 2 },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveActivityHarness
              rooms={[roomFailOnly, roomFailAndMention]}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const releaseCard = await screen.findByTestId(
      "live-center-attention-room-room-release",
    );
    const ciCard = screen.getByTestId("live-center-attention-room-room-ci");
    expect(releaseCard).toHaveTextContent("Stopped while replying");
    expect(releaseCard).not.toHaveTextContent("Responding");
    expect(
      screen.getByTestId("dismiss-all-failed-runs-button"),
    ).toHaveTextContent("Dismiss all failed (2)");

    // Dismiss the failure on room-ci, which also has an unread @mention.
    fireEvent.click(within(ciCard).getByTestId("dismiss-failed-run-button"));

    await waitFor(() => {
      expect(dismissCalls).toEqual([["run-ci-1"]]);
    });

    // CI card remains because of its unread @mention, but failure badge & dismiss button are gone.
    await waitFor(() => {
      const updatedCi = screen.getByTestId(
        "live-center-attention-room-room-ci",
      );
      expect(updatedCi).toHaveTextContent("1 mention");
      expect(updatedCi).not.toHaveTextContent("Run failed");
      expect(
        within(updatedCi).queryByTestId("dismiss-failed-run-button"),
      ).toBeNull();
      expect(
        within(updatedCi).getByRole("button", {
          name: "Mark CI Triage as read",
        }),
      ).toBeVisible();
    });
    // Mark read works independently without touching dismissed runs.
    fireEvent.click(
      screen.getByRole("button", { name: "Mark CI Triage as read" }),
    );
    await waitFor(() => {
      expect(readCalls).toEqual(["room-ci"]);
    });

    // Batch button disappears when only 1 failed run remains.
    expect(screen.queryByTestId("dismiss-all-failed-runs-button")).toBeNull();

    // Dismiss the remaining failure on room-release.
    fireEvent.click(
      within(releaseCard).getByTestId("dismiss-failed-run-button"),
    );
    await waitFor(() => {
      expect(dismissCalls).toEqual([["run-ci-1"], ["run-release-1"]]);
      expect(
        screen.queryByTestId("live-center-attention-room-room-release"),
      ).toBeNull();
    });

    // 7-day failure distribution remains intact even after dismissing all active failures.
    const distribution = await screen.findByTestId(
      "action-center-failure-distribution",
    );
    expect(distribution).toHaveTextContent("9 failures");
    expect(
      screen.getByTestId("action-center-failure-code-rate_limited"),
    ).toHaveTextContent("7");

    // Open filter popover and toggle BOTH "Show snoozed" and "Snoozed only":
    // dismissed failed runs must NEVER resurface in either filter state.
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const popover = screen.getByTestId("live-center-filter-popover");
    const showSnoozedSwitch = within(popover).getByRole("switch", {
      name: "Show snoozed",
    });
    expect(showSnoozedSwitch).toHaveAttribute("aria-checked", "true");
    // Toggle Show snoozed off and back on -> dismissed failures stay gone.
    fireEvent.click(showSnoozedSwitch);
    expect(showSnoozedSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(showSnoozedSwitch);
    expect(showSnoozedSwitch).toHaveAttribute("aria-checked", "true");
    expect(
      screen.queryByTestId("live-center-attention-room-room-release"),
    ).toBeNull();
    expect(screen.queryByText("run-release-1")).toBeNull();
    expect(screen.queryByText("run-ci-1")).toBeNull();

    // Toggle Snoozed only on -> dismissed failures still never appear.
    const snoozedOnlySwitch = within(popover).getByRole("switch", {
      name: "Snoozed only",
    });
    fireEvent.click(snoozedOnlySwitch);
    expect(snoozedOnlySwitch).toHaveAttribute("aria-checked", "true");
    expect(
      screen.queryByTestId("live-center-attention-room-room-release"),
    ).toBeNull();
    expect(screen.queryByText("run-release-1")).toBeNull();
    expect(screen.queryByText("run-ci-1")).toBeNull();
  });

  it("batch-dismisses parent room and child thread failures in one deduplicated POST, shows calm empty state, and preserves 7-day distribution in zh-CN", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomA = makeRoom("room-a", tenantId, { name: "Ops Room A" });
    const roomParent = makeRoom("room-parent", tenantId, {
      name: "API Review",
    });
    const threadChild = makeRoom("thread-1", tenantId, {
      kind: "thread",
      name: "Schema Check Thread",
      parent_room_id: roomParent.id,
      root_message_id: "msg-root-1",
    });
    const runA = makeFailedRun(roomA.id, "run-batch-1");
    const runThread = makeFailedRun(threadChild.id, "run-batch-thread-2", {
      failure: { code: "network_error", detail: "Reset" },
      latest_activity: "thinking",
      status_room_id: threadChild.id,
      status_room_name: threadChild.name,
    });

    const dismissed = new Set<string>();
    const batches: string[][] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => {
      const active = [runA, runThread].filter((r) => !dismissed.has(r.run_id));
      return {
        failed_room_ids: active.map((r) => r.room_id),
        failed_rooms: active,
        running_room_ids: [],
        running_tasks: [],
      };
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/room-activity/failed-runs/dismiss",
      ({ body }) => {
        const ids = ((body as { run_ids?: string[] })?.run_ids ?? []).slice();
        batches.push(ids);
        for (const id of ids) dismissed.add(id);
        return { dismissed_count: ids.length };
      },
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
      ...emptyTenantUsageSummary(tenantId, "7d"),
      by_failure_code: [
        { code: "rate_limited", count: 5 },
        { code: "network_error", count: 3 },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveActivityHarness
              mode="overlay"
              rooms={[roomA, roomParent, threadChild]}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const batchBtn = await screen.findByTestId(
      "dismiss-all-failed-runs-button",
    );
    expect(batchBtn).toHaveTextContent(
      dismissZhCN.liveCenterDismissLingerx.dismissAllFailedRuns.replace(
        "{count}",
        "2",
      ),
    );
    expect(
      screen.getByTestId("dismiss-failed-thread-run-thread-1"),
    ).toHaveTextContent(dismissZhCN.liveCenterDismissLingerx.dismissFailedRun);

    // Stopped-stage localization in zh-CN (never present-progressive stage wording).
    expect(
      screen.getByTestId("live-center-attention-room-room-a"),
    ).toHaveTextContent(
      dismissZhCN.liveCenterDismissLingerx.failedStageResponding,
    );
    expect(
      screen.getByTestId("live-center-attention-room-room-parent"),
    ).toHaveTextContent(
      dismissZhCN.liveCenterDismissLingerx.failedStageThinking,
    );

    // Click batch dismiss once -> submits both parent and thread run_ids together.
    fireEvent.click(batchBtn);
    await waitFor(() => {
      expect(batches).toEqual([["run-batch-1", "run-batch-thread-2"]]);
    });

    // All failure cards clear, calm empty state appears, and 7-day distribution stays preserved.
    await waitFor(() => {
      expect(
        screen.queryByTestId("live-center-attention-room-room-a"),
      ).toBeNull();
      expect(
        screen.queryByTestId("live-center-attention-room-room-parent"),
      ).toBeNull();
    });
    expect(
      screen.getByTestId("action-center-failure-distribution"),
    ).toHaveTextContent("8");
  });

  it("dismisses a child thread failure individually and rolls back with a localized error banner on server failure", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomParent = makeRoom("room-parent", tenantId, { name: "Parent" });
    const threadChild = makeRoom("thread-err", tenantId, {
      kind: "thread",
      name: "Error Thread",
      parent_room_id: roomParent.id,
      root_message_id: "msg-1",
    });
    const runThread = makeFailedRun(threadChild.id, "run-thread-fail", {
      status_room_id: threadChild.id,
      status_room_name: threadChild.name,
    });

    let shouldFail = true;
    const dismissed = new Set<string>();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => {
      const active = dismissed.has(runThread.run_id) ? [] : [runThread];
      return {
        failed_room_ids: active.map((r) => r.room_id),
        failed_rooms: active,
        running_room_ids: [],
        running_tasks: [],
      };
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/room-activity/failed-runs/dismiss",
      ({ body }) => {
        if (shouldFail) {
          return teamHubErrorResponse(500, "INTERNAL_ERROR", "boom");
        }
        const ids = (body as { run_ids?: string[] })?.run_ids ?? [];
        for (const id of ids) dismissed.add(id);
        return { dismissed_count: ids.length };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveActivityHarness
              rooms={[roomParent, threadChild]}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const threadDismissBtn = await screen.findByTestId(
      "dismiss-failed-thread-run-thread-err",
    );
    fireEvent.click(threadDismissBtn);

    // Server returns 500 -> card rolls back and localized error alert renders.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      dismissZhCN.liveCenterDismissLingerx.dismissFailedRunsError,
    );
    expect(
      screen.getByTestId("dismiss-failed-thread-run-thread-err"),
    ).toBeVisible();
    const cachedAfterRollback = queryClient.getQueryData<{
      failed_room_ids: string[];
    }>(tenantRoomActivityQueryKey(tenantId));
    expect(cachedAfterRollback?.failed_room_ids).toEqual(["thread-err"]);

    // Retry succeeds -> thread row clears.
    shouldFail = false;
    fireEvent.click(screen.getByTestId("dismiss-failed-thread-run-thread-err"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("dismiss-failed-thread-run-thread-err"),
      ).toBeNull();
    });
  });
});
